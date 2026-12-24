import fs from 'node:fs';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {decode,digest,safeRead} from '../files.mjs';
import {stage} from './stage.mjs';

const win=process.platform==='win32';
const installed=win&&process.env.LOCALAPPDATA&&path.join(process.env.LOCALAPPDATA,'LocalCodeGraph/toolchains/lcg-go-v1.exe');
const pinned='78f545b6688d5b775d2088c0e505684ecceece403194257194a7246ef7e0a1f4';
export function goTool(){
  const exe=process.env.LCG_GO_ANALYZER||installed;
  return exe&&path.isAbsolute(exe)&&!/^[/\\]{2}/.test(exe)&&fs.existsSync(exe)&&fs.lstatSync(exe).isFile()?exe:null;
}
export function goModule(root){
  const file=path.join(root,'go.mod');
  if(!fs.existsSync(file)||!fs.lstatSync(file).isFile())return 'local.invalid/workspace';
  const content=decode(safeRead(root,'go.mod',512*1024));
  return content.match(/^\s*module\s+"?([\w.+~/-]+)"?\s*(?:\/\/.*)?$/m)?.[1]||'local.invalid/workspace';
}
export function goBindings(root,files,changed){
  const tool=goTool();
  if(!tool)throw Error('go/types helper unavailable');
  if(fs.realpathSync.native(tool)!==path.resolve(tool)||fs.statSync(tool).size>48*1024*1024)
    throw Error('Invalid go/types helper');
  const sha=process.env.LCG_GO_ANALYZER?process.env.LCG_GO_ANALYZER_SHA256:pinned;
  if(!sha||digest(fs.readFileSync(tool))!==sha)throw Error('go/types helper checksum mismatch');
  const tmp=stage(root,files,changed);
  try{
    const input=JSON.stringify({Module:goModule(root),Files:[...tmp.byPath.values()].map(x=>({Path:x.rel,Text:x.text}))});
    const res=spawnSync(tool,[],{cwd:tmp.work,env:{...tmp.env,GOMAXPROCS:'2',GOMEMLIMIT:'400MiB',GOPROXY:'off',GOENV:'off'},
      windowsHide:true,input,encoding:'utf8',timeout:120000,maxBuffer:64*1024*1024});
    if(res.error||res.status!==0)throw Error('go/types helper failed '+(res.error?.code??res.status));
    const result=JSON.parse(res.stdout);
    if(result.files!==files.length||!Array.isArray(result.entries)||
      result.entries.some(e=>!tmp.byPath.has(e.file)||!tmp.byPath.has(e.target)||e.provider!=='gotypes'||!['call','reference'].includes(e.role)))
      throw Error('Invalid go/types response');
    return result;
  }finally{tmp.cleanup();}
}
