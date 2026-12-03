import { useEffect, useState } from 'react';
import { BackHandler, Pressable, ScrollView, StatusBar, StyleSheet, Text, TextInput, View } from 'react-native';
import { SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context';
import { useKeepAwake } from 'expo-keep-awake';
import { WebView } from 'react-native-webview';
import SitePlayer from './SitePlayer';
import { roomScripts } from './roomPage';

function webUrl(value: string) {
  try {
    const url = new URL(value.trim());
    if (['http:', 'https:'].includes(url.protocol) && url.host && !url.username && !url.password) return url;
  } catch {
    return undefined;
  }
}

type Session = { url: URL; room: string; name: string };
type Screen = 'join' | 'room' | 'site-form' | 'site';

function Action({ title, onPress }: { title: string; onPress: () => void }) {
  return <Pressable accessibilityRole="button" style={styles.button} onPress={onPress}>
    <Text style={styles.buttonText}>{title}</Text>
  </Pressable>;
}

function Room({ session, movie }: { session: Session; movie?: string }) {
  useKeepAwake();
  if (movie) return <SitePlayer url={movie} room={session.room} origin={session.url.origin} name={session.name} />;

  const scripts = roomScripts(session.url, session.name);
  return <WebView
    source={{ uri: session.url.href }}
    injectedJavaScriptBeforeContentLoaded={scripts.before}
    injectedJavaScript={scripts.after}
    onMessage={() => {}}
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
    setError('');
    setScreen('site');
  }

  function back() {
    setError('');
    setScreen(screen === 'site' ? 'site-form' : 'join');
  }

  useEffect(() => {
    const listener = BackHandler.addEventListener('hardwareBackPress', () => {
      if (screen === 'join') return false;
      setError('');
      setScreen(screen === 'site' ? 'site-form' : 'join');
      return true;
    });
    return () => listener.remove();
  }, [screen]);

  return <SafeAreaProvider>
    <SafeAreaView style={styles.screen}>
      <StatusBar barStyle="light-content" />
      {screen !== 'join' && <View style={styles.header}>
        <Action title={screen === 'site-form' ? 'Back' : 'Leave'} onPress={back} />
        <Text style={styles.label}>{screen === 'room' ? 'Room ' + session?.room : 'Watch on site'}</Text>
      </View>}
      {(screen === 'room' || screen === 'site') && session ? (
        <Room session={session} movie={screen === 'site' ? movie : undefined} />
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
