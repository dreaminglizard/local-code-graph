import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { graphPath,legacyGraphPath } from '../src/files.mjs';
import { cli,sandbox,sample } from './support.mjs';
import { boundedRequests,streamBudget } from '../src/providers/python.mjs';
import { openGraph,setMeta,meta } from '../src/store.mjs';
import { connection } from '../src/mcp.mjs';
import { health,countCall } from '../src/health.mjs';
import { kotlinInputs } from '../src/providers/jvm.mjs';
import { fileURLToPath } from 'node:url';

const rpc=(id,method,params={})=>({jsonrpc:'2.0',id,method,params});
const request=(id,args,name='graph_explore')=>rpc(id,'tools/call',{name,arguments:args});

test('capacity retries preserve every job once and propagate unrepairable failures',async()=>{
  const all=Array.from({length:24},(_,i)=>i),seen=[],stats={};
  await boundedRequests(all,async rows=>{
    if(rows.length>3)throw Error('Pyright exited 134 (heap limit)');
    seen.push(...rows);
  },stats);
  assert.deepEqual(seen,all);
  assert.equal(stats.retries,7);
  for(const message of ['Source changed during analysis','Pyright exited 1 (access denied)','Malformed reply']){
    let calls=0;
    await assert.rejects(boundedRequests(all,async()=>{calls++;throw Error(message);},{}),e=>e.message===message);
    assert.equal(calls,1);
  }
  await assert.rejects(boundedRequests([1],async()=>{throw Error('Pyright time limit');},{}),/time limit/);
  const large=Array.from({length:1400},()=>({bytes:9800}));
  assert.equal(streamBudget(large,2**30,24).slots,1);
  assert.equal(streamBudget(large,5*2**30,24).slots,2);
  assert(streamBudget(large,16*2**30,24).heap<700);
});

test('mixed CSS and Python use bounded compiler streaming with full-tree imports',async t=>{
  const files={'style.css':'.box { display: block; }','last.py':'def final_cost(): return 2\n'};
  for(let i=0;i<98;i++)files['entry'+i+'.py']='from last import final_cost\ndef launch'+i+'(): return final_cost()\n';
  const {run}=sandbox(t,files);
  const fast=await run('index');
  const p=fast.providers.find(p=>p.id==='pyright');
  assert.equal(p.state,'active');assert.equal(p.method,'program');assert.equal(p.calls,98);
  assert.equal(p.fallback,undefined);assert(fast.sync.stages.overlap>=0);
  const full=await run('index',[],{mode:'full',rebuild:true,verify:true});
  const lsp=full.providers.find(p=>p.id==='pyright');
  assert.equal(lsp.method,'lsp');assert.equal(lsp.calls,p.calls);assert.equal(lsp.queries,p.queries);
});

test('syntax-only and verified callers never replace each other under contention',async t=>{
  const {run,child,root,write}=sandbox(t,sample);
  const initial=await run('index');
  const both=await Promise.all(Array.from({length:6},(_,i)=>child('path','testOrder','checkout',
    '--mode',i%2?'fast':'auto','--strict','--json')));
  both.forEach((r,i)=>{
    assert.equal(r.status,i%2?'no-path':'ok');
    assert.equal(r.generation,Number(r.sync.revision));
    if(!(i%2))assert.equal(r.generation,initial.generation);
  });
  write('src/api.ts','import {checkout} from "./cart";\n\nexport function handle(n:number){return checkout(n)}\n');
  const edits=await Promise.all(Array.from({length:5},()=>child('path','handle','checkout','--strict','--json')));
  for(const row of edits){
    assert.equal(row.generation,initial.generation+1);
    assert.equal(row.callSites[0].line,3);assert.equal(row.callSites[0].confidence,'compiler');
  }
  assert.equal(edits.filter(r=>!r.sync.cached).length,1);
  assert((await run('forget')).removed);
  for(const fast of [false,true]){
    const db=openGraph(root,fast);
    try{assert.equal(db.prepare('select count(*) n from files').get().n,0);}
    finally{db.close();}
  }
});

