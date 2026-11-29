#!/usr/bin/env node
// BingeWatch end-to-end test (task 014). Usage: node scripts/e2e.mjs
// Starts the server (BW_METRICS=1, random port), generates a 3-min test movie, uploads it,
// simulates HLS players (A, B, late-join C throttled to 1 Mbps), seeks, ends session, runs leakcheck.
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const work = path.join(root, '.agents/scratch/e2e');
const metricsFile = path.join(root, '.agents/logs/metrics.jsonl');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log(`[e2e ${new Date().toISOString().slice(11, 19)}]`, ...a);
const failures = [];
const check = (ok, msg) => { log(ok ? 'PASS' : 'FAIL', msg); if (!ok) failures.push(msg); };
const pct = (arr, p) => { const s = [...arr].sort((a, b) => a - b); return s.length ? s[Math.ceil(s.length * p) - 1] : null; };

async function freePort() {
  return new Promise((res) => { const s = net.createServer().listen(0, () => { const p = s.address().port; s.close(() => res(p)); }); });
}
function metricsRows(since = 0) {
  if (!fs.existsSync(metricsFile)) return [];
  return fs.readFileSync(metricsFile, 'utf8').trim().split('\n').filter(Boolean)
    .map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter((r) => r && r.ts >= since);
}
async function waitMetric(pred, since, timeout = 30_000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const row = metricsRows(since).at(-1);
    if (row && pred(row)) return row;
    await sleep(500);
  }
  throw new Error('metrics condition timeout');
}

// ---------- test movie ----------
fs.mkdirSync(work, { recursive: true });
const moviePath = path.join(work, 'e2e-test-movie.mp4');
if (!fs.existsSync(moviePath)) {
  log('generating 3-min 720p test movie');
  execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y',
    '-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=30:duration=180',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=180',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '60', '-c:a', 'aac', '-b:a', '128k',
    '-movflags', '+faststart', moviePath]);
}

// ---------- server ----------
const port = await freePort();
const base = `http://127.0.0.1:${port}`;
const startTs = Date.now();
const server = spawn(process.execPath, ['server/index.js'], {
  cwd: root, env: { ...process.env, PORT: String(port), BW_METRICS: '1' }, stdio: ['ignore', 'inherit', 'inherit']
});
const stopServer = () => { if (server.exitCode === null) server.kill('SIGTERM'); };
process.on('exit', stopServer);
for (let i = 0; i < 50; i++) { try { await fetch(base + '/'); break; } catch { await sleep(100); } }

log('waiting for idle baseline metrics sample');
const baselineRow = await waitMetric((r) => !r.rooms, startTs);
const baselineRss = baselineRow.rss;

// ---------- clients ----------
class Client {
  constructor(name, { bps = Infinity } = {}) {
    this.name = name; this.bps = bps; this.msgs = []; this.waiters = [];
    this.segLatency = []; this.renditions = []; this.stalls = 0;
  }
  async join(room) {
    this.room = room;
    this.ws = new WebSocket(`${base.replace('http', 'ws')}/ws`);
    this.ws.on('message', (d, bin) => {
      if (bin) return;
      const m = JSON.parse(d.toString());
      this.msgs.push(m);
      if (m.type === 'state') this.onState?.(m);
      if (m.type === 'session-ended') this.ended = true;
      this.waiters = this.waiters.filter((w) => !(w.pred(m) && (w.res(m), true)));
    });
    await new Promise((r) => this.ws.once('open', r));
    this.ws.send(JSON.stringify({ type: 'join', room, name: this.name }));
    const w = await this.wait((m) => m.type === 'welcome');
    this.token = w.token; this.offset = w.serverNow - Date.now();
    return w;
  }
  wait(pred, timeout = 60_000) {
    const old = this.msgs.find(pred);
    if (old) return Promise.resolve(old);
    return new Promise((res, rej) => {
      const t = setTimeout(() => rej(new Error(`${this.name}: wait timeout`)), timeout);
      this.waiters.push({ pred, res: (m) => { clearTimeout(t); res(m); } });
    });
  }
  send(m) { this.ws.send(JSON.stringify(m)); }
  serverNow() { return Date.now() + this.offset; }

