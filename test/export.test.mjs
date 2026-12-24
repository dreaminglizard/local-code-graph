import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fromBinary } from '@bufbuild/protobuf';
import { IndexSchema } from '@scip-code/scip';
import { sandbox } from './support.mjs';

test('SCIP output is deterministic, excludes source and user paths, and native observations survive an import',async t=>{
  const {run,home,root}=sandbox(t,{
    'prices.ts':'// irrelevant-text-abc\nexport function price(x: number){ return x*2 }\n',
    'order.ts':"import {price as total} from './prices';\nexport function checkout(v:number){return total(v)}\n",
  });
  const manifest=path.join(home,'source.lcgmanifest'),out=path.join(home,'export.scip');
  const original=await run('snapshot',[],{out:manifest});
  const result=await run('export-scip',[],{out});
  assert.equal(result.source,original.source);assert.equal(result.uses,1);
  const bytes=fs.readFileSync(out);
  assert.equal(bytes.includes(Buffer.from(root)),false);
  assert.equal(bytes.includes(Buffer.from('irrelevant-text-abc')),false);
  const index=fromBinary(IndexSchema,bytes);
  assert.equal(index.documents.length,2);
  const use=index.documents.find(d=>d.relativePath==='order.ts').occurrences[0];
  assert.deepEqual(use.range,[1,42,47]);
  const loaded=await run('scip',out,{manifest});
  assert.equal(loaded.providers.find(p=>p.id==='scip').corroborated,1);
  assert.equal((await run('callees','checkout',{strict:true})).items[0].via.confidence,'compiler');
  await assert.rejects(run('export-scip',[],{out}),/new artifact/);
  const repeat=await run('export-scip',[],{out:path.join(home,'second.scip')});
  assert.equal(result.sha256,repeat.sha256);
});
