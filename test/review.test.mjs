import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {sandbox} from './support.mjs';
import {connection} from '../src/mcp.mjs';
import {disposeAll} from '../src/resident.mjs';

function fixture(t,inputs) {
  const box=sandbox(t,inputs);
  t.after(()=>disposeAll());
  const send=connection();
  let id=0;
  const rpc=(method,params={})=>send({id:++id,jsonrpc:'2.0',method,params}).then(v=>{
    assert(!v.error,v.error?.message);
    return v.result;
  });
  const ready=rpc('initialize');
  const invoke=async(name,args,root=box.root)=>{
    await ready;
    const r=await rpc('tools/call',{name,arguments:root?{root,...args}:args});
    const text=r.content[0].text;
    assert(!r.isError,text);
    return text;
  };
  return {...box,invoke,rpc,trace:args=>invoke('graph_trace',args),explore:args=>invoke('graph_explore',args)};
}
const strict={strict:true};
const pay=type=>"import {A} from './a';\nimport {B} from './b';\n"+
  'export function pay(p: '+type+') { return p.fee() }\n'+
  'export function entry() { return pay(new B()) }\n';

test('union dispatch stays possible in either order and lists affected tests separately',async t=>{
  const {run,write,trace,explore}=fixture(t,{
    'a.ts':'export class A { fee() {return "A"} }\n',
    'b.ts':'export class B { fee() {return "B"} }\n',
    'union.ts':pay('A | B'),
    'test/smoke.test.ts':"import {entry} from '../union';\nexport function testEntry(){ return entry()==='B' }\n",
    ...Object.fromEntries(Array.from({length:7},(_,i)=>['other'+i+'.ts','export const n='+i+';\n']))
  });
  for(const type of ['A | B','B | A','B','A | B']){
    write('union.ts',pay(type));
    for(const mode of ['auto','full']){
      const options={mode,strict:true};
      const target='B.fee';
      const route=await run('path',['entry',target],options);
      const other=await run('path',['entry','A.fee'],options);
      const tests=await run('tests',[target],options);
      if(type==='B'){
        assert.equal(route.status,'ok');
        assert.equal(other.status,'no-path');
        assert(!other.possibleRoute);
        assert.deepEqual(tests.tests,['test/smoke.test.ts']);
        assert(!tests.possibleTests?.length);
      }else{
        for(const r of [route,other]){
          assert.equal(r.status,'no-path');
          assert.equal(r.route.length,0);
          assert.equal(r.possibleRoute?.length,3);
          assert.equal(r.possibleRoute.at(-1).via.confidence,'possible');
        }
        assert.deepEqual(tests.tests,[]);
        assert.deepEqual(tests.possibleTests,['test/smoke.test.ts']);
        // The constructor in entry() unconditionally depends on b.ts, even
        // though the dispatch to B.fee is only a possibility.
        const byFile=await run('affected',['b.ts'],options);
        assert.deepEqual(byFile.tests,['test/smoke.test.ts']);
        assert(!byFile.possibleTests?.length);
        assert.equal((await run('path',['pay',target],{mode})).status,'no-path');
        assert.match(await trace({kind:'tests',query:target,...options}),/Possible tests.*smoke\.test\.ts/);
      }
    }
  }
  for(const format of ['compact','full']){
    const response=await explore({...strict,format,batch:[{query:'pay'},{query:'entry',to:'B.fee'}]});
    assert.match(response,/Possible .*A\.fee/);
    assert.match(response,/Possible .*B\.fee/);
    assert.match(response,/not confirmed/i);
  }
  await disposeAll();
  write('b.ts','\nexport class B { fee() {return "C"} }\n');
  const moved=await run('path',['pay','B.fee'],strict);
  assert.equal(moved.possibleRoute.at(-1).line,2);
  assert.deepEqual((await run('path',['pay','B.fee'],{...strict,verify:true,rebuild:true})).possibleRoute.map(n=>n.name),
    moved.possibleRoute.map(n=>n.name));
});

