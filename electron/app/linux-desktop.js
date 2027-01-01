'use strict';

const { execFile } = require('node:child_process');
const fs = require('node:fs/promises');
const { promisify } = require('node:util');
const { randomUUID } = require('node:crypto');
const path = require('node:path').posix;

const runCommand = promisify(execFile);
const LINUX_ICON = 'assets/logo/icon.png';

function linuxDesktopId(dev = false) {
  return dev ? 'ru.dazinho.voiceroom.dev' : 'ru.dazinho.voiceroom';
}

function isWayland({ platform = process.platform, commandLine, env = process.env } = {}) {
  if (platform !== 'linux') return false;
  const ozone = commandLine?.getSwitchValue('ozone-platform');
  if (ozone && ozone !== 'auto') return ozone === 'wayland';
  // Electron 44 resolves auto from the desktop session.
  return env.XDG_SESSION_TYPE === 'wayland';
}

function hasLinuxTrayHost(run = execFile) {
  return new Promise((resolve) => {
    run('dbus-send', [
      '--session', '--print-reply', '--reply-timeout=500', '--dest=org.kde.StatusNotifierWatcher',
      '/StatusNotifierWatcher', 'org.freedesktop.DBus.Properties.Get',
      'string:org.kde.StatusNotifierWatcher', 'string:IsStatusNotifierHostRegistered'
    ], { timeout: 750 }, (error, stdout) => resolve(!error && /\bboolean true\b/.test(stdout)));
  });
}

function writeDesktopFileIfChanged(file, contents, io) {
  try {
    if (io.readFileSync(file, 'utf8') === contents) return;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  io.mkdirSync(path.dirname(file), { recursive: true });
  const temp = file + '.' + randomUUID() + '.tmp';
  try {
    io.writeFileSync(temp, contents, { flag: 'wx' });
    io.renameSync(temp, file);
  } finally {
    io.rmSync(temp, { force: true });
  }
}

function xdgHome(value, home, fallback) {
  return value && path.isAbsolute(value) ? value : path.join(home, fallback);
}

function quoteExecArgument(value) {
  const quoted = value.replace(/[\x22\x24\x60\\]/g, '\\$&').replace(/%/g, '%%');
  return '"' + quoted.replaceAll('\\', '\\\\').replaceAll('\n', '\\n')
    .replaceAll('\r', '\\r').replaceAll('\t', '\\t') + '"';
}

function desktopEntry({ appImage, id, scheme, startMinimized = false }) {
  // An equals sign is forbidden in the executable token. In that case use a
  // fixed shell command with the AppImage path passed as a positional argument.
  const executable = appImage.includes('=')
    ? '/bin/sh -c ' + quoteExecArgument('exec "$0" "$@"') + ' ' + quoteExecArgument(appImage)
    : quoteExecArgument(appImage);
  const exec = executable + (scheme ? ' %u' : startMinimized ? ' --hidden' : '');
  return [
    '[Desktop Entry]', 'Type=Application', 'Name=VoiceRoom', 'Terminal=false',
    'Exec=' + exec, 'Icon=' + id, 'StartupWMClass=' + id,
    ...(scheme ? ['Categories=Network;Chat;', 'MimeType=x-scheme-handler/' + scheme + ';'] : []),
    ''
  ].join('\n');
}

async function writeIfChanged(file, contents, io) {
  try {
    if ((await io.readFile(file)).equals(contents)) return;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  await io.mkdir(path.dirname(file), { recursive: true });
  const temp = file + '.' + randomUUID() + '.tmp';
  try {
    await io.writeFile(temp, contents, { flag: 'wx' });
    await io.rename(temp, file);
  } finally {
    await io.rm(temp, { force: true });
  }
}

async function installLinuxDesktopEntry({ appImage, dataHome, id, scheme, iconPath, io = fs, run = runCommand }) {
  const icon = await io.readFile(iconPath);
  const iconSize = icon.readUInt32BE(16) + 'x' + icon.readUInt32BE(20);
  await writeIfChanged(path.join(dataHome, 'icons/hicolor', iconSize, 'apps', id + '.png'), icon, io);
  await writeIfChanged(path.join(dataHome, 'applications', id + '.desktop'),
    Buffer.from(desktopEntry({ appImage, id, scheme })), io);
  const mimeType = 'x-scheme-handler/' + scheme;
  const options = { timeout: 1500 };
  const current = await run('xdg-mime', ['query', 'default', mimeType], options);
  if (!current.stdout.trim()) {
    await run('xdg-mime', ['default', id + '.desktop', mimeType], options);
  }
}

module.exports = {
  LINUX_ICON, desktopEntry, hasLinuxTrayHost, installLinuxDesktopEntry, isWayland, linuxDesktopId,
  writeDesktopFileIfChanged, xdgHome
};
