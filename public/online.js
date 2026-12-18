// O7b — online lobby: connect + create/join room + ?room= deep-link.
//
// This is the entry scene of the ONLINE build, a Phaser app kept entirely
// separate from the frozen local game (public/index.js + start/main/gameover).
// It opens a socket.io connection (the client bundle is auto-served by the
// server at /socket.io/socket.io.js) and offers:
//   - "Create Room"  -> emit create_room; server replies room_created{code},
//                       we show the code + a shareable ?room= link and wait.
//   - "Join Room"    -> type a code -> emit join_room{code}.
//   - room_ready     -> both members advance to char-select (O7c stub here).
//   - room_error     -> a specific, reason-mapped message. No stuck spinner.
//   - ?room=CODE in the URL -> pre-fill the code and auto-attempt join on load.
//
// All non-visual decisions (the ?room= parser, the error-reason -> message
// mapping, the shareable link) live in lobby-logic.js (window.LobbyLogic) so
// they're unit-testable without a browser. This file is only DOM/socket glue.
//
// CONTRACT NOTES (verified against server/rooms.js):
//   * create_room -> server emits room_created{code,players}, NOT room_ready.
//     room_ready is broadcast to BOTH members only when the 2nd player joins.
//   * room_ready{code, players}: `players` is a COUNT (number), not a slot
//     list. The slot-indexed playerList arrives later via character_selected /
//     both_ready (O7c), never here — so O7b carries only the room code forward.
console.log("online.js loaded! (O7b lobby — connect + create/join + ?room=)");

var L = (typeof window !== "undefined" && window.LobbyLogic) || null;

// Palette shared with the chooser (index.html) and the O7a stub.
var INK = "#f4ead6";
var GOLD = "#e8c268";
var MUTED = "#9a90a8";
var ACCENT = "#c0392b";
var ACCENT_HI = "#e74c3c";
var OK = "#4caf50";
var BAD = "#e86a6a";

var FONT = "Trebuchet MS, Segoe UI, Arial, sans-serif";

// How long we wait for a server reply before giving up and clearing the
// spinner, so a dropped/hung connection never leaves the player stuck.
var REPLY_TIMEOUT_MS = 10000;

// -------------------------------------------------------------------------
// Lobby scene
// -------------------------------------------------------------------------
var OnlineLobby = new Phaser.Scene("OnlineLobby");

