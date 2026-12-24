// Analyze only the graph's allow-listed UTF-8 files. Never invoke a repository
// command, its Gradle wrapper, its Python interpreter, or its build plugins.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readCurrent } from '../files.mjs';

export function isolatedEnv(temp){
  const keep=/^(?:SYSTEMROOT|HOMEDRIVE|WINDIR|SYSTEMDRIVE|PROCESSOR_ARCHITECTURE|NUMBER_OF_PROCESSORS|PROGRAMDATA|PROGRAMFILES|PROGRAMFILES\(X86\)|LANG|LC_ALL)$/i;
  const env=Object.fromEntries(Object.entries(process.env).filter(([name])=>keep.test(name)));
  return {...env,HOME:temp,USERPROFILE:temp,TEMP:temp,TMP:temp,TMPDIR:temp,LOCALAPPDATA:temp,
    APPDATA:temp,PATH:'',PYTHONDONTWRITEBYTECODE:'1',PYTHONNOUSERSITE:'1'};
}
export function stage(root,list,changed,options={}) {
  const base=fs.realpathSync.native(os.tmpdir());
  const work=fs.mkdtempSync(path.join(base,'lcg-check-'));
  const folder=path.join(work,'in');
  const code=options.package?path.join(folder,options.package):folder;
  const key=name=>process.platform==='win32'?path.resolve(name).toLowerCase():path.resolve(name);
  const sources=new Map(),byPath=new Map(),names=[];
  const cleanup=()=>{
    if(fs.realpathSync.native(work)!==work || path.dirname(work)!==base || !path.basename(work).startsWith('lcg-check-'))
      throw Error('Refusing to clean unrecognized compiler workspace');
    fs.rmSync(work,{recursive:true,force:true,maxRetries:6,retryDelay:120});
  };
  function source(f,changes) {
    const record=changes.get(f.path);
    let text=record?.text;
    if(text===undefined){
      const now=readCurrent(root,f);
      if((f.hash||record?.f?.hash) && now.hash!==(f.hash||record?.f?.hash)) throw Error('Source changed while creating compiler snapshot.');
      text=now.text;
    }
    return text.replace(/\r\n?/g,'\n');
  }
  const stamp=file=>{
    const stat=fs.lstatSync(file,{bigint:true});
    if(!stat.isFile()||stat.nlink!==1n)throw Error('Unsafe staged file');
    return [stat.ino,stat.size,stat.ctimeNs,stat.mtimeNs].join(':');
  };
  // Rename one byte-identical source inside this private, verified directory.
  // A changed directory, existing destination, alias or different content
  // requires a new workspace. Never rename a source in the caller's tree.
  function relocate(previous,next){
    const row=byPath.get(previous);
    if(!row||!options.reusable||options.virtual||!next.hash||row.hash!==next.hash)return false;
    const dest=path.resolve(code,next.path),parent=path.dirname(dest);
    const index=names.indexOf(row.dest);
    if(index<0||parent!==path.dirname(row.dest)||key(row.dest)===key(dest)||
       !key(dest).startsWith(key(code)+path.sep)||/[\r\n]/.test(dest)||
       sources.has(key(dest))||fs.realpathSync.native(work)!==work||
       fs.realpathSync.native(parent)!==parent||fs.realpathSync.native(row.dest)!==row.dest||
       row.stamp!==stamp(row.dest)||fs.lstatSync(dest,{throwIfNoEntry:false}))return false;
    fs.renameSync(row.dest,dest);
    if(fs.realpathSync.native(dest)!==dest||fs.readFileSync(dest,'utf8')!==row.text)
      throw Error('Staged file changed during relocation');
    sources.delete(key(row.dest));byPath.delete(previous);
    Object.assign(row,{dest,rel:next.path,stamp:stamp(dest)});
    names[index]=dest;sources.set(key(dest),row);byPath.set(next.path,row);
    return true;
  }
  // Reuse only a private tree with an identical file set. A changed file on
  // disk in the scratch directory is never trusted as compiler input.
  function refresh(files,changes) {
    if(!options.reusable||files.length!==byPath.size||fs.realpathSync.native(work)!==work)
      throw Error('Mismatched compiler workspace');
    const modified=[];
    for(const f of files){
      const row=byPath.get(f.path);
      if(!row||(!options.virtual&&row.stamp!==stamp(row.dest)))throw Error('Compiler snapshot altered');
      if(f.hash&&row.hash===f.hash)continue;
      const text=source(f,changes);
      if(!options.virtual){
        if(fs.realpathSync.native(row.dest)!==row.dest)throw Error('Unsafe staged file');
        fs.writeFileSync(row.dest,text);
        row.stamp=stamp(row.dest);
      }
      Object.assign(row,{hash:f.hash,text,starts:undefined});
      modified.push(f.path);
    }
    return modified;
  }
  try{
    for(const f of list) {
      const dest=path.resolve(code,f.path);
      if(!key(dest).startsWith(key(code)+path.sep) || /[\n\r]/.test(dest))throw Error('Unsafe source name');
      const text=source(f,changed);
      if(!options.virtual){
        fs.mkdirSync(path.dirname(dest),{recursive:true});
        fs.writeFileSync(dest,text,{flag:'wx'});
      }
      const row={rel:f.path,dest,text,hash:f.hash,stamp:options.reusable&&!options.virtual?stamp(dest):null};
      names.push(dest);sources.set(key(dest),row);byPath.set(f.path,row);
    }
    return {work,code,folder,byPath,names,lookup:n=>sources.get(key(n)),env:isolatedEnv(work),cleanup,refresh,relocate};
  }catch(e){cleanup();throw e;}
}

export function position(row,offset){
  if(!Number.isSafeInteger(offset)||offset<0||offset>row.text.length)return null;
  if(!row.starts){
    row.starts=[0];
    for(let at=row.text.indexOf('\n');at!==-1;at=row.text.indexOf('\n',at+1))row.starts.push(at+1);
  }
  let lo=0,hi=row.starts.length;
  while(lo+1<hi){const mid=(lo+hi)>>>1;if(row.starts[mid]<=offset)lo=mid;else hi=mid;}
  return {line:lo+1,col:offset-row.starts[lo]+1};
}
