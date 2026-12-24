import assert from 'node:assert/strict';
import {test} from 'node:test';
import {sandbox, sample} from './support.mjs';
import {openGraph} from '../src/store.mjs';
import {pythonBudget,runGroups} from '../src/providers/python.mjs';
test('Pyright concurrency respects available RAM, waits for live siblings and propagates errors',async()=>{
  assert.deepEqual(pythonBudget(900*1024**2,8),{bytes:2400000,jobs:1800,concurrency:1});
  assert.equal(pythonBudget(8*1024**3,2).concurrency,1);
  assert.equal(pythonBudget(8*1024**3,8).concurrency,2);
  const calls=[];
  await assert.rejects(runGroups([0,1,2],2,async n=>{
    calls.push(n);
    if(!n)throw Error('provider failed');
    await new Promise(resolve=>setImmediate(resolve));
    calls.push('finished');
  }),/provider failed/);
  assert.deepEqual(calls,[0,1,'finished']);
});
import {workerCount} from '../src/parallel.mjs';
test('automatic workers reserve memory for both the desktop and the active graph',()=>{
  const list=Array.from({length:4200},()=>({bytes:8192}));
  assert.equal(workerCount(list,0,128*1024*1024,16),1);
  assert.equal(workerCount(list,0,1100*1024*1024,16),1);
  assert.equal(workerCount(list,0,4*1024**3,8),6);
  assert.equal(workerCount(list,0,4*1024**3,2),1);
  assert.equal(workerCount(list,2,4*1024**3,8),2);
});

test('a unique direct compiler binding resolves a name in one requested file, without changing ambiguous searches',async t=>{
  const {run}=sandbox(t,{'a.ts':'interface Values {lookup?: number}\nfunction lookup(){return 1}\nfunction use(){return lookup()}\n'});
  assert.equal((await run('node','lookup')).status,'ambiguous');
  assert.equal((await run('path',['use','lookup'])).status,'ambiguous');
  const r=await run('path',['use','lookup'],{toFile:'a.ts'});
  assert.equal(r.to.line,2);assert.match(r.resolution,/compiler/);
  assert.equal((await run('path',['use','lookup'],{toFile:'a.ts',mode:'fast'})).status,'ambiguous');
});
test('distinct same-line methods resolve by UTF-16 column and a multiply-bound name stays ambiguous',async t=>{
  const {run}=sandbox(t,{'a.ts':'class A { f(){return 1} } class B { f(){return 2} }\nfunction g(a:A,b:B){return a.f()+b.f()}\n'});
  const r=await run('path',['g','f'],{toFile:'a.ts'});
  assert.equal(r.status,'ambiguous');
  assert.equal((await run('node','a.ts:1:11')).symbol.name,'A.f');
  assert.equal((await run('node','a.ts:1:37')).symbol.name,'B.f');
});
test('direct and two-hop joins agree with the generic traversal for both directions, caps and longer chains',async t=>{
  const {run}=sandbox(t,sample);
  for(const endpoints of [['handle','src/fees.ts:1'],['checkout','src/fees.ts:1'],['testOrder','src/fees.ts:1'],
    ['vat','handle'],['checkout','checkout'],['checkout','src/unrelated.ts:1']]){
    const a=await run('path',endpoints,{strict:true}),b=await run('path',endpoints,{strict:true,budget:400});
    assert.equal(a.status,b.status);assert.deepEqual(a.route,b.route);assert.deepEqual(a.callSites,b.callSites);
  }
  assert.equal((await run('path',['handle','src/fees.ts:1'],{depth:1})).status,'no-path');
});
function edges(root){
  const db=openGraph(root);
  try{return db.prepare("SELECT a.path,a.qual,r.line,r.col,b.path AS dst,b.qual AS dest,b.line AS decl,r.confidence FROM refs r JOIN symbols a ON a.id=r.src LEFT JOIN symbols b ON b.id=r.dst ORDER BY a.path,r.line,r.col,r.kind").all();}
  finally{db.close();}
}
test('conservative incremental Python keeps indirect dependents, preserves untouched bindings and agrees with full rebuild',async t=>{
  const {root,write,run}=sandbox(t,{
    'where.py':'class One:\n    def run(self): return 1\nclass Two:\n    def run(self): return 2\n',
    'pick.py':'from where import One, Two\ndef choose() -> One:\n    return One()\n',
    'forward.py':'from pick import choose as select\ndef provide(): return select()\n',
    'use.py':'from forward import provide\ndef entry(): return provide().run()\n',
    'independent.py':'def fee(): return 1\ndef own(): return fee()\n',
    'library.py':'def animal(): return True\n',
    'client.py':'from library import animal\ndef cat(): return animal()\n',
  });
  const query=()=>run('callees','entry',{strict:true});
  assert.ok((await query()).items.some(s=>s.name==='One.run'));
  write('pick.py','from where import One, Two\ndef choose() -> Two:\n    return Two()\n');
  const result=await query();
  assert.ok(result.items.some(s=>s.name==='Two.run'));assert.ok(!result.items.some(s=>s.name==='One.run'));
  const p=(await run('status')).providers[0];
  assert.ok(p.reusedFiles>0&&p.reusedFiles<=4,JSON.stringify(p));
  const incremental=edges(root);
  await run('index',[],{rebuild:true,mode:'full'});
  assert.deepEqual(edges(root),incremental);
  write('pkg/__init__.py','from library import animal\n');
  const added=await run('sync');assert.equal(added.providers[0].reusedFiles,0);
  write('pkg/__init__.py','from pick import choose\n');
  const modified=await run('sync');assert.equal(modified.providers[0].reusedFiles,0);
});
test('Python invalidates dotted and relative package aliases without mixing unrelated support modules',async t=>{
  const fixture={
    'one/__init__.py':'', 'two/__init__.py':'',
    'one/support.py':'class Alpha:\n    def distance(self): return 1\nclass Omega:\n    def distance(self): return 2\nSelected = Alpha\n',
    'one/select.py':'from . import support as s\ndef chosen() -> s.Selected: ...\n',
    'main.py':'import one.select as pick\ndef handle(): return pick.chosen().distance()\n',
    'two/support.py':'def stub(): return 12\n',
    'two/use.py':'from .support import stub as local\ndef test(): return local()\n',
  };
  for(let i=0;i<8;i++)fixture['two/extra'+i+'.py']='from __future__ import annotations\nfrom . import support\ndef extra(): return support.stub()\n';
  const {root,run,write}=sandbox(t,fixture);
  const calls=()=>run('callees','handle',{strict:true});
  assert((await calls()).items.some(n=>n.name==='Alpha.distance'));
  write('one/support.py',fixture['one/support.py'].replace('Selected = Alpha','Selected = Omega'));
  const results=await calls();
  assert(results.items.some(n=>n.name==='Omega.distance'));
  assert(!(results.items.some(n=>n.name==='Alpha.distance')));
  const provider=(await run('status')).providers.find(p=>p.id==='pyright');
  assert(provider.reusedFiles>=10,JSON.stringify(provider));
  const partial=edges(root);
  await run('index',[],{rebuild:true,mode:'full'});
  assert.deepEqual(edges(root),partial);
});
