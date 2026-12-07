/*
 * Copyright 2025 LiveKit, Inc.
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

#include "livekit/frame_cryptor.h"

#include <algorithm>
#include <atomic>
#include <chrono>
#include <condition_variable>
#include <cstdlib>
#include <deque>
#include <mutex>
#if defined(VOICEROOM_RECEIVE_TEST)
#include <cstdio>
#include <thread>
#endif
#include <memory>

#include "absl/types/optional.h"
#include "api/make_ref_counted.h"
#include "livekit/peer_connection.h"
#include "livekit/peer_connection_factory.h"
#include "livekit/packet_trailer.h"
#include "livekit/webrtc.h"
#include "rtc_base/thread.h"
#include "webrtc-sys/src/frame_cryptor.rs.h"

namespace livekit_ffi {

namespace {
std::atomic_bool private_voice{false};
}

extern "C" void voice_enable_private_frames() { private_voice.store(true); }
bool private_voice_process() { return private_voice.load(); }

// Wrap only the dedicated private audio receiver. A new transcript invalidates all
// in-flight decrypt callbacks. A bounded queue also bounds memory on authentication failure.
struct PrivateReceiveState {
  std::mutex mutex;
  std::condition_variable drained;
  uint64_t generation = 0;
  int32_t slot = -1;
  bool authenticated = false;
  size_t delivering = 0;
  std::deque<uintptr_t> pending;
};

class PrivateDecryptedSink : public webrtc::TransformedFrameCallback {
 public:
  PrivateDecryptedSink(std::shared_ptr<PrivateReceiveState> state,
                       webrtc::scoped_refptr<webrtc::TransformedFrameCallback> sink)
      : state_(std::move(state)), sink_(std::move(sink)) {}
  void OnTransformedFrame(std::unique_ptr<webrtc::TransformableFrameInterface> frame) override {
    {
      std::lock_guard lock(state_->mutex);
      auto& pending = state_->pending;
      auto found = std::find(pending.begin(), pending.end(), reinterpret_cast<uintptr_t>(frame.get()));
      if (found == pending.end() || state_->slot < 0 || frame->GetData().empty()) return;
      pending.erase(found);
#if defined(VOICEROOM_RECEIVE_TEST)
      if (!state_->authenticated && std::getenv("VR_VOICE_TEST_ENDPOINTS"))
        std::fputs("voice-test private authenticated\n", stderr);
#endif
      state_->authenticated = true;
      ++state_->delivering;
    }
    sink_->OnTransformedFrame(std::move(frame));
    {
      std::lock_guard lock(state_->mutex);
      if (--state_->delivering == 0) state_->drained.notify_all();
    }
  }
 private:
  std::shared_ptr<PrivateReceiveState> state_;
  webrtc::scoped_refptr<webrtc::TransformedFrameCallback> sink_;
};

class PrivateAudioReceiver : public webrtc::FrameTransformerInterface {
 public:
  explicit PrivateAudioReceiver(webrtc::scoped_refptr<webrtc::FrameTransformerInterface> gcm)
      : gcm_(std::move(gcm)) {}
  std::weak_ptr<PrivateReceiveState> state() const { return state_; }
  bool Configure(int32_t slot, uint64_t generation, bool terminal = false) {
    std::lock_guard configure_lock(configure_mutex_);
    if (retired_) return false;
    retired_ = terminal;
    std::unique_lock lock(state_->mutex);
    if (slot != state_->slot || generation != state_->generation) {
      state_->slot = -1;
      state_->generation = generation;
      state_->authenticated = false;
      state_->pending.clear();
#if defined(VOICEROOM_RECEIVE_TEST)
      state_->drained.notify_all();
#endif
      // No previous-generation callback may still enter the decoder after this receipt.
      // A stalled decoder is retired along with its dedicated private helper.
      if (!state_->drained.wait_for(lock, std::chrono::milliseconds(150),
                                    [&] { return state_->delivering == 0; })) {
        std::_Exit(1);
      }
      state_->slot = slot;
    }
    return state_->authenticated;
  }
  void Transform(std::unique_ptr<webrtc::TransformableFrameInterface> frame) override {
    {
      std::lock_guard lock(state_->mutex);
      const auto bytes = frame->GetData();
      // Opus header, GCM tag, 96-bit IV, IV length and key slot.
      if (state_->slot < 0 || bytes.size() < 31 || bytes[bytes.size() - 2] != 12 ||
          bytes.back() != state_->slot) {
        state_->authenticated = false;
        return;
      }
      if (state_->pending.size() >= 128) state_->pending.pop_front();
      state_->pending.push_back(reinterpret_cast<uintptr_t>(frame.get()));
    }
    gcm_->Transform(std::move(frame));
  }
  void RegisterTransformedFrameCallback(webrtc::scoped_refptr<webrtc::TransformedFrameCallback> sink) override {
    gcm_->RegisterTransformedFrameCallback(webrtc::make_ref_counted<PrivateDecryptedSink>(state_, std::move(sink)));
  }
  void RegisterTransformedFrameSinkCallback(webrtc::scoped_refptr<webrtc::TransformedFrameCallback> sink, uint32_t ssrc) override {
    gcm_->RegisterTransformedFrameSinkCallback(webrtc::make_ref_counted<PrivateDecryptedSink>(state_, std::move(sink)), ssrc);
  }
  void UnregisterTransformedFrameCallback() override { gcm_->UnregisterTransformedFrameCallback(); }
  void UnregisterTransformedFrameSinkCallback(uint32_t ssrc) override { gcm_->UnregisterTransformedFrameSinkCallback(ssrc); }
 private:
  std::mutex configure_mutex_;
  bool retired_ = false;
  std::shared_ptr<PrivateReceiveState> state_ = std::make_shared<PrivateReceiveState>();
  webrtc::scoped_refptr<webrtc::FrameTransformerInterface> gcm_;
};

#if defined(VOICEROOM_RECEIVE_TEST)
extern "C" bool voice_test_private_delivery_cutoff() {
  auto receiver = webrtc::make_ref_counted<PrivateAudioReceiver>(nullptr);
  receiver->Configure(0, 1);
  auto state = receiver->state().lock();
  std::unique_lock lock(state->mutex);
  ++state->delivering;
  std::atomic_bool returned{false};
  std::thread retire([&] {
    receiver->Configure(-1, 2);
    returned.store(true);
  });
  // Wait until the old slot is closed while a delivery remains inside the decoder.
  const bool closed = state->drained.wait_for(lock, std::chrono::seconds(2),
      [&] { return state->slot == -1 && state->generation == 2; });
  const bool waiting = !returned.load();
  --state->delivering;
  state->drained.notify_all();
  lock.unlock();
  retire.join();
  return closed && waiting && returned.load();
}
#endif

class ChainedFrameTransformer : public webrtc::FrameTransformerInterface,
                                public webrtc::TransformedFrameCallback {
 public:
  ChainedFrameTransformer(
      webrtc::scoped_refptr<webrtc::FrameTransformerInterface> first,
      webrtc::scoped_refptr<webrtc::FrameTransformerInterface> second)
      : first_(std::move(first)), second_(std::move(second)) {}

  void Transform(
      std::unique_ptr<webrtc::TransformableFrameInterface> frame) override {
    first_->Transform(std::move(frame));
  }

  void RegisterTransformedFrameCallback(
      webrtc::scoped_refptr<webrtc::TransformedFrameCallback> callback) override {
    second_->RegisterTransformedFrameCallback(callback);
    first_->RegisterTransformedFrameCallback(
        webrtc::scoped_refptr<webrtc::TransformedFrameCallback>(this));
  }

  void RegisterTransformedFrameSinkCallback(
      webrtc::scoped_refptr<webrtc::TransformedFrameCallback> callback,
      uint32_t ssrc) override {
    second_->RegisterTransformedFrameSinkCallback(callback, ssrc);
    first_->RegisterTransformedFrameSinkCallback(
        webrtc::scoped_refptr<webrtc::TransformedFrameCallback>(this), ssrc);
  }

  void UnregisterTransformedFrameCallback() override {
    first_->UnregisterTransformedFrameCallback();
    second_->UnregisterTransformedFrameCallback();
  }

  void UnregisterTransformedFrameSinkCallback(uint32_t ssrc) override {
    first_->UnregisterTransformedFrameSinkCallback(ssrc);
    second_->UnregisterTransformedFrameSinkCallback(ssrc);
  }

  void OnTransformedFrame(
      std::unique_ptr<webrtc::TransformableFrameInterface> frame) override {
    second_->Transform(std::move(frame));
  }

 private:
  webrtc::scoped_refptr<webrtc::FrameTransformerInterface> first_;
  webrtc::scoped_refptr<webrtc::FrameTransformerInterface> second_;
};

webrtc::FrameCryptorTransformer::Algorithm AlgorithmToFrameCryptorAlgorithm(
    Algorithm algorithm) {
  switch (algorithm) {
    case Algorithm::AesGcm:
      return webrtc::FrameCryptorTransformer::Algorithm::kAesGcm;
    case Algorithm::AesCbc:
      return webrtc::FrameCryptorTransformer::Algorithm::kAesCbc;
    default:
      return webrtc::FrameCryptorTransformer::Algorithm::kAesGcm;
  }
}

webrtc::KeyDerivationAlgorithm
KeyDerivationAlgorithmToFrameCryptorKeyDerivationAlgorithm(
    KeyDerivationAlgorithm algorithm) {
  switch (algorithm) {
    case KeyDerivationAlgorithm::PBKDF2:
      return webrtc::KeyDerivationAlgorithm::kPBKDF2;
    case KeyDerivationAlgorithm::HKDF:
      return webrtc::KeyDerivationAlgorithm::kHKDF;
    default:
      return webrtc::KeyDerivationAlgorithm::kPBKDF2;
  }
}

KeyProvider::KeyProvider(KeyProviderOptions options) {
  webrtc::KeyProviderOptions rtc_options;
  rtc_options.shared_key = options.shared_key;

  std::vector<uint8_t> ratchet_salt;
  std::copy(options.ratchet_salt.begin(), options.ratchet_salt.end(),
            std::back_inserter(ratchet_salt));

  rtc_options.ratchet_salt = ratchet_salt;
  rtc_options.ratchet_window_size = options.ratchet_window_size;
  rtc_options.failure_tolerance = options.failure_tolerance;
  key_ring_size_ = std::clamp(options.key_ring_size, 1, 255);
  rtc_options.key_ring_size = key_ring_size_;
  rtc_options.key_derivation_algorithm =
      KeyDerivationAlgorithmToFrameCryptorKeyDerivationAlgorithm(
          options.key_derivation_algorithm);
  impl_ =
      new webrtc::RefCountedObject<webrtc::DefaultKeyProviderImpl>(rtc_options);
}

FrameCryptor::FrameCryptor(
    std::shared_ptr<RtcRuntime> rtc_runtime,
    const std::string participant_id,
    webrtc::FrameCryptorTransformer::Algorithm algorithm,
    webrtc::scoped_refptr<webrtc::KeyProvider> key_provider,
    webrtc::scoped_refptr<webrtc::RtpSenderInterface> sender)
    : rtc_runtime_(rtc_runtime),
      participant_id_(participant_id),
      key_provider_(key_provider),
      sender_(sender) {
  auto mediaType =
      sender->track()->kind() == "audio"
          ? webrtc::FrameCryptorTransformer::MediaType::kAudioFrame
          : webrtc::FrameCryptorTransformer::MediaType::kVideoFrame;
  e2ee_transformer_ = webrtc::scoped_refptr<webrtc::FrameCryptorTransformer>(
      new webrtc::FrameCryptorTransformer(rtc_runtime->signaling_thread(),
                                          participant_id, mediaType, algorithm,
                                          key_provider_));
  e2ee_transformer_->SetEnabled(private_voice_process());
  sender->SetEncoderToPacketizerFrameTransformer(e2ee_transformer_);
}

FrameCryptor::FrameCryptor(
    std::shared_ptr<RtcRuntime> rtc_runtime,
    const std::string participant_id,
    webrtc::FrameCryptorTransformer::Algorithm algorithm,
    webrtc::scoped_refptr<webrtc::KeyProvider> key_provider,
    webrtc::scoped_refptr<webrtc::RtpReceiverInterface> receiver)
    : rtc_runtime_(rtc_runtime),
      participant_id_(participant_id),
      key_provider_(key_provider),
      receiver_(receiver) {
  auto mediaType =
      receiver->track()->kind() == "audio"
          ? webrtc::FrameCryptorTransformer::MediaType::kAudioFrame
          : webrtc::FrameCryptorTransformer::MediaType::kVideoFrame;
  e2ee_transformer_ = webrtc::scoped_refptr<webrtc::FrameCryptorTransformer>(
      new webrtc::FrameCryptorTransformer(rtc_runtime->signaling_thread(),
                                          participant_id, mediaType, algorithm,
                                          key_provider_));
  e2ee_transformer_->SetEnabled(private_voice_process());
  if (private_voice_process() && mediaType == webrtc::FrameCryptorTransformer::MediaType::kAudioFrame) {
    private_receiver_ = webrtc::make_ref_counted<PrivateAudioReceiver>(e2ee_transformer_);
    receiver->SetDepacketizerToDecoderFrameTransformer(private_receiver_);
  } else {
    receiver->SetDepacketizerToDecoderFrameTransformer(e2ee_transformer_);
  }
}

FrameCryptor::~FrameCryptor() {
  // LiveKit can erase this cryptor from its map before the room event reaches Rust.
  // The receiver may still hold its transformer; retire it before releasing ownership.
  if (private_receiver_) private_receiver_->Configure(-1, 0, true);
  if (observer_) {
    unregister_observer();
  }
}

void FrameCryptor::register_observer(
    rust::Box<RtcFrameCryptorObserverWrapper> observer) const {
  webrtc::MutexLock lock(&mutex_);
  observer_ = webrtc::make_ref_counted<NativeFrameCryptorObserver>(
      std::move(observer), private_receiver_ ? private_receiver_->state() : std::weak_ptr<PrivateReceiveState>{});
  e2ee_transformer_->RegisterFrameCryptorTransformerObserver(observer_);
}

void FrameCryptor::unregister_observer() const {
  webrtc::MutexLock lock(&mutex_);
  observer_ = nullptr;
  e2ee_transformer_->UnRegisterFrameCryptorTransformerObserver();
}

void FrameCryptor::set_packet_trailer_handler(
    std::shared_ptr<PacketTrailerHandler> handler) const {
  if (!handler) {
    return;
  }

  auto timestamp_transformer = handler->transformer();
  if (!timestamp_transformer) {
    return;
  }

  webrtc::scoped_refptr<webrtc::FrameTransformerInterface> first;
  webrtc::scoped_refptr<webrtc::FrameTransformerInterface> second;
  if (sender_) {
    first = e2ee_transformer_;
    second = timestamp_transformer;
  } else if (receiver_) {
    first = timestamp_transformer;
    second = e2ee_transformer_;
  } else {
    return;
  }

  chained_transformer_ =
      webrtc::make_ref_counted<ChainedFrameTransformer>(first, second);

  if (sender_) {
    sender_->SetEncoderToPacketizerFrameTransformer(chained_transformer_);
  }
  if (receiver_) {
    receiver_->SetDepacketizerToDecoderFrameTransformer(chained_transformer_);
  }
}

NativeFrameCryptorObserver::NativeFrameCryptorObserver(
    rust::Box<RtcFrameCryptorObserverWrapper> observer,
    std::weak_ptr<PrivateReceiveState> receive_state)
    : observer_(std::move(observer)), receive_state_(std::move(receive_state)) {}

NativeFrameCryptorObserver::~NativeFrameCryptorObserver() {}

void NativeFrameCryptorObserver::OnFrameCryptionStateChanged(
    const std::string participant_id,
    webrtc::FrameCryptionState state) {
  if (state != webrtc::FrameCryptionState::kOk) {
    if (auto receive = receive_state_.lock()) {
      std::lock_guard lock(receive->mutex);
      receive->authenticated = false;
    }
  }
  observer_->on_frame_cryption_state_change(
      participant_id, static_cast<FrameCryptionState>(state));
}

void FrameCryptor::set_enabled(bool enabled) const {
  // The SDK's disabled transform forwards clear frames. This process only carries encrypted audio.
  if (private_receiver_ && !enabled) private_receiver_->Configure(-1, 0, true);
  webrtc::MutexLock lock(&mutex_);
  e2ee_transformer_->SetEnabled(enabled || private_voice_process());
}

bool FrameCryptor::configure_private_receiver(int32_t slot, uint64_t generation) const {
  return private_receiver_ && private_receiver_->Configure(slot, generation);
}

bool FrameCryptor::enabled() const {
  webrtc::MutexLock lock(&mutex_);
  return e2ee_transformer_->enabled();
}

void FrameCryptor::set_key_index(int32_t index) const {
  webrtc::MutexLock lock(&mutex_);
  e2ee_transformer_->SetKeyIndex(index);
}

int32_t FrameCryptor::key_index() const {
  webrtc::MutexLock lock(&mutex_);
  return e2ee_transformer_->key_index();
}

DataPacketCryptor::DataPacketCryptor(
    webrtc::FrameCryptorTransformer::Algorithm algorithm,
    webrtc::scoped_refptr<webrtc::KeyProvider> key_provider)
    : data_packet_cryptor_(
          webrtc::make_ref_counted<webrtc::DataPacketCryptor>(algorithm,
                                                              key_provider)) {}

EncryptedPacket DataPacketCryptor::encrypt_data_packet(
    const ::rust::String participant_id,
    uint32_t key_index,
    rust::Vec<::std::uint8_t> data) const {
  std::vector<uint8_t> data_vec;
  std::copy(data.begin(), data.end(), std::back_inserter(data_vec));

  auto result = data_packet_cryptor_->Encrypt(
      std::string(participant_id.data(), participant_id.size()), key_index,
      data_vec);

  if (!result.ok()) {
    throw BridgeException(std::string("Failed to encrypt data packet: ") +
                             result.error().message());
  }

  auto& packet = result.value();

  EncryptedPacket encrypted_packet;
  encrypted_packet.data = rust::Vec<uint8_t>();
  std::copy(packet->data.begin(), packet->data.end(),
            std::back_inserter(encrypted_packet.data));

  encrypted_packet.iv = rust::Vec<uint8_t>();
  std::copy(packet->iv.begin(), packet->iv.end(),
            std::back_inserter(encrypted_packet.iv));

  encrypted_packet.key_index = packet->key_index;

  return encrypted_packet;
}

rust::Vec<::std::uint8_t> DataPacketCryptor::decrypt_data_packet(
    const ::rust::String participant_id,
    const EncryptedPacket& encrypted_packet) const {
  std::vector<uint8_t> data_vec;
  std::copy(encrypted_packet.data.begin(), encrypted_packet.data.end(),
            std::back_inserter(data_vec));

  std::vector<uint8_t> iv_vec;
  std::copy(encrypted_packet.iv.begin(), encrypted_packet.iv.end(),
            std::back_inserter(iv_vec));

  auto native_encrypted_packet =
      webrtc::make_ref_counted<webrtc::EncryptedPacket>(
          std::move(data_vec), std::move(iv_vec), encrypted_packet.key_index);

  auto result = data_packet_cryptor_->Decrypt(
      std::string(participant_id.data(), participant_id.size()),
      native_encrypted_packet);

  if (!result.ok()) {
    throw BridgeException(std::string("Failed to decrypt data packet: ") +
                             result.error().message());
  }

  rust::Vec<uint8_t> decrypted_data;
  auto& decrypted = result.value();
  std::copy(decrypted.begin(), decrypted.end(),
            std::back_inserter(decrypted_data));
  return decrypted_data;
}

std::shared_ptr<KeyProvider> new_key_provider(KeyProviderOptions options) {
  return std::make_shared<KeyProvider>(options);
}

std::shared_ptr<FrameCryptor> new_frame_cryptor_for_rtp_sender(
    std::shared_ptr<PeerConnectionFactory> peer_factory,
    const ::rust::String participant_id,
    Algorithm algorithm,
    std::shared_ptr<KeyProvider> key_provider,
    std::shared_ptr<RtpSender> sender) {
  return std::make_shared<FrameCryptor>(
      peer_factory->rtc_runtime(),
      std::string(participant_id.data(), participant_id.size()),
      AlgorithmToFrameCryptorAlgorithm(algorithm),
      key_provider->rtc_key_provider(), sender->rtc_sender());
}

std::shared_ptr<FrameCryptor> new_frame_cryptor_for_rtp_receiver(
    std::shared_ptr<PeerConnectionFactory> peer_factory,
    const ::rust::String participant_id,
    Algorithm algorithm,
    std::shared_ptr<KeyProvider> key_provider,
    std::shared_ptr<RtpReceiver> receiver) {
  return std::make_shared<FrameCryptor>(
      peer_factory->rtc_runtime(),
      std::string(participant_id.data(), participant_id.size()),
      AlgorithmToFrameCryptorAlgorithm(algorithm),
      key_provider->rtc_key_provider(), receiver->rtc_receiver());
}

std::shared_ptr<DataPacketCryptor> new_data_packet_cryptor(
    Algorithm algorithm,
    std::shared_ptr<KeyProvider> key_provider) {
  return std::make_shared<DataPacketCryptor>(
      AlgorithmToFrameCryptorAlgorithm(algorithm),
      key_provider->rtc_key_provider());
}

}  // namespace livekit_ffi
