#!/usr/bin/env node
// Two-phone field test (task 024). Emulated phones (Chromium device emulation + CDP network/CPU throttling)
// talk to a running BingeWatch server, ideally through the public trycloudflare URL.
//   PW_DIR=<dir with node_modules/playwright> BW_URL=https://x.trycloudflare.com BW_IP=104.16.x.x \
//   BW_PID=<server pid> OUT=.agents/scratch/024 node scripts/field/field.mjs <scenario...>
// Scenarios: join movie movie-bad upload tab countdown chat youtube site end seekfar tab-reconnect
import { createRequire } from 'node:module';
import { execSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const req = createRequire(path.join(process.env.PW_DIR || process.cwd(), 'package.json'));
const { chromium, devices } = req('playwright');
const BASE = process.env.BW_URL || 'http://127.0.0.1:8080';
const OUT = process.env.OUT || '.';
const MOVIE = process.env.MOVIE || 'test-10min.mp4';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = {};
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
const pct = (xs, p) => { if (!xs.length) return null; const s = [...xs].sort((a, b) => a - b); return +s[Math.min(s.length - 1, Math.floor(p / 100 * s.length))].toFixed(3); };
const stats = (xs) => ({ n: xs.length, p50: pct(xs, 50), p95: pct(xs, 95), max: xs.length ? +Math.max(...xs).toFixed(3) : null });
async function until(fn, ms = 20000, step = 50) { const end = Date.now() + ms; while (Date.now() < end) { const v = await fn().catch(() => null); if (v) return v; await sleep(step); } return null; }

export const PROFILES = {
  far4g: { latency: 150, down: 12, up: 3, cpu: 4 },
  wifi: { latency: 60, down: 40, up: 10, cpu: 2 },
  bad: { latency: 300, down: 1.5, up: 0.75, cpu: 4 },
};
const host = new URL(BASE).host;
const args = ['--autoplay-policy=no-user-gesture-required', '--use-fake-ui-for-media-stream'];
if (process.env.BW_IP) args.push(`--host-resolver-rules=MAP ${host} ${process.env.BW_IP}`);
const browser = await chromium.launch({ args });

// Runs in every page: timestamps every WebSocket frame in/out, counts stalls, exposes RTCPeerConnections.
function instrument() {
  window.__rx = []; window.__tx = []; window.__pcs = []; window.__waits = 0;
  const W = window.WebSocket;
  window.WebSocket = function (...a) {
    const ws = new W(...a); window.__ws = ws; window.__wsLog = window.__wsLog || []; const t0 = Date.now();
    ws.addEventListener('open', () => window.__wsLog.push({ ev: 'open', ms: Date.now() - t0, at: Date.now() }));
    ws.addEventListener('close', (e) => window.__wsLog.push({ ev: 'close', code: e.code, reason: e.reason, ms: Date.now() - t0, at: Date.now() }));
    ws.addEventListener('message', (e) => { if (window.__dropRtcUntil > Date.now() && typeof e.data === 'string' && e.data.includes('"type":"rtc"')) { e.stopImmediatePropagation(); return; } if (typeof e.data === 'string') { try { const m = JSON.parse(e.data); m.__at = Date.now(); window.__rx.push(m); if (window.__rx.length > 3000) window.__rx.splice(0, 1000); } catch {} } });
    const s = ws.send.bind(ws); ws.send = (d) => { try { const m = JSON.parse(d); m.__at = Date.now(); window.__tx.push(m); if (window.__tx.length > 3000) window.__tx.splice(0, 1000); } catch {} return s(d); };
    return ws;
  };
  Object.assign(window.WebSocket, W); window.WebSocket.prototype = W.prototype;
  const P = window.RTCPeerConnection;
  window.RTCPeerConnection = function (...a) { const pc = new P(...a); window.__pcs.push(pc); return pc; };
  window.RTCPeerConnection.prototype = P.prototype;
  document.addEventListener('waiting', (e) => { if (e.target.id === 'hlsVideo' && !e.target.seeking) window.__waits++; }, true);
}
function fakeCapture() {
  navigator.mediaDevices.getDisplayMedia = async () => {
    const c = Object.assign(document.createElement('canvas'), { width: 1280, height: 720 });
    const g = c.getContext('2d'); let n = 0;
    setInterval(() => { n++; g.fillStyle = `hsl(${n % 360},70%,45%)`; g.fillRect(0, 0, 1280, 720); g.fillStyle = '#fff'; g.font = '120px sans-serif'; g.fillText(String(n), 100 + (n * 7) % 900, 360); for (let i = 0; i < 40; i++) { g.fillStyle = `hsl(${(n * 3 + i * 9) % 360},80%,60%)`; g.fillRect((i * 97 + n * 5) % 1280, (i * 53 + n * 3) % 720, 60, 60); } }, 33);
    const ac = new AudioContext(), osc = ac.createOscillator(), dst = ac.createMediaStreamDestination();
    osc.connect(dst); osc.start(); await ac.resume();
    return new MediaStream([...c.captureStream(30).getVideoTracks(), ...dst.stream.getAudioTracks()]);
  };
}

async function shape(page, prof, offline = false) {
  const cdp = page.__cdp || (page.__cdp = await page.context().newCDPSession(page));
  await cdp.send('Network.enable');
  await cdp.send('Network.emulateNetworkConditions', { offline, latency: prof.latency, downloadThroughput: prof.down * 125000, uploadThroughput: prof.up * 125000 });
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: prof.cpu });
}
async function person(kind, name, prof) {
  const opts = kind === 'host' ? { viewport: { width: 1280, height: 800 } } : { ...devices[kind === 'A' ? (process.env.A_DEVICE || 'iPhone 14') : 'Pixel 7'] };
  delete opts.defaultBrowserType;
  const ctx = await browser.newContext(opts);
  await ctx.addInitScript(instrument);
  if (kind === 'host') await ctx.addInitScript(fakeCapture);
  await ctx.addInitScript((n) => localStorage.setItem('bw_name', n), name);
  const page = await ctx.newPage();
  page.on('pageerror', (e) => log(`[${name} pageerror]`, e.message));
  if (prof) await shape(page, prof);
  return { ctx, page, name, prof };
}
async function joinRoom(p, code) {
  const t0 = Date.now();
  try { await p.page.goto(`${BASE}/r/${code}`, { waitUntil: 'commit', timeout: 90000 }); }
  catch { log(p.name, 'page load retry'); await p.page.goto(`${BASE}/r/${code}`, { waitUntil: 'commit', timeout: 90000 }); }
  const ok = await until(() => p.page.evaluate(() => document.getElementById('connStatus')?.textContent === 'Connected' && window.__rx.some((m) => m.type === 'welcome')), 60000);
  return ok ? Date.now() - t0 : null;
}
// Empty rooms show only the big cards (task 025); tabs appear after a choice.
const openSection = (p, sec) => p.page.click(`.tab[data-section="${sec}"]:visible, .pick-btn[data-go="${sec}"]:visible`);
const newRoom = async () => (await (await fetch(BASE + '/api/rooms', { method: 'POST' })).json()).room;
const shot = (p, tag) => p.page.screenshot({ path: path.join(OUT, `${tag}-${p.name}.png`) }).catch(() => {});
const vstate = (p) => p.page.evaluate(() => {
  const v = document.getElementById('hlsVideo'); let ahead = 0; const t = v.currentTime, r = v.buffered;
  for (let i = 0; i < r.length; i++) if (r.start(i) <= t + 0.5 && r.end(i) > t) ahead = r.end(i) - t;
  const st = [...window.__rx].reverse().find((m) => m.type === 'state' || (m.type === 'welcome' && m.state));
  const s = st && (st.type === 'state' ? st : st.state);
  return { now: Date.now(), t, paused: v.paused, ended: v.ended, ready: v.readyState, ahead, dur: v.duration, h: v.videoHeight,
    badge: document.getElementById('qBadge').textContent, waits: window.__waits, conn: document.getElementById('connStatus').textContent, warn: document.getElementById('movieWarn').textContent, native: !!v.src && !v.src.startsWith('blob:'),
    room: s ? { t: s.t, playing: s.playing, rate: s.rate || 1, at: s.at } : null };
});
// Room position in true time (server and browsers share this Mac's clock).
const roomPos = (s, now) => (s ? s.t + (s.playing ? (now - s.at) / 1000 * s.rate : 0) : null);
// Newest room state any member has received (a disconnected phone keeps a stale one).
const newest = (...vs) => vs.map((v) => v.room).filter(Boolean).sort((a, b) => b.at - a.at)[0] || null;
function procStats() {
  const pid = process.env.BW_PID; if (!pid) return null;
  try {
    const rows = execSync(`ps -Ao pid,ppid,pcpu,rss,comm`).toString().trim().split('\n').slice(1).map((l) => l.trim().split(/\s+/));
    const kids = rows.filter((r) => r[1] === pid); const me = rows.find((r) => r[0] === pid);
    const ff = kids.filter((r) => /ffmpeg/.test(r[4]));
    const du = (() => { try { return +execSync('du -sk .runtime 2>/dev/null').toString().split(/\s/)[0] / 1024; } catch { return 0; } })();
    return { nodeCpu: +me[2], nodeRssMb: Math.round(me[3] / 1024), ffmpeg: ff.length, ffCpu: ff.reduce((a, r) => a + +r[2], 0), runtimeMb: Math.round(du) };
  } catch { return null; }
}
async function tapEffect(from, to, action, cond) {
  const t0 = Date.now();
  await from.page.evaluate((a) => { const v = document.getElementById('hlsVideo'); if (a === 'play') v.play(); else if (a === 'pause') v.pause(); else v.currentTime = Math.max(0, v.currentTime + a); }, action);
  const ok = await until(() => to.page.evaluate(cond), 20000, 25);
  return ok ? Date.now() - t0 : null;
}

