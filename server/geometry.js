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

module.exports = {
  BLOCKERS,
  SOURCE, // raw [name, cx, cy, w, h] rows, for tests / auditing the transcription
};
