# BingeWatch wire protocol & design spec

Stack: Node 24, `server/` = Express + `ws` (only deps). `public/` = vanilla HTML/CSS/JS, no build step,
must work on phone/tablet browsers (iOS Safari, Android Chrome). Single port (env PORT, default 8080).
Server serves `public/` statically and WebSocket at path `/ws`. Room page URL: `/r/<ROOM>` (serve public/index.html).
No database. Everything in memory. Rooms deleted 10 min after last member leaves.

## Room
- Code: 6 chars [A-Z2-9]. `POST /api/rooms` -> `{room}`. Unknown rooms auto-created on join too.
- Max 8 members.

## WebSocket messages (JSON, field `type`)
Client -> server:
- `join` {room, name}
- `ping` {c}                       (client clock ms)
- `media` {kind:"file"|"youtube", id, name, duration}   (file: id = `${name}|${size}`; youtube: id = videoId)
- `control` {action:"play"|"pause"|"seek"|"rate", t, rate}   (t = media seconds)
- `chat` {text}  (max 500 chars)
- `react` {emoji}
- `countdown` {seconds, source?}  (source 'other' = Other App countdown: recipients switch to Other App and
                                   no in-room player autoplays; 'player' or absent = legacy, ready players start at GO)
- `position` {t, playing}         (heartbeat every 2s from each client, for drift display)
Server -> client:
- `welcome` {you:{id,name}, members:[{id,name}], state, media, chat:[last 100], serverNow}
- `pong` {c, s}                   (s = server ms) — client computes offset
- `presence` {members}
- `media` {from, kind,id,name,duration}
- `state` {from, playing, t, rate, at}   at = server ms when t was true.
   Expected position now = playing ? t + (serverNow - at)/1000*rate : t
- `chat` {from, name, text, ts}
- `react` {from, name, emoji}
- `countdown` {from, startAt, source?} (server ms when both press play; source echoed when sent)
- `peer-position` {from, t, playing}
- `error` {message}

## Sync rule (client)
- On `state`: compute expected position; if |local - expected| > 0.5s seek; set play/pause; ignore echo events
  caused by applying remote state (suppress flag ~300ms).
- Every 2s heartbeat; if drift 0.15–0.5s adjust playbackRate ±5% briefly, >0.5s hard seek.
- Shared control: anyone can control.

## Modes
1. Local file: `<input type=file accept="video/*">` -> URL.createObjectURL; file never uploaded. Warn if peer file id/duration differs.
2. YouTube: IFrame Player API, paste URL.
3. Other app (Netflix/Prime/any app on phone/tab): no player control possible. Provide "Sync start" 3-2-1 countdown
   both see simultaneously + manual "I'm at mm:ss" share + chat. Clearly explained in UI.

## v2: "Share my movie" (one person has the file) — relay streaming
- Host (has file) sends `share-file` {fileId, name, size, mime, duration} (fileId random 12 chars). Server stores in room
  `shared = {fileId, hostId, name, size, mime}`; broadcasts `shared-file` {fileId, name, size, mime, duration, url:"/stream/<ROOM>/<fileId>"}.
  `unshare-file` {} or host leaving -> broadcast `shared-file` {fileId:null}.
- Viewer: <video src="/stream/<ROOM>/<fileId>"> (plain HTTP, works iOS/Android, no service worker).
- Server GET /stream/:room/:fileId: supports Range (default 0-), clamps each response to max 2 MiB
  (206 Partial Content, Content-Range, Accept-Ranges, Content-Type mime, Cache-Control: no-store).
  Server sends host WS `chunk-req` {reqId, start, end}; host replies with a BINARY WS frame:
  first 4 bytes = reqId (uint32 BE), rest = bytes of file.slice(start, end+1). Server pipes to HTTP response.
  Timeout 20s -> 504. Host disconnect -> pending requests 503. Abort on client close.
- Server keeps a small in-memory LRU cache of recent chunks (max 64 MiB per room) so both a prefetch and the
  player don't hit the host twice; cache dropped when share ends / room deleted. Nothing written to disk.
- Only room members may stream: require query `?k=<memberToken>`; server gives each member a random `token` in `welcome`.
- Host also plays locally; normal sync protocol unchanged (media kind "shared", id = fileId).

