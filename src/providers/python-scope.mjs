import path from 'node:path';
import {getParser} from '../parser.mjs';

// A narrower plan is only available with both revisions in the same private
// workspace. It is subordinate to the complete reverse import/caller closure.
// No type, method target or overload is inferred here. All selected queries
// still execute in Pyright against every source in the project.
const words=text=>new Set(text.normalize('NFKC').match(/[\p{ID_Start}_]\p{ID_Continue}*/gu)||[]);
const intersects=(a,b)=>{for(const x of a)if(b.has(x))return true;return false;};
const dangerous=/\b(?:global|nonlocal|exec|eval|globals|locals|setattr|delattr|getattr|__getattr__|__getattribute__|__import__|import_module|__all__)\b/;
const clean=s=>/^[A-Za-z_]\w*$/.test(s)&&!s.startsWith('__');
const plainImport=/^\s*from\s+[.\w]+\s+import\s+[\w ,\t]+(?:#.*)?$/;
function describe(parser,text){
  const tree=parser.parse(text);
  if(!tree)return null;
  try{
    if(tree.rootNode.hasError)return null;
    const defs=[],outside=[],seen=new Set();
    const top=tree.rootNode.namedChildren;
    // A plain module docstring and standalone comments do not read any
    // identifiers. Keep all annotations, assigned strings and f-strings.
    let lexical=text;
    for(const d of top){
      if(d.type!=='comment'&&!(d.type==='expression_statement'&&d.namedChildCount===1&&
        d.firstNamedChild.type==='string'&&/^[uUrR]?["']/.test(d.text)))continue;
      lexical=lexical.slice(0,d.startIndex)+d.text.replace(/[^\r\n]/g,' ')+lexical.slice(d.endIndex);
    }
    if(dangerous.test(lexical))return null;
    let prev=0;
    for(const d of top){
      if(d.type!=='function_definition'||d.startPosition.column!==0)continue;
      const n=d.childForFieldName('name'),body=d.childForFieldName('body');
      if(!n||!body||!clean(n.text)||seen.has(n.text)||text[n.startIndex]==='\\')return null;
      seen.add(n.text);
      const first=d.startPosition.row+1,last=d.endPosition.row+1;
      const prefix=text.slice(prev,body.startIndex);
      const content=text.slice(body.startIndex,body.endIndex);
      if(content!==body.text||body.endIndex!==d.endIndex)return null;
      const head=lexical.slice(prev,n.startIndex)+' '+lexical.slice(n.endIndex,body.startIndex);
      outside.push(head);
      defs.push({name:n.text,first,last,prefix,start:d.startIndex,stop:d.endIndex,
        header:text.slice(d.startIndex,body.startIndex),content,names:words(content)});
      prev=d.endIndex;
    }
    outside.push(lexical.slice(prev));
    // Names in direct import statements are handled with the actual alias
    // table. A multiline import, decorator, class or global use stays visible.
    const outer=words(outside.join('\n').split('\n').filter(line=>!plainImport.test(line)).join('\n'));
    return {text,defs,outer};
  }finally{tree.delete();}
}
function edits(a,b){
  if(!a||!b)return null;
  const changed=new Set();
  const count=Math.min(a.defs.length,b.defs.length);
  for(let i=0;i<count;i++){
    const x=a.defs[i],y=b.defs[i];
    if(x.name!==y.name||x.prefix!==y.prefix||x.first!==y.first||x.last!==y.last)return null;
    if(x.content===y.content)continue;
    // Nested declarations have their own possibly relocated targets.
    if(/\b(?:def|class|yield|import|lambda)\b/.test(x.content+'\n'+y.content))return null;
    changed.add(x.name);
  }
  const tail=m=>m.text.slice(count?m.defs[count-1].stop:0);
  if(a.defs.length===b.defs.length){
    if(tail(a)!==tail(b))return null;
  }else{
    // New/deleted top-level functions at EOF. Every preexisting declaration
    // must still have the same location. No decorators or intervening code.
    const [more,less]=a.defs.length>b.defs.length?[a,b]:[b,a];
    const preceding=tail(less);
    if(!tail(more).startsWith(preceding))return null;
    let cursor=(count?more.defs[count-1].stop:0)+preceding.length;
    for(const d of more.defs.slice(count)){
      if(d.start<cursor||more.text.slice(cursor,d.start).trim()||!d.header.startsWith('def '))return null;
      changed.add(d.name);
      cursor=d.stop;
    }
    if(more.text.slice(cursor).trim())return null;
  }
  return changed.size?changed:null;
}
function propagate(info,initial){
  if(!info||!initial)return null;
  const exposed=new Set(initial);
  const ranges=[];
  const marked=new Set();
  for(;;){
    if(intersects(exposed,info.outer))return null;
    let more=false;
    for(const d of info.defs){
      if(marked.has(d.name)||!intersects(exposed,d.names))continue;
      if(/\b(?:global|nonlocal|class|yield)\b/.test(d.content))return null;
      marked.add(d.name);ranges.push([d.first,d.last]);
      exposed.add(d.name);more=true;
    }
    if(!more)return {exposed,ranges};
  }
}
function imported(file,rows,names){
  if(!rows?.length||!names)return null;
  const stem=path.posix.parse(file).name;
  const selected=new Set();
  for(const r of rows){
    if(!clean(r.alias)||!clean(r.name))return null;
    const leaf=r.spec.replace(/\s+/g,'').split('.').at(-1);
    if(leaf===stem){
      if(names.has(r.name))selected.add(r.alias);
    }else if(r.name===stem){
      // "from pkg import submodule" exposes the entire module as a value.
      selected.add(r.alias);
    }else return null;
  }
  return selected;
}
export async function pythonScope(tmp,prior,revision,closure){
  const {known,initial,inverse,imports}=closure;
  if(!revision||!initial?.size||!inverse||!imports)return null;
  for(const file of initial)if(revision.get(file)?.hash!==known.get(file)?.hash)return null;
  const parser=await getParser('python');
  const info=new Map(),plans=new Map(),queue=[],all=new Set(initial);
  const inspect=file=>{
    if(!info.has(file))info.set(file,describe(parser,tmp.byPath.get(file).text));
    return info.get(file);
  };
  const mark=(file,next)=>{
    const prev=plans.get(file);
    if(prev===null)return;
    if(prev&&next&&[...next.exposed].every(s=>prev.exposed.has(s))&&
       next.ranges.every(([a,b])=>prev.ranges.some(([c,d])=>a===c&&b===d)))return;
    plans.set(file,next);queue.push(file);
  };
  for(const file of initial){
    const old=describe(parser,revision.get(file).text),now=inspect(file);
    const names=edits(old,now);
    const a=propagate(old,names),b=propagate(now,names);
    mark(file,a&&b?{exposed:new Set([...a.exposed,...b.exposed]),ranges:[]}:null);
  }
  const ambiguous=new Set(prior.ambiguousFiles);
  for(let i=0;i<queue.length;i++){
    const file=queue[i],source=plans.get(file);
    for(const consumer of inverse.get(file)||[]){
      if(consumer===file)continue; // Same-file use is closed in propagate().
      if(plans.get(consumer)===null)continue;
      const mapped=imported(file,imports.get(consumer)?.get(file),source?.exposed);
      if(!mapped||ambiguous.has(consumer)){
        mark(consumer,null);continue;
      }
      if(!mapped.size)continue;
      const current=plans.get(consumer);
      for(const name of current?.exposed||[])mapped.add(name);
      const plan=propagate(inspect(consumer),mapped);
      mark(consumer,plan);
    }
  }
  for(const [file,plan] of plans)if(!plan)all.add(file);
  if(closure.explain)closure.explain(plans,all);
  const accepts=(file,line)=>all.has(file)||!!plans.get(file)?.ranges.some(([a,b])=>a<=line&&line<=b);
  return {accepts,all};
}
