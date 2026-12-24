import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { sandbox,sample } from './support.mjs';
import { connection } from '../src/mcp.mjs';
import { scan,findRoot } from '../src/files.mjs';
import { plainSource, compact } from '../src/compact.mjs';

async function explorer(root) {
  const handle=connection();
  await handle({id:1,jsonrpc:'2.0',method:'initialize',params:{protocolVersion:'2025-11-25'}});
  let next=2;
  return async args=>{
    const m=await handle({id:next++,jsonrpc:'2.0',method:'tools/call',params:{name:'graph_explore',arguments:{root,...args}}});
    assert.equal(m.result.isError,false,m.result.content[0].text);
    return m.result.content[0].text;
  };
}

test('brief 조회는 같은 원문과 위치, 짧은 호출자 목록을 보낸다. 상세 조회는 모든 관계를 유지한다',async t=>{
  const {root,run}=sandbox(t,sample);
  const ask=await explorer(root),query='checkout';
  const basic=await ask({view:'brief',query,lines:12}),short=await ask({view:'peek',query,lines:12});
  const detail=await ask({view:'explore',query,lines:12}),full=await ask({view:'explore',format:'full',query,lines:12});
  const original=sample['src/cart.ts'].split('\n')[1];
  for(const s of [basic,short,detail,full]) {
    assert.ok(s.includes('src/cart.ts:2'));
    assert.ok(s.includes(original));
  }
  assert.match(basic,/← handle/);assert.doesNotMatch(short,/handle|src\/api/);
  assert.doesNotMatch(basic,/src\/fees|src\/api|tests\/api/);
  assert.match(detail,/handle.*src\/api/);assert.match(detail,/vat.*src\/fees/);assert.match(detail,/tests\/api/);
  assert.match(full,/2 \| export function checkout/);
  assert.ok(short.length<basic.length && basic.length<detail.length && detail.length<full.length);
  const raw=await run('explore',query);
  assert.equal(raw.symbol.callees.items[0].name,'vat');
  assert.deepEqual(raw.affectedTests,['tests/api.test.ts']);
  assert.equal(await ask({query,view:'search'}),'src/cart.ts:2');
  assert.ok((await ask({view:'source',query:'src/cart.ts',line:2,lines:1})).includes(original));
});
test('조회 모드별 원문 줄 검증과 생략 구분. 한글, 탭, 빈 줄, CRLF를 유지한다',async t=>{
  const lines=['def cost(x):','\t"""9 | 두 번째 줄"""','','\treturn x * 3'];
  const {root,run}=sandbox(t,{'모듈.py':'# header\r\n'+lines.join('\r\n')+'\r\n'});
  const ask=await explorer(root);
  assert.equal(await ask({query:'cost',view:'peek',lines:4}),'모듈.py:2\n'+lines.join('\n'));
  assert.equal(await ask({query:'cost',view:'peek',lines:2}),'모듈.py:2\n'+lines.slice(0,2).join('\n')+'\n…');
  assert.equal(await ask({query:'cost',view:'peek',lines:0}),'모듈.py:2');
  assert.equal(await ask({query:'모듈.py',view:'source',line:2,lines:4}),'모듈.py:2\n'+lines.join('\n')+'\n…');
  assert.equal(plainSource({text:'4 | 4 | text\n5 |    ',start:4,truncated:false}),'4 | text\n   ');
  assert.equal(compact(await run('peek','cost')),'모듈.py:2\n'+lines.join('\n'));
});
test('동명·오타·미지원 심볼을 단순 모드에서 임의로 선택하지 않는다',async t=>{
  const {root,shell}=sandbox(t,sample);
  const ask=await explorer(root);
  for(const view of ['peek',undefined]){
    const out=await ask({query:'vat',...(view?{view}:{})});
    assert.match(out,/ambiguous/);assert.match(out,/src\/fees/);assert.match(out,/src\/unrelated/);
    assert.doesNotMatch(out,/return x/);
  }
  assert.match(await ask({query:'checkou',view:'peek'}),/not-found/);
  assert.doesNotMatch(await ask({query:'checkou',view:'peek'}),/return tax/);
  assert.match(shell('peek','vat','--file','src/fees.ts'),/src\/fees.ts:1[\s\S]*return x/);
  const json=JSON.parse(shell('explore','checkout','--compact','--json'));
  assert.equal(json.symbol.callees.items[0].name,'vat');
});
test('호출자 생략 표시와 관계 확인 경로를 제공한다',async t=>{
  const {root}=sandbox(t,{'a.py':'def step(): return 1\ndef a(): return step()\ndef b(): return step()\ndef c(): return step()\n'});
  const ask=await explorer(root);
  assert.match(await ask({query:'step',view:'brief'}),/← a; b …/);
  assert.match(await ask({query:'step'}),/Caller c @ a.py:4/);
  assert.match(await ask({query:'step',view:'explore'}),/c:4/);
  assert.doesNotMatch(await ask({query:'step',lines:0}),/def step/);
  assert.match(await ask({query:'step',lines:0}),/c:4/);
});
test('위치 전용 조회는 입력 순서, 미발견, 동명 함수와 16개 한도를 보존한다',async t=>{
  const {root,shell}=sandbox(t,sample);
  const ask=await explorer(root);
  const ordered=await ask({names:['handle','checkout','vat','noSuchName','testOrder']});
  const result=ordered.split('\n');
  assert.equal(result[0],'1 src/api.ts:2');
  assert.equal(result[1],'2 src/cart.ts:2');
  assert.match(result[2],/^3 ambiguous vat .*fees.*unrelated/);
  assert.equal(result[3],'4 not-found noSuchName');
  assert.equal(result[4],'5 tests/api.test.ts:2');
  assert.doesNotMatch(ordered,/return|export function/);
  assert.equal(shell('where','handle','--root','.').trim(),'src/api.ts:2');
  assert.equal(shell('where','handle','checkout').trim().replaceAll('\r',''),'1 src/api.ts:2\n2 src/cart.ts:2');
  const mcp=connection();
  await mcp({id:1,jsonrpc:'2.0',method:'initialize'});
  for(const values of [{names:[]},{names:['handle'],query:'handle'},{names:Array(17).fill('handle')},{names:['handle'],lines:0}]) {
    const reply=await mcp({jsonrpc:'2.0',method:'tools/call',id:2,params:{name:'graph_explore',arguments:{root,...values}}});
    assert.equal(reply.result.isError,true);
  }
});
test('한 줄 800자 제한을 표시하고 사용자 원문의 구분자와 말줄임을 훼손하지 않는다',async t=>{
  const content='def price(): return "'+'한'.repeat(905)+'"';
  const {root}=sandbox(t,{'거래.py':content});
  const ask=await explorer(root);
  const quick=await ask({query:'price',view:'brief'});
  assert.ok(quick.includes(content.slice(0,800)+' …'));
  assert.ok(quick.endsWith('…'));assert.ok(!quick.includes(content));
  assert.ok((await ask({query:'price'})).includes(content));
});
test('Kotlin 구문 분석으로 import 별칭, 기본 객체, this, 패키지와 명시된 객체를 해석한다',async t=>{
  const {run:query}=sandbox(t,{
    'src/shop/Fee.kt':'package shop\nfun addFee(n: Int) = n + 2\n',
    'src/order/Basket.kt':'package order\nimport shop.addFee as fee\nclass Basket {\n fun amount() = 5\n fun order() = fee(this.amount())\n}\n',
    'src/order/Runner.kt':'package order\nobject Runner {\n fun start() = Basket().order()\n}\nfun main() = Runner.start()\n',
  });
  const run=(cmd,args,opts)=>query(cmd,args,{mode:'fast',...opts});
  const init=await run('index');assert.equal(init.files,3);assert.equal(init.warnings,0);
  assert.equal((await run('node','Basket.order')).symbol.name,'Basket.order');
  const calls=await run('callees','Basket.order');
  assert.deepEqual(new Set(calls.items.map(x=>x.name)),new Set(['addFee','Basket.amount']));
  assert.equal(calls.items.find(s=>s.name==='addFee').via.confidence,'import');
  const trace=await run('path',['main','addFee']);
  assert.deepEqual(trace.route.map(s=>s.name),['main','Runner.start','Basket.order','addFee']);
  assert.equal((await run('callers','addFee',{strict:true})).items.length,0);
});
test('보호된 평가 폴더와 보관·런타임 폴더는 자동 색인과 명시 경로에서 모두 제외한다',async t=>{
  const {root,write,run}=sandbox(t,{'main.py':'def visible(): return True\n'});
  for(const rel of ['fixtures/locked_holdouts','_archive','.runtime']) {
    const d=path.dirname(write(rel+'/mock.py','def fixture_hidden(): return 0'));
    assert.ok(fs.existsSync(d));
    assert.throws(()=>findRoot(d,true),/specific project/);
  }
  assert.deepEqual(scan(root).files.map(f=>f.path),['main.py']);
  assert.equal((await run('index')).files,1);
  assert.equal((await run('node','fixture_hidden')).status,'not-found');
});
