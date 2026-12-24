import { words, stem, majorKinds as defs } from './lexicon.mjs';

// Context is ranked using identifiers, lexical scope, graph usage and path.
// Keep the candidate pool bounded per concept, so one generic keyword can't drown out the rest.
const filler=new Set('what how the a about where does this that why is are method function code callers caller call uses do from to of return impact references find tests trace show for in and file which change when will break list all called by work working works implementation implementations layer handle where can please explain class classes interface constructor 어떤 함수 호출 영향 분석 코드 파일 테스트 변경 어디 어떻게 찾기 찾아줘 보여줘 알려줘 정의 호출하는 관련 구조 구현 클래스 설명해줘'.split(' '));
const labels=new Map(Object.entries({
  요청:'request',응답:'response',검색:'search',로그인:'login',저장:'save',결제:'payment',취소:'cancel',주문:'order',세금:'tax',
  계정:'account',사용자:'user',갱신:'update',삭제:'delete',생성:'create',권한:'permission',인증:'auth',비용:'cost',처리:'process',
  가격:'price',실행:'run',경로:'path',설정:'config',연결:'connect',색인:'index',인덱스:'index',캐시:'cache',토큰:'token'
}));
function signals(query) {
  const q=query.replace(/([\p{L}\p{N}_$])(?:에서|에게|으로|까지|부터|과|와|의|를|을|이|가|은|는|에|만|도)(?=\s|[?.!,]|$)/gu,'$1');
  const identifiers=(q.match(/[\p{L}_$][\p{L}\p{N}_$]*/gu)||[]).filter(s=>s.length<=140 && !filler.has(s.toLowerCase()));
  const raw=identifiers.flatMap(t=>labels.has(t)?[t,labels.get(t)]:[t]);
  let concepts=raw.flatMap(words).filter(w=>w.length>=2 && !filler.has(w.toLowerCase())).map(stem);
  if(!concepts.length) concepts=words(query).slice(0,4).map(stem);
  return {terms:[...new Set(concepts)].filter(x=>x.length>=2).slice(0,10),
    ids:new Set(raw.map(t=>t.toLowerCase())),joined:identifiers.join('').toLowerCase(),
    explicit:new Set(identifiers.filter(t=>/[a-z][A-Z]|[._]|\d/.test(t)).map(t=>t.toLowerCase())),
    broad:/\?|\s+(?:is|the|how|are|does|about|for|관련|처리|흐름|찾아줘|어떻게)\b/i.test(q) || identifiers.length>2 || /[\uac00-\ud7af]/.test(q)};
}

