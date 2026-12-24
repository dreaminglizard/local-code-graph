import { parentPort } from 'node:worker_threads';
import { extract } from './parser.mjs';

// Only detached strings and file metadata enter the worker. It has no database,
// source root or project command. The parent validates and commits every result.
if(parentPort)parentPort.on('message',async ({file,text})=>{
  try {parentPort.postMessage({parsed:await extract(file,text)});}
  catch(e){parentPort.postMessage({error:String(e.message).slice(0,300)});}
});
