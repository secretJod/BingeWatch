#!/usr/bin/env node
// Share Tab browser test (task 021). Needs Playwright: PW_DIR=<dir with node_modules/playwright> node scripts/e2e-tab.mjs
// Part 1: host shares a fake tab (canvas + oscillator) -> viewer gets audio, unmutes, audio bytes grow,
//         audio keeps flowing after a quality change.
// Part 3: two members with the extension watch a site together (Sync mode, no screen sharing).
// Part 2: unpacked extension + a page whose <video> refuses play() without a user click -> viewer's Play starts it.
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const req = createRequire(path.join(process.env.PW_DIR || root, 'package.json'));
const { chromium } = req('playwright');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const failures = [];
const check = (ok, msg) => { console.log(ok ? 'PASS' : 'FAIL', msg); if (!ok) failures.push(msg); };
const freePort = () => new Promise((res) => { const s = net.createServer().listen(0, () => { const p = s.address().port; s.close(() => res(p)); }); });
async function until(fn, ms = 15000) { const end = Date.now() + ms; while (Date.now() < end) { const v = await fn(); if (v) return v; await sleep(250); } return null; }

const port = await freePort();
const base = `http://127.0.0.1:${port}`;
const server = spawn(process.execPath, ['server/index.js'], { cwd: root, env: { ...process.env, PORT: String(port) }, stdio: 'ignore' });
process.on('exit', () => server.kill());
await until(() => fetch(base + '/').then(() => true, () => false));

// Fake getDisplayMedia: moving canvas + 440 Hz tone.
const fakeCapture = () => {
  navigator.mediaDevices.getDisplayMedia = async () => {
    const c = Object.assign(document.createElement('canvas'), { width: 320, height: 180 });
    const g = c.getContext('2d'); let n = 0;
    setInterval(() => { g.fillStyle = `hsl(${n++ % 360},80%,50%)`; g.fillRect(0, 0, 320, 180); }, 33);
    const ac = new AudioContext(), osc = ac.createOscillator(), dst = ac.createMediaStreamDestination();
    osc.connect(dst); osc.start(); await ac.resume();
    return new MediaStream([...c.captureStream(30).getVideoTracks(), ...dst.stream.getAudioTracks()]);
  };
};
// Expose every RTCPeerConnection so the test can read getStats().
const trackPcs = () => {
  const P = window.RTCPeerConnection; window.__pcs = [];
  window.RTCPeerConnection = function (...a) { const pc = new P(...a); window.__pcs.push(pc); return pc; };
  window.RTCPeerConnection.prototype = P.prototype;
};
const audioBytes = () => Promise.all(window.__pcs.filter((p) => p.connectionState === 'connected').map((p) => p.getStats()))
  .then((all) => { let b = 0; all.forEach((s) => s.forEach((r) => { if (r.type === 'inbound-rtp' && r.kind === 'audio') b += r.bytesReceived; })); return b; });

async function join(ctx, url, name) {
  const page = await ctx.newPage();
  await page.addInitScript((n) => localStorage.setItem('bw_name', n), name);
  await page.goto(url);
  return page;
}

const args = ['--autoplay-policy=user-gesture-required', '--use-fake-ui-for-media-stream'];
const browser = await chromium.launch({ args });
try {
  const code = (await (await fetch(base + '/api/rooms', { method: 'POST' })).json()).room;
  const hostCtx = await browser.newContext(); await hostCtx.addInitScript(fakeCapture);
  const viewCtx = await browser.newContext(); await viewCtx.addInitScript(trackPcs);
  const host = await join(hostCtx, `${base}/r/${code}`, 'Host');
  const viewer = await join(viewCtx, `${base}/r/${code}`, 'Phone');
  await sleep(1000);
  await host.evaluate(() => { document.querySelector('.tab[data-section="link"]')?.click(); });
  await host.click('#tabShareBtn');
  const got = await until(() => viewer.evaluate(() => { const s = document.getElementById('tabVideo').srcObject; return s && s.getAudioTracks().length && s.getVideoTracks().length; }));
  check(!!got, 'viewer receives both a video and an audio track');
  check(!!await until(() => viewer.evaluate(() => !document.getElementById('tabSoundHint').classList.contains('hidden')), 3000), 'viewer sees "Tap for sound" while muted');
  await viewer.click('.playerbox:has(#tabVideo)');
  const st = await viewer.evaluate(() => { const v = document.getElementById('tabVideo'); return { muted: v.muted, paused: v.paused, hint: document.getElementById('tabSoundHint').classList.contains('hidden') }; });
  check(!st.muted && !st.paused, `tap unmutes and keeps playing (muted=${st.muted} paused=${st.paused})`);
  check(st.hint, 'sound hint hides after unmute');
  await until(() => viewer.evaluate(audioBytes)); const b1 = await viewer.evaluate(audioBytes); await sleep(2500); const b2 = await viewer.evaluate(audioBytes);
  check(b2 > b1 && b2 > 1000, `inbound audio bytes grow (${b1} -> ${b2})`);
  await viewer.selectOption('#tabQuality', 'saver'); await sleep(2000);
  const b3 = await viewer.evaluate(audioBytes); await sleep(2000); const b4 = await viewer.evaluate(audioBytes);
  check(b4 > b3, `audio still flows after quality change (${b3} -> ${b4})`);
  const tracks = await viewer.evaluate(() => document.getElementById('tabVideo').srcObject.getTracks().map((t) => t.kind + ':' + t.readyState + ':' + t.enabled));
  check(tracks.every((t) => t.endsWith('live:true')), 'viewer tracks live+enabled: ' + tracks.join(','));
} finally { await browser.close(); }

