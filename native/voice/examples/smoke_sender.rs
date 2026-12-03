//! Synthetic lab publisher. Cargo examples are excluded from the desktop package.
#[path = "support/mixed_video.rs"]
mod mixed_video;

use livekit::{
    e2ee::{
        key_provider::{KeyDerivationAlgorithm, KeyProvider, KeyProviderOptions},
        E2eeOptions, EncryptionType,
    },
    options::TrackPublishOptions,
    prelude::*,
    webrtc::{
        audio_frame::AudioFrame,
        audio_source::{native::NativeAudioSource, AudioSourceOptions, RtcAudioSource},
    },
};
use std::{
    borrow::Cow,
    io::{self, BufRead},
    time::Duration,
};
use tokio::time::{interval, MissedTickBehavior};

async fn send() -> Result<(), Box<dyn std::error::Error>> {
    let mut args = std::env::args().skip(1);
    let url = args.next().ok_or("missing URL")?;
    let amplitude: i16 = args.next().map_or(Ok(1000), |value| value.parse())?;
    let mode = args.next();
    let encrypted = mode.as_deref() == Some("--encrypted");
    let dtx = mode.as_deref() == Some("--dtx");
    let mut input = io::BufReader::new(io::stdin());
    let mut token = String::new();
    input.read_line(&mut token)?;
    let mut options = RoomOptions::default();
    options.auto_subscribe = false;
    let provider = if encrypted {
        let mut line = String::new();
        input.read_line(&mut line)?;
        let key: [u8; 32] = serde_json::from_str(&line)?;
        let provider = KeyProvider::with_shared_key(
            KeyProviderOptions {
                key_derivation_algorithm: KeyDerivationAlgorithm::HKDF,
                ratchet_window_size: 0,
                ..Default::default()
            },
            key.to_vec(),
        );
        options.encryption = Some(E2eeOptions {
            encryption_type: EncryptionType::Gcm,
            key_provider: provider.clone(),
        });
        Some(provider)
    } else {
        None
    };
    let (commands, mut command) = tokio::sync::mpsc::unbounded_channel();
    std::thread::spawn(move || {
        for line in input.lines().map_while(Result::ok) {
            if commands.send(line).is_err() {
                break;
            }
        }
    });
    let source = NativeAudioSource::new(AudioSourceOptions::default(), 48_000, 1, 0);
    // The pinned SFU resolves the Opus answer's usedtx setting from the
    // pending publication matching the offer. Include the synthetic track
    // in the first offer so that lookup is available during negotiation.
    if dtx {
        options
            .publish_tracks
            .push((microphone(&source), audio_options(true)));
    }
    let (room, _events) = Room::connect(&url, token.trim(), options).await?;
    if mode.as_deref() == Some("--wait-publish") {
        println!("ready");
        if command.recv().await.as_deref() != Some("publish") {
            return Err("publication was not requested".into());
        }
    }
    let mut sid = if dtx {
        let publication = room
            .local_participant()
            .track_publications()
            .into_values()
            .find(|publi| publi.source() == TrackSource::Microphone)
            .ok_or("DTX microphone missing after join")?;
        let sid = publication.sid();
        println!("{sid}");
        sid
    } else {
        publish(&room, &source, false).await?
    };
    if encrypted {
        select_sender_key(&room, &sid, 0)?;
    }

    let mut capturing = true;
    let mut silent = false;
    let muted_samples = [0; 480];
    let mut tick = interval(Duration::from_millis(10));
    tick.set_missed_tick_behavior(MissedTickBehavior::Skip);
    let mut video: Option<mixed_video::SyntheticVideo> = None;
    let mut video_tick = interval(Duration::from_millis(100));
    video_tick.set_missed_tick_behavior(MissedTickBehavior::Skip);
    // 400 Hz and exactly four periods per frame, so frame boundaries are continuous.
    let samples: Vec<i16> = (0..480)
        .map(|i| (f32::from(amplitude) * (i as f32 * std::f32::consts::TAU / 120.0).sin()) as i16)
        .collect();
    loop {
        tokio::select! {
            message = command.recv() => {
                match message.as_deref() {
                    Some("tx-stats") => {
                        use livekit::webrtc::stats::RtcStats;
                        let stats = room.get_stats().await?;
                        let tx = stats.publisher_stats.iter().find_map(|s| match s {
                            RtcStats::OutboundRtp(v) if v.stream.kind == "audio" => Some(v),
                            _ => None,
                        }).ok_or("audio sender stats missing")?;
                        let codec = stats.publisher_stats.iter().find_map(|s| match s {
                            RtcStats::Codec(v) if v.rtc.id == tx.stream.codec_id => Some(&v.codec),
                            _ => None,
                        });
                        println!("{}", serde_json::json!({
                            "packets": tx.sent.packets_sent, "bytes": tx.sent.bytes_sent,
                            "codec": codec.map(|v| &v.mime_type), "fmtp": codec.map(|v| &v.sdp_fmtp_line)
                        }));
                    }
                    Some(action @ ("mute" | "unmute")) => {
                        let publication = room.local_participant().get_track_publication(&sid)
                            .ok_or("audio publication missing")?;
                        capturing = action == "unmute";
                        if capturing { publication.unmute(); } else { publication.mute(); }
                        // Commands and capture_frame run on this one task. Once
                        // mute is acknowledged no new frame can enter the source.
                        println!("{action}");
                    }
                    Some(action @ ("silence" | "tone")) => {
                        silent = action == "silence";
                        println!("{action}");
                    }
                    Some("republish") => {
                        room.local_participant().unpublish_track(&sid).await?;
                        sid = publish(&room, &source, dtx).await?;
                        if let Some(keys) = &provider {
                            select_sender_key(&room, &sid, keys.get_latest_key_index())?;
                        }
                    }
                    Some(line) if encrypted && line.starts_with("rotate ") => {
                        let (index, key): (i32, [u8; 32]) = serde_json::from_str(&line[7..])?;
                        let keys = provider.as_ref().ok_or("missing provider")?;
                        if !keys.set_shared_key(key.to_vec(), index) {
                            return Err("invalid key index".into());
                        }
                        select_sender_key(&room, &sid, index)?;
                        if let Some(video) = &video {
                            select_sender_key(&room, &video.sid, index)?;
                        }
                        println!("rotated");
                    }
                    Some(line) if line.starts_with("video ") && video.is_none() => {
                        let (kind, frame): (String, Vec<u8>) = serde_json::from_str(&line[6..])?;
                        let source_kind = match kind.as_str() {
                            "camera" => TrackSource::Camera,
                            "screen" => TrackSource::Screenshare,
                            _ => return Err("unknown video source".into()),
                        };
                        let new_video = mixed_video::SyntheticVideo::publish(&room, source_kind, frame).await?;
                        if let Some(keys) = &provider {
                            select_sender_key(&room, &new_video.sid, keys.get_latest_key_index())?;
                        }
                        println!("{}", new_video.sid);
                        video = Some(new_video);
                    }
                    Some("stop-video") => {
                        if let Some(video) = video.take() {
                            room.local_participant().unpublish_track(&video.sid).await?;
                        }
                        println!("video-stopped");
                    }
                    _ => break,
                }
            }
            _ = tick.tick(), if capturing => source.capture_frame(&AudioFrame {
                data: Cow::Borrowed(if silent { &muted_samples } else { samples.as_slice() }), sample_rate: 48_000, num_channels: 1, samples_per_channel: 480,
            }).await?,
            _ = video_tick.tick(), if video.is_some() => {
                if let Some(video) = &video { video.tick(); }
            }
        }
    }
    room.close().await?;
    Ok(())
}

