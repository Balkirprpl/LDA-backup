// F5b — pure, DOM/socket/Phaser-free ASYMMETRIC-COMBAT decision logic (client).
//
// Same split as lobby-logic.js / charselect-logic.js / interp-logic.js /
// input-logic.js: every non-visual DECISION the online MATCH scene makes about
// each player's asymmetric kit lives here, so qa can unit-test it headless (no
// browser). The Phaser/DOM/socket glue (OnlineMatch in online.js) only reads
// live snapshots / key state and calls these functions; the drawing itself
// stays in online.js.
//
// Behaviour keys off each player's SELECTED CHARACTER, never the slot — this is
// the CLIENT mirror of the server's F5a model (server/sim.js), so two mages or
// two melee are valid matches:
//   - 'player1' / 'player1big'  => MAGE  : HUD shows ammo + a reload indicator;
//     controls are fire (left-click) + reload (ENTER); NO boost.
//   - 'player2' / 'player2big'  => MELEE : HUD shows a swing-cooldown readout +
//     the boost bar; controls are swing (left-click, emitted as the existing
//     player_fire — the server turns it into a swing) + boost (SPACE); NO reload.
//   - unknown/null character    => MAGE by default (matches server roleOf()).
//
// A swing is detected CLIENT-SIDE as the RISING EDGE of the snapshot's
// per-slot `swingCooldownMs`: the server sets it to ~1000 on every swing and
// then decays it ~33ms/tick, so it only ever INCREASES when a fresh swing
// fires. Detecting on the raw snapshot stream (each snapshot seen once, in
// order) means a single dropped snapshot can't hide a swing — the jump from a
// low/zero value to a high one is still an increase.
//
// CONSTANTS are MIRRORED from server/sim.js (SWING_RANGE / SWING_HALF_ANGLE /
// SWING_COOLDOWN_MS). The browser has no access to the Node-only server module,
// so the values are declared here; the headless test (f5b-combat-logic.test.js)
// require()s server/sim.js and ASSERTS these equal the server's exports, so the
// mirror can never silently drift from the authority.
//
// KEEP IT PURE: no DOM, no socket, no Phaser, no globals beyond the arguments.
// Node (headless test) -> module.exports; browser -> window.CombatLogic.
(function (root, factory) {
  var api = factory();
  if (typeof module !== "undefined" && module.exports) {
    module.exports = api; // Node / CommonJS (headless test)
  } else {
    root.CombatLogic = api; // browser global
  }
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  // --- character -> role (mirror of server/sim.js roleOf) ------------------
  // Both the roster id ('player2') and the big-sprite name ('player2big') are
  // accepted, matching the server, so the mapping is robust to whichever form
  // the char-select handoff stored.
  var MELEE_CHARACTERS = ["player2", "player2big"];

  // --- swing geometry, MIRRORED from server/sim.js (asserted by the test) --
  var SWING_RANGE = 70; // px, center-to-center reach of the frontal arc
  var SWING_HALF_ANGLE = Math.PI / 3; // 60° half => a 120° frontal arc
  var SWING_COOLDOWN_MS = 1000; // ~30 ticks @30Hz; peak the cooldown jumps to

  function isMelee(character) {
    for (var i = 0; i < MELEE_CHARACTERS.length; i++) {
      if (MELEE_CHARACTERS[i] === character) return true;
    }
    return false;
  }
  function isMage(character) {
    return !isMelee(character);
  }
  // 'melee' only for an explicit melee character; everything else (incl.
  // null/unknown) is 'mage', exactly as the server defaults.
  function roleOf(character) {
    return isMelee(character) ? "melee" : "mage";
  }

  // --- which HUD a character's panel shows ----------------------------------
  // Booleans the match scene reads to decide what to draw in a slot's panel.
  //   mage  -> ammo count + reload indicator; no boost bar, no swing readout.
  //   melee -> swing-cooldown readout + boost bar; no ammo, no reload.
  // (hp hearts + name are shown for every character, so they aren't listed.)
  function hudFor(character) {
    if (isMelee(character)) {
      return { ammo: false, reload: false, boostBar: true, swingCooldown: true };
    }
    return { ammo: true, reload: true, boostBar: false, swingCooldown: false };
  }

  // --- which controls a character's LOCAL player may use --------------------
  // `fire` is left-click for BOTH (the server dispatches it to fireball-or-swing
  // by character); `reload` is mage-only (ENTER); `boost` is melee-only (SPACE).
  // The glue omits a disabled intent entirely — the server also rejects the
  // wrong ability, but gating client-side keeps us from sending dead input.
  function controlsFor(character) {
    if (isMelee(character)) {
      return { fire: true, reload: false, boost: true };
    }
    return { fire: true, reload: true, boost: false };
  }

  // --- swing rising-edge detection ------------------------------------------
  // Given the PREVIOUS and CURRENT swingCooldownMs for one slot (read off the
  // raw snapshot stream, in order), did a NEW swing just fire this snapshot?
  // The cooldown only ever DECAYS on its own, so any meaningful INCREASE is a
  // fresh swing. `prev` null/undefined (first observation for the slot) is a
  // baseline, never an edge. A tiny epsilon guards against float noise, though
  // the server rounds the value to an integer.
  function swingRisingEdge(prev, curr) {
    if (prev == null) return false; // first observation -> baseline, no edge
    return num(curr) > num(prev) + 1e-6;
  }

  // --- numeric helper (local copy so the module has zero deps) --------------
  function num(v) {
    return typeof v === "number" && isFinite(v) ? v : 0;
  }

  return {
    MELEE_CHARACTERS: MELEE_CHARACTERS,
    SWING_RANGE: SWING_RANGE,
    SWING_HALF_ANGLE: SWING_HALF_ANGLE,
    SWING_COOLDOWN_MS: SWING_COOLDOWN_MS,
    isMelee: isMelee,
    isMage: isMage,
    roleOf: roleOf,
    hudFor: hudFor,
    controlsFor: controlsFor,
    swingRisingEdge: swingRisingEdge,
    num: num,
  };
});
