// Online private-room model (O2) for the authoritative multiplayer build.
//
// Forked from the local hotseat flow: the local lobby (req_player/player_ok)
// is untouched and lives in server.js. This module owns shareable-code rooms
// that the authoritative sim (O4+) will later run inside.
//
// Transport: socket.io's own rooms (socket.join(code)) scope broadcasts; the
// Map<code, Room> here is the source of truth for membership/status.

const sim = require("./sim");

const MAX_PLAYERS = 2;
const CODE_LEN = 5;
// No ambiguous characters (0/O, 1/I/L) so codes are easy to share out loud.
const CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";

// Character roster (O3, D-a): exactly 2 selectable characters mapped to the
// existing local sprite sheets. DUPLICATES ALLOWED — both players may pick the
// same id; there is deliberately no exclusivity check.
//
// F5a asymmetric combat keys abilities off these ids (see server/sim.js roleOf):
//   player1 (player1big) => MAGE  (ranged fireball + reload + ammo; no boost)
//   player2 (player2big) => MELEE (aimed swing; no ammo/reload; boost enabled)
const ROSTER = {
  player1: { id: "player1", sprite: "player1big" },
  player2: { id: "player2", sprite: "player2big" },
};

// Match settings data shape (O3, D-b): reuse the LOCAL game's score/time model.
// Local defaults live in public/start.js (pontos = 5 target score, step 5, max
// 60; tempo = 60000ms time limit). Mirrored here, local scenes untouched.
const DEFAULT_SETTINGS = { targetScore: 5, timeLimitMs: 60000 };

class Room {
  constructor(code) {
    this.code = code;
    this.sockets = []; // socket ids, in join order; [0] is the creator/host
    // Per-player lobby state (O3): socketId -> { character, ready }. The sim
    // (O4+) will read these character picks when spinning up Room.state.
    this.players = {};
    this.state = null; // authoritative sim snapshot — stubbed, filled in O4+
    // Match settings (O3, D-b): score/time, host-controlled. Seeded from the
    // local game's defaults.
    this.settings = { ...DEFAULT_SETTINGS };
    this.status = "lobby"; // "lobby" | "in_progress" | "finished"
  }

  get count() {
    return this.sockets.length;
  }

  isFull() {
    return this.sockets.length >= MAX_PLAYERS;
  }

  isInProgress() {
    return this.status === "in_progress";
  }

  hasSocket(id) {
    return this.sockets.includes(id);
  }

  add(id) {
    if (!this.hasSocket(id)) {
      this.sockets.push(id);
      this.players[id] = { character: null, ready: false };
    }
  }

  remove(id) {
    this.sockets = this.sockets.filter((s) => s !== id);
    delete this.players[id];
  }

  // Slot index (0 = host) of a socket, or -1 if not a member.
  slotOf(id) {
    return this.sockets.indexOf(id);
  }

  // Public picks snapshot in slot order — no socket ids leaked to clients.
  playerList() {
    return this.sockets.map((id, slot) => ({
      slot,
      character: this.players[id].character,
      ready: this.players[id].ready,
    }));
  }

  // Return a FINISHED room to the pre-match lobby so the SAME members (same
  // slots, same sockets, same host-chosen settings) can play another match
  // without any reconnect/re-create/re-join (O6d). Clears each player's pick +
  // readiness so both must re-pick and re-confirm before the next both_ready,
  // and drops the finished match's authoritative state. Scores are NOT held at
  // room level — sim.startMatch rebuilds room.combat (scores all 0) on the next
  // start — but we null it here too so a lobby-status room never carries stale
  // finished-match scores. Sockets, slots and settings are deliberately kept.
  rearmForRematch() {
    this.status = "lobby";
    for (const id of this.sockets) {
      if (this.players[id]) {
        this.players[id].character = null;
        this.players[id].ready = false;
      }
    }
    this.combat = null; // re-seeded (scores -> 0) by sim.startMatch
    this.state = null;
  }

  // Both slots filled, each has picked a character and confirmed ready.
  bothReady() {
    return (
      this.count === MAX_PLAYERS &&
      this.sockets.every((id) => this.players[id].character && this.players[id].ready)
    );
  }
}

class RoomManager {
  constructor() {
    this.rooms = new Map(); // code -> Room
  }

  _genCode() {
    for (let attempt = 0; attempt < 10000; attempt++) {
      let code = "";
      for (let i = 0; i < CODE_LEN; i++) {
        code += CODE_ALPHABET[Math.floor(Math.random() * CODE_ALPHABET.length)];
      }
      if (!this.rooms.has(code)) return code; // collision-checked
    }
    throw new Error("room code space exhausted");
  }

  create() {
    const code = this._genCode();
    const room = new Room(code);
    this.rooms.set(code, room);
    return room;
  }

  get(code) {
    return this.rooms.get(code);
  }

