export type PlaybackState = {
  playing: boolean;
  t: number;
  rate: number;
  at: number;
  from?: string | null;
};

export type FrameReport = {
  frame: string;
  area: number;
  t: number;
  playing: boolean;
  duration: number | null;
};

export function largestFrame(reports: Iterable<FrameReport>) {
  let best: FrameReport | undefined;
  for (const report of reports) {
    if (report.area > (best?.area ?? 0)) best = report;
  }
  return best;
}

export function playerCommand(frame: string | null, state: PlaybackState | null, offset: number) {
  return 'window.bwRoutePlayer?.(' + JSON.stringify({ frame, state, offset }) + '); true;';
}

// Runs independently in each document. Native injection only evaluates commands
// in the main frame. Child registrations let it route to the selected player.
export const playerScript = `(
function installPlayerBridge(page, fallbackBridge, registerInParent) {
    if (page.bwRoutePlayer) return;
    const handler = page.webkit?.messageHandlers?.ReactNativeWebView;
    const bridge = page.ReactNativeWebView || (handler && {
        postMessage: data => handler.postMessage(data)
    }) || fallbackBridge;
    if (!bridge) return;
    const doc = page.document;
    const frame = Date.now().toString(36) + '-' + Math.random().toString(36).slice(2);
    const post = message => bridge.postMessage(JSON.stringify({ ...message, frame }));
    const events = ['play', 'pause', 'seeked'];
    let video, state, remoteSeek, remotePlay;
    let offset = 0;
    let blocked = false;
    let localChange = -Infinity;
    let lastArea = -1;
    let selected;
    const routes = new Map();

    function onControl(event) {
        if (!state || video.readyState < 1 || !Number.isFinite(video.currentTime)) return;
        const action = event.type === 'seeked' ? 'seek' : event.type;
        const now = Date.now();
        if (action === 'seek') {
            const echo = remoteSeek && now <= remoteSeek.until && Math.abs(video.currentTime - remoteSeek.t) < 0.5;
            remoteSeek = undefined;
            if (echo) return;
        } else {
            const echo = remotePlay && now <= remotePlay.until && remotePlay.action === action;
            remotePlay = undefined;
            if (echo) return;
        }
        localChange = now;
        blocked = false;
        post({ type: 'control', action, t: video.currentTime });
    }

    function apply() {
        const player = video;
        const now = Date.now();
        if (!player || !state || player.readyState < 1 || now - localChange < 750) return;
        const target = Math.min(Number.isFinite(player.duration) ? player.duration : Infinity,
            Math.max(0, state.t + (state.playing ? (now + offset - state.at) / 1000 * state.rate : 0)));
        if (!player.seeking && Math.abs(target - player.currentTime) > 1.5) {
            remoteSeek = { t: target, until: now + 1500 };
            player.currentTime = target;
        }
        if (player.playbackRate !== state.rate) player.playbackRate = state.rate;
        if (state.playing && player.paused && !player.ended && !blocked &&
            !(remotePlay?.action === 'play' && now <= remotePlay.until)) {
            const command = remotePlay = { action: 'play', until: now + 1500 };
            player.muted = false;
            void player.play().catch(() => {
                if (video !== player || remotePlay !== command) return;
                remotePlay = undefined;
                if (state?.playing && player.paused) {
                    blocked = true;
                    post({ type: 'play-blocked' });
                }
            });
        } else if (!state.playing && !player.paused) {
            remotePlay = { action: 'pause', until: now + 1500 };
            player.pause();
        }
    }

    function route(command) {
        if (command.frame !== frame) {
            routes.get(command.frame)?.(command);
            return;
        }
        if (state?.at !== command.state?.at) blocked = false;
        state = command.state;
        offset = command.offset;
        apply();
    }

    page.bwRoutePlayer = command => {
        if (selected && selected !== command.frame) route({ frame: selected, state: null });
        selected = command.frame;
        if (selected) route(command);
    };
    function register(id, forward) {
        routes.set(id, forward);
        if (routes.size > 256) routes.delete(routes.keys().next().value);
        announce(id);
    }

    function announce(id) {
        if (registerInParent) registerInParent(id, route);
        else if (page !== page.parent) page.parent.postMessage({ bwPlayerFrame: id }, '*');
    }

    page.addEventListener('message', event => {
        if (page !== page.parent && event.source === page.parent && event.data?.bwPlayerCommand) {
            route(event.data.bwPlayerCommand);
        } else if (typeof event.data?.bwPlayerFrame === 'string') {
            for (let i = 0; i < page.frames.length; i++) {
                if (event.source !== page.frames[i]) continue;
                const child = event.source;
                register(event.data.bwPlayerFrame, command => child.postMessage({ bwPlayerCommand: command }, '*'));
                break;
            }
        }
    });

    function report(area) {
        announce(frame);
        post({
            type: 'position', area,
            t: video && Number.isFinite(video.currentTime) ? video.currentTime : 0,
            playing: Boolean(video && !video.paused && !video.ended),
            duration: video && Number.isFinite(video.duration) ? video.duration : null
        });
    }

    function scan() {
        let candidate;
        let area = 0;
        for (const element of doc.querySelectorAll('video')) {
            const rect = element.getBoundingClientRect();
            const size = Math.min(rect.width, page.innerWidth) * Math.min(rect.height, page.innerHeight);
            if (element.readyState >= 1 && size > area && page.getComputedStyle(element).visibility === 'visible') {
                candidate = element;
                area = size;
            }
        }
        const changed = candidate !== video || area !== lastArea;
        if (candidate !== video) {
            for (const event of events) video?.removeEventListener(event, onControl);
            video = candidate;
            remoteSeek = remotePlay = undefined;
            blocked = false;
            for (const event of events) video?.addEventListener(event, onControl);
        }
        lastArea = area;
        if (changed) report(area);
        // Android injects into the main frame only. Install in readable
        // documents as they load. iOS installs cross-origin frames natively.
        if (handler) return;
        for (let i = 0; i < page.frames.length; i++) {
            const child = page.frames[i];
            try {
                if (child.document.readyState !== 'loading') installPlayerBridge(child, bridge, register);
            } catch {
                // Cross-origin document access is unavailable.
            }
        }
    }
    page.addEventListener('pagehide', () => report(0));
    scan();
    page.setInterval(scan, 500);
    page.setInterval(() => report(lastArea), 1000);
})(window); true;`;
