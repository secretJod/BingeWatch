const { createServer } = require('node:http');
const { randomInt, randomUUID } = require('node:crypto');
const { performance } = require('node:perf_hooks');
const path = require('node:path');
const express = require('express');
const { WebSocket, WebSocketServer } = require('ws');
const { installMedia } = require('./media');

const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ23456789';
const roomCode = /^[A-Z2-9]{6}$/;
const publicDir = path.resolve(__dirname, '../public');
const roomLifetime = 10 * 60 * 1000;
const defaultEmptyMovieGrace = Number(process.env.BW_EMPTY_GRACE_MS) || 5 * 60 * 1000;
const maxChunk = 1024 * 1024;
const maxCache = 128 * maxChunk;
const maxInFlight = 4;
const readAhead = 8;
const initialChunks = 4;
const maxRooms = 1000;
const roomCreationWindow = 60_000;
const maxRoomsPerIp = 10;
const maxRoomsPerSocket = 8;
const maxJson = 4096;

function tokenBucket(capacity, perSecond = capacity) {
  let tokens = capacity;
  let last = performance.now();
  return () => {
    const now = performance.now();
    tokens = Math.min(capacity, tokens + (now - last) * perSecond / 1000);
    last = now;
    if (tokens < 1) return false;
    tokens--;
    return true;
  };
}

function allowedOrigin({ origin, req }) {
  if (origin === undefined) return true;
  try {
    const url = new URL(origin);
    return (url.protocol === 'http:' || url.protocol === 'https:') &&
      url.origin === origin && Boolean(req.headers.host) &&
      url.origin === new URL(`${url.protocol}//${req.headers.host}`).origin;
  } catch {
    return false;
  }
}

function clampPosition(room, t) {
  return room.media?.duration > 0 ? Math.min(t, room.media.duration) : t;
}

function streamRange(header, size) {
  if (header === undefined) return { start: 0, end: Math.min(size, maxChunk) - 1 };
  const match = /^bytes=(\d*)-(\d*)$/i.exec(header);
  if (!match || (!match[1] && !match[2])) return;
  const first = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
  const last = match[1] && match[2] ? Number(match[2]) : size - 1;
  if (first >= size || first > last) return;
  return { start: first, end: Math.min(last, size - 1, first + maxChunk - 1) };
}