  // Find the room a given socket currently belongs to (membership is unique in
  // this model — a socket is only ever in one room), or null.
  findBySocket(socketId) {
    for (const room of this.rooms.values()) {
      if (room.hasSocket(socketId)) return room;
    }
    return null;
  }

  delete(code) {
    this.rooms.delete(code);
  }

  // Remove a socket from whatever room it is in; drop rooms left empty so we
  // don't leak them. (Full disconnect/reconnect grace is O8; here we just keep
  // the Map clean.) Returns the rooms the socket was removed from.
  leaveAll(socketId) {
    const affected = [];
    for (const room of this.rooms.values()) {
      if (room.hasSocket(socketId)) {
        room.remove(socketId);
        affected.push(room);
        if (room.count === 0) this.rooms.delete(room.code);
      }
    }
    return affected;
  }
}

// Emit both_ready to the whole room once both players have picked a character
// and confirmed ready, then kick off the authoritative sim loop (O4).
//
// GUARDED on room.status: we only act while the room is still in "lobby". A
// ready-toggle after the match has begun can re-satisfy bothReady(), but by
// then status is "in_progress", so neither both_ready re-fires nor a second
// loop starts (sim.startMatch is itself guarded too — belt and braces).
function maybeBothReady(io, room) {
  if (room.status !== "lobby") return;
  if (!room.bothReady()) return;
  io.to(room.code).emit("both_ready", {
    code: room.code,
    players: room.playerList(),
    settings: room.settings,
  });
  // Flip lobby -> in_progress and spin up the 30Hz loop for this room.
  sim.startMatch(io, room);
}

