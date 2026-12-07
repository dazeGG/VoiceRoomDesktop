'use strict';

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { randomUUID, createHmac } = require('node:crypto');
const { EventEmitter, once } = require('node:events');
const { mkdtempSync, readFileSync, rmSync, writeFileSync, copyFileSync } = require('node:fs');
const { createServer } = require('node:http');
const { createRequire } = require('node:module');
const { tmpdir } = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { setTimeout: delay } = require('node:timers/promises');
const { createNativeVoiceIpc } = require('../electron/native/voice-ipc');
const { VoiceSession } = require('../electron/native/voice');
const { writeMicFixture } = require('../scripts/bench/duplex-observer');
const { startLiveKit, LOOPBACK_ICE_ARG } = require('./fixtures/native-voice-livekit');

const {
  VR_VOICE_TEST_WEB: web,
  VR_VOICE_TEST_OWNER_HELPER: helper,
  VR_VOICE_TEST_LIVEKIT: server,
} = process.env;
const pairs = Number(process.env.VR_VOICE_TEST_PTT_PAIRS || 1);
function token(room, identity, attributes) {
  const part = (obj) => Buffer.from(JSON.stringify(obj)).toString('base64url');
  const video = {
    room,
    roomJoin: true,
    canSubscribe: true,
    canPublish: !attributes,
    canPublishData: false,
    canUpdateOwnMetadata: false,
    canPublishSources: attributes ? [] : ['microphone'],
  };
  const body =
    part({ alg: 'HS256', typ: 'JWT' }) +
    '.' +
    part({
      iss: 'devkey',
      sub: identity,
      video,
      exp: Math.floor(Date.now() / 1000) + 180,
      ...(attributes && { attributes }),
    });
  return body + '.' + createHmac('sha256', 'secret').update(body).digest('base64url');
}
async function until(check, label, timeout = 10000) {
  const deadline = Date.now() + timeout;
  while (!(await check())) {
    assert.ok(Date.now() < deadline, label);
    await delay(25);
  }
}
test(
  'ordinary room controls keep one native microphone across mixed media and fence browser fallback',
  {
    timeout: 90000 + (Number.isInteger(pairs) && pairs <= 50 ? pairs * 10000 : 0),
    skip: !(web && helper && server) && 'requires web, virtual-device owner helper and pinned LiveKit',
  },
  async (t) => {
    assert.ok(Number.isInteger(pairs) && pairs >= 1 && pairs <= 50, 'expected 1 to 50 PTT pairs');
    const resolve = createRequire(path.resolve(web, 'package.json'));
    const { chromium } = resolve('playwright');
    const { RoomServiceClient, ServerError, TrackSource } = resolve('livekit-server-sdk');
    const app = await resolve('esbuild').build({
      stdin: {
        contents: readFileSync(path.join(__dirname, 'fixtures/native-voice-owner-entry.mjs'), 'utf8'),
        resolveDir: web,
      },
      bundle: true,
      format: 'iife',
      platform: 'browser',
      write: false,
      define: { 'process.env.NODE_ENV': '"production"' },
    });
    const dir = mkdtempSync(path.join(tmpdir(), 'vr-owner-entry-'));
    let stopHelper;
    t.after(async () => {
      try {
        await stopHelper?.();
      } finally {
        rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
      }
    });
    const executable = path.join(dir, 'voiceroom-voice.exe');
    copyFileSync(helper, executable);
    const wav = path.join(dir, 'mic.wav');
    writeMicFixture(wav);
    const outputs = path.join(dir, 'outputs.json'),
      inputs = path.join(dir, 'inputs.json');
    writeFileSync(outputs, JSON.stringify([{ id: 'test-output:healthy', name: 'Lab', isDefault: true }]));
    writeFileSync(inputs, JSON.stringify([{ id: 'test-input:tone', name: 'Lab mic', isDefault: true }]));
    const service = createServer((req, res) => {
      if (['/audio-gate.worklet.js', '/desktop-audio-source.worklet.js'].includes(req.url))
        return res
          .writeHead(200, { 'content-type': 'text/javascript' })
          .end(readFileSync(path.join(web, 'packages/call/assets', path.basename(req.url))));
      if (req.url === '/app.js')
        return res.writeHead(200, { 'content-type': 'text/javascript' }).end(app.outputFiles[0].contents);
      res.end('<!doctype html><body><script src="/app.js"></script>');
    });
    service.listen(0, '127.0.0.1');
    await once(service, 'listening');
    t.after(() => {
      service.closeAllConnections();
      service.close();
    });
    const origin = 'http://127.0.0.1:' + service.address().port,
      port = 19495,
      url = 'ws://127.0.0.1:' + port;
    const sfu = startLiveKit(t, server, port);
    const http = 'http://127.0.0.1:' + port;
    await until(async () => {
      assert.equal(sfu.exitCode, null);
      return fetch(http).then(
        (r) => r.ok,
        () => false,
      );
    }, 'SFU start');
    const admin = new RoomServiceClient(http, 'devkey', 'secret');
    const room = 'entry-' + randomUUID(),
      self = 'local-peer',
      other = 'remote-peer',
      generation = 'b'.repeat(32),
      leaseId = randomUUID();
    const identity = self + '#owner.' + leaseId.replaceAll('-', '');
    async function retireParticipant(participantIdentity, label) {
      try {
        await admin.removeParticipant(room, participantIdentity);
      } catch (error) {
        const alreadyAbsent =
          error instanceof ServerError &&
          error.status === 404 &&
          error.code === 'not_found' &&
          error.message === 'participant does not exist';
        if (!alreadyAbsent) throw error;
      }
      await until(
        async () => !(await admin.listParticipants(room)).some((member) => member.identity === participantIdentity),
        label,
      );
    }
    const browser = await chromium.launch({
      executablePath: process.env.VR_VOICE_TEST_CHROMIUM || undefined,
      args: [
        LOOPBACK_ICE_ARG,
        '--use-fake-device-for-media-stream',
        '--use-fake-ui-for-media-stream',
        '--use-file-for-fake-audio-capture=' + wav,
        '--disable-audio-output',
        '--mute-audio',
        '--autoplay-policy=no-user-gesture-required',
      ],
    });
    t.after(() => browser.close());
    const page = await browser.newPage(),
      listener = await browser.newPage();
    const errors = [];
    page.on('pageerror', (err) => errors.push(err.message));
    page.on('console', (msg) => {
      if (['warning', 'error'].includes(msg.type())) t.diagnostic(msg.text());
    });
    const channels = new Map(),
      ipcMain = new EventEmitter(),
      win = new EventEmitter(),
      contents = new EventEmitter();
    ipcMain.handle = (ch, fn) => channels.set(ch, fn);
    contents.isDestroyed = () => false;
    win.webContents = contents;
    let delivery = Promise.resolve(),
      session,
      child,
      fenced = false,
      activated = false,
      rendered = false,
      acceptedPlayout = 0;
    const frame = {
      origin,
      url: origin,
      send(ch, e) {
        assert.equal(ch, 'desktop-native-voice:event');
        delivery = delivery
          .then(() => page.evaluate((event) => window.ownerEntry.event(event), e))
          .catch((err) => errors.push(err.message));
      },
    };
    contents.mainFrame = frame;
    const ipc = createNativeVoiceIpc({
      ipcMain,
      trustedOrigin: origin,
      isTrustedFrame: (f) => f === frame,
      enableOwnerV2: true,
      mediaOrigins: 'wss://owner.example',
      async startNativeVoice(opts) {
        assert.equal(opts.ownerV2, true);
        session = new VoiceSession(executable, {
          ...opts,
          spawnChild(exe, args, options) {
            child = spawn(exe, args, {
              ...options,
              env: {
                ...process.env,
                VR_VOICE_TEST_ENDPOINTS: outputs,
                VR_VOICE_TEST_INPUTS: inputs,
                VR_VOICE_TEST_VIRTUAL_OUTPUTS: '1',
              },
            });
            return child;
          },
        });
        session.on('event', (e) => {
          if (e.kind === 'fault') t.diagnostic('native helper fault ' + e.payload.code);
          if (
            e.kind === 'stats' &&
            e.payload.renderPulls > 0 &&
            e.payload.packetsReceived > 0 &&
            e.payload.totalSamplesReceived > e.payload.concealedSamples
          )
            rendered = true;
        });
        // Renderer admission retains its required secure origin; only the spawned helper dials
        // the pinned loopback server in this fixture.
        const send = session.request.bind(session);
        session.request = (kind, input, ...args) =>
          send(kind, kind === 'owner-join' ? { ...input, url } : input, ...args);
        try {
          await session.start();
          assert.equal(
            session.capabilities?.browserPlayoutVersion,
            1,
            'fixture helper must support browser PCM',
          );
          // Reject a release helper or wrong endpoint fixture before joining or arming its microphone.
          const listed = await session.request('list-inputs');
          assert.deepEqual(
            listed.inputs.map((input) => input.id),
            ['test-input:tone'],
            'fixture helper must expose the isolated virtual input',
          );
          return session;
        } catch (error) {
          t.diagnostic(error.message);
          await session.stop();
          throw error;
        }
      },
      stopNativeVoice: () => session?.stop(),
    });
    ipc.configure();
    ipc.attachWindow(win);
    stopHelper = () => ipc.stopForQuit();
    const invoke = async (name, ...args) => {
      if (name === 'owner-playout') args[0].pcm = Int16Array.from(args[0].pcm);
      const result = await channels.get('desktop-native-voice:' + name)(
        { sender: contents, senderFrame: frame },
        ...args,
      );
      if (name === 'owner-playout') {
        if (result.ok) acceptedPlayout++;
        else t.diagnostic('native playout rejected ' + JSON.stringify(result));
      }
      if (['owner-start', 'owner-arm', 'owner-processing'].includes(name) && result?.ok === false)
        t.diagnostic('native ' + name + ' rejected: ' + result.code);
      return result;
    };
    await page.exposeFunction('fixtureIpc', invoke);
    await page.exposeFunction('fixtureMediaOpen', () => {
      assert.equal(fenced, true, 'browser capture before SFU fence');
      assert.ok(child.exitCode !== null || child.signalCode !== null, 'helper still alive at browser capture');
    });
    const sourceCodes = {
      camera: TrackSource.CAMERA,
      screen_share: TrackSource.SCREEN_SHARE,
      screen_share_audio: TrackSource.SCREEN_SHARE_AUDIO,
    };
    const grants = new Set();
    const retiredMedia = [];
    let media;
    let operationId = null;
    let revision = 1;
    const publishMapping = (owner) =>
      page.evaluate((payload) => window.ownerEntry.mapping(payload), {
        version: 2,
        roomId: room,
        revision: ++revision,
        mediaRevision: 0,
        owners: owner
          ? [
              {
                peerId: self,
                identity,
                ...(media?.active && {
                  media: {
                    identity: media.identity,
                    sources: media.sources,
                  },
                }),
              },
            ]
          : [],
      });
    // The test supplies HTTP receipts and realtime roster membership. All SFU grants, track
    // publication, permission changes and participant retirement go through the running SFU.
    const handleLease = async (action, request) => {
      t.diagnostic('fixture lease ' + action);
      if (action === 'budget') {
        assert.ok(['camera', 'screen'].includes(request.kind));
        grants.add(request.kind);
        return { roomId: room, kind: request.kind, granted: true, profileId: request.profileId };
      }
      if (action === 'browser') {
        assert.ok(fenced);
        assert.ok(child.exitCode !== null || child.signalCode !== null, 'helper still alive at browser admission');
        return { ok: true, url, token: token(room, self) };
      }
      if (action === 'status') {
        return {
          version: 2,
          ok: true,
          operationId,
          leaseId: operationId && leaseId,
          phase: fenced ? 'retired' : activated ? 'active' : operationId ? 'ready' : 'none',
        };
      }
      if (action === 'admit') {
        operationId = request.operationId;
        return {
          version: 2,
          ok: true,
          room,
          generation,
          leaseId,
          identity,
          operationId: request.operationId,
          token: token(room, identity, { 'vr.owner.lease': leaseId }),
          url: 'wss://owner.example',
          expiresAt: Date.now() + 59000,
          ttlSeconds: 59,
        };
      }
      assert.equal(request.leaseId, leaseId);
      if (action === 'media-admit') {
        assert.equal(media, undefined, 'replacement cannot admit before the previous child is retired');
        assert.ok(request.sources.every((source) => grants.has(source === 'camera' ? 'camera' : 'screen')));
        const mediaLeaseId = randomUUID();
        media = {
          mediaLeaseId,
          identity: self + '#media.' + mediaLeaseId.replaceAll('-', ''),
          sources: request.sources,
          active: false,
        };
        return {
          ok: true,
          version: 1,
          ownerLeaseId: leaseId,
          mediaLeaseId,
          identity: media.identity,
          sources: media.sources,
          room,
          url,
          token: token(room, media.identity, { 'vr.media.lease': mediaLeaseId, 'vr.media.owner': leaseId }),
          expiresAt: Date.now() + 59000,
          ttlSeconds: 59,
        };
      }
      if (action.startsWith('media-')) {
        assert.equal(request.mediaLeaseId, media?.mediaLeaseId);
        if (action === 'media-activate') {
          const member = await admin.getParticipant(room, media.identity);
          assert.equal(member.permission.canPublish, false);
          assert.deepEqual(member.tracks, []);
          if (media.sources.length)
            await admin.updateParticipant(room, media.identity, {
              permission: {
                canSubscribe: true,
                canPublish: true,
                canPublishSources: media.sources.map((source) => sourceCodes[source]),
                canPublishData: false,
              },
            });
          media.active = true;
          await publishMapping(true);
        } else if (action === 'media-retire') {
          const { identity: previous } = media;
          await retireParticipant(previous, 'previous companion physically retired');
          retiredMedia.push(previous);
          media = undefined;
          await publishMapping(true);
        } else assert.equal(action, 'media-renew');
        return {
          ok: true,
          version: 1,
          ownerLeaseId: leaseId,
          mediaLeaseId: request.mediaLeaseId,
          expiresAt: Date.now() + 59000,
        };
      }
      if (action === 'activate') {
        const member = await admin.getParticipant(room, identity);
        assert.equal(member.permission.canPublish, false);
        assert.equal(member.tracks.length, 0);
        await admin.updateParticipant(room, identity, {
          permission: {
            canSubscribe: true,
            canPublish: true,
            canPublishSources: [TrackSource.MICROPHONE],
            canPublishData: false,
          },
        });
        activated = true;
        await publishMapping(true);
      } else if (action === 'legacy') {
        await retireParticipant(identity, 'SFU retirement');
        fenced = true;
        await publishMapping(false);
      } else assert.equal(action, 'renew');
      return { ok: true, version: 2, leaseId, expiresAt: Date.now() + 59000 };
    };
    await page.exposeFunction('fixtureLease', (action, request) => {
      return handleLease(action, request).catch(error => {
        t.diagnostic('fixture lease ' + action + ' failed: ' + error.message);
        throw error;
      });
    });
    await Promise.all([page.goto(origin), listener.goto(origin)]);
    const sid = await listener.evaluate((args) => window.ownerEntry.observe(args), {
      url,
      token: token(room, other),
    });
    const remoteSid = (await admin.getParticipant(room, other)).sid;
    assert.ok(
      await page.evaluate((args) => window.ownerEntry.join(args), { roomId: room, generation, self, other }),
      errors.join('\n'),
    );
    assert.ok(activated, 'expected actual SFU activation');
    assert.equal(
      await invoke('capture-cutoff'),
      false,
      'native owner fell back after ' + acceptedPlayout + ' PCM blocks',
    );
    assert.ok(acceptedPlayout > 0);
    assert.deepEqual(await page.evaluate(() => window.ownerEntry.state()), {
      joined: true,
      browser: false,
      localCaptures: 0,
    });
    for (let pair = 0; pair < pairs; pair++) {
      assert.equal(await page.evaluate(() => window.ownerEntry.down()), true);
      await listener.waitForFunction((id) => window.ownerEntry.tone(id, 400) > 0.5, identity, {
        timeout: 10000,
      });
      await page.evaluate(() => window.ownerEntry.up());
      await listener.waitForFunction((id) => window.ownerEntry.silent(id), identity, { timeout: 10000 });
    }
    t.diagnostic('Verified ' + 2 * pairs + ' native PTT transitions at the independent receiver.');
    assert.deepEqual(
      (await admin.listParticipants(room)).map((p) => p.identity).sort(),
      [identity, other].sort(),
    );
    await until(() => rendered, 'native receive did not render remote RTP');
    assert.equal(await page.evaluate(() => window.ownerEntry.down()), true);
    await listener.waitForFunction((id) => window.ownerEntry.tone(id, 400) > 0.5, identity);
    const nativeMic = (await admin.getParticipant(room, identity)).tracks.find(
      (track) => track.source === TrackSource.MICROPHONE,
    );
    assert.ok(nativeMic?.sid);
    const assertNativeMicrophone = async () => {
      const local = (await admin.listParticipants(room)).filter((member) => member.identity !== other);
      assert.equal(
        local.some((member) => member.identity === self),
        false,
        'no canonical browser seat while native',
      );
      assert.deepEqual(
        local.flatMap((member) =>
          member.tracks
            .filter((track) => track.source === TrackSource.MICROPHONE)
            .map((track) => [member.identity, track.sid]),
        ),
        [[identity, nativeMic.sid]],
      );
      assert.equal((await page.evaluate(() => window.ownerEntry.state())).localCaptures, 0);
      await listener.waitForFunction((id) => window.ownerEntry.tone(id, 400) > 0.5, identity);
    };
    await page.evaluate(() => window.ownerEntry.camera());
    assert.deepEqual(media?.sources, ['camera']);
    const cameraOnly = media.identity;
    await listener.waitForFunction((id) => window.ownerEntry.frames(id, 'camera') >= 3, cameraOnly);
    await assertNativeMicrophone();

    await page.evaluate(() => window.ownerEntry.screen());
    assert.deepEqual(media?.sources.toSorted(), ['camera', 'screen_share', 'screen_share_audio']);
    const cameraAndScreen = media.identity;
    assert.notEqual(cameraAndScreen, cameraOnly);
    assert.ok(retiredMedia.includes(cameraOnly));
    await retireParticipant(cameraOnly, 'repeating companion retirement preserves confirmed absence');
    await listener.waitForFunction(
      (id) =>
        window.ownerEntry.frames(id, 'camera') >= 3 &&
        window.ownerEntry.frames(id, 'screen_share') >= 3 &&
        window.ownerEntry.tone(id + ':screen_share_audio', 760) > 0.55,
      cameraAndScreen,
    );
    assert.deepEqual(
      new Set((await admin.getParticipant(room, cameraAndScreen)).tracks.map((track) => track.source)),
      new Set([TrackSource.CAMERA, TrackSource.SCREEN_SHARE, TrackSource.SCREEN_SHARE_AUDIO]),
    );
    await assertNativeMicrophone();

    await page.evaluate(() => window.ownerEntry.screen());
    await until(
      () => media?.active && media.sources.length === 1 && media.sources[0] === 'camera',
      'screen stop should shrink the grant back to camera only',
    );
    assert.ok(retiredMedia.includes(cameraAndScreen));
    await listener.waitForFunction(
      ({ previous, next }) =>
        !window.ownerEntry.observed(previous, 'screen_share') &&
        !window.ownerEntry.observed(previous, 'screen_share_audio') &&
        window.ownerEntry.frames(next, 'camera') >= 3,
      { previous: cameraAndScreen, next: media.identity },
    );
    assert.deepEqual(
      (await admin.getParticipant(room, media.identity)).tracks.map((track) => track.source),
      [TrackSource.CAMERA],
    );
    await assertNativeMicrophone();

    await page.evaluate(() => window.ownerEntry.camera());
    await until(() => !media, 'camera stop should retire the final companion');
    t.diagnostic(
      'Verified decoded camera and screen video, 760 Hz screen audio, and unchanged native microphone SID.',
    );
    t.diagnostic('forcing helper exit');
    child.kill();
    await page.waitForFunction(() => window.ownerEntry.state().browser, null, { timeout: 12000 });
    assert.ok(fenced);
    assert.equal(await invoke('capture-cutoff'), true);
    await page.waitForFunction((id) => window.ownerEntry.browserTone(id) > 0.55, other);
    assert.equal(await page.evaluate(() => window.ownerEntry.held()), false);
    assert.equal((await page.evaluate(() => window.ownerEntry.state())).localCaptures, 0);
    const idleBrowser = await admin.getParticipant(room, self);
    assert.deepEqual(idleBrowser.tracks, [], 'PTT-up fallback must not publish a microphone');
    assert.equal(await listener.evaluate((id) => window.ownerEntry.tone(id, 400), self), 0);
    assert.equal(await page.evaluate(() => window.ownerEntry.down()), true);
    await listener.waitForFunction((id) => window.ownerEntry.tone(id, 400) > 0.5, self);
    const final = await admin.listParticipants(room);
    assert.deepEqual(final.map((p) => p.identity).sort(), [self, other].sort());
    assert.equal(final.find((p) => p.identity === self).tracks.length, 1);
    const remote = final.find((p) => p.identity === other);
    assert.equal(remote.sid, remoteSid);
    assert.deepEqual(
      remote.tracks.map((t) => t.sid),
      [sid],
    );
    assert.ok((await page.evaluate(() => window.ownerEntry.state())).localCaptures > 0);
    assert.deepEqual(errors, []);
    await page.evaluate(() => window.ownerEntry.close());
  },
);
