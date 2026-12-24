// Compare cold and incremental results without comparing SQLite row IDs.
import {test} from 'node:test';
import {strict as assert} from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {graphPath} from '../src/files.mjs';
import {disposeAll} from '../src/resident.mjs';
import {jvmStatus} from '../src/providers/jvm.mjs';
import {streamBudget} from '../src/providers/python.mjs';
import {sandbox} from './support.mjs';

function searchProof(db){
  const symbols=db.prepare('SELECT id FROM symbols ORDER BY path,line,col,kind,qual,name,finish,id').all();
  const ids=new Map(symbols.map(({id},i)=>[id,i]));
  const id=n=>{assert(ids.has(n));return ids.get(n);};
  const terms=db.prepare('SELECT rowid,terms FROM search').all().map(r=>JSON.stringify([id(r.rowid),r.terms])).sort();
  const ranks=db.prepare('SELECT term,id,importance FROM lexicon').all().map(r=>JSON.stringify([r.term,id(r.id),r.importance])).sort();
  assert.equal(terms.length,symbols.length);
  return {terms,ranks};
}
function environment(t,initial){
  const {root,run:execute,write:put}=sandbox(t,initial);
  t.after(()=>disposeAll());
  const inspect=()=>{
    const db=new DatabaseSync(graphPath(root),{readOnly:true,allowExtension:false});
    try{
      const edges=db.prepare(`SELECT a.path,a.qual,r.line,r.col,r.kind,r.origin,r.confidence,r.name,
        b.path AS tpath,b.line AS dline,b.col AS dcol,b.qual AS tqual
        FROM refs r JOIN symbols a ON a.id=r.src LEFT JOIN symbols b ON b.id=r.dst
        ORDER BY a.path,a.qual,r.line,r.col,r.kind,r.origin,r.name,b.path,b.line,b.col`).all();
      const ids=Object.fromEntries(db.prepare("SELECT qual,id FROM symbols WHERE kind='function'").all().map(q=>[q.qual,q.id]));
      return {rows:{edges,search:searchProof(db)},ids};
    } finally {db.close();}
  };
  const run=(opts={})=>execute('sync',[],{workers:1,...opts});
  return {inspect,put,run,root};
}
test('all sources are available to the first batch and the next change invalidates its dependency',async t=>{
  t.mock.method(os,'freemem',()=>2048*1024*1024);
  const inputs={'a.py':'from zlast import Writer\ndef emit(x: Writer):\n    return x.log()\n',
    'zlast.py':'class Writer:\n    def log(self): return 3\n'};
  for(let i=0;i<156;i++)inputs['p'+i+'.py']='from zlast import Writer\ndef step'+i+'(w: Writer):\n    return w.log()\n';
  const {run,inspect,put}=environment(t,inputs);
  const first=await run();
  const p=first.providers[0];
  assert.equal(first.files,158);assert.equal(p.calls,157);assert.equal(p.method,'program');
  assert.equal(p.fallback,undefined);assert.equal(p.issues,0);
  assert(p.profile.libraryReads>0);
  assert(p.profile.waiting>=0&&first.sync.stages.overlap>=0);
  assert(inspect().rows.edges.some(e=>e.path==='a.py'&&e.tpath==='zlast.py'&&e.confidence==='pyright'));
  put('zlast.py','class Writer:\n\n    def log(self): return 3\n');
  const r=await run(),after=inspect();
  assert.equal(r.providers[0].calls,157);
  assert.equal(after.rows.edges.filter(e=>e.confidence==='pyright'&&e.dline===3).length,157);
  await run({mode:'full',rebuild:true});assert.deepEqual(inspect().rows,after.rows);
});
test('same-layout call edits keep declaration IDs, backlinks and ranking',async t=>{
  const {run,inspect,put}=environment(t,{
    'use.ts':'import {choose} from "./values"; export function run(){return choose()}',
    'values.ts':'function left(){return 1} function rite(){return 2} export function choose(){return left()}',
    ...Object.fromEntries(Array.from({length:12},(_,i)=>['keep'+i+'.ts','export const k'+i+'=true;']))
  });
  await run();const before=inspect();
  put('values.ts','function left(){return 1} function rite(){return 2} export function choose(){return rite()}');
  const now=await run(),after=inspect();
  assert.equal(now.sync.retained,1);
  assert.equal(before.ids.choose,after.ids.choose);
  assert(after.rows.edges.some(e=>e.qual==='run'&&e.tqual==='choose'));
  assert(after.rows.edges.some(e=>e.qual==='choose'&&e.tqual==='rite'));
  assert(!after.rows.edges.some(e=>e.qual==='choose'&&e.tqual==='left'));
  await run({mode:'full',rebuild:true});
  assert.deepEqual(inspect().rows,after.rows);
});
test('a bad file cancels the cold stream cleanly and valid sources still get checked',async t=>{
  t.mock.method(os,'freemem',()=>2048*1024*1024);
  const inputs=Object.fromEntries(Array.from({length:105},(_,i)=>['good'+i+'.py','def f'+i+'(): return 1\ndef g'+i+'(): return f'+i+'()\n']));
  inputs['bad.py']=Buffer.from([255,254,0,64,0,0]);
  const {run}=environment(t,inputs);
  const initial=await run();
  assert.equal(initial.providers[0].calls,105);
  assert.equal(initial.providers[0].files,105);
  assert.equal(initial.providers[0].state,'active');
  assert.equal(initial.warnings,1);
});
test('moving, adding and removing declarations rechecks inbound edges and search terms',async t=>{
  const src='export function pick(){return 42}\nexport function next(){return pick()}\n';
  const extra='export function helper(){return next()}\n';
  const {run,inspect,put}=environment(t,{
    'use.ts':'import {pick,next,helper} from "./a"; export function use(){return pick()+next()+helper()}',
    'a.ts':src,...Object.fromEntries(Array.from({length:15},(_,i)=>['z'+i+'.ts','export const k'+i+'=false;']))
  });
  await run();
  const first=inspect();
  put('a.ts','// 🧪\n\n'+src+extra);
  const changed=await run(),after=inspect();
  assert.equal(changed.sync.retained,1);
  assert.equal(after.ids.pick,first.ids.pick);
  assert(after.rows.edges.some(e=>e.qual==='use'&&e.tqual==='pick'&&e.dline===3));
  assert(after.rows.edges.some(e=>e.qual==='use'&&e.tqual==='helper'&&e.dline===5));
  await run({mode:'full',rebuild:true});assert.deepEqual(inspect().rows,after.rows);
  await run({mode:'auto',rebuild:true});
  put('a.ts',src);
  const restored=await run();
  assert.equal(restored.sync.retained,1);
  assert.deepEqual(inspect().rows,first.rows);
});
test('a full relink can retain declarations while changing every file',async t=>{
  const {run,inspect,put}=environment(t,{
    'a.ts':'export function ping(){return 1} export function pong(){return 2}',
    'b.ts':'import {ping,pong} from "./a"; export const b=()=>ping();'
  });
  await run();
  put('a.ts','export function ping(){return pong()} export function pong(){return 2}');
  put('b.ts','import {ping,pong} from "./a"; export const b=()=>pong();');
  const update=await run(),after=inspect();
  assert.equal(update.sync.relink.partial,false);
  assert.equal(update.sync.retained,2);
  assert(after.rows.edges.some(e=>e.qual==='b'&&e.tqual==='pong'));
  assert(!after.rows.edges.some(e=>e.qual==='b'&&e.tqual==='ping'));
  await run({mode:'full',rebuild:true});assert.deepEqual(inspect().rows,after.rows);
});
test('concurrent Pyright batches can cross partitions and the last file can still move',async t=>{
  t.mock.method(os,'freemem',()=>6*1024**3);
  t.mock.method(os,'availableParallelism',()=>6);
  const inputs=Object.fromEntries(Array.from({length:641},(_,i)=>['m'+String(i).padStart(3,'0')+'.py','x=42\n']));
  inputs['m000.py']='from m012 import build\ndef start(): return build()\n';
  inputs['m012.py']='from m640 import finish\ndef build(): return finish()\n';
  inputs['m640.py']='def finish(): return 42\n';
  const {run,inspect,put}=environment(t,inputs);
  const initial=await run({workers:2});
  assert.equal(initial.sync.stages.readers,2);
  assert.equal(initial.sync.pool.fallback,undefined);
  const provider=initial.providers[0];
  assert.equal(provider.concurrent,2);assert.equal(provider.calls,2);assert.equal(provider.fallback,undefined);
  assert.equal(provider.queries,2);assert.equal(provider.method,'program');
  const before=inspect();
  assert(before.rows.edges.some(e=>e.qual==='start'&&e.tqual==='build'&&e.confidence==='pyright'));
  put('m640.py','\n\ndef finish(): return 7\n');
  const update=await run(),now=inspect();
  assert(update.providers[0].session);
  assert(now.rows.edges.some(e=>e.qual==='build'&&e.tqual==='finish'&&e.dline===3&&e.confidence==='pyright'));
  await run({mode:'full',rebuild:true});assert.deepEqual(inspect().rows,now.rows);
});
test('a compiler setup failure cannot publish unverified edits over a checked revision',
  {skip:!jvmStatus().jdk||!jvmStatus().kotlin},async t=>{
  const key='LCG_KOTLIN_PROFILE',saved=process.env[key];
  const restore=()=>{if(saved===undefined)delete process.env[key];else process.env[key]=saved;};
  t.after(restore);
  delete process.env[key];
  const {put,root,inspect,run}=environment(t,{'One.kt':'fun left() = 1\nfun main() = left()\n'});
  const initial=await run();
  assert.equal(initial.providers[0].state,'active');
  const previous=inspect();
  const profile=path.join(path.dirname(root),'bad-profile.json');
  fs.writeFileSync(profile,'{"schema":2}',{flag:'wx'});
  put('One.kt','fun next() = 2\nfun main() = next()\n');
  process.env[key]=profile;
  await assert.rejects(run(),/Invalid Kotlin classpath.*last checked revision is unchanged/);
  assert.deepEqual(inspect(),previous);
  delete process.env[key];
  const fixed=await run();
  assert.equal(fixed.providers[0].state,'active');
  assert(inspect().rows.edges.some(e=>e.qual==='main'&&e.tqual==='next'&&e.confidence==='kotlin'));
});
test('the streaming budget scales with resources and never splits a small project',async()=>{
  const files=Array.from({length:920},()=>({bytes:7770}));
  const slots=(mib,cores=16,items=files)=>streamBudget(items,mib*2**20,cores).slots;
  assert.equal(slots(1535),1);
  assert.equal(slots(1900,6),1);
  assert.equal(slots(1900,8),2);
  assert.equal(slots(1900),2);
  assert(streamBudget(files,1600*2**20,8).heap<streamBudget(files,2304*2**20,8).heap);
  assert.equal(slots(2047,16),2);
  assert.equal(slots(2048,12),3);
  assert.equal(slots(2048,11),2);
  assert.equal(slots(2350),3);
  assert.equal(slots(2559,12),3);
  assert.equal(slots(2560,12),3);
  assert.equal(slots(2560,11),2);
  assert.equal(slots(3071,16),3);
  assert.equal(slots(3072,16),3);
  assert.equal(slots(3072,15),3);
  assert.equal(slots(3600,16),3);
  assert.equal(slots(4095,16),3);
  assert.equal(slots(4096,16),4);
  assert.equal(slots(4096,15),3);
  assert.deepEqual([2048,2304,2688,4096].map(mib=>streamBudget(files,mib*2**20,16).heap),[420,470,510,470]);
  assert.equal(streamBudget(files,1023*2**20,16).heap,530);
  assert.equal(slots(3500,2),1);
  assert.equal(slots(7168,12),3);
  assert.equal(slots(7168,16),4);
  assert.equal(slots(12288),4);
  assert.equal(slots(16128,6),2);
  assert.equal(slots(16128,16,files.slice(0,120)),1);
});
test('K2 rechecks an exact restoration and fully rebuilds a different repair after structural errors',
  {skip:!jvmStatus().jdk||!jvmStatus().kotlin},async t=>{
  const source='fun first(): Int = 2\nfun second(): Int = 3\n';
  const {run,inspect,put}=environment(t,{'A.kt':source,'B.kt':'fun who() = first()+second()\n'});
  const init=await run();
  assert.equal(init.providers[0].state,'active');
  const original=inspect().rows;
  assert(original.edges.some(e=>e.qual==='who'&&e.tqual==='first'&&e.dline===1));
  const withPrefix='// new 📍 location\n  \n'+source;
  put('A.kt',withPrefix);
  const moved=await run(),actual=inspect().rows;
  assert.equal(moved.providers[0].method,'fir-delta');
  assert(actual.edges.some(e=>e.qual==='who'&&e.tqual==='first'&&e.dline===3&&e.confidence==='kotlin'));
  assert(actual.edges.some(e=>e.qual==='who'&&e.tqual==='second'&&e.dline===4&&e.confidence==='kotlin'));
  put('A.kt',source);
  await run();assert.deepEqual(inspect().rows,original);
  put('A.kt',source.replace('first','other'));
  const broken=(await run()).providers[0];
  assert.equal(broken.state,'partial');
  assert.equal(broken.method,'fir-rebuild');
  assert(broken.errors>0);
  assert(!inspect().rows.edges.some(e=>e.qual==='who'&&e.tqual==='first'));
  put('A.kt',source);
  const repaired=(await run()).providers[0];
  assert.equal(repaired.method,'fir-recheck');
  assert(repaired.session&&repaired.hot&&repaired.state==='active');
  assert.equal(repaired.reusedFiles,1);
  assert.deepEqual(repaired.profile.rechecked,{matched:2,checked:1,identical:true});
  assert.deepEqual(inspect().rows,original);
  put('A.kt',source.replace('first','other'));
  const again=(await run()).providers[0];
  assert.equal(again.state,'partial');assert.equal(again.method,'fir-rebuild');
  put('A.kt',source);
  put('B.kt','fun who() = first()+second()+1\n');
  const adjusted=(await run()).providers[0];
  assert.equal(adjusted.method,'fir-rebuild');
  assert(adjusted.session&&!adjusted.hot&&adjusted.state==='active');
  assert.equal(adjusted.profile.rechecked,undefined);
  assert(adjusted.profile.freshSources);assert.equal(adjusted.reusedFiles,0);
  const after=inspect().rows;
  put('B.kt','fun who() = first()+second()\n');
  await run();
  assert.deepEqual(inspect().rows,original);
  put('B.kt','fun who() = first()+second()+1\n');
  await run({mode:'full',rebuild:true});assert.deepEqual(inspect().rows,after);
  put('B.kt','fun who() = first()+second()\n');
  put('A.kt',withPrefix);
  await run({mode:'full',rebuild:true});assert.deepEqual(inspect().rows,actual);
});
test('a small TypeScript program can run during Pyright without changing either result',async t=>{
  t.mock.method(os,'freemem',()=>2048*1024*1024);
  const inputs=Object.fromEntries(Array.from({length:98},(_,i)=>['part'+i+'.py','from f import run\ndef f'+i+'(): return run()\n']));
  inputs['f.py']='def run(): return 1\n';
  inputs['a.ts']='export function id(x:number){return x}\n';
  inputs['b.ts']='import {id} from "./a"; export const see=()=>id(2);\n';
  const {run,inspect}=environment(t,inputs);
  const index=await run(),rows=inspect().rows;
  assert(index.sync.stages.typescriptOverlap>=0);
  assert(index.providers.every(p=>!p.fallback&&p.state==='active'));
  assert.equal(index.providers.find(p=>p.id==='pyright').calls,98);
  assert.equal(index.providers.find(p=>p.id==='compiler').calls,1);
  await run({mode:'full',rebuild:true});assert.deepEqual(inspect().rows,rows);
});

