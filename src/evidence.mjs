// Evidence is built inside the same read transaction as the selected node.
// Source text is verified against its indexed hash. A cursor never names an
// unindexed file and never rewrites project data or runs project code.
import { meta } from './store.mjs';

const high=c=>c>=0xd800 && c<=0xdbff;
const low=c=>c>=0xdc00 && c<=0xdfff;
const splits=(s,i)=>i>0 && i<s.length && high(s.charCodeAt(i-1)) && low(s.charCodeAt(i));
const position=s=>s.file+':'+s.line;
const label=s=>s.kind==='file'?s.file:s.name+' '+position(s);
const cursor=c=>'line='+c.line+' column='+c.column;
const ref=v=>v.file+':'+v.line;
const nextRead=(file,next)=>'read '+file+' '+cursor(next);

// Pages are exactly concatenable after normalizing line endings to LF. Columns
// are UTF-16 offsets + 1, like the TypeScript API and JS string indices.
export function readPage(graph,file,line,column,count,max=16000) {
  const raw=graph.sourceLines(file),last=Math.min(file.finish,raw.length);
  if(line<1 || line>last || column<1 || column>raw[line-1].length+1 || splits(raw[line-1],column-1))
    throw Error('Invalid source position. Use a 1-based line and UTF-16 column at a character boundary.');
  const chunks=[];
  let remaining=max,end=line,next=null;
  for(let i=line;i<=Math.min(last,line+count-1);i++) {
    const s=raw[i-1],begin=i===line?column-1:0;
    let stop=Math.min(s.length,begin+remaining);
    if(splits(s,stop)) stop--;
    if(stop===begin && s.length>begin) {next={line:i,column:begin+1};break;}
    chunks.push(s.slice(begin,stop));
    remaining-=stop-begin;
    end=i;
    if(stop<s.length) {next={line:i,column:stop+1};break;}
    next=null;
    if(i<last) {
      // Include the separator in the page it belongs to, even at an exact fit.
      chunks.push('\n');remaining--;
      next={line:i+1,column:1};
      if(remaining<=0) break;
    }
  }
  return {line,column,end,text:chunks.join(''),next,boundary:file.kind==='file'?'file':'symbol'};
}

function excerpt(graph,node,limit,chars) {
  const p=readPage(graph,node,node.line,1,Math.min(limit,node.finish-node.line+1),chars);
  if(node.kind!=='file' && p.next?.line>node.finish)p.next=null;
  return {file:node.path,...p};
}
export function attachEvidence(graph,result,node) {
  const s=result.symbol;
  const file=graph.stmt('SELECT lang,diagnostic FROM files WHERE path=?').get(node.path);
  const details={
    lang:file.lang,diagnostic:file.diagnostic,checker:meta(graph.db,'checker'),
    strict:!!graph.opt.strict,guesses:!!graph.opt.guesses,callSites:[],implementations:[],via:[],
  };
  result.evidence=details;
  const count=graph.opt.lines===undefined?96:graph.lines;
  if(count>0) {
    details.primary=excerpt(graph,node,count,12500);
    const next=details.primary.next;
    if(graph.opt.lines===undefined && next && next.line<node.finish-6 && node.kind!=='file') {
      details.tail={file:node.path,...readPage(graph,node,node.finish-5,1,6,1650)};
    }
  }
  const inbound=s.callers?.items||[],outbound=s.callees?.items||[];
  const used=new Set([node.id]);
  for(const item of inbound) {
    if(!count || details.callSites.length>=4 || item.via.confidence==='guess') continue;
    const origin=graph.fileSymbol(item.via.file);
    if(!origin || item.via.line>origin.finish) continue;
    const start=Math.max(1,item.via.line-1);
    // Never let a long preceding line hide the use itself.
    let p=readPage(graph,origin,start,1,3,640);
    if(p.end<item.via.line) p=readPage(graph,origin,item.via.line,1,2,640);
    details.callSites.push({file:origin.path,name:item.name,at:item.via.line,confidence:item.via.confidence,...p});
  }
  let remaining=5200;
  for(const item of outbound) {
    if(used.has(item.id) || item.via.confidence==='guess')continue;
    used.add(item.id);
    const callee=graph.byId(item.id);
    if(!callee) continue;
    if(details.via.length<16) {
      const deeper=graph.related(callee,'out',true,Math.min(5,graph.limit));
      const items=deeper.items.filter(n=>n.id!==node.id && n.id!==item.id && n.via.confidence!=='guess');
      if(items.length) details.via.push({name:item.name,file:item.file,line:item.line,items,more:deeper.more});
    }
    if(!count || details.implementations.length>=4 || remaining<250 ||
       !['function','method','constructor'].includes(callee.kind)) continue;
    if(callee.path===node.path && callee.line>=node.line && callee.finish<=details.primary.end &&
       (!details.primary.next || details.primary.next.line>callee.finish)) continue;
    const p=excerpt(graph,callee,Math.min(24,count),Math.min(1650,remaining));
    details.implementations.push({name:item.name,at:item.via.line,confidence:item.via.confidence,...p});
    remaining-=p.text.length;
  }
}