function createAppServer({ heartbeatInterval = 30_000, emptyMovieGrace = defaultEmptyMovieGrace, cleanupInterval, windowBehind, hardwareEncoding } = {}) {
  const app = express();
  const server = createServer(app);
  const sockets = new WebSocketServer({
    server, path: '/ws', maxPayload: maxChunk + 4, verifyClient: allowedOrigin
  });
  const rooms = new Map();
  const pending = new Map();
  const tokens = new WeakMap();
  const awaitingPong = new WeakSet();
  const roomCreations = new Map();
  let roomCreationReset = 0;
  let nextRequest = 0;

  const heartbeat = setInterval(() => {
    for (const socket of sockets.clients) {
      if (awaitingPong.has(socket)) socket.terminate();
      else if (socket.readyState === WebSocket.OPEN) {
        awaitingPong.add(socket);
        socket.ping();
      }
    }
  }, heartbeatInterval);
  heartbeat.unref();
  sockets.on('close', () => clearInterval(heartbeat));

  function expireWhenEmpty(room) {
    room.expiry = setTimeout(() => deleteRoom(room), roomLifetime);
    room.expiry.unref();
  }

  function createRoom(code) {
    const room = {
      code,
      members: new Map(),
      state: { from: null, playing: false, t: 0, rate: 1, at: Date.now() },
      media: null,
      chat: [],
      movieEnded: false
    };
    rooms.set(code, room);
    expireWhenEmpty(room);
    return room;
  }

  app.post('/api/rooms', (request, response) => {
    const now = performance.now();
    if (now >= roomCreationReset) {
      roomCreations.clear();
      roomCreationReset = now + roomCreationWindow;
    }
    const ip = request.socket.remoteAddress;
    const created = roomCreations.get(ip) ?? 0;
    if (created >= maxRoomsPerIp) {
      return response.set('Retry-After', String(Math.ceil((roomCreationReset - now) / 1000))).sendStatus(429);
    }
    if (rooms.size >= maxRooms) return response.sendStatus(503);
    let code;
    do {
      code = Array.from({ length: 6 }, () => alphabet[randomInt(alphabet.length)]).join('');
    } while (rooms.has(code));
    createRoom(code);
    roomCreations.set(ip, created + 1);
    response.json({ room: code });
  });

  app.get('/r/:room', (request, response, next) => {
    if (!roomCode.test(request.params.room)) return next();
    response.sendFile(path.join(publicDir, 'index.html'));
  });
  app.use(express.static(publicDir));

  function authenticate(room, token) {
    if (!room || typeof token !== 'string') return;
    return [...room.members.keys()].find((socket) =>
      socket.readyState === WebSocket.OPEN && tokens.get(socket) === token);
  }

  const hls = installMedia(app, {
    rooms, authenticate, cleanupInterval, windowBehind, hardwareEncoding,
    publish(room, socket, info) {
      endShare(room);
      room.state = { from: null, playing: false, t: 0, rate: 1, at: Date.now() };
      room.media = { type: 'media', from: room.members.get(socket).id, ...info };
      broadcast(room, room.media);
    }
  });
  server.once('close', hls.close);

  app.get('/stream/:room/:fileId', (request, response) => {
    const room = rooms.get(request.params.room);
    const token = request.query.k;
    response.set('Cache-Control', 'no-store');
    if (!authenticate(room, token)) {
      return response.sendStatus(403);
    }
    const share = room.shared;
    if (!share || share.info.fileId !== request.params.fileId) return response.sendStatus(404);
    if (share.host.readyState !== WebSocket.OPEN) return response.sendStatus(503);

    const { size, mime } = share.info;
    response.set('Accept-Ranges', 'bytes');
    const range = streamRange(request.get('Range'), size);
    if (!range) return response.set('Content-Range', `bytes */${size}`).sendStatus(416);
    const { start, end } = range;
    function deliver(status, bytes) {
      if (status !== 206) return response.sendStatus(status);
      response.status(206).set({
        'Content-Range': `bytes ${start}-${end}/${size}`,
        'Content-Length': String(end - start + 1),
        'Content-Type': mime,
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': 'sandbox'
      }).end(bytes);
      if (bytes) prefetch(share, end + 1, readAhead);
    }
    if (request.method === 'HEAD') return deliver(206);
    const key = `${start}-${end}`;
    const cached = coveringRange(share.cache, key, start, end);
    if (cached) {
      share.cache.delete(cached.key);
      share.cache.set(cached.key, cached);
      return deliver(206, cached.bytes.subarray(start - cached.start, end - cached.start + 1));
    }

    const chunk = coveringRange(share.requests, key, start, end) ??
      queueChunk(share, start, end);
    const waiter = (status, bytes) =>
      deliver(status, bytes?.subarray(start - chunk.start, end - chunk.start + 1));
    chunk.waiters.add(waiter);
    pump(share);
    response.once('close', () => {
      if (chunk.waiters.delete(waiter) && !chunk.waiters.size && !chunk.prefetch && !chunk.timer) {
        share.requests.delete(chunk.key);
      }
    });
  });

  // Express's default error handler can log errors containing request paths.
  app.use((error, request, response, next) => {
    if (response.headersSent) return response.destroy();
    response.sendStatus(error.status >= 400 && error.status < 600 ? error.status : 500);
  });

  function coveringRange(entries, key, start, end) {
    return entries.get(key) ?? [...entries.values()].find((entry) =>
      entry.start <= start && entry.end >= end);
  }

  function queueChunk(share, start, end, speculative = false) {
    const key = `${start}-${end}`;
    const chunk = { share, key, start, end, prefetch: speculative, waiters: new Set() };
    share.requests.set(key, chunk);
    return chunk;
  }

  function prefetch(share, start, count) {
    for (let i = 0; i < count && start < share.info.size; i++, start += maxChunk) {
      const end = Math.min(share.info.size - 1, start + maxChunk - 1);
      const key = `${start}-${end}`;
      if (!coveringRange(share.cache, key, start, end) &&
          !coveringRange(share.requests, key, start, end)) {
        queueChunk(share, start, end, true);
      }
    }
    const queued = [...share.requests.values()].filter((chunk) =>
      chunk.prefetch && !chunk.timer && !chunk.waiters.size);
    for (const chunk of queued.slice(0, Math.max(0, queued.length - readAhead - initialChunks - 1))) {
      share.requests.delete(chunk.key);
    }
    pump(share);
  }

  function pump(share) {
    if (share.room.shared !== share || share.host.readyState !== WebSocket.OPEN) return;
    while (share.inFlight < maxInFlight) {
      const queued = [...share.requests.values()].filter((chunk) => !chunk.timer);
      const chunk = queued.find((entry) => entry.waiters.size) ?? queued[0];
      if (!chunk) return;
      do {
        nextRequest = (nextRequest + 1) >>> 0;
      } while (pending.has(nextRequest));
      chunk.reqId = nextRequest;
      chunk.timer = setTimeout(() => finishChunk(chunk, 504), 20_000);
      pending.set(chunk.reqId, chunk);
      share.inFlight++;
      send(share.host, { type: 'chunk-req', reqId: chunk.reqId, start: chunk.start, end: chunk.end });
    }
  }

  function finishChunk(chunk, status, bytes) {
    const { share, key, start, end, waiters } = chunk;
    if (chunk.timer) {
      clearTimeout(chunk.timer);
      pending.delete(chunk.reqId);
      share.inFlight--;
    }
    share.requests.delete(key);
    if (bytes && (waiters.size || chunk.prefetch)) {
      share.cache.set(key, { key, start, end, bytes });
      share.cacheBytes += bytes.length;
      while (share.cacheBytes > maxCache) evictChunk(share);
    }
    for (const waiter of waiters) waiter(status, bytes);
    waiters.clear();
    pump(share);
  }

  function evictChunk(share) {
    const positions = share.positions;
    const { duration, size } = share.info;
    // Playback positions estimate byte offsets for eviction only.
    const behind = duration > 0 && positions.size === share.room.members.size
      ? Math.min(...positions.values()) / duration * size : 0;
    const oldest = [...share.cache.values()].find((entry) => entry.end < behind) ??
      share.cache.values().next().value;
    share.cacheBytes -= oldest.bytes.length;
    share.cache.delete(oldest.key);
  }

  function send(socket, message) {
    if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
  }

  function broadcast(room, message, except) {
    for (const socket of room.members.keys()) {
      if (socket !== except) send(socket, message);
    }
  }

  function presence(room) {
    return { type: 'presence', members: [...room.members.values()] };
  }

  function wipeMovie(room) {
    room.media = null;
    room.chat.length = 0;
    room.state = { from: null, playing: false, t: 0, rate: 1, at: Date.now() };
  }

  // A live tab share ends when its host stops sharing or leaves the room.
  function endTab(room, hostId) {
    if (room.media?.kind !== 'tab' || room.media.id !== hostId) return;
    room.media = null;
    broadcast(room, { type: 'media', kind: 'none' });
  }

  function endShare(room) {
    const share = room.shared;
    if (!share) return;
    delete room.shared;
    room.movieEnded = true;
    wipeMovie(room);
    for (const chunk of share.requests.values()) finishChunk(chunk, 503);
    share.cache.clear();
    share.cacheBytes = 0;
    share.positions.clear();
    broadcast(room, { type: 'shared-file', fileId: null });
  }

  // Movie finished: wipe the room 3 minutes after playback reaches the end,
  // unless someone seeks back in the meantime.
  const finishGrace = 3 * 60 * 1000;
  const finishTimer = setInterval(() => {
    const now = Date.now();
    for (const room of rooms.values()) {
      const duration = room.media?.duration;
      if (!(duration > 0)) continue;
      const { playing, t, rate, at } = room.state;
      const position = t + (playing ? (now - at) / 1000 * rate : 0);
      if (position < duration - 2) { room.finishedAt = undefined; continue; }
      room.finishedAt ??= now;
      if (now - room.finishedAt < finishGrace) continue;
      const members = [...room.members.keys()];
      broadcast(room, { type: 'session-ended' });
      deleteRoom(room);
      for (const peer of members) peer.close();
    }
  }, 5000);
  finishTimer.unref();
  server.on('close', () => clearInterval(finishTimer));

  function deleteRoom(room) {
    if (!room) return;
    clearTimeout(room.expiry);
    rooms.delete(room.code);
    endShare(room);
    hls.clear(room);
    wipeMovie(room);
    for (const socket of room.members.keys()) tokens.delete(socket);
    room.members.clear();
  }

  sockets.on('connection', (socket) => {
    let room;
    let member;
    let createdRooms = 0;
    const allowMessage = tokenBucket(20);
    const allowChat = tokenBucket(5);
    const allowOverLimit = tokenBucket(10, 1);
    const fail = (message) => send(socket, { type: 'error', message });

    function rateLimited() {
      if (!allowOverLimit()) socket.close(1008, 'Message rate exceeded');
    }

    function leave() {
      if (!room) return;
      if (!room.members.delete(socket)) {
        room = undefined;
        return;
      }
      tokens.delete(socket);
      hls.leave(room, socket);
      room.shared?.positions.delete(socket);
      if (room.shared?.host === socket) endShare(room);
      endTab(room, member?.id);
      if (room.members.size) broadcast(room, presence(room));
      // Phones drop the socket while picking a large file or when the screen locks, so wait
      // before wiping a room with a movie; rejoining within the grace period cancels it.
      else if (room.movieEnded || room.media) {
        const emptied = room;
        emptied.expiry = setTimeout(() => {
          if (rooms.get(emptied.code) === emptied && !emptied.members.size) deleteRoom(emptied);
        }, emptyMovieGrace);
        emptied.expiry.unref();
      }
      else expireWhenEmpty(room);
      room = undefined;
    }

    socket.on('error', () => socket.terminate());
    socket.on('close', leave);
    socket.on('pong', () => awaitingPong.delete(socket));
    socket.on('message', (data, isBinary) => {
      if (socket.readyState !== WebSocket.OPEN) return;
      if (isBinary) {
        const chunk = data.length >= 4 ? pending.get(data.readUInt32BE(0)) : undefined;
        if (chunk?.share.host === socket && data.length - 4 === chunk.end - chunk.start + 1) {
          return finishChunk(chunk, 206, data.subarray(4));
        }
        if (!allowMessage()) return rateLimited();
        if (chunk?.share.host === socket) return finishChunk(chunk, 502);
        if (data.length < 4) return fail('Invalid chunk response');
        return;
      }
      if (!allowMessage()) return rateLimited();
      if (data.length > maxJson) return fail('JSON message too large');
      let message;
      try {
        message = JSON.parse(data.toString());
      } catch {
        return fail('Invalid JSON');
      }
      if (!message || typeof message.type !== 'string') return fail('Missing message type');

      const now = Date.now();
      if (message.type === 'ping') {
        if (!Number.isFinite(message.c)) return fail('Invalid client timestamp');
        return send(socket, { type: 'pong', c: message.c, s: now });
      }
      if (message.type === 'join') {
        const { room: code, name } = message;
        if (typeof code !== 'string' || !roomCode.test(code) ||
            typeof name !== 'string' || !name.trim() || name.trim().length > 32) {
          return fail('Invalid room or name');
        }
        let target = rooms.get(code);
        if (!target) {
          if (rooms.size >= maxRooms || createdRooms >= maxRoomsPerSocket) return fail('Room creation limit reached');
          target = createRoom(code);
          createdRooms++;
        }
        if (!target.members.has(socket) && target.members.size >= 8) return fail('Room is full');
        if (room !== target) {
          leave();
          member = { id: randomUUID(), name: name.trim() };
          tokens.set(socket, randomUUID());
        } else {
          member = { ...member, name: name.trim() };
        }
        room = target;
        clearTimeout(room.expiry);
        room.members.set(socket, member);
        send(socket, {
          type: 'welcome',
          you: member,
          token: tokens.get(socket),
          members: [...room.members.values()],
          state: room.state,
          media: room.media,
          shared: room.shared?.info ?? null,
          chat: room.chat,
          serverNow: Date.now()
        });
        if (room.shared) send(socket, room.shared.info);
        broadcast(room, presence(room), socket);
        return;
      }
      if (!room) return fail('Join a room first');

      const from = member.id;
      switch (message.type) {
        case 'end-session': {
          const members = [...room.members.keys()];
          broadcast(room, { type: 'session-ended' });
          deleteRoom(room);
          for (const peer of members) peer.close();
          break;
        }
        case 'share-file': {
          const { fileId, name, size, duration } = message;
          const mime = message.mime || 'application/octet-stream';
          if (typeof fileId !== 'string' || !/^[A-Za-z0-9_-]{12}$/.test(fileId) ||
              typeof name !== 'string' || !name.trim() || name.length > 200 ||
              !Number.isSafeInteger(size) || size <= 0 ||
              typeof mime !== 'string' || !/^[\w!#$&^.+-]+\/[\w!#$&^.+-]+$/.test(mime) ||
              !Number.isFinite(duration) || duration < 0) return fail('Invalid shared file');
          endShare(room);
          hls.deactivate(room);
          const info = { type: 'shared-file', fileId, name, size, mime, duration,
            url: `/stream/${room.code}/${fileId}` };
          const share = { room, info, host: socket, cache: new Map(), cacheBytes: 0,
            requests: new Map(), inFlight: 0, positions: new Map() };
          room.shared = share;
          room.media = { type: 'media', from, kind: 'shared', id: fileId, name, duration };
          broadcast(room, info);
          const tail = Math.max(0, size - maxChunk);
          queueChunk(share, tail, size - 1, true);
          prefetch(share, 0, initialChunks);
          break;
        }
        case 'unshare-file':
          if (room.shared?.host === socket) endShare(room);
          break;
        case 'media': {
          const { kind, id, name } = message;
          if (kind === 'site') {
            // Watch together on a site: everyone plays the page themselves; only control/state/position travel.
            const { url } = message;
            let parsed;
            try { parsed = typeof url === 'string' && url.length <= 2000 ? new URL(url) : null; } catch { parsed = null; }
            if (!parsed || !['http:', 'https:'].includes(parsed.protocol) ||
                (name !== undefined && (typeof name !== 'string' || name.length > 200))) {
              return fail('Invalid media');
            }
            endShare(room);
            hls.deactivate(room);
            room.state = { from: null, playing: false, t: 0, rate: 1, at: now };
            room.media = { type: 'media', from, kind: 'site', url, name: name?.trim() || parsed.hostname };
            broadcast(room, room.media);
            break;
          }
          // Browsers report Infinity/NaN for some files (MKV, WebM, live recordings): treat as unknown.
          const duration = Number.isFinite(message.duration) && message.duration > 0 ? message.duration : 0;
          if (!['file', 'youtube'].includes(kind) || typeof id !== 'string' || !id || id.length > 300 ||
              typeof name !== 'string' || name.length > 200 || !Number.isFinite(duration) || duration < 0) {
            return fail('Invalid media');
          }
          endShare(room);
          hls.deactivate(room);
          room.media = { type: 'media', from, kind, id, name, duration };
          broadcast(room, room.media);
          break;
        }
        case 'tab-share': {
          const { live } = message;
          const name = typeof message.name === 'string' ? message.name.trim().slice(0, 200) : '';
          if (typeof live !== 'boolean') return fail('Invalid tab share');
          if (!live) {
            endTab(room, from);
            break;
          }
          endShare(room);
          hls.deactivate(room);
          room.state = { from: null, playing: false, t: 0, rate: 1, at: now };
          room.media = { type: 'media', from, kind: 'tab', id: from, name: name || 'Shared tab' };
          broadcast(room, room.media);
          break;
        }
        case 'rtc': {
          const { to, data } = message;
          if (typeof to !== 'string' || to === from || !data || typeof data !== 'object') return fail('Invalid rtc message');
          const target = [...room.members].find(([, peer]) => peer.id === to)?.[0];
          if (!target) return fail('Unknown rtc peer');
          // data size is bounded by the maxJson check on the whole message above
          send(target, { type: 'rtc', from, data });
          break;
        }
        case 'control': {
          const { action, t, rate } = message;
          if (!['play', 'pause', 'seek', 'rate'].includes(action) ||
              (t !== undefined && (!Number.isFinite(t) || t < 0)) ||
              (action === 'seek' && t === undefined) ||
              (action === 'rate' && (!Number.isFinite(rate) || rate <= 0))) {
            return fail('Invalid playback control');
          }
          const previous = room.state;
          const position = previous.t + (previous.playing ? (now - previous.at) / 1000 * previous.rate : 0);
          room.state = {
            from,
            playing: action === 'play' || (action !== 'pause' && previous.playing),
            t: clampPosition(room, t ?? position),
            rate: action === 'rate' ? Math.min(4, Math.max(0.25, rate)) : previous.rate,
            at: now
          };
          if (action === 'seek') hls.seek(room, room.state.t);
          broadcast(room, { type: 'state', ...room.state });
          break;
        }
        case 'chat': {
          if (!allowChat()) return rateLimited();
          const { text } = message;
          if (typeof text !== 'string' || !text.trim() || text.length > 500) return fail('Invalid chat text');
          const chat = { type: 'chat', from, name: member.name, text, ts: now };
          room.chat.push(chat);
          if (room.chat.length > 100) room.chat.shift();
          broadcast(room, chat);
          break;
        }
        case 'react': {
          const { emoji } = message;
          if (typeof emoji !== 'string' || !emoji.trim() || emoji.length > 16) return fail('Invalid reaction');
          broadcast(room, { type: 'react', from, name: member.name, emoji });
          break;
        }
        case 'countdown': {
          const { seconds, source } = message;
          if (!Number.isFinite(seconds) || seconds <= 0 || (source !== undefined && source !== 'other' && source !== 'player')) {
            return fail('Invalid countdown');
          }
          const countdown = { type: 'countdown', from, startAt: now + Math.min(10, seconds) * 1000 };
          if (source) countdown.source = source;
          broadcast(room, countdown);
          break;
        }
        case 'position': {
          const { t, playing } = message;
          if (!Number.isFinite(t) || t < 0 || typeof playing !== 'boolean') return fail('Invalid position');
          const position = clampPosition(room, t);
          hls.position(room, socket, position, message);
          room.shared?.positions.set(socket, position);
          broadcast(room, { type: 'peer-position', from, t: position, playing }, socket);
          break;
        }
        default:
          fail('Unknown message type');
      }
    });
  });

  return server;
}

if (require.main === module) {
  const runtimeDir = require('node:path').resolve(__dirname, '../.runtime');
  const wipe = () => require('node:fs').rmSync(runtimeDir, { recursive: true, force: true });
  // Startup cleanup: anything left by a crash or power loss is removed before serving.
  wipe();
  const server = createAppServer();
  server.listen(Number(process.env.PORT ?? 8080));
  // Stopping the server (Ctrl+C, closing the terminal, kill) wipes every room first:
  // closing the server kills ffmpeg workers and deletes each room's files.
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    process.once(signal, () => {
      server.emit('close');
      wipe();
      process.exit(0);
    });
  }
  process.once('exit', wipe);
}

module.exports = { createAppServer };
