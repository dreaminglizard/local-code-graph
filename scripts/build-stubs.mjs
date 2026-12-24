// Deterministically repack Pyright's pinned, Apache-2.0 typeshed stdlib.
// All original files and notices remain in node_modules/pyright.
import {readFileSync,readdirSync,lstatSync,realpathSync,writeFileSync,existsSync} from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {createHash} from 'node:crypto';
import {deflateRawSync} from 'node:zlib';
import assert from 'node:assert/strict';
const base=path.dirname(fileURLToPath(import.meta.resolve('pyright/langserver.index.js')));
const dir=path.join(base,'dist','typeshed-fallback');
const lib=path.join(dir,'stdlib');
assert.equal(JSON.parse(readFileSync(path.join(base,'package.json'))).version,'1.1.414');
assert.equal(readFileSync(path.join(dir,'commit.txt'),'utf8').trim(),'289e5d3568961c8bcd33d01eef5b7ec5e1ad33ad');
assert.equal(realpathSync.native(lib),lib);
function walk(root,all=[]){
  for(const item of readdirSync(root,{withFileTypes:true})){
    const p=path.join(root,item.name);
    assert(!item.isSymbolicLink()&&p.startsWith(lib+path.sep));
    if(item.isDirectory())walk(p,all);
    else if(item.isFile()&&item.name.endsWith('.pyi'))all.push(path.relative(lib,p).split(path.sep).join('/'));
  }
  return all;
}
const names=walk(lib).sort();
assert.equal(names.length,752);
assert.equal(new Set(names.map(n=>n.toLowerCase())).size,names.length);
const rows=names.map(rel=>{
  const file=path.resolve(lib,rel);
  assert.equal(realpathSync.native(file),file);
  const b=readFileSync(file),text=b.toString('utf8');
  assert(b.equals(Buffer.from(text)));
  return [rel,text];
});
const body=Buffer.from(JSON.stringify(rows));
const hash=createHash('sha256').update(body).digest('hex');
const out=fileURLToPath(new URL('../src/providers/python-stdlib.deflate',import.meta.url));
if(existsSync(out))assert(lstatSync(out).isFile()&&realpathSync.native(out)===out);
const compressed=deflateRawSync(body,{level:9});
writeFileSync(out,compressed);
console.log('typeshed stdlib',rows.length,body.length,compressed.length,hash);
