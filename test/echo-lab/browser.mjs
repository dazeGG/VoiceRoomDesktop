import { createPinia, setActivePinia } from 'pinia';
import { Room, RoomEvent, Track } from 'livekit-client';
import { installCallPorts } from '@voiceroom/call/engine/ports';
import { voiceAssetUrls } from '@voiceroom/call/voice-assets';
import { state } from '@voiceroom/call/engine/core/room-runtime.store';
import { beginOwnerBrowserPlayout } from '@voiceroom/call/engine/services/audio-bus';
import { applyScreenMediaElementVolume } from '@voiceroom/call/engine/services/media-playback-service';
import { playPeerCue } from '@voiceroom/call/engine/media/cues';

installCallPorts({
  assets: voiceAssetUrls(),
  storage: { read: key => localStorage.getItem(key) },
  diagnostics: { logger: () => console },
  host: { suppressCuePlayback: () => false },
  platform: { desktop: {} }
}, setActivePinia(createPinia()));

const recorder = `registerProcessor('echo-lab-recorder', class extends AudioWorkletProcessor {
  constructor() { super(); this.block = new Int16Array(4800); this.at = 0; }
  process(inputs) {
    const input = inputs[0][0];
    for (let i = 0; i < 128; i++) {
      this.block[this.at++] = Math.max(-32768, Math.min(32767, Math.round((input ? input[i] : 0) * 32768)));
      if (this.at === this.block.length) { this.port.postMessage(this.block.slice()); this.at = 0; }
    }
    return true;
  }
});`;

let context, publisher, viewer, observer, players = [], route, bridge, cues, fault = false;
const recorded = [];

async function openBridge() {
  const socket = new WebSocket('ws://' + location.host + '/test-playout');
  await new Promise((resolve, reject) => {
    socket.onopen = resolve;
    socket.onerror = () => reject(new Error('echo lab PCM bridge failed to connect'));
  });
  const pending = new Map();
  socket.onmessage = ({ data }) => {
    const { sequence, accepted } = JSON.parse(data);
    pending.get(sequence)?.(accepted);
    pending.delete(sequence);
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

async function speech(name) {
  const pcm = new Int16Array(await (await fetch('/stimulus/' + name)).arrayBuffer());
  const buffer = context.createBuffer(1, pcm.length, 48000);
  const channel = buffer.getChannelData(0);
  for (let i = 0; i < pcm.length; i++) channel[i] = pcm[i] / 32768;
  return buffer;
}

async function publish(name, source) {
  const destination = context.createMediaStreamDestination();
  destination.channelCount = 1;
  const player = context.createBufferSource();
  player.buffer = await speech(name);
  player.connect(destination);
  players.push(player);
  return publisher.localParticipant.publishTrack(destination.stream.getAudioTracks()[0], {
    source, dtx: false, red: false
  });
}

window.echoLab = {
  async connect({ url, farToken, viewerToken, observerToken, screen }) {
    context = state.audioContext = new AudioContext({ sampleRate: 48000 });
    // The application mix must reach only the helper, never a real device.
    const silent = context.createAnalyser();
    const connect = AudioNode.prototype.connect;
    AudioNode.prototype.connect = function (target, ...ports) {
      if (target === context.destination) connect.call(this, silent, ...ports);
      return connect.call(this, target, ...ports);
    };
    await context.audioWorklet.addModule(URL.createObjectURL(new Blob([recorder], { type: 'text/javascript' })));
    await context.resume();
    publisher = new Room();
    viewer = new Room();
    observer = new Room();
    await publisher.connect(url, farToken);
    const mic = await publish('far-mic.pcm', Track.Source.Microphone);
    const display = await publish('far-screen.pcm', Track.Source.ScreenShareAudio);
    if (screen) {
      viewer.on(RoomEvent.TrackSubscribed, (track, pub) => {
        if (pub.trackSid !== display.trackSid) return;
        const element = track.attach();
        element.muted = true;
        document.body.append(element);
        if (!applyScreenMediaElementVolume(element, { muted: false, volume: 1, boostAllowed: true })) {
          throw new Error('screen audio could not be routed into the call mixer');
        }
      });
      await viewer.connect(url, viewerToken, { autoSubscribe: false });
      viewer.remoteParticipants.get('farvoice1').getTrackPublicationBySid(display.trackSid).setSubscribed(true);
    }
    observer.on(RoomEvent.TrackSubscribed, (track, pub, peer) => {
      if (!peer.identity.includes('#owner.') || pub.source !== Track.Source.Microphone) return;
      const element = track.attach();
      element.muted = true;
      document.body.append(element);
      void element.play();
      const node = new AudioWorkletNode(context, 'echo-lab-recorder');
      node.port.onmessage = ({ data }) => recorded.push(data);
      context.createMediaStreamSource(new MediaStream([track.mediaStreamTrack])).connect(node);
      connect.call(node, silent);
    });
    await observer.connect(url, observerToken);
    return mic.trackSid;
  },
  async startRoute() {
    bridge = await openBridge();
    route = await beginOwnerBrowserPlayout((sequence, pcm) => bridge.send(sequence, pcm),
      reason => { fault = reason || 'unavailable'; });
  },
  play(withCues) {
    const at = context.currentTime + 0.1;
    for (const player of players) player.start(at);
    if (!withCues) return;
    // Room cues at the irregular pace of people joining and leaving.
    const gaps = [3100, 5300, 2600, 6400, 4200, 3700];
    let next = 0;
    const cue = () => { playPeerCue('join'); cues = setTimeout(cue, gaps[next++ % gaps.length]); };
    cues = setTimeout(cue, 4500);
  },
  async stop() {
    clearTimeout(cues);
    if (route) await route.stop();
    bridge?.close();
    const all = new Int16Array(recorded.reduce((sum, block) => sum + block.length, 0));
    let at = 0;
    for (const block of recorded) { all.set(block, at); at += block.length; }
    let text = '';
    const bytes = new Uint8Array(all.buffer);
    for (let i = 0; i < bytes.length; i += 32768) text += String.fromCharCode(...bytes.subarray(i, i + 32768));
    for (const room of [publisher, viewer, observer]) await room.disconnect();
    await context.close();
    return { fault, pcm: btoa(text) };
  }
};
