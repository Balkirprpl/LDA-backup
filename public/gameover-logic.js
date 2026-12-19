// O7f — pure, DOM/socket-free match-outcome + rematch logic.
//
// Same split as lobby-logic.js / charselect-logic.js: every non-visual decision
// the online-gameover scene makes lives here so qa can unit-test it headless (no
// browser). The Phaser/socket scene (online.js OnlineGameOver) is only glue.
//
// Two responsibilities:
//   1. resultModel(matchOver, ownSlot) — turn the server's slot-indexed
//      `match_over` payload into a per-SESSION result view-model: win / lose /
//      tie framed by OUR OWN SLOT, plus the final per-slot score lines. The
//      `null`-winner tie case is a first-class outcome, never a crash/blank.
//   2. rematchTarget(ctx) — the pre-match state a "Rematch" returns to. It must
//      re-arm readiness WITHIN THE SAME ROOM: reuse the existing socket + room
//      code + ownSlot (NO fresh connect/create/join), hand back to char-select
//      (O7c), readiness cleared so both players must re-confirm before the next
//      both_ready. This encodes the "no new code, no teardown" rule as a tested
//      predicate rather than scattering it through scene glue.
//
// SLOT MODEL (unchanged from O7b/c): the server sends NO socket ids. ownSlot is
// learned from the room lifecycle (create -> 0, join -> 1) and carried forward.
// Everything here is framed by slot; ownSlot only decides which slot is "YOU".
//
// Dual-mode: classic <script> -> window.GameOverLogic; require() in Node.
(function (root, factory) {
  var api = factory();
  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  } else {
    root.GameOverLogic = api;
  }
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  var MAX_PLAYERS = 2;

  // Headlines by outcome. Kept here (not in the scene) so copy is tested.
  var HEADLINE = { win: "VICTORY", lose: "DEFEAT", tie: "DRAW" };

  // F8 — reuse the F7 seat/skin label helpers (charselect-logic.js) so the
  // win/lose/draw screen names players by SEAT (Host/Guest), never by a bare
  // "Player N" that collides with the roster skin ids (player1 = Mage, player2
  // = Melee). THE BUG (same family as F7): the gameover score lines used to read
  // "Player 1 (host)" / "Player 2", which look like the skin-pick labels, so a
  // match where someone picked the "other" skin read as a swap. Fix: Host/Guest
  // seats, optionally qualified by the chosen skin. Resolved lazily so both the
  // browser (charselect-logic.js is loaded earlier) and Node (require) work; a
  // small fallback keeps a missing module from blanking the screen.
  var CS =
    (typeof require === "function"
      ? (function () {
          try {
            return require("./charselect-logic.js");
          } catch (e) {
            return null;
          }
        })()
      : null) ||
    (typeof window !== "undefined" ? window.CharSelectLogic : null) ||
    null;
  var SEAT_FALLBACK = ["Host", "Guest"];
  function seatName(slot) {
    return CS && CS.seatName ? CS.seatName(slot) : SEAT_FALLBACK[slot] || "Seat " + (slot + 1);
  }
  function skinLabel(id) {
    return CS && CS.skinLabel ? CS.skinLabel(id) : id;
  }
  // scoreLineLabel(slot, ownSlot, character) -> the FINAL-SCORE row label: the
  // SEAT (Host/Guest), optionally qualified by the chosen skin in parens, with a
  // YOU tag on our own row. Deliberately never a bare "Player N" seat label, so
  // it can never again collide with the skin picker (the F7/F8 collision fix).
  function scoreLineLabel(slot, ownSlot, character) {
    var base = seatName(slot);
    if (character) base += " (" + skinLabel(character) + ")";
    if (slot === ownSlot) base += " \u2014 YOU";
    return base;
  }

  // Coerce the server's scores array into a fixed-length numeric array by slot.
  // Missing / non-numeric entries read as 0 so a malformed payload still renders
  // a sane 0-0 rather than throwing or showing "undefined".
  function normalizeScores(raw) {
    var out = [];
    for (var s = 0; s < MAX_PLAYERS; s++) {
      var v = raw && typeof raw[s] === "number" && isFinite(raw[s]) ? raw[s] : 0;
      out.push(v);
    }
    return out;
  }

  // outcomeFor(winnerSlot, ownSlot) -> "win" | "lose" | "tie".
  //   winner === null  -> tie (both paths, score & time, use null for a draw)
  //   winner === ownSlot -> win
  //   otherwise         -> lose
  // A non-numeric, non-null winner (garbage) is treated as a tie rather than
  // silently framing one side as the loser.
  function outcomeFor(winnerSlot, ownSlot) {
    if (winnerSlot === null || winnerSlot === undefined) return "tie";
    if (typeof winnerSlot !== "number" || !isFinite(winnerSlot)) return "tie";
    return winnerSlot === ownSlot ? "win" : "lose";
  }

  // subline(reason, outcome) -> a short explanation of HOW the match ended.
  // reason is the server's match_over.reason: "score" (someone hit the target)
  // or "time" (time limit elapsed). Anything else degrades to a neutral line.
  function subline(reason, outcome) {
    if (reason === "time") {
      return outcome === "tie" ? "Time's up — scores level" : "Time's up";
    }
    if (reason === "score") {
      return outcome === "tie" ? "Target reached — scores level" : "Target score reached";
    }
    return "Match over";
  }

  // resultModel(matchOver, ownSlot) -> a per-session, render-ready view-model:
  //   {
  //     outcome: "win" | "lose" | "tie",
  //     reason:  "score" | "time" | null,
  //     winnerSlot: number | null,
  //     ownSlot: number,
  //     scores: [s0, s1],
  //     yourScore: number,
  //     theirScore: number,       // best of the OTHER slots (2P: the opponent)
  //     headline: "VICTORY" | "DEFEAT" | "DRAW",
  //     subline: string,
  //     scoreLines: [ { slot, score, isYou, isWinner, label } ]  // slot order
  //   }
  // Tolerant of missing/garbage payloads: no field is ever undefined, the tie
  // case is explicit, and a null winner never throws.
  function resultModel(matchOver, ownSlot, characters) {
    var mo = matchOver && typeof matchOver === "object" ? matchOver : {};
    var own = typeof ownSlot === "number" && isFinite(ownSlot) ? ownSlot : 0;
    var chars = Array.isArray(characters) ? characters : [];
    var winnerSlot =
      mo.winner === null || mo.winner === undefined
        ? null
        : typeof mo.winner === "number" && isFinite(mo.winner)
        ? mo.winner
        : null;
    var reason = mo.reason === "score" || mo.reason === "time" ? mo.reason : null;
    var scores = normalizeScores(mo.scores);
    var outcome = outcomeFor(winnerSlot, own);

    var scoreLines = [];
    var theirScore = 0;
    for (var s = 0; s < MAX_PLAYERS; s++) {
      var isYou = s === own;
      var isWinner = winnerSlot !== null && s === winnerSlot;
      if (!isYou && scores[s] > theirScore) theirScore = scores[s];
      scoreLines.push({
        slot: s,
        score: scores[s],
        isYou: isYou,
        isWinner: isWinner,
        label: scoreLineLabel(s, own, typeof chars[s] === "string" ? chars[s] : null),
      });
    }

    return {
      outcome: outcome,
      reason: reason,
      winnerSlot: winnerSlot,
      ownSlot: own,
      scores: scores,
      yourScore: scores[own] || 0,
      theirScore: theirScore,
      headline: HEADLINE[outcome],
      subline: subline(reason, outcome),
      scoreLines: scoreLines,
    };
  }

  // isValidRematchContext(ctx) -> can we rematch WITHOUT a fresh connect? We need
  // the live socket, the room code and our own slot all carried from the match.
  // (A missing socket means the connection was torn down — rematch is impossible
  // without reconnecting, which this flow deliberately refuses to do.)
  function isValidRematchContext(ctx) {
    if (!ctx || typeof ctx !== "object") return false;
    if (!ctx.socket) return false;
    if (typeof ctx.code !== "string" || !ctx.code) return false;
    if (typeof ctx.ownSlot !== "number" || !isFinite(ctx.ownSlot)) return false;
    return true;
  }

  // rematchTarget(ctx) -> the scene-handoff for a rematch, or null if the context
  // can't support one (see isValidRematchContext). The RULES encoded here:
  //   - scene is char-select (O7c), the pre-match ready state — NOT the lobby
  //     (no re-create/re-join) and NOT the match.
  //   - the SAME room code is reused verbatim (no new code is minted).
  //   - the SAME live socket is reused (the connection is NOT torn down).
  //   - the SAME ownSlot is kept (identity is stable across the rematch).
  //   - readiness is re-armed: ready=false, so both players must re-confirm
  //     before the server can re-fire both_ready for the second match.
  // ctx: { socket, code, ownSlot }.
  function rematchTarget(ctx) {
    if (!isValidRematchContext(ctx)) return null;
    return {
      scene: "OnlineCharSelect",
      code: ctx.code,
      socket: ctx.socket,
      ownSlot: ctx.ownSlot,
      ready: false, // re-arm: a rematch must be re-confirmed, never auto-ready
    };
  }

  return {
    MAX_PLAYERS: MAX_PLAYERS,
    HEADLINE: HEADLINE,
    normalizeScores: normalizeScores,
    outcomeFor: outcomeFor,
    subline: subline,
    seatName: seatName,
    skinLabel: skinLabel,
    scoreLineLabel: scoreLineLabel,
    resultModel: resultModel,
    isValidRematchContext: isValidRematchContext,
    rematchTarget: rematchTarget,
  };
});
