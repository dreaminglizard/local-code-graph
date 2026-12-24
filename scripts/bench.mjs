// Reproducible tool-result token comparison. No model, web service, log upload or API credentials.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { findRoot, safeRead, decode, toPosix } from '../src/files.mjs';
import { openGraph } from '../src/store.mjs';
import { synchronize } from '../src/indexer.mjs';
import { Graph } from '../src/graph.mjs';
import { tools, connection } from '../src/mcp.mjs';
import { performance } from 'node:perf_hooks';
const source=process.argv[2] || process.cwd();
const root=findRoot(source,true),db=openGraph(root);
const sampleCount=Number(process.argv[3]||16);
if(!Number.isInteger(sampleCount)||sampleCount<2 || sampleCount>50) throw Error('Sample size must be 2–50.');
const timing=[],samples=[],totals={},measurements=[];
const python=process.env.LCG_PYTHON || (process.platform==='win32'?'python':'python3');
const conf=fs.readFileSync(fileURLToPath(new URL('./codex_config.py',import.meta.url)),'utf8');
const policy=[...conf.split('POLICY = (')[1].split('\n)')[0].matchAll(/"([^"]*)"/g)].map(m=>m[1]).join('');
function summarize(nums) {
  const sorted=nums.slice().sort((a,b)=>a-b);
  const median=(sorted[Math.floor((sorted.length-1)/2)]+sorted[Math.floor(sorted.length/2)])/2;
  return {median:+median.toFixed(3),p95:sorted[Math.ceil(sorted.length*.95)-1],max:sorted.at(-1)};
}
try {
  const sync=await synchronize(db,root);
  const paths=db.prepare('SELECT path FROM files ORDER BY path').all().map(x=>x.path);
  const candidates=db.prepare(`SELECT s.* FROM symbols s WHERE s.kind='function' AND s.test=0
    AND s.name=s.qual AND length(s.name)>4 AND s.name NOT GLOB '*[^a-zA-Z0-9_]*'
    AND (SELECT COUNT(*) FROM symbols n WHERE n.name=s.name COLLATE NOCASE)=1
    AND (SELECT COUNT(DISTINCT src) FROM refs r WHERE r.dst=s.id AND r.kind='call' AND r.confidence='compiler') BETWEEN 1 AND 6
    ORDER BY lower(s.name),s.path,s.line`).all();
  if(candidates.length<2) throw Error('Benchmark requires at least two unique top-level JS/TS functions with compiler-confirmed callers.');
  const n=Math.min(sampleCount,candidates.length);
  const chosen=Array.from({length:n},(_,i)=>candidates[Math.round(i*(candidates.length-1)/(n-1))]);
  const graph=new Graph(db,root,{strict:true,limit:12,lines:12,depth:2});
  const tracer=new Graph(db,root,{strict:true,limit:80,depth:2,budget:400});
  const all=new Set();
  for(const fn of chosen) {
    const exp=graph.run('explore',[fn.name]);
    const chain=tracer.run('callers',[fn.name]);
    const terms=[...new Set([fn.name,...chain.items.filter(s=>s.distance===1 && s.kind!=='file').map(s=>s.name.split('.').at(-1))])];
    for(const term of terms) all.add(term);
    samples.push({fn,exp,chain,terms});
  }
  // Batch the same exact, case-sensitive whole-word searches. Render each match once per term.
  // Only paths in this project's indexed corpus are eligible, including test files.
  const groups=new Map([...all].map(s=>[s,[]]));
  const fileset=new Set(paths);
  const rgArgs=['--no-config','--json','--case-sensitive','-F','-w','--sort','path','--no-ignore','--hidden',
    '--glob','!**/node_modules/**','--glob','!**/.git/**',...[...all].flatMap(s=>['-e',s]),'--'];
  // Explicit allow-list: no unindexed path or secret files are sent to ripgrep.
  for(let i=0;i<paths.length;i+=70) {
    const result=spawnSync('rg',[...rgArgs,...paths.slice(i,i+70)],{cwd:root,encoding:'utf8',windowsHide:true,maxBuffer:32*1024*1024,timeout:120000});
    if(result.error) throw result.error;
    if(![0,1].includes(result.status)) throw Error('rg: '+result.stderr);
    for(const line of result.stdout.split('\n')) {
      if(!line)continue;
      const {type,data}=JSON.parse(line);
      if(type!=='match')continue;
      const file=toPosix(data.path.text).replace(/^\.\//,'');
      if(!fileset.has(file)) throw Error('Unexpected search path.');
      const text=data.lines.text.replace(/\r?\n$/,'');
      const scan=termsOnLine(data.submatches);
      for(const name of scan) groups.get(name).push({file,line:data.line_number,text,formatted:file+':'+data.line_number+':'+text});
    }
  }
  function termsOnLine(items){return new Set(items.map(m=>m.match.text).filter(key=>groups.has(key)));}
  const fileCache=new Map();
  const full=p=>{
    if(!fileCache.has(p))fileCache.set(p,decode(safeRead(root,p)).replaceAll('\r\n','\n'));
    return fileCache.get(p);
  };
  const handle=connection();
  let id=1;
  await handle({id:id++,jsonrpc:'2.0',method:'initialize',params:{protocolVersion:'2025-11-25'}});
  async function actual(name,args){
    const res=await handle({id:id++,jsonrpc:'2.0',method:'tools/call',params:{name,arguments:args}});
    if(res.error || res.result?.isError)throw Error(JSON.stringify(res));
    return res.result.content[0].text;
  }
  for(const {fn,exp,chain,terms} of samples) {
    const src=groups.get(fn.name);
    const declaration=src.find(x=>x.file===fn.path&&x.line===fn.line);
    if(!declaration)throw Error('Missing declaration match: '+fn.name);
    const params={root,query:fn.name,strict:true,limit:12,lines:12,depth:2};
    const relevantFiles=new Set([fn.path,...chain.items.map(s=>s.file),...chain.items.map(s=>s.via.file)]);
    const rawLines=terms.flatMap(term=>groups.get(term));
    const scoped=rawLines.filter(line=>relevantFiles.has(line.file));
    const example={name:fn.name,file:fn.path,rows:src.length,
      callerCount:exp.symbol.callers.items.length,hops:chain.items.length,truncated:chain.truncated,
      textMatchedDirectSites:exp.symbol.callers.items.filter(s=>src.some(m=>m.file===s.via.file&&m.line===s.via.line)).length,
      outputs:{
        rgDefinition:declaration.formatted,
        graphDefinition:await actual('graph_explore',{root,query:fn.name,view:'search'}),
        rgLines:src.map(m=>m.formatted).join('\n')+'\n'+exp.symbol.source.text,
        rgFiles:[...new Set(src.map(m=>m.file))].map(p=>p+'\n'+full(p)).join('\n'),
        graphFull:await actual('graph_explore',{...params,format:'full'}),
        graphCompact:await actual('graph_explore',params),
        rg2:rawLines.map(m=>m.formatted).join('\n'),
        rg2Scoped:scoped.map(m=>m.formatted).join('\n'),
        graph2:await actual('graph_trace',{root,kind:'callers',query:fn.name,strict:true,limit:80,depth:2}),
        graphArgs:JSON.stringify({name:'graph_explore',arguments:{root,query:fn.name,strict:true,limit:12,lines:12,depth:2}}),
        rgArgs:'rg -n -w -F '+fn.name,
        rgSliceArgs:'Get-Content -LiteralPath '+JSON.stringify(fn.path)+' | Select-Object -Skip '+(fn.line-1)+' -First 12',
        traceArgs:JSON.stringify({name:'graph_trace',arguments:{root,kind:'callers',query:fn.name,strict:true,limit:80,depth:2}}),
        rg2Args:terms.map(t=>'rg -n -w -F '+t).join('\n')
      }};
    if(!example.outputs.graphCompact.includes(fn.name)) throw Error('Missing compact result.');
    example.truncated=example.truncated||example.outputs.graph2.includes('[truncated')||example.outputs.graph2.includes('[bounded result]');
    measurements.push(example);
  }
  // The local tokenizer sees text over a pipe. No source text is included in the saved metrics.
  const payload={cases:measurements,overhead:{instructions:policy,toolCatalog:JSON.stringify(tools)}};
  const script=`import sys, json, tiktoken
e=tiktoken.get_encoding("o200k_base")
doc=json.loads(sys.stdin.buffer.read())
def count(d): return {k:len(e.encode_ordinary(v)) for k,v in d.items()}
for row in doc["cases"]: row["tokens"]=count(row.pop("outputs"))
doc["overhead"]=count(doc["overhead"])
doc["encoding"]=e.name
doc["tiktoken"]=tiktoken.__version__
print(json.dumps(doc))`;
  const encoded=spawnSync(python,['-c',script],{input:JSON.stringify(payload),encoding:'utf8',maxBuffer:4*1024*1024,timeout:180000,windowsHide:true});
  if(encoded.error)throw encoded.error;
  if(encoded.status!==0)throw Error(encoded.stderr);
  const report=JSON.parse(encoded.stdout);
  for(const row of report.cases)for(const [key,v] of Object.entries(row.tokens))totals[key]=(totals[key]||0)+v;
  for(let round=0;round<4;round++)for(const {fn} of samples) {
    const now=performance.now();graph.run('explore',[fn.name]);timing.push(+((performance.now()-now).toFixed(2)));
  }
  const delta=(a,b)=>Math.round((totals[b]/totals[a]-1)*1000)/10;
  const pair=(a,b)=>({baseline:totals[a],graph:totals[b],changePct:delta(a,b),
    relativePct:summarize(report.cases.map(({tokens:v})=>Math.round((v[b]/v[a]-1)*1000)/10)),
    smaller:report.cases.filter(x=>x.tokens[b]<x.tokens[a]).length});
  const metrics={corpusFiles:paths.length,eligible:candidates.length,sampled:n,encoding:report.encoding,tiktoken:report.tiktoken,
    sync,lookupMs:summarize(timing),overhead:report.overhead,totals,
    comparisons:{exact:pair('rgDefinition','graphDefinition'),targeted:pair('rgLines','graphCompact'),fullFiles:pair('rgFiles','graphCompact'),
      compactMode:pair('graphFull','graphCompact'),twoHop:pair('rg2','graph2'),twoHopScoped:pair('rg2Scoped','graph2')},
    truncatedCases:report.cases.filter(x=>x.truncated).length,
    directSiteCoverage:[report.cases.reduce((n,x)=>n+x.textMatchedDirectSites,0),report.cases.reduce((n,x)=>n+x.callerCount,0)],
    cases:report.cases};
  console.log(JSON.stringify(metrics,null,2));
} finally {db.close();}
