// Optional, explicit imports of Semantic Code Intelligence Protocol indexes.
// No indexer, manifest command, project path, or URI from the input is run.
import fs from 'node:fs';
import { deflateRawSync,inflateRawSync } from 'node:zlib';
import { artifactPath } from './shards.mjs';
import { digest,readCurrent } from './files.mjs';
import { scanMembers } from './workspace.mjs';
import { meta,setMeta } from './store.mjs';

const MiB=1048576;
const check=(ok,message)=>{if(!ok)throw Error('SCIP: '+message);};
const fingerprint=files=>digest(JSON.stringify(files.map(f=>[f.path,f.hash])));
const read=(file,max)=>{
  const local=artifactPath(file);
  check(fs.statSync(local).size<=max,'input exceeds the size limit.');
  const data=fs.readFileSync(local);
  check(data.length<=max,'input changed while reading.');
  return data;
};
export function snapshot(root,opt){
  const out=artifactPath(opt.out,'.lcgmanifest',true);
  const {files}=scanMembers(root,opt.members);
  const docs=files.map(f=>[f.path,readCurrent(root,f).hash]);
  const source=digest(JSON.stringify(docs));
  fs.writeFileSync(out,JSON.stringify({schema:1,source,docs})+'\n',{mode:0o600,flag:'wx'});
  return {command:'snapshot',status:'ok',location:out,count:docs.length,source};
}
function range(o){
  const {typedRange:r,range:a}=o;
  if(r?.case==='singleLineRange')return [r.value.line,r.value.startCharacter,r.value.endCharacter];
  if(r?.case==='multiLineRange'){
    const v=r.value;
    return v.startLine===v.endLine?[v.startLine,v.startCharacter,v.endCharacter]:null;
  }
  if(a?.length===4)return a[0]===a[2]?[a[0],a[1],a[3]]:null;
  return a?.length===3?a:null;
}
function column(text,offset,encoding){
  if(!Number.isSafeInteger(offset)||offset<0)return -1;
  if(!encoding&&/[^\x00-\x7f]/.test(text))return -1;
  if(!encoding||encoding===2){
    if(offset>text.length||/[\uDC00-\uDFFF]/.test(text[offset]||''))return -1;
    return offset;
  }
  if(encoding!==1&&encoding!==3)return -1;
  let n=0,col=0;
  for(const ch of text){
    if(n>=offset)break;
    n+=encoding===1?Buffer.byteLength(ch):1;
    col+=ch.length;
  }
  return n===offset?col:-1;
}
async function load(root,files,request,key,native=false){
  const raw=read(request.file,48*MiB);
  const {fromBinary}=await import('@bufbuild/protobuf');
  const {IndexSchema,SymbolRole}=await import('@scip-code/scip');
  const index=fromBinary(IndexSchema,raw,{readUnknownFields:false});
  check(index.documents.length>0&&index.documents.length<=files.length,'empty or oversized document set.');
  if(request.manifest){
    const manifest=JSON.parse(read(request.manifest,16*MiB));
    check(manifest.schema===1&&manifest.source===key&&digest(JSON.stringify(manifest.docs))===key,'source manifest mismatch.');
  }
  const allowed=new Map(files.map(f=>[f.path,f])),seen=new Set(),defs=new Map(),uses=[];
  let ignored=0,records=0;
  for(const doc of index.documents){
    const file=native?doc.relativePath.replaceAll('\\','/'):doc.relativePath;
    check(typeof file==='string'&&!file.includes('\\')&&allowed.has(file)&&!seen.has(file),'unindexed or repeated document.');
    seen.add(file);
    const f=allowed.get(file);
    const current=readCurrent(root,f);
    check(current.hash===f.hash,'source changed during import.');
    check(native || (doc.text?doc.text===current.text:request.manifest||!current.text),'missing or different document text. Supply the original source manifest.');
    const lines=current.text.split(/\r?\n/);
    for(const o of doc.occurrences){
      check(++records<=600000,'too many occurrences.');
      const r=range(o);
      if(!o.symbol||o.symbol.length>4096||!r||o.symbolRoles&(SymbolRole.Import|SymbolRole.Generated|SymbolRole.ForwardDefinition)){
        ignored++;continue;
      }
      const [line,lo,hi]=r,text=lines[line];
      if(typeof text!=='string'||text.length>65536||lo===hi){ignored++;continue;}
      const first=column(text,lo,doc.positionEncoding),end=column(text,hi,doc.positionEncoding);
      if(first<0||end<=first||end-first>240){ignored++;continue;}
      const name=text.slice(first,end);
      if(!/^[#$\p{L}_][\p{L}\p{N}_$#?!]*$/u.test(name)){ignored++;continue;}
      const id=o.symbol.startsWith('local ')?JSON.stringify([file,o.symbol]):JSON.stringify([o.symbol]);
      const site={file,name,line:line+1,col:first+1};
      if(o.symbolRoles&SymbolRole.Definition){
        const prev=defs.get(id);
        if(!defs.has(id))defs.set(id,site);
        else if(prev&&(prev.file!==file||prev.line!==site.line||prev.col!==site.col))defs.set(id,null);
      }else uses.push({id,site});
    }
  }
  const entries=[];
  for(const {id,site} of uses){
    const target=defs.get(id);
    if(!target){ignored++;continue;}
    entries.push({...site,provider:'scip',target:target.file,dline:target.line,dcol:target.col});
  }
  check(entries.length||native,'no unambiguous internal reference/definition pairs.');
  return {entries,report:{id:'scip',status:'SCIP (external)',files:seen.size,emitted:entries.length,issues:0,
    state:'active',ignored,records,digest:digest(raw),source:key,proof:request.manifest?'supplied-manifest':'embedded-text'}};
}
// Only the pinned analyzer's freshly generated file in our private snapshot
// may use this route. User-supplied indexes always use load's manifest checks.
export async function generatedRust(root,files,file){
  const result=await load(root,files,{file},null,true);
  for(const e of result.entries)e.provider='rust';
  return {entries:result.entries,documents:result.report.files,issues:files.length-result.report.files};
}
export async function attachScip(db,root,files,request,verified,mode){
  const row=db.prepare("SELECT digest FROM analysis WHERE provider='scip'").get();
  if(request?.clear){verified.scip='cleared';return;}
  if(!request&&!row){
    if(meta(db,'scip')==='stale')verified.scip='stale';
    return;
  }
  const key=fingerprint(files);
  let data;
  if(request){
    check(mode!=='fast','use auto or full mode for semantic imports.');
    data=await load(root,files,request,key);
    const bytes=Buffer.from(JSON.stringify(data));
    check(bytes.length<=96*MiB,'decoded links exceed the size limit.');
    verified.cache.push({id:'scip',key,data:deflateRawSync(bytes,{level:1})});
  }else if(row.digest!==key){
    verified.scip='stale';
    return;
  }else{
    verified.cache.push({id:'scip',key});
    if(mode==='fast'){verified.scip='off';return;}
    const saved=db.prepare("SELECT data FROM analysis WHERE provider='scip'").get();
    data=JSON.parse(inflateRawSync(saved.data,{maxOutputLength:96*MiB}));
    data.report.reused=true;
  }
  verified.scip='active';
  verified.reports.push(data.report);
  verified.status=(verified.status==='not-applicable'?'':verified.status+' · ')+'SCIP (external)';
  for(const entry of data.entries)verified.entries.push(entry);
  verified.entries.sort((a,b)=>a.file<b.file?-1:a.file>b.file?1:a.line-b.line||a.col-b.col);
}
export function finishScip(db,verified,request){
  const report=verified.reports.find(p=>p.id==='scip');
  if(request?.file)check(report?.linked>0||report?.corroborated>0,'no observations match indexed declaration positions.');
  setMeta(db,'scip',verified.scip||'none');
}
