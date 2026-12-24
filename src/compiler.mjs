// Type checking runs against an in-memory, allow-listed project. There is no
// ts.sys fallback, package script execution, plugin loading or automatic typing acquisition.
import path from 'node:path';
import fs from 'node:fs';
import { decode, digest, readCurrent, safeRead, toPosix } from './files.mjs';
import { matchingInputs,useSnapshot } from './resident.mjs';

const js = new Set(['typescript','tsx','javascript']);
const virtual = '/project/';
const standard = '/ts-standard/';
const virtualName = file => virtual+file;
const posix = path.posix;
const norm = p => posix.normalize(toPosix(p));
export const isJS = file => js.has(file.lang);
export function tsConfiguration(root) {
  for(const filename of ['tsconfig.json','jsconfig.json']) {
    const file=path.join(root,filename);
    if(fs.existsSync(file) && fs.lstatSync(file).isFile()) {
      const src=decode(safeRead(root,filename,512*1024));
      return {filename,src,key:digest(src)};
    }
  }
  return {key:'none'};
}
const location=(sf,start)=>{
  const p=sf.getLineAndCharacterOfPosition(start);
  return {line:p.line+1,col:p.character+1};
};
export async function checkBindings(root,files,changed,config,mode,{force=false,prior}={}) {
  const list=files.filter(isJS);
  const bytes=list.reduce((s,f)=>s+f.bytes,0);
  if(!list.length) return {status:'not-applicable',entries:[]};
  if(mode==='fast') return {status:'off (fast mode)',entries:[]};
  if(mode!=='full' && (list.length>1000 || bytes>8*1024*1024))
    return {status:'syntax-only (automatic 1,000 file / 8 MiB checker limit)',entries:[]};
  if(list.length>4000 || bytes>25*1024*1024)
    throw Error('Type checking above 4,000 JS/TS files or 25 MiB requires a smaller --root. Use auto or fast mode.');
  const ts=(await import('typescript')).default;
  const opts={
    allowJs:true,checkJs:true,allowImportingTsExtensions:true,jsx:ts.JsxEmit.Preserve,
    target:ts.ScriptTarget.Latest,module:ts.ModuleKind.ESNext,moduleResolution:ts.ModuleResolutionKind.Bundler,
    lib:['lib.es2022.d.ts'],types:[],noEmit:true,skipLibCheck:true,useDefineForClassFields:true,
    noImplicitAny:false,allowSyntheticDefaultImports:true,disableSourceOfProjectReferenceRedirect:true,
  };
  let note='';
  if(config.paths && Object.keys(config.paths).length) {
    opts.baseUrl=virtual;opts.paths=config.paths;note='; local workspace';
  }
  if(config.src) {
    const parsed=ts.parseConfigFileTextToJson(config.filename,config.src);
    const o=parsed.config?.compilerOptions;
    if(parsed.error) note='; invalid config ignored';
    else if(parsed.config?.extends) note='; extended configs not loaded';
    if(o && typeof o.baseUrl==='string' && !/^(?:[A-Za-z]:|[\\/])/.test(o.baseUrl)) {
      const base=posix.resolve(virtual,toPosix(o.baseUrl));
      if((base+'/').startsWith(virtual)) opts.baseUrl=base;
    }
    if(o?.paths && typeof o.paths==='object') {
      const entries=Object.entries(o.paths).filter(([k,v])=>k.length<256 && Array.isArray(v) &&
        v.length<64 && v.every(s=>typeof s==='string' && s.length<512));
      opts.paths=Object.fromEntries(entries);
      opts.baseUrl??=virtual;
    }
  }
  const scope=digest(JSON.stringify([ts.version,opts,config.key,list.map(f=>f.path)]));
  const retain=mode==='auto';
  const transfer=state=>{
    changed=matchingInputs(list,changed,file=>{
      const sf=state.sources?.get(virtualName(file));
      if(sf)return {hash:sf.version,text:sf.text};
    });
  };
  return useSnapshot('typescript',root,scope,{retain,reset:force,transfer},()=>({builtins:new Map()}),(state,hot)=>{
    const previous=hot?state.facts:retain&&!force?prior?.():null;
    const before=previous?.scope===scope?previous:null;
    const result=checkProgram(ts,opts,root,list,changed,state,before,note,scope);
    state.facts=result.facts;
    return {...result,hot};
  });
}

