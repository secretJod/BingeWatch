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

Paste the same room link, enter your name, then tap **Watch on site**. Each viewer opens the movie page on their own device. Play, pause, and seek with the site's video controls. The app syncs the largest accessible HTML video with the room and keeps the screen awake.

The player can reach videos on the page and in same-origin frames. Cross-origin embeds, DRM, and sites that block playback in a WebView may be unavailable. If the page requires a gesture to start playback, tap Play on the video.

## Checks

```sh
npx tsc --noEmit
npx expo-doctor
```
