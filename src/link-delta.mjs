import { digest } from './files.mjs';
import { meta, setMeta } from './store.mjs';

// A graph revision can change even when the tree-sitter outline is identical.
// Track the entire ordered list per *source* including conflicts, shadows,
// declaration spans, provider and role. Do this before replacing any IDs.
function fingerprints(entries){
  const values=new Map();
  let first=0;
  while(first<entries.length){
    const file=entries[first].file;
    let end=first+1;
    while(end<entries.length&&entries[end].file===file)end++;
    values.set(file,digest(JSON.stringify(entries.slice(first,end))));
    first=end;
  }
  return values;
}
function shape(rows){
  const names=new Map();
  for(const s of rows){
    if(s.kind==='file')continue;
    if(!names.has(s.name))names.set(s.name,[]);
    names.get(s.name).push([s.kind,s.qual,!!s.top]);
  }
  return new Map([...names].map(([k,v])=>[k,JSON.stringify(v)]));
}
// Retain a common declaration prefix only when its structure is identical.
// Position changes and appended or removed symbols still invalidate inbound
// compiler facts, lexical rankings and guesses like a full file replacement.
function reusableLayout(db,file,parsed){
  const old=db.prepare('SELECT * FROM symbols WHERE path=? ORDER BY id').all(file);
  const common=Math.min(old.length,parsed.symbols.length);
  if(!common||Math.abs(old.length-parsed.symbols.length)>64)return null;
  const moves=[];
  for(let i=0;i<common;i++){
    const a=old[i],b=parsed.symbols[i];
    if(a.name!==b.name||a.qual!==b.qual||a.kind!==b.kind||a.test!==b.test||
       a.parent!==(b.parent===null?null:old[b.parent]?.id))return null;
    if(a.line!==b.line||a.col!==b.col||a.finish!==b.end)moves.push(i);
  }
  const deps=db.prepare('SELECT spec,alias,name,line FROM imports WHERE path=? ORDER BY rowid').all(file);
  if(deps.length!==parsed.imports.length||deps.some((a,i)=>{
    const b=parsed.imports[i];
    return a.spec!==b.spec||a.alias!==b.alias||a.name!==b.name||a.line!==b.line;
  }))return null;
  return {ids:old.map(r=>r.id),common,moves,exact:!moves.length&&old.length===parsed.symbols.length};
}
function mark(db,changed,entries,previous,current,count){
  const files=new Set(changed.keys()),names=new Set();
  for(const [file,value] of previous)if(value!==current.get(file))files.add(file);
  for(const file of current.keys())if(!previous.has(file))files.add(file);
  if(changed.size){
    // Deleted SQLite symbols lose incoming edges by FK action, even when the
    // declaration has exactly the same name. Capture their sources first.
    const incoming=db.prepare(`SELECT DISTINCT src.path FROM symbols dst
      JOIN refs r ON r.dst=dst.id JOIN symbols src ON src.id=r.src WHERE dst.path=?`);
    const uncertain=db.prepare(`SELECT DISTINCT src.path FROM symbols dst
      JOIN possible_calls r ON r.dst=dst.id JOIN symbols src ON src.id=r.src WHERE dst.path=?`);
    const uncertainRefs=db.prepare(`SELECT DISTINCT src.path FROM symbols dst
      JOIN possible_refs r ON r.dst=dst.id JOIN symbols src ON src.id=r.src WHERE dst.path=?`);
    const dependents=db.prepare('SELECT DISTINCT path FROM imports WHERE target=?');
    const oldSymbols=db.prepare(`SELECT s.kind,s.name,s.qual,p.kind='file' AS top FROM symbols s
      LEFT JOIN symbols p ON p.id=s.parent WHERE s.path=? ORDER BY s.id`);
    for(const [file,version] of changed){
      const {parsed}=version;
      version.keep=reusableLayout(db,file,parsed);
      if(version.keep?.exact)continue;
      for(const r of incoming.iterate(file))files.add(r.path);
      for(const r of uncertain.iterate(file))files.add(r.path);
      for(const r of uncertainRefs.iterate(file))files.add(r.path);
      for(const r of dependents.iterate(file))files.add(r.path);
      const before=shape(oldSymbols.all(file));
      const after=shape(parsed.symbols.map(s=>({...s,top:parsed.symbols[s.parent]?.kind==='file'})));
      for(const [k,v] of before)if(after.get(k)!==v)names.add(k);
      for(const k of after.keys())if(!before.has(k))names.add(k);
    }
    // Includes formerly unresolved compiler positions. A new declaration
    // might now match an observation which never appeared in refs.
    const moved=path=>changed.has(path)&&!changed.get(path).keep?.exact;
    for(const e of entries)if(moved(e.target)||moved(e.alias?.target)||e.candidates?.some(c=>moved(c.target)))files.add(e.file);
    if(names.size>256)return null;
    if(names.size){
      // A newly unique or ambiguous global guess changes every syntax site
      // of that name. Named Kotlin imports can resolve by qualified name
      // without having had a file target, and aliases may differ at the site.
      const byName=db.prepare(`SELECT DISTINCT s.path FROM refs r JOIN symbols s ON s.id=r.src
        WHERE r.name=? COLLATE NOCASE AND r.origin='syntax'`);
      for(const k of names)for(const r of byName.iterate(k))files.add(r.path);
      for(const r of db.prepare('SELECT path,name FROM imports').iterate())if(names.has(r.name))files.add(r.path);
    }
  }
  return files.size<count*.7?files:null;
}

// A null scope is a complete relink. Never exclude a previously conflicted
// binding, a changed project layout or an externally managed SCIP overlay.
export function prepareLinks(db,changed,verified,eligible,count){
  const current=fingerprints(verified.entries);
  const saved=eligible&&!verified.scip&&meta(db,'scip')==='none'&&
    meta(db,'bindingConflicts')==='0'&&meta(db,'linkFacts');
  const scope=saved?mark(db,changed,verified.entries,new Map(JSON.parse(saved)),current,count):null;
  setMeta(db,'linkFacts',JSON.stringify([...current]));
  return scope;
}
