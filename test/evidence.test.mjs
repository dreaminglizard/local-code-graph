import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sandbox, sample } from './support.mjs';
import { connection } from '../src/mcp.mjs';
import { compact } from '../src/compact.mjs';
import { render } from '../src/render.mjs';

test('분석 루트가 Python 패키지인 경우 절대 import 접두사는 실제 패키지만 해석한다',async t=>{
  const {run}=sandbox(t,{
    '__init__.py':'',
    'view/main.py':'from book.logic.calc import total as pay\nfrom unknown.logic.calc import total as outsider\ndef show(x): return pay(x)\ndef miss(x): return outsider(x)\n',
    'logic/calc.py':'def total(x): return x+1\n',
  },'book');
  const calls=await run('callees','show',{mode:'fast'});
  assert.equal(calls.items[0].file,'logic/calc.py');
  assert.equal(calls.items[0].via.confidence,'import');
  assert.equal((await run('callees','miss',{mode:'fast'})).items.length,0);
});
test('Kotlin 객체 확장 함수와 별칭을 파일명 및 다른 동명 메서드와 구별한다',async t=>{
  const {run}=sandbox(t,{
    'src/paint/Drawing.kt':'package paint\nobject Palette {\n fun String.tint() = applyInk()\n fun applyInk() = 1\n}\nobject Other {\n fun String.tint() = 9\n}\n',
    'src/ui/Draw.kt':'package ui\nimport paint.Palette.tint as colorize\nfun String.draw() = colorize()\n',
  });
  const calls=await run('callees','draw',{mode:'fast'});
  assert.equal(calls.items[0].name,'Palette.tint');
  assert.equal(calls.items[0].via.confidence,'import');
  assert.equal((await run('path',['draw','Palette.applyInk'],{mode:'fast'})).route.length,3);
});

