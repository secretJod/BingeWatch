import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import WebSocket from 'ws';
import serverModule from './index.js';

async function startServer(t, options) {
  const server = serverModule.createAppServer(options);
  const clients = [];
  t.after(async () => {
    for (const client of clients) client.terminate();
    await new Promise((resolve) => server.close(resolve));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  function connect(options) {
    const socket = new WebSocket(`ws://127.0.0.1:${port}/ws`, options);
    clients.push(socket);
    const messages = [];
    socket.on('message', (data) => messages.push(JSON.parse(data)));
    return {
      socket,
      ready: once(socket, 'open'),
      messages,
      send: (message) => socket.send(JSON.stringify(message)),
      async receive(type) {
        while (!messages.some((message) => message.type === type)) await once(socket, 'message');
        return messages.splice(messages.findIndex((message) => message.type === type), 1)[0];
      }
    };
  }

  return { connect, port, base: `http://127.0.0.1:${port}` };
}

test('two clients can sync playback, chat, and relay a shared movie', { timeout: 5000 }, async (t) => {
  const { connect, port, base } = await startServer(t);
  const response = await fetch(`${base}/api/rooms`, { method: 'POST' });
  assert.equal(response.status, 200);
  const { room } = await response.json();
  assert.match(room, /^[A-Z2-9]{6}$/);

  const first = connect();
  const second = connect();
  await Promise.all([first.ready, second.ready]);
  first.send({ type: 'join', room, name: 'Alex' });
  const firstWelcome = await first.receive('welcome');
  assert.deepEqual(firstWelcome.members, [firstWelcome.you]);
  assert.equal(firstWelcome.you.name, 'Alex');

  second.send({ type: 'join', room, name: 'Sam' });
  const secondWelcome = await second.receive('welcome');
  assert.deepEqual(secondWelcome.members, [firstWelcome.you, secondWelcome.you]);
  assert.deepEqual((await first.receive('presence')).members, secondWelcome.members);

  first.send({ type: 'control', action: 'play', t: 12 });
  const state = await second.receive('state');
  assert.deepEqual(state, { type: 'state', from: firstWelcome.you.id, playing: true, t: 12, rate: 1, at: state.at });
  assert.ok(Number.isFinite(state.at));
  assert.deepEqual(await first.receive('state'), state);

  second.send({ type: 'chat', text: 'Ready!' });
  const chat = await first.receive('chat');
  assert.deepEqual(chat, { type: 'chat', from: secondWelcome.you.id, name: 'Sam', text: 'Ready!', ts: chat.ts });
  assert.ok(Number.isFinite(chat.ts));
  assert.deepEqual(await second.receive('chat'), chat);

  const c = Date.now();
  first.send({ type: 'ping', c });
  const pong = await first.receive('pong');
  assert.equal(pong.c, c);
  assert.ok(pong.s >= c && pong.s <= Date.now());

  const MiB = 1024 * 1024;
  const movie = Buffer.alloc(16 * MiB + 20);
  movie.set(Buffer.from('movie bytes'), movie.length - 11);
  const fileId = 'Movie1234567';
  first.send({ type: 'share-file', fileId, name: 'movie.mp4', size: movie.length,
    mime: 'video/mp4', duration: 30 });
  const shared = await second.receive('shared-file');
  assert.equal(shared.url, `/stream/${room}/${fileId}`);
  const url = `http://127.0.0.1:${port}${shared.url}`;
  assert.equal((await fetch(url)).status, 403);
  assert.equal((await fetch(`${url}?k=${firstWelcome.you.id}`)).status, 403);
  assert.ok(secondWelcome.token);
  assert.equal(secondWelcome.you.token, undefined);
  const authorized = `${url}?k=${secondWelcome.token}`;
  const late = connect();
  await late.ready;
  late.send({ type: 'join', room, name: 'Lee' });
  const lateWelcome = await late.receive('welcome');
  assert.equal(lateWelcome.media.kind, 'shared');
  assert.equal(lateWelcome.media.id, fileId);
  assert.deepEqual(await late.receive('shared-file'), shared);

  function answer({ reqId, start, end }) {
    const prefix = Buffer.alloc(4);
    prefix.writeUInt32BE(reqId);
    first.socket.send(Buffer.concat([prefix, movie.subarray(start, end + 1)]));
  }

  const initial = [];
  for (let i = 0; i < 4; i++) initial.push(await first.receive('chunk-req'));
  first.send({ type: 'ping', c: 123 });
  await first.receive('pong');
  assert.equal(first.messages.some(({ type }) => type === 'chunk-req'), false);
  assert.deepEqual(initial.map(({ start, end }) => [start, end]), [
    [movie.length - MiB, movie.length - 1], [0, MiB - 1],
    [MiB, 2 * MiB - 1], [2 * MiB, 3 * MiB - 1]
  ]);
  initial.forEach(answer);
  const fourth = await first.receive('chunk-req');
  assert.deepEqual([fourth.start, fourth.end], [3 * MiB, 4 * MiB - 1]);
  answer(fourth);

  const full = await fetch(authorized);
  assert.equal((await full.arrayBuffer()).byteLength, MiB);
  for (let i = 4; i < 9; i++) {
    const request = await first.receive('chunk-req');
    assert.deepEqual([request.start, request.end], [i * MiB, (i + 1) * MiB - 1]);
    answer(request);
  }
  first.send({ type: 'ping', c: 124 });
  await first.receive('pong');

  // This request can only complete using the read-ahead cache because the host stays idle.
  const readAheadHit = await fetch(authorized, { headers: { Range: `bytes=${8 * MiB}-${9 * MiB - 1}` } });
  assert.equal(readAheadHit.status, 206);
  assert.deepEqual(Buffer.from(await readAheadHit.arrayBuffer()), movie.subarray(8 * MiB, 9 * MiB));

  const options = { headers: { Range: 'bytes=-11' } };
  const partial = await fetch(authorized, options);
  assert.equal(partial.status, 206);
  assert.equal(partial.headers.get('content-range'), `bytes ${movie.length - 11}-${movie.length - 1}/${movie.length}`);
  assert.equal(partial.headers.get('accept-ranges'), 'bytes');
  assert.equal(partial.headers.get('content-type'), 'video/mp4');
  assert.equal(partial.headers.get('cache-control'), 'no-store');
  assert.deepEqual(Buffer.from(await partial.arrayBuffer()), movie.subarray(-11));
  // Drain speculative requests so the connection can serve the next cache miss.
  for (let i = 9; i < 16; i++) {
    const request = await first.receive('chunk-req');
    assert.deepEqual([request.start, request.end], [i * MiB, (i + 1) * MiB - 1]);
    answer(request);
  }
  const uncached = fetch(authorized, { headers: { Range: `bytes=${MiB - 2}-${MiB + 2}` } });
  const crossing = await first.receive('chunk-req');
  assert.deepEqual([crossing.start, crossing.end], [MiB - 2, MiB + 2]);
  // General message throttling must not prevent requested binary replies.
  for (let i = 0; i < 25; i++) first.send({ type: 'ping', c: i });
  answer(crossing);
  assert.equal((await (await uncached).arrayBuffer()).byteLength, 5);

  const interrupted = fetch(authorized, { headers: { Range: `bytes=${10 * MiB - 2}-${10 * MiB + 2}` } });
  for (;;) {
    const request = await first.receive('chunk-req');
    if (request.start === 10 * MiB - 2 && request.end === 10 * MiB + 2) break;
    answer(request);
  }
  first.socket.terminate();
  assert.equal((await interrupted).status, 503);
  assert.deepEqual(await second.receive('shared-file'), { type: 'shared-file', fileId: null });
  assert.equal((await fetch(authorized)).status, 404);
});

test('validates JSON and bounds playback messages', { timeout: 5000 }, async (t) => {
  const { connect } = await startServer(t);
  const host = connect();
  const viewer = connect();
  await Promise.all([host.ready, viewer.ready]);
  const room = 'LIMIT2';
  async function reject(message, expected) {
    host.send(message);
    assert.equal((await host.receive('error')).message, expected);
  }
  await reject({ type: 'join', room, name: 'x'.repeat(33) }, 'Invalid room or name');
  host.send({ type: 'join', room, name: 'Host' });
  await host.receive('welcome');
  viewer.send({ type: 'join', room, name: 'Viewer' });
  await viewer.receive('welcome');
  await reject({ type: 'chat', text: 'x'.repeat(4096) }, 'JSON message too large');
  await reject({ type: 'react', emoji: 'x'.repeat(17) }, 'Invalid reaction');
  const media = { type: 'media', kind: 'file', id: 'id', name: 'clip', duration: 30 };
  await reject({ ...media, id: 'x'.repeat(301) }, 'Invalid media');
  await reject({ ...media, name: 'x'.repeat(201) }, 'Invalid media');
  await reject({ type: 'share-file', fileId: 'Movie1234567', name: 'x'.repeat(201),
    size: 100, mime: 'video/mp4', duration: 30 }, 'Invalid shared file');
  host.send(media);
  await viewer.receive('media');
  host.send({ type: 'control', action: 'rate', rate: 1e9, t: 90 });
  const state = await viewer.receive('state');
  assert.equal(state.rate, 4);
  assert.equal(state.t, 30);
  host.send({ type: 'control', action: 'rate', rate: 0.01 });
  assert.equal((await viewer.receive('state')).rate, 0.25);
  host.send({ type: 'position', t: 80, playing: false });
  assert.equal((await viewer.receive('peer-position')).t, 30);
  const before = Date.now();
  host.send({ type: 'countdown', seconds: 1e100 });
  const { startAt } = await viewer.receive('countdown');
  host.send({ type: 'countdown', seconds: 3, source: 'other' });
  assert.equal((await viewer.receive('countdown')).source, 'other');
  host.send({ type: 'countdown', seconds: 3, source: 'netflix' });
  assert.equal((await host.receive('error')).message, 'Invalid countdown');
  assert.ok(startAt >= before + 10_000 && startAt <= Date.now() + 10_000);
});

test('closes sustained JSON, chat and unsolicited binary floods', { timeout: 5000 }, async (t) => {
  const { connect } = await startServer(t);
  for (const flood of [
    (client) => client.send({ type: 'ping', c: 1 }),
    (client) => client.send({ type: 'chat', text: 'hello' }),
    (client) => client.socket.send(Buffer.alloc(4))
  ]) {
    const client = connect();
    await client.ready;
    client.send({ type: 'join', room: 'FLOOD2', name: 'Flood' });
    await client.receive('welcome');
    const closed = once(client.socket, 'close');
    for (let i = 0; i < 50; i++) flood(client);
    assert.equal((await closed)[0], 1008);
  }
});

test('limits POST room creation per address and implicit creation per socket', { timeout: 5000 }, async (t) => {
  const { connect, base } = await startServer(t);
  for (let i = 0; i < 11; i++) {
    const response = await fetch(`${base}/api/rooms`, {
      method: 'POST', headers: { 'X-Forwarded-For': `192.0.2.${i}` }
    });
    assert.equal(response.status, i < 10 ? 200 : 429);
    if (i === 10) assert.ok(Number(response.headers.get('retry-after')) > 0);
    await response.text();
  }

  const client = connect();
  await client.ready;
  for (const suffix of 'ABCDEFGH') {
    client.send({ type: 'join', room: `ROOM2${suffix}`, name: 'Creator' });
    await client.receive('welcome');
  }
  client.send({ type: 'join', room: 'ROOM2I', name: 'Creator' });
  assert.equal((await client.receive('error')).message, 'Room creation limit reached');
  client.send({ type: 'join', room: 'ROOM2A', name: 'Creator' });
  await client.receive('welcome');
});

test('accepts a matching Origin and rejects foreign and opaque Origins', { timeout: 5000 }, async (t) => {
  const { connect, base } = await startServer(t);
  await connect({ origin: base }).ready;
  await connect({ origin: base.replace('http:', 'https:') }).ready;
  for (const origin of ['https://example.com', 'null']) {
    await assert.rejects(connect({ origin }).ready, /Unexpected server response: 401/);
  }
});

test('enforces the global room cap on both creation paths', { timeout: 15_000 }, async (t) => {
  const { connect, base } = await startServer(t);
  for (let batch = 0; batch < 125; batch++) {
    const client = connect();
    await client.ready;
    for (let i = 0; i < 8; i++) {
      const code = (batch * 8 + i).toString(26).padStart(6, '0')
        .replace(/./g, (digit) => String.fromCharCode(65 + parseInt(digit, 26)));
      client.send({ type: 'join', room: code, name: 'Creator' });
      await client.receive('welcome');
    }
    const closed = once(client.socket, 'close');
    client.socket.close();
    await closed;
  }
  assert.equal((await fetch(`${base}/api/rooms`, { method: 'POST' })).status, 503);
  const client = connect();
  await client.ready;
  client.send({ type: 'join', room: 'EXTRA2', name: 'Creator' });
  assert.equal((await client.receive('error')).message, 'Room creation limit reached');
  client.send({ type: 'join', room: 'AAAAAA', name: 'Creator' });
  await client.receive('welcome');
});

test('heartbeat removes peers that stop responding to WebSocket pings', { timeout: 5000 }, async (t) => {
  const { connect } = await startServer(t, { heartbeatInterval: 100 });
  const live = connect();
  const silent = connect({ autoPong: false });
  const closed = once(silent.socket, 'close');
  await Promise.all([live.ready, silent.ready]);
  const room = 'HEART2';
  live.send({ type: 'join', room, name: 'Live' });
  const { you } = await live.receive('welcome');
  silent.send({ type: 'join', room, name: 'Silent' });
  await silent.receive('welcome');
  assert.equal((await live.receive('presence')).members.length, 2);
  await closed;
  assert.deepEqual((await live.receive('presence')).members, [you]);
});

test('ending a session wipes room data and cancels relay requests without persistence or logging', { timeout: 5000 }, async (t) => {
  const writes = [
    ...['writeFile', 'writeFileSync', 'appendFile', 'appendFileSync', 'createWriteStream']
      .map((method) => t.mock.method(fs, method, () => assert.fail('Unexpected filesystem write'))),
    ...['writeFile', 'appendFile']
      .map((method) => t.mock.method(fs.promises, method, () => assert.fail('Unexpected filesystem write')))
  ];
  const logs = ['log', 'info', 'warn', 'error', 'debug']
    .map((method) => t.mock.method(console, method, () => {}));
  const { connect, base } = await startServer(t);
  const host = connect();
  const viewer = connect();
  await Promise.all([host.ready, viewer.ready]);
  const room = 'ENDED2';
  host.send({ type: 'join', room, name: 'Private host' });
  await host.receive('welcome');
  viewer.send({ type: 'join', room, name: 'Private viewer' });
  const { token } = await viewer.receive('welcome');
  host.send({ type: 'chat', text: 'Private chat' });
  await viewer.receive('chat');
  await host.receive('chat');
  const fileId = 'Movie1234567';
  host.send({ type: 'share-file', fileId, name: 'private.mp4', size: 32,
    mime: 'video/mp4', duration: 30 });
  const { url } = await viewer.receive('shared-file');
  const cachedChunk = await host.receive('chunk-req');
  const bytes = Buffer.alloc(36);
  bytes.writeUInt32BE(cachedChunk.reqId);
  host.socket.send(bytes);
  host.send({ type: 'ping', c: 1 });
  await host.receive('pong');
  const stream = `${base}${url}?k=${token}`;
  const cached = await fetch(stream);
  assert.equal(cached.status, 206);
  await cached.arrayBuffer();

  // Start a replacement share and leave its first range pending.
  host.send({ type: 'share-file', fileId, name: 'replacement.mp4', size: 1024 * 1024 + 32,
    mime: 'video/mp4', duration: 30 });
  await viewer.receive('shared-file');
  await viewer.receive('shared-file');
  const tail = await host.receive('chunk-req');
  const head = await host.receive('chunk-req');
  assert.notEqual(head.reqId, cachedChunk.reqId);
  viewer.send({ type: 'chat', text: 'Private replacement chat' });
  await host.receive('chat');
  viewer.send({ type: 'control', action: 'play', t: 12 });
  await host.receive('state');
  const crossing = fetch(stream, { headers: { Range: 'bytes=16-1048591' } });
  const demand = await host.receive('chunk-req');
  assert.equal(demand.start, 16);
  assert.ok(tail.end > head.end);
  const closed = [once(host.socket, 'close'), once(viewer.socket, 'close')];
  viewer.send({ type: 'end-session' });
  await Promise.all([host.receive('session-ended'), viewer.receive('session-ended'), ...closed]);
  const response = await crossing;
  assert.equal(response.status, 503);
  await response.text();

  const newcomer = connect();
  await newcomer.ready;
  newcomer.send({ type: 'join', room, name: 'New viewer' });
  const welcome = await newcomer.receive('welcome');
  assert.deepEqual(welcome.members, [welcome.you]);
  assert.deepEqual(welcome.chat, []);
  assert.equal(welcome.shared, null);
  assert.equal(welcome.media, null);
  assert.equal(welcome.state.playing, false);
  assert.equal(welcome.state.t, 0);
  assert.equal((await fetch(stream)).status, 403);
  for (const method of [...writes, ...logs]) assert.equal(method.mock.callCount(), 0);
});

test('resumes HLS uploads, encodes a cold seek, evicts old segments, and wipes the room',
  { timeout: 30_000 }, async (t) => {
    const runtime = fileURLToPath(new URL('../.runtime/', import.meta.url));
    const fixtures = path.join(runtime, 'test');
    fs.mkdirSync(fixtures, { recursive: true });
    const fixture = fs.mkdtempSync(path.join(fixtures, 'hls-'));
    t.after(() => {
      fs.rmSync(fixture, { recursive: true, force: true });
      if (fs.readdirSync(fixtures).length === 0) fs.rmdirSync(fixtures);
    });
    const source = path.join(fixture, 'sample.mp4');
    execFileSync('ffmpeg', ['-nostdin', '-loglevel', 'error',
      '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=30',
      '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000',
      '-t', '60', '-c:v', 'libx264', '-preset', 'ultrafast', '-c:a', 'aac', source]);
    const bytes = fs.readFileSync(source);

    const previousMetrics = process.env.BW_METRICS;
    process.env.BW_METRICS = '1';
    t.after(() => {
      if (previousMetrics === undefined) delete process.env.BW_METRICS;
      else process.env.BW_METRICS = previousMetrics;
    });
    const rows = [];
    const append = fs.appendFileSync;
    t.mock.method(fs, 'appendFileSync', (file, content, options) => {
      if (file.endsWith('/.agents/logs/metrics.jsonl')) rows.push(JSON.parse(content));
      else append(file, content, options);
    });
    const { connect, base } = await startServer(t, {
      hardwareEncoding: false, cleanupInterval: 50, windowBehind: 8
    });
    const { room } = await (await fetch(base + '/api/rooms', { method: 'POST' })).json();
    const dir = path.join(runtime, room);
    const client = connect();
    await client.ready;
    client.send({ type: 'join', room, name: 'Host' });
    const { token } = await client.receive('welcome');
    const headers = { 'X-Member-Token': token };
    const uploadUrl = `${base}/api/rooms/${room}/upload`;
    const post = (url, data) => fetch(url, {
      method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify(data)
    });
    const metadata = { name: 'sample.mp4', size: bytes.length };
    assert.equal((await fetch(uploadUrl, { method: 'POST' })).status, 403);
    const created = await post(uploadUrl, metadata);
    assert.equal(created.status, 201);
    const { uploadId, partSize, parts } = await created.json();
    assert.equal(partSize, 8 * 1024 ** 2);
    assert.ok(parts >= 2);
    const put = (part) => fetch(`${uploadUrl}/${uploadId}?part=${part}`, {
      method: 'PUT', headers, body: bytes.subarray(part * partSize, (part + 1) * partSize)
    });
    assert.deepEqual((await (await put(parts - 1)).json()).received, [parts - 1]);
    const resumed = await post(uploadUrl, { ...metadata, uploadId });
    assert.deepEqual((await resumed.json()).received, [parts - 1]);
    let result;
    const freshStarted = performance.now();
    for (let part = 0; part < parts - 1; part++) {
      const response = await put(part);
      assert.equal(response.status, 200);
      result = await response.json();
    }
    const { media } = result;
    assert.equal((await client.receive('media')).id, media.id);
    assert.equal(media.duration, 60);
    assert.equal((await fetch(base + media.url)).status, 403);
    const master = await (await fetch(base + media.url, { headers })).text();
    const masterLines = master.trim().split('\n');
    const firstVariant = masterLines.findIndex((line) => line.startsWith('#EXT-X-STREAM-INF:'));
    assert.deepEqual(masterLines.filter((line) => line.startsWith('#EXT-X-STREAM-INF:')), [
      '#EXT-X-STREAM-INF:BANDWIDTH=477000,RESOLUTION=426x240',
      '#EXT-X-STREAM-INF:BANDWIDTH=1146000,RESOLUTION=640x360'
    ]);
    const variantUrl = new URL(masterLines[firstVariant + 1], base + media.url);
    const playlist = await (await fetch(variantUrl)).text();
    assert.match(playlist, /#EXT-X-ENDLIST/);
    const segments = playlist.split('\n').filter((line) => /^\d+\.ts\?/.test(line));
    assert.equal(segments.length, 15);
    const segment = (n) => fetch(new URL(segments[n], variantUrl));
    const renditionDir = path.join(dir, media.id, '240');
    const old = path.join(renditionDir, '0.ts');
    while (!fs.existsSync(old) && performance.now() - freshStarted < 3000) await delay(10);
    assert.ok(fs.existsSync(old), 'segment zero must warm without an HTTP segment request');
    const first = await segment(0);
    assert.equal(first.status, 200);
    await first.arrayBuffer();
    assert.ok(performance.now() - freshStarted < 3000, 'fresh movie first segment took 3s or more');

    const target = path.join(renditionDir, '14.ts');
    assert.equal(fs.existsSync(target), false);
    const peer = connect();
    await peer.ready;
    peer.send({ type: 'join', room, name: 'Viewer' });
    await peer.receive('welcome');
    const seekStarted = performance.now();
    client.send({ type: 'control', action: 'seek', t: 56 });
    assert.equal((await peer.receive('state')).t, 56);
    const seek = await segment(14);
    assert.equal(seek.status, 200);
    assert.equal(seek.headers.get('cache-control'), 'no-store');
    assert.equal(new Uint8Array(await seek.arrayBuffer())[0], 0x47);
    assert.ok(performance.now() - seekStarted < 3000, 'cold seek first segment took 3s or more');
    const seekStart = Number(execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0',
      '-show_entries', 'stream=start_time', '-of', 'csv=p=0', target],
    { encoding: 'utf8' }).trim().split(/[\s,]+/)[0]);
    assert.ok(seekStart >= 56 && seekStart < 58, `seek segment starts at ${seekStart}`);
    for (let i = 0; i < 100 && fs.existsSync(old); i++) await delay(20);
    assert.equal(fs.existsSync(old), false);
    client.send({ type: 'position', t: 56, playing: true,
      timeToFirstFrameMs: 500, seekToPlayMs: 400, stallCount: 0 });
    for (let i = 0; i < 125 && !rows.some((row) => row.viewers.flat().some((v) => v.stallCount === 0)); i++) {
      await delay(50);
    }
    const cacheRow = rows.find((row) => row.segmentCacheHitRatio !== null);
    assert.ok(cacheRow?.segmentCacheHitRatio > 0 && cacheRow.segmentCacheHitRatio <= 1);
    const telemetry = rows.flatMap((row) => row.viewers.flat()).find((viewer) => viewer.stallCount === 0);
    assert.equal(telemetry?.timeToFirstFrameMs, 500);
    assert.equal(telemetry?.seekToPlayMs, 400);

    function workerPids() {
      return execFileSync('ps', ['-ax', '-o', 'pid=,command='], { encoding: 'utf8' })
        .split('\n').filter((line) => /^\s*\d+\s+(?:\S*\/)?ffmpeg\s/.test(line) &&
          line.includes(dir + '/')).map((line) => Number(line.trim().split(/\s+/)[0]));
    }

    const pending = segment(0);
    let pids;
    for (let i = 0; i < 100; i++) {
      pids = workerPids();
      if (pids.length) break;
      await delay(10);
    }
    assert.ok(pids.length, 'an ffmpeg worker must be active before ending the session');
    client.send({ type: 'end-session' });
    await client.receive('session-ended');
    const ended = await pending;
    assert.ok([200, 403, 404, 410].includes(ended.status), `status ${ended.status}`);
    await ended.arrayBuffer();
    assert.equal(fs.existsSync(dir), false);
    for (let i = 0; i < 100 && workerPids().length; i++) await delay(20);
    assert.deepEqual(workerPids(), []);
  });

test('relays rtc signalling to one peer and clears tab media when the host leaves', { timeout: 5000 }, async (t) => {
  const { connect } = await startServer(t);
  const room = 'TABSHR';
  const [host, a, b] = [connect(), connect(), connect()];
  await Promise.all([host.ready, a.ready, b.ready]);
  host.send({ type: 'join', room, name: 'Host' });
  const hostId = (await host.receive('welcome')).you.id;
  a.send({ type: 'join', room, name: 'A' });
  const aId = (await a.receive('welcome')).you.id;
  b.send({ type: 'join', room, name: 'B' });
  await b.receive('welcome');

  host.send({ type: 'tab-share', live: true, name: 'My tab' });
  const media = await a.receive('media');
  assert.deepEqual(media, { type: 'media', from: hostId, kind: 'tab', id: hostId, name: 'My tab' });
  assert.deepEqual(await b.receive('media'), media);

  host.send({ type: 'rtc', to: aId, data: { sdp: 'offer' } });
  assert.deepEqual(await a.receive('rtc'), { type: 'rtc', from: hostId, data: { sdp: 'offer' } });
  a.send({ type: 'rtc', to: hostId, data: { sdp: 'answer' } });
  assert.deepEqual(await host.receive('rtc'), { type: 'rtc', from: aId, data: { sdp: 'answer' } });

  host.send({ type: 'rtc', to: 'nobody', data: {} });
  assert.equal((await host.receive('error')).message, 'Unknown rtc peer');
  host.send({ type: 'rtc', to: aId, data: 'x'.repeat(5000) });
  assert.equal((await host.receive('error')).message, 'JSON message too large');
  await delay(50);
  assert.equal(b.messages.filter((m) => m.type === 'rtc').length, 0);

  // A late joiner sees the live tab in welcome.
  const c = connect();
  await c.ready;
  c.send({ type: 'join', room, name: 'C' });
  assert.equal((await c.receive('welcome')).media.kind, 'tab');

  host.socket.close();
  assert.deepEqual(await a.receive('media'), { type: 'media', kind: 'none' });
  c.send({ type: 'join', room, name: 'C2' });
  assert.equal((await c.receive('welcome')).media, null);
});

test('stopping a tab share clears media; non-hosts cannot stop it', { timeout: 5000 }, async (t) => {
  const { connect } = await startServer(t);
  const room = 'TABSTP';
  const [host, a] = [connect(), connect()];
  await Promise.all([host.ready, a.ready]);
  host.send({ type: 'join', room, name: 'Host' });
  await host.receive('welcome');
  a.send({ type: 'join', room, name: 'A' });
  await a.receive('welcome');
  host.send({ type: 'tab-share', live: true });
  assert.equal((await a.receive('media')).name, 'Shared tab');
  a.send({ type: 'tab-share', live: false });
  a.send({ type: 'tab-share', live: 'yes' });
  assert.equal((await a.receive('error')).message, 'Invalid tab share');
  assert.equal(a.messages.filter((m) => m.type === 'media').length, 0);
  host.send({ type: 'tab-share', live: false });
  assert.deepEqual(await a.receive('media'), { type: 'media', kind: 'none' });
});

test('site media: validates the url, resets state and reaches late joiners', { timeout: 5000 }, async (t) => {
  const { connect } = await startServer(t);
  const room = 'SITE22';
  const [host, a] = [connect(), connect()];
  await Promise.all([host.ready, a.ready]);
  host.send({ type: 'join', room, name: 'Host' });
  const hostId = (await host.receive('welcome')).you.id;
  a.send({ type: 'join', room, name: 'A' });
  await a.receive('welcome');

  for (const url of ['javascript:alert(1)', 'ftp://x.example/', 'not a url', 42, `https://x.example/${'a'.repeat(2000)}`]) {
    host.send({ type: 'media', kind: 'site', url });
    assert.equal((await host.receive('error')).message, 'Invalid media');
  }
  host.send({ type: 'control', action: 'play', t: 30, rate: 1 });
  await a.receive('state');

  const url = 'https://movies.example/watch/123?x=1';
  host.send({ type: 'media', kind: 'site', url });
  const media = await a.receive('media');
  assert.deepEqual(media, { type: 'media', from: hostId, kind: 'site', url, name: 'movies.example' });
  host.send({ type: 'media', kind: 'site', url, name: ' Movie night ' });
  assert.equal((await a.receive('media')).name, 'Movie night');

  const c = connect();
  await c.ready;
  c.send({ type: 'join', room, name: 'C' });
  const welcome = await c.receive('welcome');
  assert.equal(welcome.media.url, url);
  assert.equal(welcome.state.playing, false);
  assert.equal(welcome.state.t, 0);
});

test('an emptied room with media is wiped after the grace period without crashing', { timeout: 5000 }, async (t) => {
  const { connect, base } = await startServer(t, { emptyMovieGrace: 150 });
  for (const [room, rejoinAfter, kept] of [['GRACE2', 400, false], ['GRACE3', 50, true]]) {
    const a = connect();
    await a.ready;
    a.send({ type: 'join', room, name: 'A' });
    await a.receive('welcome');
    a.send({ type: 'media', kind: 'youtube', id: 'aqz-KE-bpKQ', name: 'yt', duration: 0 });
    await delay(100);
    a.socket.close();
    await once(a.socket, 'close');
    await delay(rejoinAfter);
    const b = connect();
    await b.ready;
    b.send({ type: 'join', room, name: 'B' });
    const welcome = await b.receive('welcome');
    assert.equal(Boolean(welcome.media), kept, room);
    if (kept) { b.socket.close(); await once(b.socket, 'close'); await delay(400); }
  }
  assert.equal((await fetch(`${base}/api/rooms`, { method: 'POST' })).status, 200);
});
