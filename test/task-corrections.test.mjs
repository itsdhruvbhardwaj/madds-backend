import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {correctionPeriod,correctionDeadline,correctionOpen,taskWindowEnd,expireCorrections,teamTaskSummaries} from '../src/pr/task-corrections.mjs';

function database(){
 const sqlite=new DatabaseSync(':memory:');
 sqlite.exec(`
  CREATE TABLE campaigns(id INTEGER PRIMARY KEY,end_date TEXT);
  CREATE TABLE project_members(campaign INTEGER,member INTEGER);
  CREATE TABLE workspace_revision(slot INTEGER PRIMARY KEY,version INTEGER);
  CREATE TABLE tasks(id INTEGER PRIMARY KEY,campaign INTEGER,member INTEGER,status TEXT,due TEXT,expires_at TEXT,urgent_deadline TEXT);
  CREATE TABLE engagement_tasks(id INTEGER PRIMARY KEY,campaign INTEGER,member INTEGER,status TEXT,due TEXT,end_date TEXT,expires_at TEXT,deleted INTEGER,submission_limit INTEGER);
  CREATE TABLE submissions(id INTEGER PRIMARY KEY,task INTEGER,status TEXT,correction_until INTEGER,feedback TEXT NOT NULL DEFAULT '');
  CREATE TABLE engagement_submissions(id INTEGER PRIMARY KEY,task INTEGER,status TEXT,correction_until INTEGER,feedback TEXT NOT NULL DEFAULT '');
  INSERT INTO campaigns VALUES(10,'2026-12-31'),(20,'2026-12-31');
  INSERT INTO project_members VALUES(10,2),(20,3);
  INSERT INTO workspace_revision VALUES(1,0);
 `);
 return {sqlite,all:async(sql,...args)=>sqlite.prepare(sql).all(...args),run:async(sql,...args)=>sqlite.prepare(sql).run(...args)};
}

test('correction deadlines use elapsed hours and India date boundaries',()=>{
 const now=Date.parse('2026-12-20T12:00:00Z');
 assert.equal(correctionDeadline('Changes requested',now),now+correctionPeriod);
 assert.equal(correctionDeadline('Approved',now),null);
 assert.equal(correctionOpen({status:'Changes requested',correction_until:now},now),false);
 assert.equal(correctionOpen({status:'Changes requested',correction_until:now+1},now),true);
 assert.equal(taskWindowEnd({end_date:'2026-12-20'}),Date.parse('2026-12-20T18:30:00Z'));
 assert.equal(taskWindowEnd({expires_at:'2026-12-22T00:00:00Z',project_end:'2026-12-20'}),Date.parse('2026-12-20T18:30:00Z'));
});

test('only expired, uncorrected requests are rejected and legacy requests receive a grace period',async t=>{
 const db=database();t.after(()=>db.sqlite.close());
 const now=Date.parse('2026-12-20T12:00:00Z');
 db.sqlite.exec(`
  INSERT INTO tasks VALUES(1,10,2,'Changes requested','2026-12-19',NULL,NULL),
   (2,10,2,'Changes requested','2026-12-21',NULL,NULL),
   (3,10,2,'Changes requested','2026-12-19',NULL,NULL);
  INSERT INTO engagement_tasks VALUES(1,10,2,'Changes requested','2026-12-19','2026-12-19',NULL,0,2);
  INSERT INTO submissions(id,task,status,correction_until) VALUES(1,1,'Changes requested',1),(2,2,'Changes requested',1),(3,3,'Changes requested',NULL);
  INSERT INTO engagement_submissions(id,task,status,correction_until) VALUES(1,1,'Changes requested',1),(2,1,'Submitted',NULL);
 `);
 const events=[];
 const notices={taskEvent:async(...args)=>events.push(args)};
 assert.equal(await expireCorrections(db,notices,now),3);
 assert.equal(db.sqlite.prepare('SELECT status FROM submissions WHERE id=1').get().status,'Rejected');
 assert.equal(db.sqlite.prepare('SELECT status FROM submissions WHERE id=2').get().status,'Changes requested');
 assert.equal(db.sqlite.prepare('SELECT correction_until FROM submissions WHERE id=3').get().correction_until,now+correctionPeriod);
 assert.equal(db.sqlite.prepare('SELECT status FROM engagement_submissions WHERE id=1').get().status,'Rejected');
 assert.equal(db.sqlite.prepare('SELECT status FROM engagement_tasks WHERE id=1').get().status,'Submitted');
 assert.equal(events.length,2);
 assert.equal(await expireCorrections(db,notices,now),0);
});

test('summaries count required submissions and individual review outcomes across projects',async t=>{
 const db=database();t.after(()=>db.sqlite.close());
 db.sqlite.exec(`
  INSERT INTO tasks VALUES(1,10,2,'Approved','2020-01-01',NULL,NULL),(2,20,3,'Rejected','2020-01-01',NULL,NULL);
  INSERT INTO engagement_tasks VALUES(1,10,2,'Approved','2020-01-01','2020-01-01',NULL,0,2),
    (2,10,2,'Changes requested','2020-01-01','2020-01-01',NULL,0,2);
  INSERT INTO engagement_submissions(id,task,status,correction_until) VALUES
    (1,1,'Approved',NULL),(2,1,'Submitted',NULL),(3,1,'Rejected',NULL),
    (4,2,'Approved',NULL),(5,2,'Changes requested',1);
 `);
 const rows=await teamTaskSummaries(db,2);
 assert.deepEqual(rows.get(10),{assigned:5,completed:4,approved:3,changes:1,rejected:1});
 assert.equal(rows.has(20),false);
});
