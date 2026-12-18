import {test} from 'node:test';
import assert from 'node:assert/strict';
import {runInNewContext} from 'node:vm';
import {studio} from '../test-support/studio.mjs';

test('the website can check readiness anonymously without cross-origin access to member data',async t=>{
 const {api,close}=await studio();
 t.after(close);
 const {origin}=new URL((await api(2,'state')).url);
 const headers={Origin:'https://workspace.maddsofficial.com'};
 const health=await fetch(origin+'/health',{headers});
 assert.equal(health.headers.get('access-control-allow-origin'),'*');
 assert.equal(health.headers.get('access-control-allow-credentials'),null);
 assert.deepEqual(await health.json(),{ok:true});
 const data=await fetch(origin+'/api/state',{headers});
 assert.equal(data.status,401);
 assert.equal(data.headers.get('access-control-allow-origin'),null);
});
