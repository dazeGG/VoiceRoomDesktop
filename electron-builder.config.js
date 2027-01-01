'use strict';

const { linuxDesktopId, LINUX_ICON } = require('./electron/app/linux-desktop');

const buildHash = (process.env.VOICE_ROOM_BUILD_HASH || '').trim();
const outputDir = (process.env.VOICE_ROOM_DIST_DIR || 'dist').trim();
// Dev builds (prerelease tags / `--dev`) ship a lightweight artifact set with no
// auto-update plumbing: just the macOS .dmg installers and a single portable
// Windows .exe вЂ” matching the older releases. Stable builds add the auto-update
// targets (mac .zip, Windows nsis installer) plus their latest*.yml + .blockmap.
const isDevBuild = (process.env.VOICE_ROOM_DEV_BUILD || '') === '1';

// Base artifact name shared by every target. The slug must stay free of
// spaces: electron-builder rewrites a space to a hyphen in latest.yml while
// GitHub rewrites it to a dot in the uploaded asset name, so the URL in
// latest.yml would never match the asset and electron-updater 404s. It was
// "Voice-Room" up to 1.4.6; scripts/publish-update.js knows the names.
const artifactBase = buildHash
  ? `VoiceRoom-\${version}-${buildHash}-\${os}-\${arch}`
  : 'VoiceRoom-${version}-${os}-${arch}';

// Where an installed program looks for updates: our own server, a folder per
// system (scripts/publish-update.js fills it). The address stays in every copy
// that is out. Versions up to 1.13.0 look at the GitHub releases.
const updates = (folder) => ({ provider: 'generic', url: `https://dl.voiceroom.ru/${folder}` });