test('a live legacy client cannot downgrade a checked graph during or after migration',async t=>{
  const {run,child,root}=sandbox(t,sample);
  const initial=await run('index');
  const file=graphPath(root),legacy=legacyGraphPath(root);
  assert.notEqual(file,legacy);
  const seed=openGraph(root);
  try{seed.prepare('VACUUM main INTO ?').run(legacy);}
  finally{seed.close();}
  fs.unlinkSync(file);
  const old=new DatabaseSync(legacy,{allowExtension:false});
  try{
    old.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0');
    setMeta(old,'engine','1.4.5-3');
    setMeta(old,'migrationProbe','committed');
    old.exec('BEGIN IMMEDIATE');
    setMeta(old,'migrationProbe','not yet committed');
    const rows=await Promise.all(Array.from({length:4},()=>child('path','handle','checkout','--strict','--json')));
    assert(rows.every(r=>r.status==='ok'&&r.callSites[0].confidence==='compiler'));
    assert(rows.every(r=>r.generation===initial.generation+1));
    setMeta(old,'mode','fast');setMeta(old,'providers','[]');
    old.exec("DELETE FROM refs; DELETE FROM analysis; COMMIT;");
    const after=await run('status');
    assert.equal(after.mode,'auto');assert(after.sync.cached);
    assert.equal(after.providers[0].calls,initial.providers[0].calls);
    const db=openGraph(root);
    try{
      assert.equal(meta(db,'migrationProbe'),'committed');
      assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check,'ok');
      assert.equal(db.prepare('PRAGMA foreign_key_check').all().length,0);
    }finally{db.close();}
    assert(!fs.readdirSync(path.dirname(file)).some(name=>name.startsWith('.lcg-migrate-')));
  }finally{old.close();}
  assert((await run('forget')).removed);
  const cleared=new DatabaseSync(legacy,{readOnly:true});
  try{assert.equal(cleared.prepare('select count(*) n from files').get().n,0);}
  finally{cleared.close();}
});

test('a transient provider failure recovers on verify or after cooldown with no edit',async t=>{
  const {run,root}=sandbox(t,sample);
  await run('index');
  for(const verify of [true,false]){
    const db=openGraph(root);
    try{
      setMeta(db,'analysisGaps',JSON.stringify([{id:'compiler',state:'failed'}]));
      setMeta(db,'lastFailure',verify?Date.now():Date.now()-120000);
      db.exec("DELETE FROM analysis WHERE provider='compiler'");
    }finally{db.close();}
    if(verify){
      const cached=await run('where',['checkout']);
      assert(cached.sync.cached);assert.equal(cached.analysisGaps[0].state,'failed');
    }
    const result=await run('status',[],{verify});
    assert(!result.sync.cached);assert.equal(result.providers[0].state,'active');
    const saved=openGraph(root);
    try{assert.equal(meta(saved,'lastFailure'),'0');}
    finally{saved.close();}
  }
});

test('one stdio connection drains a burst in order per root without crossing project boundaries',t=>{
  const {home}=sandbox(t);
  const roots=Array.from({length:4},(_,i)=>{
    const dir=path.join(home,'root'+i);fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir,'site'+i+'.ts'),'export function lookup(){return '+i+'}\n');
    return dir;
  });
  const calls=Array.from({length:44},(_,i)=>request(i+2,{root:roots[i%4],names:['lookup']}));
  const frames=[rpc(1,'initialize',{clientInfo:{name:'codex-cli'}}),...calls];
  const result=spawnSync(process.execPath,[cli,'mcp'],{cwd:home,windowsHide:true,timeout:90000,
    input:frames.map(f=>JSON.stringify(f)+'\n').join(''),encoding:'utf8'});
  assert.equal(result.status,0,result.stderr);
  const rows=result.stdout.trim().split(/\r?\n/).map(x=>JSON.parse(x));
  assert.deepEqual(rows.map(r=>r.id).sort((x,y)=>x-y),frames.map(r=>r.id));
  const last=new Map();
  for(const {id,result} of rows.slice(1)){
    const slot=(id-2)%4;
    assert(!result.isError);assert.equal(result.content[0].text,'site'+slot+'.ts:1');
    assert(id>(last.get(slot)||0));last.set(slot,id);
  }
  assert.equal(health().totals[0].calls,44);
});

