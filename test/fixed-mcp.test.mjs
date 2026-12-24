import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import path from 'node:path';
import fs from 'node:fs';
import {sandbox,cli} from './support.mjs';
import {connection,tools} from '../src/mcp.mjs';
import {disposeAll} from '../src/resident.mjs';

const source={'one.ts':'export function award(x: number) {return x+1;}\nexport function amount() {return award(1);}\n'};
function client(root){
  const send=connection(root===undefined?{}:{root});
  let id=0;
  const ask=async(method,params={})=>{
    const reply=await send({jsonrpc:'2.0',id:++id,method,params});
    assert.equal(reply.id,id);assert(!reply.error);
    return reply.result;
  };
  return {ask,run:(name,args)=>ask('tools/call',{name,arguments:args})};
}

test('fixed and global MCP connections can coexist and return identical complete evidence',async t=>{
  const {root,home}=sandbox(t,source);
  t.after(()=>disposeAll());
  const open=client(),fixed=client(root);
  assert.match((await fixed.ask('initialize')).instructions,/Omit root/);
  assert.doesNotMatch((await open.ask('initialize')).instructions,/Omit root/);
  const pinned=(await fixed.ask('tools/list')).tools;
  assert.deepEqual(pinned.map(t=>t.name),tools.map(t=>t.name));
  for(const t of pinned){
    const p=t.inputSchema.properties;
    assert(!p.include&&!p.repo);
    if(p.action)assert.deepEqual(p.action.enum,['status','verify']);
  }
  assert((await open.ask('tools/list')).tools.every(t=>t.inputSchema.properties.repo&&t.inputSchema.properties.include));
  const args=['award','amount','missing'];
  for(const [name,opt] of [
    ['graph_explore',{names:args}],['graph_explore',{names:['amount']}],
    ['graph_explore',{batch:[{query:'award'},{query:'amount'}]}],
    ['graph_trace',{kind:'path',strict:true,query:'amount',to:'award'}],
    ['graph_explore',{query:'one.ts',view:'read',line:1}]
  ]){
    const expected=await open.run(name,{root,...opt});
    assert(!expected.isError);assert.match(expected.content[0].text,/one\.ts/);
    assert.deepEqual(await fixed.run(name,opt),expected);
    assert.deepEqual(await fixed.run(name,{...opt,root}),expected);
  }
  const status=await fixed.run('graph_status',{action:'verify'});
  assert(!status.isError&&status.content[0].text.includes(root));
  for(const [name,opt] of [
    ['graph_status',{action:'repos'}],['graph_status',{repo:path.basename(root)}],
    ['graph_explore',{names:args,root:home}],['graph_explore',{include:['src'],names:args}],
    ['graph_trace',{kind:'impact',query:'award',root:home}],
    ['graph_explore',{batch:[{query:'award',root:home}]}],
    ['graph_explore',{view:'read',query:'../one.ts'}]
  ])assert.equal((await fixed.run(name,opt)).isError,true);
  assert(!(await fixed.run('graph_explore',{names:['amount']})).isError);
});

test('fixed root checks the directory identity and cannot switch projects after a replacement',async t=>{
  const {root,home}=sandbox(t,source);
  assert.throws(()=>client('.'),/absolute/);
  assert.throws(()=>client(path.join(root,'one.ts')),/directory/);
  const fixed=client(root);
  await fixed.ask('initialize');
  const before=path.join(home,'original');
  fs.renameSync(root,before);
  fs.mkdirSync(root);
  fs.writeFileSync(path.join(root,'one.ts'),'export function different(){return 77;}\n');
  const res=await fixed.run('graph_explore',{names:['different']});
  assert.equal(res.isError,true);
  assert.match(res.content[0].text,/directory changed/);
});

test('the CLI binds the absolute root across stdio even when started elsewhere',t=>{
  const {root,home}=sandbox(t,source);
  const input=['initialize','tools/list','tools/call','tools/call'].map((method,i)=>
    JSON.stringify({jsonrpc:'2.0',id:i+1,method,params:i<2?{}:{name:'graph_explore',
      arguments:{names:['amount'],...(i===3?{root:home}:{})}}})).join('\n')+'\n';
  const run=(...args)=>spawnSync(process.execPath,[cli,'mcp',...args],{cwd:home,input,encoding:'utf8',windowsHide:true,timeout:80000});
  const proc=run('--root',root);
  assert.equal(proc.status,0,proc.stderr);
  const rows=proc.stdout.trim().split(/\r?\n/).map(s=>JSON.parse(s).result);
  assert.equal(rows.length,4);
  assert.equal(rows[2].content[0].text,'one.ts:2');
  assert.equal(rows[3].isError,true);
  for(const flags of [['--root','.'],['--root',root,'--repo','other'],['--root',root,'extra']]){
    const proc=run(...flags);
    assert.equal(proc.status,1);assert.equal(proc.stdout,'');assert.match(proc.stderr,/Usage|absolute/);
  }
});