async function endSession(H) {
  try { if (await H.page.evaluate(() => !!document.getElementById('endBtn'))) { await H.page.click('#moreBtn'); await H.page.click('#endBtn'); await H.page.click('#endBtn'); await sleep(1500); } } catch {}
}
// ---------------- scenarios ----------------
async function setupMovie(prof) {
  const code = await newRoom();
  const H = await person('host', 'Host');
  const A = await person('A', 'PhoneA', prof || PROFILES.far4g);
  const B = await person('B', 'PhoneB', prof || PROFILES.wifi);
  const join = { host: await joinRoom(H, code), A: await joinRoom(A, code), B: await joinRoom(B, code) };
  log('joined', join);
  await openSection(H, 'video');
  await H.page.click('#macListBtn');
  const t0 = Date.now();
  await H.page.click(`#macList button:has-text("${MOVIE}")`);
  const ff = {};
  for (const p of [A, B]) ff[p.name + '_ready'] = (await until(() => p.page.evaluate(() => document.getElementById('hlsVideo').readyState >= 3), 90000)) ? Date.now() - t0 : null;
  return { code, H, A, B, join, t0, ff };
}

async function scenarioMovie(tag, prof, opts = {}) {
  const r = { };
  const { code, H, A, B, join, t0, ff } = await setupMovie(prof);
  r.join = join; r.prepare = ff;
  await shot(A, `${tag}-0-loaded`); await shot(B, `${tag}-0-loaded`);
  // Phone A taps play.
  r.firstPlay = { AtoB_ms: await tapEffect(A, B, 'play', () => !document.getElementById('hlsVideo').paused && document.getElementById('hlsVideo').currentTime > 0.1) };
  r.firstPlay.firstFrame_ms_from_pick = Date.now() - t0;
  const samples = [], res = [];
  let late = null, events = [], dur = await A.page.evaluate(() => document.getElementById('hlsVideo').duration);
  const limit = opts.limitS ? Math.min(dur, opts.limitS) : dur;
  log(tag, 'duration', dur, 'watch until', limit);
  const start = Date.now(); let lastSample = 0, step = 0;
  const done = new Set();
  const doEvent = async (name, fn) => { if (done.has(name)) return; done.add(name); log(tag, 'event', name); try { const v = await fn(); events.push({ name, ...v }); log(tag, name, JSON.stringify(v)); } catch (e) { events.push({ name, error: e.message }); } };
  const near = (target) => `(() => { const v = document.getElementById('hlsVideo'); return Math.abs(v.currentTime - ${target}) < 1 && !v.paused && !v.seeking && v.readyState >= 3; })()`;
  const seekTo = async (p, other, target) => {
    const t1 = Date.now();
    await p.page.evaluate((x) => { document.getElementById('hlsVideo').currentTime = x; }, target);
    const self = await until(() => p.page.evaluate(near(target)), 30000, 50); const selfMs = self ? Date.now() - t1 : null;
    const oth = await until(() => other.page.evaluate(near(target)), 30000, 50);
    return { target: +target.toFixed(1), selfPlaying_ms: selfMs, otherPlaying_ms: oth ? Date.now() - t1 : null };
  };
  while (true) {
    const el = (Date.now() - start) / 1000;
    if (Date.now() - lastSample >= 10000) {
      lastSample = Date.now();
      const [a, b] = await Promise.all([vstate(A), vstate(B)]);
      const now = Date.now(), rp = roomPos(newest(a, b), now);
      const s = { el: Math.round(el), room: rp && +rp.toFixed(2), A: { t: +a.t.toFixed(2), drift: rp == null ? null : +(a.t - rp).toFixed(3), ahead: +a.ahead.toFixed(1), h: a.h, badge: a.badge, stalls: a.waits, paused: a.paused, conn: a.conn, warn: a.warn, native: a.native },
        B: { t: +b.t.toFixed(2), drift: rp == null ? null : +(b.t - rp).toFixed(3), ahead: +b.ahead.toFixed(1), h: b.h, badge: b.badge, stalls: b.waits, paused: b.paused, conn: b.conn, warn: b.warn, native: b.native }, AB: +(a.t - b.t).toFixed(3), proc: procStats() };
      if (late) { const c = await vstate(late); s.C = { t: +c.t.toFixed(2), drift: rp == null ? null : +(c.t - rp).toFixed(3) }; }
      samples.push(s); log(tag, JSON.stringify(s));
      if (a.ended && b.ended) break;
      if (a.t >= limit - 1 && opts.limitS) break;
      if (step++ % 6 === 0) { await shot(A, `${tag}-t${Math.round(a.t)}`); await shot(B, `${tag}-t${Math.round(a.t)}`); }
    }
    const a = await A.page.evaluate(() => document.getElementById('hlsVideo').currentTime);
    if (!opts.short) {
      if (a > 30 && !done.has('pauseA')) await doEvent('pauseA', async () => {
        const pause = await tapEffect(A, B, 'pause', () => document.getElementById('hlsVideo').paused); await sleep(2000);
        const play = await tapEffect(B, A, 'play', () => !document.getElementById('hlsVideo').paused); await sleep(2000);
        const pauseB = await tapEffect(B, A, 'pause', () => document.getElementById('hlsVideo').paused); await sleep(2000);
        const playA = await tapEffect(A, B, 'play', () => !document.getElementById('hlsVideo').paused);
        return { A_pause_to_B_ms: pause, B_play_to_A_ms: play, B_pause_to_A_ms: pauseB, A_play_to_B_ms: playA };
      });
      if (a > 60 && !done.has('seek+10')) await doEvent('seek+10', () => A.page.evaluate(() => document.getElementById('hlsVideo').currentTime).then((t) => seekTo(A, B, t + 10)));
      if (a > 90 && !done.has('seek-10')) await doEvent('seek-10', () => B.page.evaluate(() => document.getElementById('hlsVideo').currentTime).then((t) => seekTo(B, A, t - 10)));
      if (a > 120 && !done.has('rejoinA')) await doEvent('rejoinA', async () => {
        // Phone locked / app switched for 30 s: hidden + offline, then a reload.
        await A.page.evaluate(() => { Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true }); document.dispatchEvent(new Event('visibilitychange')); });
        await shape(A.page, A.prof, true); await sleep(30000); await shape(A.page, A.prof, false);
        const t1 = Date.now(); await A.page.reload({ waitUntil: 'commit' });
        const conn = await until(() => A.page.evaluate(() => document.getElementById('connStatus')?.textContent === 'Connected'), 60000);
        const connMs = conn ? Date.now() - t1 : null;
        const sync = await until(async () => { const s = await vstate(A); const rp = roomPos(s.room, s.now); return !s.paused && rp != null && Math.abs(s.t - rp) < 1; }, 60000, 200);
        const v = await vstate(A);
        return { reconnect_ms: connMs, inSync_ms: sync ? Date.now() - t1 : null, autoplayed: !v.paused, note: v.paused ? 'resumed paused (autoplay/sync?)' : '' };
      });
      if (a > dur * 0.5 - 5 && a < dur * 0.6 && !done.has('jump50')) await doEvent('jump50', () => seekTo(A, B, dur * 0.5 + 1));
      if (a > dur * 0.6 && !done.has('late60')) await doEvent('late60', async () => {
        late = await person('B', 'LateC', PROFILES.far4g);
        const t1 = Date.now(); const j = await joinRoom(late, code);
        const s = await until(async () => { const v = await vstate(late); const rp = roomPos(v.room, v.now); return !v.paused && v.readyState !== 0 && rp != null && Math.abs(v.t - rp) < 1; }, 60000, 200);
        const v = await vstate(late);
        await shot(late, `${tag}-late`);
        return { join_ms: j, inSync_ms: s ? Date.now() - t1 : null, paused: v.paused, t: v.t };
      });
      if (a > dur * 0.62 && !done.has('jump90')) await doEvent('jump90', () => seekTo(B, A, dur * 0.9));
    }
    if (opts.blip && a > 40 && !done.has('blip')) await doEvent('blip', async () => {
      await shape(A.page, A.prof, true); const t1 = Date.now(); await sleep(20000); await shape(A.page, A.prof, false);
      const back = await until(() => A.page.evaluate(() => document.getElementById('connStatus')?.textContent === 'Connected'), 60000);
      const sync = await until(async () => { const s = await vstate(A); const rp = roomPos(s.room, s.now); return !s.paused && rp != null && Math.abs(s.t - rp) < 1; }, 90000, 200);
      return { reconnect_after_online_ms: back ? Date.now() - t1 - 20000 : null, inSync_after_online_ms: sync ? Date.now() - t1 - 20000 : null,
        chatBuffering: await B.page.evaluate(() => window.__rx.filter((m) => m.type === 'chat' && /Buffering/.test(m.text)).length) };
    });
    if (el > (opts.limitS ? opts.limitS * 2 + 60 : dur * 1.6 + 120)) { r.timeout = true; break; }
    await sleep(500);
  }
  await shot(A, `${tag}-end`); await shot(B, `${tag}-end`);
  r.events = events;
  const dr = (k) => samples.filter((s) => s.room != null && !s[k].paused).map((s) => Math.abs(s[k].drift));
  r.drift = { A: stats(dr('A')), B: stats(dr('B')), AB: stats(samples.map((s) => Math.abs(s.AB))) };
  r.stalls = { A: samples.at(-1)?.A.stalls, B: samples.at(-1)?.B.stalls };
  r.ahead = { A: stats(samples.map((s) => s.A.ahead)), B: stats(samples.map((s) => s.B.ahead)) };
  r.renditions = { A: [...new Set(samples.map((s) => s.A.h))], B: [...new Set(samples.map((s) => s.B.h))] };
  const ps = samples.map((s) => s.proc).filter(Boolean);
  r.mac = { nodeCpu: stats(ps.map((p) => p.nodeCpu)), ffCpu: stats(ps.map((p) => p.ffCpu)), nodeRssMb: stats(ps.map((p) => p.nodeRssMb)), ffmpeg: stats(ps.map((p) => p.ffmpeg)), runtimeMb: stats(ps.map((p) => p.runtimeMb)) };
  r.samples = samples;
  if (opts.watchWipe) {
    // Movie ended: the server wipes ~3 min after the end.
    const t1 = Date.now();
    const gone = await until(async () => { const s = procStats(); return s && s.runtimeMb === 0 && s.ffmpeg === 0 ? s : null; }, 300000, 2000);
    r.wipeAfterEnd = { ms: gone ? Date.now() - t1 : null, phoneA: await A.page.evaluate(() => ({ status: document.getElementById('movieStatus').textContent, hasMedia: !!document.getElementById('hlsVideo').src })), lastChat: await A.page.evaluate(() => window.__rx.filter((m) => m.type === 'media').map((m) => m.kind).join(',')) };
    await shot(A, `${tag}-afterwipe`); await shot(B, `${tag}-afterwipe`);
  }
  // Bug 5 capture (task 025): what each phone sent (control/chat), errors received, socket closes.
  const t0c = start;
  r.capture = {};
  for (const p of [A, B]) r.capture[p.name] = await p.page.evaluate((t0) => ({
    controls: window.__tx.filter((m) => m.type === 'control').map((m) => `${((m.__at - t0) / 1000).toFixed(1)}s ${m.action}@${(+m.t).toFixed(1)}`),
    chats: window.__tx.filter((m) => m.type === 'chat').map((m) => `${((m.__at - t0) / 1000).toFixed(1)}s ${m.text}`),
    statesIn: window.__rx.filter((m) => m.type === 'state').map((m) => `${((m.__at - t0) / 1000).toFixed(1)}s ${m.playing ? 'play' : 'pause'}@${(+m.t).toFixed(1)}`),
    errors: window.__rx.filter((m) => m.type === 'error').map((m) => m.message),
    ws: window.__wsLog }), t0c);
  log(tag, 'capture', JSON.stringify(r.capture));
  // End the session so the server deletes the room (an emptied room with media crashes it 5 min later, bug 1).
  await endSession(H);
  for (const p of [H, A, B, late]) if (p) await p.ctx.close();
  return r;
}