test('streaming a fresh Pyright Program checks the leading 64 jobs and all remaining callers',async t=>{
  const files={'origin.py':'def produce(): return 1\n'};
  // Enter the large-workspace path (at least 96 files), with additional
  // symbols and no calls to the target outside the counted set.
  for(let i=0;i<80;i++)files['support_'+i+'.py']='kind_'+i+' = 4\n';
  // At least 2,950 calls before the final group, with a separate source at
  // the end. The single-worker memory limit is independent of CPU count.
  const per=146,parts=27;
  for(let i=0;i<parts;i++){
    files['part'+String(i).padStart(3,'0')+'.py']='from origin import produce\n'+
      Array.from({length:per},(_,j)=>'def read_'+i+'_'+j+'(): return produce()\n').join('');
  }
  const {run,inspect,put}=environment(t,files);
  const initial=await run();
  const py=initial.providers.find(p=>p.id==='pyright');
  assert.equal(py.state,'active');assert.equal(py.fallback,undefined);
  assert.equal(py.queries,per*parts);assert.equal(py.calls,per*parts);
  assert.equal(initial.files,108);
  assert(py.batches>=2&&py.profile.evictions>=1,JSON.stringify(py.profile));
  assert(py.profile.starts>=1&&py.profile.retainedHeap>0);
  const calls=()=>inspect().rows.edges.filter(e=>e.tqual==='produce'&&e.confidence==='pyright'&&e.kind==='call');
  const before=calls();
  assert.equal(new Set(before.map(e=>e.qual)).size,parts*per);
  assert(before.every(e=>e.dline===1));
  put('origin.py','# moved\ndef produce(): return 1\n');
  const after=await run();
  assert.equal(after.providers.find(p=>p.id==='pyright').fallback,undefined);
  const moved=calls();
  assert.equal(moved.length,parts*per);
  assert(moved.every(e=>e.dline===2));
  assert.deepEqual(moved.map(e=>e.qual),before.map(e=>e.qual));
});

