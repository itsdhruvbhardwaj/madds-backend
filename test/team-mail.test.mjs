import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { mailSchema, mailHistory, sendTeamMail } from '../src/pr/team-mail.mjs';

const admin = {id:1,email:'admin@example.com'};
const one = {id:2,email:'one@example.com'};
const two = {id:3,email:'two@example.com'};
function message(overrides) {
 return {requestId:randomUUID(),scope:'selected',recipients:[one],subject:'Meeting',
  message:'Hello team,\nPlease confirm.',replyTo:admin.email,...overrides};
}
function setup(t) {
 const sqlite = new DatabaseSync(':memory:');
 sqlite.exec(`
  CREATE TABLE users(id INTEGER PRIMARY KEY,name TEXT,email TEXT,role TEXT,active INTEGER);
  INSERT INTO users VALUES(1,'Admin','admin@example.com','admin',1),(2,'One','one@example.com','team',1),
   (3,'Two','two@example.com','team',1),(4,'Revoked','old@example.com','team',0),(5,'Legacy',NULL,'team',1);
  CREATE TABLE campaigns(id INTEGER PRIMARY KEY,title TEXT);
  CREATE TABLE project_members(campaign INTEGER,member INTEGER);
  INSERT INTO campaigns VALUES(1,'Campaign');
  INSERT INTO project_members VALUES(1,2),(1,4);
  CREATE TABLE team_groups(id INTEGER PRIMARY KEY,name TEXT);
  CREATE TABLE team_group_members(group_id INTEGER,member INTEGER);
  INSERT INTO team_groups VALUES(1,'Creators');
  INSERT INTO team_group_members VALUES(1,3);
 `);
 sqlite.exec(mailSchema);
 const db = {transaction:work=>work()};
 for (const method of ['run','get','all']) db[method]=(sql,...args)=>sqlite.prepare(sql)[method](...args);
 const previous = process.env;
 process.env = {...previous, RESEND_API_KEY:'mock-only', RESEND_FROM_EMAIL:'team@maddsofficial.com', RESEND_FROM_NAME:'Madds Socials'};
 t.after(()=>{sqlite.close();process.env=previous;});
 const transport = t.mock.method(globalThis,'fetch',async (_,options)=>{
  const entries = JSON.parse(options.body);
  return Response.json({data:entries.map(()=>({id:randomUUID()}))});
 });
 return {db,transport};
}

test('one private copy per active member and one batch on repeated confirmation',async t=>{
 const {db,transport} = setup(t);
 const data = message({scope:'all',recipients:[one,two]});
 const sent = await sendTeamMail(db,admin,data);
 assert.equal(sent.accepted,2);
 assert.deepEqual(await sendTeamMail(db,admin,data),sent);
 assert.equal(transport.mock.callCount(),1);
 const [url,options] = transport.mock.calls[0].arguments;
 assert.equal(url,'https://api.resend.com/emails/batch');
 assert.equal(options.headers['Idempotency-Key'],'team-mail/'+data.requestId+'/0');
 const copies = JSON.parse(options.body);
 assert.deepEqual(copies.map(copy=>copy.to),[[one.email],[two.email]]);
 assert.equal(copies[0].reply_to,admin.email);
 assert.equal(copies[0].from,'Madds Socials <team@maddsofficial.com>');
 assert.equal(copies[0].text,data.message);
 await assert.rejects(sendTeamMail(db,admin,{...data,subject:'Changed'}),{status:409});
 const history = await mailHistory(db,0);
 assert.equal(history.items.length,1);
 assert.equal(history.items[0].status,'accepted');
 assert.ok(!JSON.stringify(history).includes('mock-only'));
});

test('replies default to Madds support while the sender stays the same',async t=>{
 const {db,transport}=setup(t);
 const {sender}=await mailHistory(db,0);
 assert.equal(sender.defaultReplyTo,'madds.support@gmail.com');
 for (const replyTo of [undefined,sender.defaultReplyTo,sender.email]) {
  await sendTeamMail(db,admin,message({replyTo}));
  const [copy]=JSON.parse(transport.mock.calls.at(-1).arguments[1].body);
  assert.equal(copy.from,'Madds Socials <team@maddsofficial.com>');
  assert.equal(copy.reply_to,replyTo??sender.defaultReplyTo);
 }
 const {items}=await mailHistory(db,0);
 assert.equal(items.filter(item=>item.reply_to===sender.defaultReplyTo).length,2);
});

test('project and group selections match the reviewed active roster',async t=>{
 const {db,transport} = setup(t);
 await sendTeamMail(db,admin,message({scope:'project',target:1}));
 await sendTeamMail(db,admin,message({scope:'group',target:1,recipients:[two]}));
 assert.equal(transport.mock.callCount(),2);
 for (const input of [
  {scope:'project',target:1,recipients:[two]}, {scope:'all'}, {recipients:[admin]},
  {recipients:[one,one]}, {recipients:[{id:4,email:'old@example.com'}]},
  {recipients:[{id:2,email:'other@example.com'}]}, {recipients:[]},
  {replyTo:'other@example.com'}, {subject:'A\nBcc: other@example.com'}, {message:'  '}
 ]) await assert.rejects(sendTeamMail(db,admin,message(input)));
 assert.equal(transport.mock.callCount(),2);
 assert.equal((await mailHistory(db,0)).items.length,2);
});

test('safe failure states for missing settings, provider rejection and unknown delivery',async t=>{
 const {db,transport} = setup(t);
 delete process.env.RESEND_API_KEY;
 assert.equal((await mailHistory(db,0)).sender.ready,false);
 await assert.rejects(sendTeamMail(db,admin,message()),{status:503});
 process.env.RESEND_API_KEY='mock-only';
 transport.mock.mockImplementationOnce(async()=>new Response('private provider details',{status:403}));
 const failed=await sendTeamMail(db,admin,message());
 assert.equal(failed.status,'failed');
 assert.ok(!failed.problem.includes('private provider details'));
 transport.mock.mockImplementationOnce(async()=>{throw new Error('connection reset');});
 const data=message();
 const result=await sendTeamMail(db,admin,data);
 assert.equal(result.status,'unconfirmed');
 assert.deepEqual(await sendTeamMail(db,admin,data),result);
 assert.equal(transport.mock.callCount(),2);
});

test('100-copy batch limit and partial failures preserve who was accepted',async t=>{
 const {db,transport}=setup(t);
 const recipients=[one,two];
 for (let id=6;id<205;id++) {
  const email=id+'@example.com';
  db.run("INSERT INTO users VALUES(?,?,?,'team',1)",id,'Member '+id,email);
  recipients.push({id,email});
 }
 transport.mock.mockImplementationOnce(async()=>new Response(null,{status:429}),1);
 const data=message({scope:'all',recipients});
 const result=await sendTeamMail(db,admin,data);
 assert.equal(result.status,'failed');
 assert.equal(result.accepted,100);
 assert.deepEqual(transport.mock.calls.map(c=>JSON.parse(c.arguments[1].body).length),[100,100]);
 const [record]=(await mailHistory(db,0)).items;
 assert.equal(record.recipients[99].status,'accepted');
 assert.equal(record.recipients[100].status,'failed');
 assert.equal(record.recipients[200].status,'waiting');
 assert.deepEqual(await sendTeamMail(db,admin,data),result);
 assert.equal(transport.mock.callCount(),2);
});
