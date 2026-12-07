use crate::{decode, emit, protocol, valid_sid, Reply};
use livekit::{
    options::{TrackPublishOptions, VideoCodec, VideoEncoderBackend, VideoEncoding},
    prelude::*,
    webrtc::{
        stats::RtcStats,
        video_frame::{EncodedFrameType, EncodedVideoCodec, EncodedVideoFrame, I420Buffer},
        video_source::{native::NativeVideoSource, RtcVideoSource, VideoResolution},
    },
};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    io::{self, Read, Write},
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::{sync::Mutex as AsyncMutex, task::JoinHandle};
use voiceroom_voice::media_publish::{RawVideo, RawVideoProfile};

const MAX_BYTES: usize = 1024 * 1024;
const MAX_JS_INTEGER: u64 = (1 << 53) - 1;

pub fn command(kind: &str) -> bool {
    matches!(
        kind,
        "owner-video-add" | "owner-video-frame" | "owner-video-remove"
    ) || raw_command(kind)
}

pub fn raw_command(kind: &str) -> bool {
    matches!(
        kind,
        "owner-raw-video-add"
            | "owner-raw-video-frame"
            | "owner-raw-video-remove"
            | "owner-raw-video-demand"
    )
}

pub fn read(
    input: &mut impl Read,
    owner_mode: bool,
    private_mode: bool,
    raw_enabled: bool,
) -> Result<Option<(protocol::Frame, Vec<u8>)>, &'static str> {
    let Some(frame) = protocol::read(input)? else {
        return Ok(None);
    };
    let mut bytes = vec![];
    if matches!(
        frame.kind.as_str(),
        "owner-video-frame" | "owner-raw-video-frame" | "owner-playout" | "private-playout"
    ) {
        if (frame.kind == "private-playout" && !private_mode)
            || (frame.kind != "private-playout" && !owner_mode)
        {
            return Err("bad-frame");
        }
        let length = frame.payload["byteLength"].as_u64();
        let size = match frame.kind.as_str() {
            "owner-video-frame" => length
                .filter(|n| (1..=MAX_BYTES as u64).contains(n))
                .ok_or("frame-size")? as usize,
            "owner-raw-video-frame" if raw_enabled => {
                let width = frame.payload["width"].as_u64();
                let height = frame.payload["height"].as_u64();
                let profile = RAW_PROFILES
                    .iter()
                    .find(|p| width == Some(p.width.into()) && height == Some(p.height.into()))
                    .ok_or("frame-size")?;
                if length != Some(profile.byte_len() as u64) {
                    return Err("frame-size");
                }
                profile.byte_len()
            }
            "owner-raw-video-frame" => return Err("video-hardware-unavailable"),
            _ => crate::browser_playout::BYTES,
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

const RAW_PROFILES: [RawVideoProfile; 3] = [
    RawVideoProfile::CAMERA,
    RawVideoProfile::SCREEN_BALANCED,
    RawVideoProfile::SCREEN_HIGH,
];

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RawAdd {
    source: Source,
    width: u32,
    height: u32,
    max_bitrate: u64,
    max_framerate: u32,
}

impl RawAdd {
    fn profile(&self) -> Result<RawVideoProfile, &'static str> {
        RAW_PROFILES
            .into_iter()
            .find(|p| {
                p.source == self.source.track()
                    && p.width == self.width
                    && p.height == self.height
                    && p.bitrate == self.max_bitrate
                    && p.fps == self.max_framerate
            })
            .ok_or("bad-payload")
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RawMetadata {
    sid: String,
    sequence: u64,
    timestamp_us: u64,
    width: u32,
    height: u32,
    byte_length: usize,
}

impl RawMetadata {
    fn packed_frame(
        &self,
        profile: RawVideoProfile,
        bytes: &[u8],
    ) -> Result<I420Buffer, &'static str> {
        let output = (profile.width, profile.height);
        let input = (self.width, self.height);
        // Chromium can supply the 720p camera's visible rectangle even when
        // negotiated track settings and display dimensions report 960x540.
        let scale = profile.source == TrackSource::Camera
            && input
                == (
                    RawVideoProfile::SCREEN_BALANCED.width,
                    RawVideoProfile::SCREEN_BALANCED.height,
                );
        if (input != output && !scale)
            || self.byte_length != bytes.len()
            || bytes.len() != self.width as usize * self.height as usize * 3 / 2
        {
            return Err("bad-payload");
        }
        let mut pixels = I420Buffer::new(self.width, self.height);
        let (y, u, v) = pixels.data_mut();
        let (luma, chroma) = bytes.split_at(y.len());
        let (blue, red) = chroma.split_at(u.len());
        y.copy_from_slice(luma);
        u.copy_from_slice(blue);
        v.copy_from_slice(red);
        if scale {
            return Ok(pixels.scale(profile.width as i32, profile.height as i32));
        }
        Ok(pixels)
    }
}

struct RawTrack {
    video: RawVideo,
    last: Option<(u64, u64)>,
}

impl RawTrack {
    fn push(&mut self, meta: RawMetadata, bytes: &[u8]) -> Reply {
        if !(1..=MAX_JS_INTEGER).contains(&meta.sequence)
            || meta.timestamp_us > MAX_JS_INTEGER
            || self.last.is_some_and(|(sequence, timestamp)| {
                meta.sequence <= sequence || meta.timestamp_us <= timestamp
            })
        {
            return Err("bad-payload");
        }
        let pixels = meta.packed_frame(self.video.profile, bytes)?;
        self.video.capture(pixels, meta.timestamp_us as i64 + 1);
        self.last = Some((meta.sequence, meta.timestamp_us));
        Ok(json!({ "accepted": true }))
    }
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
struct Tracks {
    encoded: Vec<Video>,
    raw: Vec<RawTrack>,
}

impl Tracks {
    fn has_source(&self, source: Source) -> bool {
        self.encoded.iter().any(|v| v.config.source == source)
            || self
                .raw
                .iter()
                .any(|v| v.video.profile.source == source.track())
    }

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
                if self.has_source(add.source) {
                    return Err("video-active");
                }
                let video = Video::publish(room, add).await?;
                let reply = json!({ "sid": video.sid.to_string() });
                self.encoded.push(video);
                Ok(reply)
            }
            "owner-video-remove" => {
                let Remove { sid } = decode(payload)?;
                if !valid_sid(&sid) {
                    return Err("bad-payload");
                }
                let index = self
                    .encoded
                    .iter()
                    .position(|v| v.sid.as_str() == sid)
                    .ok_or("video-absent")?;
                let participant = room.local_participant();
                let track = &self.encoded[index].sid;
                if participant.track_publications().contains_key(track) {
                    participant
                        .unpublish_track(track)
                        .await
                        .map_err(|_| "publish-failed")?;
                }
                self.encoded.swap_remove(index);
                Ok(json!({}))
            }
            "owner-video-frame" => {
                let meta: Metadata = decode(payload)?;
                if !meta.valid(bytes) {
                    return Err("bad-payload");
                }
                let video = self
                    .encoded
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
            _ if raw_command(kind) => self.handle_raw(room, kind, payload, bytes).await,
            _ => Err("bad-payload"),
        }
    }

    async fn handle_raw(&mut self, room: &Room, kind: &str, payload: Value, bytes: &[u8]) -> Reply {
        if room.e2ee_manager().encryption_type() != livekit::e2ee::EncryptionType::None {
            return Err("video-encryption-unsupported");
        }
        let participant = room.local_participant();
        match kind {
            "owner-raw-video-add" => {
                let add: RawAdd = decode(payload)?;
                let profile = add.profile()?;
                if !add.source.granted(room) {
                    return Err("video-source-denied");
                }
                if self.has_source(add.source) {
                    return Err("video-active");
                }
                let video = RawVideo::publish(room, profile)
                    .await
                    .map_err(|_| "publish-failed")?;
                let sid = video.sid.to_string();
                self.raw.push(RawTrack { video, last: None });
                Ok(json!({ "sid": sid }))
            }
            "owner-raw-video-remove" => {
                let Remove { sid } = decode(payload)?;
                if !valid_sid(&sid) {
                    return Err("bad-payload");
                }
                let index = self
                    .raw
                    .iter()
                    .position(|v| v.video.sid.as_str() == sid)
                    .ok_or("video-absent")?;
                let track = &self.raw[index].video.sid;
                if participant.get_track_publication(track).is_some() {
                    participant
                        .unpublish_track(track)
                        .await
                        .map_err(|_| "publish-failed")?;
                }
                self.raw.swap_remove(index);
                Ok(json!({ "removed": true }))
            }
            "owner-raw-video-demand" => {
                let Remove { sid } = decode(payload)?;
                if !valid_sid(&sid) {
                    return Err("bad-payload");
                }
                let camera = self
                    .raw
                    .iter()
                    .find(|v| v.video.sid.as_str() == sid)
                    .ok_or("video-absent")?;
                if camera.video.profile.source != TrackSource::Camera {
                    return Err("video-demand-unsupported");
                }
                if !Source::Camera.granted(room) {
                    return Err("video-source-denied");
                }
                let publication = participant
                    .get_track_publication(&camera.video.sid)
                    .ok_or("video-absent")?;
                let mut needed = true;
                if room.connection_state() == ConnectionState::Connected
                    && publication.source() == TrackSource::Camera
                {
                    if let Some(LocalTrack::Video(track)) = publication.track() {
                        // Sender-scoped stats read the configured encoding flags.
                        // GetParameters would replace the Dynacast transaction ID.
                        if let Ok(Ok(stats)) =
                            tokio::time::timeout(Duration::from_millis(25), track.get_stats()).await
                        {
                            let layers: Vec<_> = stats
                                .iter()
                                .filter_map(|stat| match stat {
                                    RtcStats::OutboundRtp(rtp) => Some((
                                        rtp.outbound.rid.as_str(),
                                        rtp.outbound.active != Some(false)
                                            || rtp.stream.kind != "video"
                                            || rtp.stream.ssrc == 0
                                            || rtp.outbound.mid.is_empty(),
                                    )),
                                    _ => None,
                                })
                                .collect();
                            needed = room.connection_state() != ConnectionState::Connected
                                || participant
                                    .get_track_publication(&camera.video.sid)
                                    .is_none()
                                || camera_frames_needed(layers.into_iter());
                        }
                    }
                }
                Ok(json!({ "sid": sid, "needed": needed }))
            }
            "owner-raw-video-frame" => {
                let meta: RawMetadata = decode(payload)?;
                if !valid_sid(&meta.sid) {
                    return Err("bad-payload");
                }
                let track = self
                    .raw
                    .iter_mut()
                    .find(|v| v.video.sid.as_str() == meta.sid)
                    .ok_or("video-absent")?;
                let source = if track.video.profile.source == TrackSource::Camera {
                    Source::Camera
                } else {
                    Source::Screen
                };
                if !source.granted(room) {
                    return Err("video-source-denied");
                }
                if participant
                    .get_track_publication(&track.video.sid)
                    .is_none()
                {
                    return Err("video-absent");
                }
                track.push(meta, bytes)
            }
            _ => Err("bad-payload"),
        }
    }
}

fn camera_frames_needed<'a>(
    layers: impl ExactSizeIterator<Item = (&'a str, bool)> + Clone,
) -> bool {
    // The raw camera publishes low, medium and high H.264 simulcast encodings.
    // Any missing or unrecognized encoding leaves capture enabled.
    layers.len() != 3
        || ["q", "h", "f"].iter().any(|rid| {
            !layers
                .clone()
                .any(|(actual, active)| actual == *rid && !active)
        })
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

    #[test]
    fn outbound_video_stats_distinguish_missing_active_from_disabled() {
        for (value, expected) in [
            (None, None),
            (Some(false), Some(false)),
            (Some(true), Some(true)),
        ] {
            let mut raw = json!({"type": "outbound-rtp", "rid": "q", "kind": "video"});
            if let Some(active) = value {
                raw["active"] = json!(active);
            }
            let RtcStats::OutboundRtp(report) = serde_json::from_value(raw).unwrap() else {
                panic!("expected outbound RTP stats");
            };
            assert_eq!(report.outbound.active, expected);
        }
    }

    #[test]
    fn camera_demand_requires_all_three_native_layers_to_be_inactive() {
        assert!(!camera_frames_needed(
            [("f", false), ("q", false), ("h", false)].into_iter()
        ));
        assert!(camera_frames_needed(
            [("q", false), ("h", true), ("f", false)].into_iter()
        ));
        assert!(camera_frames_needed(
            [("q", false), ("h", false)].into_iter()
        ));
        assert!(camera_frames_needed(
            [("q", false), ("h", false), ("", false)].into_iter()
        ));
        assert!(camera_frames_needed(
            [("q", false), ("h", false), ("q", false)].into_iter()
        ));
        assert!(camera_frames_needed(std::iter::empty()));
    }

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
        assert_eq!(
            read(&mut stream, true, false, false).unwrap().unwrap().1,
            [42, 43]
        );
        assert!(stream.is_empty());
        assert_eq!(
            read(&mut bytes.as_slice(), false, true, false).err(),
            Some("bad-frame")
        );
        assert_eq!(
            read(&mut packet(3).as_slice(), true, false, false).err(),
            Some("bad-frame")
        );
        assert_eq!(
            read(&mut packet(MAX_BYTES + 1).as_slice(), true, false, false).err(),
            Some("frame-size")
        );
    }

    #[test]
    fn raw_reader_requires_opt_in_and_the_exact_packed_profile_size() {
        let profile = RawVideoProfile::CAMERA;
        let packet = |length| {
            let frame = protocol::Frame {
                v: protocol::VERSION,
                epoch: "epoch".into(),
                id: 1,
                kind: "owner-raw-video-frame".into(),
                payload: json!({
                    "width": profile.width, "height": profile.height, "byteLength": length
                }),
            };
            let mut out = vec![];
            protocol::write(&mut out, &frame).unwrap();
            out
        };
        let mut bytes = packet(profile.byte_len());
        assert_eq!(
            read(&mut bytes.as_slice(), true, false, false).err(),
            Some("video-hardware-unavailable")
        );
        assert_eq!(
            read(
                &mut packet(profile.byte_len() + 1).as_slice(),
                true,
                false,
                true
            )
            .err(),
            Some("frame-size")
        );
        assert_eq!(
            read(&mut bytes.as_slice(), true, false, true).err(),
            Some("bad-frame")
        );
        bytes.extend(std::iter::repeat_n(42, profile.byte_len()));
        let mut stream = bytes.as_slice();
        let (_, i420) = read(&mut stream, true, false, true).unwrap().unwrap();
        assert_eq!(i420.len(), profile.byte_len());
        assert!(stream.is_empty());
    }

    #[test]
    fn raw_camera_scales_the_720p_visible_rectangle_to_the_publication() {
        use livekit::webrtc::video_frame::VideoBuffer;

        let input = RawVideoProfile::SCREEN_BALANCED;
        let meta = RawMetadata {
            sid: "TR_camera".into(),
            sequence: 1,
            timestamp_us: 0,
            width: input.width,
            height: input.height,
            byte_length: input.byte_len(),
        };
        let pixels = vec![48; input.byte_len()];
        let camera = meta.packed_frame(RawVideoProfile::CAMERA, &pixels).unwrap();
        assert_eq!((camera.width(), camera.height()), (960, 540));
        assert_eq!(camera.data().0[0], 48);
        assert!(meta
            .packed_frame(RawVideoProfile::SCREEN_HIGH, &pixels)
            .is_err());
    }
}
