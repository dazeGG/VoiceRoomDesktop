import { createPinia, setActivePinia } from 'pinia';
import { Room, RoomEvent, Track, VideoQuality } from 'livekit-client';
import { installCallPorts } from '@voiceroom/call/engine/ports';
import { state } from '@voiceroom/call/engine/core/room-runtime.store';
import { CAMERA_CAPTURE, CAMERA_SIMULCAST_LAYERS, SCREEN_SIMULCAST_LAYER } from '@voiceroom/call/engine/core/config';
import { getScreenProfile } from '@voiceroom/call/engine/media/profiles';
import { beginOwnerBrowserPlayout, playVoiceElement, routeMediaStreamElement } from '@voiceroom/call/engine/services/audio-bus';
import { publishLocalCameraForRoom, publishLocalScreenTracksForRoom } from '@voiceroom/call/engine/services/livekit/local-publications';

const sources = ['microphone', 'camera', 'screen_share', 'screen_share_audio'];
const physicalTracks = new Set();
const timers = new Set();
let room;
let context;
let route;
let fault;
let playoutBlocks = 0;
let signalBlocks = 0;
const received = new Map();

function fixtureVideo({ width, height, frameRate }, camera) {
  const canvas = Object.assign(document.createElement('canvas'), { width, height });
  const drawing = canvas.getContext('2d', { alpha: false });
  let frame = 0;
  const tiles = Array.from({ length: 60 }, (_, index) => {
    const hue = (index * 73 + (camera ? 0 : 140)) % 360;
    return { x: index % 10, y: Math.floor(index / 10), color: `hsl(${hue} 57% 47%)` };
  });
  const draw = () => {
    drawing.fillStyle = camera ? '#142133' : '#f3f5f6';
    drawing.fillRect(0, 0, width, height);
    for (const tile of tiles) {
      const offset = camera ? Math.sin(frame / 10 + tile.x + tile.y) * width / 20 : 0;
      drawing.fillStyle = tile.color;
      drawing.fillRect(tile.x * width / 10 + offset, tile.y * height / 6, 0.083 * width, 0.12 * height);
    }
    drawing.fillStyle = '#ffffff';
    drawing.fillRect((frame++ * 7) % width, height / 2, width / 10, height / 12);
  };
  draw();
  const stream = canvas.captureStream(frameRate);
  timers.add(setInterval(draw, 1000 / frameRate));
  physicalTracks.add(stream.getVideoTracks()[0]);
  return stream;
}

function tone(frequency, stereo) {
  const destination = context.createMediaStreamDestination();
  destination.channelCount = stereo ? 2 : 1;
  const buffer = context.createBuffer(destination.channelCount, context.sampleRate, context.sampleRate);
  for (let channel = 0; channel < destination.channelCount; channel++) {
    const samples = buffer.getChannelData(channel);
    for (let sample = 0; sample < samples.length; sample++) {
      const time = sample / context.sampleRate;
      samples[sample] = 0.13 * (0.7 + 0.3 * Math.sin(2 * Math.PI * 3 * time))
        * Math.sin(2 * Math.PI * (frequency + 110 * channel) * time);
    }
  }
  const signal = context.createBufferSource();
  signal.buffer = buffer;
  signal.loop = true;
  signal.connect(destination);
  signal.start();
  const track = destination.stream.getAudioTracks()[0];
  physicalTracks.add(track);
  return track;
}

function subscribe(pub, peer, options) {
  const expected = options.peerIdentities.find(entry => entry.identity === peer.identity);
  if (!expected?.sources.includes(pub.source)) return;
  pub.setSubscribed(true);
  if (pub.kind === 'video') pub.setVideoQuality(VideoQuality.LOW);
}

function drop(publication) {
  const active = received.get(publication.trackSid);
  if (!active) return;
  active.probeSource?.disconnect();
  if (active.frameCallback !== undefined) active.element.cancelVideoFrameCallback(active.frameCallback);
  active.track.detach(active.element);
  active.element.remove();
  received.delete(publication.trackSid);
}

