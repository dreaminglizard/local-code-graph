// Compiler observations are scoped to an exact source snapshot. A change to
// another language may reuse them. Literal-only edits still go through the
// compiler, including all affected overloading and dependency checks.
import { deflateRawSync, inflateRawSync } from 'node:zlib';
import { digest } from './files.mjs';
import { isJS,checkBindings } from './compiler.mjs';
import { jvmStatus,jvmBindings,kotlinToolKey,kotlinBindings } from './providers/jvm.mjs';
import { roslynBindings,roslynHome } from './providers/roslyn.mjs';
import { goBindings,goModule,goTool } from './providers/go.mjs';
import { rustBindings,rustTool } from './providers/rust.mjs';
import { meta,setMeta } from './store.mjs';

const MiB=1024*1024;
const language={javac:'java',pyright:'python',kotlin:'kotlin',roslyn:'c_sharp',gotypes:'go',rust:'rust'};
const suitable=(id,f)=>language[id]===f.lang&&(id!=='kotlin'||/\.kt$/i.test(f.path));
const limits=[
  ['pyright','Pyright',1800,18,3500,38],
  ['javac','javac',1000,12,5200,45],
  ['kotlin','Kotlin K2',240,5,700,12],
  ['roslyn','Roslyn',850,10,2200,22],
  ['gotypes','go/types',1700,12,3500,26],
  ['rust','rust-analyzer',750,7,1800,14],
];
export const nativeFile=f=>isJS(f)||limits.some(([id])=>suitable(id,f));
export function toolchain(root,files,mode){
  if(mode==='fast')return '';
  const cs=files.some(f=>f.lang==='c_sharp'),go=files.some(f=>f.lang==='go');
  const jvm=files.some(f=>f.lang==='java'||f.lang==='kotlin');
  const rust=files.some(f=>f.lang==='rust');
  if(!jvm&&!cs&&!go&&!rust)return '';
  let profile='none';
  if(files.some(f=>suitable('kotlin',f))){
    try {profile=kotlinToolKey(root);}
    catch {profile='invalid';} // jvmBindings will report the failing provider.
  }
  return digest(JSON.stringify([jvm&&jvmStatus(),profile,process.env.LCG_JAVA_HOME,process.env.JAVA_HOME,
    process.env.LCG_KOTLIN_LIB,process.env.GRADLE_USER_HOME,cs&&roslynHome(),
    go&&[goTool(),goModule(root),process.env.LCG_GO_ANALYZER_SHA256],rust&&rustTool()]));
}
const cacheCap=96*MiB;
const sorted=(a,b)=>a.file<b.file?-1:a.file>b.file?1:a.line-b.line||a.col-b.col;
function cached(item){
  return item?JSON.parse(inflateRawSync(item.data,{maxOutputLength:cacheCap}).toString('utf8')):null;
}
function stageFacts(cache,id,key,data){
  const serialized=JSON.stringify(data);
  if(Buffer.byteLength(serialized)<=cacheCap)
    cache.push({id,key,data:deflateRawSync(serialized,{level:1})});
}

