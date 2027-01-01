'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { desktopEntry, hasLinuxTrayHost, installLinuxDesktopEntry, isWayland, linuxDesktopId, xdgHome } =
  require('../electron/app/linux-desktop');

test('distinguishes native Wayland, an explicit XWayland launch, and X11', () => {
  const linux = { platform: 'linux', env: { XDG_SESSION_TYPE: 'wayland', DISPLAY: ':0', WAYLAND_DISPLAY: 'wayland-0' } };
  assert.equal(isWayland(linux), true);
  assert.equal(isWayland({ ...linux, commandLine: { getSwitchValue: () => 'x11' } }), false);
  assert.equal(isWayland({ ...linux, env: {} }), false);
  assert.equal(isWayland({ ...linux, env: {}, commandLine: { getSwitchValue: () => 'wayland' } }), true);
  assert.equal(isWayland({ ...linux, platform: 'darwin' }), false);
});

test('probes for a session tray host with a bounded D-Bus query', async () => {
  assert.equal(await hasLinuxTrayHost((command, args, options, done) => {
    assert.equal(command, 'dbus-send');
    assert.ok(args.includes('string:org.kde.StatusNotifierWatcher'));
    assert.ok(args.includes('string:IsStatusNotifierHostRegistered'));
    assert.ok(options.timeout < 1000);
    done(null, '   boolean true\n');
  }), true);
  assert.equal(await hasLinuxTrayHost((_cmd, _args, _options, done) => done(null, '   boolean false')), false);
  assert.equal(await hasLinuxTrayHost((_cmd, _args, _options, done) => done(new Error('missing CLI'))), false);
});

test('quotes AppImage paths and ignores relative XDG home overrides', () => {
  assert.equal(xdgHome('relative', '/home/alex', '.local/share'), '/home/alex/.local/share');
  assert.equal(xdgHome('/xdg', '/home/alex', '.local/share'), '/xdg');
  const entry = desktopEntry({
    appImage: '/home/alex/A $B %U "test"\\a.AppImage',
    id: linuxDesktopId(true),
    startMinimized: true
  });
  assert.equal(entry.split('\n').find((line) => line.startsWith('Exec=')),
    'Exec="/home/alex/A \\\\$B %%U \\\\"test\\\\"\\\\\\\\a.AppImage" --hidden');
  assert.match(entry, /StartupWMClass=ru\.dazinho\.voiceroom\.dev/);
  const equalPath = desktopEntry({ appImage: '/apps/a=b.AppImage', id: linuxDesktopId(), scheme: 'voiceroom' });
  assert.equal(equalPath.split('\n').find((line) => line.startsWith('Exec=')),
    'Exec=/bin/sh -c "exec \\\\"\\\\$0\\\\" \\\\"\\\\$@\\\\"" "/apps/a=b.AppImage" %u');
});

test('installs the desktop entry and icon once, then refreshes only the moved launcher', async () => {
  const icon = Buffer.alloc(24);
  icon.writeUInt32BE(1024, 16);
  icon.writeUInt32BE(1024, 20);
  const stored = new Map([['/staged/logo.png', icon]]);
  const writes = [];
  const io = {
    readFile: async (name) => {
      if (!stored.has(name)) throw Object.assign(new Error('missing'), { code: 'ENOENT' });
      return stored.get(name);
    },
    mkdir: async () => {},
    writeFile: async (name, data) => stored.set(name, data),
    rename: async (from, to) => { writes.push(to); stored.set(to, stored.get(from)); stored.delete(from); },
    rm: async (name) => stored.delete(name)
  };
  const id = linuxDesktopId(true);
  const iconFile = '/xdg/icons/hicolor/1024x1024/apps/' + id + '.png';
  const desktopFile = '/xdg/applications/' + id + '.desktop';
  const mimeType = 'x-scheme-handler/voiceroom-dev';
  let handler = '';
  const run = async (command, args) => {
    assert.equal(command, 'xdg-mime');
    assert.equal(args.at(-1), mimeType);
    if (args[0] === 'default') handler = args[1];
    return { stdout: handler };
  };
  const input = { appImage: '/apps/VoiceRoom.AppImage', dataHome: '/xdg', id, scheme: 'voiceroom-dev',
    iconPath: '/staged/logo.png', io, run };
  await installLinuxDesktopEntry(input);
  await installLinuxDesktopEntry(input);
  assert.equal(handler, id + '.desktop');
  assert.deepEqual(writes, [iconFile, desktopFile]);
  assert.match(stored.get(desktopFile).toString(), /MimeType=x-scheme-handler\/voiceroom-dev;/);
  assert.match(stored.get(desktopFile).toString(), /Exec="\/apps\/VoiceRoom\.AppImage" %u/);
  await installLinuxDesktopEntry({ ...input, appImage: '/new/VoiceRoom.AppImage' });
  assert.deepEqual(writes, [iconFile, desktopFile, desktopFile]);
  assert.match(stored.get(desktopFile).toString(), /Exec="\/new\/VoiceRoom\.AppImage" %u/);
});
