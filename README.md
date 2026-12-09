# 🍿 BingeWatch

**Watch movies together, in sync, from anywhere — on phones, tablets or laptops.**
One person has the movie; everyone watches it in sync, with chat and reactions.
Your own computer is the server. No accounts, no cloud storage, and nothing is kept when the movie ends.

![tests](https://github.com/secretJod/BingeWatch/actions/workflows/ci.yml/badge.svg)

<p align="center"><img src="docs/screenshot-phone.png" width="300" alt="BingeWatch room on a phone"></p>

## Features

- **🎬 Movie mode (Netflix-style)** — upload a movie from any device (or pick one already on the host). The host
  transcodes it on the fly into adaptive HLS (240p, 480p, 1080p, plus the source height when it falls between); every viewer automatically gets the best quality their
  connection allows.
- **📤 Watch while uploading** — playback starts after the first ~24 MB arrive; the upload keeps running ahead of
  you. Jumping past the uploaded point just shows loading until it catches up.
- **⏯ Perfect sync** — play, pause, seek and speed changes apply on every screen. A late joiner lands exactly where
  everyone is. Drift is corrected continuously and invisibly.
- **⚡ Zero-wait playback** — first frame in ~0.3 s; the host encodes minutes ahead of playback, so seeking and
  watching never wait. If one viewer's buffer runs low, the room pauses for them instead of drifting apart.
- **💬 Chat & reactions** — side panel on desktop, bottom sheet on phones, floating emoji, and a phone cinema mode
  with a chat overlay in landscape.
- **🧭 Three simple sources** — **Video File** (*Choose a Video* from this device or *From the Mac*; or *We both
  already have this file*), **Link** (paste a YouTube or any video page link and tap *Watch Together*, or
  *Share My Tab Instead*), and **Other App** (3-2-1 synced countdown for Netflix, Prime and the like).
- **🔗 Link** — YouTube plays in a synced player; any other page syncs everyone's own tab through the extension,
  or the host streams a Chrome tab to every phone over WebRTC (see [Link](#link)).
- **🔒 Private by design** — no database and no accounts. Rooms live in memory; **End Session** deletes the
  uploaded movie, every transcoded segment and the chat history immediately. Per-member access tokens on every stream.

## Quick start

Requirements: **Node.js 20+**, **ffmpeg** (for Movie mode), and **cloudflared** (to share over the internet).

```sh
brew install node ffmpeg cloudflared     # macOS; use your package manager elsewhere
git clone https://github.com/secretJod/BingeWatch.git && cd bingewatch
npm install
./scripts/share.sh
```

`share.sh` starts the server and a free Cloudflare quick tunnel, then prints:

```
Send this link: https://something-random.trycloudflare.com
```

1. Open the link, enter your name and tap **Create Room**.
2. Tap **Invite** and send it to your partner — they open it in Safari or Chrome on their phone.
3. **Video File → Choose a Video** (over Wi-Fi is fastest) or **From the Mac** (files in `./movies`; shown only
   when there are some). For YouTube or another site use **Link**.
4. Watch. When you're done, open **⋯ → End Session**.

The link works while the host machine is on and `share.sh` is running. Local only: `npm start` → http://localhost:8080.

## How it works

```
 ┌────────────┐   upload (chunked, resumable)   ┌──────────────────────────────┐
 │ Phone A    │ ──────────────────────────────▶ │ Host (your Mac)               │
 │ (has file) │                                 │  Express + WebSocket server   │
 └─────┬──────┘                                 │  ffmpeg workers (HW encoder)  │
       │  HLS segments, best quality per link   │  sliding-window segment store │
       ◀────────────────────────────────────────│  in-memory rooms, no DB       │
 ┌─────┴──────┐                                 └──────────────┬───────────────┘
 │ Phone B    │ ◀──── play/pause/seek/chat (WebSocket) ────────┘   exposed via Cloudflare Tunnel
 └────────────┘
```

**Synchronisation**
- The server holds the authoritative playback state `{playing, t, rate, at}` and broadcasts every change.
- Clients estimate their clock offset to the server with ping/pong (NTP-style, lowest-RTT samples) and compute the
  expected position by **dead reckoning**: `t + (serverNow − at) × rate`.
- Drift correction is a feedback loop: 0.15–0.5 s → nudge playback rate ±5 % (imperceptible); > 0.5 s → hard seek.
- Echo suppression stops remotely-applied changes from bouncing back as new commands.

**Streaming**
- **HLS adaptive bitrate**: 4-second segments in up to three or four renditions; hls.js (or native HLS on iOS) switches quality
  per viewer based on measured throughput.
- **On-demand, hardware-accelerated transcoding**: ffmpeg with Apple VideoToolbox (libx264 fallback). Playlists are
  generated up front from the duration; segments are produced on request and **pre-warmed** ahead of playback.
- **Sliding window + dynamic cleaning**: the host keeps ~10 minutes ahead and ~5 minutes behind the viewers and deletes
  everything else, under a hard per-room disk budget. Seeking to an unencoded point starts the lowest rendition first.
- **Back-pressure**: a viewer whose buffer drops below 2 s pauses the whole room until they have 8 s again.

**Reliability & security**
- Token-bucket rate limiting, payload and field size caps, path-traversal protection, per-member stream tokens.
- WebSocket heartbeats evict dead mobile clients; clients reconnect with exponential backoff and rejoin.
- No disk writes outside `./.runtime/<room>` (deleted on end, and wiped whenever the server stops or starts), no user content in logs, `Cache-Control: no-store`.

See [`docs/PROTOCOL.md`](docs/PROTOCOL.md) for the full wire protocol.

## Observability & testing

```sh
npm test                    # server integration tests (WebSocket, relay, HLS, cleanup)
npm run e2e                 # 3 simulated viewers: upload → HLS, seek, late join, 1 Mbps link, leak check
npm run e2e:upload -- movie.mp4   # watch-while-uploading: starts early, waits past the upload, wipes
PW_DIR=<dir with playwright> node scripts/e2e-tab.mjs   # real Chromium: tab audio, extension Play, Sync mode
BW_METRICS=1 npm start      # JSON metrics every 5 s (no user content) …
./scripts/monitor.sh        # … shown live: latency p50/p95, cache-hit ratio, stalls, disk, memory
./scripts/leakcheck.sh      # after "End movie": no runtime files, no ffmpeg workers, memory back to baseline
```

Measured on an Apple M2 (localhost): first frame ≈ 0.3 s, seek-to-play ≈ 1.2 s, A/B drift after seek 0.00 s,
runtime disk back to 0 B and no leaked workers after **End Session**.

## Configuration

| Variable | Default | Purpose |
|---|---|---|
| `PORT` | `8080` | HTTP/WebSocket port |
| `BW_MOVIES_DIR` | `./movies` | Movies offered by **From the Mac** (never deleted) |
| `BW_METRICS` | off | `1` writes metrics JSON lines for `monitor.sh` |

## Project layout

```
server/      Express + ws server: rooms & sync (index.js), HLS transcoding (media.js), uploads, metrics, tests
public/      Vanilla HTML/CSS/JS client — no build step; hls.js vendored in public/vendor
scripts/     share.sh (server + tunnel), e2e.mjs, monitor.sh, leakcheck.sh
docs/        Protocol specification and screenshots
```

## Link

Paste a link under **Link** and tap **Watch Together**: a YouTube link plays in the synced YouTube player; any other
page starts [Sync mode](#watch-together-on-a-site-sync-mode-no-screen-sharing). For sites where that doesn't work,
use **Share My Tab Instead**.

### Share My Tab Instead

Watch a video from any website together: the host plays it in a normal Chrome tab on a computer and the tab's
picture and sound go live to every member over WebRTC (peer-to-peer; the server only relays signalling).

- **Only the movie is shared**: with the extension, the movie fills its tab while sharing (toggle *Show Only the Video*),
  so phones see just the picture, also in cinema mode. Set the website's own quality to the highest once on the Mac.
- **Viewers control it**: tap = play/pause, double-tap left/right = ∓10 s, plus buttons and a seek bar.
- **Quality per viewer**: Auto (up to 4 Mbps), High (1080p, 8 Mbps), Medium (720p), Data saver (480p).

1. **Install the extension (host only, once)** so others can control playback: open `chrome://extensions`, turn on
   *Developer mode*, click *Load unpacked* and pick the `extension/` folder of this repository
   (details in `extension/README.md`). Without it, streaming still works but only the host can play/pause.
2. Open the video in a normal tab. In the BingeWatch room open **Link → Share My Tab Instead**, pick that tab and
   **tick "Share tab audio"** — otherwise viewers get no sound.
3. Members see the stream in the **Link** section (tap *Unmute* once) and use Play/Pause, −10s/+10s and the
   seek bar; commands reach the real video in the host's tab. Chat and reactions work as usual.

Notes:
- Sites that protect video with DRM show a **black picture** to viewers — that is the site blocking capture;
  use **Other App** (synced countdown) for those.
- Quality depends on the host computer's **upload** speed: each viewer gets their own stream (720p, up to 30 fps).
- Sharing needs Chrome (or Edge) on a computer; phones and tablets can watch and control but not share.
- Only a public STUN server is used (no TURN), so some strict networks may fail to connect.
- To start a movie that needs a click, the extension briefly attaches Chrome's debugger to that tab and clicks its
  centre (Chrome shows a "started debugging" bar for a moment). This fails if DevTools is open on that tab.

### Watch Together on a Site (Sync mode, no screen sharing)

Like Teleparty: everyone plays the movie page on their own screen and only play/pause/seek travel.
Paste the movie page link under **Link → Watch Together**. Each member taps **Open the Video Page**,
starts the movie once (or clicks the extension's toolbar button on that tab) and from then on play, pause and seek
on any member's site reach everyone; a member more than 1.5 s off is seeked back. Every member needs Chrome on a
computer with the extension (the Expo phone app does the same on phones); members without it are told to install it.
Each member needs their own access to the site (their own login/subscription).

## Limitations

- Apps such as Netflix or Prime can't be controlled from a web page — use **Other App** (synced countdown).
- Movie mode quality is bounded by the host's **upload** bandwidth (≈ 5 Mbps for 720p, 10 Mbps for 1080p per viewer).
- Uploaded movies up to **8 GB** (≈ 2 h at high quality); the host keeps 3 GB of disk free. Rooms are wiped
  3 minutes after the movie ends, 5 minutes after everyone leaves, or on **End Session**.
- Formats are whatever ffmpeg can read; the output is H.264/AAC, which plays everywhere.

## How it was built

BingeWatch was built by an orchestrated team of AI agents: a Claude Code lead, Claude sub-agents (architect, builder,
tester, reviewer) and OpenAI Codex, working in parallel from a shared, contract-first protocol spec with cross-model
code review. See [`CLAUDE.md`](CLAUDE.md).

## Contributing

Work happens on feature branches merged through pull requests. See [CONTRIBUTING.md](CONTRIBUTING.md).

## License

[MIT](LICENSE)
