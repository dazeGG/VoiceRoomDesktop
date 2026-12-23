#include "livekit/owner_processing.h"
#include "livekit/owner_gain_limiter.h"
#include "livekit/voice_test.h"

#include <algorithm>
#include <array>
#include <cmath>
#if defined(WEBRTC_WIN)
#include "rnnoise.h"
#include "common_audio/resampler/include/push_resampler.h"
#endif

#include "modules/audio_processing/aec3/aec3_common.h"
#include "modules/audio_processing/audio_buffer.h"

namespace livekit_ffi {
namespace {

// The call engine's gate, digital silence floor and input gain run after
// browser AEC/NS/AGC. Install the same ordering on the native capture path.
class OwnerPostProcessing final : public webrtc::CustomProcessing {
 public:
  explicit OwnerPostProcessing(std::shared_ptr<OwnerProcessingSettings> settings)
      : settings_(std::move(settings)) {}

  void Initialize(int rate, int channels) override {
    rate_ = rate;
    auto coefficient = [rate](double ms) {
      return static_cast<float>(-std::expm1(-1000.0 / (ms * rate)));
    };
    attack_ = coefficient(8);
    release_ = coefficient(160);
    detect_attack_ = coefficient(4);
    detect_release_ = coefficient(55);
    gain_smoothing_ = coefficient(10);
    generation_ = 0;
#if defined(WEBRTC_WIN)
    if (rate != 48000) {
      up_ = std::make_unique<webrtc::PushResampler<float>>(rate / 100, 480, 1);
      down_ = std::make_unique<webrtc::PushResampler<float>>(480, rate / 100, 1);
    }
#endif
  }

  void Process(webrtc::AudioBuffer* audio) override {
    const auto generation = settings_->input_generation.load(std::memory_order_acquire);
    if (!generation || !audio->num_channels()) return;
    const float threshold = settings_->threshold.load(std::memory_order_relaxed);
    const float requested_gain = settings_->gain.load(std::memory_order_relaxed);
    if (generation_ != generation) {
      generation_ = generation;
      gate_open_ = threshold <= 0;
      gate_gain_ = gate_open_ ? 1.f : .02f;
      detector_ = input_gain_ = peak_ = 0;
      gate_hold_ = floor_hold_ = 0;
      block_.fill(0);
      block_position_ = 0;
      release_block_ = false;
      boosted_ = false;
    }
    if (requested_gain > 1.f && !boosted_) limiter_.Reset(rate_);
    boosted_ = requested_gain > 1.f;
    const size_t channels = audio->num_channels();
    auto data = audio->channels();
#if defined(VOICEROOM_RECEIVE_TEST)
    if (audio->num_frames() == kVoiceTestFrame) {
      std::array<int16_t, kVoiceTestFrame> tap;
      for (int i = 0; i < kVoiceTestFrame; ++i)
        tap[i] = static_cast<int16_t>(std::clamp(data[0][i], -32768.f, 32767.f));
      VoiceTestDump('p', processed_++, 0, tap.data());
    }
#endif
#if defined(WEBRTC_WIN)
    if (settings_->noise_mode.load(std::memory_order_relaxed) == 2) {
      auto denoiser = std::atomic_load(&settings_->denoiser);
      const size_t frames = audio->num_frames();
      if (!denoiser || frames > 480 || frames != static_cast<size_t>(rate_ / 100)) {
        for (size_t ch = 0; ch < channels; ++ch) std::fill_n(data[ch], frames, 0.f);
        return;
      }
      std::array<float, 480> mono{};
      for (size_t i = 0; i < frames; ++i) {
        for (size_t ch = 0; ch < channels; ++ch) mono[i] += data[ch][i];
        mono[i] /= channels;
      }
      if (frames == 480) {
        rnnoise_process_frame(denoiser.get(), mono.data(), mono.data());
      } else {
        std::array<float, 480> full{};
        up_->Resample(webrtc::MonoView<const float>(mono.data(), frames), webrtc::MonoView<float>(full));
        rnnoise_process_frame(denoiser.get(), full.data(), full.data());
        down_->Resample(webrtc::MonoView<const float>(full), webrtc::MonoView<float>(mono.data(), frames));
      }
      for (size_t ch = 0; ch < channels; ++ch) std::copy_n(mono.data(), frames, data[ch]);
    }
#endif
    for (size_t i = 0; i < audio->num_frames(); ++i) {
      float sample = 0;
      for (size_t ch = 0; ch < channels; ++ch) sample += data[ch][i];
      sample /= 32768.f * channels;
      const float level = std::abs(sample);
      detector_ += (level - detector_) * (level > detector_ ? detect_attack_ : detect_release_);
      if (threshold <= 0 || detector_ >= threshold) {
        gate_open_ = true;
        gate_hold_ = rate_ * 140 / 1000;
      } else if (gate_open_ && detector_ < threshold * .65f) {
        if (gate_hold_ > 0) --gate_hold_;
        else gate_open_ = false;
      }
      const float target_gate = gate_open_ ? 1.f : .02f;
      gate_gain_ += (target_gate - gate_gain_) * (target_gate > gate_gain_ ? attack_ : release_);
      sample *= gate_gain_;
      // Match the worklet's 128-sample floor decision across 10 ms APM frames.
      const float delayed = release_block_ ? block_[block_position_] : 0;
      block_[block_position_++] = sample;
      peak_ = std::max(peak_, std::abs(sample));
      if (block_position_ == block_.size()) {
        if (peak_ >= .000316f) floor_hold_ = rate_ / 4;
        else floor_hold_ = std::max(0, floor_hold_ - static_cast<int>(block_.size()));
        release_block_ = floor_hold_ > 0;
        peak_ = 0;
        block_position_ = 0;
      }
      input_gain_ += (requested_gain - input_gain_) * gain_smoothing_;
      const float amplified = delayed * input_gain_;
      const float result = (boosted_ ? limiter_.Process(amplified) : amplified) * 32768.f;
      for (size_t ch = 0; ch < channels; ++ch) data[ch][i] = result;
    }
  }

