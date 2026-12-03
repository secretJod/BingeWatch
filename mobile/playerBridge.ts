export type PlaybackState = {
  playing: boolean;
  t: number;
  rate: number;
  at: number;
};

// This script runs in the movie page. Keep it independent of the app runtime.
export const playerScript = `(
function installPlayerBridge() {
    const page = window;
    const bridge = page.ReactNativeWebView;
    if (page.bwApplyState || !bridge)
        return;
    const post = (message) => bridge.postMessage(JSON.stringify(message));
    let video;
    let state;
    let offset = 0;
    let remoteSeek;
    let remotePlay;
    let localChangeAt = -Infinity;
    let playBlocked = false;
    const controls = ['play', 'pause', 'seeked'];
    function largestVideo(doc, frameArea = Infinity) {
        let best = { area: 0 };
        for (const element of Array.from(doc.querySelectorAll('video, iframe'))) {
            const rect = element.getBoundingClientRect();
            const area = Math.min(frameArea, rect.width * rect.height);
            if (!area || doc.defaultView?.getComputedStyle(element).visibility === 'hidden')
                continue;
            if (element.tagName === 'VIDEO') {
                if (area > best.area)
                    best = { video: element, area };
            }
            else {
                // Cross-origin frames have no readable contentDocument.
                const child = element.contentDocument;
                if (child) {
                    const candidate = largestVideo(child, area);
                    if (candidate.area > best.area)
                        best = candidate;
                }
            }
        }
        return best;
    }
    function onControl(event) {
        if (!video || video.readyState < 1 || !Number.isFinite(video.currentTime))
            return;
        const action = event.type === 'seeked' ? 'seek' : event.type;
        if (action === 'seek') {
            const echo = remoteSeek !== undefined && Math.abs(video.currentTime - remoteSeek) < 0.5;
            remoteSeek = undefined;
            if (echo)
                return;
        }
        else {
            const echo = remotePlay === (action === 'play');
            remotePlay = undefined;
            if (echo)
                return;
        }
        playBlocked = false;
        localChangeAt = Date.now();
        post({ type: 'control', action, t: video.currentTime });
    }
    function apply() {
        if (!video || !state || video.readyState < 1 || Date.now() - localChangeAt < 750)
            return;
        const player = video;
        const target = Math.min(Number.isFinite(player.duration) ? player.duration : Infinity, Math.max(0, state.t + (state.playing ? (Date.now() + offset - state.at) / 1000 * state.rate : 0)));
        const drift = target - player.currentTime;
        if (!player.seeking && Math.abs(drift) > 0.5) {
            remoteSeek = target;
            player.currentTime = target;
        }
        player.playbackRate = state.rate * (state.playing && Math.abs(drift) <= 0.5 && Math.abs(drift) >= 0.15
            ? (drift > 0 ? 1.05 : 0.95) : 1);
        if (state.playing && player.paused && !player.ended && !playBlocked && remotePlay !== true) {
            remotePlay = true;
            void player.play().catch(() => {
                if (video !== player)
                    return;
                remotePlay = undefined;
                if (state?.playing && player.paused) {
                    playBlocked = true;
                    post({ type: 'play-blocked' });
                }
            });
        }
        else if (!state.playing && !player.paused) {
            remotePlay = false;
            player.pause();
        }
    }
    page.bwApplyState = (next, nextOffset) => {
        if (state?.at !== next.at)
            playBlocked = false;
        state = next;
        offset = nextOffset;
        apply();
    };
    function scan() {
        const next = largestVideo(document).video;
        if (next !== video) {
            for (const event of controls)
                video?.removeEventListener(event, onControl);
            video = next;
            remoteSeek = undefined;
            remotePlay = undefined;
            playBlocked = false;
            for (const event of controls)
                video?.addEventListener(event, onControl);
            post({ type: 'video', found: Boolean(video) });
        }
        apply();
    }
    post({ type: 'ready' });
    scan();
    window.setInterval(scan, 500);
    window.setInterval(() => {
        if (video && video.readyState >= 1) {
            post({ type: 'position', t: video.currentTime, playing: !video.paused && !video.ended });
        }
    }, 2000);
})(); true;`;