// Only the name being invoked is a callee. In a.b(c) neither a nor c is
// the call. TypeScript has already applied control-flow narrowing here.
function invocation(ts,node){
  let expr=node;
  if(ts.isPropertyAccessExpression(expr.parent)&&expr.parent.name===expr)expr=expr.parent;
  while(ts.isParenthesizedExpression(expr.parent)||ts.isNonNullExpression(expr.parent))expr=expr.parent;
  return ts.isCallExpression(expr.parent)&&expr.parent.expression===expr?expr.parent:null;
}
function symbolAt(ts,checker,node){
  const sym=checker.getSymbolAtLocation(node);
  return sym&&(sym.flags&ts.SymbolFlags.Alias)?checker.getAliasedSymbol(sym):sym;
}
// A merged symbol can hold one overload group per receiver, plus plain
// properties. Only discard signatures backed by a body in that same group.
function implementations(ts,sym){
  const raw=sym?.declarations||[];
  if(raw.length<2)return raw;
  const decls=[...new Set(raw)];
  const bodies=decls.filter(d=>d.body&&!ts.isSetAccessorDeclaration(d));
  if(!bodies.length)return decls;
  const owners=new Set(bodies.map(d=>d.parent));
  return decls.filter(d=>!owners.has(d.parent)||(d.body&&!ts.isSetAccessorDeclaration(d)));
}
function inner(ts,value){
  while(value&&ts.isParenthesizedExpression(value))value=value.expression;
  return value;
}
// A function declaration or immutable chain can supply a concrete value.
// Resolve shorthand via its value symbol, never by a same-name search.
function functionValue(ts,checker,sym){
  const seen=new Set();
  while(sym){
    if(sym.flags&ts.SymbolFlags.Alias)sym=checker.getAliasedSymbol(sym);
    if(!sym||seen.has(sym))return;
    seen.add(sym);
    const choices=implementations(ts,sym);
    if(choices.length!==1)return;
    const decl=choices[0];
    if(ts.isFunctionDeclaration(decl)&&decl.body)return {decl,signatures:sym.declarations};
    if(!ts.isVariableDeclaration(decl)||!(decl.parent.flags&ts.NodeFlags.Const))return;
    const init=inner(ts,decl.initializer);
    if(!init)return;
    if(ts.isArrowFunction(init)||ts.isFunctionExpression(init))return {decl,signatures:[init]};
    if(!ts.isIdentifier(init))return;
    sym=symbolAt(ts,checker,init);
  }
}
function propertyValue(ts,checker,d){
  if(ts.isShorthandPropertyAssignment(d)){
    return functionValue(ts,checker,checker.getShorthandAssignmentValueSymbol(d))||{};
  }
  if(ts.isPropertyAssignment(d)){
    const init=inner(ts,d.initializer);
    if(ts.isIdentifier(init))return functionValue(ts,checker,symbolAt(ts,checker,init))||{};
  }
}
function exactValue(checker,call,value){
  const signature=value?.decl&&checker.getResolvedSignature(call)?.declaration;
  if(signature&&value.signatures.includes(signature))return value.decl;
}

// A conditional expression may name several actual functions. Keep only
// alternatives directly present in the source, without expanding data flow
// through parameters, mutable locals or a call returning another closure.
function conditionalBodies(ts,checker,expr,coordinates){
  const todo=[expr],candidates=new Map();
  while(todo.length){
    const part=todo.pop();
    if(ts.isParenthesizedExpression(part))todo.push(part.expression);
    else if(ts.isConditionalExpression(part))todo.push(part.whenFalse,part.whenTrue);
    else if(ts.isIdentifier(part)){
      const value=functionValue(ts,checker,symbolAt(ts,checker,part));
      const target=coordinates(value?.decl);
      if(target)candidates.set(JSON.stringify(target),target);
    }
  }
  return [...candidates.values()];
}

