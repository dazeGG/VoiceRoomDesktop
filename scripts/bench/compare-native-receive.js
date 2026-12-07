'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const assert = require('node:assert/strict');
const { spawn, execFileSync } = require('node:child_process');
const { createHash, randomUUID } = require('node:crypto');
const { createRequire } = require('node:module');
const { once } = require('node:events');
const { createInterface } = require('node:readline');
const { setTimeout: delay } = require('node:timers/promises');
const { run } = require('./native-voice-performance');
const { summarizeReceive } = require('./report-native-receive');
const { report: summarizeSoak } = require('./evaluate-receive-soak');
const { jwt } = require('../../test/fixtures/native-voice-livekit');
const { duplexObserver } = require('./duplex-observer');
const { SCREEN_PROFILE, SOURCES, MEDIA_SOURCES, buildMixedBundle, completeMedia, verifyProgress, compareDecodedProfiles,
  monitorMixedProgress, layerMetadata, screenAvOffset, mixedObserver } = require('./mixed-media-observer');

const port = Number(process.env.VR_BENCH_PORT || 19782);
assert.ok(Number.isInteger(port) && port > 1024 && port <= 65532, 'Loopback benchmark port out of range');
const base = 'http://127.0.0.1:' + port;
const url = base.replace('http:', 'ws:');
const sha256 = file => createHash('sha256').update(fs.readFileSync(file)).digest('hex');

async function observeServer(sfuPort = port) {
  const res = await fetch('http://127.0.0.1:' + (sfuPort + 3) + '/metrics', { signal: AbortSignal.timeout(1500) });
  assert.ok(res.ok);
  const rows = (await res.text()).split('\n');
  const result = { elapsedMs: performance.now(), bytes: {}, packets: {} };
  for (const row of rows) {
    const [key, value] = row.split(' ');
    if (key === 'process_cpu_seconds_total') result.cpuMs = Number(value) * 1000;
    if (key === 'process_resident_memory_bytes') result.rssBytes = Number(value);
    const metric = key.match(/^livekit_packet_(bytes|total)(?:_total)?\{(.*)\}$/);
    if (!metric) continue;
    const direction = metric[2].match(/direction="(incoming|outgoing)"/)?.[1];
    if (!direction) continue;
    const counter = metric[1] === 'bytes' ? result.bytes : result.packets;
    counter[direction] = (counter[direction] ?? 0) + Number(value);
  }
  assert.ok(Number.isFinite(result.cpuMs) && result.rssBytes > 0);
  return result;
}