test('file impact distinguishes a direct possible call from the longer type dependency',async t=>{
  const {run}=fixture(t,{
    'a.ts':'export class A { fee() {return 1} }',
    'b.ts':'export class B { fee() {return 2} }',
    'factory.ts':"import {A} from './a'; import {B} from './b';\nexport function get(flag:boolean):A|B {return flag?new A():new B()}",
    'test/fee.test.ts':"import {get} from '../factory';\nexport function testFee(flag:boolean){ const obj=get(flag); return obj.fee() }"
  });
  const direct=await run('affected',['b.ts'],{strict:true,depth:1});
  assert.deepEqual(direct.tests,[]);
  assert.deepEqual(direct.possibleTests,['test/fee.test.ts']);
  const full=await run('affected',['b.ts'],{strict:true,depth:2});
  assert.deepEqual(full.tests,['test/fee.test.ts']);
  assert(!full.possibleTests?.length);
});

test('union narrowing, common inherited implementations and overloads stay precise',async t=>{
  const {run}=fixture(t,{'lib.ts':[
    'export class Base { log(){return 1} }',
    'export class X extends Base { pay(){return 1} }',
    'export class Y extends Base { pay(){return 2} }',
    'export function choose(v:X|Y) { if(v instanceof Y) return v.pay(); return 0 }',
    'export function common(v:X|Y){return v.log()}',
    'export function fee(x: string): string;',
    'export function fee(x: number): number;',
    'export function fee(x: string|number) { return x }',
    'export function checkout(){return fee(1)}',
  ].join('\n')});
  for(const [a,b] of [['choose','Y.pay'],['common','Base.log'],['checkout','fee']]){
    const r=await run('path',[a,b],{strict:true,toFile:'lib.ts'});
    assert.equal(r.status,'ok',a+' to '+b);
    assert.equal(r.route.at(-1).via.confidence,'compiler');
  }
  const rejected=await run('path',['choose','X.pay'],strict);
  assert.equal(rejected.status,'no-path');assert(!rejected.possibleRoute);
});

test('immutable aliases resolve to the implementation, with references retained and no mutable shortcut',async t=>{
  const {run,write}=fixture(t,{
    'lib.ts':'export function actual(){return 42}\nexport function other(){return 0}\n',
    'call.ts':"import {actual as original,other} from './lib';\nconst alias=original;\nconst via=alias;\n"+
      "export function run(){return via()}\nlet mutable=original;\nmutable=other;\nexport function later(){return mutable()}\n",
    'local.ts':'export function target(){return 42}\nconst copy=target;\nexport function launch(){return copy()}\n'
  });
  for(const mode of ['auto','full']){
    const q={mode,strict:true};
    for(const pair of [['run','actual'],['launch','target']]){
      const r=await run('path',pair,q);
      assert.equal(r.status,'ok');
      assert.equal(r.route.at(-1).kind,'function');
      assert.equal(r.callSites[0].confidence,'compiler');
    }
    assert.equal((await run('path',['run','via'],q)).status,'no-path');
    assert.equal((await run('path',['later','actual'],q)).status,'no-path');
    assert((await run('impact',['via'],q)).items.some(x=>x.name==='run'));
  }
  write('local.ts','export function target(){return 42}\nexport function next(){return 2}\nconst copy=next;\nexport function launch(){return copy()}\n');
  assert.equal((await run('path',['launch','target'],strict)).status,'no-path');
  assert.equal((await run('path',['launch','next'],strict)).status,'ok');
});

test('conditional aliases preserve multiple candidates and a concrete arrow alias resolves exactly',async t=>{
  const {run}=fixture(t,{'dispatch.ts':[
    'export const first=()=>1;',
    'export function second(){return 2}',
    'const choose=Math.random()>0.5 ? first : second;',
    'const exact=first;',
    'export function branch(){return choose()}',
    'export function stable(){return exact()}'
  ].join('\n')});
  for(const name of ['first','second']){
    const result=await run('path',['branch',name],strict);
    assert.equal(result.status,'no-path');
    assert.equal(result.possibleRoute.at(-1).via.confidence,'possible');
  }
  assert.equal((await run('path',['stable','first'],strict)).status,'ok');
});

