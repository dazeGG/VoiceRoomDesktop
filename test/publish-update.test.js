'use strict';

const assert = require('node:assert/strict');
const { describe, it } = require('node:test');

const config = require('../electron-builder.config');
const { commands, compare, plan } = require('../scripts/publish-update');

const hash = (letter) => `${letter.repeat(86)}==`;
const entry = (name, letter, size) => `  - url: ${name}\n    sha512: ${hash(letter)}\n    size: ${size}\n`;
const metadata = (version = '1.14.0') => ({
  'latest.yml': `version: ${version}\nfiles:\n${entry(`VoiceRoom-${version}-win-x64-setup.exe`, 'A', 10)}path: x\n`,
  'latest-mac.yml': `version: ${version}\nfiles:\n${entry(`VoiceRoom-${version}-mac-x64.zip`, 'B', 99)}${entry(
    `VoiceRoom-${version}-mac-x64.dmg`, 'C', 20)}${entry(`VoiceRoom-${version}-mac-arm64.dmg`, 'D', 30)}path: x\n`,
  'latest-linux.yml': `version: ${version}\nfiles:\n${entry(`VoiceRoom-${version}-linux-x64.AppImage`, 'E', 40)}path: x\n`
});

describe('publish-update', () => {
  it('looks for updates in the folder of the system', () => {
    assert.deepEqual(config.win.publish, { provider: 'generic', url: 'https://dl.voiceroom.ru/windows' });
    assert.equal(config.linux.publish.url, 'https://dl.voiceroom.ru/linux');
    assert.equal(config.linux.artifactName, 'VoiceRoom-${version}-linux-x64.AppImage');
    assert.deepEqual(config.mac.publish, { provider: 'generic', url: 'https://dl.voiceroom.ru/mac' });
  });

  it('takes the installers of a release with their own checksums and sizes', () => {
    const { files, downloads } = plan('1.14.0', metadata());
    assert.deepEqual(JSON.parse(downloads), {
      version: '1.14.0',
      assets: {
        'win-x64': { version: '1.14.0', url: 'windows/VoiceRoom-1.14.0-win-x64-setup.exe', size: 10 },
        'mac-arm64': { version: '1.14.0', url: 'mac/VoiceRoom-1.14.0-mac-arm64.dmg', size: 30 },
        'mac-x64': { version: '1.14.0', url: 'mac/VoiceRoom-1.14.0-mac-x64.dmg', size: 20 },
        'linux-x64': { version: '1.14.0', url: 'linux/VoiceRoom-1.14.0-linux-x64.AppImage', size: 40 }
      }
    });
    assert.equal(files[2].sha512, Buffer.from(hash('C'), 'base64').toString('hex'));
  });

  it('refuses a prerelease, metadata of another version and a release without an installer', () => {
    assert.throws(() => plan('1.14.0-dev.1', metadata()), /stable/);
    assert.throws(() => plan('1.14.0', metadata('1.13.0')), /not of 1\.14\.0/);
    assert.throws(() => plan('1.14.0', { ...metadata(), 'latest.yml': 'version: 1.14.0\nfiles:\n' }), /not in the metadata/);
  });

  it('names the new version only after every file is there', () => {
    const script = commands(plan('1.14.0', metadata()), metadata());
    const lastFile = script.lastIndexOf('sha512sum -c --quiet');
    assert.ok(lastFile > 0 && lastFile < script.indexOf('> windows/latest.yml.new'));
    assert.ok(lastFile < script.indexOf('linux/.VoiceRoom.AppImage'));
    assert.ok(script.indexOf('> linux/latest-linux.yml.new') < script.indexOf('> downloads.json.new'));
    assert.match(script, /sort -V \| head -n -3.*rm -f --/);
  });

  it('compares versions by number', () => {
    assert.ok(compare('1.10.0', '1.9.9') > 0);
    assert.ok(compare('1.9.9', '2.0.0') < 0);
    assert.equal(compare('1.2.3', '1.2.3'), 0);
  });
});
