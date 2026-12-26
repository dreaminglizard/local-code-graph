import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { stage } from './stage.mjs';
import { matchingInputs,useSnapshot } from '../resident.mjs';
import { digest } from '../files.mjs';
import { compilerPipe } from './stdio.mjs';
import { pythonScope } from './python-scope.mjs';
const binary=fileURLToPath(import.meta.resolve('pyright/langserver.index.js'));
const base=path.dirname(binary);
const version=JSON.parse(fs.readFileSync(path.join(base,'package.json'),'utf8')).version;
const uri=file=>pathToFileURL(file).href;
const idKey=(file,line,col)=>file+'\0'+line+':'+col;
const cmp=(a,b)=>a.file.localeCompare(b.file)||a.line-b.line||a.col-b.col;
const adapter=fileURLToPath(new URL('pyright-worker.cjs',import.meta.url));
const library=fileURLToPath(new URL('python-stdlib.deflate',import.meta.url));

// A worker may die after producing some calls. Only commit observations
// from a complete block. Retry resource failures with smaller requests,
// never by narrowing the module tree, skipping files or guessing targets.
export async function boundedRequests(group,visit,profile,depth=0){
  try{return await visit(group);}
  catch(e){
    if(depth>=4||group.length<2||
      !/^Pyright (?:exited 134\b|.*\(heap limit\)|time limit\b|(?:std)?input closed\b|stdin closed\b)/i.test(e.message))throw e;
    const mid=Math.ceil(group.length/2);
    profile.retries=(profile.retries||0)+1;
    await boundedRequests(group.slice(0,mid),visit,profile,depth+1);
    await boundedRequests(group.slice(mid),visit,profile,depth+1);
  }
}
async function batchCalls(tmp,group,slot,modified,add,profile,reclaimAt=730){
  const holder=slot||{server:null};
  const run=async block=>{
    const staged=[];
    await programCalls(tmp,block,holder,modified,(...args)=>staged.push(args),profile,reclaimAt);
    for(const args of staged)add(...args);
    modified=[];
    if(holder.heap>=reclaimAt)holder.releaseTypes=true;
  };
  try{
    if(!group.length)await run([]);
    for(let i=0;i<group.length;i+=64)await boundedRequests(group.slice(i,i+64),run,profile);
  }finally{
    if(!slot)await holder.server?.dispose();
  }
}
async function programCalls(tmp,group,slot,modified,add,profile,reclaimAt){
  const encode=input=>JSON.stringify({code:tmp.code,...input});
  const send=async input=>{
    const response=JSON.parse(await child.request(typeof input==='string'?input:encode(input)));
    profile.resolve+=response.ms;
    profile.heapMiB=Math.max(profile.heapMiB,response.heap);
    profile.libraryReads=(profile.libraryReads||0)+response.libraryReads;
    if(slot)slot.heap=response.heap;
    return response.result;
  };
  const files=names=>Array.from(names,key=>[key,tmp.byPath.get(key).text]);
  const jobs=chunk=>chunk.map(j=>[j.file,j.line,j.col]);
  const accept=(chunk,rows)=>{
    for(const [idx,line,character,target,toLine,toCol] of rows){
      const dest=tmp.lookup(target);
      if(!dest||!chunk[idx])throw Error('Unexpected Pyright file');
      add(chunk[idx].file,{line,character},dest,{line:toLine,character:toCol});
    }
  };
  let child=slot?.server,keep=false;
  try{
    let offset=0;
    if(slot?.releaseTypes){
      slot.releaseTypes=false;
      if(child){
        // Consume the beginning of the next pending batch only after creating
        // a complete new Program. A hot edit must first refresh its input.
        if(group.length&&!modified.length){
          const first=group.slice(0,64);
          const rows=await send({releaseTypes:true,jobs:jobs(first)});
          profile.evictions=(profile.evictions||0)+1;
          profile.retainedHeap=Math.max(profile.retainedHeap||0,slot.heap);
          if(slot.heap<=320){
            accept(first,rows);
            offset=first.length;
          }
        }
        if(!offset){
          // Discard any tentative observations and process every requested
          // job in a fresh worker if the old heap could not be released.
          await child.dispose();
          child=slot.server=null;
        }
      }
    }
    if(!child){
      profile.starts=(profile.starts||0)+1;
      const readable=[base,tmp.work,adapter,library].flatMap(s=>process.platform==='win32'?[s,s[0].toLowerCase()+s.slice(1)]:[s]);
      child=compilerPipe(process.execPath,['--max-old-space-size=1536','--permission','--expose-gc',...readable.map(s=>'--allow-fs-read='+s),
        adapter,base],tmp,'Pyright',240000);
      const start=slot?.bootstrap??{};
      start.frame??=encode({files:files(tmp.byPath.keys())});
      if(await send(start.frame)!==true)throw Error('Invalid Pyright startup');
      modified=[];
    }
    if(offset<group.length){
      const chunk=group.slice(offset);
      accept(chunk,await send({files:offset?[]:files(modified),jobs:jobs(chunk),reclaimAt}));
    }
    if(slot&&!child.failed){slot.server=child;keep=true;}
  }finally{
    if(!keep){if(slot)slot.server=null;await child?.dispose();}
  }
}

