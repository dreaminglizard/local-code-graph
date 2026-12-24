import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { sandbox } from './support.mjs';
import { jvmStatus } from '../src/providers/jvm.mjs';
import { openGraph } from '../src/store.mjs';

const jvm=jvmStatus();
const strict={strict:true};
test('Pyright resolves two typed receivers across a package boundary and reports the reference sites',async t=>{
  const {run,root,write}=sandbox(t,{
    '__init__.py':'',
    'ui/main.py':'from book.a import A\nfrom book.b import B\n\ndef show(first: A, second: B):\n    return first.total(1)+second.total(2)\n',
    'a.py':'class A:\n    def total(self,n): return n-1\n',
    'b.py':'class B:\n    def total(self,n): return n+1\n',
  },'book');
  const result=await run('callees','show',strict);
  assert.deepEqual(result.items.map(s=>[s.name,s.line,s.via.column,s.via.confidence]),
    [['A.total',2,18,'pyright'],['B.total',2,34,'pyright']]);
  const status=await run('status');assert.equal(status.providers[0].calls,2);
  assert.equal(status.sync.cached,true);
  write('unrelated.css','.test { color: red; }');
  assert.equal((await run('sync')).providers[0].reused,true);
  fs.unlinkSync(path.join(root,'b.py'));
  const after=await run('callees','show',strict);
  assert.deepEqual(after.items.map(s=>s.name),['A.total']);
  const db=openGraph(root);
  try{assert.equal(db.prepare("SELECT count(*) n FROM analysis WHERE provider='pyright'").get().n,1);}finally{db.close();}
  assert.deepEqual((await run('callees','show',{mode:'fast',strict:true})).items,[]);
});
test('javac resolves overloads on one line and invalidates same-outline literal edits', {skip:!jvm.jdk},async t=>{
  const java=literal=>'class Demo {\n int take(int v){return 1;} int take(double v){return 2;}\n int run(){return take('+literal+');}\n}\n';
  const {run,write}=sandbox(t,{'Demo.java':java('100')});
  const a=await run('callees','Demo.run',strict);
  assert.equal(a.items.length,1);assert.equal(a.items[0].via.confidence,'javac');
  assert.equal(a.items[0].column,6);
  write('Demo.java',java('1.0'));
  const b=await run('callees','Demo.run',strict);
  assert.equal(b.sync.contentOnly,1);assert.equal(a.target.id,b.target.id);
  assert.notEqual(a.items[0].id,b.items[0].id);assert.ok(b.items[0].column>20);
  assert.equal((await run('status')).providers[0].issues,0);
});
test('javac diagnostic on an ambiguous call excludes it from strict links',{skip:!jvm.jdk},async t=>{
  const {run}=sandbox(t,{'Example.java':'class Example {\n void set(Integer i){} void set(String i){}\n void target(){set(null);}\n}\n'});
  assert.deepEqual((await run('callees','Example.target',strict)).items,[]);
  const status=await run('status');
  assert.equal(status.providers[0].issues,1);assert.equal(status.providers[0].state,'partial');
});
test('K2 resolves overloads, aliases and receivers without evaluating build scripts',{skip:!jvm.kotlin},async t=>{
  const {run,root}=sandbox(t,{
    'discount/Price.kt':'package discount\nobject Offer {\n fun tag(n: Int): Int = 1\n fun tag(n: String): Int = 2\n}\n',
    'ui/Shop.kt':'package ui\nimport discount.Offer.tag as bill\nfun checkout(): Int = bill(3) + bill("x")\n',
    'build.gradle.kts':'file("unexpected.txt").writeText("ran")\n',
  });
  const r=await run('callees','checkout',strict);
  const status=await run('status');
  assert.equal(status.providers[0].state,'active',JSON.stringify(status.providers));
  assert.deepEqual(r.items.map(s=>[s.name,s.line,s.via.confidence]),
    [['Offer.tag',3,'kotlin'],['Offer.tag',4,'kotlin']]);
  assert.equal(fs.existsSync(path.join(root,'unexpected.txt')),false);
});
test('parallel syntax results keep file order and produce deterministic cross-file edges',async t=>{
  const files=Object.fromEntries(Array.from({length:70},(_,i)=>['p'+i+'.py',i?
    'from p'+(i-1)+' import f'+(i-1)+'\ndef f'+i+'(): return f'+(i-1)+'()\n':'def f0(): return 0\n']));
  const {run}=sandbox(t,files);
  const opts={mode:'fast'};
  const index=await run('index',[],{...opts,workers:3});
  assert.equal(index.sync.pool.workers,3);
  assert.equal(index.sync.pool.fallback,undefined);
  assert.equal(index.sync.pool.processed,70);
  const route=await run('path',['f20','f0'],{...opts,depth:20});
  assert.equal(route.route.length,21);
  const serial=await run('index',[],{...opts,rebuild:true,workers:1});
  for(const key of ['files','symbols','calls','edges','imports','confidence'])assert.deepEqual(index[key],serial[key]);
  const project=r=>r.route.map(s=>[s.name,s.file,s.line,s.via?.line,s.via?.confidence]);
  assert.deepEqual(project(route),project(await run('path',['f20','f0'],{...opts,depth:20})));
  await assert.rejects(run('status',[],{workers:13}),/workers/);
});
