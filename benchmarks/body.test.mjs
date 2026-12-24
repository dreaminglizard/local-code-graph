import {test} from 'node:test';
import assert from 'node:assert/strict';
import {scoreBody} from './body.mjs';

for(const engine of ['installed','google']){
  test(engine+' requires one exact source block and correct whitespace',()=>{
    const t={path:'target.py',start:10,end:12,edit:12};
    const lines=['def foo():','','    return 42'];
    const g=engine==='google',tick=String.fromCharCode(96);
    const head=(file=t.path)=>g?'**'+tick+file+tick+'** — source':'foo '+file+':10–12 [python function]\nBindings: Pyright';
    const line=(n,body)=>n+(g?'\t':' | ')+body;
    const [a,b,c]=lines.map((s,i)=>line(10+i,s));
    const grade=(...v)=>scoreBody(engine,v.join('\n'),t,lines);
    assert.deepEqual(grade(head(),a,b,c),{entry:true,site:true,body:true,candidate:false});
    assert.deepEqual(grade(head(),head('other.py'),a,b,c),{entry:false,site:false,body:false,candidate:false});
    for(const v of [[a,b,head('other.py'),c],[a,c],[b,a,c],[a,b,b,c],[a,b,line(12,'return 42')],
      [a,'[partial]',b,c],[a,b,head(),c],['def foo():','','    return 42']])
      assert(!grade(head(),...v).body);
    assert(!grade(head('not-target.py'),a,b,c).entry);
    assert(!grade(head('different target.py'),a,b,c).entry);
    assert(!grade(head('other/target.py'),a,b,c).entry);
    if(!g)assert(!grade('Function candidate foo different target.py:10 [ambiguous name, verify file]',a,b,c).entry);
    if(!g)assert.deepEqual(grade('Function candidate foo target.py:10 [ambiguous name, verify file]',a,b,c),
      {entry:true,site:true,body:true,candidate:true});
  });
}