module.exports = {
  appId: 'ru.dazinho.voiceroom',
  // "Voice Room" up to 1.4.6. It names the executable and the .app bundle,
  // not the user data folder: Electron takes that from package.json `name`
  // (voice-room-desktop), which never changed. electron/autostart.js moves
  // the Windows autostart entry from the old executable.
  productName: 'VoiceRoom',
  artifactName: `${artifactBase}.\${ext}`,
  // Installers (nsis, mac Info.plist) register the link scheme; dev builds use
  // their own scheme so they never capture production links.
  protocols: [
    {
      name: 'VoiceRoom',
      schemes: [isDevBuild ? 'voiceroom-dev' : 'voiceroom']
    }
  ],
  directories: {
    output: outputDir
  },
  asarUnpack: [
    'native/bin/**/*',
    'native/overlay/windows/**/*'
  ],
  files: [
    'assets/call/*.png',
    'assets/logo/icon.ico',
    'assets/logo/icon.png',
    'electron/call-controls.js',
    'electron/system-events.js',
    'electron/update-bridge.js',
    'electron/window/background-throttling.js',
    'electron/deep-links.js',
    'electron/diagnostics.js',
    'electron/window/call-surfaces.js',
    'electron/window/state.js',
    'electron/app/bootstrap.js',
    'electron/app/launch-mode.js',
    'electron/app/linux-desktop.js',
    'electron/build-profile.json',
    'electron/desktop-capture/index.js',
    'electron/desktop-capture/state.js',
    'electron/dev/diagnostics.js',
    'electron/policies/desktop-capture.js',
    'electron/local-page.js',
    'electron/logger.js',
    'electron/policies/media-device.js',
    'electron/main.js',
    'electron/hotkeys.js',
    'electron/native/hotkeys.js',
    'electron/idle.js',
    'electron/process-load.js',
    'electron/memory-watchdog.js',
    'electron/policies/memory-watchdog.js',
    'electron/attention.js',
    'electron/app-theme.js',
    'electron/autostart.js',
    'electron/keep-awake.js',
    'electron/native/audio.js',
    'electron/native/voice.js',
    'electron/native/voice-frames.js',
    'electron/native/voice-protocol.js',
    'electron/native/voice-ipc.js',
    'electron/native/voice-owner.js',
    'electron/native/voice-private.js',
    'electron/native/voice-private-agreement.js',
    'electron/native/voice-private-media-keys.js',
    'electron/native/voice-private-media.js',
    'electron/native/voice-private-media-admission.js',
    'electron/native/voice-private-media-host.js',
    'electron/native/private-agreement.cjs',
    'electron/native/voice-mixed-video.js',
    'electron/native/voice-raw-video.js',
    'electron/notifications.js',
    'electron/desktop-settings.js',
    'electron/statistics.js',
    'electron/localization/index.js',
    'electron/localization/catalog.js',
    'electron/ui/cat-mark.css',
    'electron/ui/cat-mark.js',
    'electron/ui/context-menu-preload.js',
    'electron/ui/context-menu.css',
    'electron/ui/context-menu.html',
    'electron/ui/context-menu.js',
    'electron/ui/localization.js',
    'electron/ui/theme.js',
    'electron/overlay.js',
    'electron/overlay-foreground.js',
    'electron/policies/overlay.js',
    'electron/policies/overlay-games.js',
    'electron/ui/overlay-preload.js',
    'electron/ui/overlay.css',
    'electron/ui/overlay.html',
    'electron/ui/overlay.js',
    'electron/ui/private-media/index.html',
    'electron/ui/private-media/entry.js',
    'electron/ui/private-media/endpoint.js',
    'electron/ui/private-media/profiles.js',
    'electron/ui/private-media/safe-capture.js',
    'electron/ui/private-media/preload.js',
    'electron/ui/private-media/cues.js',
    // The pinned native interop fixture stages literal file paths only.
    'electron/ui/private-media/sounds/standard/mic-mute.ogg',
    'electron/ui/private-media/sounds/standard/mic-unmute.ogg',
    'electron/ui/private-media/sounds/standard/output-mute.ogg',
    'electron/ui/private-media/sounds/standard/output-unmute.ogg',
    'electron/ui/private-media/sounds/standard/peer-join.ogg',
    'electron/ui/private-media/sounds/standard/peer-leave.ogg',
    'electron/ui/private-media/sounds/standard/stream-start.ogg',
    'electron/ui/private-media/sounds/standard/stream-stop.ogg',
    'electron/ui/private-media/sounds/standard/stream-viewer-join.ogg',
    'electron/ui/private-media/sounds/standard/stream-viewer-leave.ogg',
    'electron/ui/private-media/playout.js',
    'electron/ui/private-media/desktop-audio-source.worklet.js',
    'electron/ui/private-media/view.css',
    'electron/ui/private-media/livekit-client.umd.js',
    'electron/ui/private-media/livekit-client.e2ee.worker.js',
    'electron/ui/private-media/LIVEKIT-LICENSE',
    'electron/native-capture-contract.js',
    'electron/native/capture-contract.js',
    'electron/native/capture.js',
    'electron/native/capture-frames.js',
    'electron/policies/native-capture.js',
    'electron/policies/native-capture-restart.js',
    'electron/policies/windows-capture.js',
    'electron/window/open-admin.js',
    'electron/window/app-topbar-view.js',
    'electron/window/bootstrap.js',
    'electron/window/connection-recovery.js',
    'electron/window/context-menu.js',
    'electron/window/lifecycle-policy.js',
    'electron/window/lifecycle.js',
    'electron/window/menu-policy.js',
    'electron/window/tray-icon.js',
    'electron/native/capture-relay.js',
    'electron/shell-theme.js',
    'electron/ui/kit/voiceroom-kit.css',
    'electron/ui/kit/fonts/jetbrainsmono-cyrillic.woff2',
    'electron/ui/kit/fonts/jetbrainsmono-latin-ext.woff2',
    'electron/ui/kit/fonts/jetbrainsmono-latin.woff2',
    'electron/ui/kit/fonts/onest-cyrillic-ext.woff2',
    'electron/ui/kit/fonts/onest-cyrillic.woff2',
    'electron/ui/kit/fonts/onest-latin-ext.woff2',
    'electron/ui/kit/fonts/onest-latin.woff2',
    'electron/preload.js',
    'electron/security/index.js',
    'electron/security/mac.js',
    'electron/security/origin.js',
    'electron/ui/app-topbar.css',
    'electron/ui/app-topbar.html',
    'electron/ui/connection-lost.html',
    'electron/ui/renderer-recovery.css',
    'electron/ui/renderer-recovery.html',
    'electron/ui/renderer-recovery.js',
    'electron/runtime-config.json',
    'electron/ui/screen-picker-preload.js',
    'electron/ui/screen-picker-preview.html',
    'electron/ui/screen-picker-preview.css',
    'electron/ui/screen-picker-icons.js',
    'electron/ui/screen-picker.js',
    'electron/policies/update-gate-policy.js',
    'electron/policies/update-gate-state.js',
    'electron/policies/update-background.js',
    'electron/policies/update-gate.js',
    'electron/ui/update-preload.js',
    'electron/ui/update-splash.css',
    'electron/ui/update-splash.html',
    'electron/ui/update-splash.js',
    'native/bin/**/*',
    'native/overlay/windows/foreground.ps1',
    'node_modules/lucide/dist/umd/lucide.min.js',
    'package.json'
  ],
  toolsets: { appimage: '1.0.3' },
  linux: {
    publish: { ...updates('linux'), channel: 'latest' },
    target: [{ target: 'AppImage', arch: ['x64'] }],
    artifactName: artifactBase.replace('${os}-${arch}', 'linux-x64') + '.AppImage',
    category: 'Network;Chat',
    icon: LINUX_ICON,
    executableName: linuxDesktopId(isDevBuild),
    desktop: {
      entry: {
        StartupWMClass: linuxDesktopId(isDevBuild),
        MimeType: `x-scheme-handler/${isDevBuild ? 'voiceroom-dev' : 'voiceroom'};`
      }
    }
  },
  mac: {
    publish: updates('mac'),
    category: 'public.app-category.social-networking',
    hardenedRuntime: false,
    icon: 'assets/logo/icon.icns',
    target: isDevBuild
      ? [
          {
            target: 'dmg',
            arch: ['arm64', 'x64']
          }
        ]
      : [
          {
            target: 'dmg',
            arch: ['arm64', 'x64']
          },
          {
            target: 'zip',
            arch: ['arm64', 'x64']
          }
        ],
    extendInfo: {
      NSMicrophoneUsageDescription: 'VoiceRoom РёСЃРїРѕР»СЊР·СѓРµС‚ РјРёРєСЂРѕС„РѕРЅ РґР»СЏ РіРѕР»РѕСЃРѕРІРѕРіРѕ С‡Р°С‚Р°.',
      NSScreenCaptureDescription: 'VoiceRoom РёСЃРїРѕР»СЊР·СѓРµС‚ Р·Р°РїРёСЃСЊ СЌРєСЂР°РЅР° РґР»СЏ РґРµРјРѕРЅСЃС‚СЂР°С†РёРё СЌРєСЂР°РЅР° СѓС‡Р°СЃС‚РЅРёРєР°Рј РєРѕРјРЅР°С‚С‹.',
      NSAudioCaptureUsageDescription: 'VoiceRoom РёСЃРїРѕР»СЊР·СѓРµС‚ СЃРёСЃС‚РµРјРЅС‹Р№ Р·РІСѓРє РІРѕ РІСЂРµРјСЏ РґРµРјРѕРЅСЃС‚СЂР°С†РёРё СЌРєСЂР°РЅР°, РµСЃР»Рё РѕРЅ РґРѕСЃС‚СѓРїРµРЅ.',
      NSCameraUsageDescription: 'VoiceRoom РЅРµ РёСЃРїРѕР»СЊР·СѓРµС‚ РєР°РјРµСЂСѓ, РЅРѕ СЃРёСЃС‚РµРјРЅС‹Р№ WebRTC-РґРёР°Р»РѕРі РјРѕР¶РµС‚ Р·Р°РїСЂРѕСЃРёС‚СЊ СЌС‚Рѕ СЂР°Р·СЂРµС€РµРЅРёРµ.'
    }
  },
  win: {
    publish: updates('windows'),
    icon: 'assets/logo/icon.ico',
    legalTrademarks: 'VoiceRoom',
    // Dev: single portable .exe (no auto-update; the dev channel skips the update
    // gate anyway). Stable: nsis installer (emits latest.yml + .blockmap so
    // electron-updater can auto-update in place) plus the portable .exe as a
    // no-install convenience download.
    target: isDevBuild
      ? [
          {
            target: 'portable',
            arch: ['x64']
          }
        ]
      : [
          {
            target: 'nsis',
            arch: ['x64']
          },
          {
            target: 'portable',
            arch: ['x64']
          }
        ]
  },
  // Only nsis needs a suffix: in stable builds it coexists with the portable .exe,
  // so it takes "-setup" while portable keeps the plain base name.
  nsis: {
    artifactName: `${artifactBase}-setup.\${ext}`,
    // Removes the (possibly disabled) autostart Run entry on uninstall.
    include: 'build/installer.nsh'
  }
};
