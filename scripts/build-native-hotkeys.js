'use strict';

const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { requireMsvcEnv } = require('./msvc-env');

const rootDir = path.join(__dirname, '..');
const nativeDir = path.join(rootDir, 'native', 'hotkeys');
const binDir = path.join(rootDir, 'native', 'bin');
const HELPER_SMOKE_TIMEOUT_MS = 5000;

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: rootDir,
    encoding: 'utf8',
    env: options.env || process.env,
    shell: false,
    stdio: options.quiet ? ['ignore', 'pipe', 'pipe'] : 'inherit'
  });

  if (result.status !== 0) {
    if (options.quiet && (!options.optional || options.reportFailure)) {
      process.stderr.write(result.stderr || result.stdout || '');
    }
    if (options.optional) return false;
    if (result.error) console.error(`${command}: ${result.error.message}`);
    process.exit(result.status || 1);
  }
  return true;
}

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

function smokeHelper(output) {
  const result = spawnSync(output, [], {
    cwd: rootDir,
    encoding: 'utf8',
    env: process.env,
    shell: false,
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: HELPER_SMOKE_TIMEOUT_MS,
    windowsHide: true
  });

  if (result.error || result.status !== 0) {
    process.stderr.write(result.stderr || result.stdout || String(result.error || 'Hotkey helper smoke failed.'));
    process.exit(result.status || 1);
  }

  const lines = String(result.stdout || '').split(/\r?\n/).filter((line) => line.trim());
  let message;
  try {
    message = lines.length === 1 ? JSON.parse(lines[0]) : null;
  } catch {
    message = null;
  }
  if (
    message?.event !== 'ready'
    || !Array.isArray(message.registered)
    || message.registered.length !== 0
    || !Array.isArray(message.failed)
    || message.failed.length !== 0
  ) {
    console.error('Hotkey helper smoke returned an invalid ready payload.');
    process.exit(1);
  }
}

function buildMacOS(options = {}) {
  const source = path.join(nativeDir, 'macos', 'VoiceRoomHotkeys.swift');
  const outputDir = path.join(binDir, 'macos');
  const output = path.join(outputDir, 'VoiceRoomHotkeys');
  ensureDir(outputDir);

  const moduleCacheDir = path.join(rootDir, 'native', '.cache', 'clang-module-cache');
  ensureDir(moduleCacheDir);
  const env = {
    ...process.env,
    CLANG_MODULE_CACHE_PATH: moduleCacheDir,
    SWIFT_MODULE_CACHE_PATH: moduleCacheDir
  };
  const commonArgs = [
    '-O',
    '-warnings-as-errors',
    '-parse-as-library',
    '-framework', 'Carbon',
    '-framework', 'CoreGraphics'
  ];
  const minimumMacOSTarget = '12.0';
  const archOutputs = [
    {
      output: path.join(outputDir, 'VoiceRoomHotkeys-arm64'),
      target: `arm64-apple-macos${minimumMacOSTarget}`
    },
    {
      output: path.join(outputDir, 'VoiceRoomHotkeys-x86_64'),
      target: `x86_64-apple-macos${minimumMacOSTarget}`
    }
  ];
  for (const item of archOutputs) fs.rmSync(item.output, { force: true });
  fs.rmSync(output, { force: true });
  const builtArchOutputs = [];
  for (const item of archOutputs) {
    const ok = run('xcrun', [
      'swiftc',
      ...commonArgs,
      '-target', item.target,
      '-o', item.output,
      source
    ], { env, optional: true, quiet: true, reportFailure: options.requireUniversal });
    if (ok) builtArchOutputs.push(item.output);
  }

  if (
    builtArchOutputs.length === archOutputs.length
    && run('lipo', ['-create', ...builtArchOutputs, '-output', output], {
      optional: true,
      quiet: true,
      reportFailure: options.requireUniversal
    })
    && run('lipo', [output, '-verify_arch', 'arm64'], {
      optional: true,
      quiet: true,
      reportFailure: options.requireUniversal
    })
    && run('lipo', [output, '-verify_arch', 'x86_64'], {
      optional: true,
      quiet: true,
      reportFailure: options.requireUniversal
    })
  ) {
    for (const archOutput of builtArchOutputs) fs.rmSync(archOutput, { force: true });
    fs.chmodSync(output, 0o755);
    smokeHelper(output);
    return;
  }

  for (const archOutput of builtArchOutputs) fs.rmSync(archOutput, { force: true });
  fs.rmSync(output, { force: true });
  if (options.requireUniversal) {
    console.error('A universal arm64+x86_64 macOS hotkey helper is required for dual-architecture packaging.');
    process.exit(1);
  }
  console.warn('Universal macOS hotkey helper build is unavailable; building the current host architecture.');
  const hostTarget = `${process.arch === 'x64' ? 'x86_64' : 'arm64'}-apple-macos${minimumMacOSTarget}`;
  run('xcrun', ['swiftc', ...commonArgs, '-target', hostTarget, '-o', output, source], { env });
  fs.chmodSync(output, 0o755);
  smokeHelper(output);
}

