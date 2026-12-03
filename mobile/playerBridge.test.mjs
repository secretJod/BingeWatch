import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { largestFrame, playerCommand, playerScript } from './playerBridge.ts';

function fakeVideo(width, height) {
  const player = new EventTarget();
  let time = 0;
  return Object.assign(player, {
    readyState: 1, paused: true, ended: false, seeking: false, muted: true,
    duration: 100, playbackRate: 1,
    getBoundingClientRect: () => ({ width, height }),
    play() {
      this.paused = false;
      this.dispatchEvent(new Event('play'));
      return Promise.resolve();
    },
    pause() {
      this.paused = true;
      this.dispatchEvent(new Event('pause'));
    },
    getTime: () => time,
    setTime(next) {
      time = next;
      this.dispatchEvent(new Event('seeked'));
    },
  });
}

test('reports both frames, routes to the largest and suppresses remote echoes', () => {
  const messages = [];
  const postMessage = data => messages.push(JSON.parse(data));
  const handlers = { ReactNativeWebView: { postMessage } };
  const now = 10000;
  const context = window => ({ window, Date: { now: () => now } });

  function fakeFrame(videos) {
    for (const video of videos) {
      Object.defineProperty(video, 'currentTime', { get: video.getTime, set: video.setTime });
    }
    return {
      document: { readyState: 'complete', querySelectorAll: () => videos },
      innerWidth: 1000, innerHeight: 800,
      frames: [],
      getComputedStyle: () => ({ visibility: 'visible' }),
      setInterval() {},
      addEventListener(kind, callback) { this[kind] = callback; },
    };
  }

  const mainVideo = fakeVideo(200, 100);
  const smallVideo = fakeVideo(100, 100);
  const largeVideo = fakeVideo(800, 450);
  const main = fakeFrame([mainVideo]);
  const child = fakeFrame([smallVideo, largeVideo]);
  main.parent = main;
  main.ReactNativeWebView = { postMessage };

  child.webkit = { messageHandlers: handlers };
  const childWindow = {
    get document() { throw new Error('Cross-origin frame'); },
    postMessage(data) { child.message({ source: parentWindow, data }); },
  };
  const parentWindow = { postMessage(data) { main.message({ source: childWindow, data }); } };
  child.parent = parentWindow;
  main.frames.push(childWindow);
  runInNewContext(playerScript, context(main));
  runInNewContext(playerScript, context(child));
  assert.deepEqual(messages.map(report => report.area), [20000, 360000]);
  const selected = largestFrame(messages);
  assert.equal(selected.duration, 100);
  assert.equal(selected.t, 0);
  assert.equal(selected.playing, false);

  function command(frame, state, offset = 0) {
    runInNewContext(playerCommand(frame, state, offset), context(main));
  }
  command(selected.frame, { playing: true, t: 20, rate: 1, at: now - 1000 }, 1000);
  assert.equal(largeVideo.currentTime, 22);
  assert.equal(largeVideo.paused, false);
  assert.equal(largeVideo.muted, false);
  for (const other of [mainVideo, smallVideo]) {
    assert.equal(other.currentTime, 0);
    assert.equal(other.paused, true);
  }
  command(selected.frame, { playing: false, t: 23, rate: 1, at: now });
  assert.equal(largeVideo.currentTime, 22);
  assert.equal(largeVideo.paused, true);
  assert.deepEqual(messages.filter(message => message.type === 'control'), []);

  largeVideo.currentTime = 25;
  largeVideo.play();
  largeVideo.pause();
  assert.deepEqual(messages.filter(message => message.type === 'control').map(message => message.action),
    ['seek', 'play', 'pause']);

  command(messages[0].frame, { playing: false, t: 10, rate: 1, at: now });
  assert.equal(mainVideo.currentTime, 10);
  largeVideo.play();
  assert.equal(messages.filter(message => message.type === 'control').length, 3);
});
