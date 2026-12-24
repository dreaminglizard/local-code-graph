// Measure only name arguments and text results. No model, timing, or third-party repository.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { get_encoding } from 'tiktoken';
import { connection } from '../src/mcp.mjs';
import { disposeAll } from '../src/resident.mjs';

const src = fileURLToPath(new URL('../src/', import.meta.url));
const saved = fileURLToPath(new URL('public-results.json', import.meta.url));
const base = fs.realpathSync.native(os.tmpdir());
const dir = fs.mkdtempSync(path.join(base, 'lcg-public-'));
const root = path.join(dir, 'project');
const enc = get_encoding('o200k_base');
const count = s => enc.encode_ordinary(s).length;
const digest = createHash('sha256');
process.env.LCG_HOME = path.join(dir, 'cache');

try {
  // The reference comes from declarations in source, independently of either tool.
  const defs = new Map();
  const files = fs.readdirSync(src, {recursive:true, withFileTypes:true})
    .filter(f => f.isFile() && f.name.endsWith('.mjs'))
    .map(f => path.relative(src, path.join(f.parentPath, f.name)).replaceAll('\\','/')).sort();
  for (const file of files) {
    const source = fs.readFileSync(path.join(src, file), 'utf8').replaceAll('\r\n', '\n');
    digest.update(file + '\0' + source + '\0');
    const dest = path.join(root, file);
    fs.mkdirSync(path.dirname(dest), {recursive:true});
    fs.writeFileSync(dest, source);
    source.split('\n').forEach((line, i) => {
      const m = /^(?:export )?(?:async )?function ([a-zA-Z_]\w*)\(/.exec(line);
      if (!m) return;
      const sites = defs.get(m[1]) ?? [];
      sites.push(file + ':' + (i + 1));
      defs.set(m[1], sites);
    });
  }
  const targets = [...defs.keys()].filter(name => defs.get(name).length === 1).sort();
  assert.ok(targets.length >= 16);
  const invoke = connection({root});
  let id = 0;
  const rpc = (method, params) => invoke({jsonrpc:'2.0', id:++id, method, params});
  const init = await rpc('initialize', {protocolVersion:'2025-06-18', capabilities:{}, clientInfo:{name:'benchmark',version:'1'}});
  await invoke({jsonrpc:'2.0', method:'notifications/initialized'});
  const metrics = [];
  for (const size of [1, 16]) {
    const batches = [];
    for (let offset = 0; offset < targets.length; offset += size) {
      const names = targets.slice(offset, offset + size);
      const args = {names};
      const pattern = '^(?:export )?(?:async )?function (' + names.join('|') + ')\\(';
      // Fixed flags and the declaration syntax are free to the search adapter.
      // Both sides are charged for exactly the same JSON names array.
      const rg = execFileSync('rg', ['--no-config','--with-filename','--line-number',
        '--no-heading','--color','never','--path-separator','/','--sort','path',
        '--no-ignore','--only-matching','--replace','$1','-e',pattern,'--',...files],
        {cwd:root,encoding:'utf8',windowsHide:true,timeout:30000}).replaceAll('\r\n','\n').trimEnd();
      const answer = await rpc('tools/call', {name:'graph_explore', arguments:args});
      assert.ok(answer.result && !answer.result.isError, 'MCP request failed');
      const graph = answer.result.content[0].text.replaceAll('\r\n', '\n').trimEnd();
      const rows = graph.split('\n');
      const ambiguous = [];
      let graphHits = 0;
      let rgHits = 0;
      for (const [i, name] of names.entries()) {
        const [expected] = defs.get(name);
        if (rg.split('\n').includes(expected + ':' + name)) rgHits++;
        const line = names.length === 1 ? rows.at(-1) : rows.find(s => s.startsWith((i + 1) + ' '));
        const value = names.length === 1 ? line : line?.slice(String(i + 1).length + 1);
        if (value?.startsWith('ambiguous ')) ambiguous.push(name);
        if (value?.split(/[ ;]/).includes(expected)) graphHits++;
      }
      batches.push({names, input:count(JSON.stringify(args)), rg:count(rg), graph:count(graph),
        rgHits, graphHits, ambiguous});
    }
    const sum = key => batches.reduce((n, b) => n + b[key], 0);
    const summary = {batchSize:size,calls:batches.length,input:sum('input'),rgResponse:sum('rg'),
      graphResponse:sum('graph'),rgTotal:sum('input')+sum('rg'),graphTotal:sum('input')+sum('graph'),
      rgHits:sum('rgHits'),graphHits:sum('graphHits'),ambiguous:batches.flatMap(b=>b.ambiguous).length};
    metrics.push({summary, batches});
    console.log(JSON.stringify(summary));
  }
  const result = {version:init.result.serverInfo.version,encoding:'o200k_base',files:files.length,
    sourceSha256:digest.digest('hex'),eligible:targets.length,metrics};
  const output = JSON.stringify(result, null, 2) + '\n';
  if (process.argv.includes('--write')) fs.writeFileSync(saved, output);
  if (process.argv.includes('--check')) assert.deepEqual(result, JSON.parse(fs.readFileSync(saved, 'utf8')));
} finally {
  enc.free();
  await disposeAll();
  if (path.dirname(dir) !== base || !path.basename(dir).startsWith('lcg-public-') ||
      fs.realpathSync.native(dir) !== dir) throw Error('Unexpected temporary path.');
  fs.rmSync(dir, {recursive:true, maxRetries:5});
}
