(() => {
  if (document.querySelector('meta[name="bingewatch"]')) return;

  const actions = { play: 'play', pause: 'pause', seeked: 'seek' };
  const expected = new WeakMap();
  let previousVideo;
  let previouslyPlaying = false;
  let mainVideo;
  // Commands broadcast to a tab can reach multiple frames, including frames
  // that have navigated since they last reported a video.
  const frameToken = crypto.getRandomValues(new Uint32Array(4)).join('-');

  function visibleArea(video) {
    const rect = video.getBoundingClientRect();
    const width = Math.max(0, Math.min(rect.right, innerWidth) - Math.max(rect.left, 0));
    const height = Math.max(0, Math.min(rect.bottom, innerHeight) - Math.max(rect.top, 0));
    if (!width || !height) return 0;
    const style = getComputedStyle(video);
    return style.visibility === 'visible' && Number(style.opacity) > 0 ? width * height : 0;
  }

  function sample(eventVideo, action) {
    let best;
    for (const video of document.querySelectorAll('video')) {
      const area = visibleArea(video);
      if (!area) continue;
      const playing = !video.paused && !video.ended;
      if (!best || (playing && !best.playing) || (playing === best.playing && area > best.area)) {
        best = { video, area, playing };
      }
    }

    const eventIsRelevant = eventVideo && (eventVideo === mainVideo || eventVideo === best?.video);
    if (!best && !mainVideo && !eventIsRelevant) return;
    mainVideo = best?.video;

    function state(video) {
      return {
        t: video.currentTime,
        playing: !video.paused && !video.ended,
        duration: Number.isFinite(video.duration) ? video.duration : 0,
      };
    }

    const justStarted = best?.playing && (best.video !== previousVideo || !previouslyPlaying);
    previousVideo = best?.video;
    previouslyPlaying = best?.playing;

    chrome.runtime.sendMessage({
      kind: 'video',
      frameToken,
      candidate: best ? { ...state(best.video), area: best.area } : null,
      started: justStarted || (eventIsRelevant && action === 'play'),
      event: eventIsRelevant && action ? { ...state(eventVideo), action } : null,
    }).catch(() => {});
  }

  for (const [type, action] of Object.entries(actions)) {
    document.addEventListener(type, (event) => {
      const video = event.target;
      if (!(video instanceof HTMLVideoElement)) return;
      const pending = expected.get(video);
      const command = pending?.get(action);
      pending?.delete(action);
      const applied = command && performance.now() < command.expires
        && (action !== 'seek' || Math.abs(video.currentTime - command.t) < 0.5);
      sample(video, applied ? undefined : action);
    }, true);
  }

  chrome.runtime.onMessage.addListener(({ kind, frameToken: target, action, t }) => {
    const video = mainVideo;
    if (kind !== 'command' || target !== frameToken || !video?.isConnected) return;
    if (action === 'play' && !video.paused && !video.ended) return;
    if (action === 'pause' && video.paused) return;
    if (action === 'seek' && (!Number.isFinite(t) || t < 0)) return;

    const pending = expected.get(video) ?? new Map();
    expected.set(video, pending);
    const command = { expires: performance.now() + 2000 };
    pending.set(action, command);
    try {
      if (action === 'play') {
        video.play().catch(() => {
          if (pending.get(action) === command) pending.delete(action);
        });
      } else if (action === 'pause') {
        video.pause();
      } else if (action === 'seek') {
        video.currentTime = t;
        command.t = video.currentTime;
      }
    } catch {
      pending.delete(action);
    }
  });

  setInterval(sample, 1000);
  sample();
})();
