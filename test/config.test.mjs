import {test} from 'node:test';
import {strict as assert} from 'node:assert';
import path from 'node:path';
import fs from 'node:fs';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {sandbox,cli} from './support.mjs';
const script=fileURLToPath(new URL('../scripts/codex_config.py',import.meta.url));
const version=JSON.parse(fs.readFileSync(new URL('../package.json',import.meta.url))).version;

test('registration verifies the intended MCP binary, version and live tool catalog without accepting doctor',t=>{
  const {home}=sandbox(t);
  const dir=path.join(home,'temporary-codex');
  const config=path.join(dir,'config.toml');
  const python=process.platform==='win32'?'python.exe':'python3';
  function request(action,extra=[]){
    const r=spawnSync(python,['-B',script,action,'--home',dir,'--node',process.execPath,...extra],{
      windowsHide:true,encoding:'utf8',timeout:110000,env:{...process.env,PYTHONUTF8:'1',CODEX_HOME:dir}
    });
    if(r.error)throw r.error;
    return r;
  }
  const applied=request('apply',['--cli',cli]);
  assert.equal(applied.status,0,applied.stderr);
  const original=fs.readFileSync(config,'utf8');
  const valid=request('check');
  assert.equal(valid.status,0,valid.stderr);
  const status=JSON.parse(valid.stdout);
  assert.equal(status.registered,true);
  assert.equal(status.protocol,true);
  assert.equal(status.version,version);
  assert.deepEqual(status.tools,['graph_explore','graph_status','graph_trace']);
  const wrong=path.join(dir,'unrelated.mjs');
  fs.writeFileSync(wrong,'throw Error("Not the requested tool");');
  for(const source of [
    original.replace(', "mcp"]',', "doctor", "--json"]'),
    original.replace(', "mcp"]',', "mcp", "--root", "fixed"]'),
    original.replace(/^args = .*$/m,'args = []'),
    original.replace(/^args = .*$/m,'args = ["missing", "mcp"]'),
    original.replace(/^args = .*$/m,'args = '+JSON.stringify([wrong,'mcp'])),
    original.replace('enabled = true','enabled = false'),
    original.replace('required = true','required = false'),
    original.replace('enabled = true','enabled = true\ndisabled_tools = ["graph_trace"]')
  ]){
    assert.notEqual(source,original);
    fs.writeFileSync(config,source);
    const invalid=request('check');
    assert.equal(invalid.status,1,invalid.stderr);
    assert.equal(JSON.parse(invalid.stdout).registered,false);
    assert.equal(fs.readFileSync(config,'utf8'),source);
  }
  fs.writeFileSync(config,original);
  assert.equal(request('remove').status,0);
  assert.equal(fs.readFileSync(config,'utf8').trim(),'');
});