function numbered(page) {
  const rows=page.text.split('\n');
  if(page.text.endsWith('\n') && rows.length>page.end-page.line+1) rows.pop();
  return rows.map((s,i)=>(page.line+i)+' | '+s).join('\n');
}
function pageText(page) {
  return numbered(page)+(page.next?'\n[continued · '+nextRead(page.file,page.next)+']':'');
}
const via=s=>'['+s.via.kind+' '+s.via.confidence+' @ '+ref(s.via)+(s.sites>1?' ×'+s.sites:'')+']';
// Shared warnings for CLI, MCP, single-item and batch rendering. Keep
// uncertainty outside the confirmed route and separate from executed tests.
export function analysisNote(gaps){
  if(!gaps?.length)return '';
  const reasons=gaps.map(g=>{
    const reason=g.state==='limit'||g.state==='off'?' ('+g.status+')':'';
    return g.id+' '+g.state+reason;
  });
  const next=gaps.some(g=>g.state==='limit')?' Narrow root or use full mode within its limits.':'';
  return 'Compiler analysis incomplete · '+reasons.join(', ')+'. Empty links are inconclusive.'+next+' Check graph_status and source.\n';
}
export function emptyNote(r){
  if(!r.emptyIndex)return '';
  const s=r.sync?.skipped;
  return 'Empty index'+(s?' · ignored '+s.ignored+', unsupported '+s.unsupported+', oversized '+s.large+', links '+s.links:'')+
    '. Check project root, ignore rules and supported file types. Inspect only permitted source.\n';
}
export function uncertainty(r){
  let text=emptyNote(r)+analysisNote(r.analysisGaps);
  if(r.omitted){
    const group=r.command==='callers'?'callers':r.command==='callees'?'callees':'relation groups';
    text+='Display limit · '+r.omitted+' '+group+' omitted ('+r.omittedSites+' sites). Increase limit or narrow the query.\n';
  }
  if(r.searchLimited)text+='Traversal incomplete · budget '+r.budget+
    (r.budget<4000?'. Increase budget up to 4000 or narrow the query.':'. Narrow the query.')+'\n';
  const add=(label,items,more=false)=>{
    if(items?.length)text+='Possible '+label+' (not confirmed) · '+items.map(n=>
      n.name+' '+n.file+':'+n.line+(n.sites>1?' ×'+n.sites:'')).join(', ')+(more?' …':'')+'\n';
  };
  const s=r.symbol;
  add('callees',s?.possibleCallees,s?.possibleCalleesMore);
  add('callers',s?.possibleCallers,s?.possibleCallersMore);
  add('references',s?.possibleReferences,s?.possibleReferencesMore);
  add('referrers',s?.possibleReferrers,s?.possibleReferrersMore);
  add('links',r.possible);
  if(r.possibleTests?.length)text+='Possible tests (not confirmed) · '+r.possibleTests.join(', ')+'\n';
  if(r.possibleRoute?.length)text+='Possible path (not confirmed) · '+r.possibleRoute.map(n=>
    n.name+' '+n.file+':'+n.line+(n.via?.confidence==='possible'?' [conditional]':'')).join(' → ')+'\n';
  if(r.possibleTruncated)text+='[bounded candidate search]\n';
  return text.length>2500?text.slice(0,2450)+'… [possible links clipped]\n':text;
}
export function formatEvidence(r) {
  if(r.page) {
    const p=r.page;
    return r.file+':'+p.line+':'+p.column+' · '+(p.next?'next '+nextRead(r.file,p.next):'end of '+p.boundary)+'\n'+p.text;
  }
  const s=r.symbol,d=r.evidence;
  const title=label(s)+'–'+s.end+' ['+d.lang+' '+s.kind+']'+(r.exact?'':' [ranked candidate, verify identity]');
  const out=[title];
  if(d.diagnostic) out.push('Target parse diagnostic: '+d.diagnostic);
  for(const m of s.compilerDiagnostics?.slice(0,6)||[])out.push('Compiler L'+m.line+':'+m.col+' '+m.message);
  if(r.warnings) out.push('Project parse diagnostics: '+r.warnings+' · check graph_status.');
  if(r.sync?.skipped?.large)out.push('Oversized files skipped: '+r.sync.skipped.large);
  if(d.strict)out.push('Compiler links only. Other references are excluded.');
  if(d.guesses)out.push('GUESS links are unverified candidates.');
  if(['typescript','javascript','tsx','vue','python','java','kotlin','c_sharp','go','rust'].includes(d.lang))out.push('Bindings: '+d.checker);
  if(!r.exact)out.push('Other candidates: '+r.matches.slice(1,5).map(label).join(', ')+(r.truncated?' …':''));
  if(d.primary)out.push(pageText(d.primary));
  if(d.tail)out.push('Non-contiguous ending, inspect the gap:\n'+pageText(d.tail));
  const group=(heading,g)=>{
    if(g?.items.length) out.push(heading+' '+g.items.map(n=>label(n)+' '+via(n)).join('; ')+(g.more?' … [increase limit or check source]':''));
  };
  group('Callers ←',s.callers);group('Calls →',s.callees);
  group('Dependent files ←',s.dependents);group('Dependencies →',s.dependencies);
  if(s.references?.length)out.push('Other refs '+s.references.map(n=>label(n)+' '+via(n)).join('; ')+(s.referencesMore?' …':''));
  for(const key of ['members','definitions'])if(s[key]?.length)out.push(key+' '+s[key].map(label).join('; ')+(s[key+'More']?' …':''));
  if(s.unverified?.length)out.push('Unverified calls (not confirmed links): '+s.unverified.map(x=>
    (x.owner?x.owner+'.':'')+x.name+' L'+x.line+' ['+x.confidence+']').join(', ')+(s.unverifiedMore?' …':''));
  if(r.affectedTests?.length)out.push('Test candidates (not run): '+r.affectedTests.join('; '));
  if(r.testSearchTruncated)out.push('Test search bounded. Check graph_trace tests and repository tests.');
  if(d.via.length)out.push('Two-hop candidates:\n'+d.via.map(h=>label(h)+' → '+h.items.map(n=>label(n)+' '+via(n)).join('; ')+(h.more?' …':'')).join('\n'));
  for(const p of d.callSites)out.push('Caller '+p.name+' @ '+p.file+':'+p.at+' ['+p.confidence+']\n'+numbered(p)+(p.next?.line===p.end?' [line clipped · '+nextRead(p.file,p.next)+']':''));
  for(const p of d.implementations)out.push('Callee '+p.name+' '+p.file+':'+p.line+' [called at L'+p.at+' · '+p.confidence+']\n'+pageText(p));
  const note='Static selection, not exhaustive. Check gaps in source, graph_trace and tests.';
  const max=30000;
  const full=out.join('\n');
  if(full.length+note.length+1<=max) return full+'\n'+note;
  const end='\n[context clipped · narrow the query or use read and graph_trace]\n'+note;
  let cap=max-end.length;
  if(splits(full,cap)) cap--;
  return full.slice(0,cap)+end;
}

