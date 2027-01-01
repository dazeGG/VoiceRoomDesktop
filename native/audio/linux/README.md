# Linux safe system audio

The helper links eligible playback ports directly to a PipeWire capture stream.
It never uses a sink monitor as the capture source. The direct links carry
pre-device audio, so the mix can differ from what the speakers play after
hardware volume, balance or effects.

Native PipeWire clients are identified by their peer PID. For local
PipeWire PulseAudio clients, the helper uses the application PID and checks its
ancestry in `/proc`, since the PipeWire peer is the PulseAudio server.
Unknown and conflicting identities are skipped. A PID reported from another
namespace can match a VoiceRoom PID in the host namespace, in which case that
app's audio is skipped as well.

The helper skips known effect, loopback and virtual routing nodes. It also
skips playback owned by a process that records a playback mix. An app that
records a microphone can still share its playback. The helper does not infer
audio provenance across private routing outside the visible PipeWire graph.
Stereo and mono playback are supported. Center and surround ports fold into
stereo, and LFE and unlabelled auxiliary ports are omitted.

Each playback port has a dedicated DSP input at the PipeWire graph rate. The helper mixes those inputs into stereo, converts
that rate to 48 kHz when needed and writes interleaved little-endian Float32
stereo to stdout. It writes silence while idle. Its stderr reports the format
and any capture errors or warnings as JSON lines.

See the [PipeWire node and client properties](https://docs.pipewire.org/page_man_pipewire-props_7.html)
and the Ubuntu smoke command in [linux-native-smoke.js](../../../scripts/linux-native-smoke.js).
