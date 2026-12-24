import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import path from 'node:path';
import fs from 'node:fs';
import {stage} from './stage.mjs';

const win=process.platform==='win32';
const executable=win?'pwsh.exe':'pwsh';
const helper=fileURLToPath(new URL('./LcgRoslyn.ps1',import.meta.url));
const deps=[executable,'Microsoft.CodeAnalysis.dll','Microsoft.CodeAnalysis.CSharp.dll','ref/System.Runtime.dll'];
export function roslynHome(){
  const candidates=[process.env.LCG_ROSLYN_HOME];
  if(win){
    const base=process.env.ProgramFiles;
    if(base){
      candidates.push(path.join(base,'PowerShell','7'));
      // Neither a repository-relative executable nor arbitrary PATH entries
      // are eligible. The Codex runtime also ships the Roslyn assemblies.
      for(const candidate of (process.env.PATH||'').split(path.delimiter)){
        if(!path.isAbsolute(candidate))continue;
        const rel=path.relative(base,candidate);
        if(/^WindowsApps\\OpenAI\.CodexPrimaryRuntime[^\\]*\\dependencies\\native\\powershell$/i.test(rel))candidates.push(candidate);
      }
    }
  }else candidates.push('/opt/microsoft/powershell/7');
  return candidates.find(d=>d&&path.isAbsolute(d)&&!/^[/\\]{2}/.test(d)&&deps.every(name=>fs.existsSync(path.join(d,name))));
}

export function roslynBindings(root,files,changed){
  const home=roslynHome();
  if(!home)throw Error('PowerShell 7 with Roslyn unavailable');
  const tmp=stage(root,files,changed);
  try{
    const manifest=path.join(tmp.work,'list.txt');
    fs.writeFileSync(manifest,tmp.names.join('\n')+'\n',{flag:'wx'});
    const reply=spawnSync(path.join(home,executable),['-NoLogo','-NoProfile','-NonInteractive','-File',helper,'-Manifest',manifest],{
      cwd:tmp.work,windowsHide:true,env:{...tmp.env,POWERSHELL_TELEMETRY_OPTOUT:'1',POWERSHELL_UPDATECHECK:'Off',
        DOTNET_CLI_TELEMETRY_OPTOUT:'1',DOTNET_PROCESSOR_COUNT:'3',DOTNET_GCHeapHardLimit:'20000000'},
      encoding:'utf8',timeout:160000,maxBuffer:64*1024*1024});
    if(reply.error||reply.status!==0)throw Error('Roslyn helper failed '+(reply.error?.code??reply.status));
    const entries=[],diagnostics=[];
    let status=null;
    for(const row of reply.stdout.split(/\r?\n/)){
      if(!row)continue;
      const [type,s,l,c,t,dl,dc,role,name]=row.split('\t');
      if(type==='OK'){status={files:+s,issues:+l,errors:+c,version:t};continue;}
      if(type==='D'&&files[+s]){
        diagnostics.push({file:files[+s].path,line:+l,col:+c,message:t});continue;
      }
      if(type!=='B'||!files[+s]||!files[+t]||!['call','reference'].includes(role)||!name)
        throw Error('Malformed Roslyn response');
      entries.push({file:files[+s].path,line:+l,col:+c,name:Buffer.from(name,'base64').toString('utf8'),role,
        target:files[+t].path,dline:+dl,dcol:+dc,provider:'roslyn'});
    }
    if(status?.files!==files.length)throw Error('Roslyn incomplete');
    return {status:'Roslyn '+status.version,entries,diagnostics,issues:status.issues,errors:status.errors};
  }finally{tmp.cleanup();}
}