  std::string ToString() const override { return "VoiceRoom capture post-processing"; }

 private:
#if defined(WEBRTC_WIN)
  std::unique_ptr<webrtc::PushResampler<float>> up_, down_;
#endif
  std::shared_ptr<OwnerProcessingSettings> settings_;
  OwnerGainLimiter limiter_;
  bool boosted_ = false;
  uint64_t generation_ = 0;
#if defined(VOICEROOM_RECEIVE_TEST)
  uint32_t processed_ = 0;
#endif
  int rate_ = 48000, gate_hold_ = 0, floor_hold_ = 0;
  float attack_ = 0, release_ = 0, detect_attack_ = 0, detect_release_ = 0, gain_smoothing_ = 0;
  float detector_ = 0, input_gain_ = 0, gate_gain_ = 1, peak_ = 0;
  bool gate_open_ = true, release_block_ = false;
  std::array<float, 128> block_{};
  size_t block_position_ = 0;
};
}  // namespace

bool ReferenceGate::Feed() {
  webrtc::MutexLock lock(&mutex_);
  if (closed_) return false;
  ++pending_;
  return true;
}

int ReferenceGate::Level() const {
  const size_t count = std::min(level_count_, kLevels);
  std::array<int, kLevels> sorted = levels_;
  std::nth_element(sorted.begin(), sorted.begin() + count / 2, sorted.begin() + count);
  return sorted[count / 2];
}

bool ReferenceGate::Deliver() {
  webrtc::MutexLock lock(&mutex_);
  if (!closed_) {
    levels_[level_count_++ % kLevels] = --pending_;
    return true;
  }
  // The device that closed left this many reference blocks without a capture.
  // The new one takes them up before the reference resumes. With none left,
  // its first block has no partner.
  const int level = Level();
  // A device that stalled before it was closed leaves more reverse blocks than
  // AEC3 queues for capture. It has dropped some, so there is no count left to
  // restore: take the reference up again at once.
  if (pending_ - level > static_cast<int>(webrtc::kRenderTransferQueueSizeFrames)) {
    pending_ = level;
    closed_ = false;
    return true;
  }
  if (pending_ <= level) {
    closed_ = false;
    return false;
  }
  closed_ = --pending_ > level;
  return true;
}

void ReferenceGate::Close() {
  webrtc::MutexLock lock(&mutex_);
  closed_ = level_count_ > 0;
}

std::unique_ptr<webrtc::CustomProcessing> CreateOwnerPostProcessing(
    std::shared_ptr<OwnerProcessingSettings> settings) {
  return std::make_unique<OwnerPostProcessing>(std::move(settings));
}
}  // namespace livekit_ffi
