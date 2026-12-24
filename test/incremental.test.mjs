import {test} from 'node:test';
import {strict as assert} from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import {inflateRawSync} from 'node:zlib';
import {openGraph,meta} from '../src/store.mjs';
import {disposeAll,useSnapshot} from '../src/resident.mjs';
import {jvmStatus} from '../src/providers/jvm.mjs';
import {sandbox} from './support.mjs';

function inspect(root){
  const db=openGraph(root);
  try{
    const symbols=db.prepare('SELECT * FROM symbols ORDER BY path,line,col,id').all();
    const index=new Map(symbols.map((s,i)=>[s.id,i]));
    index.set(null,null);
    const ordered=xs=>xs.map(x=>JSON.stringify(x)).sort();
    const raw={};
    for(const row of db.prepare('SELECT provider,data FROM analysis').all()){
      raw[row.provider]=ordered(JSON.parse(inflateRawSync(row.data)).entries);
    }
    return {raw,conflicts:meta(db,'bindingConflicts'),
      possible:ordered(db.prepare('SELECT src,dst,line,col FROM possible_calls').all()
        .map(r=>[index.get(r.src),index.get(r.dst),r.line,r.col])),
      possibleRefs:ordered(db.prepare('SELECT src,dst,line,col FROM possible_refs').all()
        .map(r=>[index.get(r.src),index.get(r.dst),r.line,r.col])),
      files:ordered(db.prepare('SELECT path,lang,hash,diagnostic FROM files').all()),
      symbols:symbols.map(({id,parent,...s})=>({...s,parent:index.get(parent)})),
      refs:ordered(db.prepare('SELECT src,dst,confidence,origin,kind,name,owner,line,col FROM refs').all()
        .map(({src,dst,...r})=>[index.get(src),index.get(dst),r])),
      imports:ordered(db.prepare('SELECT * FROM imports').all()),
      rank:ordered(db.prepare('SELECT term,id,importance FROM lexicon').all().map(r=>[index.get(r.id),r.term,r.importance])),
      checks:JSON.parse(meta(db,'providers')).map(({id,state,issues,errors,linked,calls,emitted,ambiguous,diagnostics})=>
        ({id,state,issues,errors,linked,calls,emitted,ambiguous,diagnostics}))};
  }finally{db.close();}
}
async function compare({run,root}){
  const incremental=inspect(root);
  assert(incremental.checks.every(p=>p.state==='active'||p.state==='partial'));
  const cold=await run('index',[],{rebuild:true,mode:'full',workers:1});
  assert.equal(cold.sync.relink.partial,false);
  assert.deepEqual(inspect(root),incremental);
}
const filler=Object.fromEntries(Array.from({length:10},(_,i)=>['example'+i+'.ts','export const noop'+i+' = 42;']));

test('K2 incremental module preserves internal access, overloads, moved declarations and error recovery',
  {skip:!jvmStatus().kotlin},async t=>{
  const source=value=>`package pricing
internal fun choose(): Int { return Prices.cost(${value}) }
internal fun calculate(): Int { return choose() }
`;
  const box=sandbox(t,{
    'Prices.kt':'package pricing\ninternal object Prices {\n fun cost(i:Int)=1\n fun cost(s:String)=2\n}\n',
    'Quote.kt':source('8'),
    'Entry.kt':'package pricing\nfun total(): Int { return calculate() + choose() }\n',
    'Spare.kt':'package pricing\nfun other() = 1\n'
  });
  const initial=await box.run('index');
  assert.equal(initial.providers[0].state,'active',JSON.stringify(initial.providers));
  for(const value of ['"longer"', 'missingCall()', '9','"alternate"']){
    box.write('Quote.kt',source(value));
    const r=await box.run('sync'),p=r.providers[0];
    assert.equal(p.method,'fir-delta',JSON.stringify(p));
    assert.equal(p.reusedFiles,3);assert.equal(p.hot,true);
    if(value==='missingCall()'){
      assert.equal(p.state,'partial');assert(p.diagnostics.some(d=>d.line===2&&d.message.includes('missingCall')));
    }else{
      assert.equal(p.state,'active');
      assert(inspect(box.root).raw.kotlin.some(s=>s.includes('"target":"Prices.kt"')&&
        s.includes('"dline":'+(value.startsWith('"')?4:3))));
    }
  }
  await compare(box);
});
test('K2 refuses to reuse an inferred return type after a signature-affecting edit',
  {skip:!jvmStatus().kotlin},async t=>{
  const box=sandbox(t,{
    'Type.kt':'package app\nclass First { fun run() = 1 }\nclass Second { fun run() = 2 }\n',
    'Select.kt':'package app\ninternal fun pick() = First()\n',
    'Use.kt':'package app\nfun entry() = pick().run()\n',
  });
  await box.run('index');
  box.write('Select.kt','package app\ninternal fun pick() = Second()\n');
  const r=await box.run('sync');
  assert.equal(r.providers[0].state,'active',JSON.stringify(r.providers));
  assert.equal(r.providers[0].method,'fir-rebuild');
  assert.equal(r.providers[0].session,true);
  assert.equal(r.providers[0].hot,false);
  assert.equal(r.providers[0].reusedFiles,0);
  assert(inspect(box.root).raw.kotlin.some(s=>s.includes('"name":"run"')&&s.includes('"dline":3')));
  await compare(box);
});

