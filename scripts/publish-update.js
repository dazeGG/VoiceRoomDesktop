'use strict';

// Puts a published GitHub release on dl.voiceroom.ru, where the program looks for updates and the
// site for downloads:
//   node scripts/publish-update.js v1.14.0
// The server takes the files from GitHub itself, so CI of this public repository holds no key to it.
// What names the new version is replaced last: nobody is offered a file that is not there yet.
const { spawnSync } = require('node:child_process');

const site = 'https://dl.voiceroom.ru';
const host = process.env.VOICE_ROOM_UPDATES_HOST || 'daze@193.233.91.146';
const place = 'VoiceRoom/static/dl';
const releases = 'https://github.com/dazeGG/VoiceRoomDesktop/releases/download';
const KEEP = 3;
const UPDATE_FEEDS = { windows: 'latest.yml', linux: 'latest-linux.yml' };

// `latest` is an address that never changes: the site uses it when it does not know the version.
// The zips of macOS are left out: only its own updates need them, and those are off until the
// builds are signed (MAC_AUTO_UPDATE_ENABLED). latest-mac.yml has to come with them then.
const BUILDS = {
  'win-x64': { folder: 'windows', suffix: 'win-x64-setup.exe', latest: 'VoiceRoom-setup.exe', metadata: 'latest.yml' },
  'mac-arm64': { folder: 'mac', suffix: 'mac-arm64.dmg', latest: 'VoiceRoom-arm64.dmg', metadata: 'latest-mac.yml' },
  'mac-x64': { folder: 'mac', suffix: 'mac-x64.dmg', latest: 'VoiceRoom-x64.dmg', metadata: 'latest-mac.yml' },
  'linux-x64': { folder: 'linux', suffix: 'linux-x64.AppImage', latest: 'VoiceRoom.AppImage', metadata: 'latest-linux.yml' }
};

function numbers(version) {
  const parts = /^(\d+)\.(\d+)\.(\d+)$/.exec(version || '');
  if (!parts) throw new Error(`Not a stable version: ${version}`);
  return parts.slice(1).map(Number);
}

function compare(a, b) {
  const [left, right] = [numbers(a), numbers(b)];
  const at = left.findIndex((part, index) => part !== right[index]);
  return at < 0 ? 0 : left[at] - right[at];
}

/** One file of the metadata electron-builder writes. */
function fileOf(yml, name) {
  const entry = (yml || '').split(/^ {2}- /m).find((part) => part.startsWith(`url: ${name}\n`)) || '';
  const sha512 = /^ {4}sha512: ([A-Za-z0-9+/]{86}==)$/m.exec(entry)?.[1];
  const size = Number(/^ {4}size: (\d+)$/m.exec(entry)?.[1]);
  if (!sha512 || !size) throw new Error(`${name} is not in the metadata of the release`);
  return { sha512: Buffer.from(sha512, 'base64').toString('hex'), size };
}

/** What to put on the server, from the metadata of a release by its file name. */
function plan(version, metadata) {
  numbers(version);
  for (const [name, text] of Object.entries(metadata)) {
    if (!text.startsWith(`version: ${version}\n`)) throw new Error(`${name} is not of ${version}`);
  }
  const files = Object.entries(BUILDS).map(([id, build]) => {
    const name = `VoiceRoom-${version}-${build.suffix}`;
    return {
      ...build,
      id,
      name,
      from: `${releases}/v${version}/${name}`,
      ...fileOf(metadata[build.metadata], name)
    };
  });
  // Each build has its own version: Windows will have the one of another program one day.
  const assets = files.map(({ id, folder, name, size }) => [id, { version, url: `${folder}/${name}`, size }]);
  return { files, downloads: `${JSON.stringify({ version, assets: Object.fromEntries(assets) }, null, 2)}\n` };
}

const write = (file, text) =>
  `echo ${Buffer.from(text).toString('base64')} | base64 -d > ${file}.new; chmod 644 ${file}.new; mv ${file}.new ${file}`;