fn select_sender_key(room: &Room, sid: &TrackSid, index: i32) -> Result<(), &'static str> {
    let cryptors = room.e2ee_manager().frame_cryptors();
    let cryptor = cryptors
        .get(&(room.local_participant().identity(), sid.clone()))
        .ok_or("sender cryptor missing")?;
    if !cryptor.enabled() {
        return Err("sender cryptor disabled");
    }
    cryptor.set_key_index(index);
    Ok(())
}

fn microphone(source: &NativeAudioSource) -> LocalTrack {
    LocalTrack::Audio(LocalAudioTrack::create_audio_track(
        "native-voice-smoke",
        RtcAudioSource::Native(source.clone()),
    ))
}

fn audio_options(dtx: bool) -> TrackPublishOptions {
    TrackPublishOptions {
        source: TrackSource::Microphone,
        dtx,
        ..Default::default()
    }
}

async fn publish(room: &Room, source: &NativeAudioSource, dtx: bool) -> RoomResult<TrackSid> {
    let publication = room
        .local_participant()
        .publish_track(microphone(source), audio_options(dtx))
        .await?;
    let sid = publication.sid();
    println!("{sid}");
    Ok(sid)
}

#[tokio::main]
async fn main() {
    std::panic::set_hook(Box::new(|_| eprintln!("smoke sender panic")));
    if send().await.is_err() {
        eprintln!("smoke sender failed");
        std::process::exit(1);
    }
}
