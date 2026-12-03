# BingeWatch for Expo Go

Install Node.js 22.13 or newer and the current Expo Go app. Start the project from the repository root.

```sh
cd mobile
npm install
npx expo start --tunnel
```

Scan the QR code with Expo Go on Android or the Camera app on iOS. Keep the BingeWatch server running and use its public HTTPS room link. The Expo tunnel delivers the app bundle. The room link connects the phone to the BingeWatch server.

## Open room

Paste the room link and enter your name, then tap **Open room** to use the existing BingeWatch room and controls. For Share Tab, the host must enable **Share tab audio** in Chrome. The app turns on sound when an audio track arrives. Use the room's mute button to mute it again.

## Watch on site

Tap **Open room** to join normally. When someone selects **Watch Together on This Site** on the web, the app opens the same movie page automatically, including when you join a room that is already watching. If the room has no site selected, **Watch on site** on the join screen lets you enter a movie page manually.

Use the site's video controls to play, pause, or seek together. The overlay shows the room code and connection status and gives you access to room chat. **Back to room** dismisses the current site so you can use the room controls.

On iOS the player can control HTML video in the main page and cross-origin iframes. On Android WebView injects only into the main frame, so the player can also reach same-origin frames but cannot sync video in cross-origin embeds. Playback starts unmuted when the site allows it. If the page requires a gesture, tap Play on the video. DRM and sites that block WebView playback may be unavailable.

## Checks

```sh
npx tsc --noEmit
npx expo-doctor
node --experimental-strip-types --test playerBridge.test.mjs
```