OnlineLobby.create = function () {
  var scene = this;
  var W = this.scale.width;
  var H = this.scale.height;

  this.cameras.main.setBackgroundColor("#1a1526");

  // ---- lobby state -------------------------------------------------------
  // "idle" | "typing" | "creating" | "joining" | "created" | "error"
  this.mode = "idle";
  this.typed = ""; // code currently being typed for Join
  this.myCode = null; // code of the room we created / are joining
  this.replyTimer = null; // pending server-reply timeout

  // ---- static chrome -----------------------------------------------------
  this.add
    .text(W / 2, 70, "Lendas da Arena", {
      fontFamily: FONT,
      fontSize: "48px",
      color: GOLD,
    })
    .setOrigin(0.5);
  this.add
    .text(W / 2, 118, "ONLINE", {
      fontFamily: FONT,
      fontSize: "18px",
      color: MUTED,
      letterSpacing: 4,
    })
    .setOrigin(0.5);

  // ---- buttons -----------------------------------------------------------
  this.createBtn = makeButton(this, W / 2, 210, "Create Room", ACCENT, ACCENT_HI, function () {
    scene.doCreate();
  });

  this.joinBtn = makeButton(this, W / 2, 285, "Join Room", "#2c3e8c", "#3d55c0", function () {
    scene.enterTyping();
  });

  // ---- code field (for Join) --------------------------------------------
  this.codeLabel = this.add
    .text(W / 2, 360, "", { fontFamily: FONT, fontSize: "16px", color: MUTED })
    .setOrigin(0.5)
    .setVisible(false);
  this.codeField = this.add
    .text(W / 2, 395, "", {
      fontFamily: "Consolas, monospace",
      fontSize: "40px",
      color: GOLD,
      backgroundColor: "#0d0a14",
      padding: { x: 20, y: 10 },
      fixedWidth: 260,
      align: "center",
    })
    .setOrigin(0.5)
    .setVisible(false);
  this.codeHint = this.add
    .text(W / 2, 445, "Type a 5-letter code, then press Enter", {
      fontFamily: FONT,
      fontSize: "14px",
      color: MUTED,
    })
    .setOrigin(0.5)
    .setVisible(false);

  // ---- status line (spinner / code / link / errors) ----------------------
  this.status = this.add
    .text(W / 2, 520, "", {
      fontFamily: FONT,
      fontSize: "18px",
      color: INK,
      align: "center",
      wordWrap: { width: W - 120 },
    })
    .setOrigin(0.5);

  // Copy-link button, shown only in the "created" state.
  this.copyBtn = makeButton(this, W / 2, 575, "Copy invite link", "#2c3e8c", "#3d55c0", function () {
    scene.copyLink();
  });
  this.copyBtn.setVisible(false);

  // ---- back to the chooser ----------------------------------------------
  this.backBtn = makeButton(this, 90, H - 36, "\u2190 Back", "#333040", "#4a4658", function () {
    window.location.href = "index.html";
  });
  this.backBtn.setScale(0.85);

  // ---- keyboard (typing a join code) ------------------------------------
  this.input.keyboard.on("keydown", function (ev) {
    if (scene.mode !== "typing") return;
    var key = ev.key;
    if (key === "Enter") {
      scene.submitTyped();
    } else if (key === "Backspace") {
      scene.typed = scene.typed.slice(0, -1);
      scene.renderCode();
    } else if (key === "Escape") {
      scene.exitTyping();
    } else if (/^[a-zA-Z0-9]$/.test(key) && scene.typed.length < 5) {
      scene.typed += key.toUpperCase();
      scene.renderCode();
    }
  });

  // ---- socket.io ---------------------------------------------------------
  if (typeof io === "undefined") {
    this.setStatus("Could not load the networking library. Reload the page.", BAD);
    this.setButtonsEnabled(false);
    return;
  }
  this.socket = io();
  wireSocket(this);

  // ---- ?room= deep-link: pre-fill + auto-join ---------------------------
  var deepCode = L ? L.parseRoomCode(typeof window !== "undefined" ? window.location.search : "") : null;
  if (deepCode) {
    this.typed = deepCode;
    this.autoJoin(deepCode);
  } else {
    this.setStatus("Create a room to get a code, or join a friend's room.", MUTED);
  }
};

// --- actions --------------------------------------------------------------

OnlineLobby.doCreate = function () {
  if (this.mode === "creating" || this.mode === "joining") return;
  this.exitTyping();
  this.mode = "creating";
  this.setButtonsEnabled(false);
  this.copyBtn.setVisible(false);
  this.setStatus("Creating room\u2026", INK);
  this.armReplyTimeout();
  this.socket.emit("create_room");
};

OnlineLobby.enterTyping = function () {
  if (this.mode === "creating" || this.mode === "joining") return;
  this.mode = "typing";
  this.copyBtn.setVisible(false);
  this.codeLabel.setText("ROOM CODE").setVisible(true);
  this.codeField.setVisible(true);
  this.codeHint.setVisible(true);
  this.renderCode();
  this.setStatus("", INK);
};

OnlineLobby.exitTyping = function () {
  if (this.mode === "typing") this.mode = "idle";
  this.codeLabel.setVisible(false);
  this.codeField.setVisible(false);
  this.codeHint.setVisible(false);
};

OnlineLobby.renderCode = function () {
  this.codeField.setText(this.typed || "\u2013\u2013\u2013\u2013\u2013");
};

