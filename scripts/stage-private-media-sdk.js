'use strict';

const { createRequire } = require('node:module');
const { readFile, copyFile } = require('node:fs/promises');
const path = require('node:path');

async function stage() {
  const desktop = path.resolve(__dirname, '..');
  const web = path.resolve(process.env.VR_VOICE_TEST_WEB || path.join(desktop, '../VoiceRoom'));
  const loadWeb = createRequire(path.join(web, 'package.json'));
  const dist = path.dirname(loadWeb.resolve('livekit-client'));
  const root = path.dirname(dist);
  const pkg = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));
  if (pkg.name !== 'livekit-client' || pkg.version !== '2.25.0') throw Error('Private media requires LiveKit JS 2.25.0');
  const dest = path.join(desktop, 'electron/ui/private-media');
  const assets = {
    'livekit-client.umd.js': path.join(dist, 'livekit-client.umd.js'),
    'livekit-client.e2ee.worker.js': path.join(dist, 'livekit-client.e2ee.worker.js'),
    'desktop-audio-source.worklet.js': path.join(web, 'packages/call/assets/desktop-audio-source.worklet.js'),
    'LIVEKIT-LICENSE': path.join(root, 'LICENSE')
  };
  const check = process.argv.includes('--check');
  for (const [file, source] of Object.entries(assets)) {
    const target = path.join(dest, file);
    if (check) {
      const [upstream, packaged] = await Promise.all([readFile(source, 'utf8'), readFile(target, 'utf8')]);
      if (upstream.replaceAll('\r\n', '\n') !== packaged.replaceAll('\r\n', '\n')) {
        throw new Error(`Packaged private media asset is out of sync: ${file}`);
      }
    } else {
      await copyFile(source, target);
    }
  }
}
stage().catch(error => { console.error(error.message); process.exitCode = 1; });