function buildLinux() {
  if (process.platform !== 'linux') {
    console.error('Linux native hotkeys helper must be built on Linux.');
    process.exit(1);
  }
  const flags = spawnSync('pkg-config', ['--cflags', '--libs', 'gio-2.0'], {
    cwd: rootDir,
    encoding: 'utf8'
  });
  if (flags.status !== 0) {
    console.error(flags.error?.message || flags.stderr || 'pkg-config failed.');
    process.exit(flags.status || 1);
  }
  const systemFlags = flags.stdout.trim().split(/\s+/).filter(Boolean).flatMap(flag =>
    flag.startsWith('-I') ? ['-isystem', flag.slice(2)] : [flag]);
  const outputDir = path.join(binDir, 'linux');
  ensureDir(outputDir);
  const output = path.join(outputDir, 'VoiceRoomHotkeys');
  run('g++', [
    '-std=c++17', '-O2', '-Wall', '-Wextra', '-Werror',
    ...['VoiceRoomHotkeys.cpp', 'X11.cpp', 'Portal.cpp'].map((source) => path.join(nativeDir, 'linux', source)),
    '-o', output,
    ...systemFlags, '-ldl'
  ]);
  smokeHelper(output);
}

function buildWindows(options = {}) {
  const source = path.join(nativeDir, 'windows', 'VoiceRoomHotkeys.cpp');
  const outputDir = path.join(binDir, 'windows');
  ensureDir(outputDir);

  if (process.platform !== 'win32') {
    const message = 'Windows native hotkey helper must be built on Windows with MSVC.';
    if (options.required) {
      console.error(message);
      process.exit(1);
    }
    console.warn(`Skipping optional build: ${message}`);
    return;
  }

  const output = path.join(outputDir, 'VoiceRoomHotkeys.exe');
  // Without /Fo cl.exe drops the .obj into the cwd, which is the repo root.
  const objectDir = path.join(rootDir, 'native', '.cache', 'obj');
  ensureDir(objectDir);

  run('cl.exe', [
    '/nologo',
    `/Fo:${objectDir}${path.sep}`,
    '/EHsc',
    '/std:c++17',
    '/W4',
    '/O2',
    '/MT',
    '/permissive-',
    '/utf-8',
    '/DUNICODE',
    '/D_UNICODE',
    `/Fe:${output}`,
    source,
    '/link',
    '/SUBSYSTEM:CONSOLE',
    'User32.lib'
  ], { env: requireMsvcEnv('Windows native hotkey helper') });
  smokeHelper(output);
}

const requireUniversal = process.argv.includes('--require-universal');
const targets = process.argv.slice(2).filter((target) => target !== '--require-universal');
const requestedTargets = targets.length
  ? targets
  : [process.platform === 'win32' ? 'win' : process.platform === 'darwin' ? 'mac' : process.platform === 'linux' ? 'linux' : ''];

for (const target of requestedTargets) {
  if (target === 'mac' || target === '--mac') buildMacOS({ requireUniversal });
  if (target === 'win' || target === '--win') buildWindows({ required: true });
  if (target === 'linux' || target === '--linux') buildLinux();
}
