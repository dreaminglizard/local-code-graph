import {test} from 'node:test';
import assert from 'node:assert/strict';
import {sandbox} from './support.mjs';
import {connection} from '../src/mcp.mjs';
import {disposeAll} from '../src/resident.mjs';
import {inflateRawSync} from 'node:zlib';
import {openGraph} from '../src/store.mjs';

const strict={strict:true};
const model=type=>[
  "import {A} from './a'; import {B} from './b';",
  'export function readFee(p:'+type+') { return p.fee + p.fee }'
].join('\n');
const a='export interface A { tag:"a"; fee:number }\n';
const b='export interface B { tag:"b"; fee:number }\n';

test('ordinary property references do not depend on union order and never become calls',async t=>{
  const {root,run,write}=sandbox(t,{'a.ts':a,'b.ts':b,'reader.ts':model('A|B'),
    'test/reader.test.ts':"import {readFee} from '../reader'; export function testReader(){return readFee({tag:'b',fee:1})}",
    ...Object.fromEntries(Array.from({length:10},(_,i)=>['S'+i+'.ts','export const s='+i+';']))
  });
  t.after(()=>disposeAll());
  const send=connection();
  await send({id:1,jsonrpc:'2.0',method:'initialize',params:{}});
  for(const mode of ['auto','full']){
    for(const type of ['A|B','B|A','B','A|B']){
      write('reader.ts',model(type));
      const opt={...strict,mode};
      const desc=(await run('node',['readFee'],opt)).symbol;
      if(type!=='B'){
        assert.deepEqual(desc.possibleReferences?.map(n=>[n.name,n.sites]),[['A.fee',2],['B.fee',2]]);
        assert(!desc.possibleCallees);
      }else assert(!desc.possibleReferences);
      for(const name of ['A.fee','B.fee']){
        const refs=await run('refs',[name],opt);
        const tests=await run('tests',[name],opt);
        const confirmed=type==='B'&&name==='B.fee';
        assert.equal(refs.items.some(n=>n.name==='readFee'),confirmed);
        assert.equal(!!refs.possible?.some(n=>n.name==='readFee'&&n.via.kind==='reference'&&n.sites===2),type!=='B');
        assert.deepEqual(tests.tests,confirmed?['test/reader.test.ts']:[]);
        assert.deepEqual(tests.possibleTests||[],type!=='B'?['test/reader.test.ts']:[]);
        const route=await run('path',['readFee',name],opt);
        assert.equal(route.status,'no-path');
        assert(!route.possibleRoute);
        const callers=await run('callers',[name],opt);
        assert.equal(callers.items.length,0);
        assert(!callers.possible);
      }
    }
  }
  const r=await send({id:2,jsonrpc:'2.0',method:'tools/call',params:{name:'graph_explore',arguments:{
    root,query:'readFee',strict:true}}});
  assert(!r.result.isError);
  assert.match(r.result.content[0].text,/Possible references .*A\.fee.*B\.fee/);
  await disposeAll();
  write('b.ts','\n'+b);
  const current=(await run('node',['readFee'],strict)).symbol;
  assert.equal(current.possibleReferences.find(n=>n.name==='B.fee').line,2);
  const fresh=(await run('node',['readFee'],{...strict,verify:true,rebuild:true})).symbol;
  const summary=s=>s.possibleReferences.map(n=>[n.file,n.line,n.column,n.sites]);
  assert.deepEqual(summary(current),summary(fresh));
});

test('a common inherited property and a narrowed receiver still have a single reference',async t=>{
  const {run}=sandbox(t,{'model.ts':[
    'export interface Base { number:number }',
    'export interface X extends Base { tag:"x"; price:number }',
    'export interface Y extends Base { tag:"y"; price:number }',
    'export function readBase(x:X|Y){return x.number}',
    'export function narrow(x:X|Y){return x.tag==="x" ? x.price : 0}'
  ].join('\n')});
  t.after(()=>disposeAll());
  for(const [target,source] of [['Base.number','readBase'],['X.price','narrow']]){
    const r=await run('refs',[target],strict);
    assert(r.items.some(x=>x.name===source&&x.via.confidence==='compiler'));
    assert(!r.possible);
  }
  assert(!(await run('refs',['Y.price'],strict)).items.some(x=>x.name==='narrow'));
});

