// Optional installation-time HotSpot class data sharing. The compiler sees
// only this built-in sample, never a project or a workspace classpath.
import fs from 'node:fs';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {digest} from '../src/files.mjs';
import {stage} from '../src/providers/stage.mjs';
import {kotlinBuildTools,verifiedKotlinAdapter,kotlinArchiveSpec,checkedArchive,kotlinVmFlags} from '../src/providers/jvm.mjs';

const sample=`package local.starter
interface HasValue { val value: Double }
data class Index(override val value: Double): HasValue
object Numbers {
  fun wrap(value: Double) = Index(value)
  fun wrap(value: Int) = Index(value.toDouble())
}
fun read(input: List<Int>): List<Double> {
  val output = mutableListOf<HasValue>()
  for(n in input) output.add(Numbers.wrap(n))
  return output.map { it.value }
}
fun entry(): Double = read(listOf(1,2,3)).sum()
`;
function build(){
  const start=performance.now();
  const {home,cp,suffix}=kotlinBuildTools();
  const plugin=verifiedKotlinAdapter();
  const binary=path.join(home,'bin','java'+suffix);
  const spec=kotlinArchiveSpec(binary,cp,plugin);
  const status=checkedArchive(spec);
  if(status==='verified')return {state:'verified',bytes:fs.statSync(spec.archive).size};
  if(fs.existsSync(spec.dir))throw Error('A different or incomplete archive is present. Leaving it untouched.');
  fs.mkdirSync(spec.parent,{recursive:true,mode:0o700});
  if(fs.realpathSync.native(spec.parent)!==spec.parent||fs.lstatSync(spec.parent).isSymbolicLink())
    throw Error('Invalid compiler cache directory');
  const tmp=stage(null,[{path:'Sample.kt'}],new Map([['Sample.kt',{text:sample}]]));
  let draft;
  try{
    draft=fs.mkdtempSync(path.join(spec.parent,'build-'));
    const out=path.join(draft,'classes.jsa');
    const args=[...kotlinVmFlags(),'-Xlog:cds=error:stderr','-Dfile.encoding=UTF-8',
      '-Duser.home='+tmp.work,'-Djava.io.tmpdir='+tmp.work,'-cp',[...cp,plugin].join(path.delimiter),
      'lcg.LcgK2Session','-jvm-target','17','-no-stdlib','-no-reflect','-classpath',cp.slice(0,2).join(path.delimiter),
      '-Xplugin='+plugin,'-d',path.join(tmp.work,'out'),tmp.folder];
    const run=flags=>{
      const r=spawnSync(binary,[...flags,...args],{cwd:tmp.work,env:tmp.env,windowsHide:true,
        timeout:180000,encoding:'utf8',input:'START\n',maxBuffer:16*1024**2});
      const match=r.stdout?.match(/^OK\t([a-zA-Z0-9+/=]+)\r?$/m);
      if(r.status!==0||!match)throw Error('JVM could not prepare or load shared classes'+
        (r.error?.code?' ('+r.error.code+')':r.stderr?' ('+r.stderr.trim().slice(0,160)+')':''));
      const events=Buffer.from(match[1],'base64').toString('utf8');
      if(!events.includes('LCG-BASE\t1')||!events.includes('LCG\tcall\t'))throw Error('Incomplete K2 preparation');
      return digest(events);
    };
    const before=run(['-Xshare:auto','-XX:ArchiveClassesAtExit='+out]);
    const after=run(['-Xshare:on','-XX:SharedArchiveFile='+out]);
    if(before!==after)throw Error('K2 results changed with shared classes');
    if(kotlinArchiveSpec(binary,cp,plugin).key!==spec.key)throw Error('Compiler changed during preparation');
    const st=fs.lstatSync(out);
    if(!st.isFile()||st.isSymbolicLink()||!st.size||st.size>256*1024**2)throw Error('Invalid shared class file');
    const record={format:1,key:spec.key,bytes:st.size,sha256:digest(fs.readFileSync(out))};
    fs.writeFileSync(path.join(draft,'index.json'),JSON.stringify(record)+'\n',{flag:'wx',mode:0o600});
    if(fs.realpathSync.native(draft)!==draft||path.dirname(draft)!==spec.parent||
       path.dirname(spec.dir)!==spec.parent||fs.existsSync(spec.dir))throw Error('Compiler cache changed during preparation');
    fs.renameSync(draft,spec.dir);
    draft=null;
    if(checkedArchive(spec)!=='verified')throw Error('Shared class integrity check failed');
    return {state:'created',bytes:record.bytes,ms:Math.round(performance.now()-start)};
  }finally{
    tmp.cleanup();
    if(draft&&fs.existsSync(draft)){
      if(fs.realpathSync.native(draft)!==draft||path.dirname(draft)!==spec.parent||!path.basename(draft).startsWith('build-'))
        throw Error('Unexpected compiler cache location');
      fs.rmSync(draft,{recursive:true,force:true,maxRetries:4});
    }
  }
}
try{console.log('K2 shared classes',JSON.stringify(build()));}
catch(e){
  if(!process.argv.includes('--if-available'))throw e;
  console.warn('K2 shared classes not prepared. The ordinary compiler path remains available. '+e.message);
}
