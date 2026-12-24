import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {stage} from './stage.mjs';
import {digest} from '../files.mjs';
import {generatedRust} from '../scip.mjs';

const builtin=process.platform==='win32'&&process.env.LOCALAPPDATA&&
  path.join(process.env.LOCALAPPDATA,'LocalCodeGraph/toolchains/rust-analyzer-1.94.0.exe');
const pinned='e3a276589aef8690cf08cb0f015a7d502f1069b7aae11741174b8baad06d44dc';
const regular=f=>f&&path.isAbsolute(f)&&!/^[/\\]{2}/.test(f)&&fs.existsSync(f)&&fs.lstatSync(f).isFile();
export function rustTool(){
  const exe=process.env.LCG_RUST_ANALYZER||builtin;
  const dir=process.env.LCG_RUST_BIN||path.join(os.homedir(),'.rustup/toolchains/stable-x86_64-pc-windows-msvc/bin');
  const rustc=path.join(dir,process.platform==='win32'?'rustc.exe':'rustc');
  const sha=process.env.LCG_RUST_ANALYZER?process.env.LCG_RUST_ANALYZER_SHA256:pinned;
  return regular(exe)&&regular(rustc)?{exe,sha,dir,rustc,edition:process.env.LCG_RUST_EDITION||'2021'}:null;
}

export async function rustBindings(root,files,changed){
  const tool=rustTool();
  if(!tool)throw Error('rust-analyzer or Rust toolchain unavailable');
  if(!tool.sha||fs.statSync(tool.exe).size>160*1024*1024||digest(fs.readFileSync(tool.exe))!==tool.sha)
    throw Error('rust-analyzer checksum mismatch');
  if(!['2015','2018','2021','2024'].includes(tool.edition))throw Error('Unsupported Rust edition');
  let roots=files.filter(f=>/(^|\/)(lib|main)\.rs$/.test(f.path));
  if(!roots.length&&files.length===1)roots=files;
  if(!roots.length||roots.length>48)throw Error('Select a crate containing a lib.rs or main.rs');
  const tmp=stage(root,files,changed);
  try{
    const crates=roots.map((f,i)=>({root_module:f.path,edition:tool.edition,display_name:'local_'+i,
      deps:[],cfg:[],env:{},is_workspace_member:true}));
    // No Cargo.toml, rust-toolchain overrides, vendor directories, compiled
    // proc macros or repository commands enter this generated project.
    fs.writeFileSync(path.join(tmp.folder,'rust-project.json'),JSON.stringify({crates}),{flag:'wx'});
    const output=path.join(tmp.work,'native.scip');
    const res=spawnSync(tool.exe,['scip',tmp.folder,'--output',output],{
      cwd:tmp.folder,env:{...tmp.env,PATH:tool.dir,RUSTC:tool.rustc,RAYON_NUM_THREADS:'2',
        CARGO_NET_OFFLINE:'true',CARGO_HOME:tmp.work,RUSTUP_HOME:tmp.work},
      encoding:'utf8',windowsHide:true,timeout:165000,maxBuffer:4*1024*1024});
    if(res.error||res.status!==0||!fs.existsSync(output))throw Error('rust-analyzer failed '+(res.error?.code??res.status));
    const results=await generatedRust(root,files,output);
    return {status:'rust-analyzer (local crates, edition '+tool.edition+')',...results};
  }finally{tmp.cleanup();}
}