async function client(root) {
  const send=connection();
  let n=0;
  const request=async(method,params)=>(await send({id:++n,jsonrpc:'2.0',method,params})).result;
  await request('initialize',{protocolVersion:'2025-11-25'});
  return async(params,fail=false)=>{
    const result=await request('tools/call',{name:'graph_explore',arguments:{root,...params}});
    const value=result.content[0].text;
    assert.equal(result.isError,fail,value.slice(0,300));
    return value;
  };
}
test('기본 근거에는 실제 호출 위치, 호출된 구현, 2단계 경로와 테스트 후보가 있다',async t=>{
  const {root,run,shell}=sandbox(t,sample);
  const ask=await client(root);
  const first=await ask({query:'checkout'});
  assert.match(first,/Caller handle @ src\/api\.ts:2 \[compiler\]\n1 \| import [^\n]+\n2 \| export function handle/);
  assert.match(first,/Callee vat src\/fees.ts:1 \[called at L2 · compiler\]\n1 \| export function vat.*x\*0\.1/);
  assert.match(first,/Test candidates \(not run\): tests\/api.test.ts/);
  assert.doesNotMatch(first,/return 999|unrelated/);
  assert.equal(first,await ask({query:'checkout',view:'evidence'}));
  assert.equal(shell('evidence','checkout','--compact').replaceAll('\r','').trimEnd(),first);
  assert.match(await ask({query:'handle'}),/Two-hop candidates:\ncheckout src\/cart\.ts:2 → vat src\/fees\.ts:1/);
  const json=await run('evidence','checkout');
  assert.equal(json.evidence.primary.text,sample['src/cart.ts'].split('\n')[1]);
  assert.equal(json.evidence.implementations[0].file,'src/fees.ts');
  const route=await run('path',['handle','src/fees.ts:1']);
  assert.deepEqual(route.callSites.map(s=>[s.file,s.line]),[['src/api.ts',2],['src/cart.ts',2]]);
  assert.match(compact(route),/checkout → vat · src\/cart.ts:2 \[compiler\]\n2 \| .*tax\(v\)/);
  assert.doesNotMatch(render(await run('path',['handle','src/fees.ts:1'],{lines:0})),/return tax/);
  assert.match(compact(await run('path',['handle','src/unrelated.ts:1'])),/No confirmed path/);
  assert.equal(render(json),compact(json));
  assert.equal((await run('evidence','')).files,6);
});
test('긴 함수는 뒷부분과 정확한 이어 읽기 위치를 알리고 새 소스를 즉시 반영한다',async t=>{
  const src='def long_case():\n'+Array.from({length:110},(_,i)=>'    a = '+i).join('\n')+'\n    return a + 20\n';
  const {root,write}=sandbox(t,{'long.py':src});
  const ask=await client(root);
  const out=await ask({query:'long_case'});
  assert.match(out,/96 \|     a = 94\n\[continued · read long.py line=97 column=1\]/);
  assert.match(out,/Non-contiguous ending/);assert.match(out,/112 \|     return a \+ 20/);
  assert.doesNotMatch(out,/100 \|/);
  const page=await ask({query:'long.py',view:'read',line:97});
  assert.equal(page.slice(page.indexOf('\n')+1),src.split('\n').slice(96).join('\n'));
  assert.doesNotMatch(await ask({query:'long_case',view:'brief'}),/return a/);
  write('long.py',src.replace('a + 20','a + 80'));
  const fresh=await ask({query:'long_case'});
  assert.match(fresh,/return a \+ 80/);assert.doesNotMatch(fresh,/return a \+ 20/);
});
test('한글, 빈 줄, UTF-16 쌍과 긴 한 줄은 페이지를 합치면 원문과 일치한다',async t=>{
  const original='#'+'가'.repeat(15998)+'😀'+'글'.repeat(20000)+'\r\n\r\n덕 = "한글"\r\n'+'#'.repeat(16000)+'\r\nx = 9';
  const {root,run}=sandbox(t,{'원문.py':original});
  let pos={line:1,column:1},s='',count=0;
  while(pos) {
    const part=await run('read','원문.py',{...pos,lines:2});
    assert.ok(part.page.text.isWellFormed());
    assert.ok(++count<12);
    if(count===1)assert.deepEqual(part.page.next,{line:1,column:16000});
    s+=part.page.text;pos=part.page.next;
  }
  assert.ok(count>=4);assert.equal(s,original.replaceAll('\r\n','\n'));
  const ask=await client(root);
  assert.match(await ask({query:'원문.py',view:'read',line:1,column:16000,lines:1}),/next read 원문.py line=1 column=32000\n😀/);
  assert.match(await ask({view:'read',query:'원문.py',column:16001},true),/character boundary/);
  assert.match(await ask({view:'read',query:'원문.py',line:2,column:2},true),/Invalid source position/);
  assert.match(await ask({view:'read',query:'원문.py',lines:0},true),/between 1 and 200/);
});
test('미확정 링크를 증명으로 취급하지 않고 소스 숨김과 경로 경계를 지킨다',async t=>{
  const {root,run}=sandbox(t,{
    'a.py':'def task(x):\n    return x.unknown(x)\n',
    'b.py':'def unknown(x): return 100009\n',
    'local.env':'do-not-print','_archive/x.py':'def archived(): return 99\n',
  });
  const ask=await client(root);
  const brief=await ask({query:'task'});
  assert.match(brief,/Unverified calls/);assert.doesNotMatch(brief,/100009/);
  assert.match(await ask({query:'task',strict:true}),/Compiler links only/);
  assert.doesNotMatch(await ask({view:'evidence',query:'task',lines:0}),/def task|return x|100009/);
  for(const query of ['../other.py','local.env','_archive/x.py']) {
    const error=await ask({query,view:'read'},true);
    assert.doesNotMatch(error,/do-not-print|return 99/);
  }
  assert.match(await ask({query:'task',column:1},true),/requires view read/);
  assert.equal((await run('read','a.py',{line:2,column:5})).page.text,'return x.unknown(x)\n');
});
test('과도한 연결은 생략을 밝히고 추정과 동명 항목을 임의로 펼치지 않는다',async t=>{
  const {root}=sandbox(t,{...sample,'more.ts':"import { checkout } from './src/cart';\n"+Array.from({length:11},(_,i)=>'function f'+i+'(){return checkout(4)}').join('\n')});
  const ask=await client(root);
  const out=await ask({query:'checkout',limit:2});
  assert.match(out,/increase limit or check source/);
  assert.equal((out.match(/Caller [^\n]+ @ /g)||[]).length,2);
  const a=await ask({query:'vat'});
  assert.match(a,/ambiguous/);assert.doesNotMatch(a,/return/);
  assert.match(await ask({query:'vat',file:'src/fees.ts'}),/x\*0.1/);
  assert.match(await ask({query:'checkout',mode:'fast'}),/Bindings: off/);
  assert.match(await ask({query:'checkout',mode:'full'}),/Bindings: TypeScript/);
});
