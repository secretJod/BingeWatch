import { useEffect, useRef, useState } from 'react';
import { Text } from 'react-native';
import { WebView } from 'react-native-webview';
import { playerScript, type PlaybackState } from './playerBridge';

type Props = { url: string; room: string; origin: string; name: string };
type RoomMessage =
  | { type: 'welcome'; state: PlaybackState; serverNow: number }
  | ({ type: 'state' } & PlaybackState)
  | { type: 'pong'; c: number; s: number }
  | { type: 'session-ended' }
  | { type: 'error'; message: string };

export default function SitePlayer({ url, room, origin, name }: Props) {
  const view = useRef<WebView>(null);
  const socket = useRef<WebSocket | null>(null);
  const joined = useRef(false);
  const state = useRef<PlaybackState | null>(null);
  const offset = useRef(0);
  const [status, setStatus] = useState('Connecting to room…');
  const [videoStatus, setVideoStatus] = useState('Waiting for video…');
  const [ended, setEnded] = useState(false);

  function syncPlayer() {
    if (state.current) {
      view.current?.injectJavaScript(
        'window.bwApplyState?.(' + JSON.stringify(state.current) + ',' + offset.current + '); true;',
      );
    }
  }

  useEffect(() => {
    let finished = false;
    let retryDelay = 500;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let clockTimers: ReturnType<typeof setTimeout>[] = [];
    let heartbeat: ReturnType<typeof setInterval> | undefined;
    const clearClock = () => {
      clockTimers.forEach(clearTimeout);
      clockTimers = [];
      clearInterval(heartbeat);
    };

    function connect() {
      let bestRtt = Infinity;
      const ws = new WebSocket(origin.replace(/^http/, 'ws') + '/ws');
      socket.current = ws;
      const send = (message: object) => {
        if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(message));
      };
      const ping = () => send({ type: 'ping', c: Date.now() });

      ws.onopen = () => {
        if (!finished) send({ type: 'join', room, name });
      };
      ws.onmessage = ({ data }) => {
        if (finished || typeof data !== 'string') return;
        let message: RoomMessage;
        try {
          message = JSON.parse(data);
        } catch {
          return;
        }
        switch (message.type) {
          case 'welcome':
            joined.current = true;
            retryDelay = 500;
            setStatus('Room ' + room + ' · Connected');
            offset.current = message.serverNow - Date.now();
            state.current = message.state;
            syncPlayer();
            clockTimers = [0, 150, 300, 450, 600].map(delay => setTimeout(ping, delay));
            heartbeat = setInterval(() => {
              bestRtt = Infinity;
              ping();
            }, 15000);
            break;
          case 'pong': {
            const now = Date.now();
            const rtt = now - message.c;
            if (rtt < bestRtt) {
              bestRtt = rtt;
              offset.current = message.s - (message.c + now) / 2;
              syncPlayer();
            }
            break;
          }
          case 'state':
            state.current = message;
            syncPlayer();
            break;
          case 'session-ended':
            finished = true;
            joined.current = false;
            setStatus('Session ended');
            setEnded(true);
            clearClock();
            ws.close();
            break;
          case 'error':
            setStatus(message.message);
            break;
        }
      };
      ws.onerror = () => ws.close();
      ws.onclose = () => {
        clearClock();
        joined.current = false;
        if (finished) return;
        setStatus('Reconnecting to room…');
        retry = setTimeout(connect, retryDelay);
        retryDelay = Math.min(retryDelay * 2, 10000);
      };
    }

    connect();
    return () => {
      finished = true;
      joined.current = false;
      clearTimeout(retry);
      clearClock();
      socket.current?.close();
    };
  }, [name, origin, room]);

  function onPlayerMessage(data: string) {
    let message;
    try {
      message = JSON.parse(data);
    } catch {
      return;
    }
    if (!message || typeof message !== 'object') return;
    if (message.type === 'ready') {
      syncPlayer();
    } else if (message.type === 'video') {
      setVideoStatus(message.found ? '' : 'Waiting for video…');
    } else if (message.type === 'play-blocked') {
      setVideoStatus('Tap Play on the video to start.');
    } else if (joined.current && socket.current?.readyState === WebSocket.OPEN &&
      Number.isFinite(message.t) && message.t >= 0) {
      if (message.type === 'control' && ['play', 'pause', 'seek'].includes(message.action)) {
        setVideoStatus('');
        socket.current.send(JSON.stringify({ type: 'control', action: message.action, t: message.t }));
      } else if (message.type === 'position' && typeof message.playing === 'boolean') {
        if (message.playing) setVideoStatus('');
        socket.current.send(JSON.stringify({ type: 'position', t: message.t, playing: message.playing }));
      }
    }
  }

  return <>
    <Text accessibilityLiveRegion="polite" style={{ color: '#c4c6d4', padding: 12 }}>
      {status}{!ended && videoStatus ? '\n' + videoStatus : ''}
    </Text>
    {!ended && <WebView
      source={{ uri: url }}
      injectedJavaScript={playerScript}
      onMessage={event => onPlayerMessage(event.nativeEvent.data)}
      onLoadStart={() => setVideoStatus('Waiting for video…')}
      allowsInlineMediaPlayback
      allowsFullscreenVideo
      mediaPlaybackRequiresUserAction={false}
      setSupportMultipleWindows={false}
      onShouldStartLoadWithRequest={({ url }) => /^(https?:\/\/|about:blank$)/i.test(url)}
    />}
  </>;
}
