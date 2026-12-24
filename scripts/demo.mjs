// Use the real CLI and a small, self-contained project. No account or model needed.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';

const cli = fileURLToPath(new URL('../bin/lcg.mjs', import.meta.url));
const fixture = fileURLToPath(new URL('../examples/checkout/', import.meta.url));
const base = fs.realpathSync.native(os.tmpdir());
const work = fs.mkdtempSync(path.join(base, 'lcg-demo-'));
const root = path.join(work, 'checkout');
const env = { ...process.env, LCG_HOME: path.join(work, 'cache') };
function query(title, args, expected) {
  const text = execFileSync(process.execPath, [cli, ...args, '--root', root, '--compact'], {
    encoding: 'utf8', windowsHide: true, timeout: 60000, env,
  }).trim();
  console.log(title + '\n' + text + '\n');
  assert.match(text, expected);
  return text;
}

// Node cannot strip TypeScript files in node_modules. Keep the sample and its cache isolated.
try {
  fs.mkdirSync(root);
  for (const file of ['checkout.ts', 'checkout.test.ts', 'shipping.ts', 'returns.ts', 'totals.ts']) {
    fs.copyFileSync(path.join(fixture, file), path.join(root, file), fs.constants.COPYFILE_EXCL);
  }
  fs.writeFileSync(path.join(root, 'package.json'), '{"type":"module"}\n');
  execFileSync(process.execPath, [path.join(root, 'checkout.test.ts')], { env, windowsHide: true, timeout: 30000 });
  query('Which functions share this name?', ['where', 'shippingFee'], /returns\.ts:2[\s\S]*shipping\.ts:1/);
  const actual = query('Which one does checkout call?',
    ['callees', 'submitOrder', '--depth', '2', '--strict'],
    /orderTotal totals\.ts:3[\s\S]*shippingFee shipping\.ts:1/);
  assert.doesNotMatch(actual, /returns\.ts/);
  query('Where is the alias used?',
    ['path', 'submitOrder', 'shippingFee', '--to-file', 'shipping.ts', '--strict'],
    /totals\.ts:4 \[compiler\][\s\S]*delivery\(subtotalCents\)/);
  const impact = query('What should I retest?',
    ['impact', 'shippingFee', '--file', 'shipping.ts', '--strict'],
    /checkFreeShippingBoundary checkout\.test\.ts:3[\s\S]*Tests checkout\.test\.ts/);
  assert.doesNotMatch(impact, /refund|returns\.ts/);
} finally {
  if (path.dirname(work) !== base || !path.basename(work).startsWith('lcg-demo-') ||
      fs.realpathSync.native(work) !== work) throw Error('Unexpected temporary path.');
  fs.rmSync(work, { recursive: true, maxRetries: 5 });
}
