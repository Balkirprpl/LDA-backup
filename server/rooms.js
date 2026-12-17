// Online private-room model (O2) for the authoritative multiplayer build.
//
// Forked from the local hotseat flow: the local lobby (req_player/player_ok)
// is untouched and lives in server.js. This module owns shareable-code rooms
// that the authoritative sim (O4+) will later run inside.
//
// Transport: socket.io's own rooms (socket.join(code)) scope broadcasts; the
// Map<code, Room> here is the source of truth for membership/status.

const MAX_PLAYERS = 2;
const CODE_LEN = 5;
// No ambiguous characters (0/O, 1/I/L) so codes are easy to share out loud.
const CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";

class Room {
  constructor(code) {
    this.code = code;
    this.sockets = []; // socket ids, in join order; [0] is the creator/host
    this.state = null; // authoritative sim snapshot — stubbed for O2, filled in O4+
    this.settings = {}; // match settings (character picks etc.) — filled in O3+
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
    if (!this.hasSocket(id)) this.sockets.push(id);
  }

  remove(id) {
    this.sockets = this.sockets.filter((s) => s !== id);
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

  // On disconnect, leave rooms and notify any surviving member; empty rooms are
  // garbage-collected by the manager.
  socket.on("disconnect", () => {
    const affected = manager.leaveAll(socket.id);
    for (const room of affected) {
      if (room.count > 0) {
        io.to(room.code).emit("player_left", { code: room.code, players: room.count });
      }
    }
  });
}

module.exports = { Room, RoomManager, registerRoomHandlers, MAX_PLAYERS, CODE_LEN };
