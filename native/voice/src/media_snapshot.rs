use livekit::prelude::*;
use serde::Serialize;
use serde_json::{json, Value};

pub struct OwnerMedia {
    generation: String,
    sequence: u64,
    private_peer: Option<String>,
}

#[derive(Serialize)]
struct MediaTrack {
    sid: String,
    kind: &'static str,
    source: &'static str,
    muted: bool,
    available: bool,
    subscribed: bool,
}

#[derive(Serialize)]
struct MediaPeer {
    identity: String,
    speaking: bool,
    tracks: Vec<MediaTrack>,
}

fn visible_identity(identity: &str) -> bool {
    let peer = if let Some((peer, lease)) = identity.split_once("#owner.") {
        if lease.len() != 32
            || !lease
                .bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
        {
            return false;
        }
        peer
    } else {
        identity
    };
    (8..=80).contains(&peer.len())
        && peer
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
}

impl OwnerMedia {
    pub fn new(generation: String) -> Self {
        Self {
            generation,
            sequence: 0,
            private_peer: None,
        }
    }

    pub fn restrict_to_private_peer(&mut self, peer: String) {
        self.private_peer = Some(peer);
    }

    pub fn capture(&mut self, room: &Room, capturing: bool) -> Result<Value, &'static str> {
        let mut peers = Vec::new();
        let mut track_count = 0;
        for participant in room.remote_participants().into_values() {
            let identity = participant.identity().to_string();
            if !visible_identity(&identity)
                || self
                    .private_peer
                    .as_ref()
                    .is_some_and(|peer| peer != &identity)
            {
                continue;
            }
            if peers.len() == 128 {
                return Err("media-capacity");
            }
            let mut tracks = Vec::new();
            for publication in participant.track_publications().into_values() {
                if self.private_peer.is_some()
                    && publication.encryption_type() != livekit::e2ee::EncryptionType::Gcm
                {
                    continue;
                }
                let sid = publication.sid().to_string();
                if !super::valid_sid(&sid) {
                    continue;
                }
                track_count += 1;
                if track_count > 256 {
                    return Err("media-capacity");
                }
                tracks.push(MediaTrack {
                    sid,
                    kind: match publication.kind() {
                        TrackKind::Video => "video",
                        TrackKind::Audio => "audio",
                    },
                    source: match publication.source() {
                        TrackSource::Camera => "camera",
                        TrackSource::Microphone => "microphone",
                        TrackSource::Screenshare => "screen_share",
                        TrackSource::ScreenshareAudio => "screen_share_audio",
                        TrackSource::Unknown => "unknown",
                    },
                    muted: publication.is_muted(),
                    available: publication.is_allowed(),
                    subscribed: publication.is_subscribed(),
                });
            }
            tracks.sort_unstable_by(|a, b| a.sid.cmp(&b.sid));
            peers.push(MediaPeer {
                identity,
                speaking: participant.is_speaking(),
                tracks,
            });
        }
        peers.sort_unstable_by(|a, b| a.identity.cmp(&b.identity));
        self.sequence += 1;
        let local = room.local_participant();
        let meter = if capturing { local.audio_level() } else { 0.0 };
        let level = if meter.is_finite() {
            meter.clamp(0.0, 1.0)
        } else {
            0.0
        };
        let snapshot = json!({
            "generation": self.generation, "sequence": self.sequence, "peers": peers,
            "localSpeaking": capturing && local.is_speaking(), "localLevel": level
        });
        // Leave room for the IPC frame header, including the reply's command field.
        if serde_json::to_vec(&snapshot)
            .map_err(|_| "media-capacity")?
            .len()
            > 60 * 1024
        {
            return Err("media-capacity");
        }
        Ok(snapshot)
    }

    pub fn changed(event: &RoomEvent) -> bool {
        matches!(
            event,
            RoomEvent::ParticipantConnected(_)
                | RoomEvent::ParticipantDisconnected(_)
                | RoomEvent::TrackPublished { .. }
                | RoomEvent::TrackUnpublished { .. }
                | RoomEvent::TrackSubscribed { .. }
                | RoomEvent::TrackUnsubscribed { .. }
                | RoomEvent::TrackSubscriptionFailed { .. }
                | RoomEvent::TrackMuted { .. }
                | RoomEvent::TrackUnmuted { .. }
                | RoomEvent::ParticipantPermissionChanged { .. }
                | RoomEvent::ActiveSpeakersChanged { .. }
                | RoomEvent::Reconnected
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn snapshot_only_exposes_voice_room_seats_and_generation_owners() {
        assert!(visible_identity("peer-two"));
        assert!(visible_identity(
            "peer-two#owner.0123456789abcdef0123456789abcdef"
        ));
        assert!(!visible_identity(
            "peer-two#voice.0123456789abcdef0123456789abcdef"
        ));
        assert!(!visible_identity("peer-two#owner.abcd"));
        assert!(!visible_identity("unrelated device name"));
    }
}
