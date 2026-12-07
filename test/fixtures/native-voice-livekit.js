'use strict';

const assert = require('node:assert/strict');
const { execFileSync, spawn } = require('node:child_process');
const { createHmac } = require('node:crypto');
const { once } = require('node:events');

const LOOPBACK_ICE_ARG = '--allow-loopback-in-peer-connection';

// Credentials work only on the private --dev server started by the tests.
function jwt(room, identity, publish, lifetimeSeconds = 180) {
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const exp = Math.floor(Date.now() / 1000) + lifetimeSeconds;
  const video = { room, roomJoin: true, canPublish: publish, canSubscribe: !publish, canPublishData: false };
  const body = encode({ alg: 'HS256', typ: 'JWT' }) + '.' + encode({ iss: 'devkey', sub: identity, exp, video });
  return body + '.' + createHmac('sha256', 'secret').update(body).digest('base64url');
}

function childProcess(t, exe, args, stdio, env = process.env) {
  const child = spawn(exe, args, { windowsHide: true, stdio, env });
  const exit = once(child, 'close');
  exit.catch(() => {});
  t.after(async () => {
    child.kill();
    await exit;
  });
  return child;
}

function startLiveKit(t, exe, port, { advertiseInternalIP = true, rtc = [], report } = {}) {
  const version = execFileSync(exe, ['--version'], { encoding: 'utf8', windowsHide: true }).trim();
  assert.equal(version, 'livekit-server version 1.13.11-vr.1', 'fixture must use the deployment pin');
  // Keep the signaling endpoint on loopback. The explicit node IP also rewrites
  // IPv4 ICE candidates, so advertise the original media socket addresses.
  const config = [
    'port: ' + port,
    'rtc:',
    '  tcp_port: ' + (port + 1),
    '  udp_port: ' + (port + 2),
    '  use_external_ip: false',
    '  enable_loopback_candidate: true',
    '  advertise_internal_ip: ' + advertiseInternalIP,
    ...rtc.map(line => '  ' + line)
  ].join('\n');
  const args = ['--dev', '--config-body', config, '--bind', '127.0.0.1', '--node-ip', '127.0.0.1'];
  report?.({ version, args });
  return childProcess(t, exe, args, ['ignore', 'ignore', report ? 'pipe' : 'ignore']);
}

module.exports = { childProcess, jwt, startLiveKit, LOOPBACK_ICE_ARG };
