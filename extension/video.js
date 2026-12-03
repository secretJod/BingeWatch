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
      // Biggest video wins (a small playing ad must not replace the paused movie); keep the
      // current movie unless another one is clearly bigger.
      const score = area * (playing ? 1.25 : 1) * (video === mainVideo ? 1.3 : 1);
      if (!best || score > best.score) best = { video, area, playing, score };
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


  // "Show only the video": make the movie fill the tab so the shared picture is just the movie.
  let filled = [];
  function setFill(on) {
    for (const [el, css] of filled) el.style.cssText = css;
    filled = [];
    if (!on) return;
    const keep = (el, css) => { filled.push([el, el.style.cssText]); el.style.cssText += css; };
    const cover = ';position:fixed!important;inset:0!important;width:100vw!important;height:100vh!important;' +
      'max-width:none!important;max-height:none!important;margin:0!important;z-index:2147483647!important;' +
      'background:#000!important;border:0!important;transform:none!important;';
    keep(document.documentElement, ';overflow:hidden!important;');
    if (document.body) keep(document.body, ';overflow:hidden!important;');
    if (mainVideo?.isConnected) {
      keep(mainVideo, cover + 'object-fit:contain!important;');
      return;
    }
    // No video in this frame: enlarge the biggest visible iframe (the player usually lives in one).
    let frame, size = 0;
    for (const f of document.querySelectorAll('iframe')) {
      const r = f.getBoundingClientRect(), a = r.width * r.height;
      if (a > size) { frame = f; size = a; }
    }
    if (frame && size > innerWidth * innerHeight * 0.1) keep(frame, cover);
  }

  chrome.runtime.onMessage.addListener(({ kind, frameToken: target, action, t, on }) => {
    if (kind === 'fill') return setFill(on);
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
          // Chrome may refuse play() without a click in this frame. Many players resume when their
          // own picture or play button is clicked, so press whatever sits on top of the video.
          // Chrome only lets a video start with sound after a real click in its page. Ask the
          // extension for a real (trusted) click on the movie, then press play again.
          chrome.runtime.sendMessage({ kind: 'activate', frameToken }).catch(() => {}).finally(() => {
            setTimeout(() => {
              if (!video.paused) return;
              video.play().catch(() => {
                if (pending.get(action) === command) pending.delete(action);
              });
            }, 150);
          });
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
