#include "livekit/voice_test.h"

#if defined(VOICEROOM_RECEIVE_TEST)

#include <array>
#include <chrono>
#include <cstdio>
#include <cstdlib>
#include <mutex>
#include <string>
#include <utility>

#include "api/audio/audio_processing.h"
#include "api/environment/environment_factory.h"
#include "livekit/owner_processing.h"

namespace livekit_ffi {
namespace {

std::mutex dump_lock;
std::mutex apm_lock;
webrtc::scoped_refptr<webrtc::AudioProcessing> live_apm;

std::string DumpPath(const char* name) {
  const char* dir = std::getenv("VR_VOICE_TEST_DUMP_DIR");
  return dir ? std::string(dir) + "/" + name : std::string();
}

class RecordingBuilder final : public webrtc::AudioProcessingBuilderInterface {
 public:
  explicit RecordingBuilder(
      std::unique_ptr<webrtc::BuiltinAudioProcessingBuilder> builder)
      : builder_(std::move(builder)) {}
  webrtc::scoped_refptr<webrtc::AudioProcessing> Build(
      const webrtc::Environment& env) override {
    auto built = builder_->Build(env);
    std::lock_guard<std::mutex> lock(apm_lock);
    live_apm = built;
    return built;
  }

 private:
  std::unique_ptr<webrtc::BuiltinAudioProcessingBuilder> builder_;
};

}  // namespace

void VoiceTestDump(char type, uint32_t a, uint32_t b, const int16_t* mono) {
  static const std::string path = DumpPath("events.bin");
  if (path.empty()) return;
  static const auto epoch = std::chrono::steady_clock::now();
  std::lock_guard<std::mutex> lock(dump_lock);
  static FILE* file = std::fopen(path.c_str(), "wb");
  if (!file) return;
  const auto us = static_cast<uint32_t>(std::chrono::duration_cast<std::chrono::microseconds>(
      std::chrono::steady_clock::now() - epoch).count());
  const std::array<uint32_t, 4> header{static_cast<uint32_t>(type), a, b, us};
  std::fwrite(header.data(), sizeof(uint32_t), header.size(), file);
  std::fwrite(mono, sizeof(int16_t), kVoiceTestFrame, file);
  // The harness kills the helper; keep at most one second unwritten.
  static unsigned pending = 0;
  if (++pending % 100 == 0) std::fflush(file);
}

std::unique_ptr<webrtc::AudioProcessingBuilderInterface> VoiceTestApmBuilder(
    std::unique_ptr<webrtc::BuiltinAudioProcessingBuilder> builder) {
  return std::make_unique<RecordingBuilder>(std::move(builder));
}

void VoiceTestApmSample(uint32_t block) {
  static const std::string stats_path = DumpPath("apm-stats.csv");
  if (stats_path.empty() || block % 50) return;
  webrtc::scoped_refptr<webrtc::AudioProcessing> apm;
  {
    std::lock_guard<std::mutex> lock(apm_lock);
    apm = live_apm;
  }
  if (!apm) return;
  if (FILE* file = std::fopen(DumpPath("apm-config.txt").c_str(), "w")) {
    std::fputs(apm->GetConfig().ToString().c_str(), file);
    std::fclose(file);
  }
  const auto stats = apm->GetStatistics();
  if (FILE* file = std::fopen(stats_path.c_str(), "a")) {
    std::fprintf(file, "%u,%.2f,%.2f,%d,%.3f\n", block,
                 stats.echo_return_loss.value_or(-999),
                 stats.echo_return_loss_enhancement.value_or(-999),
                 stats.delay_ms.value_or(-1),
                 stats.divergent_filter_fraction.value_or(-1));
    std::fclose(file);
  }
}

}  // namespace livekit_ffi

// Processes recorded blocks through the same bundled APM outside any call, in
// the order of the input records. The configuration repeats the factory
// settings and what WebRtcVoiceEngine::ApplyOptions makes of the owner track's
// AudioOptions; apm-config.txt of a live run verifies the match.
extern "C" int voice_test_apm_offline(const char* input, const char* output,
                                      int echo, int agc, int noise,
                                      char* config_out, size_t config_size) {
  webrtc::AudioProcessing::Config config;
  config.pipeline.maximum_internal_processing_rate = 48000;
  config.pipeline.multi_channel_capture = false;
  auto builder = webrtc::BuiltinAudioProcessingBuilder();
  builder.SetConfig(config);
  auto apm = builder.Build(webrtc::CreateEnvironment());
  if (!apm) return 1;
  config = apm->GetConfig();
  config.echo_canceller.enabled = echo != 0;
  config.gain_controller1.enabled = agc != 0;
  config.gain_controller1.mode =
      webrtc::AudioProcessing::Config::GainController1::kAdaptiveAnalog;
  config.high_pass_filter.enabled = true;
  config.noise_suppression.enabled = noise != 0;
  config.noise_suppression.level =
      webrtc::AudioProcessing::Config::NoiseSuppression::kHigh;
  apm->ApplyConfig(config);
  std::snprintf(config_out, config_size, "%s", apm->GetConfig().ToString().c_str());

  FILE* in = std::fopen(input, "rb");
  FILE* out = std::fopen(output, "wb");
  if (!in || !out) {
    if (in) std::fclose(in);
    if (out) std::fclose(out);
    return 2;
  }
  const webrtc::StreamConfig mono(48000, 1), stereo(48000, 2);
  std::array<uint32_t, 4> header;
  std::array<int16_t, livekit_ffi::kVoiceTestFrame> block;
  std::array<int16_t, livekit_ffi::kVoiceTestFrame * 2> render;
  int result = 0;
  std::array<int16_t, livekit_ffi::kVoiceTestFrame> side{};
  while (!result && std::fread(header.data(), sizeof(uint32_t), 4, in) == 4 &&
         std::fread(block.data(), sizeof(int16_t), block.size(), in) == block.size()) {
    if (header[0] == 'd') {
      side = block;  // Left minus mono of the next played block.
    } else if (header[0] == 'r') {
      for (size_t i = 0; i < block.size(); ++i) {
        render[i * 2] = static_cast<int16_t>(block[i] + side[i]);
        render[i * 2 + 1] = static_cast<int16_t>(block[i] - side[i]);
      }
      side.fill(0);
      result = apm->ProcessReverseStream(render.data(), stereo, stereo, render.data());
    } else if (header[0] == 'z') {
      result = apm->Initialize();  // Trial: start afresh when capture reopens.
    } else if (header[0] == 'c') {
      apm->set_stream_delay_ms(0);
      result = apm->ProcessStream(block.data(), mono, mono, block.data());
      std::fwrite(block.data(), sizeof(int16_t), block.size(), out);
    }
  }
  std::fclose(in);
  std::fclose(out);
  return result;
}

// Drives a fresh reference gate: 'p' a playout pull, 'c' a delivered microphone
// block, 'x' the input closing. Writes '1' where the reference was fed or the
// block reached APM, '0' where not, and '.' for a close.
extern "C" void voice_test_reference_gate(const char* script, char* result) {
  livekit_ffi::ReferenceGate gate;
  for (; *script; ++script, ++result) {
    if (*script == 'p') {
      *result = gate.Feed() ? '1' : '0';
    } else if (*script == 'c') {
      *result = gate.Deliver() ? '1' : '0';
    } else {
      gate.Close();
      *result = '.';
    }
  }
}

#endif
