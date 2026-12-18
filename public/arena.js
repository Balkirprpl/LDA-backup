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
