// One default explore call per symbol, using each tool's actual text response.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { get_encoding } from 'tiktoken';
import { connection } from '../src/mcp.mjs';
import { disposeAll } from '../src/resident.mjs';
import { scoreBody } from './body.mjs';

const pkg = fileURLToPath(new URL('./reference/node_modules/@google-cloud/spannercg', import.meta.url));
assert.ok(fs.existsSync(pkg), 'Run npm ci --prefix benchmarks/reference --ignore-scripts first.');
const require = createRequire(import.meta.url);
const reference = require(path.join(pkg, 'package.json')).version;
assert.equal(reference, '0.1.19');
const src = fileURLToPath(new URL('../src/', import.meta.url));
const saved = fileURLToPath(new URL('public-bodies.json', import.meta.url));
const baseline = JSON.parse(fs.readFileSync(new URL('public-results.json', import.meta.url)));
const base = fs.realpathSync.native(os.tmpdir());
const dir = fs.mkdtempSync(path.join(base, 'lcg-bodies-'));
const root = path.join(dir, 'project');
process.env.LCG_HOME = path.join(dir, 'cache');
for (const key of Object.keys(process.env)) if (key.startsWith('SPANNERCG_')) delete process.env[key];
const enc = get_encoding('o200k_base');
const count = s => enc.encode_ordinary(s).length;
let google;
try {
  const { CodeGraph } = require(pkg);
  const { ToolHandler } = require(path.join(pkg, 'dist/mcp/tools.js'));
  const digest = createHash('sha256');
  const files = fs.readdirSync(src, {recursive:true, withFileTypes:true})
    .filter(f => f.isFile() && f.name.endsWith('.mjs'))
    .map(f => path.relative(src, path.join(f.parentPath, f.name)).replaceAll('\\','/')).sort();
  const all = new Map();
  for (const file of files) {
    const source = fs.readFileSync(path.join(src, file), 'utf8').replaceAll('\r\n', '\n');
    digest.update(file + '\0' + source + '\0');
    const dest = path.join(root, file);
    fs.mkdirSync(path.dirname(dest), {recursive:true});
    fs.writeFileSync(dest, source);
    const unit = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
    assert.equal(unit.parseDiagnostics.length, 0, file);
    const line = index => unit.getLineAndCharacterOfPosition(index).line + 1;
    const lines = source.split('\n');
    for (const item of unit.statements) {
      if (!ts.isFunctionDeclaration(item) || !item.name || !item.body) continue;
      const name = item.name.text;
      const start = line(item.getStart(unit));
      const end = line(item.end - 1);
      const rows = all.get(name) ?? [];
      rows.push({path:file, start, end, lines:lines.slice(start - 1, end)});
      all.set(name, rows);
    }
  }
  const sourceSha256 = digest.digest('hex');
  assert.equal(sourceSha256, baseline.sourceSha256, 'Run the location benchmark on this source tree first.');
  const names = baseline.metrics[0].batches.flatMap(row => row.names);
  assert.equal(new Set(names).size, names.length);
  for (const n of names) assert.equal(all.get(n)?.length, 1, n);
  google = await CodeGraph.init(root);
  const backend = google.getBackend();
  assert.equal(backend, 'node-sqlite');
  const stats = await google.indexAll();
  assert.ok(stats.success && !stats.filesErrored);
  assert.equal(stats.filesIndexed, files.length, 'Both tools must index the same set of files.');
  const handler = new ToolHandler(google);
  const invoke = connection({root});
  let id = 0;
  const rpc = (method, params) => invoke({jsonrpc:'2.0', id:++id, method, params});
  const init = await rpc('initialize', {protocolVersion:'2025-06-18', capabilities:{}, clientInfo:{name:'benchmark',version:'1'}});
  await invoke({jsonrpc:'2.0', method:'notifications/initialized'});
  const rows = [];
  for (const query of names) {
    const target = all.get(query)[0];
    const args = {query};
    const input = count(JSON.stringify(args));
    const row = {query, input};
    const first = await handler.execute('spannercg_explore', args);
    const second = await rpc('tools/call', {name:'graph_explore', arguments:args});
    for (const [label, result] of [['spannerCG', first], ['lcg', second.result]]) {
      assert.ok(result && !result.isError, label + ' failed for ' + query);
      assert.ok(result.content.length && result.content.every(c => typeof c.text === 'string'));
      const text = result.content.map(c => c.text).join('\n');
      const score = scoreBody(label === 'lcg' ? 'installed' : 'google', text,
        {...target, edit:target.start}, target.lines);
      row[label] = {tokens:count(text), matched:score.body};
    }
    rows.push(row);
  }
  const summary = {};
  for (const [key, part] of [['all', rows], ['bothMatched', rows.filter(r => r.spannerCG.matched && r.lcg.matched)]]) {
    const group = {requests:part.length, input:part.reduce((n, r) => n + r.input, 0)};
    for (const label of ['spannerCG', 'lcg']) {
      const response = part.reduce((n, r) => n + r[label].tokens, 0);
      group[label] = {matched:part.filter(r => r[label].matched).length, response, total:group.input + response};
    }
    summary[key] = group;
  }
  const result = {version:init.result.serverInfo.version, reference, backend, encoding:'o200k_base', sourceSha256, summary, rows};
  console.log(JSON.stringify(summary, null, 2));
  if (process.argv.includes('--write')) fs.writeFileSync(saved, JSON.stringify(result, null, 2) + '\n');
  if (process.argv.includes('--check')) assert.deepEqual(result, JSON.parse(fs.readFileSync(saved, 'utf8')));
} finally {
  if (google) await google.close();
  await disposeAll();
  enc.free();
  if (path.dirname(dir) !== base || !path.basename(dir).startsWith('lcg-bodies-') ||
      fs.realpathSync.native(dir) !== dir) throw Error('Unexpected temporary path.');
  fs.rmSync(dir, {recursive:true, maxRetries:5});
}
