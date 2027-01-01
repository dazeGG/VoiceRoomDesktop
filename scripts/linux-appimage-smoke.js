'use strict';

const { execFile, spawn } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { promisify } = require('node:util');

const run = promisify(execFile);

async function smoke(appImage) {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'voiceroom-appimage-'));
  const server = http.createServer((_request, response) => {
    response.setHeader('content-type', 'text/html');
    response.end('<!doctype html><title>VoiceRoom smoke</title>');
  });
  let child;
  let exited;
  let output = '';
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const configHome = path.join(temp, 'config');
    const fixture = path.join(temp, path.basename(appImage));
    await fs.copyFile(appImage, fixture);
    // Exercise the stable shell without contacting the live update server.
    await fs.chmod(fixture, 0o555);
    child = spawn(fixture, ['--ozone-platform=x11'], {
      env: {
        ...process.env,
        APPIMAGE_EXTRACT_AND_RUN: '1',
        HOME: temp,
        XDG_CONFIG_HOME: configHome,
        XDG_DATA_HOME: path.join(temp, 'data'),
        VOICE_ROOM_URL: 'http://127.0.0.1:' + server.address().port
      },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    const exit = new Promise((resolve) => {
      child.once('error', (error) => { exited = { error }; resolve(exited); });
      child.once('exit', (code, signal) => { exited = { code, signal }; resolve(exited); });
    });
    for (const stream of [child.stdout, child.stderr]) {
      stream.on('data', (chunk) => { output = (output + chunk).slice(-16_384); });
    }

    const deadline = Date.now() + 60_000;
    while (Date.now() < deadline) {
      if (exited) throw new Error('AppImage exited before startup: ' + JSON.stringify(exited));
      const { stdout } = await run('wmctrl', ['-lx'], { timeout: 2000 });
      const window = stdout.split('\n').find((line) => /ru\.dazinho\.voiceroom(?:\.dev)?\s/.test(line));
      const log = await readAppLog(configHome);
      if (/Renderer process gone:|Child process gone:/.test(log)) throw new Error(log);
      if (window && /Main window finished loading: (application|connection-lost)/.test(log)) {
        await run('wmctrl', ['-ic', window.split(/\s+/)[0]], { timeout: 2000 });
        const result = await Promise.race([exit, delay(10_000, null, { ref: false })]);
        if (result?.code !== 0) throw new Error('AppImage did not quit cleanly: ' + JSON.stringify(result));
        console.log('AppImage opened its main window, finished loading and quit cleanly.');
        return;
      }
      await delay(250);
    }
    throw new Error('Timed out waiting for the AppImage main window and page load.');
  } catch (error) {
    throw new Error(error.message + '\n' + output, { cause: error });
  } finally {
    if (child && !exited) {
      // Only terminate the AppImage started by this test.
      child.kill();
      await Promise.race([once(child, 'close'), delay(5000, null, { ref: false })]);
    }
    server.close();
    await fs.rm(temp, { recursive: true, force: true });
  }
}

async function readAppLog(configHome) {
  const files = await fs.readdir(configHome, { recursive: true }).catch((error) => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  const log = files.find((file) => file.endsWith(path.join('logs', 'main.log')));
  return log ? fs.readFile(path.join(configHome, log), 'utf8') : '';
}

if (require.main === module) {
  const [appImage] = process.argv.slice(2);
  if (!appImage || process.platform !== 'linux') {
    console.error('Usage on Linux with Xvfb and a window manager: node scripts/linux-appimage-smoke.js <AppImage>');
    process.exitCode = 1;
  } else {
    smoke(path.resolve(appImage)).catch((error) => {
      console.error(error);
      process.exitCode = 1;
    });
  }
}

module.exports = { smoke };
