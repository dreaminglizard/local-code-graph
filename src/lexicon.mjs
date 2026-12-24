export function words(value) {
  return value.replace(/([\p{Ll}\d])(\p{Lu})/gu,'$1 $2').replace(/([A-Z])([A-Z][a-z])/g,'$1 $2')
    .split(/[^\p{L}\p{N}]+/u).filter(Boolean);
}
export function stem(word) {
  let s=word.toLowerCase();
  if(s.length>=6) s=s.replace(/ies$/,'y').replace(/(ing|ed)$/,'');
  if(s.length>=5) s=s.replace(/([^s])s$/,'$1');
  if(s.length>=7) s=s.replace(/(?:ation|ator)$/,'at').replace(/tion$/,'t');
  if(s.length>=6 && /[atvczg]e$/.test(s)) s=s.slice(0,-1);
  if(s.length>=7 && s.startsWith('re') && s.endsWith('anc')) s=s.slice(2);
  return s;
}
export const majorKinds=new Set(['class','struct','interface','enum','type','object','namespace']);
function writeTerms(write,s,refs,imports){
  const principal=majorKinds.has(s.kind);
  const uses=refs+(principal?imports:0);
  const rank=(principal?20:s.kind==='function'?8:0)+Math.round(Math.log2(1+uses)*5)-
    (s.test?15:0)-(s.qual.includes('.')?4:0)-Math.min(10,Math.floor(s.name.length/6));
  const unique=new Set(words(s.name).map(stem).filter(t=>t.length>=2));
  for(const term of unique)write.run(term,s.id,rank);
}

// All unchanged origins keep their contributions. Count the old and new
// contributions of the actual relink scope, then recompute ranks only for
// destinations whose aggregate changed and for newly inserted declarations.
export function lexiconDelta(db,scope,changed){
  const oldPaths=[...changed].filter(([,data])=>!data.keep?.exact).map(([file])=>file);
  const refs=new Map(),imports=new Map();
  const fan=db.prepare(`SELECT r.dst AS id,count(*) AS n FROM symbols s CROSS JOIN refs r ON r.src=s.id
    WHERE s.path=? AND r.dst IS NOT NULL AND r.confidence<>'guess' GROUP BY r.dst`);
  const modules=db.prepare('SELECT target AS id,count(*) AS n FROM imports WHERE path=? AND target IS NOT NULL GROUP BY target');
  const count=sign=>{
    for(const file of scope){
      for(const {id,n} of fan.iterate(file))refs.set(id,(refs.get(id)||0)+sign*n);
      for(const {id,n} of modules.iterate(file))imports.set(id,(imports.get(id)||0)+sign*n);
    }
  };
  count(-1);
  const discard=db.prepare('DELETE FROM lexicon WHERE id IN (SELECT id FROM symbols WHERE path=?)');
  for(const p of oldPaths)discard.run(p);
  return ()=>{
    count(1);
    const targets=new Set();
    for(const [id,n] of refs)if(n)targets.add(id);
    const ids=db.prepare("SELECT id FROM symbols WHERE path=? AND kind<>'file'");
    const paths=new Set(oldPaths);
    for(const [p,n] of imports)if(n)paths.add(p);
    for(const p of paths)for(const {id} of ids.iterate(p))targets.add(id);
    const lookup=db.prepare(`SELECT id,path,kind,name,qual,test,
      (SELECT count(*) FROM refs WHERE dst=s.id AND confidence<>'guess') AS fan,
      (SELECT count(*) FROM imports WHERE target=s.path) AS deps
      FROM symbols s WHERE s.id=? AND s.kind<>'file'`);
    const remove=db.prepare('DELETE FROM lexicon WHERE id=?');
    const write=db.prepare('INSERT INTO lexicon(term,id,importance) VALUES(?,?,?)');
    for(const id of targets){
      const s=lookup.get(id);
      if(!s)continue;
      remove.run(id);
      writeTerms(write,s,s.fan,s.deps);
    }
  };
}
export function refreshLexicon(db) {
  // The inverted index keeps common directory names from dominating symbol search.
  db.exec(`
    CREATE TABLE IF NOT EXISTS lexicon (term TEXT NOT NULL, id INTEGER NOT NULL,
      importance INTEGER NOT NULL, PRIMARY KEY(term,id)) WITHOUT ROWID;
    DROP INDEX IF EXISTS lex_id;
    DROP INDEX IF EXISTS lex_rank;
    DELETE FROM lexicon;
  `);
  const write=db.prepare('INSERT INTO lexicon(term,id,importance) VALUES(?,?,?)');
  const fanin=new Map(db.prepare("SELECT dst,count(*) n FROM refs WHERE dst IS NOT NULL AND confidence<>'guess' GROUP BY dst").all().map(r=>[r.dst,r.n]));
  const dependencies=new Map(db.prepare("SELECT target,count(*) n FROM imports WHERE target IS NOT NULL GROUP BY target").all().map(r=>[r.target,r.n]));
  for(const s of db.prepare("SELECT id,path,kind,name,qual,test FROM symbols WHERE kind<>'file'").iterate()) {
    writeTerms(write,s,fanin.get(s.id)||0,dependencies.get(s.path)||0);
  }
  // SQLite can sort the compact index in bulk, instead of doing two separate
  // B-tree updates for each term in a freshly rebuilt lexicon.
  db.exec('CREATE INDEX lex_id ON lexicon(id); CREATE INDEX lex_rank ON lexicon(term,importance DESC,id);');
}
