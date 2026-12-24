import path from 'node:path';
import { family } from './files.mjs';

const dir=path.posix.dirname;
const join=path.posix.join;
const base=path.posix.basename;
function group(map,key,value) {
  if(!map.has(key)) map.set(key,[]);
  map.get(key).push(value);
}
const one=items=>items?.length===1?items[0]:null;
const at=(f,l,c)=>f+'\0'+l+'@'+c;
const modKey=(k,f)=>k+'\0'+f;
const codeExt=/\.(?:[cm]?[jt]sx?|vue|py[wi]?|h|cc|cpp|cxx|hpp|c|java|kts?|cs|go|rs|php|rb|swift|dart|exs?|sol|css)$/i;
const stripped=f=>f.replace(codeExt,'');
const methods=new Set(['function','method','class','struct','variable','property','object','impl']);
function fileResolver(files,packages,root) {
  // Analyze a package directory without expanding the allow-list to its parent.
  // Never infer an unrelated prefix purely because the tail of an import fits.
  const rootPackage=root && files.has('__init__.py')?base(root.replaceAll('\\','/')):null;
  const index=new Map(),suffix=new Map(),exact=new Map();
  for(const f of files.values()) {
    const key=family(f.lang);
    exact.set(modKey(key,f.path),f.path);
    const stem=stripped(f.path);
    const names=new Set([stem]);
    if(/\/(?:__init__|index|mod)$/.test(stem)) names.add(dir(stem));
    for(const n of names) {
      group(index,modKey(key,n),f.path);
      const parts=n.split('/');
      for(let j=1;j<parts.length;j++) group(suffix,modKey(key,parts.slice(j).join('/')),f.path);
    }
  }
  return item=>{
    const lang=family(files.get(item.path).lang), spec=item.spec;
    const lookup=(name,tail=false)=>{
      name=path.posix.normalize(name);
      if(name==='..' || name.startsWith('../') || name.startsWith('/')) return;
      const hit=exact.get(modKey(lang,name));
      if(hit) return hit;
      name=stripped(name);
      return one(index.get(modKey(lang,name))) || (tail?one(suffix.get(modKey(lang,name))):null);
    };
    if(lang==='js') {
      if(packages && !spec.startsWith('.')) {
        const name=spec.split('/').slice(0,spec.startsWith('@')?2:1).join('/');
        const pkg=packages.get(name);
        if(pkg) {
          const sub=spec.slice(name.length+1);
          const targets=sub?[pkg.child+'/src/'+sub,pkg.child+'/'+sub]:pkg.roots;
          for(const file of targets) { const found=lookup(file); if(found)return found; }
        }
      }
      if(!spec.startsWith('.')) return null;
      return lookup(join(dir(item.path),spec));
    }
    if(lang==='python') {
      const dots=spec.match(/^\.+/)?.[0].length || 0;
      const target=spec.slice(dots).replaceAll('.','/');
      let prefix=dir(item.path);
      for(let i=1;i<dots;i++) prefix=dir(prefix);
      if(dots) return lookup(join(prefix,target,item.name==='*'?'':item.name)) || lookup(join(prefix,target));
      if(rootPackage && (target===rootPackage || target.startsWith(rootPackage+'/'))) {
        const rel=target.slice(rootPackage.length+1);
        if(!rel)return (item.name!=='*' && lookup(item.name)) || lookup('__init__');
        return lookup(rel) || (item.name!=='*' && lookup(join(rel,item.name)));
      }
      return lookup(target,true) || lookup(join(dir(item.path),target)) ||
        (item.name!=='*' && lookup(join(target,item.name),true));
    }
    if(lang==='rust') {
      const parts=spec.split('::');
      let folder=dir(item.path);
      if(parts[0]==='crate') {parts.shift();folder='src';}
      if(parts[0]==='self') parts.shift();
      while(parts[0]==='super') {folder=dir(folder);parts.shift();}
      return lookup(join(folder,...parts)) || lookup(parts.join('/'),true);
    }
    if(lang==='java' || lang==='kotlin') return lookup(spec.replaceAll('.','/'),true);
    if(lang==='go') return one([...files.keys()].filter(s=>s.endsWith('.go') && dir(s).split('/').at(-1)===base(spec) && !s.endsWith('_test.go')));
    return lookup(join(dir(item.path),spec)) || lookup(spec,true);
  };
}

