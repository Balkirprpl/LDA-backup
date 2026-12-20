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

// O6 adds authoritative SYMMETRIC COMBAT on top of the movement sim: aim / fire
// / ammo+reload / bullets / hit / hp / score / match-end, all inside the same
// 30Hz tick. KEY MODEL DIFFERENCE from local: online combat is SYMMETRIC — BOTH
// players aim+fire with their OWN mouse (the local game was asymmetric: a single
// mouse drove one reticle and only player2 could be hit). So the server keeps a
// per-player aim + ammo + hp, and every bullet can hit the OTHER player.
//
// COMBAT TUNING transcribed from the frozen local public/main.js:
//   - bullet speed: local Bullet.speed = 0.6 px/ms -> 600 px/s, applied UNIFORMLY
//     to every bullet (this is the fix for B2: local shared global hit flags
//     across all bullets, giving inconsistent behaviour; here each bullet is
//     independent at one speed).  (main.js L101, L117-123)
//   - bullet lifetime: local born starts -100 and the bullet dies when born>300,
//     i.e. 400ms of accumulated delta -> BULLET_LIFE_MS = 400. (main.js L102,L134)
//   - muzzle: local fires from the shooter's CENTRE (setPosition(shooter.x,
//     shooter.y)) along the aim; we do the same. Self-hit is never possible
//     (the firer is skipped), so starting inside the firer's own body is fine.
//   - ammo: baseline 6 (local `ammo = 6`). Fire needs ammo>=1 and not reloading.
//     (main.js L72, L233)
//   - reload: MANUAL (local presses ENTER), takes 176 update-frames; local runs
//     ~60fps so that is 176*1000/60 = 2933ms -> RELOAD_MS. During a reload you
//     cannot fire; on completion ammo returns to 6. (main.js L76, L688-704)
//   - hp/lives: 3 (local `player2life = 3`); 3 hits -> respawn + a point for the
//     shooter. (main.js L56, L721-748)
//   - bullet-vs-world: platforms + pilars destroy bullets, the LAKE does NOT (no
//     lake/bullet overlap in local) -> server/geometry.js BULLET_BLOCKERS.
//
// FLAGGED to supervisor (values NOT in local / ambiguities resolved here):
//   * NO per-shot cooldown exists in local — fire rate is bounded only by the
//     6-ammo clip + the ~2.93s manual reload. To stay authoritative we also cap
//     fire at ONE bullet per tick (30/s) by consuming a single edge-triggered
//     `fire` flag each tick; the ammo+reload cycle remains the real gate. This
//     1/tick cap is an anti-spam measure, not a local value.
//   * Local's reload only progresses while ENTER is NOT held (a quirk of its
//     if/else-if); we drop that quirk — a reload, once started, always runs to
//     completion after RELOAD_MS.
//   * On a round reset (hp->0) we CLEAR all in-flight bullets so a stray shot
//     can't instantly hit a just-respawned player. Local leaned on shared global
//     flags instead; clearing is the clean authoritative equivalent.
//   * timeLimitMs === 0 means NO time limit (mirrors local `if (tempo > 0)`).
//   * On a time-limit finish with EQUAL scores the match is a tie: winner = null.
//   * Bullets are modelled as a POINT for collision (local bullet is 15x15 at
//     scale 0.17 ≈ 2.5px, negligible); movement is sub-stepped each tick so a
//     fast bullet cannot tunnel through a thin pilar (48x7) or a player body.
//
// O6b adds the local BOOST dash (space -> speed burst on a limited budget),
// authoritative + framerate-independent. Transcribed from the frozen local
// public/main.js update() boost block (L664-685) + its respawn resets (L718,
// L732). The local model, at ~60fps:
//   - base speeds: x=160 cardinal, xdiag=113.137 per-axis (the sim's SPEED/DIAG).
//   - `boosttime` is the budget, an int that climbs +1 per NON-boost frame while
//     <=100, so it caps at 101 (L681-683). Boost is allowed ONLY when fully
//     charged: the gate is `space.isDown && boosttime > 100`, i.e. boosttime===101
//     (L665). So you cannot boost until the budget is full.
//   - while boosting (L665-674): x=1000 cardinal, xdiag=601.04 per-axis; a second
//     counter `temposla` counts boost frames and, once temposla>5 (the 6th boost
//     frame), dumps the whole budget: boosttime=0, temposla=0. => a boost lasts 6
//     frames then the budget empties and must fully recharge (101 frames) before
//     the next boost. There is NO separate cooldown — the recharge IS the cooldown.
//   - respawn (colisao/hit) resets boosttime=0 (L718,L732): you start a round, and
//     restart after every point, with an EMPTY boost budget.
// Converted to wall-clock ms (the server is 30Hz, not 60fps, so a naive per-tick
// port would halve regen / double boost length — must convert):
//     BOOST_MAX_MS      = 101 frames @60fps ≈ 1683ms (full charge / the gate)
//     BOOST_DURATION_MS = 6   frames @60fps  = 100ms (boost length before depletion)
//     regen             = 1:1 with real time (+1 frame-unit = +1000/60 ms per ms)
// FLAGGED to supervisor (local ambiguities / online deviations):
//   * DIAGONAL BOOST IS INCONSISTENT IN LOCAL: cardinal boost is 1000px/s but the
//     diagonal per-axis is 601.04 => diagonal MAGNITUDE 601.04*sqrt2 ≈ 850px/s, not
//     1000 (base movement, by contrast, is a consistent 160 both ways). We transcribe
//     the local numbers VERBATIM (BOOST_SPEED=1000, BOOST_DIAG=601.04) rather than
//     "fixing" the diagonal to 1000, to keep the exact local feel. Flag if you want
//     it normalised to a consistent 1000.
//   * Local boost applies ONLY to the WASD player (player2); the arrow player has
//     no boost (it had the one mouse + the one dash). Online is SYMMETRIC (O6), so
//     BOTH players get boost — same per-player budget, same numbers.
//   * Boost is a HELD intent (local reads space.isDown every frame), so it rides in
//     player_input as a boolean `boost` alongside up/down/left/right — NOT an edge
//     event like fire/reload. The server owns the budget and decides if a held boost
//     actually applies this tick.
//   * The boosted move still runs through the SAME outer-bounds clamp (O4) and
//     per-axis obstacle resolution (O5); player movement is now sub-stepped (<=
//     PLAYER_SUBSTEP_PX per hop, < 2*PLAYER_HALF so no blocker can be skipped) so a
//     33px/tick boost cannot tunnel a wall. At base speed the per-tick move is one
//     sub-step, so base movement is byte-identical to the O4/O5 behaviour.

