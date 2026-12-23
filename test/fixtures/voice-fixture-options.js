'use strict';

const { existsSync, readdirSync, readFileSync } = require('node:fs');
const path = require('node:path');

// These esbuild fixtures run without Vite. Serve the real standard cues in
// memory so Chromium can decode them without a file server or a Vite plugin.
function voiceFixtureOptions(web) {
  const define = { 'process.env.NODE_ENV': '"production"' };
  const directory = path.join(web, 'packages/call/src/engine/media/sounds/standard');
  if (!existsSync(directory)) return { define };

  const urls = {};
  for (const name of readdirSync(directory).filter(name => name.endsWith('.ogg'))) {
    urls['./sounds/standard/' + name] = 'data:audio/ogg;base64,' + readFileSync(path.join(directory, name)).toString('base64');
  }
  define['import.meta.glob'] = 'standardCueUrls';
  const js = `function standardCueUrls(pattern) {
    if (pattern !== './sounds/standard/*.ogg') throw new Error('Unsupported fixture glob: ' + pattern);
    return ${JSON.stringify(urls)};
  }`;
  return { define, banner: { js } };
}

module.exports = { voiceFixtureOptions };