test('duplicate sites cannot hide other callers or files from reverse test selection',async t=>{
  const {run,trace}=fixture(t,{
    'fee.ts':'export function total(){return 12}\n',
    'app.ts':"import {total} from './fee';\nexport function audit(){\n"+'total();\n'.repeat(605)+'}\n',
    'test/cart.test.ts':"import {total} from '../fee';\nexport function test_fee(){return total()===12}\n"
  });
  const calls=await run('callers',['total'],strict);
  assert.deepEqual(calls.items.map(c=>[c.name,c.sites]),[['audit',605],['test_fee',1]]);
  assert.equal(calls.truncated,false);
  for(const command of ['tests','impact','affected']){
    const r=await run(command,[command==='affected'?'fee.ts':'total'],{...strict,budget:4000});
    assert.deepEqual(r.tests,['test/cart.test.ts']);
    assert.equal(r.truncated,false);
  }
  assert.match(await trace({kind:'tests',query:'total',strict:true}),/test_fee/);
  assert.match(await trace({kind:'affected',files:['fee.ts'],strict:true}),/test\/cart.test.ts/);
});

test('MCP distinguishes a symbol budget from the result count and can expand traversal',async t=>{
  const {trace}=fixture(t,{
    'api.ts':'export function run(){return 1}\n'+Array.from({length:8},(_,i)=>'export function normal'+i+'(){return run()}').join('\n'),
    'test/late.test.ts':"import {run} from '../api'; export function lastTest(){return run()}"
  });
  const q={kind:'tests',batch:[{query:'run'}],strict:true};
  assert.match(await trace({...q,budget:4}),/Traversal incomplete.*budget 4/);
  assert.match(await trace({...q,budget:40}),/lastTest/);
});

test('report incomplete strict analysis at the actual query, including batches and default mode after full',async t=>{
  const {run,explore,trace}=fixture(t,{
    'a.ts':'export function charge(){return fee()}\nexport function fee(){return 5}\n',
    ...Object.fromEntries(Array.from({length:5},(_,i)=>['pad'+i+'.ts','/*'+'x'.repeat(1680000)+'*/\nexport {};\n']))
  });
  const key={query:'charge',to:'fee'};
  const r=await run('path',['charge','fee'],strict);
  assert.equal(r.status,'no-path');
  assert(r.analysisGaps?.some(x=>x.id==='compiler'&&x.state==='limit'));
  for(const format of ['compact','full']){
    const q={format,strict:true};
    for(const answer of [await trace({...q,kind:'impact',query:'fee'}),await explore({...q,batch:[key]}),
      await trace({...q,kind:'path',...key}),await explore({...q,query:'charge'})]){
      assert.match(answer,/incomplete/i);
      assert.match(answer,/compiler.+limit/i);
    }
  }
  const full=await explore({mode:'full',strict:true,batch:[key]});
  assert.match(full,/1→2/);
  assert.doesNotMatch(full,/incomplete/i);
  assert.match(await explore({strict:true,batch:[key]}),/incomplete/i);
  assert.match(await trace({mode:'fast',strict:true,kind:'path',...key}),/fast mode/i);
});

test('missing global project is an explicit error, fixed roots and repo lookups still work',async t=>{
  const {rpc,root,invoke,run}=fixture(t,{'one.ts':'export function one(){return 1}\n'});
  const status=await run('status');
  for(const [name,args] of [['graph_explore',{names:['one']}],['graph_trace',{kind:'impact',query:'one'}],['graph_status',{}]]){
    const result=await rpc('tools/call',{name,arguments:args});
    assert.equal(result.isError,true);
    assert.match(result.content[0].text,/root.*repo/);
  }
  assert.match(await invoke('graph_status',{action:'repos'},null),/one|lcg-test/);
  assert.match(await invoke('graph_explore',{repo:status.project,names:['one']},null),/one\.ts/);
  assert.match(await invoke('graph_explore',{names:['one']},root),/one\.ts/);
});