test('MCP distinguishes empty scopes, candidates and invalid file impact combinations',async t=>{
  const {root,write}=sandbox(t,{'hidden.ts':'export function findContent(){}','.gitignore':'*.ts\n'});
  const ask=connection();await ask(rpc(1,'initialize',{clientInfo:{name:'antigravity'}}));
  const call=async (args,tool)=>(await ask(request(2,{root,...args},tool))).result;
  const empty=await call({names:['findContent']});
  assert.match(empty.content[0].text,/Empty index.*ignored/);
  assert.match((await call({batch:[{query:'findContent'}]})).content[0].text,/Empty index/);
  write('.gitignore','\n');
  const miss=await call({names:['findCont']});
  assert.match(miss.content[0].text,/not-found findCont/);
  assert.match(miss.content[0].text,/Possible 1 .*findContent/);
  const args={kind:'impact',files:['hidden.ts']};
  assert.deepEqual(await call(args,'graph_trace'),await call({...args,kind:'affected'},'graph_trace'));
  for(const more of [{query:'findContent'},{batch:[{query:'findContent'}]}]){
    const error=await call({...args,...more},'graph_trace');
    assert(error.isError);assert.match(error.content[0].text,/affected.*files alone/);
  }
  const graph=health().totals.find(x=>x.tool==='graph_explore');
  assert.equal(graph.empty,2);assert.equal(graph.misses,3);
  const trace=health().totals.find(x=>x.tool==='graph_trace');
  assert.equal(trace.errors,2);
});

test('local counters retain only enumerated buckets and support complete opt-out',t=>{
  sandbox(t);
  const before=process.env.LCG_METRICS;
  t.after(()=>{if(before===undefined)delete process.env.LCG_METRICS;else process.env.LCG_METRICS=before;});
  const label='private-literal-567890';
  process.env.LCG_METRICS='0';
  countCall(label,label,1,{status:'ok'});
  const file=path.join(process.env.LCG_HOME,'health.sqlite');
  assert(!fs.existsSync(file));assert(!health().enabled);
  process.env.LCG_METRICS='1';
  countCall(label,label,75000,{query:label,status:'ambiguous',root:label,analysisGaps:[{state:'failed',status:label}]});
  const [stats]=health().totals;
  assert.equal(stats.client,'other');assert.equal(stats.tool,'other');
  assert.equal(stats.calls,1);assert.equal(stats.ambiguous,1);assert.equal(stats.missingCompilers,1);
  assert.equal(stats.over60s,1);
  assert(!fs.readFileSync(file).includes(Buffer.from(label)));
});

test('Kotlin pinning refuses corrupt or missing inputs even without a Gradle cache',t=>{
  const {home}=sandbox(t);
  const env={...process.env,LOCALAPPDATA:home,XDG_DATA_HOME:home,GRADLE_USER_HOME:home,LCG_KOTLIN_LIB:''};
  const src=fileURLToPath(new URL('../scripts/pin-kotlin.mjs',import.meta.url));
  const run=(...args)=>spawnSync(process.execPath,[src,...args],{cwd:home,env,encoding:'utf8',windowsHide:true,timeout:10000});
  const inputs=kotlinInputs();
  assert.equal(inputs.filter(e=>!e.optional).length,7);
  const missing=run('--check');
  assert.equal(missing.status,1);assert.match(missing.stderr,/trove4j-1\.0\.20200330\.jar/);
  const folder=path.join(home,process.platform==='win32'?'LocalCodeGraph':'local-code-graph','toolchains','kotlin-2.3.20');
  fs.mkdirSync(folder,{recursive:true});
  fs.writeFileSync(path.join(folder,inputs[0].filename),'corrupt');
  const invalid=run('--if-available');
  assert.equal(invalid.status,1);assert.match(invalid.stderr,/failed validation/);
});
