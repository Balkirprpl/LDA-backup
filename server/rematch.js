// F6 — pure rematch-accept gate for a FINISHED online room.
//
// COORDINATION MODEL (both-accept): a rematch must be agreed by BOTH players
// before EITHER re-enters char-select. One player's `rematch` records their
// acceptance and nothing else; only once EVERY present slot has accepted does
// the room re-arm to the lobby and both sides advance. This replaces the older
// either-player-re-arms model (O6d), which stranded the other player when one
// clicked Rematch and the other backed out.
//
// Kept DELIBERATELY pure (no socket, no Room, no server.js): it operates on
// plain data so the gate decision is unit-testable headless (qa has no browser
// and the integration test needs socket.io-client; this needs only `node`).
//
// The accept state is a plain map { [slot]: true }. Slots are the room's slot
// indices (0 = host, 1 = guest), the same indexing server/rooms.js uses.
(function (root, factory) {
  var api = factory();
  if (typeof module !== "undefined" && module.exports) {
    module.exports = api; // Node / CommonJS (server + headless test)
  } else {
    root.RematchGate = api; // browser global (unused today; parity with the others)
  }
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  // recordAccept(accepts, slot) -> a NEW accept map with `slot` marked accepted.
  // Non-integer / negative slots are ignored (the map is returned unchanged but
  // still a fresh copy, so callers can always assign the result unconditionally).
  function recordAccept(accepts, slot) {
    var next = {};
    if (accepts && typeof accepts === "object") {
      for (var k in accepts) {
        if (Object.prototype.hasOwnProperty.call(accepts, k) && accepts[k]) next[k] = true;
      }
    }
    if (typeof slot === "number" && isFinite(slot) && slot >= 0) {
      next[slot] = true;
    }
    return next;
  }

  // clearAccepts() -> a fresh empty accept map. Used on re-arm and whenever a
  // room (re)enters the finished state so a stale accept can never auto-fire a
  // later rematch round.
  function clearAccepts() {
    return {};
  }

  // allAccepted(accepts, slots) -> true iff the rematch may proceed: there are
  // at least two present slots AND every present slot has accepted. `slots` is
  // the array of present slot indices (e.g. [0, 1]); a room missing a player
  // (length < 2) can NEVER satisfy the gate, so a lone survivor is never sent
  // back into a one-sided char-select.
  function allAccepted(accepts, slots) {
    if (!Array.isArray(slots) || slots.length < 2) return false;
    for (var i = 0; i < slots.length; i++) {
      if (!(accepts && accepts[slots[i]])) return false;
    }
    return true;
  }

  // acceptedFlags(accepts, slots) -> a by-slot boolean array for the UI tally
  // (so each side can show "you're ready, waiting for the other"). Pure view
  // helper over the same state; slots give the order + length.
  function acceptedFlags(accepts, slots) {
    var out = [];
    if (!Array.isArray(slots)) return out;
    for (var i = 0; i < slots.length; i++) {
      out.push(!!(accepts && accepts[slots[i]]));
    }
    return out;
  }

  return {
    recordAccept: recordAccept,
    clearAccepts: clearAccepts,
    allAccepted: allAccepted,
    acceptedFlags: acceptedFlags,
  };
});
