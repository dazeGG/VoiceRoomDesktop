'use strict';

const { app, BrowserWindow, webContents } = require('electron');
const { createRequire } = require('node:module');
const { createHash, X509Certificate } = require('node:crypto');
const { spawn, execFileSync } = require('node:child_process');
const { readFileSync } = require('node:fs');
const { EventEmitter } = require('node:events');
const { createInterface } = require('node:readline');
const path = require('node:path');
const assert = require('node:assert/strict');
const { setTimeout: delay } = require('node:timers/promises');
const runtime = process.env.VR_PRIVATE_TEST_ASAR || path.join(__dirname, '../..');
const { createPrivateMediaHost } = require(path.join(runtime, 'electron/native/voice-private-media-host'));

const cert = readFileSync(path.join(__dirname, 'native-voice-tls-loopback-cert.pem'));
const spki = new X509Certificate(cert).publicKey.export({ type: 'spki', format: 'der' });
app.commandLine.appendSwitch('ignore-certificate-errors-spki-list', createHash('sha256').update(spki).digest('base64'));
app.commandLine.appendSwitch('disable-audio-input');
app.commandLine.appendSwitch('disable-audio-output');

async function waitFor(fn, label) {
  const end = Date.now() + 12000;
  while (Date.now() < end) {
    if (await fn()) return;
    await delay(50);
  }
  throw Error(label);
}

function syntheticCamera(view) {
  view.backgroundThrottling = false;
  return view.executeJavaScript(`navigator.mediaDevices.getUserMedia = async () => {
    window.fixtureCameraOpened = true;
    const canvas = document.createElement('canvas');
    canvas.width = 640; canvas.height = 360;
    const ctx = canvas.getContext('2d');
    const stream = canvas.captureStream(0);
    const [track] = stream.getVideoTracks();
    let frame = 0;
    const timer = setInterval(() => {
      if (track.readyState === 'ended') {
        clearInterval(timer);
        return;
      }
      ctx.fillStyle = frame++ % 2 ? '#e7242c' : '#f52c34';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      track.requestFrame();
    }, 40);
    track.addEventListener('ended', () => {
      globalThis.fixtureMediaEvents?.push({ event: 'captureEnded', at: performance.now() });
    });
    return stream;
  }; true`);
}

function decodedCamera(view) {
  view.backgroundThrottling = false;
  return view.executeJavaScript(`(() => {
    const video = document.querySelector('video');
    if (!video?.videoWidth) return false;
    const canvas=document.createElement('canvas');canvas.width=1;canvas.height=1;
    const context=canvas.getContext('2d');context.drawImage(video,0,0,1,1);
    const [r,g,b]=context.getImageData(0,0,1,1).data;
    return r>160 && g<100 && b<100;
  })()`);
}

async function clickConsent(view) {
  const { x, y } = await view.executeJavaScript(`(() => {
    const box = document.querySelector('button').getBoundingClientRect();
    return { x: Math.round(box.x + box.width / 2), y: Math.round(box.y + box.height / 2) };
  })()`);
  view.getOwnerBrowserWindow().focus();
  view.sendInputEvent({ type:'mouseDown', x, y, button:'left', clickCount:1 });
  view.sendInputEvent({ type:'mouseUp', x, y, button:'left', clickCount:1 });
}