export async function analyze(db,root,files,changed,config,mode,{force=false,tools='',prechecked,afterTypescript}={}){
  const started=performance.now();
  const reports=[],cache=[],statuses=[];
  const typescripts=files.filter(isJS);
  const tsKey=typescripts.length?digest(JSON.stringify(['5.9.3',config.key,mode,typescripts.map(f=>[f.path,f.hash])])):null;
  const same=!force&&mode==='auto'&&tsKey&&cached(db.prepare("SELECT data FROM analysis WHERE provider='compiler' AND digest=?").get(tsKey));
  const result=same?{status:same.status,syntax:new Map(same.syntax),entries:same.entries,reusedFiles:typescripts.length}:
    await checkBindings(root,files,changed,config,mode,{force,
      prior:()=>cached(db.prepare("SELECT data FROM analysis WHERE provider='compiler'").get())});
  if(typescripts.length){
    const active=result.status.startsWith('TypeScript');
    if(same)cache.push({id:'compiler',key:tsKey});
    else if(result.facts){
      stageFacts(cache,'compiler',tsKey,{...result.facts,status:result.status,syntax:[...result.syntax]});
      delete result.facts;
    }
    reports.push({id:'compiler',status:result.status,state:active?'active':mode==='fast'?'off':'limit',files:typescripts.length,
      ms:Math.round(performance.now()-started),hot:result.hot,reusedFiles:result.reusedFiles,reused:same?true:undefined,
      emitted:result.entries.length,issues:[...(result.syntax?.values()||[])].filter(Boolean).length});
    statuses.push(result.status);
  }
  if(afterTypescript)prechecked=await afterTypescript();
  for(const [id,title,autoN,autoBytes,fullN,fullBytes] of limits){
    const set=files.filter(f=>suitable(id,f));
    if(!set.length)continue;
    const bytes=set.reduce((n,f)=>n+f.bytes,0),full=mode==='full';
    const report={id,files:set.length,emitted:0,issues:0};
    reports.push(report);
    if(mode==='fast'||set.length>(full?fullN:autoN)||bytes>(full?fullBytes:autoBytes)*MiB){
      report.state=mode==='fast'?'off':'limit';
      report.status=mode==='fast'?'off (fast mode)':title+' syntax-only ('+(full?'hard':'automatic')+' size limit)';
      statuses.push(report.status);
      continue;
    }
    const key=digest(JSON.stringify([id,id==='pyright'?'1.1.414':tools,set.map(f=>[f.path,f.hash])]));
    const old=!force&&db.prepare('SELECT data FROM analysis WHERE provider=? AND digest=?').get(id,key);
    const start=performance.now()-(prechecked?.id===id?prechecked.ms:0);
    let data;
    try{
      if(old) {
        data=cached(old);
        cache.push({id,key});report.reused=true;
      } else {
        if(prechecked?.id===id&&!prechecked.error){
          data=prechecked.data;
        }else if(id==='pyright'){
          // Never reuse a partial or differently scoped analysis. Forced and
          // full runs also provide a clean independent verification path.
          const previous=!force&&!full&&db.prepare('SELECT digest,data FROM analysis WHERE provider=?').get(id);
          const baseline=cached(previous);
          data=await (await import('./providers/python.mjs')).pythonBindings(root,set,changed,db,baseline,{retain:!full,reset:force});
          if(prechecked?.id===id)data.fallback='fresh analysis after Python pipeline failed: '+prechecked.error.message.slice(0,80);
        }else if(id==='roslyn')data=roslynBindings(root,set,changed);
        else if(id==='gotypes')data=goBindings(root,set,changed);
        else if(id==='rust')data=await rustBindings(root,set,changed);
        else if(prechecked?.id===id)throw prechecked.error;
        else if(id==='kotlin'&&!full)data=await kotlinBindings(root,set,changed,{force,tools});
        else data=jvmBindings(root,set,changed,id);
        stageFacts(cache,id,key,data);
      }
    }catch(e){
      if(e.code==='ENOENT'||e.code==='ESTALE'||/Source changed|File changed/.test(e.message))throw e;
      report.state='failed';
      report.status=title+' unavailable ('+e.message.replace(/[\r\n]/g,' ').slice(0,144)+')';
      // An infrastructure failure must not overwrite the last checked graph
      // with unchecked syntax guesses. Normal compiler diagnostics are data,
      // not exceptions. They still commit with their exact source locations.
      const previous=JSON.parse(meta(db,'providers')||'[]');
      if(previous.some(p=>p.id===id&&(p.state==='active'||p.state==='partial')))
        throw Error(report.status+'. Synchronization stopped. The last checked revision is unchanged.',{cause:e});
      report.ms=Math.round(performance.now()-start);
      statuses.push(report.status);
      continue;
    }
    const {entries,ambiguousFiles,...info}=data;
    Object.assign(report,info,{emitted:entries.length,state:info.issues?'partial':'active',ms:Math.round(performance.now()-start)});
    if(report.reused){
      report.hot=false;report.session=false;report.reusedFiles=set.length;
      if(id==='pyright'){report.queries=0;report.batches=0;report.concurrent=0;}
      delete report.profile;
    }
    for(const entry of entries)result.entries.push(entry);
    statuses.push(info.status+' ('+set.length+' files'+(info.issues?', '+info.issues+' with issues':'')+')');
  }
  result.status=[...new Set(statuses)].join(' · ')||(mode==='fast'?'off (fast mode)':'not-applicable');
  result.entries.sort(sorted);
  const gaps=reports.filter(p=>p.state!=='active'||p.issues>0).map(p=>({
    id:p.id,state:p.state==='active'?'partial':p.state,status:p.status,files:p.files,issues:p.issues||0
  }));
  const syntaxOnly=new Map();
  for(const f of files)if(!nativeFile(f)){
    const id=f.lang==='kotlin'?'kts':f.lang;
    syntaxOnly.set(id,(syntaxOnly.get(id)||0)+1);
  }
  for(const [id,n] of syntaxOnly)gaps.push({id,state:'unsupported',status:'syntax-only',files:n});
  return {...result,reports,cache,gaps};
}
export function persistAnalysis(db,verified){
  const keep=new Set(verified.cache.map(item=>item.id));
  for(const {provider} of db.prepare('SELECT provider FROM analysis').all()){
    if(!keep.has(provider))db.prepare('DELETE FROM analysis WHERE provider=?').run(provider);
  }
  for(const item of verified.cache)if(item.data)
    db.prepare('INSERT OR REPLACE INTO analysis(provider,digest,data) VALUES(?,?,?)').run(item.id,item.key,item.data);
  const links=db.prepare('SELECT count(*) AS n,count(*) FILTER (WHERE kind=\'call\') AS calls FROM refs WHERE confidence=? AND dst IS NOT NULL');
  for(const report of verified.reports){
    const {n,calls}=links.get(report.id);
    report.linked=n;report.calls=calls;
  }
  setMeta(db,'providers',JSON.stringify(verified.reports));
  setMeta(db,'analysisGaps',JSON.stringify(verified.gaps||[]));
  setMeta(db,'possibleCalls',db.prepare('SELECT count(*) n FROM possible_calls').get().n);
  setMeta(db,'possibleReferences',db.prepare('SELECT count(*) n FROM possible_refs').get().n);
  setMeta(db,'bindingConflicts',verified.conflicts);
}
