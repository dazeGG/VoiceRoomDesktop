//! Device-free mixed media benchmark. Configuration and commands arrive on stdin.
#[path = "support/mixed_media_source.rs"]
mod source;

use livekit::{
    prelude::*,
    rtc_engine::lk_runtime::LkRuntime,
    track::VideoQuality,
    webrtc::{
        audio_stream::native::NativeAudioStream,
        peer_connection_factory::native::PeerConnectionFactoryExt, stats::RtcStats,
        video_stream::native::NativeVideoStream,
    },
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, HashMap},
    io::{self, BufRead, Write},
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc, Mutex,
    },
    time::Duration,
};
use tokio::{
    sync::mpsc,
    task::{JoinHandle, JoinSet},
    time::{timeout, Instant},
};
use tokio_stream::StreamExt;
use voiceroom_voice::media_publish::{hardware_h264, RawVideo, RawVideoProfile};

#[derive(Clone, Copy, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
enum Media {
    Microphone,
    Camera,
    ScreenShare,
    ScreenShareAudio,
}

impl Media {
    fn from_source(source: TrackSource) -> Option<Self> {
        Some(match source {
            TrackSource::Microphone => Self::Microphone,
            TrackSource::Camera => Self::Camera,
            TrackSource::Screenshare => Self::ScreenShare,
            TrackSource::ScreenshareAudio => Self::ScreenShareAudio,
            TrackSource::Unknown => return None,
        })
    }

    fn key(self) -> &'static str {
        match self {
            Self::Microphone => "microphone",
            Self::Camera => "camera",
            Self::ScreenShare => "screen_share",
            Self::ScreenShareAudio => "screen_share_audio",
        }
    }

    fn dimension(self) -> Option<TrackDimension> {
        let profile = match self {
            Self::Camera => RawVideoProfile::CAMERA,
            Self::ScreenShare => RawVideoProfile::SCREEN_BALANCED,
            _ => return None,
        };
        let (width, height) = profile.low_resolution();
        Some(TrackDimension(width, height))
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Peer {
    identity: String,
    sources: Vec<Media>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Config {
    token: String,
    #[serde(default = "enabled_by_default")]
    publish: bool,
    #[serde(default = "enabled_by_default")]
    stereo_screen_audio: bool,
    #[serde(default)]
    peers: Vec<Peer>,
}

fn enabled_by_default() -> bool {
    true
}

impl Config {
    fn allows(&self, identity: &str, media: Media) -> bool {
        self.peers
            .iter()
            .any(|peer| peer.identity == identity && peer.sources.contains(&media))
    }
}

#[derive(Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
struct SinkStats {
    width: u32,
    height: u32,
    video_frames: u64,
    audio_frames: u64,
    audio_samples: u64,
    signal_blocks: u64,
    channels: u32,
    channel_signal_blocks: [u64; 2],
    distinct_channel_blocks: u64,
}

struct Received {
    identity: String,
    media: Media,
    track: RemoteTrack,
    stats: Arc<Mutex<SinkStats>>,
    task: JoinHandle<()>,
}

impl Drop for Received {
    fn drop(&mut self) {
        self.task.abort();
    }
}

impl Received {
    fn attach(
        identity: String,
        media: Media,
        track: RemoteTrack,
        stereo_screen_audio: bool,
    ) -> Self {
        let stats = Arc::new(Mutex::new(SinkStats::default()));
        let counts = stats.clone();
        let task = match &track {
            RemoteTrack::Video(video) => {
                let mut stream = NativeVideoStream::new(video.rtc_track());
                tokio::spawn(async move {
                    while let Some(frame) = stream.next().await {
                        let mut counts = counts.lock().unwrap();
                        counts.width = frame.buffer.width();
                        counts.height = frame.buffer.height();
                        counts.video_frames += 1;
                    }
                })
            }
            RemoteTrack::Audio(audio) => {
                let channels = if media == Media::ScreenShareAudio && stereo_screen_audio {
                    2
                } else {
                    1
                };
                let mut stream = NativeAudioStream::new(audio.rtc_track(), 48_000, channels);
                tokio::spawn(async move {
                    while let Some(frame) = stream.next().await {
                        let mut counts = counts.lock().unwrap();
                        counts.audio_frames += 1;
                        counts.audio_samples += u64::from(frame.samples_per_channel);
                        counts.channels = frame.num_channels;
                        let channels = frame.num_channels as usize;
                        if channels == 0 || channels > counts.channel_signal_blocks.len() {
                            continue;
                        }
                        let mut signal = [false; 2];
                        let mut distinct = false;
                        for sample in frame.data.chunks_exact(channels) {
                            for (i, amplitude) in sample.iter().enumerate() {
                                signal[i] |= amplitude.unsigned_abs() > 30;
                            }
                            distinct |= channels == 2 && sample[0].abs_diff(sample[1]) > 30;
                        }
                        counts.signal_blocks += u64::from(signal.iter().any(|signal| *signal));
                        for (count, signal) in counts.channel_signal_blocks.iter_mut().zip(signal) {
                            *count += u64::from(signal);
                        }
                        counts.distinct_channel_blocks += u64::from(distinct);
                    }
                })
            }
        };
        Self {
            identity,
            media,
            track,
            stats,
            task,
        }
    }

    async fn snapshot(&self, sid: &str) -> Result<Value, &'static str> {
        let stats = self
            .track
            .get_stats()
            .await
            .map_err(|_| "receiver stats failed")?;
        let rtp = stats
            .iter()
            .filter_map(|s| match s {
                RtcStats::InboundRtp(rtp) => Some(rtp),
                _ => None,
            })
            .max_by_key(|rtp| rtp.inbound.bytes_received);
        let sink = self.stats.lock().unwrap().clone();
        let mut result = json!(sink);
        let codec = rtp.and_then(|rtp| codec(&stats, &rtp.stream.codec_id));
        result["sid"] = json!(sid);
        result["identity"] = json!(self.identity);
        result["source"] = json!(self.media.key());
        result["codec"] = json!(codec);
        if let Some(rtp) = rtp {
            result["ssrc"] = json!(rtp.stream.ssrc);
            result["framesDecoded"] = json!(rtp.inbound.frames_decoded);
            result["packetsReceived"] = json!(rtp.received.packets_received);
            result["bytesReceived"] = json!(rtp.inbound.bytes_received);
            result["samplesReceived"] = json!(rtp.inbound.total_samples_received);
            result["decoderImplementation"] = json!(rtp.inbound.decoder_implementation);
            result["powerEfficientDecoder"] = json!(rtp.inbound.power_efficient_decoder);
        }
        Ok(result)
    }
}

fn subscribe(config: &Config, publication: &RemoteTrackPublication, peer: &RemoteParticipant) {
    let Some(media) = Media::from_source(publication.source()) else {
        return;
    };
    if config.allows(peer.identity().as_str(), media) {
        publication.set_subscribed(true);
        if media.dimension().is_some() {
            publication.set_video_quality(VideoQuality::Low);
        }
    }
}

fn codec<'a>(stats: &'a [RtcStats], id: &str) -> Option<&'a str> {
    stats.iter().find_map(|s| match s {
        RtcStats::Codec(codec) if codec.rtc.id == id => Some(codec.codec.mime_type.as_str()),
        _ => None,
    })
}

