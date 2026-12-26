// Local counters only. Never persist RPC frames, identifiers, source content,
// project names, paths, query strings, error messages or client-supplied labels.
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { cacheHome,directory } from './files.mjs';

const counters=['calls','errors','empty','misses','ambiguous','partial','missingCompilers','diagnostics',
  'cached','writerWaits','under1s','under10s','under60s','over60s'];
const enabled=()=>process.env.LCG_METRICS!=='0';
const day=n=>new Date(Date.now()-n*86400000).toISOString().slice(0,10);
const clientLabel=name=>typeof name!=='string'?'other':/codex/i.test(name)?'codex':
  /antigravity/i.test(name)?'antigravity':'other';
const toolLabel=name=>['graph_explore','graph_status','graph_trace'].includes(name)?name:'other';

export function countCall(client,name,duration,reply,issue=false){
  if(!enabled())return;
  const parts=reply?.results||[reply];
  const rows=parts.flatMap(p=>p?.locations||[p]);
  const states=rows.map(p=>p?.status);
  const gaps=parts.flatMap(p=>p?.analysisGaps||p?.providers||[]);
  const flags={
    calls:true,errors:issue||states.includes('error'),
    empty:reply?.emptyIndex,misses:states.some(s=>s==='not-found'||s==='no-path'),
    ambiguous:states.includes('ambiguous'),partial:reply?.status==='partial'||rows.some(p=>p?.truncated||p?.searchLimited),
    missingCompilers:gaps.some(g=>g.state==='failed'||g.state==='limit'),
    diagnostics:gaps.some(g=>g.issues>0||g.state==='partial'),
    cached:reply?.sync?.cached,writerWaits:reply?.sync?.writerWaitMs>0,
    [duration<1000?'under1s':duration<10000?'under10s':duration<60000?'under60s':'over60s']:true
  };
  const file=path.join(directory(cacheHome()),'health.sqlite');
  if(fs.existsSync(file)&&!fs.lstatSync(file).isFile())throw Error('Unsafe health database');
  const db=new DatabaseSync(file,{allowExtension:false});
  try{
    db.exec('PRAGMA busy_timeout=1500; PRAGMA trusted_schema=OFF; BEGIN IMMEDIATE;');
    db.exec('CREATE TABLE IF NOT EXISTS daily(day TEXT,client TEXT,tool TEXT,'+
      counters.map(k=>k+' INTEGER NOT NULL').join(',')+', PRIMARY KEY(day,client,tool)) WITHOUT ROWID');
    db.prepare('DELETE FROM daily WHERE day<?').run(day(29));
    db.prepare('INSERT INTO daily(day,client,tool,'+counters.join(',')+') VALUES (?,?,?,'+
      counters.map(()=>'?').join(',')+') ON CONFLICT(day,client,tool) DO UPDATE SET '+
      counters.map(k=>k+'='+k+'+excluded.'+k).join(','))
      .run(day(0),clientLabel(client),toolLabel(name),...counters.map(k=>Number(!!flags[k])));
    db.exec('COMMIT');
  }finally{db.close();}
}
export function health(){
  const file=path.join(cacheHome(),'health.sqlite');
  const report={status:'ok',command:'health',enabled:enabled(),from:day(29),to:day(0),utc:true,totals:[],byDay:[]};
  if(!fs.existsSync(file))return report;
  if(!fs.lstatSync(file).isFile())throw Error('Unsafe health database');
  const db=new DatabaseSync(file,{readOnly:true,allowExtension:false});
  try{
    db.exec('PRAGMA busy_timeout=1500; PRAGMA trusted_schema=OFF; BEGIN');
    for(const [key,cols] of [['totals','client,tool'],['byDay','day,client,tool']]){
      report[key]=db.prepare('SELECT '+cols+','+counters.map(k=>'SUM('+k+') AS '+k).join(',')+
        ' FROM daily WHERE day BETWEEN ? AND ? GROUP BY '+cols+' ORDER BY '+cols).all(report.from,report.to);
    }
    return report;
  }finally{db.close();}
}