// Explicit writes to shared methods can live in a sibling of the caller.
// Record the declaration being changed, not its spelling. A changed write
// set invalidates even readers with no dependency on the assigning file.
function propertyWrites(ts,checker,sources,dirty,before,coordinates){
  const writes=[],bySlot=new Map();
  if(dirty)for(const change of before.writes||[]){
    if(!dirty.has(virtualName(change.file)))writes.push(change);
  }
  for(const sf of sources.values()){
    if(dirty&&!dirty.has(sf.fileName))continue;
    const file=sf.fileName.slice(virtual.length);
    function collect(node){
      const assignment=ts.isBinaryExpression(node)&&node.operatorToken.kind>=ts.SyntaxKind.FirstAssignment&&
        node.operatorToken.kind<=ts.SyntaxKind.LastAssignment;
      const lhs=inner(ts,assignment?node.left:ts.isDeleteExpression(node)?node.expression:undefined);
      if(lhs&&(ts.isPropertyAccessExpression(lhs)||
        ts.isElementAccessExpression(lhs)&&ts.isStringLiteralLike(lhs.argumentExpression))){
        const sym=ts.isPropertyAccessExpression(lhs)?symbolAt(ts,checker,lhs.name):
          checker.getPropertyOfType(checker.getTypeAtLocation(lhs.expression),lhs.argumentExpression.text);
        for(const d of implementations(ts,sym)){
          if(!ts.isShorthandPropertyAssignment(d)&&!ts.isPropertyAssignment(d)&&!ts.isMethodDeclaration(d))continue;
          const slot=coordinates(d);
          if(!slot)continue;
          const values=assignment?conditionalBodies(ts,checker,node.right,coordinates):[];
          writes.push({file,slot,values});
        }
      }
      ts.forEachChild(node,collect);
    }
    collect(sf);
  }
  writes.sort((a,b)=>a.file<b.file?-1:a.file>b.file?1:
    (a.slot.target<b.slot.target?-1:a.slot.target>b.slot.target?1:0)||a.slot.dline-b.slot.dline||a.slot.dcol-b.slot.dcol);
  for(const {slot,values} of writes){
    const key=JSON.stringify(slot);
    if(!bySlot.has(key))bySlot.set(key,[]);
    bySlot.get(key).push(...values);
  }
  return {writes,bySlot};
}

// Array best-common-type inference can collapse structurally equal records
// to one arbitrary source declaration. Recover the individual element types
// of a literal for-of, including spreads. Keep the checker's narrowing.
function loopMembers(ts,checker,bindings,access){
  const receiver=inner(ts,access.expression);
  if(!ts.isIdentifier(receiver)||!bindings.has(receiver.text))return;
  const decl=checker.getSymbolAtLocation(receiver)?.valueDeclaration;
  const list=bindings.get(receiver.text).get(decl);
  if(!list)return;
  if(!list.types){
    const types=list.types=new Set();
    function add(type,spread=false){
      if(!type)return;
      if(type.isUnion())for(const member of type.types)add(member,spread);
      else if(spread)add(checker.getIndexTypeOfType(type,ts.IndexKind.Number));
      else types.add(type);
    }
    for(const item of list.array.elements){
      const spread=ts.isSpreadElement(item);
      add(checker.getTypeAtLocation(spread?item.expression:item),spread);
    }
  }
  if(list.types.size<2)return;
  const current=checker.getTypeAtLocation(receiver),decls=new Set();
  for(const type of list.types){
    if(!checker.isTypeAssignableTo(type,current))continue;
    const symbol=checker.getPropertyOfType(type,access.name.text);
    for(const declaration of implementations(ts,symbol))decls.add(declaration);
  }
  if(decls.size>1)return [...decls];
}

