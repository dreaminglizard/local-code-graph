// Check the published rows against the same checkout as the navigation run.
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { get_encoding } from 'tiktoken';

const read = file => readFileSync(new URL(file, import.meta.url), 'utf8').replaceAll('\r\n', '\n');
const load = file => JSON.parse(read(file));
const nav = load('public-results.json'), body = load('public-bodies.json');
const version = load('../package.json').version;
const reference = load('reference/package-lock.json').packages['node_modules/@google-cloud/spannercg'].version;
assert.equal(body.backend, 'node-sqlite');
assert.equal(body.reference, reference);
for (const data of [nav, body]) {
  assert.equal(data.version, version);
  assert.equal(data.encoding, 'o200k_base');
}
assert.equal(body.sourceSha256, nav.sourceSha256);
const names = nav.metrics[0].batches.flatMap(b => b.names);
assert.equal(names.length, nav.eligible);
assert.equal(new Set(names).size, nav.eligible);
assert.deepEqual(body.rows.map(row => row.query), names);
assert.deepEqual(nav.metrics.map(m => m.summary.batchSize), [1, 16]);
const enc = get_encoding(body.encoding);
try {
  for (const row of body.rows) {
    assert.deepEqual(Object.keys(row).sort(), ['input', 'lcg', 'query', 'spannerCG']);
    assert.equal(row.input, enc.encode_ordinary(JSON.stringify({query:row.query})).length);
    for (const side of [row.lcg, row.spannerCG]) {
      assert.deepEqual(Object.keys(side).sort(), ['matched', 'tokens']);
      assert.ok(Number.isSafeInteger(side.tokens) && side.tokens >= 0);
      assert.equal(typeof side.matched, 'boolean');
    }
  }
} finally { enc.free(); }

function summarize(rows) {
  const input = rows.reduce((sum, row) => sum + row.input, 0);
  const side = name => {
    const response = rows.reduce((sum, row) => sum + row[name].tokens, 0);
    return {matched:rows.filter(row => row[name].matched).length, response, total:input + response};
  };
  return {requests:rows.length, input, spannerCG:side('spannerCG'), lcg:side('lcg')};
}
const all = summarize(body.rows);
const bothMatched = summarize(body.rows.filter(row => row.lcg.matched && row.spannerCG.matched));
assert.deepEqual(body.summary, {all, bothMatched});

const format = n => n.toLocaleString('en-US');
const saved = (a, b) => ((1 - b / a) * 100).toFixed(1) + '%';
const reduction = saved(all.spannerCG.total, all.lcg.total);
const scale = 525 / Math.max(all.spannerCG.total, all.lcg.total);
function bar(label, data, y, color) {
  return `    <text x="44" y="${y}">${label}</text>
    <rect x="295" y="${y - 25}" width="525" height="31" rx="5" fill="#24354c"/>
    <rect x="295" y="${y - 25}" width="${(data.total * scale).toFixed(3)}" height="31" rx="5" fill="${color}"/>
    <text x="986" y="${y}" text-anchor="end">${format(data.total)}</text>
    <text x="1156" y="${y}" text-anchor="end">${data.matched} / ${all.requests}</text>`;
}
const chart = `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="334" viewBox="0 0 1200 334" role="img" aria-labelledby="title desc">
  <title id="title">Tool tokens for ${all.requests} function lookups</title>
  <desc id="desc">SpannerCG used ${format(all.spannerCG.total)} tokens and returned ${all.spannerCG.matched} complete functions. Local Code Graph used ${format(all.lcg.total)} tokens and returned ${all.lcg.matched} complete functions.</desc>
  <rect width="1200" height="334" rx="18" fill="#101b2c"/>
  <g font-family="Arial,Helvetica,sans-serif" fill="#eff6ff">
    <text x="44" y="55" font-size="32" font-weight="bold">Tool tokens for ${all.requests} function lookups</text>
    <text x="1156" y="55" text-anchor="end" font-size="29" fill="#71edc1" font-weight="bold">${reduction} fewer tokens</text>
    <g font-size="19" fill="#b7c7dc">
      <text x="44" y="110">Default explore tool</text>
      <text x="986" y="110" text-anchor="end">Tokens</text>
      <text x="1156" y="110" text-anchor="end">Full bodies</text>
    </g>
    <g font-size="24" font-weight="600">
${bar('SpannerCG', all.spannerCG, 165, '#a6bcde')}
${bar('Local Code Graph', all.lcg, 229, '#61e3b6')}
    </g>
    <path d="M44 266H1156" stroke="#374963"/>
    <text x="44" y="307" font-size="20" fill="#b7c7dc">Local SQLite · SpannerCG ${reference} and LCG ${version} · arguments + responses · o200k_base</text>
  </g>
</svg>
`;
const target = '../docs/benchmark.svg';
if (process.argv.includes('--write-chart')) {
  writeFileSync(new URL(target, import.meta.url), chart);
} else {
  assert.equal(read(target), chart, 'Regenerate the benchmark chart with --write-chart');
  const samples = [[all.spannerCG.total, all.lcg.total], [bothMatched.spannerCG.total, bothMatched.lcg.total],
    ...nav.metrics.map(({summary:m}) => [m.rgTotal, m.graphTotal])];
  for (const file of ['../README.md', '../README.ko.md', 'README.md']) {
    const lines = read(file).split('\n');
    for (const [a,b] of samples) {
      assert(lines.some(line => line.includes(format(a)) && line.includes(format(b)) && line.includes(saved(a,b))),
        'Outdated or missing comparison in ' + file);
    }
  }
}
console.log('Verified ' + body.rows.length + ' public function queries, ' + reduction + ' fewer tool tokens.');