async function main() {
  const [output, mode = '5', amount, soakSeconds = '28800'] = process.argv.slice(2);
  assert.ok(output, 'Usage: compare-native-receive.js new-output-directory [blocks seconds | --soak browser|native [seconds]]');
  const soak = mode === '--soak';
  const unified = soak ? amount === 'unified' : process.env.VR_BENCH_UNIFIED === '1';
  const duplex = process.env.VR_BENCH_DUPLEX === '1';
  const mixed = process.env.VR_BENCH_MIXED === '1';
  if (duplex) assert.ok(unified && !soak, 'Duplex qualification requires paired browser/unified trials');
  if (mixed) assert.ok(duplex && !soak, 'Mixed qualification requires duplex browser/unified trials');
  if (soak) assert.ok(['browser', 'native', 'unified'].includes(amount), 'Select a browser, native or unified soak.');
  const blocks = soak ? 1 : Number(mode);
  const seconds = Number(soak ? soakSeconds : (amount ?? 15));
  assert.ok(Number.isInteger(blocks) && blocks >= 1 && blocks <= 100 && Number.isInteger(seconds) && seconds >= 2 && seconds <= 86400);
  const serverExe = process.env.VR_VOICE_TEST_LIVEKIT;
  const helper = process.env.VR_BENCH_HELPER;
  const sender = process.env.VR_BENCH_SENDER;
  const sibling = process.env.VR_VOICE_TEST_WEB || path.resolve(__dirname, '../../../VoiceRoom');
  const bundle = process.env.VR_BENCH_BUNDLE || path.join(sibling, 'node_modules/livekit-client/dist/livekit-client.umd.js');
  const worklet = process.env.VR_BENCH_WORKLET || path.join(sibling, 'packages/call/assets/audio-gate.worklet.js');
  const playoutWorklet = path.join(sibling, 'packages/call/assets/desktop-audio-source.worklet.js');
  const inputFiles = mixed ? [serverExe, helper, worklet, playoutWorklet] : [serverExe, helper, sender, bundle];
  for (const file of inputFiles) assert.ok(file && fs.statSync(file).isFile(), 'Missing benchmark input');
  const serverVersion = execFileSync(serverExe, ['--version'], { encoding: 'utf8', windowsHide: true }).trim();
  assert.equal(serverVersion, 'livekit-server version 1.13.11-vr.1');
  const config = ['port: ' + port, 'prometheus_port: ' + (port + 3), 'rtc:',
    '  tcp_port: ' + (port + 1), '  udp_port: ' + (port + 2), '  use_external_ip: false',
    ...(mixed ? ['  congestion_control:', '    enabled: false'] : [])].join('\n');
  const children = [];
  function start(exe, args, stdio) {
    const child = spawn(exe, args, { stdio, windowsHide: true });
    const closed = once(child, 'close');
    closed.catch(() => {});
    children.push({ child, closed });
    return child;
  }
  const cleanup = () => { for (const { child } of children) if (child.exitCode === null) child.kill(); };
  // Terminate only private fixtures started by this run.
  process.once('exit', cleanup);
  let observer;
  let buildDir;
  let observerTimer;
  let observerCheck;
  let observerFailure;
  let observerProgress;
  try {
    const server = start(serverExe, ['--dev', '--config-body', config, '--bind', '127.0.0.1',
      '--node-ip', '127.0.0.1'], 'ignore');
    const deadline = performance.now() + 10000;
    while (!await fetch(base, { signal: AbortSignal.timeout(500) }).then(res => res.ok, () => false)) {
      assert.ok(server.exitCode === null && performance.now() < deadline, 'Loopback SFU startup failed.');
      await delay(100);
    }
    // Allow a port conflict to surface even if another HTTP service answered.
    await delay(200);
    assert.equal(server.exitCode, null, 'Loopback SFU exited.');
    const room = 'receive-bench-' + randomUUID();
    const lifetimeSeconds = (soak ? 1 : blocks * 4) * (seconds + 45) + 120;
    let publisher;
    let sid;
    let mixedBundle;
    let admin;
    const identity = 'listener#owner.' + randomUUID().replaceAll('-', '');
    const mediaIdentity = 'listener#media.' + randomUUID().replaceAll('-', '');
    if (!mixed) {
      publisher = start(sender, [url, '8000'], ['pipe', 'pipe', 'ignore']);
      const lines = createInterface({ input: publisher.stdout });
      const first = once(lines, 'line', { signal: AbortSignal.timeout(12000) });
      publisher.stdin.write(jwt(room, 'bench-speaker', true, lifetimeSeconds) + '\n');
      [sid] = await first;
    }
    let adminToken;
    if (duplex) {
      const { AccessToken, RoomServiceClient } = createRequire(path.join(sibling, 'package.json'))('livekit-server-sdk');
      const adminGrant = new AccessToken('devkey', 'secret', { ttl: lifetimeSeconds });
      adminGrant.addGrant({ roomAdmin: true, room });
      adminToken = await adminGrant.toJwt();
      if (mixed) {
        buildDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vr-mixed-bench-'));
        mixedBundle = path.join(buildDir, 'renderer.js');
        await buildMixedBundle(sibling, mixedBundle);
        admin = new RoomServiceClient(base, 'devkey', 'secret');
        observer = await mixedObserver({ sibling, bundle: mixedBundle, url,
          token: jwt(room, 'bench-mixed-peer', false, lifetimeSeconds),
          peerIdentities: [{ identity: 'listener', sources: SOURCES }, { identity, sources: ['microphone'] },
            { identity: mediaIdentity, sources: MEDIA_SOURCES }] });
        await admin.updateParticipant(room, 'bench-mixed-peer', {
          permission: { canSubscribe: true, canPublish: true, canPublishData: false, canPublishSources: [1, 2, 3, 4] }
        });
        sid = await observer.publish();
      } else {
        observer = await duplexObserver({ sibling, bundle, url, token: jwt(room, 'bench-observer', false, lifetimeSeconds) });
      }
    }
    assert.match(sid, /^TR_/);
    const fixture = path.join(__dirname, 'receive-performance-fixture.js');
    function variant(arm) {
      const voiceIdentity = arm === 'unified' ? identity : 'listener#voice.bench';
      const webIdentity = mixed && arm === 'unified' ? mediaIdentity : 'listener';
      return { exe: require('electron'), args: [fixture],
        env: { ELECTRON_RUN_AS_NODE: undefined, VR_BENCH_ARM: arm, VR_BENCH_URL: url, VR_BENCH_SID: sid, VR_BENCH_HELPER: helper,
          VR_BENCH_BUNDLE: mixedBundle ?? bundle, VR_BENCH_WEB_TOKEN: jwt(room, webIdentity, false, lifetimeSeconds),
          VR_BENCH_ROOM: room, VR_BENCH_IDENTITY: voiceIdentity, VR_BENCH_NATIVE_TOKEN: jwt(room, voiceIdentity, false, lifetimeSeconds),
          VR_BENCH_WORKLET: worklet, VR_BENCH_DUPLEX: duplex ? '1' : '0', VR_BENCH_ADMIN: adminToken,
          ...(mixed && { VR_BENCH_MIXED: '1', VR_BENCH_MEDIA_IDENTITY: webIdentity, VR_BENCH_PLAYOUT_WORKLET: playoutWorklet }) } };
    }
    await run({ blocks, ...(soak && { arm: amount === 'browser' ? 'a' : 'b' }), durationMs: seconds * 1000, sampleMs: 1000,
      warmupMs: mixed ? 9000 : 3000, readyTimeoutMs: mixed ? 45000 : 25000,
      a: variant('browser'), b: variant(unified ? 'unified' : 'native') }, output, async boundary => {
        const stats = await observeServer();
        if (mixed) {
          if (boundary === 'end') {
            clearInterval(observerTimer);
            await observerCheck;
            if (observerFailure) throw observerFailure;
          }
          const remote = await observer.read();
          assert.ok(completeMedia(remote, SOURCES), 'Independent peer received incomplete media: ' + JSON.stringify(remote));
          const split = remote.tracks.microphone.identity === identity;
          assert.ok(SOURCES.every(source => remote.tracks[source].identity ===
            (split ? (source === 'microphone' ? identity : mediaIdentity) : 'listener')));
          const participants = await admin.listParticipants(room);
          const expected = split ? [identity, mediaIdentity, 'bench-mixed-peer'] : ['listener', 'bench-mixed-peer'];
          assert.deepEqual(participants.map(participant => participant.identity).sort(), expected.sort());
          stats.mixed = { remote, screenAvOffsetMs: screenAvOffset(remote) };
          if (boundary === 'start') {
            observerProgress = monitorMixedProgress(remote, SOURCES);
            observerFailure = undefined;
            observerTimer = setInterval(() => {
              if (observerCheck || observerFailure) return;
              observerCheck = observer.read().then(snapshot => observerProgress.observe(snapshot))
                .catch(error => { observerFailure = error; })
                .finally(() => { observerCheck = undefined; });
            }, 500);
          } else {
            observerProgress.observe(remote);
            stats.mixed.longestSourceGapsMs = observerProgress.longestGaps();
          }
          for (const participant of participants) {
            const sources = participant.identity === mediaIdentity ? MEDIA_SOURCES
              : participant.identity === identity ? ['microphone'] : SOURCES;
            const permissions = { camera: 1, microphone: 2, screen_share: 3, screen_share_audio: 4 };
            const permission = participant.permission;
            assert.ok(permission.canSubscribe && permission.canPublish && !permission.canPublishData);
            assert.deepEqual([...permission.canPublishSources].sort(), sources.map(source => permissions[source]).sort());
            const tracks = layerMetadata(participant, sources);
            if (participant.identity === 'bench-mixed-peer') stats.mixed.peerPublications = tracks;
            else Object.assign(stats.mixed.clientPublications ??= {}, tracks);
          }
        } else if (observer) {
          stats.remoteMicrophone = await observer.read();
          assert.ok(stats.remoteMicrophone?.samples > 0 && stats.remoteMicrophone.energy > 0,
            'Remote did not decode synthetic microphone audio: ' + JSON.stringify(stats.remoteMicrophone));
        }
        return stats;
      });
    if (publisher) assert.equal(publisher.exitCode, null);
    assert.equal(server.exitCode, null);
    if (mixed) {
      const { runs } = JSON.parse(fs.readFileSync(path.join(output, 'result.json'), 'utf8'));
      const baseline = runs[0].server.start.mixed;
      const readClient = label => JSON.parse(fs.readFileSync(path.join(output, label + '.ready.media.json'), 'utf8'));
      const browserBaseline = readClient(runs[0].label).start;
      for (const { label, server: { start, end } } of runs) {
        verifyProgress(start.mixed.remote, end.mixed.remote, SOURCES);
        for (const sample of [start.mixed, end.mixed]) {
          assert.deepEqual(sample.clientPublications, baseline.clientPublications, 'Client published unequal media profiles');
          assert.deepEqual(sample.peerPublications, baseline.peerPublications, 'Peer changed its publishing profile');
          compareDecodedProfiles(baseline.remote, sample.remote, SOURCES);
        }
        const observed = readClient(label);
        const sources = Object.keys(observed.end.tracks);
        compareDecodedProfiles(browserBaseline, observed.start, sources);
        compareDecodedProfiles(browserBaseline, observed.end, sources);
      }
      fs.copyFileSync(mixedBundle, path.join(output, 'mixed-renderer.js'), fs.constants.COPYFILE_EXCL);
    } else if (duplex) {
      const { runs } = JSON.parse(fs.readFileSync(path.join(output, 'result.json'), 'utf8'));
      for (const { server: { start, end } } of runs) {
        assert.equal(start.remoteMicrophone.sid, end.remoteMicrophone.sid);
        assert.ok(end.remoteMicrophone.samples > start.remoteMicrophone.samples && end.remoteMicrophone.energy > start.remoteMicrophone.energy);
      }
    }
    const report = soak ? summarizeSoak(output) : summarizeReceive(output);
    fs.writeFileSync(path.join(output, soak ? 'soak.json' : 'comparison.json'), JSON.stringify(report, null, 2) + '\n', { flag: 'wx' });
    const revision = cwd => execFileSync('git', ['rev-parse', 'HEAD'], { cwd, encoding: 'utf8', windowsHide: true }).trim();
    fs.writeFileSync(path.join(output, 'fixture.json'), JSON.stringify({
      scenario: mixed ? 'bidirectional synthetic microphone, camera, screen video and stereo screen audio'
        : duplex ? 'two synthetic 400 Hz microphones, bidirectional voice, remote decode verified, no hardware'
        : 'one synthetic microphone on loopback, silent output, receive-only, warmed',
      nativeRoute: mixed ? 'Rust microphone and voice receive with Chromium media child and native browser PCM mix'
        : unified ? 'single owner, no Chromium media connection' : 'receive companion plus Chromium connection',
      ...(mixed && { screenProfile: SCREEN_PROFILE, loopbackSfuCongestionControl: false,
        requestedCameraLayer: '320x180', requestedScreenLayer: '960x540', routingPilot: seconds < 30,
        observerChromiumVersion: observer.chromiumVersion,
        sdkVersion: JSON.parse(fs.readFileSync(path.join(sibling, 'node_modules/livekit-client/package.json'), 'utf8')).version }),
      serverVersion, electronVersion: require('electron/package.json').version,
      cpuModel: require('node:os').cpus()[0]?.model, desktopHead: revision(path.join(__dirname, '../..')),
      browserHead: fs.existsSync(path.join(sibling, '.git')) ? revision(sibling) : null,
      sha256: { server: sha256(serverExe), helper: sha256(helper),
        ...(mixed ? {
          mixedBundle: sha256(mixedBundle), playoutWorklet: sha256(playoutWorklet),
          driver: sha256(__filename), client: sha256(fixture), sampler: sha256(path.join(__dirname, 'windows-process-tree.cpp')),
          preload: sha256(path.join(__dirname, 'mixed-media-preload.cjs')),
          observer: sha256(path.join(__dirname, 'mixed-media-observer.js')),
          report: sha256(path.join(__dirname, 'report-native-receive.js'))
        }
          : { sender: sha256(sender), browserSdk: sha256(bundle) }),
        ...(duplex && { browserSilenceFloor: sha256(worklet) }) }
    }, null, 2) + '\n', { flag: 'wx' });
    if (soak && seconds >= 28800) assert.ok(report.passed, 'The captured soak did not pass its release criteria.');
  } finally {
    try {
      clearInterval(observerTimer);
      if (observer) await observer.close();
      await observerCheck;
    } finally {
      cleanup();
      await Promise.allSettled(children.map(({ closed }) => closed));
      if (buildDir) fs.rmSync(buildDir, { recursive: true, force: true });
      process.off('exit', cleanup);
    }
  }
}

if (require.main === module) main().catch(error => { console.error(error.message); process.exitCode = 1; });
module.exports = { observeServer };
