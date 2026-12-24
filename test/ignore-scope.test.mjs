import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import {sandbox} from './support.mjs';
import {findRoot,scan} from '../src/files.mjs';

test('plain nested folders inherit ignore metadata up to an explicit boundary without adding ancestor files',t=>{
  const {root,write}=sandbox(t,{
    'outside.ts':'export const sibling=true;',
    '.gitignore':'/pkg/src/one.ts\n/pkg/src/allow.ts\n',
    '.lcgignore':'pkg/src/two.ts\n',
    'pkg/.gitignore':'!src/allow.ts\n!src/two.ts\n',
    'pkg/src/one.ts':'export const one=1;',
    'pkg/src/two.ts':'export const two=2;',
    'pkg/src/allow.ts':'export const allow=3;'
  });
  const child=findRoot(path.join(root,'pkg','src'),true);
  const list=()=>scan(child).files.map(f=>f.path);
  assert.deepEqual(list(),['allow.ts']);
  write('pkg/.lcgroot','');
  assert.deepEqual(list(),['allow.ts','one.ts','two.ts']);
  fs.unlinkSync(path.join(root,'pkg','.lcgroot'));
  assert.deepEqual(list(),['allow.ts']);
  write('.gitignore','pkg/\n');
  assert.deepEqual(list(),[]);
});
