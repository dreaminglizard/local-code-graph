import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sandbox,sample } from './support.mjs';
import { connection } from '../src/mcp.mjs';

async function client(root){
  const rpc=connection();
  await rpc({jsonrpc:'2.0',id:1,method:'initialize'});
  return async(values,name='graph_explore')=>(await rpc({jsonrpc:'2.0',id:2,method:'tools/call',
    params:{name,arguments:{root,...values}}})).result;
}
test('MCP batch includes overload locations, route call sites and source in input order',async t=>{
  const {root,shell}=sandbox(t,sample);
  const ask=await client(root);
  const out=await ask({batch:[{query:'checkout'},{query:'handle',to:'vat',toFile:'src/fees.ts'},
    {view:'read',query:'src/fees.ts',line:2},{query:'vat'}]});
  const text=out.content[0].text;
  assert.equal(out.isError,false,text);
  assert.match(text,/\[1\] checkout src\/cart.ts:2/);
  assert.match(text,/2 \| export function checkout/);
  assert.match(text,/\[2\] handle .*→ checkout .*→ vat/);
  assert.match(text,/2→3 2:\d+ compiler \| .*tax\(v\)/);
  assert.match(text,/\[3\] src\/fees.ts:2:1/);
  assert.match(text,/\[4\] ambiguous/);
  assert.doesNotMatch(text,/return 999/);
  const trace=await ask({kind:'impact',batch:[{query:'checkout'},{query:'handle'}]},'graph_trace');
  assert.equal(trace.isError,false);assert.match(trace.content[0].text,/testOrder/);
  const cli=JSON.parse(shell('batch','checkout','handle=>src/fees.ts:1','--json'));
  assert.equal(cli.results.length,2);assert.equal(cli.results[1].route.length,3);
  assert.equal(cli.generation,1);assert.equal(cli.sync.cached,true);
});
test('a shared view can expand exact names to a single checked batch',async t=>{
  const {root}=sandbox(t,sample);
  const ask=await client(root);
  const names=['handle','checkout'];
  const expanded=await ask({names,view:'focus'});
  assert.equal(expanded.isError,false);
  assert.deepEqual(expanded,await ask({batch:names.map(query=>({query}))}));
  assert.match(expanded.content[0].text,/complete body/);
  assert.doesNotMatch((await ask({names})).content[0].text,/complete body/);
  for(const values of [{query:'handle'},{batch:[{query:'checkout'}]},{to:'checkout'},{line:2},{toFile:'src/cart.ts'}]){
    assert.equal((await ask({names,view:'focus',...values})).isError,true);
  }
});
test('read and source accept a scoped declaration and preserve explicit absolute file positions',async t=>{
  const {root}=sandbox(t,{'a.py':'value = 999123\ndef locate():\n    return 12345\nsecret_tail = 949491\n',
    'b.py':'def locate(): return 87543\n'});
  const ask=await client(root);
  for(const view of ['read','source']){
    const item={view,query:'locate',file:'a.py'};
    const result=await ask(item);
    assert.equal(result.isError,false);
    assert.match(result.content[0].text,/12345/);
    assert.doesNotMatch(result.content[0].text,/999123|87543|949491/);
    const group=await ask({batch:[{...item,line:3,lines:1},{...item,file:'b.py'}]});
    assert.equal(group.isError,false);
    assert.match(group.content[0].text,/12345[\s\S]*87543/);
    assert.doesNotMatch(group.content[0].text,/999123|949491/);
    for(const query of ['b.py','../outside.py']){
      const refused=await ask({...item,query});
      assert.equal(refused.isError,true);
      assert.doesNotMatch(refused.content[0].text,/87543/);
    }
  }
});
test('route labels save repeated paths while preserving each exact source excerpt',async t=>{
  const file='deep/long-version-of-service/paths/repeated-module-name.ts';
  const {root}=sandbox(t,{[file]:'function end(){return 5}\nfunction begin(){return end() /* '+file+' */}\n'});
  const ask=await client(root);
  const batch=Array.from({length:7},()=>({query:'begin',to:'end',file,toFile:file}));
  const {content,isError}=await ask({batch});
  assert.equal(isError,false);
  const body=content[0].text;
  assert(body.includes('F1 = '+file));
  assert.equal(body.split('begin F1:2 → end F1:1').length-1,7);
  assert.equal(body.split('/* '+file+' */').length-1,7);
  assert.equal((body.match(/1→2 2:\d+ compiler/g)||[]).length,7);
});
test('a long call line remains verifiable and an oversize line still has a partial marker',async t=>{
  const call=(name,n)=>'function '+name+'(){return end() /*'+'a'.repeat(n)+'*/}';
  const {root}=sandbox(t,{'length.ts':['function end(){return 7}',call('first',1000),call('second',1700)].join('\n')});
  const ask=await client(root);
  const out=(await ask({batch:[{query:'first',to:'end'},{query:'second',to:'end'}]})).content[0].text;
  assert(out.includes(call('first',1000)));
  assert.equal((out.match(/\[partial\]/g)||[]).length,1);
});
test('batch cannot escape its project, nest requests, change settings or hide later items',async t=>{
  const {root}=sandbox(t,{...sample,'deep.ts':'export function long(){\n'+'  // padded sentence\n'.repeat(145)+'return 1;\n}'});
  const ask=await client(root);
  for(const req of [{batch:[]},{batch:[{query:'abc',root:'C:/'}]},{batch:[{query:'abc',batch:[]}]},
    {batch:[{query:'abc',view:'forget'}]},{batch:[{query:'abc',strict:true}]},{query:'abc',batch:[{query:'abc'}]},
    {batch:Array.from({length:17},()=>({query:'a'}))},{batch:[{view:'read'}]}])
    assert.equal((await ask(req)).isError,true);
  const partial=await ask({batch:[{query:'../x',view:'read'},{query:'handle'}]});
  assert.equal(partial.isError,false);assert.match(partial.content[0].text,/\[1\] error/);
  assert.match(partial.content[0].text,/\[2\] handle/);
  const bounded=await ask({batch:[...Array.from({length:15},()=>({query:'long',lines:150})),{query:'handle'}]});
  assert.match(bounded.content[0].text,/partial/);assert.match(bounded.content[0].text,/\[16\] handle/);
  assert.ok(bounded.content[0].text.length<=30000);
});
test('default evidence never leaks into unrelated following declarations',async t=>{
  const {root}=sandbox(t,{'a.ts':'function price(){return 1}\nfunction unrelated(){return 88888}\n'});
  const ask=await client(root);
  const out=await ask({query:'price'});
  assert.match(out.content[0].text,/return 1/);
  assert.doesNotMatch(out.content[0].text,/unrelated|88888|continued/);
});
test('a mixed value/function collision offers labeled code without claiming resolution or exposing unrelated values',async t=>{
  const {root,run}=sandbox(t,{'left.ts':'export const tax = 984265;',
    'right.ts':'export function tax(n:number){ return n*4 }'});
  const ask=await client(root);
  for(const input of [{query:'tax'},{batch:[{query:'tax'}]}]){
    const text=(await ask(input)).content[0].text;
    assert.match(text,/ambiguous/);assert.match(text,/Function candidate tax right.ts:1/);
    assert.match(text,/return n\*4/);assert.doesNotMatch(text,/984265/);
  }
  const r=await run('evidence','tax');
  assert.equal(r.status,'ambiguous');assert.equal(r.symbol,undefined);assert.equal(r.matches.length,2);
  assert.doesNotMatch((await ask({query:'tax',lines:0})).content[0].text,/return n\*4|984265/);
  assert.doesNotMatch((await ask({query:'tax',view:'peek'})).content[0].text,/return n\*4|984265/);
});