async function run() {
  const { url, adminUrl, room, local, remote, senderToken, receiverToken, wrongIdentity, wrongToken } = JSON.parse(process.env.VR_PRIVATE_HOST_FIXTURE);
  const dependency = createRequire(path.join(process.env.VR_VOICE_TEST_WEB, 'package.json'));
  const { RoomServiceClient, TrackSource } = dependency('livekit-server-sdk');
  const admin = new RoomServiceClient(adminUrl, 'devkey', 'secret');
  const parent = new BrowserWindow({ show: false });
  const loss = [];
  let stage = 'starting', wrongLost = false;
  const playoutClocks = new Map(), hostEvents = new Map();
  const create = (role) => createPrivateMediaHost({
    electron: require('electron'), parent, pickDisplay: assert.fail,
    onLost() {
      if (role === 'wrong-key') { wrongLost = true; return; }
      const { at, sequence } = playoutClocks.get(role) || {};
      loss.push({ role, stage, sequence, playoutAgeMs: at === undefined ? null : Math.round(performance.now() - at) });
    },
    pushPlayout: async (sequence, pcm) => {
      assert.ok(sequence > 0 && pcm.every(sample => sample === 0));
      playoutClocks.set(role, { sequence, at: performance.now() });
      return true;
    }
  });
  const roles = ['sender', 'receiver', 'wrong-key'];
  const [sender, receiver, wrongKeyReceiver] = roles.map(create);
  let views = [];
  try {
    console.log('connecting two read-only children');
    await Promise.all([
      sender.open({url, token:senderToken, room, identity:local, sources:['camera']}),
      receiver.open({url, token:receiverToken, room, identity:remote, sources:[]}),
      wrongKeyReceiver.open({url, token:wrongToken, room, identity:wrongIdentity, sources:[]})
    ]);
    console.log('RTC and silent playout receipts verified');
    views = webContents.getAllWebContents().filter(view => view.getURL().endsWith('/private-media/index.html'));
    assert.equal(views.length, 3);
    // Identify the sender by the first created child. Inject only synthetic,
    // read-only canvas capture in this scratch test process, no physical camera.
    views.sort((a,b) => a.id - b.id);
    await Promise.all(views.map((view, index) => {
      view.backgroundThrottling = false;
      const events = [];
      hostEvents.set(roles[index], events);
      view.on('render-process-gone', (_event, details) => events.push({ event: 'renderProcessGone', reason: details.reason }));
      view.once('destroyed', () => events.push({ event: 'webContentsDestroyed' }));
      return view.executeJavaScript(`(() => {
        const events = globalThis.fixtureMediaEvents = [];
        const record = (detail) => {
          events.push({ ...detail, at: performance.now() });
          if (events.length > 16) events.shift();
        };
        const prototype = globalThis.LivekitClient.Room.prototype;
        const emit = prototype.emit;
        prototype.emit = function(event, ...args) {
          if (event === 'encryptionError') record({
            event, reason: args[0]?.message?.split(':', 1)[0], identity: args[1]?.identity
          });
          if (['disconnected', 'reconnecting', 'signalReconnecting'].includes(event)) record({ event });
          return emit.call(this, event, ...args);
        };
        const close = AudioContext.prototype.close;
        AudioContext.prototype.close = function(...args) {
          const callers = (new Error().stack ?? '').split('\\n').slice(1, 6).map(line => {
            const location = line.indexOf('/private-media/');
            return location === -1 ? line.trim() : line.slice(location + 1).trim();
          });
          record({ event: 'audioContextClose', callers });
          return close.apply(this, args);
        };
      })()`);
    }));
    await syntheticCamera(views[0]);
    console.log('synthetic capture installed');
    const key = new Uint8Array(32).fill(17);
    await Promise.all([sender,receiver].map(host => host.install({key,index:0,identity:local})));
    key.fill(0);
    const wrong = new Uint8Array(32).fill(26);
    await wrongKeyReceiver.install({key:wrong,index:0,identity:local});
    wrong.fill(0);
    await wrongKeyReceiver.setRemote({identity:local,sources:['camera'],expiresAt:Date.now()+60_000});
    console.log('point-to-point keys verified');
    await receiver.setRemote({identity:local,sources:['camera'],expiresAt:Date.now()+60_000});
    console.log('receiver mapping installed');
    await admin.updateParticipant(room, local, {permission:{canSubscribe:true,canPublish:true,
      canPublishSources:[TrackSource.CAMERA],canPublishData:false,canUpdateMetadata:false}});
    console.log('publish rights activated');
    stage = 'publication';
    const enabled = sender.enable({sources:['camera']});
    await waitFor(() => views[0].executeJavaScript("!document.querySelector('button').hidden"), 'trusted consent button');
    await clickConsent(views[0]);
    assert.deepEqual(await enabled, {sources:['camera']});
    await waitFor(() => decodedCamera(views[1]), 'authorized encrypted synthetic video decoded');
    await waitFor(() => wrongLost, 'wrong-key receiver rejected authenticated video');
    assert.equal(await views[2].executeJavaScript("document.querySelector('video')?.videoWidth || 0"), 0);
    const wrongEvents = await views[2].executeJavaScript('globalThis.fixtureMediaEvents');
    assert.ok(wrongEvents.some(error => error.event === 'encryptionError' && error.reason === 'InvalidKey' && error.identity === local));
    const member = await admin.getParticipant(room,local);
    assert.ok(member.tracks.some(track => track.source === TrackSource.CAMERA && track.encryption === 1));
    assert.deepEqual(loss, [], 'authorized participants stayed connected through publication');
    stage = 'revocation';
    await receiver.setRemote(null);
    assert.equal(await views[1].executeJavaScript("document.querySelectorAll('video').length"), 0);
    await delay(200);
    assert.ok(roles.every(role => playoutClocks.get(role)?.sequence > 0));
    assert.deepEqual(loss, [], 'authorized participants stayed connected through revocation');
  } catch (error) {
    const diagnostics = await Promise.all(views.map(async (view, index) => {
      const role = roles[index];
      const media = view.isDestroyed() ? null : await Promise.race([
        view.executeJavaScript(`({
          events: globalThis.fixtureMediaEvents,
          visibility: document.visibilityState,
          video: Array.from(document.querySelectorAll('video'), element => ({
            width: element.videoWidth, height: element.videoHeight,
            paused: element.paused, readyState: element.readyState,
            frames: element.getVideoPlaybackQuality().totalVideoFrames,
            trackMuted: element.srcObject?.getVideoTracks()[0]?.muted
          }))
        })`).catch(() => null),
        delay(750, null, { ref: false })
      ]);
      const clock = playoutClocks.get(role);
      return { role, host: hostEvents.get(role), media, sequence: clock?.sequence,
        playoutAgeMs: clock ? Math.round(performance.now() - clock.at) : null };
    }));
    console.error('Private media fixture diagnostics:', JSON.stringify({ stage, loss, diagnostics }));
    throw error;
  } finally {
    await Promise.all([sender.close(), receiver.close(), wrongKeyReceiver.close()]);
    parent.destroy();
  }
}