// F5a REPLACES the symmetric O6 combat model with ASYMMETRIC combat keyed off
// each player's SELECTED CHARACTER (NOT the slot — duplicates are legal, so two
// mages or two melee are valid matches). Every ability gate reads p.character:
//   - 'player1' / 'player1big' => MAGE  : the existing O6 ranged model (fireball
//     fire + manual ENTER reload + ammo clip). NO boost (boost intent rejected).
//   - 'player2' / 'player2big' => MELEE : NO ammo / NO reload / NO fireball. Fire
//     performs an AIMED SWING — a short-range frontal ARC toward player_aim that
//     deals 2 hearts, on a ~1000ms (~30-tick) cooldown. Boost ENABLED.
//   - unknown/null character defaults to MAGE.
// hp stays 3 (mage fireball = 1 heart, melee swing = 2 hearts). The server owns,
// authoritatively: swing hit-detection (opponent center in range AND inside the
// aim arc), the per-character cooldown, and the cross-ability gates (the wrong
// ability for a character is silently rejected). CHOSEN values (swing range /
// arc half-angle) are FLAGGED at their definitions below. The snapshot is
// ADDITIVE: all O6/O6b fields are kept slot-indexed on every slot (so O7d interp
// and the O7c client never break) and a new `swingCooldownMs` is added — see
// snapshot() and porc/agent-files/dev/f5a-design-flags.md.

const { BLOCKERS, BULLET_BLOCKERS, PLAYER_HALF, segmentHitsBulletBlocker } = require("./geometry");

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

// --- Combat constants (O6), transcribed from local (see header note) ----------
const MAX_AMMO = 6; // local `ammo = 6`
const MAX_HP = 3; // local `player2life = 3`
const BULLET_SPEED = 600; // px/s (local 0.6 px/ms)
const BULLET_LIFE_MS = 400; // local born -100 -> dies at >300
const RELOAD_MS = Math.round((176 * 1000) / 60); // 176 frames @60fps ≈ 2933ms
// Bullet collision sub-step: advance in hops no larger than this so a fast
// bullet (up to 600*DT≈20px/tick) cannot skip over a 7px-tall pilar or a player
// body between tick boundaries.
const BULLET_SUBSTEP_PX = 4;