test('large K2 frames retain duplicate call sites through valid and rejected module changes',
  {skip:!jvmStatus().jdk||!jvmStatus().kotlin},async t=>{
  const declarations='fun touch() = Unit\nfun charge(x: Int): Int = x + 1\n';
  const n=520;
  const consumers='fun repeatAll() {\n'+'  touch()\n'.repeat(n)+'}\nfun value() = charge(4)\n';
  const {run,inspect,put}=environment(t,{'Api.kt':declarations,'Use.kt':consumers});
  const next=async(expected,whole)=>{
    const p=(await run()).providers.find(p=>p.id==='kotlin');
    assert.equal(p.state,expected);assert.equal(p.fallback,undefined);
    assert.equal(p.profile.freshSources,whole);
    assert(p.profile.decodedBytes>=64*1024&&p.profile.wireBytes<p.profile.decodedBytes);
    const rows=inspect().rows;
    const calls=rows.edges.filter(e=>e.qual==='repeatAll'&&e.confidence==='kotlin'&&e.tqual==='touch'&&e.kind==='call');
    assert.equal(calls.length,n);assert.equal(new Set(calls.map(e=>e.line)).size,n);
    return {p,rows};
  };
  const initial=await next('active',false);
  put('Api.kt',declarations.replace('charge','debit'));
  const broken=await next('partial',true);
  assert(broken.p.errors>0);
  put('Api.kt',declarations);
  const restored=await next('active',false);
  assert.equal(restored.p.method,'fir-recheck');assert(restored.p.profile.rechecked.identical);
  assert.deepEqual(restored.rows,initial.rows);
  const valid=declarations.replace('x: Int','x: Int, y: Int = 2').replace('x + 1','x + y');
  put('Api.kt',valid);
  const changed=await next('active',true);
  assert.equal(changed.p.method,'fir-rebuild');assert.equal(changed.p.reusedFiles,0);
  put('Use.kt',consumers.replace('charge(4)','charge(4, 5)'));
  const modified=await next('active',true);
  assert(modified.rows.edges.some(e=>e.tqual==='charge'&&e.confidence==='kotlin'));
  put('Api.kt',declarations);
  const rejected=await next('partial',true);
  assert(rejected.p.errors>0);
  put('Use.kt',consumers);
  const repaired=await next('active',true);
  assert.deepEqual(repaired.rows,initial.rows);
});

