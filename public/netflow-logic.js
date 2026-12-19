// F1 + F6 — pure, DOM/socket-free routing decisions for leaving a room, a
// partner going away, and the rematch handshake.
//
// Same split as lobby-logic.js / charselect-logic.js / gameover-logic.js: every
// non-visual decision the online scenes make about WHERE a player goes (and the
// notice they carry) lives here so qa can unit-test it headless (no browser).
// The Phaser/socket scenes in online.js are only glue on top of these.
//
// THREE surfaces, one shared idea — "survivor-notify + route-to-menu":
//   1. The LOCAL player chooses Leave/Back from a pre-match screen  -> leaveAction
//   2. The PARTNER leaves/disconnects and we are the survivor       -> survivorAction
//      (gameover has a softer variant that can stay on the score)   -> gameoverPartnerLeftAction
//   3. Rematch handshake on the gameover screen (both must accept)  -> rematch* actions
//
// The menu page (index.html) reads a one-shot notice from sessionStorage under
// NOTICE_KEY; online.js writes it before navigating. arena.js reads the same key
// — keep the literal in step across the three files.
//
// Dual-mode: classic <script> -> window.NetFlowLogic; require() in Node.
(function (root, factory) {
  var api = factory();
  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  } else {
    root.NetFlowLogic = api;
  }
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  var MENU_URL = "index.html"; // the main chooser/menu
  var NOTICE_KEY = "lda_notice"; // sessionStorage key for the one-shot bounce notice

  // partnerGoneMessage(reason) -> the notice shown on the menu after the survivor
  // is bounced back. reason is the server's player_left.reason: "disconnect" (the
  // connection dropped) or "left" (they intentionally left / backed out). Any
  // other / missing value degrades to the neutral "left" wording.
  function partnerGoneMessage(reason) {
    if (reason === "disconnect") return "Your opponent disconnected — returning to the menu.";
    return "Your opponent left the room — returning to the menu.";
  }

  // survivorAction(reason) -> what a surviving player does when the partner goes
  // away during an ACTIVE coordination phase (char-select pre-match, or an
  // in-progress match): always route to the menu with an explanatory notice.
  // There is nothing to stay for — you cannot play, pick or ready alone — so a
  // status line that leaves you stuck is exactly the F1/F6 bug. Route out.
  function survivorAction(reason) {
    return { route: "menu", url: MENU_URL, notice: partnerGoneMessage(reason) };
  }

  // leaveAction() -> what happens when the LOCAL player chooses Leave/Back from a
  // pre-match screen (lobby or char-select) or Back-to-menu on gameover: emit
  // `leave_room` so the server frees the slot + notifies the partner immediately
  // (the disconnect handler is only the backstop), then go to the menu. No notice
  // — the player chose this, so the menu needs no explanation.
  function leaveAction() {
    return { emit: "leave_room", route: "menu", url: MENU_URL, notice: null };
  }

  // connectionLostAction() -> what the LOCAL player does when OUR OWN socket drops
  // (disconnect / connect_error), e.g. mid-match. socket.io reconnects with a NEW
  // id and the server already tore our slot/room down on the drop, so there is
  // nothing to resume — route to the menu with a notice rather than freeze on the
  // last snapshot behind a status line. Distinct from survivorAction /
  // partnerGoneMessage: this is OUR connection failing, not the opponent leaving.
  function connectionLostAction() {
    return {
      route: "menu",
      url: MENU_URL,
      notice: "Lost the connection to the server \u2014 returning to the menu.",
    };
  }

  // --- rematch handshake (gameover) -----------------------------------------
  // The local player's side of the both-accept gate. Clicking Rematch does NOT
  // advance to char-select; it records acceptance with the server and waits. The
  // scene advances only when the server confirms BOTH accepted (rematch_ready).

  // rematchClickAction() -> emit the accept and enter the waiting state. The
  // button should lock so a double-click can't double-emit (harmless server-side
  // — recordAccept is idempotent — but the UI should read "waiting").
  function rematchClickAction() {
    return {
      emit: "rematch",
      waiting: true,
      status: "Rematch requested \u2014 waiting for your opponent\u2026",
    };
  }

  // rematchReadyAction() -> the server confirmed both players accepted: advance
  // to char-select (O7c), reusing the same socket/code/slot (resolved by the
  // scene via GameOverLogic.rematchTarget, which also guards a torn-down socket).
  function rematchReadyAction() {
    return { route: "charselect", scene: "OnlineCharSelect" };
  }

  // gameoverPartnerLeftAction(reason, waiting) -> what the gameover scene does
  // when the partner leaves. The softer variant of survivorAction:
  //   - a DISCONNECT (any time) -> route to menu (F6(2): survivor out on any
  //     disconnect);
  //   - a graceful leave while we are WAITING on a rematch we can no longer get
  //     -> route to menu (F6(1): the backer-out must not strand the accepter);
  //   - a graceful leave while merely viewing the score -> STAY so the final
  //     score is still readable, just disable the now-impossible rematch.
  function gameoverPartnerLeftAction(reason, waiting) {
    if (reason === "disconnect" || waiting) {
      return { route: "menu", url: MENU_URL, notice: partnerGoneMessage(reason) };
    }
    return {
      route: "stay",
      disableRematch: true,
      status: "Your opponent left \u2014 rematch unavailable. Back to menu to play again.",
    };
  }

  return {
    MENU_URL: MENU_URL,
    NOTICE_KEY: NOTICE_KEY,
    partnerGoneMessage: partnerGoneMessage,
    survivorAction: survivorAction,
    leaveAction: leaveAction,
    connectionLostAction: connectionLostAction,
    rematchClickAction: rematchClickAction,
    rematchReadyAction: rematchReadyAction,
    gameoverPartnerLeftAction: gameoverPartnerLeftAction,
  };
});
