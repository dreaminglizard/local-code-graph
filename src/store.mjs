import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { directory, cacheHome, graphPath, legacyGraphPath, projectKey } from './files.mjs';
import { words,refreshLexicon } from './lexicon.mjs';

const schema=1;
function openDb(file) {
  directory(path.dirname(file));
  if(fs.existsSync(file) && fs.lstatSync(file).isSymbolicLink()) throw Error('Refusing symlinked database.');
  const db=new DatabaseSync(file,{enableForeignKeyConstraints:true,allowExtension:false});
  try {
    db.exec('PRAGMA busy_timeout=12000;');
    // A brand-new file may be opened by two agents before SQLite installs WAL.
    // Setting journal_mode can fail immediately on a lock upgrade, regardless of busy_timeout.
    for(let attempt=0;;attempt++) {
      try {
        if(db.prepare('PRAGMA journal_mode').get().journal_mode!=='wal') db.exec('PRAGMA journal_mode=WAL;');
        break;
      } catch(e) {
        if(!locked(e) || attempt>=9) throw e;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,Math.min(300,10*2**attempt)+Math.random()*15);
      }
    }
    db.exec('PRAGMA synchronous=NORMAL; PRAGMA temp_store=MEMORY; PRAGMA trusted_schema=OFF; PRAGMA cache_size=-32768;');
    return db;
  } catch(e){db.close();throw e;}
}
export const locked=e=>e?.code==='ERR_SQLITE_ERROR' && [5,6].includes(e.errcode&255);
// Coordinate expensive preparations separately from the graph's own WAL.
// OS locks disappear on process exit. Ordinary graph readers never wait on
// this file, and no source, PID or stale lock timestamp is stored in it.
export async function reserveBuilder(db){
  const main=db.prepare('PRAGMA database_list').all().find(row=>row.name==='main');
  if(!main?.file)return ()=>{};
  const file=main.file+'.builder';
  if(fs.existsSync(file)&&fs.lstatSync(file).isSymbolicLink())throw Error('Refusing linked build lock.');
  const gate=new DatabaseSync(file,{allowExtension:false});
  try{
    gate.exec('PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=0');
    const start=performance.now();
    for(let i=0;;i++){
      try {gate.exec('BEGIN IMMEDIATE');break;}
      catch(e){
        if(!locked(e))throw e;
        if(performance.now()-start>540000)throw Error('A different indexer is still working on this project.');
        await new Promise(resolve=>setTimeout(resolve,Math.min(600,35*(i+1))+Math.random()*25));
      }
    }
    return ()=>gate.close();
  }catch(e){gate.close();throw e;}
}
export const meta=(db,key)=>db.prepare('SELECT value FROM meta WHERE key=?').get(key)?.value;
export const setMeta=(db,key,value)=>db.prepare('INSERT OR REPLACE INTO meta(key,value) VALUES (?,?)').run(key,String(value));
export function transaction(db,fn,mode='IMMEDIATE') {
  db.exec('BEGIN '+mode);
  try {const result=fn();db.exec('COMMIT');return result;}
  catch(e) {if(db.isTransaction) db.exec('ROLLBACK'); throw e;}
}
// The legacy file can still have a live WAL. SQLite takes one consistent
// snapshot, including external SCIP observations and the last checked revision.
// Never rename, overwrite or attach the database used by an older MCP session.
function seedCheckedGraph(root,target){
  const source=legacyGraphPath(root);
  if(fs.existsSync(target)||!fs.existsSync(source))return;
  const stat=fs.lstatSync(source);
  if(!stat.isFile()||stat.isSymbolicLink())throw Error('Refusing linked legacy graph.');
  if(!stat.size)return;
  const prior=new DatabaseSync(source,{readOnly:true,allowExtension:false});
  try{
    prior.exec('PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=12000');
    const v=prior.prepare('PRAGMA user_version').get().user_version;
    if(!v)return;
    if(v!==schema||meta(prior,'project')!==projectKey(root))throw Error('Legacy cache identity or schema mismatch.');
    const stage=fs.mkdtempSync(path.join(path.dirname(target),'.lcg-migrate-'));
    const file=path.join(stage,'snapshot.sqlite');
    try{
      prior.prepare('VACUUM main INTO ?').run(file);
      // Exclusive atomic publication: another process may have opened and
      // updated its copy while this snapshot was being taken.
      try{fs.linkSync(file,target);}
      catch(e){if(e.code!=='EEXIST')throw e;}
    }finally{
      if(fs.existsSync(file))fs.unlinkSync(file);
      fs.rmdirSync(stage);
    }
  }finally{prior.close();}
}
export function openGraph(root,fast=false) {
  const file=graphPath(root,fast);
  if(!fast)seedCheckedGraph(root,file);
  return openGraphFile(root,file);
}
function openGraphFile(root,file){
  const db=openDb(file);
  try {
    const v=db.prepare('PRAGMA user_version').get().user_version;
    if(v!==0 && v!==schema) throw Error('Incompatible local cache. Use lcg forget to rebuild.');
    if(v===0) transaction(db,()=>{
      db.exec(`
        CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY,value TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS files(
          path TEXT PRIMARY KEY,lang TEXT NOT NULL,bytes INTEGER NOT NULL,stamp TEXT NOT NULL,
          hash TEXT NOT NULL,test INTEGER NOT NULL,diagnostic TEXT NOT NULL DEFAULT ''
        ) WITHOUT ROWID;
        CREATE TABLE IF NOT EXISTS symbols(
          id INTEGER PRIMARY KEY AUTOINCREMENT,path TEXT NOT NULL REFERENCES files(path) ON DELETE CASCADE,
          name TEXT NOT NULL,qual TEXT NOT NULL,kind TEXT NOT NULL,
          line INTEGER NOT NULL,col INTEGER NOT NULL,finish INTEGER NOT NULL,parent INTEGER,test INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS sy_path ON symbols(path,line,col);
        CREATE INDEX IF NOT EXISTS sy_name ON symbols(name COLLATE NOCASE);
        CREATE INDEX IF NOT EXISTS sy_qual ON symbols(qual COLLATE NOCASE);
        CREATE INDEX IF NOT EXISTS sy_parent ON symbols(parent);
        CREATE TABLE IF NOT EXISTS imports(
          path TEXT NOT NULL REFERENCES files(path) ON DELETE CASCADE,
          spec TEXT NOT NULL, alias TEXT NOT NULL,name TEXT NOT NULL,line INTEGER NOT NULL,
          target TEXT REFERENCES files(path) ON DELETE SET NULL
        );
        CREATE INDEX IF NOT EXISTS im_path ON imports(path);
        CREATE INDEX IF NOT EXISTS im_target ON imports(target);
        CREATE TABLE IF NOT EXISTS refs(
          id INTEGER PRIMARY KEY,src INTEGER NOT NULL REFERENCES symbols(id) ON DELETE CASCADE,
          name TEXT NOT NULL,owner TEXT NOT NULL,kind TEXT NOT NULL,line INTEGER NOT NULL,col INTEGER NOT NULL,
          dst INTEGER REFERENCES symbols(id) ON DELETE SET NULL,
          confidence TEXT NOT NULL DEFAULT 'unresolved',origin TEXT NOT NULL DEFAULT 'syntax'
        );
        CREATE INDEX IF NOT EXISTS ref_source ON refs(src,kind);
        CREATE INDEX IF NOT EXISTS ref_dest ON refs(dst,kind);
        CREATE INDEX IF NOT EXISTS ref_name ON refs(name COLLATE NOCASE);
        CREATE VIRTUAL TABLE IF NOT EXISTS search USING fts5(terms, tokenize='unicode61 remove_diacritics 2');
        PRAGMA user_version=${schema};
      `);
      setMeta(db,'project',projectKey(root));
    });
    if(meta(db,'project')!==projectKey(root)) throw Error('Cache identity mismatch. Refusing to read another project.');
    db.exec('CREATE TABLE IF NOT EXISTS layouts(path TEXT PRIMARY KEY REFERENCES files(path) ON DELETE CASCADE,outline TEXT NOT NULL) WITHOUT ROWID');
    db.exec('CREATE TABLE IF NOT EXISTS analysis(provider TEXT PRIMARY KEY,digest TEXT NOT NULL,data BLOB NOT NULL) WITHOUT ROWID');
    // Alternatives must not enter verified refs, ranking, SCIP or call totals.
    db.exec(`CREATE TABLE IF NOT EXISTS possible_calls(
      src INTEGER NOT NULL REFERENCES symbols(id) ON DELETE CASCADE,
      dst INTEGER NOT NULL REFERENCES symbols(id) ON DELETE CASCADE,
      line INTEGER NOT NULL,col INTEGER NOT NULL,PRIMARY KEY(src,dst,line,col)
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS possible_dst ON possible_calls(dst);
    CREATE TABLE IF NOT EXISTS possible_refs(
      src INTEGER NOT NULL REFERENCES symbols(id) ON DELETE CASCADE,
      dst INTEGER NOT NULL REFERENCES symbols(id) ON DELETE CASCADE,
      line INTEGER NOT NULL,col INTEGER NOT NULL,PRIMARY KEY(src,dst,line,col)
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS possible_ref_dst ON possible_refs(dst);`);
    if(meta(db,'lexicon')!=='1') transaction(db,()=>{
      if(meta(db,'lexicon')==='1') return;
      refreshLexicon(db);setMeta(db,'lexicon',1);
    });
    return db;
  }catch(e){db.close();throw e;}
}
function catalog() {
  const db=openDb(path.join(cacheHome(),'projects.sqlite'));
  try {db.exec(`CREATE TABLE IF NOT EXISTS projects(
    id TEXT PRIMARY KEY, root TEXT NOT NULL UNIQUE, label TEXT NOT NULL, updated TEXT NOT NULL,
    files INTEGER NOT NULL,symbols INTEGER NOT NULL
  );`);return db;} catch(e){db.close();throw e;}
}
export function register(root,stats) {
  const db=catalog();
  try {
    db.prepare(`INSERT OR REPLACE INTO projects(id,root,label,updated,files,symbols) VALUES(?,?,?,?,?,?)`)
      .run(projectKey(root),root,path.basename(root),stats.updated,stats.files,stats.symbols);
  } finally {db.close();}
}
export function projects() {
  const db=catalog();
  try { return db.prepare('SELECT id,label,root,updated,files,symbols FROM projects ORDER BY updated DESC').all()
    .filter(r=>stores(r.root).some(file=>fs.existsSync(file)))
    .map(r=>({...r,id:r.id.slice(0,12),available:fs.existsSync(r.root)})); }
  finally {db.close();}
}
export function lookupProject(spec) {
  if(!spec || typeof spec!=='string') throw Error('Specify a project name or project ID.');
  const found=projects().filter(p=>p.label===spec || (spec.length>=6 && p.id.startsWith(spec)));
  if(found.length!==1) throw Error('Use lcg repos to choose exactly one project ID.');
  return found[0].root;
}
const stores=root=>[legacyGraphPath(root),graphPath(root,true),graphPath(root)];
export function forget(root) {
  const copies=stores(root).filter(file=>fs.existsSync(file));
  if(!copies.length)return {removed:false,root};
  for(const file of copies)clearGraph(root,file);
  const c=catalog();
  try {c.prepare('DELETE FROM projects WHERE id=?').run(projectKey(root));}
  finally {c.close();}
  return {removed:true,root,description:'Index rows and catalog entry cleared. Source files untouched.'};
}
function clearGraph(root,file){
  const db=openGraphFile(root,file);
  try {
    db.exec('PRAGMA secure_delete=ON;');
    transaction(db,()=>{
      db.exec("DELETE FROM search; DELETE FROM lexicon; DELETE FROM files; DELETE FROM analysis; DELETE FROM meta WHERE key != 'project';");
      setMeta(db,'revision',Date.now());
    });
    db.exec("INSERT INTO search(search) VALUES('optimize'); VACUUM; PRAGMA wal_checkpoint(TRUNCATE);");
  } finally {db.close();}
}
export function prepareWriter(db) {
  const pending=[];
  const removeSearch=db.prepare('DELETE FROM search WHERE rowid IN (SELECT id FROM symbols WHERE path=?)');
  const removeFile=db.prepare('DELETE FROM files WHERE path=?');
  const fileInsert=db.prepare('INSERT INTO files(path,lang,bytes,stamp,hash,test,diagnostic) VALUES(?,?,?,?,?,?,?)');
  const symbolInsert=db.prepare('INSERT INTO symbols(path,name,qual,kind,line,col,finish,parent,test) VALUES(?,?,?,?,?,?,?,?,?)');
  const importInsert=db.prepare('INSERT INTO imports(path,spec,alias,name,line) VALUES(?,?,?,?,?)');
  const searchInsert=db.prepare('INSERT INTO search(rowid,terms) VALUES(?,?)');
  const restamp=db.prepare('UPDATE files SET stamp=? WHERE path=?');
  const saveLayout=db.prepare('INSERT INTO layouts(path,outline) VALUES(?,?)');
  function appendSymbols(f,result,ids){
    for(let i=ids.length;i<result.symbols.length;i++){
      const s=result.symbols[i];
      const id=symbolInsert.run(f.path,s.name,s.qual,s.kind,s.line,s.col,s.end,s.parent===null?null:ids[s.parent],s.test).lastInsertRowid;
      ids.push(id);
      const text=s.kind==='file'?f.path:s.qual;
      searchInsert.run(id,text+' '+words(text).join(' ')+' '+(s.kind==='file'?'':words(f.path).join(' ')));
    }
  }
  // Preserve a syntax row only if its entire source-side tuple matches.
  // relink still checks its destination, role, confidence and any shadows.
  function replaceRefs(file,ids,refs){
    const identity=(id,r)=>JSON.stringify([id,r.kind,r.name,r.owner,r.line,r.col]);
    const prev=new Map(),insert=[],remove=[];
    const rows=db.prepare(`SELECT r.id,r.src,r.kind,r.name,r.owner,r.line,r.col FROM symbols s
      JOIN refs r ON r.src=s.id WHERE s.path=? AND r.origin='syntax'`);
    for(const r of rows.iterate(file)){
      const key=identity(r.src,r);
      if(prev.has(key))remove.push(r.id);
      else prev.set(key,r.id);
    }
    for(const r of refs)if(!prev.delete(identity(ids[r.src],r)))insert.push(r);
    if(remove.length||prev.size){
      const del=db.prepare('DELETE FROM refs WHERE id=?');
      for(const id of remove)del.run(id);
      for(const id of prev.values())del.run(id);
    }
    if(insert.length)pending.push({ids,refs:insert});
  }
  return {
    pending,
    remove(file) {removeSearch.run(file);removeFile.run(file);},
    touch(f) {restamp.run(f.stamp,f.path);},
    replaceBody(f,result,{ids,common,moves}) {
      db.prepare('UPDATE files SET stamp=?,bytes=?,hash=?,diagnostic=? WHERE path=?')
        .run(f.stamp,f.bytes,f.hash,result.diagnostic,f.path);
      db.prepare('INSERT OR REPLACE INTO layouts(path,outline) VALUES(?,?)').run(f.path,f.outline);
      if(ids.length>common){
        const delText=db.prepare('DELETE FROM search WHERE rowid=?');
        const delSymbol=db.prepare('DELETE FROM symbols WHERE id=?');
        for(const id of ids.splice(common)){delText.run(id);delSymbol.run(id);}
      }
      if(moves.length){
        const move=db.prepare('UPDATE symbols SET line=?,col=?,finish=? WHERE id=?');
        for(const i of moves){const s=result.symbols[i];move.run(s.line,s.col,s.end,ids[i]);}
      }
      appendSymbols(f,result,ids);
      replaceRefs(f.path,ids,result.refs);
    },
    add(f,result) {
      fileInsert.run(f.path,f.lang,f.bytes,f.stamp,f.hash,f.test,result.diagnostic);
      if(f.outline) saveLayout.run(f.path,f.outline);
      const ids=[];
      appendSymbols(f,result,ids);
      // Resolve new references before insertion. Their final destination and
      // confidence can be written once after all definitions have IDs.
      if(result.refs.length)pending.push({ids,refs:result.refs});
      for(const m of result.imports) importInsert.run(f.path,m.spec,m.alias,m.name,m.line);
    }
  };
}
export function stats(db) {
  const row=db.prepare(`SELECT (SELECT COUNT(*) FROM files) files,
    (SELECT COUNT(*) FROM symbols WHERE kind<>'file') symbols,
    (SELECT COUNT(*) FROM refs WHERE dst IS NOT NULL) edges,
    (SELECT COUNT(*) FROM refs WHERE dst IS NOT NULL AND kind='call') calls,
    (SELECT COUNT(*) FROM refs WHERE dst IS NULL AND kind='call') unlinkedCalls,
    (SELECT COUNT(*) FROM imports WHERE target IS NOT NULL) imports,
    (SELECT COUNT(*) FROM files WHERE diagnostic<>'') warnings`).get();
  return {...row,updated:meta(db,'updated'),checker:meta(db,'checker'),mode:meta(db,'mode'),providers:JSON.parse(meta(db,'providers')||'[]'),
    bindingConflicts:Number(meta(db,'bindingConflicts')||0),scip:meta(db,'mode')==='fast'?'off':meta(db,'scip')||'none',
    languages:db.prepare('SELECT lang,COUNT(*) AS files FROM files GROUP BY lang ORDER BY files DESC,lang').all(),
    confidence:Object.fromEntries(db.prepare('SELECT confidence,COUNT(*) AS n FROM refs GROUP BY confidence').all().map(r=>[r.confidence,r.n])),
    diagnostics:db.prepare("SELECT path,diagnostic FROM files WHERE diagnostic<>'' ORDER BY path LIMIT 20").all()};
}
