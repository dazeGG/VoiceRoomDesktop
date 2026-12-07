'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');
const { app, BrowserWindow, session } = require('electron');

const dir = process.argv[2];
const web = process.env.VR_VOICE_TEST_WEB;
app.setPath('userData', dir);
app.commandLine.appendSwitch('use-fake-device-for-media-stream');
app.commandLine.appendSwitch('use-fake-ui-for-media-stream');

// Executed in the sandboxed renderer. The sender records the bytes the app
// would pass to the helper. Capture, frame copying and release use the call engine.
async function exercise(source) {
  const camera = source === 'camera';
  const profile = camera
    ? { source, width: 960, height: 540, maxBitrate: 900000, maxFramerate: 24 }
    : { source, width: 1280, height: 720, maxBitrate: 5000000, maxFramerate: 30 };
  const constraints = {
    width: { exact: profile.width }, height: { exact: profile.height }, frameRate: profile.maxFramerate
  };
  const stream = camera
    ? await navigator.mediaDevices.getUserMedia({ audio: false, video: constraints })
    : await navigator.mediaDevices.getDisplayMedia({ audio: false, video: true });
  const [track] = stream.getVideoTracks();
  const events = [];
  let samples = 0;
  const raw = new rawModule.NativeOwnerRawVideo(async ({ command, payload }) => {
    if (command === 'owner-raw-video-add') return { ok: true, sid: 'TR_fixture' };
    if (command === 'owner-raw-video-remove') return { ok: true, removed: true };
    if (command !== 'owner-raw-video-frame' || payload.sid !== 'TR_fixture' ||
        payload.bytes.byteLength !== payload.width * payload.height * 3 / 2) throw Error('Invalid I420 frame');
    samples++;
    return { ok: true, accepted: true };
  }, async granted => { events.push(granted ?? 'revoked'); return true; }, () => events.push('failed'));
  try {
    if (!camera) await track.applyConstraints(constraints);
    if (!await raw.start(track, profile, () => true)) throw Error(source + ' failed to start');
    const deadline = performance.now() + 2000;
    while (samples < 4 && performance.now() < deadline) await new Promise(resolve => setTimeout(resolve, 25));
  } finally {
    await raw.stop(source);
    track.stop();
  }
  return { samples, events };
}

app.whenReady().then(async () => {
  const file = path.join(dir, 'fixture.html');
  fs.writeFileSync(file, '<!doctype html><body style="background:lime">synthetic capture</body>');
  const options = { show: false, useContentSize: true, width: 1280, height: 720,
    webPreferences: { sandbox: true, backgroundThrottling: false } };
  const source = new BrowserWindow(options);
  const receiver = new BrowserWindow(options);
  await Promise.all([source.loadFile(file), receiver.loadFile(file)]);
  session.defaultSession.setDisplayMediaRequestHandler((request, respond) => {
    respond(request.frame === receiver.webContents.mainFrame ? { video: source.webContents.mainFrame } : {});
  });
  await source.webContents.executeJavaScript("setInterval(()=>document.body.style.background=document.body.style.background==='lime'?'red':'lime',60);void 0");
  const requireWeb = createRequire(path.resolve(web, 'package.json'));
  const bundle = await requireWeb('esbuild').build({
    entryPoints: [path.resolve(web, 'packages/call/src/engine/services/native-owner-raw-video.ts')],
    format: 'iife', globalName: 'rawModule', bundle: true, write: false
  });
  await receiver.webContents.executeJavaScript(bundle.outputFiles[0].text + ';void 0');
  for (const kind of ['camera', 'screen']) {
    const result = await receiver.webContents.executeJavaScript('(' + exercise.toString() + ')(' + JSON.stringify(kind) + ')', true);
    assert.ok(result.samples >= 4, kind + ' did not deliver frames');
    assert.deepEqual(result.events, [kind, 'revoked']);
  }
  app.exit(0);
}).catch(error => { console.error(error); app.exit(1); });
