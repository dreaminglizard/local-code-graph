// Transport for trusted, offline, independent parser processes. Only relative
// names, syntax facts and hashes cross the boundary. Semantic binding and all
// database writes take place once, on the coordinator's current checkout.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { deflateRawSync, inflateRawSync } from 'node:zlib';
import { scanMembers } from './workspace.mjs';
import { digest } from './files.mjs';
import { parseQueue } from './parallel.mjs';

const format='lcg-part-1.3.1',MiB=1048576;
const verify=(ok,error='Invalid parser shard')=>{if(!ok)throw Error(error);};
const hex=/^[0-9a-f]{64}$/;
const bounded=(s,max)=>typeof s==='string'&&s.length<=max&&!s.includes('\0');
const number=(n,lo,hi)=>Number.isSafeInteger(n)&&n>=lo&&n<=hi;
export function artifactPath(input,extension,creating=false){
  verify(bounded(input,4096) && input && !/^[\\/]{2}|^[a-z]+:\/\//i.test(input),'Use a local artifact path.');
  const file=path.resolve(input);
  verify((!extension||file.endsWith(extension))&&!file.slice(path.parse(file).root.length).includes(':'),
    'Expected a regular '+(extension||'local')+' file.');
  const parent=path.dirname(file);
  verify(path.relative(fs.realpathSync.native(parent),parent)===''&&!fs.lstatSync(parent).isSymbolicLink(),'Linked artifact directory.');
  if(creating)verify(!fs.existsSync(file),'Choose a new artifact path.');
  else verify(!fs.lstatSync(file).isSymbolicLink()&&fs.lstatSync(file).isFile()&&
    path.relative(fs.realpathSync.native(file),file)==='','Expected a regular artifact.');
  return file;
}
function inventory(files,n){
  verify(number(n,2,64) && n<=files.length,'Choose 2 to 64 parts and at least one file per part.');
  const parts=Array.from({length:n},()=>({paths:[]}));
  const order=new Map();
  // A file edit (including a size change) or addition must not invalidate
  // the other machines' work. Boundaries depend only on relative names.
  for(const f of files){
    const k=Number.parseInt(digest(f.path).slice(0,8),16)%n;
    parts[k].paths.push(f);
    order.set(f.path,k+1);
  }
  const identity=list=>digest(JSON.stringify(list.map(f=>[f.path,f.lang,f.test,f.bytes])));
  for(const part of parts)part.key=identity(part.paths);
  return {parts,order,key:identity(files)};
}
export async function shard(root,opt){
  const parsed=String(opt.part||'').match(/^([1-9]\d?)\/([1-9]\d?)$/);
  verify(parsed && +parsed[1]<=+parsed[2],'Use --part 1/3 through --part 3/3, for example.');
  const part=+parsed[1],total=+parsed[2];
  const file=artifactPath(opt.out,'.lcgpart',true);
  const start=performance.now();
  const {files}=scanMembers(root,opt.members);
  const {parts,key}=inventory(files,total);
  const tasks=parts[part-1].paths;
  const sha=createHash('sha256');
  const fd=fs.openSync(file,'wx',0o600);
  let size=0;
  function put(record,hashed=true){
    const line=Buffer.from(JSON.stringify(record)+'\n');
    verify(line.length<=24*MiB&&(size+=line.length)<=384*MiB,'Shard too large. Use more parts.');
    if(hashed)sha.update(line);
    fs.writeFileSync(fd,line);
  }
  try{
    put({format,part,total,key,partition:parts[part-1].key,count:tasks.length});
    const pool=await parseQueue(tasks,opt.workers,async(f,extract,read)=>{
      const raw=await read(root,f);
      const parsed=await extract(f,raw.text);
      const body=Buffer.from(JSON.stringify(parsed));
      verify(body.length<=24*MiB,'Parsed file too large to distribute.');
      put([f.path,raw.hash,deflateRawSync(body,{level:1}).toString('base64')]);
    });
    const checksum=sha.digest('hex');put({checksum},false);
    fs.fsyncSync(fd);
    return {status:'ok',command:'shard',part,total,key,checksum,location:file,count:tasks.length,bytes:size,pool,
      timeMs:Math.round(performance.now()-start)};
  }finally{fs.closeSync(fd);}
}
async function* lines(file){
  let pending=Buffer.alloc(0);
  for await(const chunk of fs.createReadStream(file,{highWaterMark:256*1024})){
    const data=pending.length?Buffer.concat([pending,chunk]):chunk;
    let start=0;
    for(;;){
      const end=data.indexOf(10,start);
      if(end<0)break;
      verify(end>start&&end-start<=24*MiB);
      yield data.subarray(start,end+1);start=end+1;
    }
    pending=data.subarray(start);
    verify(pending.length<=24*MiB);
  }
  verify(!pending.length,'Truncated shard.');
}
function validate(parsed,text,f){
  const {symbols,refs,imports,diagnostic}=parsed;
  const rows=text.split('\n');
  verify(Array.isArray(symbols)&&number(symbols.length,1,30002)&&Array.isArray(refs)&&refs.length<=60002 &&
    Array.isArray(imports)&&imports.length<=60002&&bounded(diagnostic,1024));
  const position=v=>number(v.line,1,rows.length)&&number(v.col,1,rows[v.line-1].length+1);
  for(const [i,s] of symbols.entries()){
    verify(position(s)&&bounded(s.name,240)&&bounded(s.qual,65536)&&bounded(s.kind,80)&&/^[a-z_]+$/.test(s.kind)&&
      number(s.end,s.line,rows.length)&&number(s.test,0,1));
    verify(i?number(s.parent,0,i-1)&&s.kind!=='file':
      s.parent===null&&s.name==='<module>'&&s.kind==='file'&&s.line===1&&s.end===rows.length&&s.test===f.test);
  }
  for(const r of refs)verify(position(r)&&number(r.src,0,symbols.length-1)&&bounded(r.name,240)&&
    bounded(r.owner,512)&&bounded(r.kind,32)&&/^[a-z_]+$/.test(r.kind));
  for(const m of imports)verify(number(m.line,1,rows.length)&&bounded(m.spec,480)&&bounded(m.alias,200)&&bounded(m.name,200));
  return parsed;
}
export async function loadShards(files,input,verifySyntax){
  const total=input.length,plan=inventory(files,total);
  const parts=new Set(),map=new Map();
  let bytes=0,reused=0;
  for(const name of input){
    const file=artifactPath(name,'.lcgpart');
    const size=fs.statSync(file).size;
    verify(size<=384*MiB&&(bytes+=size)<=768*MiB,'Too much shard data.');
    let header,n=0,finished=false;
    const sha=createHash('sha256');
    for await(const line of lines(file)){
      verify(!finished,'Unexpected data after shard checksum.');
      const obj=JSON.parse(line.toString('utf8'));
      if(!header){
        verify(obj?.format===format&&obj.total===total&&number(obj.part,1,total)&&!parts.has(obj.part)&&
          obj.partition===plan.parts[obj.part-1].key&&obj.count===plan.parts[obj.part-1].paths.length&&hex.test(obj.key),'Missing, duplicate or mismatched parser shards.');
        if(obj.key!==plan.key)reused++;
        header=obj;parts.add(obj.part);
      }else if(n<header.count){
        verify(Array.isArray(obj)&&obj.length===3&&plan.order.get(obj[0])===header.part&&!map.has(obj[0])&&
          typeof obj[1]==='string'&&hex.test(obj[1])&&bounded(obj[2],24*MiB),'Out-of-scope or duplicate shard record.');
        map.set(obj[0],{hash:obj[1],data:Buffer.from(obj[2],'base64')});n++;
      }else{
        verify(obj?.checksum===sha.digest('hex'),'Shard checksum mismatch.');
        finished=true;continue;
      }
      sha.update(line);
    }
    verify(finished,'Truncated shard.');
  }
  verify(parts.size===total&&map.size===files.length,'Incomplete shard set.');
  return {total,bytes,reused,key:plan.key,async read(f,raw){
    const entry=map.get(f.path);
    verify(entry&&entry.hash===raw.hash,'Source differs from parser shard. Regenerate the affected part.');
    map.delete(f.path);
    const body=inflateRawSync(entry.data,{maxOutputLength:24*MiB});
    const result=validate(JSON.parse(body.toString('utf8')),raw.text,f);
    if(verifySyntax){
      const local=await (await import('./parser.mjs')).extract(f,raw.text);
      verify(JSON.stringify(local)===JSON.stringify(result),'Shard does not match locally parsed syntax.');
    }
    return result;
  }};
}