## v2.1 Zero-data rule (HARD)
- Server: never writes to disk; no request/chat/room logging (only startup line + errors without user content).
  When a share ends, host leaves, or room is deleted: drop chunk cache, pending requests, chat history, media info
  immediately (room delete right away when last member leaves AFTER a share/movie ended; else 10-min grace).
- New WS msg `end-session` {} (any member): server broadcasts `session-ended`, wipes room, closes sockets.
- Client: on session end / leave / pagehide: revoke object URLs, video.removeAttribute('src')+load(), clear chat DOM,
  remove any sessionStorage; localStorage only keeps display name (user can clear via "Forget me").
  Stream responses use Cache-Control: no-store so nothing lands in browser disk cache.

## v2.2 Fast delivery (low latency for viewer)
- Chunk size 1 MiB (faster first byte). Server read-ahead: on each served range, prefetch next 8 chunks from host
  into the in-memory cache (max 4 in-flight host requests, pipelined), so the viewer is usually served from Mac RAM.
- Initial: when share starts, server prefetches first 4 MiB + last 1 MiB (MP4 moov atom often at end).
- Host replies chunks as fast as possible (no awaits between requests; up to 4 concurrent slices).
- Viewer: preload="auto"; show buffer-ahead seconds; host auto-pauses room (sync pause) if any viewer has <2s buffered
  and resumes when ≥8s ("Buffering for <name>…"), so both stay together instead of her stuttering.
- Cache budget per room 128 MiB, LRU, evict chunks behind both viewers' positions first.

## v3: Mac-hosted adaptive streaming (PRIMARY mode; phone-relay v2 stays as fallback)
### Ingest
- Movie gets onto the Mac either by (a) phone browser upload: `POST /api/rooms/:room/upload` chunked+resumable
  (8 MiB parts, `PUT /api/rooms/:room/upload/:uploadId?part=n`, member token required, progress), or
  (b) `BW_MOVIES_DIR` (default ./movies, gitignored) listing for movies already on the Mac (pick by name; no path traversal).
- All runtime data in `./.runtime/<room>/` ONLY (gitignored). Never /tmp, never outside the repo.
### Transcode — "smart window" HLS ABR
- ffmpeg (Apple M2: use `h264_videotoolbox`, fall back to libx264 veryfast), AAC 128k stereo.
- Renditions: 360p ~800k, 540p ~1.6M, 720p ~3M, 1080p ~5.5M (skip ones above source). 4s segments, fMP4 or TS.
- Master playlist + per-rendition VOD playlists generated UP FRONT from ffprobe duration (all segment URIs known).
- Segments are produced ON DEMAND: request for seg N of rendition R -> if exists serve; else (re)start an ffmpeg worker
  for R at N*4s (`-ss` before -i, `-output_ts_offset`, segment numbering from N) and wait for it (timeout 20s).
  Worker runs ahead to at most WINDOW_AHEAD=90s beyond max viewer position, then pauses/stops.
  Max concurrent ffmpeg workers: 3 (one per active rendition). Kill idle workers after 30s.
- Dynamic cleaning: every 10s delete segments outside [minViewerPos-60s, maxViewerPos+WINDOW_AHEAD] for all renditions
  (re-generated on demand if someone seeks back). Disk budget per room 2 GiB hard cap.