// --- Boost constants (O6b), transcribed from local (see header note) ----------
const BOOST_SPEED = 1000; // px/s cardinal while boosting (local boost `x`)
const BOOST_DIAG = 601.04; // px/s per-axis while boosting (local boost `xdiag`);
// NB magnitude = 601.04*sqrt2 ≈ 850, NOT 1000 — a faithful local inconsistency.
const BOOST_FPS = 60; // local framerate, used only to convert frames -> ms
// Full charge = local boosttime cap of 101 frames; boost is gated on reaching it.
const BOOST_MAX_MS = (101 * 1000) / BOOST_FPS; // ≈ 1683.33 ms to fully recharge
// A boost lasts 6 local frames, then the budget is dumped to 0 (local temposla>5).
const BOOST_DURATION_MS = (6 * 1000) / BOOST_FPS; // = 100 ms of burst per charge
// Player movement sub-step cap. Kept < 2*PLAYER_HALF (22x / 36y) so a body-rect
// can never skip a blocker between hops; and >= the max BASE per-tick move
// (160*DT ≈ 5.33px) so base movement is a SINGLE hop == the original O4/O5 step.
const PLAYER_SUBSTEP_PX = 8;

// --- Asymmetric combat: character -> role (F5a) -------------------------------
// Abilities key off the SELECTED CHARACTER, never the slot. Both the roster id
// ('player1'/'player2') and the sprite name ('player1big'/'player2big') are
// accepted so the mapping is robust to whichever form the client/room stored.
const MELEE_CHARACTERS = new Set(["player2", "player2big"]);
const MAGE_CHARACTERS = new Set(["player1", "player1big"]);
// player1/player1big => mage; anything else (including null/unknown) => mage by
// default, so only an explicit melee character ever gets the melee kit.
function roleOf(character) {
  return MELEE_CHARACTERS.has(character) ? "melee" : "mage";
}
function isMelee(character) {
  return roleOf(character) === "melee";
}

// --- Melee swing constants (F5a). CHOSEN here and FLAGGED to supervisor -------
// (no local source — the local game has no melee character). See f5a-design-flags.md.
const SWING_RANGE = 70; // px, CENTER-to-center reach of the arc (FLAG). With
// PLAYER_HALF 11x18 the effective body-edge reach is ~52-59px — a short lunge.
const SWING_HALF_ANGLE = Math.PI / 3; // 60° half => a 120° FRONTAL arc (FLAG).
const SWING_COOLDOWN_MS = 1000; // ~30 ticks @30Hz (brief's ~1000ms); applies on
// EVERY swing, hit OR miss (swinging the weapon is the action, not the hit).
const SWING_DAMAGE = 2; // hearts per connecting swing (hp is 3 -> two swings kill).

// Default facing per slot so a player who never moves their mouse still has a
// sane aim: slot 0 spawns on the left looking right (0 rad), slot 1 on the right
// looking left (π). Screen space is y-down, so aim is atan2(dy, dx).
const DEFAULT_AIM = [0, Math.PI];

// code -> { interval, tick } for every running match loop.
const matches = new Map();

const ZERO_INPUT = { up: false, down: false, left: false, right: false, boost: false };

// Coerce whatever the client sent into exactly four booleans. Anything that is
// not strictly boolean `true` reads as not-pressed, so garbage ("yes", 1, NaN,
// nested objects, extra keys, an injected x/y) is silently dropped — the server
// NEVER trusts a client-supplied position, only movement intent.
function sanitizeInput(raw) {
  if (!raw || typeof raw !== "object") return { ...ZERO_INPUT };
  const b = (v) => v === true;
  // `boost` is a HELD intent (local reads space.isDown), part of player_input.
  // Anything not strictly boolean true (e.g. a stray `boost: 9999`) reads as off.
  return {
    up: b(raw.up),
    down: b(raw.down),
    left: b(raw.left),
    right: b(raw.right),
    boost: b(raw.boost),
  };
}

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

function round2(n) {
  return Math.round(n * 100) / 100;
}