async function connect(options) {
  const pinia = setActivePinia(createPinia());
  installCallPorts({
    assets: { desktopAudioSourceWorklet: './desktop-audio-source.worklet.js' },
    storage: { read: key => localStorage.getItem(key) },
    diagnostics: { logger: () => console },
    host: { suppressCuePlayback: () => false },
    platform: { desktop: {} }
  }, pinia);
  state.localScreenProfileId = options.screenProfile;
  context = state.audioContext = new AudioContext({ sampleRate: 48000, latencyHint: 'interactive' });
  await context.resume();
  room = new Room({ adaptiveStream: false, dynacast: true, stopLocalTrackOnUnpublish: false });
  room.on(RoomEvent.TrackPublished, (pub, peer) => subscribe(pub, peer, options));
  room.on(RoomEvent.TrackSubscribed, (track, pub, peer) => {
    if (!options.peerIdentities.some(entry => entry.identity === peer.identity && entry.sources.includes(pub.source))) {
      pub.setSubscribed(false);
      fault = 'unexpected-subscription';
      return;
    }
    const element = track.attach();
    element.muted = true;
    if (track.kind === 'video') {
      element.width = 480;
      element.height = 270;
      pub.setVideoDimensions(pub.source === Track.Source.Camera ? CAMERA_SIMULCAST_LAYERS[0] : SCREEN_SIMULCAST_LAYER);
    }
    document.body.appendChild(element);
    if (options.client && pub.source === Track.Source.ScreenShareAudio) {
      if (!routeMediaStreamElement(element, 'media', { muted: false, volume: 1 })) fault = 'screen-audio-route';
    } else if (options.client && pub.source === Track.Source.Microphone) {
      if (playVoiceElement(element, { muted: false, volume: 1 }) !== 'direct') fault = 'browser-voice-route';
    }
    void element.play();
    const active = { track, pub, peer, element, energy: 0 };
    if (track.kind === 'video' && typeof element.requestVideoFrameCallback === 'function') {
      active.captureDelayMs = 0;
      active.captureDelayFrames = 0;
      const onFrame = (_now, metadata) => {
        active.presentedFrames = metadata.presentedFrames;
        const delay = metadata.presentationTime - metadata.captureTime;
        if (Number.isFinite(delay) && delay >= 0 && delay < 3000) {
          active.captureDelayMs += delay;
          active.captureDelayFrames++;
        }
        active.frameCallback = element.requestVideoFrameCallback(onFrame);
      };
      active.frameCallback = element.requestVideoFrameCallback(onFrame);
    }
    if (track.kind === 'audio') {
      active.probeSource = context.createMediaStreamSource(new MediaStream([track.mediaStreamTrack]));
      active.probe = context.createAnalyser();
      active.pcm = new Float32Array(active.probe.fftSize);
      active.probeSource.connect(active.probe);
    }
    received.set(pub.trackSid, active);
  });
  room.on(RoomEvent.TrackUnsubscribed, (_track, pub) => drop(pub));
  await room.connect(options.url, options.token, { autoSubscribe: false });
  for (const peer of room.remoteParticipants.values()) {
    for (const pub of peer.trackPublications.values()) subscribe(pub, peer, options);
  }
  if (options.native) {
    route = await beginOwnerBrowserPlayout(async (sequence, pcm) => {
      const accepted = await window.mixedBenchPlayout.send(sequence, pcm);
      if (accepted) {
        playoutBlocks++;
        if (pcm.some(sample => Math.abs(sample) > 30)) signalBlocks++;
      }
      return accepted;
    }, reason => { fault = reason || 'native-playout-route'; });
  }
}