  async get(url) {
    const t0 = performance.now();
    const res = await fetch(base + url);
    if (!res.ok) throw new Error(`${this.name} GET ${url.split('?')[0]} -> ${res.status}`);
    let bytes = 0; let ttfb = null;
    const chunks = [];
    for await (const c of res.body) {
      if (ttfb === null) ttfb = performance.now() - t0;
      bytes += c.length; chunks.push(c);
      if (Number.isFinite(this.bps)) { // throttle: sleep to keep avg rate <= bps
        const due = (bytes * 8 / this.bps) * 1000 - (performance.now() - t0);
        if (due > 0) await sleep(due);
      }
    }
    const ms = performance.now() - t0;
    return { buf: Buffer.concat(chunks), bytes, ms, ttfb: ttfb ?? ms };
  }

  // Simple hls.js-like player
  async load(media) {
    const master = (await this.get(`${media.url}?k=${this.token}`)).buf.toString();
    const lines = master.split('\n');
    this.levels = [];
    lines.forEach((l, i) => {
      const m = /BANDWIDTH=(\d+),RESOLUTION=\d+x(\d+)/.exec(l);
      if (m) this.levels.push({ bw: +m[1], height: +m[2], uri: lines[i + 1] });
    });
    const dir = media.url.replace(/master\.m3u8$/, '');
    for (const lv of this.levels) {
      const pl = (await this.get(dir + lv.uri)).buf.toString().split('\n');
      lv.segs = []; let dur = 0;
      pl.forEach((l, i) => {
        const m = /^#EXTINF:([\d.]+)/.exec(l);
        if (m) { lv.segs.push({ start: dur, dur: +m[1], uri: dir + `${lv.height}/` + pl[i + 1] }); dur += +m[1]; }
      });
    }
    this.level = 0; this.estBps = null;
  }
  segIndex(t) { return Math.min(this.levels[0].segs.length - 1, Math.floor(t / 4)); }
  // Playback loop: fetch segments sequentially keeping 20s buffer ahead; advance play head at 1x in real time.
  start(t0, { onFirstFrame } = {}) {
    this.pos = t0; this.bufEnd = t0 - (t0 % 4); this.generation = (this.generation ?? 0) + 1;
    const gen = this.generation; this.firstFrame = null;
    const startedAt = performance.now();
    this.playing = true;
    (async () => {
      let last = performance.now();
      let n = this.segIndex(t0);
      while (this.playing && gen === this.generation && n < this.levels[0].segs.length) {
        const now = performance.now();
        if (this.firstFrame !== null) { this.pos += (now - last) / 1000; if (this.pos > this.bufEnd) { this.stalls++; this.pos = this.bufEnd; } }
        last = now;
        if (this.bufEnd - this.pos >= 20) { await sleep(200); continue; }
        // ABR: highest level whose bandwidth <= 0.8 * estimated throughput
        if (this.estBps) {
          let pick = 0;
          this.levels.forEach((lv, i) => { if (lv.bw <= this.estBps * 0.8) pick = i; });
          this.level = pick;
        }
        const lv = this.levels[this.level];
        const r = await this.get(lv.segs[n].uri);
        if (gen !== this.generation) return;
        this.segLatency.push(r.ttfb);
        const sample = r.bytes * 8 / (r.ms / 1000);
        this.estBps = this.estBps ? 0.7 * this.estBps + 0.3 * sample : sample;
        this.renditions.push(lv.height);
        this.bufEnd = lv.segs[n].start + lv.segs[n].dur;
        if (this.firstFrame === null) { this.firstFrame = performance.now() - startedAt; last = performance.now(); onFirstFrame?.(this.firstFrame); }
        n++;
      }
    })().catch((e) => { if (!this.ended) { this.error = e; log(this.name, 'player error', e.message); } });
    clearInterval(this.hb);
    this.hb = setInterval(() => {
      if (this.ws.readyState !== 1) return;
      this.send({ type: 'position', t: Math.max(0, this.pos), playing: this.playing,
        timeToFirstFrameMs: this.ttff ?? undefined, seekToPlayMs: this.seekMs ?? undefined, stallCount: this.stalls });
    }, 2000);
  }
  stop() { this.playing = false; this.generation++; clearInterval(this.hb); }
}

