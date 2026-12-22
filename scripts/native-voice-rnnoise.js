'use strict';

// Identical RNNoise release and model to VoiceRoom's shipped microphone worklet.
const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const { Readable } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { createWriteStream } = require('node:fs');

const revision = '904a876dce1f9ab8860c0a5000ed151f9f6eef58';
const modelDigest = '4ac81c5c0884ec4bd5907026aaae16209b7b76cd9d7f71af582094a2f98f4b43';
const files = [
  ['source.tar.gz', '975488a6b6ed404b176f9e7a72b418470e50b1e7596f875eb7799f5b785e3ebf',
    'https://codeload.github.com/xiph/rnnoise/tar.gz/' + revision],
  ['model.tar.gz', modelDigest,
    'https://media.xiph.org/rnnoise/models/rnnoise_data-0b50c45.tar.gz',
    'https://tarballs.nixos.org/sha256/' + modelDigest]
];

async function digestSource(root) {
  const sources = ['COPYING'];
  async function visit(name) {
    for (const entry of await fs.readdir(path.join(root, name), { withFileTypes: true })) {
      const file = name + '/' + entry.name;
      if (entry.isDirectory()) await visit(file);
      else if (entry.isFile() && /\.[ch]$/.test(file)) sources.push(file);
    }
  }
  await visit('src');
  await visit('include');
  const hash = createHash('sha256');
  for (const name of sources.sort()) {
    hash.update(name + '\0');
    hash.update(createHash('sha256').update(await fs.readFile(path.join(root, name))).digest());
  }
  return hash.digest('hex');
}

const sourceDigest = 'a4348a66f7fd00818352fc5cdd951efb5dca63ce6ccadcdb07c3c0f409bc66c2';

async function downloadArchive(archive, urls, request = fetch) {
  const failures = [];
  for (const url of urls) {
    try {
      const response = await request(url, { signal: AbortSignal.timeout(120000) });
      if (!response.ok || !response.body) throw new Error('HTTP ' + response.status);
      // A mirror starts from byte zero even if the previous stream broke mid-transfer.
      await pipeline(Readable.fromWeb(response.body), createWriteStream(archive));
      return;
    } catch (error) {
      failures.push(new URL(url).hostname + ': ' + (error.cause?.code || error.message));
    }
  }
  throw new Error('Failed to download RNNoise ' + path.basename(archive) + ' (' + failures.join(', ') + ')');
}

async function prepareRnnoise(crate) {
  const cache = path.join(crate, '.webrtc', 'rnnoise-v0.2');
  const source = path.join(cache, 'source');
  if (await digestSource(source).catch(() => '') === sourceDigest) return source;
  await fs.mkdir(cache, { recursive: true });
  const stage = await fs.mkdtemp(path.join(cache, 'staging-'));
  try {
    const tar = path.join(process.env.SystemRoot, 'System32', 'tar.exe');
    const fresh = path.join(stage, 'source');
    await fs.mkdir(fresh);
    for (const [name, expected, ...urls] of files) {
      const archive = path.join(stage, name);
      try {
        await fs.copyFile(path.join(cache, name), archive);
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        await downloadArchive(archive, urls);
      }
      const hash = createHash('sha256').update(await fs.readFile(archive)).digest('hex');
      if (hash !== expected) throw new Error('RNNoise archive digest mismatch for ' + name);
      const members = name === 'source.tar.gz' ? ['--strip-components', '1']
        : ['src/rnnoise_data.h', 'src/rnnoise_data.c'];
      execFileSync(tar, ['-xf', archive, '-C', fresh, ...members], { windowsHide: true });
      await fs.copyFile(archive, path.join(cache, name));
    }
    if (await digestSource(fresh) !== sourceDigest) throw new Error('RNNoise native source digest mismatch');
    // Keep an installed tree immutable. Recover a damaged cache by preparing
    // the replacement first; concurrent builders may also have completed it.
    if (await digestSource(source).catch(() => '') !== sourceDigest) {
      try { await fs.rename(source, path.join(stage, 'previous')); } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
      await fs.rename(fresh, source).catch(async error => {
        if (await digestSource(source).catch(() => '') !== sourceDigest) throw error;
      });
    }
    return source;
  } finally { await fs.rm(stage, { recursive: true, force: true }); }
}

module.exports = { prepareRnnoise, digestSource, downloadArchive };
