#pragma once

#include <algorithm>
#include <array>
#include <atomic>
#include <chrono>
#include <cstdint>
#include <cstring>
#include <mutex>

#include "api/audio/audio_mixer.h"

namespace livekit_ffi {

// The regular owner has one peer-connection factory. Its playout mixer pulls
// the application bus on exactly the same 10 ms clock as remote WebRTC voices.
class BrowserPlayoutSource final : public webrtc::AudioMixer::Source {
 public:
  static constexpr size_t kSamples = 480 * 2;
  void Push(const uint8_t* bytes) {
    std::lock_guard<std::mutex> lock(mutex_);
    const auto now = Clock::now();
    if (now - last_write_ > std::chrono::milliseconds(120)) count_ = 0;
    last_write_ = now;
    // Keep at most 100 ms. Independent device clocks can drift. Discard the
    // oldest 10 ms block at the high watermark and always render fresh audio.
    for (size_t block = 0; block < 2; ++block) {
      std::memcpy(queue_[write_].data(), bytes + block * kSamples * 2, kSamples * 2);
      write_ = (write_ + 1) % queue_.size();
      count_ = std::min(count_ + 1, queue_.size());
    }
  }

  void Clear() {
    std::lock_guard<std::mutex> lock(mutex_);
    count_ = 0;
    for (auto& block : queue_) block.fill(0);
  }
  void SetGain(double gain) { gain_.store(gain, std::memory_order_relaxed); }
  int Ssrc() const override { return -1; }
  int PreferredSampleRate() const override { return 48000; }
  AudioFrameInfo GetAudioFrameWithInfo(int rate, webrtc::AudioFrame* frame) override {
    std::lock_guard<std::mutex> lock(mutex_);
    auto now = Clock::now();
    if (now - last_write_ > std::chrono::milliseconds(120)) count_ = 0;
    if (rate != 48000 || !count_) {
      frame->UpdateFrame(0, nullptr, rate / 100, rate, webrtc::AudioFrame::kNormalSpeech,
                         webrtc::AudioFrame::kVadUnknown, 2);
      return AudioFrameInfo::kMuted;
    }
    const size_t read = (write_ + queue_.size() - count_) % queue_.size();
    --count_;
    frame->UpdateFrame(0, queue_[read].data(), 480, rate, webrtc::AudioFrame::kNormalSpeech,
                       webrtc::AudioFrame::kVadUnknown, 2);
    queue_[read].fill(0);
    const double gain = gain_.load(std::memory_order_relaxed);
    if (gain != 1.0) {
      for (auto& sample : frame->mutable_data(480, 2)) {
        sample = static_cast<int16_t>(std::clamp(sample * gain, -32768.0, 32767.0));
      }
    }
    return AudioFrameInfo::kNormal;
  }

 private:
  using Clock = std::chrono::steady_clock;
  std::mutex mutex_;
  std::array<std::array<int16_t, kSamples>, 10> queue_{};
  size_t write_ = 0;
  size_t count_ = 0;
  Clock::time_point last_write_{};
  std::atomic<double> gain_{1.0};
};
}  // namespace livekit_ffi
