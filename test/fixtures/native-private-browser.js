'use strict';

// Served only by the loopback test fixture. No audio device is opened or attached.
async function browserPrivatePeer(config) {
  const { callId, peer, url, token, pagePath = '/' } = config;
  if (config.emulatorIcePorts?.length) {
    // Inside the Android emulator, 10.0.2.2 addresses the host's loopback interface.
    // The local SFU advertises host loopback ICE candidates to the desktop observer.
    function emulatorCandidate(line) {
      const fields = line.split(' ');
      if (/^(a=)?candidate:/.test(fields[0]) && fields[4] === '127.0.0.1' &&
          config.emulatorIcePorts.includes(Number(fields[5])) && fields[6] === 'typ' && fields[7]?.trim() === 'host') {
        fields[4] = '10.0.2.2';
        return fields.join(' ');
      }
      return line;
    }
    window.RTCPeerConnection = class extends window.RTCPeerConnection {
      addIceCandidate(input) {
        if (!input?.candidate) return super.addIceCandidate(input);
        const candidate = typeof input.toJSON === 'function' ? input.toJSON() : input;
        return super.addIceCandidate({ ...candidate, candidate: emulatorCandidate(candidate.candidate) });
      }
      setRemoteDescription(input) {
        return super.setRemoteDescription({ type: input.type, sdp: input.sdp.split('\r\n').map(emulatorCandidate).join('\r\n') });
      }
    };
  }
  const sdk = window.LivekitClient;
  const post = data => fetch(pagePath + 'result', { method: 'POST', body: JSON.stringify(data) });
  const audio = new AudioContext();
  document.addEventListener('click', () => void audio.resume());
  document.body.textContent = 'Start synthetic audio';
  await post({ started: true });
  const worker = new Worker('/worker.js');
  class Keys extends sdk.BaseKeyProvider {
    constructor() { super({ sharedKey: true, ratchetWindowSize: 0, failureTolerance: -1 }); }
    async install(bytes, index) {
      this.onSetEncryptionKey(await sdk.createKeyMaterialFromBuffer(bytes), undefined, index);
    }
  }
  const keys = new Keys();
  const room = new sdk.Room({ encryption: { keyProvider: keys, worker } });
  let analyser, source, publication, agreed = false, round = 0;
  function subscribe() {
    const remote = room.remoteParticipants.get(peer);
    for (const publication of remote?.trackPublications.values() || []) {
      const desired = agreed && publication.isEncrypted && publication.source === sdk.Track.Source.Microphone;
      if (publication.isDesired !== desired) publication.setSubscribed(desired);
    }
  }
  room.on(sdk.RoomEvent.TrackPublished, subscribe);
  room.on(sdk.RoomEvent.TrackSubscriptionFailed, () => void post({ failure: 'browser-subscription-failed' }));
  room.on(sdk.RoomEvent.TrackSubscribed, track => {
    const element = track.attach();
    element.muted = true;
    document.body.append(element);
    void element.play();
    void post({ subscribed: true });
    source = audio.createMediaStreamSource(new MediaStream([track.mediaStreamTrack]));
    analyser = audio.createAnalyser();
    analyser.fftSize = 4096;
    analyser.smoothingTimeConstant = 0;
    source.connect(analyser);
  });
  await room.setE2EEEnabled(true);
  await room.connect(url, token, { autoSubscribe: false });
  await post({ connected: true });
  const attr = 'vr.e2ee';
  const events = [sdk.RoomEvent.ParticipantAttributesChanged, sdk.RoomEvent.ParticipantConnected, sdk.RoomEvent.ParticipantDisconnected];
  const oscillator = audio.createOscillator(), gain = audio.createGain(), target = audio.createMediaStreamDestination();
  oscillator.frequency.value = 620;
  gain.gain.value = config.measureEcho ? 0.27 : 0.1;
  let modulation;
  if (config.measureEcho) {
    modulation = audio.createOscillator();
    const depth = audio.createGain();
    modulation.frequency.value = 9;
    depth.gain.value = 64;
    modulation.connect(depth).connect(oscillator.frequency);
    modulation.start();
  }
  oscillator.connect(gain); gain.connect(target); oscillator.start();
  async function secured({ key, index, code }) {
    try { await keys.install(key, index); } finally { new Uint8Array(key).fill(0); }
    agreed = true;
    subscribe();
    if (!publication) publication = await room.localParticipant.publishTrack(target.stream.getAudioTracks()[0], { source: sdk.Track.Source.Microphone, red: false });
    else target.stream.getAudioTracks()[0].enabled = true;
    await post({ code, index });
  }
  const start = () => window.CallAgreement.startKeyAgreement({
    role: 'responder', callId, red: false,
    channel: {
      publish: state => room.localParticipant.setAttributes({ [attr]: state }),
      read: () => room.remoteParticipants.get(peer)?.attributes[attr],
      subscribe(listener) { for (const e of events) room.on(e, listener); return () => { for (const e of events) room.off(e, listener); }; }
    },
    onKey: key => void secured(key).catch(() => post({ failure: 'browser-key-or-publication' })),
    onFailure: reason => void post({ failure: reason })
  });
  let agreement = start(), busy = false, last = 'start';
  const control = setInterval(async () => {
    if (busy) return;
    busy = true;
    try {
      const phase = await fetch(pagePath + 'phase').then(r => r.text());
      if (phase === last) return;
      last = phase;
      agreed = false;
      subscribe();
      target.stream.getAudioTracks()[0].enabled = false;
      agreement.stop();
      if (phase === 'rotate') { round++; agreement = start(); }
      else if (phase === 'downgrade') await room.localParticipant.setAttributes({ [attr]: '{"v":2}' });
      else if (phase === 'finish') {
        await close();
        await post({ closed: true });
      }
    } catch { /* The fixture server closes on test teardown. */ }
    finally { busy = false; }
  }, 200);
  const timer = setInterval(() => {
    const publication = [...(room.remoteParticipants.get(peer)?.trackPublications.values() || [])]
      .find(p => p.source === sdk.Track.Source.Microphone);
    const subscriber = room.engine.pcManager?.subscriber ?? room.engine.pcManager?.publisher;
    const rx = [audio.state, publication?.subscriptionStatus || 'missing', subscriber?.getConnectionState() || 'missing'].join('/');
    if (!agreed || !analyser || audio.state !== 'running') { void post({ rx }); return; }
    const spectrum = new Float32Array(analyser.frequencyBinCount);
    analyser.getFloatFrequencyData(spectrum);
    let total = 0, tone = 0, remoteEcho = 0, echo = 0;
    for (let bin = 1; bin < spectrum.length; bin++) {
      const power = 10 ** (spectrum[bin] / 10); total += power;
      if (Math.abs(bin * audio.sampleRate / analyser.fftSize - 400) < 50) tone += power;
      if (config.measureEcho && Math.abs(bin * audio.sampleRate / analyser.fftSize - 620) < 85) remoteEcho += power;
      if (config.measureEcho && Math.abs(bin * audio.sampleRate / analyser.fftSize - 1670) < 85) echo += power;
    }
    void post({ rx, round, decoded: total > 1e-10 && tone / total > 0.6, toneRatio: total > 1e-10 ? Math.round(tone / total * 100) : 0,
      ...(config.measureEcho && { nearEnergy: tone, remoteEchoEnergy: remoteEcho, echoEnergy: echo }) });
  }, 250);
  let closed = false;
  async function close() {
    if (closed) return;
    closed = true;
    clearInterval(timer); clearInterval(control); agreement.stop(); oscillator.stop();
    modulation?.stop();
    await room.disconnect(); worker.terminate(); await audio.close();
  }
  window.addEventListener('pagehide', () => void close(), { once: true });
}

module.exports = { browserPrivatePeer };
