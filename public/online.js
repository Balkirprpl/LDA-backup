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
// F1/F6 — pure leave/disconnect/rematch routing decisions (netflow-logic.js).
var NF = (typeof window !== "undefined" && window.NetFlowLogic) || null;
var MENU_URL = (NF && NF.MENU_URL) || "index.html";
var NOTICE_KEY = (NF && NF.NOTICE_KEY) || "lda_notice";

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
  // O9: Quick Match is the headline action (public FIFO matchmaking — no code to
  // share), with the private Create/Join pair below it.
  this.quickBtn = makeButton(this, W / 2, 196, "Quick Match", ACCENT, ACCENT_HI, function () {
    scene.doQuickMatch();
  });

  this.createBtn = makeButton(this, W / 2, 262, "Create Room", "#2c3e8c", "#3d55c0", function () {
    scene.doCreate();
  });

  this.joinBtn = makeButton(this, W / 2, 324, "Join Room", "#2c3e8c", "#3d55c0", function () {
    scene.enterTyping();
  });

  // ---- code field (for Join) --------------------------------------------
  this.codeLabel = this.add
    .text(W / 2, 388, "", { fontFamily: FONT, fontSize: "16px", color: MUTED })
    .setOrigin(0.5)
    .setVisible(false);
  this.codeField = this.add
    .text(W / 2, 423, "", {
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
    .text(W / 2, 473, "Type a 5-letter code, then press Enter", {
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
  // F1: Back frees any room we're sitting in (e.g. a created room still waiting
  // for a guest) server-side via leave_room before navigating — the disconnect
  // on navigation is only the backstop.
  this.backBtn = makeButton(this, 90, H - 36, "\u2190 Back", "#333040", "#4a4658", function () {
    doLeaveToMenu(scene.socket);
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
  if (this.mode === "creating" || this.mode === "joining" || this.mode === "searching") return;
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

OnlineLobby.doQuickMatch = function () {
  if (this.mode === "creating" || this.mode === "joining" || this.mode === "searching") return;
  this.exitTyping();
  // Own-slot is decided by the server (queue order: first waiter hosts). Seed a
  // guest default; onRoomReady prefers the server's authoritative `you` echo.
  this.ownSlot = 1;
  this.mode = "searching";
  this.myCode = null;
  this.setButtonsEnabled(false);
  this.copyBtn.setVisible(false);
  // No armReplyTimeout here: a quick match legitimately waits (indefinitely) for
  // an opponent to show up, so there is no "no response" deadline to trip. The
  // reply IS room_ready, handled by the shared onRoomReady.
  this.setStatus("Searching for an opponent\u2026", INK);
  this.socket.emit("quick_match");
};

OnlineLobby.enterTyping = function () {
  if (this.mode === "creating" || this.mode === "joining" || this.mode === "searching") return;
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

  // Transient button feedback: flip the label to "Copied!" / "Copy failed",
  // then revert to the original after a moment. A generation token makes sure a
  // stale revert can't clobber the label a newer click set.
  var ORIG = "Copy invite link";
  function flashButton(label) {
    if (!scene.copyBtn) return;
    var gen = (scene._copyGen = (scene._copyGen || 0) + 1);
    scene.copyBtn.setText(label);
    if (scene.time) {
      scene.time.delayedCall(1600, function () {
        if (scene.copyBtn && scene._copyGen === gen) scene.copyBtn.setText(ORIG);
      });
    }
  }
  function done(ok) {
    var fb = L ? L.copyFeedback(ok) : { button: ok ? "Copied!" : "Copy failed", status: ok ? "Invite link copied!" : "Couldn't copy automatically \u2014 use the link below:" };
    flashButton(fb.button);
    scene.setStatus(fb.status + "\n" + link, ok ? OK : GOLD);
  }

  // Fallback: a temporary off-screen <textarea> + execCommand('copy'). Works in
  // the NON-secure (http) contexts where navigator.clipboard is undefined; if
  // execCommand is unsupported/blocked it returns false and done(false) points
  // the user at the link rendered below the status (the textarea is removed here
  // and setStatus draws to a canvas, so there is nothing selectable to Ctrl+C).
  function execFallback() {
    var ok = false;
    try {
      var ta = document.createElement("textarea");
      ta.value = link;
      ta.setAttribute("readonly", "");
      ta.style.position = "fixed";
      ta.style.top = "-1000px";
      ta.style.left = "0";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.focus();
      ta.select();
      try { ta.setSelectionRange(0, link.length); } catch (e) {} // iOS/Safari
      ok = !!(document.execCommand && document.execCommand("copy"));
      document.body.removeChild(ta);
    } catch (e) {
      ok = false;
    }
    done(ok);
  }

  var method = L ? L.clipboardMethod(typeof navigator !== "undefined" ? navigator : null) : "exec";
  if (method === "async") {
    try {
      // writeText can REJECT (handled by the .then reject arg) or THROW
      // synchronously (caught below); either way we drop to the exec fallback.
      navigator.clipboard.writeText(link).then(function () {
        done(true);
      }, execFallback);
    } catch (e) {
      execFallback();
    }
  } else {
    execFallback();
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
  // O8: prefer the server's own-slot echo (`you`) over the create=0 derivation
  // set in doCreate; fall back to it when an older server omits `you`.
  this.ownSlot = L ? L.resolveOwnSlot(data.you, this.ownSlot) : this.ownSlot;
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
  // O8: the server now echoes THIS socket its OWN slot as `you` (host 0,
  // guest 1), emitted per-socket. PREFER that authoritative value over the
  // create=0/join=1 derivation carried from doCreate/beginJoin; fall back to
  // the derivation only when `you` is absent (older server / back-compat).
  var derived = typeof this.ownSlot === "number" ? this.ownSlot : 1;
  var ownSlot = L ? L.resolveOwnSlot(data && data.you, derived) : derived;
  this.ownSlot = ownSlot;
  // Advance BOTH members to char-select (O7c), carrying the room code, the
  // live socket, and OUR OWN SLOT. data.players here is a count, not a slot
  // list — O7c fetches the slot-indexed picks via character_selected, so we
  // forward only the code.
  this.scene.start("OnlineCharSelect", {
    code: code,
    socket: this.socket,
    ownSlot: ownSlot,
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
  setButtonEnabled(this.quickBtn, on);
  setButtonEnabled(this.createBtn, on);
  setButtonEnabled(this.joinBtn, on);
};

// wire socket.io events to the live scene instance.
//
// F9 — named handler refs + a shutdown teardown (the same pattern O7f/F1/F6
// applied to OnlineCharSelect/OnlineMatch/OnlineGameOver). io() with no args
// returns the ONE shared socket for this origin, so each time the lobby is
// (re-)entered — Back-to-menu then Online again, or a failed join then a retry
// that rebuilds the scene — wireSocket runs again on that SAME socket. Without
// teardown the listeners would STACK: a second room_created/room_ready/etc.
// would fire into the previous (dead) scene too, double-navigating. So we keep
// named refs and remove EXACTLY those on shutdown. The socket itself outlives
// the scene (it is handed to OnlineCharSelect on room_ready), so we only .off
// our own handlers — never disconnect it.
function wireSocket(scene) {
  var s = scene.socket;
  var onRoomCreated = function (data) {
    scene.onRoomCreated(data);
  };
  var onRoomReady = function (data) {
    scene.onRoomReady(data);
  };
  var onRoomError = function (data) {
    scene.onRoomError(data);
  };
  var onConnectError = function () {
    scene.clearReplyTimeout();
    if (
      scene.mode === "creating" ||
      scene.mode === "joining" ||
      scene.mode === "searching" ||
      scene.mode === "idle"
    ) {
      scene.setButtonsEnabled(true);
      scene.setStatus("Can't reach the server. Is it running? Retrying\u2026", BAD);
    }
  };
  var onDisconnect = function () {
    scene.clearReplyTimeout();
    if (scene.mode !== "created") {
      scene.setButtonsEnabled(true);
      scene.setStatus("Lost the connection to the server.", BAD);
    }
  };
  s.on("room_created", onRoomCreated);
  s.on("room_ready", onRoomReady);
  s.on("room_error", onRoomError);
  s.on("connect_error", onConnectError);
  s.on("disconnect", onDisconnect);
  scene.events.once("shutdown", function () {
    s.off("room_created", onRoomCreated);
    s.off("room_ready", onRoomReady);
    s.off("room_error", onRoomError);
    s.off("connect_error", onConnectError);
    s.off("disconnect", onDisconnect);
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

// --- F1/F6 shared leave/route helpers -------------------------------------
// One place for "survivor-notify + room-teardown + route-to-menu". The pure
// WHERE/what-notice decisions are in NetFlowLogic; these are the DOM/socket glue.

// Route the local player back to the main chooser, leaving behind a one-shot
// notice the menu page (index.html via arena.js) shows once — so a player
// bounced out by a partner leaving/disconnecting learns why.
function routeToMenu(notice) {
  if (notice) {
    try {
      if (typeof sessionStorage !== "undefined") sessionStorage.setItem(NOTICE_KEY, notice);
    } catch (e) {
      /* storage disabled (private mode / sandbox) — navigate without the notice */
    }
  }
  if (typeof window !== "undefined") window.location.href = MENU_URL;
}

// The local player chose Leave/Back from a pre-match (or post-match) screen:
// tell the server so the partner is notified + the slot freed immediately
// (leave_room), then go to the menu. The server's disconnect handler is the
// backstop if the emit doesn't flush before navigation, so this is best-effort.
function doLeaveToMenu(socket) {
  var act = NF ? NF.leaveAction() : { emit: "leave_room", notice: null };
  if (socket && act.emit) {
    try {
      socket.emit(act.emit);
    } catch (e) {
      /* ignore — disconnect-on-navigation is the backstop */
    }
  }
  routeToMenu(act.notice || null);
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
  this._leaving = false; // F-B: set once we commit to a transition (match / menu)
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
    .text(W / 2, 78, "Room " + this.roomCode + "   \u2022   You are the " + (CS ? CS.seatName(this.ownSlot) : this.amHost ? "Host" : "Guest"), {
      fontFamily: FONT,
      fontSize: "15px",
      color: MUTED,
    })
    .setOrigin(0.5);

  // ---- two slot panels --------------------------------------------------
  this.panels = [this.buildPanel(0, 270), this.buildPanel(1, 754)];

  // ---- your pick controls ----------------------------------------------
  this.add
    .text(W / 2, 360, "Choose your fighter:", { fontFamily: FONT, fontSize: "16px", color: INK })
    .setOrigin(0.5);
  // Buttons name the SKIN + its role (player1 = Mage, player2 = Melee) so the
  // pick never reads as choosing a seat. Labels via the pure skinLabel helper.
  this.pickP1 = makeButton(this, W / 2 - 120, 400, CS ? CS.skinLabel("player1") : "Player 1", "#2c3e8c", "#3d55c0", function () {
    scene.pickCharacter("player1");
  });
  this.pickP2 = makeButton(this, W / 2 + 120, 400, CS ? CS.skinLabel("player2") : "Player 2", "#2c3e8c", "#3d55c0", function () {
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

  // ---- leave / back (F1) -------------------------------------------------
  // THE stuck-bug fix: char-select had no way out, so a player whose partner is
  // absent (never joined readiness, or left) was stuck forever. Leave frees the
  // room/slot server-side (leave_room) + notifies the partner, then returns to
  // the main chooser.
  this.backBtn = makeButton(this, 70, H - 24, "\u2190 Leave", "#333040", "#4a4658", function () {
    doLeaveToMenu(scene.socket);
  });
  this.backBtn.setScale(0.8);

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
  // Seat title names the SEAT (Host/Guest), never "Player N" — "Player 1/2" are
  // the SKIN ids, and sharing those words made a correct per-slot render look
  // like the owner's character had changed (F7). Seat != skin now.
  var title = this.add
    .text(x, 108, (CS ? CS.seatLabel(slot, this.ownSlot) : (slot === 0 ? "Host" : "Guest") + (isYou ? "  \u2014 YOU" : "")), {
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
  // Named handlers + shutdown teardown: char-select is REVISITED on a rematch
  // (O7f: gameover -> here -> match), and the socket is reused across all of it,
  // so these listeners must be removed on shutdown or a second visit would stack
  // duplicate handlers that fire into the previous (dead) scene instance.
  var onCharSelected = function (data) {
    var slots = CS ? CS.toSlotDisplay(data, scene.ownSlot) : null;
    scene.renderSlots(slots);
  };
  var onSettings = function (data) {
    if (data && data.settings) {
      scene.settings = data.settings;
      scene.renderSettings();
    }
  };
  var onBothReady = function (data) {
    // Both players locked in — carry everything into the match scene (O7d). F-B:
    // committing to the match is a transition; mark it so a same-frame player_left
    // (deferred shutdown keeps onPlayerLeft live a frame) can't bounce us to the
    // menu instead, and a duplicate both_ready can't double-start.
    if (scene._leaving) return;
    scene._leaving = true;
    scene.scene.start("OnlineMatch", {
      code: (data && data.code) || scene.roomCode,
      players: (data && data.players) || scene.slots,
      settings: (data && data.settings) || scene.settings,
      socket: scene.socket,
      ownSlot: scene.ownSlot,
    });
  };
  var onRoomError = function (data) {
    var reason = data && data.reason;
    var msg = (typeof window !== "undefined" && window.LobbyLogic)
      ? window.LobbyLogic.roomErrorMessage(reason)
      : "Something went wrong.";
    scene.setStatus(msg, BAD);
  };
  // F1/F6: a partner who leaves/disconnects in the PRE-MATCH lobby leaves nothing
  // to stay for (you can't pick/ready/play alone), so route the survivor straight
  // to the menu with a notice instead of leaving them on a dead-end status line.
  var onPlayerLeft = function (data) {
    // F-B: if both players just readied (onBothReady scheduled the match scene),
    // ignore a straggling player_left so we show the match, not the menu.
    if (scene._leaving) return;
    scene._leaving = true;
    var reason = (data && data.reason) || "left";
    var act = NF ? NF.survivorAction(reason) : { notice: "Your opponent left the room." };
    scene.setStatus(act.notice || "", BAD);
    routeToMenu(act.notice || null);
  };
  s.on("character_selected", onCharSelected);
  s.on("settings_updated", onSettings);
  s.on("both_ready", onBothReady);
  s.on("room_error", onRoomError);
  s.on("player_left", onPlayerLeft);
  this.events.once("shutdown", function () {
    s.off("character_selected", onCharSelected);
    s.off("settings_updated", onSettings);
    s.off("both_ready", onBothReady);
    s.off("room_error", onRoomError);
    s.off("player_left", onPlayerLeft);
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
// O7d — Match scene shell + snapshot-interpolation render.
//
// The online-main scene. Draws the arena from the SAME source art as the frozen
// local game (public/main.js create(), read-only reference) — the layout is the
// server's authority (server/geometry.js was itself transcribed verbatim from
// those same local positions, so placing the art here at the local coordinates
// reproduces the authoritative layout 1:1). Renders both players' sprites +
// bullets + a HUD (hp / ammo / reloading / aim / boost charge / scores) PURELY
// from the server's `snapshot` events.
//
// NO local movement sim, NO client prediction (O7 ground rule): positions come
// ONLY from interpolating between the last two received snapshots, so the 30Hz
// server ticks render smoothly at display framerate. All the non-visual math is
// the pure InterpLogic module (interp-logic.js) — this scene is just Phaser glue
// on top of it: a receive buffer + a render clock + sprite/HUD updates.
//
// Everything is BY SLOT (no socket id). ownSlot (carried from O7c) only decides
// which panel/sprite is framed as "YOU". Input/aim/fire/boost WIRING is O7e;
// O7d is render-only, so a static shell with no input (and even no connection)
// is the expected state here.
// -------------------------------------------------------------------------
var IL = (typeof window !== "undefined" && window.InterpLogic) || null;
// O7e — pure local-input mapping (key/mouse -> server event payloads).
var IN = (typeof window !== "undefined" && window.InputLogic) || null;
// F5b — pure asymmetric-combat decisions (role/HUD/controls, swing edge).
var CL = (typeof window !== "undefined" && window.CombatLogic) || null;

// F5b — how long a swing slash effect stays on screen before fading out. A
// swing is instantaneous server-side (one tick); this is a purely cosmetic
// fade so the slash is readable. FLAGGED to supervisor (visual tuning).
var SWING_FX_MS = 220;

// --- O7e emit cadences (FLAGGED to supervisor) ----------------------------
// All sends are fire-and-forget; the server is authoritative, buffers the
// latest input per 30Hz tick (last-write-wins) and gates ammo/reload/1-bullet-
// per-tick itself, so none of these need client-side rate LIMITING — the rates
// below only keep the server's input buffer fresh without flooding the socket.
//   * player_input: sent IMMEDIATELY on any change (send-on-change), plus a
//     ~20Hz heartbeat WHILE any direction/boost is held (so a dropped packet
//     can't strand a held key); silent when fully idle (the release is itself a
//     change that gets sent once).
var INPUT_HEARTBEAT_MS = 50; // ~20Hz resend while an intent is held
//   * player_aim: throttled to ~30Hz (one per server tick — no point sending
//     faster than the server reads). Recomputed every frame from the last mouse
//     position + the OWN sprite's CURRENT interpolated position, so aim tracks
//     even while only the player (not the mouse) moves.
var AIM_MIN_INTERVAL_MS = 33; // ~30Hz aim throttle
//   * player_fire: emitted on each mouse-down (per-click), then repeated every
//     ~90ms while the button is HELD (held-repeat, ~11Hz) so holding empties the
//     clip at a sane pace; the server's ammo + reload + 1/tick gate is the real
//     limiter.
var FIRE_REPEAT_MS = 90; // held-repeat interval while the mouse is down

// Client-side mirrors of server constants (server/sim.js). The server stays
// authoritative; these only seed the zero-connection idle shell + HUD maxima.
var ARENA_W = 1024;
var ARENA_H = 620;
var MATCH_SPAWNS = [
  { x: 100, y: 340 }, // slot 0 (host) — local player2/WASD spawn
  { x: 924, y: 340 }, // slot 1 (guest) — local player/arrows spawn
];
var MATCH_MAX_HP = 3; // server MAX_HP (local player2life = 3)
var MATCH_MAX_AMMO = 6; // server MAX_AMMO (local ammo = 6)
var DEFAULT_AIM = [0, Math.PI]; // slot 0 looks right, slot 1 looks left

// How long a snapshot stays in the receive buffer past "now" before pruning.
// Must comfortably exceed INTERP_DELAY so the bracketing pair is always present.
var BUFFER_KEEP_MS = 1000;

// Arena art transcribed from the FROZEN local scene (public/main.js create(),
// ~L296-345). Same textures, same centers — read-only reference, nothing in the
// local build is touched. `depth` pilars (pilar1-4) are the behind-the-strip
// visual pieces; the thin `pilar` rects are the real blockers (both drawn here
// for visual fidelity, matching local).
var ARENA_PLATFORMS = [
  [713, 40, "ground"], [310, 40, "ground"], [310, 610, "ground"], [713, 610, "ground"],
  [-100, 300, "ground"], [-100, 415, "ground"], [1124, 300, "ground"], [1124, 415, "ground"],
  [90, 558, "groundvert"], [934, 558, "groundvert"], [90, 157, "groundvert"],
  [934, 157, "groundvert"], [-15, 310, "groundvert"], [1039, 310, "groundvert"],
];
var ARENA_DEPTH = [[224, 160, "pilar1"], [800, 161, "pilar2"], [798, 478, "pilar3"], [224, 497, "pilar4"]];
var ARENA_PILARS = [[224, 175, "pilar"], [800, 175, "pilar"], [798, 493, "pilar"], [224, 497, "pilar"]];
var ARENA_LAKES = [
  [422, 314, "lake1"], [422, 230, "lake2"], [477, 173, "lake3"], [511, 130, "lake4"],
  [374, 485, "lakea"], [485, 500, "lakeb"], [513, 553, "lakec"],
];
var ARENA_TORCHES = [[32, 300], [992, 300], [288, 44], [736, 44]];
var ARENA_FLAGS = [[417, 46], [607, 46]];

var OnlineMatch = new Phaser.Scene("OnlineMatch");

OnlineMatch.init = function (data) {
  this.roomCode = (data && data.code) || "?????";
  this.players = data && data.players; // O7c slot display model (per-slot .character)
  this.settings = data && data.settings;
  this.socket = data && data.socket;
  this.ownSlot = data && typeof data.ownSlot === "number" ? data.ownSlot : 1;

  // Interpolation state: a time-ordered buffer of { t, snap } (t = client
  // receive time, same clock renderTime reads). Kept small by pruneBuffer.
  this.snapBuffer = [];
  this._lastPos = [null, null]; // for walk/idle anim detection, by slot
  this._over = false; // set once on match_over so the transition fires exactly once
  this._leaving = false; // F-A/F-B: set once we commit to routing OUT to the menu
  // F-D: first-snapshot latch. onSnapshot flips this to false (and shows the
  // "In match" status) exactly once; a truthy start makes that branch fire on the
  // first snapshot without relying on an undefined read.
  this._waiting = true;

  // O7e input state (send-only; the authoritative result comes back in the next
  // snapshot — NO client prediction). All reset here so a rematch (O7f scene
  // restart) starts clean.
  this._lastInputPayload = null; // last player_input we emitted (for send-on-change)
  this._lastInputSentAt = 0; // clock() of the last player_input emit
  this._pointer = { x: 0, y: 0 }; // last pointer position in WORLD coords
  this._haveAim = false; // becomes true after the first real mouse interaction
  this._lastAimSentAt = 0; // clock() of the last player_aim emit
  this._firing = false; // is the fire button currently held?
  this._lastFireAt = 0; // clock() of the last player_fire emit (for held-repeat)

  // F5b — asymmetric combat, keyed on the LOCAL player's CHARACTER. Computed
  // once here (the character is fixed for the match) so the input loop / HUD
  // don't recompute every frame. CL may be null in the offline shell / before
  // the module loads — the glue falls back to the mage kit (the server default).
  var myChar = this.slotCharacters()[this.ownSlot];
  this.myCharacter = myChar;
  this.myRole = CL ? CL.roleOf(myChar) : "mage";
  this.myControls = CL ? CL.controlsFor(myChar) : { fire: true, reload: true, boost: false };

  // Per-slot last-seen swingCooldownMs, read off the RAW snapshot stream for
  // rising-edge swing detection (robust to a dropped snapshot — see onSnapshot).
  this._lastSwingCd = [null, null];
  // Live swing slash effects: { slot, aim, t0 } — drawn + aged in renderFrame.
  this._swings = [];
};

// Monotonic client clock in ms. performance.now() when available (immune to
// wall-clock jumps), else Date.now(). Used for BOTH recording snapshot receipt
// and computing the render instant, so the two are always on one timeline.
OnlineMatch.clock = function () {
  return typeof performance !== "undefined" && performance.now ? performance.now() : Date.now();
};

OnlineMatch.preload = function () {
  // The online build is a separate Phaser app, so the match scene loads the
  // shared local art itself (read-only; the frozen local game is untouched).
  this.load.image("mapa", "assets/mapaaaa.png");
  this.load.image("mapa1", "assets/mapa1.png");
  this.load.image("ground", "assets/platform.png");
  this.load.image("groundvert", "assets/platformvert.png");
  this.load.image("pilar", "assets/pilar.png");
  this.load.image("pilar1", "assets/pilar1.png");
  this.load.image("pilar2", "assets/pilar2.png");
  this.load.image("pilar3", "assets/pilar3.png");
  this.load.image("pilar4", "assets/pilar4.png");
  this.load.image("lake1", "assets/lake1.png");
  this.load.image("lake2", "assets/lake2.png");
  this.load.image("lake3", "assets/lake3.png");
  this.load.image("lake4", "assets/lake4.png");
  this.load.image("lakea", "assets/lakea.png");
  this.load.image("lakeb", "assets/lakeb.png");
  this.load.image("lakec", "assets/lakec.png");
  this.load.image("starblue", "assets/starblue.png");
  // The in-game player sprite is the small "dude" sheet (NOT the big char-select
  // sheet): 17x20 frames, scale 2, exactly as local main.js.
  this.load.spritesheet("dude", "assets/dude2.png", { frameWidth: 17, frameHeight: 20 });
  this.load.spritesheet("tocha", "assets/tocha.png", { frameWidth: 14, frameHeight: 30 });
  this.load.spritesheet("flag", "assets/flag.png", { frameWidth: 38, frameHeight: 44 });
};

OnlineMatch.create = function () {
  var scene = this;
  this.cameras.main.setBackgroundColor("#0d0a14");

  this.buildArena();
  this.buildAnims();
  this.buildActors();
  this.buildHud();
  this.attachInput(); // O7e: capture local keys/mouse -> server input events

  // Live snapshot stream (render-only; input is O7e). The scene renders fine
  // with NO socket at all — the static shell draws idle sprites at the spawns.
  if (this.socket) {
    // Named handlers + a shutdown teardown: the socket OUTLIVES this scene (it's
    // reused across the rematch loop match->gameover->char-select->match), so
    // every listener added here MUST be removed when the scene shuts down or a
    // second match would run with duplicate handlers firing into a dead scene.
    var onSnap = function (snap) {
      scene.onSnapshot(snap);
    };
    // O7f: the match ended (score target or time limit). Carry the server's
    // slot-indexed match_over payload into the online-gameover scene, which
    // frames win/lose/tie by OUR OWN SLOT and offers a rematch within the SAME
    // room (reusing this very socket + room code + ownSlot — no reconnect).
    var onOver = function (data) {
      scene.onMatchOver(data);
    };
    // F6(2): a partner leaving/disconnecting mid-match ends the match for the
    // survivor (the server stops the sim loop), so route them to the menu with a
    // notice rather than freezing on the last snapshot behind a status line.
    var onLeft = function (data) {
      // F-B: once the match has ended (onMatchOver scheduled the gameover scene) or
      // we have already committed to leaving, a straggling player_left must NOT
      // route us out — Phaser defers shutdown by a frame, so this handler is still
      // live after onMatchOver. Without the guard a same-frame match_over +
      // player_left would bounce the winner to the menu instead of the RESULT.
      if (scene._over || scene._leaving) return;
      scene._leaving = true;
      var reason = (data && data.reason) || "disconnect";
      var act = NF ? NF.survivorAction(reason) : { notice: "Your opponent left the match." };
      scene.setStatus(act.notice || "", BAD);
      routeToMenu(act.notice || null);
    };
    // F-A: OUR OWN socket dropping mid-match (a blip where the page stays open).
    // Unlike OnlineLobby, the match scene used to ignore its own disconnect, so a
    // dropped/reconnecting player sat frozen on the last snapshot with no way out.
    // socket.io reconnects with a NEW id and the server already tore our slot down,
    // so route to the menu via the shared F1/F6 netflow path. Same _over/_leaving
    // guard: must not fire during the gameover transition or more than once.
    var onNetDrop = function () {
      if (scene._over || scene._leaving) return;
      scene._leaving = true;
      var act = NF ? NF.connectionLostAction() : { notice: "Lost the connection to the server." };
      scene.setStatus(act.notice || "", BAD);
      routeToMenu(act.notice || null);
    };
    this.socket.on("snapshot", onSnap);
    this.socket.on("match_over", onOver);
    this.socket.on("player_left", onLeft);
    this.socket.on("disconnect", onNetDrop);
    this.socket.on("connect_error", onNetDrop);
    this.events.once("shutdown", function () {
      scene.socket.off("snapshot", onSnap);
      scene.socket.off("match_over", onOver);
      scene.socket.off("player_left", onLeft);
      scene.socket.off("disconnect", onNetDrop);
      scene.socket.off("connect_error", onNetDrop);
    });
    this.setStatus("Connected \u2014 waiting for the first snapshot\u2026", MUTED);
    // F-C: seed the server with our OWN default facing so the pre-first-mouse aim
    // matches the idle shell (host faces right = 0, guest faces left = DEFAULT_AIM
    // [1]) instead of the bare server default (0 = right for both). One-shot; real
    // pointer aim takes over on the first mouse move (emitInputs, gated on _haveAim).
    this.socket.emit("player_aim", { a: DEFAULT_AIM[this.ownSlot] });
  } else {
    this.setStatus("Offline preview (no connection) \u2014 static shell.", MUTED);
  }

  // First paint: the zero-connection idle shell (spawns + full hp/ammo/boost).
  this.renderFrame(this.idleFrame());

  console.log("O7d match scene:", this.roomCode, "ownSlot", this.ownSlot, "socket?", !!this.socket);
};

// ---- build steps ---------------------------------------------------------

OnlineMatch.buildArena = function () {
  var self = this;
  // F2: background sits BELOW the players. In the frozen local game players are
  // created right after this image and before every obstacle, so by display-list
  // order they render BEHIND the pillars/walls/lakes/overlay. We reproduce that
  // z-order with explicit depths: bg (-2) < players (-1, set in buildActors) <
  // arena art (0..2). Bullets/aim/HUD stay above (online-only overlays).
  this.add.image(512, 310, "mapa").setDepth(-2); // background
  function place(list, depth) {
    list.forEach(function (row) {
      var img = self.add.image(row[0], row[1], row[2]);
      if (depth != null) img.setDepth(depth);
    });
  }
  place(ARENA_DEPTH, 0); // behind the thin pilar strips
  place(ARENA_PLATFORMS, 1);
  place(ARENA_PILARS, 1);
  place(ARENA_LAKES, 1);
  this.add.image(512, 310, "mapa1").setDepth(2); // foreground map overlay
  // Animated decoration (torches + flags), same as local.
  ARENA_TORCHES.forEach(function (t) {
    self.add.sprite(t[0], t[1], "tocha").setDepth(2).play("m_tocha");
  });
  ARENA_FLAGS.forEach(function (f) {
    self.add.sprite(f[0], f[1], "flag").setDepth(2).play("m_flag");
  });
};

// F14 — map a roster character to its "dude" spritesheet art by ROLE, never by a
// bare "player2" frame index. The sheet's frames are 0-3 = "carinha" (the GREEN
// warrior = MELEE art) and 10-13 = "mago" (the PURPLE MAGE art) — see the frozen
// local main.js anim defs ("//player1 carinha" -> walk 0-3, "//player 2 mago" ->
// walk2 10-13). The ONLINE roster is player1 = MAGE, player2 = MELEE, and
// char-select shows the matching big art (player1big = purple mage, player2big =
// green warrior). The pre-F14 match keyed the mago frames (10-13) to "player2"
// and the carinha frames (0-3) to everything else, so EVERY player loaded the
// OPPOSITE sprite (pick Mage -> load the green melee warrior). Keying on role
// fixes it and keeps the mage default (null/unknown -> mago frames), matching
// the server's roleOf(). CL may be null (offline shell) -> fall back to the id.
function matchIsMeleeChar(character) {
  return CL ? CL.isMelee(character) : (character === "player2" || character === "player2big");
}
// Walk anim key + idle frame for a character's role: MAGE -> mago (m_walk2 /
// frame 10), MELEE -> carinha (m_walk / frame 0).
function matchWalkKey(character) {
  return matchIsMeleeChar(character) ? "m_walk" : "m_walk2";
}
function matchIdleFrame(character) {
  return matchIsMeleeChar(character) ? 0 : 10;
}

OnlineMatch.buildAnims = function () {
  // dude sheet art: m_walk = carinha 0-3 (GREEN melee), m_walk2 = mago 10-13
  // (PURPLE mage) — see matchWalkKey/matchIdleFrame for the role mapping (F14).
  // Keyed per scene with exists-guards so a scene restart (rematch, O7f) is safe.
  var defs = [
    ["m_walk", "dude", 0, 3, 10, -1],
    ["m_walk2", "dude", 10, 13, 10, -1],
    ["m_tocha", "tocha", 0, 10, 10, -1],
    ["m_flag", "flag", 0, 7, 10, -1],
  ];
  var self = this;
  defs.forEach(function (d) {
    if (!self.anims.exists(d[0])) {
      self.anims.create({
        key: d[0],
        frames: self.anims.generateFrameNumbers(d[1], { start: d[2], end: d[3] }),
        frameRate: d[4],
        repeat: d[5],
      });
    }
  });
};

OnlineMatch.buildActors = function () {
  // One player sprite per slot, plus a reusable bullet pool and an aim overlay.
  var self = this;
  var chars = this.slotCharacters();
  this.pSprites = [0, 1].map(function (slot) {
    var sp = MATCH_SPAWNS[slot];
    // F2: players render BEHIND the arena obstacle art (pillars/walls/lakes/
    // overlay, depths 0..2), matching the frozen local game's display-list order
    // (see buildArena). Depth -1 keeps them just above the background (-2).
    var spr = self.add.sprite(sp.x, sp.y, "dude").setScale(2).setDepth(-1);
    spr.setFrame(matchIdleFrame(chars[slot])); // F14: by role, not slot id
    return spr;
  });
  this.bulletPool = [];
  this.aimGfx = this.add.graphics().setDepth(12);
  // F5b — melee swing slash effects, drawn just above the aim overlay.
  this.swingGfx = this.add.graphics().setDepth(13);
};

OnlineMatch.buildHud = function () {
  var W = ARENA_W;
  this.hudDepth = 20;

  // Scoreboard, top center.
  this.scoreText = this.add
    .text(W / 2, 22, "0  \u2013  0", { fontFamily: "Consolas, monospace", fontSize: "30px", color: GOLD })
    .setOrigin(0.5)
    .setDepth(this.hudDepth);
  this.add
    .text(W / 2, 48, "Room " + this.roomCode, { fontFamily: FONT, fontSize: "12px", color: MUTED })
    .setOrigin(0.5)
    .setDepth(this.hudDepth);

  // Per-slot panels: slot 0 top-left, slot 1 top-right (mirror).
  this.hud = [this.buildHudPanel(0), this.buildHudPanel(1)];

  // Status line, bottom center.
  this.status = this.add
    .text(W / 2, ARENA_H - 16, "", { fontFamily: FONT, fontSize: "13px", color: MUTED })
    .setOrigin(0.5)
    .setDepth(this.hudDepth);

  // F-A: a voluntary in-UI Leave control so a player can quit a match without
  // closing the tab (which was the only escape). Same plumbing as the F1
  // char-select/gameover Leave: emit leave_room (frees the slot + notifies the
  // partner immediately) then route to the menu. _leaving stops the net-drop /
  // player_left handlers double-routing once we navigate. Unobtrusive bottom-left;
  // safe to restyle. setDepth keeps it above the foreground arena overlay.
  var scene = this;
  this.leaveBtn = makeButton(this, 64, ARENA_H - 22, "Leave", "#333040", "#4a4658", function () {
    scene._leaving = true;
    doLeaveToMenu(scene.socket);
  });
  this.leaveBtn.setDepth(this.hudDepth);
};

OnlineMatch.buildHudPanel = function (slot) {
  var left = slot === 0;
  var x = left ? 16 : ARENA_W - 16;
  var ox = left ? 0 : 1; // text origin x (left- vs right-aligned)
  var isYou = slot === this.ownSlot;
  var depth = this.hudDepth;
  var bg = this.add
    .rectangle(left ? 10 : ARENA_W - 10, 70, 190, 86, 0x0d0a14, 0.55)
    .setOrigin(left ? 0 : 1, 0)
    .setStrokeStyle(1, isYou ? 0xe8c268 : 0x45405a)
    .setDepth(depth);
  // F8: name the SEAT (Host/Guest), never "Player N" — "Player 1/2" are the
  // roster SKIN ids (player1 = Mage, player2 = Melee), so a bare "Player N" here
  // collides with the char-select skin picker (same confusion F7 fixed). The
  // sprite already shows which skin this seat chose; the label disambiguates the
  // seats (both players may pick the same skin). Via the F7 seatLabel helper.
  var name = this.add
    .text(x, 78, CS ? CS.seatLabel(slot, this.ownSlot) : (slot === 0 ? "Host" : "Guest") + (isYou ? "  \u2014 YOU" : ""), {
      fontFamily: FONT,
      fontSize: "14px",
      color: isYou ? GOLD : INK,
    })
    .setOrigin(ox, 0)
    .setDepth(depth);
  var hp = this.add
    .text(x, 100, "", { fontFamily: FONT, fontSize: "18px", color: ACCENT_HI })
    .setOrigin(ox, 0)
    .setDepth(depth);
  var ammo = this.add
    .text(x, 124, "", { fontFamily: "Consolas, monospace", fontSize: "13px", color: INK })
    .setOrigin(ox, 0)
    .setDepth(depth);
  // Boost charge bar (0..1). Background + fill; fill grows from the panel's edge.
  var barW = 150;
  var barX = left ? x : x - barW;
  var barBg = this.add.rectangle(barX, 148, barW, 8, 0x2a2733, 1).setOrigin(0, 0.5).setDepth(depth);
  // Fill is scaled horizontally (scaleX = charge) rather than resized, which is
  // the reliable way to grow a Shape from its left edge in Phaser 3.19.
  var barFill = this.add.rectangle(barX, 148, barW, 8, 0x4caf50, 1).setOrigin(0, 0.5).setDepth(depth);
  return { slot: slot, bg: bg, name: name, hp: hp, ammo: ammo, barBg: barBg, barFill: barFill, barW: barW };
};

// ---- slot helpers --------------------------------------------------------

// Characters by slot from the O7c handoff, defaulting to the per-slot roster id.
OnlineMatch.slotCharacters = function () {
  var out = ["player1", "player2"];
  var p = this.players;
  if (p) {
    for (var slot = 0; slot < 2; slot++) {
      var entry = Array.isArray(p) ? p[slot] : p[slot];
      if (entry && entry.character) out[slot] = entry.character;
    }
  }
  return out;
};

// The zero-connection shell frame: both players idle at their spawns, full
// hp/ammo, full boost, 0-0. Same shape as an interpolate() result.
OnlineMatch.idleFrame = function () {
  var chars = this.slotCharacters();
  return {
    tick: 0,
    players: [0, 1].map(function (slot) {
      var sp = MATCH_SPAWNS[slot];
      return {
        slot: slot,
        character: chars[slot],
        x: sp.x,
        y: sp.y,
        aim: DEFAULT_AIM[slot],
        hp: MATCH_MAX_HP,
        ammo: MATCH_MAX_AMMO,
        reloading: false,
        boost: 1,
        swingCooldownMs: 0, // F5b: ready (melee) / unused (mage)
        present: true,
        interpolated: false,
      };
    }),
    bullets: [],
    scores: [0, 0],
  };
};

// ---- snapshot intake + render loop --------------------------------------

OnlineMatch.onSnapshot = function (snap) {
  if (!snap || typeof snap !== "object") return;
  // F5b — detect swings off the RAW snapshot stream (seen once, in order), NOT
  // the interpolated render frame: the cooldown only ever decays on its own, so
  // any rising edge is a fresh swing, and a single dropped snapshot can't hide
  // it (the jump up is still an increase). Captures the swing's slot/aim at
  // swing time so the slash commits to the real hit direction.
  this.detectSwings(snap);
  // Append in arrival order with a client receive timestamp; prune the tail.
  this.snapBuffer.push({ t: this.clock(), snap: snap });
  if (IL) this.snapBuffer = IL.pruneBuffer(this.snapBuffer, this.clock(), BUFFER_KEEP_MS);
  if (this._waiting !== false) {
    this._waiting = false;
    this.setStatus(this.socket ? "In match \u2014 rendering server snapshots." : "", MUTED);
  }
};

// F5b — scan one RAW snapshot for per-slot swing rising edges and queue a slash
// effect for each. Pure decision (is-this-a-swing?) is CombatLogic; this only
// reads the stream and records the slot/aim to draw. Only an explicit melee
// character ever swings, so a mage (swingCooldownMs stays 0) never triggers.
OnlineMatch.detectSwings = function (snap) {
  if (!CL) return; // no module -> no slash fx (server still authoritative)
  var players = (snap && snap.players) || [];
  for (var i = 0; i < players.length; i++) {
    var p = players[i];
    if (!p || typeof p.slot !== "number") continue;
    var slot = p.slot;
    if (slot < 0 || slot > 1) continue;
    var cd = typeof p.swingCooldownMs === "number" ? p.swingCooldownMs : 0;
    var prev = this._lastSwingCd[slot];
    if (CL.isMelee(p.character) && CL.swingRisingEdge(prev, cd)) {
      this._swings.push({
        slot: slot,
        aim: typeof p.aim === "number" ? p.aim : DEFAULT_AIM[slot] || 0,
        t0: this.clock(),
      });
    }
    this._lastSwingCd[slot] = cd;
  }
};

// O7f: the server declared the match over. Transition BOTH sessions to the
// online-gameover scene, handing it the raw slot-indexed match_over payload (the
// gameover scene frames win/lose/tie by ownSlot via GameOverLogic) plus the live
// socket + room code + ownSlot so a rematch can re-arm within the SAME room.
// Guarded so a duplicate match_over (or a straggling snapshot) can't fire twice.
OnlineMatch.onMatchOver = function (data) {
  if (this._over) return;
  this._over = true;
  this.scene.start("OnlineGameOver", {
    matchOver: data || {},
    code: (data && data.code) || this.roomCode,
    players: this.players,
    settings: this.settings,
    socket: this.socket,
    ownSlot: this.ownSlot,
  });
};

OnlineMatch.update = function () {
  var frame;
  if (!IL || this.snapBuffer.length === 0) {
    // No interpolation module or no data yet: hold the static idle shell.
    frame = this.idleFrame();
  } else {
    var renderTime = this.clock() - IL.INTERP_DELAY_MS;
    var pair = IL.sampleBuffer(this.snapBuffer, renderTime);
    frame = IL.interpolate(pair.prev, pair.next, pair.alpha);
    if (!frame.players || frame.players.length === 0) frame = this.idleFrame();
  }
  this.renderFrame(frame);

  // O7e: AFTER rendering (so aim reads the own sprite's just-placed position),
  // push this frame's local input to the server. Render stays snapshot-only;
  // this only SENDS — the authoritative result arrives in the next snapshot.
  this.emitInputs();
};

// ---- O7e input capture ----------------------------------------------------

// Bind local keyboard + mouse to the server's input contract. Pure mapping
// decisions live in InputLogic (input-logic.js); this is only Phaser glue:
// read live key objects / the pointer and call the module. Attaching is safe
// with no socket (the emits are guarded) so the offline shell still works.
OnlineMatch.attachInput = function () {
  var scene = this;
  var kb = this.input.keyboard;

  // Movement keys: WASD + arrow keys both drive the same directions; Space is
  // the held BOOST intent (O6b). createCursorKeys() gives up/down/left/right
  // (+ .space); the WASD + a dedicated SPACE key are added alongside.
  this._cursors = kb.createCursorKeys();
  this._wasd = kb.addKeys({ W: "W", A: "A", S: "S", D: "D" });
  this._space = kb.addKey(Phaser.Input.Keyboard.KeyCodes.SPACE);

  // Reload is a keyboard EDGE action. Route every keydown through the pure
  // classifier so the key choice (ENTER, mirroring local main.js) lives in the
  // module; fire once per press.
  // F5b: reload is a MAGE-only control. A melee player's ENTER is ignored
  // client-side (the server also rejects it) so we never send dead input.
  kb.on("keydown", function (ev) {
    if (!scene.socket || !IN) return;
    if (IN.classifyKey(ev.key) !== "reload") return;
    if (scene.myControls && !scene.myControls.reload) return;
    scene.socket.emit("player_reload");
  });

  // Mouse: track the pointer in WORLD coords (same space as the sprites, so the
  // aim angle equals the server's screen-space atan2 under Scale.FIT's uniform
  // scale — see input-logic.js aimAngle). Record on move AND on down.
  function trackPointer(pointer) {
    scene._pointer.x = pointer.worldX;
    scene._pointer.y = pointer.worldY;
    scene._haveAim = true;
  }
  this.input.on("pointermove", trackPointer);
  this.input.on("pointerdown", function (pointer) {
    trackPointer(pointer);
    // Per-click fire: emit immediately, then held-repeat kicks in from update().
    scene._firing = true;
    scene._lastFireAt = scene.clock();
    if (scene.socket) scene.socket.emit("player_fire");
  });
  this.input.on("pointerup", function () {
    scene._firing = false;
  });
};

// Read the live key objects into the plain map InputLogic.movementPayload wants.
OnlineMatch.readKeys = function () {
  var c = this._cursors || {};
  var w = this._wasd || {};
  function down(k) {
    return !!(k && k.isDown);
  }
  return {
    w: down(w.W),
    a: down(w.A),
    s: down(w.S),
    d: down(w.D),
    up: down(c.up),
    down: down(c.down),
    left: down(c.left),
    right: down(c.right),
    space: down(this._space) || down(c.space),
  };
};

// Emit this frame's local input to the server, per the FLAGGED cadences above.
// Send-only: no local movement/combat is simulated from these.
OnlineMatch.emitInputs = function () {
  if (!this.socket || !IN) return;
  var now = this.clock();

  // --- movement + boost: send-on-change, plus a heartbeat while intent held ---
  // F5b: boost (SPACE) is a MELEE-only control. For a mage we drop the SPACE key
  // before mapping so player_input never carries boost:true (the server rejects
  // a mage's boost anyway — this keeps the sent payload honest).
  var keys = this.readKeys();
  if (this.myControls && !this.myControls.boost) keys.space = false;
  var payload = IN.movementPayload(keys);
  var changed = !IN.payloadsEqual(payload, this._lastInputPayload);
  var active = IN.hasIntent(payload);
  if (changed || (active && now - this._lastInputSentAt >= INPUT_HEARTBEAT_MS)) {
    this.socket.emit("player_input", payload);
    this._lastInputPayload = payload;
    this._lastInputSentAt = now;
  }

  // --- aim: throttled ~30Hz, relative to the OWN sprite's current position ----
  if (this._haveAim && now - this._lastAimSentAt >= AIM_MIN_INTERVAL_MS) {
    var own = this.pSprites[this.ownSlot];
    if (own) {
      var a = IN.aimAngle(this._pointer.x, this._pointer.y, own.x, own.y);
      this.socket.emit("player_aim", { a: a });
      this._lastAimSentAt = now;
    }
  }

  // --- fire: held-repeat (the per-click emit happens on pointerdown) ----------
  if (this._firing && now - this._lastFireAt >= FIRE_REPEAT_MS) {
    this.socket.emit("player_fire");
    this._lastFireAt = now;
  }
};

// Render one frame (interpolated or idle) — purely from the frame data.
OnlineMatch.renderFrame = function (frame) {
  var bySlot = {};
  (frame.players || []).forEach(function (p) {
    bySlot[p.slot] = p;
  });

  for (var slot = 0; slot < 2; slot++) {
    var spr = this.pSprites[slot];
    var p = bySlot[slot];
    if (!p || !p.present) {
      spr.setVisible(false);
      this.renderHudPanel(slot, null);
      continue;
    }
    spr.setVisible(true).setPosition(p.x, p.y);
    // Face the aim direction (cos(aim) < 0 => looking left).
    spr.setFlipX(Math.cos(p.aim) < 0);
    // Walk when moving between frames, idle otherwise (no movement sim — this
    // is purely a visual read of the interpolated position delta).
    var last = this._lastPos[slot];
    var moving = last && Math.abs(p.x - last.x) + Math.abs(p.y - last.y) > 0.4;
    var walkKey = matchWalkKey(p.character); // F14: mage -> mago, melee -> carinha
    var idleFrameIdx = matchIdleFrame(p.character);
    // Phaser 3.19: read the current anim key off `currentAnim` (no getName()).
    var curKey = spr.anims.currentAnim ? spr.anims.currentAnim.key : null;
    if (moving) {
      if (!spr.anims.isPlaying || curKey !== walkKey) spr.play(walkKey, true);
    } else {
      spr.anims.stop();
      spr.setFrame(idleFrameIdx);
    }
    this._lastPos[slot] = { x: p.x, y: p.y };
    this.renderHudPanel(slot, p);
  }

  this.renderAim(frame.players || []);
  // F5b: melee swing slashes (queued in detectSwings off the raw stream).
  this.drawSwings();
  // F3: bullets face their travel direction. A bullet flies straight along the
  // aim it was fired with; the snapshot carries only {slot,x,y}, so we read the
  // owning slot's current aim (that direction for the star's whole ~400ms life).
  this.renderBullets(frame.bullets || [], bySlot);

  var s = frame.scores || [];
  this.scoreText.setText((s[0] || 0) + "  \u2013  " + (s[1] || 0));
};

OnlineMatch.renderHudPanel = function (slot, p) {
  var h = this.hud[slot];
  if (!h) return;
  if (!p) {
    h.hp.setText("\u2014");
    h.ammo.setText("waiting\u2026");
    h.barBg.setVisible(false);
    h.barFill.setVisible(false).scaleX = 0;
    return;
  }
  var hp = Math.max(0, Math.min(MATCH_MAX_HP, p.hp));
  h.hp.setText(repeatChar("\u2665", hp) + repeatChar("\u2661", MATCH_MAX_HP - hp));

  // F5b — the panel adapts to THIS slot's CHARACTER (not its slot): a mage shows
  // ammo + a reload indicator and no boost bar; a melee shows a swing-cooldown
  // readout + the boost bar and no ammo. CL may be null (offline shell / module
  // not loaded) -> fall back to the mage layout (the server default).
  var hud = CL ? CL.hudFor(p.character) : { ammo: true, reload: true, boostBar: false, swingCooldown: false };
  var isYou = slot === this.ownSlot;

  if (hud.swingCooldown) {
    // MELEE: swing readiness from swingCooldownMs (ready at 0, else recharging).
    var cd = typeof p.swingCooldownMs === "number" ? p.swingCooldownMs : 0;
    if (cd > 0) {
      h.ammo.setText("SWING " + (cd / 1000).toFixed(1) + "s").setColor(MUTED);
    } else {
      h.ammo.setText("SWING READY").setColor(GOLD);
    }
  } else if (p.reloading) {
    // MAGE reloading.
    h.ammo.setText("RELOADING\u2026").setColor(GOLD);
  } else {
    // MAGE ammo + (for the LOCAL player) a reload affordance when below a clip,
    // closing the "no reload indicator" gap — reload is ENTER (input-logic.js).
    var txt = "AMMO " + Math.max(0, p.ammo) + "/" + MATCH_MAX_AMMO;
    if (isYou && hud.reload && p.ammo < MATCH_MAX_AMMO) txt += "  [ENTER]";
    h.ammo.setText(txt).setColor(INK);
  }

  // Boost bar: MELEE only. Width scales with the 0..1 charge; gold+full when
  // ready to dash. For a mage the bar is hidden entirely (it never boosts).
  if (hud.boostBar) {
    var frac = Math.max(0, Math.min(1, p.boost));
    h.barBg.setVisible(true);
    h.barFill.setVisible(true);
    h.barFill.scaleX = frac;
    h.barFill.setFillStyle(frac >= 1 ? 0xe8c268 : 0x4caf50, 1);
  } else {
    h.barBg.setVisible(false);
    h.barFill.setVisible(false);
  }
};

OnlineMatch.renderAim = function (players) {
  var g = this.aimGfx;
  g.clear();
  var self = this;
  players.forEach(function (p) {
    if (!p.present) return;
    var you = p.slot === self.ownSlot;
    var color = p.slot === 0 ? 0xe8c268 : 0xe74c3c;
    var len = 34;
    var ex = p.x + Math.cos(p.aim) * len;
    var ey = p.y + Math.sin(p.aim) * len;
    g.lineStyle(you ? 3 : 2, color, you ? 0.95 : 0.7);
    g.beginPath();
    g.moveTo(p.x, p.y - 18); // start near the sprite's torso, not its feet
    g.lineTo(ex, ey - 18);
    g.strokePath();
    g.fillStyle(color, 1);
    g.fillCircle(ex, ey - 18, 3);
  });
};

// F5b — draw the live melee swing slashes and age them out. Each queued swing
// (detectSwings) is a frontal ARC toward the swing-time aim, out to SWING_RANGE,
// fading over SWING_FX_MS. It's ANCHORED to the swinger's CURRENT rendered
// sprite position (so the slash stays attached to the attacker) but keeps the
// aim captured at swing time (so it commits to the real hit direction). Drawn
// for BOTH slots — your own and the opponent's. FLAGGED (visual choice).
OnlineMatch.drawSwings = function () {
  var g = this.swingGfx;
  if (!g) return;
  g.clear();
  if (!this._swings || this._swings.length === 0) return;
  var now = this.clock();
  var half = CL ? CL.SWING_HALF_ANGLE : Math.PI / 3;
  var r = CL ? CL.SWING_RANGE : 70;
  var kept = [];
  for (var i = 0; i < this._swings.length; i++) {
    var sw = this._swings[i];
    var age = now - sw.t0;
    if (age >= SWING_FX_MS) continue; // expired -> drop
    kept.push(sw);
    var spr = this.pSprites[sw.slot];
    if (!spr || !spr.visible) continue;
    var x = spr.x;
    var y = spr.y - 18; // torso height, matching the aim line
    var frac = 1 - age / SWING_FX_MS; // 1 at birth -> 0 at expiry
    var color = sw.slot === 0 ? 0xe8c268 : 0xe74c3c;
    // Filled sector + a bright leading arc edge for the slash read.
    g.fillStyle(color, 0.35 * frac);
    g.slice(x, y, r, sw.aim - half, sw.aim + half, false);
    g.fillPath();
    g.lineStyle(2, color, 0.9 * frac);
    g.beginPath();
    g.arc(x, y, r, sw.aim - half, sw.aim + half, false);
    g.strokePath();
  }
  this._swings = kept;
};

OnlineMatch.renderBullets = function (bullets, playersBySlot) {
  // Grow the pool as needed; reuse + hide the rest (bullets are short-lived).
  for (var i = 0; i < Math.max(bullets.length, this.bulletPool.length); i++) {
    var spr = this.bulletPool[i];
    if (i < bullets.length) {
      if (!spr) {
        spr = this.add.image(-20, -20, "starblue").setScale(0.17).setDepth(11);
        this.bulletPool[i] = spr;
      }
      spr.setVisible(true).setPosition(bullets[i].x, bullets[i].y);
      // F3: orient the star to its flight direction = its shooter's aim (radians,
      // screen-space atan2, same frame as the server). The -55rad offset is the
      // EXACT local art offset (frozen main.js Bullet.fire, L125) so the online
      // star sits at the identical angle the local game draws.
      var owner = playersBySlot ? playersBySlot[bullets[i].slot] : null;
      var baim = owner && typeof owner.aim === "number" ? owner.aim : 0;
      spr.rotation = baim - 55;
    } else if (spr) {
      spr.setVisible(false);
    }
  }
};

OnlineMatch.setStatus = function (text, color) {
  if (!this.status) return;
  this.status.setText(text || "");
  if (color) this.status.setColor(color);
};

function repeatChar(ch, n) {
  var s = "";
  for (var i = 0; i < n; i++) s += ch;
  return s;
}

// -------------------------------------------------------------------------
// O7f — Match outcome + rematch.
//
// Reached from OnlineMatch on `match_over`. Shows the result framed by OUR OWN
// SLOT — VICTORY / DEFEAT / DRAW (the null-winner tie is a first-class case, not
// a blank) — plus the final per-slot scores. A "Rematch" control re-arms
// readiness WITHIN THE SAME ROOM: it reuses the live socket + room code + ownSlot
// and returns BOTH would-be players to char-select (O7c) with NO fresh
// connect/create/join. "Back to menu" leaves to the chooser.
//
// All the win/lose/tie + score-line + rematch-target decisions are the pure
// GameOverLogic module (gameover-logic.js); this scene is only Phaser glue.
//
// SERVER REENTRANCY (O6d, landed): "Rematch" emits a dedicated `rematch` event
// that returns the FINISHED room to "lobby" (clears picks/readiness, drops the
// finished scores; sim.startMatch re-seeds everything, scores -> 0). EITHER
// player's rematch re-arms the room; both must then re-pick + re-confirm, and
// the existing player_ready/both_ready re-fires startMatch for match #2 — all
// within the SAME room, no reconnect/re-create/re-join.
// -------------------------------------------------------------------------
var GO = (typeof window !== "undefined" && window.GameOverLogic) || null;

// Outcome -> headline color.
var OUTCOME_COLOR = { win: "#6ec071", lose: "#e86a6a", tie: GOLD };

var OnlineGameOver = new Phaser.Scene("OnlineGameOver");

OnlineGameOver.init = function (data) {
  this.matchOver = (data && data.matchOver) || {};
  this.roomCode = (data && data.code) || "?????";
  this.players = data && data.players;
  this.settings = data && data.settings;
  this.socket = data && data.socket;
  this.ownSlot = data && typeof data.ownSlot === "number" ? data.ownSlot : 0;
  // F6: have WE accepted a rematch and are now waiting on the other player? Until
  // the server confirms BOTH accepted (rematch_ready) we stay on this screen.
  this.waiting = false;
  this._leaving = false; // F-B: set once we commit to a transition (rematch / menu)
  // F8: the chosen skin per slot, so the final-score rows can read "Host
  // (Player 1 · Mage)" etc. — seats named Host/Guest (never a bare "Player N"
  // that collides with the skin picker), qualified by the picked skin.
  var players = this.players;
  var chars = [0, 1].map(function (slot) {
    var entry = players && players[slot];
    return entry && typeof entry.character === "string" ? entry.character : null;
  });
  this.characters = chars;
  // The render-ready, own-slot-framed result model (win/lose/tie + score lines).
  this.model = GO
    ? GO.resultModel(this.matchOver, this.ownSlot, chars)
    : { outcome: "tie", headline: "MATCH OVER", subline: "", scores: [0, 0], scoreLines: [] };
};

OnlineGameOver.create = function () {
  var scene = this;
  var W = this.scale.width;
  var H = this.scale.height;
  this.cameras.main.setBackgroundColor("#141020");

  var m = this.model;

  // ---- headline (VICTORY / DEFEAT / DRAW) -------------------------------
  this.add
    .text(W / 2, 120, m.headline, {
      fontFamily: FONT,
      fontSize: "72px",
      color: OUTCOME_COLOR[m.outcome] || GOLD,
    })
    .setOrigin(0.5);
  this.add
    .text(W / 2, 182, m.subline || "", { fontFamily: FONT, fontSize: "18px", color: MUTED })
    .setOrigin(0.5);

  // ---- final scores, by slot -------------------------------------------
  this.add
    .text(W / 2, 250, "FINAL SCORE", { fontFamily: FONT, fontSize: "15px", color: MUTED, letterSpacing: 3 })
    .setOrigin(0.5);
  var lines = m.scoreLines || [];
  var rowY = 290;
  lines.forEach(function (line) {
    var color = line.isWinner ? GOLD : line.isYou ? INK : "#b9b0c6";
    scene.add
      .text(W / 2 - 150, rowY, line.label, { fontFamily: FONT, fontSize: "20px", color: color })
      .setOrigin(0, 0.5);
    scene.add
      .text(W / 2 + 150, rowY, String(line.score), {
        fontFamily: "Consolas, monospace",
        fontSize: "26px",
        color: color,
      })
      .setOrigin(1, 0.5);
    if (line.isWinner) {
      scene.add
        .text(W / 2 + 175, rowY, "\u2605", { fontFamily: FONT, fontSize: "20px", color: GOLD })
        .setOrigin(0, 0.5);
    }
    rowY += 42;
  });

  // ---- controls ---------------------------------------------------------
  this.rematchBtn = makeButton(this, W / 2, 470, "Rematch", OK, "#6ec071", function () {
    scene.doRematch();
  });
  // Back-to-menu is also a leave: F6(1) — a player who declines the rematch must
  // not strand the other. leave_room notifies the partner (who, if they were
  // waiting on the rematch, is routed to the menu too), then we navigate.
  this.backBtn = makeButton(this, W / 2, 535, "Back to menu", "#333040", "#4a4658", function () {
    doLeaveToMenu(scene.socket);
  });

  // ---- status line ------------------------------------------------------
  this.status = this.add
    .text(W / 2, H - 28, "", { fontFamily: FONT, fontSize: "14px", color: MUTED, align: "center", wordWrap: { width: W - 140 } })
    .setOrigin(0.5);

  if (this.socket) {
    // F6(1): the rematch handshake. We asked (waiting) -> advance only when the
    // server confirms BOTH accepted (rematch_ready). Until then we hold here.
    var onReady = function () {
      // F-B: advancing to the rematch is a transition; mark it so a same-frame
      // player_left (deferred shutdown keeps onLeft live a frame) can't route us to
      // the menu instead of into char-select.
      if (scene._leaving) return;
      scene._leaving = true;
      scene.enterRematch();
    };
    // F6(1)/(2): the partner left/disconnected. If we were waiting on the
    // rematch, or it was a hard disconnect, route to the menu (don't strand us);
    // otherwise keep the score readable but disable the now-impossible rematch.
    var onLeft = function (data) {
      // F-B: if we have already committed to a transition (rematch_ready accepted,
      // or an earlier route-out), ignore a straggling player_left — same deferred-
      // shutdown race as onReady above, in the other direction.
      if (scene._leaving) return;
      var reason = (data && data.reason) || "disconnect";
      var act = NF
        ? NF.gameoverPartnerLeftAction(reason, scene.waiting)
        : { route: "menu", notice: "Your opponent left." };
      if (act.route === "menu") {
        scene._leaving = true;
        scene.setStatus(act.notice || "", BAD);
        routeToMenu(act.notice || null);
        return;
      }
      if (act.disableRematch) setButtonEnabled(scene.rematchBtn, false);
      scene.setStatus(act.status || "Your opponent left \u2014 rematch unavailable.", BAD);
    };
    // Make the handshake legible: when the OTHER player has accepted but we
    // haven't yet, nudge us to accept too. (Purely informational — the gate is
    // the server's; old clients simply ignore rematch_state.)
    var onRematchState = function (data) {
      var acc = data && data.accepted;
      if (!Array.isArray(acc) || scene.waiting) return;
      var other = scene.ownSlot === 0 ? 1 : 0;
      if (acc[other] && !acc[scene.ownSlot]) {
        scene.setStatus("Your opponent wants a rematch \u2014 press Rematch to accept.", OK);
      }
    };
    this.socket.on("rematch_ready", onReady);
    this.socket.on("rematch_state", onRematchState);
    this.socket.on("player_left", onLeft);
    this.events.once("shutdown", function () {
      scene.socket.off("rematch_ready", onReady);
      scene.socket.off("rematch_state", onRematchState);
      scene.socket.off("player_left", onLeft);
    });
  } else {
    setButtonEnabled(this.rematchBtn, false);
    this.setStatus("Offline preview \u2014 no connection to rematch.", MUTED);
  }

  console.log("O7f gameover:", m.outcome, "room", this.roomCode, "ownSlot", this.ownSlot, "scores", m.scores);
};

// Rematch (F6 both-accept): clicking Rematch RECORDS our acceptance with the
// server and WAITS — it does NOT advance to char-select. The scene advances only
// when the server confirms the OTHER player also accepted (rematch_ready ->
// enterRematch). This is the fix for the O7f strand where one Rematch + one
// Back-to-menu left the accepter alone in char-select.
OnlineGameOver.doRematch = function () {
  if (this.waiting) return; // already accepted — one emit, then wait
  // Still validate we CAN rematch without a reconnect (reuses the O7f rule).
  var target = GO
    ? GO.rematchTarget({ socket: this.socket, code: this.roomCode, ownSlot: this.ownSlot })
    : null;
  if (!target || !this.socket) {
    this.setStatus("Can't rematch \u2014 connection lost. Back to menu to start over.", BAD);
    setButtonEnabled(this.rematchBtn, false);
    return;
  }
  this.waiting = true;
  var act = NF ? NF.rematchClickAction() : { emit: "rematch", status: "Waiting for your opponent\u2026" };
  if (act.emit) this.socket.emit(act.emit);
  // Lock the button into a waiting state; the OTHER player still has to accept.
  setButtonEnabled(this.rematchBtn, false);
  if (this.rematchBtn) this.rematchBtn.setText("Waiting\u2026");
  this.setStatus(act.status || "Rematch requested \u2014 waiting for your opponent\u2026", OK);
};

// enterRematch: the server confirmed BOTH players accepted (rematch_ready). NOW
// advance to char-select (O7c), reusing the SAME socket + room code + ownSlot —
// no reconnect, no new room. The room is already re-armed to the lobby server
// side, so each player re-picks + re-confirms to drive match #2 via both_ready.
OnlineGameOver.enterRematch = function () {
  var target = GO
    ? GO.rematchTarget({ socket: this.socket, code: this.roomCode, ownSlot: this.ownSlot })
    : null;
  if (!target) {
    // Context lost between accept and confirm — bounce to the menu rather than
    // start a scene with no socket.
    routeToMenu("Couldn't start the rematch \u2014 returning to the menu.");
    return;
  }
  this.scene.start(target.scene, {
    code: target.code,
    socket: target.socket,
    ownSlot: target.ownSlot,
  });
};

OnlineGameOver.setStatus = function (text, color) {
  if (!this.status) return;
  this.status.setText(text || "");
  if (color) this.status.setColor(color);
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
  scene: [OnlineLobby, OnlineCharSelect, OnlineMatch, OnlineGameOver],
};

new Phaser.Game(config);
