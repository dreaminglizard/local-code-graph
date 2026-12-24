import { Parser, Language } from 'web-tree-sitter';
import { fileURLToPath } from 'node:url';
import { family,grammarURL } from './files.mjs';

let initialized;
const parsers = new Map();
export async function getParser(lang) {
  initialized ??= Parser.init();
  await initialized;
  if (!parsers.has(lang)) {
    const url=grammarURL(lang);
    const language = await Language.load(fileURLToPath(url));
    const parser = new Parser();
    parser.setLanguage(language);
    parsers.set(lang,parser);
    // A long-running MCP process need not keep every grammar's parser.
    if (parsers.size>5) { const key=parsers.keys().next().value; parsers.get(key).delete(); parsers.delete(key); }
  }
  return parsers.get(lang);
}

const kinds = new Map();
for(const [kind, nodes] of Object.entries({
  function:'function_definition function_declaration function_item generator_function_declaration local_function_statement function_signature',
  method:'method_definition method_declaration method singleton_method constructor_declaration destructor_declaration method_signature',
  class:'class_definition class_declaration class_specifier class record_declaration record_struct_declaration contract_declaration object_declaration',
  type:'type_alias_declaration type_declaration_alias type_spec type_item type_definition associated_type typedef_declaration',
  interface:'interface_declaration trait_item protocol_declaration',
  struct:'struct_declaration struct_specifier struct_item union_specifier union_item',
  enum:'enum_declaration enum_specifier enum_item',
  namespace:'namespace_definition namespace_declaration module module_declaration internal_module',
  property:'property_declaration property_signature public_field_definition field_definition',
})) for (const t of nodes.split(' ')) kinds.set(t,kind);
const callableKinds = new Set(['method','function','test']);
const classKinds = new Set(['class','struct','interface','enum','impl']);
const callTypes = new Set(('call invocation_expression call_expression new_expression new_expression_constructor method_invocation function_call_expression member_call_expression nullsafe_member_call_expression scoped_call_expression object_creation_expression macro_invocation jsx_opening_element jsx_self_closing_element').split(' '));
const idTypes = new Set(('identifier property_identifier field_identifier private_property_identifier name type_identifier namespace_identifier simple_identifier constant shorthand_property_identifier').split(' '));
const skipTypes = new Set(('comment line_comment block_comment string string_literal interpreted_string_literal raw_string_literal character_literal string_fragment regex doc_comment text').split(' '));
const get=(n,k)=>n?.childForFieldName(k);
const lexical = /^[#$\p{L}_][\p{L}\p{N}_$#?!]*$/u;
const isName = s => s && s.length<=200 && lexical.test(s);
function idAt(n) {
  if(!n) return null;
  if (idTypes.has(n.type)) return n;
  let tail=get(n,'name') || get(n,'property') || get(n,'attribute') || get(n,'field') || get(n,'suffix') || get(n,'declarator');
  if (!tail && ['pointer_declarator','function_declarator','reference_declarator','generic_function','template_function','template_method','generic_name','generic_type','parenthesized_expression','expression','user_type','variable_name'].includes(n.type)) tail=n.firstNamedChild;
  if (!tail && ['navigation_suffix','scoped_identifier','qualified_name','qualified_identifier','dotted_name','member_binding_expression'].includes(n.type)) tail=n.lastNamedChild;
  return tail && tail.id!==n.id ? idAt(tail) : null;
}
function qualifier(n) {
  if(!n) return '';
  const base=get(n,'object') || get(n,'operand') || get(n,'scope') || get(n,'receiver') || get(n,'expression') ||
    get(n,'path') || get(n,'value') || get(n,'target');
  if(!base) return '';
  if(base.endIndex-base.startIndex>120) return '?';
  const name=(idAt(base) || base).text.replace(/^\$/,'');
  return isName(name) ? name : '?';
}
function rawString(node) {
  if(!node || node.endIndex-node.startIndex>512) return '';
  const value=node.text;
  if(!/^(['"\x60<]).+['"\x60>]$/u.test(value)) return '';
  return value.slice(1,-1);
}
// In Web Tree-sitter, each type or field lookup crosses into WebAssembly.
// Read the type once per visit and only query fields on eligible nodes.
const importTypes=new Set(('import package_header import_statement export_statement variable_declarator import_from_statement import_spec import_declaration use_declaration preproc_include using_directive package_declaration').split(' '));
function collectImports(n,type,lang,add) {
  const field=k=>get(n,k);
  if(lang==='kotlin' && type==='import') {
    const spec=n.firstNamedChild?.text;
    if(spec && !n.text.includes('.*')) {
      const original=spec.split('.').at(-1);
      const alias=n.namedChildCount>1?n.lastNamedChild?.text:original;
      add(spec,alias,original);
    }
    return true;
  }
  if(lang==='kotlin' && type==='package_header') return true;
  if(family(lang)==='js') {
    if(type==='import_statement' || (type==='export_statement' && field('source'))) {
      const spec=rawString(field('source'));
      if(!spec) return true;
      const clause=n.namedChildren.find(a=>a.type==='import_clause');
      if(!clause) {add(spec,'','');return true;}
      for(const item of clause.namedChildren) {
        if(item.type==='identifier') add(spec,item.text,'default');
        if(item.type==='namespace_import') add(spec,item.lastNamedChild?.text,'*');
        if(item.type==='named_imports') for(const b of item.namedChildren) {
          const name=get(b,'name')?.text;
          if(name) add(spec,get(b,'alias')?.text || name,name);
        }
      }
      return true;
    }
    if(type==='variable_declarator') {
      let value=field('value');
      if(value?.type==='await_expression') value=value.firstNamedChild;
      if (value?.type==='call_expression' && ['require','import'].includes(get(value,'function')?.text)) {
        const spec=rawString(get(value,'arguments')?.firstNamedChild);
        const name=field('name');
        if (name?.type==='identifier') add(spec,name.text,'*');
        if (name?.type==='object_pattern') for (const b of name.namedChildren) {
          if(b.type==='pair_pattern') add(spec,get(b,'value')?.text,get(b,'key')?.text);
          if(b.type==='shorthand_property_identifier_pattern') add(spec,b.text,b.text);
        }
        return true;
      }
    }
  }
  if(lang==='python' && ['import_from_statement','import_statement'].includes(type)) {
    const spec=field('module_name')?.text;
    const members=n.childrenForFieldName('name');
    for(const member of members) {
      const name=get(member,'name')?.text || member.text;
      const alias=get(member,'alias')?.text || name.split('.')[0];
      add(spec || name,alias,spec ? name : '*');
    }
    if(!members.length && spec) add(spec,'','*');
    return true;
  }
  if(lang==='go' && type==='import_spec') {
    const spec=rawString(field('path')); add(spec,field('name')?.text || spec.split('/').at(-1),'*');return true;
  }
  if(lang==='java' && type==='import_declaration') {
    const spec=n.firstNamedChild?.text || '';add(spec,spec.split('.').at(-1),'*');return true;
  }
  if(lang==='rust' && type==='use_declaration') {
    const a=field('argument');
    const pieces=(get(a,'path') && a.type==='use_as_clause' ? get(a,'path') : a)?.text.split('::') || [];
    const name=pieces.pop(); if(pieces.length) add(pieces.join('::'),get(a,'alias')?.text || name,name);
    return true;
  }
  if(type==='preproc_include') {add(rawString(field('path')),'','*');return true;}
  if(type==='using_directive' || type==='package_declaration') return true;
  return false;
}

function definition(n,type,lang,parent) {
  let kind=kinds.get(type);
  // Only the language-specific cases below can create an extra definition.
  if(!kind && !(lang==='kotlin' && type==='type_alias'
      || (type==='variable_declarator' || type==='pair') && family(lang)==='js'
      || lang==='python' && type==='assignment' && !callableKinds.has(parent.kind)
      || lang==='rust' && type==='impl_item' || lang==='elixir' && type==='call')) return null;
  let name=get(n,'name');
  if(lang==='kotlin') {
    if(type==='class_declaration' && n.children.some(c=>c.type==='interface'))kind='interface';
    if(type==='property_declaration') {
      const decl=n.namedChildren.find(c=>c.type==='variable_declaration');
      if(!decl || callableKinds.has(parent.kind))return null;
      name=decl.firstNamedChild;kind=parent.kind==='file'?'variable':'property';
    }
    if(type==='type_alias'){kind='type';name=n.namedChildren.find(c=>c.type==='identifier');}
  }
  if(type==='variable_declarator' && family(lang)==='js') {
    if (!name || name.type!=='identifier') return null;
    const value=get(n,'value');
    if(['arrow_function','function_expression','generator_function'].includes(value?.type)) kind='function';
    else if(value?.type==='class') kind='class';
    else if(value?.type==='object' && !callableKinds.has(parent.kind)) kind='object';
    else if(parent.kind==='file' || parent.kind==='namespace') kind='variable';
  }
  if(type==='pair' && family(lang)==='js' && ['arrow_function','function_expression'].includes(get(n,'value')?.type)) {
    kind='method'; name=get(n,'key');
  }
  if(type==='assignment' && lang==='python' && !callableKinds.has(parent.kind)) {
    const left=get(n,'left');
    if(left?.type==='identifier') {name=left;kind=parent.kind==='class'?'property':'variable';}
  }
  if(type==='impl_item' && lang==='rust') {kind='impl';name=get(n,'type');}
  if(type==='call' && lang==='elixir') {
    const op=get(n,'target')?.text;
    if(['defmodule','def','defp','defmacro'].includes(op)) {
      const dest=n.namedChildren.find(child=>child.type==='arguments')?.firstNamedChild;
      name=get(dest,'target') || dest;kind=op==='defmodule'?'namespace':'function';
    }
  }
  if(!kind) return null;
  if(type==='method_signature' && lang==='dart') return null;
  if(!name && kind==='function') name=get(n,'declarator');
  if(!name && type==='type_definition') name=get(n,'declarator');
  let ident=idAt(name);
  if (name?.type==='alias' && lang==='elixir') ident=name;
  if(!ident || !isName(ident.text)) return null;
  if(kind==='function' && classKinds.has(parent.kind)) kind='method';
  if(kind==='property' && ['function_expression','arrow_function'].includes(get(n,'value')?.type)) kind='method';
  let extra='';
  if(family(lang)==='c' && name?.type==='function_declarator') extra=qualifier(get(name,'declarator'));
  if(lang==='go' && type==='method_declaration') extra=(get(n,'receiver')?.text.match(/[\p{L}_][\p{L}\p{N}_]*\s*\)$/u)?.[0]||'').replace(/[\s)]/g,'');
  return {ident,kind,extra};
}
function targetForCall(n,type,lang) {
  if(lang==='kotlin' && type==='call_expression') {
    const ref=n.firstNamedChild;
    if(!ref || ref.type==='call_expression') return;
    if(ref.type==='navigation_expression') {
      const object=ref.firstNamedChild,ident=ref.lastNamedChild;
      if(ident?.type!=='identifier') return;
      const owner=object?.type==='this_expression'?'this':object?.type==='identifier'?object.text:
        object?.type==='call_expression' && object.firstNamedChild?.type==='identifier'?object.firstNamedChild.text:'?';
      return {ident,owner};
    }
    if(ref.type==='identifier')return {ident:ref,owner:''};
    return;
  }
  if (type==='call' && lang==='elixir' && ['defmodule','defp','def','defmacro'].includes(get(n,'target')?.text)) return;
  if(type==='call' && lang==='elixir' && n.parent?.type==='arguments' && /^def/.test(get(n.parent?.parent,'target')?.text || '')) return;
  const ref=get(n,'function') || get(n,'method') || get(n,'constructor') || get(n,'name') ||
    get(n,'type') || get(n,'macro') || get(n,'target') || n.firstNamedChild;
  const ident=idAt(ref);
  if (!ident || !isName(ident.text)) return;
  if(type.startsWith('jsx_') && !/^[A-Z]/.test(ident.text)) return;
  const owner=qualifier(ref) || (get(n,'object') || get(n,'receiver') || get(n,'scope') ? qualifier(n) : '');
  return {ident,owner};
}

export async function extract(file,text) {
  const symbols=[{name:'<module>',qual:'<module>',kind:'file',line:1,col:1,end:text.split('\n').length,parent:null,test:file.test}];
  const refs=[], imports=[], diagnostics=[];
  const seen=new Set(), names=new Set(), namedImports=new Set();
  async function parse(lang,source,rowOffset=0,columnOffset=0) {
    const parser=await getParser(lang);
    const tree=parser.parse(source);
    if(!tree) throw Error('Parsing was interrupted.');
    const pos=n=>({line:n.startPosition.row+1+rowOffset,col:n.startPosition.column+1+(n.startPosition.row===0?columnOffset:0)});
    const endOf=n=>n.endPosition.row+1+rowOffset;
    const key=n=>{const p=pos(n);return p.line+':'+p.col;};
    const addRef=(src,kind,ident,owner='')=>{
      if(!ident) return;
      const end=ident.endIndex,at=key(ident);
      if(end-ident.startIndex>200 || seen.has(at) || names.has(at)) return;
      const name=source.slice(ident.startIndex,end);
      if(!isName(name)) return;
      seen.add(at);
      refs.push({src,kind,name,owner,...pos(ident)});
    };
    const embedded=[];
    const dartOwners=new Map();
    let tooDeep=false;
    function visit(n,scope,depth) {
      if(depth>350) {tooDeep=true;return;}
      const type=n.type;
      if(skipTypes.has(type)) return;
      if(refs.length>60000 || symbols.length>30000) throw Error('Per-file symbol/reference limit exceeded.');
      if(lang==='vue' && type==='script_element') {
        const code=n.namedChildren.find(node=>node.type==='raw_text');
        if(code) embedded.push([/\blang\s*=\s*["']tsx?["']/.test(n.firstNamedChild.text)?'tsx':'javascript',code.text,code.startPosition.row,code.startPosition.column]);
        return;
      }
      if(importTypes.has(type) && collectImports(n,type,lang,(spec,alias='',name='')=>{
        if(!spec || spec.length>480 || /[\0\r\n?#]/.test(spec) || /^(?:(?!node:)[a-z]+:|[/\\]{2})/i.test(spec)) return;
        if(alias && !isName(alias) && !['.','_'].includes(alias)) return;
        if(name && name!=='*' && !isName(name)) return;
        imports.push({spec,alias,name,line:pos(n).line});
        if(alias) namedImports.add(alias);
      })) return;
      let here=dartOwners.get(n.id) ?? scope;
      const parent=symbols[here];
      const def=definition(n,type,lang,parent);
      if(def) {
        const {ident,kind,extra}=def;
        const name=ident.text;
        const qual=[parent.kind==='file'?'':parent.qual,extra,name].filter(Boolean).join('.');
        const test=Number(file.test || /^test_|^Test[A-Z]|_test$/.test(name) || parent.test);
        const loc=pos(ident);
        const sym={name,qual,kind,...loc,end:endOf(n),parent:here,test};
        names.add(key(ident));
        here=symbols.push(sym)-1;
        if(lang==='dart' && type==='function_signature') {
          const body=(n.parent?.type==='method_signature'?n.parent:n).nextNamedSibling;
          if(body?.type==='function_body') {sym.end=endOf(body);dartOwners.set(body.id,here);}
        }
        const bases=get(n,'superclasses') || get(n,'superclass') ||
          (classKinds.has(kind) && n.namedChildren.find(a=>['class_heritage','base_list','base_class_clause','extends_type_clause'].includes(a.type)));
        if(bases) for(const b of bases.descendantsOfType(['identifier','type_identifier'])) addRef(here,'extends',b);
      }
      if(lang==='css' && type==='rule_set') {
        const sel=n.firstNamedChild;
        for (const token of sel?.descendantsOfType(['class_name','id_name','tag_name']) || []) {
          const name=token.text;
          if(isName(name)) symbols.push({name,qual:name,kind:'selector',...pos(token),end:endOf(n),parent:here,test:0});
        }
      }
      if(callTypes.has(type)) {
        const call=targetForCall(n,type,lang);
        if(call) addRef(here,'call',call.ident,call.owner);
      }
      if(lang==='dart' && type==='selector' && n.firstNamedChild?.type==='argument_part') {
        const before=n.previousNamedSibling;
        addRef(here,'call',idAt(before) || idAt(before?.lastNamedChild));
      }
      if(idTypes.has(type)) {
        const end=n.endIndex,at=key(n);
        if(end-n.startIndex<=200 && !names.has(at) && !seen.has(at)) {
          const name=source.slice(n.startIndex,end);
          if(type==='type_identifier' || namedImports.has(name) ||
            (['identifier','constant','shorthand_property_identifier'].includes(type) && /^[A-Z_][A-Z_\d]{2,}$/.test(name))) {
            const inParams=['parameter','required_parameter','formal_parameter','variable_declarator','formal_parameters','parameters'].includes(n.parent?.type);
            if(!inParams) addRef(here,type==='type_identifier'?'type':'reference',n);
          }
        }
      }
      if(n.namedChildCount) for(const child of n.namedChildren) visit(child,here,depth+1);
    }
    try {
      if(tree.rootNode.hasError) {
        let broken=tree.rootNode;
        while(!broken.isMissing && !broken.isError) {
          const child=broken.children.find(c=>c.hasError || c.isMissing || c.isError);
          if(!child) break;
          broken=child;
        }
        const p=pos(broken);
        diagnostics.push(lang+' syntax recovery at '+p.line+':'+p.col);
      }
      visit(tree.rootNode,0,0);
      if(tooDeep) diagnostics.push('nesting truncated at 350');
    } finally {tree.delete();}
    for(const args of embedded) await parse(...args);
  }
  await parse(file.lang,text);
  return {symbols,refs,imports,diagnostic:diagnostics.join(', ')};
}
