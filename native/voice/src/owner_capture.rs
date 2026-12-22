use crate::{
    device_worker::DeviceWorker,
    media_snapshot::OwnerMedia,
    protocol::{Frame, VERSION},
    Reply,
};
use livekit::{
    options::TrackPublishOptions,
    prelude::*,
    rtc_engine::lk_runtime::LkRuntime,
    webrtc::{
        audio_source::RtcAudioSource, peer_connection_factory::native::PeerConnectionFactoryExt,
    },
};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    sync::atomic::{AtomicUsize, Ordering},
    time::Duration,
};
use voiceroom_voice::media_publish::microphone_options;

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct MicIntent {
    pub enabled: bool,
    input_device: Option<String>,
}

// Polls in a row, one a second, that may fail to list microphones while the
// open one keeps delivering. The fifth closes it.
const INPUT_SCAN_FAILURES: u8 = 5;

// Closes already read from the parent and still waiting behind earlier commands.
static QUEUED_CLOSES: AtomicUsize = AtomicUsize::new(0);

// Only a close the command loop will serve may hold an open back: a rejected one
// would leave the microphone silent behind an open reported as successful.
fn closes_mic(frame: &Frame, epoch: &str) -> bool {
    frame.kind == "owner-mic"
        && frame.v == VERSION
        && frame.epoch == epoch
        && frame.id != 0
        && MicIntent::deserialize(&frame.payload).is_ok_and(|intent| !intent.enabled)
}

pub fn command_queued(frame: &Frame, epoch: &str) {
    if closes_mic(frame, epoch) {
        QUEUED_CLOSES.fetch_add(1, Ordering::SeqCst);
    }
}

pub fn command_dequeued(frame: &Frame, epoch: &str) {
    if closes_mic(frame, epoch) {
        QUEUED_CLOSES.fetch_sub(1, Ordering::SeqCst);
    }
}

extern "C" {
    fn voice_enable_owner_processing();
}

