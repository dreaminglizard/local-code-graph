import {test} from 'node:test';
import {sandbox} from './support.mjs';
import {roslynHome} from '../src/providers/roslyn.mjs';
import {goTool} from '../src/providers/go.mjs';
import {rustTool} from '../src/providers/rust.mjs';
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
test('standard library inference binds array callbacks to the right receiver without ambient repository packages',async t=>{
  const {run}=sandbox(t,{'shop.ts':'class Coin { fee(){ return 1 } }\nclass Card { fee(){ return 2 } }\nfunction bill(rows: Coin[]){return rows.map(row=>row.fee())}\n'});
  const r=await run('callees','bill',{strict:true});
  assert.deepEqual(r.items.map(v=>[v.name,v.line]),[['Coin.fee',1]]);
  const status=await run('status');
  assert.equal(status.files,1);
  assert.equal((await run('node','Array')).status,'not-found');
});

test('Roslyn uses argument types to distinguish overloading across files',{skip:!roslynHome()},async t=>{
  const {run,root}=sandbox(t,{
    'Fee.cs':'public class Fee {\n public int Call(string x)=>x.Length;\n public int Call(int x)=>x+1;\n}',
    'Order.cs':'public class Order {\n public int Run(Fee f)=> f.Call(5) + f.Call("ok");\n}',
    'build.csproj':'<Target Name="Build"><WriteLinesToFile File="unexpected"/></Target>'
  });
  const status=await run('status');assert.equal(status.providers[0].state,'active',JSON.stringify(status.providers));
  const r=await run('callees','Order.Run',{strict:true});
  assert.deepEqual(r.items.map(s=>[s.line,s.file,s.via.confidence]),[[3,'Fee.cs','roslyn'],[2,'Fee.cs','roslyn']]);
  assert.equal(fs.existsSync(path.join(root,'unexpected')),false);
});
test('go/types resolves receiver methods from an in-scope package and module changes invalidate the graph',{skip:!goTool()},async t=>{
  const {run,write}=sandbox(t,{
    'go.mod':'module local.example/shop\n',
    'lib/fee.go':'package lib\ntype Coin struct{}\ntype Stamp struct{}\nfunc (c Coin) Pay() int {return 1}\nfunc (s Stamp) Pay() int {return 2}\n',
    'use.go':'package shop\nimport f "local.example/shop/lib"\nfunc Confirm(c f.Coin, s f.Stamp) int { /* 한🙂 */ return c.Pay()+s.Pay() }\n'
  });
  const r=await run('callees','Confirm',{strict:true});
  const status=await run('status');assert.equal(status.providers[0].state,'active',JSON.stringify(status.providers));
  assert.deepEqual(r.items.map(x=>[x.line,x.via.confidence]),[[4,'gotypes'],[5,'gotypes']]);
  write('go.mod','module local.example/renamed\n');
  const fresh=await run('sync');
  assert.equal(fresh.providers[0].state,'partial');assert.ok(fresh.providers[0].issues);
  assert.equal((await run('callees','Confirm',{strict:true})).items.length,0);
});
test('rust-analyzer resolves the correct impl inside an isolated module without running a build script',{skip:!rustTool()},async t=>{
  const {run,root}=sandbox(t,{
    'lib.rs':'mod shop;\nuse shop::Coffee;\npub fn run(o: Coffee) -> i32 { o.pay(2) }\n',
    'shop.rs':'pub struct Coffee;\nimpl Coffee { pub fn pay(&self, a:i32) -> i32 { a } }\npub struct Cake;\nimpl Cake { pub fn pay(&self,a:i32) -> i32 {a+1} }\n',
    'Cargo.toml':'[package]\nname = "counter"\nversion = "0.1.0"\nbuild = "build.rs"',
    'build.rs':'fn main(){std::fs::write("unexpected","ran").unwrap();}\n'
  });
  const status=await run('status');
  assert.equal(status.providers[0].documents,2,JSON.stringify(status.providers));
  const r=await run('callees','run',{file:'lib.rs',strict:true});
  assert.deepEqual(r.items.map(x=>[x.file,x.line,x.via.confidence]),[['shop.rs',2,'rust']]);
  assert.equal(fs.existsSync(path.join(root,'unexpected')),false);
});
test('go/types never certifies an object selected from conflicting declarations',{skip:!goTool()},async t=>{
  const {run}=sandbox(t,{'a.go':'package example\nfunc pick() int { return 0 }',
    'b.go':'package example\nfunc pick() int {return 1}',
    'c.go':'package example\nfunc choose() int {return pick()}'});
  const status=await run('status');
  assert.equal(status.providers[0].state,'partial');
  assert.equal(status.providers[0].issues,2);
  assert.deepEqual((await run('callees','choose',{strict:true})).items,[]);
});