let exitCode = 1;
try {
  const { room } = await (await fetch(base + '/api/rooms', { method: 'POST' })).json();
  log('room', room);
  const A = new Client('alice'); const B = new Client('bob');
  await A.join(room); await B.join(room);

  // ---------- upload (A) ----------
  const size = fs.statSync(moviePath).size;
  const up0 = performance.now();
  const init = await (await fetch(`${base}/api/rooms/${room}/upload?k=${A.token}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'e2e.mp4', size })
  })).json();
  const fd = fs.openSync(moviePath, 'r');
  let status;
  for (let p = 0; p < init.parts; p++) {
    const len = Math.min(init.partSize, size - p * init.partSize);
    const buf = Buffer.alloc(len); fs.readSync(fd, buf, 0, len, p * init.partSize);
    const r = await fetch(`${base}/api/rooms/${room}/upload/${init.uploadId}?part=${p}&k=${A.token}`, { method: 'PUT', body: buf });
    if (!r.ok) throw new Error(`upload part ${p} -> ${r.status}`);
    status = await r.json();
  }
  fs.closeSync(fd);
  const uploadMs = performance.now() - up0;
  check(status.media?.kind === 'hls', `upload ${(size / 1048576).toFixed(1)} MiB in ${init.parts} parts (${Math.round(uploadMs)} ms) -> hls media`);
  const media = await B.wait((m) => m.type === 'media' && m.kind === 'hls');
  check(Math.abs(media.duration - 180) < 1, `B received media duration ${media.duration}`);

  // ---------- A & B play ----------
  await A.load(media); await B.load(media);
  log('renditions', A.levels.map((l) => `${l.height}p@${l.bw}`).join(' '));
  const ready = Promise.all([A, B].map((c) => new Promise((r) => c.start(0, { onFirstFrame: (ms) => { c.ttff = Math.round(ms); r(); } }))));
  A.send({ type: 'control', action: 'play', t: 0 });
  await ready;
  log(`time-to-first-frame A=${A.ttff}ms B=${B.ttff}ms`);
  await sleep(12_000);

  // ---------- B seeks to 2:00, A must follow ----------
  let aSeek = null;
  A.onState = (s) => {
    if (s.t !== 120) return;
    const t0 = performance.now();
    A.start(120, { onFirstFrame: (ms) => { A.seekMs = Math.round(performance.now() - t0); aSeek = A.seekMs; } });
  };
  const seek0 = performance.now();
  B.send({ type: 'control', action: 'seek', t: 120 });
  B.start(120, { onFirstFrame: () => { B.seekMs = Math.round(performance.now() - seek0); } });
  const st = await A.wait((m) => m.type === 'state' && m.t === 120, 5000);
  check(st.playing === true, 'A got state t=120 playing');
  for (let i = 0; i < 100 && (aSeek === null || B.seekMs === undefined); i++) await sleep(100);
  check(aSeek !== null && aSeek < 5000, `A followed seek to 2:00, seek-to-play ${aSeek} ms (B ${B.seekMs} ms)`);
  await sleep(6000);
  const drift = Math.abs(A.pos - B.pos);
  check(A.pos >= 120 && drift < 1, `A pos ${A.pos.toFixed(2)} B pos ${B.pos.toFixed(2)} drift ${drift.toFixed(2)}s`);

  // ---------- C late-joins, throttled 1 Mbps ----------
  const C = new Client('carol', { bps: 1_000_000 });
  const w = await C.join(room);
  const s = w.state;
  const expected = s.playing ? s.t + (C.serverNow() - s.at) / 1000 * s.rate : s.t;
  check(w.media?.kind === 'hls' && expected > 120, `C late-join welcome has hls media, expected pos ${expected.toFixed(1)}s`);
  await C.load(w.media);
  const cStart = s.playing ? s.t + (C.serverNow() - s.at) / 1000 * s.rate : s.t;
  await new Promise((r) => C.start(cStart, { onFirstFrame: (ms) => {
    C.ttff = Math.round(ms);
    // sync rule: on first frame hard-seek to the room's expected position if off by >0.5s
    const now = s.playing ? s.t + (C.serverNow() - s.at) / 1000 * s.rate : s.t;
    if (Math.abs(now - C.pos) > 0.5) C.pos = Math.min(now, C.bufEnd);
    r();
  } }));
  log(`C first frame at ${cStart.toFixed(1)}s after ${C.ttff} ms`);
  await sleep(20_000);
  const cDrift = Math.abs(C.pos - A.pos);
  check(cDrift < 3, `C pos ${C.pos.toFixed(2)} vs A ${A.pos.toFixed(2)} (drift ${cDrift.toFixed(2)}s)`);
  const cLow = C.renditions.every((h) => h === A.levels[0].height);
  check(cLow, `C (1 Mbps) renditions: ${[...new Set(C.renditions)].join(',')}p (est ${(C.estBps / 1e6).toFixed(2)} Mbps)`);
  log(`A renditions: ${[...new Set(A.renditions)].join(',')}p; B: ${[...new Set(B.renditions)].join(',')}p`);
  for (const c of [A, B, C]) check(!c.error, `${c.name} player had no fetch errors${c.error ? ': ' + c.error.message : ''}`);
  log(`stalls A=${A.stalls} B=${B.stalls} C=${C.stalls}`);

  // wait for one more metrics sample during session
  const liveSince = Date.now();
  await waitMetric((r) => r.rooms > 0, liveSince, 10_000);
  const sessionRows = metricsRows(startTs).filter((r) => r.rooms > 0);
  const peakDisk = Math.max(0, ...sessionRows.map((r) => Math.max(0, ...r.runtimeDiskBytes)));
  const peakRss = Math.max(...sessionRows.map((r) => r.rss));
  const peakWorkers = Math.max(...sessionRows.map((r) => r.workers));
  const srvP50 = sessionRows.map((r) => r.segmentLatencyP50).filter((x) => x != null);
  const srvP95 = sessionRows.map((r) => r.segmentLatencyP95).filter((x) => x != null);
  const hit = sessionRows.map((r) => r.segmentCacheHitRatio).filter((x) => x != null);

  // ---------- end-session ----------
  [A, B, C].forEach((c) => c.stop());
  A.send({ type: 'end-session' });
  await Promise.all([A, B, C].map((c) => c.wait((m) => m.type === 'session-ended', 5000)));
  check(true, 'all clients got session-ended');
  const endTs = Date.now();
  const idle = await waitMetric((r) => !r.rooms && !r.workers, endTs, 20_000);
  let leak = '';
  try {
    leak = execFileSync('sh', ['scripts/leakcheck.sh', String(baselineRss)], { cwd: root, encoding: 'utf8' }).trim();
    check(true, `leakcheck: ${leak}`);
  } catch (e) { check(false, `leakcheck: ${(e.stderr || e.message).trim()}`); }
  const runtimeEntries = fs.existsSync(path.join(root, '.runtime')) ? fs.readdirSync(path.join(root, '.runtime')) : [];
  check(runtimeEntries.length === 0, `.runtime empty after end-session (${runtimeEntries.length} entries)`);

  const all = [...A.segLatency, ...B.segLatency, ...C.segLatency];
  const fmt = (b) => `${(b / 1048576).toFixed(1)} MiB`;
  const report = {
    clientSegTtfbMs: { n: all.length, p50: Math.round(pct(all, 0.5)), p95: Math.round(pct(all, 0.95)) },
    serverSegLatencyMs: { p50Median: pct(srvP50, 0.5), p95Max: srvP95.length ? Math.max(...srvP95) : null },
    segCacheHitRatioMin: hit.length ? Math.min(...hit) : null,
    ttffMs: { A: A.ttff, B: B.ttff, C: C.ttff }, seekToPlayMs: { A: aSeek, B: B.seekMs },
    stalls: { A: A.stalls, B: B.stalls, C: C.stalls },
    disk: { before: 0, peak: fmt(peakDisk), after: runtimeEntries.length },
    rss: { baseline: fmt(baselineRss), peak: fmt(peakRss), afterEnd: fmt(idle.rss) },
    peakWorkers, uploadMs: Math.round(uploadMs)
  };
  console.log('\nE2E REPORT ' + JSON.stringify(report, null, 2));
  exitCode = failures.length ? 1 : 0;
} catch (e) {
  log('ERROR', e.stack || e.message);
} finally {
  stopServer();
  if (!process.env.E2E_KEEP_MOVIE) fs.rmSync(work, { recursive: true, force: true });
  console.log(failures.length ? `\nFAILED: ${failures.length}\n - ${failures.join('\n - ')}` : (exitCode ? '\nERROR' : '\nALL PASSED'));
  process.exit(exitCode);
}
