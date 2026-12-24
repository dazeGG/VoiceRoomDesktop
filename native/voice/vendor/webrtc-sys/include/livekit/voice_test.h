#pragma once

// Echo measurement taps of the Windows integration tests. Nothing here exists
// outside a receive-test build.
#if defined(VOICEROOM_RECEIVE_TEST)

#include <cstdint>
#include <memory>

#include "api/audio/builtin_audio_processing_builder.h"

namespace livekit_ffi {

inline constexpr int kVoiceTestFrame = 480;  // 10 ms of 48 kHz mono.

// One record of VR_VOICE_TEST_DUMP_DIR/events.bin: 'r' played block in mono,
// 'd' its stereo difference when the channels differ (written before it), 'c'
// microphone block before APM, 'p' APM output, 'g' says the next played block
// was withheld from APM, 'x' that the last microphone block was dropped. The offline entry point also
// takes 'z', which starts APM afresh, for experiments on a recorded run.
void VoiceTestDump(char type, uint32_t a, uint32_t b, const int16_t* mono);
// Keeps the built APM so its live configuration and statistics can be read.
std::unique_ptr<webrtc::AudioProcessingBuilderInterface> VoiceTestApmBuilder(
    std::unique_ptr<webrtc::BuiltinAudioProcessingBuilder> builder);
// Writes apm-config.txt once and appends to apm-stats.csv. Call outside APM.
void VoiceTestApmSample(uint32_t block);

}  // namespace livekit_ffi

#endif
