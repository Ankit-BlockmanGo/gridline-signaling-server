'use strict';

const { createServer } = require('node:http');
const { randomInt } = require('node:crypto');
const { Server } = require('socket.io');

const ROOM_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const ROOM_CODE_LENGTH = 6;
const ROOM_TTL_MS = 10 * 60 * 1000;
const MAX_SIGNAL_BYTES = 16 * 1024;
const SIGNAL_TYPES = new Set(['offer', 'answer', 'ice-candidate']);

function createSignalingServer() {
  const rooms = new Map();
  const matchmakingQueue = [];
  const allowedOrigins = (process.env.ALLOWED_ORIGINS || '')
    .split(',')
    .map(origin => origin.trim())
    .filter(Boolean);
  const httpServer = createServer((request, response) => {
    const origin = request.headers.origin;
    const originAllowed = !origin || !allowedOrigins.length || allowedOrigins.includes(origin);
    const corsHeaders = origin && originAllowed
      ? { 'access-control-allow-origin': allowedOrigins.length ? origin : '*' }
      : {};

    if (request.method === 'OPTIONS' && request.url === '/health' && originAllowed) {
      response.writeHead(204, {
        ...corsHeaders,
        'access-control-allow-methods': 'GET, OPTIONS',
        'vary': 'Origin'
      });
      response.end();
      return;
    }

    if (request.method !== 'GET' || request.url !== '/health') {
      response.writeHead(404, {
        ...corsHeaders,
        'content-type': 'application/json',
        'vary': 'Origin'
      });
      response.end(JSON.stringify({ error: 'Not found' }));
      return;
    }

    if (!originAllowed) {
      response.writeHead(403, { 'content-type': 'application/json', 'vary': 'Origin' });
      response.end(JSON.stringify({ error: 'Origin not allowed' }));
      return;
    }

    response.writeHead(200, {
      ...corsHeaders,
      'content-type': 'application/json',
      'cache-control': 'no-store',
      'vary': 'Origin'
    });
    response.end(JSON.stringify({ status: 'ok', activeRooms: rooms.size }));
  });

  const io = new Server(httpServer, {
    cors: {
      origin: allowedOrigins.length ? allowedOrigins : true
    },
    maxHttpBufferSize: 32 * 1024,
    pingInterval: 25000,
    pingTimeout: 20000
  });

  function roomChannel(code) {
    return `match:${code}`;
  }

  function reply(acknowledge, result) {
    if (typeof acknowledge === 'function') acknowledge(result);
  }

  function clearSocketRoom(socket, code) {
    if (socket.data.roomCode === code) {
      delete socket.data.roomCode;
      delete socket.data.role;
    }
    socket.leave(roomChannel(code));
  }

  function closeRoom(code, reason) {
    const room = rooms.get(code);
    if (!room) return;

    rooms.delete(code);
    for (const socketId of [room.hostId, room.guestId]) {
      if (!socketId) continue;
      const peer = io.sockets.sockets.get(socketId);
      if (peer) {
        peer.emit('room:closed', { reason });
        clearSocketRoom(peer, code);
      }
    }
  }

  function removeFromMatchmaking(socket) {
    socket.data.matchmaking = false;
    for (let index = matchmakingQueue.length - 1; index >= 0; index--) {
      if (matchmakingQueue[index] === socket.id) matchmakingQueue.splice(index, 1);
    }
  }

  function leaveCurrentRoom(socket) {
    const code = socket.data.roomCode;
    if (!code) return;

    const room = rooms.get(code);
    if (!room) {
      clearSocketRoom(socket, code);
      return;
    }

    if (room.hostId === socket.id) {
      closeRoom(code, 'host-left');
      return;
    }

    if (room.guestId === socket.id) {
      room.guestId = null;
      room.nextPly = 0;
      clearSocketRoom(socket, code);
      io.to(room.hostId).emit('peer:left');
    }
  }

  function makeRoomCode() {
    let code;
    do {
      code = Array.from({ length: ROOM_CODE_LENGTH }, () =>
        ROOM_ALPHABET[randomInt(ROOM_ALPHABET.length)]
      ).join('');
    } while (rooms.has(code));
    return code;
  }

  function createRoom(host, guest, matchType) {
    const code = makeRoomCode();
    const room = {
      hostId: host.id,
      guestId: guest ? guest.id : null,
      createdAt: Date.now(),
      matchType,
      nextPly: 0,
      hostName: host.data.playerName || 'Player',
      guestName: guest ? guest.data.playerName || 'Player' : null
    };
    rooms.set(code, room);
    host.data.roomCode = code;
    host.data.role = 'host';
    host.join(roomChannel(code));
    if (guest) {
      guest.data.roomCode = code;
      guest.data.role = 'guest';
      guest.join(roomChannel(code));
    }
    return { code, room };
  }

  function getPlayerName(payload) {
    const name = payload && typeof payload.username === 'string'
      ? payload.username.trim().slice(0, 20)
      : '';
    return /^[A-Za-z0-9_-]{1,20}$/.test(name) ? name : 'Player';
  }

  function roomName(socket) {
    return socket.data.playerName || 'Player';
  }

  function isValidSignal(data) {
    if (!data || typeof data !== 'object' || Array.isArray(data)) return false;
    try {
      return Buffer.byteLength(JSON.stringify(data), 'utf8') <= MAX_SIGNAL_BYTES;
    } catch {
      return false;
    }
  }

  io.on('connection', socket => {
    socket.on('room:create', (payload, acknowledge) => {
      if (typeof payload === 'function') {
        acknowledge = payload;
        payload = null;
      }
      removeFromMatchmaking(socket);
      leaveCurrentRoom(socket);

      socket.data.playerName = getPlayerName(payload);
      const { code } = createRoom(socket, null, 'invite');
      reply(acknowledge, {
        ok: true,
        roomCode: code,
        role: 'host',
        yourName: socket.data.playerName
      });
    });

    socket.on('room:join', (payload, acknowledge) => {
      const code = typeof payload === 'string'
        ? payload.trim().toUpperCase()
        : payload && typeof payload.roomCode === 'string'
          ? payload.roomCode.trim().toUpperCase()
          : '';

      if (!/^[A-HJ-NP-Z2-9]{6}$/.test(code)) {
        reply(acknowledge, { ok: false, error: 'invalid-room-code' });
        return;
      }

      const room = rooms.get(code);
      if (!room) {
        reply(acknowledge, { ok: false, error: 'room-not-found' });
        return;
      }
      if (room.hostId === socket.id) {
        reply(acknowledge, { ok: false, error: 'cannot-join-own-room' });
        return;
      }
      if (room.guestId) {
        reply(acknowledge, { ok: false, error: 'room-full' });
        return;
      }

      removeFromMatchmaking(socket);
      leaveCurrentRoom(socket);
      socket.data.playerName = getPlayerName(payload);
      room.guestId = socket.id;
      room.nextPly = 0;
      room.guestName = socket.data.playerName;
      socket.data.roomCode = code;
      socket.data.role = 'guest';
      socket.join(roomChannel(code));
      reply(acknowledge, {
        ok: true,
        roomCode: code,
        role: 'guest',
        peerId: room.hostId,
        yourName: room.guestName,
        opponentName: room.hostName
      });
      io.to(room.hostId).emit('peer:joined', {
        peerId: socket.id,
        role: 'guest',
        roomCode: code,
        username: room.guestName
      });
    });

    socket.on('matchmaking:join', (payload, acknowledge) => {
      if (typeof payload === 'function') {
        acknowledge = payload;
        payload = null;
      }
      if (socket.data.matchmaking) {
        reply(acknowledge, { ok: true, status: 'waiting' });
        return;
      }

      removeFromMatchmaking(socket);
      leaveCurrentRoom(socket);
      socket.data.playerName = getPlayerName(payload);

      let opponent;
      while (matchmakingQueue.length && !opponent) {
        const candidateId = matchmakingQueue.shift();
        const candidate = io.sockets.sockets.get(candidateId);
        if (candidate && candidate.id !== socket.id && candidate.data.matchmaking) {
          opponent = candidate;
        }
      }

      if (!opponent) {
        socket.data.matchmaking = true;
        matchmakingQueue.push(socket.id);
        reply(acknowledge, { ok: true, status: 'waiting' });
        return;
      }

      opponent.data.matchmaking = false;
      socket.data.matchmaking = false;
      const { code } = createRoom(opponent, socket, 'quick');
      const match = { roomCode: code, matchType: 'quick' };
      io.to(opponent.id).emit('match:found', {
        ...match, role: 'host', yourName: roomName(opponent), opponentName: roomName(socket)
      });
      io.to(socket.id).emit('match:found', {
        ...match, role: 'guest', yourName: roomName(socket), opponentName: roomName(opponent)
      });
      reply(acknowledge, {
        ok: true,
        status: 'matched',
        ...match,
        role: 'guest',
        yourName: roomName(socket),
        opponentName: roomName(opponent)
      });
    });

    socket.on('matchmaking:cancel', acknowledge => {
      removeFromMatchmaking(socket);
      reply(acknowledge, { ok: true });
    });

    socket.on('signal:relay', (payload, acknowledge) => {
      const code = socket.data.roomCode;
      const room = code && rooms.get(code);
      if (!room) {
        reply(acknowledge, { ok: false, error: 'not-in-room' });
        return;
      }
      if (!payload || !SIGNAL_TYPES.has(payload.type) || !isValidSignal(payload.data)) {
        reply(acknowledge, { ok: false, error: 'invalid-signal' });
        return;
      }

      const peerId = room.hostId === socket.id
        ? room.guestId
        : room.guestId === socket.id
          ? room.hostId
          : null;
      if (!peerId) {
        reply(acknowledge, { ok: false, error: 'peer-not-connected' });
        return;
      }

      io.to(peerId).emit('signal', {
        type: payload.type,
        data: payload.data
      });
      reply(acknowledge, { ok: true });
    });

    socket.on('game:move', (payload, acknowledge) => {
      const code = socket.data.roomCode;
      const room = code && rooms.get(code);
      if (!room || !room.guestId) {
        reply(acknowledge, { ok: false, error: 'not-in-game' });
        return;
      }
      if (!payload || !Number.isInteger(payload.move) || payload.move < 0 || payload.move > 80) {
        reply(acknowledge, { ok: false, error: 'invalid-move' });
        return;
      }
      if (!Number.isInteger(payload.ply) || payload.ply !== room.nextPly) {
        reply(acknowledge, { ok: false, error: 'out-of-turn' });
        return;
      }

      const expectedRole = room.nextPly % 2 === 0 ? 'host' : 'guest';
      if (socket.data.role !== expectedRole) {
        reply(acknowledge, { ok: false, error: 'out-of-turn' });
        return;
      }

      const peerId = expectedRole === 'host' ? room.guestId : room.hostId;
      const move = {
        move: payload.move,
        ply: room.nextPly,
        player: expectedRole === 'host' ? 1 : 2
      };
      room.nextPly++;
      io.to(peerId).emit('game:move', move);
      reply(acknowledge, { ok: true, ...move });
    });

    socket.on('room:leave', acknowledge => {
      removeFromMatchmaking(socket);
      leaveCurrentRoom(socket);
      reply(acknowledge, { ok: true });
    });

    socket.on('disconnect', () => {
      removeFromMatchmaking(socket);
      leaveCurrentRoom(socket);
    });
  });

  const expiryTimer = setInterval(() => {
    const cutoff = Date.now() - ROOM_TTL_MS;
    for (const [code, room] of rooms) {
      if (!room.guestId && room.createdAt < cutoff) closeRoom(code, 'room-expired');
    }
  }, 60_000);
  expiryTimer.unref();

  return { httpServer, io, rooms, expiryTimer };
}

if (require.main === module) {
  const port = Number(process.env.PORT || 3000);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('PORT must be an integer between 1 and 65535.');
  }

  const { httpServer } = createSignalingServer();
  httpServer.listen(port, '0.0.0.0', () => {
    console.log(`Gridline signaling server listening on port ${port}`);
  });
}

module.exports = { createSignalingServer };