OnlineLobby.submitTyped = function () {
  var code = (this.typed || "").trim().toUpperCase();
  if (!code) {
    this.setStatus("Enter a room code first.", BAD);
    return;
  }
  this.beginJoin(code);
};

// Auto-join from a ?room= link: show the code field pre-filled, then join.
OnlineLobby.autoJoin = function (code) {
  this.codeLabel.setText("JOINING FROM LINK").setVisible(true);
  this.codeField.setVisible(true).setText(code);
  this.codeHint.setVisible(false);
  this.beginJoin(code);
};

OnlineLobby.beginJoin = function (code) {
  this.mode = "joining";
  this.myCode = code;
  this.setButtonsEnabled(false);
  this.copyBtn.setVisible(false);
  this.setStatus("Joining room " + code + "\u2026", INK);
  this.armReplyTimeout();
  // socket.io buffers this until the connection is up, so it is safe to emit
  // immediately on load (the ?room= auto-join path).
  this.socket.emit("join_room", { code: code });
};

OnlineLobby.copyLink = function () {
  if (!this.myCode) return;
  var link = L
    ? L.shareableLink(window.location.origin, window.location.pathname, this.myCode)
    : window.location.href;
  var scene = this;
  function fallback() {
    scene.setStatus("Share this link:\n" + link, GOLD);
  }
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(link).then(function () {
      scene.setStatus("Invite link copied!\n" + link, OK);
    }, fallback);
  } else {
    fallback();
  }
};

// --- server-reply handling (set by wireSocket) ----------------------------

OnlineLobby.onRoomCreated = function (data) {
  this.clearReplyTimeout();
  var code = data && data.code;
  if (!code) {
    this.showError("server_error");
    return;
  }
  this.mode = "created";
  this.myCode = code;
  this.setButtonsEnabled(true);
  var link = L
    ? L.shareableLink(window.location.origin, window.location.pathname, code)
    : window.location.href;
  this.codeLabel.setText("YOUR ROOM CODE").setVisible(true);
  this.codeField.setVisible(true).setText(code);
  this.codeHint.setVisible(false);
  this.copyBtn.setVisible(true);
  this.setStatus("Share code " + code + " (or the invite link) with a friend.\nWaiting for them to join\u2026", INK);
};

OnlineLobby.onRoomReady = function (data) {
  this.clearReplyTimeout();
  var code = (data && data.code) || this.myCode;
  // Advance BOTH members to char-select (O7c stub), carrying the room code.
  // NOTE: data.players here is a count, not a slot list — O7c fetches the
  // slot-indexed picks via character_selected, so we forward only the code.
  this.scene.start("OnlineCharSelect", { code: code, socket: this.socket });
};

OnlineLobby.onRoomError = function (data) {
  this.clearReplyTimeout();
  this.showError(data && data.reason);
};

OnlineLobby.showError = function (reason) {
  this.mode = "error";
  this.setButtonsEnabled(true);
  this.copyBtn.setVisible(false);
  var msg = L ? L.roomErrorMessage(reason) : "Something went wrong. Please try again.";
  this.setStatus(msg, BAD);
};

// --- plumbing -------------------------------------------------------------

OnlineLobby.armReplyTimeout = function () {
  this.clearReplyTimeout();
  var scene = this;
  this.replyTimer = setTimeout(function () {
    scene.replyTimer = null;
    // Only fire if we're still waiting (a real reply clears this first).
    if (scene.mode === "creating" || scene.mode === "joining") {
      scene.mode = "error";
      scene.setButtonsEnabled(true);
      scene.setStatus("No response from the server. Check your connection and try again.", BAD);
    }
  }, REPLY_TIMEOUT_MS);
};

OnlineLobby.clearReplyTimeout = function () {
  if (this.replyTimer) {
    clearTimeout(this.replyTimer);
    this.replyTimer = null;
  }
};

OnlineLobby.setStatus = function (text, color) {
  this.status.setText(text || "");
  if (color) this.status.setColor(color);
};

