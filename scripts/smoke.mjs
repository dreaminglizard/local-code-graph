import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';

const temp=fs.realpathSync.native(os.tmpdir()),dir=fs.mkdtempSync(path.join(temp,'lcg-smoke-'));
const root=path.join(dir,'payments');
fs.mkdirSync(root);
fs.writeFileSync(path.join(root,'quotes.py'),'def tax(v):\n    return v * 0.1\n');
fs.writeFileSync(path.join(root,'orders.py'),'from quotes import tax as fee\ndef submit(v):\n    return fee(v)\n');
fs.writeFileSync(path.join(root,'test_orders.py'),'from orders import submit\ndef test_order():\n    assert submit(30) == 3\n');
const cli=process.argv[2] || fileURLToPath(new URL('../bin/lcg.mjs',import.meta.url));
const run=(args,input)=>{
  const r=spawnSync(process.execPath,[cli,...args],{cwd:root,env:{...process.env,LCG_HOME:path.join(dir,'cache')},windowsHide:true,encoding:'utf8',input,timeout:60000});
  if(r.error) throw r.error;
  assert.equal(r.status,0,r.stderr);
  return r.stdout;
};
try {
  const info=JSON.parse(run(['doctor','--json']));
  assert.equal(info.status,'ok');assert.ok(info.fts5);
  assert.ok(info.languages.includes('kotlin'));
  const req=[
    {id:1,method:'initialize',params:{protocolVersion:'2025-11-25',capabilities:{},clientInfo:{name:'offline-check',version:'1'}}},
    {method:'notifications/initialized'},
    {id:2,method:'tools/list'},
    {id:3,method:'tools/call',params:{name:'graph_explore',arguments:{root,query:'tax'}}},
    {id:4,method:'tools/call',params:{name:'graph_trace',arguments:{root,kind:'path',query:'test_order',to:'tax'}}},
    {id:5,method:'tools/call',params:{name:'graph_trace',arguments:{root,kind:'impact',query:'tax'}}},
  ].map(m=>JSON.stringify({jsonrpc:'2.0',...m})).join('\n')+'\n';
  const messages=run(['mcp'],req).trim().split('\n').map(s=>JSON.parse(s));
  assert.deepEqual(messages.map(m=>m.id),[1,2,3,4,5]);
  assert.equal(messages[1].result.tools.length,3);
  assert.match(messages[2].result.content[0].text,/submit/);
  assert.match(messages[3].result.content[0].text,/test_order[\s\S]*submit[\s\S]*tax/);
  assert.match(messages[4].result.content[0].text,/test_orders.py/);
  assert.equal(run(['where','submit','tax']).trim().replaceAll('\r',''),'1 orders.py:2\n2 quotes.py:1');
  assert.equal(run(['peek','tax']).trim().replaceAll('\r',''),'quotes.py:1\ndef tax(v):\n    return v * 0.1');
  fs.writeFileSync(path.join(root,'Example.kt'),'fun kotlinPrice(n: Int): Int = n * 2\n');
  assert.match(run(['peek','kotlinPrice']),/Example\.kt:1[\s\S]*n \* 2/);
  fs.writeFileSync(path.join(root,'quotes.py'),'def tax(v):\n    return v * 0.2\n');
  const change=JSON.parse(run(['explore','tax','--json']));
  assert.equal(change.sync.updated,1);
  assert.equal(change.sync.contentOnly,1);
  assert.equal(change.symbol.callers.items[0].name,'submit');
  assert.match(change.symbol.source.text,/0\.2/);
  console.log('PASS · '+info.version+' · SQLite '+info.sqlite+' · MCP stdio, call path, test impact, no-network fixture, incremental refresh');
} finally {
  if(path.dirname(dir)===temp && fs.realpathSync.native(dir)===dir && path.basename(dir).startsWith('lcg-smoke-'))
    fs.rmSync(dir,{recursive:true,force:true,maxRetries:5,retryDelay:200});
}