- Source file: kept until session end; `end-session` / room delete => kill workers, `rm -rf .runtime/<room>`.
  Uploaded source deleted; BW_MOVIES_DIR originals are NEVER deleted (user's own file).
### Playback
- Client: iOS Safari native HLS; others hls.js (vendored at public/vendor/hls.min.js, no CDN). ABR auto-picks quality
  per viewer's bandwidth (like Netflix); quality badge shows current rendition; manual override menu.
- Sync unchanged (media kind "hls", id = room movie id). Seek/forward by anyone => everyone (already in sync rule).
- Late join: `welcome` includes state; client loads HLS then seeks to expected position before playing (e.g. joins at 1:20:00).
- Buffering auto-pause rule from v2.2 applies.
### Observability (dev/test only, NO user content)
- `BW_METRICS=1` -> append JSON lines to `.agents/logs/metrics.jsonl` every 5s: rooms, members, workers, runtime disk bytes
  per room, rss/heap, cache bytes, segment latency p50/p95 (request->first byte), seg cache hit ratio, viewer drift ms,
  rendition per viewer. No names, chat, filenames, IPs.
- `scripts/monitor.sh` live view of metrics (for a tmux pane). `scripts/leakcheck.sh`: after end-session asserts
  .runtime empty, no ffmpeg processes, server memory back near baseline.

## v3.1 ZERO-WAIT rule (overrides v3 window numbers)
- Pre-warm: transcoding starts the instant the movie is ready on the Mac (before anyone presses play), lowest
  rendition (360p) FIRST so playback can begin within ~2s, then higher renditions in parallel.
- Continuous background work: workers never stop while the session is live; keep READY_AHEAD >= 10 min of every active
  rendition beyond max viewer position (M2 videotoolbox runs ~8-15x realtime). Disk cleanup window behind stays 60s
  (raise to 5 min behind so small rewinds are instant). 2 GiB/room cap still applies — trim the far-ahead edge first.
- Seek / forward to un-encoded position: immediately spawn 360p worker at that point (fastest ~1-2s), serve 360p
  first, ABR climbs to high quality as higher workers catch up. Also prefetch: when a peer seeks, server starts the
  worker before the `state` message reaches the others.
- Client buffer: hls.js maxBufferLength=120, maxMaxBufferLength=300, startLevel=-1 (auto) with fast start at 360p,
  backBufferLength=300; iOS native HLS buffers on its own (preload="auto").
- Room start: when a member joins while a movie is ready, the server has already warmed the current position ±.
- Metrics must include: time-to-first-frame, seek-to-play latency, "segments served from ready cache" ratio (target >99%),
  stall count per viewer (target 0).

## v4: Share Tab (WebRTC tab capture)
- Client -> server `tab-share` {live:true, name} (host, after `getDisplayMedia`): server ends any relay share and HLS
  movie, resets `state`, sets `room.media = {type:"media", from, kind:"tab", id:<host member id>, name}` and broadcasts it
  (also in `welcome.media` for late joiners). `tab-share` {live:false} from the host, or the host leaving, sets
  `room.media = null` and broadcasts `media` {kind:"none"}.
- Client -> server `rtc` {to:<memberId>, data:<object>} -> relayed ONLY to that member as `rtc` {from, data}.
  `to` must be another member of the room; the whole message is bounded by the 4 KiB JSON limit.
- Client framing inside `data` (server does not inspect it): `{id, i, n, s}` = piece `i` of `n` of a JSON string
  (split at 1500 chars, sends paced ≤10/s to respect the rate limit). The reassembled object is one of
  `{g, sdp}` (offer host->viewer / answer viewer->host, `g` = connection generation), `{g, ice:[candidates]}`
  (batched every 250 ms), `{want:1}` (viewer asks the host for a fresh offer: late join, failure), `{dur}`
  (host -> viewer: duration of the tab's video, for the seek bar).
- One RTCPeerConnection per viewer, host sends the offer to every member on start and to each new member.
  ICE servers: `stun:stun.cloudflare.com:3478` only. Capture: 720p ideal, 30 fps, tab audio.
- Remote control reuses `control`/`state`. The host page bridges to the "BingeWatch Tab Control" extension via
  `window.postMessage`: page -> ext `{source:"bw-page", kind:"command", action:"play"|"pause"|"seek", t?}` when a
  `state` from someone else arrives; ext -> page `{source:"bw-ext", kind:"hello", version}`,
  `{source:"bw-ext", kind:"event", action, t, playing, duration}` (-> `control`, echoes of just-applied commands
  suppressed for 1.5 s) and `{source:"bw-ext", kind:"position", t, playing, duration}` every 1 s (-> `position`).
  BingeWatch pages carry `<meta name="bingewatch" content="1">` so the extension can find them.

## v5: Watch Together on a Site (Sync mode)
- Client -> server `media` {kind:"site", url, name?}: `url` must parse as http(s) and be ≤ 2000 chars, `name` ≤ 200
  (default: the url's hostname). Server ends any relay share and HLS movie, resets `state` to 0:00 paused, sets
  `room.media = {type:"media", from, kind:"site", url, name}` and broadcasts it (also in `welcome.media`).
- No media flows through the server or WebRTC. Every member's page talks to its own extension exactly like the
  Share Tab host: `state` from someone else -> `bw-page` command (play/pause, seek when > 1.5 s off; also checked every
  2 s against the extension's last `position`); extension `event` -> `control`; extension `position` -> `position`.
- Clients without the extension show the url with an Open button and an install note.

