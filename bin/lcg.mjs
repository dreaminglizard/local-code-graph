#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { execute, version } from '../src/service.mjs';
import { render } from '../src/render.mjs';
import { compact } from '../src/compact.mjs';
import { batchJobs,formatBatch } from '../src/batch.mjs';

const help=`Local Code Graph ${version}  ·  로컬 코드 탐색

  lcg overview                         프로젝트 요약과 진입점
  lcg index | sync | status            초기 색인, 증분 반영, 진단
  lcg explore <질문|심볼|파일:줄>       정의, 코드, 호출, 관련 테스트
  lcg evidence <질문|심볼|파일:줄>      구현, 호출 근거, 미확인 항목과 테스트
  lcg batch 심볼A 심볼B "start=>end"  코드와 호출 경로를 한 번에 조회
  lcg read <파일> --line 10 --column 1 원문 이어 읽기 (UTF-16 열, 1부터)
  lcg peek <심볼|파일:줄>               위치와 원문만 조회
  lcg where <이름> [이름 ...]          정의 위치만 입력 순서대로 (최대 16개)
  lcg search <단어>                    이름·경로·분리된 단어 검색
  lcg context <질문>                   관련 심볼과 연결된 구현 후보
  lcg node <심볼>                      정확한 정의 한 개
  lcg source <파일> --line 10          색인한 파일의 지정 구간
  lcg callers | callees | refs <심볼>  직접 호출자, 호출 대상, 참조
  lcg impact | tests <심볼|파일>       영향 범위 또는 관련 테스트
  lcg affected [파일 ...]              생략 시 현재 Git 변경 파일
  lcg path <시작> <도착>               가장 짧은 정적 호출 경로
  lcg report [심볼] --out graph.html   오프라인 탐색 화면
  lcg shard --part 1/2 --out a.lcgpart  분산 파싱 (로컬 원문 미포함)
  lcg merge a.lcgpart b.lcgpart        신뢰하는 작업자 결과의 해시 확인 및 통합 분석
  lcg snapshot --out src.lcgmanifest   외부 색인기 실행 전 소스 해시 기록
  lcg scip index.scip [--manifest src.lcgmanifest]   명시한 로컬 SCIP 색인 가져오기
  lcg scip --clear                     외부 색인 연결 해제
  lcg export-scip --out code.scip      로컬 검사기가 확인한 연결 내보내기
  lcg repos | doctor | forget          프로젝트 목록, 설치 진단, 현재 색인 비우기
  lcg health [--json]                  로컬 MCP 사용 통계 (최근 30일, UTC)
  lcg mcp [--root <절대 경로>]        MCP 표준 입출력 서버. 지정하면 해당 프로젝트로 고정

  --root <경로>      프로젝트 루트 지정 (기본은 현재 프로젝트)
  --include <폴더>   --root의 하위 저장소를 명시적으로 결합 (반복 가능)
  --repo <이름|ID>   이미 등록된 로컬 프로젝트
  --file <경로>      동명 심볼 구별 (도착지는 --to-file)
  --kind <종류>      검색을 class, function, method 등으로 제한
  --depth 1..20      관계 깊이 (기본 3, 경로 8, 직접 호출 1)
  --limit 1..100     표시 개수 (기본 8)
  --lines 0..200     원문 행 수 (evidence 96, read 100, 그 외 20, read 이외 0이면 숨김)
  --budget 4..4000   탐색할 심볼 수 (기본 400)
  --verify           모든 파일 해시 재검사
  --workers 0..12    파서 작업자 수 (0은 자동 조절)
  --rebuild          새로 파싱하고 연결
  --mode auto|fast|full  로컬 의미 분석 범위 (fast는 구문 분석만)
  --guesses          이름 기반 추정도 포함
  --strict           로컬 검사기가 직접 확인한 연결만 사용
  --json             구조화된 JSON 출력
  --compact          에이전트용 축약 출력
  --help | --version

의존성 및 테스트 결과는 정적 분석 후보입니다. 실제 테스트를 함께 실행하세요.`;