fn report(value: Value) -> io::Result<()> {
    let mut output = io::stdout().lock();
    writeln!(output, "{value}")?;
    output.flush()
}

async fn run() -> Result<(), &'static str> {
    let url = std::env::args().nth(1).ok_or("missing LiveKit URL")?;
    if !hardware_h264() {
        return Err("hardware H264 is unavailable");
    }
    let mut lines = io::BufReader::new(io::stdin()).lines();
    let config: Config = serde_json::from_str(
        &lines
            .next()
            .and_then(Result::ok)
            .ok_or("missing stdin configuration")?,
    )
    .map_err(|_| "invalid stdin configuration")?;
    let (commands, mut command) = mpsc::channel(8);
    std::thread::spawn(move || {
        for line in lines.map_while(Result::ok) {
            if commands.blocking_send(line).is_err() {
                break;
            }
        }
    });

    let runtime = LkRuntime::instance();
    let factory = runtime.pc_factory();
    factory.set_adm_recording_enabled(false);
    factory.set_adm_playout_enabled(false);
    let mut options = RoomOptions::default();
    options.auto_subscribe = false;
    options.dynacast = true;
    let mut audio = Vec::new();
    if config.publish {
        for screen in [false, true] {
            let (fixture, settings) =
                source::SyntheticAudio::new(screen, config.stereo_screen_audio);
            // Prepublish the Opus tracks so the SFU can resolve the microphone DTX
            // flag against its pending publication during the initial RTP offer.
            options
                .publish_tracks
                .push((fixture.track.clone(), settings));
            audio.push(fixture);
        }
    }
    let (room, mut events) = timeout(
        Duration::from_secs(10),
        Room::connect(&url, &config.token, options),
    )
    .await
    .map_err(|_| "room join timed out")?
    .map_err(|_| "room join failed")?;
    for participant in room.remote_participants().into_values() {
        for track in participant.track_publications().into_values() {
            subscribe(&config, &track, &participant);
        }
    }

    let result = media_loop(&room, &config, &mut events, &mut command, audio).await;
    let close = room.close().await.map_err(|_| "room close failed");
    result.and(close)
}

