import { render } from './render.mjs';
import { formatEvidence, describePath, uncertainty } from './evidence.mjs';

function ref(s) {
  const pos=s.file+':'+s.line;
  return s.kind==='file'?s.file:s.name+' '+pos;
}
const tag=confidence=>({compiler:'TS',pyright:'Pyright',kotlin:'K2',javac:'javac',import:'import',scope:'scope','same-file':'file',
  qualified:'qualified',package:'package',guess:'GUESS'}[confidence]||confidence);
function relation(s,base) {
  if(!s.via) return ref(s);
  const mode=s.via.kind==='call'?'':s.via.kind+'/';
  const site=s.via.file===s.file?':'+s.via.line:' @'+s.via.line;
  const loc=s.file===base && s.kind!=='file'?s.name+':'+s.line:ref(s);
  return loc+' ['+mode+tag(s.via.confidence)+site+']'+(s.sites>1?' ×'+s.sites:'');
}
function clipped(lines,limit) {
  const s=lines.filter(Boolean).join('\n');
  return s.length<=limit?s:s.slice(0,limit-64)+'\n[truncated · narrow query, lines or limit]';
}
// The file:line header provides the starting line. Strip exactly one synthetic
// line number, never indentation, blank lines or a pipe in the original code.
export function plainSource(source) {
  const rows=source.text.split('\n');
  return rows.map((value,i)=>{
    const prefix=(source.start+i)+' | ';
    return value.startsWith(prefix)?value.slice(prefix.length):value;
  }).join('\n')+(source.truncated?'\n…':'');
}
function previewLabel(s,query) {
  const known=s.kind==='file'||s.name===query;
  return (known?'':s.name+' ')+s.file+':'+s.line;
}
export function compact(r,max=10000) {
  const prefix=uncertainty(r);
  return prefix+compactBody(r,max-prefix.length);
}
function compactBody(r,max) {
  if(r.evidence || r.page)return formatEvidence(r);
  const out=[];
  const list=(prefix,items,fmt=ref,more=false)=>{
    if(items?.length) out.push(prefix+items.map(fmt).join('; ')+(more?' …':''));
  };
  if(r.locations) {
    r.locations.forEach((row,i)=>{
      const index=r.locations.length>1?(i+1)+' ':'';
      if(row.status==='not-found')out.push(index+'not-found '+row.query);
      else if(row.status==='ambiguous')out.push(index+'ambiguous '+row.query+' '+row.matches.map(ref).join('; ')+(row.truncated?' …':''));
      else out.push(index+previewLabel(row.matches[0],row.query));
    });
    r.locations.forEach((row,i)=>list('Possible '+(i+1)+' · ',row.suggestions));
    if(!r.emptyIndex&&r.locations.every(row=>row.status==='not-found'))
      out.push('Missing names · use view search or check permitted source.');
  }else if(r.status!=='ok') {
    out.push(r.status+' '+(r.query||''));
    list('',r.choices||r.matches);
    if(r.status==='no-path')out.push(ref(r.from)+' → '+ref(r.to)+' (depth '+r.depth+')');
    list('unindexed: ',r.missing,String);
    if(r.hint)out.push(r.hint);
    if(r.implementation){
      const f=r.implementation;
      out.push('Function candidate '+ref(f)+' [ambiguous name, verify file]',f.source.text);
      if(f.source.truncated)out.push('[partial · use read '+f.file+' from line '+f.line+']');
    }
  }else if(r.command==='overview' || ['explore','evidence'].includes(r.command) && !r.query){
    out.push(`${r.files} files · ${r.symbols} symbols · ${r.calls} calls · ${r.checker}`);
    list('Code: ',r.languages,l=>l.lang+' '+l.files);
    list('Frequent: ',r.entryPoints.slice(0,6),s=>ref(s)+' ×'+s.callers);
    list('Folders: ',r.filesByDir.slice(0,5),d=>d.dir+' '+d.files);
    if(!r.files)out.push('No supported files indexed. Check root and exclusions.');
  }else if(r.preview) {
    const s=r.symbol;
    out.push(previewLabel(s,r.query));
    if(s.source)out.push(plainSource(s.source));
    list('← ',s.callers?.items,n=>n.kind==='file'?n.file:n.name,s.callers?.more);
  }else if(r.symbol) {
    const s=r.symbol;
    out.push(ref(s)+(s.kind!=='file'?'–'+s.end:'')+(r.exact===false?' (ranked match)':''));
    if(s.source)out.push(plainSource(s.source));
    for(const [name,g] of [['← ',s.callers],['→ ',s.callees],['Used by ',s.dependents],['Uses ',s.dependencies]])
      list(name,g?.items,x=>relation(x,s.file),g?.more);
    list('Refs ',s.references,x=>relation(x,s.file));
    list('Defines ',s.definitions,n=>n.name+':'+n.line);
    list('Members ',s.members,n=>n.name+':'+n.line);
    list('Tests ',r.affectedTests,String,r.testSearchTruncated);
    const uncertain=s.unverified?.filter(x=>!['external','local'].includes(x.confidence))||[];
    if(uncertain.length)out.push('Unverified: '+uncertain.length+(s.unverifiedMore?'+':'')+' (full for details)');
    if(!r.exact)list('Also ',r.matches?.slice(1,5),ref);
  }else if(r.source)out.push(r.file+':'+r.source.start,plainSource(r.source));
  else if(r.command==='source' && r.file)out.push(r.file);
  else if(r.command==='search' && r.exact && r.matches?.length===1)out.push(previewLabel(r.matches[0],r.query));
  else if(r.matches)list('',r.matches);
  else if(r.route)out.push(r.route.map((s,i)=>(i?'─'+tag(s.via.confidence)+'@'+s.via.line+'→ ':'')+ref(s)).join(' '));
  else if(r.items) {
    out.push(r.command+' '+(r.target?ref(r.target):r.targets.map(ref).join(', '))+(r.depth?' depth='+r.depth:''));
    const target=r.target?.file || r.targets?.[0]?.file;
    for(const s of r.items)out.push((s.distance?s.distance+' ':'')+relation(s,target)+(s.trail?.length>1?' via '+s.trail.slice(1).join(' → '):''));
    if(!r.items.length)out.push('No confirmed links in this scope.');
    if(!['tests','affected'].includes(r.command) || r.tests?.length && !r.items.length)list('Tests ',r.tests,String);
    list('Unindexed ',r.missing,String);
  }else return render(r,max);
  if(r.route)out.push(describePath(r));
  if(r.truncated)out.push('[bounded result]');
  if(r.warnings)out.push('Parse warnings '+r.warnings);
  if(r.sync?.skipped.large) out.push('Oversized files skipped: '+r.sync.skipped.large);
  return clipped(out,max);
}
