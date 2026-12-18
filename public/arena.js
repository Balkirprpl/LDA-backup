// O7a — root entry/chooser behaviour (Online vs Local).
//
// Deliberately dependency-free: no Phaser, no socket.io, no network. This file
// only wires the two root choices to their destination pages. The local game
// (local.html -> the frozen index.js) and the online lobby (online.html) are
// each self-contained apps; this chooser just routes to one of them.
//
// Routes:
//   Online -> online.html  (online lobby scene; a stub until O7b wires connect)
//   Local  -> local.html   (the existing, unchanged hotseat game)
(function () {
  "use strict";

  function go(route) {
    if (route) window.location.href = route;
  }

  // F1/F6 — one-shot bounce notice. When the online app sends a player back here
  // (partner left/disconnected, or a rematch that couldn't start) it stashes a
  // short message under sessionStorage "lda_notice" (keep this literal in step
  // with NetFlowLogic.NOTICE_KEY). Show it once as a dismissible banner, then
  // clear it so a reload doesn't repeat it. Dependency-free, same as the rest of
  // this chooser.
  (function showNotice() {
    var msg = null;
    try {
      if (typeof sessionStorage !== "undefined") {
        msg = sessionStorage.getItem("lda_notice");
        if (msg) sessionStorage.removeItem("lda_notice");
      }
    } catch (e) {
      return; // storage blocked — nothing to show
    }
    if (!msg) return;
    var bar = document.createElement("div");
    bar.setAttribute("role", "status");
    bar.textContent = msg;
    bar.style.cssText = [
      "position:fixed", "top:0", "left:0", "right:0", "z-index:50",
      "padding:0.85rem 1rem", "text-align:center",
      "font-family:'Trebuchet MS','Segoe UI',Arial,sans-serif", "font-size:0.95rem",
      "color:#f4ead6", "background:rgba(192,57,43,0.92)",
      "box-shadow:0 2px 12px rgba(0,0,0,0.45)", "cursor:pointer",
    ].join(";");
    bar.title = "Click to dismiss";
    bar.addEventListener("click", function () {
      if (bar.parentNode) bar.parentNode.removeChild(bar);
    });
    document.body.appendChild(bar);
    setTimeout(function () {
      if (bar.parentNode) bar.parentNode.removeChild(bar);
    }, 6000);
  })();

  var buttons = Array.prototype.slice.call(
    document.querySelectorAll(".choice[data-route]")
  );

  buttons.forEach(function (btn) {
    btn.addEventListener("click", function () {
      go(btn.getAttribute("data-route"));
    });
  });

  // Keyboard navigation: Up/Down move focus between the choices, Enter/Space
  // activates the focused one (buttons already handle Enter/Space natively).
  document.addEventListener("keydown", function (e) {
    if (e.key !== "ArrowUp" && e.key !== "ArrowDown") return;
    if (!buttons.length) return;
    e.preventDefault();
    var current = document.activeElement;
    var idx = buttons.indexOf(current);
    if (idx === -1) idx = 0;
    else if (e.key === "ArrowDown") idx = (idx + 1) % buttons.length;
    else idx = (idx - 1 + buttons.length) % buttons.length;
    buttons[idx].focus();
  });
})();