test('Python scopes preserve aliases, indirect exports and callers, including negative-to-positive changes',async t=>{
  const source=s=>`from impl import A, B
def make():
    return ${s}()
def stable():
    return A()
`;
  const box=sandbox(t,{
    'impl.py':'class A:\n    def run(self): return 1\nclass B:\n    def run(self): return 2\n',
    'lib.py':source('A'),
    'api.py':'from lib import make as forward, stable\ndef get():\n    return forward()\ndef another():\n    return stable()\n',
    'entry.py':'from api import get as load\ndef use():\n    return load().run()\n',
    'unrelated.py':'from lib import stable\ndef separate():\n    return stable().run()\n',
    ...Object.fromEntries(Array.from({length:8},(_,i)=>['free'+i+'.py','def f(): return 1\n'])),
  });
  await box.run('index');
  for(const name of ['B','not_available','A','B']){
    box.write('lib.py',source(name));
    const changed=await box.run('sync'),p=changed.providers[0];
    assert.equal(p.state,'active');
    assert.equal(p.method,'program',JSON.stringify(p));
    assert(p.profile.selected<p.profile.candidateJobs,JSON.stringify(p));
    const rows=inspect(box.root).raw.pyright;
    const target=rows.find(s=>s.includes('"file":"entry.py"')&&s.includes('"name":"run"'));
    if(name==='not_available')assert.equal(target,undefined);
    else assert.equal(JSON.parse(target).dline,name==='B'?4:2);
    assert(rows.some(s=>s.includes('"file":"unrelated.py"')&&s.includes('"dline":2')));
  }
  await compare(box);
});

test('isolated snapshots invalidate on failure, overlap, changed roots, reset and forget',async t=>{
  t.after(()=>disposeAll());
  let made=0,closed=0;
  const f=(root,run,reset=false)=>useSnapshot('test',root,'key',{reset},()=>({id:++made,dispose(){closed++;}}),run);
  const probe=(s,hot)=>[s.id,hot];
  assert.deepEqual(await f('A',probe),[1,false]);
  assert.deepEqual(await f('A',probe),[1,true]);
  await assert.rejects(f('A',()=>{throw Error('interrupted');}),/interrupted/);
  assert.equal(closed,1);
  await f('A',async(prev)=>{
    assert.deepEqual(await f('A',probe),[3,false]);
    assert.equal(prev.id,2);
  });
  assert.equal(closed,2);
  assert.deepEqual(await f('B',probe),[4,false]);
  assert.deepEqual(await f('B',probe,true),[5,false]);
  await disposeAll('B');assert.equal(closed,made);
});

test('TS dependency closure refreshes transitive reexports, shifted spans and changed receivers',async t=>{
  const box=sandbox(t,{...filler,
    'types.ts':'export class Alpha { run(){return 1;} }\nexport class Beta { run(){return 2;} }\n',
    'choose.ts':'import { Alpha,Beta } from "./types";\nexport const choose = () => new Alpha();',
    'adapter.ts':'export { choose as load } from "./choose";',
    'entry.ts':'import { load } from "./adapter";\nexport function call(){return load().run();}',
  });
  await box.run('index');
  box.write('choose.ts','import { Alpha,Beta } from "./types";\nexport const choose = () => new Beta();');
  let r=await box.run('sync');
  assert.equal(r.providers[0].hot,true);
  assert(r.providers[0].reusedFiles>=10);assert.equal(r.sync.relink.partial,true);
  assert(inspect(box.root).raw.compiler.some(s=>s.includes('"file":"entry.ts"')&&s.includes('"target":"types.ts"')&&s.includes('"dline":2')));
  await disposeAll();
  box.write('types.ts','\nexport class Alpha { run(){return 1;} }\n\nexport class Beta { run(){return 2;} }\n');
  r=await box.run('sync');
  assert.equal(r.providers[0].hot,false);
  assert(r.providers[0].reusedFiles>=10);
  assert(inspect(box.root).raw.compiler.some(s=>s.includes('"file":"entry.ts"')&&s.includes('"target":"types.ts"')&&s.includes('"dline":4')));
  await compare(box);
});

