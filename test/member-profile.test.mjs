import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readProfile, saveProfile } from '../src/pr/member-profile.mjs';

const admin = {id:1,role:'admin'};
const member = {id:2,role:'team'};
const other = {id:3,role:'team'};
const account = {platform:'Instagram',username:'@studio',url:'https://www.instagram.com/studio/'};
const draft = {mobile:'+91 98765 43210',accounts:[account,{platform:'Instagram',username:'second',url:''}]};

function setup(t) {
 const db = new DatabaseSync(':memory:');
 t.after(()=>db.close());
 db.exec(`CREATE TABLE users(id INTEGER PRIMARY KEY,name TEXT,email TEXT,role TEXT,active INTEGER,mobile TEXT,social_accounts TEXT,archived_at TEXT);
  INSERT INTO users VALUES(1,'Admin','admin@example.com','admin',1,NULL,NULL,NULL),
   (2,'Riya','riya@example.com','team',1,NULL,NULL,NULL),(3,'Sam','sam@example.com','team',1,NULL,NULL,NULL);`);
 return {
  get:(sql,...args)=>db.prepare(sql).get(...args),
  run:(sql,...args)=>db.prepare(sql).run(...args)
 };
}

test('profiles accept multiple handles on one platform and optional mobile numbers and links',async t=>{
 const db=setup(t);
 const empty=await readProfile(db,member,null);
 assert.equal(empty.mobile,'');
 assert.deepEqual(empty.accounts,[]);
 const saved=await saveProfile(db,member,{...draft,name:'Changed',email:'changed@example.com'});
 assert.deepEqual(saved,draft);
 const visible=await readProfile(db,admin,'2');
 assert.equal(visible.name,'Riya');
 assert.equal(visible.email,'riya@example.com');
 assert.equal(visible.mobile,draft.mobile);
 assert.deepEqual(visible.accounts,draft.accounts);
 await saveProfile(db,member,{mobile:'',accounts:[{...account,username:'edited',url:''}]});
 const edited=await readProfile(db,member);
 assert.equal(edited.mobile,'');
 assert.deepEqual(edited.accounts,[{...account,username:'edited',url:''}]);
 await saveProfile(db,member,{mobile:'',accounts:[]});
 assert.deepEqual((await readProfile(db,admin,2)).accounts,[]);
});

test('only a member can write their own profile and only admins can look up another member',async t=>{
 const db=setup(t);
 await saveProfile(db,member,draft);
 await assert.rejects(readProfile(db,other,member.id),{status:403});
 await assert.rejects(saveProfile(db,other,{...draft,member:member.id}),{status:403});
 await assert.rejects(saveProfile(db,admin,draft),{status:403});
 await assert.rejects(readProfile(db,admin,admin.id),{status:404});
 await assert.rejects(readProfile(db,admin,'bad'),{status:400});
 assert.equal((await readProfile(db,other)).mobile,'');
 db.run('UPDATE users SET active=0 WHERE id=2');
 await assert.rejects(saveProfile(db,member,{mobile:'',accounts:[]}),{status:401});
 assert.equal((await readProfile(db,admin,member.id)).mobile,draft.mobile);
});

test('invalid edits preserve saved contact and account details',async t=>{
 const db=setup(t);
 await saveProfile(db,member,draft);
 for (const edit of [
  {mobile:'not a number'},{mobile:'123'},{accounts:null},{accounts:[null]},
  {accounts:[{...account,username:'  '}]},{accounts:[{...account,platform:'invalid'}]},
  {accounts:[account,{...account,username:'STUDIO'}]},
  ...['javascript:alert(1)','data:text/html,foo','//example.com','https://bad url','https://user:password@example.com/']
    .map(url=>({accounts:[{...account,url}]}))
 ]) await assert.rejects(saveProfile(db,member,{...draft,...edit}),{status:400});
 const profile=await readProfile(db,member);
 assert.equal(profile.mobile,draft.mobile);
 assert.deepEqual(profile.accounts,draft.accounts);
});
