use livekit::{
    options::{
        AudioEncoding, TrackPublishOptions, VideoCodec, VideoEncoderBackend, VideoEncoding,
        VideoPreset,
    },
    prelude::*,
    webrtc::{
        video_frame::{I420Buffer, VideoFrame, VideoRotation},
        video_source::{native::NativeVideoSource, RtcVideoSource, VideoResolution},
    },
};

pub fn microphone_options(red: bool) -> TrackPublishOptions {
    TrackPublishOptions {
        source: TrackSource::Microphone,
        audio_encoding: Some(AudioEncoding {
            max_bitrate: 64_000,
        }),
        dtx: true,
        red,
        ..Default::default()
    }
}

pub fn hardware_h264() -> bool {
    #[cfg(all(windows, feature = "windows-mf-video"))]
    {
        use livekit::webrtc::{
            peer_connection_factory::PeerConnectionFactory, video_codec::VideoCodec,
        };
        PeerConnectionFactory::default()
            .video_encoder_codecs(VideoEncoderBackend::Hardware)
            .contains(&VideoCodec::H264)
    }
    #[cfg(not(all(windows, feature = "windows-mf-video")))]
    false
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub struct RawVideoProfile {
    pub source: TrackSource,
    pub width: u32,
    pub height: u32,
    pub bitrate: u64,
    pub fps: u32,
}

impl RawVideoProfile {
    pub const CAMERA: Self = Self {
        source: TrackSource::Camera,
        width: 960,
        height: 540,
        bitrate: 900_000,
        fps: 24,
    };
    pub const SCREEN_BALANCED: Self = Self {
        source: TrackSource::Screenshare,
        width: 1280,
        height: 720,
        bitrate: 5_000_000,
        fps: 30,
    };
    pub const SCREEN_HIGH: Self = Self {
        source: TrackSource::Screenshare,
        width: 1920,
        height: 1080,
        bitrate: 7_000_000,
        fps: 30,
    };

    pub const fn byte_len(self) -> usize {
        self.width as usize * self.height as usize * 3 / 2
    }

    pub fn low_resolution(self) -> (u32, u32) {
        if self.source == TrackSource::Camera {
            (320, 180)
        } else {
            (960, 540)
        }
    }

    fn options(self) -> TrackPublishOptions {
        let fps = f64::from(self.fps);
        let (width, height) = self.low_resolution();
        let layers = if self.source == TrackSource::Camera {
            vec![
                VideoPreset::new(width, height, 150_000, fps),
                VideoPreset::new(640, 360, 450_000, fps),
            ]
        } else {
            vec![VideoPreset::new(width, height, 1_500_000, fps)]
        };
        TrackPublishOptions {
            source: self.source,
            video_codec: VideoCodec::H264,
            video_encoder: VideoEncoderBackend::Hardware,
            video_encoding: Some(VideoEncoding {
                max_bitrate: self.bitrate,
                max_framerate: fps,
            }),
            simulcast: true,
            simulcast_layers: Some(layers),
            ..Default::default()
        }
    }
}

pub struct RawVideo {
    pub profile: RawVideoProfile,
    pub sid: TrackSid,
    source: NativeVideoSource,
}

impl RawVideo {
    pub async fn publish(room: &Room, profile: RawVideoProfile) -> RoomResult<Self> {
        let camera = profile.source == TrackSource::Camera;
        let source = NativeVideoSource::new(
            VideoResolution {
                width: profile.width,
                height: profile.height,
            },
            !camera,
        );
        let track = LocalVideoTrack::create_video_track(
            if camera { "camera" } else { "screen" },
            RtcVideoSource::Native(source.clone()),
        );
        let publication = room
            .local_participant()
            .publish_track(LocalTrack::Video(track), profile.options())
            .await?;
        Ok(Self {
            profile,
            sid: publication.sid(),
            source,
        })
    }

    pub fn capture(&self, pixels: I420Buffer, timestamp_us: i64) {
        let mut frame = VideoFrame::new(VideoRotation::VideoRotation0, pixels);
        frame.timestamp_us = timestamp_us;
        self.source.capture_frame(&frame);
    }
}
