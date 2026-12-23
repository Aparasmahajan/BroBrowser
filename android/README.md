# Bro for Android

The phone version of Bro: Kotlin + Jetpack Compose, with pages drawn by Android System WebView
(Chromium). Android 10 or newer.

## Install

Build (below), then copy `app-arm64-v8a-release.apk` to the phone and open it, or
`adb install app-arm64-v8a-release.apk`. Nearly every phone is `arm64-v8a`; `armeabi-v7a` is for old
ones and `x86_64` for emulators.

## What it does

| | |
|---|---|
| **Private** | Hidden from screenshots, recordings, casting and the recent-apps picture (on by default). **Hide Bro now** takes it off screen and out of recent apps. |
| **Tabs** | Grid with groups, pinned, private, sleeping and muted tabs, search, reopen closed, split view with a draggable divider; swipe the address bar to switch. |
| **Ad blocking** | EasyList, EasyPrivacy and uBlock Origin lists, plus the desktop's YouTube shield. |
| **Profiles** | Separate sign-ins, history and bookmarks (WebView multi-profile). |
| **Downloads** | Up to 16 connections, queue, pause / resume / retry, continue after restarts, into the phone's Downloads. |
| **Offline** | Saves pages, and videos with yt-dlp + ffmpeg: quality, subtitles, playlists; built-in player that remembers where you stopped. |
| **Also** | Site-search keywords, reader view, find in page, picture-in-picture, web panels, command search, sessions, desktop sites, dark pages, backup files shared with the desktop. |
| **Sync** | See [docs/SYNC.md](../docs/SYNC.md). |

Not on Android: Chrome extensions (WebView can't run them), torrents (magnet links open in a torrent
app), window opacity and click-through.

## Build

JDK 21 and the Android SDK (`platforms/android-37.2`, `build-tools/37.0.0`), with
`sdk.dir=/path/to/Sdk` in `local.properties`.

```bash
npm run build:android-assets        # in the repo root: page scripts shared with the desktop
cd android
./gradlew :app:testDebugUnitTest    # needs node on the PATH and npm install in the root
./gradlew :app:lintDebug
./gradlew :app:assembleRelease      # → app/build/outputs/apk/release/
```

Without `keystore.properties` a release build is signed with this machine's debug key. That works,
but updates must then come from the same machine. Make your own key before sharing the app: see
`keystore.properties.example`.

`./gradlew :app:testDebugUnitTest -Pbro.lists=<folder of filter lists>` also checks the blocker
against real lists.

## Code

- `browser/` tabs, the WebView behind each one, profiles, page scripts, prompts
- `web/` filter engine, ad blocking, address-bar logic
- `data/` JSON files (same shapes as the desktop's), backup
- `sync/` journal, crypto, client
- `downloads/`, `offline/` engines and the foreground service that keeps them running
- `ui/` Compose screens
- `assets/reader.js`, `assets/youtube.js` are generated from `src/inject/` by `build:android-assets`

## Good to know

- `targetSdk` is 36 on purpose: 37 puts access to the local network, which sync needs, behind a
  permission prompt that isn't handled yet.
- yt-dlp comes from [youtubedl-android](https://github.com/JunkFood02/youtubedl-android) (GPL-3.0),
  so an app you distribute falls under the GPL. Google Play also doesn't accept apps that download
  from YouTube.
