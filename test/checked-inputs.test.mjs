import {test} from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import {sandbox} from './support.mjs';
import {scan,readCurrent} from '../src/files.mjs';
import {readCurrentAsync} from '../src/read-current.mjs';
import {checkedInputs} from '../src/parallel.mjs';

const files=Object.fromEntries(Array.from({length:46},(_,i)=>['lib/구현'+i+'.py','def item_'+i+'():\r\n    return "🎯"\r\n']));
files['empty.py']='';
files['bom.py']='\uFEFFvalue = 4\n';
test('bounded native readers preserve raw hashes, decoded UTF-8, empty files and input order',async t=>{
  const {root}=sandbox(t,files);
  const entries=scan(root).files;
  assert.equal(entries.length,48);
  const baseline=new Map(entries.map(f=>[f.path,readCurrent(root,f)]));
  for(const n of [1,2,4,12]){
    const inputs=new Map();
    const result=await checkedInputs(root,entries,inputs,n);
    assert.equal(result.readers,Math.min(n,4));
    assert.deepEqual([...inputs],[...baseline]);
  }
});
test('a replacement or invalid encoding aborts a complete batch before publication',async t=>{
  const {root,write}=sandbox(t,files);
  const initial=scan(root).files;
  const inputs=new Map(),victim=initial[12];
  write(victim.path,'changed=True\n');
  await assert.rejects(checkedInputs(root,initial,inputs,4),/changed/);
  assert.equal(inputs.size,0);
  for(const bytes of [Buffer.from([0x00]),Buffer.from([0xc0,0xaf])]){
    write(victim.path,bytes);
    await assert.rejects(checkedInputs(root,scan(root).files,inputs,4),/binary|encoding|encoded/i);
    assert.equal(inputs.size,0);
  }
  await assert.rejects(readCurrentAsync(root,{...victim,path:'../other.py'}),/escapes/);
});
test('asynchronous reads recheck directory links created after the scan',async t=>{
  const {root,home}=sandbox(t,files);
  const initial=scan(root).files;
  const linked=path.join(root,'lib'),outside=path.join(home,'outside');
  fs.renameSync(linked,outside);
  fs.symlinkSync(outside,linked,process.platform==='win32'?'junction':'dir');
  const inputs=new Map();
  await assert.rejects(checkedInputs(root,initial,inputs,4),/symlinks|outside/);
  assert.equal(inputs.size,0);
});

test('parallel parser reads and two independently verified shards preserve typed cross-file calls',async t=>{
  const entries=Object.fromEntries(Array.from({length:48},(_,i)=>['src/mod'+i+'.ts',
    'import {double} from "./arithmetic";\nexport function run'+i+'(){return double('+i+');}\n']));
  entries['src/arithmetic.ts']='export function double(n:number){return 2*n;}\n';
  const {home,run}=sandbox(t,entries);
  const parallel=await run('index',[],{workers:3});
  assert.equal(parallel.sync.pool.workers,3);assert.equal(parallel.sync.pool.fallback,undefined);
  assert.equal(parallel.providers.find(p=>p.id==='compiler').calls,48);
  const paths=[1,2].map(i=>path.join(home,'typed-'+i+'.lcgpart'));
  for(const [i,out] of paths.entries()){
    const part=await run('shard',[],{part:(i+1)+'/2',out,workers:2});
    assert.equal(part.pool.workers,2);assert.equal(part.pool.fallback,undefined);
  }
  const merged=await run('merge',paths.reverse(),{verify:true,workers:1});
  assert.equal(merged.sync.shards.reparsed,true);
  for(const key of ['files','symbols','calls','edges','imports','confidence'])assert.deepEqual(merged[key],parallel[key]);
  const route=await run('path',['run17','double'],{strict:true});
  assert.deepEqual(route.route.map(r=>r.name),['run17','double']);
  assert.equal(route.callSites[0].line,2);
});
