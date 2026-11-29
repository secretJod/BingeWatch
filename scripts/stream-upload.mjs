// Watch-while-uploading check: uploads a movie slowly (last part first, then in order)
// and asserts playback can start before the upload finishes, that segments past the
// uploaded point wait instead of failing, and that the room wipe leaves nothing behind.
// Usage: node scripts/stream-upload.mjs <movie-file>
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const file = process.argv[2];
if (!file) { console.error('usage: node scripts/stream-upload.mjs <movie-file>'); process.exit(2); }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const port = 18000 + Math.floor(Math.random() * 1000);
const base = `http://127.0.0.1:${port}`;
let failures = 0;
const check = (ok, msg) => { console.log(`${ok ? 'PASS' : 'FAIL'} ${msg}`); if (!ok) failures++; };

const server = spawn(process.execPath, ['server/index.js'], { cwd: root, env: { ...process.env, PORT: String(port) }, stdio: 'inherit' });
process.on('exit', () => server.kill('SIGTERM'));
for (let i = 0; i < 50; i++) { try { await fetch(base + '/'); break; } catch { await sleep(100); } }

try {
  const { room } = await (await fetch(base + '/api/rooms', { method: 'POST' })).json();
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
  await new Promise((r) => ws.once('open', r));
  const welcome = new Promise((r) => ws.on('message', (d) => { const m = JSON.parse(d); if (m.type === 'welcome') r(m); }));
  ws.send(JSON.stringify({ type: 'join', room, name: 'host' }));
  const { token } = await welcome;
  const k = encodeURIComponent(token);

  const size = fs.statSync(file).size;
  const init = await (await fetch(`${base}/api/rooms/${room}/upload?k=${k}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'movie.mp4', size })
  })).json();
  const order = [init.parts - 1, ...Array.from({ length: init.parts - 1 }, (_, i) => i)];
  const fd = fs.openSync(file, 'r');
  const t0 = performance.now();
  let media = null, startedAt = null, sent = 0;
  const uploading = (async () => {
    for (const p of order) {
      const len = Math.min(init.partSize, size - p * init.partSize);
      const buf = Buffer.alloc(len); fs.readSync(fd, buf, 0, len, p * init.partSize);
      const r = await fetch(`${base}/api/rooms/${room}/upload/${init.uploadId}?part=${p}&k=${k}`, { method: 'PUT', body: buf });
      if (!r.ok) throw new Error(`part ${p} -> ${r.status}`);
      const st = await r.json();
      sent++;
      if (st.media && !media) { media = st.media; startedAt = sent; }
      await sleep(1500); // ~43 Mbit/s: slower than real time for the first parts
    }
  })();
  while (!media) { await sleep(100); if (sent === init.parts) break; }
  check(media && startedAt < init.parts, `stream ready after ${startedAt}/${init.parts} parts (${Math.round(performance.now() - t0)} ms)`);
  const seg = async (n) => {
    const s = performance.now();
    const r = await fetch(`${base}/hls/${room}/${media.id}/240/${n}.ts?k=${k}`);
    const b = Buffer.from(await r.arrayBuffer());
    return { status: r.status, bytes: b.length, ms: Math.round(performance.now() - s), sync: b[0] === 0x47 };
  };
  const first = await seg(0);
  check(first.status === 200 && first.sync, `segment 0 while uploading: ${first.status} ${first.bytes} B in ${first.ms} ms`);
  const lastNumber = Math.ceil(media.duration / 4) - 1;
  const late = await seg(lastNumber); // past the uploaded point: must wait, not fail
  check(late.status === 200 && late.sync, `last segment waited for the upload: ${late.status} in ${late.ms} ms`);
  await uploading;
  check(true, `upload finished in ${Math.round(performance.now() - t0)} ms`);
  const mid = await seg(Math.floor(lastNumber / 2));
  check(mid.status === 200 && mid.sync, `middle segment after upload: ${mid.status} in ${mid.ms} ms`);
  ws.send(JSON.stringify({ type: 'end-session' }));
  await sleep(1500);
  const left = fs.existsSync(path.join(root, '.runtime')) ? fs.readdirSync(path.join(root, '.runtime')) : [];
  check(left.length === 0, `.runtime empty after wipe (${left.length} entries)`);
  fs.closeSync(fd);
} catch (e) { check(false, e.message); }
console.log(failures ? `${failures} FAILED` : 'ALL PASSED');
process.exit(failures ? 1 : 0);