const options={
  help:{type:'boolean',short:'h'}, version:{type:'boolean',short:'V'},
  root:{type:'string',short:'r'},repo:{type:'string'},file:{type:'string',short:'f'},include:{type:'string',multiple:true},
  'to-file':{type:'string'},depth:{type:'string',short:'d'},limit:{type:'string',short:'n'},
  lines:{type:'string'},line:{type:'string'},column:{type:'string'},mode:{type:'string'},budget:{type:'string'},kind:{type:'string'},
  out:{type:'string'},part:{type:'string'},workers:{type:'string'},json:{type:'boolean'},strict:{type:'boolean'},guesses:{type:'boolean'},
  manifest:{type:'string'},clear:{type:'boolean'},
  verify:{type:'boolean'},rebuild:{type:'boolean'},compact:{type:'boolean'},
};
try {
  const {values:o,positionals:[cmd,...args]}=parseArgs({options,allowPositionals:true,strict:true});
  if(o.version || cmd==='version') console.log(version);
  else if(o.help || !cmd || cmd==='help') console.log(help);
  else if(cmd==='mcp') {
    if(args.length||Object.keys(o).some(k=>k!=='root'&&k!=='json'))
      throw Error('Usage: lcg mcp [--root <absolute project directory>]');
    const {serve}=await import('../src/mcp.mjs');
    await serve({root:o.root});
  } else {
    if(o.strict && o.guesses) throw Error('Select --strict or --guesses, not both.');
    if(cmd!=='read' && o.column!==undefined) throw Error('--column requires lcg read.');
    if(cmd==='path' && args.length!==2) throw Error('Usage: lcg path <source> <destination>');
    if(cmd==='forget' && args.length) throw Error('Usage: lcg forget --root <project>');
    if(cmd!=='shard' && o.part!==undefined)throw Error('Use --part with shard.');
    if(cmd!=='scip' && (o.manifest!==undefined||o.clear))throw Error('Use --manifest or --clear with scip.');
    if(cmd==='report' && !o.out) throw Error('Choose a new local report file with --out graph.html.');
    o.toFile=o['to-file'];
    if(['peek','where'].includes(cmd) && !o.json)o.compact=true;
    o.brief=cmd==='explore' && o.compact && !o.json && !o.depth && !o.guesses && !o.limit;
    const jobs=cmd==='batch'?batchJobs(args.map(q=>{
      const [query,to,...rest]=q.split('=>');
      if(rest.length || to==='')throw Error('Use a single source=>destination for paths.');
      return {query,to};
    }),o):null;
    const result=await execute(cmd,jobs||args,o);
    if(cmd==='report') {
      const {writeReport}=await import('../src/report.mjs');
      const location=writeReport(result,o.out);
      console.log(o.json?JSON.stringify({location,project:result.project}):location);
    } else if(cmd==='health'){
      if(o.json)console.log(JSON.stringify(result,null,2));
      else {
        console.log('MCP '+result.from+' – '+result.to+' UTC'+(result.enabled?'':' · 기록 중지'));
        if(!result.totals.length)console.log('기록된 호출 없음');
        for(const v of result.totals)console.log(v.client,v.tool,'호출',v.calls,'오류',v.errors,
          '검색 실패',v.misses,'동명',v.ambiguous,'빈 색인',v.empty,'분석기 누락',v.missingCompilers,'60초 이상',v.over60s);
      }
    } else if(jobs){
      console.log(o.json?JSON.stringify(result,null,2):formatBatch(result,jobs));
      if(result.status==='partial')process.exitCode=1;
    } else {
      console.log(o.json?JSON.stringify(result,null,2):o.compact&&!['shard','snapshot','export-scip'].includes(cmd)?compact(result):render(result));
    }
    if(result.status==='error') process.exitCode=1;
  }
} catch(e) {
  const msg=e instanceof Error?e.message:String(e);
  if(process.argv.includes('--json')) console.error(JSON.stringify({status:'error',message:msg}));
  else console.error('lcg: '+msg);
  process.exitCode=1;
}
