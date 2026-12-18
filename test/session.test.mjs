import {test} from 'node:test';
import assert from 'node:assert/strict';
import {studio} from '../test-support/studio.mjs';

test('portal sessions renew on activity only and respect expiration and logout',async t=>{
 const {api,db,close}=await studio();
 t.after(close);
 for(const id of [1,2]){
  const read=()=>db.prepare('SELECT expires,absolute_expiry FROM oauth_sessions WHERE "user"=?').get(id);
  const initial=read();
  const idle=await api(id,'revision');
  assert.equal(idle.headers.get('set-cookie'),null);
  assert.deepEqual(read(),initial);
  const active=await api(id,'revision',undefined,true);
  assert.equal(active.status,200);
  assert.match(active.headers.get('set-cookie'),new RegExp('pr_session_'+(id===1?'admin':'team')+'=.*HttpOnly.*Max-Age=604800'));
  const updated=read();
  assert.ok(updated.expires>Date.now()+6*86400000);
  assert.equal(updated.absolute_expiry-updated.expires,23*86400000);
  assert.equal((await api(id,'revision',undefined,true)).headers.get('set-cookie'),null);
  const cap=Date.now()+7200000;
  db.prepare('UPDATE oauth_sessions SET expires=?,absolute_expiry=? WHERE "user"=?').run(initial.expires,cap,id);
  await api(id,'revision',undefined,true);
  assert.equal(read().expires,cap);
  await api(id,'logout',{});
  assert.equal(read(),undefined);
  assert.equal((await api(id,'revision',undefined,true)).status,401);
 }
 db.prepare('UPDATE oauth_sessions SET expires=0').run();
 assert.equal((await api(3,'revision',undefined,true)).status,401);
});
