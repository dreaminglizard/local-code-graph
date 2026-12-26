import { performance } from 'node:perf_hooks';
import os from 'node:os';
import { safeRead, digest } from './files.mjs';
import { scanMembers,packages } from './workspace.mjs';
import { stats, meta, setMeta, register, prepareWriter, transaction, reserveBuilder } from './store.mjs';
import { isJS, tsConfiguration } from './compiler.mjs';
import { analyze, nativeFile, persistAnalysis, toolchain } from './semantics.mjs';
import { relink } from './link.mjs';
import { prepareLinks } from './link-delta.mjs';
import { refreshLexicon,lexiconDelta } from './lexicon.mjs';
import { parseQueue,checkedInputs } from './parallel.mjs';
import { attachScip,finishScip } from './scip.mjs';
import { resident } from './resident.mjs';
import { kotlinBindings } from './providers/jvm.mjs';

const engineVersion='1.4.7-1';
const round=ms=>Math.round(ms*10)/10;
class Retry extends Error {}
function parseFeed(files){
  const ready=new Map(files.map(f=>[f.path,Promise.withResolvers()]));
  return {
    ready:f=>ready.get(f.path)?.resolve(true),
    cancel:()=>{for(const r of ready.values())r.resolve(false);},
    async wait(chunk){
      const ok=await Promise.all(chunk.map(f=>ready.get(f.path).promise));
      if(ok.includes(false))throw Error('Parsing stopped before compiler input was complete.');
    }
  };
}
async function readBeforeParse(root,files,inputs,workers){
  try{
    return await checkedInputs(root,files,inputs,workers);
  }catch(e){
    if(e.message!=='binary or UTF-16'&&e.code!=='ERR_ENCODING_INVALID_ENCODED_DATA')throw e;
    inputs.clear();
  }
}
export async function synchronize(db,root,options={},read) {
  let waited=0;
  for(let tries=0;;tries++) {
    let release;
    try {
      const result=await build(db,root,options,async ()=>{
        const start=performance.now();
        release=await reserveBuilder(db);
        waited+=performance.now()-start;
      });
      if(waited>=20)result.writerWaitMs=round(waited);
      if(!read)return result;
      // Pin the requested revision in WAL before releasing the build lease.
      // A cached reader may have raced with a commit from another process.
      return transaction(db,()=>{
        if((meta(db,'revision')||'0')!==result.revision)throw new Retry('Graph advanced before read.');
        return {sync:result,data:read()};
      },'DEFERRED');
    }
    catch(e) {
      if(tries>=2 || (!(e instanceof Retry) && !['ENOENT','ESTALE'].includes(e.code) &&
        !String(e.message).includes('File changed during indexing'))) throw e;
      release?.();release=null;
      await new Promise(resolve=>setTimeout(resolve,25*(tries+1)));
    }finally{release?.();}
  }
}
async function build(db,root,options,claim) {
  const begin=performance.now();
  const version=meta(db,'revision') || '0';
  const force=options.rebuild || !!options.shards || meta(db,'engine')!==engineVersion;
  const mode=options.mode || 'auto';
  if(!['auto','fast','full'].includes(mode)) throw Error('Choose --mode auto, fast or full.');
  const old=new Map(db.prepare('SELECT f.path,f.stamp,f.hash,f.diagnostic,l.outline FROM files f LEFT JOIN layouts l USING(path)').all().map(f=>[f.path,f]));
  const snapshot=scanMembers(root,options.members);
  const shards=options.shards?await (await import('./shards.mjs')).loadShards(snapshot.files,options.shards,options.verify):null;
  const config=packages(root,options.members,snapshot.files,snapshot.files.some(isJS)&&!options.members?.length?tsConfiguration(root):{key:'none'});
  const scanned=performance.now();
  const changed=new Map(), touch=[],contentOnly=[],pending=[],previous=new Map();
  let added=0,updated=0;
  for(const f of snapshot.files) {
    const prev=old.get(f.path);
    f.hash=prev?.hash;
    old.delete(f.path);
    if(!force && !options.verify && prev?.stamp===f.stamp) continue;
    previous.set(f.path,prev);
    pending.push(f);
  }
  const verificationOnly=!force&&options.verify&&pending.every(f=>previous.get(f.path)?.stamp===f.stamp);
  const tools=toolchain(root,snapshot.files,mode);
  // Failed tools must recover even if no source changed. Concurrent readers
  // share one retry per minute. Explicit verification bypasses the cooldown.
  const retryFailed=!force&&mode!=='fast'&&JSON.parse(meta(db,'analysisGaps')||'[]').some(g=>g.state==='failed')&&
    (options.verify||Date.now()-Number(meta(db,'lastFailure')||0)>=60000);
  if(force||retryFailed||options.scip||pending.length||old.size||meta(db,'mode')!==mode||meta(db,'config')!==config.key||meta(db,'tools')!==tools){
    await claim();
    if((meta(db,'revision')||'0')!==version)throw new Retry('Another writer finished this snapshot.');
  }
  // A resident JVM does not need the tree-sitter outline. Send the same
  // hash-checked edit to both engines. The writer still awaits both results
  // and validates the whole snapshot before a single atomic publication.
  const early=new Map();
  let compiler,compilerStart,feed,preload;
  const beginCompiler=(id,start)=>{
    compilerStart=performance.now();
    compiler=start().then(data=>({id,data,ms:performance.now()-compilerStart}),
      error=>({id,error,ms:performance.now()-compilerStart}));
  };
  const cold=mode==='auto'&&force&&!shards&&pending.length===snapshot.files.length&&pending.length>0;
  const warmKotlin=mode==='auto'&&!force&&!old.size&&!options.verify&&pending.length&&pending.length<=64&&
    resident('kotlin',root)&&pending.every(f=>f.lang==='kotlin'&&/\.kt$/i.test(f.path)&&previous.get(f.path))&&
    snapshot.files.every(f=>f.lang!=='kotlin'||/\.kt$/i.test(f.path)&&!!f.hash)&&
    !db.prepare("SELECT 1 FROM files WHERE lang='kotlin' AND diagnostic LIKE 'Skipped binary%' LIMIT 1").get();
  if(warmKotlin||cold&&pending.every(f=>f.lang==='kotlin'&&/\.kt$/i.test(f.path))){
    const group=snapshot.files.filter(f=>f.lang==='kotlin');
    if(group.length<=240&&group.reduce((n,f)=>n+f.bytes,0)<=5*1024*1024)preload=await readBeforeParse(root,pending,early,options.workers);
    if(early.size&&(cold||pending.some(f=>early.get(f.path).hash!==f.hash))){
      for(const f of pending)f.hash=early.get(f.path).hash;
      beginCompiler('kotlin',()=>kotlinBindings(root,group,early,{force,tools}));
    }
  }else if(cold){
    // CSS, templates and other languages do not participate in Pyright's
    // source tree and must not disable the bounded Python pipeline.
    const group=pending.filter(f=>f.lang==='python');
    if(group.length>=96&&group.length<=1800&&group.reduce((n,f)=>n+f.bytes,0)<=18*1024*1024){
      const {pythonBindings}=await import('./providers/python.mjs');
      preload=await readBeforeParse(root,group,early,options.workers);
      if(early.size){
        for(const f of group)f.hash=early.get(f.path).hash;
        feed=parseFeed(group);
        beginCompiler('pyright',()=>pythonBindings(root,group,early,db,null,{retain:true,reset:true,feed}));
      }
    }
  }
  const consume=async(f,extract,read)=>{
    const prev=previous.get(f.path);
    let raw;
    try { raw=early.get(f.path)??await read(root,f); }
    catch(e) {
      if (shards || (e.message!=='binary or UTF-16' && e.code!=='ERR_ENCODING_INVALID_ENCODED_DATA')) throw e;
      f.hash=digest(safeRead(root,f.path));
      f.bad=true;
      changed.set(f.path,{f,parsed:{symbols:[],refs:[],imports:[],diagnostic:'Skipped binary or non UTF-8 source.'}});
      if(prev) updated++;else added++;
      return;
    }
    if(!force && prev?.hash===raw.hash) {
      if(prev.stamp!==f.stamp) touch.push(f);
      return;
    }
    f.hash=raw.hash;
    const parsed=shards?await shards.read(f,raw):await extract(f,raw.text);
    if(feed&&early.has(f.path)){
      early.get(f.path).parsed=parsed;
      feed.ready(f);
    }
    // Preserve node IDs and reverse edges when only comments or literal values changed.
    // Re-run JS/TS type checks even if syntax-level locations are unchanged.
    f.outline=digest(JSON.stringify(parsed));
    if(!force && prev?.outline===f.outline && !(isJS(f)&&parsed.diagnostic.includes('syntax recovery')))contentOnly.push(f);
    else changed.set(f.path,{f,parsed,text:nativeFile(f)&&mode!=='fast'?raw.text:undefined});
    if(prev) updated++;else added++;
  };
  let pool,prechecked,parsedAt,overlapTypescript=false;
  const joinCompiler=async()=>{
    if(compiler&&!prechecked)prechecked=await compiler;
    early.clear();
    return prechecked;
  };
  try{
    pool=await parseQueue(pending,verificationOnly||shards?1:options.workers,consume,!!feed);
    if(preload?.fallback)pool.fallback=preload.fallback;
    parsedAt=performance.now();
    if(feed&&os.freemem()>=384*1024**2){
      const js=pending.filter(isJS);
      overlapTypescript=js.length>0&&js.length<=16&&js.reduce((n,f)=>n+f.bytes,0)<=512*1024;
    }
  }finally{
    if(!parsedAt)feed?.cancel();
    if(!overlapTypescript)await joinCompiler();
  }
  const needsLinks=force || retryFailed || changed.size>0 || old.size>0 || meta(db,'mode')!==mode || meta(db,'config')!==config.key ||
    meta(db,'tools')!==tools || (mode!=='fast' && contentOnly.some(nativeFile)) || !!options.scip ||
    (contentOnly.length>0&&['active','off'].includes(meta(db,'scip')));
  const details={added,updated,removed:old.size,unchanged:snapshot.files.length-changed.size-contentOnly.length,contentOnly:contentOnly.length,skipped:snapshot.skipped,pool};
  if(shards)details.shards={count:shards.total,reused:shards.reused,bytes:shards.bytes,inventory:shards.key,reparsed:!!options.verify};
  if(!needsLinks && !touch.length && !contentOnly.length) {
    if((meta(db,'revision')||'0')!==version) throw new Retry('Another writer changed the graph.');
    return {...details,revision:version,ms:round(performance.now()-begin),cached:true};
  }
  let verified;
  if(needsLinks) {
    let sources;
    try{
      const invalid=new Set(db.prepare("SELECT path FROM files WHERE diagnostic LIKE 'Skipped binary%'").all()
        .map(r=>r.path).filter(p=>!changed.has(p)));
      sources=snapshot.files.filter(f=>!f.bad&&!invalid.has(f.path));
      verified=await analyze(db,root,sources,changed,config,mode,{force,tools,prechecked,
        afterTypescript:overlapTypescript?joinCompiler:undefined});
    }finally{
      // A TS failure must not leave a worker reading a closed database.
      if(overlapTypescript&&!prechecked)await joinCompiler();
    }
    await attachScip(db,root,sources,options.scip,verified,mode);
    for(const [name,{parsed}] of changed) if(parsed.diagnostic.includes('syntax recovery') && verified.syntax?.has(name)) {
      const n=verified.syntax.get(name);
      parsed.diagnostic+='; TypeScript syntax diagnostics: '+n;
    }
  }
  const checkedAt=performance.now();
  const stages={};
  if(preload){stages.readers=preload.readers;stages.preload=round((compilerStart||parsedAt)-scanned);}
  if(prechecked)stages.overlap=round(Math.min(parsedAt-compilerStart,prechecked.ms));
  if(overlapTypescript)stages.typescriptOverlap=round(Math.max(0,Math.min(
    prechecked.ms-stages.overlap,verified.reports.find(r=>r.id==='compiler')?.ms??0)));
  // A long compiler pass must not attach old facts to a newer checkout.
  if(needsLinks&&(compiler||checkedAt-begin>250)){
    const current=scanMembers(root,options.members).files;
    if(current.length!==snapshot.files.length||current.some((f,i)=>f.path!==snapshot.files[i].path||f.stamp!==snapshot.files[i].stamp))
      throw new Retry('Source changed during analysis. Retry after writes finish.');
    const active=packages(root,options.members,current,current.some(isJS)&&!options.members?.length?tsConfiguration(root):{key:'none'});
    if(config.key!==active.key||toolchain(root,current,mode)!==tools)throw new Retry('Analysis settings changed during indexing.');
  }
  transaction(db,()=>{
    if((meta(db,'revision')||'0')!==version) throw new Retry('Another writer changed the graph. Retry sync.');
    const scope=needsLinks?prepareLinks(db,changed,verified,
      !force&&!added&&!old.size&&!options.scip&&mode==='auto'&&meta(db,'mode')===mode&&
      meta(db,'config')===config.key&&meta(db,'tools')===tools,snapshot.files.length):null;
    const refresh=scope?.size?lexiconDelta(db,scope,changed):null;
    const writer=prepareWriter(db);
    for(const f of touch) writer.touch(f);
    for(const f of contentOnly) db.prepare('UPDATE files SET stamp=?,bytes=?,hash=? WHERE path=?').run(f.stamp,f.bytes,f.hash,f.path);
    for(const name of old.keys()) writer.remove(name);
    for(const f of snapshot.files)if(changed.has(f.path)){
      const {parsed,keep}=changed.get(f.path);
      if(keep){
        writer.replaceBody(f,parsed,keep);
        details.retained=(details.retained||0)+1;
      }else{
        if(previous.get(f.path))writer.remove(f.path);
        writer.add(f,parsed);
      }
      // Only the pending references are still needed by the linker.
      changed.delete(f.path);
    }
    if(needsLinks) {
      const symbolsAt=performance.now();
      details.relink={partial:scope!==null,files:scope?.size??snapshot.files.length};
      if(scope?.size===0)verified.conflicts=0;
      else relink(db,verified,config.byName,root,writer.pending,scope);
      const linksAt=performance.now();
      persistAnalysis(db,verified);
      setMeta(db,'lastFailure',verified.reports.some(r=>r.state==='failed')?Date.now():0);
      finishScip(db,verified,options.scip);
      if(refresh)refresh();
      else if(scope===null)refreshLexicon(db);
      Object.assign(stages,{symbols:round(symbolsAt-checkedAt),links:round(linksAt-symbolsAt),search:round(performance.now()-linksAt)});
      setMeta(db,'checker',verified.status);
      setMeta(db,'config',config.key);
      setMeta(db,'engine',engineVersion);
      setMeta(db,'tools',tools);
      setMeta(db,'mode',mode);
    }
    setMeta(db,'revision',Number(version)+1);
    setMeta(db,'updated',new Date().toISOString());
  });
  if(!options.members?.length) register(root,stats(db));
  return {...details,revision:String(Number(version)+1),ms:round(performance.now()-begin),cached:!needsLinks&&!contentOnly.length,
    stages,
    timing:{scan:round(scanned-begin),parse:round(parsedAt-scanned),check:round(checkedAt-parsedAt),commit:round(performance.now()-checkedAt)}};
}