async function scenarioUpload() {
  const code = await newRoom();
  const H = await person('host', 'Host'); const A = await person('A', 'PhoneA', PROFILES.far4g); const B = await person('B', 'PhoneB', PROFILES.wifi);
  for (const p of [H, A, B]) await joinRoom(p, code);
  const r = {}; const file = path.join(OUT, 'movies', process.env.UPLOAD || MOVIE); const size = fs.statSync(file).size;
  await openSection(A, 'video');
  const t0 = Date.now();
  await A.page.setInputFiles('#uploadInput', file);
  const first = {};
  const prog = [];
  const watch = setInterval(async () => { try { prog.push({ s: (Date.now() - t0) / 1000, txt: await A.page.evaluate(() => document.getElementById('upText').textContent) }); } catch {} }, 5000);
  await Promise.all([H, B].map(async (p) => { const ok = await until(() => p.page.evaluate(() => document.getElementById('hlsVideo').readyState >= 2), 240000, 200); first[p.name] = ok ? Date.now() - t0 : null; }));
  r.firstFrameReady_ms = first;
  await shot(A, 'upload-1'); await shot(B, 'upload-1');
  await B.page.evaluate(() => document.getElementById('hlsVideo').play()); await sleep(5000);
  // B seeks far past what has been uploaded.
  const t1 = Date.now(); await B.page.evaluate(() => { const v = document.getElementById('hlsVideo'); v.currentTime = v.duration * 0.8; });
  await sleep(15000);
  r.seekPastUpload = { afterS: 15, B: await vstate(B), warn: await B.page.evaluate(() => document.getElementById('movieWarn').textContent + ' | ' + document.getElementById('movieStatus').textContent), chats: await B.page.evaluate(() => window.__rx.filter((m) => m.type === 'chat').map((m) => m.text).slice(-5)) };
  await shot(B, 'upload-seekpast'); await shot(A, 'upload-seekpast');
  const cap = +(process.env.UPLOAD_CAP_S || 600) * 1000;
  const done = await until(() => A.page.evaluate(() => /100%/.test(document.getElementById('upText').textContent) || document.getElementById('upBox').classList.contains('hidden')), cap, 1000);
  clearInterval(watch);
  r.upload = { bytes: size, done: !!done, secs: (Date.now() - t0) / 1000, mbps: done ? +(size * 8 / 1e6 / ((Date.now() - t0) / 1000)).toFixed(2) : null, progress: prog.filter((_, i) => i % 6 === 0) };
  r.mac = procStats();
  // End session -> wipe.
  await H.page.click('#moreBtn'); await H.page.click('#endBtn'); await H.page.click('#endBtn');
  await sleep(3000); r.afterEnd = procStats();
  for (const p of [H, A, B]) await p.ctx.close();
  return r;
}

