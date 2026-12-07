use super::audio::Output;
use std::{
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc::{self, SyncSender},
        Arc,
    },
    time::Duration,
};

pub const PROBE_TIMEOUT: &str = "device-probe-timeout";
const DEVICE_DEADLINE: Duration = Duration::from_millis(1200);
type Job = Box<dyn FnOnce(&mut Option<Output>) + Send>;

// A helper owns one device thread. If a driver never returns, retire this
// helper. Reusing the worker could let an abandoned operation change playout.
#[derive(Clone)]
pub struct DeviceWorker {
    jobs: SyncSender<Job>,
    active: Arc<AtomicBool>,
}

impl DeviceWorker {
    pub fn new() -> std::io::Result<Self> {
        let (jobs, queue) = mpsc::sync_channel::<Job>(1);
        let runtime = tokio::runtime::Handle::current();
        std::thread::Builder::new()
            .name("voice-device".into())
            .spawn(move || {
                let _context = runtime.enter();
                let mut output = None;
                while let Ok(job) = queue.recv() {
                    job(&mut output);
                }
            })?;
        Ok(Self {
            jobs,
            active: Arc::new(AtomicBool::new(false)),
        })
    }

    pub fn is_busy(&self) -> bool {
        self.active.load(Ordering::Acquire)
    }

    pub fn call<T: Send + 'static>(
        &self,
        action: impl FnOnce(&mut Option<Output>) -> Result<T, &'static str> + Send + 'static,
    ) -> Result<T, &'static str> {
        let (reply, result) = mpsc::sync_channel(1);
        self.jobs
            .try_send(Box::new(move |output| {
                let _ = reply.send(action(output));
            }))
            .map_err(|_| PROBE_TIMEOUT)?;
        self.active.store(true, Ordering::Release);
        let result = result
            .recv_timeout(DEVICE_DEADLINE)
            .map_err(|_| PROBE_TIMEOUT);
        self.active.store(false, Ordering::Release);
        result?
    }

    pub fn with_output<T: Send + 'static>(
        &self,
        action: impl FnOnce(&mut Output) -> Result<T, &'static str> + Send + 'static,
    ) -> Result<T, &'static str> {
        self.call(move |output| action(output.as_mut().ok_or("not-joined")?))
    }

    pub fn close_output(&self) -> Result<(), &'static str> {
        self.call(|current| {
            if let Some(mut output) = current.take() {
                output.mute();
            }
            Ok(())
        })
    }
}
