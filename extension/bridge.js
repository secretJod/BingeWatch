(() => {
  if (!document.querySelector('meta[name="bingewatch"]')) return;

  const post = (message) => window.postMessage(
    { ...message, source: 'bw-ext' }, location.origin === 'null' ? '*' : location.origin,
  );
  let port;
  let reconnectTimer;

  function connect() {
    clearTimeout(reconnectTimer);
    port = chrome.runtime.connect({ name: 'bw-bridge' });
    port.onMessage.addListener(post);
    port.onDisconnect.addListener(() => {
      port = undefined;
      // The worker can stop while the room is idle.
      if (chrome.runtime.id) reconnectTimer = setTimeout(connect, 1000);
    });
  }

  window.addEventListener('message', (event) => {
    if (event.source !== window || event.origin !== location.origin) return;
    const message = event.data;
    if (message?.source !== 'bw-page' || message.kind !== 'command') return;
    const { action, t, on } = message;
    if (!['play', 'pause', 'seek', 'fill'].includes(action)) return;
    if (action === 'seek' && (!Number.isFinite(t) || t < 0)) return;
    if (!port) connect();
    port.postMessage({ action, t, on: on === true });
  });

  connect();
  post({ kind: 'hello', version: chrome.runtime.getManifest().version });
})();
