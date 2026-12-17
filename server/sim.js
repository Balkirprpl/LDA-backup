// Authoritative movement simulation (O4) for the online multiplayer build.
//
// One 30Hz loop PER ROOM. It starts when a match begins (consumed from O3's
// `both_ready` signal via startMatch) and runs until the room is torn down.
// Each tick the server reads every player's LATEST buffered input, advances
// positions with the LOCAL game's tuning, clamps to the arena bounds, and
// broadcasts a FULL-state snapshot to the room. No deltas, no client
// prediction (accepted architecture). Combat/bullets are O6.
//
// O5 adds authoritative MAP COLLISION on top of O4's outer-bounds clamp: the
// platform/pilar/lake rects from the frozen local scene (server/geometry.js)
// are solid OBSTACLES. The game is TOP-DOWN (no gravity, no jump — see tuning
// note below), so these are blockers you cannot walk into, not floors you land
// on. Resolution is per-axis AABB (move X, reject into blockers, then move Y),
// which stops a body-rect at the obstacle boundary while still letting it slide
// along a wall. Snapshot shape is unchanged.
//
// TUNING is transcribed from the (read-only, frozen) local scene public/main.js
// and public/index.js:
//   - physics: arcade, gravity { y: 0 }  -> TOP-DOWN, no gravity, NO jump.
//     (The O4 brief mentioned "gravity/jump as in main.js"; the local game has
//      neither — it is an 8-directional top-down arena. Flagged to supervisor.)
//   - world bounds: setBounds(0, 0, 1024, 620)            -> ARENA 1024 x 620
//   - cardinal move speed: 160 px/s   (local `x` / `xnegativo`)
//   - diagonal per-axis:   113.137 px/s (local `xdiag`; = 160/sqrt(2), so the
//     diagonal magnitude stays ~160, matching local)
//   - player body: local sets setScale(2) then setSize(11,18); Phaser's Arcade
//     body tracks sprite scale, so the EFFECTIVE body is 22x36 => half-extent
//     11x18 (shared PLAYER_HALF, defined in server/geometry.js — see there).
//   - local spawns: player2 (WASD) at (100,340), player (arrows) at (924,340)
//
// NOTE: the local scenes do NOT setCollideWorldBounds on the players (only the
// reticle), so locally a player can wander off-screen. The authoritative server
// deliberately clamps — being authoritative is the point, and the O4 AC
// requires that garbage input can never push a player outside the arena.

const { BLOCKERS, PLAYER_HALF } = require("./geometry");

const TICK_HZ = 30;
const TICK_MS = 1000 / TICK_HZ; // ~33.33ms
const DT = 1 / TICK_HZ; // seconds advanced per tick

const ARENA = { width: 1024, height: 620 };
const SPEED = 160; // px/s, cardinal (local `x`)
const DIAG = 113.137; // px/s per-axis on a diagonal (local `xdiag`)
// PLAYER_HALF (body half-extents) is the shared body constant from geometry.js,
// imported above and re-exported below so the sim's clamp + obstacle resolution
// and O6 combat all use ONE definition. Effective body 22x36 => half 11x18.

// Spawn by slot index (0 = host). Mirrors the local scene's two fixed spawns.
const SPAWNS = [
  { x: 100, y: 340 }, // slot 0
  { x: 924, y: 340 }, // slot 1
];

// code -> { interval, tick } for every running match loop.
const matches = new Map();

const ZERO_INPUT = { up: false, down: false, left: false, right: false };

// Coerce whatever the client sent into exactly four booleans. Anything that is
// not strictly boolean `true` reads as not-pressed, so garbage ("yes", 1, NaN,
// nested objects, extra keys, an injected x/y) is silently dropped — the server
// NEVER trusts a client-supplied position, only movement intent.
function sanitizeInput(raw) {
  if (!raw || typeof raw !== "object") return { ...ZERO_INPUT };
  const b = (v) => v === true;
  return { up: b(raw.up), down: b(raw.down), left: b(raw.left), right: b(raw.right) };
}

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

function round2(n) {
  return Math.round(n * 100) / 100;
}

// Resolve an input to a signed per-axis velocity. Opposing keys cancel; a true
// diagonal uses the reduced per-axis speed so the resultant magnitude matches
// the cardinal speed (as the local game does).
function velocityFor(input) {
  const dx = (input.right ? 1 : 0) - (input.left ? 1 : 0);
  const dy = (input.down ? 1 : 0) - (input.up ? 1 : 0);
  if (dx !== 0 && dy !== 0) return { vx: dx * DIAG, vy: dy * DIAG };
  return { vx: dx * SPEED, vy: dy * SPEED };
}

// Does the player body-rect centered at (cx, cy) overlap blocker b? Half-open
// on purpose: a body resting exactly against a boundary (edges touching) is NOT
// overlapping, so resolution can park it flush on the edge without re-colliding.
function overlaps(cx, cy, b) {
  return (
    cx - PLAYER_HALF.w < b.right &&
    cx + PLAYER_HALF.w > b.left &&
    cy - PLAYER_HALF.h < b.bottom &&
    cy + PLAYER_HALF.h > b.top
  );
}