/** The commands for the server, all files first. */
function commands({ files, downloads }, metadata) {
  const lines = ['set -euo pipefail', `cd ${place}`, 'mkdir -p windows mac linux'];
  for (const { folder, name, from, sha512 } of files) {
    const [file, part] = [`${folder}/${name}`, `${folder}/.${name}`];
    lines.push(
      `if ! echo '${sha512}  ${file}' | sha512sum -c --status 2>/dev/null; then`,
      `  curl -fsSL --retry 3 --max-time 900 -o ${part} ${from}`,
      `  echo '${sha512}  ${part}' | sha512sum -c --quiet`,
      `  chmod 644 ${part}`,
      `  mv ${part} ${file}`,
      'fi'
    );
  }
  for (const { folder, name, latest } of files) {
    lines.push(`ln -sfn ${name} ${folder}/.${latest}`, `mv -T ${folder}/.${latest} ${folder}/${latest}`);
  }
  for (const [folder, feed] of Object.entries(UPDATE_FEEDS)) {
    lines.push(write(`${folder}/${feed}`, metadata[feed]));
  }
  lines.push(write('downloads.json', downloads));
  // Only installers of this program: the folder of Windows also serves VoiceRoom R.
  for (const { folder, suffix } of files) {
    const own = `^VoiceRoom-[0-9.]+-${suffix.replaceAll('.', '[.]')}$`;
    lines.push(`(cd ${folder}; ls | { grep -E '${own}' || true; } | sort -V | head -n -${KEEP} | xargs -r rm -f --)`);
  }
  return `${lines.join('\n')}\n`;
}

async function read(url, missing) {
  const answer = await fetch(url, { cache: 'no-store', signal: AbortSignal.timeout(30_000) });
  if (answer.status === 404 && missing !== undefined) return missing;
  if (!answer.ok) throw new Error(`${url}: HTTP ${answer.status}`);
  return answer.text();
}

async function publish(tag) {
  const version = tag.replace(/^v/, '');
  numbers(version);
  const from = `${releases}/v${version}`;
  const metadata = {
    'latest.yml': await read(`${from}/latest.yml`),
    'latest-mac.yml': await read(`${from}/latest-mac.yml`),
    'latest-linux.yml': await read(`${from}/latest-linux.yml`)
  };
  const planned = plan(version, metadata);

  const live = await read(`${site}/downloads.json`, '');
  if (live && compare(version, JSON.parse(live).version) < 0) {
    throw new Error(`${JSON.parse(live).version} is out already; programs never go back`);
  }

  console.log(`${host} takes ${version} from GitHub`);
  const done = spawnSync('ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=15', host, 'bash -s'], {
    input: commands(planned, metadata),
    stdio: ['pipe', 'inherit', 'inherit'],
    windowsHide: true
  });
  if (done.error) throw done.error;
  if (done.status !== 0) throw new Error(`${host} ended with ${done.status}`);

  for (const { folder, name, latest, size } of planned.files) {
    for (const file of [name, latest]) {
      const url = `${site}/${folder}/${file}`;
      const there = await fetch(url, { method: 'HEAD', signal: AbortSignal.timeout(30_000) });
      if (!there.ok || Number(there.headers.get('content-length')) !== size) {
        throw new Error(`${url} is not what was put there (HTTP ${there.status})`);
      }
    }
  }
  for (const [folder, feed] of Object.entries(UPDATE_FEEDS)) {
    if ((await read(`${site}/${folder}/${feed}`)) !== metadata[feed]) throw new Error(`${feed} is not served`);
  }
  if ((await read(`${site}/downloads.json`)) !== planned.downloads) throw new Error('downloads.json is not served');
  console.log(`${site} serves ${version}`);
}

module.exports = { commands, compare, plan };

if (require.main === module) {
  const tag = process.argv[2];
  (tag ? publish(tag) : Promise.reject(new Error('Which release? For example v1.14.0'))).catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
