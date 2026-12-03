'use strict';

const { app, BrowserWindow } = require('electron');
const { readFileSync, writeFileSync } = require('node:fs');
const [inputFile, outputFile] = process.argv.slice(-2);
app.whenReady().then(async () => {
  const window = new BrowserWindow({ show: false });
  await window.loadURL('data:text/html,<!doctype html>');
  const input = readFileSync(inputFile).toString('base64');
  const rendered = await window.webContents.executeJavaScript(`(async () => {
    const bytes = Uint8Array.from(atob('${input}'), c => c.charCodeAt(0));
    const input = new Float32Array(bytes.buffer);
    const ac = new OfflineAudioContext(1, input.length, 48000);
    const source = ac.createBufferSource();
    source.buffer = ac.createBuffer(1, input.length, 48000);
    source.buffer.copyToChannel(input, 0);
    const limiter = ac.createDynamicsCompressor();
    limiter.knee.value = 0;
    limiter.threshold.value = -3;
    limiter.ratio.value = 20;
    limiter.attack.value = 0.003;
    limiter.release.value = 0.08;
    source.connect(limiter).connect(ac.destination);
    source.start();
    const result = await ac.startRendering();
    const out = new Uint8Array(result.getChannelData(0).buffer);
    const blocks = [];
    for (let i=0; i<out.length; i+=8192) blocks.push(String.fromCharCode(...out.subarray(i,i+8192)));
    return btoa(blocks.join(''));
  })()`);
  writeFileSync(outputFile, Buffer.from(rendered, 'base64'));
  app.quit();
}).catch(error => { console.error(error.message); app.exit(1); });
