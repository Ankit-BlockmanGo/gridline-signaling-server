'use strict';

const { after, before, test } = require('node:test');
const assert = require('node:assert/strict');
const { io: createClient } = require('socket.io-client');
const { createSignalingServer } = require('../index');

let server;
let io;
let address;
const clients = new Set();

before(async () => {
  const allowedOrigins = process.env.ALLOWED_ORIGINS;
  delete process.env.ALLOWED_ORIGINS;
  try {
    ({ httpServer: server, io } = createSignalingServer());
  } finally {
    if (allowedOrigins !== undefined) process.env.ALLOWED_ORIGINS = allowedOrigins;
  }
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  address = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  for (const client of clients) client.disconnect();
  await new Promise(resolve => io.close(resolve));
});

function connectClient() {
  const client = createClient(address, {
    transports: ['websocket'],
    reconnection: false
  });
  clients.add(client);
  return new Promise((resolve, reject) => {
    client.once('connect', () => resolve(client));
    client.once('connect_error', reject);
  });
}

function emitAck(client, event, payload) {
  return new Promise(resolve => {
    if (payload === undefined) client.emit(event, resolve);
    else client.emit(event, payload, resolve);
  });
}

function waitFor(client, event) {
  return new Promise(resolve => client.once(event, resolve));
}

test('creates two-player rooms and relays WebRTC signaling only to the peer', async () => {
  const host = await connectClient();
  const guest = await connectClient();
  const spectator = await connectClient();

  const created = await new Promise(resolve => host.emit('room:create', { username: 'HostName' }, resolve));
  assert.equal(created.ok, true);
  assert.match(created.roomCode, /^[A-HJ-NP-Z2-9]{6}$/);
  assert.equal(created.yourName, 'HostName');

  const peerJoined = waitFor(host, 'peer:joined');
  const joined = await emitAck(guest, 'room:join', {
    roomCode: created.roomCode.toLowerCase(),
    username: 'GuestName'
  });
  assert.equal(joined.ok, true);
  assert.equal(joined.role, 'guest');
  assert.equal(joined.yourName, 'GuestName');
  assert.equal(joined.opponentName, 'HostName');
  const joinedPeer = await peerJoined;
  assert.equal(joinedPeer.peerId, guest.id);
  assert.equal(joinedPeer.username, 'GuestName');

  const offerReceived = waitFor(guest, 'signal');
  assert.deepEqual(
    await emitAck(host, 'signal:relay', { type: 'offer', data: { sdp: 'test-offer' } }),
    { ok: true }
  );
  assert.deepEqual(await offerReceived, {
    type: 'offer',
    data: { sdp: 'test-offer' }
  });

  assert.deepEqual(
    await emitAck(spectator, 'signal:relay', { type: 'offer', data: { sdp: 'spoof' } }),
    { ok: false, error: 'not-in-room' }
  );
  assert.deepEqual(
    await emitAck(spectator, 'room:join', { roomCode: created.roomCode }),
    { ok: false, error: 'room-full' }
  );
});

test('rejects invalid and oversized signaling payloads', async () => {
  const client = await connectClient();
  assert.deepEqual(
    await emitAck(client, 'signal:relay', { type: 'move', data: { move: 12 } }),
    { ok: false, error: 'not-in-room' }
  );

  const created = await emitAck(client, 'room:create');
  assert.deepEqual(
    await emitAck(client, 'signal:relay', { type: 'move', data: { move: 12 } }),
    { ok: false, error: 'invalid-signal' }
  );
  assert.deepEqual(
    await emitAck(client, 'signal:relay', {
      type: 'offer',
      data: { sdp: 'x'.repeat(17 * 1024) }
    }),
    { ok: false, error: 'invalid-signal' }
  );
  assert.equal(created.ok, true);
});

test('quick match pairs two players and relays moves in turn order', async () => {
  const first = await connectClient();
  const second = await connectClient();
  assert.deepEqual(await new Promise(resolve =>
    first.emit('matchmaking:join', { username: 'FirstPlayer' }, resolve)
  ), { ok: true, status: 'waiting' });

  const firstMatch = waitFor(first, 'match:found');
  const secondMatch = waitFor(second, 'match:found');
  const secondQueueResult = await new Promise(resolve =>
    second.emit('matchmaking:join', { username: 'SecondPlayer' }, resolve)
  );
  assert.equal(secondQueueResult.ok, true);
  assert.equal(secondQueueResult.status, 'matched');

  const [firstResult, secondResult] = await Promise.all([firstMatch, secondMatch]);
  assert.equal(firstResult.roomCode, secondResult.roomCode);
  assert.equal(firstResult.role, 'host');
  assert.equal(secondResult.role, 'guest');
  assert.equal(firstResult.yourName, 'FirstPlayer');
  assert.equal(firstResult.opponentName, 'SecondPlayer');
  assert.equal(secondResult.yourName, 'SecondPlayer');
  assert.equal(secondResult.opponentName, 'FirstPlayer');
  assert.equal(firstResult.matchType, 'quick');

  assert.deepEqual(
    await emitAck(second, 'game:move', { move: 4, ply: 0 }),
    { ok: false, error: 'out-of-turn' }
  );
  assert.deepEqual(
    await emitAck(first, 'game:move', { move: 81, ply: 0 }),
    { ok: false, error: 'invalid-move' }
  );

  const firstMove = waitFor(second, 'game:move');
  assert.deepEqual(
    await emitAck(first, 'game:move', { move: 4, ply: 0 }),
    { ok: true, move: 4, ply: 0, player: 1 }
  );
  assert.deepEqual(await firstMove, { move: 4, ply: 0, player: 1 });
  assert.deepEqual(
    await emitAck(first, 'game:move', { move: 5, ply: 1 }),
    { ok: false, error: 'out-of-turn' }
  );

  const secondMove = waitFor(first, 'game:move');
  assert.deepEqual(
    await emitAck(second, 'game:move', { move: 40, ply: 1 }),
    { ok: true, move: 40, ply: 1, player: 2 }
  );
  assert.deepEqual(await secondMove, { move: 40, ply: 1, player: 2 });
});

test('cancels a waiting player without pairing them', async () => {
  const cancelled = await connectClient();
  const waiting = await connectClient();

  assert.deepEqual(await emitAck(cancelled, 'matchmaking:join'), { ok: true, status: 'waiting' });
  assert.deepEqual(await emitAck(cancelled, 'matchmaking:cancel'), { ok: true });
  assert.deepEqual(await emitAck(waiting, 'matchmaking:join'), { ok: true, status: 'waiting' });
});

test('health endpoint supports cross-origin app keep-alive checks', async () => {
  const response = await fetch(`${address}/health`, {
    headers: { origin: 'https://gridline-client.example' }
  });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('access-control-allow-origin'), '*');
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const health = await response.json();
  assert.equal(health.status, 'ok');
  assert.equal(Number.isInteger(health.activeRooms), true);

  const preflight = await fetch(`${address}/health`, {
    method: 'OPTIONS',
    headers: { origin: 'https://gridline-client.example' }
  });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('access-control-allow-methods'), 'GET, OPTIONS');
});