async function runAdmitted() {
  const { origin, rtcOrigin, sfuOrigin, apiKey, apiSecret, owners, input, output, helper } =
    JSON.parse(process.env.VR_PRIVATE_ADMITTED_FIXTURE);
  const { RoomServiceClient, TrackSource } = createRequire(path.join(process.env.VR_VOICE_TEST_WEB, 'package.json'))(
    'livekit-server-sdk'
  );
  const { createNativeVoiceIpc } = require(path.join(runtime, 'electron/native/voice-ipc'));
  const { createPrivateMediaAdmission } = require(path.join(runtime, 'electron/native/voice-private-media-admission'));
  const { VoiceSession } = require(path.join(runtime, 'electron/native/voice'));
  const capability = JSON.parse(execFileSync(helper, ['--private-capabilities'], { encoding:'utf8', windowsHide:true }));
  assert.equal(capability.privatePlayoutVersion, 1, 'fixture helper must support trusted private playout');
  const admin = new RoomServiceClient(sfuOrigin, apiKey, apiSecret);
  const room = owners[0].grant.room;
  const endpoint = '/api/call-rings/' + owners[0].grant.callId + '/native-voice';
  const nativeInput = 'test-input:tone';
  const ports = [];

  async function setup({ cookie, seatToken, grant }, role) {
    const parent = new BrowserWindow({ show:false, webPreferences:{
      sandbox:true, contextIsolation:true, nodeIntegration:false, partition:'fixture-private-' + role
    } });
    const contents = parent.webContents;
    const split = cookie.indexOf('=');
    await contents.session.cookies.set({
      url:origin, name:cookie.slice(0,split), value:cookie.slice(split+1), secure:true, httpOnly:true
    });
    await parent.loadURL(origin + '/fixture');
    const view = () => webContents.getAllWebContents().find(candidate =>
      candidate.getOwnerBrowserWindow()?.getParentWindow() === parent &&
      candidate.getURL().endsWith('/private-media/index.html'));
    const handlers = new Map(), ipcMain = new EventEmitter();
    ipcMain.handle = (channel, handler) => handlers.set(channel, handler);
    let active, blocks = 0;
    const controller = createNativeVoiceIpc({
      ipcMain, trustedOrigin:origin, isTrustedFrame: frame => frame.url === origin + '/fixture',
      mediaOrigins:rtcOrigin, enablePrivateV1:true, probePrivateVoice:() => capability,
      async startNativeVoice(options) {
        assert.equal(active, undefined);
        const ws = new URL(grant.url);
        const helperSession = new VoiceSession(helper, {
          ...options, privateOrigins: new Set([...options.privateOrigins, ws.origin]),
          spawnChild(file, args, opts) {
            const { VR_PRIVATE_ADMITTED_FIXTURE, ...nativeEnv } = process.env;
            const child = spawn(file, args, { ...opts, env:{
              ...nativeEnv, TOKIO_WORKER_THREADS:'2', VR_VOICE_TEST_INPUTS:input,
              VR_VOICE_TEST_ENDPOINTS:output, VR_VOICE_TEST_VIRTUAL_OUTPUTS:'1'
            }, stdio:['pipe','pipe','pipe'] });
            createInterface({ input:child.stderr }).on('line', line => {
              const sample = /^voice-test source \d+ \d+ (\d+)$/.exec(line);
              if (sample && Number(sample[1]) > 200) blocks++;
            });
            return child;
          }
        });
        active = helperSession;
        await helperSession.start();
        return {
          capabilities: helperSession.capabilities,
          get connection() { return helperSession.connection; },
          setRequestedMute: value => helperSession.setRequestedMute(value),
          on: (...args) => helperSession.on(...args),
          off: (...args) => helperSession.off(...args),
          once: (...args) => helperSession.once(...args),
          request(kind, body, options) {
            // The test certificate is registered only with this Chromium
            // process, so the Rust helper uses the original loopback SNI grant.
            if (kind === 'private-join') body = { ...body, url:grant.url };
            return helperSession.request(kind, body, options).catch(error => {
              if (kind === 'private-playout-stop') console.log('Native playout cutoff failed', error.code);
              throw error;
            });
          }
        };
      },
      stopNativeVoice() {
        const session = active;
        if (!session) return;
        return session.stop().then(closed => {
          if (closed && active === session) active = undefined;
          return closed;
        });
      },
      privateMedia: {
        admissionFor(sender, binding, proof) {
          return createPrivateMediaAdmission({ async fetch(url, options) {
            const response = await sender.session.fetch(url, options);
            if (!response.ok) console.log('Media endpoint refused', new URL(url).pathname.split('/').at(-1), response.status);
            return response;
          }, origin, seatToken:proof, binding });
        },
        createHost(sender, options) {
          assert.equal(sender, contents);
          const host = createPrivateMediaHost({ electron:require('electron'), parent, pickDisplay:assert.fail, ...options });
          const hostedWindow = BrowserWindow.getAllWindows().find(candidate => candidate.getParentWindow() === parent);
          const hostedContents = hostedWindow.webContents;
          const closeOrder = [];
          hostedWindow.once('closed', () => closeOrder.push(
            'window.closed:' + Number(hostedWindow.isDestroyed()) + Number(hostedContents.isDestroyed())
          ));
          hostedContents.once('destroyed', () => closeOrder.push(
            'webContents.destroyed:' + Number(hostedWindow.isDestroyed()) + Number(hostedContents.isDestroyed())
          ));
          return { ...host, async enable(intent, signal) {
            if (intent.sources.includes('camera')) await syntheticCamera(view());
            return host.enable(intent, signal);
          }, async close() {
            const closed = await host.close();
            if (!closed) console.log('Packaged child destruction was not confirmed');
            else {
              assert.equal(closeOrder.length, 2);
              console.log('Packaged closure order', closeOrder.join(','));
            }
            return closed;
          } };
        }
      }
    });
    controller.configure();
    controller.attachWindow(parent);
    const invoke = (name, value) => {
      const event = { sender:contents, senderFrame:contents.mainFrame };
      const handler = handlers.get('desktop-native-voice:' + name);
      return value === undefined ? handler(event) : handler(event, value);
    };
    const privateCommand = (command, payload = {}) => invoke('private-command', {
      callId:grant.callId, generation:grant.generation, command, payload
    });
    async function api(suffix) {
      const response = await contents.session.fetch(origin + endpoint + suffix, {
        method:'POST', credentials:'include', headers:{ 'Content-Type':'application/json', Origin:origin },
        body:JSON.stringify({ seatToken, e2ee:1, generation:grant.generation })
      });
      const result = await response.json();
      assert.equal(response.status, 200, result.code);
      return result;
    }
    const port = { invoke, privateCommand, api, view, grant, blocks:() => blocks, async close() {
      await controller.stopForQuit();
      if (!parent.isDestroyed()) parent.destroy();
    } };
    ports.push(port);
    assert.equal((await invoke('get-capability')).privateMediaVersion, 2);
    const secureUrl = new URL(grant.url);
    const { host } = new URL(rtcOrigin);
    secureUrl.host = host;
    secureUrl.protocol = 'wss:';
    assert.deepEqual(await invoke('private-start', {
      callId:grant.callId, localPeer:grant.identity, peer:grant.peer, generation:grant.generation, room,
      role, seatToken, url:secureUrl.href, token:grant.token, tracks:[], muted:true
    }), { ok:true });
    return port;
  }
  const microphones = () => Promise.all(owners.map(async ({grant}) => {
    const parent = await admin.getParticipant(room, grant.identity);
    assert.equal(parent.attributes['vr.private.generation'], grant.generation);
    const track = parent.tracks.find(track => track.source === TrackSource.MICROPHONE);
    if (track) assert.equal(track.encryption, 1, 'native microphone remains encrypted');
    return { identity:parent.identity, sid:parent.sid, microphone:track?.sid, muted:track?.muted };
  }));
  try {
    const [a,b] = await Promise.all([setup(owners[0], 'initiator'), setup(owners[1], 'responder')]);
    const peers = [a,b];
    console.log('Both authenticated native parents joined');
    await waitFor(async () => {
      const secured = await Promise.all(peers.map(port => port.privateCommand('private-status')));
      return secured.every(status => status.phase === 'secured') &&
        JSON.stringify(secured[0].code) === JSON.stringify(secured[1].code);
    }, 'matching secured native call agreement');
    await Promise.all(peers.map(port => port.api('/activate')));
    await Promise.all(peers.map(async port => {
      assert.deepEqual((await port.privateCommand('list-inputs')).inputs.map(device => device.id), [nativeInput]);
      assert.deepEqual((await port.invoke('list-outputs')).map(device => device.id), ['test-output:private']);
      assert.deepEqual(await port.privateCommand('owner-arm'), { armed:true });
      assert.deepEqual(await port.privateCommand('owner-mic', { enabled:true, inputDevice:nativeInput }), { enabled:true });
    }));
    await waitFor(async () => (await microphones()).every(parent => parent.microphone && !parent.muted),
      'both authorized native microphones published');
    const before = await microphones();
    await Promise.all(peers.map(async (port, index) => {
      assert.deepEqual(await port.invoke('update', {
        callId:port.grant.generation, muted:false, tracks:[before[1-index].microphone]
      }), { ok:true });
    }));
    await waitFor(() => peers.every(port => port.blocks() > 15), 'both native microphones independently decoded');
    console.log('Native microphones decoded before opening camera');
    assert.deepEqual(await b.privateCommand('private-media-open', { sources:[] }), { ok:true, sources:[] });
    const camera = a.privateCommand('private-media-open', { sources:['camera'] });
    void camera.catch(() => {});
    await waitFor(async () => a.view() && await a.view().executeJavaScript("!document.querySelector('button').hidden"),
      'packaged capture consent appeared');
    const publisher = a.view();
    assert.equal(await publisher.executeJavaScript('Boolean(window.fixtureCameraOpened)'), false);
    const unactioned = (await admin.listParticipants(room)).find(p => p.identity.startsWith(a.grant.identity + '#media.'));
    assert.ok(unactioned);
    assert.deepEqual(unactioned.permission.canPublishSources, [TrackSource.CAMERA]);
    assert.equal(unactioned.tracks.length, 0, 'authorization did not skip local capture consent');
    await clickConsent(publisher);
    assert.deepEqual(await camera, { ok:true, sources:['camera'] });
    const audioWhileCamera = peers.map(port => port.blocks());
    await waitFor(() => decodedCamera(b.view()), 'independent packaged receiver decoded camera pixels');
    await waitFor(() => peers.every((port, index) => port.blocks() > audioWhileCamera[index] + 5),
      'both native microphones kept decoding while the camera published');
    assert.ok((await admin.getParticipant(room, unactioned.identity)).tracks.some(track =>
      track.source === TrackSource.CAMERA && track.encryption === 1));
    const { remote } = await b.api('/media/mapping');
    assert.equal(remote.identity, unactioned.identity);
    assert.equal(remote.generation, a.grant.generation);
    assert.equal(remote.remoteGeneration, b.grant.generation);
    assert.deepEqual(await microphones(), before);
    console.log('Camera decoded under the current alias without replacing native microphones');

    assert.deepEqual(await a.privateCommand('owner-mic', { enabled:false, inputDevice:nativeInput }), { enabled:false });
    await waitFor(async () => (await microphones())[0].muted, 'controller mute reached the original microphone SID');
    const muted = await microphones();
    assert.equal(muted[0].microphone, before[0].microphone);
    assert.equal(muted[1].microphone, before[1].microphone);
    console.log('Original native microphone acknowledged mute');
    assert.deepEqual(await a.privateCommand('private-media-stop'), { ok:true });
    const audioAfterCamera = a.blocks();
    assert.equal((await b.api('/media/mapping')).remote, null);
    await waitFor(async () => !(await admin.listParticipants(room)).some(p => p.identity === unactioned.identity),
      'the retired camera SFU participant was removed');
    await waitFor(() => b.view().executeJavaScript("document.querySelectorAll('video').length === 0"),
      'the packaged receiver detached the retired camera');
    await waitFor(() => a.blocks() > audioAfterCamera + 5,
      'native receive audio continues after the camera child is retired');
    assert.deepEqual(await microphones(), muted);
    console.log('Packaged receiver detached after API child retirement');
    assert.deepEqual(await b.privateCommand('private-media-stop'), { ok:true });
    assert.equal((await admin.listParticipants(room)).length, 2);
    console.log('Authenticated mixed call decoded camera pixels and both native microphones');
  } finally {
    await Promise.all(ports.map(port => port.close()));
  }
}

app.whenReady().then(process.env.VR_PRIVATE_ADMITTED_FIXTURE ? runAdmitted : run).then(() => {
  if (!process.env.VR_PRIVATE_ADMITTED_FIXTURE)
    console.log('Private media host rendered authenticated synthetic camera and detached its revoked alias');
  app.exit(0);
}, error => { console.error(error.stack || error.message); app.exit(1); });
