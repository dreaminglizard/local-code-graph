import { test } from 'node:test';
import assert from 'node:assert/strict';
import { extract } from '../src/parser.mjs';
import { languages } from '../src/files.mjs';

const cases={
  typescript:'export function pay(n:number){ return n; } export function buy(){return pay(1);}',
  tsx:'const pay=(x:number)=>x*2; const buy=()=> <i>{pay(2)}</i>;',
  javascript:'function pay(n){return n} function buy(){ return pay(1) }',
  python:'def pay(n): return n\ndef buy(): return pay(1)\n',
  java:'class Cart { int pay(int n){return n;} int buy(){return pay(2);} }',
  kotlin:'class Cart {\n fun pay(n: Int): Int = n\n fun buy(): Int = this.pay(2)\n}\n',
  c_sharp:'class Cart { public int pay(int n){return n;} public int buy(){return pay(3);} }',
  go:'package cart\nfunc pay(n int) int {return n}\nfunc buy() int {return pay(4)}\n',
  rust:'fn pay(n: i32) -> i32 {n} fn buy() -> i32 {pay(2)}',
  c:'int pay(int n){return n;} int buy(void){return pay(2);}',
  cpp:'namespace shop { int pay(int n){return n;} int buy(){return pay(2);} }',
  php:'<?php function pay($n){return $n;} function buy(){return pay(2);} ',
  ruby:'class Cart\n def pay(n)\n  n\n end\n def buy()\n  pay(2)\n end\nend\n',
  swift:'func pay(_ n: Int) -> Int { return n }\nfunc buy() -> Int {return pay(2)}\n',
  dart:'int pay(int n) => n;\nint buy(){ return pay(2); }\n',
  solidity:'contract Cart { function pay(uint n) public returns(uint){return n;} function buy() public returns(uint) {return pay(2);} }',
  elixir:'defmodule Cart do\n def pay(n), do: n\n def buy(), do: pay(2)\nend\n',
  vue:'<script setup lang="ts">\nfunction pay(n:number){return n}\nfunction buy(){return pay(4)}\n</script>\n<template><b>{{buy()}}</b></template>',
};
for(const [lang,text] of Object.entries(cases)) test(lang+' · 실제 함수 정의와 호출 지점',async()=>{
  const result=await extract({lang,test:0},text);
  const pay=result.symbols.find(s=>s.name==='pay'),buy=result.symbols.find(s=>s.name==='buy');
  assert.ok(pay && buy,JSON.stringify(result.symbols));
  const edge=result.refs.find(r=>r.name==='pay' && r.kind==='call' && result.symbols[r.src].name==='buy');
  assert.ok(edge,JSON.stringify(result));
  assert.ok(text.split('\n')[edge.line-1].slice(edge.col-1).startsWith('pay'));
  assert.ok(edge.line>=buy.line && edge.line<=buy.end);
});
test('CSS 선택자와 지원 언어 목록 일치',async()=>{
  assert.deepEqual(new Set([...Object.keys(cases),'css']),new Set(languages));
  const parsed=await extract({lang:'css',test:0},'.card, #price { color: teal; }');
  assert.deepEqual(parsed.symbols.filter(s=>s.kind==='selector').map(s=>s.name),['card','price']);
});
test('문법 오류가 있는 파일은 경고를 반환한다',async()=>{
  const parsed=await extract({lang:'typescript',test:0},'function incomplete(a: { return ???');
  assert.match(parsed.diagnostic,/syntax recovery/);
});