test('parent ignore files apply to scoped queries, including overrides, edited rules and excluded directories',async t=>{
  const {root,write,invoke}=fixture(t,{
    '.gitignore':'/child/ignored.ts\nchild/allow.ts\nchild/more/\n',
    '.lcgignore':'child/excluded.ts\n',
    'child/.gitignore':'!allow.ts\n',
    'child/allow.ts':'export function allowed(){}',
    'child/ignored.ts':'export function ignored(){}',
    'child/excluded.ts':'export function excluded(){}',
    'child/unlisted.ts':'export function unlisted(){}',
    'child/more/in.ts':'export function untracked(){}',
    'elsewhere.ts':'export function unrelated(){}'
  });
  fs.mkdirSync(path.join(root,'.git','info'),{recursive:true});
  write('.git/info/exclude','/child/unlisted.ts\n');
  const sub=path.join(root,'child'),q={mode:'fast',names:['allowed','ignored','excluded','unlisted','unrelated','untracked']};
  const check=()=>invoke('graph_explore',q,sub);
  let r=await check();
  assert.match(r,/1 allow\.ts:1/);
  assert.equal((r.match(/not-found/g)||[]).length,5);
  write('.lcgignore','');
  assert.match(await check(),/3 excluded\.ts:1/);
  write('.lcgignore','child/excluded.ts\n');
  assert.match(await check(),/3 not-found excluded/);
  const hidden=await invoke('graph_explore',{mode:'fast',names:['untracked']},path.join(sub,'more'));
  assert.match(hidden,/not-found/);
  fs.mkdirSync(path.join(sub,'.git'));
  assert.match(await check(),/2 ignored\.ts:1/);
});

test('read observes symbol boundaries without reporting a false end of file',async t=>{
  const {explore,run}=fixture(t,{'view.ts':'export function cross(){return 1}\nexport function after(){return cross()}\n'});
  const answer=await explore({file:'view.ts',query:'cross',view:'read'});
  assert.match(answer,/end of symbol/);assert.doesNotMatch(answer,/end of file|after/);
  const next=await explore({query:'view.ts',view:'read',line:2});
  assert.match(next,/after/);assert.match(next,/end of file/);
  assert.equal((await run('read',['cross'],{file:'view.ts'})).page.boundary,'symbol');
});

test('object shorthand in a union keeps its actual function alongside inline methods across rebinding',async t=>{
  const body=(source,order)=>[
    "import {"+source+" as fee} from './prices';",
    'const left={x:1,fee:()=>3};',
    'const right={y:2,fee};',
    'export function pay(p: '+order+') { return p.fee() }',
    'export function fixed(){return right.fee()}'
  ].join('\n');
  const {run,write}=fixture(t,{
    'prices.ts':'export function base(){return 1}\nexport function next(){return 2}\n',
    'calls.ts':body('base','typeof left|typeof right'),
    'test/one.test.ts':"import {pay} from '../calls'; export function testChoice(){return pay({y:1,fee:()=>4})}",
    ...Object.fromEntries(Array.from({length:8},(_,i)=>['s'+i+'.ts','export const v='+i+';']))
  });
  for(const [name,order] of [['base','typeof left|typeof right'],['base','typeof right|typeof left'],['next','typeof left|typeof right']]){
    write('calls.ts',body(name,order));
    for(const mode of ['auto','full']){
      const opt={mode,strict:true};
      const r=await run('path',['pay',name],opt);
      assert.equal(r.status,'no-path');
      assert.equal(r.possibleRoute?.at(-1).name,name);
      const miss=await run('path',['pay',name==='next'?'base':'next'],opt);
      assert.equal(miss.status,'no-path');assert(!miss.possibleRoute);
      const a=await run('node',['pay'],opt);
      assert.equal(a.symbol.possibleCallees?.length,2);
      assert(a.symbol.possibleCallees.some(s=>s.file==='calls.ts'&&s.kind==='method'));
      assert.deepEqual((await run('tests',[name],opt)).possibleTests,['test/one.test.ts']);
      const narrowed=await run('path',['fixed',name],opt);
      assert.equal(narrowed.status,'ok');
      assert.equal(narrowed.route.at(-1).via.confidence,'compiler');
    }
  }
});

test('a three-way dispatch does not discard a shorthand or an identifier property when two methods have bodies',async t=>{
  const {run}=fixture(t,{
    'base.ts':'export function other(){return 1}\n',
    'dispatch.ts':[
      "import {other as fee} from './base';",
      'class X { x=1; fee(){return 2} }',
      'class Y { y=1; fee(){return 3} }',
      'const z={z:1,fee};',
      'const w={w:1,fee:fee};',
      'export function viaShort(p:X|Y|typeof z){return p.fee()}',
      'export function viaLong(p:typeof w|Y|X){return p.fee()}'
    ].join('\n')
  });
  for(const from of ['viaShort','viaLong']){
    for(const to of ['X.fee','Y.fee','other']){
      const p=await run('path',[from,to],strict);
      assert.equal(p.status,'no-path');
      assert.equal(p.possibleRoute?.at(-1).via.confidence,'possible',from+' '+to);
    }
  }
});

