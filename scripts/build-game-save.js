/**
 * Builds the tool that saves a whole running game (native/game-save) into build/game-save.
 * Needs g++ (MSYS2's ucrt64 one). Without it the app is built without that feature.
 */
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const source = path.join(__dirname, '..', 'native', 'game-save');
const out = path.join(__dirname, '..', 'build', 'game-save');
const LIBS = ['-luuid', '-ldxguid', '-lgdi32', '-lsynchronization', '-ldinput8', '-lole32', '-luser32'];
const gpp = (...args) => execFileSync('g++', args, { cwd: source, stdio: 'inherit' });

function build() {
  try {
    execFileSync('g++', ['--version'], { stdio: 'ignore' });
  } catch {
    console.warn('g++ was not found: building without saving games between restarts.');
    return;
  }
  fs.rmSync(out, { recursive: true, force: true });
  fs.mkdirSync(out, { recursive: true });
  const objects = ['layer', 'rebuild', 'standin', 'early'].map((name) => {
    const o = path.join(out, `${name}.o`);
    gpp('-O2', '-std=c++17', '-fpermissive', '-w', '-c', `${name}.cpp`, '-o', o);
    return o;
  });
  // Always at the same address: a save holds addresses inside it.
  gpp('-shared', '-static', '-s', ...objects, '-o', path.join(out, 'layer.dll'),
    '-Wl,--image-base=0x230000000000,--wrap=atexit,--disable-dynamicbase,--no-insert-timestamp', ...LIBS);
  gpp('-O2', '-std=c++17', '-w', '-static', '-s', '-mwindows', 'start.cpp', '-o', path.join(out, 'start.exe'), '-Wl,--no-insert-timestamp');
  for (const o of objects) fs.unlinkSync(o);
  console.log('Built build/game-save');
}

build();
