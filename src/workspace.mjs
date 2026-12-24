import path from 'node:path';
import fs from 'node:fs';
import { decode, digest, findRoot, relativePath, safeRead, scan, toPosix } from './files.mjs';

// Joining sibling checkouts is explicit. Never discover every checkout under a parent.
export function membersOf(root,list) {
  if(list===undefined) return [];
  if(!Array.isArray(list) || !list.length || list.length>12) throw Error('Choose 1–12 project directories with --include.');
  const result=[];
  for(const input of list) {
    if(typeof input!=='string' || input.length>160 || !input.trim() || /^\.|[\\/:*?"<>|]/.test(input) ||
      /^(?:node_modules|vendor|dist|build|target|out|obj|venv|__pycache__|site-packages)$/i.test(input))
      throw Error('Each --include must be one direct source directory name.');
    const dir=path.join(root,input);
    const st=fs.lstatSync(dir);
    if(st.isSymbolicLink() || !st.isDirectory()) throw Error('Workspace members must be real directories.');
    const actual=findRoot(dir,true);
    if(path.relative(dir,actual)!=='') throw Error('Workspace directory escapes selected root.');
    const rel=relativePath(root,actual);
    if(result.some(s=>s.toLowerCase()===rel.toLowerCase())) throw Error('Duplicate workspace member.');
    result.push(rel);
  }
  return result.sort();
}
export const workspaceId=(root,members)=>members?.length?root+'\0'+JSON.stringify(members):root;
export function scanMembers(root,members) {
  if(!members?.length)return scan(root);
  const result={files:[],skipped:{ignored:0,links:0,large:0,unsupported:0},bytes:0};
  for(const child of members) {
    const subset=scan(path.join(root,child));
    for(const f of subset.files)result.files.push({...f,path:child+'/'+f.path});
    for(const k of Object.keys(result.skipped))result.skipped[k]+=subset.skipped[k];
    result.bytes+=subset.bytes;
    if(result.files.length>50000 || result.bytes>512*1024*1024) throw Error('Workspace too large. Select fewer members.');
  }
  return result;
}
export function packages(root,members,files,base) {
  if(!members?.length) return base;
  const byName=new Map(),paths={},known=new Set(files.map(f=>f.path));
  for(const child of members) {
    const manifest=child+'/package.json';
    const full=path.join(root,manifest);
    if(!fs.existsSync(full) || !fs.lstatSync(full).isFile())continue;
    let pkg;
    try {pkg=JSON.parse(decode(safeRead(root,manifest,512*1024)));}
    catch(e){throw Error(manifest+' cannot be parsed: '+e.message);}
    const name=pkg.name;
    if(typeof name!=='string' || !/^(?:@[\w.-]+\/)?[\w.-]+$/.test(name) || name.startsWith('.'))continue;
    if(Object.hasOwn(paths,name))throw Error('Ambiguous package name: '+name);
    const given=[pkg.source,pkg.exports?.['.']?.import,pkg.exports?.['.'],pkg.exports,pkg.module,pkg.main]
      .filter(p=>typeof p==='string').map(p=>path.posix.normalize(child+'/'+toPosix(p)))
      .filter(p=>p.startsWith(child+'/') && known.has(p));
    const roots=[...new Set([...given,child+'/src/index',child+'/index',child+'/src/main',child+'/main'])];
    Object.defineProperty(paths,name,{value:roots,enumerable:true});
    paths[name+'/*']=[child+'/src/*',child+'/*'];
    byName.set(name,{roots,child});
  }
  return {key:digest(base.key+JSON.stringify(paths)),paths,byName};
}
