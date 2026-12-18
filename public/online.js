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
  // Own-slot is decided by the room lifecycle, NOT socket id: whoever runs
  // create_room is slot 0 (host). Carried forward into char-select (O7c).
  this.ownSlot = 0;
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
  // Whoever runs join_room is slot 1 (guest). See doCreate for the slot-0 side.
  this.ownSlot = 1;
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
  // Advance BOTH members to char-select (O7c), carrying the room code, the
  // live socket, and OUR OWN SLOT (0=host if we created, 1 if we joined).
  // data.players here is a count, not a slot list — O7c fetches the
  // slot-indexed picks via character_selected, so we forward only the code.
  this.scene.start("OnlineCharSelect", {
    code: code,
    socket: this.socket,
    ownSlot: typeof this.ownSlot === "number" ? this.ownSlot : 1,
  });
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
// O7c — Character select + match settings.
//
// Reached from OnlineLobby on room_ready. Carries: the room code, the LIVE
// socket, and OUR OWN SLOT (0=host, 1=guest) derived from the lobby lifecycle
// (NOT socket id). Each player picks a skin (duplicates allowed), toggles
// ready, and the host (slot 0) edits match settings; all cross-session state
// is rendered BY SLOT from the server's broadcasts. both_ready -> match (O7d
// stub). Pure logic in charselect-logic.js (window.CharSelectLogic).
// -------------------------------------------------------------------------
var CS = (typeof window !== "undefined" && window.CharSelectLogic) || null;

// Map a roster character id to its big spritesheet (same assets as local).
var CHAR_SPRITE = { player1: "player1big", player2: "player2big" };

var OnlineCharSelect = new Phaser.Scene("OnlineCharSelect");

OnlineCharSelect.init = function (data) {
  this.roomCode = (data && data.code) || "?????";
  this.socket = data && data.socket; // live socket.io connection
  this.ownSlot = data && typeof data.ownSlot === "number" ? data.ownSlot : 1;
  this.amHost = CS ? CS.isHost(this.ownSlot) : this.ownSlot === 0;
  this.settings = CS ? Object.assign({}, CS.DEFAULT_SETTINGS) : { targetScore: 5, timeLimitMs: 60000 };
  this.slots = null; // latest per-slot display model
};

OnlineCharSelect.preload = function () {
  // The online build is a separate Phaser app, so it must load the shared
  // local sprite assets itself (read-only; frozen scenes untouched).
  this.load.spritesheet("player1big", "assets/player1big.png", { frameWidth: 460, frameHeight: 620 });
  this.load.spritesheet("player2big", "assets/player2big.png", { frameWidth: 460, frameHeight: 620 });
};

