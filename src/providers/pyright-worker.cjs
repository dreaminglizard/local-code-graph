// Isolated CLI adapter to the pinned Pyright compiler. No repository module
// resolution, child-process permission, project config or Python runtime.
// Pyright's npm distribution exports webpack chunks. Load their actual classes
// from the pinned release, without evaluating generated JS or patching them.
'use strict';
const fs=require('node:fs');
const path=require('node:path');
const crypto=require('node:crypto');
const {inflateRawSync}=require('node:zlib');
const {createInterface}=require('node:readline');
const {fileURLToPath}=require('node:url');
const base=path.join(process.argv[2],'dist');
global.__rootDirectory=base+path.sep;
function chunk(name,sha){
  const file=path.join(base,name+'.js');
  if(crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')!==sha)
    throw Error('Unsupported Pyright compiler layout');
  return require(file).modules;
}
const modules={
  ...chunk('vendor','1c691bf9e3fa954dec751ace203beb5591b46a73e3848af5d1ee011d62540798'),
  ...chunk('pyright-internal','41fb260ad72f2a16c5657e1f2fe837104d7529255d0fcd955f48432b276e7cae')
};
const builtins={5317:'child_process',6982:'crypto',4434:'events',9896:'fs',9278:'net',7975:'util',
  857:'os',6928:'path',3785:'readline',2203:'stream',7016:'url',9023:'util',1493:'v8',8167:'worker_threads',3106:'zlib'};
const cache=new Map();
function load(id){
  if(Object.hasOwn(builtins,id))return require('node:'+builtins[id]);
  if(cache.has(id))return cache.get(id).exports;
  const mod={exports:{}};
  cache.set(id,mod);
  modules[id].call(mod.exports,mod,mod.exports,load);
  return mod.exports;
}
load.o=Object.hasOwn;
load.d=(exports,getters)=>{
  for(const [name,get] of Object.entries(getters))
    if(!Object.hasOwn(exports,name))Object.defineProperty(exports,name,{enumerable:true,get});
};
load.r=obj=>Object.defineProperties(obj,{__esModule:{value:true},[Symbol.toStringTag]:{value:'Module'}});
load.nmd=mod=>Object.assign(mod,{paths:[],children:mod.children||[]});

const {createServiceProvider}=load(1795);
const {Uri}=load(9424);
const {Program}=load(2752);
const {ImportResolver}=load(9005);
const {CallHierarchyProvider}=load(6633);
const {ConfigOptions}=load(9963);
const {LimitedAccessHost}=load(210);
const {NullConsole}=load(2674);
const {createFromRealFileSystem,RealTempFile}=load(4788);
const {PyrightFileSystem}=load(3761);

const temp=new RealTempFile(process.cwd());
const log=new NullConsole();
const host=new LimitedAccessHost();
const token={isCancellationRequested:false,onCancellationRequested:()=>({dispose(){}})};
const prefix=path.join(process.cwd(),'in');
const key=file=>process.platform==='win32'?path.resolve(file).toLowerCase():path.resolve(file);
const under=file=>file===key(prefix)||file.startsWith(key(prefix)+path.sep);
const uri=file=>Uri.file(file,temp);
const tree=new Map();
// Same 752 UTF-8 stubs as the pinned Pyright package, read in one operation.
// This is a byte-preserving copy of its standard library, never a substitute
// for project sources, third-party stubs or Pyright's import resolver.
const library=(()=>{
  const payload=inflateRawSync(fs.readFileSync(path.join(__dirname,'python-stdlib.deflate')),{maxOutputLength:4*1024*1024});
  if(crypto.createHash('sha256').update(payload).digest('hex')!=='c8ede55e87e913303c9bc950b402556aab070e31aa88fc0a48855d668210044e')
    throw Error('Unexpected typeshed library');
  const folder=path.join(base,'typeshed-fallback','stdlib');
  return new Map(JSON.parse(payload).map(([rel,text])=>[key(path.join(folder,rel)),text]));
})();
let libraryReads=0;
const locations=new WeakMap(),relative=new Map(),destinations=new Map();
function add(file,source){
  if(!under(key(file)))throw Error('Outside input tree');
  const row={file,source,time:1,dir:source===undefined,children:new Map(),uri:uri(file)};
  row.bytes=row.dir?0:Buffer.byteLength(source);
  row.isFile=()=>!row.dir;row.isDirectory=()=>row.dir;row.isSymbolicLink=()=>false;
  row.name=path.basename(file);
  if(tree.has(key(file)))throw Error('Duplicate source');
  tree.set(key(file),row);
  if(file!==prefix){
    const dir=path.dirname(file),parent=tree.get(key(dir))||add(dir);
    parent.children.set(row.name,row);
  }
  return row;
}
function lookup(u){
  if(!u?.getFilePath)return null;
  let row=locations.get(u);
  if(!row){
    row=tree.get(key(u.getFilePath()));
    if(row)locations.set(u,row);
  }
  return row;
}
class Sources extends PyrightFileSystem {
  existsSync(u){return !!lookup(u)||super.existsSync(u);}
  readdirEntriesSync(u){
    const f=lookup(u);
    return f?[...f.children.values()]:super.readdirEntriesSync(u);
  }
  readFileSync(u,enc){
    const f=lookup(u);
    if(f&&!f.dir)return enc?f.source:Buffer.from(f.source);
    if(u?.getFilePath&&(!enc||enc==='utf8'||enc==='utf-8')){
      const text=library.get(key(u.getFilePath()));
      if(text!==undefined){
        libraryReads++;
        return enc?text:Buffer.from(text);
      }
    }
    return super.readFileSync(u,enc);
  }
  statSync(u){
    const f=lookup(u);
    if(!f)return super.statSync(u);
    return {isFile:f.isFile,isDirectory:f.isDirectory,isSymbolicLink:f.isSymbolicLink,
      size:f.bytes,mtimeMs:f.time,mtime:new Date(f.time)};
  }
  realCasePath(u){return lookup(u)?.uri??super.realCasePath(u);}
  realpathSync(u){return lookup(u)?.uri??super.realpathSync(u);}
}
const sys=new Sources(createFromRealFileSystem(temp,log));
let program,sourceRoot;
function setup({files,code}){
  if(program)throw Error('Already initialized');
  sourceRoot=code;
  for(const [rel,text] of files)relative.set(rel,add(path.resolve(code,rel),text));
  return createProgram(code);
}
function createProgram(code){
  const services=createServiceProvider(sys,log,temp);
  const options=new ConfigOptions(uri(prefix));
  options.defaultExtraPaths=[uri(code),uri(path.join(code,'src'))];
  options.checkOnlyOpenFiles=true;
  options.useLibraryCodeForTypes=false;
  options.ensureDefaultPythonVersion(host,log);
  options.ensureDefaultPythonPlatform(host,log);
  const resolver=new ImportResolver(services,options,host);
  program=new Program(resolver,options,services);
  program.setTrackedFiles([...tree.values()].filter(r=>!r.dir).map(r=>r.uri));
  return true;
}
function query({files,jobs,code}){
  if(code!==sourceRoot)throw Error('Unexpected compiler root');
  const dirty=[];
  for(const [rel,source] of files){
    const row=relative.get(rel);
    row.source=source;row.bytes=Buffer.byteLength(source);row.time++;
    dirty.push(row.uri);
  }
  if(dirty.length)program.markFilesDirty(dirty,true);
  const result=[];
  program.run(active=>{
    for(let i=0;i<jobs.length;i++){
      const [file,line,col]=jobs[i];
      const row=relative.get(file);
      const edges=new CallHierarchyProvider(active,row.uri,{line:line-1,character:col-1},token).getOutgoingCalls();
      for(const edge of edges||[]){
        if(!edge.to.uri.startsWith('file:'))continue;
        let target=destinations.get(edge.to.uri);
        if(!target){
          target=tree.get(key(fileURLToPath(edge.to.uri)));
          if(target)destinations.set(edge.to.uri,target);
        }
        if(!target||target.dir)continue;
        const at=edge.to.selectionRange.start;
        for(const r of edge.fromRanges)result.push([i,r.start.line,r.start.character,target.file,at.line,at.character]);
      }
    }
  },token);
  return result;
}
const lines=createInterface({input:process.stdin,crlfDelay:Infinity});
lines.on('line',line=>{
  try{
    const input=JSON.parse(line);
    const start=performance.now();
    libraryReads=0;
    let result;
    if(input.releaseTypes){
      if(input.code!==sourceRoot||!program||input.files||!Array.isArray(input.jobs)||
          !input.jobs.length||input.jobs.length>64)throw Error('Invalid compiler cache release');
      // Retain the compiler code and the read-only virtual source inventory.
      // The new Program and import resolver receive every file, with no
      // inferred types, declarations or diagnostics from the previous batch.
      // Ask the pinned Program to release evaluator and parse caches before
      // unregistering it. dispose() does not explicitly clear the evaluator.
      program.emptyCache();
      program.dispose();
      program=undefined;
      destinations.clear();
      createProgram(sourceRoot);
      // The pinned compiler can retain type objects until the first query
      // on its next evaluator. Use the next real request rather than a probe.
      result=query({code:sourceRoot,files:[],jobs:input.jobs});
      global.gc();
    }else{
      result=input.jobs?query(input):setup(input);
      if(input.reclaimAt&&process.memoryUsage().heapUsed>=input.reclaimAt*1048576)global.gc();
    }
    process.stdout.write(JSON.stringify({result,libraryReads,ms:Math.round(performance.now()-start),heap:Math.round(process.memoryUsage().heapUsed/1048576)})+'\n');
  }catch(e){
    process.stderr.write(String(e.stack).slice(0,1800)+'\n');
    process.exitCode=1;lines.close();process.stdin.destroy();
  }
});
lines.on('close',()=>{program?.dispose();temp.dispose();});