test('the K2 source-session limit creates a new compiler project without losing overloads',
  {skip:!jvmStatus().jdk||!jvmStatus().kotlin},async t=>{
  const api=n=>'fun value(s: String) = s.length\nfun value(x: Int, factor: Int = '+n+') = x * factor\n';
  const {run,inspect,put}=environment(t,{'Scale.kt':api(1),'Client.kt':'fun viaInt() = value(3)\nfun viaString() = value("k")\n'});
  await run();
  for(let i=1;i<=10;i++){
    put('Scale.kt',api(i+1));
    const result=(await run()).providers.find(p=>p.id==='kotlin');
    assert.equal(result.fallback,undefined);assert.equal(result.state,'active');
    assert.equal(result.method,'fir-rebuild');assert.equal(result.reusedFiles,0);
    assert.equal(result.profile.freshSources,i!==9);
    const calls=inspect().rows.edges.filter(e=>e.tqual==='value'&&e.confidence==='kotlin'&&e.kind==='call');
    assert.deepEqual(calls.map(e=>[e.qual,e.dline]),[['viaInt',2],['viaString',1]]);
  }
});

test('three Pyright programs share the entire import tree and preserve disjoint callers',async t=>{
  t.mock.method(os,'freemem',()=>7*1024**3);
  t.mock.method(os,'availableParallelism',()=>12);
  const inputs=Object.fromEntries(Array.from({length:650},(_,i)=>['m'+String(i).padStart(3,'0')+'.py',
    i<42?'from m649 import final_step\ndef entry_'+i+'(): return final_step()\n':'x=4\n']));
  inputs['m649.py']='def final_step(): return 9\n';
  const {run,inspect,put}=environment(t,inputs);
  const cold=await run({workers:2});
  const p=cold.providers.find(v=>v.id==='pyright');
  assert.equal(p.concurrent,3);assert.equal(p.profile.starts,3);
  assert.equal(p.fallback,undefined);assert.equal(p.calls,42);
  assert(p.profile.lanes.every(([queries])=>queries>0));
  assert.equal(p.profile.lanes.reduce((n,[q])=>n+q,0),42);
  put('m649.py','# shifted\ndef final_step(): return 2\n');
  const after=await run();
  assert.equal(after.providers[0].calls,42);
  const calls=inspect().rows.edges.filter(e=>e.tqual==='final_step'&&e.confidence==='pyright'&&e.kind==='call');
  assert.equal(new Set(calls.map(e=>e.qual)).size,42);
  assert(calls.every(e=>e.dline===2));
});