export function rank(graph,query) {
  const {terms,ids,explicit,broad,joined}=signals(query);
  const where=[graph.file?'s.path=?':'',graph.opt.kind?'s.kind=?':''].filter(Boolean);
  const extra=where.length?' AND '+where.join(' AND '):'';
  const args=[graph.file,graph.opt.kind].filter(Boolean);
  const pool=new Map();
  const include=list=>{for(const s of list) if(!pool.has(s.id)) pool.set(s.id,s);};
  const direct=graph.stmt(`SELECT s.* FROM symbols s WHERE s.name=? COLLATE NOCASE ${extra}
    ORDER BY s.test,s.path,s.line LIMIT 60`);
  for(const name of [...ids].slice(0,10)) if(name.length>1) include(direct.all(name,...args));
  const weights=new Map();
  if(terms.length) {
    const termHits=graph.stmt(`SELECT s.*,l.importance FROM lexicon l JOIN symbols s ON s.id=l.id
      WHERE l.term=?${extra} ORDER BY l.importance DESC,l.id LIMIT 150`);
    const count=graph.stmt('SELECT count(*) n FROM lexicon WHERE term=?');
    for(const term of terms) {
      const n=count.get(term).n;
      if(n) include(termHits.all(term,...args));
      weights.set(term,Math.min(2.6,Math.max(.47,4.1/Math.log2(2+n)*2)));
    }
  }
  if(terms.length && (pool.size<12 || !broad)) {
    const sql=graph.stmt(`SELECT s.* FROM search JOIN symbols s ON s.id=search.rowid
      WHERE search MATCH ?${extra} ORDER BY rank LIMIT 180`);
    const match=terms.map(t=>'"'+t+'"*').join(' OR ');
    include(sql.all(match,...args));
  }
  const inbound=graph.stmt('SELECT COUNT(*) n FROM refs WHERE dst=? AND confidence<>?');
  const imports=graph.stmt('SELECT COUNT(*) n FROM imports WHERE target=?');
  const ranks=[];
  // In a literal phrase, a word normally used as a search instruction
  // (class, method, function, ...) can be part of the declared name.
  const literal=/^[\p{L}\p{N}_$ .-]{2,200}$/u.test(query)?words(query).join('').toLowerCase():'';
  for(const s of pool.values()) {
    const name=s.name.toLowerCase(),qual=s.qual.toLowerCase();
    const main=words(s.name).map(stem);
    const whole=words(s.qual).map(stem);
    const path=s.path.toLowerCase();
    const declared=defs.has(s.kind);
    const exact=ids.has(name),method=s.kind==='method';
    const hits=terms.filter(t=>main.includes(t)).length;
    const inScope=terms.filter(t=>whole.includes(t)).length;
    const mentions=terms.filter(t=>path.includes(t)).length;
    if(s.kind==='file' && mentions===0) continue;
    let score=terms.reduce((sum,t)=>sum+(weights.get(t)||1)*((main.includes(t)?31:0)+(whole.includes(t)?10:0)),0)+mentions*3;
    score+=main.length ? 11*hits/main.length : 0;
    if(qual.replace(/[._]/g,'')===joined) score+=180;
    if(literal && name.replace(/[_$]/g,'')===literal)score+=240;
    if(exact) score+=explicit.has(name)?200:broad?50:80;
    if(terms.length>1 && inScope===terms.length) score+=40;
    if(/(?:^|\.)([^.]+)\.\1$/i.test(s.qual) && method) score-=36;
    score+=declared?(broad?26:8):s.kind==='function'?7:0;
    if(declared && !s.qual.includes('.')) score+=6;
    if(s.test) score-=12;
    if(s.kind==='file') score-=9;
    if(!hits && !inScope && !exact) score-=22;
    if(hits && !exact && main.length>4) score-=Math.min(main.length-4,4)*2;
    if(s.importance!==undefined) score+=Math.min(35,s.importance-(declared?20:0));
    else {
      const degree=inbound.get(s.id,'guess').n+(declared?imports.get(s.path).n:0);
      score+=Math.min(35,Math.log2(1+degree)*5);
    }
    ranks.push({s,score});
  }
  ranks.sort((a,b)=>b.score-a.score || a.s.path.localeCompare(b.s.path)||a.s.line-b.s.line || a.s.id-b.s.id);
  if(!broad || graph.opt.kind) return ranks.map(x=>x.s).slice(0,101);
  const seenFiles=new Set(),unique=[],rest=[];
  for(const {s} of ranks) {
    if(seenFiles.has(s.path)) rest.push(s);
    else {unique.push(s);seenFiles.add(s.path);}
  }
  const selection=new Map();
  const put=x=>{if(x && !selection.has(x.id)) selection.set(x.id,x);};
  const lanes=terms.map(t=>unique.filter(s=>words(s.name).map(stem).includes(t) && defs.has(s.kind)));
  for(const x of unique.slice(0,5)) put(x);
  for(let j=0;j<9;j++) for(const lane of lanes) put(lane[j]);
  for(const x of [...unique.slice(5,40),...rest.slice(0,30),...unique.slice(40),...rest.slice(30)]) put(x);
  return [...selection.values()].slice(0,101);
}

