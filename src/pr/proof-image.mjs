import sharp from 'sharp';

const maxPixels=40_000_000;
const maxBytes=15*1024*1024;
// libvips may expose only the first frame of an animated PNG.
function animatedPng(bytes){
 for(let i=8;i+12<=bytes.length;i+=12+bytes.readUInt32BE(i)){
  const name=bytes.toString('ascii',i+4,i+8);
  if(name==='IDAT')return false;
  if(name==='acTL')return true;
 }
 return false;
}
// The PR API runs separately from client analytics. Keep libvips' native
// cache small and never decode two source images concurrently.
sharp.cache({memory:12,files:0,items:24});
sharp.concurrency(1);
let tail=Promise.resolve(),pending=0;
export async function imageJob(work){
 if(pending>=4)throw Object.assign(new Error('Screenshot processing is busy. Please retry shortly.'),{status:429});
 pending++;
 const job=tail.then(work);
 tail=job.catch(()=>{});
 try{return await job}finally{pending--}
}

export async function prepareImage(bytes,mime,log=console.warn){
 const info={bytes:bytes.length};
 function reject(reason,message,status=400){
  log('[proof-image]',JSON.stringify({...info,reason}));
  throw Object.assign(new Error(message),{status,proofReason:reason});
 }
 if(!bytes.length)reject('empty','The screenshot is empty. Select the original file again.');
 if(bytes.length>maxBytes)reject('file_size','Screenshot must be 15 MB or smaller.');
 const format=bytes.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10]))?'png':
  bytes[0]===255&&bytes[1]===216&&bytes[2]===255?'jpeg':
  bytes.toString('ascii',0,4)==='RIFF'&&bytes.toString('ascii',8,12)==='WEBP'?'webp':null;
 if(!format)reject('unsupported','Unsupported screenshot. Export the image as PNG, JPG or WebP.');
 info.format=format;
 const type=mime?.toLowerCase().replace(/^image\/(jpg|pjpeg)$/,'image/jpeg').replace('image/x-png','image/png');
 if(type&&type!=='application/octet-stream'&&type!=='image/'+format)
  reject('type_mismatch','The file contents do not match the image type. Export a new PNG or JPG.');
 const source=sharp(bytes,{limitInputPixels:maxPixels,failOn:'error',sequentialRead:true});
 let meta;
 try{meta=await source.metadata()}catch(error){
  if(/pixel limit/i.test(error.message))reject('pixel_limit','Screenshot exceeds 40 megapixels. Crop to the username and full comment.',422);
  reject('invalid_header','Cannot read the image header. Choose the original screenshot or capture it again.',422);
 }
 const {width,height}=meta;
 Object.assign(info,{width,height});
 if(meta.pages>1||meta.format!==format||(format==='png'&&animatedPng(bytes)))
  reject('multiple_frames','Choose a single still screenshot, not an animation or multi-page image.',422);
 const scale=Math.min(1,Math.sqrt(4_200_000/(width*height)),6400/Math.max(width,height));
 if(scale<1&&Math.min(width,height)*scale<480)
  reject('extreme_aspect','This scrolling screenshot is too long to read after resizing. Crop around the full comment and username.',422);
 // Progressive JPEGs can retain full-image coefficients even on resize.
 // Reserve space for the output and concurrent network buffers on 512 MiB hosts.
 const budget=Math.min(process.constrainedMemory?.()||Infinity,512*1024*1024);
 const reserve=80*1024*1024+width*height*(meta.isProgressive?2*meta.channels:1);
 if(process.memoryUsage.rss()+reserve>budget)
  reject('memory_pressure','Screenshot processing is busy. Retry shortly or crop around your comment.',503);
 try{
  // Auto-orient before discarding metadata. The intermediate PNG is lossless.
  return await source.rotate().resize({width:Math.floor((meta.orientation>=5?height:width)*scale),
   height:Math.floor((meta.orientation>=5?width:height)*scale),fit:'inside',withoutEnlargement:true})
   .flatten({background:'#fff'}).toColourspace('srgb').png({compressionLevel:1}).toBuffer();
 }catch(error){
  if(/memory|allocation/i.test(error.message))reject('memory','Image processing is busy. Retry or crop the screenshot.',503);
  info.decoder=/png/i.test(error.message)?'png':/jpeg/i.test(error.message)?'jpeg':/webp/i.test(error.message)?'webp':'processing';
  reject('decode_failed','Could not decode the full screenshot. Re-export it or take a new screenshot.',422);
 }
}
