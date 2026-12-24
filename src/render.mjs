import { formatEvidence, describePath, uncertainty } from './evidence.mjs';
const where=s=>s.kind==='file'?s.file:s.name+'  '+s.file+':'+s.line+':'+s.column;
const via=v=>v?'  ['+v.kind+' · '+v.confidence+' @ '+v.file+':'+v.line+']':'';
const describe=s=>where(s)+via(s.via)+(s.sites>1?' ×'+s.sites:'');
const confidences={compiler:'TS 확인',import:'import',scope:'스코프','same-file':'동일 파일',qualified:'한정 이름',guess:'추정',unresolved:'미해결',ambiguous:'중복',external:'외부',local:'로컬 변수'};
export function render(r,max=24000) {
  const prefix=uncertainty(r);
  return prefix+renderBody(r,max-prefix.length);
}
function renderBody(r,max) {
  if(r.evidence || r.page)return formatEvidence(r);
  if(['doctor','shard','snapshot','export-scip'].includes(r.command)) return JSON.stringify(r,null,2);
  const out=[];
  const list=(title,items,fmt=describe,more=false)=>{
    if(!items?.length) return;
    out.push(title,...items.map(x=>'  '+fmt(x)));
    if(more) out.push('  … 일부만 표시');
  };
  const group=(title,g)=>list(title,g?.items,describe,g?.more);
  if(r.command==='repos') {
    list('로컬 색인',r.projects,p=>p.id+'  '+p.label+' · '+p.files+' files · '+p.symbols+' symbols  '+p.root+(p.available?'':' (경로 없음)'));
    if(!r.projects.length) out.push('아직 색인한 프로젝트가 없습니다.');
  }
  if(r.command==='forget') out.push(r.removed?'색인을 비웠습니다. 원본 파일은 유지됩니다.':'저장된 색인이 없습니다.');
  if(r.status!=='ok') out.push(r.status+' · '+(r.query||r.command));
  if(r.hint) out.push(r.hint);
  if(r.implementation)out.push('함수 후보 '+where(r.implementation)+' · 동명 항목의 파일 확인 필요',
    r.implementation.source.text+(r.implementation.source.truncated?'\n[일부만 표시]':''));
  if(typeof r.files==='number') {
    out.push(`파일 ${r.files} · 심볼 ${r.symbols} · 연결 ${r.edges} · 호출 ${r.calls} · 파일 의존성 ${r.imports}`);
    out.push('검사기 '+r.checker);
    if(r.sync?.shards)out.push('병합한 파티션 '+r.sync.shards.count+' · 로컬 원본 해시 검증 완료');
    list('언어별 분석',r.providers,p=>p.id+' · '+p.state+' · 연결 '+p.linked+' / 후보 '+p.emitted+' · 호출 '+p.calls+
      (p.issues?' · 확인 필요 파일 '+p.issues:'')+(p.reused?' · 캐시 재사용':''));
    if(r.bindingConflicts)out.push('서로 다른 대상이 보고된 위치 '+r.bindingConflicts);
    if(r.scip==='stale')out.push('원본이 바뀌어 외부 SCIP 연결을 제거했습니다.');
    if(r.scip==='off')out.push('fast 모드에서는 외부 SCIP 연결을 제외합니다.');
    list('컴파일러 진단 표본',r.providers?.flatMap(p=>p.diagnostics||[]).slice(0,12),d=>d.file+':'+d.line+':'+d.col+' '+d.message);
    if(r.sync?.pool?.fallback)out.push('로컬 파서로 재시도 · '+r.sync.pool.fallback);
    out.push('언어 '+r.languages.map(x=>x.lang+' '+x.files).join(', '));
    out.push('판정 '+Object.entries(r.confidence).map(([k,n])=>(confidences[k]||k)+' '+n).join(', '));
    list('호출자가 많은 심볼',r.entryPoints,s=>where(s)+' ← '+s.callers);
    list('상위 경로',r.filesByDir,d=>d.dir+'  '+d.files);
    list('확인 필요',r.diagnostics,d=>d.path+' · '+d.diagnostic);
    const k=r.sync.skipped;
    out.push(`제외 · 무시 ${k.ignored} · 링크 ${k.links} · 용량 초과 ${k.large} · 기타 형식 ${k.unsupported}`);
  }
  if(r.symbol) {
    const s=r.symbol;
    out.push(where(s)+'  ['+s.kind+' · L'+s.line+'–'+s.end+']');
    if(s.source) out.push(s.source.text+(s.source.truncated?'\n…':''));
    list('컴파일러 진단',s.compilerDiagnostics,d=>d.file+':'+d.line+':'+d.col+' '+d.message);
    group('호출자 ←',s.callers);group('호출 대상 →',s.callees);
    list('그 외 참조',s.references);list('멤버',s.members);
    list('정의',s.definitions);group('의존하는 파일 ←',s.dependents);group('참조 파일 →',s.dependencies);
    list('확인되지 않은 호출',s.unverified,item=>(item.owner?item.owner+'.':'')+item.name+' L'+item.line+' ['+item.confidence+']',s.unverifiedMore);
    list('관련 테스트'+(r.testSearchTruncated?' (일부)':''),r.affectedTests,String);
    list('다른 검색 결과',r.matches?.slice(1),where);
  } else list('검색 결과',r.matches||r.choices,where);
  if(r.source) out.push(r.file,r.source.text+(r.source.truncated?'\n…':''));
  if(r.target) out.push(where(r.target)+' · '+r.command);
  if(r.targets) out.push(r.targets.map(where).join(', ')+' · '+r.command+' · 깊이 '+r.depth+' · '+r.found+'개');
  if(r.route?.length) list('호출 경로',r.route,s=>s.distance+'  '+describe(s));
  if(r.status==='no-path') out.push('깊이 '+r.depth+'까지 연결된 호출 경로를 찾지 못했습니다.');
  if(r.route)out.push(describePath(r));
  if(r.items) {
    list('관계',r.items,s=>(s.distance?s.distance+'단계  ':'')+describe(s)+(s.trail?.length>1?'  경유 '+s.trail.slice(1).join(' → '):''));
    if(!r.items.length) out.push('선택한 범위에 확인된 관계가 없습니다.');
  }
  if(Array.isArray(r.files)) list('영향 파일 ('+r.fileCount+')',r.files,String);
  if(r.tests) list('관련 테스트 ('+r.testCount+')',r.tests,String);
  list('색인에 없는 경로',r.missing,String);
  if(r.truncated) out.push('… 탐색 또는 출력 한도에 도달했습니다. 범위를 좁히거나 한도를 늘리세요.');
  if(r.warnings && !r.diagnostics) out.push('주의 · 파싱 진단 '+r.warnings+'건. lcg status로 확인하세요.');
  if(r.sync) {
    const s=r.sync;
    out.push(`${r.project} · ${s.cached?'최신 색인':('추가 '+s.added+' 수정 '+s.updated+' 삭제 '+s.removed)} · ${r.timeMs} ms`);
  }
  const text=out.join('\n');
  return text.length>max?text.slice(0,max-55)+'\n… 출력 제한. --lines 또는 --limit을 줄이세요.':text;
}