// Resolve an input to a signed per-axis velocity. Opposing keys cancel; a true
// diagonal uses the reduced per-axis speed so the resultant magnitude matches
// the cardinal speed (as the local game does). `speed`/`diag` default to the
// base tuning; the sim passes BOOST_SPEED/BOOST_DIAG for a boosting player.
function velocityFor(input, speed = SPEED, diag = DIAG) {
  const dx = (input.right ? 1 : 0) - (input.left ? 1 : 0);
  const dy = (input.down ? 1 : 0) - (input.up ? 1 : 0);
  if (dx !== 0 && dy !== 0) return { vx: dx * diag, vy: dy * diag };
  return { vx: dx * speed, vy: dy * speed };
}

// Advance one player's boost budget for this tick and report whether the player
// moves at boost speed this tick. Framerate-independent (ms), authoritative: the
// client only sends the held `boost` intent; the server owns the budget.
//
// Mirrors local exactly: boost engages only when the budget is FULLY charged
// (local `boosttime > 100`); while engaged it runs for BOOST_DURATION_MS then
// dumps the whole budget to 0 (local temposla>5 -> boosttime=0); otherwise the
// budget regenerates 1:1 with real time up to BOOST_MAX_MS.
function applyBoostBudget(p, input) {
  if (typeof p.boostCharge !== "number") p.boostCharge = 0;
  if (typeof p.boostActiveMs !== "number") p.boostActiveMs = 0;
  const wantBoost = !!input && input.boost === true;
  if (wantBoost && p.boostCharge >= BOOST_MAX_MS) {
    p.boostActiveMs += TICK_MS;
    if (p.boostActiveMs >= BOOST_DURATION_MS) {
      // Burst spent: empty the budget (local sets boosttime = 0). This tick still
      // moved at boost speed; the next can't until the budget fully recharges.
      p.boostCharge = 0;
      p.boostActiveMs = 0;
    }
    return true;
  }
  // Not boosting: reset the active counter and regenerate toward a full charge.
  p.boostActiveMs = 0;
  if (p.boostCharge < BOOST_MAX_MS) {
    p.boostCharge = Math.min(BOOST_MAX_MS, p.boostCharge + TICK_MS);
  }
  return false;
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
    const input = p.input || ZERO_INPUT;
    // Boost (O6b) is now MELEE-ONLY (F5a): a mage's boost intent is rejected
    // server-side — it never moves at boost speed and its budget stays empty.
    const boosting = isMelee(p.character) ? applyBoostBudget(p, input) : false;
    const { vx, vy } = boosting
      ? velocityFor(input, BOOST_SPEED, BOOST_DIAG)
      : velocityFor(input);

    // Sub-step the move so a fast (boosting) body can't tunnel a wall. The total
    // per-tick displacement is split into hops of <= PLAYER_SUBSTEP_PX; at base
    // speed that is a single hop, identical to the original O4/O5 resolution.
    const dxTot = vx * DT;
    const dyTot = vy * DT;
    const dist = Math.hypot(dxTot, dyTot);
    const steps = dist > 0 ? Math.max(1, Math.ceil(dist / PLAYER_SUBSTEP_PX)) : 1;
    const sdx = dxTot / steps;
    const sdy = dyTot / steps;

    for (let i = 0; i < steps; i++) {
      // X first, against the current Y; then Y against the resolved X. Doing them
      // separately (not as a single diagonal move) lets a body slide along a wall
      // instead of sticking when only one axis is blocked. `vx`/`vy` are passed to
      // resolveAxis only for their SIGN, so the per-hop fraction is irrelevant.
      const wantX = clamp(p.sim.x + sdx, PLAYER_HALF.w, ARENA.width - PLAYER_HALF.w);
      const nextX = resolveAxis("x", wantX, p.sim.y, vx);

      const wantY = clamp(p.sim.y + sdy, PLAYER_HALF.h, ARENA.height - PLAYER_HALF.h);
      const nextY = resolveAxis("y", wantY, nextX, vy);

      p.sim.x = nextX;
      p.sim.y = nextY;
    }
  }
}

// --- Combat step (O6) ---------------------------------------------------------

// Is the point (px, py) inside any bullet-blocking wall (platforms + pilars,
// NOT lake)? Inclusive on the edges: a bullet grazing a wall face is stopped.
function pointInBulletBlocker(px, py) {
  for (const b of BULLET_BLOCKERS) {
    if (px >= b.left && px <= b.right && py >= b.top && py <= b.bottom) return true;
  }
  return false;
}

