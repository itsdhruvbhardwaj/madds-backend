import {test} from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import {prepareImage,imageJob} from '../src/pr/proof-image.mjs';
import {scanProof} from '../src/pr/proof-scan.mjs';
import {optimizedProof} from '../src/pr/proof-storage.mjs';

test('large scrolling proof retains the bottom comment through scan and storage',async()=>{
 const input=await sharp(Buffer.from(`<svg width="2000" height="10000">
  <rect width="100%" height="100%" fill="white"/>
  <text x="120" y="9860" font-size="64">__example.31__ Comment</text></svg>`)).png().toBuffer();
 const bytes=await prepareImage(input,'application/octet-stream');
 let scanned;
 await scanProof({bytes,member:5,username:'demo',platform:'Instagram'},async(_,options)=>{
  scanned=Buffer.from(JSON.parse(options.body).messages[1].content[1].image_url.url.split(',')[1],'base64');
  return Response.json({choices:[{finish_reason:'stop',message:{content:'{"comments":[]}'}}]});
 },()=>{});
 const stored=Buffer.from(await (await optimizedProof(bytes)).arrayBuffer());
 for(const image of [scanned,stored]){
  const {width,height}=await sharp(image).metadata();
  assert.ok(width>=900&&height>4400&&width*height<=4200000);
  const bottom=await sharp(image).extract({left:0,top:height-130,width,height:130}).greyscale().raw().toBuffer();
  assert.ok(bottom.filter(pixel=>pixel<80).length>300);
 }
 assert.deepEqual(await sharp(scanned).raw().toBuffer(),await sharp(bytes).raw().toBuffer());
});

test('normal screenshots keep dimensions, orientation and MIME aliases',async()=>{
 const image=await sharp({create:{width:800,height:1200,channels:3,background:'black'}})
  .withMetadata({orientation:6}).jpeg().toBuffer();
 const output=await prepareImage(image,'image/jpg');
 const meta=await sharp(output).metadata();
 assert.deepEqual([meta.width,meta.height,meta.exif],[1200,800,undefined]);
});

test('specific rejection reasons avoid logging screenshot contents',async()=>{
 const logs=[];
 const check=(bytes,type,pattern)=>assert.rejects(prepareImage(bytes,type,(_,info)=>logs.push(info)),pattern);
 const png=await sharp({create:{width:100,height:200,channels:3,background:'white'}}).png().toBuffer();
 await check(Buffer.from('private_data'),'image/jpeg',/Unsupported/);
 await check(png,'image/jpeg',/do not match/);
 await check(png.subarray(0,12),'image/png',/header/);
 const large=await sharp({create:{width:4001,height:10000,channels:3,background:'white'}}).png().toBuffer();
 await check(large,'image/png',/40 megapixels/);
 const long=await sharp({create:{width:500,height:12000,channels:3,background:'white'}}).png().toBuffer();
 await check(long,'image/png',/scrolling/);
 assert.ok(!logs.join('').includes('private_data'));
 assert.deepEqual(logs.map(l=>JSON.parse(l).reason),['unsupported','type_mismatch','invalid_header','pixel_limit','extreme_aspect']);
});

test('processing queue serializes decoding, bounds waiting jobs and recovers on failure',async()=>{
 let active=0;
 const jobs=Array.from({length:4},(_,i)=>imageJob(async()=>{
  assert.equal(++active,1);
  await new Promise(resolve=>setImmediate(resolve));
  active--;
  if(!i)throw Error('test failure');
  return i;
 }));
 await assert.rejects(imageJob(()=>5),{status:429});
 assert.deepEqual((await Promise.allSettled(jobs)).map(r=>r.status),['rejected','fulfilled','fulfilled','fulfilled']);
 assert.equal(await imageJob(()=>6),6);
});
