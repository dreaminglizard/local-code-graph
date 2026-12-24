// Starts an ephemeral local integration test. Does not send a model turn.
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { forget } from '../src/store.mjs';
import { graphPath } from '../src/files.mjs';
const tmp=fs.realpathSync.native(os.tmpdir());
const work=fs.mkdtempSync(path.join(tmp,'lcg-session-check-'));
const root=path.join(work,'프로젝트');
const second=path.join(work,'다른 프로젝트');
fs.mkdirSync(root);
fs.mkdirSync(second);
fs.writeFileSync(path.join(second,'billing.ts'),[
  'export class A { fee(){return 1} }',
  'export class B { fee(){return 2} }',
  'export function charge(p:A|B){return p.fee()}',
  'export function total(){return 4}',
  'const alias=total;',
  'export function submit(){return alias()}'
].join('\n'));
fs.writeFileSync(path.join(root,'prices.py'),'def calculate_fee(order):\n    return order * 3\n');
fs.writeFileSync(path.join(root,'cart.py'),'from prices import calculate_fee as fee\n\ndef checkout(order):\n    return fee(order)\n');
const proc=spawn(process.platform==='win32'?'codex.exe':'codex',['app-server','--listen','stdio://'],{
  cwd:root,env:{...process.env,LCG_HOME:path.join(work,'cache')},windowsHide:true,stdio:['pipe','pipe','pipe'],
});
const errors=[];
proc.stderr.setEncoding('utf8');
proc.stderr.on('data',text=>{for(const line of text.split('\n')) if(/local_code_graph|configuration error/i.test(line)) errors.push(line.slice(0,400));});
let seq=0;
const pending=new Map();
function send(obj) {proc.stdin.write(JSON.stringify(obj)+'\n');}
function request(method,params,timeout=90000) {
  const id=++seq;
  return new Promise((resolve,reject)=>{
    const timer=setTimeout(()=>{pending.delete(id);reject(Error('Timeout: '+method));},timeout);
    pending.set(id,{resolve,reject,timer,method});
    send({method,params,id});
  });
}
const reader=createInterface({input:proc.stdout});
reader.on('line',line=>{
  let msg;try{msg=JSON.parse(line);}catch(e){errors.push('Malformed app-server response: '+e.message);return;}
  if(msg.method && msg.id!==undefined) {
    send({id:msg.id,error:{code:-32601,message:'Unavailable in offline verifier'}});return;
  }
  const item=pending.get(msg.id);
  if(!item)return;
  clearTimeout(item.timer);pending.delete(msg.id);
  if(msg.error)item.reject(Error(item.method+': '+msg.error.message));else item.resolve(msg.result);
});
proc.on('exit',code=>{for(const p of pending.values()){clearTimeout(p.timer);p.reject(Error('Codex exited '+code+' before '+p.method));}});
try {
  await request('initialize',{clientInfo:{name:'lcg_install_check',version:'1.0.0'},capabilities:{experimentalApi:true}});
  send({method:'initialized',params:{}});
  const result=await request('thread/start',{cwd:root,ephemeral:true});
  const threadId=result.thread.id;
  const server='local_code_graph';
  const list=await request('mcpServerStatus/list',{threadId,serverName:server,detail:'full',limit:10});
  const row=list.data.find(r=>r.name===server);
  assert.ok(row,'local_code_graph not listed by the fresh Codex app server.');
  const names=Object.keys(row.tools||{}).sort();
  console.log('MCP tool catalog:',names);
  assert.deepEqual(names,['graph_explore','graph_status','graph_trace']);
  async function call(tool,args) {
    const response=await request('mcpServer/tool/call',{threadId,server,tool,arguments:{root,...args}});
    const text=response.content.map(x=>x.text).join('\n');
    assert.ok(!response.isError,text.slice(0,350));return text;
  }
  const exp=await call('graph_explore',{query:'calculate_fee',view:'brief',lines:2});
  const evidence=await call('graph_explore',{query:'calculate_fee'});
  assert.match(evidence,/Caller checkout @ cart\.py:/);
  assert.match(evidence,/order \* 3/);
  const page=await call('graph_explore',{view:'read',query:'prices.py',line:2,column:5});
  assert.match(page,/return order \* 3/);
  assert.match(exp,/checkout/);assert.match(exp,/order \* 3/);
  const simple=await call('graph_explore',{query:'calculate_fee',view:'peek',lines:2});
  assert.equal(simple,'prices.py:1\ndef calculate_fee(order):\n    return order * 3');
  const locations=await call('graph_explore',{names:['checkout','calculate_fee']});
  assert.equal(locations,'1 cart.py:3\n2 prices.py:1');
  const verbose=await call('graph_explore',{query:'calculate_fee',view:'explore',lines:2});
  assert.match(verbose,/checkout.*cart\.py/);
  assert.ok(simple.length<exp.length && exp.length<verbose.length);
  const p=await call('graph_trace',{kind:'path',query:'checkout',to:'calculate_fee'});
  assert.match(p,/checkout[\s\S]+calculate_fee/);
  assert.match(p,/Call sites \(1 edge, static\)/);
  const batch=await call('graph_explore',{batch:[{query:'calculate_fee'},{query:'checkout',to:'calculate_fee'}]});
  assert.match(batch,/\[1\].*calculate_fee/);assert.match(batch,/\[2\].*checkout.*calculate_fee/);
  assert.match(batch,/order \* 3/);assert.match(batch,/return fee\(order\)/);
  const trace=await call('graph_trace',{kind:'path',strict:true,batch:[{query:'checkout',to:'calculate_fee'}]});
  assert.match(trace,/pyright/i);
  const status=await call('graph_status',{action:'verify'});
  assert.match(status,/Pyright/);
  fs.writeFileSync(path.join(root,'prices.py'),'def calculate_fee(order):\n    return order * 7\n');
  const fresh=await call('graph_explore',{query:'calculate_fee',lines:2});
  assert.match(fresh,/order \* 7/);assert.doesNotMatch(fresh,/order \* 3/);
  assert.deepEqual(fs.readdirSync(root).sort(),['cart.py','prices.py']);
  const union=await call('graph_trace',{root:second,kind:'path',strict:true,query:'charge',to:'B.fee'});
  assert.match(union,/Possible path .*not confirmed.*B\.fee/);
  assert.match(union,/no-path/);
  const alias=await call('graph_trace',{root:second,kind:'path',strict:true,query:'submit',to:'total'});
  assert.match(alias,/compiler.*\]/);
  const omitted=await request('mcpServer/tool/call',{threadId,server,tool:'graph_explore',arguments:{names:['total']}});
  assert.equal(omitted.isError,true);
  assert.match(omitted.content.map(x=>x.text).join('\n'),/root.*repo/);
  const same=await call('graph_explore',{names:['checkout','submit']});
  assert.equal(same,'1 cart.py:3\n2 not-found submit');
  const next=await request('thread/start',{cwd:second,ephemeral:true});
  const secondId=next.thread.id;
  try{
    const answer=await request('mcpServer/tool/call',{threadId:secondId,server,tool:'graph_explore',
      arguments:{root:second,names:['checkout','submit']}});
    assert(!answer.isError);
    assert.equal(answer.content.map(x=>x.text).join('\n'),'1 not-found checkout\n2 billing.ts:6');
  }finally{await request('thread/unsubscribe',{threadId:secondId},15000);}
  assert.deepEqual(fs.readdirSync(second),['billing.ts']);
  console.log('PASS · Two fresh Codex threads · explicit project switching, missing root rejection, TS dispatch and aliases, Pyright, batch, hash check and refresh. No model turn sent.');
  await request('thread/unsubscribe',{threadId},15000);
} catch(e) { console.error(errors.slice(-3));throw e; }
finally {
  proc.stdin.end();reader.close();
  if(proc.exitCode===null) {
    let timeout;
    await Promise.race([once(proc,'exit'),new Promise(resolve=>{timeout=setTimeout(resolve,4000);})]);
    clearTimeout(timeout);
    if(proc.exitCode===null)proc.kill();
  }
  // Codex can filter client environment variables. Clean only the uniquely created fixture from the default cache.
  delete process.env.LCG_HOME;
  for(const project of [root,second])if(fs.existsSync(graphPath(project)))forget(project);
  if(path.dirname(work)===tmp && path.basename(work).startsWith('lcg-session-check-') && fs.realpathSync.native(work)===work)
    fs.rmSync(work,{recursive:true,force:true,maxRetries:5,retryDelay:200});
}