// Inferred result types can reuse a property symbol from an unrelated
// structurally equal object. For a property of a direct call, inspect
// object literals returned by its resolved body. Inline callbacks of a
// returned call are possible origins only, never a proven call path.
function returnedMembers(ts,checker,access,symbol,memo){
  let call=inner(ts,access.expression);
  if(ts.isAwaitExpression(call))call=inner(ts,call.expression);
  if(!ts.isCallExpression(call)||!symbol.declarations?.length||
    !symbol.declarations.every(d=>ts.isPropertyAssignment(d)||ts.isShorthandPropertyAssignment(d)))return;
  const owner=checker.getResolvedSignature(call)?.declaration;
  if(!owner?.body||!ts.isFunctionLike(owner))return;
  if(!memo.has(owner)){
    const props=new Map();
    function result(expr,callback){
      let v=inner(ts,expr);
      if(!v)return;
      while(ts.isAwaitExpression(v)||ts.isAsExpression(v)||ts.isSatisfiesExpression(v))v=inner(ts,v.expression);
      if(ts.isConditionalExpression(v)){
        result(v.whenTrue,callback);result(v.whenFalse,callback);
      }else if(ts.isObjectLiteralExpression(v)){
        for(const d of v.properties){
          if(!ts.isPropertyAssignment(d)&&!ts.isShorthandPropertyAssignment(d))continue;
          const name=d.name.text;
          if(!props.has(name))props.set(name,[]);
          props.get(name).push({d,callback});
        }
      }else if(!callback&&ts.isCallExpression(v)){
        for(const arg of v.arguments){
          const fn=inner(ts,arg);
          if(ts.isArrowFunction(fn)||ts.isFunctionExpression(fn))body(fn.body,true);
        }
      }
    }
    function body(node,callback=false){
      function visit(current){
        if(ts.isFunctionLike(current)||ts.isClassLike(current))return;
        if(ts.isReturnStatement(current))result(current.expression,callback);
        else ts.forEachChild(current,visit);
      }
      if(ts.isBlock(node))visit(node);
      else result(node,callback);
    }
    body(owner.body);
    memo.set(owner,props);
  }
  const options=memo.get(owner).get(access.name.text);
  if(!options)return;
  const type=checker.getTypeAtLocation(access.expression);
  const relevant=options.filter(({d})=>checker.isTypeAssignableTo(checker.getTypeAtLocation(d.parent),type));
  if(relevant.length)return {declarations:relevant.map(v=>v.d),conditional:relevant.some(v=>v.callback)};
}

