(function () {
  'use strict';
  var $ = function (id) { return document.getElementById(id); };
  var path = location.pathname.match(/^\/r\/([A-Za-z2-9]{6})\/?$/);
  var ROOM = path ? path[1].toUpperCase() : null;
  var myName = localStorage.getItem('bw_name') || '';

  function toast(msg) { var t = $('toast'); t.textContent = msg; t.classList.remove('hidden'); clearTimeout(toast.h); toast.h = setTimeout(function () { t.classList.add('hidden'); }, 3000); }
  function fmt(s) { s = Math.max(0, Math.floor(s || 0)); var h = Math.floor(s / 3600), m = Math.floor(s % 3600 / 60), x = s % 60; return (h ? h + ':' + String(m).padStart(2, '0') : m) + ':' + String(x).padStart(2, '0'); }
  function parseTime(str) { var p = String(str).trim().split(':').map(Number); if (!p.length || p.some(isNaN)) return null; var t = 0; p.forEach(function (v) { t = t * 60 + v; }); return t; }

  // ---------- Landing ----------
  function showLanding(nameOnly) {
    $('landing').classList.remove('hidden');
    $('nameInput').value = myName;
    if (nameOnly) { $('createBtn').classList.add('hidden'); $('codeInput').value = ROOM; $('codeInput').disabled = true; $('joinBtn').textContent = 'Join Room'; }
    function needName() { var n = $('nameInput').value.trim(); if (!n) { $('landingErr').textContent = 'Enter a display name.'; return null; } myName = n.slice(0, 24); localStorage.setItem('bw_name', myName); return myName; }
    $('createBtn').onclick = function () {
      if (!needName()) return;
      fetch('/api/rooms', { method: 'POST' }).then(function (r) { return r.json(); }).then(function (j) { location.href = '/r/' + j.room; })
        .catch(function () { $('landingErr').textContent = 'Couldn’t create the room. Try again.'; });
    };
    ['nameInput', 'codeInput'].forEach(function (id) {
      $(id).addEventListener('keydown', function (e) { if (e.key === 'Enter') { e.preventDefault(); (nameOnly || id === 'codeInput' ? $('joinBtn') : $('createBtn')).click(); } });
    });
    $('joinBtn').onclick = function () {
      if (!needName()) return;
      var c = $('codeInput').value.trim().toUpperCase();
      if (!/^[A-Z2-9]{6}$/.test(c)) { $('landingErr').textContent = 'Enter the six-character room code.'; return; }
      if (c === ROOM) { $('landing').classList.add('hidden'); startRoom(); } else location.href = '/r/' + c;
    };
  }

  if (!ROOM) return showLanding(false);
  if (!myName) return showLanding(true);
  startRoom();

  function startRoom() {
    $('room').classList.remove('hidden');
    $('roomCode').textContent = ROOM;

    // ---------- State ----------
    var ws = null, me = null, members = [], offset = 0, bestRtt = Infinity;
    var roomState = null;   // {playing,t,rate,at}
    var roomMedia = null;   // {kind,id,name,duration}
    var mode = 'movie', suppressUntil = 0, retry = 0, peerPos = {}, unread = 0;
    var localFileId = null, nudging = false;
    var myToken = null, localFile = null;
    var viewing = null;      // {fileId, name, url} when streaming someone else's share
    var sharedHostName = null;

    function serverNow() { return Date.now() + offset; }
    function send(o) { if (ws && ws.readyState === 1) ws.send(JSON.stringify(o)); }
    function suppress(ms) { suppressUntil = Date.now() + (ms || 300); }
    function suppressed() { return Date.now() < suppressUntil; }
    function expected(st) { st = st || roomState; if (!st) return null; return st.playing ? st.t + (serverNow() - st.at) / 1000 * (st.rate || 1) : st.t; }

    // ---------- Players ----------
    var video = $('video');
    var filePlayer = {
      ready: function () { return !!video.src && video.readyState >= 1; },
      time: function () { return video.currentTime; },
      playing: function () { return !video.paused && !video.ended; },
      play: function () { var p = video.play(); if (p && p.catch) p.catch(function () { toast('Tap play to join playback.'); }); },
      pause: function () { video.pause(); },
      seek: function (t) { video.currentTime = t; },
      seeking: function () { return video.seeking; },
      rate: function (r) { if (r == null) return video.playbackRate; video.playbackRate = r; },
      duration: function () { return video.duration; }
    };
    var yt = null, ytReady = false, ytApiLoaded = false, ytPending = null, ytLastT = 0, ytLastWall = 0;
    var ytPlayer = {
      ready: function () { return ytReady && yt && yt.getVideoData && !!yt.getVideoData().video_id; },
      time: function () { return yt.getCurrentTime(); },
      playing: function () { return yt.getPlayerState() === 1; },
      play: function () { yt.playVideo(); },
      pause: function () { yt.pauseVideo(); },
      seek: function (t) { yt.seekTo(t, true); ytLastT = t; ytLastWall = Date.now(); },
      rate: function (r) { if (r == null) return yt.getPlaybackRate(); yt.setPlaybackRate(r); },
      duration: function () { return yt.getDuration(); }
    };
    function player() { if (mode === 'movie') return moviePlayer; if (mode === 'file') return filePlayer; if (mode === 'youtube') return ytPlayer; return null; }

    function applyState(st) {
      var p = player(); if (!p || !p.ready()) return;
      var exp = expected(st), rate = st.rate || 1;
      if (Math.abs(p.time() - exp) > 0.5) { suppress(400); p.seek(exp); }
      if ((mode === 'file' || mode === 'movie') && p.rate() !== rate) { suppress(400); try { p.rate(rate); } catch (e) {} }
      else if (mode === 'youtube' && Math.abs(p.rate() - rate) > 0.01) { suppress(400); p.rate(rate); }
      if (st.playing && !p.playing()) { suppress(400); p.play(); }
      if (!st.playing && p.playing()) { suppress(400); p.pause(); }
    }
    function sendControl(action, force) {
      var p = player(); if (!p || !p.ready() || (!force && suppressed())) return;
      var r = nudging ? (roomState && roomState.rate) || 1 : p.rate();
      var t = p.time();
      send({ type: 'control', action: action, t: t, rate: r });
      // optimistic local state so drift logic does not fight the user before server echo
      roomState = { playing: action === 'play' ? true : action === 'pause' ? false : p.playing(), t: t, rate: r, at: serverNow() };
      if (action === 'seek') userSeekAt = Date.now();
    }
    // Bug 2: announce a user seek as soon as it starts (on `seeking`), not on `seeked` — loading an
    // unbuffered point can outlast a drift tick, which used to snap the player back before `seeked`.
    var seekTimer = null, userSeekAt = 0;
    function onUserSeeking() {
      if (suppressed()) return;
      // hls.js gap-skips and the late-join start position land near the room time; only real jumps count.
      var p = player(); if (p && p.ready() && roomState && Math.abs(p.time() - expected()) < 1) return;
      clearTimeout(seekTimer);
      seekTimer = setTimeout(function () { sendControl('seek', true); }, 150);   // coalesce scrubbing
    }
    // Bug 8: a ratechange that just lands on the room rate (nudge restore) is not a user change.
    function onRateChange(p) {
      if (nudging || (roomState && Math.abs(p.rate() - (roomState.rate || 1)) < 0.001)) return;
      sendControl('rate');
    }

    // file events
    video.addEventListener('play', function () { sendControl('play'); });
    video.addEventListener('pause', function () { if (!video.ended) sendControl('pause'); });
    video.addEventListener('seeking', onUserSeeking);
    video.addEventListener('ratechange', function () { onRateChange(filePlayer); });
    video.addEventListener('loadedmetadata', function () {
      if (mode !== 'file') return;
      checkFileMatch();
      if (roomState && roomMedia && ((roomMedia.kind === 'file' && roomMedia.id === localFileId) ||
          (roomMedia.kind === 'shared' && viewing && roomMedia.id === viewing.fileId))) applyState(roomState);
    });
    $('fileInput').addEventListener('change', function () {
      var f = this.files && this.files[0]; if (!f) return;
      viewing = null; hideShareStatus();
      if (video.src && video.src.indexOf('blob:') === 0) URL.revokeObjectURL(video.src);
      localFile = f;
      video.preload = 'metadata';
      localFileId = f.name.slice(0, 150) + '|' + f.size;
      video.src = URL.createObjectURL(f);
      video.load();
      video.addEventListener('loadedmetadata', function once() {
        video.removeEventListener('loadedmetadata', once);
        // Joining: when the room already has a file, this picks our copy of it; replacing it is a separate action.
        if (!roomMedia || roomMedia.kind !== 'file') announceLocalFile();
        checkFileMatch(); renderSections();
      });
    });
    function announceLocalFile() {
      if (!localFile) return;
      send({ type: 'media', kind: 'file', id: localFileId, name: localFile.name.slice(0, 200), duration: isFinite(video.duration) && video.duration > 0 ? video.duration : 0 });
    }
    $('fileReplaceBtn').onclick = function () { announceLocalFile(); $('fileReplace').classList.add('hidden'); };
    function checkFileMatch() {
      var w = $('fileWarn');
      $('fileReplace').classList.toggle('hidden', !(localFileId && roomMedia && roomMedia.kind === 'file' && roomMedia.id !== localFileId && !viewing));
      if (viewing) { w.classList.add('hidden'); return; }
      if (!roomMedia || roomMedia.kind !== 'file') { w.classList.add('hidden'); return; }
      if (!localFileId) { w.textContent = 'Room is watching "' + roomMedia.name + '". Choose the same file on this device.'; w.classList.remove('hidden'); return; }
      var msgs = [];
      if (roomMedia.id !== localFileId) msgs.push('Your file differs from the room file "' + roomMedia.name + '".');
      if (roomMedia.duration && video.duration && Math.abs(roomMedia.duration - video.duration) > 1) msgs.push('Duration differs (' + fmt(video.duration) + ' vs ' + fmt(roomMedia.duration) + ').');
      if (msgs.length) { w.textContent = msgs.join(' ') + ' Sync may be off.'; w.classList.remove('hidden'); } else w.classList.add('hidden');
    }

    // ---------- Viewing a file streamed from another device (v2 relay, protocol 'shared') ----------
    function showShareStatus(msg) { var e = $('shareStatus'); e.textContent = msg; e.classList.remove('hidden'); }
    function hideShareStatus() { $('shareStatus').classList.add('hidden'); $('bufInfo').classList.add('hidden'); }
    function onSharedFile(m) {
      if (!m || !m.fileId) {
        if (viewing) {
          viewing = null; suppress(400); video.pause();
          showShareStatus('The device stream has ended.');
          $('bufInfo').classList.add('hidden');
        }
        return;
      }
      if (!m.url) m.url = '/stream/' + ROOM + '/' + m.fileId;
      if (viewing && viewing.fileId === m.fileId && video.src) return;
      if (m.hostName) sharedHostName = m.hostName; else if (m.hostId) sharedHostName = memberName(m.hostId);
      viewing = { fileId: m.fileId, name: m.name, url: m.url };
      if (mode !== 'file') setMode('file');
      if (video.src && video.src.indexOf('blob:') === 0) URL.revokeObjectURL(video.src);
      localFileId = null; checkFileMatch();
      video.preload = 'auto';
      video.src = m.url + (m.url.indexOf('?') < 0 ? '?' : '&') + 'k=' + encodeURIComponent(myToken || '');
      video.load();
      showShareStatus('Streaming "' + (m.name || 'movie') + '" from ' + (sharedHostName || 'the host') + "'s device.");
    }
    setInterval(function () {
      var b = $('bufInfo');
      if (!viewing || !video.src) { b.classList.add('hidden'); return; }
      var t = video.currentTime, ahead = 0, r = video.buffered;
      for (var i = 0; i < r.length; i++) if (r.start(i) <= t + 0.5 && r.end(i) > t) ahead = r.end(i) - t;
      lastAhead = ahead;
      b.textContent = 'Buffered ahead: ' + Math.round(ahead) + 's' + (bufPaused ? ' — buffering, room paused…' : Date.now() < bufCatchUpUntil ? ' — catching up…' : ahead < 5 && !video.paused ? ' (loading…)' : '');
      b.classList.remove('hidden');
      // v2.2 buffering auto-pause/resume: keep the room together instead of stuttering
      var dur = video.duration, nearEnd = dur && isFinite(dur) && t + ahead >= dur - 0.5;
      if (bufPaused && Date.now() - bufPausedAt > 15000) {
        bufPaused = false; bufCatchUpUntil = Date.now() + 60000;
        if (roomState && !roomState.playing) {
          send({ type: 'control', action: 'play', t: video.currentTime, rate: video.playbackRate });
          roomState = { playing: true, t: video.currentTime, rate: video.playbackRate, at: serverNow() };
          suppress(400); filePlayer.play();
        }
      } else if (!bufPaused && Date.now() < bufCatchUpUntil) {
        if (ahead >= 8 || nearEnd) bufCatchUpUntil = 0;
      } else if (!bufPaused && roomState && roomState.playing && ahead < 2 && !nearEnd && video.readyState >= 1 && !video.seeking) {
        bufPaused = true; bufPausedAt = Date.now(); send({ type: 'control', action: 'pause', t: t, rate: video.playbackRate });
        roomState = { playing: false, t: t, rate: video.playbackRate, at: serverNow() };
        suppress(400); video.pause(); toast('Buffering… paused the room for you');
        send({ type: 'chat', text: '⏳ Buffering for ' + myName + '…' });
      } else if (bufPaused && (ahead >= 8 || nearEnd)) {
        bufPaused = false;
        if (roomState && !roomState.playing) {
          send({ type: 'control', action: 'play', t: video.currentTime, rate: video.playbackRate });
          suppress(400); filePlayer.play();
        }
      }
    }, 1000);
    var lastAhead = 0, bufPaused = false, bufPausedAt = 0, bufCatchUpUntil = 0;
    function bufAhead() { return viewing ? Math.round(lastAhead * 10) / 10 : undefined; }
    video.addEventListener('error', function () {
      if (!video.src) return;
      var name = (viewing && viewing.name) || (localFile && localFile.name) || '';
      var ios = /iP(hone|ad|od)/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
      var w = $('fileWarn');
      w.textContent = 'This video can\'t play on this device' + (/\.(mkv|avi|wmv)$/i.test(name) || ios ? ' (MKV/HEVC often fail on iPhone)' : '') + '. Try an MP4 (H.264/AAC) file.';
      w.classList.remove('hidden');
    });

    // YouTube
    // Link parsing: a bare 11-char ID, or a URL on a YouTube host. Other hosts never route to YouTube.
    var YT_HOSTS = /^(?:(?:www|m|music)\.)?youtube(?:-nocookie)?\.com$/i;
    function parseLink(u) {
      u = (u || '').trim(); if (!u) return null;
      if (/^[\w-]{11}$/.test(u)) return { yt: u };
      var url;
      try { url = new URL(/^[a-z][a-z\d+.-]*:/i.test(u) ? u : 'https://' + u); } catch (e) { return null; }
      if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
      var host = url.hostname.toLowerCase(), id = null, m;
      if (host === 'youtu.be' || host === 'www.youtu.be') id = url.pathname.split('/')[1] || null;
      else if (YT_HOSTS.test(host)) {
        if (url.pathname === '/watch') id = url.searchParams.get('v');
        else if ((m = url.pathname.match(/^\/(?:embed|shorts|live|v)\/([^/?#]+)/))) id = m[1];
      }
      if (id && /^[\w-]{11}$/.test(id)) return { yt: id };
      if (!/\./.test(host) && host !== 'localhost') return null;
      return { url: url.href };
    }
    function ytId(u) { var r = parseLink(u); return r && r.yt ? r.yt : null; }
    function loadYtApi(cb) {
      if (window.YT && window.YT.Player) return cb();
      ytPending = cb;
      if (ytApiLoaded) return; ytApiLoaded = true;
      window.onYouTubeIframeAPIReady = function () { var c = ytPending; ytPending = null; if (c) c(); };
      var s = document.createElement('script'); s.src = 'https://www.youtube.com/iframe_api'; document.head.appendChild(s);
    }
    function ytLoad(id) {
      loadYtApi(function () {
        renderLink();
        if (yt) { if (yt.getVideoData && yt.getVideoData().video_id === id) return; ytLastWall = 0; yt.cueVideoById(id); return; }
        yt = new YT.Player('ytPlayer', {
          videoId: id, playerVars: { playsinline: 1, rel: 0, modestbranding: 1 },
          events: {
            onReady: function () { ytReady = true; if (roomState && mode === 'youtube') applyState(roomState); },
            onStateChange: function (e) {
              if (mode !== 'youtube') return;
              if (e.data === 1) { if (!roomState || !roomState.playing || Math.abs(yt.getCurrentTime() - expected()) > 1) sendControl('play'); }
              else if (e.data === 2) { if (!roomState || roomState.playing) sendControl('pause'); }
              else if (e.data === 5 && roomState) applyState(roomState);
              ytLastT = yt.getCurrentTime(); ytLastWall = Date.now();
            },
            onPlaybackRateChange: function () { onRateChange(ytPlayer); }
          }
        });
      });
    }
    // YT has no seek event: detect jumps by polling
    setInterval(function () {
      if (mode !== 'youtube' || !ytPlayer.ready()) return;
      var t = yt.getCurrentTime(), now = Date.now();
      if (ytLastWall) {
        var predicted = ytPlayer.playing() ? ytLastT + (now - ytLastWall) / 1000 * yt.getPlaybackRate() : ytLastT;
        if (Math.abs(t - predicted) > 1.5 && !suppressed()) sendControl('seek');
      }
      ytLastT = t; ytLastWall = now;
    }, 500);

    // ---------- v3 Movie: Mac-hosted HLS ----------
    var hv = $('hlsVideo'), hls = null, hlsId = null, mvBufPaused = false, mvAhead = 0, mvBufPausedAt = 0, mvCatchUpUntil = 0;
    var BUF_WATCHDOG = 15000;
    var mvStats = { loadAt: 0, ttff: undefined, seekAt: 0, seekMs: undefined, stalls: 0 };
    var IOS = /iP(hone|ad|od)/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
    var moviePlayer = {
      ready: function () { return !!hlsId && hv.readyState >= 1; },
      time: function () { return hv.currentTime; },
      playing: function () { return !hv.paused && !hv.ended; },
      play: function () { var p = hv.play(); if (p && p.catch) p.catch(function () { toast('Tap play to join playback.'); }); },
      pause: function () { hv.pause(); },
      seek: function (t) { mvStats.seekAt = performance.now(); hv.currentTime = t; },
      seeking: function () { return hv.seeking; },
      rate: function (r) { if (r == null) return hv.playbackRate; hv.playbackRate = r; },
      duration: function () { return hv.duration; }
    };
    function mvStatus(t) { $('movieStatus').textContent = t || ''; }
    function mvWarn(t) { var w = $('movieWarn'); w.textContent = t || ''; w.classList.toggle('hidden', !t); }
    function authHeaders(json) { var h = { 'X-Member-Token': myToken || '' }; if (json) h['Content-Type'] = 'application/json'; return h; }
    function apiBase() { return '/api/rooms/' + ROOM; }
    hv.addEventListener('play', function () { if (mode === 'movie') sendControl('play'); });
    hv.addEventListener('pause', function () { if (mode === 'movie' && !hv.ended) sendControl('pause'); });
    hv.addEventListener('seeking', function () { if (mode === 'movie') onUserSeeking(); });
    hv.addEventListener('ratechange', function () { if (mode === 'movie') onRateChange(moviePlayer); });
    hv.addEventListener('loadedmetadata', function () {
      // late join: jump to where the room is before playing (e.g. joins at 1:20:00)
      if (mode === 'movie' && roomState && roomMedia && roomMedia.kind === 'hls' && roomMedia.id === hlsId) applyState(roomState);
      if (!hls) setBadge(hv.videoHeight ? hv.videoHeight + 'p' : 'auto');
    });
    // Portrait videos get a portrait player box (capped to the screen height) instead of a tiny picture in 16:9.
    function fitBox(box, v) {
      if (!box) return;
      var portrait = v.videoWidth > 0 && v.videoHeight > v.videoWidth * 1.05;
      box.classList.toggle('portrait', portrait);
      if (portrait) box.style.setProperty('--ar', String(v.videoWidth / v.videoHeight));
    }
    hv.addEventListener('loadedmetadata', function () { fitBox($('movieBox'), hv); });
    hv.addEventListener('emptied', function () { var b = $('movieBox'); if (b) b.classList.remove('portrait'); });
    video.addEventListener('loadedmetadata', function () { fitBox($('fileBox'), video); });
    video.addEventListener('emptied', function () { var b = $('fileBox'); if (b) b.classList.remove('portrait'); });
    hv.addEventListener('playing', function () {
      var now = performance.now();
      if (mvStats.ttff === undefined && mvStats.loadAt) mvStats.ttff = Math.round(now - mvStats.loadAt);
      if (mvStats.seekAt) { mvStats.seekMs = Math.round(now - mvStats.seekAt); mvStats.seekAt = 0; }
    });
    hv.addEventListener('waiting', function () { if (!hv.seeking && mvStats.ttff !== undefined) mvStats.stalls++; });
    hv.addEventListener('resize', function () { if (!hls && hv.videoHeight) setBadge(hv.videoHeight + 'p'); });
    hv.addEventListener('error', function () { if (hlsId && !hls) mvWarn('This movie could not play on this device.'); });
    function setBadge(txt) { var b = $('qBadge'); b.textContent = txt; b.classList.remove('hidden'); }
    function destroyHls() {
      if (hls) { try { hls.destroy(); } catch (e) {} hls = null; }
      try { hv.pause(); hv.removeAttribute('src'); hv.load(); } catch (e) {}
      hlsId = null; mvBufPaused = false; mvCatchUpUntil = 0; $('qBadge').classList.add('hidden');
      var q = $('qSelect'); q.classList.add('hidden'); q.length = 1;
    }
    function loadHls(m) {
      if (hlsId === m.id && (hls || hv.src)) return;
      destroyHls(); mvWarn('');
      hlsId = m.id;
      mvStats = { loadAt: performance.now(), ttff: undefined, seekAt: 0, seekMs: undefined, stalls: 0 };
      var url = (m.url || '') + ((m.url || '').indexOf('?') < 0 ? '?' : '&') + 'k=' + encodeURIComponent(myToken || '');
      var start = roomState ? Math.max(0, expected() || 0) : 0;
      mvStatus('Now showing "' + (m.name || 'movie') + '"');
      var native = hv.canPlayType('application/vnd.apple.mpegurl');
      if ((IOS && native) || !(window.Hls && Hls.isSupported())) {
        if (!native) return mvWarn('This browser cannot play HLS streams.');
        hv.preload = 'auto'; hv.src = url; hv.load();
        setBadge('auto'); return;
      }
      hls = new Hls({
        maxBufferLength: 120, maxMaxBufferLength: 300, backBufferLength: 300,
        startLevel: 0,            // fast start at 360p; ABR (auto) climbs from there
        startPosition: start,     // late join lands at the room's position
        capLevelToPlayerSize: false, enableWorker: true
      });
      hls.on(Hls.Events.MANIFEST_PARSED, function (e, d) {
        var q = $('qSelect'); q.length = 1;
        d.levels.forEach(function (l, i) { var o = document.createElement('option'); o.value = i; o.textContent = l.height + 'p'; q.appendChild(o); });
        q.value = '-1'; q.classList.toggle('hidden', d.levels.length < 2);
      });
      hls.on(Hls.Events.LEVEL_SWITCHED, function (e, d) {
        var l = hls && hls.levels[d.level]; if (!l) return;
        setBadge(l.height + 'p' + (hls.autoLevelEnabled ? ' · auto' : ''));
      });
      hls.on(Hls.Events.ERROR, function (e, d) {
        if (!d.fatal || !hls) return;
        if (d.type === Hls.ErrorTypes.NETWORK_ERROR) { mvStatus('Connection interrupted. Retrying…'); hls.startLoad(); }
        else if (d.type === Hls.ErrorTypes.MEDIA_ERROR) hls.recoverMediaError();
        else { mvWarn('Playback failed. Try reloading the page.'); destroyHls(); }
      });
      hls.loadSource(url); hls.attachMedia(hv);
    }
    $('qSelect').onchange = function () {
      if (!hls) return; var v = Number(this.value);
      hls.currentLevel = v;  // -1 = auto ABR
      if (v < 0) setBadge('auto'); else setBadge(hls.levels[v].height + 'p');
    };
    function mvSample() {
      if (mode !== 'movie' || !hlsId) return {};
      return { buf: Math.round(mvAhead * 10) / 10, timeToFirstFrameMs: mvStats.ttff, seekToPlayMs: mvStats.seekMs, stallCount: mvStats.stalls };
    }
    // v2.2 buffering auto-pause applies to the HLS stream too
    setInterval(function () {
      if (mode !== 'movie' || !hlsId || hv.readyState < 1) return;
      var t = hv.currentTime, ahead = 0, r = hv.buffered;
      for (var i = 0; i < r.length; i++) if (r.start(i) <= t + 0.5 && r.end(i) > t) ahead = r.end(i) - t;
      mvAhead = ahead;
      var dur = hv.duration, nearEnd = dur && isFinite(dur) && t + ahead >= dur - 0.5;
      if (mvBufPaused && Date.now() - mvBufPausedAt > BUF_WATCHDOG) {
        // Bug 6: never hold the room for one slow member forever; let the room go on and catch up.
        mvBufPaused = false; mvCatchUpUntil = Date.now() + 60000; mvStatus('Catching up…');
        if (roomState && !roomState.playing) {
          send({ type: 'control', action: 'play', t: hv.currentTime, rate: hv.playbackRate });
          roomState = { playing: true, t: hv.currentTime, rate: hv.playbackRate, at: serverNow() };
          suppress(400); moviePlayer.play();
        }
      } else if (!mvBufPaused && Date.now() < mvCatchUpUntil) {
        if (ahead >= 8 || nearEnd) { mvCatchUpUntil = 0; mvStatus(''); }
      } else if (!mvBufPaused && roomState && roomState.playing && ahead < 2 && !nearEnd && !hv.seeking) {
        mvBufPaused = true; mvBufPausedAt = Date.now(); send({ type: 'control', action: 'pause', t: t, rate: hv.playbackRate });
        roomState = { playing: false, t: t, rate: hv.playbackRate, at: serverNow() };
        suppress(400); hv.pause(); mvStatus('Buffering… paused the room for you');
        send({ type: 'chat', text: '⏳ Buffering for ' + myName + '…' });
      } else if (mvBufPaused && (ahead >= 8 || nearEnd)) {
        mvBufPaused = false; mvStatus('');
        if (roomState && !roomState.playing) {
          send({ type: 'control', action: 'play', t: hv.currentTime, rate: hv.playbackRate });
          roomState = { playing: true, t: hv.currentTime, rate: hv.playbackRate, at: serverNow() };
          suppress(400); moviePlayer.play();
        }
      }
    }, 1000);

    // From the Mac: the button only shows when the Mac's movies folder has videos.
    function macUi(state) {   // loading | ready | empty | error
      $('macState').textContent = state === 'loading' ? 'Looking for videos on the Mac…' : '';
      $('macState').classList.toggle('hidden', state !== 'loading');
      $('macErr').classList.toggle('hidden', state !== 'error');
      if (state !== 'ready') $('macListBtn').classList.add('hidden');
      $('macEmpty').classList.toggle('hidden', state !== 'empty');
    }
    var macLoaded = false;
    function loadMacList(open) {
      if (!myToken) return;
      var ul = $('macList');
      if (!macLoaded || open) macUi('loading');
      fetch(apiBase() + '/movies', { headers: authHeaders(), cache: 'no-store' }).then(function (r) { if (!r.ok) throw r; return r.json(); }).then(function (j) {
        macLoaded = true; macUi(j.movies.length ? 'ready' : 'empty');
        ul.innerHTML = '';
        var none = !j.movies.length;
        $('macListBtn').classList.toggle('hidden', none); $('macEmpty').classList.toggle('hidden', !none);
        if (none) ul.classList.add('hidden');
        j.movies.forEach(function (name) {
          var li = document.createElement('li'), b = document.createElement('button'); b.className = 'btn'; b.textContent = name;
          b.onclick = function () { ul.classList.add('hidden'); pickMac(name); };
          li.appendChild(b); ul.appendChild(li);
        });
        if (open && !none) ul.classList.remove('hidden');
      }).catch(function () { macLoaded = false; macUi('error'); ul.classList.add('hidden'); });
    }
    $('macRetry').onclick = function () { loadMacList(true); };
    $('macListBtn').onclick = function () {
      var ul = $('macList');
      if (!ul.classList.contains('hidden')) ul.classList.add('hidden'); else loadMacList(true);
    };
    function pickMac(name) {
      mvStatus('Preparing "' + name + '"…');
      fetch(apiBase() + '/movies', { method: 'POST', headers: authHeaders(true), body: JSON.stringify({ name: name }), cache: 'no-store' })
        .then(function (r) { if (!r.ok) throw r; return r.json(); })
        .then(function (j) { if (j.media) onMedia(j.media); })
        .catch(function (r) { mvStatus(''); toast(r && r.status === 422 ? 'This file isn’t a playable video.' : r && r.status === 503 ? 'The Mac needs FFmpeg to prepare this video.' : 'Couldn’t start the video. Try again.'); });
    }

    // Upload from this device (resumable, 8 MiB parts)
    var upload = null; // {file, id, cancelled}
    $('uploadInput').addEventListener('change', function () {
      var f = this.files && this.files[0]; this.value = ''; if (!f) return;
      cancelUpload();
      startUpload(f);
    });
    // A superseded upload is aborted and every callback checks it is still the current one.
    function cancelUpload() {
      if (upload) { upload.cancelled = true; (upload.xhrs || []).forEach(function (x) { try { x.abort(); } catch (e) {} }); }
      upload = null;
    }
    function upLive(u) { return u && !u.cancelled && upload === u; }
    $('upCancel').onclick = function () { cancelUpload(); $('upBox').classList.add('hidden'); mvStatus('Upload cancelled'); toast('Upload cancelled'); };
    function upUi(done, total, note) {
      $('upBox').classList.remove('hidden'); $('upBar').value = total ? done / total : 0;
      $('upText').textContent = Math.floor(total ? done / total * 100 : 0) + '% of ' + (total / 1048576).toFixed(0) + ' MB' + (note ? ' — ' + note : '');
    }
    function startUpload(f, prevId) {
      var u = upload = { file: f, id: prevId, cancelled: false, tries: 0 };
      upUi(0, f.size, 'Starting upload… (Wi-Fi is fastest)');
      var body = { name: f.name, size: f.size }; if (prevId) body.uploadId = prevId;
      fetch(apiBase() + '/upload', { method: 'POST', headers: authHeaders(true), body: JSON.stringify(body), cache: 'no-store' })
        .then(function (r) { if (!r.ok) throw r; return r.json(); })
        .then(function (st) { if (!upLive(u)) return; u.id = st.uploadId; runParts(u, st); })
        .catch(function (r) {
          if (!upLive(u)) return;
          // The room was wiped (e.g. everyone left too long): start this file again from scratch.
          if (r && r.status === 404 && u.id) { u.id = undefined; return retryUpload(u); }
          retryUpload(u, r && r.status === 507 ? 'The upload exceeds 8 GB or the Mac is low on storage.' : null); });
    }
    function retryUpload(u, fatal) {
      if (!upLive(u)) return;
      if (fatal || ++u.tries > 8) { upload = null; $('upBox').classList.add('hidden'); return toast(fatal || 'Upload interrupted. Select the same file to resume.'); }
      upUi(Number($('upBar').value) * u.file.size, u.file.size, 'Connection interrupted. Retrying…');
      setTimeout(function () { if (!u.cancelled && upload === u) startUpload(u.file, u.id); }, Math.min(15000, 1000 * Math.pow(2, u.tries)));
    }
    function runParts(u, st) {
      var have = {}; st.received.forEach(function (n) { have[n] = 1; });
      // The last part first (MP4 index), then in order, so playback can start while uploading.
      var todo = []; if (!have[st.parts - 1]) todo.push(st.parts - 1);
      for (var n = 0; n < st.parts - 1; n++) if (!have[n]) todo.push(n);
      var started = false;
      var partSize = st.partSize, inflight = {}, doneBytes = st.received.length * partSize, failed = false, active = 0;
      if (st.media) { started = true; if (!todo.length) return uploadDone(u, st.media); onMedia(st.media); }
      function progress() {
        if (!upLive(u)) return; var b = doneBytes; for (var k in inflight) b += inflight[k]; upUi(Math.min(b, u.file.size), u.file.size, started ? 'Uploading during playback. Keep this page open.' : ''); }
      function next() {
        if (!upLive(u) || failed) return;
        if (!todo.length) { if (!active) { if (started) uploadDone(u, null); else mvStatus('Upload complete. Preparing playback…'); } return; }
        var n = todo.shift(); active++;
        var xhr = new XMLHttpRequest();
        xhr.open('PUT', apiBase() + '/upload/' + encodeURIComponent(u.id) + '?part=' + n);
        xhr.setRequestHeader('X-Member-Token', myToken || '');
        xhr.setRequestHeader('Content-Type', 'application/octet-stream');
        xhr.upload.onprogress = function (e) { inflight[n] = e.loaded; progress(); };
        xhr.onload = function () {
          active--; delete inflight[n];
          if (!upLive(u)) return;
          if (xhr.status !== 200) { if (xhr.status === 409) { todo.push(n); return setTimeout(next, 500); } failed = true; return retryUpload(u); }
          doneBytes += Math.min(partSize, u.file.size - n * partSize); progress(); u.tries = 0;
          var j = null; try { j = JSON.parse(xhr.responseText); } catch (e) {}
          if (j && j.media && !started) { started = true; onMedia(j.media); }
          if (j && j.media && !todo.length && !active) return uploadDone(u, null);
          next();
        };
        xhr.onerror = xhr.ontimeout = function () { active--; delete inflight[n]; if (upLive(u) && !failed) { failed = true; retryUpload(u); } };
        xhr.send(u.file.slice(n * partSize, Math.min(u.file.size, (n + 1) * partSize)));
        u.xhrs = (u.xhrs || []).concat(xhr);
      }
      for (var k = 0; k < 4; k++) next(); // 4 parts in flight: fills a phone's upload link
    }
    function uploadDone(u, media) {
      if (!upLive(u)) return;
      upload = null;
      $('upBox').classList.add('hidden'); mvStatus('Upload complete'); if (media) onMedia(media);
    }

    // ---------- Share Tab: WebRTC tab capture + extension bridge ----------
    var ICE = [{ urls: 'stun:stun.cloudflare.com:3478' }];
    var tv = $('tabVideo'), canCapture = !!(navigator.mediaDevices && navigator.mediaDevices.getDisplayMedia);
    var tabStream = null;      // host: captured MediaStream
    var tabPcs = {};           // host: memberId -> {pc, g}
    var tabView = null;        // viewer: {host, pc, g}
    var tabPos = { t: 0, playing: false, rx: 0 }, tabDur = 0, sentDur = 0;
    var extOk = false, extCmd = {}, extTimer = null, rtcSeq = 0, rtcIn = {}, rtcQ = [];
    if (!canCapture) $('tabHostBox').classList.add('hidden');   // phones: no getDisplayMedia
    function tabStatus(t) { $('tabStatus').textContent = t || ''; }
    // Signalling goes through the WebSocket. SDP can exceed the server's JSON limit, so payloads are split
    // into pieces; sends are paced to stay under the server's message rate limit.
    function sendRtc(to, obj) {
      var str = JSON.stringify(obj), id = ++rtcSeq, n = Math.ceil(str.length / 1500) || 1;
      for (var i = 0; i < n; i++) rtcQ.push({ type: 'rtc', to: to, data: { id: id, i: i, n: n, s: str.slice(i * 1500, (i + 1) * 1500) } });
    }
    // Only dequeue while the socket is open: signalling sent into a reconnect gap used to vanish.
    setInterval(function () { for (var k = 0; k < 2 && rtcQ.length && ws && ws.readyState === 1; k++) send(rtcQ.shift()); }, 200);
    // Bug 4: after a reconnect every member has a new id. Drop signalling for the old ids and renegotiate.
    function resetTabSignalling() { rtcQ.length = 0; rtcIn = {}; tabWantAt = 0; }
    var tabWantAt = 0;
    function wantTab(force) {
      if (!roomMedia || roomMedia.kind !== 'tab' || tabStream || (me && roomMedia.id === me.id)) return;
      var live = tabView && tabView.host === roomMedia.id && ['failed', 'closed', 'disconnected'].indexOf(tabView.pc.connectionState) < 0 &&
        (tabView.pc.connectionState === 'connected' || Date.now() - tabView.at < 10000);
      if (live || (!force && Date.now() - tabWantAt < 5000)) return;
      tabWantAt = Date.now(); sendRtc(roomMedia.id, { want: 1 });
    }
    setInterval(function () { if (ws && ws.readyState === 1) wantTab(false); }, 2500);
    function onRtc(m) {
      var d = m.data; if (!d || typeof d.s !== 'string') return;
      var key = m.from + ':' + d.id, buf = rtcIn[key] = rtcIn[key] || [];
      buf[d.i] = d.s;
      for (var i = 0; i < d.n; i++) if (buf[i] == null) return;
      delete rtcIn[key];
      var obj; try { obj = JSON.parse(buf.join('')); } catch (e) { return; }
      if (tabStream) hostRtc(m.from, obj); else viewerRtc(m.from, obj);
    }
    function batchIce(pc, to, g) {
      var pend = [], timer = null;
      pc.onicecandidate = function (e) {
        if (!e.candidate) return;
        pend.push(e.candidate.toJSON ? e.candidate.toJSON() : e.candidate);
        if (!timer) timer = setTimeout(function () { timer = null; var c = pend; pend = []; sendRtc(to, { g: g, ice: c }); }, 250);
      };
    }
    function chain(entry, fn) { entry.q = (entry.q || Promise.resolve()).then(fn).catch(function () {}); }

    var tabLock = null;
    // Host
    function startTab() {
      if (!canCapture) return;
      if (!ws || ws.readyState !== 1) return toast('Wait for the room to reconnect.');
      navigator.mediaDevices.getDisplayMedia({ video: { frameRate: 30, height: { ideal: 1080 } },
        // Silent on the Mac: the movie plays on the phones, so the host can watch from their phone too.
        audio: { suppressLocalAudioPlayback: true }, systemAudio: 'exclude' }).then(function (stream) {
        if (tabStream) stopTab(true);
        tabStream = stream;
        var vt = stream.getVideoTracks()[0];
        if (vt) vt.addEventListener('ended', function () { if (tabStream === stream) stopTab(); });
        // A movie, not a document: keep motion smooth instead of keeping text sharp.
        if (vt && 'contentHint' in vt) vt.contentHint = 'motion';
        tabFill(true); $('tabFillBtn').classList.remove('hidden');
        if (!stream.getAudioTracks().length) { toast('No sound is being shared. Stop, share again and switch on "Share tab audio".', 8000); tabStatus('⚠ No sound: stop and share again with "Share tab audio" on.'); }
        tv.srcObject = stream; tv.muted = true; tv.play().catch(function () {});
        $('tabShareBtn').classList.add('hidden'); $('tabStopBtn').classList.remove('hidden'); $('tabViewer').classList.add('hidden'); $('tabShareHint').classList.add('hidden');
        $('siteUrl').value = '';
        tabStatus('Sharing your tab. The Mac stays silent. Keep this Mac awake with the lid open (tip: run caffeinate -d in Terminal).');
        if (!stream.getAudioTracks().length) tabStatus('⚠ No sound is being shared: stop, share again and switch on "Share tab audio".');
        if (navigator.wakeLock) navigator.wakeLock.request('screen').then(function (l) { tabLock = l; }, function () {});
        if (mode !== 'tab') setMode('tab'); else renderLink();
        announceTab();
        clearTimeout(extTimer);
        extTimer = setTimeout(function () { if (tabStream && !extOk) $('tabExtNote').classList.remove('hidden'); }, 2000);
      }, function () { tabStatus('Tab sharing was cancelled.'); });
    }
    function announceTab() {
      if (!tabStream) return;
      var vt = tabStream.getVideoTracks()[0];
      send({ type: 'tab-share', live: true, name: ((vt && vt.label) || 'Shared tab').slice(0, 200) });
      Object.keys(tabPcs).forEach(closeHostPc);
      members.forEach(function (x) { if (me && x.id !== me.id) offerTo(x.id); });
    }
    function closeHostPc(id) { var e = tabPcs[id]; if (e) { try { e.pc.close(); } catch (er) {} delete tabPcs[id]; } }
    function offerTo(id) {
      closeHostPc(id);
      var pc = new RTCPeerConnection({ iceServers: ICE }), e = tabPcs[id] = { pc: pc, g: ++rtcSeq };
      tabStream.getTracks().forEach(function (tr) { pc.addTrack(tr, tabStream); });
      applyQuality(id, pc);
      batchIce(pc, id, e.g);
      pc.onconnectionstatechange = function () { if (pc.connectionState === 'failed' && tabPcs[id] === e) offerTo(id); };
      chain(e, function () {
        return pc.createOffer().then(function (o) { return pc.setLocalDescription(o); })
          .then(function () { sendRtc(id, { g: e.g, sdp: pc.localDescription }); if (tabDur) sendRtc(id, { dur: tabDur }); });
      });
    }
    function hostRtc(from, d) {
      if (d.want) return offerTo(from);
      if (d.q) { tabQ[from] = d.q; var eq = tabPcs[from]; if (eq) applyQuality(from, eq.pc); return; }
      var e = tabPcs[from]; if (!e || d.g !== e.g) return;
      if (d.sdp && d.sdp.type === 'answer') chain(e, function () { return e.pc.setRemoteDescription(d.sdp); });
      if (d.ice) chain(e, function () { return Promise.all(d.ice.map(function (c) { return e.pc.addIceCandidate(c).catch(function () {}); })); });
    }
    function syncTabPeers() {
      if (!tabStream) return;
      var ids = members.map(function (x) { return x.id; });
      Object.keys(tabPcs).forEach(function (id) { if (ids.indexOf(id) < 0) closeHostPc(id); });
      ids.forEach(function (id) { if (me && id !== me.id && !tabPcs[id]) offerTo(id); });
    }
    function stopTab(quiet) {
      if (!tabStream) return;
      var s = tabStream; tabStream = null;
      s.getTracks().forEach(function (tr) { try { tr.stop(); } catch (e) {} });
      Object.keys(tabPcs).forEach(closeHostPc);
      if (!quiet) send({ type: 'tab-share', live: false });
      tv.srcObject = null; clearTimeout(extTimer); $('tabExtNote').classList.add('hidden');
      $('tabStopBtn').classList.add('hidden'); if (canCapture) { $('tabShareBtn').classList.remove('hidden'); $('tabShareHint').classList.remove('hidden'); }
      if (tabLock) { tabLock.release().catch(function () {}); tabLock = null; }
      tabFill(false); $('tabFillBtn').classList.add('hidden');
      tabStatus('Tab sharing stopped.'); renderLink();
    }
    $('tabShareBtn').onclick = startTab;
    $('tabStopBtn').onclick = function () { stopTab(); };

    // Host: "Show only the video" makes the movie fill its tab, so viewers see just the movie.
    var tabFilled = false;
    function tabFill(on) {
      tabFilled = on;
      window.postMessage({ source: 'bw-page', kind: 'command', action: 'fill', on: on }, location.origin);
      var b = $('tabFillBtn'); b.setAttribute('aria-pressed', String(on));
      b.textContent = on ? 'Showing Only the Video' : 'Show Only the Video';
    }
    $('tabFillBtn').onclick = function () { tabFill(!tabFilled); };
    // Host: each viewer picks a quality; it sets that viewer's bitrate and resolution only.
    var tabQ = {}, QUALITY = { auto: [4e6, 0], high: [8e6, 0], medium: [2.5e6, 720], saver: [8e5, 480] };
    function applyQuality(id, pc) {
      var q = QUALITY[tabQ[id]] || QUALITY.auto;
      pc.getSenders().forEach(function (sn) {
        if (!sn.track || sn.track.kind !== 'video') return;
        var h = (sn.track.getSettings && sn.track.getSettings().height) || 1080;
        var p = sn.getParameters(); if (!p.encodings || !p.encodings.length) p.encodings = [{}];
        p.encodings[0].maxBitrate = q[0];
        p.encodings[0].scaleResolutionDownBy = q[1] && h > q[1] ? h / q[1] : 1;
        p.degradationPreference = 'balanced';
        sn.setParameters(p).catch(function () {});
      });
    }

    // Host page <-> extension bridge
    function extPost(action, t) {
      extCmd[action] = Date.now();
      window.postMessage({ source: 'bw-page', kind: 'command', action: action, t: t }, location.origin);
    }
    function tabApplyState(st) {   // someone else changed playback: drive the real <video> in the shared tab
      if (!(tabStream || siteOn()) || !extOk || !st) return;
      var exp = expected(st);
      if (Math.abs(tabPos.t + (tabPos.playing ? (Date.now() - tabPos.rx) / 1000 : 0) - exp) > 1.5) extPost('seek', exp);
      if (st.playing !== tabPos.playing) extPost(st.playing ? 'play' : 'pause');
    }
    window.addEventListener('message', function (e) {
      var d = e.data;
      if (e.source !== window || !d || d.source !== 'bw-ext') return;
      if (d.kind === 'hello') { extOk = true; $('tabExtNote').classList.add('hidden'); renderSite(); return; }
      if (!(tabStream || siteOn()) || !isFinite(d.t) || d.t < 0) return;
      tabPos = { t: d.t, playing: !!d.playing, rx: Date.now() };
      if (isFinite(d.duration) && d.duration > 0) tabDur = d.duration;
      if (d.kind === 'position') {
        send({ type: 'position', t: d.t, playing: !!d.playing });
        if (tabDur && Math.abs(tabDur - sentDur) > 1) { sentDur = tabDur; Object.keys(tabPcs).forEach(function (id) { sendRtc(id, { dur: tabDur }); }); }
      } else if (d.kind === 'event' && ['play', 'pause', 'seek'].indexOf(d.action) >= 0) {
        // echo of a command we just applied: ignore
        if (Date.now() - (extCmd[d.action] || 0) < 1500) { delete extCmd[d.action]; return; }
        send({ type: 'control', action: d.action, t: d.t, rate: 1 });
        roomState = { playing: d.action === 'play' ? true : d.action === 'pause' ? false : !!d.playing, t: d.t, rate: 1, at: serverNow() };
      }
    });

    // ---------- Watch Together on a Site (no screen sharing) ----------
    // Every member plays the movie page in their own Chrome tab; the extension drives it from room state,
    // and its play/pause/seek events become room controls (same code path as the Share Tab host).
    // Never overwrite the link box while someone is typing in it.
    function setLinkBox(v) { var i = $('siteUrl'); if (document.activeElement !== i) i.value = v; }
    var linkEditing = false;
    var TOUCH = matchMedia('(pointer:coarse)').matches && !matchMedia('(pointer:fine)').matches;
    $('siteChangeBtn').onclick = function () { linkEditing = true; renderSite(); $('siteUrl').value = ''; $('siteUrl').focus(); };
    function siteOn() { return !!(roomMedia && roomMedia.kind === 'site'); }
    function renderSite() {
      var on = siteOn();
      $('siteActive').classList.toggle('hidden', !on);
      // One primary action once a site is active: the form hides behind Change Link.
      $('linkForm').classList.toggle('hidden', on && !linkEditing);
      if (!on) { linkEditing = false; return; }
      $('siteName').textContent = roomMedia.name || roomMedia.url;
      // Phones can never install the extension: never tell them to.
      $('siteExtNote').classList.toggle('hidden', extOk || TOUCH);
      $('sitePhoneNote').classList.toggle('hidden', !TOUCH);
      var fresh = Date.now() - tabPos.rx < 4000;
      $('siteSyncState').textContent = !extOk ? '' : fresh ? '✓ Your movie tab is in sync.' : 'Start the movie in its tab once so the extension finds it.';
    }
    function onSiteMedia(m) {
      setMode('tab');
      setLinkBox(m.url);
      tabPos = { t: 0, playing: false, rx: 0 }; tabDur = 0;
      renderSite();
      if (extOk) tabApplyState(roomState);
    }
    // One link box: a YouTube link plays in the YouTube player, any other page syncs through the extension.
    $('linkForm').onsubmit = function (e) {
      e.preventDefault();
      var link = parseLink($('siteUrl').value), id = link && link.yt;
      if (!link || (link.url && link.url.length > 2000)) return toast('Paste a full video link, like https://youtu.be/… or a page link.');
      // Validate the connection before stopping a share or changing playback.
      if (!ws || ws.readyState !== 1) return toast('Wait for the room to reconnect.');
      if (id) {
        if (tabStream) stopTab();
        send({ type: 'media', kind: 'youtube', id: id, name: 'YouTube ' + id, duration: 0 });
        chosen = true; if (mode !== 'youtube') setMode('youtube'); ytLoad(id); return;
      }
      if (tabStream) stopTab();
      linkEditing = false;
      send({ type: 'media', kind: 'site', url: link.url });
    };
    $('siteOpenBtn').onclick = function () { if (siteOn()) window.open(roomMedia.url, '_blank', 'noopener'); };
    // Drift check, like the HLS player: seek when the movie tab is more than 1.5 s off the room.
    setInterval(function () {
      if (siteOn() && extOk && Date.now() - tabPos.rx < 4000 && roomState) tabApplyState(roomState);
      renderSite();
    }, 2000);

    // Viewer
    function closeView() { if (tabView) { try { tabView.pc.close(); } catch (e) {} tabView = null; } tv.srcObject = null; }
    function viewerRtc(from, d) {
      if (!roomMedia || roomMedia.kind !== 'tab' || roomMedia.id !== from) return;
      if (d.dur) { tabDur = d.dur; return; }
      if (d.sdp && d.sdp.type === 'offer') {
        closeView();
        var pc = new RTCPeerConnection({ iceServers: ICE }), v = tabView = { host: from, pc: pc, g: d.g, at: Date.now() };
        batchIce(pc, from, d.g);
        pc.ontrack = function (e) { if (tabView === v) { tv.srcObject = e.streams[0] || new MediaStream([e.track]); tv.play().catch(function () {}); setTimeout(soundHint, 300); } };
        pc.onconnectionstatechange = function () {
          if (tabView !== v) return;
          if (pc.connectionState === 'connected') { tabStatus('Watching ' + memberName(from) + "'s tab."); sendQuality(); }
          if (pc.connectionState === 'failed') { tabStatus('Connection lost. Reconnecting…'); sendRtc(from, { want: 1 }); }
        };
        chain(v, function () {
          return pc.setRemoteDescription(d.sdp).then(function () { return pc.createAnswer(); })
            .then(function (a) { return pc.setLocalDescription(a); })
            .then(function () { sendRtc(from, { g: d.g, sdp: pc.localDescription }); });
        });
        return;
      }
      if (d.ice && tabView && tabView.g === d.g) { var v2 = tabView; chain(v2, function () { return Promise.all(d.ice.map(function (c) { return v2.pc.addIceCandidate(c).catch(function () {}); })); }); }
    }
    var savedQ = 'auto'; try { savedQ = localStorage.getItem('bw-tab-quality') || 'auto'; } catch (e) {}
    $('tabQuality').value = savedQ;
    function sendQuality() { if (tabView) sendRtc(tabView.host, { q: $('tabQuality').value }); }
    $('tabQuality').onchange = function () { try { localStorage.setItem('bw-tab-quality', this.value); } catch (e) {} sendQuality(); };
    function onTabMedia(m) {
      if (m.id === (me && me.id)) return;
      if (tabStream) stopTab(true);
      $('tabViewer').classList.remove('hidden');
      $('siteUrl').value = '';
      tabStatus('Connecting to ' + memberName(m.from) + "'s tab…");
      setMode('tab');
      // Ask for an offer if none arrives (e.g. we joined late or reconnected); the 2.5 s loop keeps asking.
      if (tabView && tabView.host !== m.id) closeView();
      tabWantAt = Date.now() - 3000;
    }
    function endTabView(msg) {
      if (!tabView && $('tabViewer').classList.contains('hidden')) return;
      closeView(); $('tabViewer').classList.add('hidden'); tabDur = 0; tabStatus(msg || ''); renderLink();
    }
    function tabNow() {
      if (peerPos[roomMedia && roomMedia.id] && Date.now() - peerPos[roomMedia.id].rx < 4000) {
        var p = peerPos[roomMedia.id]; return p.t + (p.playing ? (Date.now() - p.rx) / 1000 : 0);
      }
      return expected() || 0;
    }
    function tabControl(action, t) {
      var playing = action === 'play' ? true : action === 'pause' ? false : !!(roomState && roomState.playing);
      send({ type: 'control', action: action, t: Math.max(0, t), rate: 1 });
      roomState = { playing: playing, t: Math.max(0, t), rate: 1, at: serverNow() };
      if (roomMedia && peerPos[roomMedia.id]) peerPos[roomMedia.id] = { t: Math.max(0, t), playing: playing, rx: Date.now() };
      renderTabBar();
    }
    function tabPlaying() { var p = roomMedia && peerPos[roomMedia.id]; return p && Date.now() - p.rx < 4000 ? p.playing : !!(roomState && roomState.playing); }
    $('tabPlay').onclick = function () { tabControl(tabPlaying() ? 'pause' : 'play', tabNow()); };
    $('tabBack').onclick = function () { tabControl('seek', tabNow() - 10); };
    $('tabFwd').onclick = function () { tabControl('seek', tabDur ? Math.min(tabDur, tabNow() + 10) : tabNow() + 10); };
    $('tabSeek').addEventListener('change', function () { tabControl('seek', Number(this.value)); });
    $('tabUnmute').onclick = function () { tv.muted = !tv.muted; tv.volume = 1; tv.play().catch(function () {}); this.textContent = tv.muted ? 'Unmute' : 'Mute'; soundHint(); };
    // Live video starts muted on phones; say so on the picture, and say when the Mac sends no sound at all.
    function soundHint() {
      var h = $('tabSoundHint'), s = tv.srcObject, viewer = roomMedia && roomMedia.kind === 'tab' && !tabStream && s;
      var noAudio = viewer && !s.getAudioTracks().length;
      h.textContent = noAudio ? '🔇 No sound from the Mac: the host must share again with "Share tab audio" on' : '🔇 Tap for sound';
      h.classList.toggle('hidden', !viewer || (!noAudio && !tv.muted));
    }
    // YouTube-style gestures on the picture (works in cinema mode too):
    // tap = play/pause (first tap only turns sound on), double-tap left/right third = back/forward 10 s.
    (function () {
      var box = tv.parentNode, lastTap = 0, single = null, streak = 0;
      function flash(text, side) {
        var f = document.createElement('div'); f.className = 'tapfx ' + (side || ''); f.textContent = text;
        box.appendChild(f); setTimeout(function () { f.remove(); }, 650);
      }
      box.addEventListener('click', function (e) {
        if (!roomMedia || roomMedia.kind !== 'tab' || tabStream) return; // only viewers of a shared tab
        if (tv.muted) { $('tabUnmute').click(); flash('🔊 Sound on'); return; }
        var r = box.getBoundingClientRect(), x = (e.clientX - r.left) / r.width, now = Date.now();
        var side = x < 1 / 3 ? 'left' : x > 2 / 3 ? 'right' : '';
        if (side && now - lastTap < 300) {
          clearTimeout(single); single = null; streak++;
          $(side === 'left' ? 'tabBack' : 'tabFwd').click();
          flash((side === 'left' ? '⏪ ' : '⏩ ') + 10 * streak + ' s', side);
          lastTap = now; return;
        }
        streak = 0; lastTap = now;
        single = setTimeout(function () { single = null; var was = tabPlaying(); $('tabPlay').click(); flash(was ? '⏸' : '▶'); }, 300);
      });
    })();
    var seekDragging = false;
    $('tabSeek').addEventListener('input', function () { seekDragging = true; $('tabTime').textContent = fmt(this.value) + (tabDur ? ' / ' + fmt(tabDur) : ''); });
    $('tabSeek').addEventListener('change', function () { seekDragging = false; });
    function renderTabBar() {
      if (!roomMedia || roomMedia.kind !== 'tab' || tabStream) return;
      var t = tabNow(), bar = $('tabSeek');
      $('tabPlay').textContent = tabPlaying() ? 'Pause' : 'Play';
      if (seekDragging) return;
      bar.max = String(Math.max(tabDur, t, 1)); bar.value = String(t);
      $('tabTime').textContent = fmt(t) + (tabDur ? ' / ' + fmt(tabDur) : '');
    }
    setInterval(renderTabBar, 1000);

    // ---------- Sections ----------
    // Player modes: movie (HLS) and file (own copy) live in "Video File"; youtube and tab (shared tab or
    // site sync) live in "Link"; other is "Other App". Until someone picks something, show the chooser.
    var SECTION = { movie: 'video', file: 'video', youtube: 'link', tab: 'link', other: 'other' };
    var chosen = false;
    function renderSections() {
      var empty = !roomMedia && !chosen, sec = empty ? 'empty' : SECTION[mode];
      // Cinema hides navigation only once a player is really showing something.
      var playing = !!roomMedia && ((mode === 'movie' && !!hlsId) || (mode === 'file' && !!video.src) || mode === 'youtube' ||
        (mode === 'tab' && (roomMedia.kind === 'tab' || !!tabStream)));
      $('room').classList.toggle('has-player', playing);
      var anyTab = false;
      document.querySelectorAll('.tab').forEach(function (b) {
        var on = b.dataset.section === sec; anyTab = anyTab || on;
        b.classList.toggle('active', on); b.setAttribute('aria-selected', on ? 'true' : 'false'); b.tabIndex = on ? 0 : -1;
      });
      if (!anyTab) document.querySelector('.tab').tabIndex = 0;
      document.querySelectorAll('.pane').forEach(function (p) { p.classList.toggle('hidden', p.dataset.pane !== sec); });
      $('movieBox').classList.toggle('hidden', mode !== 'movie'); $('streamCtl').classList.toggle('hidden', mode !== 'movie');
      $('fileBox').classList.toggle('hidden', mode !== 'file' || !video.getAttribute('src')); $('fileCtl').classList.toggle('hidden', mode !== 'file');
      renderLink();
      // Empty room: only the big cards; tabs appear after a choice. Nobody has special authority.
      $('room').classList.toggle('is-empty', empty);
      var w = $('waitingFor');
      w.classList.toggle('hidden', !empty || members.length < 2);
      w.textContent = 'Anyone can pick a source.';
    }
    function renderLink() {
      $('ytBox').classList.toggle('hidden', mode !== 'youtube');
      $('tabBox').classList.toggle('hidden', mode !== 'tab' || !(tabStream || (roomMedia && roomMedia.kind === 'tab')));
    }
    function openSection(sec) {
      chosen = true;
      var k = roomMedia && roomMedia.kind;
      if (sec === 'video') setMode(k === 'file' || k === 'shared' ? 'file' : 'movie');
      else if (sec === 'link') setMode(k === 'youtube' ? 'youtube' : 'tab');
      else setMode('other');
      if (sec === 'video') loadMacList(false);
      if (sec === 'link' && !roomMedia) $('siteUrl').focus();
    }
    function setMode(m) {
      if (mode === m) return renderSections();
      if (mode === 'file' && !video.paused) { suppress(300); video.pause(); }
      if (mode === 'youtube' && ytPlayer.ready() && ytPlayer.playing()) { suppress(300); yt.pauseVideo(); }
      if (mode === 'movie' && !hv.paused) { suppress(300); hv.pause(); }
      mode = m;
      renderSections();
      if (m === 'youtube' && roomMedia && roomMedia.kind === 'youtube') ytLoad(roomMedia.id);
      if (roomState) applyState(roomState);
    }
    var tabBtns = Array.prototype.slice.call(document.querySelectorAll('.tab'));
    tabBtns.forEach(function (b, i) {
      b.onclick = function () { openSection(b.dataset.section); };
      b.onkeydown = function (e) {   // WAI-ARIA tabs: arrows/Home/End move and select
        var k = e.key, j = k === 'ArrowRight' ? i + 1 : k === 'ArrowLeft' ? i - 1 : k === 'Home' ? 0 : k === 'End' ? tabBtns.length - 1 : null;
        if (j == null) return; e.preventDefault();
        var t = tabBtns[(j + tabBtns.length) % tabBtns.length]; openSection(t.dataset.section); t.focus();
      };
    });
    document.querySelectorAll('.pick-btn').forEach(function (b) { b.onclick = function () { openSection(b.dataset.go); }; });
    $('fileModeBtn').onclick = function () { chosen = true; setMode('file'); checkFileMatch(); };
    $('streamModeBtn').onclick = function () { setMode('movie'); };

    // ---------- Heartbeat / drift ----------
    setInterval(function () {
      var p = player();
      if (p && p.ready()) {
        var t = p.time(), pl = p.playing();
        var sm = mvSample(); send({ type: 'position', t: t, playing: pl, buf: mode === 'movie' ? sm.buf : bufAhead(), timeToFirstFrameMs: sm.timeToFirstFrameMs, seekToPlayMs: sm.seekToPlayMs, stallCount: sm.stallCount });
        var seekingNow = (p.seeking && p.seeking()) || Date.now() - userSeekAt < 3000;
        if (roomState && roomState.playing && pl && !suppressed() && !seekingNow && !nudging) {
          var exp = expected(), d = t - exp, base = roomState.rate || 1;
          if (Math.abs(d) > 0.5) { suppress(400); p.seek(exp); }
          else if (Math.abs(d) > 0.15) {
            nudging = true; p.rate(base * (d > 0 ? 0.95 : 1.05));
            setTimeout(function () { try { p.rate(base); } catch (e) {} setTimeout(function () { nudging = false; }, 200); }, Math.min(1600, Math.abs(d) / 0.05 * 1000));
          }
        }
      }
      renderMembers();
    }, 2000);

    // ---------- Countdown / other mode ----------
    $('cdBtn').onclick = function () { send({ type: 'countdown', seconds: 3, source: 'other' }); };
    $('posBtn').onclick = function () {
      var t = parseTime($('posInput').value); if (t == null) return toast('Enter a time like 12:34 or 1:02:30.');
      send({ type: 'position', t: t, playing: true });
      send({ type: 'chat', text: 'Playback time: ' + fmt(t) });
      $('posInput').value = '';
    };
    var cdTimer = null;
    function runCountdown(startAt, source) {
      // An Other App countdown moves everyone to Other App and never starts an in-room player.
      if (source === 'other') { chosen = true; if (mode !== 'other') setMode('other'); }
      var ov = $('countdown'), num = $('cdNum'); ov.classList.remove('hidden'); clearInterval(cdTimer);
      cdTimer = setInterval(function () {
        var left = (startAt - serverNow()) / 1000;
        if (left > 0) num.textContent = Math.ceil(left);
        else if (left > -1.5) num.textContent = 'GO';
        else { clearInterval(cdTimer); ov.classList.add('hidden'); }
      }, 50);
      if (source !== 'other' && mode !== 'other' && player() && player().ready()) {
        setTimeout(function () { var p = player(); if (p && p.ready() && !p.playing()) p.play(); }, Math.max(0, startAt - serverNow()));
      }
    }
    $('countdown').onclick = function () { $('countdown').classList.add('hidden'); };

    // ---------- Chat / reactions / members ----------
    var chatPanel = $('chatPanel');
    var roomEl = $('room');
    var mqSheet = matchMedia('(max-width:800px)');
    var mqShort = matchMedia('(orientation:landscape) and (max-height:500px)');
    function fsEl() { return document.fullscreenElement || document.webkitFullscreenElement || null; }
    function isCine() { return roomEl.classList.contains('cine'); }
    function isMobile() { return isCine() || mqSheet.matches; }
    var cineDismissed = false;   // landscape cinema left with the exit button (no fullscreen involved)
    function updCine() {
      if (!mqShort.matches) cineDismissed = false;
      var on = (mqShort.matches && !cineDismissed) || fsEl() === roomEl;
      roomEl.classList.toggle('cine', on);
      if (!on) { roomEl.classList.remove('show-react'); }
      if (!isMobile()) { chatPanel.classList.remove('open'); unread = 0; updUnread(); }
    }
    [mqShort, mqSheet].forEach(function (q) { if (q.addEventListener) q.addEventListener('change', updCine); else if (q.addListener) q.addListener(updCine); });
    document.addEventListener('fullscreenchange', updCine); document.addEventListener('webkitfullscreenchange', updCine);
    window.addEventListener('resize', updCine);
    function openChat() { chatPanel.classList.add('open'); unread = 0; updUnread(); roomEl.classList.remove('show-react'); }
    $('chatToggle').onclick = openChat;
    $('chatClose').onclick = function () { chatPanel.classList.remove('open'); };
    $('fabChat').onclick = function () { if (chatPanel.classList.contains('open')) chatPanel.classList.remove('open'); else openChat(); };
    $('fabReact').onclick = function () { roomEl.classList.toggle('show-react'); };
    function updUnread() {
      ['unread', 'fabUnread'].forEach(function (id) { var b = $(id); b.textContent = unread; b.classList.toggle('hidden', !unread); });
    }
    // Cinema: element fullscreen on the whole room (video + overlays) where supported; iPhone falls back to native video fullscreen.
    function enterCinema() {
      if (fsEl()) { (document.exitFullscreen || document.webkitExitFullscreen).call(document); return; }
      // Cinema from landscape alone: the exit button leaves it without asking for fullscreen.
      if (isCine()) { cineDismissed = true; updCine(); return; }
      if (mqShort.matches && cineDismissed) { cineDismissed = false; updCine(); return; }
      var req = roomEl.requestFullscreen || roomEl.webkitRequestFullscreen;
      if (req) {
        try {
          var r = req.call(roomEl);
          var lock = function () { try { if (screen.orientation && screen.orientation.lock) screen.orientation.lock('landscape').catch(function () {}); } catch (e) {} };
          if (r && r.then) r.then(lock, function () { nativeFs(); }); else lock();
        } catch (e) { nativeFs(); }
        return;
      }
      nativeFs();
    }
    function nativeFs() {
      if (!localStorage.getItem('bw_fs_tip')) { localStorage.setItem('bw_fs_tip', '1'); toast('Chat is hidden in full screen. Playback stays in sync.'); }
      var fv = mode === 'movie' ? hv : video;
      if ((mode === 'file' || mode === 'movie') && fv.webkitEnterFullscreen && fv.readyState >= 1) { try { fv.webkitEnterFullscreen(); } catch (e) {} }
      else if (mode === 'youtube' || mode === 'other' || !fv.src) toast('Rotate your device for a wider view.');
    }
    $('cinemaBtn').onclick = enterCinema; $('fabCine').onclick = enterCinema;
    function bubble(m) {
      var b = document.createElement('div'); b.className = 'bubble';
      var n = document.createElement('b'); n.textContent = m.name + ' '; b.appendChild(n); b.appendChild(document.createTextNode(m.text));
      var box = $('bubbles'); box.appendChild(b); while (box.children.length > 3) box.firstChild.remove();
      setTimeout(function () { b.classList.add('out'); setTimeout(function () { b.remove(); }, 400); }, 4000);
    }
    function addChat(m, sys, live) {
      var li = document.createElement('li');
      if (sys) { li.className = 'sys'; li.textContent = m; }
      else { var n = document.createElement('span'); n.className = 'n'; n.textContent = m.name; li.appendChild(n); li.appendChild(document.createTextNode(m.text)); li.title = new Date(m.ts).toLocaleTimeString(); }
      var log = $('chatLog'), atBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 40;
      log.appendChild(li); if (atBottom || sys || (m.from === (me && me.id))) log.scrollTop = log.scrollHeight;
      if (!sys && isMobile() && !chatPanel.classList.contains('open')) { unread++; updUnread(); }
      if (!sys && live && isCine() && !chatPanel.classList.contains('open')) bubble(m);
    }
    $('chatForm').onsubmit = function (e) {
      e.preventDefault(); var v = $('chatInput').value.trim(); if (!v) return;
      send({ type: 'chat', text: v.slice(0, 500) }); $('chatInput').value = '';
    };
    document.querySelectorAll('.reactions button').forEach(function (b) { b.onclick = function () { send({ type: 'react', emoji: b.dataset.emoji }); if (isCine()) roomEl.classList.remove('show-react'); }; });
    function floatEmoji(emoji, name) {
      var d = document.createElement('div'); d.className = 'floater'; d.style.left = (10 + Math.random() * 80) + '%';
      d.textContent = emoji; var s = document.createElement('small'); s.textContent = name; d.appendChild(s);
      $('floaters').appendChild(d); setTimeout(function () { d.remove(); }, 2600);
    }
    function renderMembers() {
      var ul = $('memberList'); ul.innerHTML = '';
      var myT = player() && player().ready() ? player().time() : null;
      members.forEach(function (m) {
        var li = document.createElement('li'); li.textContent = m.name + (me && m.id === me.id ? ' (you)' : '');
        var pp = peerPos[m.id];
        if (me && m.id !== me.id && pp && Date.now() - pp.rx < 6000) {
          var s = document.createElement('span'); s.className = 'drift';
          var their = pp.t + (pp.playing ? (Date.now() - pp.rx) / 1000 : 0);
          if (myT != null) {
            var d = their - myT, a = Math.abs(d);
            s.classList.add(a < 0.3 ? 'ok' : a < 1 ? 'mid' : 'bad');
            s.textContent = (a < 0.3 ? 'in sync' : (d > 0 ? '+' : '-') + a.toFixed(1) + 's');
          } else s.textContent = '@' + fmt(their) + (pp.playing ? '' : ' paused');
          li.appendChild(s);
        }
        ul.appendChild(li);
      });
    }
    $('shareBtn').onclick = function () {
      var url = location.origin + '/r/' + ROOM;
      if (navigator.share) navigator.share({ title: 'BingeWatch', text: 'Join my BingeWatch room ' + ROOM, url: url }).catch(function () {});
      else copy(url);
    };
    function copy(text) {
      if (navigator.clipboard && window.isSecureContext) navigator.clipboard.writeText(text).then(function () { toast('Invite link copied.'); }, fallback);
      else fallback();
      function fallback() { var ta = document.createElement('textarea'); ta.value = text; document.body.appendChild(ta); ta.select(); try { document.execCommand('copy'); toast('Invite link copied.'); } catch (e) { toast(text); } ta.remove(); }
    }

    // ---------- Media from room ----------
    function onMedia(m) {
      var wasTab = roomMedia && roomMedia.kind === 'tab';
      roomMedia = m && m.kind && m.kind !== 'none' ? m : null;
      if (wasTab && (!roomMedia || roomMedia.kind !== 'tab' || roomMedia.id !== m.id)) endTabView('The tab share has ended.');
      if (tabStream && (!roomMedia || roomMedia.kind !== 'tab' || roomMedia.id !== me.id)) stopTab(true);
      renderSite();
      if (!roomMedia) {
        if (hlsId) { destroyHls(); mvStatus(''); }
        try { if (yt && yt.stopVideo) yt.stopVideo(); } catch (e) {}
        if (viewing) onSharedFile({ fileId: null });
        return renderSections();
      }
      if (m.kind === 'tab') { if (hlsId) { destroyHls(); mvStatus(''); } return onTabMedia(m); }
      if (m.kind === 'site') { if (hlsId) { destroyHls(); mvStatus(''); } return onSiteMedia(m); }
      if (m.kind !== 'hls' && hlsId) { destroyHls(); mvStatus(''); }
      if (m.kind === 'youtube') { setLinkBox('https://youtu.be/' + m.id); if (mode !== 'youtube') setMode('youtube'); else ytLoad(m.id); }
      else if (m.kind === 'file') { if (mode !== 'file') setMode('file'); checkFileMatch(); }
      else if (m.kind === 'hls') { if (mode !== 'movie') setMode('movie'); loadHls(m); }
      else if (m.kind === 'shared') { if (m.from && (!me || m.from !== me.id)) sharedHostName = memberName(m.from); if (mode !== 'file') setMode('file'); }
      renderSections();
    }

    // ---------- Clock sync ----------
    // Bug 5: a half-open socket (network gone, no close event) silently swallowed controls such as the
    // buffering auto-pause. Any message from the server proves liveness; 10 s of silence after a ping = dead.
    var lastRx = Date.now(), pingSentAt = 0;
    function ping() { if (ws && ws.readyState === 1 && !pingSentAt) pingSentAt = Date.now(); send({ type: 'ping', c: Date.now() }); }
    setInterval(function () {
      if (!ws || ws.readyState !== 1 || ended) return;
      if (Date.now() - lastRx > 8000) ping();
      if (pingSentAt && lastRx < pingSentAt && Date.now() - pingSentAt > 10000) { pingSentAt = 0; var w = ws; try { w.close(4000, 'no pong'); } catch (e) {} if (w.onclose) w.onclose.call(w); }
    }, 2000);
    function onPong(m) {
      var now = Date.now(), rtt = now - m.c;
      if (rtt <= bestRtt * 1.5 || rtt < 60) { if (rtt < bestRtt) bestRtt = rtt; offset = m.s + rtt / 2 - now; }
    }
    setInterval(function () { bestRtt *= 1.2; ping(); }, 15000);

    // ---------- WebSocket ----------
    var reconnTimer = null, connTimer = null, CONNECT_TIMEOUT = 9000;
    function connect() {
      if (ended) return;
      clearTimeout(reconnTimer); clearTimeout(connTimer);
      if (ws && ws.readyState < 2) { var old = ws; ws = null; old.onclose = old.onerror = old.onmessage = null; try { old.close(); } catch (e) {} }
      var st = $('connStatus'); st.textContent = 'Connecting…'; st.className = 'conn';
      // Bug 3: a stalled handshake never fires onclose by itself; give up and retry with backoff.
      connTimer = setTimeout(function () { if (ws && ws.readyState === 0) { var w = ws; try { w.close(); } catch (e) {} if (w.onclose) w.onclose.call(w); } }, CONNECT_TIMEOUT);
      ws = new WebSocket((location.protocol === 'https:' ? 'wss' : 'ws') + '://' + location.host + '/ws');
      ws.onopen = function () {
        clearTimeout(connTimer); retry = 0; lastRx = Date.now(); pingSentAt = 0; st.textContent = 'Connected'; st.className = 'conn on';
        send({ type: 'join', room: ROOM, name: myName });
        bestRtt = Infinity; for (var i = 0; i < 5; i++) setTimeout(ping, i * 150);
      };
      ws.onmessage = function (ev) {
        lastRx = Date.now(); pingSentAt = 0;
        if (typeof ev.data !== 'string') return;
        var m; try { m = JSON.parse(ev.data); } catch (e) { return; }
        switch (m.type) {
          case 'welcome':
            resetTabSignalling();
            if (tabView) closeView();
            me = m.you; members = m.members || [];
            myToken = m.token || (m.you && m.you.token) || myToken;
            if (m.serverNow && bestRtt === Infinity) offset = m.serverNow - Date.now();
            $('chatLog').innerHTML = ''; (m.chat || []).forEach(function (c) { addChat(c); });
            addChat('You joined as ' + me.name, true);
            if (m.state) roomState = m.state;   // before media so HLS late-join starts at the room position
            // Reconcile media on every welcome, including none (a stop we missed while disconnected).
            // A tab host whose share was ended by the drop re-announces it below instead.
            if (m.media) onMedia(m.media);
            else if (!tabStream) onMedia({ kind: 'none' });
            if (m.state) applyState(roomState);
            if (m.shared && m.shared.fileId) onSharedFile(m.shared);
            else if (viewing) onSharedFile({ fileId: null });
            if (tabStream) announceTab();
            renderMembers(); renderSections(); loadMacList(false); break;
          case 'pong': onPong(m); break;
          case 'presence':
            var old = members.map(function (x) { return x.id; }); members = m.members || [];
            members.forEach(function (x) { if (old.indexOf(x.id) < 0 && me && x.id !== me.id) addChat(x.name + ' joined', true); });
            renderMembers(); syncTabPeers(); renderSections(); break;
          case 'rtc': onRtc(m); break;
          case 'media':
            var who = memberName(m.from);
            if (m.kind === 'none') { onMedia(m); break; }
            if (m.kind === 'tab') { if (!me || m.from !== me.id) addChat(who + ' is sharing a tab', true); onMedia(m); break; }
            // The server resets the room to 0:00 paused for a new site (welcome carries the real state).
            if (m.kind === 'site') { roomState = { playing: false, t: 0, rate: 1, at: serverNow() }; if (!me || m.from !== me.id) addChat(who + ' started watching ' + (m.name || 'a site') + ' together', true); onMedia(m); break; }
            if (!me || m.from !== me.id) addChat(who + ' picked ' + (m.kind === 'youtube' ? 'a YouTube video' : m.kind === 'hls' ? 'the movie "' + m.name + '"' : '"' + m.name + '"'), true);
            onMedia(m); break;
          case 'state':
            roomState = { playing: m.playing, t: m.t, rate: m.rate || 1, at: m.at };
            if (!me || m.from !== me.id) { applyState(roomState); tabApplyState(roomState); }
            renderTabBar(); break;
          case 'chat': addChat(m, false, true); break;
          case 'react': floatEmoji(m.emoji, m.name); break;
          case 'countdown': runCountdown(m.startAt, m.source); break;
          case 'peer-position': peerPos[m.from] = { t: m.t, playing: m.playing, rx: Date.now() }; break;
          case 'shared-file': onSharedFile(m); break;
          case 'session-ended': wipeSession('Session ended. Room data was cleared.'); break;
          case 'error': toast(m.message || 'Error'); break;
        }
      };
      ws.onclose = function () {
        if (this !== ws || ended) return;
        clearTimeout(connTimer); this.onclose = null;
        st.textContent = 'Reconnecting…'; st.className = 'conn off';
        var delay = Math.min(10000, 500 * Math.pow(2, retry++)) * (0.8 + Math.random() * 0.4);
        reconnTimer = setTimeout(connect, delay);
      };
      ws.onerror = function () { try { ws.close(); } catch (e) {} };
    }
    // ---------- v2.1 zero-data cleanup ----------
    var ended = false;
    function clearMedia() {
      try { if (video.src && video.src.indexOf('blob:') === 0) URL.revokeObjectURL(video.src); } catch (e) {}
      try { video.pause(); video.removeAttribute('src'); video.load(); } catch (e) {}
      try { if (yt && yt.stopVideo) yt.stopVideo(); } catch (e) {}
      try { destroyHls(); } catch (e) {}
      try { if (upload) { upload.cancelled = true; (upload.xhrs || []).forEach(function (x) { try { x.abort(); } catch (e) {} }); } upload = null; } catch (e) {}
      try { stopTab(true); closeView(); } catch (e) {}
      viewing = null; localFile = null; localFileId = null;
    }
    function wipeSession(msg) {
      if (ended) return; ended = true;
      clearMedia();
      $('chatLog').innerHTML = ''; members = []; peerPos = {}; roomState = null; roomMedia = null;
      try { sessionStorage.clear(); } catch (e) {}
      try { if (ws) { var w = ws; ws = null; w.close(); } } catch (e) {}
      clearTimeout(reconnTimer);
      // Stop every timer/interval (buffer meter, heartbeat, pings) — the room DOM is about to disappear.
      var last = setTimeout(function () {}, 0);
      for (var i = 0; i <= last; i++) { clearTimeout(i); clearInterval(i); }
      document.body.innerHTML = '<section class="landing"><h1>Binge<span>Watch</span></h1><p class="sub">' + msg +
        ' Nothing was kept on this device.</p><a class="btn primary" href="/">Create Room</a></section>';
    }
    // Overflow menu (rare actions). End Session needs a second tap — no browser confirm() dialogs.
    var moreMenu = $('moreMenu'), endArmed = null;
    function closeMenu() {
      moreMenu.classList.add('hidden'); $('moreBtn').setAttribute('aria-expanded', 'false');
      clearTimeout(endArmed); endArmed = null; $('endBtn').classList.remove('armed');
      $('endBtn').querySelector('b').textContent = 'End Session';
    }
    $('moreBtn').onclick = function (e) {
      e.stopPropagation();
      if (moreMenu.classList.contains('hidden')) { moreMenu.classList.remove('hidden'); $('moreBtn').setAttribute('aria-expanded', 'true'); } else closeMenu();
    };
    moreMenu.addEventListener('click', function (e) { e.stopPropagation(); });
    document.addEventListener('click', function () { if (!moreMenu.classList.contains('hidden')) closeMenu(); });
    document.addEventListener('keydown', function (e) { if (e.key === 'Escape') { closeMenu(); chatPanel.classList.remove('open'); } });
    $('endBtn').onclick = function () {
      if (ended) return;
      if (!endArmed) {
        $('endBtn').classList.add('armed'); $('endBtn').querySelector('b').textContent = 'Tap again to end for everyone';
        endArmed = setTimeout(closeMenu, 4000); return;
      }
      closeMenu();
      send({ type: 'end-session' });
      setTimeout(function () { wipeSession('You ended the session. Room data was cleared.'); }, 300);
    };
    $('forgetBtn').onclick = function () {
      closeMenu();
      try { localStorage.removeItem('bw_name'); sessionStorage.clear(); } catch (e) {}
      toast('Saved name cleared on this device.');
    };
    window.addEventListener('pagehide', function () {
      clearMedia();
      $('chatLog').innerHTML = '';
      try { sessionStorage.clear(); } catch (e) {}
    });
    window.addEventListener('pageshow', function (e) { if (e.persisted && !ended) location.reload(); });
    function memberName(id) { for (var i = 0; i < members.length; i++) if (members[i].id === id) return members[i].name; return 'Someone'; }
    document.addEventListener('visibilitychange', function () {
      if (document.visibilityState === 'visible') { if (!ws || ws.readyState > 1) { retry = 0; connect(); } else ping(); }
    });
    window.addEventListener('online', function () { if (!ended && (!ws || ws.readyState !== 1)) { retry = 0; connect(); } });
    updCine();
    renderSections();
    connect();
  }
})();