test('structurally identical array members keep all property origins through for-of and spread',async t=>{
  const code=order=>[
    'export interface Invoice {',
    '  primary:{note:string; fee:number};',
    '  backup:{note:string; fee:number};',
    '  records:{note:string; fee:number}[];',
    '  extra?:{note:string; fee:number};',
    '}',
    'export function price(x:Invoice){',
    '  let n=0;',
    '  for(const part of ['+order+']) if(part) n+=part.fee;',
    '  return n;',
    '}'
  ].join('\n');
  const file='invoice.ts';
  const {run,write}=sandbox(t,{[file]:code('x.primary,x.backup,x.extra,...x.records')});
  t.after(()=>disposeAll());
  for(const order of ['x.primary,x.backup,x.extra,...x.records','x.backup,...x.records,x.extra,x.primary']){
    write(file,code(order));
    for(const mode of ['auto','full']){
      const n=(await run('node',['price'],{...strict,mode,limit:30})).symbol;
      assert.deepEqual(n.possibleReferences?.filter(s=>s.name.endsWith('fee')).map(s=>s.line),[2,3,4,5]);
      assert(!n.possibleCallees);
    }
  }
});

test('the array origin analysis respects discriminants, unrelated scopes and common inherited members',async t=>{
  const {run}=sandbox(t,{'invoice.ts':[
    'interface Root { label:string }',
    'export interface X extends Root { tag:"x"; fee:number }',
    'export interface Y extends Root { tag:"y"; fee:number }',
    'export function total(x:X,y:Y){',
    '  for(const p of [x,y]) if(p.tag==="x") return p.fee + p.label.length;',
    '}',
    'export function separate(p:Y) { return p.fee }'
  ].join('\n')});
  t.after(()=>disposeAll());
  for(const [to,caller] of [['X.fee','total'],['Y.fee','separate'],['Root.label','total']]){
    const r=await run('refs',[to],strict);
    assert.deepEqual(r.items.map(n=>n.name),[caller]);
    assert(!r.possible);
  }
});

test('structurally alike async results retain only the property origins of the selected implementation',async t=>{
  const producer=(name,gap='',sameShape=false)=>[
    "import {within} from './wrapper';",
    'export async function '+name+'(b:boolean){return within(async()=>{',
    gap+'if(b) return {ok:true, revision:1};',
    sameShape?'return {ok:false, revision:2};':'return {ok:false, revision:2, code:3};',
    '})}'
  ].join('\n');
  const {root,run,write}=sandbox(t,{
    'wrapper.ts':'export function within<T>(fn:()=>Promise<T>){ return fn() }',
    'a.ts':producer('first'),
    'b.ts':producer('second'),
    'use.ts':[
      "import {first} from './a'; import {second} from './b';",
      'export async function readFirst(){return (await first(true)).ok}',
      'export async function readSecond(){return (await second(false)).ok}'
    ].join('\n'),
    ...Object.fromEntries(Array.from({length:8},(_,i)=>['s'+i+'.ts','export const n='+i+';']))
  });
  t.after(()=>disposeAll());
  const inspect=()=>{
    const db=openGraph(root);
    try{
      const entries=JSON.parse(inflateRawSync(db.prepare("SELECT data FROM analysis WHERE provider='compiler'").get().data)).entries;
      return entries.filter(e=>e.file==='use.ts'&&e.name==='ok').map(e=>[e.line,e.role,
        e.candidates?.map(c=>[c.target,c.dline])]);
    }finally{db.close();}
  };
  for(const [gap,sameShape] of [['',false],['\n\n',false],['',true],['\n\n',true]]){
    write('a.ts',producer('first',gap,sameShape));
    write('b.ts',producer('second','',sameShape));
    await run('index',[],strict);
    const shift=gap?2:0;
    const expected=[[2,'reference',[['a.ts',3+shift],['a.ts',4+shift]]],[3,'reference',[['b.ts',3],['b.ts',4]]]];
    assert.deepEqual(inspect(),expected);
    const p=await run('path',['readFirst','first'],strict);
    assert.equal(p.status,'ok');
    await run('index',[],{...strict,rebuild:true,mode:'full'});
    assert.deepEqual(inspect(),expected);
  }
});
