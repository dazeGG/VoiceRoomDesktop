'use strict';

// End-to-end echo measurement: real helper, pinned SFU, Chromium far end and
// observer, speech fed to the virtual microphone. Needs the receive-test helper.
//   VR_VOICE_TEST_LIVEKIT, VR_VOICE_TEST_WEB, VR_VOICE_TEST_OWNER_HELPER
//   VR_ECHO_LAB_STIMULUS  directory written by stimulus.js
//   VR_ECHO_LAB_MATRIX    JSON file: a list of runs, see matrix.js
//   VR_ECHO_LAB_OUT       where each run's records are kept
const { existsSync, readFileSync } = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { echoSession } = require('./session');

const {
  VR_VOICE_TEST_LIVEKIT: livekit, VR_VOICE_TEST_WEB: web, VR_VOICE_TEST_OWNER_HELPER: helper,
  VR_ECHO_LAB_STIMULUS: stimulus, VR_ECHO_LAB_MATRIX: matrixFile, VR_ECHO_LAB_OUT: out
} = process.env;

test('echo lab', {
  timeout: 3 * 3600000, skip: !(livekit && web && helper && stimulus && matrixFile && out) && 'echo measurement is opt-in'
}, async t => {
  const measure = await echoSession(t, {
    livekit, web, helper, stimulus, port: Number(process.env.VR_ECHO_LAB_PORT || 19620)
  });
  for (const run of JSON.parse(readFileSync(matrixFile))) {
    await t.test(run.name, { timeout: 120000 }, async t => {
      const dir = path.join(out, run.name);
      if (existsSync(path.join(dir, 'meta.json'))) return t.skip('already measured');
      await measure(t, run, dir);
    });
  }
});
