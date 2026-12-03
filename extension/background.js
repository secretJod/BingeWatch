const bridges = new Set();
const videos = new Map();
let pinnedTab;
let lastPlayingTab;
const ready = chrome.storage.session.get(['pinnedTab', 'lastPlayingTab']).then((saved) => {
  ({ pinnedTab, lastPlayingTab } = saved);
});

function controlledTab() {
  return pinnedTab ?? lastPlayingTab;
}

function selectedFrame(tabId) {
  let best;
  for (const frame of videos.get(tabId)?.values() ?? []) {
    // The movie is the biggest video. A small playing video (an ad, a preview) must not steal
    // control while the movie is paused, or "play" would go to the wrong video.
    const fresh = Date.now() - frame.updatedAt < 5000;
    const score = fresh ? frame.area * (frame.playing ? 1.25 : 1) : -1;
    if (!best || score > best.score) best = { frame, score };
  }
  return best?.frame;
}

function publish(kind, state) {
  const { action, t, playing, duration } = state;
  for (const port of bridges) {
    try {
      port.postMessage({ kind, action, t, playing, duration });
    } catch {
      bridges.delete(port);
    }
  }
}

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== 'bw-bridge' || port.sender?.tab?.id === undefined) return;

  bridges.add(port);
  port.onDisconnect.addListener(() => bridges.delete(port));
  port.onMessage.addListener(async ({ action, t, on }) => {
    await ready;
    if (action === 'fill') {
      // Every frame takes part: the page enlarges the player's iframe, the iframe enlarges the video.
      const tabId = controlledTab();
      if (tabId !== undefined) await chrome.tabs.sendMessage(tabId, { kind: 'fill', on: on === true }).catch(() => {});
      return;
    }
    if (!['play', 'pause', 'seek'].includes(action)) return;
    if (action === 'seek' && (!Number.isFinite(t) || t < 0)) return;
    const tabId = controlledTab();
    const frame = selectedFrame(tabId);
    if (!frame) return;
    await chrome.tabs.sendMessage(tabId, { kind: 'command', frameToken: frame.token, action, t })
      .catch(() => {});
  });
});

// A real click gives the movie's page permission to play with sound. The click goes to the
// middle of the tab, where the movie is while sharing ("Show Only the Video" fills the tab).
async function trustedClick(tabId) {
  const target = { tabId };
  try {
    await chrome.debugger.attach(target, '1.3');
  } catch {
    return; // DevTools already attached, or the tab is gone
  }
  try {
    const { result } = await chrome.debugger.sendCommand(target, 'Runtime.evaluate',
      { expression: 'JSON.stringify([innerWidth, innerHeight])', returnByValue: true });
    const [w, h] = JSON.parse(result.value);
    const at = { x: Math.round(w / 2), y: Math.round(h / 2), button: 'left', clickCount: 1 };
    await chrome.debugger.sendCommand(target, 'Input.dispatchMouseEvent', { type: 'mousePressed', ...at });
    await chrome.debugger.sendCommand(target, 'Input.dispatchMouseEvent', { type: 'mouseReleased', ...at });
  } finally {
    await chrome.debugger.detach(target).catch(() => {});
  }
}

chrome.runtime.onMessage.addListener((message, sender, reply) => {
  if (message?.kind === 'activate' && sender.tab?.id !== undefined) {
    trustedClick(sender.tab.id).finally(() => reply(true));
    return true; // answer after the click, so the page presses play only once it is allowed
  }
  if (message?.kind !== 'video' || sender.tab?.id === undefined) return;
  void receiveVideo(message, sender);
});

async function receiveVideo({ frameToken, candidate, started, event }, sender) {
  await ready;
  const tabId = sender.tab.id;
  const frames = videos.get(tabId) ?? new Map();
  const previous = selectedFrame(tabId);
  if (candidate) {
    frames.set(sender.frameId, { ...candidate, token: frameToken, updatedAt: Date.now() });
    videos.set(tabId, frames);
  } else if (frames.get(sender.frameId)?.token === frameToken) {
    frames.delete(sender.frameId);
  }

  if (started && candidate?.playing && lastPlayingTab !== tabId) {
    lastPlayingTab = tabId;
    void chrome.storage.session.set({ lastPlayingTab });
  }

  if (tabId !== controlledTab()) return;
  const current = selectedFrame(tabId);
  if (event && (previous?.token === frameToken || current?.token === frameToken)) {
    publish('event', event);
  }
  if (current?.token === frameToken) publish('position', current);
}

chrome.action.onClicked.addListener(async (tab) => {
  await ready;
  if (tab.id === undefined) return;
  const previous = pinnedTab;
  pinnedTab = previous === tab.id ? undefined : tab.id;
  void (pinnedTab === undefined
    ? chrome.storage.session.remove('pinnedTab')
    : chrome.storage.session.set({ pinnedTab }));
  if (previous !== undefined) {
    void chrome.action.setBadgeText({ tabId: previous, text: '' }).catch(() => {});
  }
  if (pinnedTab !== undefined) {
    void chrome.action.setBadgeText({ tabId: pinnedTab, text: 'ON' }).catch(() => {});
  }
  const frame = selectedFrame(controlledTab());
  if (frame) publish('position', frame);
});

chrome.tabs.onUpdated.addListener((tabId, change) => {
  if (change.status === 'loading') videos.delete(tabId);
});

chrome.tabs.onRemoved.addListener(async (tabId) => {
  videos.delete(tabId);
  await ready;
  if (tabId === pinnedTab) {
    pinnedTab = undefined;
    void chrome.storage.session.remove('pinnedTab');
  }
  if (tabId === lastPlayingTab) {
    lastPlayingTab = undefined;
    void chrome.storage.session.remove('lastPlayingTab');
  }
});