OnlineCharSelect.create = function () {
  var scene = this;
  var W = this.scale.width;
  var H = this.scale.height;
  this.cameras.main.setBackgroundColor("#141020");

  // Idle walk animations (mirror start.js; keyed per scene is fine).
  if (!this.anims.exists("cs_player1")) {
    this.anims.create({
      key: "cs_player1",
      frames: this.anims.generateFrameNumbers("player1big", { start: 0, end: 14 }),
      frameRate: 6,
      repeat: -1,
    });
  }
  if (!this.anims.exists("cs_player2")) {
    this.anims.create({
      key: "cs_player2",
      frames: this.anims.generateFrameNumbers("player2big", { start: 0, end: 14 }),
      frameRate: 6,
      repeat: -1,
    });
  }

  // ---- header -----------------------------------------------------------
  this.add.text(W / 2, 40, "Character Select", { fontFamily: FONT, fontSize: "36px", color: GOLD }).setOrigin(0.5);
  this.add
    .text(W / 2, 78, "Room " + this.roomCode + "   \u2022   You are " + (this.amHost ? "Player 1 (host)" : "Player 2"), {
      fontFamily: FONT,
      fontSize: "15px",
      color: MUTED,
    })
    .setOrigin(0.5);

  // ---- two slot panels --------------------------------------------------
  this.panels = [this.buildPanel(0, 270), this.buildPanel(1, 754)];

  // ---- your pick controls ----------------------------------------------
  this.add
    .text(W / 2, 360, "Your skin:", { fontFamily: FONT, fontSize: "16px", color: INK })
    .setOrigin(0.5);
  this.pickP1 = makeButton(this, W / 2 - 90, 400, "Player 1", "#2c3e8c", "#3d55c0", function () {
    scene.pickCharacter("player1");
  });
  this.pickP2 = makeButton(this, W / 2 + 90, 400, "Player 2", "#2c3e8c", "#3d55c0", function () {
    scene.pickCharacter("player2");
  });

  // ---- ready toggle -----------------------------------------------------
  this.readyBtn = makeButton(this, W / 2, 455, "Ready", OK, "#6ec071", function () {
    scene.toggleReady();
  });

  // ---- match settings (host edits; guest sees read-only) ----------------
  this.add.text(W / 2, 510, "Match settings", { fontFamily: FONT, fontSize: "15px", color: MUTED }).setOrigin(0.5);
  this.scoreText = this.add
    .text(W / 2, 540, "", { fontFamily: FONT, fontSize: "18px", color: INK })
    .setOrigin(0.5);
  this.timeText = this.add
    .text(W / 2, 566, "", { fontFamily: FONT, fontSize: "18px", color: INK })
    .setOrigin(0.5);

  if (this.amHost) {
    this.scoreDown = makeButton(this, W / 2 - 150, 540, "\u2013", ACCENT, ACCENT_HI, function () {
      scene.changeScore(-1);
    });
    this.scoreUp = makeButton(this, W / 2 + 150, 540, "+", ACCENT, ACCENT_HI, function () {
      scene.changeScore(1);
    });
    this.timeCycle = makeButton(this, W / 2 + 150, 566, "Change", ACCENT, ACCENT_HI, function () {
      scene.changeTime();
    });
    [this.scoreDown, this.scoreUp, this.timeCycle].forEach(function (b) {
      b.setScale(0.8);
    });
  } else {
    this.add
      .text(W / 2, 592, "Only the host can change match settings.", {
        fontFamily: FONT,
        fontSize: "12px",
        color: MUTED,
      })
      .setOrigin(0.5);
  }

  // ---- status line ------------------------------------------------------
  this.status = this.add
    .text(W / 2, H - 20, "Pick a skin, then press Ready.", {
      fontFamily: FONT,
      fontSize: "14px",
      color: MUTED,
    })
    .setOrigin(0.5);

  // ---- live socket wiring ----------------------------------------------
  this.wireSocket();

  // ---- first render -----------------------------------------------------
  this.renderSettings();
  this.renderSlots(CS ? CS.toSlotDisplay({ players: [] }, this.ownSlot) : null);

  console.log("O7c char-select: room", this.roomCode, "ownSlot", this.ownSlot, "host", this.amHost);
};

// Build one player's slot panel; returns its mutable display objects.
OnlineCharSelect.buildPanel = function (slot, x) {
  var isYou = slot === this.ownSlot;
  var border = this.add.rectangle(x, 230, 260, 300, 0x000000, 0).setStrokeStyle(2, isYou ? 0xe8c268 : 0x45405a);
  var title = this.add
    .text(x, 108, "Player " + (slot + 1) + (slot === 0 ? " (host)" : "") + (isYou ? "  \u2014 YOU" : ""), {
      fontFamily: FONT,
      fontSize: "16px",
      color: isYou ? GOLD : INK,
    })
    .setOrigin(0.5);
  var sprite = this.add.sprite(x, 235, "player1big").setScale(0.38).setVisible(false);
  if (slot === 1) sprite.setFlipX(true);
  var waiting = this.add
    .text(x, 235, "waiting\u2026", { fontFamily: FONT, fontSize: "16px", color: MUTED })
    .setOrigin(0.5);
  var ready = this.add
    .text(x, 392, "", { fontFamily: FONT, fontSize: "15px", color: MUTED })
    .setOrigin(0.5);
  return { slot: slot, border: border, title: title, sprite: sprite, waiting: waiting, ready: ready };
};

// --- local actions --------------------------------------------------------

OnlineCharSelect.pickCharacter = function (id) {
  if (!this.socket) return;
  this.socket.emit("select_character", { id: id });
};

OnlineCharSelect.toggleReady = function () {
  if (!this.socket) return;
  var me = this.slots ? this.slots[this.ownSlot] : null;
  if (!me || !me.character) {
    this.setStatus("Pick a skin before you ready up.", BAD);
    return;
  }
  var next = !(me && me.ready);
  this.socket.emit("player_ready", { ready: next });
};

OnlineCharSelect.changeScore = function (dir) {
  if (!this.amHost || !this.socket) return;
  var next = CS ? CS.stepScore(this.settings.targetScore, dir) : this.settings.targetScore;
  this.socket.emit("set_settings", { targetScore: next });
};

OnlineCharSelect.changeTime = function () {
  if (!this.amHost || !this.socket) return;
  var next = CS ? CS.cycleTime(this.settings.timeLimitMs) : this.settings.timeLimitMs;
  this.socket.emit("set_settings", { timeLimitMs: next });
};

// --- server events --------------------------------------------------------