// A change in path may alter imports, JVM names and caller coordinates.
function moveFixture(root,from,to){
  const a=path.resolve(root,from),b=path.resolve(root,to);
  assert(a.startsWith(root+path.sep)&&b.startsWith(root+path.sep));
  assert.equal(fs.realpathSync.native(a),a);
  assert.equal(fs.realpathSync.native(path.dirname(b)),path.dirname(b));
  assert(!fs.lstatSync(b,{throwIfNoEntry:false}));
  fs.renameSync(a,b);
}
test('K2 rebuilds every source after a file rename and never reuses mismatched paths',
  {skip:!jvmStatus().jdk||!jvmStatus().kotlin},async t=>{
  const src='package toy\nfun lookup(x: Int) = x * 2\nfun lookup(x: String) = x.length\n';
  const {run,inspect,put,root}=environment(t,{'Api.kt':src,
    'Use.kt':'package toy\nfun main() = lookup(5) + lookup("x")\n'});
  const check=async(file)=>{
    const p=(await run()).providers.find(p=>p.id==='kotlin');
    assert.equal(p.state,'active');assert.equal(p.fallback,undefined);
    const rows=inspect().rows;
    const calls=rows.edges.filter(e=>e.qual==='main'&&e.tqual==='lookup'&&e.confidence==='kotlin');
    assert.equal(calls.length,2);
    assert.deepEqual(calls.map(e=>[e.tpath,e.dline]),[[file,2],[file,3]]);
    return {p,rows};
  };
  const before=await check('Api.kt');
  moveFixture(root,'Api.kt','새 모듈.kt');
  const moved=await check('새 모듈.kt');
  assert.equal(moved.p.method,'fir-rebuild');
  assert(moved.p.profile.freshSources&&moved.p.session);
  assert.equal(moved.p.profile.relocated,2);assert.equal(moved.p.reusedFiles,0);
  moveFixture(root,'새 모듈.kt','Api.kt');
  const after=await check('Api.kt');
  assert.equal(after.p.profile.relocated,2);assert.deepEqual(after.rows,before.rows);
  moveFixture(root,'Api.kt','새 모듈.kt');
  await run({mode:'full',rebuild:true});
  assert.deepEqual(inspect().rows,moved.rows);
  // A simultaneous edit has different bytes and needs a fresh project.
  await run({rebuild:true});
  moveFixture(root,'새 모듈.kt','Api.kt');
  put('Api.kt',src.replace('* 2','* 3'));
  const fresh=await check('Api.kt');
  assert.equal(fresh.p.method,'fir');
  assert.equal(fresh.p.profile.relocated,undefined);
  assert.equal(fresh.p.reusedFiles,0);
  await run({mode:'full',rebuild:true});assert.deepEqual(inspect().rows,fresh.rows);
});

