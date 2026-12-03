import { useEffect, useRef, useState } from 'react';
import { BackHandler, Pressable, ScrollView, StatusBar, StyleSheet, Text, TextInput, View } from 'react-native';
import { SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context';
import { useKeepAwake } from 'expo-keep-awake';
import { WebView } from 'react-native-webview';
import SitePlayer from './SitePlayer';
import { roomScripts, webUrl } from './roomPage';

type Session = { url: URL; room: string; name: string };
type Screen = 'join' | 'room' | 'site-form' | 'site';

function Action({ title, onPress }: { title: string; onPress: () => void }) {
  return <Pressable accessibilityRole="button" style={styles.button} onPress={onPress}>
    <Text style={styles.buttonText}>{title}</Text>
  </Pressable>;
}

function Room({ session, onSite }: { session: Session; onSite: (url: string) => void }) {
  useKeepAwake();

  const scripts = roomScripts(session.url, session.name);
  return <WebView
    source={{ uri: session.url.href }}
    injectedJavaScriptBeforeContentLoaded={scripts.before}
    injectedJavaScript={scripts.after}
    onMessage={({ nativeEvent }) => {
      if (webUrl(nativeEvent.url)?.origin !== session.url.origin) return;
      try {
        const message = JSON.parse(nativeEvent.data);
        if (message?.type === 'site-media' && typeof message.url === 'string') onSite(message.url);
      } catch {
        // Ignore messages outside the room bridge protocol.
      }
    }}
    allowsInlineMediaPlayback
    allowsFullscreenVideo
    mediaPlaybackRequiresUserAction={false}
    onShouldStartLoadWithRequest={({ url }) => webUrl(url)?.origin === session.url.origin}
  />;
}

export default function App() {
  const [roomLink, setRoomLink] = useState('');
  const [name, setName] = useState('');
  const [movieLink, setMovieLink] = useState('');
  const [movie, setMovie] = useState('');
  const [automatic, setAutomatic] = useState(false);
  const dismissedSite = useRef('');
  const [session, setSession] = useState<Session>();
  const [screen, setScreen] = useState<Screen>('join');
  const [error, setError] = useState('');

  function openRoom(next: 'room' | 'site-form') {
    const url = webUrl(roomLink);
    const code = url?.pathname.match(/^\/r\/([A-Z2-9]{6})\/?$/i)?.[1];
    if (!url || !code) {
      setError('Enter a BingeWatch room link ending in /r/ and a six-character room code.');
      return;
    }
    const displayName = name.trim();
    if (!displayName) {
      setError('Enter your display name.');
      return;
    }
    dismissedSite.current = '';
    setSession({ url, room: code.toUpperCase(), name: displayName });
    setError('');
    setScreen(next);
  }

  function openMovie() {
    const url = webUrl(movieLink);
    if (!url) {
      setError('Enter a movie page link starting with https:// or http://.');
      return;
    }
    setMovie(url.href);
    setAutomatic(false);
    setError('');
    setScreen('site');
  }

  function followSite(value: string) {
    const url = webUrl(value)?.href;
    if (url === dismissedSite.current) return;
    dismissedSite.current = '';
    if (!url) return;
    setMovie(url);
    setAutomatic(true);
    setScreen('site');
  }

  function backToRoom(url: string) {
    dismissedSite.current = url;
    setScreen('room');
  }

  function back() {
    setError('');
    setScreen('join');
  }

  useEffect(() => {
    const listener = BackHandler.addEventListener('hardwareBackPress', () => {
      if (screen === 'join' || screen === 'site') return false;
      setError('');
      setScreen('join');
      return true;
    });
    return () => listener.remove();
  }, [screen]);

  return <SafeAreaProvider>
    <SafeAreaView style={styles.screen}>
      <StatusBar barStyle="light-content" />
      {(screen === 'room' || screen === 'site-form') && <View style={styles.header}>
        <Action title={screen === 'site-form' ? 'Back' : 'Leave'} onPress={back} />
        <Text style={styles.label}>{screen === 'room' ? 'Room ' + session?.room : 'Watch on site'}</Text>
      </View>}
      {screen === 'site' && session ? (
        <SitePlayer url={movie} room={session.room} origin={session.url.origin} name={session.name} automatic={automatic} onBack={backToRoom} />
      ) : screen === 'room' && session ? (
        <Room session={session} onSite={followSite} />
      ) : (
        <ScrollView contentContainerStyle={styles.form} keyboardShouldPersistTaps="handled">
          {screen === 'join' ? <>
            <Text accessibilityRole="header" style={styles.heading}>BingeWatch</Text>
            <Text style={styles.label}>Room link</Text>
            <TextInput accessibilityLabel="Room link" style={styles.input} value={roomLink}
              placeholder="https://example.trycloudflare.com/r/ABC234" placeholderTextColor="#9b9dad"
              onChangeText={setRoomLink} autoCapitalize="none" autoCorrect={false} keyboardType="url" />
            <Text style={styles.label}>Display name</Text>
            <TextInput accessibilityLabel="Display name" style={styles.input} value={name}
              onChangeText={setName} maxLength={24} autoCorrect={false} />
            <Action title="Open room" onPress={() => openRoom('room')} />
            <Action title="Watch on site" onPress={() => openRoom('site-form')} />
          </> : <>
            <Text style={styles.label}>Movie page link</Text>
            <TextInput accessibilityLabel="Movie page link" style={styles.input} value={movieLink}
              onChangeText={setMovieLink} autoCapitalize="none" autoCorrect={false} keyboardType="url"
              onSubmitEditing={openMovie} />
            <Action title="Open movie" onPress={openMovie} />
          </>}
          {error ? <Text accessibilityRole="alert" style={styles.error}>{error}</Text> : null}
        </ScrollView>
      )}
    </SafeAreaView>
  </SafeAreaProvider>;
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: '#141522' },
  header: { flexDirection: 'row', alignItems: 'center', gap: 12, padding: 12 },
  form: { width: '100%', maxWidth: 520, alignSelf: 'center', gap: 12, padding: 20 },
  heading: { color: '#fff', fontSize: 36, fontWeight: '700', marginBottom: 12 },
  label: { color: '#fff', fontSize: 16, fontWeight: '600' },
  input: { color: '#fff', backgroundColor: '#242638', borderRadius: 8, padding: 12, fontSize: 16 },
  button: { backgroundColor: '#c6bbff', paddingHorizontal: 16, paddingVertical: 12, borderRadius: 8 },
  buttonText: { color: '#20203b', textAlign: 'center', fontSize: 16, fontWeight: '700' },
  error: { color: '#ffb4bc', fontSize: 16 },
});