// Called before constructing a factory in the explicitly selected owner process.
pub fn enable_processing() {
    unsafe { voice_enable_owner_processing() }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct Processing {
    #[serde(default)]
    noise_mode: NoiseMode,
    gain: f32,
    gate_threshold: f32,
}

#[derive(Clone, Copy, PartialEq, Default, Deserialize)]
#[serde(rename_all = "lowercase")]
enum NoiseMode {
    #[default]
    Browser = 0,
    Off = 1,
    Rnnoise = 2,
}

impl Owner {
    pub fn configure(&mut self, settings: Processing) -> Reply {
        if !(0.0..=2.0).contains(&settings.gain) || !(0.0..=1.0).contains(&settings.gate_threshold)
        {
            return Err("bad-payload");
        }
        if self.track.is_some() && self.noise_mode != settings.noise_mode {
            return Err("processing-requires-rejoin");
        }
        self.noise_mode = settings.noise_mode;
        LkRuntime::instance().pc_factory().set_owner_processing(
            settings.gain,
            settings.gate_threshold,
            settings.noise_mode as i32,
        );
        Ok(json!({ "applied": true }))
    }
}

pub struct Owner {
    identity: String,
    room: String,
    noise_mode: NoiseMode,
    pub media: OwnerMedia,
    track: Option<LocalAudioTrack>,
    // Outer None means physically closed; inner None selects communications default.
    active_input: Option<Option<String>>,
    effective_input: Option<String>,
    failed_input_scans: u8,
}

fn compact_hex(value: &str) -> bool {
    value.len() == 32
        && value
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn peer_id(value: &str) -> bool {
    (8..=80).contains(&value.len())
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
}

pub fn input_healthy() -> bool {
    LkRuntime::instance().pc_factory().owner_input_healthy()
}

impl Owner {
    pub fn capturing(&self) -> bool {
        self.active_input.is_some()
    }

    pub fn snapshot(&mut self, room: &Room) -> Reply {
        self.media.capture(room, self.capturing())
    }

    fn mic_permitted(room: &Room) -> bool {
        room.local_participant().permission().is_some_and(|p| {
            p.can_publish
                && (p.can_publish_sources.is_empty()
                    || p.can_publish_sources()
                        .any(|source| TrackSource::from(source) == TrackSource::Microphone))
        })
    }

    pub fn from_join(payload: &mut Value) -> Result<Self, &'static str> {
        let fields = payload.as_object_mut().ok_or("bad-payload")?;
        let mut take = |key| {
            fields
                .remove(key)
                .and_then(|v| v.as_str().map(str::to_owned))
                .ok_or("bad-payload")
        };
        let identity = take("identity")?;
        let generation = take("generation")?;
        let room = take("room")?;
        if !identity
            .split_once("#owner.")
            .is_some_and(|(peer, lease)| peer_id(peer) && compact_hex(lease))
            || !compact_hex(&generation)
            || room.is_empty()
            || room.len() > 256
        {
            return Err("bad-payload");
        }
        Ok(Self::new(identity, generation, room))
    }

    pub(crate) fn new(identity: String, generation: String, room: String) -> Self {
        Self {
            identity,
            room,
            noise_mode: NoiseMode::Browser,
            media: OwnerMedia::new(generation),
            track: None,
            active_input: None,
            effective_input: None,
            failed_input_scans: 0,
        }
    }

    pub fn receipt(&self) -> Value {
        json!({ "identity": self.identity, "room": self.room, "captureInitialized": false })
    }

    pub fn readonly_bootstrap(room: &Room) -> bool {
        room.local_participant().permission().is_some_and(|p| {
            p.can_subscribe
                && !p.can_publish
                && !p.can_publish_data
                && p.can_publish_sources.is_empty()
        })
    }

    pub fn matches(&self, joined: &Room) -> bool {
        joined.local_participant().identity().as_str() == self.identity
            && joined.name() == self.room
    }

    pub async fn arm(&mut self, room: &Room) -> Reply {
        if room.connection_state() != ConnectionState::Connected {
            return Err("transport-unavailable");
        }
        if self.track.is_none() {
            // HTTP activation can arrive just before the RTC permission event.
            tokio::time::timeout(Duration::from_secs(2), async {
                while !Self::mic_permitted(room) {
                    tokio::time::sleep(Duration::from_millis(25)).await;
                }
            })
            .await
            .map_err(|_| "publish-failed")?;
            // The input ADM stays closed while the SFU authorizes this publication.
            let track = LocalAudioTrack::create_audio_track("microphone", RtcAudioSource::Device);
            track.mute();
            let options = microphone_options(
                room.e2ee_manager().encryption_type() == livekit::e2ee::EncryptionType::None
                    && TrackPublishOptions::default().red,
            );
            tokio::time::timeout(
                Duration::from_secs(5),
                room.local_participant()
                    .publish_track(LocalTrack::Audio(track.clone()), options),
            )
            .await
            .map_err(|_| "publish-timeout")?
            .map_err(|_| "publish-failed")?;
            self.track = Some(track);
        }
        Ok(json!({ "armed": true }))
    }

    pub fn silence(&mut self, device: &DeviceWorker) -> Result<(), &'static str> {
        if let Some(track) = &self.track {
            track.mute();
        }
        self.effective_input = None;
        self.failed_input_scans = 0;
        if self.active_input.take().is_some() {
            device.call(|_| {
                LkRuntime::instance()
                    .pc_factory()
                    .set_owner_input(false, "")
                    .then_some(())
                    .ok_or(crate::device_worker::PROBE_TIMEOUT)
            })?;
        }
        Ok(())
    }

    pub fn mic(&mut self, request: MicIntent, room: &Room, device: &DeviceWorker) -> Reply {
        if !request.enabled {
            self.silence(device)?;
            return Ok(json!({ "enabled": false }));
        }
        if request
            .input_device
            .as_ref()
            .is_some_and(|id| id.is_empty() || id.len() > 512 || id.chars().any(char::is_control))
        {
            return Err("bad-payload");
        }
        if room.connection_state() != ConnectionState::Connected {
            self.silence(device)?;
            return Err("transport-unavailable");
        }
        if self.track.is_none() {
            return Err("not-armed");
        }
        if !Self::mic_permitted(room) {
            self.silence(device)?;
            return Err("publish-failed");
        }
        if self.active_input.as_ref() != Some(&request.input_device) {
            self.silence(device)?;
            let requested = request.input_device.clone();
            self.effective_input = Some(device.call(move |_| {
                let id = crate::audio::input_endpoint(requested.as_deref())?;
                LkRuntime::instance()
                    .pc_factory()
                    .set_owner_input(true, &id)
                    .then_some(id)
                    .ok_or("input-unavailable")
            })?);
            self.active_input = Some(request.input_device);
        }
        // Device acquisition can block while the SFU revokes this seat.
        if room.connection_state() != ConnectionState::Connected || !Self::mic_permitted(room) {
            self.silence(device)?;
            return Err("transport-unavailable");
        }
        // The parent may have written a close while this open held the command
        // loop. Publishing until the loop reaches it would send audio captured
        // after the release, so stay closed; that close has its own reply.
        if QUEUED_CLOSES.load(Ordering::SeqCst) > 0 {
            self.silence(device)?;
        } else {
            self.track.as_ref().unwrap().unmute();
        }
        Ok(json!({ "enabled": true }))
    }

    pub fn poll_input(&mut self, device: &DeviceWorker) -> Result<(), &'static str> {
        let Some(requested) = self.active_input.clone() else {
            return Ok(());
        };
        let current = self.effective_input.clone();
        let checked = device.call(move |_| {
            let Ok(found) = crate::audio::find_input(requested.as_deref()) else {
                // Nothing is known about the device, so never reopen or move:
                // only a capture that still delivers may wait for the next poll.
                return input_healthy().then_some(None).ok_or("input-unavailable");
            };
            let id = found.ok_or("input-unavailable")?;
            if current.as_ref() == Some(&id) {
                input_healthy()
                    .then_some(Some(id))
                    .ok_or("input-unavailable")
            } else {
                // A communications-default change closes the previous microphone
                // before recording from the new endpoint on the same publication.
                LkRuntime::instance()
                    .pc_factory()
                    .set_owner_input(true, &id)
                    .then_some(Some(id))
                    .ok_or("input-unavailable")
            }
        });
        let checked = checked.and_then(|id| {
            if id.is_some() {
                self.failed_input_scans = 0;
                self.effective_input = id;
                return Ok(());
            }
            self.failed_input_scans += 1;
            (self.failed_input_scans < INPUT_SCAN_FAILURES)
                .then_some(())
                .ok_or("input-unavailable")
        });
        match checked {
            Ok(()) => Ok(()),
            Err(code) => {
                self.silence(device)?;
                Err(code)
            }
        }
    }

    pub fn retired_by(&self, event: Option<&RoomEvent>, room: &Room) -> bool {
        if let Some(RoomEvent::ParticipantPermissionChanged {
            participant: Participant::Local(_),
            permission,
        }) = event
        {
            let permits = permission.as_ref().is_some_and(|p| {
                p.can_publish
                    && (p.can_publish_sources.is_empty()
                        || p.can_publish_sources()
                            .any(|source| TrackSource::from(source) == TrackSource::Microphone))
            });
            if self.track.is_some() && (!permits || !Self::mic_permitted(room)) {
                return true;
            }
        }
        if let Some(RoomEvent::LocalTrackUnpublished { publication, .. }) = event {
            return publication.source() == TrackSource::Microphone;
        }
        matches!(
            event,
            None | Some(
                RoomEvent::Reconnecting
                    | RoomEvent::Disconnected { .. }
                    | RoomEvent::ConnectionStateChanged(
                        ConnectionState::Reconnecting | ConnectionState::Disconnected
                    )
            )
        )
    }
}

