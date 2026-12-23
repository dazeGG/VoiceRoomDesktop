import { createPinia, setActivePinia } from 'pinia';
import { Room, RoomEvent, Track } from 'livekit-client';
import { installCallPorts } from '@voiceroom/call/engine/ports';
import { voiceAssetUrls } from '@voiceroom/call/voice-assets';
import { state } from '@voiceroom/call/engine/core/room-runtime.store';
import { beginOwnerBrowserPlayout } from '@voiceroom/call/engine/services/audio-bus';
import { applyScreenMediaElementVolume } from '@voiceroom/call/engine/services/media-playback-service';
import { playPeerCue } from '@voiceroom/call/engine/media/cues';

const pinia = setActivePinia(createPinia());
installCallPorts({
  assets: voiceAssetUrls(),
  storage: { read: key => localStorage.getItem(key) },
  diagnostics: { logger: () => console },
  host: { suppressCuePlayback: () => false },
  platform: { desktop: {} }
}, pinia);

const analysers = new Map();
const rooms = [];
let context, screen, route, cues, fault, browserOutput, bridgeStats, routeStarted;
async function openTestBridge() {
  const socket = new WebSocket('ws://' + location.host + '/test-playout');
  await new Promise((resolve, reject) => {
    socket.onopen = resolve;
    socket.onerror = () => reject(new Error('mixed fixture PCM bridge failed to connect'));
  });
  const pending = new Map();
  socket.onmessage = ({ data }) => {
    const { sequence, accepted } = JSON.parse(data);
    pending.get(sequence)?.(accepted);
    pending.delete(sequence);
  };
  socket.onclose = () => {
    for (const resolve of pending.values()) resolve(false);
    pending.clear();
  };
  return {
    send(sequence, pcm) {
      const message = new ArrayBuffer(4 + pcm.byteLength);
      new DataView(message).setUint32(0, sequence, true);
      new Int16Array(message, 4).set(pcm);
      const ack = new Promise(resolve => pending.set(sequence, resolve));
      socket.send(message);
      return ack;
    }, close: () => socket.close()
  };
}
let bridge;
function room() {
  const result = new Room();
  rooms.push(result);
  return result;
}

async function publishTone(publisher, source, frequency, level) {
  // A modulated carrier occupies a separate measurement band from the cue,
  // the other far-end track and the harmonics of the synthetic near-end voice.
  const buffer = context.createBuffer(1, context.sampleRate, context.sampleRate);
  const channel = buffer.getChannelData(0);
  for (let i = 0; i < channel.length; i++) {
    const t = i / context.sampleRate;
    channel[i] = level * (0.65 + 0.35 * Math.sin(2 * Math.PI * 3 * t)) *
      Math.sin(2 * Math.PI * frequency * t + 5 * Math.sin(2 * Math.PI * 9 * t));
  }
  const player = context.createBufferSource(), stream = context.createMediaStreamDestination();
  player.buffer = buffer;
  player.loop = true;
  player.connect(stream);
  player.start();
  return publisher.localParticipant.publishTrack(stream.stream.getAudioTracks()[0], {
    source, dtx: false, red: false
  });
}

const cueHz = typeof standardCueUrls === 'function' ? 330 : 760;