test('reassigned or uninitialized callable variables never serve as an immutable implementation',async t=>{
  const {run}=fixture(t,{'dispatch.ts':[
    'export function next(){return 1}',
    'let missing:()=>number;',
    'missing=next;',
    'let change=()=>0;',
    'change=next;',
    'export function later(){return change()+missing()}'
  ].join('\n')});
  for(const to of ['change','missing','next']){
    const r=await run('path',['later',to],strict);
    assert.equal(r.status,'no-path',to);
  }
});

test('repeated possible calls are grouped exactly without losing the other caller',async t=>{
  const {run,trace}=fixture(t,{'dispatch.ts':[
    'export class A { fee(){return 1} }',
    'export class B { fee(){return 2} }',
    'export function pay(p:A|B) { return p.fee()+p.fee() }',
    'export function again(p:A|B) { return p.fee() }'
  ].join('\n')});
  for(const limit of [3,8]){
    const q={...strict,limit};
    const sym=(await run('node',['pay'],q)).symbol;
    assert.deepEqual(sym.possibleCallees.map(n=>[n.name,n.sites]),[['A.fee',2],['B.fee',2]]);
    const reverse=await run('callers',['A.fee'],q);
    assert.deepEqual(reverse.possible.map(n=>[n.name,n.sites]),[['pay',2],['again',1]]);
    assert(!reverse.possibleTruncated);
    assert.match(await trace({kind:'callers',query:'A.fee',...q}),/pay \S+ ×2.*again /);
  }
});

test('a replaced shorthand property does not certify the original function as its implementation',async t=>{
  const {run,write}=fixture(t,{
    'foo.ts':'export function fee(){return 1}\nexport function changed(){return 2}\nexport const api={fee};\n',
    'use.ts':"import {api} from './foo';\nexport function submit(){return api.fee()}\n",
    'change.ts':"import {api,changed} from './foo';\napi.fee=changed;\n",
    ...Object.fromEntries(Array.from({length:8},(_,i)=>['file'+i+'.ts','export const n='+i+';']))
  });
  for(const mode of ['auto','full']){
    for(const change of ['api.fee=changed;','',"api['fee']=changed;",'']){
      // Exercise one uninterrupted auto sequence, then a disk-backed
      // reload, before testing the full compiler independently.
      if(change.startsWith('api['))await disposeAll();
      write('change.ts',"import {api,changed} from './foo';\n"+change+"\n");
      const options={mode,strict:true};
      const before=await run('path',['submit','fee'],options);
      assert(!before.sync.cached);
      assert.equal(before.status,change?'no-path':'ok');
      if(change){
        assert.equal(before.possibleRoute.at(-1).via.confidence,'possible');
        const after=await run('path',['submit','changed'],options);
        assert.equal(after.status,'no-path');
        assert.equal(after.possibleRoute.at(-1).via.confidence,'possible');
      }
    }
  }
});

test('a bounded caller list counts omitted callers and sites after grouping, separately from traversal',async t=>{
  const {run,trace}=fixture(t,{'volume.ts':[
    'export function charge(){return 1}',
    'export function top(){return charge()+charge()+charge()}',
    ...Array.from({length:207},(_,i)=>'export function c'+i+'(){return charge()+charge()}')
  ].join('\n')});
  for(const limit of [1,5,32]){
    const r=await run('callers',['charge'],{...strict,limit});
    assert.equal(r.items.length,limit);
    assert.equal(r.items[0].sites,3);
    assert.equal(r.omitted,208-limit);
    assert.equal(r.omittedSites,2*(208-limit));
    assert(r.truncated);
    assert(!r.searchLimited);
  }
  for(const format of ['compact','full']){
    const s=await trace({kind:'callers',query:'charge',limit:1,format,...strict});
    assert.match(s,/207 callers omitted.*414 sites/);
    assert.doesNotMatch(s,/Traversal incomplete/);
  }
});
