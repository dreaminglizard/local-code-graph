// Score only contiguous, numbered source under the requested file header.
// Leading whitespace, blank lines, duplicates and ordering are significant.
import assert from 'node:assert/strict';

export function scoreBody(arm,text,target,lines){
  assert(['google','installed'].includes(arm));
  const {start,end,path,edit}=target;
  assert(Number.isInteger(start)&&start>0&&start<=edit&&edit<=end);
  assert.equal(lines.length,end-start+1);
  const google=arm==='google';
  const fence='**'+String.fromCharCode(96),heading=fence+path+String.fromCharCode(96)+'**';
  const answer={entry:false,site:false,body:false,candidate:false};
  let active=false,expected=start,started=false;
  for(const line of text.split(/\r\n?|\n/)){
    const numbered=google?line.match(/^ *(\d+)\t(.*)$/u):line.match(/^(\d+) \| (.*)$/u);
    if(!numbered){
      expected=start;
      if(google){
        if(line.startsWith(fence))active=line===heading||line.startsWith(heading+' — ');
      }else{
        const hint=line.match(/^Function candidate \S+ (.+):(\d+) \[ambiguous name, verify file\]$/u);
        const header=line.match(/^\S+ (.+):(\d+)–(\d+) \[[^\]]+\]( \[ranked candidate, verify identity\])?$/u);
        const candidate=hint?.[1]===path&&Number(hint[2])===start;
        const targetHeader=header?.[1]===path&&Number(header[2])===start&&Number(header[3])>=end;
        if(candidate||targetHeader){
          active=true;
          answer.candidate||=candidate||!!header?.[4];
          started=false;
        }else if(started||!/^(?:Bindings:|Compiler |Other candidates:|Project parse diagnostics:|Target parse diagnostic:|Oversized files skipped:)/.test(line)){
          active=false;
        }
      }
      continue;
    }
    if(!active)continue;
    started=true;
    const n=Number(numbered[1]),body=numbered[2];
    if(n===start)expected=start;
    const same=n>=start&&n<=end&&lines[n-start]===body;
    answer.entry||=same&&n===start;
    answer.site||=same&&n===edit;
    if(same&&n===expected){
      if(n===end)answer.body=true;
      expected++;
    }else expected=start;
  }
  return answer;
}
