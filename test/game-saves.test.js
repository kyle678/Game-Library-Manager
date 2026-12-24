const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { GameSaves, atAddress, profileOf, whyNot } = require('../src/game-saves');

const TOOL = 'tool-0123456789ab';
const tempDir = (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'glm-saves-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
  return dir;
};
const put = (file, text = 'x') => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
};
const saves = (dir, extra = {}) => new GameSaves({ dir: () => dir, tool: () => path.join(dir, 'tool'), ...extra });

test('Only games it was tried with are offered, and not from Steam', (t) => {
  const dir = tempDir(t);
  put(path.join(dir, 'hollow_knight.exe'));
  assert.equal(profileOf({ path: dir, source: 'folder' }).name, 'Hollow Knight');
  assert.equal(profileOf({ path: dir, source: 'steam' }), null);
  assert.equal(profileOf({ path: path.join(dir, 'other'), source: 'folder' }), null);
  assert.equal(saves(dir).supports({ path: dir, source: 'folder' }), false, 'without the tool nothing is offered');
});

test('A Windows library gets a copy for a fixed address', () => {
  const file = fs.readFileSync(path.join(process.env.WINDIR, 'System32', 'vcruntime140_1.dll'));
  const at = 0x231030000000n;
  const copy = atAddress(file, at);
  const opt = copy.readUInt32LE(0x3c) + 24;
  assert.equal(copy.length, file.length);
  assert.equal(copy.readBigUInt64LE(opt + 24), at);
  assert.equal(copy.readUInt16LE(opt + 70) & 0x40, 0);
  assert.deepEqual(atAddress(atAddress(file, at), at), copy);
});

test('Saves are listed newest first, and tidying up leaves them and their tool alone', async (t) => {
  const dir = tempDir(t);
  const save = (id, savedAt, tool = TOOL) => put(path.join(dir, id, 'save.json'), JSON.stringify({ gameId: 'g', name: 'G', program: 'p', args: [], tool, savedAt, size: 5 }));
  save('save-aaaaaaaa-000001', 1);
  save('save-bbbbbbbb-000002', 2);
  put(path.join(dir, 'save-cccccccc-000003', 'save.json'), 'not json');
  put(path.join(dir, TOOL, 'start.exe'));
  put(path.join(dir, 'tool-ba9876543210', 'start.exe'));
  put(path.join(dir, 'session-dddddddd-000004', 'rec.log'), 'nothing');
  put(path.join(dir, 'something else', 'file'));
  const s = saves(dir);
  await s.recover();
  assert.deepEqual(s.list().map(x => x.id), ['save-bbbbbbbb-000002', 'save-aaaaaaaa-000001']);
  assert.ok(fs.existsSync(path.join(dir, TOOL)));
  assert.ok(!fs.existsSync(path.join(dir, 'tool-ba9876543210')));
  assert.ok(!fs.existsSync(path.join(dir, 'session-dddddddd-000004')));
  assert.ok(fs.existsSync(path.join(dir, 'something else', 'file')));
  assert.equal((await s.remove('save-aaaaaaaa-000001')).success, true);
  assert.equal((await s.remove('..')).success, false);
  assert.equal(s.list().length, 1);
});

test('A game saved while the app was closing becomes a save', async (t) => {
  const dir = tempDir(t);
  const folder = path.join(dir, 'session-eeeeeeee-000005');
  put(path.join(dir, TOOL, 'layer.dll'));
  put(path.join(folder, 'session.json'), JSON.stringify({ pid: 4, gameId: 'g', name: 'G', tool: TOOL, program: 'p.exe', args: ['-a'] }));
  for (const f of ['capture.bin', 'memory.bin']) put(path.join(folder, f), '12345');
  put(path.join(folder, 'rec.log'), 'x\nSAVED in 90 ms\n');
  const s = saves(dir);
  await s.recover();
  const [save] = s.list();
  assert.equal(save.id, 'save-eeeeeeee-000005');
  assert.deepEqual([save.gameId, save.program, save.args], ['g', 'p.exe', ['-a']]);
  assert.ok(save.size >= 10);
  assert.deepEqual(s.states(), {});
});

test('A save that does not come back says why', () => {
  assert.match(whyNot('different build: game.dll\nparts moved: 3 of 9\n'), /updated/);
  assert.match(whyNot('stack place 1f0000 taken\n'), /Try again/);
  assert.match(whyNot('different build: helper.dll\n59 threads at the gate\ndevice 887a0004 (flags 0)\n'), /graphics card/);
  assert.match(whyNot(''), /kept/);
});