async function rtcStats(p) {
  return p.page.evaluate(async () => {
    const out = {};
    for (const pc of window.__pcs.filter((x) => x.connectionState === 'connected')) {
      (await pc.getStats()).forEach((s) => {
        if (s.type === 'inbound-rtp') out[s.kind] = { bytes: s.bytesReceived, lost: s.packetsLost, jitter: s.jitter, fps: s.framesPerSecond, h: s.frameHeight, jbd: s.jitterBufferEmittedCount ? s.jitterBufferDelay / s.jitterBufferEmittedCount : null, frames: s.framesDecoded, freeze: s.freezeCount };
        if (s.type === 'candidate-pair' && s.nominated && s.state === 'succeeded') out.rtt = s.currentRoundTripTime;
      });
    }
    return out;
  });
}
async function scenarioTab() {
  const code = await newRoom();
  const H = await person('host', 'Host'); const A = await person('A', 'PhoneA', PROFILES.far4g); const B = await person('B', 'PhoneB', PROFILES.wifi);
  for (const p of [H, A, B]) await joinRoom(p, code);
  const r = {};
  await openSection(H, 'link');
  const t0 = Date.now(); await H.page.click('#tabShareBtn');
  const ff = {};
  await Promise.all([A, B].map(async (p) => { const ok = await until(() => p.page.evaluate(() => { const v = document.getElementById('tabVideo'); return v.srcObject && v.videoWidth > 0 && v.currentTime > 0; }), 60000, 50); ff[p.name] = ok ? Date.now() - t0 : null; }));
  r.firstFrame_ms = ff; log('tab firstFrame', JSON.stringify(ff));
  for (const p of [H, A, B]) log(p.name, 'ws', JSON.stringify(await p.page.evaluate(() => window.__wsLog)), await p.page.evaluate(() => document.getElementById('tabStatus').textContent + ' | ' + document.getElementById('connStatus').textContent + ' | errors: ' + window.__rx.filter((m) => m.type === 'error').map((m) => m.message).join(';')));
  for (const p of [A, B]) await p.page.click('.playerbox:has(#tabVideo)'); // tap for sound
  await sleep(3000);
  r.sound = { A: await A.page.evaluate(() => { const v = document.getElementById('tabVideo'); return { muted: v.muted, audioTracks: v.srcObject ? v.srcObject.getAudioTracks().length : 'no stream', status: document.getElementById('tabStatus').textContent }; }) };
  // Control latency: phone taps -> host receives state (host would drive its tab via the extension).
  const lat = { play: [], pause: [], back: [], fwd: [] };
  for (let i = 0; i < 5; i++) for (const [btn, key] of [['#tabPlay', 'play'], ['#tabPlay', 'pause'], ['#tabBack', 'back'], ['#tabFwd', 'fwd']]) {
    const p = i % 2 ? B : A; const n0 = await H.page.evaluate(() => window.__rx.filter((m) => m.type === 'state').length);
    const t1 = Date.now(); await p.page.click(btn);
    const ok = await until(() => H.page.evaluate((n) => window.__rx.filter((m) => m.type === 'state').length > n, n0), 10000, 10);
    lat[key].push(ok ? Date.now() - t1 : NaN); await sleep(700);
  }
  r.tapToHost_ms = Object.fromEntries(Object.entries(lat).map(([k, v]) => [k, stats(v)]));
  const q = {};
  for (const quality of ['saver', 'auto']) {
    const has = await A.page.evaluate((v) => [...document.getElementById('tabQuality').options].some((o) => o.value === v), quality);
    if (!has) continue;
    await A.page.selectOption('#tabQuality', quality); await sleep(8000);
    const s1 = await rtcStats(A); await sleep(4000); const s2 = await rtcStats(A);
    q[quality] = { h: s2.video?.h, fps: s2.video?.fps, kbps: Math.round(((s2.video?.bytes || 0) - (s1.video?.bytes || 0)) * 8 / 4000) };
  }
  r.quality_A = q;
  r.qualityOptions = await A.page.evaluate(() => [...document.getElementById('tabQuality').options].map((o) => o.value));
  const series = []; const mins = +(process.env.TAB_MIN || 10);
  let prev = { A: await rtcStats(A), B: await rtcStats(B) };
  for (let i = 0; i < mins * 6; i++) {
    await sleep(10000);
    const cur = { A: await rtcStats(A), B: await rtcStats(B) };
    const row = { el: (i + 1) * 10, proc: procStats() };
    for (const k of ['A', 'B']) { const c = cur[k], p = prev[k]; row[k] = { rttMs: c.rtt != null ? Math.round(c.rtt * 1000) : null, jitterMs: c.video ? Math.round(c.video.jitter * 1000) : null, lost: c.video?.lost, fps: c.video?.fps, h: c.video?.h, jbdMs: c.video?.jbd != null ? Math.round(c.video.jbd * 1000) : null, kbps: Math.round(((c.video?.bytes || 0) - (p.video?.bytes || 0)) * 8 / 10000), audioKbps: Math.round(((c.audio?.bytes || 0) - (p.audio?.bytes || 0)) * 8 / 10000), freeze: c.video?.freeze }; }
    prev = cur; series.push(row); log('tab', JSON.stringify(row));
    if (i === 3) { await shot(A, 'tab'); await shot(B, 'tab'); await shot(H, 'tab'); }
  }
  r.series = series;
  const col = (k, f) => series.map((s) => s[k][f]).filter((x) => x != null);
  r.summary = Object.fromEntries(['A', 'B'].map((k) => [k, Object.fromEntries(['rttMs', 'jitterMs', 'fps', 'h', 'jbdMs', 'kbps', 'audioKbps'].map((f) => [f, stats(col(k, f))]).concat([['lost', series.at(-1)[k].lost], ['freeze', series.at(-1)[k].freeze]]))]));
  const ps = series.map((s) => s.proc).filter(Boolean);
  r.mac = { nodeCpu: stats(ps.map((p) => p.nodeCpu)), nodeRssMb: stats(ps.map((p) => p.nodeRssMb)), ffmpeg: stats(ps.map((p) => p.ffmpeg)) };
  await endSession(H);
  for (const p of [H, A, B]) await p.ctx.close();
  return r;
}

