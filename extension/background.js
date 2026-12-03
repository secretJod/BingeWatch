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

chrome.runtime.onMessage.addListener((message, sender) => {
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