async function publish(media, microphone) {
  const deadline = performance.now() + 5000;
  while (!room.localParticipant.permissions?.canPublish) {
    if (performance.now() > deadline) throw Error('private fixture publish grant was not applied');
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  if (media) {
    const camera = fixtureVideo(CAMERA_CAPTURE, true);
    const profile = getScreenProfile(state.localScreenProfileId);
    const screen = fixtureVideo(profile, false);
    screen.getVideoTracks()[0].contentHint = profile.contentHint;
    screen.addTrack(tone(1640, true));
    const cam = await publishLocalCameraForRoom(room, camera, () => true);
    const shares = await publishLocalScreenTracksForRoom(room, screen, () => true);
    if (!cam || shares.size !== 2) throw Error('missing local video publication');
  }
  if (!microphone) return;
  let track;
  if (microphone === 'browser-fake-mic') {
    const raw = await navigator.mediaDevices.getUserMedia({ audio: {
      channelCount: 1, echoCancellation: true, autoGainControl: true, noiseSuppression: true
    } });
    for (const rawTrack of raw.getAudioTracks()) physicalTracks.add(rawTrack);
    await context.audioWorklet.addModule('./audio-gate.worklet.js');
    const floor = new AudioWorkletNode(context, 'voice-room-silence-floor', {
      channelCount: 1, channelCountMode: 'explicit', numberOfOutputs: 1, outputChannelCount: [1]
    });
    const destination = context.createMediaStreamDestination();
    context.createMediaStreamSource(raw).connect(floor).connect(context.createGain()).connect(destination);
    [track] = destination.stream.getAudioTracks();
    physicalTracks.add(track);
    track.contentHint = 'speech';
  } else {
    track = tone(950, false);
  }
  const publication = await room.localParticipant.publishTrack(track, {
    source: Track.Source.Microphone, name: 'microphone',
    audioPreset: { maxBitrate: 64000, priority: 'high' }, dtx: microphone === 'browser-fake-mic', red: true
  });
  return publication.trackSid;
}

async function snapshot() {
  if (fault) throw Error('mixed fixture route fault: ' + fault);
  const tracks = {};
  for (const active of received.values()) {
    const { track, pub, peer, element } = active;
    if (!sources.includes(pub.source)) continue;
    const stats = await track.getRTCStatsReport();
    const inbound = stats && [...stats.values()].find(stat => stat.type === 'inbound-rtp' && stat.kind === track.kind);
    const codec = inbound?.codecId && stats.get(inbound.codecId)?.mimeType;
    if (active.probe) {
      active.probe.getFloatTimeDomainData(active.pcm);
      for (const sample of active.pcm) active.energy += sample * sample;
    }
    if (tracks[pub.source]) throw Error('duplicate media source');
    tracks[pub.source] = {
      sid: pub.trackSid, name: pub.trackName, identity: peer.identity, codec, width: element.videoWidth,
      height: element.videoHeight, bytes: inbound?.bytesReceived ?? 0, frames: inbound?.framesDecoded ?? 0,
      presentedFrames: active.presentedFrames ?? null,
      elementFrames: element.getVideoPlaybackQuality?.().totalVideoFrames ?? null,
      elementMediaTime: element.currentTime,
      samples: inbound?.jitterBufferEmittedCount ?? 0, energy: active.energy,
      rtcAudioEnergy: inbound?.totalAudioEnergy ?? null,
      captureDelayMs: active.captureDelayMs ?? null, captureDelayFrames: active.captureDelayFrames ?? null,
      playoutTimestamp: Number.isFinite(inbound?.estimatedPlayoutTimestamp) ? inbound.estimatedPlayoutTimestamp : null,
      jitterBufferDelay: inbound?.jitterBufferDelay ?? null
    };
  }
  return { connected: room.state === 'connected', tracks, playoutBlocks, signalBlocks, sampleTimeMs: performance.now() };
}

async function disconnect() {
  for (const timer of timers) clearInterval(timer);
  for (const track of physicalTracks) track.stop();
  await route?.stop();
  await room?.disconnect();
  await context?.close();
}

window.mixedBench = { connect, publish, snapshot, disconnect };
