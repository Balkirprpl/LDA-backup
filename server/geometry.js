// Map collision geometry (O5) for the authoritative online build.
//
// Transcribed verbatim from the FROZEN, read-only local scene public/main.js
// (~L308-336) and the asset texture sizes under public/assets/. A Phaser
// static-group `.create(x, y, tex)` creates a static sprite CENTERED at (x, y)
// at scale 1, whose physics body matches the texture's natural pixel size. So
// every blocker is an axis-aligned rectangle:
//
//     left = x - w/2   right  = x + w/2
//     top  = y - h/2   bottom = y + h/2
//
// WHAT BLOCKS (decision, mirrored from the local colliders at main.js L499-504):
// the local scene registers a player<->group collider ONLY for three groups,
// and both players collide with all three:
//     this.physics.add.collider(player,  platforms);   // L499
//     this.physics.add.collider(player,  pilars);      // L500
//     this.physics.add.collider(player,  lake);        // L501
//     this.physics.add.collider(player2, lake);        // L502
//     this.physics.add.collider(player2, platforms);   // L503
//     this.physics.add.collider(player2, pilars);      // L504
// => platforms + pilars + LAKE all block movement, identically for both
//    players. Lakes are NOT passable (answers the O5 "flag lake behaviour"
//    question): locally you cannot walk into the lake, so neither can you here.
//
// WHAT DOES NOT BLOCK: the `depth` group (pilar1-4, main.js L322-325) has NO
// collider anywhere in the scene -- it is drawn for visual depth behind the
// thin `pilar` strips and is deliberately OMITTED here. The thin 48x7 `pilar`
// rects are the real blockers, exactly as locally.
//
// Texture sizes (read from the PNGs, scale 1):
//   platform.png 400x32   platformvert.png 41x316   pilar.png 48x7
//   lake1 171x75  lake2 48x146  lake3 110x29  lake4 46x99
//   lakea 145x94  lakeb 99x34   lakec 48x122
//
// NOTE several `platforms` rects sit partly or wholly OUTSIDE the 1024x620
// arena (e.g. x=-100, x=1124): these are the map's border walls. They overlap
// the O4 outer-bounds clamp and do no harm -- the clamp still owns the arena
// edge; these just reinforce it. Kept so the transcription stays 1:1 with the
// local scene rather than second-guessing which walls "matter".

// Each entry: [name, centerX, centerY, textureWidth, textureHeight].
// Grouped so the list reads against main.js line-for-line.
const SOURCE = [
  // platforms -> "ground" = platform.png 400x32 (main.js L308-315)
  ["ground", 713, 40, 400, 32],
  ["ground", 310, 40, 400, 32],
  ["ground", 310, 610, 400, 32],
  ["ground", 713, 610, 400, 32],
  ["ground", -100, 300, 400, 32],
  ["ground", -100, 415, 400, 32],
  ["ground", 1124, 300, 400, 32],
  ["ground", 1124, 415, 400, 32],
  // platforms -> "groundvert" = platformvert.png 41x316 (main.js L316-321)
  ["groundvert", 90, 558, 41, 316],
  ["groundvert", 934, 558, 41, 316],
  ["groundvert", 90, 157, 41, 316],
  ["groundvert", 934, 157, 41, 316],
  ["groundvert", -15, 310, 41, 316],
  ["groundvert", 1039, 310, 41, 316],
  // pilars -> "pilar" = pilar.png 48x7 (main.js L326-329)
  ["pilar", 224, 175, 48, 7],
  ["pilar", 800, 175, 48, 7],
  ["pilar", 798, 493, 48, 7],
  ["pilar", 224, 497, 48, 7],
  // lake (main.js L330-336)
  ["lake1", 422, 314, 171, 75],
  ["lake2", 422, 230, 48, 146],
  ["lake3", 477, 173, 110, 29],
  ["lake4", 511, 130, 46, 99],
  ["lakea", 374, 485, 145, 94],
  ["lakeb", 485, 500, 99, 34],
  ["lakec", 513, 553, 48, 122],
];

// Precompute the axis-aligned rects once. Exported shape is intentionally plain
// data (no behaviour) so the sim can iterate it cheaply every tick.
const BLOCKERS = SOURCE.map(([name, cx, cy, w, h]) => ({
  name,
  left: cx - w / 2,
  right: cx + w / 2,
  top: cy - h / 2,
  bottom: cy + h / 2,
}));

