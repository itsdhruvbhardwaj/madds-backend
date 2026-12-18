import {fileURLToPath} from 'node:url';
import {existsSync,readFileSync} from 'node:fs';
import {parseEnv} from 'node:util';

const role=process.argv[2];
if(!['pr','client'].includes(role))throw Error('Choose pr or client');
const file=new URL('./.env',import.meta.url);
const settings=existsSync(file)?parseEnv(readFileSync(file,'utf8')):{};
// Do not inherit a production database, worker flags or third-party write credentials.
for(const key of Object.keys(process.env)){
 if(/^(FIREBASE_|CLOUDINARY_|RESEND_|OPENROUTER_|IG_|PR_|CLIENT_|DATABASE_URL|RUN_)/i.test(key))delete process.env[key];
}
for(const key of ['FIREBASE_PROJECT_ID','FIREBASE_AUTH_DOMAIN','FIREBASE_APP_ID','FIREBASE_API_KEY','PR_ADMIN_EMAILS','CLIENT_ADMIN_EMAILS']){
 if(key in settings)process.env[key]=settings[key];
}
Object.assign(process.env,{
 RENDER:'false',PORT:role==='pr'?'5200':'5201',
 PR_ORIGIN:'http://127.0.0.1:5190',
 PR_DATA_DIR:fileURLToPath(new URL('./data/local/',import.meta.url))
});
await import('./src/'+role+'/server.mjs');
