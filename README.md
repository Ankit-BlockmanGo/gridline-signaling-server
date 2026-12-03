# Gridline signaling server

This server handles invite rooms, quick-match pairing, WebRTC setup messages, and room-scoped game moves.

## Run locally

```powershell
cd server
npm install
npm start
```

The server listens on port `3000` by default. Set `PORT` to change it. `GET /health` reports whether it is running and how many rooms are active; it is uncached and supports browser CORS using the same `ALLOWED_ORIGINS` setting. The client loads the matching Socket.IO browser bundle from `/socket.io/socket.io.js`.

For production, set `ALLOWED_ORIGINS` to a comma-separated list of exact web origins. If omitted, Socket.IO accepts connections from any origin; use that default only for local development or when origin filtering is not applicable to your native client.

## Socket.IO events

- `room:create` with `{ username }` and an acknowledgement callback creates a six-character invite room. The response includes `{ ok, roomCode, role: "host", yourName }`.
- `room:join` with `{ roomCode, username }` joins a waiting invite room. The response includes `{ ok, roomCode, role: "guest", peerId, yourName, opponentName }`. The host receives `peer:joined` with the guest's username.
- `matchmaking:join` with `{ username }` puts a client in the quick-match queue. The acknowledgement is `{ ok, status: "waiting" }` or `{ ok, status: "matched", roomCode, role, yourName, opponentName }`. Both paired clients receive `match:found` with their role, names, and room code.
- `matchmaking:cancel` removes a waiting client from the quick-match queue.
- `signal:relay` with `{ type, data }` relays an `offer`, `answer`, or `ice-candidate` to the other room member. Signaling payloads are limited to 16 KiB.
- `game:move` with `{ move, ply }` relays a move to the other room member. `move` must be a cell index from 0 to 80 and `ply` must match the room's expected turn. The server assigns X to the host/first quick-match player and O to the guest/second player. Clients must still validate Ultimate Tic-Tac-Toe legality locally.
- `room:leave` leaves the room. Peers receive `peer:left` or `room:closed`.
- `signal`, `peer:joined`, `peer:left`, `room:closed`, `match:found`, and relayed `game:move` are server-to-client events.

Rooms allow two connected clients and expire after ten minutes if nobody joins. The server checks move indexes and turn sequence but does not validate board legality or provide player authentication. Quick match pairs the first two available queue members; there is no rating or region filter.

Run the server tests with `npm test` from this folder.
