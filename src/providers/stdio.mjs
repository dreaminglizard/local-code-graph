import {spawn} from 'node:child_process';

// One request at a time, one line per reply. Pipe closure terminates workers
// even when the MCP client exits unexpectedly. A parked compiler must not keep
// a standalone CLI alive.
export function compilerPipe(binary,args,tmp,label,timeout){
  const child=spawn(binary,args,{cwd:tmp.work,env:tmp.env,windowsHide:true,stdio:['pipe','pipe','pipe']});
  const handles=[child,...child.stdio];
  const close=new Promise(resolve=>child.once('close',resolve));
  const ref=()=>{for(const h of handles)h.ref?.();};
  const idle=()=>{for(const h of handles)h.unref?.();};
  let current,failed,buffer='',stderr='';
  const abort=()=>{if(child.exitCode===null&&!child.killed)child.kill();};
  const fail=reason=>{
    failed??=Error(label+' '+reason);
    if(current){clearTimeout(current.timer);current.reject(failed);current=null;}
    abort();
  };
  const request=line=>new Promise((resolve,reject)=>{
    if(failed)return reject(failed);
    if(current||/[\r\n]/.test(line))return reject(Error('Invalid compiler request'));
    ref();
    current={resolve,reject,timer:setTimeout(()=>fail('time limit'),timeout)};
    child.stdin.write(line+'\n');
  });
  child.stdout.setEncoding('utf8');
  child.stdout.on('data',s=>{
    if(!current)return fail('unexpected output');
    buffer+=s;
    if(buffer.length>96*1024*1024)return fail('oversized response');
    if(!s.includes('\n'))return;
    if(!s.endsWith('\n')||s.indexOf('\n')!==s.length-1)return fail('invalid response');
    const body=buffer.trimEnd();
    buffer='';
    clearTimeout(current.timer);current.resolve(body);current=null;
    idle();
  });
  child.stderr.setEncoding('utf8');
  child.stderr.on('data',s=>{if(stderr.length<4096)stderr+=s;});
  child.stdin.on('error',()=>fail('input closed'));
  child.stdout.on('error',()=>fail('output closed'));
  child.stderr.on('error',()=>fail('error pipe closed'));
  child.on('error',()=>fail('failed to start'));
  child.on('close',code=>fail('exited '+code+(/heap limit|out of memory|OutOfMemoryError/i.test(stderr)?
      ' (heap limit)':/\bERR_ACCESS_DENIED\b/.test(stderr)?' (access denied)':'')));
  const dispose=async()=>{
    ref();
    if(!child.stdin.destroyed)child.stdin.end();
    const stop=setTimeout(abort,1400);
    try{await close;}finally{clearTimeout(stop);}
  };
  return {request,abort,dispose,get failed(){return !!failed;},get stderr(){return stderr;}};
}
