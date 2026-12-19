// O7c — pure, DOM/socket-free character-select + settings logic.
//
// Same split as lobby-logic.js: every non-visual decision the char-select
// scene makes lives here so qa can unit-test it headless (no browser). The
// Phaser/socket scene is only glue on top of these.
//
// OWN-SLOT MODEL (important): the server is slot-indexed and sends NO socket
// ids. A client learns its own slot from the ROOM LIFECYCLE, not from socket
// id: the session that ran create_room is slot 0 (host); the session that ran
// join_room is slot 1. O7b carries that forward into this scene as `ownSlot`.
// Slot 0 is always the host (matches server/rooms.js: sockets[0] is the host).
//
// Dual-mode: classic <script> -> window.CharSelectLogic; require() in Node.
(function (root, factory) {
  var api = factory();
  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  } else {
    root.CharSelectLogic = api;
  }
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  var MAX_PLAYERS = 2;
  var VALID_CHARACTERS = ["player1", "player2"]; // mirrors server ROSTER ids

  // Server's DEFAULT_SETTINGS (server/rooms.js) — the baseline both sides show
  // before any settings_updated arrives. Mirrored, server stays authoritative.
  var DEFAULT_SETTINGS = { targetScore: 5, timeLimitMs: 60000 };

  // Score step/bounds mirror the LOCAL game (public/start.js: step 5, 0..60).
  var SCORE_STEP = 5;
  var SCORE_MIN = 0;
  var SCORE_MAX = 60;
  // Time cycle mirrors the local relogio click (start.js changetime): +30s each
  // step, wrapping 180s -> 0s. Server accepts any timeLimitMs >= 0.
  var TIME_STEP = 30000;
  var TIME_MAX = 180000;

  // --- own-slot / host predicates ----------------------------------------

  // isHost(ownSlot) -> true only for slot 0. The single source of the
  // host-only settings gate; non-host (slot 1, or anything not 0) is false.
  function isHost(ownSlot) {
    return ownSlot === 0;
  }

  // ownSlotForRole(role) -> the slot a lobby role maps to. "create"/"host" -> 0,
  // "join"/"guest" -> 1. Keeps the O7b-lifecycle -> slot rule in one tested place.
  function ownSlotForRole(role) {
    if (role === "create" || role === "host") return 0;
    if (role === "join" || role === "guest") return 1;
    return null;
  }

  function isValidCharacter(id) {
    return VALID_CHARACTERS.indexOf(id) !== -1;
  }

  // --- seat vs. skin labels (F7 fix) ---------------------------------------
  //
  // THE BUG THE USER SAW: the scene used to label the two SEATS "Player 1
  // (host)" / "Player 2" AND label the two skin-pick buttons "Player 1" /
  // "Player 2" — but those are the roster SKIN ids (player1 = Mage, player2 =
  // Melee; server/sim.js roleOf). So when, e.g., the HOST (seat "Player 1")
  // picks the player2 skin, the panel titled "Player 1 (host)" correctly shows
  // the player2 character. The render is right and per-slot, but the shared
  // word "Player 1/2" made it read as "the character changed for the owner."
  // Fix: seats are named HOST / GUEST, never "Player N", so a seat label can
  // never collide with a skin name again. These are pure so the rule is tested.
  var SEAT_NAMES = ["Host", "Guest"]; // index == slot
  function seatName(slot) {
    return SEAT_NAMES[slot] || "Seat " + (slot + 1);
  }
  // seatLabel(slot, ownSlot) -> the panel title: the seat name plus a YOU tag on
  // the viewer's own seat. Deliberately contains no "Player N" skin wording.
  function seatLabel(slot, ownSlot) {
    return seatName(slot) + (slot === ownSlot ? " \u2014 YOU" : "");
  }
  // skinLabel(id) -> human name for a roster skin, including its asymmetric
  // combat role, so the pick buttons/panels read as fighters, not seats.
  var SKIN_LABELS = { player1: "Player 1 \u00b7 Mage", player2: "Player 2 \u00b7 Melee" };
  function skinLabel(id) {
    return SKIN_LABELS[id] || id;
  }

  // --- character_selected payload -> per-slot display state ----------------

  // toSlotDisplay(payload, ownSlot) -> a FIXED-LENGTH (MAX_PLAYERS) array of
  // normalized per-slot view-models, indexed by slot:
  //   { slot, present, character, ready, isYou, isHost }
  // Rendering is always BY SLOT (never by socket id). Duplicate picks are
  // preserved as-is — if both slots chose "player1", both come back "player1"
  // (no exclusivity, matching the server). Missing/partial payloads degrade to
  // empty slots rather than throwing.
  function toSlotDisplay(payload, ownSlot) {
    var players = payload && Array.isArray(payload.players) ? payload.players : [];
    var bySlot = {};
    players.forEach(function (p) {
      if (p && typeof p.slot === "number") bySlot[p.slot] = p;
    });
    var out = [];
    for (var s = 0; s < MAX_PLAYERS; s++) {
      var p = bySlot[s];
      out.push({
        slot: s,
        present: !!p,
        character: p && typeof p.character === "string" ? p.character : null,
        ready: !!(p && p.ready),
        isYou: s === ownSlot,
        isHost: s === 0,
      });
    }
    return out;
  }

  // bothReady(slots) -> true when both slots are present, each has a character
  // and each is ready. Advisory only (the server's both_ready event is
  // authoritative) — handy for driving the local "waiting for opponent" copy.
  function bothReady(slots) {
    if (!Array.isArray(slots) || slots.length < MAX_PLAYERS) return false;
    return slots.every(function (s) {
      return s && s.present && !!s.character && s.ready === true;
    });
  }

  // --- host settings controls (pure value transforms) ---------------------

  function stepScore(current, dir) {
    var base = typeof current === "number" && isFinite(current) ? current : DEFAULT_SETTINGS.targetScore;
    var n = base + (dir < 0 ? -SCORE_STEP : SCORE_STEP);
    if (n < SCORE_MIN) n = SCORE_MIN;
    if (n > SCORE_MAX) n = SCORE_MAX;
    return n;
  }

  // cycleTime(ms) -> next time-limit in the local relogio cycle: +30s, wrapping
  // past 180s back to 0 (0 == "no limit").
  function cycleTime(ms) {
    var base = typeof ms === "number" && isFinite(ms) && ms >= 0 ? ms : DEFAULT_SETTINGS.timeLimitMs;
    return base >= TIME_MAX ? 0 : base + TIME_STEP;
  }

  // settingsValid(settings) -> does a settings object satisfy the server's
  // set_settings contract (targetScore 0..60, timeLimitMs >= 0)? Used to guard
  // the host UI before emitting; the server re-validates regardless.
  function settingsValid(settings) {
    if (!settings || typeof settings !== "object") return false;
    var t = settings.targetScore;
    var m = settings.timeLimitMs;
    if (typeof t !== "number" || !isFinite(t) || t < 0 || t > 60) return false;
    if (typeof m !== "number" || !isFinite(m) || m < 0) return false;
    return true;
  }

  // formatTime(ms) -> short label for the HUD ("60s" / "No limit").
  function formatTime(ms) {
    if (typeof ms !== "number" || !isFinite(ms) || ms <= 0) return "No limit";
    return Math.round(ms / 1000) + "s";
  }

  return {
    MAX_PLAYERS: MAX_PLAYERS,
    VALID_CHARACTERS: VALID_CHARACTERS,
    DEFAULT_SETTINGS: DEFAULT_SETTINGS,
    isHost: isHost,
    ownSlotForRole: ownSlotForRole,
    isValidCharacter: isValidCharacter,
    seatName: seatName,
    seatLabel: seatLabel,
    skinLabel: skinLabel,
    toSlotDisplay: toSlotDisplay,
    bothReady: bothReady,
    stepScore: stepScore,
    cycleTime: cycleTime,
    settingsValid: settingsValid,
    formatTime: formatTime,
  };
});
