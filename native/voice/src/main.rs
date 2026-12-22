mod audio;
mod browser_playout;
mod device_worker;
mod media_snapshot;
mod mixed_video;
mod owner_capture;
mod parent;
mod private_call;
mod protocol;
mod stats;
mod subscription_watch;

use audio::Output;
use device_worker::{DeviceWorker, PROBE_TIMEOUT};
use livekit::prelude::*;
use protocol::{Frame, VERSION};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    collections::{HashMap, HashSet},
    io::{self, Write},
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use tokio::{
    sync::mpsc,
    time::{interval, timeout, MissedTickBehavior},
};
use voiceroom_voice::media_publish::hardware_h264;

type Reply = Result<Value, &'static str>;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Join {
    url: String,
    token: String,
    #[serde(default)]
    tracks: HashSet<String>,
    #[serde(default)]
    output_device: Option<String>,
    #[serde(default = "initial_mute")]
    muted: bool,
    #[serde(default)]
    volumes: HashMap<String, f64>,
    #[serde(default = "unity")]
    master_volume: f64,
}

fn unity() -> f64 {
    1.0
}

fn initial_mute() -> bool {
    true
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Subscriptions {
    tracks: HashSet<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Mute {
    muted: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Device {
    output_device: Option<String>,
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Update {
    #[serde(default, deserialize_with = "updated")]
    tracks: Option<HashSet<String>>,
    #[serde(default, deserialize_with = "updated")]
    muted: Option<bool>,
    #[serde(default, deserialize_with = "updated")]
    output_device: Option<Option<String>>,
    #[serde(default, deserialize_with = "updated")]
    volumes: Option<HashMap<String, f64>>,
    #[serde(default, deserialize_with = "updated")]
    master_volume: Option<f64>,
}

fn updated<'de, D, T>(deserializer: D) -> Result<Option<T>, D::Error>
where
    D: serde::Deserializer<'de>,
    T: Deserialize<'de>,
{
    T::deserialize(deserializer).map(Some)
}

#[derive(Clone, Copy, PartialEq)]
enum Mode {
    Receive,
    Owner,
    Private,
}

struct Session {
    browser: Option<Arc<browser_playout::Playout>>,
    video: Option<mixed_video::Worker>,
    private: Option<private_call::PrivateCall>,
    owner: Option<owner_capture::Owner>,
    room: Arc<Room>,
    events: mpsc::UnboundedReceiver<RoomEvent>,
    device: DeviceWorker,
    device_state: Value,
    tracks: HashSet<String>,
    stats: stats::ReceiverStats,
    watch: subscription_watch::SubscriptionWatch,
    volumes: HashMap<String, f64>,
    master_volume: f64,
}

impl Session {
    async fn connect(
        join: Join,
        device: &DeviceWorker,
        private: Option<private_call::PrivateCall>,
        dynacast: bool,
    ) -> Result<Self, &'static str> {
        if private.is_some() && (!join.muted || !join.tracks.is_empty()) {
            return Err("bad-payload");
        }
        validate_tracks(&join.tracks)?;
        validate_volumes(Some(&join.volumes), Some(join.master_volume))?;
        if join.token.is_empty()
            || join.token.len() > 16384
            || join.url.len() > 4096
            || !(join.url.starts_with("ws://") || join.url.starts_with("wss://"))
        {
            return Err("bad-payload");
        }
        let selected = join.output_device;
        let device_state = device.call(move |slot| {
            let output = Output::new(selected)?;
            let state = output.state();
            *slot = Some(output);
            Ok(state)
        })?;
        let mut options = RoomOptions::default();
        options.auto_subscribe = false;
        options.dynacast = dynacast;
        options.encryption = private.as_ref().map(private_call::PrivateCall::options);
        let connected = timeout(
            Duration::from_secs(10),
            Room::connect(&join.url, &join.token, options),
        )
        .await
        .map_err(|_| "join-timeout")
        .and_then(|result| result.map_err(|_| "join-failed"));
        let (room, events) = match connected {
            Ok(connected) => connected,
            Err(error) => {
                device.close_output()?;
                return Err(error);
            }
        };
        let mut session = Self {
            browser: None,
            video: None,
            private,
            owner: None,
            room: Arc::new(room),
            events,
            device: device.clone(),
            device_state,
            tracks: join.tracks,
            stats: stats::ReceiverStats::default(),
            watch: subscription_watch::SubscriptionWatch::default(),
            volumes: join.volumes,
            master_volume: join.master_volume,
        };
        session.reconcile();
        if !join.muted {
            session.update(Update {
                muted: Some(false),
                ..Update::default()
            })?;
        }
        Ok(session)
    }

    fn suspend_private(&mut self) -> Result<(), &'static str> {
        if let Some(private) = &mut self.private {
            if let Some(route) = &self.browser {
                route.stop();
            }
            if let Some(owner) = &mut self.owner {
                owner.silence(&self.device)?;
            }
            private.suspend(&self.room);
            self.device_state = self.device.with_output(|output| {
                output.end_browser_playout();
                output.mute();
                Ok(output.state())
            })?;
            self.reconcile();
        }
        Ok(())
    }

    // Whether this is a microphone the client asked to hear.
    fn wants(&self, participant: &RemoteParticipant, publication: &RemoteTrackPublication) -> bool {
        let identity = self.room.local_participant().identity();
        let canonical = identity
            .as_str()
            .split_once("#voice.")
            .or_else(|| identity.as_str().split_once("#owner."))
            .map(|(peer, _)| peer);
        let remote_identity = participant.identity();
        let is_self =
            canonical.is_some() && canonical == remote_identity.as_str().split('#').next();
        !is_self
            && self
                .private
                .as_ref()
                .is_none_or(|call| call.permits(&self.room, participant, publication))
            && publication.kind() == TrackKind::Audio
            && publication.source() == TrackSource::Microphone
            && self.tracks.contains(publication.sid().as_str())
    }

    fn reconcile(&self) {
        let mut subscriptions = Vec::new();
        for participant in self.room.remote_participants().into_values() {
            for publication in participant.track_publications().into_values() {
                let sid = publication.sid();
                let desired = self.wants(&participant, &publication);
                if let Some(RemoteTrack::Audio(track)) = publication.track() {
                    let authenticated = self.private.as_ref().is_none_or(|p| {
                        p.authenticated_receiver(&self.room, &participant, &publication, desired)
                    });
                    let gain = if desired && authenticated {
                        self.volumes
                            .get(sid.as_str())
                            .copied()
                            .unwrap_or_else(unity)
                            * self.master_volume
                    } else {
                        // Unsubscribe is asynchronous. Silence any old track immediately.
                        0.0
                    };
                    track.rtc_track().set_remote_volume(gain);
                }
                let retain = !desired
                    && self.tracks.contains(sid.as_str())
                    && self.private.as_ref().is_some_and(|p| {
                        p.retains_receiver(&self.room, &participant, &publication)
                    });
                let subscribed = (desired || retain) && !self.watch.holds(sid.as_str());
                if subscribed != publication.is_desired() {
                    subscriptions.push((publication, subscribed));
                }
            }
        }
        for (publication, desired) in subscriptions {
            publication.set_subscribed(desired);
        }
    }

    fn should_render(&self) -> bool {
        self.room.connection_state() == ConnectionState::Connected
            && self
                .private
                .as_ref()
                .is_none_or(|call| call.activated(&self.room))
            && (self.browser.as_ref().is_some_and(|route| route.running())
                || (!self.tracks.is_empty()
                    && self.room.remote_participants().into_values().any(|peer| {
                        peer.track_publications().into_values().any(|publication| {
                            publication.is_desired()
                                && publication.track().is_some()
                                && self.tracks.contains(publication.sid().as_str())
                                && self.private.as_ref().is_none_or(|p| {
                                    p.authenticated_receiver(&self.room, &peer, &publication, true)
                                })
                        })
                    })))
    }

    // Requested audio that WebRTC cannot play is a subscription problem, which
    // the output device cannot fix. Runs once per stats sample.
    fn watch_subscriptions(
        &mut self,
        playout: subscription_watch::Playout,
    ) -> subscription_watch::Verdict {
        let judged = self.room.connection_state() == ConnectionState::Connected
            && self
                .private
                .as_ref()
                .is_none_or(|call| call.activated(&self.room));
        if !judged {
            let changed = self.watch.reset();
            if changed {
                self.reconcile();
            }
            return subscription_watch::Verdict::default();
        }
        let mut wanted = Vec::new();
        for participant in self.room.remote_participants().into_values() {
            for publication in participant.track_publications().into_values() {
                if !self.wants(&participant, &publication) {
                    continue;
                }
                let track = match publication.track() {
                    Some(RemoteTrack::Audio(track)) => Some(track),
                    _ => None,
                };
                wanted.push(subscription_watch::Wanted {
                    sid: publication.sid().to_string(),
                    attached: track.is_some(),
                    muted: publication.is_muted(),
                    stream: track.is_some_and(|track| self.stats.receives(&track.rtc_track().id())),
                });
            }
        }
        let verdict = self.watch.observe(&wanted, playout, Instant::now());
        if verdict.changed {
            self.reconcile();
        }
        verdict
    }

    fn reported_device(&self) -> Value {
        let mut state = self.device_state.clone();
        if let Some(owner) = &self.owner {
            state["captureEnabled"] = owner.capturing().into();
            state["captureInitialized"] = owner.capturing().into();
        }
        state
    }

    fn transport(&self) -> Value {
        let state = match self.room.connection_state() {
            ConnectionState::Connected => "connected",
            ConnectionState::Reconnecting => "reconnecting",
            ConnectionState::Disconnected => "disconnected",
        };
        json!({ "state": state })
    }

    // Counts only: how far the requested tracks got, as the SDK sees them. What
    // WebRTC itself holds is counted from its stats report.
    fn track_counts(&self) -> Value {
        let (mut desired, mut attached) = (0_usize, 0_usize);
        for participant in self.room.remote_participants().into_values() {
            for publication in participant.track_publications().into_values() {
                if self.tracks.contains(publication.sid().as_str()) {
                    desired += usize::from(publication.is_desired());
                    attached +=
                        usize::from(matches!(publication.track(), Some(RemoteTrack::Audio(_))));
                }
            }
        }
        json!({
            "requestedTracks": self.tracks.len(),
            "desiredTracks": desired,
            "attachedTracks": attached
        })
    }

    async fn stats(&mut self, mut device_health: Value) -> Reply {
        let sampled = Instant::now();
        let stats = timeout(Duration::from_millis(750), self.room.get_stats())
            .await
            .map_err(|_| "stats-timeout")?
            .map_err(|_| "stats-failed")?;
        let mut sample = self
            .stats
            .sample([&stats.subscriber_stats, &stats.publisher_stats]);
        if let Some(age) = device_health["lastRenderPullAgeMs"].as_u64() {
            device_health["lastRenderPullAgeMs"] =
                (age + sampled.elapsed().as_millis() as u64).into();
        }
        let counts = self.track_counts();
        if let (Value::Object(fields), Value::Object(health), Value::Object(counts)) =
            (&mut sample, device_health, counts)
        {
            fields.extend(health);
            fields.extend(counts);
        }
        Ok(sample)
    }

    fn update(&mut self, update: Update) -> Reply {
        if let Some(tracks) = &update.tracks {
            validate_tracks(tracks)?;
        }
        validate_volumes(update.volumes.as_ref(), update.master_volume)?;
        let browser = self
            .browser
            .as_ref()
            .filter(|route| route.running())
            .cloned();
        let changing_output = update.output_device.is_some() || update.muted.is_some();
        if changing_output {
            if let Some(route) = &browser {
                route.mute(true);
            }
        }
        if let (Some(private), Some(muted)) = (&mut self.private, update.muted) {
            private.output_requested = !muted;
        }
        if update.muted == Some(true) {
            self.device_state = self.device.with_output(|output| {
                output.mute();
                Ok(output.state())
            })?;
        }
        let reconcile =
            update.tracks.is_some() || update.volumes.is_some() || update.master_volume.is_some();
        if let Some(tracks) = update.tracks {
            self.tracks = tracks;
        }
        if let Some(volumes) = update.volumes {
            self.volumes = volumes;
        }
        if let Some(master_volume) = update.master_volume {
            self.master_volume = master_volume;
            if self.private.is_some() {
                if let Some(route) = &browser {
                    route.set_gain(master_volume);
                }
            }
        }
        if reconcile {
            self.reconcile();
        }
        let unmute =
            update.muted == Some(false) && (self.private.is_none() || self.should_render());
        if update.output_device.is_some() || unmute {
            let render = self.should_render();
            let qualify = browser.is_some();
            self.device_state = self.device.with_output(move |output| {
                if let Some(device) = update.output_device {
                    output.set_device(device, render);
                }
                if unmute {
                    output.unmute(render);
                }
                if qualify {
                    output.qualify_browser_playout()?;
                }
                Ok(output.state())
            })?;
        }
        if changing_output {
            if let Some(route) = browser {
                route.mute(self.device_state["muted"] == true);
            }
        }
        Ok(self.reported_device())
    }

    fn sync_private_output(&mut self) -> Result<(), &'static str> {
        let Some(private) = &self.private else {
            return Ok(());
        };
        let play = private.output_requested && self.should_render();
        if self.device_state["muted"] == play {
            let qualify = self.browser.as_ref().is_some_and(|route| route.running());
            if !play {
                if let Some(route) = &self.browser {
                    route.mute(true);
                }
            }
            self.device_state = self.device.with_output(move |output| {
                if play {
                    output.unmute(true);
                    if qualify {
                        output.qualify_browser_playout()?;
                    }
                } else {
                    output.mute();
                }
                Ok(output.state())
            })?;
            if let Some(route) = &self.browser {
                route.mute(!play);
            }
        }
        Ok(())
    }

    async fn close(mut self) -> Reply {
        if let Some(route) = self.browser.take() {
            route.stop();
        }
        self.video.take();
        if self.private.is_some() {
            self.suspend_private()?;
        } else if let Some(owner) = &mut self.owner {
            owner.silence(&self.device)?;
        }
        self.device.close_output()?;
        timeout(Duration::from_secs(2), self.room.close())
            .await
            .map_err(|_| "leave-timeout")?
            .map_err(|_| "leave-failed")?;
        Ok(json!({}))
    }
}

fn valid_sid(sid: &str) -> bool {
    sid.strip_prefix("TR_").is_some_and(|id| {
        (1..=125).contains(&id.len())
            && id
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
    })
}

fn validate_tracks(tracks: &HashSet<String>) -> Result<(), &'static str> {
    if tracks.len() > 128 || tracks.iter().any(|sid| !valid_sid(sid)) {
        return Err("bad-payload");
    }
    Ok(())
}

