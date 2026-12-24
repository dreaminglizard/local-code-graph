// At most one idle snapshot per compiler in a live client. No listener, service
// installation or disk cache of future revisions. Overlapping requests always
// get separate instances. A failed run cannot publish a half-updated snapshot.
const idle=new Map();
const epoch=new Map();
const lifetime=180_000;
let hooked=false;
export const resident=(kind,root)=>idle.get(kind)?.root===root&&!idle.get(kind).value.failed;
function take(kind){
  const entry=idle.get(kind);
  if(entry){clearTimeout(entry.timer);idle.delete(kind);}
  return entry;
}
function release(entry){
  return entry?.value.dispose?.();
}
function warn(error){
  process.emitWarning('Compiler cleanup failed: '+error.message,{code:'LCG_CLEANUP'});
}
function register(){
  if(hooked)return;
  hooked=true;
  process.on('beforeExit',()=>{if(idle.size)void disposeAll().catch(warn);});
  process.on('exit',()=>{
    for(const entry of idle.values())try{entry.value.abort?.();}catch(e){warn(e);}
  });
}
export async function disposeAll(root){
  const jobs=[];
  for(const kind of epoch.keys()){
    epoch.set(kind,epoch.get(kind)+1);
    if(!root||idle.get(kind)?.root===root)jobs.push(release(take(kind)));
  }
  await Promise.all(jobs);
}
// A different input set needs a completely new compiler program. Only copy
// the verified text of unchanged paths within this same project. A live
// edit, absent hash, failed worker or forced rebuild gets no cached input.
export function matchingInputs(files,changes,lookup){
  const inputs=new Map(changes);
  for(const f of files){
    if(!f.hash||inputs.get(f.path)?.text!==undefined)continue;
    const row=lookup(f.path);
    if(row?.hash===f.hash&&typeof row.text==='string')
      inputs.set(f.path,{...inputs.get(f.path),text:row.text});
  }
  return inputs;
}
export async function useSnapshot(kind,root,key,{reset=false,retain=true,transfer}={},create,run){
  register();
  const generation=(epoch.get(kind)||0)+1;
  epoch.set(kind,generation);
  let entry=take(kind);
  const eligible=entry&&!reset&&retain&&root===entry.root&&!entry.value.failed;
  if(entry&&(!eligible||entry.key!==key)){
    try{if(eligible)transfer?.(entry.value);}
    finally{await release(entry);}
    entry=null;
  }
  const reused=!!entry;
  if(!entry)entry={root,key,value:await create()};
  let ready=false;
  try{
    const output=await run(entry.value,reused);
    ready=retain&&!entry.value.failed&&epoch.get(kind)===generation;
    return output;
  }finally{
    if(!ready)await release(entry);
    else{
      idle.set(kind,entry);
      entry.timer=setTimeout(async()=>{
        if(idle.get(kind)!==entry)return;
        try{await release(take(kind));}catch(e){warn(e);}
      },lifetime);
      entry.timer.unref();
    }
  }
}