test('a different TS source set resolves both a lost and a previously missing import',async t=>{
  const files={'data.ts':'export function rate(){return 2}\n',
    'a.ts':"import {rate} from './data';export function oldFee(){return rate()}\n",
    'b.ts':"import {rate} from './other';export function newFee(){return rate()}\n"};
  const {run,inspect,root}=environment(t,files);
  const edges=(rows)=>rows.edges.filter(x=>x.confidence==='compiler'&&x.kind==='call'&&x.tqual==='rate').map(x=>[x.qual,x.tpath]);
  await run();const before=inspect().rows;
  assert.deepEqual(edges(before),[['oldFee','data.ts']]);
  moveFixture(root,'data.ts','other.ts');
  const changed=await run();
  assert.equal(changed.providers[0].reusedFiles,0);
  const after=inspect().rows;
  assert.deepEqual(edges(after),[['newFee','other.ts']]);
  moveFixture(root,'other.ts','data.ts');
  await run();assert.deepEqual(inspect().rows,before);
  moveFixture(root,'data.ts','other.ts');
  await run({mode:'full',rebuild:true});assert.deepEqual(inspect().rows,after);
});

test('all Pyright jobs are reissued across a source-set change, including unchanged caller syntax',async t=>{
  t.mock.method(os,'freemem',()=>2500*1024*1024);
  t.mock.method(os,'availableParallelism',()=>8);
  const inputs=Object.fromEntries(Array.from({length:642},(_,i)=>['user'+i+'.py',
    'from '+(i%2?'first':'second')+' import apply\ndef cost'+i+'(): return apply('+i+')\n']));
  inputs['first.py']='def apply(value): return value + 3\n';
  const {run,inspect,root}=environment(t,inputs);
  const step=async(file,parity)=>{
    const r=await run({workers:2}),p=r.providers.find(x=>x.id==='pyright');
    assert.equal(p.state,'active');
    assert.equal(p.fallback,undefined);
    assert.equal(p.queries,642);assert.equal(p.concurrent,2);assert.equal(p.reusedFiles,0);
    assert.equal(p.profile.lanes.reduce((s,a)=>s+a[0],0),642);
    const rows=inspect().rows;
    const calls=rows.edges.filter(e=>e.tqual==='apply'&&e.confidence==='pyright');
    assert.equal(calls.length,321);
    assert(calls.every(e=>e.tpath===file&&Number(e.qual.slice(4))%2===parity));
    return rows;
  };
  const original=await step('first.py',1);
  moveFixture(root,'first.py','second.py');
  const moved=await step('second.py',0);
  moveFixture(root,'second.py','first.py');
  assert.deepEqual(await step('first.py',1),original);
  moveFixture(root,'first.py','second.py');
  await run({mode:'full',rebuild:true});assert.deepEqual(inspect().rows,moved);
});

