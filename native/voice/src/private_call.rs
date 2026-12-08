// Private calls use independent, identity-scoped SDK key rings. No initial key is installed.
use crate::{owner_capture::Owner, Reply};
use livekit::{
    e2ee::{
        key_provider::{KeyDerivationAlgorithm, KeyProvider, KeyProviderOptions},
        E2eeOptions, EncryptionType,
    },
    prelude::*,
};
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::{HashMap, VecDeque};
use std::time::Duration;

const ATTRIBUTE: &str = "vr.e2ee";

// Dedicated Windows helper. The pinned SDK can replace a key slot but cannot remove it.
#[link(name = "bcrypt")]
extern "system" {
    fn BCryptGenRandom(
        algorithm: *mut std::ffi::c_void,
        bytes: *mut u8,
        len: u32,
        flags: u32,
    ) -> i32;
}

extern "C" {
    fn voice_enable_private_frames();
}

pub fn enable_private_frames() {
    unsafe { voice_enable_private_frames() }
}

fn hex(value: &str, len: usize) -> bool {
    value.len() == len
        && value
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn seat(value: &str) -> bool {
    value.strip_prefix("c-").is_some_and(|id| hex(id, 32))
}

fn call_id(value: &str) -> bool {
    let parts: Vec<_> = value.split('-').collect();
    parts.len() == 5 && parts.iter().zip([8, 4, 4, 4, 12]).all(|(p, n)| hex(p, n))
}

// Only forward the public fields in the v1 commitment protocol.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct State {
    v: u8,
    sid: String,
    red: bool,
    #[serde(default, deserialize_with = "crate::updated")]
    hs: Option<String>,
    #[serde(default, deserialize_with = "crate::updated")]
    to: Option<String>,
    #[serde(default, deserialize_with = "crate::updated")]
    index: Option<u8>,
    #[serde(default, deserialize_with = "crate::updated")]
    commit: Option<String>,
    #[serde(default, deserialize_with = "crate::updated")]
    reveal: Option<String>,
    #[serde(default, deserialize_with = "crate::updated")]
    hello: Option<String>,
}

impl State {
    fn parse(raw: &str) -> Option<Self> {
        if raw.len() > 1024 {
            return None;
        }
        let state: Self = serde_json::from_str(raw).ok()?;
        if state.v != 1 || !hex(&state.sid, 32) {
            return None;
        }
        match (
            &state.hs,
            &state.to,
            state.index,
            &state.commit,
            &state.reveal,
            &state.hello,
        ) {
            (None, None, None, None, None, None) => Some(state),
            (Some(hs), None, None, None, None, Some(hello)) if hex(hs, 32) && hex(hello, 64) => {
                Some(state)
            }
            (Some(hs), Some(to), Some(i), Some(commit), reveal, None)
                if i < 16
                    && hex(hs, 32)
                    && hex(to, 32)
                    && hex(commit, 64)
                    && reveal.as_ref().is_none_or(|v| hex(v, 64)) =>
            {
                Some(state)
            }
            _ => None,
        }
    }

