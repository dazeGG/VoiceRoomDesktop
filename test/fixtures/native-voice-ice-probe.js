'use strict';

const { execFileSync, spawn } = require('node:child_process');
const { once } = require('node:events');
const { createServer } = require('node:http');
const { createRequire } = require('node:module');
const { networkInterfaces } = require('node:os');
const path = require('node:path');
const { createInterface } = require('node:readline');
const { setTimeout: delay } = require('node:timers/promises');
const { jwt, startLiveKit, LOOPBACK_ICE_ARG } = require('./native-voice-livekit');

const fromWeb = createRequire(path.resolve(process.env.VR_VOICE_TEST_WEB, 'package.json'));
const sdk = path.join(path.dirname(fromWeb.resolve('livekit-client')), 'livekit-client.umd.js');
const { chromium } = fromWeb('playwright');
const report = (label, data) => console.log(label, JSON.stringify(data));

async function probeBrowser(origin, url, token, extraArgs) {
  const browser = await chromium.launch({ args: [LOOPBACK_ICE_ARG, '--mute-audio', ...extraArgs] });
  try {
    report('Chromium', browser.version());
    const page = await browser.newPage();
    page.on('console', message => {
      if (message.text().startsWith('ICE probe ')) console.log(message.text());
    });
    await page.goto(origin);
    await page.addScriptTag({ path: sdk });
    return await page.evaluate(async ({ url, token }) => {
      const log = (label, data) => console.log('ICE probe ' + label + ' ' + JSON.stringify(data));
      let nextId = 0;
      window.RTCPeerConnection = class extends window.RTCPeerConnection {
        constructor(...args) {
          super(...args);
          this.probeId = ++nextId;
          this.addEventListener('icecandidate', ({ candidate }) => log('local', [this.probeId, candidate?.candidate]));
          this.addEventListener('icecandidateerror', ({ errorCode, errorText }) => log('error', [this.probeId, errorCode, errorText]));
          this.addEventListener('iceconnectionstatechange', async () => {
            log('state', [this.probeId, this.iceConnectionState]);
            const stats = await this.getStats();
            for (const pair of stats.values()) {
              if (pair.type === 'candidate-pair' && pair.state === 'succeeded') {
                const candidate = id => {
                  const { address, port, protocol, candidateType } = stats.get(id);
                  return { address, port, protocol, candidateType };
                };
                log('pair', [this.probeId, candidate(pair.localCandidateId), candidate(pair.remoteCandidateId)]);
              }
            }
          });
        }

        async setRemoteDescription(description) {
          for (const line of description.sdp.split(/\r?\n/)) {
            if (line.startsWith('a=candidate:')) log('remote', [this.probeId, line]);
          }
          return super.setRemoteDescription(description);
        }

        async addIceCandidate(candidate) {
          log('remote', [this.probeId, candidate?.candidate]);
          return super.addIceCandidate(candidate);
        }
      };
      const room = new window.LivekitClient.Room();
      try {
        await room.connect(url, token, { maxRetries: 0, peerConnectionTimeout: 5500 });
        return 'connected';
      } catch (error) {
        return error.message;
      } finally {
        await room.disconnect();
      }
    }, { url, token });
  } finally {
    await browser.close();
  }
}

async function probeSender(url, token) {
  const exe = path.resolve(__dirname, '../../native/voice/target/x86_64-pc-windows-msvc/release/examples/smoke_sender.exe');
  const sender = spawn(exe, [url], { windowsHide: true, stdio: ['pipe', 'pipe', 'inherit'] });
  const exited = once(sender, 'close');
  const output = createInterface({ input: sender.stdout });
  try {
    const published = once(output, 'line', { signal: AbortSignal.timeout(12500) });
    sender.stdin.write(token + '\n');
    return await Promise.race([published.then(([line]) => line), exited.then(([code]) => `exit ${code}`)]);
  } catch (error) {
    return error.message;
  } finally {
    output.close();
    sender.kill();
    await exited;
  }
}

async function main() {
  report('Interfaces', Object.fromEntries(Object.entries(networkInterfaces()).map(([name, addresses]) =>
    [name, addresses.map(({ address, cidr, internal }) => ({ address, cidr, internal }))])));
  const site = createServer((_req, res) => res.end('<!doctype html><title>ICE probe</title>'));
  site.listen(0, '127.0.0.1');
  await once(site, 'listening');
  try {
    const origin = 'http://127.0.0.1:' + site.address().port;
    const ipv4Only = ['ips:', '  excludes: ["::/0"]'];
    const loopbackOnly = ['ips:', '  includes: [127.0.0.1/32]'];
    const cases = [
      ['previous config', false, [], []],
      ['previous config with IPv4 only', false, ipv4Only, []],
      ['previous config with unobfuscated browser', false, [], ['--disable-features=WebRtcHideLocalIpsWithMdns']],
      ['advertise actual interfaces', true, [], []],
      ['advertise actual interfaces with IPv4 only', true, ipv4Only, []],
      ['loopback UDP and TCP', false, loopbackOnly, []],
      ['loopback TCP only', false, ['force_tcp: true', ...loopbackOnly], []],
    ];
    for (const [index, [name, advertiseInternalIP, rtc, args]] of cases.entries()) {
      const port = 19890 + index * 3;
      const url = 'ws://127.0.0.1:' + port;
      const cleanup = [];
      const server = startLiveKit({ after: callback => cleanup.push(callback) }, process.env.VR_VOICE_TEST_LIVEKIT, port,
        { advertiseInternalIP, rtc, report: data => report(name, data) });
      createInterface({ input: server.stderr }).on('line', line => {
        if (/\t(?:starting LiveKit server|using explicit node IP for NAT1To1Ips)\t/.test(line)) console.log(line);
        else if (/\t(?:ERROR|WARN)\t/.test(line)) console.log(line.split('\t').slice(0, 5).join('\t'));
      });
      try {
        const deadline = Date.now() + 5000;
        while (!(await fetch(url.replace('ws:', 'http:')).then(res => res.ok, () => false))) {
          if (server.exitCode !== null || Date.now() >= deadline) throw Error('SFU did not start');
          await delay(50);
        }
        const listeners = execFileSync('netstat', ['-ano'], { encoding: 'utf8', windowsHide: true });
        report('Sockets', listeners.split(/\r?\n/).map(line => line.trim()).filter(line => line.split(/\s+/).at(-1) === String(server.pid)));
        const room = 'probe-' + port;
        const [browser, sender] = await Promise.all([
          probeBrowser(origin, url, jwt(room, 'browser', false), args),
          probeSender(url, jwt(room, 'sender', true))
        ]);
        report('Result', { name, browser, sender });
      } finally {
        for (const stop of cleanup) await stop();
      }
    }
  } finally {
    site.closeAllConnections();
    site.close();
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