// A declaration line is not the location of a call. Keep the site and the
// confidence of each edge together, even when the call uses an import alias.
export function pathSites(graph,route) {
  return route.slice(1).map((target,index)=>{
    const source=route[index],v=target.via;
    const info={caller:source.name,callee:target.name,file:v.file,line:v.line,column:v.column,confidence:v.confidence};
    if(!graph.lines || v.confidence==='guess')return info;
    const file=graph.fileSymbol(v.file);
    if(!file || v.line>file.finish)return info;
    const text=graph.sourceLines(file)[v.line-1];
    if(!text)return info;
    // Some parsers count bytes, others UTF-16. The complete line is preferred.
    // Keep ordinary long statements intact. The outer response budget still
    // applies and unusually long generated lines get an explicit partial flag.
    const width=1440;
    let start=text.length<=width?0:Math.min(text.length-1,Math.max(0,v.column-360));
    if(splits(text,start))start--;
    let stop=Math.min(start+width,text.length);
    if(splits(text,stop))stop--;
    return {...info,excerpt:(start?'… ':'')+text.slice(start,stop).trim()+(stop<text.length?' …':''),
      clipped:start>0 || stop<text.length};
  });
}
export function describePath(r) {
  if(r.status==='no-path')return 'No confirmed path in this scope. Check dynamic calls, excluded files, imports and source directly.';
  if(!r.callSites)return '';
  if(!r.callSites.length)return 'Same symbol. Zero calls.';
  const out=['Call sites ('+r.callSites.length+(r.callSites.length===1?' edge':' edges')+', static):'];
  if(r.resolution)out.push(r.resolution);
  for(const s of r.callSites) {
    out.push(s.caller+' → '+s.callee+' · '+s.file+':'+s.line+' ['+s.confidence+']');
    if(s.excerpt)out.push(s.line+' | '+s.excerpt);
    if(s.clipped)out.push('Full line: read '+s.file+' line='+s.line);
  }
  return out.join('\n');
}
