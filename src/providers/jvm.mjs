import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { inflateSync } from 'node:zlib';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { digest, projectKey } from '../files.mjs';
import { stage, position } from './stage.mjs';
import { compilerPipe } from './stdio.mjs';
import { useSnapshot } from '../resident.mjs';

const windows=process.platform==='win32',suffix=windows?'.exe':'';
const android=process.env.LOCALAPPDATA&&path.join(process.env.LOCALAPPDATA,'Android');
const base=fileURLToPath(new URL('.',import.meta.url));
const serialization=['org.jetbrains.kotlin','kotlin-serialization-compiler-plugin-embeddable','2.3.20',
  '178edb62cda3e255fc80e270656f2848b6e0752f7b4b4c27e4a88cc537bea674'];
const compose=['org.jetbrains.kotlin','kotlin-compose-compiler-plugin-embeddable','2.3.20',
  'e1024c542f1d021e170cd040e4e1730f2fd76ce8ed76fc9e3496988ca643a2e0'];
const vendor=[
  ['org.jetbrains.kotlin','kotlin-stdlib','2.3.20','0ae12504a5040ebaf37703908483420d1a5624dd1d93f357665f8c77c848a01e'],
  ['org.jetbrains','annotations','23.0.0','7b0f19724082cbfcbc66e5abea2b9bc92cf08a1ea11e191933ed43801eb3cd05'],
  ['org.jetbrains.kotlin','kotlin-compiler-embeddable','2.3.20','976f989d0b5f5d80e8e8a8ad4b73da0bfc27fdd965b9fa38362b2be79ecc1337'],
  ['org.jetbrains.kotlin','kotlin-reflect','2.2.10','c48db4f8cd1bfd67f72d59255065fb41bfda43ca2942dac4d9deb897aa126ba4'],
  ['org.jetbrains.kotlin','kotlin-script-runtime','2.3.20','6fcdb7da6e65cf8cc43e5aabab94bdcc48825e7933686f8a1bf694eb88f8e00e'],
  ['org.jetbrains.kotlinx','kotlinx-coroutines-core-jvm','1.10.2','5ca175b38df331fd64155b35cd8cae1251fa9ee369709b36d42e0a288ccce3fd'],
  ['org.jetbrains.intellij.deps','trove4j','1.0.20200330','c5fd725bffab51846bf3c77db1383c60aaaebfe1b7fe2f00d23fe1b7df0a439d']
];
function sub(d) {
  if(!d || !fs.existsSync(d))return [];
  return fs.readdirSync(d,{withFileTypes:true}).filter(t=>t.isDirectory()).map(t=>path.join(d,t.name)).sort().reverse();
}
function jdk() {
  const found=[process.env.LCG_JAVA_HOME,process.env.JAVA_HOME,...(android?sub(path.join(android,'jdk17')):[]),
    ...(!windows?sub('/usr/lib/jvm'):[])];
  return found.find(d=>d && path.isAbsolute(d) && ['java','javac','jar'].every(n=>fs.existsSync(path.join(d,'bin',n+suffix))));
}
// Keep the exact compiler and optional plugins outside Gradle's evictable cache.
// An explicit override is authoritative. Never run or silently replace a bad JAR.
export function kotlinStore(){
  const local=windows?path.join(process.env.LOCALAPPDATA||os.homedir(),'LocalCodeGraph'):
    path.join(process.env.XDG_DATA_HOME||path.join(os.homedir(),'.local','share'),'local-code-graph');
  return path.join(local,'toolchains','kotlin-2.3.20');
}
export function kotlinInputs(){
  return [...vendor,serialization,compose].map(([group,name,version,sha])=>({
    group,name,version,sha,filename:name+'-'+version+'.jar',optional:name===serialization[1]||name===compose[1]
  }));
}
function jars(list=vendor){
  const repo=path.join(process.env.GRADLE_USER_HOME||path.join(os.homedir(),'.gradle'),'caches/modules-2/files-2.1');
  const direct=process.env.LCG_KOTLIN_LIB;
  return list.map(([group,name,version,sha])=>{
    const filename=name+'-'+version+'.jar';
    let file;
    if(direct){
      if(path.isAbsolute(direct)&&fs.existsSync(path.join(direct,filename)))file=path.join(direct,filename);
    }else{
      const stable=path.join(kotlinStore(),filename);
      file=fs.existsSync(stable)?stable:sub(path.join(repo,group,name,version))
        .map(folder=>path.join(folder,filename)).find(f=>fs.existsSync(f));
    }
    return {file,sha,filename};
  });
}
export function kotlinBuildTools(){
  const home=jdk();
  if(!home)throw Error('JDK 17+ unavailable');
  const cp=jars().map(r=>{
    if(!r.file)throw Error('Missing '+r.filename+'. Run scripts/pin-kotlin.mjs with verified local JARs.');
    if(hashJar(r.file,checkFile(r.file,120*1024*1024))!==r.sha)throw Error('Kotlin dependency checksum mismatch');
    return r.file;
  });
  return {home,cp,suffix,base};
}
export function kotlinAdapterSources(){
  return ['LcgKotlin.java','LcgK2Session.java'].map(n=>path.join(base,n));
}
export function kotlinAdapterHash(){
  return digest(JSON.stringify(kotlinAdapterSources().map(p=>digest(fs.readFileSync(p,'utf8').replace(/\r\n/g,'\n')))));
}
export function jvmStatus(verify=false) {
  const home=jdk(),invalid=[],missing=[];
  const ready=r=>{
    if(!r.file){missing.push(r.filename);return false;}
    if(verify){
      try{
        if(hashJar(r.file,checkFile(r.file,120*1024*1024))===r.sha)return true;
      }catch{ /* A missing or unreadable dependency is never reported as verified. */ }
      invalid.push(r.filename);
      return false;
    }
    return true;
  };
  const compiler=jars().map(ready);
  return {jdk:!!home,kotlin:!!home&&compiler.every(Boolean),kotlinVersion:'2.3.20',
    serialization:ready(jars([serialization])[0]),compose:ready(jars([compose])[0]),
    ...(verify?{missing,invalid}:{})};
}
function checkFile(file,limit){
  if(!file || !path.isAbsolute(file) || /^[\\/]{2}/.test(file) || file.includes(path.delimiter) ||
     fs.realpathSync.native(file)!==path.resolve(file))throw Error('Invalid classpath path');
  const st=fs.lstatSync(file);
  if(!st.isFile()||st.isSymbolicLink()||st.size>limit)throw Error('Invalid classpath file');
  return st.size;
}
function trustedFile(file,limit){
  checkFile(file,limit);
  return fs.readFileSync(file);
}
// Verify the entire JAR on every compiler start. A bounded read window keeps
// the compiler distribution and the Android classpath out of the JS heap.
let windowBytes;
function hashJar(file,expectedSize){
  const fd=fs.openSync(file,'r');
  try{
    const hash=createHash('sha256');
    const buf=windowBytes??=Buffer.allocUnsafe(256*1024);
    const size=expectedSize??fs.fstatSync(fd).size;
    let offset=0;
    while(offset<size){
      const n=fs.readSync(fd,buf,0,Math.min(size-offset,buf.length),null);
      if(!n)throw Error('Truncated Kotlin JAR');
      hash.update(buf.subarray(0,n));
      offset+=n;
    }
    if(fs.readSync(fd,buf,0,1,null)||fs.fstatSync(fd).size!==size)throw Error('Kotlin JAR changed while hashing');
    return hash.digest('hex');
  }finally{fs.closeSync(fd);}
}
export function kotlinProfile(root){
  let file=process.env.LCG_KOTLIN_PROFILE,hash;
  if(!file){
    const local=windows?path.join(process.env.LOCALAPPDATA||os.homedir(),'LocalCodeGraph'):
      path.join(process.env.XDG_CACHE_HOME||path.join(os.homedir(),'.cache'),'local-code-graph');
    const settings=path.join(local,'profiles',projectKey(root)+'.json');
    if(!fs.existsSync(settings))return {key:'none',files:[]};
    const obj=JSON.parse(trustedFile(settings,8192));
    file=obj.kotlin;hash=obj.hash;
    if(!/^[0-9a-f]{64}$/.test(hash))throw Error('Invalid Kotlin profile');
  }
  const buf=trustedFile(file,128*1024);
  const key=digest(buf);
  if(hash&&key!==hash)throw Error('Kotlin profile changed');
  const profile=JSON.parse(buf);
  if(profile.schema!==1 || !Array.isArray(profile.entries) || profile.entries.length>180)throw Error('Invalid Kotlin classpath');
  const files=profile.entries.map(e=>{
    if(!/^[0-9a-f]{64}$/.test(e.hash))throw Error('Invalid classpath fingerprint');
    return {file:path.join(path.dirname(file),e.hash+'.jar'),hash:e.hash};
  });
  return {key,files};
}
function collect(stage,raw,kind) {
  const decode=s=>Buffer.from(s,'base64').toString('utf8');
  const paths=new Map();
  const source=encoded=>{
    if(!paths.has(encoded))paths.set(encoded,stage.lookup(decode(encoded)));
    return paths.get(encoded);
  };
  const items=[];
  for(const row of raw.split(/\r?\n/)){
    if(!row.startsWith('LCG\t'))continue;
    const [,role,src,lo,hi,dest,start,end,ref]=row.split('\t');
    if(!ref || !['call','reference'].includes(role))throw Error('Malformed compiler response');
    const s=source(src),t=source(dest);
    if(!s||!t)continue;
    const use=position(s,+lo),at=position(t,+start),stop=position(t,+end);
    if(!use || !at || !stop || +hi<=+lo || +hi>s.text.length || +end<=+start)continue;
    const name=s.text.slice(+lo,+hi);
    if(!name || name.length>512 || /\n/.test(name))continue;
    items.push({file:s.rel,...use,name,target:t.rel,dline:at.line,dcol:at.col,endLine:stop.line,endCol:stop.col,
      declaration:decode(ref),role,provider:kind});
  }
  return items;
}
const pluginImports=[[serialization,/\bimport kotlinx\.serialization\./],[compose,/\bimport androidx\.compose\./]];
const pluginUsage=tmp=>pluginImports.map(([,pattern])=>[...tmp.byPath.values()].some(r=>pattern.test(r.text))).join();
function kotlinClasspath(root,tmp,cp){
  const classpath=cp.slice(0,2);
  const profile=kotlinProfile(root);
  let size=0;
  for(const item of profile.files){
    const bytes=checkFile(item.file,100*1024*1024);
    size+=bytes;
    if(size>384*1024*1024 || hashJar(item.file,bytes)!==item.hash)throw Error('Kotlin classpath mismatch');
    classpath.push(item.file);
  }
  if(android && profile.files.length) {
    const platform=path.join(android,'Sdk/platforms/android-36/android.jar');
    if(fs.existsSync(platform))classpath.push(platform);
  }
  const extra=[];
  for(const [spec,imports] of pluginImports){
    if(!profile.files.length || ![...tmp.byPath.values()].some(x=>imports.test(x.text)))continue;
    const [jar]=jars([spec]);
    if(jar.file){
      if(hashJar(jar.file,checkFile(jar.file,120*1024*1024))!==jar.sha)throw Error('Kotlin extension checksum mismatch');
      extra.push('-Xplugin='+jar.file);
    }
  }
  return {classpath,extra,profile};
}
function kotlinResult(tmp,res,extra,profile){
  const display='Kotlin K2 2.3.20';
  const messages=[...res.stderr.matchAll(/^(.+?\.kt):(\d+):(\d+):\s+error:\s+([^\r\n]+)/gm)];
  const issues=new Set(messages.map(m=>m[1])).size,diagnostics=[];
  for(const [,file,line,col,msg] of messages){
    const row=tmp.lookup(path.resolve(tmp.work,file));
    if(row && diagnostics.length<80)
      diagnostics.push({file:row.rel,line:Number(line),col:Number(col),message:msg.replaceAll(tmp.work,'<snapshot>').slice(0,180)});
  }
  return {entries:collect(tmp,res.stdout,'kotlin'),status:display,libraries:profile.files.length,plugins:extra.length,
    issues:res.status?Math.max(1,issues):issues,errors:messages.length,diagnostics};
}
function toolStamp(paths){
  return digest(JSON.stringify(paths.map(file=>{
    const s=fs.lstatSync(file,{bigint:true});
    if(!s.isFile()||s.isSymbolicLink()||fs.realpathSync.native(file)!==path.resolve(file))throw Error('Invalid Kotlin tool file');
    return [file,s.ino,s.size,s.ctimeNs,s.mtimeNs].join(':');
  })));
}
export function kotlinToolKey(root){
  const profile=kotlinProfile(root);
  const artifacts=jars([...vendor,compose,serialization]).map(r=>r.file).filter(Boolean);
  const platform=android&&path.join(android,'Sdk/platforms/android-36/android.jar');
  if(platform&&profile.files.length&&fs.existsSync(platform))artifacts.push(platform);
  const home=jdk();
  if(home)artifacts.push(path.join(home,'bin','java'+suffix));
  return [profile.key,toolStamp([...artifacts,...profile.files.map(p=>p.file)])];
}
export function verifiedKotlinAdapter(){
  const plugin=path.join(base,'k2-session.jar');
  const manifest=JSON.parse(trustedFile(plugin+'.json',2048));
  if(manifest.compiler!=='2.3.20'||manifest.sources!==kotlinAdapterHash()||
     digest(trustedFile(plugin,512*1024))!==manifest.jar)throw Error('Kotlin adapter mismatch');
  return plugin;
}
// Optional HotSpot class data. The installation directory, JDK and all
// compiler JARs must match. A project or its index cannot select an archive.
export function kotlinArchiveSpec(binary,cp,plugin){
  const key=toolStamp([binary,...cp,plugin]);
  const parent=path.resolve(base,'../../compiler-cache');
  const dir=path.join(parent,'k2-'+key);
  return {parent,dir,key,manifest:path.join(dir,'index.json'),archive:path.join(dir,'classes.jsa')};
}
export function checkedArchive(spec){
  if(!fs.existsSync(spec.manifest))return 'absent';
  try{
    const row=JSON.parse(trustedFile(spec.manifest,2048));
    if(row.key!==spec.key||row.format!==1||!Number.isSafeInteger(row.bytes)||row.bytes<=0||
       row.bytes!==checkFile(spec.archive,256*1024*1024)||hashJar(spec.archive,row.bytes)!==row.sha256)
      return 'invalid';
    return 'verified';
  }catch{return 'invalid';}
}
export function kotlinVmFlags(free=os.freemem(),available=os.availableParallelism()){
  const cores=Math.max(1,Math.min(4,available));
  // An all-source rebuild temporarily holds both the accepted module and
  // its replacement. Leave room for this peak without committing it up front.
  const roomy=cores>=4&&free>=1792*1024*1024;
  return ['-XX:TieredStopAtLevel=1',cores>=4?'-XX:+UseParallelGC':'-XX:+UseSerialGC',
    '-XX:ActiveProcessorCount='+cores,...(roomy?
      ['-Xms160m','-Xmx800m','-XX:CICompilerCount=3','-XX:CompileThresholdScaling=0.4','-XX:ReservedCodeCacheSize=128m']:
      ['-Xmx560m'])];
}
function startKotlin(root,files,changed){
  const clock=performance.now();
  const {home,cp}=kotlinBuildTools();
  const tmp=stage(root,files,changed,{reusable:true});
  try{
    const plugin=verifiedKotlinAdapter();
    const {classpath,extra,profile}=kotlinClasspath(root,tmp,cp);
    const binary=path.join(home,'bin','java'+suffix);
    const inputs=[...new Set([...cp,...classpath,...extra.map(s=>s.slice('-Xplugin='.length)),plugin,binary])];
    const initial=toolStamp(inputs);
    const spec=kotlinArchiveSpec(binary,cp,plugin);
    const classArchive=checkedArchive(spec);
    const share=classArchive==='verified'?['-Xshare:auto','-XX:SharedArchiveFile='+spec.archive,'-Xlog:cds=error:stderr']:[];
    const flags=[...kotlinVmFlags(),...share,
      '-Dfile.encoding=UTF-8','-Duser.home='+tmp.work,'-Djava.io.tmpdir='+tmp.work];
    const pipe=compilerPipe(binary,[...flags,'-cp',[...cp,plugin].join(path.delimiter),'lcg.LcgK2Session',
      '-jvm-target','17','-no-stdlib','-no-reflect','-classpath',classpath.join(path.delimiter),...extra,
      '-Xplugin='+plugin,'-d',path.join(tmp.work,'output'),tmp.folder],tmp,'Kotlin K2',165000);
    return {tmp,pipe,profile,extra,initial,inputs,classArchive,heapLimit:flags.find(f=>f.startsWith('-Xmx')),
      plugins:pluginUsage(tmp),done:false,setup:Math.round(performance.now()-clock),
      baseline:new Map(files.map(f=>[f.path,f.hash])),
      get failed(){return this.done||pipe.failed;},
      async dispose(){try{await pipe.dispose();}finally{tmp.cleanup();}},
      abort(){pipe.abort();tmp.cleanup();}};
  }catch(e){tmp.cleanup();throw e;}
}
class NewModule extends Error {}
function readKotlinFrame(encoded){
  if(!encoded?.startsWith('~'))return Buffer.from(encoded||'','base64').toString('utf8');
  const sep=encoded.indexOf('~',1);
  const size=Number(encoded.slice(1,sep));
  if(sep<2||!Number.isSafeInteger(size)||size<65536||size>72*1024**2)throw Error('Invalid K2 frame');
  const bytes=inflateSync(Buffer.from(encoded.slice(sep+1),'base64'),{maxOutputLength:size});
  if(bytes.length!==size)throw Error('Incomplete K2 frame');
  return bytes.toString('utf8');
}
async function runKotlin(slot,hot,files,changed){
  const started=performance.now();
  const {tmp,pipe,extra,profile}=slot;
  const dirty=new Set();
  let request='START';
  let moved=false;
  if(hot){
    if(toolStamp(slot.inputs)!==slot.initial)throw new NewModule('classpath changed');
    const added=files.filter(f=>!tmp.byPath.has(f.path));
    if(added.length){
      const current=new Set(files.map(f=>f.path));
      const missing=[...tmp.byPath.keys()].filter(p=>!current.has(p));
      if(slot.rejected||added.length!==1||missing.length!==1||
          files.some(f=>!f.hash||f.hash!==slot.baseline.get(f===added[0]?missing[0]:f.path))||
          !tmp.relocate(missing[0],added[0]))throw new NewModule('Kotlin source inventory changed');
      moved=true;
    }
    for(const p of tmp.refresh(files,changed))dirty.add(p);
    if(pluginUsage(tmp)!==slot.plugins)throw new NewModule('plugins changed');
    const encode=p=>Buffer.from(tmp.byPath.get(p).dest).toString('base64');
    if(moved){
      if(dirty.size)throw new NewModule('additional Kotlin edits');
      request='FILES\t'+files.map(f=>encode(f.path)).join(',');
    }else{
      // Always compare to the original fully checked source module. Also
      // recheck a reverted file, so edits never use saved answers by revision.
      for(const f of files)if(!f.hash||f.hash!==slot.baseline.get(f.path))dirty.add(f.path);
      if(!dirty.size||dirty.size>64)throw new NewModule('new baseline');
      request=[...dirty].map(encode).join(',');
    }
  }
  const dispatched=performance.now();
  const reply=await pipe.request(request);
  const received=performance.now();
  const [status,encoded]=reply.split('\t');
  const data=readKotlinFrame(encoded);
  if(status==='REBUILD')throw new NewModule(data.trim().slice(0,64));
  const restarted=hot&&/^LCG-REBASE\t\d+/m.test(data);
  const whole=status==='SOURCES_OK'||status==='SOURCES_ERRORS';
  if(moved&&!restarted&&(!whole||Number(data.match(/^LCG-RELOCATED\t(\d+)/m)?.[1])!==files.length))
    throw new NewModule('K2 did not confirm relocation');
  const restored=status==='RECHECK';
  if(restored&&(!hot||restarted||!slot.rejected||
      Number(data.match(/^LCG-RECHECK\t(\d+)/m)?.[1])!==files.length||
      files.some(f=>!f.hash||slot.baseline.get(f.path)!==f.hash)))
    throw new NewModule('K2 restoration inventory mismatch');
  if(whole){
    if(!hot||Number(data.match(/^LCG-SOURCES\t(\d+)/m)?.[1])!==files.length)
      throw Error('K2 did not check all sources');
    if(status==='SOURCES_OK')slot.baseline=new Map(files.map(f=>[f.path,f.hash]));
  }else if(hot&&!restarted){
    if(!['OK','ERRORS','RECHECK'].includes(status)||Number(data.match(/^LCG-DELTA\t(\d+)/m)?.[1])!==dirty.size)
      throw Error('K2 did not finish the delta');
  }else{
    slot.done=status==='INITIAL_ERRORS';
    if(restarted)slot.baseline=new Map(files.map(f=>[f.path,f.hash]));
    if(!data.includes('LCG-K2\t2.3.20')||(!slot.done&&status!=='MODULE_ERRORS'&&(status!=='OK'||
       Number(data.match(/^LCG-BASE\t(\d+)/m)?.[1])!==files.length)))throw Error('K2 did not finish the module');
  }
  if(toolStamp(slot.inputs)!==slot.initial)throw new NewModule('classpath changed');
  const success=status==='OK'||status==='SOURCES_OK'||restored;
  const observations=kotlinResult(tmp,{stdout:data,stderr:data,status:success?0:1},extra,profile);
  if(success!==!observations.errors)throw Error('K2 incomplete diagnostics');
  slot.rejected=status==='SOURCES_ERRORS';
  const incremental=hot&&!restarted&&!whole;
  if(success&&(!incremental||restored)){
    // An exact undo must reproduce every observation in the accepted
    // module, including duplicates. K2 can visit the files in a different
    // order, so compare the multiset rather than the traversal order.
    const {entries,...diagnostics}=observations;
    const proof=digest(JSON.stringify([diagnostics,entries.map(e=>JSON.stringify(e)).sort()]));
    if(restored&&proof!==slot.accepted)throw new NewModule('restored Kotlin bindings differ');
    slot.accepted=proof;
  }
  const timing={prepare:Math.round(dispatched-started)+(hot?0:slot.setup),request:Math.round(received-dispatched),
    decode:Math.round(performance.now()-received),classArchive:slot.classArchive,
    wireBytes:reply.length,decodedBytes:Buffer.byteLength(data)};
  timing.freshSources=whole;
  timing.heapLimit=slot.heapLimit;
  if(moved)timing.relocated=files.length;
  if(restored)timing.rechecked={matched:files.length,checked:dirty.size,identical:true};
  return {...observations,hot:incremental,session:hot,method:restored?'fir-recheck':incremental?'fir-delta':restarted||whole?'fir-rebuild':'fir',
    reusedFiles:incremental?files.length-dirty.size:0,profile:timing};
}
export async function kotlinBindings(root,files,changed,{force,tools}){
  // runKotlin checks the complete path set before reusing a session.
  const key=digest(JSON.stringify([tools,files.length]));
  const execute=reset=>useSnapshot('kotlin',root,key,{reset},()=>startKotlin(root,files,changed),
    (slot,hot)=>runKotlin(slot,hot,files,changed));
  try{
    try{return await execute(force);}
    catch(e){
      if(!(e instanceof NewModule))throw e;
      return {...await execute(true),rebuildReason:e.message};
    }
  }catch(e){
    if(e.code==='ESTALE'||/Source changed|File changed/.test(e.message))throw e;
    // Unsupported VM flags, unavailable adapter and protocol failures get
    // a fresh one-shot compiler pass with the same project and toolchain.
    return {...jvmBindings(root,files,changed,'kotlin'),fallback:'one-shot K2 after '+(e.code||e.message.slice(0,80))};
  }
}
export function jvmBindings(root,files,changed,kind){
  const home=jdk(),isKt=kind==='kotlin',display=isKt?'Kotlin K2 2.3.20':'javac';
  if(!home)throw Error('JDK 17+ unavailable');
  const cp=isKt?kotlinBuildTools().cp:[];
  const tmp=stage(root,files,changed);
  // K2 runs once per snapshot. On short runs, optimizing the compiler's
  // own bytecode costs more time and memory than it saves. Keep normal VM
  // settings for larger workspaces and for VMs without these HotSpot flags.
  const shortRun=isKt&&files.reduce((sum,f)=>sum+f.bytes,0)<=5*1024*1024;
  const vmOptions=shortRun?['-XX:TieredStopAtLevel=1','-XX:+UseSerialGC']:[];
  const run=(bin,args,partial=false)=>{
    const invoke=argv=>spawnSync(path.join(home,'bin',bin+suffix),argv,{cwd:tmp.work,env:tmp.env,windowsHide:true,
      maxBuffer:64*1024*1024,timeout:165000,encoding:'utf8'});
    const flags=bin==='java'?vmOptions:vmOptions.map(v=>'-J'+v);
    let reply=invoke([...flags,...args]);
    if(flags.length && !reply.error && reply.status && !reply.stdout &&
       /(?:Unrecognized (?:VM )?option|JVMJ9VM007E|Unsupported VM option).*(?:TieredStopAtLevel|UseSerialGC)/i.test(reply.stderr)){
      vmOptions.length=0;
      reply=invoke(args);
    }
    if(reply.error)throw Error(display+' process '+(reply.error.code||'failed'));
    if(reply.status!==0 && !(partial && reply.status===1 && reply.stdout.includes('LCG-K2\t2.3.20') &&
        /error:/.test(reply.stderr) && !/internal compiler error|Exception in thread|OutOfMemoryError/i.test(reply.stderr)))
      throw Error(display+' '+bin+' exited '+reply.status);
    return reply;
  };
  try {
    const args=['-Xmx560m','-XX:ActiveProcessorCount=3','-Dfile.encoding=UTF-8','-Duser.home='+tmp.work,'-Djava.io.tmpdir='+tmp.work];
    if(!isKt) {
      const manifest=path.join(tmp.work,'inputs.txt');
      fs.writeFileSync(manifest,tmp.names.join('\n')+'\n',{flag:'wx'});
      const res=run('java',[...args,path.join(base,'LcgJavac.java'),manifest]);
      const marker=res.stdout.match(/LCG-JAVAC\t(\d+)\t(\d+)\t(\d+)/);
      if(!marker || +marker[1]!==files.length)throw Error('javac incomplete');
      const issues=+marker[2];
      const diagnostics=[];
      for(const [,encoded,line,col,message] of res.stdout.matchAll(/^LCG-DIAG\t([^\t]+)\t(\d+)\t(\d+)\t([^\r\n]+)/gm)){
        const row=tmp.lookup(Buffer.from(encoded,'base64').toString('utf8'));
        if(row)diagnostics.push({file:row.rel,line:+line,col:+col,message});
      }
      return {entries:collect(tmp,res.stdout,'javac'),status:display,issues,errors:+marker[3],diagnostics};
    }
    const libs=cp.join(path.delimiter),classes=path.join(tmp.work,'classes');
    const service=path.join(classes,'META-INF/services');
    fs.mkdirSync(service,{recursive:true});
    run('javac',['-J-Xmx256m','-proc:none','-encoding','UTF-8','-classpath',libs,'-d',classes,path.join(base,'LcgKotlin.java')]);
    fs.writeFileSync(path.join(service,'org.jetbrains.kotlin.compiler.plugin.CompilerPluginRegistrar'),'lcg.LcgKotlin\n',{flag:'wx'});
    const plugin=path.join(tmp.work,'plugin.jar');
    run('jar',['cf',plugin,'-C',classes,'.']);
    const {classpath,extra,profile}=kotlinClasspath(root,tmp,cp);
    const res=run('java',[...args,'-cp',libs,'org.jetbrains.kotlin.cli.jvm.K2JVMCompiler','-jvm-target','17','-no-stdlib','-no-reflect','-classpath',
      classpath.join(path.delimiter),...extra,'-Xplugin='+plugin,'-d',path.join(tmp.work,'output'),tmp.folder],true);
    if(!res.stdout.includes('LCG-K2\t2.3.20'))throw Error('K2 plugin did not initialize');
    if(res.status===0 && !res.stdout.includes('LCG-FIR-DONE\t'))throw Error('K2 did not finish analysis');
    return kotlinResult(tmp,res,extra,profile);
  } finally{tmp.cleanup();}
}
