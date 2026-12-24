import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { sandbox,sample } from './support.mjs';
import { graphPath, findRoot, scan } from '../src/files.mjs';
import { openGraph,stats,transaction } from '../src/store.mjs';
import { execute } from '../src/service.mjs';

test('확인된 TS 호출, 중복 심볼, 최단 경로와 테스트 범위를 구분한다',async t=>{
  const {run,root}=sandbox(t,sample);
  const index=await run('index');
  assert.equal(index.files,6);assert.equal(index.sync.added,6);
  assert.match(index.checker,/TypeScript/);
  const ambiguous=await run('explore','vat');
  assert.equal(ambiguous.status,'ambiguous');assert.equal(ambiguous.matches.length,2);assert.equal(ambiguous.symbol,undefined);
  const result=await run('explore','vat',{file:'src/fees.ts',strict:true,lines:1});
  assert.equal(result.sync.cached,true);assert.equal(result.symbol.callers.items[0].name,'checkout');
  assert.equal(result.symbol.callers.items[0].sites,2);
  assert.equal(result.symbol.callers.items[0].via.confidence,'compiler');
  assert.equal(result.symbol.callers.items[0].via.line,2);
  assert.deepEqual(result.affectedTests,['tests/api.test.ts']);
  assert.equal(result.symbol.source.text,'1 | '+sample['src/fees.ts'].split('\n')[0]);
  const trace=await run('path',['testOrder','src/fees.ts:1'],{strict:true});
  assert.deepEqual(trace.route.map(n=>n.name),['testOrder','handle','checkout','vat']);
  const notLinked=await run('path',['testOrder','src/unrelated.ts:1']);
  assert.equal(notLinked.status,'no-path');
  assert.equal((await run('path',['testOrder','vat'])).status,'ambiguous');
  assert.deepEqual((await run('affected',['src/fees.ts'])).tests,['tests/api.test.ts']);
  assert.deepEqual((await run('impact','src/fees.ts:1',{depth:1})).items.map(n=>n.name),['checkout']);
  assert.equal((await run('refs','code')).items[0].name,'checkout');
  assert.equal((await run('search','checkout를 호출하는 함수')).matches[0].name,'checkout');
  assert.equal((await run('explore','checkout',{lines:0})).symbol.source,undefined);
  assert.equal((await run('status')).generation,1);
  assert.ok(fs.existsSync(graphPath(root)));
  assert.deepEqual(fs.readdirSync(root).sort(),['src','tests']);
});
test('컴파일러가 경로 별칭, 배럴 재노출, 오버로드, 콜백, 변수 가림을 판정한다',async t=>{
  const {run}=sandbox(t,{
    'tsconfig.json':JSON.stringify({compilerOptions:{baseUrl:'.',paths:{'@app/*':['src/*']}}}),
    'src/util.ts':'export function gate(n:number):number;\nexport function gate(n:number) { return n*2; }\n',
    'src/barrel.ts':"export {gate as check} from './util';",
    'src/use.ts':"import {check} from '@app/barrel';\nexport function direct(){return check(4);}\nexport function cb(){return [1,2].map(check);}\nexport function indirect(check: (n:number)=>number){return check(2);}",
  });
  assert.deepEqual((await run('callers','src/util.ts:2',{strict:true})).items.map(x=>x.name),['direct']);
  const refs=await run('refs','src/util.ts:2',{strict:true});
  assert.deepEqual(new Set(refs.items.map(x=>x.name)),new Set(['direct','cb']));
  assert.equal((await run('callees','indirect')).items.length,0);
});
test('클래스 한정 이름, 유니코드 열 번호, this, 기본 내보내기',async t=>{
  const {run}=sandbox(t,{
    'tax.ts':'export default function charge(n:number){return n*2;}',
    '계산.ts':"import amount from './tax';\nexport class Basket {\n  total(){ const label='한글👋'; return this.fee()+amount(2) }\n  fee(){ return 5 }\n}\nclass Other {fee(){return 0}}",
  });
  const r=await run('callees','Basket.total',{strict:true});
  assert.deepEqual(new Set(r.items.map(s=>s.name)),new Set(['Basket.fee','charge']));
  assert.equal((await run('callers','Other.fee')).items.length,0);
  assert.ok((await run('impact','Basket')).items.some(s=>s.name==='Basket.fee'));
});
test('파이썬의 패키지, 별칭, 순환 호출, 동명 함수, 외부 모듈',async t=>{
  const {run}=sandbox(t,{
    'shop/__init__.py':'',
    'shop/charge.py':'def pay(x):\n    return x*2\n',
    'other.py':'def pay(x): return x\n\ndef get(): return 1\n',
    'shop/order.py':'from .charge import pay as buy\nimport os\nclass Cart:\n    def submit(self):\n        return buy(self.amount()) + os.get()\n    def amount(self):\n        return self.submit()\n',
    'tests/test_cart.py':'from shop.charge import pay\n\ndef test_pay():\n  assert pay(2) == 4\n',
  });
  const calls=await run('callees','Cart.submit');
  assert.deepEqual(new Set(calls.items.map(n=>n.name)),new Set(['pay','Cart.amount']));
  assert.equal(calls.items.find(n=>n.name==='pay').file,'shop/charge.py');
  assert.deepEqual((await run('tests','shop/charge.py:1')).tests,['tests/test_cart.py']);
  assert.ok((await run('impact','Cart.submit',{depth:20})).visited<=3);
  assert.equal((await run('callers','other.py:1')).items.length,0);
  assert.equal((await run('callers','get',{guesses:true})).items.length,0);
  const checked=await run('callees','Cart.submit',{strict:true});
  assert.deepEqual(new Set(checked.items.map(n=>n.name)),new Set(['pay','Cart.amount']));
  assert.ok(checked.items.every(n=>n.via.confidence==='pyright'));
  assert.equal(checked.items.find(n=>n.name==='pay').file,'shop/charge.py');
  assert.equal((await run('callees','Cart.submit',{strict:true,mode:'fast'})).items.length,0);
});
test('동적 import 리터럴과 CommonJS 비구조화, 빌트인 이름 충돌',async t=>{
  const {run}=sandbox(t,{
    'util.js':'export function compute(x){return x+1}\nexport function get(){return 7}',
    'main.js':"export async function start(){const {compute}=await import('./util.js');return compute(3)}\nfunction read(map){return map.get('x')}\n",
    'other.cjs':"const {compute: calc}=require('./util.js');\nfunction sample(){return calc(5)}",
  });
  assert.deepEqual(new Set((await run('callers','compute')).items.map(n=>n.name)),new Set(['start','sample']));
  assert.equal((await run('callers','get',{guesses:true})).items.length,0);
});
test('증분 갱신은 이름 변경, 삭제, 이동으로 사라진 연결과 FTS를 제거한다',async t=>{
  const {root,write,run}=sandbox(t,sample);
  await run('index');
  const changed=write('src/fees.ts','export function levy(x:number) { return x*0.1; }');
  const after=await run('sync');
  assert.equal(after.sync.updated,1);assert.equal(after.sync.unchanged,5);
  assert.equal((await run('callers','levy')).items.length,0);
  assert.equal((await run('explore','vat')).symbol.file,'src/unrelated.ts');
  assert.equal((await run('callees','checkout')).items.length,0);
  fs.renameSync(changed,path.join(root,'src/taxes.ts'));
  const moved=await run('explore','levy');
  assert.equal(moved.sync.removed,1);assert.equal(moved.sync.added,1);
  assert.equal(moved.symbol.file,'src/taxes.ts');
  fs.unlinkSync(path.join(root,'src/taxes.ts'));
  assert.equal((await run('node','levy')).status,'not-found');
  assert.equal((await run('search','levy')).status,'not-found');
  const db=openGraph(root);
  try {
    assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check,'ok');
    assert.equal(db.prepare('PRAGMA foreign_key_check').all().length,0);
    assert.equal(db.prepare('SELECT count(*) n FROM symbols').get().n,db.prepare('SELECT count(*) n FROM search').get().n);
    assert.throws(()=>transaction(db,()=>{db.exec('DELETE FROM symbols');throw Error('rollback');}),/rollback/);
    assert.ok(stats(db).symbols>0);
  }finally{db.close();}
});
test('변경 없는 해시 검사와 실제 변경의 구별',async t=>{
  const {run,root,write}=sandbox(t,{'a.py':'def run():\n return 10\n'});
  await run('index');const f=path.join(root,'a.py');
  const st=fs.statSync(f);
  fs.utimesSync(f,st.atime,new Date(st.mtimeMs+10000));
  assert.equal((await run('sync',[],{verify:true})).sync.updated,0);
  write('a.py','def run():\n return 11\n');
  fs.utimesSync(f,st.atime,st.mtime);
  const result=await run('explore','run',{verify:true});
  assert.equal(result.sync.updated,1);assert.match(result.symbol.source.text,/return 11/);
});
test('저장소 외부 원문 접근과 제외 파일 색인을 막는다',async t=>{
  const {root,run,home}=sandbox(t,{
    '.gitignore':'ignore.py\nnested/*.ts\n!important.py\n',
    '.lcgignore':'skip/**\n',
    'nested/.gitignore':'!allow.ts\n','nested/allow.ts':'export const allowed=123;',
    'nested/deny.ts':'export const deny=true;',
    'normal.py':'def ok(): return "do-not-store-this-string-72aBZ"',
    'ignore.py':'def ignored(): pass','node_modules/bad.js':'function nope(){}',
    'skip/hide.py':'def hidden(): pass','.env.js':'function secret(){}','secrets.js':'function credentials(){}',
    'sub/.git/HEAD':'','sub/vendor.py':'def vendor(): return 1',
    'large.py':'#'.repeat(2*1024*1024+1),'binary.py':Buffer.from([1,2,0,255]),
  });
  const outside=path.join(home,'private');
  fs.mkdirSync(outside); fs.writeFileSync(path.join(outside,'outside.py'),'def outside(): return 2');
  fs.symlinkSync(outside,path.join(root,'link'),process.platform==='win32'?'junction':'dir');
  const r=await run('index');assert.equal(r.files,3);assert.equal(r.symbols,2);assert.equal(r.warnings,1);
  assert.equal(r.sync.skipped.large,1);assert.equal(r.sync.skipped.links,1);
  assert.deepEqual(scan(root).files.map(f=>f.path).sort(),['binary.py','nested/allow.ts','normal.py']);
  assert.equal(fs.readFileSync(graphPath(root)).includes(Buffer.from('do-not-store-this-string-72aBZ')),false);
  for(const invalid of ['../private/outside.py','link/outside.py','ignore.py','skip/hide.py','.env.js','nested/deny.ts'])
    await assert.rejects(run('source',invalid),/escapes|Only indexed/);
  assert.throws(()=>findRoot(os.homedir(),true),/specific project/);
  assert.throws(()=>findRoot(path.parse(root).root,true),/specific project/);
  assert.throws(()=>findRoot('\\\\host\\share'),/local filesystem/);
});
test('폴더별 독립 색인, 이름으로 접근, 데이터만 잊기',async t=>{
  const {root,home,run}=sandbox(t,{'lib.js':'function alpha(){}'},'one');
  const sibling=path.join(home,'two');fs.mkdirSync(sibling);fs.writeFileSync(path.join(sibling,'lib.js'),'function beta(){}');
  const a=await run('index'),b=await run('index',[],{root:sibling});
  assert.notEqual(a.project,b.project);
  assert.equal((await execute('repos')).projects.length,2);
  assert.equal((await execute('node',['beta'],{repo:b.project})).symbol.name,'beta');
  assert.equal((await execute('node',['beta'],{repo:'one'})).status,'not-found');
  assert.equal((await run('forget')).removed,true);
  assert.ok(fs.existsSync(path.join(root,'lib.js')));
  assert.equal((await execute('repos')).projects.length,1);
  assert.equal((await run('index')).sync.added,1);
});
test('실제 Git 변경 파일로 관련 테스트를 찾고 저장소에는 흔적을 남기지 않는다',async t=>{
  const {root,run,write}=sandbox(t,sample);
  const git=(...args)=>execFileSync('git',['-c','core.hooksPath=NUL','-c','user.name=local-test','-c','user.email=offline@example.invalid',...args],{cwd:root,encoding:'utf8',windowsHide:true,stdio:'pipe'});
  git('init','-q');git('add','.');git('commit','-q','-m','fixture');
  await run('index');assert.equal(git('status','--porcelain'),'');
  write('src/fees.ts',sample['src/fees.ts'].replace('0.1','0.2'));
  const result=await run('affected');assert.deepEqual(result.tests,['tests/api.test.ts']);
  assert.match(git('status','--porcelain'),/src\/fees.ts/);
});
test('여러 CLI 프로세스의 동시 최초 색인과 부분 갱신은 일관된다',async t=>{
  const {child,run,write,shell}=sandbox(t,{'lib.py':'def cost(): return 2\n','app.py':'from lib import cost\ndef buy(): return cost()\n'});
  const first=await Promise.all(Array.from({length:3},()=>child('explore','cost','--json')));
  assert.equal(first.filter(r=>!r.sync.cached).length,1);
  for(const r of first) assert.equal(r.symbol.callers.items[0].name,'buy');
  write('app.py','from lib import cost\ndef submit(): return cost()\n');
  const next=await Promise.all([child('callers','cost','--json'),child('callers','cost','--json')]);
  assert.equal(next.filter(r=>!r.sync.cached).length,1);
  for(const r of next) assert.equal(r.items[0].name,'submit');
  assert.equal((await run('sync')).sync.cached,true);
  assert.match(shell('path','submit','cost'),/submit[\s\S]+cost/);
});
test('명시한 형제 Git 저장소만 연결하고 TS 패키지, Python import와 역방향 테스트를 추적한다',async t=>{
  const {root,run}=sandbox(t,{
    'app/.git/HEAD':'ref: refs/heads/main','billing/.git/HEAD':'ref: refs/heads/main','private/.git/HEAD':'ref: refs/heads/main',
    'private/index.ts':'export function forbidden(){return 4}',
    'app/package.json':'{"name":"@sample/main"}',
    'billing/package.json':'{"name":"@sample/billing"}',
    'billing/src/index.ts':'export function computeTax(v:number){return v*0.1}',
    'app/src/app.ts':"import {computeTax as invoice} from '@sample/billing';\nexport function placeOrder(n:number){return invoice(n)}",
    'app/src/app.test.ts':"import {placeOrder} from './app';\nfunction testCart(){return placeOrder(10)}",
    'billing/fees.py':'def tariff(): return 3',
    'app/api.py':'from billing.fees import tariff\ndef checkout(): return tariff()\n',
  });
  const opt={include:['app','billing']};
  const joined=await run('index',[],opt);
  assert.equal(joined.files,5);
  const pathResult=await run('path',['testCart','computeTax'],{...opt,strict:true});
  assert.deepEqual(pathResult.route.map(s=>s.name),['testCart','placeOrder','computeTax']);
  assert.deepEqual((await run('tests','computeTax',opt)).tests,['app/src/app.test.ts']);
  assert.equal((await run('callers','tariff',opt)).items[0].name,'checkout');
  assert.equal((await run('node','forbidden',opt)).status,'not-found');
  assert.equal((await run('status',[],{include:['billing','app']})).sync.cached,true);
  assert.equal((await run('index')).files,0);
  assert.equal((await run('index',[],{root:path.join(root,'app')})).files,3);
  await assert.rejects(run('status',[],{include:['../app']}),/directory name/);
  await assert.rejects(run('status',[],{include:['app','app']}),/Duplicate/);
  assert.ok((await run('forget',[],opt)).removed);
  assert.ok(fs.existsSync(path.join(root,'billing/src/index.ts')));
});