export function relink(db,verified,packages,root,pending=[],scope=null) {
  const files=new Map(db.prepare('SELECT path,lang FROM files').all().map(f=>[f.path,f]));
  const lookup=fileResolver(files,packages,root);
  const byFile=new Map(), byName=new Map(), byId=new Map(), byCoord=new Map(), local=new Map();
  for(const s of db.prepare('SELECT * FROM symbols ORDER BY path,line,col,id').iterate()) {
    byId.set(s.id,s);
    group(byFile,s.path,s);
    if(s.kind==='file') continue;
    if(verified.entries.length)byCoord.set(at(s.path,s.line,s.col),s);
    group(local,modKey(s.path,s.name),s);
    group(byName,modKey(family(files.get(s.path).lang),s.name),s);
  }
  const imports=new Map();
  const updateImport=db.prepare('UPDATE imports SET target=? WHERE rowid=?');
  for(const m of db.prepare('SELECT rowid,* FROM imports').all()) {
    if(scope&&!scope.has(m.path))continue;
    let target=lookup(m) || null;
    if(files.get(m.path).lang==='kotlin' && m.name!=='*') {
      // Kotlin imports can name a top-level declaration or a nested object
      // member. The file name is not necessarily the name of either one.
      const matches=(byName.get(modKey('kotlin',m.name))||[]).filter(s=>{
        if(!m.spec.endsWith('.'+s.qual))return false;
        const pkg=m.spec.slice(0,-s.qual.length-1).replaceAll('.','/');
        return pkg && (dir(s.path)===pkg || dir(s.path).endsWith('/'+pkg));
      });
      if(matches.length===1) {m.resolved=matches[0];target=m.resolved.path;}
      else if(matches.length>1) {m.ambiguous=true;target=null;}
    }
    if(target!==m.target) updateImport.run(target,m.rowid);
    m.target=target;
    group(imports,m.path,m);
  }
  const semantic=new Map(),conflicts=new Set(),overlay=verified.reports?.find(r=>r.id==='scip');
  // javac and FIR return a span for the declaration (modifiers included).
  // Choose its identifier within those exact bounds. Never use a global
  // same-name fallback to certify an overload.
  function destination(e){
    if(!e.endLine)return byCoord.get(at(e.target,e.dline,e.dcol));
    const name=e.declaration==='<init>'?e.name:e.declaration;
    const options=local.get(modKey(e.target,name))||[];
    return options.find(s=>(s.line>e.dline||s.line===e.dline&&s.col>=e.dcol) &&
      (s.line<e.endLine||s.line===e.endLine&&s.col<e.endCol) && s.finish<=e.endLine);
  }
  for(const entry of verified.entries) {
    if(scope&&!scope.has(entry.file))continue;
    const target=entry.candidates?undefined:destination(entry);
    if(!target&&!entry.shadow&&!entry.candidates&&!entry.alias)continue;
    const key=at(entry.file,entry.line,entry.col);
    if(conflicts.has(key))continue;
    const existing=semantic.get(key);
    if(existing && entry.provider==='scip' && existing.entry.provider!=='scip'){
      const field=existing.target?.id===target?.id?'corroborated':'disagreements';
      if(overlay)overlay[field]=(overlay[field]||0)+1;
      continue; // Explicit external data cannot override a direct native binding.
    }
    if(existing&&existing.target?.id!==target?.id){
      semantic.delete(key);conflicts.add(key);
    }else if(!existing||entry.role==='call')semantic.set(key,{target,entry});
  }
  verified.conflicts=conflicts.size;
  if(scope){
    const remove=db.prepare("DELETE FROM refs WHERE src IN (SELECT id FROM symbols WHERE path=?) AND origin='checker'");
    const clear=db.prepare('DELETE FROM possible_calls WHERE src IN (SELECT id FROM symbols WHERE path=?)');
    const clearRefs=db.prepare('DELETE FROM possible_refs WHERE src IN (SELECT id FROM symbols WHERE path=?)');
    for(const file of scope){remove.run(file);clear.run(file);clearRefs.run(file);}
  }else db.exec("DELETE FROM refs WHERE origin='checker'; DELETE FROM possible_calls; DELETE FROM possible_refs");
  const possible=db.prepare('INSERT OR IGNORE INTO possible_calls(src,dst,line,col) VALUES(?,?,?,?)');
  const possibleRef=db.prepare('INSERT OR IGNORE INTO possible_refs(src,dst,line,col) VALUES(?,?,?,?)');
  function alternatives(entry,src){
    const insert=entry.role==='reference'?possibleRef:possible;
    for(const candidate of entry.candidates){
      const dst=destination(candidate);
      if(dst)insert.run(src,dst.id,entry.line,entry.col);
    }
  }
  const aliases=[];
  const update=db.prepare('UPDATE refs SET dst=?,confidence=? WHERE id=?');
  const add=db.prepare('INSERT INTO refs(src,kind,name,owner,line,col,dst,confidence) VALUES(?,?,?,?,?,?,?,?)');
  function assign(r,s,reason) {
    if(r.id===undefined)return add.run(r.src,r.kind,r.name,r.owner,r.line,r.col,s?.id??null,reason);
    if(r.dst!==(s?.id??null) || r.confidence!==reason) update.run(s?.id ?? null,reason,r.id);
  }
  const self=new Set(['this','self','cls','super','Self','me']);
  function match(r) {
    const source=byId.get(r.src);
    const file=source.path, lang=family(files.get(file).lang);
    const key=at(file,r.line,r.col);
    if(conflicts.has(key))return assign(r,null,'ambiguous');
    const checked=semantic.get(key);
    if(checked && (!checked.entry.role || (checked.entry.role==='call')===(r.kind==='call')) &&
       !(checked.entry.destructured && !checked.target && imports.get(file)?.some(b=>b.alias===r.name))) {
      semantic.delete(key);
      if(checked.entry.alias){
        const alias=destination(checked.entry.alias);
        if(alias)aliases.push([r.src,r.name,'reference',r.line,r.col,alias.id,'compiler']);
      }
      if(checked.entry.candidates){
        alternatives(checked.entry,r.src);
        return assign(r,null,checked.entry.candidates.length?'ambiguous':'unresolved');
      }
      return assign(r,checked.target,checked.target?(checked.entry.provider||'compiler'):'local');
    }
    const candidates=byName.get(modKey(lang,r.name)) || [];
    const named=(path,name)=>local.get(modKey(path,name)) || [];
    const sameFile=named(file,r.name);
    const imported=imports.get(file) || [];
    let current=source;
    const ownerChain=[];
    for(;current;current=byId.get(current.parent)) ownerChain.push(current);
    if(!r.owner || self.has(r.owner)) {
      for(const parent of ownerChain) {
        if(parent.kind==='file') break;
        const hit=one(sameFile.filter(s=>s.parent===parent.id));
        if(hit) return assign(r,hit,'scope');
        if(!r.owner && parent.name===r.name && ['function','method'].includes(parent.kind))
          return assign(r,parent,'scope');
      }
    }
    const binding=one(imported.filter(m=>m.alias===(r.owner || r.name)));
    if(binding) {
      if(binding.ambiguous)return assign(r,null,'ambiguous');
      if(!r.owner && binding.resolved)return assign(r,binding.resolved,'import');
      if(!binding.target) return assign(r,null,'external');
      const target=binding.target;
      let group=named(target,r.owner || ['*','default'].includes(binding.name)?r.name:binding.name);
      if(!r.owner && ['type','extends'].includes(r.kind)) {
        const declarations=group.filter(s=>['class','type','enum','struct','interface'].includes(s.kind));
        if(declarations.length) group=declarations;
      } else if(!r.owner && r.kind==='call' && group.some(s=>s.kind==='class')) {
        group=group.filter(s=>s.kind==='class');
      }
      if(r.owner && binding.name!=='*') {
        const narrow=group.filter(s=>s.qual.endsWith(binding.name+'.'+r.name));
        if(narrow.length) group=narrow;
      }
      if(!group.length && !r.owner && binding.name==='default')
        group=(byFile.get(target)||[]).filter(s=>s.kind!=='file' && byId.get(s.parent)?.kind==='file');
      if(group.length===1) return assign(r,group[0],'import');
      return assign(r,null,group.length?'ambiguous':'unresolved');
    }
    if(!r.owner) {
      const top=sameFile.filter(s=>byId.get(s.parent)?.kind==='file');
      if(top.length===1) return assign(r,top[0],'same-file');
      if(lang==='java' || lang==='kotlin' || lang==='go') {
        const sibling=candidates.filter(s=>dir(s.path)===dir(file) && byId.get(s.parent)?.kind==='file' &&
          (lang!=='java' || ['class','enum','interface'].includes(s.kind)));
        if(sibling.length===1) return assign(r,sibling[0],'package');
      }
      const wildcard=imported.filter(m=>m.target && (!m.alias || m.name==='*')).flatMap(m=>named(m.target,r.name));
      if(wildcard.length===1) return assign(r,wildcard[0],'import');
    }
    if(r.owner) {
      const qualified=candidates.filter(s=>s.qual.endsWith(r.owner+'.'+r.name));
      if(qualified.length===1) return assign(r,qualified[0],'qualified');
      // Never map an instance member like map.get() to an unrelated top-level get().
      const member=candidates.filter(s=>s.kind==='method');
      if(member.length===1) return assign(r,member[0],'guess');
      return assign(r,null,member.length?'ambiguous':'unresolved');
    }
    const plausible=r.kind==='call'?candidates.filter(s=>methods.has(s.kind)):candidates;
    if(plausible.length===1) return assign(r,plausible[0],'guess');
    return assign(r,null,plausible.length?'ambiguous':'unresolved');
  }
  // Resolve syntax edges in bounded pages so a full project isn't retained twice.
  if(scope){
    const rows=db.prepare('SELECT r.* FROM symbols s JOIN refs r ON r.src=s.id WHERE s.path=? ORDER BY r.id');
    for(const file of scope)for(const r of rows.all(file))match(r);
  }else{
    let next=0;
    const rows=db.prepare('SELECT * FROM refs WHERE id>? ORDER BY id LIMIT 4000');
    for(;;) {
      const page=rows.all(next);
      if(!page.length) break;
      for(const r of page) {match(r);next=r.id;}
    }
  }
  for(let i=0;i<pending.length;i++){
    const {ids,refs}=pending[i];
    pending[i]=null;
    for(const r of refs)match({src:ids[r.src],kind:r.kind,name:r.name,owner:r.owner,line:r.line,col:r.col});
  }
  const insert=db.prepare(`INSERT INTO refs(src,name,owner,kind,line,col,dst,confidence,origin)
    VALUES(?,?,'',?,?,?,?,?,'checker')`);
  for(const alias of aliases)insert.run(...alias);
  // Add references such as callbacks and object values even without a call expression.
  const scopes=new Map();
  for(const {entry:e,target} of semantic.values()) {
    const contingent=e.role==='reference'&&e.candidates?.length;
    if((!target&&!contingent)||e.shadow)continue;
    const list=byFile.get(e.file) || [];
    let state=scopes.get(e.file);
    if(!state){state={i:0,active:[]};scopes.set(e.file,state);}
    while(state.i<list.length) {
      const s=list[state.i];
      if(s.line>e.line || s.line===e.line && s.col>e.col) break;
      state.i++;state.active.push(s);
    }
    state.active=state.active.filter(s=>s.finish>=e.line);
    const src=state.active.at(-1);
    if(!src)continue;
    if(contingent){alternatives(e,src.id);continue;}
    if(src.id===target.id) continue;
    insert.run(src.id,e.name,e.role||'reference',e.line,e.col,target.id,e.provider||'compiler');
  }
}