// Every Pyright process has a private heap. Keep the larger batch size and
// concurrent analyses independent so a busy machine can use a small heap.
export function pythonBudget(free=os.freemem(),cores=os.availableParallelism()){
  const scale=free>=1450*1024*1024?2:1;
  return {bytes:2400000*scale,jobs:1800*scale,concurrency:cores>=4&&free>=4608*1024*1024?2:1};
}
export async function runGroups(groups,concurrency,visit){
  for(let i=0;i<groups.length;i+=concurrency){
    // A failed sibling must not remove the other instance's source tree.
    const outcomes=await Promise.allSettled(groups.slice(i,i+concurrency).map(g=>visit(g)));
    const issue=outcomes.find(v=>v.status==='rejected');
    if(issue)throw issue.reason;
  }
}

// Private JSON-RPC connection to the bundled, pinned Microsoft Pyright. No
// shell, npm, pip, workspace plugin, IDE process or repository configuration.
async function withServer(tmp,body){
  const readable=[base,tmp.work].flatMap(s=>process.platform==='win32'?[s,s[0].toLowerCase()+s.slice(1)]:[s]);
  const child=spawn(process.execPath,['--max-old-space-size=1792','--permission',...readable.map(s=>'--allow-fs-read='+s),
    '--allow-worker',binary,'--stdio'],{
      cwd:tmp.work,env:tmp.env,windowsHide:true,stdio:['pipe','pipe','pipe']});
  const close=once(child,'close');
  let seq=0,buffer=Buffer.alloc(0),failure,stderr='';
  const pending=new Map();
  const rejectAll=err=>{
    failure=err;
    for(const p of pending.values())p.reject(err);
    pending.clear();
  };
  const stop=setTimeout(()=>{rejectAll(Error('Pyright time limit'));child.kill();},240000);
  const write=m=>{
    if(failure || child.stdin.destroyed)return;
    const b=Buffer.from(JSON.stringify({jsonrpc:'2.0',...m}));
    child.stdin.write('Content-Length: '+b.length+'\r\n\r\n');child.stdin.write(b);
  };
  const notify=(method,params)=>write({method,params});
  const request=(method,params)=>new Promise((resolve,reject)=>{
    if(failure)return reject(failure);
    const id=++seq;pending.set(id,{resolve,reject});write({id,method,params});
  });
  const onMessage=message=>{
    if(message.method){
      if(message.id!==undefined)write({id:message.id,result:message.method==='workspace/configuration'?message.params.items.map(()=>null):null});
    }else{
      const p=pending.get(message.id);if(!p)return;
      pending.delete(message.id);
      if(message.error)p.reject(Error('Pyright RPC '+message.error.code));else p.resolve(message.result);
    }
  };
  child.stdout.on('data',chunk=>{
    try{
      buffer=Buffer.concat([buffer,chunk]);
      if(buffer.length>32*1024*1024)throw Error('Oversized Pyright frame');
      for(;;){
        const i=buffer.indexOf('\r\n\r\n');if(i<0)break;
        const len=Number(buffer.subarray(0,i).toString().match(/Content-Length:\s*(\d+)/i)?.[1]);
        if(!Number.isSafeInteger(len)||len<2)throw Error('Invalid Pyright frame');
        if(buffer.length<i+4+len)break;
        const obj=JSON.parse(buffer.subarray(i+4,i+4+len));
        buffer=buffer.subarray(i+4+len);onMessage(obj);
      }
    }catch(e){rejectAll(e);child.kill();}
  });
  child.stderr.on('data',b=>{if(stderr.length<8192)stderr+=b.toString();});
  child.stdin.on('error',()=>rejectAll(Error('Pyright stdin closed')));
  child.on('error',()=>rejectAll(Error('Pyright failed to start')));
  child.on('close',code=>rejectAll(Error('Pyright exited '+code+(/heap limit|out of memory/i.test(stderr)?
    ' (heap limit)':/\bERR_ACCESS_DENIED\b/.test(stderr)?' (access denied)':''))));
  try {
    const url=uri(tmp.folder);
    const handshake=await request('initialize',{processId:null,rootUri:url,workspaceFolders:[{uri:url,name:'source'}],
      capabilities:{workspace:{configuration:false},textDocument:{callHierarchy:{dynamicRegistration:false}}}});
    if(!handshake?.capabilities?.callHierarchyProvider)throw Error('Missing Pyright call hierarchy');
    notify('initialized',{});
    notify('workspace/didChangeConfiguration',{settings:{python:{analysis:{
      autoSearchPaths:false,extraPaths:[tmp.code,path.join(tmp.code,'src')],diagnosticMode:'openFilesOnly',
      typeCheckingMode:'basic',autoImportCompletions:false,useLibraryCodeForTypes:false,logLevel:'Error',
    }}}});
    const result=await body(request,notify);
    await request('shutdown',null);
    notify('exit');child.stdin.end();
    return result;
  } finally {
    clearTimeout(stop);
    const t=setTimeout(()=>child.kill(),2000);
    try {await close;} finally {clearTimeout(t);}
  }
}
function sourceItems(db,files,changed) {
  const jobs=[],sites=new Map();
  const defs=db.prepare("SELECT id,name,line,col,kind FROM symbols WHERE path=? AND kind IN ('method','function','test') ORDER BY line,col");
  const refs=db.prepare("SELECT r.src,r.line,r.col,r.name FROM refs r JOIN symbols s ON s.id=r.src WHERE s.path=? AND r.kind='call' AND r.origin='syntax'");
  for(const f of files){
    const parsed=changed.get(f.path)?.parsed;
    const locs=parsed?parsed.refs.filter(x=>x.kind==='call'):refs.all(f.path);
    if(!locs.length)continue;
    for(const x of locs)sites.set(idKey(f.path,x.line,x.col),x.name);
    const owners=new Set(locs.map(x=>x.src));
    for(const [i,s] of (parsed?.symbols||defs.all(f.path)).entries())
      if(owners.has(parsed?i:s.id)&&['method','function','test'].includes(s.kind))
        jobs.push({file:f.path,name:s.name,line:s.line,col:s.col});
  }
  return {jobs,sites};
}
// Every query sees the entire fresh tree. Rerun changed files and all former
// callers and importers transitively, including aliases, stubs, re-exports and
// from-package imports. Unrelated packages can each have a "support.py".
// If import coverage or the package boundary is uncertain, redo the analysis.
export function affected(db,files,prior,tmp,trace,closure={}){
  if(!prior || prior.issues || prior.status!=='Pyright '+version || prior.ambiguous&&!prior.ambiguousFiles)return null;
  const known=new Map(db.prepare("SELECT path,hash,diagnostic FROM files WHERE lang='python'").all().map(f=>[f.path,f]));
  if(known.size!==files.length||files.some(f=>!known.has(f.path)||known.get(f.path).diagnostic))return null;
  const queue=files.filter(f=>known.get(f.path).hash!==f.hash).map(f=>f.path);
  if(!queue.length||queue.length>64)return null;
  const dirty=new Set(queue),inverse=new Map(),modules=new Map(),lines=new Map();
  const imports=new Map();
  Object.assign(closure,{known,initial:new Set(queue),inverse,imports});
  const add=(map,k,p)=>{if(!map.has(k))map.set(k,new Set());map.get(k).add(p);};
  for(const x of prior.entries)add(inverse,x.target,x.file);
  const pkg=tmp.folder===tmp.code?'':path.basename(tmp.code);
  const norm=name=>name.normalize('NFKC').toLowerCase();
  const byStem=new Map();
  for(const {path:file} of files){
    add(byStem,norm(path.posix.parse(file).name),file);
    const key=norm(file).replace(/\.pyi?$/,'').replace(/(^|\/)__init__$/,'');
    add(modules,key,file);
    if(key.startsWith('src/'))add(modules,key.slice(4),file);
    if(pkg)add(modules,norm(pkg)+(key?'/'+key:''),file);
  }
  const edge=(spec,file)=>{
    for(const p of modules.get(norm(spec))||[])add(inverse,p,file);
  };
  for(const {path:file,spec,name,target,line,alias} of db.prepare(
    "SELECT i.* FROM imports i JOIN files f ON f.path=i.path WHERE f.lang='python'").iterate()){
    if(target){
      if(!imports.has(file))imports.set(file,new Map());
      const observed=imports.get(file);
      if(!observed.has(target))observed.set(target,[]);
      observed.get(target).push({spec,name,alias,line});
    }
    add(lines,file,line);
    if(target)add(inverse,target,file);
    const clean=spec.replace(/\s/g,'');
    const dots=clean.match(/^\.+/)?.[0].length||0;
    const relative=file.split('/').slice(0,-Math.max(1,dots));
    if(dots>file.split('/').length)return null;
    const stem=clean.slice(dots).replaceAll('.','/');
    const local=[...relative,stem].filter(Boolean).join('/');
    for(const candidate of dots?[local]:[stem,local]){
      edge(candidate,file);
      if(name!=='*')edge([candidate,name].filter(Boolean).join('/'),file);
    }
  }
  for(const {text,rel} of tmp.byPath.values()){
    if(dirty.has(rel))continue;
    const seen=lines.get(rel);
    let uncertain=false;
    for(const [n,row] of text.split('\n').entries()){
      if(!/(?:^|[:;])\s*(?:from|import)\b/.test(row))continue;
      // Python's future statements switch language features. The grammar
      // intentionally represents them separately from module imports.
      if(/^\s*from\s+__future__\s+import\s+[\w,\s]+(?:#.*)?$/.test(row))continue;
      if(!seen?.has(n+1)||row.includes('\\')||row.length>460||!(/^[\x00-\x7f]*$/.test(row))){
        uncertain=true;break;
      }
    }
    if(uncertain){
      // Keywords inside comments, continuation lines and syntax the parser
      // could not represent are conservatively checked against every stem.
      for(const token of text.normalize('NFKC').matchAll(/[\p{ID_Start}_]\p{ID_Continue}*/gu)){
        const owners=byStem.get(norm(token[0]));
        if(owners)for(const p of owners)add(inverse,p,rel);
      }
    }
  }
  for(let i=0;i<queue.length;i++){
    const file=queue[i],{name,ext}=path.posix.parse(file);
    if(ext!=='.py'||!/^[A-Za-z_]\w*$/.test(name)||/^(?:__.*__|builtins|typing|typing_extensions|site|sys|os)$/.test(name))return null;
    for(const source of inverse.get(file)||[]){
      if(!dirty.has(source)){trace?.(file,source);dirty.add(source);queue.push(source);}
    }
    if(queue.length>=files.length*.8)return null;
  }
  return dirty;
}
function collectBinding(sites,bound){
  return (file,source,target,pos)=>{
    if(!source||!target||!pos)return;
    const line=source.line+1,col=source.character+1;
    const key=idKey(file,line,col);
    const name=sites.get(key);
    if(!name)return;
    const value={file,line,col,name,target:target.rel,dline:pos.line+1,dcol:pos.character+1,provider:'pyright',role:'call'};
    const old=bound.get(key);
    // Multiple possible dispatch targets never become a strict, unique link.
    if(old===undefined)bound.set(key,value);
    else if(old && (old.target!==value.target||old.dline!==value.dline||old.dcol!==value.dcol))bound.set(key,null);
  };
}
// Bound the lifetime of each compiler heap. On busy machines prefer a
// single worker. Always keep the complete project available to each one.
export function streamBudget(files,free=os.freemem(),cores=os.availableParallelism()){
  const mib=free/1048576;
  const size=files.reduce((n,f)=>n+f.bytes,0);
  const large=files.length>=640||size>=8*1024*1024;
  if(size>=10*1024*1024){
    const slots=Math.min(cores>=12?3:cores>=6?2:1,mib>=8200?3:mib>=4096?2:1);
    return {slots,bytes:2600000,jobs:1370,heap:mib<2048?425:590};
  }
  if(large&&mib<1024)return {slots:1,bytes:3300000,jobs:1550,heap:530};
  if(!large||mib<1536||cores<6||(mib<2304&&cores<8))return {slots:1,bytes:6100000,jobs:2950,heap:890};
  // Extra compiler processes use shorter batches on machines that have CPU
  // capacity but limited free RAM. Keep space for the parser and SQLite.
  if(cores>=16&&mib>=4096&&mib<9000){
    return mib<4608?{slots:4,bytes:2800000,jobs:1100,heap:470}:{slots:4,bytes:4400000,jobs:1800,heap:690};
  }
  if(cores>=12&&mib>=2048&&mib<6200){
    if(mib<2304)return {slots:3,bytes:2500000,jobs:1230,heap:420};
    if(mib<2688)return {slots:3,bytes:2870000,jobs:1320,heap:470};
    return mib<4096?{slots:3,bytes:3200000,jobs:1260,heap:510}:{slots:3,bytes:4400000,jobs:1800,heap:690};
  }
  if(mib<1840)return {slots:2,bytes:3700000,jobs:1650,heap:630};
  if(mib<4000)return {slots:2,bytes:4800000,jobs:2100,heap:755};
  const slots=Math.min(Math.floor(cores/3),mib>=9000?4:mib>=6200?3:2);
  return {slots,bytes:8400000,jobs:4200,heap:915};
}
// Divide the work by source size, keeping neighboring modules on one
// Program. Each process receives one early block so that it can start as
// soon as its parser results arrive. A free worker takes a trailing block
// from a busy one. Blocks are handed out synchronously and never overlap.
export function pythonQueue(files,slots){
  if(!Number.isInteger(slots)||slots<1||slots>4)throw Error('Invalid Pyright worker count');
  const queues=Array.from({length:slots},()=>[]);
  let left=files.reduce((n,f)=>n+f.bytes+1,0);
  let lane=0,target=0,assigned=0;
  for(let i=0,index=0;i<files.length;index++){
    const start=i;
    let weight=0;
    do{weight+=files[i++].bytes+1;}
    while(i<files.length&&i-start<12&&weight+files[i].bytes+1<=80*1024);
    const group=files.slice(start,i);
    if(index<slots){
      queues[index].push(group);
      left-=weight;
    }else{
      if(!target)target=left/slots;
      if(lane<slots-1&&assigned+weight/2>target*(lane+1))lane++;
      queues[lane].push(group);
      assigned+=weight;
    }
  }
  let count=0;
  return {
    next(i){
      let group=queues[i].shift();
      if(!group)group=queues.reduce((a,b)=>a.length>=b.length?a:b).pop();
      if(group)count+=group.length;
      return group;
    },
    get count(){return count;}
  };
}
// The syntax parser supplies function boundaries in input order while the
// private Pyright process resolves the previous batch. The whole module tree
// is visible from the first request. No repository file is opened by Pyright.
async function streamFirstBuild(slot,db,files,changed,feed,status,started){
  // Distribute successive *jobs* only. Every worker sees the same complete
  // virtual source tree, including dependencies parsed much later.
  const budget=streamBudget(files);
  const n=budget.slots;
  const queue=pythonQueue(files,n);
  if(n===1){
    const value=await streamPart(slot,db,()=>queue.next(0),changed,feed,status,started,budget);
    if(queue.count!==files.length)throw Error('Incomplete Pyright work queue');
    return value;
  }
  const workers=Array.from({length:n},(_,i)=>i?{tmp:slot.tmp,server:null}:slot);
  // All processes get the exact same verified files. Retain the encoded
  // initialization only for this build, never for a subsequent edit.
  const bootstrap={};
  for(const worker of workers)worker.bootstrap=bootstrap;
  const results=[];
  try{
    await runGroups([...workers.keys()],n,async i=>{
      results[i]=await streamPart(workers[i],db,()=>queue.next(i),changed,feed,status,started,budget);
    });
  }finally{
    for(const worker of workers)delete worker.bootstrap;
    await Promise.all(workers.slice(1).map(w=>w.server?.dispose()));
  }
  if(queue.count!==files.length)throw Error('Incomplete Pyright work queue');
  const entries=results.flatMap(r=>r.entries).sort(cmp);
  const ambiguousFiles=results.flatMap(r=>r.ambiguousFiles).sort();
  const queries=results.reduce((s,r)=>s+r.queries,0);
  const batches=results.reduce((s,r)=>s+r.batches,0);
  const peak=key=>Math.max(...results.map(r=>r.profile[key]));
  const profile={
    prepare:peak('prepare'),resolve:results.reduce((s,r)=>s+r.profile.resolve,0),
    requests:peak('requests'),waiting:peak('waiting'),heapMiB:peak('heapMiB'),
    libraryReads:results.reduce((s,r)=>s+r.profile.libraryReads,0),
    starts:results.reduce((s,r)=>s+(r.profile.starts||0),0),
    evictions:results.reduce((s,r)=>s+(r.profile.evictions||0),0),
    retries:results.reduce((s,r)=>s+(r.profile.retries||0),0),
    retainedHeap:Math.max(...results.map(r=>r.profile.retainedHeap||0)),
    lanes:results.map(r=>[r.queries,r.batches,r.profile.resolve,r.profile.heapMiB]),
    candidateJobs:queries,selected:queries
  };
  return {...results[0],entries,queries,batches,concurrent:n,profile,
    ambiguous:ambiguousFiles.length,ambiguousFiles};
}
async function streamPart(slot,db,take,changed,feed,status,started,budget){
  const bound=new Map(),sites=new Map();
  const add=collectBinding(sites,bound);
  const profile={prepare:Math.round(performance.now()-started),resolve:0,heapMiB:0,waiting:0};
  const queriesStart=performance.now();
  let queries=0,batches=1,bytes=0,n=0,queue=[];
  let chunk=take();
  // Start program initialization before waiting for the first syntax group.
  await batchCalls(slot.tmp,[],slot,[],add,profile);
  const flush=async()=>{
    if(!queue.length)return;
    if(!slot.server||slot.releaseTypes)batches++;
    await batchCalls(slot.tmp,queue,slot,[],add,profile,Math.min(730,budget.heap));
    queries+=queue.length;
    sites.clear();queue=[];
  };
  while(chunk){
    const start=performance.now();
    if(feed)await feed.wait(chunk);
    profile.waiting+=performance.now()-start;
    const next=sourceItems(db,chunk,changed);
    for(const [pos,name] of next.sites)sites.set(pos,name);
    let last;
    for(const job of next.jobs){
      if(last!==job.file){bytes+=slot.tmp.byPath.get(job.file).text.length;last=job.file;}
      queue.push(job);
      n++;
    }
    if(queue.length>=128)await flush();
    chunk=take();
    if((bytes>=budget.bytes||n>=budget.jobs||slot.heap>=budget.heap)&&chunk){
      await flush();
      slot.releaseTypes=!!slot.server;
      slot.heap=0;
      bytes=0;n=0;
    }
  }
  await flush();
  slot.releaseTypes=slot.heap>=Math.min(730,budget.heap);
  profile.requests=Math.round(performance.now()-queriesStart);
  profile.waiting=Math.round(profile.waiting);
  profile.candidateJobs=profile.selected=queries;
  const entries=[...bound.values()].filter(Boolean).sort(cmp);
  const ambiguousFiles=[...bound].filter(([,v])=>!v).map(([key])=>key.split('\0')[0]).sort();
  return {status,entries,issues:0,queries,batches,hot:false,session:false,method:'program',profile,
    concurrent:Math.min(batches,1),ambiguous:ambiguousFiles.length,ambiguousFiles,reusedFiles:0};
}
export async function pythonBindings(root,files,changed,db,prior=null,{retain=false,reset=false,direct=retain,feed}={}) {
  const pkg=files.some(f=>f.path==='__init__.py') && /^[a-zA-Z_]\w*$/.test(path.basename(root))?path.basename(root):null;
  const status='Pyright '+version;
  const started=performance.now();
  const key=digest(JSON.stringify([pkg,version,direct,files.map(f=>f.path)]));
  let inputs=changed;
  const transfer=slot=>{
    if(direct)inputs=matchingInputs(files,changed,p=>slot.tmp.byPath.get(p));
  };
  const create=()=>{
    const tmp=stage(root,files,inputs,{package:pkg,reusable:retain,virtual:direct});
    return {tmp,server:null,get failed(){return this.server?.failed;},
      async dispose(){try{await this.server?.dispose();}finally{tmp.cleanup();}},
      abort(){this.server?.abort();tmp.cleanup();}};
  };
  const run=async(slot,hot)=>{
    const {tmp}=slot;
    if(feed)return streamFirstBuild(slot,db,files,changed,feed,status,started);
    const revision=hot?new Map(files.filter(f=>f.hash!==tmp.byPath.get(f.path)?.hash)
      .map(f=>[f.path,{hash:tmp.byPath.get(f.path).hash,text:tmp.byPath.get(f.path).text}])):null;
    const modified=hot?tmp.refresh(files,changed):[];
    const ready=performance.now();
    const closure={};
    const dirty=affected(db,files,prior,tmp,undefined,closure);
    // A changed source inventory invalidates the import resolver. Give
    // fresh Programs every file, and re-query every caller, including the
    // ones in untouched files whose syntax is in the committed graph.
    if(!dirty&&!hot&&direct&&files.length>=96){
      return streamFirstBuild(slot,db,files,changed,null,status,started);
    }
    const selection=dirty&&revision&&await pythonScope(tmp,prior,revision,closure);
    const accepts=(file,line)=>selection?selection.accepts(file,line):!dirty||dirty.has(file);
    // Unchanged origins keep their complete observations from the committed
    // revision. Their syntax call lists are not needed to plan this request.
    const pending=sourceItems(db,dirty?files.filter(f=>dirty.has(f.path)):files,changed);
    const {sites}=pending;
    const jobs=selection?pending.jobs.filter(j=>accepts(j.file,j.line)):pending.jobs;
    const planned=performance.now();
    const profile={prepare:Math.round(ready-started),plan:Math.round(planned-ready),resolve:0,heapMiB:0,
      candidateJobs:pending.jobs.length,selected:jobs.length};
    const failed=new Set(),bound=new Map();
    let responses=0,batches=0;
    // Each worker sees the same complete module tree. Limit the lifetime of
    // Pyright's type caches on large projects without partitioning imports.
    const groups=[];
    const budget=pythonBudget();
    if(files.length>=640||files.reduce((s,f)=>s+f.bytes,0)>=8*1024*1024){
      budget.bytes=2400000;
      budget.jobs=1450;
      budget.concurrency=os.freemem()>=6200*1024*1024?budget.concurrency:1;
    }
    let part=[],bytes=0;
    for(const job of jobs){
      if(part.at(-1)?.file!==job.file){
        if(bytes>=budget.bytes || part.length>=budget.jobs){groups.push(part);part=[];bytes=0;}
        bytes+=tmp.byPath.get(job.file).text.length;
      }
      part.push(job);
    }
    if(part.length)groups.push(part);
    if(slot.server&&(!dirty||groups.length!==1)){
      await slot.server.dispose();slot.server=null;
    }
    const session=!!slot.server;
    const add=collectBinding(sites,bound);
    if(direct){
      await runGroups(groups,budget.concurrency,async group=>{
        batches++;
        await batchCalls(tmp,group,retain&&group===groups.at(-1)?slot:null,modified,add,profile);
        responses+=group.length;
      });
    }else await runGroups(groups,budget.concurrency,part=>boundedRequests(part,async group=>{
      const observed=[],issues=new Set();
      let completed=0;
      await withServer(tmp,async (request,notify)=>{
        batches++;
        const outgoing=async job=>{
          const f=tmp.byPath.get(job.file),start={line:job.line-1,character:job.col-1};
          const range={start,end:{line:start.line,character:start.character+job.name.length}};
          const item={name:job.name,kind:12,uri:uri(f.dest),range,selectionRange:range};
          let edges;
          try {
            edges=await request('callHierarchy/outgoingCalls',{item});
          }
          catch(e){if(!e.message.startsWith('Pyright RPC'))throw e;issues.add(job.file);return;}
          completed++;
          for(const edge of edges||[]){
            if(!edge.to.uri.startsWith('file:'))continue;
            const target=tmp.lookup(fileURLToPath(edge.to.uri));
            if(target)for(const r of edge.fromRanges)observed.push([job.file,r.start,target,edge.to.selectionRange.start]);
          }
        };
        // Keep a document open for the lifetime of this bounded server. Reopening
        // it at each block boundary invalidates Pyright's shared dependency cache.
        // Relying on disk discovery alone can omit valid calls.
        const opened=new Set();
        for(let i=0;i<group.length;i+=64){
          const block=group.slice(i,i+64);
          for(const job of block){
            if(opened.has(job.file))continue;
            opened.add(job.file);
            const file=tmp.byPath.get(job.file);
            notify('textDocument/didOpen',{textDocument:{uri:uri(file.dest),languageId:'python',version:1,text:file.text}});
          }
          await Promise.all(block.map(outgoing));
        }
      });
      for(const args of observed)add(...args);
      for(const file of issues)failed.add(file);
      responses+=completed;
    },profile));
    if(!responses&&jobs.length)throw Error('Pyright unable to resolve any requests');
    profile.requests=Math.round(performance.now()-planned);
    const entries=[...bound.values()].filter(Boolean);
    const ambiguousFiles=[...bound].filter(([,v])=>!v).map(([key])=>key.split('\0')[0]);
    if(dirty){
      for(const e of prior.entries)if(!accepts(e.file,e.line))entries.push(e);
      for(const f of prior.ambiguousFiles||[])if(!(selection?.all||dirty).has(f))ambiguousFiles.push(f);
    }
    return {status,entries:entries.sort(cmp),issues:failed.size,queries:jobs.length,batches,hot,session,method:direct?'program':'lsp',profile,
      concurrent:Math.min(groups.length,budget.concurrency),
      ambiguous:ambiguousFiles.length,ambiguousFiles:ambiguousFiles.sort(),reusedFiles:dirty?files.length-dirty.size:0};
  };
  try{return await useSnapshot('pyright',root,key,{retain,reset,transfer},create,run);}
  catch(e){
    if(feed||!direct||/Source changed|File changed/.test(e.message))throw e;
    const result=await pythonBindings(root,files,changed,db,prior,{retain:false,reset:true,direct:false});
    return {...result,fallback:'fresh Pyright LSP after '+e.message.slice(0,90)};
  }
}
