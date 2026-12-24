import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { sandbox,sample } from './support.mjs';
import { digest } from '../src/files.mjs';

test('independent processes merge out of order and preserve cross-part compiler binding',async t=>{
  const {run,home,child,root}=sandbox(t,{...sample,'notes.js':'// unique-raw-source-should-never-travel\n'});
  const files=[1,2,3].map(i=>path.join(home,i+'.lcgpart'));
  const parts=await Promise.all(files.map((out,i)=>child('shard','--part',(i+1)+'/3','--out',out,'--json')));
  assert.equal(new Set(parts.map(p=>p.key)).size,1);
  assert.equal(parts.reduce((n,p)=>n+p.count,0),7);
  for(const f of files){
    const text=fs.readFileSync(f,'utf8');
    assert.equal(text.includes(root),false);assert.equal(text.includes('unique-raw-source'),false);
  }
  const a=await child('merge',files[2],files[0],files[1],'--verify','--json');
  assert.equal(a.sync.shards.count,3);assert.equal(a.sync.shards.reparsed,true);
  const route=await run('path',['testOrder','src/fees.ts:1'],{strict:true});
  assert.deepEqual(route.route.map(s=>s.name),['testOrder','handle','checkout','vat']);
  const b=await run('index',[],{workers:1,rebuild:true});
  for(const key of ['files','symbols','calls','edges','imports','confidence'])assert.deepEqual(a[key],b[key]);
  await assert.rejects(run('shard',[],{part:'1/3',out:files[0]}),/new artifact path/);
  await assert.rejects(run('shard',[],{part:'3/2',out:files[0]}),/part/);
});
test('reject missing, duplicate, altered and stale parser shards before database commit',async t=>{
  const {run,home,write}=sandbox(t,{'a.py':'def source(): return 4\n','b.py':'from a import source\ndef main(): return source()\n'});
  const [a,b,c]=['a','b','bad'].map(x=>path.join(home,x+'.lcgpart'));
  const mode={mode:'fast'};
  const old=await run('index',[],mode);
  await run('shard',[],{part:'1/2',out:a});
  await run('shard',[],{part:'2/2',out:b});
  await assert.rejects(run('merge',[a],mode),/parts/);
  await assert.rejects(run('merge',[a,a],mode),/duplicate/);
  fs.writeFileSync(c,fs.readFileSync(b,'utf8').replace(/"checksum":"[^"]+"/,'"checksum":"invalid"'));
  await assert.rejects(run('merge',[a,c],mode),/checksum mismatch/);
  assert.equal((await run('status',[],mode)).generation,old.generation);
  write('a.py','def source(): return 5\n');
  await assert.rejects(run('merge',[a,b],mode),/differs/);
  write('a.py','def source(): return 44\n');
  await assert.rejects(run('merge',[a,b],mode),/mismatched/);
  assert.equal((await run('status',[],mode)).generation,old.generation+1);
});
test('new and resized sources only require regeneration of their own partition',async t=>{
  const {run,home,write}=sandbox(t,sample);
  const save=async (i,suffix)=>{
    const output=path.join(home,i+'-'+suffix+'.lcgpart');
    await run('shard',[],{part:i+'/3',out:output});
    return output;
  };
  const all=await Promise.all([1,2,3].map(i=>save(i,'v1')));
  const changed='src/added.ts';
  const part=Number.parseInt(digest(changed).slice(0,8),16)%3;
  write(changed,"import { checkout } from './cart';\nexport function place(){return checkout(3)}\n");
  await assert.rejects(run('merge',all),/mismatched/);
  all[part]=await save(part+1,'v2');
  const r=await run('merge',all);
  assert.equal(r.sync.shards.reused,2);
  assert.equal((await run('path',['place','checkout'],{strict:true})).route.length,2);
});
