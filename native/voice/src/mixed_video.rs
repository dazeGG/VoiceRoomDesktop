use crate::{decode, emit, protocol, valid_sid, Reply};
use livekit::{
    options::{TrackPublishOptions, VideoCodec, VideoEncoderBackend, VideoEncoding},
    prelude::*,
    webrtc::{
        video_frame::{EncodedFrameType, EncodedVideoCodec, EncodedVideoFrame},
        video_source::{native::NativeVideoSource, RtcVideoSource, VideoResolution},
    },
};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    io::{self, Read, Write},
    sync::{Arc, Mutex},
};
use tokio::{sync::Mutex as AsyncMutex, task::JoinHandle};

const MAX_BYTES: usize = 1024 * 1024;
const MAX_JS_INTEGER: u64 = (1 << 53) - 1;

pub fn command(kind: &str) -> bool {
    matches!(
        kind,
        "owner-video-add" | "owner-video-frame" | "owner-video-remove"
    )
}

pub fn read(
    input: &mut impl Read,
    owner_mode: bool,
    private_mode: bool,
) -> Result<Option<(protocol::Frame, Vec<u8>)>, &'static str> {
    let Some(frame) = protocol::read(input)? else {
        return Ok(None);
    };
    let mut bytes = vec![];
    if matches!(
        frame.kind.as_str(),
        "owner-video-frame" | "owner-playout" | "private-playout"
    ) {
        if (frame.kind == "private-playout" && !private_mode)
            || (frame.kind != "private-playout" && !owner_mode)
        {
            return Err("bad-frame");
        }
        let size = if frame.kind != "owner-video-frame" {
            crate::browser_playout::BYTES
        } else {
            frame.payload["byteLength"]
                .as_u64()
                .filter(|n| (1..=MAX_BYTES as u64).contains(n))
                .ok_or("frame-size")? as usize
        };
        bytes.resize(size, 0);
        if input.read_exact(&mut bytes).is_err() {
            if private_mode {
                protocol::erase(&mut bytes);
            }
            return Err("bad-frame");
        }
    }
    Ok(Some((frame, bytes)))
}

#[derive(Clone, Copy, PartialEq, Deserialize)]
#[serde(rename_all = "lowercase")]
enum Source {
    Camera,
    Screen,
}

impl Source {
    fn track(self) -> TrackSource {
        match self {
            Self::Camera => TrackSource::Camera,
            Self::Screen => TrackSource::Screenshare,
        }
    }