// ---------- Part 2: extension play path ----------
const testPage = `<!doctype html><title>movie</title><body style="margin:0">
<video id="v" style="width:100vw;height:100vh" src="/clip.webm" loop></video>
<script>
// Like strict sites: playback only sticks after a real click in this page. The content script runs in
// an isolated world, so the gate sits on the 'play' event (shared DOM), not on video.play().
const v = document.getElementById('v'); window.clicks = 0;
addEventListener('click', (e) => { if (e.isTrusted) window.clicks++; });
v.addEventListener('play', () => { if (!navigator.userActivation.hasBeenActive) v.pause(); });
// Many players toggle on a click on the picture (edge case for the extension's trusted click).
v.addEventListener('click', () => { if (v.paused) v.play(); else v.pause(); });
</script>`;
const clipDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-clip-'));
const site = http.createServer((q, r) => {
  if (q.url === '/clip.webm') { r.setHeader('content-type', 'video/webm'); return fs.createReadStream(path.join(clipDir, 'clip.webm')).pipe(r); }
  r.setHeader('content-type', 'text/html'); r.end(testPage);
});
const sitePort = await freePort(); site.listen(sitePort);
const { execFileSync } = await import('node:child_process');
execFileSync('ffmpeg', ['-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=15:duration=60',
  '-f', 'lavfi', '-i', 'sine=duration=60', '-c:v', 'libvpx', '-b:v', '200k', '-c:a', 'libopus', path.join(clipDir, 'clip.webm')]);

const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-prof-'));
const ext = path.join(root, 'extension');
const ctx = await chromium.launchPersistentContext(profile, { headless: false, args: [...args, '--headless=new',
  `--disable-extensions-except=${ext}`, `--load-extension=${ext}`] });
try {
  const code = (await (await fetch(base + '/api/rooms', { method: 'POST' })).json()).room;
  await ctx.addInitScript(fakeCapture);
  const movie = await ctx.newPage(); await movie.goto(`http://127.0.0.1:${sitePort}/`);
  const room = await join(ctx, `${base}/r/${code}`, 'Host');
  await sleep(1000);
  // The extension controls the last tab that played; pin the movie tab like the toolbar button does.
  let [sw] = ctx.serviceWorkers(); if (!sw) sw = await ctx.waitForEvent('serviceworker');
  const movieTabId = await sw.evaluate(async (u) => (await chrome.tabs.query({})).find((t) => t.url === u)?.id,
    `http://127.0.0.1:${sitePort}/`);
  // Script-level `let pinnedTab` is reachable from the worker's global scope.
  await sw.evaluate(async (id) => { await ready; pinnedTab = id; }, movieTabId);
  await room.evaluate(() => { document.querySelector('.tab[data-section="link"]')?.click(); });
  await room.click('#tabShareBtn');
  check(!!await until(() => room.evaluate(() => document.getElementById('tabExtNote').classList.contains('hidden'))), 'room page sees the extension');
  // Never page.evaluate() in the movie tab: Playwright evaluates with a user gesture, which would
  // unlock playback and hide the bug. Read the movie's state from what the extension reports instead.
  await room.evaluate(() => addEventListener('message', (e) => { if (e.data?.source === 'bw-ext' && e.data.kind !== 'hello') window.__moviePlaying = e.data.playing; }));
  const moviePlaying = () => room.evaluate(() => window.__moviePlaying);
  const viewer = await join(ctx, `${base}/r/${code}`, 'Phone');
  await sleep(4000);
  check(await moviePlaying() === false, 'movie reported paused before Play');
  if (process.env.DEBUG) movie.on('console', (m) => console.log('[movie]', m.text()));
  await viewer.click('#tabPlay');
  check(!!await until(moviePlaying, 10000), 'viewer Play starts a movie that refuses play() without a click');
  await sleep(1500);
  await viewer.click('#tabPlay');
  check(!!await until(async () => await moviePlaying() === false, 8000), 'viewer Pause pauses the movie');
  check(!!await until(() => movie.evaluate(() => window.clicks > 0), 1000), 'a trusted click reached the movie page');
} finally { await ctx.close(); site.close(); }

