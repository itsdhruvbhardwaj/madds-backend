function fail(message, status = 400) { throw Object.assign(new Error(message), { status }); }
function field(value, label, max = 160) {
 const text = typeof value === 'string' ? value.trim() : '';
 if (!text || text.length > max) fail(label + ' must contain 1–' + max + ' characters.');
 return text;
}

const firebase = {apiKey:process.env.FIREBASE_API_KEY, authDomain:process.env.FIREBASE_AUTH_DOMAIN, projectId:process.env.FIREBASE_PROJECT_ID, appId:process.env.FIREBASE_APP_ID};
const configured = Object.values(firebase).every(Boolean);
function emailField(value) {
 const email=field(value,'Google email',254).toLowerCase();
 if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) fail('Enter a valid Google account email.');
 return email;
}

async function googleIdentity(idToken) {
 let claims;
 try { claims=JSON.parse(Buffer.from(idToken.split('.')[1],'base64url').toString('utf8')); }
 catch { fail('Invalid Firebase sign-in token.',401); }
 if (claims?.aud!==firebase.projectId || claims.iss!=='https://securetoken.google.com/'+firebase.projectId ||
     !claims.sub || claims.firebase?.sign_in_provider!=='google.com') fail('Use Google sign-in for this Firebase project.',401);
 let response;
 try {
  response=await fetch('https://identitytoolkit.googleapis.com/v1/accounts:lookup?key='+encodeURIComponent(firebase.apiKey),{
   method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({idToken}), signal:AbortSignal.timeout(8000)
  });
 } catch { fail('Firebase is unreachable. Try again.',503); }
 if(response.status>=500)fail('Firebase is temporarily unavailable.',503);
 if(!response.ok)fail('Firebase could not verify your sign-in.',401);
 const identity=(await response.json()).users?.[0];
 if(identity?.localId!==claims.sub || identity.disabled || identity.emailVerified!==true ||
    !identity.providerUserInfo?.some(provider=>provider.providerId==='google.com'))fail('Use a verified Google account.',403);
 return {email:emailField(identity.email),uid:identity.localId};
}
async function body(req,allowScreenshot=false) {
 const contentType=req.headers['content-type'];
 const type=contentType?.split(';')[0];
 const multipart=allowScreenshot&&type==='multipart/form-data';
 if (!multipart&&type!=='application/json') fail('Expected JSON.',415);
 const chunks=[];
 let size=0;
 for await (const chunk of req.iterator({ destroyOnReturn:false })) {
  size+=chunk.length;
  if (size>(multipart?15*1024*1024+65536:3000000)) {
   if(multipart)console.warn('[proof-image] multipart_size_limit');
   req.resume();
   fail(multipart?'Screenshot must be 15 MB or smaller.':'Request is too large.',413);
  }
  chunks.push(chunk);
 }
 const data=Buffer.concat(chunks,size);
 if(multipart){
  let form;
  try{form=await new Response(data,{headers:{'Content-Type':contentType}}).formData();}
  catch{console.warn('[proof-image] malformed_upload');fail('Screenshot upload incomplete. Select the file and try again.');}
  if(form.getAll('screenshotFile').length>1)fail('Upload only one screenshot per submission.');
  const screenshot=form.get('screenshotFile');
  if(!(screenshot instanceof File))fail('Choose a screenshot.');
  const result={screenshot};
  for(const name of ['task','submission','username','link','assignedComment','pngRetry']){
   if(typeof form.get(name)==='string')result[name]=form.get(name);
  }
  return result;
 }
 let parsed;
 try { parsed = JSON.parse(data.toString('utf8')); } catch { fail('Invalid JSON.'); }
 if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) fail('Invalid request.');
 return parsed;
}
function json(res, status, result) {
 res.writeHead(status, { 'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store' });
 res.end(JSON.stringify(result));
}
export {fail,field,emailField,googleIdentity,body,json,firebase,configured};
