import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { verifiedProviders } from './graph.mjs';
export function reportHtml(result) {
  const {nodes,links,partial,totals,focus,checked,indexed,policy}=result;
  const data={nodes,links,partial,totals,focus,checked,indexed,policy,verifiedProviders,project:path.basename(result.root)};
  const json=JSON.stringify(data).replace(/[<>&\u2028\u2029]/g,ch=>'\\u'+ch.charCodeAt(0).toString(16).padStart(4,'0'));
  const nonce=randomBytes(18).toString('base64');
  return fs.readFileSync(new URL('./report.html',import.meta.url),'utf8')
    .replaceAll('__NONCE__',nonce).replace('__GRAPH_JSON__',()=>json);
}
export function writeReport(result,out) {
  if(typeof out!=='string' || !/\.html?$/i.test(out) || /^[\\/]{2}/.test(out)) throw Error('Use a local .html file.');
  const location=path.resolve(out);
  fs.writeFileSync(location,reportHtml(result),{encoding:'utf8',flag:'wx',mode:0o600});
  return location;
}