// ---------- Part 3: Watch Together on a Site (no screen sharing, every member has the extension) ----------
{
  const code = (await (await fetch(base + '/api/rooms', { method: 'POST' })).json()).room;
  const siteUrl = `http://127.0.0.1:${sitePort}/`;
  site.listen(sitePort);
  const members = [];
  for (const name of ['A', 'B']) {
    const c = await chromium.launchPersistentContext(fs.mkdtempSync(path.join(os.tmpdir(), 'bw-prof-')), { headless: false,
      args: [...args, '--headless=new', `--disable-extensions-except=${ext}`, `--load-extension=${ext}`] });
    const room = await join(c, `${base}/r/${code}`, name);
    await room.evaluate(() => addEventListener('message', (e) => { if (e.data?.source === 'bw-ext' && e.data.kind !== 'hello') window.__moviePlaying = e.data.playing; window.__t = e.data.t; }));
    members.push({ c, room, playing: () => room.evaluate(() => window.__moviePlaying), t: () => room.evaluate(() => window.__t) });
  }
  const [A, B] = members;
  try {
    await sleep(1000);
    await A.room.evaluate(() => { document.querySelector('.tab[data-section="link"]')?.click(); });
    await A.room.fill('#siteUrl', siteUrl);
    await A.room.click('#linkBtn');
    check(!!await until(() => B.room.evaluate(() => !document.getElementById('siteActive').classList.contains('hidden'))), 'B sees the site and an Open button');
    check(await B.room.evaluate(() => document.getElementById('siteExtNote').classList.contains('hidden')), 'B with the extension gets no install note');
    for (const m of members) {
      const [movie] = await Promise.all([m.c.waitForEvent('page'), m.room.click('#siteOpenBtn')]);
      m.movie = movie; await movie.waitForLoadState();
      let [sw] = m.c.serviceWorkers(); if (!sw) sw = await m.c.waitForEvent('serviceworker');
      const id = await sw.evaluate(async (u) => (await chrome.tabs.query({})).find((t) => t.url === u)?.id, siteUrl);
      await sw.evaluate(async (tab) => { await ready; pinnedTab = tab; }, id);
    }
    await sleep(2500);
    // A presses play on the site itself (a real click on the picture).
    await A.movie.bringToFront(); await A.movie.click('#v');
    check(!!await until(A.playing, 5000), 'A movie plays after A clicks it');
    check(!!await until(B.playing, 10000), "A's play on the site starts B's movie (no screen sharing)");
    await A.movie.click('#v');
    check(!!await until(async () => await B.playing() === false, 8000), "A's pause pauses B's movie");
    const [ta, tb] = [await A.t(), await B.t()];
    check(Math.abs(ta - tb) < 1.6, `positions stay within 1.5 s (A ${ta?.toFixed(2)} B ${tb?.toFixed(2)})`);
    const plain = await chromium.launch(); // a member without the extension is told to install it
    const p = await join(await plain.newContext(), `${base}/r/${code}`, 'C');
    check(!!await until(() => p.evaluate(() => !document.getElementById('siteExtNote').classList.contains('hidden')), 6000), 'member without the extension sees the install note');
    await plain.close();
  } finally { for (const m of members) await m.c.close(); site.close(); }
}

console.log(failures.length ? `\n${failures.length} FAILED` : '\nALL PASS');
process.exit(failures.length ? 1 : 0);
