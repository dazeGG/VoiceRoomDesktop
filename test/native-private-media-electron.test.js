'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID, createHmac } = require('node:crypto');
const { once } = require('node:events');
const { mkdtempSync, readFileSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const net = require('node:net');
const tls = require('node:tls');
const { setTimeout: delay } = require('node:timers/promises');
const { startLiveKit, childProcess, LOOPBACK_ICE_ARG } = require('./fixtures/native-voice-livekit');

test('packaged Electron installs actual sender and receiver transforms and renders a sanctioned private child', {
  timeout: 35000,
  skip: !process.env.VR_PRIVATE_MIXED_FIXTURE || !process.env.VR_VOICE_TEST_WEB || !process.env.VR_VOICE_TEST_LIVEKIT
}, async t => {
  const port = 19761;
  startLiveKit(t, process.env.VR_VOICE_TEST_LIVEKIT, port);
  const adminUrl = 'http://127.0.0.1:' + port;
  let up = false;
  for (let i=0; i<100 && !up; i++) {
    up = await fetch(adminUrl).then(r => r.ok, () => false);
    if (!up) await delay(80);
  }
  assert.ok(up);
  const pem = kind => readFileSync(path.join(__dirname,'fixtures','native-voice-tls-loopback-'+kind+'.pem'));
  const sockets = new Set();
  const proxy = tls.createServer({key:pem('key'),cert:pem('cert')}, socket => {
    const upstream = net.connect(port, '127.0.0.1');
    sockets.add(socket); sockets.add(upstream);
    socket.on('error', () => upstream.destroy()); upstream.on('error', () => socket.destroy());
    socket.on('close', () => { sockets.delete(socket); upstream.destroy(); });
    upstream.on('close', () => { sockets.delete(upstream); socket.destroy(); });
    socket.pipe(upstream); upstream.pipe(socket);
  });
  proxy.listen(0,'127.0.0.1');
  await once(proxy,'listening');
  t.after(() => { for (const socket of sockets) socket.destroy(); proxy.close(); });
  const url = 'wss://127.0.0.1:' + proxy.address().port;
  const room = 'fixture-' + randomUUID(), local = 'c-'+'a'.repeat(32)+'#media.'+'b'.repeat(32),
    remote = 'c-'+'c'.repeat(32)+'#media.'+'d'.repeat(32), wrongIdentity = 'c-'+'e'.repeat(32)+'#media.'+'f'.repeat(32);
  function token(sub) {
    const encode = v => Buffer.from(JSON.stringify(v)).toString('base64url');
    const input = encode({alg:'HS256',typ:'JWT'}) + '.' + encode({iss:'devkey',sub,
      exp:Math.floor(Date.now()/1000)+90,video:{roomJoin:true,room,canPublish:false,canSubscribe:true,
        canPublishData:false,canUpdateOwnMetadata:false} });
    return input + '.' + createHmac('sha256','secret').update(input).digest('base64url');
  }
  const env = {...process.env, VR_PRIVATE_HOST_FIXTURE:JSON.stringify({url,adminUrl,room,local,remote,
    senderToken:token(local),receiverToken:token(remote),wrongIdentity,wrongToken:token(wrongIdentity) })};
  delete env.ELECTRON_RUN_AS_NODE;
  const profile = mkdtempSync(path.join(tmpdir(), 'vr-private-media-'));
  const child = childProcess(t, path.join(__dirname,'../node_modules/electron/dist/electron.exe'),
    [LOOPBACK_ICE_ARG, '--mute-audio', '--user-data-dir=' + profile, path.join(__dirname,'fixtures/private-media-host-electron.cjs')],
    ['ignore','pipe','pipe'], env);
  t.after(() => rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  let output='';
  child.stdout.on('data', chunk => {output+=chunk;});
  child.stderr.on('data', chunk => {output+=chunk;});
  const [code] = await once(child, 'close');
  assert.equal(code,0,output);
  assert.match(output,/rendered authenticated synthetic camera/);
});
