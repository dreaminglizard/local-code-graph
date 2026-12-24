import fs from 'node:fs';
import path from 'node:path';
import {relativePath,isWithin,MAX_BYTES,decode,digest} from './files.mjs';

// The scan stamp comes from files.mjs. Keep this adapter separate from the
// pinned directory exclusion policy. Compare the open handle and the final
// path with the scanned identity before passing any bytes to the compiler.
const stamp=st=>[st.size,st.mtimeNs,st.ctimeNs,st.ino].join(':');

// Native asynchronous reads share libuv's file pool without spinning up a JS
// engine or sending copies of every decoded file between worker isolates.
export async function readCurrentAsync(root,file){
  const target=path.join(root,relativePath(root,file.path));
  const actual=await fs.promises.realpath(target);
  if(path.relative(target,actual)!==''||!isWithin(root,actual))
    throw Error('Cannot read symlinks or paths outside the project.');
  const input=await fs.promises.open(target,fs.constants.O_RDONLY|(fs.constants.O_NOFOLLOW||0));
  try{
    const before=await input.stat({bigint:true});
    if(!before.isFile()||before.size>BigInt(MAX_BYTES))throw Error('Not a regular file within the size limit.');
    if(stamp(before)!==file.stamp)throw Error('File changed during indexing. Run sync again.');
    const length=Number(before.size);
    const data=Buffer.allocUnsafe(length);
    for(let i=0;i<length;){
      const {bytesRead}=await input.read(data,i,length-i,i);
      if(!bytesRead)throw Error('File changed during indexing. Run sync again.');
      i+=bytesRead;
    }
    const st=await fs.promises.lstat(target,{bigint:true});
    if(st.isSymbolicLink()||!st.isFile()||stamp(st)!==file.stamp||BigInt(data.length)!==st.size)
      throw Error('File changed during indexing. Run sync again.');
    return {text:decode(data),hash:digest(data)};
  }finally{await input.close();}
}
