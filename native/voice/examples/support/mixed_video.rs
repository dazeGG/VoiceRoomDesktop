use livekit::{
    options::{TrackPublishOptions, VideoCodec, VideoEncoderBackend},
    prelude::*,
    webrtc::{
        video_frame::{EncodedFrameType, EncodedVideoCodec, EncodedVideoFrame},
        video_source::{native::NativeVideoSource, RtcVideoSource, VideoResolution},
    },
};
use std::time::Instant;

const SIZE: VideoResolution = VideoResolution {
    width: 64,
    height: 48,
};

// Chromium supplies a single synthetic VP8 keyframe. Reusing the image at
// fresh capture times keeps this interop fixture independent of real devices.
pub struct SyntheticVideo {
    pub sid: TrackSid,
    source: NativeVideoSource,
    keyframe: Vec<u8>,
    start: Instant,
}

impl SyntheticVideo {
    pub async fn publish(
        room: &Room,
        source_kind: TrackSource,
        keyframe: Vec<u8>,
    ) -> RoomResult<Self> {
        let source = NativeVideoSource::new_encoded(SIZE);
        let track = LocalVideoTrack::create_video_track(
            "browser-encoded",
            RtcVideoSource::Native(source.clone()),
        );
        let publication = room
            .local_participant()
            .publish_track(
                LocalTrack::Video(track),
                TrackPublishOptions {
                    source: source_kind,
                    video_codec: VideoCodec::VP8,
                    video_encoder: VideoEncoderBackend::PreEncoded,
                    simulcast: false,
                    ..Default::default()
                },
            )
            .await?;
        Ok(Self {
            sid: publication.sid(),
            source,
            keyframe,
            start: Instant::now(),
        })
    }

    pub fn tick(&self) {
        self.source.capture_encoded_frame(&EncodedVideoFrame {
            codec: EncodedVideoCodec::VP8,
            payload: &self.keyframe,
            timestamp_us: self.start.elapsed().as_micros() as i64,
            frame_type: EncodedFrameType::Key,
            resolution: SIZE,
            frame_metadata: None,
        });
    }
}
