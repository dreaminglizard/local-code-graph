import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync,spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { execute } from '../src/service.mjs';

export const cli=fileURLToPath(new URL('../bin/lcg.mjs',import.meta.url));
export function sandbox(t,entries={},name='한글 결제 서비스') {
  const temp=fs.realpathSync.native(os.tmpdir());
  const home=fs.mkdtempSync(path.join(temp,'lcg-test-'));
  const root=path.join(home,name);
  const prev=process.env.LCG_HOME;
  process.env.LCG_HOME=path.join(home,'indices');
  fs.mkdirSync(root);
  t.after(()=>{
    if(prev===undefined) delete process.env.LCG_HOME;else process.env.LCG_HOME=prev;
    if(fs.realpathSync.native(home)!==home || path.dirname(home)!==temp || !path.basename(home).startsWith('lcg-test-'))
      throw Error('Unexpected test directory');
    fs.rmSync(home,{recursive:true,force:true,maxRetries:5,retryDelay:100});
  });
  const write=(name,data)=>{
    const target=path.resolve(root,name);
    if(!target.startsWith(root+path.sep)) throw Error('Invalid fixture path');
    fs.mkdirSync(path.dirname(target),{recursive:true});
    fs.writeFileSync(target,data);
    return target;
  };
  for(const [name,data] of Object.entries(entries)) write(name,data);
  const run=(cmd,args=[],o={})=>execute(cmd,Array.isArray(args)?args:[args],{root,...o});
  const shell=(...args)=>execFileSync(process.execPath,[cli,...args],{cwd:root,windowsHide:true,encoding:'utf8',timeout:45000});
  const child=(...args)=>new Promise((resolve,reject)=>{
    let out='',err='';
    const cp=spawn(process.execPath,[cli,...args],{cwd:root,windowsHide:true,stdio:['ignore','pipe','pipe'],timeout:60000});
    cp.stdout.setEncoding('utf8');cp.stderr.setEncoding('utf8');
    cp.stdout.on('data',chunk=>out+=chunk);cp.stderr.on('data',chunk=>err+=chunk);
    cp.on('error',reject);cp.on('close',code=>code===0?resolve(JSON.parse(out)):reject(Error('Exit '+code+' · '+err)));
  });
  return {home,root,run,write,shell,child};
}
export const sample={
  'src/fees.ts':'export function vat(x:number) {return x*0.1;}\nexport const code = "KR";\n',
  'src/unrelated.ts':'export function vat(x:number) {return 999;}\n',
  'src/cart.ts':"import {vat as tax,code} from './fees';\nexport function checkout(v:number) {return tax(v) + tax(1) + code.length;}\n",
  'src/api.ts':"import { checkout } from './cart';\nexport function handle(n:number) {return checkout(n);}\n",
  'tests/api.test.ts':"import {handle} from '../src/api';\nexport function testOrder() { return handle(200); }\n",
  'tests/other.test.ts':"import {vat} from '../src/unrelated';\nexport function testOther() { return vat(1); }\n",
};
