'use strict';

const { app, BrowserWindow } = require('electron');
const path = require('node:path');
const assert = require('node:assert/strict');

app.whenReady().then(async () => {
  const view = new BrowserWindow({ show: false, webPreferences: {
    sandbox: true, preload: path.resolve(__dirname, '../../electron/ui/private-media/preload.js'), contextIsolation: true, nodeIntegration: false, devTools: false
  } });
  await view.loadFile(path.resolve(__dirname, '../../electron/ui/private-media/index.html'));
  const receipt = await view.webContents.executeJavaScript(`(async () => {
    const identity = 'fixture-child';
    const worker = new Worker('./livekit-client.e2ee.worker.js');
    function request(kind, data, reply) {
      return new Promise((resolve, reject) => {
        const uuid = crypto.randomUUID();
        const timer = setTimeout(() => reject(Error('worker timeout: ' + kind)), 2000);
        worker.addEventListener('message', ({ data }) => {
          if (data.kind === reply && (!data.data?.uuid || data.data.uuid === uuid)) {
            clearTimeout(timer);
            resolve(data.data);
          }
        });
        worker.postMessage({kind, data:{...data, uuid}});
      });
    }
    try {
      await request('init', {loglevel:'silent',keyProviderOptions:{
        sharedKey:false,ratchetWindowSize:0,ratchetSalt:'LKFrameEncryptionKey',failureTolerance:-1,keyringSize:16,keySize:128
      }}, 'initAck');
      const raw = crypto.getRandomValues(new Uint8Array(32));
      const key = await LivekitClient.createKeyMaterialFromBuffer(raw.buffer);
      raw.fill(0);
      worker.postMessage({kind:'setKey',data:{key,participantIdentity:identity,keyIndex:7,updateCurrentKeyIndex:true}});
      const payload = new Uint8Array([5,4,3,2,1]);
      const enc = await request('encryptDataRequest', {payload,participantIdentity:identity}, 'encryptDataResponse');
      const out = await request('decryptDataRequest', {
        iv:enc.iv,payload:enc.payload,keyIndex:enc.keyIndex,participantIdentity:identity
      }, 'decryptDataResponse');
      return { chromium: typeof RTCRtpScriptTransform === 'function', index:enc.keyIndex, matches:
        payload.length === out.payload.length && payload.every((v,i)=>out.payload[i]===v) };
    } finally { worker.terminate(); }
  })()`);
  assert.deepEqual(receipt, { chromium:true, index:7, matches:true });
  console.log('Private media packaged worker verified in sandboxed Electron');
  app.exit(0);
}).catch(error => {
  console.error(error.message);
  app.exit(1);
});
