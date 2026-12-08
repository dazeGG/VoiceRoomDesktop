'use strict';

(() => {
  // Match the call engine envelopes. Only these fixed cues reach the mixer.
  const cues = {
    'peer-join': [[520, 760], [.052, .052], .13, .018, .11, .13],
    'peer-leave': [[390, 240], [.044, .044], .13, .018, .11, .13],
    'mic-mute': [[587, 440], [.042, .034], .1, .016, .1, .12],
    'mic-unmute': [[440, 659], [.04, .048], .1, .016, .1, .12],
    'output-mute': [[660, 360], [.034, .034], .085, .014, .11, .12],
    'output-unmute': [[360, 660], [.034, .034], .085, .014, .11, .12],
    'stream-start': [[880, 1175, 1568], [.038, .038, .038], .105, .012, .09, .105],
    'stream-stop': [[1568, 1109, 740], [.038, .038, .038], .105, .012, .09, .105],
    'stream-viewer-join': [[440, 523], [.024, .02], .12, .018, .11, .13],
    'stream-viewer-leave': [[523], [.018], 0, .014, .16, .18, 440]
  };
  window.playPrivateMediaCue = (context, input, { cue, volume }) => {
    if (!Object.hasOwn(cues, cue) || !Number.isFinite(volume) || volume < 0 || volume > 2) {
      throw Error('private-media-cue');
    }
    if (volume === 0 || context.state !== 'running') return;
    const [notes, peaks, spacing, attack, decay, duration, glide] = cues[cue];
    const now = context.currentTime;
    notes.forEach((frequency, index) => {
      const start = now + index * spacing;
      const oscillator = context.createOscillator();
      const gain = context.createGain();
      oscillator.type = 'sine';
      oscillator.frequency.setValueAtTime(frequency, start);
      if (glide) oscillator.frequency.exponentialRampToValueAtTime(glide, start + decay);
      gain.gain.setValueAtTime(0.0001, start);
      gain.gain.exponentialRampToValueAtTime(Math.max(.0001, peaks[index] * volume * 5), start + attack);
      gain.gain.exponentialRampToValueAtTime(0.0001, start + decay);
      oscillator.connect(gain);
      gain.connect(input);
      oscillator.start(start);
      oscillator.stop(start + duration);
      oscillator.addEventListener('ended', () => {
        oscillator.disconnect();
        gain.disconnect();
      }, { once: true });
    });
  };
})();
