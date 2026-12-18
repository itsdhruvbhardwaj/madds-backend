import { test } from 'node:test';
import assert from 'node:assert/strict';
import { extractComment, screenshotLines, instagramCandidate } from '../src/pr/comment-text.mjs';

function lines(...rows){
 return rows.map((text,i)=>({text,x:100,top:i*40,bottom:i*40+30,height:30}));
}

test('exact handle matches the author of one multiline comment and ignores adjacent comments',()=>{
 const panel=lines('Comments','other 4h','Thanks @Riya.office','Reply',
  'riya.office 2h','A useful video','for new students!','Reply See translation',
  'another 1h','Different text','Reply');
 assert.equal(extractComment(panel,'@RIYA.office','Instagram'),'A useful video for new students!');
 for(const name of ['riya','riya_office','riya.office2','office']){
  assert.throws(()=>extractComment(panel,name,'Instagram'),{status:422});
 }
});

test('mentions, publisher names and ambiguous or unreadable comments are rejected',()=>{
 const read=(...rows)=>extractComment(lines(...rows),'@demo','Instagram');
 for(const rows of [
  ['other 10h','Please try this @demo','Reply'],
  ['other 5m','@demo Thanks for the explanation','Reply'],
  ['other 5m','@demo','Thanks','Reply'],
  ['demo 5m','The original caption','Comments','other 5m','Their comment','Reply'],
  ['demo 1h','Reply','someone 3h','Different comment'],
  ['demo 1h','another 2h','A different comment'],
  ['demo 1h','...','Reply'],[]
 ])assert.throws(()=>read(...rows),{status:422});
 assert.throws(()=>read('demo 1h','One comment','Reply','demo 20m','Another one','Reply'),/More than one/);
});

test('inline comments, timestamped handles and non-English text',()=>{
 assert.equal(extractComment(lines('demo_10 Great idea!','1d 2 likes Reply'),'@demo_10','Instagram'),'Great idea!');
 assert.equal(extractComment(lines('@video • 2 hours ago','यह बहुत अच्छा है','Reply'),'video','YouTube'),'यह बहुत अच्छा है');
 assert.equal(extractComment(lines('First Last @example · 1h','Excellent!'),'@example','X / Twitter'),'Excellent!');
});

test('an avatar and out-of-order word positions do not merge the author with their comment',()=>{
 const words=[[268,120,45,27,'all'],[106,120,72,27,'Thank'],[192,122,58,24,'you'],[328,118,89,29,'again!'],
  [22,54,67,67,'@'],[105,69,87,26,'demo'],[222,70,33,23,'4h'],[106,170,65,25,'Reply']];
 const tsv=words.map(fields=>[5,1,1,1,1,1,...fields.slice(0,4),90,fields[4]].join('\t')).join('\n');
 assert.equal(extractComment(screenshotLines(tsv),'@demo','Instagram'),'Thank you all again!');
});

test('masked emoji preserve comment alignment and do not join distant columns',()=>{
 const words=[[100,40,80,30,'demo'],[190,40,30,30,'2h'],[194,85,80,30,'Great'],[365,85,80,30,'work!'],[680,85,50,30,'123']];
 const boxes=[100,145,280,322].map(left=>({left,right:left+38,top:81,bottom:119}));
 const tsv=words.map(([x,y,w,h,text])=>[5,1,1,1,1,1,x,y,w,h,95,text].join('\t')).join('\n');
 assert.equal(extractComment(screenshotLines(tsv,boxes),'demo','Instagram'),'Great work!');
});

test('Instagram retries require one timed, closely matching author with a readable comment',()=>{
 const lookup=(...rows)=>instagramCandidate(lines(...rows),'__justtanuu12__');
 assert.equal(lookup('_justtanuui2_ 24m','Amazing, keep it up','Reply').comment,'Amazing, keep it up');
 for(const rows of [
  ['other 2h','@_justtanuui2_ 24m','Unrelated'],
  ['_justtanuui2_','No timestamp'],
  ['_justtanuu13_ 24m','Different number'],
  ['justtanuu12 24m','Different name'],
  ['_justtanuui2_ 24m','One','Reply','__justtanuui2__ 12m','Two'],
  ['_justtanuui2_ 24m','Caption','Comments','other 1h','Another comment']
 ])assert.equal(lookup(...rows),null);
 assert.throws(()=>lookup('_justtanuui2_ 24m','Reply'),{status:422});
});
