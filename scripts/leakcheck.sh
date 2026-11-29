#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
exec node - "${1:-}" <<'JS'
const fs = require('node:fs');
const { execFileSync } = require('node:child_process');

function fail(message) {
  console.error(message);
  process.exit(1);
}

if (fs.existsSync('.runtime') && fs.readdirSync('.runtime').length) {
  fail('.runtime still contains entries.');
}
const processes = execFileSync('ps', ['-ax', '-o', 'command='], { encoding: 'utf8' });
if (processes.split('\n').some((line) =>
  /(?:^|\/)ffmpeg\s/.test(line.trim()) && line.includes(process.cwd() + '/.runtime/'))) {
  fail('A BingeWatch ffmpeg worker is still running.');
}
const metrics = '.agents/logs/metrics.jsonl';
if (!fs.existsSync(metrics)) fail('Start the server with BW_METRICS=1 before collecting a baseline.');
const rows = fs.readFileSync(metrics, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
const latest = rows.at(-1);
if (Date.now() - latest.ts > 15_000) fail('The last metrics sample is stale.');
if (latest.rooms || latest.members || latest.workers || latest.cacheBytes) {
  fail('Wait for a metrics sample with no active rooms, workers or cache.');
}
if (!process.argv[2]) {
  console.log(latest.rss);
  process.exit(0);
}
const baseline = Number(process.argv[2]);
if (!Number.isSafeInteger(baseline) || baseline <= 0) fail('Usage: leakcheck.sh [baseline-rss-bytes]');
const tolerance = Math.max(32 * 1024 ** 2, baseline * 0.25);
if (latest.rss > baseline + tolerance) fail(`RSS is ${latest.rss} bytes versus baseline ${baseline}.`);
console.log('Runtime, workers, and server RSS checks passed.');
JS
