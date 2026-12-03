import { useEffect, useRef, useState, type ComponentRef } from 'react';
import { useKeepAwake } from 'expo-keep-awake';
import { BackHandler, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { WebView } from 'react-native-webview';
import { largestFrame, playerCommand, playerScript, type FrameReport, type PlaybackState } from './playerBridge';
import { webUrl } from './roomPage';

type Props = { url: string; room: string; origin: string; name: string; automatic: boolean; onBack: (url: string) => void };
type Media = { kind: string; url?: string };
type Chat = { name: string; text: string; ts: number };
type RoomMessage =
  | { type: 'welcome'; state: PlaybackState; serverNow: number; you: { id: string }; media?: Media; chat: Chat[] }
  | { type: 'media'; kind: string; url?: string }
  | ({ type: 'state' } & PlaybackState)
  | ({ type: 'chat' } & Chat)
  | { type: 'pong'; c: number; s: number }
  | { type: 'session-ended' }
  | { type: 'error'; message: string };

export default function SitePlayer({ url, room, origin, name, automatic, onBack }: Props) {
  useKeepAwake();
  const view = useRef<WebView<unknown>>(null);
  const socket = useRef<WebSocket | null>(null);
  const joined = useRef(false);
  const member = useRef('');
  const state = useRef<PlaybackState | null>(null);
  const offset = useRef(0);
  const [page, setPage] = useState({ url, revision: 0 });
  const activePage = useRef(page);
  const roomSite = useRef(automatic ? url : '');
  const back = useRef(onBack);
  back.current = onBack;
  const reports = useRef(new Map<string, FrameReport & { received: number }>());
  const selected = useRef<string | null>(null);
  const [connected, setConnected] = useState(false);
  const [status, setStatus] = useState('');
  const [videoStatus, setVideoStatus] = useState('Waiting for video…');
  const [ended, setEnded] = useState(false);
  const [chatOpen, setChatOpen] = useState(false);
  const [chat, setChat] = useState<Chat[]>([]);
  const [draft, setDraft] = useState('');
  const chatView = useRef<ComponentRef<typeof ScrollView>>(null);

  function leaveSite() {
    back.current(roomSite.current || activePage.current.url);
  }

  useEffect(() => {
    const listener = BackHandler.addEventListener('hardwareBackPress', () => {
      leaveSite();
      return true;
    });
    return () => listener.remove();
  }, []);

  function send(message: object) {
    const ws = socket.current;
    if (!joined.current || ws?.readyState !== WebSocket.OPEN) return false;
    ws.send(JSON.stringify(message));
    return true;
  }

  function syncPlayer() {
    view.current?.injectJavaScript(playerCommand(selected.current, joined.current ? state.current : null, offset.current));
  }

  function resetFrames() {
    reports.current.clear();
    selected.current = null;
    setVideoStatus('Waiting for video…');
  }

  function followMedia(media: Media | undefined, welcome: boolean) {
    const next = media?.kind === 'site' && media.url ? webUrl(media.url)?.href : undefined;
    if (!next) {
      const previous = roomSite.current;
      roomSite.current = '';
      if (previous) back.current(previous);
      return;
    }
    roomSite.current = next;
    if (!welcome || next !== activePage.current.url) {
      resetFrames();
      const page = { url: next, revision: activePage.current.revision + 1 };
      activePage.current = page;
      setPage(page);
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
      const sendWire = (message: object) => {
        if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(message));
      };
      const ping = () => sendWire({ type: 'ping', c: Date.now() });

      ws.onopen = () => {
        if (!finished) sendWire({ type: 'join', room, name });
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
            member.current = message.you.id;
            retryDelay = 500;
            setConnected(true);
            setStatus('');
            setChat(message.chat);
            offset.current = message.serverNow - Date.now();
            state.current = message.state;
            followMedia(message.media, true);
            if (view.current && selected.current) syncPlayer();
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
              if (selected.current) syncPlayer();
            }
            break;
          }
          case 'media':
            if (message.kind === 'site') {
              state.current = { playing: false, t: 0, rate: 1, at: Date.now() + offset.current };
            }
            followMedia(message, false);
            break;
          case 'state':
            state.current = message;
            if (message.from !== member.current && selected.current) syncPlayer();
            break;
          case 'chat':
            setChat(previous => [...previous.slice(-99), message]);
            break;
          case 'session-ended':
            finished = true;
            joined.current = false;
            setConnected(false);
            setStatus('Session ended');
            setEnded(true);
            setChat([]);
            setDraft('');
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
        setConnected(false);
        setStatus('Reconnecting…');
        syncPlayer();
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
    if (page !== activePage.current) return;
    let message;
    try {
      message = JSON.parse(data);
    } catch {
      return;
    }
    if (!message || typeof message.frame !== 'string') return;
    if (message.type === 'position' && Number.isFinite(message.area) && message.area >= 0 &&
        Number.isFinite(message.t) && message.t >= 0 && typeof message.playing === 'boolean') {
      const now = Date.now();
      reports.current.set(message.frame, { ...message, received: now });
      for (const [id, report] of reports.current) {
        if (now - report.received > 2500) reports.current.delete(id);
      }
      const best = largestFrame(reports.current.values())?.frame ?? null;
      if (best !== selected.current) {
        selected.current = best;
        setVideoStatus(best ? '' : 'Waiting for video…');
        syncPlayer();
      }
      if (best === message.frame) {
        if (message.playing) setVideoStatus('');
        send({ type: 'position', t: message.t, playing: message.playing });
        syncPlayer();
      }
    } else if (message.frame === selected.current) {
      if (message.type === 'play-blocked') {
        setVideoStatus('Tap Play on the video to start.');
      } else if (message.type === 'control' && ['play', 'pause', 'seek'].includes(message.action) &&
          Number.isFinite(message.t) && message.t >= 0) {
        setVideoStatus('');
        send({ type: 'control', action: message.action, t: message.t });
      }
    }
  }

  function sendChat() {
    const text = draft.trim();
    if (text && send({ type: 'chat', text })) setDraft('');
  }

  return <>
    <View style={styles.overlay}>
      <Text accessibilityLabel={connected ? 'Connected to room ' + room : 'Disconnected from room ' + room}
        style={styles.room}>
        <Text style={{ color: connected ? '#80dfa3' : '#ffb4bc' }}>● </Text>{room}
      </Text>
      <Pressable accessibilityRole="button" onPress={() => setChatOpen(!chatOpen)}>
        <Text style={styles.action}>{chatOpen ? 'Close chat' : 'Chat'}</Text>
      </Pressable>
      <Pressable accessibilityRole="button" onPress={leaveSite}>
        <Text style={styles.action}>Back to room</Text>
      </Pressable>
    </View>
    {chatOpen && !ended && <View style={styles.chat}>
      <ScrollView ref={chatView} style={styles.chatLog}
        onContentSizeChange={() => chatView.current?.scrollToEnd({ animated: false })}>
        {chat.map((entry, index) => <Text key={entry.ts + ':' + index} style={styles.room}>
          {entry.name}: {entry.text}
        </Text>)}
      </ScrollView>
      <View style={styles.overlay}>
        <TextInput accessibilityLabel="Chat message" placeholder="Message" placeholderTextColor="#9b9dad"
          style={styles.input} maxLength={500} value={draft} onChangeText={setDraft} onSubmitEditing={sendChat} />
        <Pressable accessibilityRole="button" disabled={!connected || !draft.trim()} onPress={sendChat}>
          <Text style={styles.action}>Send</Text>
        </Pressable>
      </View>
    </View>}
    {(status || (!ended && videoStatus)) ? (
      <Text accessibilityLiveRegion="polite" style={styles.status}>{status || videoStatus}</Text>
    ) : null}
    {!ended && <WebView<unknown>
      key={page.revision}
      ref={view}
      source={{ uri: page.url }}
      injectedJavaScriptBeforeContentLoaded={playerScript}
      injectedJavaScriptBeforeContentLoadedForMainFrameOnly={false}
      injectedJavaScript={playerScript}
      injectedJavaScriptForMainFrameOnly={false}
      onMessage={event => onPlayerMessage(event.nativeEvent.data)}
      onLoadStart={resetFrames}
      allowsInlineMediaPlayback
      allowsFullscreenVideo
      mediaPlaybackRequiresUserAction={false}
      setSupportMultipleWindows={false}
      onShouldStartLoadWithRequest={({ url }) => /^(https?:\/\/|about:blank$)/i.test(url)}
    />}
  </>;
}

const styles = StyleSheet.create({
  overlay: { flexDirection: 'row', alignItems: 'center', gap: 16, paddingHorizontal: 12, minHeight: 44 },
  room: { color: '#fff', flexGrow: 1 },
  action: { color: '#c6bbff', paddingVertical: 12, fontWeight: '600' },
  status: { color: '#c4c6d4', paddingHorizontal: 12, paddingBottom: 8 },
  chat: { backgroundColor: '#242638' },
  chatLog: { maxHeight: 150, paddingHorizontal: 12 },
  input: { flex: 1, color: '#fff', paddingVertical: 8 },
});
