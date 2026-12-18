// O7e — pure, DOM/socket/Phaser-free LOCAL-INPUT mapping logic.
//
// Same split as lobby-logic.js / charselect-logic.js / interp-logic.js: every
// non-visual DECISION the online MATCH scene makes about turning raw key/mouse
// state into the server's input events lives here, so qa can unit-test it
// headless (no browser). The Phaser/socket glue (OnlineMatch in online.js) only
// reads live key objects + the pointer and calls these functions.
//
// SERVER CONTRACT this maps onto (verified against server/sim.js + rooms.js):
//   - player_input { up, down, left, right, boost }  (all strict booleans;
//     the server's sanitizeInput() treats anything but boolean `true` as off).
//     `boost` is a HELD intent (O6b) — the Space key held reads as boost:true in
//     the SAME player_input; last-write-wins buffer, read once per 30Hz tick.
//   - player_aim { a }  where a = atan2(dy, dx) in SCREEN space (y-down),
//     computed from the mouse RELATIVE TO THE OWN PLAYER'S rendered position.
//   - player_fire   (edge; server gates ammo + 1-bullet/tick + reload).
//   - player_reload (edge; server gates ammo<clip + not-already-reloading).
//
// KEEP IT PURE: no DOM, no socket, no Phaser, no globals beyond the arguments.
// Node (headless test) -> module.exports; browser -> window.InputLogic.
(function (root, factory) {
  var api = factory();
  if (typeof module !== "undefined" && module.exports) {
    module.exports = api; // Node / CommonJS (headless test)
  } else {
    root.InputLogic = api; // browser global
  }
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  // Reload key, mirrored from the frozen local game (public/main.js L216 adds
  // ENTER as the manual-reload key). Exposed so the glue binds the same key and
  // tests can assert the choice. This is the Phaser KeyCode name ("ENTER") AND
  // matches a DOM KeyboardEvent.key of "Enter" (classifyKey handles both).
  var RELOAD_KEY = "ENTER";

  // --- movement + boost ----------------------------------------------------
  //
  // Resolve a raw key-state map into the five-boolean player_input payload.
  // Each direction is the OR of its WASD key and its arrow key, so a player can
  // use either set (or mix them). `boost` is the Space key, carried as a held
  // intent in the same payload. Everything is coerced to a STRICT boolean so the
  // payload is exactly what the server's sanitizeInput() expects (it drops any
  // non-`true` value as not-pressed).
  //
  // `keys` accepts any of these per field (first truthy wins, all optional):
  //   up:    keys.w     || keys.up       (W / ArrowUp)
  //   down:  keys.s     || keys.down     (S / ArrowDown)
  //   left:  keys.a     || keys.left     (A / ArrowLeft)
  //   right: keys.d     || keys.right    (D / ArrowRight)
  //   boost: keys.space || keys.boost    (Space, held)
  function movementPayload(keys) {
    var k = keys || {};
    return {
      up: !!(k.w || k.up),
      down: !!(k.s || k.down),
      left: !!(k.a || k.left),
      right: !!(k.d || k.right),
      boost: !!(k.space || k.boost),
    };
  }

  // Are two player_input payloads equal? Used for send-on-change: the glue only
  // emits a new player_input when the mapped payload differs from the last one
  // sent (plus a low-rate heartbeat), so we never spam identical frames.
  function payloadsEqual(a, b) {
    if (!a || !b) return false;
    return (
      !!a.up === !!b.up &&
      !!a.down === !!b.down &&
      !!a.left === !!b.left &&
      !!a.right === !!b.right &&
      !!a.boost === !!b.boost
    );
  }

  // Does a payload carry ANY active intent? (Any direction or boost held.) The
  // glue uses this only to decide whether the idle heartbeat is worth sending.
  function hasIntent(p) {
    return !!(p && (p.up || p.down || p.left || p.right || p.boost));
  }

  // --- aim -----------------------------------------------------------------
  //
  // The aim angle the server wants: atan2(dy, dx) in SCREEN space (y-down),
  // measured from the OWN player's on-screen position to the mouse. The glue
  // passes both points in the SAME coordinate space (it uses Phaser world
  // coords for both the pointer and the own sprite); because the camera applies
  // a uniform, unrotated scale under Scale.FIT (scaleX === scaleY), the angle is
  // identical in world space and screen space, so this matches the server's
  // screen-space convention exactly.
  //
  // Known geometry (y-down screen space), for the tests:
  //   mouse directly RIGHT of player  (dx>0, dy=0) -> 0
  //   mouse directly ABOVE player     (dy<0, dx=0) -> -pi/2   (above = smaller y)
  //   mouse directly LEFT of player   (dx<0, dy=0) -> +pi (== -pi)
  //   mouse directly BELOW player     (dy>0, dx=0) -> +pi/2
  //   mouse down-right at 45 degrees              -> +pi/4
  function aimAngle(mouseX, mouseY, ownX, ownY) {
    var dx = num(mouseX) - num(ownX);
    var dy = num(mouseY) - num(ownY);
    return Math.atan2(dy, dx);
  }

  // --- key-event classification -------------------------------------------
  //
  // Map a key identifier to the action it triggers, or null. Accepts either a
  // DOM KeyboardEvent.key ("Enter") or a Phaser KeyCode name ("ENTER"), so the
  // same table works whether the glue listens via a DOM keydown or a Phaser key
  // object. Only reload is a keyboard EDGE action here (movement/boost ride in
  // player_input; fire is a mouse action). Returns "reload" | null.
  function classifyKey(keyName) {
    if (typeof keyName !== "string") return null;
    var k = keyName.toUpperCase();
    if (k === RELOAD_KEY || k === "ENTER") return "reload";
    return null;
  }

  // --- numeric helper (local copy so the module has zero deps) --------------
  function num(v) {
    return typeof v === "number" && isFinite(v) ? v : 0;
  }

  return {
    RELOAD_KEY: RELOAD_KEY,
    movementPayload: movementPayload,
    payloadsEqual: payloadsEqual,
    hasIntent: hasIntent,
    aimAngle: aimAngle,
    classifyKey: classifyKey,
    num: num,
  };
});