async function scenarioTabReconnect() {
  // Bug 4 check (task 025): every WebSocket drops at once (as with a tunnel reset); do viewers get frames again?
  const code = await newRoom();
  const H = await person('host', 'Host'); const A = await person('A', 'PhoneA', PROFILES.far4g); const B = await person('B', 'PhoneB', PROFILES.wifi);
  for (const p of [H, A, B]) await joinRoom(p, code);
  await openSection(H, 'link');
  await H.page.click('#tabShareBtn');
  const frame = (p) => p.page.evaluate(() => { const v = document.getElementById('tabVideo'); return !!(v.srcObject && v.videoWidth > 0 && v.srcObject.getVideoTracks().some((t) => t.readyState === 'live')); });
  const fresh = (p, t) => p.page.evaluate((t) => { const v = document.getElementById('tabVideo'); return !!(v.srcObject && v.videoWidth > 0 && window.__lastTrackAt > t); }, t);
  for (const p of [A, B]) await p.page.evaluate(() => { const P = window.RTCPeerConnection; window.RTCPeerConnection = function (...a) { const pc = new P(...a); pc.addEventListener('track', () => { window.__lastTrackAt = Date.now(); }); return pc; }; window.RTCPeerConnection.prototype = P.prototype; });
  const runs = [];
  const first = await until(() => Promise.all([A, B].map(frame)).then((x) => x.every(Boolean)), 60000);
  runs.push({ initialFrames: !!first });
  for (const order of [['H', 'A', 'B'], ['A', 'B', 'H'], ['B', 'H', 'A'], ['H', 'A', 'B', 'lossy']]) {
    const who = { H, A, B }; const t0 = Date.now();
    // lossy: both phones lose every rtc message for 6 s after the drop (signalling lost in a tunnel reset)
    if (order[3] === 'lossy') for (const p of [A, B]) await p.page.evaluate(() => { window.__dropRtcUntil = Date.now() + 6000; });
    for (const k of order.slice(0, 3)) await who[k].page.evaluate(() => window.__ws.close());
    const rec = {};
    await Promise.all([A, B].map(async (p) => { const ok = await until(() => fresh(p, t0), 60000, 100); rec[p.name] = ok ? Date.now() - t0 : null; }));
    const st = {}; for (const p of [A, B]) st[p.name] = await p.page.evaluate(() => document.getElementById('tabStatus').textContent);
    runs.push({ dropOrder: order.join(' '), frameAgain_ms: rec, status: st }); log('tab-reconnect', JSON.stringify(runs.at(-1)));
    await sleep(3000);
  }
  for (const p of [A, B]) await shot(p, 'tab-reconnect');
  await endSession(H);
  for (const p of [H, A, B]) await p.ctx.close();
  return { runs };
}