OnlineLobby.setButtonsEnabled = function (on) {
  setButtonEnabled(this.createBtn, on);
  setButtonEnabled(this.joinBtn, on);
};

// wire socket.io events to the live scene instance.
function wireSocket(scene) {
  var s = scene.socket;
  s.on("room_created", function (data) {
    scene.onRoomCreated(data);
  });
  s.on("room_ready", function (data) {
    scene.onRoomReady(data);
  });
  s.on("room_error", function (data) {
    scene.onRoomError(data);
  });
  s.on("connect_error", function () {
    scene.clearReplyTimeout();
    if (scene.mode === "creating" || scene.mode === "joining" || scene.mode === "idle") {
      scene.setButtonsEnabled(true);
      scene.setStatus("Can't reach the server. Is it running? Retrying\u2026", BAD);
    }
  });
  s.on("disconnect", function () {
    scene.clearReplyTimeout();
    if (scene.mode !== "created") {
      scene.setButtonsEnabled(true);
      scene.setStatus("Lost the connection to the server.", BAD);
    }
  });
}

// --- small UI helpers -----------------------------------------------------

function makeButton(scene, x, y, label, bg, bgHover, onClick) {
  var btn = scene.add
    .text(x, y, label, {
      fontFamily: FONT,
      fontSize: "22px",
      color: INK,
      backgroundColor: bg,
      padding: { x: 22, y: 12 },
      align: "center",
    })
    .setOrigin(0.5)
    .setInteractive({ useHandCursor: true });
  btn._bg = bg;
  btn._bgHover = bgHover;
  btn._enabled = true;
  btn.on("pointerover", function () {
    if (btn._enabled) btn.setStyle({ backgroundColor: bgHover });
  });
  btn.on("pointerout", function () {
    if (btn._enabled) btn.setStyle({ backgroundColor: bg });
  });
  btn.on("pointerdown", function () {
    if (btn._enabled) onClick();
  });
  return btn;
}

function setButtonEnabled(btn, on) {
  if (!btn) return;
  btn._enabled = on;
  btn.setStyle({ backgroundColor: on ? btn._bg : "#2a2733" });
  btn.setAlpha(on ? 1 : 0.5);
}

// -------------------------------------------------------------------------
// Char-select stub (O7c fills this in). It only proves room_ready lands here
// with the right code and that the live socket is carried across.
// -------------------------------------------------------------------------
var OnlineCharSelect = new Phaser.Scene("OnlineCharSelect");

OnlineCharSelect.init = function (data) {
  this.roomCode = (data && data.code) || "?????";
  this.socket = data && data.socket; // live socket.io connection, for O7c
};

OnlineCharSelect.create = function () {
  var W = this.scale.width;
  var H = this.scale.height;
  this.cameras.main.setBackgroundColor("#141020");

  this.add
    .text(W / 2, H / 2 - 60, "Character Select", {
      fontFamily: FONT,
      fontSize: "40px",
      color: GOLD,
    })
    .setOrigin(0.5);
  this.add
    .text(W / 2, H / 2, "Room " + this.roomCode, {
      fontFamily: "Consolas, monospace",
      fontSize: "26px",
      color: INK,
    })
    .setOrigin(0.5);
  this.add
    .text(W / 2, H / 2 + 48, "Both players connected \u2014 pick + settings coming in O7c", {
      fontFamily: FONT,
      fontSize: "15px",
      color: MUTED,
    })
    .setOrigin(0.5);

  console.log("Reached char-select for room", this.roomCode);
};

// -------------------------------------------------------------------------
var config = {
  type: Phaser.AUTO,
  width: 1024,
  height: 620,
  backgroundColor: "#1a1526",
  scale: {
    mode: Phaser.Scale.FIT,
    parent: "main",
    autoCenter: Phaser.Scale.CENTER_BOTH,
  },
  scene: [OnlineLobby, OnlineCharSelect],
};

new Phaser.Game(config);
