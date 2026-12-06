const fs = require('node:fs');
const path = require('node:path');
const { spawn, execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { randomUUID } = require('node:crypto');
const { installUploads } = require('./upload');
const { startMetrics } = require('./metrics');

const exec = promisify(execFile);
const runtime = path.resolve(__dirname, '../.runtime');
const segmentSeconds = 4;
const windowAhead = 600;
const batchSegments = 12;
const inputOptions = ['-protocol_whitelist', 'file', '-format_whitelist',
  'mov,mp4,m4a,3gp,3g2,mj2,matroska,webm,avi,mpegts,mpeg,mpegvideo,asf,flv,ogg'];
const maxWorkers = 3;
const diskCap = 2 * 1024 ** 3; // transcoded segments (sliding window)
const sourceCap = 8 * 1024 ** 3; // uploaded movie: ~2 h at high quality
const freeSpareBytes = 3 * 1024 ** 3; // never fill the Mac's disk
const workerFileCap = 8 * 1024 ** 2;
// Three rungs instead of five: ~40% less encoding heat and disk, still adaptive for slow links.
const qualities = [
  { height: 240, bitrate: 350, audioBitrate: 64 },
  { height: 480, bitrate: 1200, audioBitrate: 96 },
  { height: 1080, bitrate: 5000, audioBitrate: 128 }
];

function httpError(status) {
  return Object.assign(new Error('Media request failed'), { status });
}

function diskBytes(dir) {
  if (!dir || !fs.existsSync(dir)) return 0;
  return fs.readdirSync(dir, { withFileTypes: true }).reduce((size, entry) => {
    const file = path.join(dir, entry.name);
    return size + (entry.isDirectory() ? diskBytes(file) : fs.lstatSync(file, { throwIfNoEntry: false })?.size ?? 0);
  }, 0);
}

function installMedia(app, { rooms, authenticate, publish, cleanupInterval = 10_000,
  windowBehind = 300, hardwareEncoding = process.platform === 'darwin' }) {
  const movies = path.resolve(__dirname, '..', process.env.BW_MOVIES_DIR || 'movies');
  const workers = new Set();
  const metrics = startMetrics(rooms, (room) => {
    const state = room.hls;
    const position = room.state.t + (room.state.playing ? (Date.now() - room.state.at) / 1000 * room.state.rate : 0);
    return {
      bytes: diskBytes(state?.dir),
      workers: [...workers].filter((worker) => worker.state === state && !worker.stopping).length,
      viewers: state ? [...state.viewers.values()].map(({ t, rendition, timeToFirstFrameMs, seekToPlayMs, stallCount }) => ({
        driftMs: Number.isFinite(t) ? Math.round((t - Math.min(position, room.media?.duration ?? position)) * 1000) : null,
        rendition: rendition ?? null,
        timeToFirstFrameMs: timeToFirstFrameMs ?? null,
        seekToPlayMs: seekToPlayMs ?? null,
        stallCount: stallCount ?? null
      })) : []
    };
  });

  function auth(req, res, next) {
    res.set('Cache-Control', 'no-store');
    const room = rooms.get(req.params.room);
    const token = req.query.k ?? req.get('X-Member-Token');
    const socket = authenticate(room, token);
    if (!socket) return res.sendStatus(403);
    req.room = room;
    req.memberSocket = socket;
    req.isRoomMember = () => rooms.get(room.code) === room && authenticate(room, token) === socket;
    next();
  }

  const asyncRoute = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

  function stateFor(room) {
    if (room.hls) return room.hls;
    const dir = path.join(runtime, room.code);
    fs.mkdirSync(runtime, { recursive: true, mode: 0o700 });
    if (!fs.lstatSync(runtime).isDirectory()) throw httpError(500);
    fs.mkdirSync(dir, { mode: 0o700 });
    room.hls = { room, dir, sourceBytes: 0, uploads: new Map(), viewers: new Map(), probes: new Set() };
    room.movieEnded = true;
    return room.hls;
  }

  function clean(state, evictBytes = 0) {
    const movie = state.movie;
    if (!movie) return;
    const positions = playbackPositions(state);
    const min = Math.min(...positions);
    const max = Math.max(...positions);
    const candidates = [];
    for (const rendition of movie.renditions) {
      for (const [number, segment] of rendition.segments) {
        if (rendition.waiters.has(number)) continue;
        const time = number * segmentSeconds;
        if (time + segmentSeconds <= min - windowBehind || time > max + windowAhead) {
          removeSegment(rendition, number, segment);
        } else {
          candidates.push({ rendition, number, segment });
        }
      }
    }
    if (evictBytes <= 0) return;
    candidates.sort((a, b) => b.number - a.number || b.rendition.height - a.rendition.height);
    for (const { rendition, number, segment } of candidates) {
      removeSegment(rendition, number, segment);
      evictBytes -= segment.size;
      if (evictBytes <= 0) break;
    }
  }

  function removeSegment(rendition, number, segment) {
    fs.rmSync(segment.file, { force: true });
    rendition.segments.delete(number);
    rendition.movie.state.segmentBytes -= segment.size;
  }

  function remainingBytes(state) {
    const reserved = [...workers].reduce((bytes, worker) =>
      bytes + (worker.state === state && !worker.removed ? worker.reserved : 0), 0);
    return diskCap - (state.segmentBytes ?? 0) - reserved;
  }

  function fit(state, extra) {
    if (extra > remainingBytes(state)) clean(state, extra - remainingBytes(state));
    return extra <= remainingBytes(state);
  }

  function stop(worker) {
    if (worker.stopping) return;
    worker.stopping = true;
    worker.child.kill('SIGKILL');
  }

  function removeMovie(state) {
    if (!state.movie) return;
    for (const rendition of state.movie.renditions) {
      if (rendition.worker) stop(rendition.worker);
    }
    fs.rmSync(state.movie.dir, { recursive: true, force: true });
    for (const worker of workers) {
      if (worker.rendition.movie === state.movie) worker.removed = true;
    }
    state.movie = null;
    state.segmentBytes = 0;
    state.viewers.clear();
  }

  function cancelSelection(state) {
    state.selection = null;
    for (const probe of state.probes) probe.kill('SIGKILL');
  }

  function deactivate(room) {
    if (!room.hls) return;
    deactivateState(room.hls);
  }

  function clear(room) {
    const state = room.hls;
    if (!state) return;
    delete room.hls;
    state.closed = true;
    deactivateState(state);
    fs.rmSync(state.dir, { recursive: true, force: true });
  }

  function deactivateState(state) {
    cancelSelection(state);
    removeMovie(state);
  }

  async function activate(req, source, name, upload) {
    const state = stateFor(req.room);
    cancelSelection(state);
    const selection = {};
    state.selection = selection;
    const probe = exec('ffprobe', ['-v', 'error', ...inputOptions, '-show_entries',
      'format=duration:stream=codec_type,width,height,sample_aspect_ratio:stream_disposition=attached_pic:stream_side_data=rotation',
      '-of', 'json', source], { timeout: 20_000, maxBuffer: 1024 * 1024 });
    state.probes.add(probe.child);
    let data;
    try {
      data = JSON.parse((await probe).stdout);
    } catch (error) {
      if (state.selection !== selection) throw httpError(409);
      throw httpError(error.code === 'ENOENT' ? 503 : 422);
    } finally {
      state.probes.delete(probe.child);
    }
    if (state.selection !== selection || !req.isRoomMember()) throw httpError(409);
    const duration = Number(data.format?.duration);
    const videoIndex = data.streams?.findIndex((stream) =>
      stream.codec_type === 'video' && !stream.disposition?.attached_pic && stream.height >= 2 && stream.width >= 2);
    if (!Number.isFinite(duration) || duration <= 0 || duration > 24 * 3600 ||
        videoIndex === undefined || videoIndex < 0) throw httpError(422);
    const video = data.streams[videoIndex];
    const rotated = video.side_data_list?.some(({ rotation }) => Math.abs(rotation % 180) === 90);
    const sourceHeight = rotated ? video.width : video.height;
    const [sarWidth, sarHeight] = (video.sample_aspect_ratio ?? '').split(':').map(Number);
    const aspect = video.width / video.height * (sarWidth > 0 && sarHeight > 0 ? sarWidth / sarHeight : 1);
    const available = qualities.filter(({ height }) => height <= sourceHeight);
    if (!available.length) available.push({ ...qualities[0], height: 2 * Math.floor(sourceHeight / 2) });
    // A source between rungs (e.g. 720p) also gets a rung at its own height, so it never plays below its quality.
    const above = qualities.find(({ height }) => height > sourceHeight);
    const top = available[available.length - 1];
    if (above && top.height < sourceHeight - 60) {
      available.push({ height: 2 * Math.floor(sourceHeight / 2),
        bitrate: Math.round(above.bitrate * sourceHeight / above.height), audioBitrate: above.audioBitrate });
    }
    const id = randomUUID();
    const url = `/hls/${req.room.code}/${id}/master.m3u8`;
    const info = { kind: 'hls', id, name, duration, url };
    const movie = {
      state, source, videoIndex, info, dir: path.join(state.dir, id), upload,
      count: Math.ceil(duration / segmentSeconds), renditions: []
    };
    removeMovie(state);
    fs.mkdirSync(movie.dir, { mode: 0o700 });
    for (const quality of available) {
      const width = Math.max(2, 2 * Math.round(quality.height * (rotated ? 1 / aspect : aspect) / 2));
      const dir = path.join(movie.dir, String(quality.height));
      fs.mkdirSync(dir, { mode: 0o700 });
      movie.renditions.push({ ...quality, width, movie, dir, segments: new Map(), waiters: new Map() });
    }
    state.movie = movie;
    state.segmentBytes = 0;
    movie.priority = 0;
    pump(movie);
    publish(req.room, req.memberSocket, info);
    return info;
  }

  function listMovies() {
    try {
      return fs.readdirSync(movies, { withFileTypes: true }).filter((entry) =>
        entry.isFile() && entry.name.length <= 200 &&
        /\.(mp4|m4v|mov|mkv|avi|webm|ts|mts|m2ts|mpg|mpeg|wmv|flv|3gp|ogv|vob)$/i.test(entry.name))
        .map((entry) => entry.name).sort();
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      return [];
    }
  }

  const movieApi = '/api/rooms/:room/movies';
  app.get(movieApi, auth, (req, res) => res.json({ movies: listMovies() }));
  app.post(movieApi, auth, require('express').json({ limit: '4kb' }), asyncRoute(async (req, res) => {
    const name = req.body?.name;
    if (!listMovies().includes(name)) return res.sendStatus(404);
    const source = path.join(movies, name);
    const real = fs.realpathSync(source);
    if (path.dirname(real) !== fs.realpathSync(movies) || !fs.lstatSync(source).isFile()) return res.sendStatus(404);
    res.json({ media: await activate(req, real, name) });
  }));
  function fitSource(state, bytes) {
    if (state.sourceBytes + bytes > sourceCap) return false;
    try {
      fs.mkdirSync(runtime, { recursive: true, mode: 0o700 });
      const { bavail, bsize } = fs.statfsSync(runtime);
      return bytes + freeSpareBytes + diskCap <= bavail * bsize;
    } catch { return false; }
  }
  installUploads(app, { auth, stateFor, fit: fitSource,
    activate, asyncRoute, progress: (upload) => {
      for (const room of rooms.values()) {
        if (room.hls?.movie?.upload === upload) pump(room.hls.movie);
      }
    } });

  function collect(worker) {
    if (worker.removed) return;
    const { rendition, dir } = worker;
    while (worker.next < worker.end) {
      const number = worker.next;
      const input = path.join(dir, `${number}.ts`);
      const stat = fs.statSync(input, { throwIfNoEntry: false });
      if (!stat) break;
      if (rendition.segments.has(number)) {
        fs.rmSync(input);
      } else {
        const file = path.join(rendition.dir, `${number}.ts`);
        fs.renameSync(input, file);
        rendition.segments.set(number, { file, size: stat.size });
        worker.state.segmentBytes += stat.size;
      }
      worker.reserved -= workerFileCap;
      worker.next++;
    }
  }

  function playbackPositions(state) {
    const { t, playing, at, rate } = state.room.state;
    const current = Math.min(state.movie.info.duration,
      t + (playing ? Math.max(0, Date.now() - at) / 1000 * rate : 0));
    return [current, ...[...state.viewers.values()].map((viewer) => viewer.t).filter(Number.isFinite)];
  }

  // Segments before this number can be encoded from the bytes uploaded so far.
  function available(movie) {
    const upload = movie.upload;
    if (!upload || upload.contiguousBytes >= upload.size) return movie.count;
    const safeBytes = upload.contiguousBytes - 16 * 1024 ** 2;
    if (safeBytes <= 0) return 0;
    const seconds = safeBytes / upload.size * movie.info.duration * 0.85;
    return Math.max(0, Math.min(movie.count, Math.floor(seconds / segmentSeconds)));
  }

  function covers(worker, number) {
    return worker && !worker.stopping && number >= worker.next && number < worker.end;
  }

  function pump(movie) {
    if (movie.state.movie !== movie) return;
    const lowest = movie.renditions[0];
    const priority = movie.priority;
    if (priority !== undefined && !lowest.segments.has(priority)) {
      if (!covers(lowest.worker, priority) || priority > lowest.worker.next + 1) {
        if (lowest.worker) {
          if (!wanted(lowest, lowest.worker)) stop(lowest.worker);
        } else {
          if (workers.size >= maxWorkers) {
            const idle = [...workers].reverse().find((worker) => !worker.stopping &&
              !wanted(worker.rendition, worker) && worker.state.movie?.priority === undefined);
            if (idle) stop(idle);
          }
          if (workers.size < maxWorkers) launchBackground(lowest, priority, priority + batchSegments, true);
        }
      }
      return;
    }
    movie.priority = undefined;
    // A request that preempted a worker gets first use of the freed slot.
    // Otherwise the scheduler can refill it before the request's next poll.
    for (const room of rooms.values()) {
      const pending = room.hls?.movie?.renditions.some((rendition) =>
        (!rendition.worker || !wanted(rendition, rendition.worker)) &&
        [...rendition.waiters.keys()].some((number) => !rendition.segments.has(number)));
      if (pending) return;
    }
    const position = Math.max(...playbackPositions(movie.state));
    const start = Math.min(movie.count - 1, Math.floor(position / segmentSeconds));
    const end = Math.min(movie.count, Math.ceil((position + windowAhead) / segmentSeconds));
    const jobs = [];
    for (const rendition of movie.renditions) {
      if (rendition.worker || rendition.waiters.size) continue;
      let number = start;
      while (number < end && rendition.segments.has(number)) number++;
      if (number < end) jobs.push({ rendition, number });
    }
    jobs.sort((a, b) => a.number - b.number || a.rendition.height - b.rendition.height);
    for (const { rendition, number } of jobs) {
      if (workers.size >= maxWorkers) break;
      launchBackground(rendition, number, end, false);
    }
  }

  function launchBackground(rendition, number, end, urgent) {
    const { failedRange, movie } = rendition;
    if (failedRange && number >= failedRange.start && number < failedRange.end &&
        performance.now() - failedRange.time < 5000) return;
    if (urgent) fit(movie.state, 4 * workerFileCap);
    if (remainingBytes(movie.state) >= 4 * workerFileCap) launch(rendition, number, end);
  }

  function launch(rendition, number, limit) {
    const { movie, height, width, bitrate, audioBitrate } = rendition;
    const state = movie.state;
    // Each output file is OS-limited. Reserve a spare segment and both HLS playlist copies.
    const affordable = Math.floor(remainingBytes(state) / workerFileCap) - 3;
    const end = Math.min(movie.count, limit, number + batchSegments, number + affordable, available(movie));
    if (end <= number) return null;
    const reserved = (end - number + 3) * workerFileCap;
    const dir = path.join(rendition.dir, randomUUID());
    fs.mkdirSync(dir, { mode: 0o700 });
    const hardware = hardwareEncoding && !rendition.softwareFallback;
    const encoder = hardware ? 'h264_videotoolbox' : 'libx264';
    const start = number * segmentSeconds;
    const args = ['-nostdin', '-loglevel', 'error', '-ss', String(start), ...inputOptions, '-i', movie.source,
      '-t', String(Math.min(movie.info.duration - start, (end - number) * segmentSeconds)),
      '-map', `0:${movie.videoIndex}`, '-map', '0:a:0?', '-vf', `scale=${width}:${height},setsar=1,fps=30`,
      '-pix_fmt', 'yuv420p', '-c:v', encoder, '-profile:v', 'main', '-bf', '0', '-g', '120',
      '-force_key_frames', 'expr:gte(t,n_forced*4)', '-b:v', `${bitrate}k`, '-maxrate', `${bitrate}k`,
      '-bufsize', `${bitrate * 2}k`, '-c:a', 'aac', '-b:a', `${audioBitrate}k`, '-ac', '2'];
    if (!hardware) args.push('-preset', 'veryfast', '-sc_threshold', '0');
    args.push('-output_ts_offset', String(start), '-f', 'hls', '-hls_time', String(segmentSeconds),
      '-hls_list_size', '0', '-hls_flags', 'temp_file+independent_segments',
      '-start_number', String(number), '-hls_segment_filename', path.join(dir, '%d.ts'),
      path.join(dir, 'worker.m3u8'));
    // The shell only sets RLIMIT_FSIZE and execs ffmpeg. All paths remain separate arguments.
    const child = spawn('/bin/sh', ['-c', 'ulimit -f 8192 && exec ffmpeg "$@"', 'ffmpeg', ...args],
      { stdio: 'ignore' });
    const worker = { child, state, rendition, dir, reserved, end, next: number };
    rendition.worker = worker;
    workers.add(worker);
    child.on('error', () => {});
    child.once('close', (code) => {
      if (!worker.stopping) collect(worker);
      fs.rmSync(dir, { recursive: true, force: true });
      workers.delete(worker);
      if (rendition.worker === worker) rendition.worker = null;
      if (!worker.stopping && code !== 0 && hardware) rendition.softwareFallback = true;
      else if (!worker.stopping && worker.next < worker.end) {
        rendition.failedRange = { start: worker.next, end: worker.end, time: performance.now() };
      }
    });
    return worker;
  }

  function wanted(rendition, worker) {
    return [...rendition.waiters.keys()].some((number) => covers(worker, number));
  }

  async function segment(req, res, rendition, number) {
    const state = rendition.movie.state;
    const time = performance.now();
    let encodeStart = time;
    if (rendition.worker && !rendition.worker.stopping) collect(rendition.worker);
    const hit = rendition.segments.has(number);
    const socket = req.memberSocket;
    const viewer = state.viewers.get(socket) ?? {};
    viewer.rendition = rendition.height;
    state.viewers.set(socket, viewer);
    rendition.waiters.set(number, (rendition.waiters.get(number) ?? 0) + 1);
    try {
      while (!res.destroyed && req.isRoomMember() && state.movie === rendition.movie) {
        let worker = rendition.worker;
        if (worker && !worker.stopping) collect(worker);
        const entry = rendition.segments.get(number);
        if (entry) {
          // Reading before releasing the waiter prevents cleanup racing the response.
          const bytes = fs.readFileSync(entry.file);
          res.type('video/mp2t').set('Content-Length', String(bytes.length))
            .end(req.method === 'HEAD' ? undefined : bytes);
          if (req.method !== 'HEAD') metrics.segment(hit, performance.now() - time);
          return;
        }
        // The 20 s encode deadline starts once the upload has reached this segment.
        if (number >= available(rendition.movie)) encodeStart = performance.now();
        else if (performance.now() - encodeStart >= 20_000) return res.sendStatus(504);
        const failed = rendition.failedRange;
        if (failed && number >= failed.start && number < failed.end && failed.time >= time) {
          return res.sendStatus(502);
        }
        const movie = rendition.movie;
        if (movie.priority !== undefined && rendition !== movie.renditions[0]) {
          pump(movie);
          await new Promise((resolve) => setTimeout(resolve, 50));
          continue;
        }
        if (worker && !worker.stopping && !covers(worker, number) && !wanted(rendition, worker)) stop(worker);
        if (!worker && workers.size >= maxWorkers && ![...workers].some((item) => item.stopping)) {
          const idle = [...workers].find((item) => !item.stopping &&
            item.state.movie?.priority === undefined && !wanted(item.rendition, item));
          if (idle) stop(idle);
        }
        if (!worker && workers.size < maxWorkers) {
          if (!fit(state, 4 * workerFileCap)) throw httpError(507);
          launch(rendition, number, number + batchSegments);
        }
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      if (!res.destroyed) res.sendStatus(410);
    } finally {
      const waiting = rendition.waiters.get(number);
      if (waiting === 1) rendition.waiters.delete(number);
      else rendition.waiters.set(number, waiting - 1);
    }
  }

  function playlist(res, lines) {
    res.type('application/vnd.apple.mpegurl').send(lines.join('\n') + '\n');
  }

  const hls = '/hls/:room/:id';
  app.get(hls + '/master.m3u8', auth, (req, res) => {
    const movie = req.room.hls?.movie;
    if (movie?.info.id !== req.params.id) return res.sendStatus(404);
    const key = encodeURIComponent(req.query.k ?? req.get('X-Member-Token'));
    const lines = ['#EXTM3U', '#EXT-X-VERSION:3', '#EXT-X-INDEPENDENT-SEGMENTS'];
    for (const { height, width, bitrate, audioBitrate } of movie.renditions) {
      lines.push(`#EXT-X-STREAM-INF:BANDWIDTH=${Math.ceil((bitrate + audioBitrate) * 1.15) * 1000},RESOLUTION=${width}x${height}`,
        `${height}/index.m3u8?k=${key}`);
    }
    playlist(res, lines);
  });

  app.get(hls + '/:height/:file', auth, asyncRoute(async (req, res) => {
    const movie = req.room.hls?.movie;
    if (movie?.info.id !== req.params.id) return res.sendStatus(404);
    const rendition = movie.renditions.find(({ height }) => String(height) === req.params.height);
    if (!rendition) return res.sendStatus(404);
    if (req.params.file === 'index.m3u8') {
      const key = encodeURIComponent(req.query.k ?? req.get('X-Member-Token'));
      const lines = ['#EXTM3U', '#EXT-X-VERSION:3', '#EXT-X-TARGETDURATION:4',
        '#EXT-X-MEDIA-SEQUENCE:0', '#EXT-X-PLAYLIST-TYPE:VOD', '#EXT-X-INDEPENDENT-SEGMENTS'];
      for (let n = 0; n < movie.count; n++) {
        lines.push(`#EXTINF:${Math.min(segmentSeconds, movie.info.duration - n * segmentSeconds).toFixed(6)},`,
          `${n}.ts?k=${key}`);
      }
      return playlist(res, [...lines, '#EXT-X-ENDLIST']);
    }
    const match = /^(0|[1-9]\d*)\.ts$/.exec(req.params.file);
    if (!match || Number(match[1]) >= movie.count) return res.sendStatus(404);
    await segment(req, res, rendition, Number(match[1]));
  }));

  const scheduler = setInterval(() => {
    for (const worker of workers) {
      if (!worker.stopping) collect(worker);
    }
    const movies = [...rooms.values()].map((room) => room.hls?.movie).filter(Boolean);
    movies.sort((a, b) => Number(b.priority !== undefined) - Number(a.priority !== undefined));
    for (const movie of movies) pump(movie);
  }, 50);
  scheduler.unref();

  const cleanup = setInterval(() => {
    for (const room of rooms.values()) {
      if (room.hls) clean(room.hls);
    }
  }, cleanupInterval);
  cleanup.unref();

  return {
    clear, deactivate,

    seek(room, t) {
      const movie = room.hls?.movie;
      if (!movie) return;
      for (const viewer of movie.state.viewers.values()) delete viewer.t;
      movie.priority = Math.min(movie.count - 1, Math.floor(t / segmentSeconds));
      for (const rendition of movie.renditions.slice(1)) {
        const worker = rendition.worker;
        if (worker && (!covers(worker, movie.priority) || movie.priority > worker.next + 1) &&
            !wanted(rendition, worker)) stop(worker);
      }
      pump(movie);
    },
    position(room, socket, t, sample) {
      if (!room.hls?.movie) return;
      const viewers = room.hls.viewers;
      const viewer = viewers.get(socket) ?? {};
      viewer.t = t;
      for (const key of ['timeToFirstFrameMs', 'seekToPlayMs', 'stallCount']) {
        if (Number.isFinite(sample[key]) && sample[key] >= 0) viewer[key] = sample[key];
      }
      viewers.set(socket, viewer);
    },
    leave(room, socket) { room.hls?.viewers.delete(socket); },
    close() {
      clearInterval(cleanup);
      clearInterval(scheduler);
      metrics.stop();
      for (const room of rooms.values()) clear(room);
    }
  };
}

module.exports = { installMedia };
