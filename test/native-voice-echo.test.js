'use strict';

// Echo cancellation of the native owner with synthesized speech, end to end:
// real helper, pinned SFU, Chromium far end and observer.
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { mkdtempSync, readFileSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { setTimeout: delay } = require('node:timers/promises');
const { analyze } = require('./echo-lab/analyze');
const { NONE, readEvents } = require('./echo-lab/records');
const { recovery } = require('./echo-lab/recovery');
const { echoSession } = require('./echo-lab/session');
const { writeSynthetic } = require('./echo-lab/stimulus');
const { readPcm } = require('./echo-lab/audio');

const {
  VR_VOICE_TEST_LIVEKIT: livekit, VR_VOICE_TEST_WEB: web, VR_VOICE_TEST_OWNER_HELPER: helper
} = process.env;
const skip = !(livekit && web && helper) && 'requires virtual native owner, Chromium and pinned LiveKit';

function workspace(t) {
  const work = mkdtempSync(path.join(tmpdir(), 'vr-echo-test-'));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  return { stimulus: path.join(work, 'stimulus'), dir: path.join(work, 'run') };
}

test('the reference gate keeps the block count and gives up on one APM no longer holds', {
  skip: !helper && 'requires the receive-test helper build'
}, () => {
  const gate = script => execFileSync(path.join(path.dirname(helper), 'examples', 'apm_reference.exe'),
    ['--gate', script], { encoding: 'utf8', windowsHide: true }).trim();
  const running = 'pc'.repeat(20);
  // What the reference and capture did after `before`, over `after`.
  const then = (before, after) => gate(before + after).slice(before.length);

  // Closed: the reference stops, and the reopened device's first block makes way.
  assert.equal(then(running + 'x', 'ppcpcpc'), '0001111');
  // A microphone stalls while playout runs on, then is closed and replaced. A
  // short backlog is taken up one block at a time, with the reference withheld.
  assert.equal(then(running + 'p'.repeat(30) + 'x', 'cp'.repeat(30) + 'cp'), '10'.repeat(29) + '11' + '11');
  // AEC3 queues 100 reverse frames. Past that the reference resumes at once.
  assert.equal(then(running + 'p'.repeat(300) + 'x', 'cpcpcp'), '111111');
  // Playout stalls while the microphone runs on: nothing waits to be taken up,
  // before or after a close.
  assert.equal(then(running + 'c'.repeat(300), 'pcpc'), '1111');
  assert.equal(then(running + 'c'.repeat(300) + 'x', 'cpcpc'), '01111');
});

// The simulated echo path rebuilds its delay when this busy machine starves it,
// which says nothing about the canceller: such a run is measured again.
async function measureClean(t, measure, run, dir) {
  for (let attempt = 1; ; attempt++) {
    await measure(t, run, dir);
    const offsets = new Set(readEvents(path.join(dir, 'events.bin')).c
      .filter(event => event.a !== NONE && event.b !== NONE).map(event => event.a - event.b));
    if (offsets.size === 1) return;
    assert.ok(attempt < 3, 'the simulated echo path kept starving');
    t.diagnostic('The simulated echo path starved; measuring again');
  }
}

test('native echo cancellation holds after the closed microphone reopens during playout', {
  timeout: 180000, skip
}, async t => {
  const { stimulus, dir } = workspace(t);
  // Only the far end speaks, with one pause.
  writeSynthetic(stimulus, { seconds: 48, farWindows: [[0, 26], [27.5, 47]], nearWindows: [] });
  const measure = await echoSession(t, { livekit, web, helper, stimulus, port: 19630 });

  const at = (seconds, kind, extra) => ({ at: seconds, kind, ...extra });
  const sent = [];
  // While closed: nothing leaves for the room and nothing shows as speaking.
  const closed = at(0, 'check', {
    run: async ({ control, admin, room, identity }) => {
      for (let n = 0; n < 2; n++) {
        const snapshot = (await control.command('owner-snapshot', {})).data;
        assert.equal(snapshot.localSpeaking, false);
        assert.equal(snapshot.localLevel, 0);
        sent.push((await control.command('test-owner-tx', {})).data.packets);
        if (!n) await delay(1500);
      }
      const participant = await admin.getParticipant(room, identity);
      assert.deepEqual(participant.tracks.map(track => track.muted), [true]);
    }
  });
  // Eight reopens: short mutes, an input change, a mute in the pause and a long one.
  const mute = (from, seconds) => [at(from, 'mute'), at(from + seconds, 'unmute')];
  await measureClean(t, measure, {
    case: 'mic', level: 0, variant: 'production', seconds: 46, openMs: 60,
    actions: [
      ...mute(8, 0.45),
      ...mute(12.6, 0.55),
      at(17.2, 'input', { device: 'test-input:echo2' }),
      ...mute(21.8, 0.7),
      ...mute(26.2, 0.8),
      at(30.8, 'mute'), { ...closed, at: 31.5 }, at(34, 'unmute'),
      ...mute(38, 0.45),
      ...mute(41.5, 0.55)
    ]
  }, dir);
  assert.equal(sent.at(-1), sent.at(-2), 'no microphone packets while the input is closed');

  const result = recovery(dir, readPcm(path.join(stimulus, 'near-clean.pcm')));
  t.diagnostic('Echo reduction after each reopen, dB: ' + JSON.stringify(result));
  assert.equal(result.reopened.length, 8, 'every reopen left a hole in the capture clock');
  // The old helper stays near 0 dB after most reopens. This one can still miss
  // one now and then: a new device may start a block away from the closed one.
  const recovered = result.each.filter(reopen => reopen.later >= 30).length;
  assert.ok(recovered >= 5, recovered + ' of 8 reopens reached 30 dB of echo reduction from 0.5 s after it: ' +
    result.each.map(reopen => reopen.later?.toFixed(0)).join(', '));

  // The microphone delivered nothing for the four seconds it was closed,
  // while playout went on without feeding the canceller.
  const events = readEvents(path.join(dir, 'events.bin'));
  let longest = 0, played = 0, withheld = 0;
  for (const event of events.all) {
    if (event.type === 'c') played = withheld = 0;
    if (event.type !== 'r') continue;
    played++;
    if (event.gated) withheld++;
    if (played > longest && withheld > 0.95 * played) longest = played;
  }
  assert.ok(longest > 250, 'capture stopped and the reference was withheld for ' + longest * 10 + ' ms');
});

test('native owner cancels a remote microphone, screen audio and cues and keeps the near voice', {
  timeout: 300000, skip
}, async t => {
  const { stimulus, dir } = workspace(t);
  writeSynthetic(stimulus);
  const measure = await echoSession(t, { livekit, web, helper, stimulus, port: 19634 });
  await measureClean(t, measure, { case: 'both', level: 0, variant: 'production' }, dir);
  const report = analyze(dir, stimulus, path.join(path.dirname(helper), 'examples', 'apm_reference.exe'));
  const brief = m => ({
    reductionDb: +m.far.reductionDb.toFixed(1), residual95: +m.far.residual95DbBelowNear.toFixed(1),
    leaks: +m.far.leakShare.toFixed(3), nearLost: +m.nearOnly.lostShare.toFixed(3),
    doubleTalkLost: +m.double.lostShare.toFixed(3)
  });
  // Judged on what the helper hands to the encoder. The observer's recording
  // drifts with its jitter buffer, which the metrics take for echo or lost speech.
  const { native, observer, reference } = report.metrics;
  t.diagnostic('Helper output ' + JSON.stringify(brief(native)) + ', offline reference ' +
    JSON.stringify(brief(reference)) + ', at the observer ' + JSON.stringify(brief(observer)));
  assert.ok(report.configMatches, 'the offline reference runs the live APM configuration');
  assert.ok(Math.abs(observer.nearGainDb - native.nearGainDb) < 6, 'the observer receives the near voice');
  // AEC3 now and then lets one burst of about 50 ms through, with ideal
  // alignment too. It alone can take the mean reduction from 80 to 35 dB, so
  // judge how quiet the echo stays and how often it can be heard.
  assert.ok(native.far.residual95DbBelowNear >= 40, 'echo stays 40 dB below the near voice for 95% of the time');
  assert.ok(native.far.leakShare <= 0.02, 'at most 2% of the far end leaks audible echo');
  assert.ok(native.nearOnly.lostShare <= 0.05, 'near-end speech alone survives');
  assert.ok(native.double.lostShare <= reference.double.lostShare + 0.1,
    'double talk loses at most ten points more than with ideal alignment');
});
