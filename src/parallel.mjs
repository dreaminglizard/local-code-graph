import os from 'node:os';
import { Worker } from 'node:worker_threads';
import { readCurrent } from './files.mjs';
import { readCurrentAsync } from './read-current.mjs';

const MiB=1024*1024;
export function workerCount(tasks,requested,free=os.freemem(),cpus=os.availableParallelism()){
  const limit=Number(requested??process.env.LCG_WORKERS??0);
  if(!Number.isInteger(limit)||limit<0||limit>12)throw Error('workers must be an integer from 0 (automatic) to 12.');
  if(tasks.length<2)return 1;
  if(limit)return Math.min(tasks.length,limit);
  const bytes=tasks.reduce((n,f)=>n+f.bytes,0);
  if(tasks.length<48||bytes<384*1024)return 1;
  const reserve=768*MiB+Math.min(1024*MiB,bytes*8);
  return Math.max(1,Math.min(6,cpus-1,Math.floor((free-reserve)/(220*MiB)),Math.ceil(tasks.length/70)));
}
async function local(file,text){return (await import('./parser.mjs')).extract(file,text);}
export async function checkedInputs(root,files,inputs,requested){
  // Native file operations overlap without allocating a JS worker per reader.
  // Never start parsing until the entire source inventory has been verified.
  const fixed=Number(requested??process.env.LCG_WORKERS??0);
  const n=fixed?Math.min(4,workerCount(files,requested)):
    Math.min(4,Math.max(1,Math.ceil(files.length/5)),os.availableParallelism());
  if(n===1){
    for(const f of files)inputs.set(f.path,readCurrent(root,f));
    return {readers:1};
  }
  const data=new Array(files.length);
  let next=0,failed;
  const run=async()=>{
    while(!failed&&next<files.length){
      const i=next++;
      try{data[i]=await readCurrentAsync(root,files[i]);}
      catch(e){failed??=e;}
    }
  };
  await Promise.all(Array.from({length:n},run));
  if(failed)throw failed;
  for(let i=0;i<files.length;i++)inputs.set(files[i].path,data[i]);
  if(inputs.size!==files.length)throw Error('Incomplete checked input set');
  return {readers:n};
}
function workerChannel(worker){
  let pending=null,dead=null;
  const fail=err=>{
    dead=err;
    if(pending){pending.reject(err);pending=null;}
  };
  worker.on('error',fail);
  worker.on('exit',code=>fail(Error('Parse worker exited '+code)));
  worker.on('message',reply=>{
    if(!pending)return;
    const p=pending;pending=null;
    if(reply.error)p.reject(Error(reply.error));else p.resolve(reply.parsed);
  });
  return (file,text)=>new Promise((resolve,reject)=>{
    if(dead)return reject(dead);
    if(pending)return reject(Error('Busy parser'));
    pending={resolve,reject};
    worker.postMessage({file:{path:file.path,lang:file.lang,test:file.test},text});
  });
}

// Dynamic scheduling, one outstanding file per worker. Results are delivered
// to the caller by path, and the caller always commits in canonical file order.
export async function parseQueue(files,requested,consume,inOrder=false){
  const n=workerCount(files,requested);
  const scheduled=n>1&&!inOrder?[...files].sort((a,b)=>b.bytes-a.bytes):files;
  const info={workers:files.length?n:0,processed:0,retries:0};
  let next=0,stop;
  async function run(){
    let worker,remote;
    try {
      if(n>1){
        try{
          worker=new Worker(new URL('./parse-worker.mjs',import.meta.url),{
            execArgv:[],env:{},resourceLimits:{maxOldGenerationSizeMb:260,stackSizeMb:6}});
          remote=workerChannel(worker);
        }catch(e){info.fallback=String(e.message).slice(0,200);}
      }
      const parse=async (f,text)=>{
        if(remote){
          try{return await remote(f,text);}
          catch(e){info.fallback=String(e.message).slice(0,200);info.retries++;remote=null;}
        }
        return local(f,text);
      };
      while(next<scheduled.length&&!stop){
        const file=scheduled[next++];
        await consume(file,parse,n>1?readCurrentAsync:readCurrent);
        // With an active compiler, drain its pipe before another long run
        // of synchronous WebAssembly parses on the main thread.
        if(++info.processed%(inOrder&&n===1?4:40)===0)await new Promise(resolve=>setImmediate(resolve));
      }
    }catch(e){stop??=e;}
    finally{if(worker)await worker.terminate();}
  }
  await Promise.all(Array.from({length:n},run));
  if(stop)throw stop;
  return info;
}