    fn granted(self, room: &Room) -> bool {
        room.local_participant().permission().is_some_and(|p| {
            p.can_publish
                && p.can_publish_sources()
                    .any(|source| TrackSource::from(source) == self.track())
        })
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Add {
    source: Source,
    codec: String,
    width: u32,
    height: u32,
    max_bitrate: u64,
    max_framerate: u32,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Remove {
    sid: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Metadata {
    sid: String,
    sequence: u64,
    timestamp_us: u64,
    width: u32,
    height: u32,
    keyframe: bool,
    byte_length: usize,
}

fn dimensions(width: u32, height: u32) -> bool {
    (1..=4096).contains(&width) && (1..=4096).contains(&height) && width * height <= 4096 * 2160
}

impl Metadata {
    fn valid(&self, bytes: &[u8]) -> bool {
        if !valid_sid(&self.sid)
            || !(1..=MAX_JS_INTEGER).contains(&self.sequence)
            || self.timestamp_us > MAX_JS_INTEGER
            || !dimensions(self.width, self.height)
            || self.byte_length != bytes.len()
            || !(3..=MAX_BYTES).contains(&bytes.len())
            || self.keyframe != (bytes[0] & 1 == 0)
        {
            return false;
        }
        if !self.keyframe {
            return true;
        }
        bytes.len() >= 10
            && bytes[3..6] == [0x9d, 0x01, 0x2a]
            && u32::from(u16::from_le_bytes([bytes[6], bytes[7]]) & 0x3fff) == self.width
            && u32::from(u16::from_le_bytes([bytes[8], bytes[9]]) & 0x3fff) == self.height
    }
}

#[derive(Default)]
struct Chain {
    last: Option<(u64, u64)>,
    size: Option<(u32, u32)>,
}
impl Chain {
    fn accept(&mut self, meta: &Metadata) -> Result<bool, &'static str> {
        if self
            .last
            .is_some_and(|(seq, ts)| meta.sequence <= seq || meta.timestamp_us <= ts)
        {
            return Err("bad-payload");
        }
        let contiguous = self.last.is_some_and(|(seq, _)| meta.sequence == seq + 1);
        self.last = Some((meta.sequence, meta.timestamp_us));
        let size = (meta.width, meta.height);
        if meta.keyframe || (contiguous && self.size == Some(size)) {
            self.size = Some(size);
            return Ok(true);
        }
        self.size = None;
        Ok(false)
    }
}

struct Video {
    sid: TrackSid,
    source: NativeVideoSource,
    config: Add,
    chain: Chain,
}

impl Video {
    async fn publish(room: &Room, config: Add) -> Result<Self, &'static str> {
        let resolution = VideoResolution {
            width: config.width,
            height: config.height,
        };
        let source = NativeVideoSource::new_encoded(resolution);
        let name = match config.source {
            Source::Camera => "camera",
            Source::Screen => "screen",
        };
        let track =
            LocalVideoTrack::create_video_track(name, RtcVideoSource::Native(source.clone()));
        let publication = room
            .local_participant()
            .publish_track(
                LocalTrack::Video(track),
                TrackPublishOptions {
                    source: config.source.track(),
                    video_codec: VideoCodec::VP8,
                    video_encoder: VideoEncoderBackend::PreEncoded,
                    video_encoding: Some(VideoEncoding {
                        max_bitrate: config.max_bitrate,
                        max_framerate: config.max_framerate.into(),
                    }),
                    simulcast: false,
                    ..Default::default()
                },
            )
            .await
            .map_err(|_| "publish-failed")?;
        Ok(Self {
            sid: publication.sid(),
            source,
            config,
            chain: Chain::default(),
        })
    }

    fn push(&mut self, meta: Metadata, bytes: &[u8]) -> Reply {
        if meta.width > self.config.width || meta.height > self.config.height {
            return Err("bad-payload");
        }
        if self.source.take_keyframe_request() {
            self.chain.size = None;
        }
        let accepted = self.chain.accept(&meta)?
            && self.source.capture_encoded_frame(&EncodedVideoFrame {
                codec: EncodedVideoCodec::VP8,
                payload: bytes,
                // The SDK treats zero as a wall-clock timestamp.
                timestamp_us: meta.timestamp_us as i64 + 1,
                frame_type: if meta.keyframe {
                    EncodedFrameType::Key
                } else {
                    EncodedFrameType::Delta
                },
                resolution: VideoResolution {
                    width: meta.width,
                    height: meta.height,
                },
                frame_metadata: None,
            });
        if !accepted {
            self.chain.size = None;
        }
        let rate = self
            .source
            .take_rate_control_request()
            .map(|rate| rate.target_bitrate_bps.min(self.config.max_bitrate));
        Ok(json!({ "accepted": accepted, "requestKeyframe": !accepted, "targetBitrate": rate }))
    }
}

#[derive(Default)]
struct Tracks(Vec<Video>);

impl Tracks {
    async fn handle(&mut self, room: &Room, kind: &str, payload: Value, bytes: &[u8]) -> Reply {
        if room.connection_state() != ConnectionState::Connected {
            return Err("transport-unavailable");
        }
        match kind {
            "owner-video-add" => {
                let add: Add = decode(payload)?;
                if add.codec != "vp8"
                    || !dimensions(add.width, add.height)
                    || !(1..=12_000_000).contains(&add.max_bitrate)
                    || !(1..=60).contains(&add.max_framerate)
                {
                    return Err("bad-payload");
                }
                if !add.source.granted(room) {
                    return Err("video-source-denied");
                }
                if self.0.iter().any(|v| v.config.source == add.source) {
                    return Err("video-active");
                }
                let video = Video::publish(room, add).await?;
                let reply = json!({ "sid": video.sid.to_string() });
                self.0.push(video);
                Ok(reply)
            }
            "owner-video-remove" => {
                let Remove { sid } = decode(payload)?;
                if !valid_sid(&sid) {
                    return Err("bad-payload");
                }
                let index = self
                    .0
                    .iter()
                    .position(|v| v.sid.as_str() == sid)
                    .ok_or("video-absent")?;
                let participant = room.local_participant();
                let track = &self.0[index].sid;
                if participant.track_publications().contains_key(track) {
                    participant
                        .unpublish_track(track)
                        .await
                        .map_err(|_| "publish-failed")?;
                }
                self.0.swap_remove(index);
                Ok(json!({}))
            }
            "owner-video-frame" => {
                let meta: Metadata = decode(payload)?;
                if !meta.valid(bytes) {
                    return Err("bad-payload");
                }
                let video = self
                    .0
                    .iter_mut()
                    .find(|v| v.sid.as_str() == meta.sid)
                    .ok_or("video-absent")?;
                if !video.config.source.granted(room) {
                    return Err("video-source-denied");
                }
                if !room
                    .local_participant()
                    .track_publications()
                    .contains_key(&video.sid)
                {
                    return Err("video-absent");
                }
                video.push(meta, bytes)
            }
            _ => Err("bad-payload"),
        }
    }
}

// One outstanding media operation per joined room. Negotiation never occupies
// the command loop which services PTT, mute, leave and device health.
#[derive(Default)]
pub struct Worker {
    tracks: Arc<AsyncMutex<Tracks>>,
    task: Option<JoinHandle<()>>,
}
impl Worker {
    pub fn dispatch(
        &mut self,
        room: Arc<Room>,
        frame: protocol::Frame,
        bytes: Vec<u8>,
        output: Arc<Mutex<impl Write + Send + 'static>>,
    ) -> io::Result<()> {
        let Ok(mut tracks) = self.tracks.clone().try_lock_owned() else {
            return emit(
                &output,
                &frame.epoch,
                frame.id,
                "error",
                json!({"command":frame.kind,"code":"too-many-requests"}),
            );
        };
        self.task = Some(tokio::spawn(async move {
            let result = tracks
                .handle(&room, &frame.kind, frame.payload, &bytes)
                .await;
            drop(tracks);
            let (kind, payload) = match result {
                Ok(data) => ("response", json!({"command":frame.kind,"data":data})),
                Err(code) => ("error", json!({"command":frame.kind,"code":code})),
            };
            let _ = emit(&output, &frame.epoch, frame.id, kind, payload);
        }));
        Ok(())
    }
}
impl Drop for Worker {
    fn drop(&mut self) {
        if let Some(task) = self.task.take() {
            task.abort();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn metadata(sequence: u64, keyframe: bool, width: u32) -> Metadata {
        Metadata {
            sid: "TR_video".into(),
            sequence,
            timestamp_us: sequence * 1000,
            width,
            height: 48,
            keyframe,
            byte_length: if keyframe { 11 } else { 4 },
        }
    }

    #[test]
    fn frame_chain_waits_for_a_key_after_loss_resize_or_startup() {
        let mut chain = Chain::default();
        for (seq, key, width, expected) in [
            (1, false, 64, false),
            (2, true, 64, true),
            (3, false, 64, true),
            (5, false, 64, false),
            (6, false, 64, false),
            (7, true, 64, true),
            (8, false, 32, false),
            (9, true, 32, true),
            (10, false, 32, true),
        ] {
            assert_eq!(chain.accept(&metadata(seq, key, width)), Ok(expected));
        }
        assert_eq!(chain.accept(&metadata(10, true, 32)), Err("bad-payload"));
        let mut stale = metadata(11, true, 32);
        stale.timestamp_us = 100;
        assert_eq!(chain.accept(&stale), Err("bad-payload"));
    }

    #[test]
    fn rejects_conflicting_vp8_header_and_metadata() {
        let bytes = [0x10, 0, 0, 0x9d, 1, 0x2a, 64, 0, 48, 0, 0];
        let meta = metadata(1, true, 64);
        assert!(meta.valid(&bytes));
        assert!(!metadata(1, true, 48).valid(&bytes));
        assert!(!meta.valid(&bytes[..9]));
        let mut delta = bytes;
        delta[0] = 0x11;
        assert!(!meta.valid(&delta));
    }

    #[test]
    fn bounded_body_reader_rejects_truncation_oversize_and_non_owner_modes() {
        fn packet(len: usize) -> Vec<u8> {
            let frame = protocol::Frame {
                v: protocol::VERSION,
                epoch: "epoch".into(),
                id: 1,
                kind: "owner-video-frame".into(),
                payload: json!({"byteLength":len}),
            };
            let mut out = vec![];
            protocol::write(&mut out, &frame).unwrap();
            out.extend_from_slice(&[42, 43]);
            out
        }
        let bytes = packet(2);
        let mut stream = bytes.as_slice();
        assert_eq!(read(&mut stream, true, false).unwrap().unwrap().1, [42, 43]);
        assert!(stream.is_empty());
        assert_eq!(
            read(&mut bytes.as_slice(), false, true).err(),
            Some("bad-frame")
        );
        assert_eq!(
            read(&mut packet(3).as_slice(), true, false).err(),
            Some("bad-frame")
        );
        assert_eq!(
            read(&mut packet(MAX_BYTES + 1).as_slice(), true, false).err(),
            Some("frame-size")
        );
    }
}
