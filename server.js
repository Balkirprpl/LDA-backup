const express = require("express");
const path = require("path");
const app = express();
const server = require("http").Server(app);
// socket.io v4: construct a Server instance. No CORS options needed — the
// client bundle and game are served from this same origin (express.static +
// the auto-served /socket.io/socket.io.js), so requests are same-origin.
const { Server } = require("socket.io");
const io = new Server(server);
const port = process.env.PORT || 3000;

// Online private-room model (O2). Forked from the local lobby below; the
// manager holds all shareable-code rooms for the authoritative build.
const { RoomManager, registerRoomHandlers } = require("./server/rooms");
const roomManager = new RoomManager();

var user = {
    num_user: null,
    status: false
}
var users = [];

app.use("/", express.static(path.join(__dirname, "public")));
server.listen(port, () => console.log(`Server listening on port ${port}!`));

io.on('connection', (socket) => {
    console.log("Cliente %s conectou", socket.id);
    socket.on('req_player', (data) => {
        socket.emit('res_player', users.length);
    })
    socket.on('player_ok', (data) => {
        data.status = true;
        users.push(data);
        socket.emit('player_ok', users);
        socket.broadcast.emit('player_ok', users);
    })

    // Online private-room events (create_room / join_room / disconnect cleanup).
    registerRoomHandlers(io, socket, roomManager);
});