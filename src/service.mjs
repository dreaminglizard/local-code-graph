import { execFileSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { performance } from 'node:perf_hooks';
import { DatabaseSync } from 'node:sqlite';
import { cacheHome, findRoot, grammarURL, languages, projectKey } from './files.mjs';
import { openGraph, projects, lookupProject, forget, meta, locked } from './store.mjs';
import { synchronize } from './indexer.mjs';
import { Graph } from './graph.mjs';
import { membersOf,workspaceId } from './workspace.mjs';
import { jvmStatus } from './providers/jvm.mjs';
import { roslynHome } from './providers/roslyn.mjs';
import { goTool } from './providers/go.mjs';
import { rustTool } from './providers/rust.mjs';
import { disposeAll } from './resident.mjs';

export const version='1.4.7';
export const commands=new Set(['index','sync','shard','merge','snapshot','scip','overview','status','node','explore','evidence','read','peek','where','search','context','source','impact','affected','tests','refs','path','callers','callees','repos','doctor','forget','report']);
function changedFiles(root) {
  // No shell, hooks, external diff, textconv or repository-provided file-system monitor.
  const git=argv=>execFileSync('git',['-c','core.fsmonitor=false','-c','core.hooksPath=NUL','-C',root,...argv],{
    windowsHide:true,encoding:'utf8',timeout:90000,maxBuffer:8*1024*1024,
    env:{...process.env,GIT_NO_LAZY_FETCH:'1',GIT_OPTIONAL_LOCKS:'0',GIT_TERMINAL_PROMPT:'0',GIT_PAGER:'cat'},
    stdio:['ignore','pipe','pipe'],
  }).split('\0').filter(Boolean);
  const state=git(['status','--porcelain=v1','--no-renames','--untracked-files=all','--ignore-submodules=all','-z','--','.']);
  const prefix=fs.existsSync(path.join(root,'.git'))?'':git(['rev-parse','--show-prefix']).join('').trimEnd();
  return state.map(row=>row.slice(3)).filter(p=>p.startsWith(prefix)).map(p=>p.slice(prefix.length));
}
export function doctor() {
  const db=new DatabaseSync(':memory:');
  let sqlite;
  try { db.exec('CREATE VIRTUAL TABLE verify_fts USING fts5(name)');sqlite=db.prepare('SELECT sqlite_version() AS version').get().version; }
  finally {db.close();}
  const missing=languages.filter(lang=>!fs.existsSync(grammarURL(lang)));
  const runtime=jvmStatus(true);
  const available=id=>{
    try {return fs.existsSync(new URL(import.meta.resolve(id)));}
    catch(e){if(e.code==='ERR_MODULE_NOT_FOUND'||e.code==='ERR_PACKAGE_PATH_NOT_EXPORTED')return false;throw e;}
  };
  const detected={typescript:available('typescript'),pyright:available('pyright/langserver.index.js')&&available('pyright/dist/pyright-langserver.js'),
    javac:runtime.jdk,kotlin:runtime.kotlin,
    roslyn:!!roslynHome(),gotypes:!!goTool(),rust:!!rustTool()};
  for(const id of ['typescript','pyright'])if(!detected[id])missing.push(id);
  return {status:missing.length?'error':'ok',version,node:process.version,os:os.platform(),sqlite,fts5:true,
    cache:cacheHome(),languages,missing,detected,kotlin:runtime,storage:'local SQLite',transport:'stdio',
    metrics:process.env.LCG_METRICS==='0'?'disabled':'local aggregate counters only, 30 days',
    network:'no API, server socket or telemetry'};
}
export async function execute(command,args=[],opt={}) {
  const start=performance.now();
  for(let i=0;;i++) {
    try {return await query(command,args,opt);}
    catch(e) {
      if(!locked(e) || i>=5 || performance.now()-start>20000 || command==='forget') throw e;
      await new Promise(resolve=>setTimeout(resolve,35*2**i+Math.random()*35));
    }
  }
}
async function query(command,args,opt) {
  if(command==='health')return (await import('./health.mjs')).health();
  if(!commands.has(command)&&command!=='batch'&&command!=='export-scip') throw Error('Unknown command: '+command);
  if(command==='repos') return {status:'ok',command,projects:projects()};
  if(command==='doctor') return {command,...doctor()};
  if(opt.repo && opt.root) throw Error('Use either --repo or --root.');
  if(opt.include && !opt.root) throw Error('A multi-project query requires an explicit parent --root.');
  const begin=performance.now();
  const registered=opt.repo?lookupProject(opt.repo):null;
  if(command==='forget' && registered && !fs.existsSync(registered)){
    await disposeAll(registered);
    return {command,status:'ok',...forget(registered)};
  }
  const root=findRoot(registered||opt.root||process.cwd(),Boolean(opt.repo || opt.root));
  // Check the launch-time directory identity on every attempt, including
  // retries after SQLite contention. Do not follow a substituted directory.
  if(opt.boundDirectory){
    const {boundDirectory,...rest}=opt;
    const st=fs.statSync(root,{bigint:true});
    if(root!==opt.root||!st.isDirectory()||st.dev!==boundDirectory.dev||st.ino!==boundDirectory.ino)
      throw Error('Fixed project directory changed. Restart the MCP server.');
    opt=rest;
  }
  const members=membersOf(root,opt.include),identity=workspaceId(root,members);
  if(command==='forget'){
    await disposeAll(root);
    return {command,status:'ok',...forget(identity),root};
  }
  if(command==='shard'){
    if(args.length)throw Error('Use shard --part i/n --out file.lcgpart.');
    return (await import('./shards.mjs')).shard(root,{...opt,members});
  }
  if(command==='merge')opt={...opt,shards:args};
  const exporter=command==='export-scip'?await import('./scip-export.mjs'):null;
  if(exporter){
    if(args.length||!opt.out)throw Error('Use export-scip --out project.scip.');
    opt={...opt,verify:true};
  }
  if(command==='snapshot'){
    if(args.length)throw Error('Use snapshot --out sources.lcgmanifest.');
    return (await import('./scip.mjs')).snapshot(root,{...opt,members});
  }
  if(command==='scip'){
    if(opt.clear?(args.length||opt.manifest):args.length!==1)throw Error('Use scip index.scip [--manifest sources.lcgmanifest] or scip --clear.');
    opt={...opt,verify:true,scip:opt.clear?{clear:true}:{file:args[0],manifest:opt.manifest}};
  }
  if(command==='affected' && !args.length) {
    if(members.length) throw Error('Specify changed files for multi-project analysis.');
    args=changedFiles(root);
  }
  if(command==='affected' && args.length>5000) throw Error('Over 5,000 changed paths. Specify a smaller set.');
  // Syntax-only requests never evict or replace compiler analysis.
  const db=openGraph(identity,opt.mode==='fast');
  try {
    const {sync,data}=await synchronize(db,root,{...opt,members},()=>{
      if(exporter)return exporter.exportScip(db,opt.out,version);
      const graph=new Graph(db,root,opt);
      const scope=db.prepare('SELECT 1 FROM files LIMIT 1').get()?{}:{emptyIndex:true};
      if(command==='report') return graph.report(args.join(' '));
      if(command==='batch'){
        if(!Array.isArray(args)||!args.length||args.length>16)throw Error('Batch needs 1 to 16 queries.');
        const warnings=db.prepare("SELECT count(*) n FROM files WHERE diagnostic<>''").get().n;
        const results=args.map(({cmd,args:terms,opt:options})=>{
          if(!['evidence','peek','explore','node','context','search','read','source','path','callers','callees','refs','tests','impact'].includes(cmd))
            throw Error('Unsupported command in read batch.');
          try {
            const item=new Graph(db,root,options);
            item.sourceCache=graph.sourceCache;item.statements=graph.statements;
            return {command:cmd,...item.run(cmd,terms)};
          }catch(e){
            if(e.code||e.message.includes('changed'))throw e;
            return {command:cmd,status:'error',hint:String(e.message).slice(0,240)};
          }
        });
        return {status:results.some(x=>x.status==='error')?'partial':'ok',results,warnings,...scope,generation:Number(meta(db,'revision'))};
      }
      const result=graph.run(['merge','scip'].includes(command)?'index':command,args);
      const issues=db.prepare("SELECT count(*) n FROM files WHERE diagnostic<>''").get().n;
      return {
        ...result,...scope,...(issues && !result.diagnostics?{warnings:issues}:{}),
        generation:Number(meta(db,'revision')),
      };
    });
    return {command,root,...(members.length?{members}:{}),project:projectKey(identity).slice(0,12),...data,sync,
      timeMs:Math.round((performance.now()-begin)*10)/10};
  } finally { db.close(); }
}