// Does the point (px, py) land inside player p's body-rect (shared PLAYER_HALF)?
function pointHitsBody(px, py, p) {
  return (
    Math.abs(px - p.sim.x) <= PLAYER_HALF.w && Math.abs(py - p.sim.y) <= PLAYER_HALF.h
  );
}

// Spawn one bullet from a firing player along their current aim, if they have
// ammo and are not reloading. Returns true iff a bullet was spawned.
function fireBullet(room, slot, p) {
  if (p.hp <= 0) return false; // dead bodies don't fire (shouldn't happen)
  if (p.reloadRemainingMs > 0) return false; // locked out mid-reload
  if (p.ammo < 1) return false; // empty clip
  const a = typeof p.aim === "number" ? p.aim : DEFAULT_AIM[slot] || 0;
  room.combat.bullets.push({
    ownerSlot: slot,
    x: p.sim.x,
    y: p.sim.y,
    vx: Math.cos(a) * BULLET_SPEED,
    vy: Math.sin(a) * BULLET_SPEED,
    lifeMs: BULLET_LIFE_MS,
  });
  p.ammo -= 1;
  return true;
}

// Smallest absolute angular difference between two radian angles, in [0, π].
function angDiff(a, b) {
  let d = a - b;
  while (d > Math.PI) d -= 2 * Math.PI;
  while (d < -Math.PI) d += 2 * Math.PI;
  return Math.abs(d);
}

// Perform a MELEE player's aimed swing this tick (F5a): a short-range FRONTAL
// ARC toward p.aim. Any OTHER living player whose CENTER is within SWING_RANGE
// AND within SWING_HALF_ANGLE of the aim takes SWING_DAMAGE hearts. The cooldown
// is set on EVERY swing (hit or miss); a swing requested while still on cooldown
// is silently rejected (returns false). Each opponent dropped to 0 hp pushes the
// swinger's slot into `kills` (same scoring path as a fatal bullet). Authoritative:
// range, arc and cooldown are all decided here, never by the client.
function performSwing(room, slot, p, kills) {
  if (p.hp <= 0) return false; // dead bodies don't swing (shouldn't happen)
  if ((p.swingCooldownMs || 0) > 0) return false; // on cooldown -> rejected
  p.swingCooldownMs = SWING_COOLDOWN_MS;
  const aim = typeof p.aim === "number" ? p.aim : DEFAULT_AIM[slot] || 0;
  for (let s = 0; s < room.sockets.length; s++) {
    if (s === slot) continue; // never hit yourself
    const victim = room.players[room.sockets[s]];
    if (!victim || victim.hp <= 0) continue;
    const dx = victim.sim.x - p.sim.x;
    const dy = victim.sim.y - p.sim.y;
    const dist = Math.hypot(dx, dy);
    if (dist > SWING_RANGE) continue; // out of reach
    // Arc gate (skipped only when essentially overlapping, where the angle is
    // undefined): the opponent must be inside the frontal cone around the aim.
    if (dist > 1e-6 && angDiff(aim, Math.atan2(dy, dx)) > SWING_HALF_ANGLE) continue;
    // Line-of-sight gate (F13): a bullet-blocking wall (platform/pilar, NOT
    // lake) between the two centres blocks the swing, so players within range +
    // arc still can't melee THROUGH a thin wall. Same rects bullets test.
    if (segmentHitsBulletBlocker(p.sim.x, p.sim.y, victim.sim.x, victim.sim.y)) continue;
    victim.hp -= SWING_DAMAGE;
    if (victim.hp < 0) victim.hp = 0;
    if (victim.hp <= 0 && kills) kills.push(slot);
  }
  return true;
}

// Reset both players to their spawns and refill hp+ammo, and clear every
// in-flight bullet. Used at the start of each round (after a point is scored).
function respawnRound(room) {
  room.sockets.forEach((id, slot) => {
    const p = room.players[id];
    if (!p) return;
    const spawn = SPAWNS[slot] || SPAWNS[SPAWNS.length - 1];
    p.sim = { x: spawn.x, y: spawn.y };
    p.hp = MAX_HP;
    p.ammo = MAX_AMMO;
    p.reloadRemainingMs = 0;
    p.pendingFire = false;
    p.pendingReload = false;
    // Melee swing is off cooldown at the start of each round (F5a).
    p.swingCooldownMs = 0;
    // Local resets boosttime = 0 on every respawn: start each round with an
    // EMPTY boost budget (must recharge ~1.68s before the first dash).
    p.boostCharge = 0;
    p.boostActiveMs = 0;
  });
  room.combat.bullets = [];
}