test('input handoff requires the same verified hash and cannot cross root or reset boundaries',async()=>{
  const {matchingInputs,useSnapshot}=await import('../src/resident.mjs');
  const files=['a','b','c','d'].map((path,i)=>({path,hash:i<3?'h':null}));
  const changes=new Map([['b',{text:'new'}]]);
  const matched=matchingInputs(files,changes,p=>({hash:p==='c'?'other':'h',text:'previous'}));
  assert.deepEqual([...matched],[['b',{text:'new'}],['a',{text:'previous'}]]);
  assert.equal(changes.size,1);
  const handoffs=[],disposed=[];
  const step=(root,key,reset=false,failed=false)=>useSnapshot('test-transfer',root,key,{
    reset,transfer:s=>handoffs.push(s.key)
  },()=>({key,failed,dispose(){disposed.push(key);}}),async(s,hot)=>hot);
  try{
    assert.equal(await step('one','a'),false);
    assert.equal(await step('one','a'),true);
    assert.equal(await step('one','b'),false);
    assert.equal(await step('two','c'),false);
    assert.equal(await step('two','d',true),false);
    await step('two','e',true,true);
    await step('two','f');
    assert.deepEqual(handoffs,['a']);
  }finally{await disposeAll();}
  assert.deepEqual(disposed,['a','b','c','d','e','f']);
});