async fn media_loop(
    room: &Room,
    config: &Config,
    events: &mut mpsc::UnboundedReceiver<RoomEvent>,
    command: &mut mpsc::Receiver<String>,
    audio: Vec<source::SyntheticAudio>,
) -> Result<(), &'static str> {
    let mut senders = JoinSet::new();
    let mut submitted_samples = HashMap::new();
    for (audio, media) in audio
        .into_iter()
        .zip([Media::Microphone, Media::ScreenShareAudio])
    {
        submitted_samples.insert(media.key(), audio.submitted_samples.clone());
        senders.spawn(audio.run());
    }
    if config.publish {
        let origin = Instant::now();
        for profile in [RawVideoProfile::CAMERA, RawVideoProfile::SCREEN_BALANCED] {
            let video = timeout(Duration::from_secs(5), RawVideo::publish(room, profile))
                .await
                .map_err(|_| "video publish timed out")?
                .map_err(|_| "video publish failed")?;
            senders.spawn(source::video(video, origin));
        }
    }
    let local = room.local_participant();
    let publications: BTreeMap<_, _> = local
        .track_publications()
        .into_values()
        .filter_map(|p| Some((Media::from_source(p.source())?.key(), p.sid().to_string())))
        .collect();
    if config.publish && publications.len() != 4 {
        return Err("local media publications missing");
    }
    report(json!({
        "event": "ready", "pid": std::process::id(), "hardware": true, "tracks": publications,
        "singlePeerConnection": room.is_single_peer_connection_active(),
        "stereoScreenAudio": config.stereo_screen_audio,
    }))
    .map_err(|_| "stdout closed")?;
    let mut receivers = HashMap::new();
    loop {
        tokio::select! {
            event = events.recv() => match event {
                Some(RoomEvent::TrackPublished { publication, participant }) => {
                    subscribe(config, &publication, &participant);
                }
                Some(RoomEvent::TrackSubscribed { track, publication, participant }) => {
                    let Some(media) = Media::from_source(publication.source()) else { continue };
                    let identity = participant.identity().to_string();
                    if config.allows(&identity, media) {
                        if let Some(dimension) = media.dimension() {
                            publication.update_video_dimensions(dimension);
                        }
                        receivers.insert(publication.sid().to_string(), Received::attach(identity, media, track, config.stereo_screen_audio));
                    }
                }
                Some(RoomEvent::TrackUnsubscribed { publication, .. } | RoomEvent::TrackUnpublished { publication, .. }) => {
                    receivers.remove(publication.sid().as_str());
                }
                Some(RoomEvent::Disconnected { .. }) | None => return Err("room disconnected"),
                _ => {}
            },
            action = command.recv() => match action.as_deref() {
                Some("snapshot") => {
                    let value = timeout(Duration::from_secs(4), snapshot(room, &receivers, &submitted_samples))
                        .await.map_err(|_| "snapshot timed out")??;
                    report(value).map_err(|_| "stdout closed")?;
                }
                Some("stop") | None => break,
                _ => report(json!({ "event": "error", "code": "unknown-command" }))
                    .map_err(|_| "stdout closed")?,
            },
            task = senders.join_next(), if !senders.is_empty() => {
                return match task {
                    Some(Ok(Err(error))) => Err(error),
                    _ => Err("media sender stopped"),
                };
            }
        }
    }
    senders.shutdown().await;
    Ok(())
}

async fn snapshot(
    room: &Room,
    receivers: &HashMap<String, Received>,
    submitted_samples: &HashMap<&str, Arc<AtomicU64>>,
) -> Result<Value, &'static str> {
    let mut tracks = BTreeMap::new();
    for (sid, received) in receivers {
        tracks.insert(sid, received.snapshot(sid).await?);
    }
    let mut outbound_audio = Vec::new();
    let mut outbound_video = Vec::new();
    for publication in room.local_participant().track_publications().into_values() {
        let (Some(kind), Some(track)) = (
            Media::from_source(publication.source()),
            publication.track(),
        ) else {
            continue;
        };
        let stats = track
            .get_stats()
            .await
            .map_err(|_| "publisher stats failed")?;
        for stat in &stats {
            let RtcStats::OutboundRtp(v) = stat else {
                continue;
            };
            let value = json!({
                "sid": publication.sid().as_str(),
                "source": kind.key(),
                "kind": v.stream.kind,
                "ssrc": v.stream.ssrc,
                "codec": codec(&stats, &v.stream.codec_id),
                "packetsSent": v.sent.packets_sent,
                "bytesSent": v.sent.bytes_sent,
                "framesEncoded": v.outbound.frames_encoded,
                "width": v.outbound.frame_width,
                "height": v.outbound.frame_height,
                "rid": v.outbound.rid,
                "encoderImplementation": v.outbound.encoder_implementation,
                "powerEfficientEncoder": v.outbound.power_efficient_encoder,
                "samplesCaptured": submitted_samples.get(kind.key()).map(|samples| samples.load(Ordering::Relaxed)),
            });
            if v.stream.kind == "video" {
                outbound_video.push(value);
            } else if v.stream.kind == "audio" {
                outbound_audio.push(value);
            }
        }
    }
    Ok(json!({
        "event": "snapshot", "tracks": tracks,
        "outboundAudio": outbound_audio, "outboundVideo": outbound_video
    }))
}

#[tokio::main]
async fn main() {
    if let Err(code) = run().await {
        let _ = report(json!({ "event": "error", "code": code }));
        std::process::exit(1);
    }
}
