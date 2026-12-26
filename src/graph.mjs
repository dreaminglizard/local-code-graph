import { stats } from './store.mjs';
import { rank, context } from './rank.mjs';
import { decode, safeRead, digest, relativePath, toPosix } from './files.mjs';
import { attachEvidence, pathSites, readPage } from './evidence.mjs';

export function integer(value,def,min,max,key='value') {
  if(value===undefined || value===null) return def;
  const n=Number(value);
  if(!Number.isSafeInteger(n) || n<min || n>max) throw Error(`${key} must be an integer between ${min} and ${max}.`);
  return n;
}
const esc=s=>s.replace(/[\\%_]/g,'\\$&');
const slim=s=>({id:s.id,name:s.qual,kind:s.kind,file:s.path,line:s.line,column:s.col,end:s.finish,...(s.test?{test:true}:{})});
const relation=r=>({from:r.fromId,to:r.toId,kind:r.relation,confidence:r.confidence,file:r.site,line:r.atLine,column:r.atCol});
const readKinds=new Set(['callers','callees','refs','impact','tests','path','affected']);
export const verifiedProviders=Object.freeze(['compiler','pyright','javac','kotlin','roslyn','gotypes','rust']);
export const verifiedFilter="r.confidence IN ('"+verifiedProviders.join("','")+"')";
export class Graph {
  constructor(db,root,opt={}) {
    this.db=db;this.root=root;this.opt=opt;
    this.limit=integer(opt.limit,8,1,100,'limit');
    this.depth=integer(opt.depth,3,1,20,'depth');
    this.lines=integer(opt.lines,20,0,200,'lines');
    this.file=opt.file ? relativePath(root,opt.file) : null;
    this.sourceCache=new Map();
    this.statements=new Map();
    this.filter=opt.strict?verifiedFilter:opt.guesses?'1':"r.confidence<>'guess'";
    this.budget=integer(opt.budget,400,4,4000,'budget');
  }
  stmt(sql) { if(!this.statements.has(sql)) this.statements.set(sql,this.db.prepare(sql));return this.statements.get(sql); }
  fileSymbol(p) {return this.stmt("SELECT * FROM symbols WHERE path=? AND kind='file'").get(p);}
  byId(id) {return this.stmt('SELECT * FROM symbols WHERE id=?').get(id);}
  diagnostics(s){
    if(!/\.(?:java|kt|cs|go)$/i.test(s.path))return [];
    const data=this.stmt("SELECT value FROM meta WHERE key='providers'").get()?.value;
    return JSON.parse(data||'[]').flatMap(p=>p.diagnostics||[]).filter(d=>d.file===s.path&&d.line>=s.line&&d.line<=s.finish);
  }
  // Resolve an explicit location or a symbol without silently choosing a same-named declaration.
  exact(query) {
    if(typeof query!=='string' || !query.trim() || query.length>2000) throw Error('Supply a symbol, path, file:line or short search query.');
    const q=query.trim();
    if(/^@\d+$/.test(q)) {
      const s=this.byId(Number(q.slice(1)));
      return s && (!this.file || s.path===this.file)?[s]:[];
    }
    const loc=q.match(/^(.+?):(\d+)(?::(\d+))?$/);
    if(loc || /[/\\]|\.[A-Za-z0-9]{1,8}$/.test(q)) {
      const rel=relativePath(this.root,loc?loc[1]:q);
      const file=this.fileSymbol(rel);
      if(file && (!this.file || this.file===rel)) {
        if(!loc) return [file];
        const line=Number(loc[2]);
        if(line<1 || line>file.finish) return [];
        const args=[rel,line,line];
        let condition='';
        if(loc[3]) {condition=' AND (line<>? OR col<=?)';args.push(line,Number(loc[3]));}
        const hit=this.stmt(`SELECT * FROM symbols WHERE path=? AND line<=? AND finish>=? AND kind<>'file'${condition}
          ORDER BY (finish-line),line DESC,col DESC LIMIT 1`).get(...args);
        return [hit||file];
      }
    }
    const cond=this.file?' AND path=?':'';
    const args=this.file?[this.file]:[];
    const found=this.stmt(`SELECT * FROM symbols WHERE (qual=? COLLATE NOCASE OR name=? COLLATE NOCASE) AND kind<>'file'${cond}
      ORDER BY (qual=? OR name=?) DESC,(qual=?) DESC,test,path,line,col LIMIT 101`).all(q,q,...args,q,q,q);
    const exact=found.filter(s=>s.name===q || s.qual===q);
    return exact.length?exact:found;
  }
  search(query) {
    const exact=this.exact(query).filter(s=>!this.opt.kind || s.kind===this.opt.kind);
    if(exact.length) return {exact:true,rows:exact};
    const q=query.trim();
    const extra=this.file?' AND s.path=?':'';
    const args=this.file?[this.file]:[];
    let rows=rank(this,q);
    if(!rows.length && q.length>=2 && q.length<=100) {
      const needle='%'+esc(toPosix(q))+'%';
      rows=this.stmt(`SELECT s.* FROM symbols s WHERE (s.qual LIKE ? ESCAPE '\\' OR
        (s.kind='file' AND s.path LIKE ? ESCAPE '\\'))${extra} ORDER BY length(s.name),s.test,s.path,s.line LIMIT 101`)
        .all(needle,needle,...args);
    }
    return {exact:false,rows:rows.filter(s=>!this.opt.kind || s.kind===this.opt.kind)};
  }
  context(hits,maximum=80) {return context(this,hits,maximum);}
  // A location can still be ambiguous (e.g. variable vs. function). Keep
  // every choice and the ambiguous status. Only offer the single explicitly
  // declared function as a labeled excerpt, never as the selected symbol.
  implementation(rows){
    if(!this.lines||rows.length<2||rows.length>this.limit||rows.length>=101)return;
    const code=rows.filter(n=>['function','method','constructor'].includes(n.kind));
    if(code.length!==1||rows.some(n=>!['function','method','constructor','variable','type','property','interface'].includes(n.kind)))return;
    const f=code[0];
    return {...slim(f),source:this.slice(f,f.line,this.opt.lines===undefined?96:this.lines)};
  }
  pick(query,opt={}) {
    const hits=this.exact(query);
    if(hits.length===1) return {node:hits[0]};
    const suggestions=(hits.length?hits:this.search(query).rows).slice(0,this.limit).map(slim);
    return {problem:{status:hits.length?'ambiguous':'not-found',query,choices:suggestions,
      hint:hits.length?'Choose a file with --file, a qualified name or file:line.':'No exact symbol. Check suggestions or use explore. Use source search for unsupported code.',
      ...opt}};
  }
  sourceLines(s) {
    const info=this.stmt('SELECT hash FROM files WHERE path=?').get(s.path);
    if(!info) throw Error('Unknown source file.');
    if(!this.sourceCache.has(s.path)) {
      const raw=safeRead(this.root,s.path);
      if(digest(raw)!==info.hash) throw Error('Source changed after indexing. Retry the query or run lcg sync --verify.');
      this.sourceCache.set(s.path,decode(raw).split(/\r\n|\n|\r/));
    }
    return this.sourceCache.get(s.path);
  }
  slice(s,start=s.line,limit=this.lines) {
    if(!limit) return undefined;
    const lines=this.sourceLines(s);
    const finish=Math.min(s.finish,lines.length,start+limit-1);
    const text=[];
    let clipped=false,chars=0;
    for(let i=start;i<=finish;i++) {
      let line=lines[i-1];
      if(line.length>800) {line=line.slice(0,800)+' …';clipped=true;}
      if(chars+line.length>12000) {clipped=true;break;}
      chars+=line.length;text.push(i+' | '+line);
    }
    return {start,end:start+text.length-1,truncated:clipped || finish<s.finish,text:text.join('\n')};
  }
  // Keep the cheap query for an ordinary adjacency list. If it fills the
  // page, bound distinct neighbors instead of raw call sites. Ranking and
  // multiplicity are computed over every site before applying that bound.
  neighborPage(sql,order,params,max,distinct){
    const plain=this.stmt(`SELECT * FROM (${sql}) ORDER BY ${order} LIMIT ?`)
      .all(...params,max+1);
    if(plain.length<=max)return plain;
    const keys=distinct?'id':'id,relation';
    const totals=distinct?'':', count(*) OVER () AS groupsCount, sum(multiplicity) OVER () AS groupsSites';
    return this.stmt(`SELECT *${totals} FROM (
      SELECT v.*,row_number() OVER (PARTITION BY ${keys} ORDER BY ${order}) AS ordinal,
        count(*) OVER (PARTITION BY ${keys}) AS multiplicity FROM (${sql}) v
      ) WHERE ordinal=1 ORDER BY ${order} LIMIT ?`).all(...params,max+1);
  }
  neighbors(s,direction,callsOnly=false,max=200,distinct=false) {
    const inbound=direction==='in';
    const key=inbound?'dst':'src',dest=inbound?'src':'dst';
    if(s.kind==='file') {
      const core=inbound?'d.path':'u.path', other=inbound?'u.path':'d.path';
      let mod=`SELECT f.*,r.src as fromId,r.dst as toId,r.kind as relation,r.confidence,u.path as site,
        r.line as atLine,r.col as atCol FROM refs r JOIN symbols u ON r.src=u.id
        JOIN symbols d ON r.dst=d.id JOIN symbols f ON f.path=${other} AND f.kind='file'
        WHERE ${core}=? AND ${other}<>${core} AND ${this.filter}${callsOnly?" AND r.kind='call'":''}`;
      const params=[s.path];
      if(!callsOnly && !this.opt.strict) {
        const alias=inbound?'m.path':'m.target', match=inbound?'m.target':'m.path';
        mod+=` UNION ALL SELECT f.*,u.id AS fromId,d.id AS toId,'import' AS relation,'import' AS confidence,
          m.path AS site,m.line AS atLine,1 AS atCol FROM imports m
          JOIN symbols f ON f.path=${alias} AND f.kind='file'
          JOIN symbols u ON u.path=m.path AND u.kind='file'
          JOIN symbols d ON d.path=m.target AND d.kind='file'
          WHERE ${match}=? AND m.target<>m.path`;
        params.push(s.path);
      }
      return this.neighborPage(mod,"(relation='import'),atLine,atCol,path,fromId,toId",params,max,distinct);
    }
    const sql=`SELECT n.*,r.src AS fromId,r.dst AS toId,r.kind AS relation,r.confidence,u.path AS site,
      r.line AS atLine,r.col AS atCol FROM refs r JOIN symbols n ON r.${dest}=n.id JOIN symbols u ON r.src=u.id
      WHERE r.${key}=? AND r.dst IS NOT NULL AND ${this.filter} ${callsOnly?"AND r.kind='call'":''}`;
    return this.neighborPage(sql,"(confidence='guess'), (relation<>'call'),test,path,atLine,atCol,id",[s.id],max,distinct);
  }
  hasAlternatives(kind='call'){
    if(kind==='reference')return this.refAlternatives??=Number(this.stmt("SELECT value FROM meta WHERE key='possibleReferences'").get()?.value)>0;
    return this.alternatives??=Number(this.stmt("SELECT value FROM meta WHERE key='possibleCalls'").get()?.value)>0;
  }
  alternativesOf(s,direction,max,kind='call'){
    if(!this.hasAlternatives(kind))return [];
    const ref=kind==='reference';
    const incoming=direction==='in',source=incoming?'d':'u',other=incoming?'u':'d';
    const file=s.kind==='file';
    const sql=`SELECT ${file?'f':other}.*,r.src AS fromId,r.dst AS toId,'${ref?'reference':'call'}' AS relation,
      'possible' AS confidence,u.path AS site,r.line AS atLine,r.col AS atCol
      FROM ${ref?'possible_refs':'possible_calls'} r JOIN symbols u ON r.src=u.id JOIN symbols d ON r.dst=d.id
      ${file?"JOIN symbols f ON f.path="+other+".path AND f.kind='file'":''}
      WHERE ${source}.${file?'path=? AND u.path<>d.path':'id=?'}`;
    const rows=this.neighborPage(sql,'test,path,atLine,atCol,line,col,id',[file?s.path:s.id],max,true);
    if(rows.length<2||rows[0].multiplicity!==undefined)return rows;
    // The small-page branch did not need SQL window functions. Group its
    // candidate sites as well so the caller gets the same shape at any limit.
    const unique=new Map();
    for(const row of rows){
      const item=unique.get(row.id);
      if(item)item.multiplicity++;
      else unique.set(row.id,{...row,multiplicity:1});
    }
    return [...unique.values()];
  }
  related(s,dir,callsOnly=false,max=this.limit) {
    const rows=this.neighbors(s,dir,callsOnly,Math.max(max*8,200));
    const chosen=new Map();
    for(const row of rows) {
      const key=row.id+':'+row.relation;
      if(!chosen.has(key)) chosen.set(key,{...slim(row),via:relation(row),sites:row.multiplicity||1});
      else chosen.get(key).sites+=row.multiplicity||1;
    }
    const items=[...chosen.values()].slice(0,max);
    const omitted=(rows[0]?.groupsCount??chosen.size)-items.length;
    if(!omitted)return {items,more:false};
    const total=rows[0]?.groupsSites??rows.length;
    return {items,more:true,omitted,omittedSites:total-items.reduce((n,r)=>n+r.sites,0)};
  }
  children(s,limit=this.limit) {
    return this.stmt("SELECT * FROM symbols WHERE parent=? ORDER BY line,col LIMIT ?").all(s.id,limit).map(slim);
  }
  inspect(s,includeSource=true) {
    const data={...slim(s)};
    for(const [dir,key,kind] of [['out','possibleCallees','call'],['in','possibleCallers','call'],
        ['out','possibleReferences','reference'],['in','possibleReferrers','reference']]){
      const rows=this.alternativesOf(s,dir,this.limit,kind);
      if(rows.length)data[key]=rows.slice(0,this.limit).map(r=>({...slim(r),via:relation(r),sites:r.multiplicity||1}));
      if(rows.length>this.limit)data[key+'More']=true;
    }
    if(s.kind==='file') {
      const children=this.children(s,this.limit+1);
      data.definitions=children.slice(0,this.limit);
      if(children.length>this.limit)data.definitionsMore=true;
      data.dependents=this.related(s,'in');
      data.dependencies=this.related(s,'out');
    } else {
      data.callers=this.related(s,'in',true);
      data.callees=this.related(s,'out',true);
      const members=this.children(s,this.limit+1);
      if(members.length) data.members=members.slice(0,this.limit);
      if(members.length>this.limit)data.membersMore=true;
      const other=this.stmt(`SELECT u.*,r.src as fromId,r.dst as toId,r.kind as relation,r.confidence,u.path as site,
        r.line as atLine,r.col as atCol FROM refs r JOIN symbols u ON u.id=r.src
        WHERE r.dst=? AND r.kind<>'call' AND ${this.filter} ORDER BY u.path,r.line LIMIT ?`).all(s.id,this.limit+1);
      if(other.length) data.references=other.slice(0,this.limit).map(r=>({...slim(r),via:relation(r)}));
      if(other.length>this.limit)data.referencesMore=true;
      const unknown=this.stmt(`SELECT name,owner,line,confidence FROM refs r
        WHERE src=? AND kind='call' AND (dst IS NULL OR NOT (${this.filter})) ORDER BY line,col LIMIT ?`).all(s.id,this.limit+1);
      if(unknown.length) {data.unverified=unknown.slice(0,this.limit);data.unverifiedMore=unknown.length>this.limit;}
    }
    const diagnostics=this.diagnostics(s);
    if(diagnostics.length)data.compilerDiagnostics=diagnostics;
    if(includeSource && this.lines) data.source=this.slice(s);
    return data;
  }
  // A simple exact lookup need not traverse the dependency graph. Keep the
  // same source window as the detailed view and never pick an ambiguous hit.
  preview(s,callers) {
    const data=slim(s);
    if(this.lines)data.source=this.slice(s);
    if(callers && s.kind!=='file') data.callers=this.related(s,'in',true,Math.min(2,this.limit));
    return data;
  }
  walk(roots,direction,{callsOnly=false,goal=null,depth=this.depth,withMembers=false,alternatives=false}={}) {
    const queue=roots.map(s=>({s,d:0}));
    const seen=new Map(roots.map(s=>[s.id,{...slim(s),distance:0}]));
    let truncated=false, examined=0;
    for(let i=0;i<queue.length && !seen.has(goal?.id);i++) {
      const {s,d}=queue[i];
      if(d>=depth) continue;
      const max=this.budget;
      const rows=this.neighbors(s,direction,callsOnly,max,true);
      if(alternatives)rows.push(...this.alternativesOf(s,direction,max));
      if(alternatives&&!callsOnly)rows.push(...this.alternativesOf(s,direction,max,'reference'));
      if(rows.length>max) truncated=true;
      if(withMembers && ['class','struct','interface','object','impl','namespace'].includes(s.kind)) {
        const members=this.stmt('SELECT * FROM symbols WHERE parent=? ORDER BY path,line,col LIMIT ?').all(s.id,max+1);
        if(members.length>max)truncated=true;
        for(const m of members) rows.push({...m,fromId:s.id,toId:m.id,relation:'member',confidence:'scope',site:s.path,atLine:m.line,atCol:m.col});
      }
      const adjacent=new Set();
      for(const row of rows) {
        if(adjacent.has(row.id))continue;
        adjacent.add(row.id);
        if(++examined>this.budget*25) {truncated=true;break;}
        if(seen.has(row.id)) continue;
        if(seen.size>=this.budget) {truncated=true;break;}
        seen.set(row.id,{...slim(row),via:relation(row),previous:s.id,distance:d+1});
        queue.push({s:row,d:d+1});
        if(row.id===goal?.id) break;
      }
      if(examined>this.budget*25 || seen.size>=this.budget) {truncated=true;break;}
    }
    return {seen,truncated};
  }
  // Look up exact edges before expanding a wide frontier. Ranking follows
  // neighbors(), so the first occurrence is stable even when a call repeats.
  shortRoute(a,z,depth){
    if(a.id===z.id||a.kind==='file'||z.kind==='file'||this.opt.budget!==undefined)return null;
    const edge=(from,to,e)=>({from:from.id,to:to.id,file:from.path,line:e.line,column:e.col,
      kind:'call',confidence:e.confidence});
    const start={...slim(a),distance:0};
    const direct=this.stmt(`SELECT r.line,r.col,r.confidence FROM refs r
      WHERE r.src=? AND r.kind='call' AND r.dst=? AND ${this.filter}
      ORDER BY (r.confidence='guess'),r.line,r.col LIMIT 1`).get(a.id,z.id);
    if(direct)return [start,{...slim(z),distance:1,previous:a.id,via:edge(a,z,direct)}];
    if(depth<2)return null;
    const targetFilter=this.filter.replaceAll('r.','t.');
    const hit=this.stmt(`SELECT s.*,r.line AS siteA,r.col AS colA,r.confidence AS confA,
      t.line AS siteB,t.col AS colB,t.confidence AS confB
      FROM refs r JOIN symbols s ON s.id=r.dst JOIN refs t ON t.src=s.id
      WHERE r.src=? AND t.dst=? AND r.kind='call' AND t.kind='call'
      AND ${this.filter} AND ${targetFilter} AND s.kind<>'file'
      ORDER BY (r.confidence='guess'),s.test,s.path,r.line,r.col,(t.confidence='guess'),t.line,t.col LIMIT 1`).get(a.id,z.id);
    if(!hit)return null;
    return [start,
      {...slim(hit),distance:1,previous:a.id,via:edge(a,hit,{line:hit.siteA,col:hit.colA,confidence:hit.confA})},
      {...slim(z),distance:2,previous:hit.id,via:edge(hit,z,{line:hit.siteB,col:hit.colB,confidence:hit.confB})}];
  }
  detail(command,query,to) {
    const pick=this.pick(query);
    if(pick.problem){
      if(command==='node'&&this.opt.focus&&pick.problem.status==='ambiguous')
        pick.problem.implementation=this.implementation(this.exact(query));
      return pick.problem;
    }
    const target=pick.node;
    if(command==='node') return {status:'ok',symbol:this.inspect(target)};
    if(command==='path') {
      const other=new Graph(this.db,this.root,{...this.opt,file:this.opt.toFile});
      other.statements=this.statements;
      let dest=other.pick(to,{at:'destination'});
      if(dest.problem?.status==='ambiguous'&&other.file){
        // An explicitly scoped path can distinguish a function from a
        // namesake property only when the caller has a unique native binding.
        const resolved=this.stmt(`SELECT DISTINCT s.* FROM refs r JOIN symbols s ON s.id=r.dst
          WHERE r.src=? AND r.kind='call' AND s.path=? AND (s.name=? OR s.qual=?)
          AND ${verifiedFilter} LIMIT 2`).all(target.id,other.file,to,to);
        if(resolved.length===1)dest={node:resolved[0],resolution:'Unique compiler-bound call in the selected file'};
      }
      if(dest.problem) return dest.problem;
      const depth=this.opt.depth?this.depth:8;
      const quick=this.shortRoute(target,dest.node,depth);
      if(quick)return {status:'ok',from:slim(target),to:slim(dest.node),route:quick,resolution:dest.resolution,
        callSites:pathSites(this,quick),truncated:false,visited:quick.length,depth};
      const options={callsOnly:true,goal:dest.node,depth};
      const {seen,truncated}=this.walk([target],'out',options);
      const collect=nodes=>{
        const path=[];
        for(let n=nodes.get(dest.node.id);n;n=nodes.get(n.previous))path.unshift(n);
        return path;
      };
      const route=collect(seen);
      const alternatives={};
      if(!route.length&&this.hasAlternatives()){
        const search=this.walk([target],'out',{...options,alternatives:true});
        const possible=collect(search.seen);
        if(possible.some(n=>n.via?.confidence==='possible'))alternatives.possibleRoute=possible;
        if(search.truncated)alternatives.possibleTruncated=true;
      }
      return {status:route.length?'ok':'no-path',from:slim(target),to:slim(dest.node),route,resolution:dest.resolution,
        callSites:pathSites(this,route),truncated,visited:seen.size,depth,...alternatives};
    }
    const incoming=command!=='callees';
    const direct=['callers','callees','refs'].includes(command);
    if(direct && !this.opt.depth) {
      const result=this.related(target,incoming?'in':'out',command!=='refs');
      const candidates=this.alternativesOf(target,incoming?'in':'out',this.limit);
      if(command==='refs')candidates.push(...this.alternativesOf(target,'in',this.limit,'reference'));
      const extra=candidates.length?{possible:candidates.slice(0,this.limit).map(s=>({...slim(s),via:relation(s),sites:s.multiplicity||1})),
        possibleTruncated:candidates.length>this.limit}:{};
      return {status:'ok',target:slim(target),items:result.items,truncated:result.more,
        ...(result.more?{omitted:result.omitted,omittedSites:result.omittedSites}:{}),...extra};
    }
    return this.impact([target],command);
  }
  impact(roots,command) {
    const callsOnly=['callers','callees'].includes(command);
    const direction=command==='callees'?'out':'in';
    const opts={callsOnly,withMembers:!callsOnly&&!this.opt.strict};
    const {seen,truncated}=this.walk(roots,direction,opts);
    // Never promote contingent reachability to a verified path or test.
    // Traverse a second time only if the revision contains alternatives.
    const extra={};
    if(this.hasAlternatives()||(!callsOnly&&this.hasAlternatives('reference'))){
      const search=this.walk(roots,direction,{...opts,alternatives:true});
      const more=[...search.seen.values()].filter(n=>!seen.has(n.id));
      const possibleTests=[...new Set(more.filter(n=>n.test).map(n=>n.file))].sort();
      const candidates=['tests','affected'].includes(command)?more.filter(n=>n.test):more;
      if(candidates.length)extra.possible=candidates.slice(0,this.limit);
      const known=new Set([...seen.values()].filter(n=>n.test).map(n=>n.file));
      const onlyPossible=possibleTests.filter(file=>!known.has(file));
      if(onlyPossible.length)extra.possibleTests=onlyPossible.slice(0,this.limit);
      if(search.truncated||candidates.length>this.limit||onlyPossible.length>this.limit)extra.possibleTruncated=true;
    }
    const all=[...seen.values()].filter(n=>n.distance>0);
    const tests=[...new Set([...seen.values()].filter(n=>n.test).map(n=>n.file))].sort();
    const files=[...new Set(all.map(n=>n.file))].sort();
    const found=command==='tests'||command==='affected'?all.filter(n=>n.test):all;
    const examples=found.slice(0,this.limit).map(n=>{
      const trail=[];
      for(let p=seen.get(n.previous);p;p=seen.get(p.previous)) trail.unshift(p.kind==='file'?p.file:p.name);
      return {...n,trail};
    });
    return {status:'ok',targets:roots.slice(0,this.limit).map(slim),targetCount:roots.length,depth:this.depth,visited:seen.size,
      found:found.length,items:examples,files:files.slice(0,this.limit),fileCount:files.length,
      tests:tests.slice(0,this.limit),testCount:tests.length,
      ...(truncated?{searchLimited:true,budget:this.budget}:{}),
      truncated:truncated||found.length>this.limit||tests.length>this.limit||files.length>this.limit,...extra};
  }
  overview() {
    return {status:'ok',...stats(this.db),
      entryPoints:this.stmt(`SELECT s.*,COUNT(DISTINCT r.src) degree FROM refs r JOIN symbols s ON s.id=r.dst
        WHERE r.kind='call' AND s.test=0 AND ${this.filter} GROUP BY s.id ORDER BY degree DESC,s.path,s.line LIMIT ?`)
        .all(this.limit).map(s=>({...slim(s),callers:s.degree})),
      filesByDir:this.stmt(`SELECT CASE WHEN instr(path,'/')=0 THEN '.' ELSE substr(path,1,instr(path,'/')-1) END dir, COUNT(*) files
        FROM files GROUP BY dir ORDER BY files DESC,dir LIMIT ?`).all(this.limit)};
  }
  report(query='') {
    const summary=stats(this.db);
    let focus;
    if(query) {
      const pick=this.pick(query);
      if(pick.problem) throw Error(pick.problem.status+' · '+pick.problem.hint);
      focus=pick.node;
    } else {
      focus=this.stmt(`SELECT s.*,COUNT(DISTINCT a.src)+COUNT(DISTINCT b.dst) AS degree
        FROM symbols s JOIN refs a ON a.dst=s.id AND a.kind='call' AND a.confidence<>'guess'
        JOIN refs b ON b.src=s.id AND b.kind='call' AND b.confidence<>'guess'
        WHERE s.kind IN ('function','method') AND s.test=0 AND b.dst IS NOT NULL
        GROUP BY s.id ORDER BY degree DESC, s.path,s.line LIMIT 1`).get() ||
        this.stmt("SELECT * FROM symbols ORDER BY (kind='file'),test,path,line LIMIT 1").get();
    }
    if(!focus) throw Error('No indexed code to include in a report.');
    const maxNodes=2000,maxEdges=12000;
    const nodes=new Map(),links=[],visited=new Set();
    const add=s=>{
      if(!nodes.has(s.id) && nodes.size<maxNodes)
        nodes.set(s.id,{id:s.id,label:s.kind==='file'?s.path.split('/').at(-1):s.qual,kind:s.kind,file:s.path,line:s.line,end:s.finish,test:!!s.test});
    };
    add(focus);
    const count=this.stmt('SELECT COUNT(*) n FROM symbols').get().n;
    const partial=count>maxNodes;
    if(partial) {
      const order=[focus.id];
      const around=this.stmt(`SELECT s.* FROM refs r JOIN symbols s ON s.id=r.src WHERE r.dst=? AND ${this.filter}
        UNION SELECT s.* FROM refs r JOIN symbols s ON s.id=r.dst WHERE r.src=? AND ${this.filter} LIMIT 400`);
      for(let i=0;i<order.length && nodes.size<maxNodes;i++) {
        const id=order[i];
        for(const other of around.all(id,id)) if(!nodes.has(other.id) && nodes.size<maxNodes) {add(other);order.push(other.id);}
      }
    } else {
      for(const s of this.stmt('SELECT * FROM symbols ORDER BY path,line,id').iterate()) add(s);
    }
    let capped=false;
    const connections=this.stmt(`SELECT * FROM refs r WHERE r.src=? AND r.dst IS NOT NULL AND ${this.filter}
      ORDER BY (r.kind<>'call'),r.line,r.col`);
    for(const id of nodes.keys()) {
      for(const r of connections.iterate(id)) {
        const key=[id,r.dst,r.kind,r.confidence].join('/');
        if(!nodes.has(r.dst) || visited.has(key)) continue;
        if(links.length>=maxEdges) {capped=true;break;}
        visited.add(key);links.push([id,r.dst,r.kind,r.confidence,r.line]);
      }
      if(capped) break;
    }
    return {status:'ok',focus:focus.id,nodes:[...nodes.values()],links,partial:partial||capped,
      totals:{files:summary.files,symbols:summary.symbols,calls:summary.calls,warnings:summary.warnings},
      checked:summary.checker,indexed:summary.updated,policy:this.opt.strict?'strict':this.opt.guesses?'guesses':'normal'};
  }
  run(cmd,args=[]) {
    const result=this.request(cmd,args);
    if(readKinds.has(cmd)||['node','explore','evidence','affected','where','overview','context','peek','search'].includes(cmd)){
      // Persist and read these notes with the same revision as the edges.
      // Explicit syntax-only searches need no warning unless strict is set.
      this.gaps??=JSON.parse(this.stmt("SELECT value FROM meta WHERE key='analysisGaps'").get()?.value||'[]');
      if(this.gaps.length){
        const lookup=['where','search','peek'].includes(cmd);
        const gaps=this.opt.strict?this.gaps:this.gaps.filter(g=>
          g.state==='failed'||g.state==='limit'||(!lookup&&g.state!=='unsupported'&&g.state!=='off'));
        if(gaps.length){result.analysisGaps=gaps;result.incomplete=true;}
      }
    }
    return result;
  }
  request(cmd,args) {
    const q=args.join(' ').trim();
    if(cmd==='index' || cmd==='sync' || cmd==='status') return {status:'ok',...stats(this.db)};
    if(cmd==='overview' || (['explore','evidence'].includes(cmd) && !q)) return this.overview();
    if(cmd==='where') {
      if(args.length<1 || args.length>16)throw Error('Specify 1–16 exact names in order.');
      const locations=args.map(query=>{
        const hits=this.exact(query);
        const row={query,status:hits.length===1?'ok':hits.length?'ambiguous':'not-found',
          matches:hits.slice(0,this.limit).map(slim),truncated:hits.length>this.limit};
        // Keep exact locations in input order. Candidates are a separate,
        // bounded hint and never become matches or compiler observations.
        if(!hits.length&&query.length>=3&&query.length<=100){
          const norm=s=>s.replace(/[_ .-]/g,'').toLowerCase();
          const needle=norm(query);
          if(needle.length>=3){
            const suggestions=this.search(query).rows.filter(s=>norm(s.qual).includes(needle)).slice(0,Math.min(2,this.limit));
            if(suggestions.length)row.suggestions=suggestions.map(slim);
          }
        }
        return row;
      });
      return {status:locations.length===1?locations[0].status:'ok',locations};
    }
    if(cmd==='source' || cmd==='read') {
      let f=q?this.fileSymbol(relativePath(this.root,q)):this.file&&this.fileSymbol(this.file);
      if(f&&this.file&&f.path!==this.file)throw Error('The requested file differs from the file filter.');
      if(!f&&q&&this.file){
        // Accept the same {query: symbol, file} used in code and path lookups.
        // A symbol must be uniquely resolved inside the requested file. A
        // caller-supplied absolute line still refers to the full file.
        const {node,problem}=this.pick(q);
        if(problem)return problem;
        f=this.opt.line===undefined?node:this.fileSymbol(node.path);
      }
      if(!f) throw Error('Only indexed source files are readable.');
      const line=integer(this.opt.line,f.line,1,f.finish,'line');
      if(cmd==='read') {
        const column=integer(this.opt.column,1,1,2097153,'column');
        const lines=integer(this.opt.lines,100,1,200,'lines');
        return {status:'ok',file:f.path,page:readPage(this,f,line,column,lines)};
      }
      return {status:'ok',file:f.path,source:this.slice(f,line,this.lines)};
    }
    if(cmd==='search' || cmd==='explore' || cmd==='context' || cmd==='peek' || cmd==='evidence') {
      const hit=this.search(q);
      if(cmd==='context') {
        const nodes=this.context(hit.rows,this.limit);
        return {status:nodes.length?'ok':'not-found',query:q,matches:nodes.map(slim),truncated:nodes.length>=this.limit};
      }
      const rows=hit.rows.slice(0,this.limit);
      if(!rows.length) return {status:'not-found',query:q,hint:'No matching indexed symbols. Check unindexed files or use targeted text search.'};
      const ambiguous=hit.exact && hit.rows.length>1;
      const result={status:ambiguous?'ambiguous':'ok',query:q,exact:hit.exact,matches:rows.map(slim),truncated:hit.rows.length>rows.length};
      if(cmd==='peek' && !hit.exact) {
        return {status:'not-found',query:q,choices:rows.map(slim),hint:'Choose an exact symbol or file:line.'};
      }
      if(!ambiguous && hit.exact && (cmd==='peek' ||
          (cmd==='explore' && this.opt.brief && rows[0].kind!=='file' && this.lines>0))) {
        result.symbol=this.preview(rows[0],cmd!=='peek');
        result.preview=true;
      }else if((cmd==='explore' || cmd==='evidence') && !ambiguous) {
        result.symbol=this.inspect(rows[0],cmd!=='evidence');
        const impact=this.impact([rows[0]],'tests');
        result.affectedTests=impact.tests;result.testSearchTruncated=impact.truncated;
        if(impact.possibleTests)result.possibleTests=impact.possibleTests;
        if(impact.possibleTruncated)result.possibleTruncated=true;
        if(cmd==='evidence') attachEvidence(this,result,rows[0]);
      }
      if(ambiguous) result.hint='Multiple definitions. Select --file or file:line to disambiguate.';
      if(ambiguous&&cmd==='evidence')result.implementation=this.implementation(hit.rows);
      return result;
    }
    if(cmd==='affected') {
      const roots=[],missing=[];
      for(const arg of args) {
        const rel=relativePath(this.root,arg);
        const file=this.fileSymbol(rel);
        if(file) roots.push(file);else missing.push(rel);
      }
      if(!roots.length) return {status:'not-found',missing,hint:'No changed indexed files. Pass paths to lcg affected.'};
      return {...this.impact(roots,cmd),missing};
    }
    if(cmd==='node' || readKinds.has(cmd)) return this.detail(cmd,cmd==='path'?args[0]:q,args[1]);
    throw Error('Unknown command: '+cmd);
  }
}
