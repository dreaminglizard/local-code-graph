import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import ignore from 'ignore';

const extMap = new Map();
for (const [language, extensions] of Object.entries({
  typescript: 'ts mts cts', tsx: 'tsx', javascript: 'js mjs cjs jsx',
  python: 'py pyi pyw', java: 'java', kotlin: 'kt kts', c_sharp: 'cs', go: 'go', rust: 'rs',
  c: 'c h', cpp: 'cc cpp cxx hpp hh hxx inl ipp cu cuh', php: 'php phtml',
  ruby: 'rb rake', swift: 'swift', dart: 'dart', solidity: 'sol', elixir: 'ex exs',
  vue: 'vue', css: 'css',
})) for (const ext of extensions.split(' ')) extMap.set('.' + ext, language);

export const languages = [...new Set(extMap.values())];
export function grammarURL(lang) {
  if(lang==='kotlin')return new URL('./grammars/tree-sitter-kotlin.wasm',import.meta.url);
  return new URL(import.meta.resolve('@repomix/tree-sitter-wasms/out/tree-sitter-'+lang+'.wasm'));
}
export const family = lang => ['javascript','typescript','tsx','vue'].includes(lang) ? 'js'
  : ['c','cpp'].includes(lang) ? 'c' : lang;
export const toPosix = value => value.replaceAll('\\','/');
export const digest = value => createHash('sha256').update(value).digest('hex');
export const MAX_BYTES = 2 * 1024 * 1024;
const MAX_TOTAL = 512 * 1024 * 1024;
const MAX_FILES = 50000;
const excludedDirs = new Set(('.git .hg .svn .vs .vscode .idea .codex .claude .gemini .agents .cursor .ssh .aws .gnupg .azure .kube .config .local .cache .npm .pnpm .pnpm-store .yarn .mypy_cache .pytest_cache .ruff_cache .tox .nox .gradle .dart_tool .next .nuxt .angular .turbo .venv venv virtualenv __pycache__ .eggs .terraform .svelte-kit node_modules bower_components site-packages coverage dist out build vendor target bin-debug obj generated .output .parcel-cache .worktrees .history packages-lock pods deriveddata third_party').split(' '));
for(const name of ['locked_holdouts','_archive','.runtime']) excludedDirs.add(name);
const excludeFile = /(?:^\.env(?:\.|$)|^\.?secrets?(?:[._-]|$)|^\.?credentials?(?:[._-]|$)|^id_(?:[a-z0-9_]+)(?:\.pub)?$|^service[-_]?account(?:[._-]|$)|(?:\.min|\.bundle|\.generated|\.g|\.designer|\.pb)\.(?:[jt]sx?|go|cs|cpp|css|py)$|\.d\.(?:ts|mts|cts)$)/i;
const isTest = /(?:^|\/)(?:__tests__|tests?|specs?|src\/test|testdata|test_[^/]+|spec_[^/]+)(?:\/|\.|$)|(?:^|[._-])(?:test|tests|spec|specs)\.[^/]+$|(?:Spec|Tests?|TestCase)\.(?:java|cs|php|swift|kt|ts|tsx)$/;
const markers = ['.git', '.hg', '.lcgroot', 'package.json','pyproject.toml','go.mod','Cargo.toml','pom.xml','build.gradle','CMakeLists.txt','composer.json','Gemfile','pubspec.yaml'];
const folded = v => process.platform === 'win32' ? v.toLowerCase() : v;
const same = (a,b) => folded(path.resolve(a)) === folded(path.resolve(b));
function localPath(input) {
  if (typeof input !== 'string' || !input.trim() || input.includes('\0') ||
      /^[/\\]{2}|^[a-z]+:\/\//i.test(input)) throw Error('Use a local filesystem path, not a URL, UNC share or device path.');
  return path.resolve(input);
}
export function cacheHome() {
  const base = process.env.LCG_HOME || (process.platform === 'win32'
    ? path.join(process.env.LOCALAPPDATA || path.join(os.homedir(),'AppData','Local'), 'LocalCodeGraph','cache')
    : path.join(process.env.XDG_CACHE_HOME || path.join(os.homedir(),'.cache'), 'local-code-graph'));
  return localPath(base);
}
export const projectKey = root => digest(folded(root)).slice(0,32);
export function graphPath(root,fast=false) {
  // A long-running pre-1.4.6 client may still publish syntax-only results
  // to the original file. Neither of the new stores may share that file.
  return path.join(cacheHome(),'graphs',projectKey(root)+(fast?'.fast':'.checked')+'.sqlite');
}
export const legacyGraphPath=root=>path.join(cacheHome(),'graphs',projectKey(root)+'.sqlite');
export function directory(dir) {
  const abs = localPath(dir);
  fs.mkdirSync(abs,{recursive:true,mode:0o700});
  if (fs.lstatSync(abs).isSymbolicLink()) throw Error('Refusing a symlinked cache directory.');
  return abs;
}
export function findRoot(input = process.cwd(), exact = false) {
  const resolved = fs.realpathSync.native(localPath(input));
  if (/^[/\\]{2}/.test(resolved)) throw Error('UNC and device paths are not supported.');
  const start = fs.statSync(resolved).isDirectory() ? resolved : path.dirname(resolved);
  let root = start;
  if (!exact) {
    let nearest;
    for (let here=start;;here=path.dirname(here)) {
      if (forbiddenRoot(here)) break;
      if (['.lcgroot','.git','.hg'].some(m=>fs.existsSync(path.join(here,m)))) { nearest=here; break; }
      if (!nearest && markers.some(m=>fs.existsSync(path.join(here,m)))) nearest=here;
      if (path.dirname(here) === here) break;
    }
    root = nearest || start;
  }
  if (forbiddenRoot(root)) throw Error('Choose a specific project, not a home, cache, system or drive root.');
  return root;
}
function forbiddenRoot(dir) {
  const home = os.homedir();
  const common = [path.parse(dir).root,home,path.dirname(home),os.tmpdir(),cacheHome(),process.env.SystemRoot,process.env.ProgramFiles,process.env['ProgramFiles(x86)'],process.env.LOCALAPPDATA,process.env.APPDATA,
    ...['Documents','Downloads','Desktop','AppData','.codex','.config','.ssh','.local','OneDrive'].map(p=>path.join(home,p))];
  return common.some(p=>p && same(dir,p)) ||
    /(?:^|[\\/])(?:\.ssh|\.gnupg|\.aws|\.kube|\.azure|\.git|locked_holdouts|_archive|\.runtime)(?:[\\/]|$)/i.test(dir);
}
export function isWithin(root, file) {
  const rel = path.relative(root,file);
  return !!rel && rel !== '..' && !rel.startsWith('..'+path.sep) && !path.isAbsolute(rel);
}
export function relativePath(root,input) {
  if (typeof input !== 'string' || !input || input.includes('\0') || /^[/\\]{2}/.test(input))
    throw Error('Invalid project path.');
  const abs = path.resolve(root, toPosix(input));
  if (!isWithin(root,abs)) throw Error('Path escapes project.');
  return toPosix(path.relative(root,abs));
}
export function safeRead(root,rel,limit=MAX_BYTES) {
  const target = path.join(root,relativePath(root,rel));
  const actual = fs.realpathSync.native(target);
  if (!same(actual,target) || !isWithin(root,actual)) throw Error('Cannot read symlinks or paths outside the project.');
  const fd = fs.openSync(target,fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > limit) throw Error('Not a regular file within the size limit.');
    const data = fs.readFileSync(fd);
    if (data.length > limit) throw Error('File grew past the size limit.');
    return data;
  } finally { fs.closeSync(fd); }
}
export function decode(data) {
  if (data.includes(0)) throw Error('binary or UTF-16');
  return new TextDecoder('utf-8',{fatal:true}).decode(data);
}
function stamp(st) { return [st.size,st.mtimeNs,st.ctimeNs,st.ino].join(':'); }
export function readCurrent(root,file) {
  const data = safeRead(root,file.path);
  const st = fs.lstatSync(path.join(root,file.path),{bigint:true});
  if (st.isSymbolicLink() || stamp(st)!==file.stamp) throw Error('File changed during indexing. Run sync again.');
  return { text:decode(data), hash:digest(data) };
}
export function scan(root) {
  const files = [], skipped = { ignored:0,links:0,large:0,unsupported:0 };
  let size=0, visited=0;
  const cache = cacheHome();
  const addIgnore = (abs,base,rules,scope=root) => {
    if (!fs.existsSync(abs)) return;
    const st=fs.lstatSync(abs);
    if (st.isSymbolicLink() || !st.isFile()) return;
    const content = decode(safeRead(scope,path.relative(scope,abs),1024*1024));
    rules.push({base,local:path.basename(abs)==='.lcgignore',matcher:ignore({ignorecase:process.platform==='win32'}).add(content)});
  };
  const initial=[];
  // A narrower root only narrows the source set. Read ancestor ignore
  // metadata, never ancestor source, repository configuration or siblings.
  // Stop at the nearest checkout or explicit project boundary. For plain
  // folders the highest applicable ignore file defines the rule prefix.
  let scope=root;
  for(let here=path.resolve(root);!forbiddenRoot(here);here=path.dirname(here)){
    if(['.git','.hg','.lcgroot'].some(m=>fs.existsSync(path.join(here,m)))){
      scope=here;break;
    }
    if(fs.existsSync(path.join(here,'.lcgignore'))||fs.existsSync(path.join(here,'.gitignore')))scope=here;
  }
  const ignored=(rules,name)=>{
    // A Git negation must not undo the user's Local Code Graph exclusions.
    let git=false,local=false;
    for(const r of rules){
      const match=r.matcher.test(name.slice(r.base.length));
      if(match.ignored||match.unignored){
        if(r.local)local=match.ignored;
        else git=match.ignored;
      }
    }
    return git||local;
  };
  const git=path.join(scope,'.git');
  if(fs.existsSync(git)&&fs.lstatSync(git).isDirectory())
    addIgnore(path.join(git,'info','exclude'),'',initial,scope);
  let branch='';
  if(!same(scope,root)){
    for(const part of relativePath(scope,root).split('/')){
      for(const name of ['.gitignore','.lcgignore'])
        addIgnore(path.join(scope,branch,name),branch,initial,scope);
      branch+=part+'/';
      if(ignored(initial,branch)){
        skipped.ignored++;
        return {files,skipped,bytes:0};
      }
    }
  }
  function walk(dir,prefix,parentRules,depth) {
    if (depth>96 || ++visited>100000) throw Error('Directory scan limit reached. Choose a smaller root or use .lcgignore.');
    const rules = parentRules.slice();
    for (const name of ['.gitignore','.lcgignore']) addIgnore(path.join(dir,name),branch+prefix,rules);
    for (const d of fs.readdirSync(dir,{withFileTypes:true}).sort((a,b)=>a.name<b.name?-1:a.name>b.name?1:0)) {
      const rel=prefix+d.name;
      const abs=path.join(dir,d.name);
      if (d.isSymbolicLink()) {skipped.links++; continue;}
      const isDir=d.isDirectory();
      if (!isDir && !d.isFile()) continue;
      if (isDir ? excludedDirs.has(d.name.toLowerCase()) || same(abs,cache)
                : excludeFile.test(d.name)) {skipped.ignored++;continue;}
      const name=rel+(isDir?'/':'');
      if(ignored(rules,branch+name)) {skipped.ignored++;continue;}
      if(isDir) {
        if(fs.existsSync(path.join(abs,'.git'))) { skipped.ignored++;continue; }
        walk(abs,rel+'/',rules,depth+1);
        continue;
      }
      const lang=extMap.get(path.extname(d.name).toLowerCase());
      if(!lang) {skipped.unsupported++;continue;}
      const st=fs.lstatSync(abs,{bigint:true});
      if(st.isSymbolicLink() || !st.isFile()) {skipped.links++;continue;}
      if(st.size>BigInt(MAX_BYTES)) {skipped.large++;continue;}
      size+=Number(st.size);
      if(files.length>=MAX_FILES || size>MAX_TOTAL)
        throw Error('Project exceeds 50,000 code files or 512 MiB. Narrow --root or add .lcgignore.');
      files.push({path:rel,lang,bytes:Number(st.size),stamp:stamp(st),test:Number(isTest.test(rel))});
    }
  }
  walk(root,'',initial,0);
  return {files,skipped,bytes:size};
}