window.mixedEcho = {
  async connect({ url, farToken, viewerToken, observerToken }) {
    context = state.audioContext = new AudioContext({ sampleRate: 48000 });
    // Mirror each connection to the real destination. limiter.disconnect()
    // also removes its mirror when the app moves the mix to the native sink.
    // The remaining clocked worklet destination must carry digital silence.
    browserOutput = context.createAnalyser();
    const connect = AudioNode.prototype.connect;
    AudioNode.prototype.connect = function (target, ...ports) {
      if (target === context.destination) connect.call(this, browserOutput, ...ports);
      return connect.call(this, target, ...ports);
    };
    await context.resume();
    const publisher = room(), viewer = room(), observer = room();
    await publisher.connect(url, farToken);
    const mic = await publishTone(publisher, Track.Source.Microphone, 950, 0.45);
    const display = await publishTone(publisher, Track.Source.ScreenShareAudio, 1640, 0.4);
    viewer.on(RoomEvent.TrackSubscribed, (track, pub) => {
      if (pub.trackSid !== display.trackSid) return;
      screen = track.attach();
      screen.muted = true;
      document.body.append(screen);
      if (!applyScreenMediaElementVolume(screen, { muted: false, volume: 1, boostAllowed: true })) {
        throw new Error('screen audio could not be routed into the call mixer');
      }
    });
    await viewer.connect(url, viewerToken, { autoSubscribe: false });
    viewer.remoteParticipants.get('farvoice1').getTrackPublicationBySid(display.trackSid).setSubscribed(true);
    observer.on(RoomEvent.TrackSubscribed, (track, pub, peer) => {
      if (!peer.identity.includes('#owner.') || pub.source !== Track.Source.Microphone) return;
      const element = track.attach();
      element.muted = true;
      document.body.append(element);
      void element.play();
      const source = context.createMediaStreamSource(new MediaStream([track.mediaStreamTrack]));
      const analyser = context.createAnalyser();
      analyser.fftSize = 4096;
      analyser.smoothingTimeConstant = 0;
      source.connect(analyser);
      analysers.set(peer.identity, analyser);
    });
    await observer.connect(url, observerToken);
    return mic.trackSid;
  },
  screenMuted: () => screen?.muted === true && !screen.paused,
  stopCues() { clearInterval(cues); },
  async start() {
    fault = false;
    bridgeStats = { sequence: 0, maxAckMs: 0, rejected: 0, maxGapMs: 0 };
    let previous = performance.now();
    bridge = await openTestBridge();
    route = await beginOwnerBrowserPlayout(async (seq, pcm) => {
      const start = performance.now();
      bridgeStats.sequence = seq;
      bridgeStats.maxGapMs = Math.max(bridgeStats.maxGapMs, start - previous);
      previous = start;
      const accepted = await bridge.send(seq, pcm);
      if (!accepted) bridgeStats.rejected++;
      bridgeStats.maxAckMs = Math.max(bridgeStats.maxAckMs, performance.now() - start);
      return accepted;
    }, reason => { fault = reason || 'unavailable'; });
    routeStarted = context.currentTime;
    cues = setInterval(() => playPeerCue('join'), 250);
  },
  async stop() {
    clearInterval(cues);
    await route.stop();
    bridge.close();
    return { fault, screenMuted: screen.muted };
  },
  energy(identity) {
    if (fault) throw new Error('browser playout route faulted (' + fault + ') ' + JSON.stringify(bridgeStats));
    const analyser = analysers.get(identity);
    // Let the browser output analyser's pre-cutover history drain (2048
    // samples at 48 kHz) before examining the active route.
    if (!analyser || context.currentTime - routeStarted < browserOutput.fftSize / context.sampleRate) return null;
    const direct = new Float32Array(browserOutput.fftSize);
    browserOutput.getFloatTimeDomainData(direct);
    const peak = direct.reduce((max, sample) => Math.max(max, Math.abs(sample)), 0);
    const audibleElements = [...document.querySelectorAll('audio,video')].filter(
      element => !element.paused && !element.muted && element.volume > 0);
    if (peak || audibleElements.length) {
      throw new Error('concurrent browser hardware playout ' + JSON.stringify({
        peak, tracks: audibleElements.map(el => el.srcObject?.getTracks().map(track => track.id))
      }));
    }
    const bins = new Float32Array(analyser.frequencyBinCount);
    analyser.getFloatFrequencyData(bins);
    const energy = { near: 0, remoteMic: 0, screen: 0, cue: 0 };
    for (let i = 0; i < bins.length; i++) {
      const hz = i * context.sampleRate / analyser.fftSize, power = 10 ** (bins[i] / 10);
      if (Math.abs(hz - 400) < 33) energy.near += power;
      // The recorded cue starts at 330 Hz. The older synthesized cue ends
      // at 760 Hz. Keep the 400 Hz near-end voice outside either band.
      if (Math.abs(hz - cueHz) < 30) energy.cue += power;
      if (Math.abs(hz - 950) < 85) energy.remoteMic += power;
      if (Math.abs(hz - 1640) < 85) energy.screen += power;
    }
    return energy;
  }
};