async function scenarioMisc(prof) {
  // join timing, countdown accuracy, chat/reaction round trips, YouTube, site, end session.
  const code = await newRoom();
  const H = await person('host', 'Host');
  const A = await person('A', 'PhoneA', prof?.A || PROFILES.far4g); const B = await person('B', 'PhoneB', prof?.B || PROFILES.wifi);
  const r = { join_ms: { host: await joinRoom(H, code), A: await joinRoom(A, code), B: await joinRoom(B, code) } };
  await shot(A, 'misc-joined'); await shot(B, 'misc-joined');
  // Rejoin after hidden+reload 30 s (nothing playing).
  await A.page.evaluate(() => { Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true }); document.dispatchEvent(new Event('visibilitychange')); });
  await shape(A.page, A.prof, true); await sleep(30000); await shape(A.page, A.prof, false);
  let t1 = Date.now(); await A.page.reload({ waitUntil: 'commit' });
  r.rejoinAfterReload_ms = (await until(() => A.page.evaluate(() => document.getElementById('connStatus')?.textContent === 'Connected'), 60000)) ? Date.now() - t1 : null;
  await sleep(3000);
  r.membersAfterRejoin = await H.page.evaluate(() => [...window.__rx].reverse().find((m) => m.type === 'presence')?.members.map((m) => m.name));
  // Countdown
  for (const p of [A, B]) await p.page.evaluate(() => { const n = document.getElementById('cdNum'); window.__go = null; new MutationObserver(() => { if (n.textContent === 'GO' && !window.__go) window.__go = Date.now(); }).observe(n, { childList: true, characterData: true, subtree: true }); });
  const cd = [];
  for (let i = 0; i < 5; i++) {
    for (const p of [A, B]) await p.page.evaluate(() => { window.__go = null; });
    await openSection(H, 'other').catch(() => {});
    await H.page.click('#cdBtn');
    await sleep(6000);
    const startAt = await A.page.evaluate(() => [...window.__rx].reverse().find((m) => m.type === 'countdown')?.startAt);
    const ga = await A.page.evaluate(() => window.__go), gb = await B.page.evaluate(() => window.__go);
    cd.push({ A_err_ms: ga - startAt, B_err_ms: gb - startAt, AB_ms: ga - gb });
  }
  r.countdown = { runs: cd, A: stats(cd.map((c) => Math.abs(c.A_err_ms))), B: stats(cd.map((c) => Math.abs(c.B_err_ms))), AB: stats(cd.map((c) => Math.abs(c.AB_ms))) };
  await shot(A, 'misc-countdown'); await shot(B, 'misc-countdown');
  // Chat & reactions A -> B
  const chat = [], react = [];
  for (let i = 0; i < 10; i++) {
    const text = 'ping ' + i + ' ' + Date.now();
    await A.page.evaluate((t) => { document.getElementById('chatInput').value = t; document.getElementById('chatForm').requestSubmit(); }, text);
    const sentAt = await A.page.evaluate((t) => window.__tx.find((m) => m.type === 'chat' && m.text === t)?.__at, text);
    const got = await until(() => B.page.evaluate((t) => window.__rx.find((m) => m.type === 'chat' && m.text === t)?.__at, text), 10000, 10);
    chat.push(got - sentAt);
    const n0 = await B.page.evaluate(() => window.__rx.filter((m) => m.type === 'react').length);
    await A.page.evaluate(() => document.querySelector('.reactions button').click());
    const rs = await A.page.evaluate(() => [...window.__tx].reverse().find((m) => m.type === 'react')?.__at);
    const rg = await until(() => B.page.evaluate((n) => { const x = window.__rx.filter((m) => m.type === 'react'); return x.length > n && x.at(-1).__at; }, n0), 10000, 10);
    react.push(rg - rs);
    await sleep(1200);
  }
  r.chat_ms = stats(chat); r.react_ms = stats(react);
  await shot(A, 'misc-chat'); await shot(B, 'misc-chat');
  // YouTube
  const ytOk = await fetch('https://www.youtube.com/iframe_api').then((x) => x.ok, () => false);
  r.youtube = { reachable: ytOk };
  if (ytOk) {
    await openSection(H, 'link');
    await H.page.fill('#siteUrl', 'https://www.youtube.com/watch?v=aqz-KE-bpKQ');
    const y0 = Date.now(); await H.page.click('#linkBtn');
    for (const p of [A, B]) r.youtube[p.name + '_iframe_ms'] = (await until(() => p.page.evaluate(() => !!document.querySelector('#ytBox iframe') && !document.getElementById('ytBox').classList.contains('hidden')), 30000)) ? Date.now() - y0 : null;
    await sleep(6000);
    await shot(A, 'misc-youtube'); await shot(B, 'misc-youtube');
    // Phone A plays via the YouTube API inside the iframe is cross-origin; drive the room via control instead.
    const n0 = await B.page.evaluate(() => window.__rx.filter((m) => m.type === 'state').length);
    await A.page.evaluate(() => window.__ws.send(JSON.stringify({ type: 'control', action: 'play', t: 0, rate: 1 })));
    await sleep(8000);
    r.youtube.B_gotState = await B.page.evaluate((n) => window.__rx.filter((m) => m.type === 'state').length > n, n0);
    await shot(A, 'misc-youtube-play'); await shot(B, 'misc-youtube-play');
  }
  // Watch Together on a site (phones have no extension).
  await openSection(H, 'link');
  const site = (await import('node:http')).createServer((q, res) => { res.setHeader('content-type', 'text/html'); res.end('<!doctype html><title>Field test movie</title><video src="/x.mp4" controls></video>'); }).listen(0);
  await new Promise((ok) => site.once('listening', ok));
  await H.page.fill('#siteUrl', `http://127.0.0.1:${site.address().port}/movie.html`);
  const s0 = Date.now(); await H.page.click('#linkBtn');
  r.site = {};
  for (const p of [A, B]) {
    r.site[p.name + '_shown_ms'] = (await until(() => p.page.evaluate(() => !document.getElementById('siteActive').classList.contains('hidden')), 20000)) ? Date.now() - s0 : null;
    r.site[p.name] = await p.page.evaluate(() => ({ activeText: document.getElementById('siteActive').innerText.replace(/\s+/g, ' ').slice(0, 300), extNoteVisible: !document.getElementById('siteExtNote').classList.contains('hidden'), extNote: document.getElementById('siteExtNote').innerText.replace(/\s+/g, ' ').slice(0, 300), openBtn: document.getElementById('siteOpenBtn').innerText, openHref: document.getElementById('siteOpenBtn').getAttribute('href') }));
    await shot(p, 'misc-site');
  }
  // End session from host -> both phones.
  await H.page.click('#moreBtn'); await H.page.click('#endBtn'); const e0 = Date.now(); await H.page.click('#endBtn');
  r.endSession_ms = {};
  for (const p of [A, B]) r.endSession_ms[p.name] = (await until(() => p.page.evaluate(() => /Session ended/.test(document.body.innerText)), 15000, 20)) ? Date.now() - e0 : null;
  await shot(A, 'misc-ended'); await shot(B, 'misc-ended');
  site.close();
  for (const p of [H, A, B]) await p.ctx.close();
  return r;
}