// Highest-score slot, or null on a tie.
function winnerSlot(scores) {
  let best = -Infinity;
  let winner = null;
  let tie = false;
  scores.forEach((s, slot) => {
    if (s > best) {
      best = s;
      winner = slot;
      tie = false;
    } else if (s === best) {
      tie = true;
    }
  });
  return tie ? null : winner;
}

// Advance combat by one tick: reload timers, fire, bullets, hits, scoring. On a
// kill the shooter is awarded a point and the round resets (unless the point
// ends the match). Returns a match-over descriptor { reason, scores, winner }
// when the target score is reached this tick, otherwise null. (The time-limit
// check lives in the loop so it runs even on ticks with no combat.)
function combatStep(room) {
  const c = room.combat;
  // Shooter slots whose attack (bullet OR swing) dropped an opponent to 0 hp.
  const kills = [];

  // 1) Per-player: age the per-character action timer, then process this tick's
  //    reload/fire edges DISPATCHED BY CHARACTER (F5a). Mage = ranged fireball +
  //    manual reload + ammo clip; melee = aimed swing (no ammo / no reload / no
  //    fireball). A cross-ability intent (mage boost — handled in step() —, or a
  //    melee reload) is silently rejected.
  room.sockets.forEach((id, slot) => {
    const p = room.players[id];
    if (!p) return;
    const melee = isMelee(p.character);

    if (melee) {
      // Age the swing cooldown (melee has no ammo/reload).
      if ((p.swingCooldownMs || 0) > 0) {
        p.swingCooldownMs -= TICK_MS;
        if (p.swingCooldownMs < 0) p.swingCooldownMs = 0;
      }
    } else {
      // Age the mage reload; refill the clip when it completes.
      if (p.reloadRemainingMs > 0) {
        p.reloadRemainingMs -= TICK_MS;
        if (p.reloadRemainingMs <= 0) {
          p.reloadRemainingMs = 0;
          p.ammo = MAX_AMMO;
        }
      }
    }

    // Reload intent: MAGE only. A melee's reload is silently rejected (no-op).
    if (p.pendingReload) {
      p.pendingReload = false;
      if (!melee && p.ammo < MAX_AMMO && p.reloadRemainingMs <= 0) {
        // Mirror local: only reload below a full clip and not already doing so.
        p.reloadRemainingMs = RELOAD_MS;
      }
    }

    // Fire intent: dispatched by character. Mage -> fireball (ammo+reload gated);
    // melee -> aimed swing (cooldown gated). Edge consumed: one action per tick.
    if (p.pendingFire) {
      p.pendingFire = false;
      if (melee) performSwing(room, slot, p, kills);
      else fireBullet(room, slot, p);
    }
  });

  // 2) Advance bullets with sub-stepped collision; collect kills (added to the
  //    same `kills` as any swing kills above, so scoring handles both uniformly).
  const survivors = [];
  for (const b of c.bullets) {
    const dx = b.vx * DT;
    const dy = b.vy * DT;
    const dist = Math.hypot(dx, dy);
    const steps = Math.max(1, Math.ceil(dist / BULLET_SUBSTEP_PX));
    const sx = dx / steps;
    const sy = dy / steps;
    let consumed = false;
    for (let i = 0; i < steps && !consumed; i++) {
      b.x += sx;
      b.y += sy;
      if (pointInBulletBlocker(b.x, b.y)) {
        consumed = true; // hit a wall -> destroyed
        break;
      }
      // Hit test against every OTHER player (never the firer -> no self-hit).
      for (let slot = 0; slot < room.sockets.length; slot++) {
        if (slot === b.ownerSlot) continue;
        const victim = room.players[room.sockets[slot]];
        if (!victim || victim.hp <= 0) continue;
        if (pointHitsBody(b.x, b.y, victim)) {
          victim.hp -= 1;
          consumed = true; // one hit per bullet
          if (victim.hp <= 0) kills.push(b.ownerSlot);
          break;
        }
      }
    }
    if (!consumed) {
      b.lifeMs -= TICK_MS;
      if (b.lifeMs > 0) survivors.push(b);
    }
  }
  c.bullets = survivors;

  // 3) Scoring. Apply ALL of this tick's kills to the scores FIRST, then decide
  //    whether the match ends — never return on the first target-reaching kill.
  //    A simultaneous mutual kill at match point (both bullets land the same
  //    tick) therefore records BOTH points, and the winner is decided by the
  //    shared tie rule (winnerSlot: sole leader, or null on an equal top score),
  //    NOT by bullet-processing order — which used to hand every such double-KO
  //    to slot 0 (the host), silently dropping slot 1's point. See QA O6 report.
  if (kills.length > 0) {
    for (const shooterSlot of kills) {
      c.scores[shooterSlot] = (c.scores[shooterSlot] || 0) + 1;
    }
    if (c.targetScore > 0 && c.scores.some((s) => s >= c.targetScore)) {
      // Someone reached the target this tick -> match over. winnerSlot returns
      // the sole leader, or null when the top scores are equal (DRAW) — the
      // same rule the time-limit path uses, so both paths tie-break identically.
      return { reason: "score", scores: c.scores.slice(), winner: winnerSlot(c.scores) };
    }
    // No one reached the target: this tick's kill(s) just end the round. A single
    // reset covers them all — respawnRound is a full reset, so N calls == 1.
    respawnRound(room);
  }
  return null;
}