test('excluded declaration files do not invalidate executable sources',async t=>{
  t.after(()=>disposeAll());
  const box=sandbox(t,{...filler,'entry.ts':'export const cost = globalCost();\n',
    'types.d.ts':'declare function globalCost(): string;\n'});
  const initial=await box.run('index');
  box.write('types.d.ts','\ndeclare function globalCost(): number;');
  const skipped=await box.run('sync');
  assert.equal(skipped.sync.cached,true);
  assert.equal(skipped.sync.updated,0);
  assert.equal(skipped.generation,initial.generation);
  assert.equal(skipped.files,11);
  assert.equal(skipped.providers[0].reusedFiles,0);
});

test('a changed ambient declaration, project alias, or file inventory discards the narrow TS plan',async t=>{
  const box=sandbox(t,{...filler,
    'entry.ts':'export function amount(){return globalCost()}\n',
    'types.ts':'function globalCost(): string {return "free"}\n'});
  const initial=await box.run('index');
  const cost=()=>box.run('path',['amount','globalCost'],{strict:true});
  assert.equal((await cost()).route.at(-1).line,1);
  box.write('types.ts','\nfunction globalCost(): number {return 1}\n');
  const updated=await box.run('sync');
  assert.equal(updated.sync.cached,false);
  assert.equal(updated.sync.updated,1);
  assert(updated.generation>initial.generation);
  assert.equal(updated.providers[0].reusedFiles,0);
  assert.equal((await cost()).route.at(-1).line,2);
  box.write('tsconfig.json',JSON.stringify({compilerOptions:{paths:{price:['./example0']}}}));
  let result=await box.run('sync');
  assert.equal(result.sync.relink.partial,false);assert.equal(result.providers[0].hot,false);
  box.write('new.ts','export const amount = globalCost();');
  result=await box.run('sync');
  assert.equal(result.providers[0].reusedFiles,0);
  fs.unlinkSync(path.join(box.root,'new.ts'));
  assert.equal((await box.run('sync')).sync.relink.partial,false);
  await compare(box);
});

test('a new same-name declaration invalidates global guesses and restores them on removal',async t=>{
  const box=sandbox(t,{...filler,'a.ts':'export function measure(){return 0;}',
    'choice.ts':'export function active(){return 1;}',
    'client.ts':'export function start(){ return measure(); }'});
  const guess=()=>inspect(box.root).refs.some(s=>s.includes('"name":"measure"')&&s.includes('"confidence":"guess"'));
  await box.run('index');assert(guess());
  box.write('choice.ts','export function measure(){return 2;}');
  assert.equal((await box.run('sync')).sync.relink.partial,true);
  assert(!guess());
  box.write('choice.ts','export function active(){return 3;}');
  assert.equal((await box.run('sync')).sync.relink.partial,true);
  assert(guess());
  await compare(box);
});

test('Pyright sees changes in a dependency with no outgoing calls, including repeated edits',async t=>{
  const box=sandbox(t,{
    'impl.py':'class A:\n    def run(self): return 1\nclass B:\n    def run(self): return 2\n',
    'typealias.py':'from impl import A, B\nChoice = A\n',
    'entry.py':'from typealias import Choice\ndef start(x: Choice): return x.run()\n',
    'spare.py':'def end(): return 42\ndef other(): return end()\n',
    'unused.py':'def g(): return 1\n',
  });
  await box.run('index');
  for(const letter of ['B','A','B']){
    box.write('typealias.py','from impl import A, B\nChoice = '+letter+'\n');
    const r=await box.run('sync');
    const p=r.providers.find(p=>p.id==='pyright');
    assert(p.session&&p.hot&&p.reusedFiles>0&&!p.fallback,JSON.stringify(p));
    assert(inspect(box.root).raw.pyright.some(s=>s.includes('"file":"entry.py"')&&s.includes('"dline":'+(letter==='B'?4:2))));
  }
  await compare(box);
});
