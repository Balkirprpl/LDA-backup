// O7b — pure, DOM/socket-free lobby logic.
//
// These two functions carry ALL the non-visual decisions the online lobby
// makes, deliberately factored out of the Phaser/socket glue so they can be
// unit-tested headless (qa has no browser). Keep them pure: no DOM, no socket,
// no Phaser, no globals beyond the argument.
//
// Dual-mode: loaded as a classic <script> in online.html it attaches to
// window.LobbyLogic; required() in Node (the headless test) it exports the
// same object.
(function (root, factory) {
  var api = factory();
  if (typeof module !== "undefined" && module.exports) {
    module.exports = api; // Node / CommonJS (headless test)
  } else {
    root.LobbyLogic = api; // browser global
  }
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  // parseRoomCode(input) -> normalized room code string, or null.
  //
  // `input` is typically window.location.search ("?room=ABCDE"), but it also
  // accepts a full URL or a bare query string. Returns the `room` parameter
  // normalized the SAME way the server normalizes join codes (trim +
  // uppercase), or null when there is no usable code:
  //   - no ?room= param at all           -> null
  //   - ?room= with an empty/blank value -> null
  //   - junk that isn't a query          -> null
  // An actual value (even one the server will later reject as "unknown") is
  // returned as-is-normalized; validity is the server's call, not the parser's.
  function parseRoomCode(input) {
    if (typeof input !== "string" || input.length === 0) return null;

    var query = input;
    var q = query.indexOf("?");
    if (q !== -1) query = query.slice(q + 1); // drop everything up to the first '?'
    var h = query.indexOf("#");
    if (h !== -1) query = query.slice(0, h); // drop any fragment

    var pairs = query.split("&");
    for (var i = 0; i < pairs.length; i++) {
      var eq = pairs[i].indexOf("=");
      var key = eq === -1 ? pairs[i] : pairs[i].slice(0, eq);
      if (key !== "room") continue;
      var rawVal = eq === -1 ? "" : pairs[i].slice(eq + 1);
      var decoded;
      try {
        decoded = decodeURIComponent(rawVal.replace(/\+/g, " "));
      } catch (e) {
        decoded = rawVal; // malformed %-escape: fall back to the raw value
      }
      var code = decoded.trim().toUpperCase();
      return code.length ? code : null;
    }
    return null;
  }

  // Human-readable, reason-specific messages for every room_error the server
  // can emit. The five the lobby itself provokes (create_room / join_room):
  //   full | unknown | in_progress | malformed | server_error
  // The rest come from later scenes (char-select / settings) but are mapped
  // here too so NOTHING ever falls through to silence. Any unrecognized reason
  // hits a non-empty generic fallback (which echoes the raw reason for debug).
  var MESSAGES = {
    // join_room / create_room reasons (the lobby's own):
    full: "That room is already full — it only holds two players. Ask for a new code.",
    unknown: "No room exists with that code. Double-check it and try again.",
    in_progress: "That match has already started. Wait for it to end, or create a new room.",
    malformed: "That doesn't look like a valid room code. Check it and try again.",
    server_error: "The server couldn't create a room right now. Please try again.",
    // later-scene reasons, mapped for completeness so none is silent:
    not_in_room: "You're not in a room anymore. Go back and create or join one.",
    invalid_character: "That character isn't available. Please pick another.",
    no_character: "Pick a character before you ready up.",
    not_host: "Only the room's host can change the match settings.",
  };

  // roomErrorMessage(reason) -> a non-empty, user-facing string. Never returns
  // "" and never throws, whatever `reason` is (string, missing, or odd type).
  function roomErrorMessage(reason) {
    if (typeof reason === "string" && Object.prototype.hasOwnProperty.call(MESSAGES, reason)) {
      return MESSAGES[reason];
    }
    var tag = typeof reason === "string" && reason.length ? " (" + reason + ")" : "";
    return "Something went wrong" + tag + ". Please try again.";
  }

  // shareableLink(origin, pathname, code) -> the ?room= deep-link for a code.
  // Kept pure (no window) so it's testable too. pathname is expected to end in
  // the lobby page (e.g. "/online.html"); any existing query/hash is dropped.
  function shareableLink(origin, pathname, code) {
    var base = String(origin || "") + String(pathname || "");
    var cut = base.search(/[?#]/);
    if (cut !== -1) base = base.slice(0, cut);
    return base + "?room=" + encodeURIComponent(String(code || ""));
  }

  // resolveOwnSlot(serverYou, derivedSlot) -> the socket's OWN slot (0 = host).
  //
  // O8 own-slot hardening. The server now echoes each socket its own slot as a
  // `you` field (on room_created / room_ready); this PREFERS that authoritative
  // value whenever it is a valid slot (a non-negative integer), and only falls
  // back to the lifecycle-DERIVED slot (create=0 / join=1) when the server did
  // not send one — so an older server, or a payload without `you`, still works.
  // Pure (no socket/DOM) so it is headless-testable.
  function resolveOwnSlot(serverYou, derivedSlot) {
    if (
      typeof serverYou === "number" &&
      isFinite(serverYou) &&
      Math.floor(serverYou) === serverYou &&
      serverYou >= 0
    ) {
      return serverYou;
    }
    return derivedSlot;
  }

  // --- copy-to-clipboard strategy (F15) -----------------------------------
  //
  // THE BUG: "Copy invite link" put nothing on the clipboard when testing over
  // http:// (localhost/LAN). The async Clipboard API (navigator.clipboard) only
  // exists in a SECURE context (https, or a localhost origin treated as secure);
  // over plain http it is undefined, so writeText was never called and there was
  // no fallback — the user got only a status line.
  //
  // clipboardMethod(nav) picks the best available path from a navigator-like
  // object, kept pure so the decision is unit-testable with no browser:
  //   "async" -> navigator.clipboard.writeText is callable (secure context)
  //   "exec"  -> fall back to a <textarea> + document.execCommand('copy')
  // The scene still guards the async call in try/catch (writeText can reject OR
  // throw synchronously) and drops to "exec" on any failure; "exec" can itself
  // fail (execCommand returns false), after which the UI points the user at the
  // link it renders below the status line (the offscreen <textarea> is already
  // gone and the status is a canvas Text object, so there is nothing to Ctrl+C).
  function clipboardMethod(nav) {
    if (nav && nav.clipboard && typeof nav.clipboard.writeText === "function") {
      return "async";
    }
    return "exec";
  }

  // copyFeedback(ok) -> the transient button label + status line for a copy
  // attempt's outcome. Pure so the exact words are pinned by a test.
  // On failure the wording must NOT imply a working Ctrl+C: nothing on screen is
  // selectable (see clipboardMethod's note), so it points at the link rendered
  // on the line below.
  function copyFeedback(ok) {
    return ok
      ? { button: "Copied!", status: "Invite link copied!" }
      : { button: "Copy failed", status: "Couldn't copy automatically \u2014 use the link below:" };
  }

  return {
    parseRoomCode: parseRoomCode,
    roomErrorMessage: roomErrorMessage,
    shareableLink: shareableLink,
    resolveOwnSlot: resolveOwnSlot,
    clipboardMethod: clipboardMethod,
    copyFeedback: copyFeedback,
    // Exposed for tests / UI that want the raw map or the known reason set.
    ERROR_MESSAGES: MESSAGES,
  };
});