// BULLET collision geometry (O6) — a SUBSET of BLOCKERS. Transcribed from the
// frozen local scene: bullets overlap ONLY platforms and pilars
//     this.physics.add.overlap(platforms, playerBullets, hitparede); // main.js L509
//     this.physics.add.overlap(pilars,    playerBullets, hitparede); // main.js L510
// There is deliberately NO `overlap(lake, playerBullets)` in the local scene, so
// bullets fly OVER the lake even though PLAYERS cannot walk into it. That is the
// key asymmetry between movement-collision (BLOCKERS, lake included) and
// bullet-collision (BULLET_BLOCKERS, lake EXCLUDED). The lake rects all have
// names beginning "lake"; everything else (ground / groundvert / pilar) blocks
// bullets.
const BULLET_BLOCKERS = BLOCKERS.filter((b) => !b.name.startsWith("lake"));

// Player collision body (O5) — the SINGLE SOURCE OF TRUTH for the body half-
// extents, shared by the sim's outer-bounds clamp, its obstacle resolution, and
// (later) O6 combat hit-detection. Lives here, in the dependency-free geometry
// module, so combat can `require("./geometry")` for both the blockers and the
// body without pulling in the sim loop (which would risk a circular dep once
// the sim requires the combat module).
//
// Faithful to the FROZEN local scene (public/main.js L296-305): the "dude"
// sprite is created, then setScale(2), then setSize(11, 18, true). In Phaser
// 3.19.0 Arcade physics the body TRACKS the sprite's scale —
// Body.updateBounds() recomputes `width = sourceWidth * scaleX` every frame
// (src/physics/arcade/Body.js L816-823) — so although setSize stores 11x18 at
// scale 1 initially, the first preUpdate rescales it by 2. The EFFECTIVE in-game
// body is therefore 22 x 36 px, i.e. half-extents 11 x 18 (halfWidth =
// floor(22/2) = 11, halfHeight = floor(36/2) = 18 — the floor makes the half-
// extents land exactly on the setSize numbers at scale 2). O4/O5 previously used
// the full 34x40 sprite FRAME (half 17x20), which collided too fat — tighter
// gaps than local, and would have inflated the O6 combat hitbox. This matches
// local instead.
const PLAYER_HALF = { w: 11, h: 18 };

// Does the line segment (x0,y0)->(x1,y1) touch the axis-aligned rect `r`
// ({left,right,top,bottom})? Liang-Barsky parametric clip: clip the segment's
// t-parameter [0,1] to each of the rect's four slabs; an intersection remains
// iff the surviving interval is non-empty (t0 <= t1). INCLUSIVE on the edges —
// a segment that merely grazes a face counts as touching, matching the bullet
// rule that a graze against a wall face stops the shot (pointInBulletBlocker is
// inclusive too). Pure geometry, no behaviour — cheap to call per swing.
function segmentIntersectsRect(x0, y0, x1, y1, r) {
  const dx = x1 - x0;
  const dy = y1 - y0;
  let t0 = 0;
  let t1 = 1;
  // [direction-coefficient p, distance-to-edge q] for the four half-planes.
  const edges = [
    [-dx, x0 - r.left],
    [dx, r.right - x0],
    [-dy, y0 - r.top],
    [dy, r.bottom - y0],
  ];
  for (const [p, q] of edges) {
    if (p === 0) {
      // Parallel to this slab: outside it (q<0) means no intersection at all.
      if (q < 0) return false;
    } else {
      const t = q / p;
      if (p < 0) {
        if (t > t1) return false; // enters the slab after it has already exited
        if (t > t0) t0 = t;
      } else {
        if (t < t0) return false; // exits the slab before it has entered
        if (t < t1) t1 = t;
      }
    }
  }
  return t0 <= t1;
}

// Line-of-sight predicate: does the segment cross ANY bullet-blocking wall
// (platforms + pilars, NOT lake — the SAME rects bullets test)? Used by the
// melee swing's LOS gate (F13) so a swing cannot connect THROUGH a wall. Lakes
// are deliberately excluded: players cannot stand in a lake (BLOCKERS includes
// lake for movement), so there is never a swing with a lake strictly between
// two player centres — lake occlusion is moot, exactly as for bullets.
function segmentHitsBulletBlocker(x0, y0, x1, y1) {
  for (const b of BULLET_BLOCKERS) {
    if (segmentIntersectsRect(x0, y0, x1, y1, b)) return true;
  }
  return false;
}

module.exports = {
  BLOCKERS,
  BULLET_BLOCKERS, // platforms + pilars only (NO lake) — the O6 bullet-vs-world set
  PLAYER_HALF, // player body half-extents; the shared body constant (see above)
  SOURCE, // raw [name, cx, cy, w, h] rows, for tests / auditing the transcription
  segmentIntersectsRect, // generic segment-vs-AABB (Liang-Barsky), inclusive edges
  segmentHitsBulletBlocker, // F13 melee LOS: segment crosses a platform/pilar?
};
