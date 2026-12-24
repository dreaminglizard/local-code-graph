import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { sandbox,sample,cli } from './support.mjs';
import { connection } from '../src/mcp.mjs';
import { reportHtml,writeReport } from '../src/report.mjs';
import { Graph } from '../src/graph.mjs';
import { openGraph } from '../src/store.mjs';
import { execute } from '../src/service.mjs';

test('MCP 초기화, 등록된 세 도구, 잘못된 인자, 루트 이탈, 원문 제한',async t=>{
  const {root}=sandbox(t,sample);
  const mcp=connection();
  const send=(method,params={},id=0)=>mcp({method,params,id,jsonrpc:'2.0'});
  assert.equal((await send('tools/list')).error.code,-32002);
  assert.equal((await send('initialize',{protocolVersion:'2025-06-18'})).result.protocolVersion,'2025-06-18');
  assert.equal((await send('tools/list')).result.tools.length,3);
  assert.equal(await mcp({jsonrpc:'2.0',method:'notifications/initialized'}),null);
  const call=async (name,args)=>(await send('tools/call',{name,arguments:{root,...args}})).result;
  for(const [name,params] of [
    ['unknown',{}],['graph_explore',{view:'source',query:'../private.py'}],
    ['graph_explore',{root:'relative'}],['graph_status',{action:'forget'}],['graph_trace',{kind:'path',query:'a'}],
    ['graph_trace',{kind:'affected'}],['graph_trace',{kind:'impact',query:'vat',depth:0}],['graph_explore',{lines:1000}],
    ['graph_explore',{root:'\\\\server\\share'}],['graph_explore',{unexpected:'do not run'}],
  ]) assert.equal((await call(name,params)).isError,true,name+JSON.stringify(params));
  const compact=await call('graph_explore',{query:'checkout',lines:0});
  const full=await call('graph_explore',{query:'checkout',format:'full',lines:0});
  assert.equal(compact.isError,false);assert.match(compact.content[0].text,/handle/);
  assert.doesNotMatch(compact.content[0].text,/function checkout/);
  assert.ok(compact.content[0].text.length<full.content[0].text.length);
  assert.match((await call('graph_trace',{kind:'path',query:'testOrder',to:'src/fees.ts:1'})).content[0].text,/testOrder.*handle.*checkout.*vat/);
  assert.match((await call('graph_status',{action:'verify'})).content[0].text,/TypeScript/);
  assert.match((await call('graph_status',{action:'repos'})).content[0].text,/한글 결제 서비스/);
});
test('깨진 JSON 뒤에도 표준 출력 프로토콜이 유지된다',t=>{
  const {root}=sandbox(t,{});
  const input='not-json\n'+JSON.stringify({jsonrpc:'2.0',id:2,method:'ping'})+'\n';
  const p=spawnSync(process.execPath,[cli,'mcp'],{input,encoding:'utf8',cwd:root,timeout:30000,windowsHide:true});
  assert.equal(p.status,0,p.stderr);
  const lines=p.stdout.trim().split('\n').map(s=>JSON.parse(s));
  assert.equal(lines.length,2);assert.equal(lines[0].error.code,-32700);assert.deepEqual(lines[1].result,{});
});
test('오프라인 보고서의 HTML 삽입 방지, 외부 요청 금지, 기존 파일 보호',async t=>{
  const {root,run}=sandbox(t,sample);
  const r=await run('report','checkout');
  assert.ok(r.links.length>=5);
  assert.ok(r.nodes.some(n=>n.id===r.focus && n.label==='checkout'));
  assert.ok(r.links.every(e=>r.nodes.some(n=>n.id===e[0]) && r.nodes.some(n=>n.id===e[1])));
  r.nodes[0].label='</script><script>document.bad=1</script>';
  const html=reportHtml(r);
  assert.doesNotMatch(html,/<script>document\.bad/);
  assert.match(html,/connect-src 'none'/);assert.match(html,/\\u003c\/script/);
  assert.doesNotMatch(html,/return tax\(v\)/);
  const file=path.join(root,'graph.html');assert.equal(writeReport(r,file),file);
  assert.throws(()=>writeReport(r,file),/EEXIST/);
  assert.throws(()=>writeReport(r,path.join(root,'app.py')),/html file/);
  assert.ok(!html.includes(root));
});
test('시점이 다른 원문은 거부하고 구조가 같은 수정은 연결을 재사용한다',async t=>{
  const {root,run,write}=sandbox(t,{'price.py':'def fee(): return 100\n','shop.py':'from price import fee\ndef total(): return fee()\n'});
  await run('index');
  const db=openGraph(root);
  try {
    const graph=new Graph(db,root),s=graph.exact('fee')[0];
    assert.ok(s.id);
    write('price.py','def fee(): return 101\n');
    assert.throws(()=>graph.slice(s),/changed after indexing/);
    const fresh=await run('explore','fee');
    assert.equal(fresh.sync.contentOnly,1);assert.equal(fresh.symbol.id,s.id);
    assert.equal(fresh.symbol.callers.items[0].name,'total');assert.match(fresh.symbol.source.text,/101/);
    assert.doesNotMatch(fresh.symbol.source.text,/100/);
  } finally {db.close();}
});
test('큰 코드에서 신뢰도 필터, 제한, 모드 변경과 진단이 작동한다',async t=>{
  const {run}=sandbox(t,{'main.py':'def start(): return orphan()\n','other.py':'def orphan(): pass\n','big.ts':'export function good() {return 2;}\nexport function bad( {return ???\n'});
  assert.equal((await run('callers','orphan')).items.length,0);
  const guessed=await run('callers','orphan',{guesses:true});
  assert.equal(guessed.items[0].via.confidence,'guess');
  const status=await run('status');assert.equal(status.warnings,1);assert.match(status.diagnostics[0].diagnostic,/TypeScript syntax diagnostics/);
  const fast=await run('index',[],{mode:'fast'});assert.match(fast.checker,/off/);
  const checked=await run('index',[],{mode:'full'});assert.match(checked.checker,/TypeScript/);
  await assert.rejects(run('explore','good',{limit:-1}),/limit/);
  await assert.rejects(run('source','main.py',{line:999}),/line/);
  await assert.rejects(execute('shell',['x']),/Unknown command/);
});
test('리포지토리 내용의 실행 없이 구문만 파싱한다',async t=>{
  const {root,run}=sandbox(t,{
    'package.json':'{"scripts":{"preinstall":"exit 1","test":"exit 1"}}',
    'tsconfig.json':'{"compilerOptions":{"plugins":[{"name":"./must-not-run"}]}}',
    'must-not-run.js':"require('fs').writeFileSync('unexpected','no'); throw Error('executed');\n",
    'main.ts':'export const safe=()=>123;\n',
  });
  assert.equal((await run('node','safe')).status,'ok');
  assert.equal(fs.existsSync(path.join(root,'unexpected')),false);
});