// Build the full-state snapshot. Players are exposed BY SLOT INDEX — never any
// socket id (keeps O3's convention). bullets carry the owner SLOT only (same
// convention), plus position; scores are by slot.
function snapshot(room, tick) {
  const c = room.combat;
  return {
    tick,
    players: room.sockets.map((id, slot) => {
      const p = room.players[id];
      return {
        slot,
        character: p.character,
        x: round2(p.sim.x),
        y: round2(p.sim.y),
        aim: typeof p.aim === "number" ? round2(p.aim) : 0,
        hp: p.hp,
        // ammo + reloading are MAGE state (meaningful only for a mage); kept on
        // every slot (additive) so the O7c client / O7d interp never break.
        ammo: p.ammo,
        reloading: p.reloadRemainingMs > 0,
        // Boost charge as a 0..1 fraction for the HUD (additive, slot-indexed,
        // no socket id). 1 = full/ready to dash, 0 = just spent/recharging. Now
        // MELEE state (a mage never boosts, so its value stays 0).
        boost: round2((typeof p.boostCharge === "number" ? p.boostCharge : 0) / BOOST_MAX_MS),
        // F5a: MELEE swing cooldown REMAINING in ms (0 = ready; also 0 for a
        // mage). Additive field. A swing is detectable client-side as the rising
        // edge of this value (jumps to ~1000, then decays over ~30 frames).
        swingCooldownMs: Math.round(typeof p.swingCooldownMs === "number" ? p.swingCooldownMs : 0),
      };
    }),
    bullets: c ? c.bullets.map((b) => ({ slot: b.ownerSlot, x: round2(b.x), y: round2(b.y) })) : [],
    scores: c ? c.scores.slice() : [],
  };
}