fn validate_volumes(
    volumes: Option<&HashMap<String, f64>>,
    master: Option<f64>,
) -> Result<(), &'static str> {
    let valid_gain = |gain| (0.0..=2.0).contains(&gain);
    if master.is_some_and(|gain| !valid_gain(gain))
        || volumes.is_some_and(|volumes| {
            volumes.len() > 128
                || volumes
                    .iter()
                    .any(|(sid, gain)| !valid_sid(sid) || !valid_gain(*gain))
        })
    {
        return Err("bad-payload");
    }
    Ok(())
}

fn decode<T: serde::de::DeserializeOwned>(value: Value) -> Result<T, &'static str> {
    serde_json::from_value(value).map_err(|_| "bad-payload")
}

fn empty(value: &Value) -> Result<(), &'static str> {
    if value.as_object().is_some_and(serde_json::Map::is_empty) {
        Ok(())
    } else {
        Err("bad-payload")
    }
}

async fn handle(
    session: &mut Option<Session>,
    device: &DeviceWorker,
    kind: &str,
    payload: Value,
    mode: Mode,
    secret: Option<private_call::Secret>,
    raw_video: bool,
) -> Reply {
    let owner_mode = mode != Mode::Receive;
    match kind {
        "ping" => {
            empty(&payload)?;
            Ok(json!({}))
        }
        "list-inputs" if owner_mode => {
            empty(&payload)?;
            device.call(|_| audio::list_inputs())
        }
        "list-outputs" => {
            empty(&payload)?;
            device.call(|_| audio::list_outputs())
        }
        "update" => session
            .as_mut()
            .ok_or("not-joined")?
            .update(decode(payload)?),
        "owner-join" | "private-join"
            if (kind == "owner-join" && mode == Mode::Owner)
                || (kind == "private-join" && mode == Mode::Private) =>
        {
            if session.is_some() {
                return Err("already-joined");
            }
            let mut fields = payload;
            let (private, owner) = if mode == Mode::Private {
                let (private, owner) = private_call::PrivateCall::from_join(&mut fields)?;
                (Some(private), owner)
            } else {
                (None, owner_capture::Owner::from_join(&mut fields)?)
            };
            let mut joined = Session::connect(decode(fields)?, device, private, raw_video).await?;
            if !owner.matches(&joined.room)
                || (mode == Mode::Owner && !owner_capture::Owner::readonly_bootstrap(&joined.room))
                || joined
                    .private
                    .as_ref()
                    .is_some_and(|p| !p.bootstrap(&joined.room))
            {
                joined.close().await?;
                return Err("owner-mismatch");
            }
            let receipt = owner.receipt();
            if mode == Mode::Owner {
                joined.video = Some(mixed_video::Worker::default());
            }
            joined.owner = Some(owner);
            *session = Some(joined);
            Ok(receipt)
        }
        "private-snapshot" if mode == Mode::Private => {
            empty(&payload)?;
            let joined = session.as_ref().ok_or("not-joined")?;
            Ok(joined
                .private
                .as_ref()
                .ok_or("not-joined")?
                .snapshot(&joined.room))
        }
        "private-attribute" | "private-key" if mode == Mode::Private => {
            let joined = session.as_mut().ok_or("not-joined")?;
            // Close the capture and render paths before changing either half of the transcript.
            joined.suspend_private()?;
            let private = joined.private.as_mut().ok_or("not-joined")?;
            if kind == "private-key" {
                let receipt = private.install(
                    &joined.room,
                    decode(payload)?,
                    secret.ok_or("bad-payload")?,
                )?;
                joined.reconcile();
                Ok(receipt)
            } else {
                private.publish(&joined.room, decode(payload)?).await
            }
        }
        "owner-arm" if owner_mode => {
            empty(&payload)?;
            let joined = session.as_mut().ok_or("not-joined")?;
            if let Some(private) = &joined.private {
                private.wait_for_activation(&joined.room).await?;
            }
            let receipt = joined
                .owner
                .as_mut()
                .ok_or("not-owner")?
                .arm(&joined.room)
                .await?;
            if let Some(private) = &joined.private {
                private.select_sender(&joined.room)?;
            }
            Ok(receipt)
        }
        #[cfg(feature = "receive-test")]
        "test-owner-tx" if mode == Mode::Owner => {
            empty(&payload)?;
            let joined = session.as_ref().ok_or("not-joined")?;
            owner_capture::test_tx(&joined.room).await
        }
        "owner-processing" if owner_mode => {
            let joined = session.as_mut().ok_or("not-joined")?;
            joined
                .owner
                .as_mut()
                .ok_or("not-owner")?
                .configure(decode(payload)?)
        }
        "owner-mic" if owner_mode => {
            let request: owner_capture::MicIntent = decode(payload)?;
            let joined = session.as_mut().ok_or("not-joined")?;
            if request.enabled {
                if let Some(private) = &joined.private {
                    if !private.activated(&joined.room) {
                        joined
                            .owner
                            .as_mut()
                            .ok_or("not-owner")?
                            .silence(&joined.device)?;
                        return Err("private-agreement");
                    }
                    if let Err(code) = private.select_sender(&joined.room) {
                        joined.suspend_private()?;
                        return Err(code);
                    }
                }
            }
            joined
                .owner
                .as_mut()
                .ok_or("not-owner")?
                .mic(request, &joined.room, &joined.device)
        }
        "owner-snapshot" if owner_mode => {
            empty(&payload)?;
            let joined = session.as_mut().ok_or("not-joined")?;
            joined
                .owner
                .as_mut()
                .ok_or("not-owner")?
                .snapshot(&joined.room)
        }
        "join" if !owner_mode => {
            if session.is_some() {
                return Err("already-joined");
            }
            let joined = Session::connect(decode(payload)?, device, None, false).await?;
            let state = joined.reported_device();
            *session = Some(joined);
            Ok(state)
        }
        "leave" | "shutdown" => {
            empty(&payload)?;
            match session.take() {
                Some(joined) => joined.close().await,
                None => Ok(json!({})),
            }
        }
        "subscriptions" => {
            let request: Subscriptions = decode(payload)?;
            validate_tracks(&request.tracks)?;
            let joined = session.as_mut().ok_or("not-joined")?;
            joined.tracks = request.tracks;
            joined.reconcile();
            Ok(json!({}))
        }
        "output-mute" => {
            let request: Mute = decode(payload)?;
            session.as_mut().ok_or("not-joined")?.update(Update {
                muted: Some(request.muted),
                ..Update::default()
            })
        }
        "output-device" => {
            let request: Device = decode(payload)?;
            session.as_mut().ok_or("not-joined")?.update(Update {
                output_device: Some(request.output_device),
                ..Update::default()
            })
        }
        _ => Err("unknown-command"),
    }
}