    fn completes(&self, other: &Self, index: u8) -> bool {
        self.hs.is_some()
            && self.hs == other.hs
            && self.index == Some(index)
            && self.to.as_ref() == Some(&other.sid)
            && self.sid != other.sid
            && self.reveal.is_some()
            && other.hello.is_some()
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Attribute {
    state: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Install {
    index: u8,
    state: String,
}

pub struct Secret([u8; 32]);
impl Secret {
    pub fn read(input: &mut impl std::io::Read) -> Result<Self, &'static str> {
        let mut secret = Self([0; 32]);
        input.read_exact(&mut secret.0).map_err(|_| "bad-frame")?;
        Ok(secret)
    }
}

impl Drop for Secret {
    fn drop(&mut self) {
        crate::protocol::erase(&mut self.0);
    }
}

pub struct PrivateCall {
    call_id: String,
    generation: String,
    room_name: String,
    local: ParticipantIdentity,
    peer: ParticipantIdentity,
    provider: KeyProvider,
    own: Option<String>,
    local_echoes: VecDeque<String>,
    // Public transcript, never store the raw key in application state.
    peer_instance: Option<ParticipantSid>,
    accepted: Option<(String, u8)>,
    receive_generation: u64,
    pub output_requested: bool,
}

impl PrivateCall {
    pub fn from_join(payload: &mut Value) -> Result<(Self, Owner), &'static str> {
        let fields = payload.as_object_mut().ok_or("bad-payload")?;
        let mut take = |key| {
            fields
                .remove(key)
                .and_then(|v| v.as_str().map(str::to_owned))
                .ok_or("bad-payload")
        };
        let call_id_str = take("callId")?;
        let local = take("localPeer")?;
        let peer = take("peer")?;
        let generation = take("generation")?;
        let room = take("room")?;
        if !call_id(&call_id_str)
            || !hex(&generation, 32)
            || !seat(&local)
            || !seat(&peer)
            || local == peer
            || room.is_empty()
            || room.len() > 255
            || room.chars().any(char::is_control)
        {
            return Err("bad-payload");
        }
        let mut owner = Owner::new(local.clone(), generation.clone(), room.clone());
        owner.media.restrict_to_private_peer(peer.clone());
        let provider = KeyProvider::new(KeyProviderOptions {
            key_derivation_algorithm: KeyDerivationAlgorithm::HKDF,
            ratchet_window_size: 0,
            key_ring_size: 16,
            failure_tolerance: -1,
            ..Default::default()
        });
        Ok((
            Self {
                call_id: call_id_str,
                generation,
                room_name: room,
                local: local.into(),
                peer: peer.into(),
                provider,
                own: None,
                local_echoes: VecDeque::new(),
                peer_instance: None,
                accepted: None,
                receive_generation: 1,
                output_requested: false,
            },
            owner,
        ))
    }

    pub fn options(&self) -> E2eeOptions {
        E2eeOptions {
            encryption_type: EncryptionType::Gcm,
            key_provider: self.provider.clone(),
        }
    }

    pub fn bound(&self, room: &Room) -> bool {
        let attrs = room.local_participant().attributes();
        room.name() == self.room_name
            && room.local_participant().identity() == self.local
            && attrs.get("vr.private.call") == Some(&self.call_id)
            && attrs.get("vr.private.generation") == Some(&self.generation)
            && attrs.get("vr.private.peer").map(String::as_str) == Some(self.peer.as_str())
            && room.local_participant().permission().is_some_and(|p| {
                p.can_subscribe
                    && !p.can_publish_data
                    && p.can_update_metadata
                    && ((!p.can_publish && p.can_publish_sources.is_empty())
                        || (p.can_publish
                            && p.can_publish_sources.len() == 1
                            && p.can_publish_sources().next().is_some_and(|source| {
                                TrackSource::from(source) == TrackSource::Microphone
                            })))
            })
            && room.e2ee_manager().encryption_type() == EncryptionType::Gcm
    }

    pub fn bootstrap(&self, room: &Room) -> bool {
        // The pinned LiveKit SDK reads the SFU trailer only in Room::connect. Clear it
        // after that returns and before we allow a subscription or a capture clock.
        self.provider.set_sif_trailer(Vec::new());
        self.bound(room)
            && room
                .local_participant()
                .permission()
                .is_some_and(|p| !p.can_publish)
    }

    fn own_is_live(&self, room: &Room) -> bool {
        self.own.is_some()
            && self.own.as_ref() == room.local_participant().attributes().get(ATTRIBUTE)
    }

    fn remote(&self, room: &Room) -> Option<String> {
        room.remote_participants()
            .get(&self.peer)?
            .attributes()
            .remove(ATTRIBUTE)
    }

    fn report_state(&self, value: Option<String>) -> Value {
        let state = value.and_then(|raw| {
            if State::parse(&raw).is_some() {
                return Some(raw);
            }
            // Carry an unsupported-version signal, never arbitrary remote attributes.
            if raw.len() <= 1024
                && serde_json::from_str::<Value>(&raw)
                    .ok()
                    .and_then(|v| v["v"].as_u64())
                    .is_some_and(|v| v > 1)
            {
                Some(r#"{"v":2}"#.into())
            } else {
                None
            }
        });
        json!({"peer": self.peer.as_str(), "state": state})
    }

    pub fn snapshot(&self, room: &Room) -> Value {
        self.report_state(self.remote(room))
    }

    // Preserve the actual transition even if the SDK has already applied a newer update.
    // In particular, a removal followed by restoration must invalidate the old agreement.
    pub fn peer_event(&mut self, room: &Room, event: &RoomEvent) -> Option<(Value, bool)> {
        let raw = match event {
            RoomEvent::ParticipantDisconnected(p) if p.identity() == self.peer => None,
            RoomEvent::ParticipantConnected(p) if p.identity() == self.peer => {
                p.attributes().remove(ATTRIBUTE)
            }
            RoomEvent::ParticipantAttributesChanged {
                participant: Participant::Remote(p),
                changed_attributes,
            } if p.identity() == self.peer => Some(changed_attributes.get(ATTRIBUTE)?.clone()),
            RoomEvent::ParticipantAttributesChanged {
                participant: Participant::Local(_),
                changed_attributes,
            } => {
                let observed = changed_attributes.get(ATTRIBUTE)?;
                // Room state advances on the SDK thread before this event is dispatched.
                // Only consume the next exact write made by this private helper.
                if self.local_echoes.front() == Some(observed) {
                    self.local_echoes.pop_front();
                } else if self.accepted.is_some() && self.own.as_ref() != Some(observed) {
                    return Some((self.report_state(None), true));
                }
                return None;
            }
            _ => return None,
        };
        let changed = self
            .accepted
            .as_ref()
            .is_some_and(|(state, _)| Some(state) != raw.as_ref());
        Some((self.report_state(raw), changed || self.needs_suspend(room)))
    }

    pub async fn publish(&mut self, room: &Room, attr: Attribute) -> Reply {
        let state = State::parse(&attr.state).ok_or("bad-payload")?;
        // Never negotiate RED before qualifying its encrypted decoder.
        if state.red {
            return Err("bad-payload");
        }
        let expect_echo = room.local_participant().attributes().get(ATTRIBUTE) != Some(&attr.state);
        if expect_echo && self.local_echoes.len() >= 16 {
            return Err("private-agreement");
        }
        let values = HashMap::from([(ATTRIBUTE.to_owned(), attr.state.clone())]);
        tokio::time::timeout(
            Duration::from_secs(2),
            room.local_participant().set_attributes(values),
        )
        .await
        .map_err(|_| "private-agreement")?
        .map_err(|_| "private-agreement")?;
        // The signalling receipt and the participant attribute update can arrive separately.
        tokio::time::timeout(Duration::from_secs(2), async {
            while room.local_participant().attributes().get(ATTRIBUTE) != Some(&attr.state) {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .map_err(|_| "private-agreement")?;
        if self.own.as_ref() != Some(&attr.state) {
            self.accepted = None;
        }
        if expect_echo {
            self.local_echoes.push_back(attr.state.clone());
        }
        self.own = Some(attr.state);
        Ok(json!({}))
    }

    pub fn ready(&self, room: &Room) -> bool {
        self.bound(room)
            && self.own_is_live(room)
            && self.accepted.as_ref().is_some_and(|(remote, _)| {
                room.remote_participants().get(&self.peer).is_some_and(|p| {
                    Some(p.sid()).as_ref() == self.peer_instance.as_ref()
                        && p.attributes().get(ATTRIBUTE) == Some(remote)
                })
            })
    }

    pub fn needs_suspend(&self, room: &Room) -> bool {
        self.accepted.is_some() && !self.ready(room)
    }

    pub fn activated(&self, room: &Room) -> bool {
        self.ready(room)
            && room
                .local_participant()
                .permission()
                .is_some_and(|p| p.can_publish)
    }

    pub async fn wait_for_activation(&self, room: &Room) -> Result<(), &'static str> {
        tokio::time::timeout(Duration::from_secs(2), async {
            loop {
                if !self.ready(room) {
                    return Err("private-agreement");
                }
                if self.activated(room) {
                    return Ok(());
                }
                tokio::time::sleep(Duration::from_millis(25)).await;
            }
        })
        .await
        .map_err(|_| "private-agreement")?
    }
    pub fn suspend(&mut self, room: &Room) {
        self.receive_generation += 1;
        for ((peer, _), cryptor) in room.e2ee_manager().frame_cryptors() {
            if peer == self.peer {
                cryptor.configure_private_receiver(-1, self.receive_generation);
            }
        }
        if let Some((_, slot)) = self.accepted.take() {
            // Replace both old slots so late packets using an earlier index cannot decode
            // after a subsequent agreement re-enables subscriptions on the same connection.
            let mut retired = Secret([0; 32]);
            const USE_SYSTEM_PREFERRED_RNG: u32 = 2;
            let result = unsafe {
                BCryptGenRandom(
                    std::ptr::null_mut(),
                    retired.0.as_mut_ptr(),
                    32,
                    USE_SYSTEM_PREFERRED_RNG,
                )
            };
            if result != 0
                || !self
                    .provider
                    .set_key(&self.peer, i32::from(slot), retired.0.to_vec())
                || !self
                    .provider
                    .set_key(&self.local, i32::from(slot), retired.0.to_vec())
            {
                // This helper owns one private session. Exit retires even an in-flight SDK key.
                std::process::exit(1);
            }
        }
    }

    pub fn permits(
        &self,
        room: &Room,
        peer: &RemoteParticipant,
        publication: &RemoteTrackPublication,
    ) -> bool {
        peer.identity() == self.peer
            && publication.encryption_type() == EncryptionType::Gcm
            && self.activated(room)
    }

    pub fn authenticated_receiver(
        &self,
        room: &Room,
        peer: &RemoteParticipant,
        publication: &RemoteTrackPublication,
        selected: bool,
    ) -> bool {
        if peer.identity() != self.peer {
            return false;
        }
        let slot = self
            .accepted
            .as_ref()
            .filter(|_| selected && self.permits(room, peer, publication))
            .map_or(-1, |(_, slot)| i32::from(*slot));
        room.e2ee_manager()
            .frame_cryptors()
            .get(&(self.peer.clone(), publication.sid()))
            .is_some_and(|cryptor| {
                cryptor.enabled()
                    && cryptor.participant_id() == self.peer.as_str()
                    && cryptor.configure_private_receiver(slot, self.receive_generation)
            })
    }

    // Keep an existing ciphertext-only receiver attached across an agreement change.
    // The pinned SDK drops the local track immediately on unsubscribe, even if the SFU
    // coalesces a following resubscribe. Old keys are retired and physical playout closed.
    pub fn retains_receiver(
        &self,
        room: &Room,
        peer: &RemoteParticipant,
        publication: &RemoteTrackPublication,
    ) -> bool {
        self.accepted.is_none()
            && self.bound(room)
            && self.peer_instance.as_ref() == Some(&peer.sid())
            && peer.identity() == self.peer
            && publication.kind() == TrackKind::Audio
            && publication.source() == TrackSource::Microphone
            && publication.encryption_type() == EncryptionType::Gcm
            && publication.is_desired()
            && publication.is_subscribed()
            && room
                .e2ee_manager()
                .frame_cryptors()
                .get(&(self.peer.clone(), publication.sid()))
                .is_some_and(|cryptor| {
                    cryptor.enabled() && cryptor.participant_id() == self.peer.as_str()
                })
    }

    pub fn install(&mut self, room: &Room, input: Install, secret: Secret) -> Reply {
        let remote = State::parse(&input.state).ok_or("private-agreement")?;
        let own = self
            .own
            .as_deref()
            .and_then(State::parse)
            .ok_or("private-agreement")?;
        let participant = room
            .remote_participants()
            .remove(&self.peer)
            .ok_or("private-agreement")?;
        if !self.bound(room)
            || !self.own_is_live(room)
            || participant.attributes().get(ATTRIBUTE) != Some(&input.state)
            || !(own.completes(&remote, input.index) || remote.completes(&own, input.index))
        {
            return Err("private-agreement");
        }
        let index = i32::from(input.index);
        if !self.provider.set_key(&self.peer, index, secret.0.to_vec())
            || !self.provider.set_key(
                &room.local_participant().identity(),
                index,
                secret.0.to_vec(),
            )
        {
            return Err("private-agreement");
        }
        self.peer_instance = Some(participant.sid());
        self.accepted = Some((input.state, input.index));
        if !self.ready(room) {
            self.suspend(room);
            return Err("private-agreement");
        }
        Ok(json!({}))
    }

    pub fn select_sender(&self, room: &Room) -> Result<(), &'static str> {
        let (_, index) = self
            .accepted
            .as_ref()
            .filter(|_| self.ready(room))
            .ok_or("private-agreement")?;
        let local = room.local_participant();
        let cryptors = room.e2ee_manager().frame_cryptors();
        let publications = local.track_publications();
        if publications.is_empty() {
            return Err("not-armed");
        }
        for (sid, publication) in publications {
            let cryptor = cryptors
                .get(&(local.identity(), sid))
                .ok_or("private-agreement")?;
            if !cryptor.enabled()
                || cryptor.participant_id() != self.local.as_str()
                || publication.encryption_type() != EncryptionType::Gcm
            {
                return Err("private-agreement");
            }
            cryptor.set_key_index(i32::from(*index));
            if cryptor.key_index() != i32::from(*index) {
                return Err("private-agreement");
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(feature = "receive-test")]
    fn with_fixture_provider(check: impl FnOnce(&webrtc_sys::frame_cryptor::ffi::KeyProvider)) {
        use webrtc_sys::frame_cryptor::ffi;
        let provider = ffi::new_key_provider(ffi::KeyProviderOptions {
            shared_key: false,
            ratchet_window_size: 0,
            ratchet_salt: b"LKFrameEncryptionKey".to_vec(),
            failure_tolerance: -1,
            key_ring_size: 16,
            key_derivation_algorithm: ffi::KeyDerivationAlgorithm::HKDF,
        });
        check(provider.as_ref().unwrap());
    }

    #[cfg(feature = "receive-test")]
    #[test]
    fn clearing_server_sif_disables_the_pinned_frame_cryptor_exception() {
        with_fixture_provider(|provider| {
            provider.set_sif_trailer(b"fixture-server-trailer".to_vec());
            assert!(!provider.test_sif_disabled());
            provider.set_sif_trailer(Vec::new());
            assert!(provider.test_sif_disabled());
        });
    }

    #[cfg(feature = "receive-test")]
    #[test]
    fn retiring_a_private_slot_waits_for_an_inflight_decoder_delivery() {
        extern "C" {
            fn voice_test_private_delivery_cutoff() -> bool;
        }
        assert!(unsafe { voice_test_private_delivery_cutoff() });
    }

    #[cfg(feature = "receive-test")]
    #[test]
    fn private_process_cannot_reenable_sif() {
        const CHILD: &str = "VR_VOICE_PRIVATE_SIF_UNIT";
        if std::env::var_os(CHILD).is_some() {
            // The product flag is intentionally process-wide; isolate the other SDK tests.
            enable_private_frames();
            with_fixture_provider(|provider| {
                provider.set_sif_trailer(b"fixture-server-trailer".to_vec());
                assert!(provider.test_sif_disabled());
                provider.set_sif_trailer(Vec::new());
                provider.set_sif_trailer(b"later-server-trailer".to_vec());
                assert!(provider.test_sif_disabled());
            });
        } else {
            let run = std::process::Command::new(std::env::current_exe().unwrap())
                .args([
                    "--exact",
                    "private_call::tests::private_process_cannot_reenable_sif",
                ])
                .env(CHILD, "1")
                .output()
                .unwrap();
            assert!(
                run.status.success(),
                "private SIF check failed: {}",
                String::from_utf8_lossy(&run.stdout)
            );
        }
    }

    #[test]
    fn only_a_matching_revealed_transcript_can_name_a_key_slot() {
        let hs = "a".repeat(32);
        let b = "b".repeat(32);
        let raw = json!({"v":1,"sid":b,"red":true,"hs":hs,"hello":"0".repeat(64)}).to_string();
        let hello = State::parse(&raw).unwrap();
        let mut reveal = json!({"v":1,"sid":"c".repeat(32),"red":false,"hs":hs,"to":b,"commit":"1".repeat(64),"index":3});
        assert!(!State::parse(&reveal.to_string())
            .unwrap()
            .completes(&hello, 3));
        reveal["reveal"] = "2".repeat(64).into();
        assert!(State::parse(&reveal.to_string())
            .unwrap()
            .completes(&hello, 3));
        assert!(!State::parse(&reveal.to_string())
            .unwrap()
            .completes(&hello, 4));
        reveal["to"] = "0".repeat(32).into();
        assert!(!State::parse(&reveal.to_string())
            .unwrap()
            .completes(&hello, 3));
        reveal["unexpected"] = "hidden".into();
        assert!(State::parse(&reveal.to_string()).is_none());
    }
}
