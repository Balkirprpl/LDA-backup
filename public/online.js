// O7a — online lobby scene (STUB).
//
// This is the entry scene for the ONLINE build, a Phaser app kept entirely
// separate from the frozen local game (public/index.js + start/main/gameover).
// For O7a it only proves the route out of the chooser works and gives O7b a
// real scene to flesh out. It opens NO socket connection; O7b adds socket.io
// (create/join room, room_ready/room_error handling, ?room= deep-link) here.
console.log("online.js loaded! (O7a stub lobby — no connection yet)");

var OnlineLobby = new Phaser.Scene("OnlineLobby");

OnlineLobby.create = function () {
  var W = this.scale.width;
  var H = this.scale.height;

  this.cameras.main.setBackgroundColor("#1a1526");

  this.add
    .text(W / 2, H / 2 - 90, "Lendas da Arena", {
      fontFamily: "Trebuchet MS, Arial, sans-serif",
      fontSize: "48px",
      color: "#e8c268",
    })
    .setOrigin(0.5);

  this.add
    .text(W / 2, H / 2 - 30, "ONLINE LOBBY", {
      fontFamily: "Trebuchet MS, Arial, sans-serif",
      fontSize: "22px",
      color: "#f4ead6",
    })
    .setOrigin(0.5);

  this.add
    .text(W / 2, H / 2 + 20, "Create / join a room — coming in O7b", {
      fontFamily: "Trebuchet MS, Arial, sans-serif",
      fontSize: "16px",
      color: "#9a90a8",
    })
    .setOrigin(0.5);

  // Back to the root chooser.
  var back = this.add
    .text(W / 2, H / 2 + 90, "\u2190 Back", {
      fontFamily: "Trebuchet MS, Arial, sans-serif",
      fontSize: "20px",
      color: "#f4ead6",
      backgroundColor: "#c0392b",
      padding: { x: 18, y: 10 },
    })
    .setOrigin(0.5)
    .setInteractive({ useHandCursor: true });

  back.on("pointerover", function () {
    back.setStyle({ backgroundColor: "#e74c3c" });
  });
  back.on("pointerout", function () {
    back.setStyle({ backgroundColor: "#c0392b" });
  });
  back.on("pointerdown", function () {
    window.location.href = "index.html";
  });
};

var config = {
  type: Phaser.AUTO,
  width: 1024,
  height: 620,
  backgroundColor: "#1a1526",
  scale: {
    mode: Phaser.Scale.FIT,
    parent: "main",
    autoCenter: Phaser.Scale.CENTER_BOTH,
  },
  scene: [OnlineLobby],
};

new Phaser.Game(config);
