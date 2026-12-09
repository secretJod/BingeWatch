// Task 025: freeze the server (SIGSTOP) for 35 s; the client must notice the dead socket, retry with
// a connect timeout and reconnect when the server resumes. Usage: PW_DIR=<playwright dir> node scripts/field/freeze.mjs
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
const req = createRequire(process.env.PW_DIR + '/package.json');
const { chromium } = req('playwright');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const port = 8093, BASE = 'http://127.0.0.1:' + port;
const srv = spawn(process.execPath, ['server/index.js'], { env: { ...process.env, PORT: port }, stdio: 'ignore' });
await sleep(1200);
const b = await chromium.launch();
const room = (await (await fetch(BASE + '/api/rooms', { method: 'POST' })).json()).room;
const p = await (await b.newContext()).newPage();
await p.addInitScript(() => { localStorage.setItem('bw_name', 'X'); window.__log = []; const W = window.WebSocket; window.WebSocket = function (...a) { const ws = new W(...a); const t = Date.now(); window.__log.push(['new', t]); ws.addEventListener('open', () => window.__log.push(['open', Date.now()])); ws.addEventListener('close', (e) => window.__log.push(['close', Date.now(), e.code])); return ws; }; window.WebSocket.prototype = W.prototype; Object.assign(window.WebSocket, W); });
p.on('pageerror', (e) => console.log('pageerror', e.message)); await p.goto(`${BASE}/r/${room}`); await sleep(3000); console.log('status', await p.textContent('#connStatus'), await p.evaluate(() => JSON.stringify(window.__log))); await p.waitForFunction(() => document.getElementById('connStatus').textContent === 'Connected');
const t0 = Date.now(); srv.kill('SIGSTOP'); await sleep(300); console.log('server frozen', (await import('node:child_process')).execSync('ps -o stat= -p ' + srv.pid).toString().trim());
const seen = [];
for (let i = 0; i < 100; i++) { const s = await p.textContent('#connStatus'); if (seen.at(-1)?.[1] !== s) { seen.push([((Date.now() - t0) / 1000).toFixed(1), s]); } if (i === 70) { srv.kill('SIGCONT'); seen.push([((Date.now() - t0) / 1000).toFixed(1), '<server resumed>']); } await sleep(500); }
console.log(JSON.stringify(seen));
console.log(JSON.stringify((await p.evaluate(() => window.__log)).map(([e, t, c]) => [e, ((t - t0) / 1000).toFixed(1), c].filter((x) => x !== undefined))));
await b.close(); srv.kill();
