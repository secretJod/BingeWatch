const enableRoomAudio = `(
function enableRoomAudio() {
    const video = document.querySelector('#tabVideo');
    const mute = document.querySelector('#tabUnmute');
    if (!video || !mute)
        return;
    let audibleStream;
    // A new WebRTC connection can replace srcObject and start muted again.
    window.setInterval(() => {
        const stream = video.srcObject;
        if (!(stream instanceof MediaStream) || !stream.getAudioTracks().length || stream === audibleStream)
            return;
        audibleStream = stream;
        if (video.muted)
            mute.click();
    }, 300);
})();`;

const observeSiteMedia = `
    const site = document.getElementById('siteActive');
    const input = document.getElementById('siteUrl');
    const value = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');
    if (site && input && value && !window.bwObservingSite) {
        window.bwObservingSite = true;
        let roomUrl = input.value;
        let previous = '';
        function reportSite() {
            const url = site.classList.contains('hidden') ? '' : roomUrl;
            if (url === previous) return;
            previous = url;
            window.ReactNativeWebView.postMessage(JSON.stringify({ type: 'site-media', url }));
        }
        // The room assigns this field from onSiteMedia for welcome and media.
        // Typing in the URL field does not call the JavaScript setter.
        Object.defineProperty(input, 'value', {
            configurable: true,
            get() { return value.get.call(this); },
            set(url) {
                value.set.call(this, url);
                roomUrl = url;
                reportSite();
            }
        });
        new MutationObserver(reportSite).observe(site, { attributes: true, attributeFilter: ['class'] });
        reportSite();
    }
`;

export function roomScripts(url: URL, name: string) {
  const guard = 'if (location.origin !== ' + JSON.stringify(url.origin) +
    ' || location.pathname !== ' + JSON.stringify(url.pathname) + ') return;';
  const storeName = 'localStorage.setItem("bw_name", ' + JSON.stringify(name) + ');';
  return {
    before: '(function () {' + guard + storeName + '})(); true;',
    after: '(function () {' + guard + 'const changed = localStorage.getItem("bw_name") !== ' +
      JSON.stringify(name) + ';' + storeName + `
      const landing = document.getElementById('landing');
      const nameInput = document.getElementById('nameInput');
      const join = document.getElementById('joinBtn');
      if (landing && !landing.classList.contains('hidden') && nameInput && join) {
        nameInput.value = localStorage.getItem('bw_name');
        join.click();
      } else if (changed) {
        location.reload();
        return;
      }
    ` + observeSiteMedia + enableRoomAudio + '})(); true;',
  };
}

export function webUrl(value: string) {
  try {
    const url = new URL(value.trim());
    if (['http:', 'https:'].includes(url.protocol) && url.host && !url.username && !url.password) return url;
  } catch {
    return undefined;
  }
}
