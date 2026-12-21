import sharp from 'sharp';
import { createHash, randomUUID } from 'node:crypto';

function config(){
 const cloud=process.env.CLOUDINARY_CLOUD_NAME?.trim(), key=process.env.CLOUDINARY_API_KEY?.trim(), secret=process.env.CLOUDINARY_API_SECRET?.trim();
 if(!cloud||!key||!secret)throw Object.assign(new Error('Screenshot storage is not configured. Contact the admin.'),{status:503});
 return {cloud,key,secret};
}
async function request(action,params,file){
 const {cloud,key,secret}=config();
 params.timestamp=String(Math.floor(Date.now()/1000));
 const payload=Object.keys(params).sort().map(k=>k+'='+params[k]).join('&');
 const signature=createHash('sha256').update(payload+secret).digest('hex');
 const body=new FormData();
 for(const [k,v] of Object.entries({...params,api_key:key,signature}))body.set(k,v);
 if(file)body.set('file',file,'proof');
 const response=await fetch('https://api.cloudinary.com/v1_1/'+encodeURIComponent(cloud)+'/image/'+action,{method:'POST',body,signal:AbortSignal.timeout(30000)});
 if(!response.ok){
  const detail=(await response.json().catch(()=>null))?.error?.message||'';
  let reason='upload parameters';
  let message='Screenshot storage rejected the request. Contact the admin.';
  if(/asset_folder/i.test(detail)&&/unsupported|unknown|not supported|not allowed|invalid|fixed/i.test(detail))reason='folder mode';
  else if(response.status===401||response.status===403||/signature|api key|cloud name/i.test(detail)){
   reason='authentication';
   message='Screenshot storage authorization failed. Ask the admin to check the Cloudinary credentials in Render.';
  }else if(response.status===429||response.status>=500){
   reason='service unavailable';
   message='Screenshot storage is temporarily busy. Please try again shortly.';
  }else if(/quota|limit exceeded|storage limit/i.test(detail)){
   reason='account limit';
   message='Screenshot storage has reached an account limit. Contact the admin.';
  }else if(/invalid image|unsupported image|image format/i.test(detail)){
   reason='invalid image';
   message='The image could not be read. Choose a PNG, JPEG, or WebP screenshot.';
  }
  console.warn('Cloudinary',action,response.status,reason);
  throw Object.assign(new Error(message),{status:502,reason});
 }
 return response.json();
}
let fixedFolders=false;
// Encode directly from the verified source. Avoid a second lossy Cloudinary transform.
export async function optimizedProof(bytes){
 const source=sharp(bytes,{limitInputPixels:16000000,failOn:'error'}).rotate()
  .resize(3200,3200,{fit:'inside',withoutEnlargement:true});
 const encode=quality=>source.clone().webp({quality,effort:4,smartSubsample:true}).toBuffer();
 let output=await encode(92);
 if(output.length>500*1024)output=await encode(86);
 return new Blob([output],{type:'image/webp'});
}

export async function uploadProof(project,image){
 const folder='madds-pr/project-'+project;
 const id=folder+'/'+randomUUID();
 const file=image instanceof Blob?image:new Blob([Buffer.from(image.slice(image.indexOf(',')+1),'base64')],{type:image.slice(5,image.indexOf(';'))});
 const params={public_id:id,overwrite:'false',...(image instanceof Blob&&image.type==='image/webp'?{}:{format:'webp',transformation:'c_limit,w_1920,h_1920,q_82'})};
 const sendFolder=!fixedFolders;
 let result;
 try{
  result=await request('upload',sendFolder?{...params,asset_folder:folder}:params,file);
 }catch(error){
  if(!sendFolder||error.reason!=='folder mode')throw error;
  // Fixed-folder environments derive the folder from the public ID.
  result=await request('upload',params,file);
  fixedFolders=true;
 }
 if(result.public_id!==id||!result.secure_url?.startsWith('https://'))throw new Error('Invalid screenshot upload response');
 return {id,url:result.secure_url};
}
export async function destroyProof(id){
 const result=await request('destroy',{public_id:id,invalidate:'true'});
 if(!['ok','not found'].includes(result.result))throw new Error('Screenshot deletion pending');
}
