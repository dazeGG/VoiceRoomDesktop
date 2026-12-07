'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { extractFile } = require('@electron/asar');
const { VoiceSession } = require('../electron/native/voice');
const builderConfig = require('../electron-builder.config');

async function verify(resources) {
  const root = path.join(__dirname, '..');
  const archive = path.join(resources, 'app.asar');
  const runtimeConfig = path.join('electron', 'runtime-config.json');
  assert.ok(extractFile(archive, runtimeConfig).equals(fs.readFileSync(path.join(root, runtimeConfig))), runtimeConfig);
  const modules = path.join(root, 'electron', 'native');
  for (const name of fs.readdirSync(modules).filter(file => /^voice.*\.js$/.test(file) || file === 'private-agreement.cjs')) {
    const relative = path.join('electron', 'native', name);
    assert.ok(extractFile(archive, relative).equals(fs.readFileSync(path.join(modules, name))), relative);
  }
  for (const relative of builderConfig.files.filter(file => file.startsWith('electron/ui/private-media/'))) {
    assert.ok(extractFile(archive, path.normalize(relative)).equals(fs.readFileSync(path.join(root, relative))), relative);
  }
  const bin = path.join('native', 'bin', 'windows');
  const unpacked = path.join(resources, 'app.asar.unpacked', bin);
  for (const name of ['VoiceRoomVoice.exe', 'RNNoise-LICENSE.txt', 'Chromium-Compressor-LICENSE.txt', 'LiveKit-LICENSE.txt', 'LiveKit-NOTICE.md']) {
    assert.ok(fs.readFileSync(path.join(unpacked, name)).equals(fs.readFileSync(path.join(root, bin, name))), name);
  }
  for (const mode of [{}, { ownerV2: true }, { privateV1: true }]) {
    const session = new VoiceSession(path.join(unpacked, 'VoiceRoomVoice.exe'), { ...mode, callScoped: true });
    try {
      const capabilities = await session.start();
      assert.equal(capabilities.publish, Boolean(mode.ownerV2 || mode.privateV1));
      assert.equal(capabilities.capture, Boolean(mode.ownerV2 || mode.privateV1));
      assert.equal(capabilities.browserPlayoutVersion, mode.ownerV2 ? 1 : undefined);
      assert.equal(capabilities.privatePlayoutVersion, mode.privateV1 ? 1 : undefined);
      if (mode.privateV1) assert.equal(capabilities.privateVersion, 1);
    } finally {
      assert.equal(await session.stop(), true, 'Packaged voice helper did not exit');
    }
  }
}

verify(path.resolve(process.argv[2])).catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