// Coerce an aim value into a finite angle in radians, or null if unusable.
// Accepts a bare number, or an object carrying `a` / `aim` / `angle`. Anything
// else (NaN, Infinity, strings, missing) is rejected so the stored aim is never
// corrupted by garbage.
function sanitizeAim(raw) {
  let v = raw;
  if (raw && typeof raw === "object") v = raw.a ?? raw.aim ?? raw.angle;
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

// Store a player's latest input (last-write-wins buffer). Safe to call before a
// match starts; it just seeds the buffer the loop will read once it begins.
// player_input may ALSO fold in aim/fire/reload for clients that send one
// combined message; dedicated events (bufferAim/requestFire/requestReload) do
// the same thing for clients that split them out.
function bufferInput(room, socketId, raw) {
  const p = room.players[socketId];
  if (!p) return;
  p.input = sanitizeInput(raw);
  if (raw && typeof raw === "object") {
    if ("aim" in raw) bufferAim(room, socketId, raw.aim);
    if (raw.fire === true) requestFire(room, socketId);
    if (raw.reload === true) requestReload(room, socketId);
  }
}

// Set a player's latest aim angle (last-write-wins). Ignored if unparseable so a
// bad message leaves the previous good aim in place.
function bufferAim(room, socketId, raw) {
  const p = room.players[socketId];
  if (!p) return;
  const a = sanitizeAim(raw);
  if (a !== null) p.aim = a;
}

// Edge-triggered fire request: set a sticky flag the next tick consumes exactly
// once (so a burst of fire messages inside one tick still only spends one ammo,
// and a flag set between ticks is never lost). Harmless before a match starts.
function requestFire(room, socketId) {
  const p = room.players[socketId];
  if (!p) return;
  p.pendingFire = true;
}

// Edge-triggered reload request: the next tick starts a reload if eligible.
function requestReload(room, socketId) {
  const p = room.players[socketId];
  if (!p) return;
  p.pendingReload = true;
}

// Start the authoritative loop for a room. GUARDED so a re-fired both_ready (a
// ready-toggle after the match began — see O3 note) can never start a second
// loop: we only start from the "lobby" status and only if no loop exists.
// Returns true iff a loop was actually started.
function startMatch(io, room) {
  if (!room || room.status !== "lobby") return false;
  if (matches.has(room.code)) return false;

  room.status = "in_progress";

  // Seed authoritative positions + combat state by slot. Settings come from the
  // O3 room model (host-controlled targetScore / timeLimitMs).
  const settings = room.settings || {};
  room.combat = {
    bullets: [],
    scores: room.sockets.map(() => 0), // by slot
    targetScore: typeof settings.targetScore === "number" ? settings.targetScore : 0,
    timeLimitMs: typeof settings.timeLimitMs === "number" ? settings.timeLimitMs : 0,
    startMs: Date.now(),
  };
  room.sockets.forEach((id, slot) => {
    const spawn = SPAWNS[slot] || SPAWNS[SPAWNS.length - 1];
    const p = room.players[id];
    p.sim = { x: spawn.x, y: spawn.y };
    if (!p.input) p.input = { ...ZERO_INPUT };
    if (typeof p.aim !== "number") p.aim = DEFAULT_AIM[slot] || 0;
    p.hp = MAX_HP;
    p.ammo = MAX_AMMO;
    p.reloadRemainingMs = 0;
    p.pendingFire = false;
    p.pendingReload = false;
    // Melee swing starts ready (F5a); harmless/unused for a mage.
    p.swingCooldownMs = 0;
    // Boost budget (O6b): local `boosttime` starts at 0 -> empty at match start.
    p.boostCharge = 0;
    p.boostActiveMs = 0;
  });

  const entry = { interval: null, tick: 0 };
  entry.interval = setInterval(() => {
    entry.tick += 1;
    step(room); // movement (O4/O5)

    // Combat (O6). A kill that reaches the target score ends the match here;
    // otherwise check the wall-clock time limit (0 = unlimited, as local).
    let over = combatStep(room);
    if (!over && room.combat.timeLimitMs > 0) {
      if (Date.now() - room.combat.startMs >= room.combat.timeLimitMs) {
        over = { reason: "time", scores: room.combat.scores.slice(), winner: winnerSlot(room.combat.scores) };
      }
    }

    // Always ship the post-tick snapshot so clients see the final frame.
    io.to(room.code).emit("snapshot", snapshot(room, entry.tick));

    if (over) {
      room.status = "finished";
      io.to(room.code).emit("match_over", { code: room.code, ...over });
      stopMatch(room); // reuse O4 teardown — clears THIS interval, no orphan
    }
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
  bufferAim,
  requestFire,
  requestReload,
  isRunning,
  // internals exposed for tests / later phases
  sanitizeInput,
  sanitizeAim,
  velocityFor,
  applyBoostBudget,
  overlaps,
  resolveAxis,
  step,
  combatStep,
  fireBullet,
  performSwing,
  angDiff,
  roleOf,
  isMelee,
  respawnRound,
  winnerSlot,
  pointInBulletBlocker,
  segmentHitsBulletBlocker,
  pointHitsBody,
  snapshot,
  matches,
  BLOCKERS,
  BULLET_BLOCKERS,
  TICK_HZ,
  TICK_MS,
  DT,
  ARENA,
  SPEED,
  DIAG,
  PLAYER_HALF,
  SPAWNS,
  MAX_AMMO,
  MAX_HP,
  BULLET_SPEED,
  BULLET_LIFE_MS,
  RELOAD_MS,
  BOOST_SPEED,
  BOOST_DIAG,
  BOOST_MAX_MS,
  BOOST_DURATION_MS,
  PLAYER_SUBSTEP_PX,
  SWING_RANGE,
  SWING_HALF_ANGLE,
  SWING_COOLDOWN_MS,
  SWING_DAMAGE,
};
