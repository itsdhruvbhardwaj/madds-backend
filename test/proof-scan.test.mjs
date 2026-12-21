import {test} from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import {matchComment,scanProof} from '../src/pr/proof-scan.mjs';

test('AI matches only a single clear author, keeping punctuation and digits',()=>{
 const row={author:'__justtanuu12__',text:'Amazing 🔥',clear:true};
 const check=rows=>matchComment(rows,'@__JustTanuu12__','Instagram');
 assert.deepEqual(check([row]),{status:'matched',comment:row.text});
 for(const author of ['_justtanuu12_','justtanuu12','__justtanuu12','_justtanuui2_']){
  assert.deepEqual(check([{...row,author}]),{status:'uncertain'});
 }
 for(const author of ['__justtanuu13__','another','itsdhruvbhardwaj']){
  assert.equal(check([{...row,author,text:'@__justtanuu12__'}]).status,'not_found');
 }
 for(const rows of [[],[row,row],[{...row,clear:false}],[{...row,text:' '}]])assert.equal(check(rows).status,'uncertain');
 assert.equal(check([null]).status,'unavailable');
});

test('only Instagram proofs can reach OpenRouter',async()=>{
 let requests=0;
 for(const platform of ['YouTube','Twitter','Other',undefined]){
  const result=await scanProof({platform,member:2},async()=>{requests++});
  assert.equal(result,null);
 }
 assert.equal(requests,0);
});

test('OpenRouter receives image data without the selected handle and fails safely',async()=>{
 const bytes=await sharp({create:{width:60,height:60,channels:3,background:'white'}}).png().toBuffer();
 const input={bytes,platform:'Instagram',member:2,username:'jaipalsingh_007'};
 let request;
 const result=await scanProof(input,async(url,options)=>{
  request=options.body;
  return Response.json({choices:[{finish_reason:'stop',message:{content:'invalid'}}]});
 });
 assert.match(request,/data:image\/webp;base64,/);
 assert.ok(!request.includes(input.username));
 assert.equal(result.status,'unavailable');
 assert.equal((await scanProof(input,async()=>new Response('',{status:429}))).status,'unavailable');
});

test('retry recovers missed handles and requires a matching author',async()=>{
 const bytes=await sharp(Buffer.from('<svg width="200" height="150"><rect width="200" height="150" fill="white"/><text x="10" y="50">demo_31</text></svg>')).png().toBuffer();
 async function simulate(authors){
  const calls=[];
  const result=await scanProof({bytes,member:99,username:'demo_31',platform:'Instagram'},async(url,options)=>{
   calls.push(JSON.parse(options.body));
   const author=authors[calls.length-1];
   const comments=author?[{author,text:'Good',clear:true}]:[];
   return Response.json({choices:[{finish_reason:'stop',message:{content:JSON.stringify({comments})}}]});
  });
  assert.equal(calls.length,authors.length);
  if(calls.length>1)assert.notEqual(calls[0].messages[1].content[1].image_url.url,calls[1].messages[1].content[1].image_url.url);
  if(calls.length===3)assert.notEqual(calls[0].model,calls[2].model);
  return result.status;
 }
 assert.equal(await simulate(['demo_31']),'matched');
 assert.equal(await simulate(['unrelated','demo_31']),'matched');
 assert.equal(await simulate(['unrelated',null,'demo_31']),'matched');
 assert.equal(await simulate(['unrelated','different','unrelated']),'not_found');
 assert.equal(await simulate(['unrelated','unrelated','unrelated']),'not_found');
});

test('storage preserves phone screenshot dimensions and removes metadata',async()=>{
 const {optimizedProof}=await import('../src/pr/proof-storage.mjs');
 const image=await sharp(Buffer.from('<svg width="1290" height="2796"><rect width="1290" height="2796" fill="white"/><text x="60" y="2680" font-size="38">__example.31__</text></svg>')).withMetadata().png({compressionLevel:0}).toBuffer();
 const proof=await optimizedProof(image);
 assert.equal(proof.type,'image/webp');
 assert.ok(proof.size<image.length);
 const stored=await sharp(Buffer.from(await proof.arrayBuffer())).metadata();
 assert.deepEqual([stored.width,stored.height,stored.exif],[1290,2796,undefined]);
});

test('provider failures reach fallback and logs omit private proof data',async()=>{
 const bytes=await sharp({create:{width:60,height:60,channels:3,background:'white'}}).png().toBuffer();
 const input={bytes,member:107,username:'private_user',platform:'Instagram'};
 for(const failure of ['timeout','http','invalid','offline']){
  const logs=[],calls=[];
  const result=await scanProof(input,async(url,options)=>{
   const {model}=JSON.parse(options.body);
   calls.push(model);
   if(failure==='offline')throw new Error('private_user');
   if(calls.length===1){
    if(failure==='timeout')throw new DOMException('private_user','TimeoutError');
    if(failure==='http')return new Response('',{status:503});
    return Response.json({});
   }
   const comments=[{author:input.username,text:'secret comment',clear:true}];
   return Response.json({id:'gen-123',model,choices:[{finish_reason:'stop',message:{content:JSON.stringify({comments})}}]});
  },entry=>logs.push(entry));
  assert.equal(calls.length,2);
  assert.notEqual(calls[0],calls[1]);
  assert.equal(result.status,failure==='offline'?'unavailable':'matched');
  assert.equal(logs.at(-1).stage,'fallback');
  assert.equal(logs.at(-1).status,result.status);
  assert.equal(logs[2].status,'request');
  assert.equal(new Set(logs.map(l=>l.scanId)).size,1);
  if(failure!=='offline')assert.equal(logs.at(-1).generation,'gen-123');
  assert.doesNotMatch(JSON.stringify(logs),/private_user|secret comment|base64|Bearer/);
 }
});
