// Copy local, SHA-256 pinned compiler dependencies, without Gradle or network access.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { parseArgs } from 'node:util';
import { digest } from '../src/files.mjs';
import { kotlinInputs,kotlinStore } from '../src/providers/jvm.mjs';

const {values}=parseArgs({options:{from:{type:'string'},'if-available':{type:'boolean'},check:{type:'boolean'}}});
const dest=kotlinStore();
const repository=path.join(process.env.GRADLE_USER_HOME||path.join(os.homedir(),'.gradle'),'caches/modules-2/files-2.1');
const sources=[values.from,process.env.LCG_KOTLIN_LIB].filter(Boolean);
function regular(p,dir=false){
  if(!path.isAbsolute(p)||/^[/\\]{2}/.test(p)||!fs.existsSync(p)||fs.realpathSync.native(p)!==path.resolve(p))return false;
  const st=fs.lstatSync(p);
  return dir?st.isDirectory():st.isFile()&&st.size>0&&st.size<=120*1024*1024;
}
if(fs.existsSync(dest)&&!regular(dest,true))throw Error('Invalid compiler store');
for(const p of sources)if(!regular(p,true))throw Error('Expected a regular local directory for compiler input');
const plan=[],missing=[],optional=[],installed=[];
for(const jar of kotlinInputs()){
  const target=path.join(dest,jar.filename);
  const matches=p=>regular(p)&&digest(fs.readFileSync(p))===jar.sha;
  if(fs.existsSync(target)){
    if(!matches(target))throw Error('Pinned file failed validation: '+jar.filename);
    installed.push(jar.filename);
    continue;
  }
  if(!values.check){
    const base=path.join(repository,jar.group,jar.name,jar.version);
    const cached=regular(base,true)?fs.readdirSync(base).map(d=>path.join(base,d)):[];
    const source=[...sources,...cached].map(d=>path.join(d,jar.filename)).find(matches);
    if(source){plan.push({source,target,jar});continue;}
  }
  (jar.optional?optional:missing).push(jar.filename);
}
if(missing.length){
  const message='Missing verified Kotlin inputs: '+missing.join(', ');
  if(!values['if-available']||values.check)throw Error(message);
  console.warn(message);
}else if(!values.check&&plan.length){
  fs.mkdirSync(dest,{recursive:true,mode:0o700});
  if(!regular(dest,true))throw Error('Invalid compiler store');
  for(const {source,target,jar} of plan){
    const temp=path.join(dest,'.'+randomUUID()+'.tmp');
    fs.copyFileSync(source,temp,fs.constants.COPYFILE_EXCL);
    try{
      if(!regular(temp)||digest(fs.readFileSync(temp))!==jar.sha)throw Error('Compiler source changed');
      // Atomic, exclusive publication. A parallel installer may win this race.
      try{fs.linkSync(temp,target);}catch(e){if(e.code!=='EEXIST')throw e;}
      if(!regular(target)||digest(fs.readFileSync(target))!==jar.sha)throw Error('Invalid installed compiler input');
      installed.push(jar.filename);
    }finally{fs.unlinkSync(temp);}
  }
}
console.log(JSON.stringify({installed:installed.length,missing,optional}));
