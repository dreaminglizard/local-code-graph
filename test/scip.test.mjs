import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { create,toBinary } from '@bufbuild/protobuf';
import { IndexSchema } from '@scip-code/scip';
import { sandbox } from './support.mjs';

const sources={'left.go':'package shop\nfunc pick() int { return 0 }\n',
  'right.go':'package shop\nfunc pick() int { return 1 }\n',
  'main.go':'package shop\nfunc run() int { /* 한🙂 */ return pick() }\n'};
function scip(home,{encoding=2,files=sources,includeText=true,duplicate=false,key='go shop v1 pick().',typed=false}={}){
  const file=path.join(home,'example.scip');
  const pos=value=>encoding===1?Buffer.byteLength(value):encoding===3?[...value].length:value.length;
  const documents=Object.entries(files).map(([relativePath,text])=>{
    const def=relativePath!=='main.go';
    const row=text.split('\n')[1];
    const start=pos(row.slice(0,row.indexOf('pick')));
    const location=typed?{typedRange:{case:'singleLineRange',value:{line:1,startCharacter:start,endCharacter:start+4}}}:{range:[1,start,start+4]};
    const symbol=relativePath==='left.go'&&!duplicate?'go shop v1 left.pick().':key;
    return {relativePath,positionEncoding:encoding,text:includeText?text:'',occurrences:[{...location,symbol,symbolRoles:def?1:8}]};
  });
  fs.writeFileSync(file,toBinary(IndexSchema,create(IndexSchema,{documents})));
  return file;
}
test('SCIP handles UTF-8/16/32, typed positions, binds only the chosen definition and expires after any edit',async t=>{
  const {run,write,home}=sandbox(t,sources);
  for(const encoding of [1,2,3]){
    const file=scip(home,{encoding,typed:encoding!==1});
    const result=await run('scip',file);
    assert.equal(result.scip,'active');assert.equal(result.providers.find(p=>p.id==='scip').linked,1);
    const edge=await run('callees','run');
    assert.deepEqual(edge.items.map(i=>[i.file,i.via.confidence]),[['right.go','scip']]);
    assert.equal(edge.items[0].via.column,sources['main.go'].split('\n')[1].indexOf('pick')+1);
    assert.deepEqual((await run('callees','run',{strict:true})).items,[]);
  }
  assert.equal((await run('status',[],{mode:'fast'})).scip,'off');
  assert.equal((await run('status')).scip,'active');
  write('left.go',sources['left.go'].replace('return 0','return 2'));
  const stale=await run('sync');
  assert.equal(stale.scip,'stale');assert.equal(stale.confidence.scip,undefined);
  assert.deepEqual((await run('callees','run')).items,[]);
});
test('SCIP requires matching text or a matching source manifest, rejects out-of-scope and ambiguous symbols',async t=>{
  const {home,run}=sandbox(t,sources);
  const file=scip(home,{includeText:false});
  await assert.rejects(run('scip',file),/document text/);
  const manifest=path.join(home,'input.lcgmanifest');
  await run('snapshot',[],{out:manifest});
  const active=await run('scip',file,{manifest});
  assert.equal(active.providers.find(p=>p.id==='scip').proof,'supplied-manifest');
  assert.equal(active.scip,'active');
  await assert.rejects(run('scip',scip(home,{duplicate:true})),/unambiguous/);
  await assert.rejects(run('scip',scip(home,{key:'local 1'})),/unambiguous/);
  await assert.rejects(run('scip',scip(home,{files:{'../left.go':sources['left.go']}})),/unindexed/);
  await assert.rejects(run('scip',scip(home,{files:{...sources,'right.go':sources['left.go']}})),/text/);
  assert.equal((await run('status')).generation,active.generation);
  assert.equal((await run('scip',[],{clear:true})).scip,'cleared');
  assert.deepEqual((await run('callees','run')).items,[]);
});