// Resolve one axis of movement against every blocker. `axis` is "x" or "y";
// `cur` is the already-resolved position on the OTHER axis (so each axis is
// tested independently, which is what gives wall-sliding). `want` is the clamped
// target on this axis and `v` its signed velocity. Returns the position pushed
// back to the nearest blocker boundary if the move would enter one.
function resolveAxis(axis, want, cur, v) {
  if (v === 0) return want; // no motion on this axis -> nothing to reject
  let pos = want;
  for (const b of BLOCKERS) {
    const cx = axis === "x" ? pos : cur;
    const cy = axis === "x" ? cur : pos;
    if (!overlaps(cx, cy, b)) continue;
    if (axis === "x") {
      // moving right -> stop at the blocker's LEFT face; left -> its RIGHT face.
      pos = v > 0 ? Math.min(pos, b.left - PLAYER_HALF.w) : Math.max(pos, b.right + PLAYER_HALF.w);
    } else {
      pos = v > 0 ? Math.min(pos, b.top - PLAYER_HALF.h) : Math.max(pos, b.bottom + PLAYER_HALF.h);
    }
  }
  return pos;
}

// Advance every player in the room by one tick, in place. Each axis is clamped
// to the outer arena bounds (O4), then rejected out of any map blocker (O5).
function step(room) {
  for (const id of room.sockets) {
    const p = room.players[id];
    if (!p || !p.sim) continue;
    const { vx, vy } = velocityFor(p.input || ZERO_INPUT);

    // X first, against the current Y; then Y against the resolved X. Doing them
    // separately (not as a single diagonal move) lets a body slide along a wall
    // instead of sticking when only one axis is blocked.
    const wantX = clamp(p.sim.x + vx * DT, PLAYER_HALF.w, ARENA.width - PLAYER_HALF.w);
    const nextX = resolveAxis("x", wantX, p.sim.y, vx);

    const wantY = clamp(p.sim.y + vy * DT, PLAYER_HALF.h, ARENA.height - PLAYER_HALF.h);
    const nextY = resolveAxis("y", wantY, nextX, vy);

    p.sim.x = nextX;
    p.sim.y = nextY;
  }
}

// Build the full-state snapshot. Players are exposed BY SLOT INDEX — never any
// socket id (keeps O3's convention). bullets is empty until O6.
function snapshot(room, tick) {
  return {
    tick,
    players: room.sockets.map((id, slot) => {
      const p = room.players[id];
      return {
        slot,
        character: p.character,
        x: round2(p.sim.x),
        y: round2(p.sim.y),
      };
    }),
    bullets: [],
  };
}

// Store a player's latest input (last-write-wins buffer). Safe to call before a
// match starts; it just seeds the buffer the loop will read once it begins.
function bufferInput(room, socketId, raw) {
  const p = room.players[socketId];
  if (!p) return;
  p.input = sanitizeInput(raw);
}

// Start the authoritative loop for a room. GUARDED so a re-fired both_ready (a
// ready-toggle after the match began — see O3 note) can never start a second
// loop: we only start from the "lobby" status and only if no loop exists.
// Returns true iff a loop was actually started.
function startMatch(io, room) {
  if (!room || room.status !== "lobby") return false;
  if (matches.has(room.code)) return false;

  room.status = "in_progress";

  // Seed authoritative positions by slot and ensure an input buffer exists.
  room.sockets.forEach((id, slot) => {
    const spawn = SPAWNS[slot] || SPAWNS[SPAWNS.length - 1];
    room.players[id].sim = { x: spawn.x, y: spawn.y };
    if (!room.players[id].input) room.players[id].input = { ...ZERO_INPUT };
  });

  const entry = { interval: null, tick: 0 };
  entry.interval = setInterval(() => {
    entry.tick += 1;
    step(room);
    io.to(room.code).emit("snapshot", snapshot(room, entry.tick));
  }, TICK_MS);

  matches.set(room.code, entry);
  return true;
}

// Stop and clean up a room's loop. Idempotent. Called on room teardown so no
// interval is ever orphaned after the players leave. (Reconnect grace is O8;
// O4 just stops cleanly.)
function stopMatch(room) {
  if (!room) return false;
  const entry = matches.get(room.code);
  if (!entry) return false;
  clearInterval(entry.interval);
  matches.delete(room.code);
  return true;
}

function isRunning(code) {
  return matches.has(code);
}

module.exports = {
  startMatch,
  stopMatch,
  bufferInput,
  isRunning,
  // internals exposed for tests / later phases
  sanitizeInput,
  velocityFor,
  overlaps,
  resolveAxis,
  step,
  snapshot,
  matches,
  BLOCKERS,
  TICK_HZ,
  TICK_MS,
  DT,
  ARENA,
  SPEED,
  DIAG,
  PLAYER_HALF,
  SPAWNS,
};