function checkProgram(ts,opts,root,list,changed,state,before,note,scope){
  const sources=new Map(), folders=new Set(['/','/project','/ts-standard']);
  const builtins=state.builtins;
  const base=path.dirname(ts.getDefaultLibFilePath(opts));
  // Permit the pinned TypeScript installation's own declaration libraries
  // only. The repository cannot redirect this virtual directory or introduce
  // a plugin, type package, implementation script or custom library file.
  const builtin=name=>{
    if(!name.startsWith(standard))return;
    const filename=name.slice(standard.length);
    if(!/^lib(?:\.[a-z0-9]+)*\.d\.ts$/.test(filename))return;
    if(!builtins.has(name)){
      const file=path.join(base,filename);
      if(!fs.existsSync(file)||!fs.lstatSync(file).isFile())return;
      const sf=ts.createSourceFile(name,fs.readFileSync(file,'utf8'),opts.target,true);
      sf.version=ts.version;
      builtins.set(name,sf);
    }
    return builtins.get(name);
  };
  const getSource=name=>sources.get(norm(name))||builtin(norm(name));
  for(const f of list) {
    const name=virtualName(f.path);
    let sf=state.sources?.get(name);
    if(!sf||!f.hash||sf.version!==f.hash){
      const raw=changed.get(f.path)?.text===undefined?readCurrent(root,f):null;
      if(raw&&f.hash&&raw.hash!==f.hash)throw Error('Source changed during TypeScript analysis.');
      const text=raw?.text??changed.get(f.path).text;
      sf=ts.createSourceFile(name,text,opts.target,true);
      sf.version=f.hash||digest(text);
    }
    sources.set(name,sf);
    for(let d=posix.dirname(name);!folders.has(d);d=posix.dirname(d)) folders.add(d);
  }
  const host={
    getSourceFile:getSource,
    fileExists:name=>!!getSource(name),
    readFile:name=>getSource(name)?.text,
    directoryExists:dir=>folders.has(norm(dir).replace(/\/$/,'') || '/'),
    getDirectories:()=>[],realpath:norm,getDefaultLibFileName:()=>standard+'lib.es2022.d.ts',
    getDefaultLibLocation:()=>standard.slice(0,-1),
    getCurrentDirectory:()=>'/project',getCanonicalFileName:norm,
    useCaseSensitiveFileNames:()=>true,getNewLine:()=>'\n',
    writeFile:()=>{throw Error('Type checker cannot write files.');},
  };
  const program=ts.createProgram([...sources.keys()],opts,host,state.program);
  if(!program.getSourceFile(standard+'lib.es5.d.ts'))throw Error('TypeScript standard library was not loaded.');
  const versions=[],unsafe=[];
  for(const sf of sources.values()){
    versions.push(sf.version);
    if(!ts.isExternalModule(sf)||sf.isDeclarationFile||sf.parseDiagnostics?.length||sf.moduleAugmentations?.length||
       sf.referencedFiles.length||sf.libReferenceDirectives.length||sf.typeReferenceDirectives.length||
       sf.hasNoDefaultLib||sf.statements.some(ts.isModuleDeclaration))unsafe.push(sf.fileName);
  }
  // Declaration emit equivalence alone is insufficient: a definition can move
  // without changing any type. Revisit *all* compiler-resolved dependents and
  // previous consumers of moved declarations. Avoid narrower invalidation in
  // the presence of ambient declarations or an uncertain dependency boundary.
  let dirty=null;
  if(before?.versions?.length===list.length){
    const modified=new Set(list.map((f,i)=>versions[i]===before.versions[i]?null:virtualName(f.path)).filter(Boolean));
    if(!modified.size)dirty=new Set();
    else if(![...before.unsafe,...unsafe].some(name=>modified.has(name))){
      // The dependency builder is needed only for incremental work. A fresh
      // program visits every source with the same TypeScript type checker.
      const builder=ts.createSemanticDiagnosticsBuilderProgram(program,host);
      dirty=new Set(modified);
      for(const sf of sources.values()){
        if(!dirty.has(sf.fileName)&&builder.getAllDependencies(sf).some(k=>modified.has(k)))dirty.add(sf.fileName);
      }
      for(const e of before.entries){
        if(modified.has(virtualName(e.target))||e.alias&&modified.has(virtualName(e.alias.target))||
          e.candidates?.some(c=>modified.has(virtualName(c.target))))dirty.add(virtualName(e.file));
      }
      for(const w of before.writes||[]){
        if(modified.has(virtualName(w.slot.target))||w.values.some(v=>modified.has(virtualName(v.target))))
          dirty.add(virtualName(w.file));
      }
      if([...before.unsafe,...unsafe].some(name=>dirty.has(name)))dirty=null;
    }
  }
  const checker=program.getTypeChecker(), entries=[],returns=new Map();
  function coordinates(decl){
    if(!decl?.name)return;
    const sf=decl.getSourceFile();
    if(!sources.has(sf.fileName))return;
    const at=location(sf,decl.name.getStart(sf));
    return {target:sf.fileName.slice(virtual.length),dline:at.line,dcol:at.col};
  }
  const {writes,bySlot}=propertyWrites(ts,checker,sources,dirty,before,coordinates);
  if(dirty&&JSON.stringify(writes)!==JSON.stringify(before.writes||[]))dirty=null;
  if(dirty)for(const e of before.entries)if(!dirty.has(virtualName(e.file)))entries.push(e);
  for(const sf of sources.values()) {
    if(dirty&&!dirty.has(sf.fileName))continue;
    const file=sf.fileName.slice(virtual.length);
    const loops=new Map();
    function walk(node) {
      if(ts.isImportDeclaration(node) || ts.isImportEqualsDeclaration(node) || ts.isExportDeclaration(node)) return;
      if(ts.isForOfStatement(node)&&ts.isVariableDeclarationList(node.initializer)&&
         (node.initializer.flags&ts.NodeFlags.Const)){
        const decl=node.initializer.declarations[0],array=inner(ts,node.expression);
        if(decl&&ts.isIdentifier(decl.name)&&ts.isArrayLiteralExpression(array)){
          if(!loops.has(decl.name.text))loops.set(decl.name.text,new Map());
          loops.get(decl.name.text).set(decl,{array});
        }
      }
      if(ts.isIdentifier(node) || ts.isPrivateIdentifier(node)) {
        const sym=symbolAt(ts,checker,node);
        const call=sym&&invocation(ts,node);
        // A union property access can merge declarations even without a
        // call. The checker's first declaration may depend on which types
        // were visited earlier in an incremental program.
        const member=sym&&ts.isPropertyAccessExpression(node.parent)&&node.parent.name===node;
        const merged=!call&&member&&sym.declarations?.length>1;
        let options=call||merged?implementations(ts,sym):null;
        if(member&&loops.size){
          const origins=loopMembers(ts,checker,loops,node.parent);
          if(origins)options=[...new Set([...(options||implementations(ts,sym)),...origins])];
        }
        const returned=member&&!call&&returnedMembers(ts,checker,node.parent,sym,returns);
        if(returned)options=returned.declarations;
        const replacements=call&&bySlot.size&&options.map(d=>bySlot.get(JSON.stringify(coordinates(d)))).filter(Boolean);
        if(options?.length>1||replacements?.length||returned?.conditional){
          const found=new Map();
          if(replacements)for(const group of replacements)for(const v of group)found.set(JSON.stringify(v),v);
          for(const d of options){
            const prop=call&&propertyValue(ts,checker,d);
            const target=coordinates(prop?prop.decl:d);
            if(target)found.set(JSON.stringify(target),target);
          }
          const candidates=[...found.values()].sort((a,b)=>
            (a.target<b.target?-1:a.target>b.target?1:0)||a.dline-b.dline||a.dcol-b.dcol);
          // Keep an explicit negative observation even if the declarations
          // are all outside the project. A name heuristic cannot decide it.
          if(call||candidates.length)entries.push({file,...location(sf,node.getStart(sf)),name:node.text,
            role:call?'call':'reference',candidates});
          return;
        }
        const dec=options?.[0]||sym?.declarations?.find(d=>d.body)||sym?.valueDeclaration||sym?.declarations?.[0];
        if(dec && dec.name && !sym?.declarations?.some(d=>d.name===node) && !ts.isSourceFile(dec) && sources.has(dec.getSourceFile().fileName)) {
          const source=dec.getSourceFile();
          const target=source.fileName.slice(virtual.length);
          const pos=location(source,dec.name.getStart(source));
          const src=location(sf,node.getStart(sf));
          if(call){
            const prop=propertyValue(ts,checker,dec);
            if(prop){
              const impl=coordinates(exactValue(checker,call,prop));
              const candidate=coordinates(prop.decl);
              entries.push({file,...src,name:node.text,role:'call',...(impl||{candidates:candidate?[candidate]:[]})});
              return;
            }
          }
          if(call&&ts.isVariableDeclaration(dec)){
            const init=inner(ts,dec.initializer);
            const immutable=!!(dec.parent.flags&ts.NodeFlags.Const);
            if(!immutable||!init||!(ts.isArrowFunction(init)||ts.isFunctionExpression(init))){
              const direct=immutable&&init&&ts.isIdentifier(init);
              const value=direct&&functionValue(ts,checker,symbolAt(ts,checker,init));
              const impl=direct&&coordinates(exactValue(checker,call,value));
              // Keep a reference to the variable even where the call cannot
              // be resolved. A variable by itself is not a function body.
              const candidates=immutable&&init&&ts.isConditionalExpression(init)?
                conditionalBodies(ts,checker,init,coordinates):[];
              entries.push({file,...src,name:node.text,role:'call',alias:coordinates(dec),...(impl||{candidates})});
              return;
            }
          }
          // Non-indexable locals still suppress false name-only links (e.g. a shadowing parameter).
          const shadow=ts.isParameter(dec) || ts.isBindingElement(dec) ||
            (ts.isVariableDeclaration(dec) && !ts.isSourceFile(dec.parent?.parent?.parent) &&
             !(dec.initializer && (ts.isArrowFunction(dec.initializer) || ts.isFunctionExpression(dec.initializer))));
          if(!shadow || ts.isCallExpression(node.parent) || ts.isNewExpression(node.parent) || ts.isPropertyAccessExpression(node.parent))
            entries.push({file,...src,name:node.text,target,dline:pos.line,dcol:pos.col,shadow,destructured:ts.isBindingElement(dec)});
        }
      }
      ts.forEachChild(node,walk);
    }
    walk(sf);
  }
  const syntax=new Map([...sources].map(([file,sf])=>[file.slice(virtual.length),sf.parseDiagnostics?.length || 0]));
  state.sources=sources;
  state.program=program;
  const facts={scope,versions,unsafe,entries:entries.slice(),writes};
  return {status:'TypeScript '+ts.version+' ('+list.length+' files'+note+')',entries,syntax,facts,
    reusedFiles:dirty?list.length-dirty.size:0};
}
