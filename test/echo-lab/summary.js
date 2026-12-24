'use strict';

// Median and range of each metric per condition, over the runs of one folder.
// Usage: node test/echo-lab/summary.js <runs-dir>
const { existsSync, readdirSync, readFileSync } = require('node:fs');
const path = require('node:path');

const COLUMNS = {
  nearGain: m => m.nearGainDb,
  reduction: m => m.far.reductionDb,
  residual: m => m.far.residualDbBelowNear,
  residual95: m => m.far.residual95DbBelowNear,
  leak: m => m.far.leakShare * 100,
  converge: m => m.far.convergenceSeconds,
  nearLost: m => m.nearOnly.lostShare * 100,
  nearLsd: m => m.nearOnly.logSpectralDb,
  dtLost: m => m.double.lostShare * 100,
  dtLevel: m => m.double.levelDb,
  dtLsd: m => m.double.logSpectralDb
};

function spread(values) {
  const known = values.filter(value => value !== null && value !== undefined).sort((a, b) => a - b);
  if (!known.length) return '-';
  const middle = known.length >> 1;
  const median = known.length % 2 ? known[middle] : (known[middle - 1] + known[middle]) / 2;
  const missing = values.length - known.length;
  return median.toFixed(1) + ' [' + known[0].toFixed(1) + ',' + known.at(-1).toFixed(1) + ']' +
    (missing ? ' (' + missing + ' never)' : '');
}

const runs = process.argv[2];
const groups = new Map();
for (const name of readdirSync(runs).sort()) {
  const file = path.join(runs, name, 'metrics.json');
  if (!existsSync(file)) continue;
  const key = name.replace(/_\d+$/, '');
  if (!groups.has(key)) groups.set(key, []);
  groups.get(key).push(JSON.parse(readFileSync(file)));
}
for (const [key, reports] of groups) {
  const bad = reports.filter(report => !report.configMatches || report.underflows || report.pairings !== 1 ||
    report.fault || report.helperFaults?.length);
  console.log('\n' + key + '  n=' + reports.length + '  underflows=' + reports.map(r => r.underflows).join(',') +
    ' pairings=' + reports.map(r => r.pairings).join(',') + (bad.length ? '  CHECK ' + bad.length : ''));
  for (const [column, get] of Object.entries(COLUMNS)) {
    console.log('  ' + column.padEnd(11) + ['native', 'observer', 'reference', 'replay']
      .map(signal => (signal + ' ' + spread(reports.map(report => get(report.metrics[signal])))).padEnd(36)).join(''));
  }
}