// Wire one connected socket's online-room events to the shared manager.
// server.js calls this once per connection, alongside the local handlers.
function registerRoomHandlers(io, socket, manager) {
  // create_room: mint a unique code, create the room, host joins, reply with code.
  socket.on("create_room", () => {
    let room;
    try {
      room = manager.create();
    } catch (err) {
      socket.emit("room_error", { reason: "server_error" });
      return;
    }
    room.add(socket.id);
    socket.join(room.code);
    socket.emit("room_created", { code: room.code, players: room.count });
  });

  // join_room {code}: validate (exists? in progress? full?) then join; on
  // success broadcast room_ready to BOTH members. Explicit errors, never silence.
  socket.on("join_room", (payload) => {
    const raw = payload && typeof payload.code === "string" ? payload.code : null;
    const code = raw ? raw.trim().toUpperCase() : null;
    if (!code) {
      socket.emit("room_error", { reason: "malformed" });
      return;
    }
    const room = manager.get(code);
    if (!room) {
      socket.emit("room_error", { reason: "unknown", code });
      return;
    }
    if (room.isInProgress()) {
      socket.emit("room_error", { reason: "in_progress", code });
      return;
    }
    if (room.isFull() && !room.hasSocket(socket.id)) {
      socket.emit("room_error", { reason: "full", code });
      return;
    }
    room.add(socket.id);
    socket.join(code);
    io.to(code).emit("room_ready", { code, players: room.count });
  });

  // select_character {id}: store the per-player pick. Duplicates allowed (both
  // players may pick the same id — no exclusivity check). Explicit errors for
  // malformed payload / unknown id, consistent with O2's room_error style.
  socket.on("select_character", (payload) => {
    const room = manager.findBySocket(socket.id);
    if (!room) {
      socket.emit("room_error", { reason: "not_in_room" });
      return;
    }
    const id = payload && typeof payload.id === "string" ? payload.id : null;
    if (!id) {
      socket.emit("room_error", { reason: "malformed" });
      return;
    }
    if (!ROSTER[id]) {
      socket.emit("room_error", { reason: "invalid_character", id });
      return;
    }
    room.players[socket.id].character = id;
    // A character change un-confirms readiness so both_ready can't fire on a
    // stale pick.
    room.players[socket.id].ready = false;
    io.to(room.code).emit("character_selected", { code: room.code, players: room.playerList() });
    maybeBothReady(io, room);
  });

  // player_ready {ready?}: confirm (or clear) readiness. Requires a character
  // first. both_ready fires once both players are ready.
  socket.on("player_ready", (payload) => {
    const room = manager.findBySocket(socket.id);
    if (!room) {
      socket.emit("room_error", { reason: "not_in_room" });
      return;
    }
    const me = room.players[socket.id];
    if (!me.character) {
      socket.emit("room_error", { reason: "no_character" });
      return;
    }
    me.ready = payload && typeof payload.ready === "boolean" ? payload.ready : true;
    io.to(room.code).emit("character_selected", { code: room.code, players: room.playerList() });
    maybeBothReady(io, room);
  });

  // rematch: a FINISHED room's members ask to play again WITHOUT leaving or
  // rejoining (same sockets, same slots, same host-chosen settings) — the fix
  // for the O7f gap where a finished room never returned to the lobby, so a
  // re-fired both_ready was ignored and no 2nd match could start (O6d).
  //
  // COORDINATION MODEL (either-resets, both-re-ready): EITHER player's rematch
  // is enough to re-arm the room back to "lobby"; the OTHER player's rematch
  // then arrives while the room is already "lobby" and is a harmless no-op (the
  // guard below). From there the EXISTING select_character/player_ready ->
  // both_ready path re-fires sim.startMatch for match #2 — so BOTH players must
  // still re-pick + re-confirm before it actually starts (that re-ready gate is
  // the "both agree" coordination). A player who clicks Back instead of
  // rematching simply disconnects: the existing disconnect handler emits
  // player_left to the survivor, so the other side is told, never left hanging.
  //
  // GUARDED on status: we ONLY re-arm a "finished" room. A rematch in an
  // "in_progress" room (stray / mid-match) or an already-"lobby" room (the 2nd
  // player, or a room that never started) is ignored safely — no double reset,
  // and critically no second sim loop (sim.startMatch stays gated on "lobby" +
  // no existing loop, so a double-start is impossible either way).
  socket.on("rematch", () => {
    const room = manager.findBySocket(socket.id);
    if (!room) {
      socket.emit("room_error", { reason: "not_in_room" });
      return;
    }
    if (room.status !== "finished") return; // only a finished room re-arms
    room.rearmForRematch();
    // Refresh both char-select panels to the cleared pre-match state. Reuses
    // O3's existing character_selected event — no new client contract — so a
    // player already back in char-select sees the reset picks immediately.
    io.to(room.code).emit("character_selected", { code: room.code, players: room.playerList() });
  });

  // set_settings {targetScore?, timeLimitMs?}: HOST-only. Validates against the
  // local score/time model and echoes the merged settings to both players.
  socket.on("set_settings", (payload) => {
    const room = manager.findBySocket(socket.id);
    if (!room) {
      socket.emit("room_error", { reason: "not_in_room" });
      return;
    }
    if (room.slotOf(socket.id) !== 0) {
      socket.emit("room_error", { reason: "not_host" });
      return;
    }
    if (!payload || typeof payload !== "object") {
      socket.emit("room_error", { reason: "malformed" });
      return;
    }
    const next = { ...room.settings };
    if ("targetScore" in payload) {
      const v = payload.targetScore;
      if (typeof v !== "number" || !Number.isFinite(v) || v < 0 || v > 60) {
        socket.emit("room_error", { reason: "malformed" });
        return;
      }
      next.targetScore = v;
    }
    if ("timeLimitMs" in payload) {
      const v = payload.timeLimitMs;
      if (typeof v !== "number" || !Number.isFinite(v) || v < 0) {
        socket.emit("room_error", { reason: "malformed" });
        return;
      }
      next.timeLimitMs = v;
    }
    room.settings = next;
    io.to(room.code).emit("settings_updated", { code: room.code, settings: room.settings });
  });

  // player_input {up?,down?,left?,right?,boost?}: buffer this socket's LATEST
  // movement intent (last-write-wins). `boost` is a HELD dash intent (O6b), gated
  // server-side by the player's budget. High-frequency event: no error replies,
  // and a socket not in a room is simply ignored. The 30Hz loop reads this buffer.
  socket.on("player_input", (payload) => {
    const room = manager.findBySocket(socket.id);
    if (!room) return;
    sim.bufferInput(room, socket.id, payload);
  });

  // --- O6 combat inputs. All high-frequency / fire-and-forget: no error replies,
  // a socket not in a room is silently ignored. aim is last-write-wins; fire and
  // reload are edge triggers the 30Hz loop consumes. (Clients may instead fold
  // aim/fire/reload into player_input — bufferInput handles that form too.)

  // player_aim {a} | a : latest aim angle (radians, screen-space atan2(dy,dx)).
  socket.on("player_aim", (payload) => {
    const room = manager.findBySocket(socket.id);
    if (!room) return;
    sim.bufferAim(room, socket.id, payload);
  });

  // player_fire : pull the trigger once (server gates on ammo + reload).
  socket.on("player_fire", () => {
    const room = manager.findBySocket(socket.id);
    if (!room) return;
    sim.requestFire(room, socket.id);
  });

  // player_reload : begin a reload (server gates on ammo < clip, not reloading).
  socket.on("player_reload", () => {
    const room = manager.findBySocket(socket.id);
    if (!room) return;
    sim.requestReload(room, socket.id);
  });

  // On disconnect, leave rooms and notify any surviving member; empty rooms are
  // garbage-collected by the manager. Any running sim loop for an affected room
  // is stopped so no interval is orphaned (reconnect/resume is O8).
  socket.on("disconnect", () => {
    const affected = manager.leaveAll(socket.id);
    for (const room of affected) {
      sim.stopMatch(room);
      if (room.count > 0) {
        io.to(room.code).emit("player_left", { code: room.code, players: room.count });
      }
    }
  });
}

module.exports = {
  Room,
  RoomManager,
  registerRoomHandlers,
  MAX_PLAYERS,
  CODE_LEN,
  ROSTER,
  DEFAULT_SETTINGS,
};
