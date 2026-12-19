// Online private-room model (O2) for the authoritative multiplayer build.
//
// Forked from the local hotseat flow: the local lobby (req_player/player_ok)
// is untouched and lives in server.js. This module owns shareable-code rooms
// that the authoritative sim (O4+) will later run inside.
//
// Transport: socket.io's own rooms (socket.join(code)) scope broadcasts; the
// Map<code, Room> here is the source of truth for membership/status.

const sim = require("./sim");
// F6 — pure both-accept rematch gate (headless-testable, no socket/Room coupling).
const rematchGate = require("./rematch");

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
    // F6 rematch both-accept gate: slot -> true once that player has asked for a
    // rematch of the FINISHED match. Re-armed (cleared) on every rematch and on
    // each new match, so a stale accept can never auto-fire a later round.
    this.rematchAccepts = {};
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
    // F12 #3: a membership change invalidates any pending rematch consent. Clear
    // the slot-keyed accepts here (the one canonical departure point) so a
    // departed player's stale accept can never help satisfy the both-accept gate
    // for whoever occupies that slot next. (ctor + rearmForRematch also clear.)
    this.rematchAccepts = {};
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
    this.rematchAccepts = {}; // F6: a fresh round must be re-accepted by both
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
    // O9 public quick-match: FIFO queue of sockets waiting to be auto-paired.
    // Holds live socket objects (not just ids) so a pairing can socket.join the
    // new room's socket.io room for the waiter. At most ONE socket at a time
    // ever sits here before a partner arrives — the moment a second waiter shows
    // up they are paired into a Room and the queue drains back to empty.
    this.waiting = [];
  }

  // --- O9 quick-match FIFO queue -----------------------------------------
  // All queue mutation lives on the manager so there is ONE source of truth for
  // "who is waiting", mirroring how `rooms` is the one source of truth for
  // membership. The socket handlers never touch `this.waiting` directly.

  isWaiting(id) {
    return this.waiting.some((s) => s.id === id);
  }

  // Add a socket to the back of the FIFO queue. Idempotent: a socket already
  // waiting is NOT enqueued again (no double-enqueue on a repeated quick_match),
  // and it keeps its original place in line. Returns true only on a real enqueue.
  enqueueWaiter(socket) {
    if (this.isWaiting(socket.id)) return false;
    this.waiting.push(socket);
    return true;
  }

  // Remove a socket from the queue by id (leave_room / disconnect / switch to
  // create/join). Returns the removed socket, or null if it wasn't waiting — so
  // no orphaned/leaked queue entry survives a departure.
  dequeueWaiter(id) {
    const i = this.waiting.findIndex((s) => s.id === id);
    if (i === -1) return null;
    return this.waiting.splice(i, 1)[0];
  }

  // Pop the FIRST still-connected waiter (excluding `excludeId`, so a socket is
  // never paired with itself). Stale/disconnected entries are discarded as we go
  // — a backstop; the disconnect handler already dequeues them. null if none.
  takeWaiter(excludeId) {
    while (this.waiting.length) {
      const s = this.waiting.shift();
      if (s.id === excludeId) continue;
      if (s.connected === false) continue;
      return s;
    }
    return null;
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

  // Find the room a given socket currently belongs to, or null. Membership is
  // unique in this model — F12 #1 makes create_room/join_room drop any prior
  // room before entering a new one, so a socket is only ever in ONE room and this
  // can never silently return a stale/second room. (Deleted rooms are removed
  // from `this.rooms`, so a GC'd zombie is never returned either.)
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

// O8 own-slot hardening — PURE, headless-testable. Given a room's slot-ordered
// socket ids and a recipient socket id, return the integer slot (0 = host) that
// recipient occupies, or -1 if it is not a member. The server echoes this to
// each socket as the `you` field so the client never has to DERIVE its own slot
// from the create=0 / join=1 lifecycle (which would drift if slots ever
// reorder). Factored out so it can be unit-tested without a live io/socket.
function ownSlotOf(sockets, socketId) {
  return Array.isArray(sockets) ? sockets.indexOf(socketId) : -1;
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

// F12 — the SINGLE room-departure path, shared by leave_room, disconnect AND the
// create_room/join_room one-room-per-socket enforcement. Removes `socket` from
// every room it belongs to (all EXCEPT keepCode when given — create/join keep the
// room being entered) and fully resolves each affected room:
//   - stop its authoritative sim loop (no orphaned 30Hz interval),
//   - GC a room left empty,
//   - a room that still has a survivor gets a player_left; and if the departure
//     happened mid-match ('in_progress') or post-match ('finished') the WHOLE
//     room is torn down (survivor's socket evicted + room GC'd). F6 already
//     routes the lone survivor to the menu and the match can never resume, so
//     this kills the count==1 ZOMBIE that used to leak — stuck forever in
//     'in_progress'/'finished', rejecting every future join on that code (#2).
// Room.remove() clears that room's stale rematchAccepts (#3). A 'lobby' room that
// merely drops to one player is KEPT (a new guest can still join). Returns the
// affected rooms.
function releaseSocket(io, socket, manager, reason, keepCode) {
  const affected = [];
  // Snapshot the room list: we delete from the manager while iterating.
  for (const room of [...manager.rooms.values()]) {
    if (keepCode && room.code === keepCode) continue;
    if (!room.hasSocket(socket.id)) continue;
    room.remove(socket.id);
    sim.stopMatch(room); // idempotent; no-op if this room had no running loop
    socket.leave(room.code); // drop the leaver's socket.io room membership too
    if (room.count === 0) {
      manager.delete(room.code);
    } else {
      io.to(room.code).emit("player_left", { code: room.code, players: room.count, reason });
      if (room.status === "in_progress" || room.status === "finished") {
        io.in(room.code).socketsLeave(room.code); // evict the lone survivor server-side
        manager.delete(room.code); // ... and GC — no count==1 zombie (#2)
      }
    }
    affected.push(room);
  }
  return affected;
}

// Wire one connected socket's online-room events to the shared manager.
// server.js calls this once per connection, alongside the local handlers.
function registerRoomHandlers(io, socket, manager) {
  // create_room: mint a unique code, create the room, host joins, reply with code.
  socket.on("create_room", () => {
    // O9: leaving the quick-match queue to host a private room drops the queue
    // seat, so a stale waiter can never be paired after switching to Create.
    manager.dequeueWaiter(socket.id);
    // F12 #1: a socket belongs to AT MOST one room. Drop any prior membership
    // (notifying/tearing down per #2) before minting a new one, so findBySocket
    // can never route this socket's handlers to a stale room.
    releaseSocket(io, socket, manager, "left");
    let room;
    try {
      room = manager.create();
    } catch (err) {
      socket.emit("room_error", { reason: "server_error" });
      return;
    }
    room.add(socket.id);
    socket.join(room.code);
    // O8: echo the creator's OWN slot (`you`, always 0 for the host) so the
    // client prefers the authoritative value over its create=0 derivation.
    // Additive — code/players unchanged for back-compat.
    socket.emit("room_created", {
      code: room.code,
      players: room.count,
      you: ownSlotOf(room.sockets, socket.id),
    });
  });

  // join_room {code}: validate (exists? in progress? full?) then join; on
  // success broadcast room_ready to BOTH members. Explicit errors, never silence.
  socket.on("join_room", (payload) => {
    // O9: switching from the quick-match queue to an explicit join drops the
    // queue seat (same reasoning as create_room).
    manager.dequeueWaiter(socket.id);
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
    // F12 #1: now that the target join is known-valid, leave any OTHER room this
    // socket was in (keepCode = this room, so an idempotent re-join of the SAME
    // code never tears itself down) — one room per socket, no cross-room misroute.
    releaseSocket(io, socket, manager, "left", code);
    room.add(socket.id);
    socket.join(code);
    // O8: emit room_ready PER-SOCKET so each member learns its OWN slot via
    // `you` (host you:0, guest you:1) rather than deriving it. Payload is
    // otherwise unchanged (code/players), so a client that ignores `you` and
    // falls back to the create=0/join=1 derivation still works (back-compat).
    for (const id of room.sockets) {
      io.to(id).emit("room_ready", {
        code,
        players: room.count,
        you: ownSlotOf(room.sockets, id),
      });
    }
  });

  // quick_match: public FIFO matchmaking. A socket asks to be auto-paired with
  // the next waiter. If someone is already waiting, the FIRST two in line are
  // paired into a fresh Room (REUSING the O2 Room model — not a second room
  // type) and BOTH get the SAME room_ready contract join_room emits, so the
  // client's existing room_ready -> OnlineCharSelect flow Just Works. Otherwise
  // this socket takes a seat at the back of the queue until a partner arrives.
  socket.on("quick_match", () => {
    // Already queued -> idempotent: a repeated quick_match keeps the existing
    // FIFO seat (no double-enqueue) and does nothing else. Checked FIRST so the
    // socket's place in line is never lost to a stray second click. A waiting
    // socket is in no room, so there is nothing to release here.
    if (manager.isWaiting(socket.id)) return;
    // One room per socket (mirrors create/join): drop any prior room membership
    // before entering matchmaking, so we never pair a socket that's still half
    // in an old room.
    releaseSocket(io, socket, manager, "left");
    const partner = manager.takeWaiter(socket.id);
    if (!partner) {
      // No partner yet — wait. (disconnect/leave_room dequeue us, so no leak.)
      manager.enqueueWaiter(socket);
      return;
    }
    // Two waiters -> a real Room. The partner was waiting first, so it becomes
    // the host (slot 0); the arriving socket is the guest (slot 1).
    let room;
    try {
      room = manager.create();
    } catch (err) {
      socket.emit("room_error", { reason: "server_error" });
      // Minting failed: don't strand the partner — put it back at the FRONT of
      // the queue (it was first) so the next quick_match re-pairs it.
      if (partner.connected !== false) manager.waiting.unshift(partner);
      return;
    }
    room.add(partner.id);
    room.add(socket.id);
    partner.join(room.code);
    socket.join(room.code);
    // Same per-socket room_ready as join_room: each side learns its OWN slot via
    // `you` (host 0, guest 1); payload is otherwise identical (code + count).
    for (const id of room.sockets) {
      io.to(id).emit("room_ready", {
        code: room.code,
        players: room.count,
        you: ownSlotOf(room.sockets, id),
      });
    }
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
  // COORDINATION MODEL (F6: BOTH-accept, then both-re-ready). CHANGED from O6d's
  // either-resets model, which stranded the other player when one clicked
  // Rematch and the other clicked Back-to-menu (the accepter landed alone in
  // char-select). Now ONE player's rematch only RECORDS their acceptance and
  // broadcasts the tally (rematch_state) so the UI can say "waiting for the
  // other player"; the room re-arms to "lobby" + emits rematch_ready ONLY once
  // BOTH present slots have accepted (rematchGate.allAccepted). From there the
  // EXISTING select_character/player_ready -> both_ready path re-fires
  // sim.startMatch for match #2. A player who backs out instead of accepting
  // leaves (leave_room / disconnect) -> player_left tells the waiting survivor,
  // whose client routes them to the menu, never left hanging.
  //
  // GUARDED on status: we ONLY coordinate a "finished" room. A rematch in an
  // "in_progress" room (stray / mid-match) or an already-"lobby" room (after the
  // gate already fired, or a room that never started) is ignored safely — no
  // reset, and critically no second sim loop (sim.startMatch stays gated on
  // "lobby" + no existing loop, so a double-start is impossible either way).
  socket.on("rematch", () => {
    const room = manager.findBySocket(socket.id);
    if (!room) {
      socket.emit("room_error", { reason: "not_in_room" });
      return;
    }
    if (room.status !== "finished") return; // only a finished room coordinates
    const slot = room.slotOf(socket.id);
    room.rematchAccepts = rematchGate.recordAccept(room.rematchAccepts, slot);
    const slots = room.sockets.map((_, i) => i);
    // Broadcast the current accept tally so each side can reflect "you asked for
    // a rematch — waiting for the other player". NEW event; old clients ignore it.
    io.to(room.code).emit("rematch_state", {
      code: room.code,
      accepted: rematchGate.acceptedFlags(room.rematchAccepts, slots),
    });
    if (!rematchGate.allAccepted(room.rematchAccepts, slots)) return; // wait for both
    // Both agreed: re-arm the finished room back to the lobby (clears picks +
    // readiness + accepts, drops finished combat/scores) and tell BOTH sides to
    // advance to char-select for match #2 — same room, no reconnect/re-create.
    room.rearmForRematch();
    io.to(room.code).emit("rematch_ready", { code: room.code });
    // Refresh both char-select panels to the cleared pre-match state. Reuses
    // O3's existing character_selected event so a client already in char-select
    // (the rematch_ready target) sees the reset picks immediately.
    io.to(room.code).emit("character_selected", { code: room.code, players: room.playerList() });
  });

  // leave_room: an EXPLICIT pre-match / post-match leave (F1). The player chose
  // Leave/Back, so free their slot immediately and notify the partner rather
  // than waiting for socket-close detection. Reuses the SAME teardown path as
  // disconnect (leaveAll -> GC + stopMatch + player_left) so there is exactly
  // one room-lifecycle surface. The disconnect handler remains the backstop if
  // this emit never flushes (the client navigates away right after). An `ack`
  // (left_room) lets a client that stays connected proceed deterministically.
  socket.on("leave_room", () => {
    // O9: Back/Leave while quick-matching cancels the search — drop the queue
    // seat so no orphaned waiter is left behind to be paired later.
    manager.dequeueWaiter(socket.id);
    // F12: single teardown path (stops the sim, notifies the survivor, and GCs a
    // mid/post-match room so no count==1 zombie leaks — #2). left_room still acks
    // the leaver so a client that stays connected proceeds deterministically.
    releaseSocket(io, socket, manager, "left");
    socket.emit("left_room");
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
    // F12 #4: reject a match that could NEVER end — with no target score AND no
    // time limit, neither end-branch can fire (combatStep needs targetScore > 0,
    // the loop's time check needs timeLimitMs > 0), so the room would be stuck
    // in_progress forever. Each field's individual 0 sentinel stays legal
    // (0 target = time-only match, 0 time = score-only); only BOTH-zero is
    // unwinnable. Checked on the MERGED settings so zeroing one while the other
    // is already 0 is caught too.
    if (next.targetScore === 0 && next.timeLimitMs === 0) {
      socket.emit("room_error", { reason: "unwinnable" });
      return;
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
    // O9: a socket that drops while waiting in the quick-match queue must be
    // removed from it — otherwise a dead socket lingers and would be handed out
    // as a "partner" to the next searcher (no orphaned/leaked queue entries).
    manager.dequeueWaiter(socket.id);
    // F12: same single teardown path as leave_room — a hard drop mid/post-match
    // also GCs the room rather than leaving the survivor's slot stuck (#2).
    releaseSocket(io, socket, manager, "disconnect");
  });
}

module.exports = {
  Room,
  RoomManager,
  registerRoomHandlers,
  releaseSocket,
  ownSlotOf,
  MAX_PLAYERS,
  CODE_LEN,
  ROSTER,
  DEFAULT_SETTINGS,
};
