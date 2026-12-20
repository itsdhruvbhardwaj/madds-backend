export const correctionPeriod=12*60*60*1000;

// Dates in the workspace are inclusive India dates. Hour deadlines are instants.
export function taskWindowEnd(task){
 const ends=[];
 if(task.expires_at)ends.push(Date.parse(task.expires_at));
 else if(task.urgent_deadline)ends.push(Date.parse(task.urgent_deadline+':00+05:30'));
 else if(task.end_date||task.due)ends.push(Date.parse((task.end_date||task.due)+'T00:00:00+05:30')+86400000);
 if(task.project_end)ends.push(Date.parse(task.project_end+'T00:00:00+05:30')+86400000);
 return Math.min(...ends.filter(Number.isFinite));
}

export function correctionDeadline(status,now=Date.now()){
 return status==='Changes requested'?now+correctionPeriod:null;
}

export function correctionOpen(proof,now=Date.now()){
 return proof?.status==='Changes requested'&&Number(proof.correction_until)>now;
}

// Count required submission slots and review outcomes across each project's lifetime.
export async function teamTaskSummaries(db,member){
 const summaries=new Map();
 const summary=campaign=>{
  if(!summaries.has(campaign))summaries.set(campaign,{assigned:0,completed:0,approved:0,changes:0,rejected:0});
  return summaries.get(campaign);
 };
 for(const task of await db.all('SELECT t.campaign,t.status FROM tasks t JOIN project_members m ON m.campaign=t.campaign AND m.member=t.member WHERE t.member=?',member)){
  const row=summary(task.campaign);
  row.assigned++;
  if(['Submitted','Approved'].includes(task.status))row.completed++;
  if(task.status==='Approved')row.approved++;
  if(task.status==='Changes requested')row.changes++;
  if(task.status==='Rejected')row.rejected++;
 }
 const posts=await db.all(`SELECT t.campaign,t.submission_limit,
  COUNT(CASE WHEN s.status='Submitted' THEN 1 END) AS submitted,
  COUNT(CASE WHEN s.status='Approved' THEN 1 END) AS approved,
  COUNT(CASE WHEN s.status='Changes requested' THEN 1 END) AS changes,
  COUNT(CASE WHEN s.status='Rejected' THEN 1 END) AS rejected
  FROM engagement_tasks t JOIN project_members m ON m.campaign=t.campaign AND m.member=t.member
  LEFT JOIN engagement_submissions s ON s.task=t.id
  WHERE t.member=? AND (t.deleted=0 OR EXISTS(SELECT 1 FROM engagement_submissions p WHERE p.task=t.id))
  GROUP BY t.id,t.campaign,t.submission_limit`,member);
 for(const task of posts){
  const row=summary(task.campaign);
  row.assigned+=Math.max(1,Number(task.submission_limit)||1);
  row.completed+=Number(task.submitted)+Number(task.approved);
  row.approved+=Number(task.approved);
  row.changes+=Number(task.changes);
  row.rejected+=Number(task.rejected);
 }
 return summaries;
}

// Called inside the workspace write transaction. Existing requests get a full
// correction period on first observation because their review time was not stored.
export async function expireCorrections(db,notices,now=Date.now()){
 const {all,run}=db;
 const reason='Correction window expired before the proof was resubmitted.';
 let changed=0;
 for(const [type,table,tasks] of [
  ['link','submissions','tasks'],['post','engagement_submissions','engagement_tasks']
 ]){
  const initialized=await run('UPDATE '+table+" SET correction_until=? WHERE status='Changes requested' AND correction_until IS NULL",now+correctionPeriod);
  changed+=Number(initialized.changes);
  const rows=await all(`SELECT s.id AS submission_id,s.task,t.*,c.end_date AS project_end FROM ${table} s
   JOIN ${tasks} t ON t.id=s.task JOIN campaigns c ON c.id=t.campaign
   WHERE s.status='Changes requested' AND s.correction_until<=?`,now);
  for(const row of rows){
   if(now<taskWindowEnd(row))continue;
   const result=await run('UPDATE '+table+" SET status='Rejected',correction_until=NULL,feedback=CASE WHEN feedback='' THEN ? ELSE feedback || ' | ' || ? END WHERE id=? AND status='Changes requested' AND correction_until<=?",reason,reason,row.submission_id,now);
   if(!Number(result.changes))continue;
   await run('UPDATE '+tasks+" SET status=COALESCE((SELECT status FROM "+table+' WHERE task=? ORDER BY id DESC LIMIT 1),\'Assigned\') WHERE id=?',row.task,row.task);
   if(notices)await notices.taskEvent(type,row.task,'review','Submission rejected',reason);
   changed++;
  }
 }
 if(changed)await run('UPDATE workspace_revision SET version=version+1 WHERE slot=1');
 return changed;
}
