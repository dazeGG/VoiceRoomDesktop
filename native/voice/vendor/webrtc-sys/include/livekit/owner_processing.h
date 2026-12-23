#pragma once

#include <array>
#include <atomic>
#include <cstdint>
#include <memory>

#include "api/audio/audio_processing.h"
#include "rtc_base/synchronization/mutex.h"
#include "rtc_base/thread_annotations.h"

struct DenoiseState;

namespace livekit_ffi {

struct OwnerProcessingSettings {
  std::atomic<float> gain{1};
  std::atomic<float> threshold{0};
  std::atomic<int> noise_mode{0};  // 0 WebRTC, 1 off, 2 RNNoise.
  bool software_dsp = false;  // Fixed before passing the ADM to WebRTC.
  std::shared_ptr<DenoiseState> denoiser;
  std::atomic<uint64_t> input_generation{0};
};

// Withholds the echo reference from APM while no microphone delivers. APM
// expects one capture block for every reverse block and aligns the two by that
// count, so a reference that runs on alone lets echo pass for seconds after the
// microphone reopens. The hand-over restores the count of the closed device to
// the block: one extra reference block has the same effect. A newly opened
// device can still land a block away, by where its blocks fall between two
// pulls; no count can tell. Nothing is captured, processed or sent in place of
// the microphone.
class ReferenceGate {
 public:
  // The playout thread, before it pulls 10 ms. False while the microphone is
  // closed: mix without giving APM the reference.
  bool Feed();
  // Before a delivered microphone block goes to APM. False when no reference
  // block waits for it: drop it.
  bool Deliver();
  // Call once the input device delivers nothing more. No effect until a
  // microphone has delivered: before that there is no alignment to keep.
  void Close();

 private:
  static constexpr size_t kLevels = 15;
  int Level() const RTC_EXCLUSIVE_LOCKS_REQUIRED(mutex_);

  webrtc::Mutex mutex_;
  bool closed_ RTC_GUARDED_BY(mutex_) = false;
  // Reverse blocks minus capture blocks, and what that was after recent
  // microphone blocks. Device threads jitter, so the median is the level.
  int pending_ RTC_GUARDED_BY(mutex_) = 0;
  std::array<int, kLevels> levels_ RTC_GUARDED_BY(mutex_) = {};
  size_t level_count_ RTC_GUARDED_BY(mutex_) = 0;
};

std::unique_ptr<webrtc::CustomProcessing> CreateOwnerPostProcessing(
    std::shared_ptr<OwnerProcessingSettings> settings);

}  // namespace livekit_ffi
