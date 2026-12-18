// Hosted services are probes until writes are deliberately enabled.
export const hosted=process.env.RENDER==='true';
export const readOnly=hosted ? process.env.READ_ONLY_MODE!=='false' : process.env.READ_ONLY_MODE==='true';
export const migrate=!readOnly && (hosted ? process.env.RUN_MIGRATIONS==='true' : process.env.RUN_MIGRATIONS!=='false');
if(hosted && !process.env.DATABASE_URL?.trim())throw Error('Hosted APIs require DATABASE_URL');

export function verificationOnly(req,res,service){
 if(!readOnly)return false;
 const path=req.url.split('?')[0];
 if(req.method==='GET' && ['/health','/api/firebase-config'].includes(path))return false;
 res.writeHead(503,{'Content-Type':'application/json','Cache-Control':'no-store'});
 res.end(JSON.stringify({service,error:'API in read-only verification mode'}));
 return true;
}
