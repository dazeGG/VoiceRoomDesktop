#pragma once

#include <atomic>
#include <cstdint>
#include <memory>

#include "api/audio/audio_processing.h"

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

std::unique_ptr<webrtc::CustomProcessing> CreateOwnerPostProcessing(
    std::shared_ptr<OwnerProcessingSettings> settings);

}  // namespace livekit_ffi
