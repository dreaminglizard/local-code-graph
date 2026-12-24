// Reproducible, offline build for the packaged JVM adapter. No Gradle project
// is evaluated. Only the pinned compiler and the two bundled Java files enter.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {digest} from '../src/files.mjs';
import {isolatedEnv} from '../src/providers/stage.mjs';
import {kotlinBuildTools,kotlinAdapterHash,kotlinAdapterSources} from '../src/providers/jvm.mjs';
const {home,cp,suffix,base}=kotlinBuildTools();
const tmp=fs.realpathSync.native(os.tmpdir());
const work=fs.mkdtempSync(path.join(tmp,'lcg-compiler-'));
const out=path.join(work,'classes'),target=path.join(work,'k2-session.jar');
const run=(name,args)=>execFileSync(path.join(home,'bin',name+suffix),
  ['-J-XX:TieredStopAtLevel=1','-J-XX:+UseSerialGC','-J-Xmx240m',...args],
  {cwd:work,env:isolatedEnv(work),windowsHide:true,timeout:160000,stdio:['ignore','pipe','inherit']});
try{
  fs.mkdirSync(path.join(out,'META-INF/services'),{recursive:true});
  run('javac',['--release','17','-proc:none','-g:none','-encoding','UTF-8','-classpath',cp.join(path.delimiter),'-d',out,...kotlinAdapterSources()]);
  fs.writeFileSync(path.join(out,'META-INF/services/org.jetbrains.kotlin.compiler.plugin.CompilerPluginRegistrar'),'lcg.LcgKotlin\n',{flag:'wx'});
  run('jar',['--create','--file',target,'--no-manifest','--date=2025-01-01T00:00:00Z','-C',out,'.']);
  const data=fs.readFileSync(target);
  const manifest={compiler:'2.3.20',sources:kotlinAdapterHash(),jar:digest(data)};
  const final=path.join(base,'k2-session.jar');
  for(const dest of [final,final+'.json']){
    if(fs.existsSync(dest)&&(!fs.lstatSync(dest).isFile()||fs.realpathSync.native(dest)!==dest))throw Error('Unexpected adapter path');
  }
  fs.writeFileSync(final,data);
  fs.writeFileSync(final+'.json',JSON.stringify(manifest,null,2)+'\n');
  console.log(manifest);
}finally{
  if(fs.realpathSync.native(work)!==work||path.dirname(work)!==tmp||!path.basename(work).startsWith('lcg-compiler-'))
    throw Error('Unexpected adapter build directory');
  fs.rmSync(work,{recursive:true,maxRetries:5});
}
