'use strict';

const assert = require('node:assert/strict');
const { describe, it } = require('node:test');
const { CHANNEL, configureProcessLoadIpc, createProcessLoad, createStartupTimings } = require('../electron/process-load');

const metric = (pid, seconds) => ({ pid, type: 'Tab', cpu: { cumulativeCPUUsage: seconds, percentCPUUsage: 0 } });
const core = (busy, idle) => ({ times: { user: busy, nice: 0, sys: 0, idle, irq: 0 } });
const emptyStartup = {
  appReadyMs: null,
  mainWindowCreatedMs: null,
  mainWindowReadyToShowMs: null,
  appDidFinishLoadMs: null
};

describe('process load', () => {
  it('sums the app processes and every core into running totals', () => {
    const load = createProcessLoad({
      getAppMetrics: () => [metric(1, 2.5), metric(2, 0.5), { pid: 3, cpu: {} }],
      cpus: () => [core(300, 700), core(100, 900)]
    });
    assert.deepEqual(load.read(), {
      appCpuMs: 3000, systemBusyMs: 400, systemTotalMs: 2000,
      memory: {
        byType: { Tab: { count: 2, memoryMb: 0 }, Unknown: { count: 1, memoryMb: 0 } },
        total: { count: 3, memoryMb: 0 }
      },
      startup: emptyStartup
    });
  });

  it('aggregates current memory by process type using the same sample as CPU', () => {
    let reads = 0;
    const load = createProcessLoad({
      getAppMetrics: () => {
        reads += 1;
        return [
          { ...metric(1, 1), type: 'Browser', memory: { workingSetSize: 2048, privateBytes: 512 } },
          { ...metric(2, 1), memory: { workingSetSize: 1536, privateBytes: 0 } },
          { ...metric(3, 1), memory: { workingSetSize: 4096, privateBytes: 3072 } },
          { ...metric(4, 1), type: 'GPU', memory: { workingSetSize: 1024, privateBytes: -1 } }
        ];
      },
      cpus: () => []
    });
    const result = load.read();
    assert.equal(reads, 1);
    assert.equal(result.appCpuMs, 4000);
    assert.deepEqual(result.memory, {
      byType: {
        Browser: { count: 1, memoryMb: 2, privateMemoryMb: 0.5 },
        Tab: { count: 2, memoryMb: 5.5, privateMemoryMb: 3 },
        GPU: { count: 1, memoryMb: 1 }
      },
      total: { count: 4, memoryMb: 8.5, privateMemoryMb: 3.5 }
    });
  });

  it('keeps what an exited process used, also when its pid comes back as a new process', () => {
    let metrics = [metric(1, 10), metric(2, 4)];
    const load = createProcessLoad({ getAppMetrics: () => metrics, cpus: () => [] });
    assert.equal(load.read().appCpuMs, 14_000);

    // Renderer 2 is gone: its 4 s stay counted.
    metrics = [metric(1, 11)];
    assert.equal(load.read().appCpuMs, 15_000);

    // Pid 1 now belongs to a new process that has used 0.5 s.
    metrics = [metric(1, 0.5)];
    assert.equal(load.read().appCpuMs, 15_500);
  });

  it('answers only a trusted VoiceRoom frame', () => {
    const handlers = new Map();
    let trusted = true;
    let uptime = 0.101;
    const startupTimings = createStartupTimings({ uptime: () => uptime });
    startupTimings.mark('appReadyMs');
    uptime = 0.252;
    startupTimings.mark('appReadyMs');
    startupTimings.mark('mainWindowCreatedMs');
    configureProcessLoadIpc({
      ipcMain: { handle: (channel, handler) => handlers.set(channel, handler) },
      app: { getAppMetrics: () => [metric(7, 1)] },
      os: { cpus: () => [core(10, 90)] },
      isTrustedFrame: () => trusted,
      startupTimings
    });
    const handler = handlers.get(CHANNEL);
    const event = { senderFrame: { url: 'https://voiceroom.ru/r/abc' } };
    assert.deepEqual(handler(event), {
      appCpuMs: 1000, systemBusyMs: 10, systemTotalMs: 100,
      memory: { byType: { Tab: { count: 1, memoryMb: 0 } }, total: { count: 1, memoryMb: 0 } },
      startup: { ...emptyStartup, appReadyMs: 101, mainWindowCreatedMs: 252 }
    });
    uptime = 0.812;
    startupTimings.mark('mainWindowReadyToShowMs');
    uptime = 0.952;
    startupTimings.mark('appDidFinishLoadMs');
    assert.deepEqual(handler(event).startup, {
      appReadyMs: 101, mainWindowCreatedMs: 252, mainWindowReadyToShowMs: 812, appDidFinishLoadMs: 952
    });
    trusted = false;
    assert.throws(() => handler(event), /only available/);
  });
});
