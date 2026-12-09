#!/usr/bin/env node
// Repro (task 024): the last member leaves a room that has media -> server crashes when the
// empty-room grace timer (5 min) fires: deleteRoom(undefined). Usage: node scripts/field/repro-crash.mjs [port]
import { spawn } from 'node:child_process';
const port = process.argv[2] || 8099, base = `http://127.0.0.1:${port}`;
const srv = spawn(process.execPath, ['server/index.js'], { env: { ...process.env, PORT: port }, stdio: ['ignore', 'inherit', 'inherit'] });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
await sleep(1500);
const { room } = await (await fetch(base + '/api/rooms', { method: 'POST' })).json();
const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
await new Promise((r) => ws.onopen = r);
ws.send(JSON.stringify({ type: 'join', room, name: 'X' })); await sleep(300);
ws.send(JSON.stringify({ type: 'media', kind: 'youtube', id: 'aqz-KE-bpKQ', name: 'yt', duration: 0 })); await sleep(300);
ws.close(); const t0 = Date.now();
console.log('left room with media at', new Date().toISOString());
const code = await new Promise((r) => { srv.on('exit', (c) => r(c)); setTimeout(() => r('alive'), Number(process.env.REPRO_WAIT_MS) || 6 * 60 * 1000); });
console.log(code === 'alive' ? 'server still alive after the wait (no crash)' : `server EXITED code=${code} after ${Math.round((Date.now() - t0) / 1000)} s`);
srv.kill();