test('byte-weighted compiler lanes assign each file once, even if one lane drains the rest',async()=>{
  const {pythonQueue}=await import('../src/providers/python.mjs');
  assert.throws(()=>pythonQueue([],0),/worker count/);
  assert.throws(()=>pythonQueue([],5),/worker count/);
  for(const lanes of [1,2,3,4]){
    for(const n of [0,1,2,11,12,13,50,96,641,1217,1800]){
      const input=Array.from({length:n},(_,i)=>({path:'m'+i+'.py',bytes:i%23===0?200000:i%2===0?0:i*17%18000}));
      const original=input.slice();
      for(const pattern of [[0],[lanes-1],[0,lanes-1,0,Math.floor(lanes/2)]]){
        const tasks=pythonQueue(input,lanes),seen=new Set();
        let step=0;
        while(true){
          const batch=tasks.next(pattern[step++%pattern.length]);
          if(!batch)break;
          assert(batch.length>=1&&batch.length<=12);
          if(batch.length>1)assert(batch.reduce((t,f)=>t+f.bytes+1,0)<=80*1024);
          for(const f of batch){assert(!seen.has(f));seen.add(f);}
          assert.equal(seen.size,tasks.count);
        }
        assert.equal(seen.size,n);assert(input.every(f=>seen.has(f)));
        for(let i=0;i<lanes;i++)assert.equal(tasks.next(i),undefined);
        assert.deepEqual(input,original);
      }
    }
  }
});

test('the K2 heap policy preserves the small configuration without thread or memory headroom',async()=>{
  const {kotlinVmFlags}=await import('../src/providers/jvm.mjs');
  const flags=(free,cpus)=>kotlinVmFlags(free*1024*1024,cpus);
  for(const [free,cpus,heap] of [[1791,16,560],[1792,4,800],[4096,3,560],[8192,16,800]]){
    const args=flags(free,cpus);
    assert.deepEqual(args.filter(a=>a.startsWith('-Xmx')),['-Xmx'+heap+'m']);
    assert(args.includes(cpus<4?'-XX:+UseSerialGC':'-XX:+UseParallelGC'));
    assert(args.includes('-XX:ActiveProcessorCount='+Math.min(cpus,4)));
    assert.equal(args.includes('-Xms160m'),heap===800);
  }
});
