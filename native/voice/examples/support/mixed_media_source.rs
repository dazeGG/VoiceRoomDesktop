use livekit::{
    options::AudioEncoding,
    prelude::*,
    webrtc::{
        audio_frame::AudioFrame,
        audio_source::{native::NativeAudioSource, AudioSourceOptions, RtcAudioSource},
        video_frame::I420Buffer,
    },
};
use std::{
    borrow::Cow,
    f64::consts::TAU,
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc,
    },
    time::Duration,
};
use tokio::time::{interval, MissedTickBehavior};
use voiceroom_voice::media_publish::{microphone_options, RawVideo};

const RATE: u32 = 48_000;
const BLOCK: u32 = RATE / 100;

pub struct SyntheticAudio {
    pub track: LocalTrack,
    source: NativeAudioSource,
    channels: u32,
    samples: Vec<i16>,
    pub submitted_samples: Arc<AtomicU64>,
}

impl SyntheticAudio {
    pub fn new(screen: bool, stereo_screen: bool) -> (Self, TrackPublishOptions) {
        let (name, channels, frequencies, options) = if screen {
            (
                "screen-audio",
                if stereo_screen { 2 } else { 1 },
                [1640., 1750.],
                TrackPublishOptions {
                    source: TrackSource::ScreenshareAudio,
                    audio_encoding: Some(AudioEncoding {
                        max_bitrate: 192_000,
                    }),
                    dtx: false,
                    red: false,
                    ..Default::default()
                },
            )
        } else {
            ("microphone", 1, [950., 0.], microphone_options(true))
        };
        let source = NativeAudioSource::new(AudioSourceOptions::default(), RATE, channels, 0);
        let track = LocalTrack::Audio(LocalAudioTrack::create_audio_track(
            name,
            RtcAudioSource::Native(source.clone()),
        ));
        let samples = (0..RATE)
            .flat_map(|i| {
                let t = f64::from(i) / f64::from(RATE);
                let amplitude = 0.13 * f64::from(i16::MAX) * (0.7 + 0.3 * (TAU * 3. * t).sin());
                let [left, right] = frequencies.map(|hz| (TAU * hz * t).sin());
                let left = if screen && !stereo_screen {
                    (left + right) / 2.
                } else {
                    left
                };
                [(amplitude * left) as i16, (amplitude * right) as i16]
                    .into_iter()
                    .take(channels as usize)
            })
            .collect();
        (
            Self {
                track,
                source,
                channels,
                samples,
                submitted_samples: Arc::new(AtomicU64::new(0)),
            },
            options,
        )
    }

    pub async fn run(self) -> Result<(), &'static str> {
        let mut tick = interval(Duration::from_millis(10));
        tick.set_missed_tick_behavior(MissedTickBehavior::Skip);
        for data in self
            .samples
            .chunks_exact((BLOCK * self.channels) as usize)
            .cycle()
        {
            tick.tick().await;
            self.source
                .capture_frame(&AudioFrame {
                    data: Cow::Borrowed(data),
                    sample_rate: RATE,
                    num_channels: self.channels,
                    samples_per_channel: BLOCK,
                })
                .await
                .map_err(|_| "audio capture failed")?;
            self.submitted_samples
                .fetch_add(u64::from(BLOCK), Ordering::Relaxed);
        }
        Ok(())
    }
}

fn yuv(r: f64, g: f64, b: f64) -> [u8; 3] {
    let luma = 0.299 * r + 0.587 * g + 0.114 * b;
    [
        (16. + 219. * luma).round() as u8,
        (128. + 112. * (b - luma) / 0.886).round() as u8,
        (128. + 112. * (r - luma) / 0.701).round() as u8,
    ]
}

fn tile_color(hue: u32) -> [u8; 3] {
    let chroma = (1. - (2_f64 * 0.47 - 1.).abs()) * 0.57;
    let sector = f64::from(hue) / 60.;
    let secondary = chroma * (1. - (sector % 2. - 1.).abs());
    let [r, g, b] = match hue / 60 {
        0 => [chroma, secondary, 0.],
        1 => [secondary, chroma, 0.],
        2 => [0., chroma, secondary],
        3 => [0., secondary, chroma],
        4 => [secondary, 0., chroma],
        _ => [chroma, 0., secondary],
    };
    let offset = 0.47 - chroma / 2.;
    yuv(r + offset, g + offset, b + offset)
}

fn paint(
    planes: &mut (&mut [u8], &mut [u8], &mut [u8]),
    dimensions: (usize, usize),
    (left, top, rect_width, rect_height): (i64, usize, usize, usize),
    color: [u8; 3],
) {
    let (width, height) = dimensions;
    let x = left.max(0).min(width as i64) as usize;
    let end = (left + rect_width as i64).clamp(0, width as i64) as usize;
    let bottom = (top + rect_height).min(height);
    for row in top..bottom {
        planes.0[row * width + x..row * width + end].fill(color[0]);
    }
    let chroma_width = width / 2;
    for row in top / 2..bottom / 2 {
        let start = row * chroma_width + x / 2;
        let end = row * chroma_width + end / 2;
        planes.1[start..end].fill(color[1]);
        planes.2[start..end].fill(color[2]);
    }
}

pub async fn video(video: RawVideo, origin: tokio::time::Instant) -> Result<(), &'static str> {
    let profile = video.profile;
    let camera = profile.source == TrackSource::Camera;
    let (width, height) = (profile.width as usize, profile.height as usize);
    let palette = std::array::from_fn::<_, 60, _>(|i| {
        tile_color((i as u32 * 73 + if camera { 0 } else { 140 }) % 360)
    });
    let background = if camera {
        yuv(20. / 255., 33. / 255., 51. / 255.)
    } else {
        yuv(243. / 255., 245. / 255., 246. / 255.)
    };
    let mut tick = interval(Duration::from_secs_f64(1. / f64::from(profile.fps)));
    tick.set_missed_tick_behavior(MissedTickBehavior::Skip);
    let mut frame = 0_u64;
    loop {
        tick.tick().await;
        let mut buffer = I420Buffer::new(profile.width, profile.height);
        let mut planes = buffer.data_mut();
        planes.0.fill(background[0]);
        planes.1.fill(background[1]);
        planes.2.fill(background[2]);
        for (index, color) in palette.into_iter().enumerate() {
            let (x, y) = (index % 10, index / 10);
            let offset = if camera {
                ((frame as f64 / 10. + (x + y) as f64).sin() * width as f64 / 20.) as i64
            } else {
                0
            };
            paint(
                &mut planes,
                (width, height),
                (
                    (x * width / 10) as i64 + offset,
                    y * height / 6,
                    width * 83 / 1000,
                    height * 12 / 100,
                ),
                color,
            );
        }
        paint(
            &mut planes,
            (width, height),
            (
                (frame.wrapping_mul(7) % width as u64) as i64,
                height / 2,
                width / 10,
                height / 12,
            ),
            [235, 128, 128],
        );
        video.capture(buffer, origin.elapsed().as_micros() as i64 + 1);
        frame = frame.wrapping_add(1);
    }
}
