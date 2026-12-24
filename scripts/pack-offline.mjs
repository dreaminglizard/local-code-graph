// Build an offline npm archive from the lockfile without modifying the source manifest.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const root = fs.realpathSync.native(fileURLToPath(new URL('../', import.meta.url)));
const dist = path.join(root, 'dist');
const npm = process.env.npm_execpath;
if (!npm || !path.isAbsolute(npm)) throw Error('Run npm run pack:offline from your checkout.');
const base = fs.realpathSync.native(os.tmpdir());
const work = fs.mkdtempSync(path.join(base, 'lcg-offline-'));
function run(cwd, ...args) {
  return execFileSync(process.execPath, [npm, ...args, '--ignore-scripts', '--offline',
    '--no-fund', '--no-audit', '--no-update-notifier'], {
    cwd, windowsHide: true, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'],
  });
}
function pack(cwd, ...flags) {
  const result = JSON.parse(run(cwd, 'pack', '--json', ...flags));
  // npm 12 keys the report by package name. Earlier npm versions returned an array.
  const rows = Array.isArray(result) ? result : Object.values(result);
  assert.equal(rows.length, 1);
  const item = rows[0];
  assert.equal(item.name, 'local-code-graph');
  assert.equal(item.filename, item.name + '-' + item.version + '.tgz');
  assert.equal(path.basename(item.filename), item.filename);
  return item;
}
try {
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  manifest.bundleDependencies = Object.keys(manifest.dependencies);
  fs.mkdirSync(dist, { recursive: true });
  assert.equal(fs.realpathSync.native(dist), dist);
  const plan = pack(root, '--dry-run');
  assert.ok(plan.files.some(f => f.path === 'src/providers/python-stdlib.deflate'), 'Run npm ci first.');
  for (const { path: name } of [...plan.files, { path: 'package-lock.json' }]) {
    if (name === 'package.json') continue;
    const original = path.resolve(root, name);
    const target = path.resolve(work, name);
    assert.ok(original.startsWith(root + path.sep) && target.startsWith(work + path.sep));
    assert.equal(fs.realpathSync.native(original), original);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(original, target, fs.constants.COPYFILE_EXCL);
  }
  fs.writeFileSync(path.join(work, 'package.json'), JSON.stringify(manifest, null, 2) + '\n');
  run(work, 'ci', '--omit=dev');
  const packed = pack(work);
  assert.deepEqual(packed.bundled.slice().sort(), manifest.bundleDependencies.slice().sort());
  const file = path.join(dist, packed.filename);
  if (fs.existsSync(file)) assert.ok(fs.lstatSync(file).isFile() && fs.realpathSync.native(file) === file);
  fs.copyFileSync(path.join(work, packed.filename), file);
  console.log('Offline archive:', file);
} finally {
  if (path.dirname(work) !== base || !path.basename(work).startsWith('lcg-offline-') ||
      fs.realpathSync.native(work) !== work) throw Error('Unexpected package staging directory.');
  fs.rmSync(work, { recursive: true, maxRetries: 5 });
}
