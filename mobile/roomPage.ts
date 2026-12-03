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
    ` + enableRoomAudio + '})(); true;',
  };
}