function importedTypes(graph,seeds,limit){
  if(!limit||graph.opt.strict)return [];
  // Declaration-level edges often live on individual class members. An
  // explicit file import can still identify a related type without guessing
  // that any particular method calls it.
  const types=graph.stmt(`SELECT DISTINCT n.*,coalesce(l.importance,0) AS weight
    FROM imports m JOIN symbols n ON n.path=m.target
    LEFT JOIN lexicon l ON l.id=n.id AND l.term=(SELECT min(term) FROM lexicon WHERE id=n.id)
    WHERE m.path=? AND n.kind IN ('class','interface','struct','enum','type','object')
      AND (n.name=m.name OR n.name=m.alias)
    ORDER BY weight DESC,n.path,n.line LIMIT 128`);
  const candidates=new Map(),seen=new Set();
  for(const seed of seeds){
    if(seen.has(seed.path))continue;
    seen.add(seed.path);
    const terms=new Set(words(seed.qual).map(stem));
    for(const target of types.all(seed.path)){
      const shared=words(target.name).map(stem).filter(t=>terms.has(t)).length;
      if(!shared)continue;
      const row=candidates.get(target.id)||{target,score:target.weight};
      row.score+=shared*12;
      candidates.set(target.id,row);
    }
  }
  const compare=(a,b)=>b.score-a.score||a.target.id-b.target.id;
  const ranked=[...candidates.values()].sort(compare);
  // A public type and a more specialized sibling are often both named in
  // the same import block. Reward a shared package and two concrete name
  // fragments, rather than relevance from the directory alone.
  const family=ranked.slice(0,Math.ceil(limit/2)).map(({target})=>({
    id:target.id,dir:target.path.slice(0,target.path.lastIndexOf('/')+1),
    terms:new Set(words(target.name).map(stem)),
  }));
  for(const row of ranked){
    const f=row.target.path,terms=words(row.target.name).map(stem);
    if(family.some(s=>s.id!==row.target.id&&s.dir===f.slice(0,f.lastIndexOf('/')+1)&&
        new Set(terms.filter(t=>s.terms.has(t))).size>=2))row.score+=24;
  }
  return ranked.sort(compare).slice(0,limit).map(r=>r.target);
}

// Round-robin expansion across lexical roots avoids spending the entire context on one large hub.
export function context(graph,hits,maximum) {
  const selected=new Map();
  const add=s=>{
    if(!s || s.kind==='file' || selected.size>=maximum || selected.has(s.id)) return false;
    selected.set(s.id,s);return true;
  };
  const rootCount=Math.min(8,Math.ceil(maximum*.38));
  for(const s of hits.slice(0,rootCount)) add(s);
  const expand=(roots,n)=>{
    const lanes=roots.map(s=>{
      const rows=graph.stmt(`SELECT d.*,r.kind AS link FROM refs r JOIN symbols d ON d.id=r.dst
          WHERE r.src=? AND ${graph.filter}
        UNION ALL SELECT u.*,r.kind AS link FROM refs r JOIN symbols u ON u.id=r.src
          WHERE r.dst=? AND ${graph.filter} LIMIT 140`).all(s.id,s.id);
      rows.sort((a,b)=>Number(b.link==='extends')-Number(a.link==='extends') ||
        Number(defs.has(b.kind))-Number(defs.has(a.kind))||a.test-b.test||a.id-b.id);
      return rows;
    });
    const end=Math.min(maximum,selected.size+n);
    while(selected.size<end && lanes.some(arr=>arr.length)) for(const lane of lanes) {
      while(lane.length && !add(lane.shift())) { /* discard duplicates */ }
      if(selected.size>=end) break;
    }
  };
  const initial=[...selected.values()];
  for(const n of initial) if(n.parent) add(graph.byId(n.parent));
  const typeSlots=Math.floor(maximum*.12);
  const before=selected.size;
  for(const s of importedTypes(graph,initial,typeSlots))add(s);
  expand(initial,Math.floor(maximum*0.3)-(selected.size-before));
  // Reserve space for ranked declarations before adding their containers.
  // A deep chain of nested methods must not displace unrelated lexical hits.
  const more=hits.slice(rootCount,Math.ceil(maximum*0.65));
  for(const s of more) add(s);
  for(const s of more)if(s.parent && s.qual.includes('.') && selected.size<maximum-6) add(graph.byId(s.parent));
  if(selected.size<maximum) expand([...selected.values()].slice(initial.length,initial.length+16),maximum-selected.size);
  for(const s of hits) add(s);
  return [...selected.values()];
}