#[cfg(feature = "receive-test")]
pub async fn test_tx(room: &Room) -> Reply {
    use livekit::webrtc::stats::RtcStats;
    let stats = room.get_stats().await.map_err(|_| "stats-failed")?;
    let tx = stats
        .publisher_stats
        .iter()
        .find_map(|s| match s {
            RtcStats::OutboundRtp(v) if v.stream.kind == "audio" => Some(v),
            _ => None,
        })
        .ok_or("stats-failed")?;
    let formats: Vec<_> = stats
        .publisher_stats
        .iter()
        .filter_map(|s| match s {
            RtcStats::Codec(v) if v.codec.mime_type.eq_ignore_ascii_case("audio/opus") => {
                Some(v.codec.sdp_fmtp_line.as_str())
            }
            _ => None,
        })
        .collect();
    Ok(json!({ "packets": tx.sent.packets_sent, "bytes": tx.sent.bytes_sent, "formats": formats }))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_a_close_that_will_be_served_holds_an_open_back() {
        let close = |epoch: &str, id, payload| Frame {
            v: VERSION,
            epoch: epoch.into(),
            id,
            kind: "owner-mic".into(),
            payload,
        };
        let off = json!({"enabled":false,"inputDevice":null});
        assert!(closes_mic(&close("epoch", 1, off.clone()), "epoch"));
        assert!(!closes_mic(&close("stale", 1, off.clone()), "epoch"));
        assert!(!closes_mic(&close("epoch", 0, off), "epoch"));
        for payload in [
            json!({"enabled":true,"inputDevice":null}),
            json!({"enabled":false,"other":1}),
            json!({}),
        ] {
            assert!(!closes_mic(&close("epoch", 1, payload), "epoch"));
        }
    }

    #[test]
    fn owner_join_requires_distinct_generation_bound_identity() {
        let mut payload = json!({"identity":"ordinary1","generation":"0".repeat(32),"room":"main","url":"ws://host"});
        assert!(Owner::from_join(&mut payload).is_err());
        let mut payload = json!({"identity":format!("ordinary1#owner.{}", "a".repeat(32)),"generation":"b".repeat(32),"room":"main","url":"ws://host"});
        let owner = Owner::from_join(&mut payload).unwrap();
        assert_eq!(owner.receipt()["captureInitialized"], false);
        assert_eq!(payload, json!({"url":"ws://host"}));
    }
}