fn emit(
    out: &Arc<Mutex<impl Write>>,
    epoch: &str,
    id: u32,
    kind: &str,
    payload: Value,
) -> io::Result<()> {
    protocol::write(
        &mut *out.lock().map_err(|_| io::Error::other("output closed"))?,
        &Frame {
            v: VERSION,
            epoch: epoch.into(),
            id,
            kind: kind.into(),
            payload,
        },
    )
}

async fn run(
    epoch: &str,
    mode: Mode,
    raw_video: bool,
    writer: impl Write + Send + 'static,
) -> io::Result<()> {
    let owner_mode = mode != Mode::Receive;
    if mode == Mode::Private {
        private_call::enable_private_frames();
    }
    if owner_mode {
        owner_capture::enable_processing();
    }
    let browser = Arc::new(browser_playout::Playout::default());
    if owner_mode {
        browser_playout::enable();
    }
    let output = Arc::new(Mutex::new(writer));
    let device = DeviceWorker::new()?;
    let mut capabilities = json!({ "receive": true, "capture": owner_mode, "publish": owner_mode, "outputSelection": true });
    if mode == Mode::Private {
        capabilities["privateVersion"] = 1.into();
        capabilities["privatePlayoutVersion"] = 1.into();
    } else if owner_mode {
        capabilities["ownerVersion"] = 2.into();
        capabilities["browserPlayoutVersion"] = 1.into();
        if raw_video {
            capabilities["rawVideoVersion"] = 1.into();
            capabilities["rawVideoDemandVersion"] = 1.into();
        }
    }
    emit(
        &output,
        epoch,
        0,
        "hello",
        json!({
            "helperVersion": env!("CARGO_PKG_VERSION"),
            "capabilities": capabilities,
        }),
    )?;
    emit(
        &output,
        epoch,
        0,
        "ready",
        json!({ "captureInitialized": false }),
    )?;

    let (tx, mut rx) = mpsc::channel(16);
    let replies = Arc::clone(&output);
    let input_epoch = epoch.to_owned();
    let input_device = device.clone();
    let input_browser = browser.clone();
    std::thread::spawn(move || {
        let mut input = io::stdin().lock();
        loop {
            match mixed_video::read(
                &mut input,
                mode == Mode::Owner,
                mode == Mode::Private,
                raw_video,
            ) {
                Ok(Some((frame, mut bytes))) => {
                    if mode == Mode::Private
                        && frame.kind == "private-playout-stop"
                        && frame.v == VERSION
                        && frame.epoch == input_epoch
                        && frame.id != 0
                        && empty(&frame.payload).is_ok()
                    {
                        // Stop the render path even if SDK stats currently
                        // block the command loop. The loop acknowledges reset.
                        input_browser.mute(true);
                    }
                    // Stats, SDK and device operations can block the command loop.
                    // Once the first packet qualifies the endpoint, the producer
                    // only copies into a fixed mixer ring and acknowledges it.
                    if matches!(frame.kind.as_str(), "owner-playout" | "private-playout")
                        && frame.v == VERSION
                        && frame.epoch == input_epoch
                        && frame.id != 0
                        && input_browser.running()
                    {
                        let (kind, reply) = match input_browser.push(frame.payload, &bytes) {
                            Ok(data) => ("response", json!({"command":frame.kind,"data":data})),
                            Err(code) => ("error", json!({"command":frame.kind,"code":code})),
                        };
                        if mode == Mode::Private {
                            protocol::erase(&mut bytes);
                        }
                        if emit(&replies, &input_epoch, frame.id, kind, reply).is_err() {
                            break;
                        }
                        continue;
                    }
                    if input_device.is_busy()
                        && frame.kind == "ping"
                        && frame.v == VERSION
                        && frame.epoch == input_epoch
                        && frame.id != 0
                        && empty(&frame.payload).is_ok()
                    {
                        if emit(
                            &replies,
                            &input_epoch,
                            frame.id,
                            "response",
                            json!({
                                "command": "ping", "data": {}
                            }),
                        )
                        .is_err()
                        {
                            break;
                        }
                        continue;
                    }
                    // Counted here, ahead of the queue, and uncounted when served.
                    owner_capture::command_queued(&frame, &input_epoch);
                    let secret = if mode == Mode::Private && frame.kind == "private-key" {
                        match private_call::Secret::read(&mut input) {
                            Ok(key) => Some(key),
                            Err(code) => {
                                let _ = tx.blocking_send(Err(code));
                                break;
                            }
                        }
                    } else {
                        None
                    };
                    if tx.blocking_send(Ok((frame, bytes, secret))).is_err() {
                        break;
                    }
                }
                Ok(None) => break,
                Err(code) => {
                    let _ = tx.blocking_send(Err(code));
                    break;
                }
            }
        }
    });

    let mut session: Option<Session> = None;
    let mut tick = interval(Duration::from_secs(1));
    tick.set_missed_tick_behavior(MissedTickBehavior::Skip);
    tick.tick().await;
    loop {
        tokio::select! {
            request = rx.recv() => {
                let Some(request) = request else { break };
                let (frame, mut bytes, secret) = match request {
                    Ok(frame) => frame,
                    Err(code) => {
                        emit(&output, epoch, 0, "fault", json!({ "code": code }))?;
                        break;
                    }
                };
                let shutdown = frame.kind == "shutdown" && empty(&frame.payload).is_ok();
                owner_capture::command_dequeued(&frame, epoch);
                if mode == Mode::Owner && frame.v == VERSION && frame.epoch == epoch && frame.id != 0 && mixed_video::command(&frame.kind) {
                    if mixed_video::raw_command(&frame.kind) && !raw_video {
                        emit(&output, epoch, frame.id, "error", json!({
                            "command":frame.kind,"code":"video-hardware-unavailable"
                        }))?;
                        continue;
                    }
                    if let Some(joined) = &mut session {
                        if let Some(video) = &mut joined.video {
                            video.dispatch(joined.room.clone(), frame, bytes, output.clone())?;
                            continue;
                        }
                    }
                    emit(&output, epoch, frame.id, "error", json!({"command":frame.kind,"code":"not-owner"}))?;
                    continue;
                }
                let result = if frame.v != VERSION { Err("version-mismatch") }
                    else if frame.epoch != epoch { Err("stale-epoch") }
                    else if frame.id == 0 { Err("bad-id") }
                    else if (frame.kind == "owner-playout" && mode == Mode::Owner)
                        || (frame.kind == "private-playout" && mode == Mode::Private) {
                        browser.first(session.as_mut(), frame.payload, &bytes)
                    }
                    else if frame.kind == "private-playout-stop" && mode == Mode::Private {
                        empty(&frame.payload).and_then(|_| {
                            browser.stop();
                            if let Some(joined) = &mut session {
                                joined.device.with_output(|output| {
                                    output.end_browser_playout();
                                    Ok(())
                                })?;
                                joined.sync_private_output()?;
                            }
                            Ok(json!({}))
                        })
                    }
                    else { handle(&mut session, &device, &frame.kind, frame.payload, mode, secret, raw_video).await };
                if mode == Mode::Private && frame.kind == "private-playout" { protocol::erase(&mut bytes); }
                if result.is_ok() && matches!(frame.kind.as_str(), "owner-join" | "private-join") {
                    session.as_mut().unwrap().browser = Some(browser.clone());
                }
                let device_timed_out = matches!(result, Err(PROBE_TIMEOUT));
                let failed_arm = frame.kind == "owner-arm" && matches!(result, Err("publish-failed" | "publish-timeout"));
                let successful = result.is_ok();
                let command = match frame.kind.as_str() {
                    #[cfg(feature = "receive-test")]
                    "test-owner-tx" if mode == Mode::Owner => Some(frame.kind.as_str()),
                    "private-join" | "private-attribute" | "private-key" | "private-snapshot" if mode == Mode::Private => Some(frame.kind.as_str()),
                    "owner-join" | "owner-arm" | "owner-mic" | "owner-snapshot" | "list-inputs" | "owner-processing" if owner_mode => Some(frame.kind.as_str()),
                    "owner-playout" if mode == Mode::Owner => Some(frame.kind.as_str()),
                    "private-playout" | "private-playout-stop" if mode == Mode::Private => Some(frame.kind.as_str()),
                    "join" | "leave" | "shutdown" | "subscriptions" | "output-mute" | "output-device" | "ping"
                    | "list-outputs" | "update" => Some(frame.kind.as_str()),
                    _ => None,
                };
                let valid_request = frame.v == VERSION && frame.epoch == epoch && frame.id != 0;
                match result {
                    Ok(data) => emit(&output, epoch, frame.id, "response", json!({ "command": command, "data": data }))?,
                    Err(code) => emit(&output, epoch, frame.id, "error", json!({ "command": command, "code": code }))?,
                }
                if failed_arm {
                    // A publication can reach the SFU after a lost response. Retire
                    // this owner before allowing another publication attempt.
                    emit(&output, epoch, 0, "fault", json!({ "code": "owner-reconnect" }))?;
                    break;
                }
                if device_timed_out {
                    // A driver may still be inside COM or WebRTC. Process exit
                    // retires that thread without reusing its late result.
                    emit(&output, epoch, 0, "fault", json!({ "code": PROBE_TIMEOUT }))?;
                    std::process::exit(1);
                }
                if valid_request && (shutdown || (mode == Mode::Private && frame.kind == "leave")) { break; }
                if successful && frame.kind == "leave" {
                    emit(&output, epoch, 0, "transport", json!({ "state": "disconnected" }))?;
                }
                if let Some(joined) = &mut session {
                    match frame.kind.as_str() {
                        "owner-join" | "private-join" | "join" if successful => {
                            if let Some(private) = &joined.private {
                                emit(&output, epoch, 0, "private-peer", private.snapshot(&joined.room))?;
                            }
                            if let Some(owner) = &mut joined.owner {
                                match owner.snapshot(&joined.room) {
                                    Ok(snapshot) => emit(&output, epoch, 0, "owner-media", snapshot)?,
                                    Err(code) => {
                                        emit(&output, epoch, 0, "fault", json!({ "code": code }))?;
                                        break;
                                    }
                                }
                            }
                            emit(&output, epoch, 0, "transport", joined.transport())?;
                            emit(&output, epoch, 0, "media-ready", json!({ "captureInitialized": false }))?;
                            emit(&output, epoch, 0, "device", joined.reported_device())?;
                        }
                        "output-mute" | "output-device" | "update" | "owner-mic" if successful => {
                            if frame.kind == "owner-mic" {
                                if let Some(owner) = &mut joined.owner {
                                    match owner.snapshot(&joined.room) {
                                        Ok(snapshot) => emit(&output, epoch, 0, "owner-media", snapshot)?,
                                        Err(code) => {
                                            emit(&output, epoch, 0, "fault", json!({ "code": code }))?;
                                            break;
                                        }
                                    }
                                }
                            }
                            emit(&output, epoch, 0, "device", joined.reported_device())?;
                        }
                        _ => {}
                    }
                }
            }
            event = async { session.as_mut().unwrap().events.recv().await }, if session.is_some() => {
                #[cfg(feature = "receive-test")]
                if matches!(event, Some(RoomEvent::TrackSubscribed { .. }))
                    && std::env::var_os("VR_VOICE_TEST_ENDPOINTS").is_some()
                {
                    // Model a busy command loop after the SDK exposes a track.
                    tokio::time::sleep(Duration::from_millis(350)).await;
                }
                let joined = session.as_mut().unwrap();
                if let Some(private) = &mut joined.private {
                    if !private.bound(&joined.room) {
                        if joined.suspend_private().is_err() { std::process::exit(1); }
                        emit(&output, epoch, 0, "fault", json!({ "code": "private-agreement" }))?;
                        break;
                    }
                    if let Some((snapshot, suspend)) = event.as_ref().and_then(|e| private.peer_event(&joined.room, e)) {
                        if suspend && joined.suspend_private().is_err() { std::process::exit(1); }
                        emit(&output, epoch, 0, "private-peer", snapshot)?;
                    }
                }
                if let Some(owner) = &mut joined.owner {
                    if owner.retired_by(event.as_ref(), &joined.room) {
                        if matches!(owner.silence(&joined.device), Err(PROBE_TIMEOUT)) {
                            std::process::exit(1);
                        }
                        emit(&output, epoch, 0, "fault", json!({ "code": "owner-reconnect" }))?;
                        break;
                    }
                    if event.as_ref().is_some_and(media_snapshot::OwnerMedia::changed) {
                        match owner.snapshot(&joined.room) {
                            Ok(snapshot) => emit(&output, epoch, 0, "owner-media", snapshot)?,
                            Err(code) => {
                                emit(&output, epoch, 0, "fault", json!({ "code": code }))?;
                                break;
                            }
                        }
                    }
                }
                match event {
                    Some(RoomEvent::E2eeStateChanged { participant: Participant::Remote(_), .. })
                        if joined.private.is_some() => {
                            joined.reconcile();
                            if joined.sync_private_output().is_err() { std::process::exit(1); }
                        }
                    Some(RoomEvent::ParticipantPermissionChanged { participant: Participant::Local(_), .. })
                        if joined.private.is_some() => joined.reconcile(),
                    Some(RoomEvent::TrackPublished { .. } | RoomEvent::TrackUnpublished { .. }
                        | RoomEvent::TrackSubscribed { .. }
                        | RoomEvent::TrackUnsubscribed { .. } | RoomEvent::TrackMuted { .. }
                        | RoomEvent::TrackUnmuted { .. } | RoomEvent::ParticipantDisconnected(_)
                        | RoomEvent::Reconnected) => joined.reconcile(),
                    Some(RoomEvent::ConnectionStateChanged(_)) => emit(&output, epoch, 0, "transport", joined.transport())?,
                    Some(RoomEvent::Disconnected { .. }) | None => {
                        emit(&output, epoch, 0, "transport", json!({ "state": "disconnected" }))?;
                        if matches!(session.take().unwrap().close().await, Err(PROBE_TIMEOUT)) {
                            emit(&output, epoch, 0, "fault", json!({ "code": PROBE_TIMEOUT }))?;
                            std::process::exit(1);
                        }
                    }
                    _ => {}
                }
            }
            _ = tick.tick(), if session.is_some() => {
                let joined = session.as_mut().unwrap();
                if browser.stale() {
                    emit(&output, epoch, 0, "fault", json!({"code":"output-not-rendering"}))?;
                    break;
                }
                if joined.private.as_ref().is_some_and(|p| p.needs_suspend(&joined.room))
                    && joined.suspend_private().is_err() { std::process::exit(1); }
                if joined.private.is_some() {
                    joined.reconcile();
                    if joined.sync_private_output().is_err() { std::process::exit(1); }
                }
                let render = joined.should_render();
                if let Some(owner) = &mut joined.owner {
                    if let Err(code) = owner.poll_input(&joined.device) {
                        emit(&output, epoch, 0, "fault", json!({ "code": code }))?;
                        if code == PROBE_TIMEOUT { std::process::exit(1); }
                        break;
                    }
                }
                let (state, health) = joined.device.with_output(move |output| {
                    let poll = output.poll_device(render);
                    let state = (!matches!(poll, Ok(false))).then(|| output.state());
                    Ok((state, poll.map(|_| output.health())))
                }).unwrap_or_else(|code| (None, Err(code)));
                if let Some(state) = state {
                    joined.device_state = state;
                    emit(&output, epoch, 0, "device", joined.reported_device())?;
                }
                match health {
                    Ok(health) => {
                        if let Ok(mut stats) = joined.stats(health).await {
                            let verdict = joined.watch_subscriptions(subscription_watch::Playout {
                                running: stats["playoutRunning"] == true,
                                streams: stats["receiveStreams"].as_u64().unwrap_or(0),
                                muted: joined.device_state["muted"] == true,
                            });
                            stats["recoveringTracks"] = verdict.recovering.into();
                            emit(&output, epoch, 0, "stats", stats)?;
                            let fault = if verdict.playout_failed {
                                Some("output-not-rendering")
                            } else {
                                verdict.lost.then_some("subscription-lost")
                            };
                            if let Some(code) = fault {
                                emit(&output, epoch, 0, "fault", json!({ "code": code }))?;
                                break;
                            }
                        }
                    }
                    Err(code) => {
                        emit(&output, epoch, 0, "fault", json!({ "code": code }))?;
                        if code == PROBE_TIMEOUT { std::process::exit(1); }
                        break;
                    }
                }
            }
        }
    }
    if let Some(joined) = session {
        let _ = joined.close().await;
    }
    Ok(())
}

