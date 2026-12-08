'use strict';

const assert = require('node:assert/strict');

// Single-frame red and green VP8 payloads (the IVF headers are stripped).
// The fixtures exercise native forwarding and Chromium decoding without a host encoder.
const frames = {
  '64x48': [
    'kAMAnQEqQAAwAABHCIWFiIWEiAICAnWqA/gD+gIHO3nizzMeXgD+/W7z/+OZNzDE/45t//FhPA4oyP/xUQA=',
    'kAMAnQEqQAAwAABHCIWFiIWEiAICAnWqA/gD+gIHO3nizzMeXgD+8XIP/yQevJ5+f+SEf/2Z5t/8mX/2WwA=',
  ],
  '64x64': [
    undefined,
    '0AMAnQEqQABAAABHCIWFiIWEiAICAnWqA/gD+gIHGkZGAXDHSEvEAP7xcg//JB68nn5/5IR//Znm3/yZf/ZbAA=',
  ],
  '96x64': [
    'MAQAnQEqYABAAABHCIWFiIWEiAICAnWqA/gD+gIG8mzT6hw4cOHDhw4ZAP79bvP/45k3MMT/jm3/8WE8DijI//FRAA==',
    'MAQAnQEqYABAAABHCIWFiIWEiAICAnWqA/gD+gIG8mzT6hw4cOHDhw4ZAP7xcg//JB68nn5/5IR//Znm3/yZf/ZbAA==',
  ],
};

function vp8Keyframe(width, height, channel) {
  const frame = frames[width + 'x' + height]?.[channel];
  assert.ok(frame, 'missing VP8 keyframe for ' + width + 'x' + height + ', color channel ' + channel);
  return Buffer.from(frame, 'base64');
}

module.exports = { vp8Keyframe };
