# Android app

The Android app is the Tauri shell from `apps/desktop` built for phones. It
connects to a MoreHelm hub you already run; it does not set one up.

## What it does

- First screen: type your hub's address. It checks that MoreHelm answers there,
  then opens it. Sign in on the hub's own page (password or single sign-on). The
  session stays in the app's webview.
- Later launches open the saved hub. If the hub does not answer, the address
  screen comes back with the reason, so you can fix or change it.
- To switch away from a hub that still answers, clear the app's storage in
  Android settings.
- Back goes back in the webview, then leaves the app.
- Not included: tray, global shortcuts, quick entry, screenshots, the local
  agent, notifications, in-app updates, and microphone access for dictation.

## https only

Release builds do not load plain `http://`, which is the Android default, and the
app says so on the first screen. On Tailscale, run `tailscale serve` on the hub
and use the `https://….ts.net` address. Android's network rules cannot allow a
private IP range, so there is no safe narrow exception for tailnet IPs. Debug
builds allow http.

Certificates you installed yourself (self-signed or a company CA) are not trusted
by the app. Use a publicly trusted certificate, such as the Tailscale one.

## Building

`.github/workflows/android.yml` builds an arm64 APK on a GitHub runner: on manual
runs, `v*` tags, and pull requests that touch `apps/desktop`. The APK is the
`morehelm-android-apk` artifact. The Android project is generated on each run
(`tauri android init`), then `apps/desktop/android/MainActivity.kt` is copied
over it. To build locally you need the Android SDK, NDK and Java, then run the
same steps from `apps/desktop`.

Without signing secrets the artifact is a **debug** APK. Each run signs it with a
new throwaway key, so uninstall the old one before installing a newer one.

## Release signing

The repository owner creates the key once, on their own computer, and keeps a
backup. Losing it means installed apps can never be updated.

```sh
keytool -genkeypair -v -keystore release.keystore -alias morehelm \
  -keyalg RSA -keysize 4096 -validity 10000
base64 < release.keystore | tr -d '\n'
```

Add these GitHub Actions secrets:

| Secret | Value |
| --- | --- |
| `ANDROID_KEYSTORE_BASE64` | the output of the `base64` command |
| `ANDROID_KEYSTORE_PASSWORD` | the keystore password |
| `ANDROID_KEY_ALIAS` | `morehelm` |
| `ANDROID_KEY_PASSWORD` | the key password (the keystore password, unless you set another) |

Tag and manual runs then produce a signed `MoreHelm-arm64.apk`. Pull requests
always build the debug APK. The APK is not attached to the GitHub release.

The application id is `dev.morehelm.android`. It cannot change after people have
installed the app.