fn main() {
    std::panic::set_hook(Box::new(|_| eprintln!("voice: panic")));
    let args: Vec<_> = std::env::args().skip(1).collect();
    if matches!(args.as_slice(), [flag] if flag == "--private-capabilities") {
        println!(
            "{}",
            json!({"privateVersion":1,"privatePlayoutVersion":1,"ownerAudio":{"profile":"webrtc-apm","maxGain":2,"noiseModes":["browser","off","rnnoise"]}})
        );
        return;
    }
    if matches!(args.as_slice(), [flag] if flag == "--windows-mf-video-capabilities") {
        println!(
            "{}",
            json!({ "rawVideoVersion": u32::from(hardware_h264()) })
        );
        return;
    }
    serve(args);
}

#[tokio::main]
async fn serve(args: Vec<String>) {
    let (epoch, parent_pid, mode, raw_requested) = match args.as_slice() {
        [epoch, pid] => (epoch, pid, Mode::Receive, false),
        [epoch, pid, mode] if mode == "--owner-v2" => (epoch, pid, Mode::Owner, false),
        [epoch, pid, mode, raw] if mode == "--owner-v2" && raw == "--windows-mf-video" => {
            (epoch, pid, Mode::Owner, true)
        }
        [epoch, pid, mode] if mode == "--private-v1" => (epoch, pid, Mode::Private, false),
        _ => {
            eprintln!("voice: invalid startup arguments");
            std::process::exit(2);
        }
    };
    if epoch.is_empty()
        || epoch.len() > 128
        || !epoch
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
    {
        eprintln!("voice: invalid epoch");
        std::process::exit(2);
    }
    let result = parent_pid
        .parse::<u32>()
        .ok()
        .filter(|pid| *pid != 0 && *pid != std::process::id())
        .ok_or("bad-parent")
        .and_then(parent::watch);
    if let Err(code) = result {
        eprintln!("voice: {code}");
        std::process::exit(2);
    }
    let raw_video = raw_requested && hardware_h264();
    if run(epoch, mode, raw_video, io::stdout()).await.is_err() {
        eprintln!("voice: pipe-write-failed");
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn remote_volume_bridge_rejects_a_local_audio_source() {
        use livekit::webrtc::audio_source::{
            native::NativeAudioSource, AudioSourceOptions, RtcAudioSource,
        };

        let source = NativeAudioSource::new(AudioSourceOptions::default(), 48_000, 1, 0);
        let local =
            LocalAudioTrack::create_audio_track("local-test", RtcAudioSource::Native(source));
        let track = local.rtc_track();
        for gain in [0.0, 1.0, 4.0, -1.0, 4.01, f64::NAN, f64::INFINITY] {
            assert!(!track.set_remote_volume(gain));
        }
    }

    #[test]
    fn update_distinguishes_default_output_from_an_omitted_output() {
        assert_eq!(decode::<Update>(json!({})).unwrap().output_device, None);
        assert_eq!(
            decode::<Update>(json!({ "outputDevice": null }))
                .unwrap()
                .output_device,
            Some(None)
        );
        assert_eq!(
            decode::<Update>(json!({ "outputDevice": "endpoint", "muted": false }))
                .unwrap()
                .output_device,
            Some(Some("endpoint".into()))
        );
        for invalid in [
            json!({ "muted": null }),
            json!({ "tracks": null }),
            json!({ "token": "not an update field" }),
        ] {
            assert!(matches!(decode::<Update>(invalid), Err("bad-payload")));
        }
    }
}
