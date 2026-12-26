import { compact } from './compact.mjs';
import { render } from './render.mjs';
import { analysisNote,emptyNote,uncertainty } from './evidence.mjs';

export function batchJobs(batch,values={},kind){
  if(!Array.isArray(batch)||!batch.length||batch.length>16)throw Error('Use 1 to 16 batch items.');
  return batch.map(({query,view,to,toFile,...local})=>{
    if(typeof query!=='string'||!query.trim())throw Error('A batch item requires a query.');
    if(kind&&view)throw Error('Use one trace kind per graph_trace batch.');
    if(kind==='affected')throw Error('Use files for affected.');
    if((kind&&kind!=='path'&&to)||(toFile&&!to)||(view&&to))throw Error('Use to and toFile only for a path.');
    const chosen=kind||(to?'path':view||values.view||'focus');
    if(chosen==='path'&&!to)throw Error('Each path needs a destination in to.');
    const cmd=chosen==='focus'?'node':chosen==='brief'?'explore':chosen;
    const opts={file:values.file,strict:values.strict,guesses:values.guesses,limit:values.limit,
      lines:values.lines,depth:values.depth,budget:values.budget,toFile,brief:chosen==='brief',...local};
    if(opts.column!=null&&cmd!=='read')throw Error('column requires view read.');
    if(chosen==='focus'){opts.lines??=96;opts.limit??=5;opts.focus=true;}
    return {cmd,args:to?[query,to]:[query],opt:opts,focus:chosen==='focus'};
  });
}
const place=n=>n.kind==='file'?n.file:n.name+' '+n.file+':'+n.line;
function focus(r){
  if(!r.symbol)return compact(r);
  const s=r.symbol;
  const out=[place(s)+'–'+s.end+(s.source&&!s.source.truncated?' [complete body]':'')];
  for(const m of s.compilerDiagnostics?.slice(0,4)||[])out.push('Compiler L'+m.line+':'+m.col+' '+m.message);
  if(s.source)out.push(s.source.text);
  if(s.source?.truncated)out.push('[partial · read '+s.file+' from line '+s.source.start+' or request evidence]');
  for(const [prefix,list] of [['←',s.callers||s.dependents],['→',s.callees||s.dependencies]]){
    if(!list?.items?.length)continue;
    out.push(prefix+' '+list.items.map(n=>{
      const label=n.file===s.file?n.name+':'+n.line:place(n);
      return label+'@'+n.via.line+' '+n.via.confidence+(n.sites>1?' ×'+n.sites:'');
    }).join(', ')+(list.more?' …':''));
  }
  if(s.unverified?.length)out.push('? '+s.unverified.map(n=>n.name+'@'+n.line).join(' ')+(s.unverifiedMore?' …':''));
  if(s.members?.length||s.definitions?.length)out.push('Members '+(s.members||s.definitions).map(n=>n.name+'@'+n.line).join(', ')+
    (s.membersMore||s.definitionsMore?' …':''));
  if(s.references?.length)out.push('Refs '+s.references.map(n=>n.name+'@'+(n.file===s.file?'':n.file+':')+n.via.line).join(', ')+(s.referencesMore?' …':''));
  return out.join('\n');
}
// Intern recurring file paths only in route labels. Never rewrite source,
// symbol names, diagnostics, raw reads or continuation cursors.
function pathLabels(results,out){
  const counts=new Map(),labels=new Map();
  for(const r of results)for(const n of r.route||[]){
    if(n.kind!=='file'&&!/[\r\n]/.test(n.file))counts.set(n.file,(counts.get(n.file)||0)+1);
  }
  let length=0,benefit=0;
  const legend=[];
  for(const [file,n] of counts){
    const label='F'+(labels.size+1),entry=label+' = '+file;
    const saving=n*(file.length-label.length)-entry.length-1;
    if(n<2||saving<=0||length+entry.length>1500)continue;
    benefit+=saving;length+=entry.length+1;
    legend.push(entry);labels.set(file,label);
  }
  if(benefit<90)return place;
  out.push(...legend);
  return n=>labels.has(n.file)&&n.kind!=='file'?n.name+' '+labels.get(n.file)+':'+n.line:place(n);
}
function pathText(r,label){
  if(!r.route?.length)return compact(r);
  const out=[r.route.map(label).join(' → ')];
  if(r.resolution)out.push(r.resolution);
  for(const [i,v] of r.callSites.entries()){
    out.push((i+1)+'→'+(i+2)+' '+v.line+':'+v.column+' '+v.confidence+
      (v.excerpt?' | '+v.excerpt+(v.clipped?' [partial]':''):''));
  }
  if(r.truncated)out.push('[bounded search]');
  return out.join('\n');
}
export function formatBatch(response,jobs,full=false,max=23800){
  const out=[];
  if(response.emptyIndex)out.push(emptyNote(response).trimEnd());
  if(!full&&jobs.some(j=>j.cmd==='path'))out.push('Static route = declarations. Calls = 1-based line:column, binding, hash-checked source.');
  else if(jobs.some(j=>j.focus||j.cmd==='path'))out.push('Numbered source is hash-checked. Lines are 1-based. Links are static.');
  const label=full?place:pathLabels(response.results,out);
  if(response.warnings)out.push('Parse warnings '+response.warnings+' · check graph_status');
  if(response.sync?.skipped?.large)out.push('Oversized files skipped '+response.sync.skipped.large);
  if(jobs.some(j=>j.opt.strict))out.push('Compiler links only.');
  const gaps=response.results.find(r=>r.analysisGaps?.length)?.analysisGaps;
  if(gaps)out.push(analysisNote(gaps).trimEnd());
  const bodies=response.results.map(({analysisGaps,...r},i)=>{
    if(r.status==='error')return 'error · '+r.hint;
    if(full)return render(r,max);
    if(r.command==='path'&&r.route?.length)return uncertainty(r)+pathText(r,label);
    if(jobs[i].focus&&r.symbol)return uncertainty(r)+focus(r);
    return compact(r,max);
  });
  // Allocate unused room from short answers to long ones, and make every
  // omission explicit. Never let the first large function hide another answer.
  let remaining=max-900-out.join('\n').length;
  const caps=[];
  const order=bodies.map((_,i)=>i).sort((a,b)=>bodies[a].length-bodies[b].length);
  for(const [pos,i] of order.entries()){
    caps[i]=Math.max(0,Math.min(bodies[i].length,Math.floor(remaining/(bodies.length-pos))));
    remaining-=caps[i];
  }
  for(let i=0;i<bodies.length;i++){
    const text=bodies[i],label='['+(i+1)+'] ';
    if(text.length<=caps[i])out.push(label+text);
    else{
      const notice='\n[partial · repeat item '+(i+1)+' alone for full text and cursor]';
      let end=Math.max(0,caps[i]-notice.length);
      if(/[\uD800-\uDBFF]/.test(text[end-1]||''))end--;
      out.push(label+text.slice(0,end).replace(' [complete body]','')+notice);
    }
  }
  return out.join('\n');
}