OnlineCharSelect.wireSocket = function () {
  var scene = this;
  var s = this.socket;
  if (!s) {
    this.setStatus("Lost the connection. Go back and rejoin.", BAD);
    return;
  }
  s.on("character_selected", function (data) {
    var slots = CS ? CS.toSlotDisplay(data, scene.ownSlot) : null;
    scene.renderSlots(slots);
  });
  s.on("settings_updated", function (data) {
    if (data && data.settings) {
      scene.settings = data.settings;
      scene.renderSettings();
    }
  });
  s.on("both_ready", function (data) {
    // Both players locked in — carry everything into the match scene (O7d).
    scene.scene.start("OnlineMatch", {
      code: (data && data.code) || scene.roomCode,
      players: (data && data.players) || scene.slots,
      settings: (data && data.settings) || scene.settings,
      socket: scene.socket,
      ownSlot: scene.ownSlot,
    });
  });
  s.on("room_error", function (data) {
    var reason = data && data.reason;
    var msg = (typeof window !== "undefined" && window.LobbyLogic)
      ? window.LobbyLogic.roomErrorMessage(reason)
      : "Something went wrong.";
    scene.setStatus(msg, BAD);
  });
  s.on("player_left", function () {
    scene.setStatus("The other player left the room.", BAD);
  });
};

// --- rendering ------------------------------------------------------------

OnlineCharSelect.renderSlots = function (slots) {
  if (!slots) return;
  this.slots = slots;
  for (var i = 0; i < this.panels.length; i++) {
    var p = this.panels[i];
    var st = slots[i];
    if (st.present && st.character) {
      var key = CHAR_SPRITE[st.character] || "player1big";
      p.sprite.setTexture(key, 0).setVisible(true);
      p.sprite.play(st.character === "player2" ? "cs_player2" : "cs_player1", true);
      p.waiting.setVisible(false);
    } else if (st.present) {
      p.sprite.setVisible(false);
      p.waiting.setText("choosing\u2026").setVisible(true);
    } else {
      p.sprite.setVisible(false);
      p.waiting.setText("waiting\u2026").setVisible(true);
    }
    p.ready.setText(st.ready ? "\u2714 READY" : st.present ? "not ready" : "");
    p.ready.setColor(st.ready ? OK : MUTED);
  }

  // Reflect my own ready state on the toggle button + status.
  var me = slots[this.ownSlot];
  if (this.readyBtn) this.readyBtn.setText(me && me.ready ? "Cancel ready" : "Ready");
  if (CS && CS.bothReady(slots)) {
    this.setStatus("Both ready \u2014 starting match\u2026", OK);
  } else if (me && me.ready) {
    this.setStatus("Ready. Waiting for the other player\u2026", INK);
  } else {
    this.setStatus("Pick a skin, then press Ready.", MUTED);
  }
};

OnlineCharSelect.renderSettings = function () {
  var scoreLabel = this.amHost ? "Target score:  " : "Target score: ";
  this.scoreText.setText(scoreLabel + this.settings.targetScore);
  this.timeText.setText("Time limit: " + (CS ? CS.formatTime(this.settings.timeLimitMs) : this.settings.timeLimitMs + "ms"));
};

OnlineCharSelect.setStatus = function (text, color) {
  if (!this.status) return;
  this.status.setText(text || "");
  if (color) this.status.setColor(color);
};

// -------------------------------------------------------------------------
// O7d match stub — O7d fills this in. Proves both_ready lands here with the
// slot list, settings, own-slot and live socket intact.
// -------------------------------------------------------------------------
var OnlineMatch = new Phaser.Scene("OnlineMatch");

OnlineMatch.init = function (data) {
  this.roomCode = (data && data.code) || "?????";
  this.players = data && data.players;
  this.settings = data && data.settings;
  this.socket = data && data.socket;
  this.ownSlot = data && typeof data.ownSlot === "number" ? data.ownSlot : 1;
};

OnlineMatch.create = function () {
  var W = this.scale.width;
  var H = this.scale.height;
  this.cameras.main.setBackgroundColor("#0d0a14");
  this.add.text(W / 2, H / 2 - 30, "Match starting\u2026", { fontFamily: FONT, fontSize: "32px", color: GOLD }).setOrigin(0.5);
  this.add
    .text(W / 2, H / 2 + 20, "Room " + this.roomCode + " \u2014 arena + play coming in O7d", {
      fontFamily: FONT,
      fontSize: "15px",
      color: MUTED,
    })
    .setOrigin(0.5);
  console.log("O7d match stub reached:", this.roomCode, "ownSlot", this.ownSlot, "settings", this.settings);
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
  scene: [OnlineLobby, OnlineCharSelect, OnlineMatch],
};

new Phaser.Game(config);
