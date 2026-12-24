// A portable subset of SCIP with only compiler-bound, project-internal
// observations. No comments, source content, repository URL or absolute paths.
import fs from 'node:fs';
import {create,toBinary} from '@bufbuild/protobuf';
import {IndexSchema,SymbolRole} from '@scip-code/scip';
import {verifiedFilter} from './graph.mjs';
import {artifactPath} from './shards.mjs';
import {digest} from './files.mjs';

const token=s=>/^[A-Za-z0-9_$+-]+$/.test(s)?s:'`'+s.replaceAll('`','``')+'`';
const limit=48*1024*1024;
export function exportScip(db,out,version){
  const location=artifactPath(out,'.scip',true);
  const declared=new Map(),docs=new Map();
  const files=db.prepare('SELECT path,hash,lang FROM files ORDER BY path').all();
  const source=digest(JSON.stringify(files.map(f=>[f.path,f.hash])));
  const langs=new Map(files.map(f=>[f.path,f.lang]));
  const project='lcg local workspace '+source.slice(0,16)+' ';
  const add=(file,symbol,line,col,name,definition)=>{
    if(!docs.has(file))docs.set(file,{relativePath:file,language:langs.get(file),positionEncoding:2,occurrences:[]});
    docs.get(file).occurrences.push({range:[line-1,col-1,col-1+name.length],symbol,
      symbolRoles:definition?SymbolRole.Definition:SymbolRole.ReadAccess});
  };
  const rows=db.prepare(`SELECT r.name,r.line,r.col,s.path AS file,d.path AS target,d.id,d.line AS dl,
      d.col AS dc,d.name AS declaration,d.kind AS kind
    FROM refs r JOIN symbols s ON s.id=r.src JOIN symbols d ON d.id=r.dst
    WHERE ${verifiedFilter}
    ORDER BY s.path,r.line,r.col,d.path,d.line,d.col`);
  let uses=0;
  for(const row of rows.iterate()){
    let symbol=declared.get(row.id);
    if(!symbol){
      const prefix='f'+digest(row.target).slice(0,16)+'/d'+row.dl+'_'+row.dc+'/';
      const suffix=['function','method'].includes(row.kind)?'().':['class','type','interface','struct','enum'].includes(row.kind)?'#':'.';
      symbol=project+prefix+token(row.declaration)+suffix;
      declared.set(row.id,symbol);
      add(row.target,symbol,row.dl,row.dc,row.declaration,true);
    }
    add(row.file,symbol,row.line,row.col,row.name,false);
    if(++uses+declared.size>600000)throw Error('SCIP export too large. Use a narrower project root.');
  }
  if(!uses)throw Error('No local compiler bindings to export.');
  const documents=[...docs.values()].sort((a,b)=>a.relativePath<b.relativePath?-1:1);
  for(const doc of documents)doc.occurrences.sort((a,b)=>a.range[0]-b.range[0]||a.range[1]-b.range[1]);
  const index=create(IndexSchema,{metadata:{projectRoot:'file:///',textDocumentEncoding:1,
    toolInfo:{name:'local-code-graph',version}},documents});
  const bytes=toBinary(IndexSchema,index);
  if(bytes.length>limit)throw Error('SCIP export exceeds 48 MiB. Use a narrower root.');
  fs.writeFileSync(location,bytes,{flag:'wx',mode:0o600});
  return {status:'ok',source,location,sha256:digest(bytes),bytes:bytes.length,symbols:declared.size,uses,documents:documents.length};
}
