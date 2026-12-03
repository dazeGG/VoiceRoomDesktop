'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { createToneMeter, qualify, configuration, checkAncestry } = require('./fixtures/windows-safe-system-audio.cjs');

function measure(application, external) {
  const samples = Buffer.alloc((4800 * 20) * 8);
  for (let frame = 0; frame < samples.length / 8; frame++) {
    const time = frame / 48000;
    const app = application * Math.sin(2 * Math.PI * 500 * time);
    const other = external * Math.sin(2 * Math.PI * 1300 * time);
    samples.writeFloatLE(app + other, frame * 8);
    samples.writeFloatLE(-app - other, frame * 8 + 4);
  }
  const meter = createToneMeter();
  for (let offset = 0; offset < samples.length; offset += 997) {
    if (meter.write(samples.subarray(offset, offset + 997))) break;
  }
  return meter.levels();
}

test('bounded stereo meter separates both tones across split float frames', () => {
  const [app, external] = measure(.13, .08);
  assert.ok(Math.abs(app.median - .13) < .000001);
  assert.ok(Math.abs(external.median - .08) < .000001);
  assert.ok(Math.abs(app.peak - .13) < .000001);
  const partial = createToneMeter();
  assert.equal(partial.write(Buffer.alloc(7)), false);
  assert.throws(() => partial.levels(), /complete post-warmup windows/);
});

test('positive controls distinguish real exclusion from silence, wrong ancestry mix, and leakage', () => {
  const controls = { application: measure(.12, 0), external: measure(0, .1) };
  const good = qualify({ ...controls, excluded: measure(.001, .085) });
  assert.ok(good.appPeakAttenuationDb < -40);
  assert.ok(good.externalMedianGainDb > -2);
  assert.throws(() => qualify({ ...controls, application: measure(0, 0), excluded: measure(0, .08) }),
    /application tone missing/);
  assert.throws(() => qualify({ ...controls, external: measure(0, 0), excluded: measure(0, .08) }),
    /external tone missing/);
  assert.throws(() => qualify({ ...controls, application: measure(.12, .02), excluded: measure(0, .08) }),
    /were not independent/);
  assert.throws(() => qualify({ ...controls, excluded: measure(0, 0) }),
    /did not retain/);
  assert.throws(() => qualify({ ...controls, excluded: measure(.02, .08) }),
    /exceeded the 3% peak limit/);
});

test('qualification requires the explicitly assigned Windows host and a concrete render endpoint', () => {
  const env = {
    VR_SAFE_AUDIO_TWO_TONE: '1',
    VR_SAFE_AUDIO_ISOLATED_HOST: 'isolated-audio-lab',
    VR_SAFE_AUDIO_ENDPOINT_ID: '{0.0.0.00000000}.{898cb278-fd10-4989-9f4f-2f4844d991e3}',
    VR_SAFE_AUDIO_CAPTURE_EXE: 'C:/package/SafeSystemAudioCapture.exe',
    VR_SAFE_AUDIO_TONE_EXE: 'C:/fixture/safe-system-tone.exe'
  };
  for (const [platform, host, override] of [
    ['linux', 'isolated-audio-lab', {}],
    ['win32', 'ordinary-workstation', {}],
    ['win32', 'isolated-audio-lab', { VR_SAFE_AUDIO_TWO_TONE: '' }],
    ['win32', 'isolated-audio-lab', { VR_SAFE_AUDIO_ENDPOINT_ID: 'default' }],
    ['win32', 'isolated-audio-lab', { VR_SAFE_AUDIO_CAPTURE_EXE: './SafeSystemAudioCapture.exe' }]
  ]) assert.throws(() => configuration({ ...env, ...override }, platform, host));
  assert.equal(configuration(env, 'win32', 'isolated-audio-lab').endpoint, env.VR_SAFE_AUDIO_ENDPOINT_ID);
});

test('process checks reject pretending the application and external tones share an excluded root', () => {
  const parent = { pid: 20, parentPid: 10 };
  const application = { pid: 30, parentPid: 20 };
  const external = { pid: 40, parentPid: 10 };
  assert.doesNotThrow(() => checkAncestry(10, parent, application, external));
  assert.throws(() => checkAncestry(10, parent, application, { ...external, parentPid: 20 }), /sibling/);
  assert.throws(() => checkAncestry(10, parent, { ...application, parentPid: 10 }, external), /descend/);
  assert.throws(() => checkAncestry(10, parent, application, { ...external, pid: 30 }), /distinct/);
});
