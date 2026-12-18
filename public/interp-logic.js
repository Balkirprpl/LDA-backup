// O7d — pure, DOM/socket/Phaser-free snapshot-interpolation logic.
//
// Same split as lobby-logic.js / charselect-logic.js: every non-visual decision
// the online MATCH scene makes about turning the server's 30Hz `snapshot`
// stream into smoothly-rendered positions lives here, so qa can unit-test it
// headless (no browser). The Phaser/socket scene (OnlineMatch in online.js) is
// only glue on top of these functions.
//
// WHY INTERPOLATION (and NOT prediction): the server is authoritative and ticks
// at 30Hz; the display refreshes at ~60Hz. If we drew each snapshot the instant
// it arrived, motion would step at 30Hz and jitter with network timing. Instead
// the client renders slightly IN THE PAST — a fixed INTERP_DELAY behind real
// time — and draws the position LERPed between the two snapshots that bracket
// that past instant. No client-side movement simulation, no extrapolation: when
// the stream stalls we HOLD the last snapshot rather than guess ahead (so a lag
// spike freezes, never teleports). This is deliberate for v1 (see O7 plan).
//
// SNAPSHOT SHAPE (server/sim.js snapshot(), verified against the live server):
//   { tick,
//     players: [{ slot, character, x, y, aim, hp, ammo, reloading, boost }],
//     bullets: [{ slot, x, y }],
//     scores:  [bySlot] }
// Everything is BY SLOT; there is NO socket id. `aim` is radians (atan2, y-down).
// `boost` is a 0..1 CHARGE FRACTION (1 = full/ready, 0 = just spent) — continuous,
// so it interpolates like a position. hp/ammo are small ints; reloading a bool;
// scores ints by slot — these are discrete step changes, not tweened.
//
// WHAT INTERPOLATES vs WHAT SNAPS (the core design decision):
//   - x, y        -> linear lerp (the whole point)
//   - aim         -> SHORTEST-ARC angular lerp (so wrapping across ±π never spins)
//   - boost       -> linear lerp (continuous 0..1 charge bar)
//   - character/hp/ammo/reloading/swingCooldownMs/scores -> taken from the
//     TARGET snapshot (`next`): discrete values have nothing meaningful to
//     tween, and sourcing them from the newer snapshot keeps the HUD from
//     lagging a frame behind. (swingCooldownMs added in F5a/F5b — melee state;
//     the HUD reads it, swing rising-edge detection reads the RAW stream.)
//   - bullets     -> taken from `next` verbatim, NOT interpolated. Bullets carry
//     no stable id across snapshots (only slot+pos), so there is no correct way
//     to match "which bullet is which" between two frames; they are also fast
//     and short-lived (~400ms). Snapping to the freshest set is the honest choice.
//
// POSITION CONTRACT (the AC): interpolate(prev, next, 0) renders PREV's
// positions, interpolate(prev, next, 1) renders NEXT's; alpha is CLAMPED to
// [0,1] (no extrapolation). A slot present in only one of the two snapshots is
// rendered at that snapshot's values verbatim (held, not tweened) — see below.
//
// Dual-mode: classic <script> in online.html -> window.InterpLogic; require()d
// in Node (the headless test) -> module.exports. Keep it PURE: no DOM, no
// socket, no Phaser, no globals beyond the arguments.
(function (root, factory) {
  var api = factory();
  if (typeof module !== "undefined" && module.exports) {
    module.exports = api; // Node / CommonJS (headless test)
  } else {
    root.InterpLogic = api; // browser global
  }
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  // Server cadence, mirrored (server/sim.js TICK_HZ = 30). Server stays
  // authoritative; these are only for pacing the client render clock.
  var TICK_HZ = 30;
  var TICK_MS = 1000 / TICK_HZ; // ≈ 33.33ms between snapshots

  // How far behind real time we render. ~2.5 ticks of cushion absorbs normal
  // jitter and the occasional late/dropped snapshot without ever having to
  // extrapolate. Bigger = smoother but laggier; smaller = snappier but stutters
  // on jitter. Tunable; the live 2-browser pass (O7e) is where this gets felt.
  var INTERP_DELAY_MS = Math.round(TICK_MS * 2.5); // ≈ 83ms

  var TWO_PI = Math.PI * 2;

  // --- numeric helpers ----------------------------------------------------

  // Coerce to a finite number, else 0 — a garbled field never poisons a render.
  function num(v) {
    return typeof v === "number" && isFinite(v) ? v : 0;
  }

  function clamp01(t) {
    var n = num(t);
    if (n < 0) return 0;
    if (n > 1) return 1;
    return n;
  }

  function lerp(a, b, t) {
    return num(a) + (num(b) - num(a)) * t;
  }

  // Shortest-arc angular lerp. Wraps the delta into (-π, π] so interpolating
  // from, say, +3.0 rad to -3.0 rad takes the short way across ±π (≈0.28 rad)
  // instead of spinning the long way (≈6.0 rad). Result is NOT re-normalized —
  // Phaser rotation accepts any radian value — but stays near the inputs.
  function lerpAngle(a, b, t) {
    var from = num(a);
    var to = num(b);
    var diff = (to - from) % TWO_PI;
    if (diff > Math.PI) diff -= TWO_PI;
    else if (diff < -Math.PI) diff += TWO_PI;
    return from + diff * t;
  }

  // --- snapshot helpers ---------------------------------------------------

  // Index a snapshot's players array by slot. Tolerates a missing/garbage array.
  function bySlot(players) {
    var map = {};
    if (!players || !players.length) return map;
    for (var i = 0; i < players.length; i++) {
      var p = players[i];
      if (p && typeof p.slot === "number") map[p.slot] = p;
    }
    return map;
  }

  // Normalize one raw snapshot player into the render-frame player shape, with
  // no interpolation (used when a slot exists in only one snapshot, and for the
  // single-snapshot passthrough). `interpolated:false` tells the glue this slot
  // is a held last-known value, not a tween.
  function playerFrom(p, interpolated) {
    return {
      slot: p.slot,
      character: p.character != null ? p.character : null,
      x: num(p.x),
      y: num(p.y),
      aim: num(p.aim),
      hp: typeof p.hp === "number" ? p.hp : 0,
      ammo: typeof p.ammo === "number" ? p.ammo : 0,
      reloading: !!p.reloading,
      boost: num(p.boost),
      // F5a/F5b: melee swing cooldown remaining (ms; 0 when ready / for a mage).
      // Discrete HUD field — held, never tweened.
      swingCooldownMs: typeof p.swingCooldownMs === "number" ? p.swingCooldownMs : 0,
      present: true,
      interpolated: !!interpolated,
    };
  }

  // Bullets are snapped (not tweened) to the chosen snapshot — see header. Clone
  // defensively so a render frame never aliases a buffered snapshot's array.
  function snapBullets(bullets) {
    if (!bullets || !bullets.length) return [];
    var out = [];
    for (var i = 0; i < bullets.length; i++) {
      var b = bullets[i];
      if (!b) continue;
      out.push({ slot: typeof b.slot === "number" ? b.slot : null, x: num(b.x), y: num(b.y) });
    }
    return out;
  }

  // A whole-snapshot passthrough: no interpolation, just normalized into the
  // render-frame shape. Used when only one of the two snapshots exists.
  function passthrough(snap) {
    var players = [];
    var arr = snap && snap.players ? snap.players : [];
    for (var i = 0; i < arr.length; i++) {
      if (arr[i] && typeof arr[i].slot === "number") players.push(playerFrom(arr[i], false));
    }
    players.sort(function (a, b) {
      return a.slot - b.slot;
    });
    return {
      tick: snap && typeof snap.tick === "number" ? snap.tick : 0,
      players: players,
      bullets: snapBullets(snap && snap.bullets),
      scores: snap && snap.scores ? snap.scores.slice() : [],
      alpha: 0,
    };
  }

  // -------------------------------------------------------------------------
  // interpolate(prev, next, alpha) -> a RENDER FRAME.
  //
  // The one function the match scene calls every display frame. `prev` and
  // `next` are two received snapshots (prev older, next newer); `alpha` in
  // [0,1] is how far the render clock sits between them (0 = at prev, 1 = at
  // next). Returns a frame of the SAME shape as a snapshot, but with positions
  // (x/y), aim and boost LERPed, and discrete fields + bullets taken from the
  // chosen snapshot. See the header for the full what-interpolates-what table.
  //
  // Degenerate inputs (graceful, never throws):
  //   - both null       -> an empty frame (nothing to draw; glue shows idle)
  //   - only one non-null -> that snapshot, passed through un-tweened
  //   - a slot in only ONE snapshot -> that slot held verbatim (interpolated:
  //     false), so a momentarily-missing opponent neither disappears nor
  //     teleports on a single dropped/early snapshot.
  // -------------------------------------------------------------------------
  function interpolate(prev, next, alpha) {
    var pv = prev || null;
    var nx = next || null;
    if (!pv && !nx) return { tick: 0, players: [], bullets: [], scores: [], alpha: 0 };
    if (!pv) return passthrough(nx);
    if (!nx) return passthrough(pv);

    var t = clamp01(alpha);
    var pMap = bySlot(pv.players);
    var nMap = bySlot(nx.players);

    // Union of slots across both snapshots, ascending.
    var seen = {};
    var slots = [];
    [pMap, nMap].forEach(function (m) {
      for (var k in m) {
        if (m.hasOwnProperty(k) && !seen[k]) {
          seen[k] = true;
          slots.push(Number(k));
        }
      }
    });
    slots.sort(function (a, b) {
      return a - b;
    });

    var players = slots.map(function (slot) {
      var a = pMap[slot];
      var b = nMap[slot];
      if (a && b) {
        // Present in both -> tween position/aim/boost; discrete fields from the
        // newer (`next`) snapshot so the HUD never lags a frame.
        return {
          slot: slot,
          character: b.character != null ? b.character : a.character != null ? a.character : null,
          x: lerp(a.x, b.x, t),
          y: lerp(a.y, b.y, t),
          aim: lerpAngle(a.aim, b.aim, t),
          hp: typeof b.hp === "number" ? b.hp : 0,
          ammo: typeof b.ammo === "number" ? b.ammo : 0,
          reloading: !!b.reloading,
          boost: lerp(a.boost, b.boost, t),
          // Discrete: from the newer snapshot, like hp/ammo (not tweened).
          swingCooldownMs: typeof b.swingCooldownMs === "number" ? b.swingCooldownMs : 0,
          present: true,
          interpolated: true,
        };
      }
      // Present in only one -> hold that snapshot's values, no tween.
      return playerFrom(b || a, false);
    });

    return {
      tick: nx.tick,
      players: players,
      bullets: snapBullets(nx.bullets), // freshest set, not interpolated
      scores: nx.scores ? nx.scores.slice() : [],
      alpha: t,
    };
  }

  // -------------------------------------------------------------------------
  // sampleBuffer(buffer, renderTime) -> { prev, next, alpha }
  //
  // Pure selection of which two buffered snapshots bracket a given render
  // instant, and how far between them it falls. The glue keeps a time-ordered
  // buffer of `{ t, snap }` (t = client receive time in ms, same clock the glue
  // reads `renderTime` from) and calls this every frame with
  // renderTime = now - INTERP_DELAY_MS, then feeds the result to interpolate().
  //
  // Factored out (and tested) so the glue's update loop is a trivial two-liner
  // and ALL the "which frames, what alpha, what at the edges" logic is headless.
  //
  // `buffer` MUST be ascending in `t` (push in arrival order). Contract:
  //   - empty            -> { prev:null, next:null, alpha:0 }   (glue draws idle)
  //   - exactly one      -> { prev:null, next:thatSnap, alpha:1 } (draw it as-is)
  //   - renderTime before the oldest -> clamp to the oldest pair at alpha 0
  //   - renderTime after the newest  -> HOLD the newest pair at alpha 1 (stream
  //                                     stalled; we never extrapolate past it)
  //   - otherwise -> the adjacent pair [i, i+1] straddling renderTime, with
  //                  alpha = (renderTime - t_i) / (t_{i+1} - t_i).
  // -------------------------------------------------------------------------
  function sampleBuffer(buffer, renderTime) {
    if (!buffer || buffer.length === 0) return { prev: null, next: null, alpha: 0 };
    if (buffer.length === 1) return { prev: null, next: buffer[0].snap, alpha: 1 };

    var rt = num(renderTime);
    var first = buffer[0];
    var last = buffer[buffer.length - 1];

    if (rt <= first.t) {
      // Before (or exactly at) the oldest snapshot we hold: show it, no tween.
      return { prev: first.snap, next: buffer[1].snap, alpha: 0 };
    }
    if (rt >= last.t) {
      // Past the newest: the stream has not delivered the next snapshot yet.
      // Hold the newest frame (alpha 1) — no extrapolation, no prediction.
      return { prev: buffer[buffer.length - 2].snap, next: last.snap, alpha: 1 };
    }
    for (var i = 0; i < buffer.length - 1; i++) {
      var a = buffer[i];
      var b = buffer[i + 1];
      if (rt >= a.t && rt <= b.t) {
        var span = b.t - a.t;
        var al = span > 0 ? (rt - a.t) / span : 0;
        return { prev: a.snap, next: b.snap, alpha: al };
      }
    }
    // Unreachable given the guards above, but stay defensive: hold newest.
    return { prev: buffer[buffer.length - 2].snap, next: last.snap, alpha: 1 };
  }

  // -------------------------------------------------------------------------
  // pruneBuffer(buffer, now, keepMs) -> a NEW ascending buffer.
  //
  // Drop snapshots older than `keepMs` before `now`, but ALWAYS keep at least
  // the two most recent entries (sampleBuffer needs a pair to interpolate, and
  // during a stall every entry is "old" yet we must still hold the last pair).
  // Pure: returns a new array, never mutates the input.
  // -------------------------------------------------------------------------
  function pruneBuffer(buffer, now, keepMs) {
    if (!buffer || buffer.length <= 2) return buffer ? buffer.slice() : [];
    var cutoff = num(now) - num(keepMs);
    var out = buffer.slice();
    // Trim from the front while the entry is stale AND more than two remain.
    while (out.length > 2 && out[0].t < cutoff) {
      out.shift();
    }
    return out;
  }

  return {
    TICK_HZ: TICK_HZ,
    TICK_MS: TICK_MS,
    INTERP_DELAY_MS: INTERP_DELAY_MS,
    num: num,
    clamp01: clamp01,
    lerp: lerp,
    lerpAngle: lerpAngle,
    interpolate: interpolate,
    sampleBuffer: sampleBuffer,
    pruneBuffer: pruneBuffer,
  };
});
