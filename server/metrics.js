const fs = require('node:fs');
const path = require('node:path');

function startMetrics(rooms, stats) {
  if (process.env.BW_METRICS !== '1') return { segment() {}, stop() {} };
  const file = path.resolve(__dirname, '../.agents/logs/metrics.jsonl');
  fs.mkdirSync(path.dirname(file), { recursive: true }); // fresh clones and CI have no .agents/
  let hits = 0;
  let requests = 0;
  let latency = [];
  let writeFailed = false;
  const timer = setInterval(() => {
    latency.sort((a, b) => a - b);
    const percentile = (p) => latency[Math.ceil(latency.length * p) - 1] ?? null;
    const { rss, heapUsed } = process.memoryUsage();
    const active = [...rooms.values()];
    const details = active.map(stats);
    const row = {
      ts: Date.now(),
      rooms: active.length,
      members: active.reduce((n, room) => n + room.members.size, 0),
      workers: details.reduce((n, room) => n + room.workers, 0),
      runtimeDiskBytes: details.map((room) => room.bytes),
      rss, heapUsed,
      cacheBytes: active.reduce((n, room) => n + (room.shared?.cacheBytes ?? 0), 0),
      segmentLatencyP50: percentile(0.5),
      segmentLatencyP95: percentile(0.95),
      segmentCacheHitRatio: requests ? hits / requests : null,
      viewers: details.map((room) => room.viewers)
    };
    hits = requests = 0;
    latency = [];
    try {
      fs.appendFileSync(file, JSON.stringify(row) + '\n', { mode: 0o600 });
      writeFailed = false;
    } catch {
      if (!writeFailed) console.error('Could not write BingeWatch metrics');
      writeFailed = true;
    }
  }, 5000);
  timer.unref();
  return {
    segment(hit, ms) {
      requests++;
      if (hit) hits++;
      if (latency.length < 4096) latency.push(ms);
    },
    stop() { clearInterval(timer); }
  };
}

module.exports = { startMetrics };