async function scenarioSeekFar() {
  // Bug check: seek to a point that is not buffered yet (slow link) -> does the room follow?
  const { H, A, B } = await setupMovie();
  await A.page.evaluate(() => document.getElementById('hlsVideo').play()); await sleep(8000);
  const runs = [];
  for (const frac of [0.9, 0.75, 0.6]) {
    const v0 = await vstate(B); const target = v0.dur * frac;
    const ahead = await B.page.evaluate((x) => { const r = document.getElementById('hlsVideo').buffered; for (let i = 0; i < r.length; i++) if (r.start(i) <= x && r.end(i) > x) return true; return false; }, target);
    const n0 = await B.page.evaluate(() => window.__tx.filter((m) => m.type === 'control').length);
    await B.page.evaluate((x) => { document.getElementById('hlsVideo').currentTime = x; }, target);
    await sleep(15000);
    const [a, b] = [await vstate(A), await vstate(B)];
    const sent = await B.page.evaluate((n) => window.__tx.filter((m) => m.type === 'control').slice(n).map((m) => m.action + '@' + m.t.toFixed(1)), n0);
    runs.push({ target: +target.toFixed(1), targetWasBuffered: ahead, after15s: { A: +a.t.toFixed(1), B: +b.t.toFixed(1) }, followed: Math.abs(a.t - target) < 20 && Math.abs(b.t - target) < 20, B_sent: sent });
    log('seekfar', JSON.stringify(runs.at(-1)));
  }
  await endSession(H);
  for (const p of [H, A, B]) await p.ctx.close();
  return { runs };
}

const want = process.argv.slice(2);
const save = () => fs.writeFileSync(path.join(OUT, `results-${want.join('_')}.json`), JSON.stringify(results, null, 1));
try {
  for (const s of want) {
    log('=== scenario', s);
    try {
      if (s === 'movie') results.movie = await scenarioMovie('movie', null, { watchWipe: true });
      else if (s === 'movie-bad') results.movieBad = await scenarioMovie('bad', PROFILES.bad, { short: true, blip: true, limitS: +(process.env.BAD_S || 180) });
      else if (s === 'misc') results.misc = await scenarioMisc();
      else if (s === 'misc-bad') results.miscBad = await scenarioMisc({ A: PROFILES.bad, B: PROFILES.bad });
      else if (s === 'upload') results.upload = await scenarioUpload();
      else if (s === 'tab') results.tab = await scenarioTab();
      else if (s === 'seekfar') results.seekfar = await scenarioSeekFar();
      else if (s === 'tab-reconnect') results.tabReconnect = await scenarioTabReconnect();
    } catch (e) { results[s + '_error'] = String(e.stack || e); log('ERROR', s, e.stack); }
    save();
  }
} finally { await browser.close(); }
log('done', path.join(OUT, `results-${want.join('_')}.json`));
