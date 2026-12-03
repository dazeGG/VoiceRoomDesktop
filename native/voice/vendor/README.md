# LiveKit remote playout gain patches

The helper uses local Cargo patches of crates.io `libwebrtc` 0.4.2 and
`webrtc-sys` 0.3.55. Both packages came from
[LiveKit Rust SDK commit 2811b4b](https://github.com/livekit/rust-sdks/tree/2811b4be194b091868ed83cca0603842179fed36).
The copies contain the source, manifests and notices needed by the Windows
helper. They omit upstream tests, standalone WebRTC build tooling and
Linux-only hardware acceleration sources. See the [Apache license](LICENSE)
and [upstream notices](webrtc-sys/NOTICE.md).

The `audio_track` bridge exposes `RtcAudioTrack::set_remote_volume` for
remote sources. The shim validates [0, 4] and adds a gain marker sink on
the owning runtime's signaling thread. The pinned receive channel invokes
the marker synchronously inside the mixer pull on the same thread. The
mixer adapter starts each pull at zero and permits only the gain supplied
by the source pulled in that frame. The sink stores no PCM. For boost,
the adapter limits each frame's gain using its peak before the signed
16-bit conversion. It delegates combining and multi-source limiting to
the stock mixer.
[Receive channel](https://github.com/webrtc-sdk/webrtc/blob/a545de4/audio/channel_receive.cc)
[Frame combiner](https://github.com/webrtc-sdk/webrtc/blob/a545de4/modules/audio_mixer/frame_combiner.cc)

The receive-only switch in `AdmProxy` prepares a new PlatformAudio device
with a silent transport. An active switch waits for the new device clock
before stopping the old one and forwarding the real transport. There is
one WebRTC transport reader at any time. The old route remains active if
the candidate fails. Recording stays disabled on this path.

The original WebRTC prebuilt owns the device pull, mixing and WASAPI
submission. The build wrapper verifies the unchanged `webrtc-a545de4`
Windows archive against SHA-256
`862403fcb248c7d8803487e4c22b8821c6130e89100cb9c69be95ef45ff46146`.
The receive-test feature adds diagnostic peaks and virtual endpoints
solely for the Windows integration test.


## Windows owner capture

The owner-only process opens an independent input ADM after a muted microphone
publication is accepted. Its input callbacks and the native output reference go
through the same software WebRTC APM. Hardware AEC, AGC and NS remain disabled
in this mode. The gate and silence floor run after the APM. Input gain supports 0–200%. Boost runs through
the mono form of the shipped Electron compressor (6 ms lookahead, -3 dB
hard knee, 20:1 ratio, 3 ms attack and 80 ms release). The DSP regression
compares the output against the actual Electron OfflineAudioContext.

The local SFU test sends native playout back to a virtual microphone after
50 ms, mixes in an independent near-end tone, and compares far/near power with
AEC enabled and bypassed. The regular mixed owner's browser audio enters
`ReceiveGainMixer` alongside native peer voices through `BrowserPlayoutSource`.
The shared device pull supplies the AEC reverse stream for both. The mixed
observer fixture measures independent remote microphone, Chromium-decoded
screen audio and room cue bands. Physical room acoustics and speaker
hardware require separate measurements.

The optional RNNoise mode uses the web client's existing Xiph v0.2 commit
`904a876dce1f9ab8860c0a5000ed151f9f6eef58` and the full `0b50c45` model.
`scripts/native-voice-rnnoise.js` verifies the source archive, model archive
and extracted compilation inputs. The Windows build uses the portable C
implementation, applies RNNoise to 480-sample mono frames at 48 kHz, and
distributes its upstream COPYING file beside VoiceRoomVoice.exe. The scalar
path's os_support.h matches the web repository's existing build adapter.
[Upstream source](https://github.com/xiph/rnnoise/tree/904a876dce1f9ab8860c0a5000ed151f9f6eef58)
