// Run inside the same write transaction as the access check. Older SQLite
// installations also have a password-session table from before Google login.
async function removeAccount(db,id){
 await db.run('DELETE FROM oauth_sessions WHERE "user"=?',id);
 const legacy=await db.get(db.postgres
  ?"SELECT 1 FROM information_schema.tables WHERE table_schema=current_schema() AND table_name='sessions'"
  :"SELECT 1 FROM sqlite_master WHERE type='table' AND name='sessions'");
 if(legacy)await db.run('DELETE FROM sessions WHERE "user"=?',id);
 // Track Cloudinary IDs before deleting the proof rows. The cleanup worker
 // runs after commit and retries failures without affecting other members.
 await db.run(`INSERT INTO proof_cleanup(public_id)
  SELECT s.cloud_id FROM engagement_submissions s JOIN engagement_tasks t ON t.id=s.task
  WHERE t.member=? AND s.cloud_id IS NOT NULL AND NOT EXISTS(
   SELECT 1 FROM engagement_submissions other JOIN engagement_tasks a ON a.id=other.task
   WHERE other.cloud_id=s.cloud_id AND a.member<>t.member
  ) ON CONFLICT DO NOTHING`,id);
 await db.run('DELETE FROM engagement_submissions WHERE task IN (SELECT id FROM engagement_tasks WHERE member=?)',id);
 await db.run('DELETE FROM submissions WHERE task IN (SELECT id FROM tasks WHERE member=?)',id);
 for(const table of ['engagement_tasks','tasks','salary_claim_months','salary_claims','salary_months',
                     'link_drafts','team_group_members','project_members']){
  await db.run('DELETE FROM '+table+' WHERE member=?',id);
 }
 // Delivery status depends on each recipient's position. Remove the contact
 // details without shifting anyone else's status in shared email history.
 const mail=await db.all('SELECT request_id,recipients FROM team_mail WHERE recipients LIKE ?','%"id":'+id+'%');
 for(const row of mail){
  const recipients=JSON.parse(row.recipients);
  if(!recipients.some(person=>person.id===id))continue;
  const redacted=recipients.map(person=>person.id===id?{name:'Deleted member',email:''}:person);
  await db.run('UPDATE team_mail SET recipients=? WHERE request_id=?',JSON.stringify(redacted),row.request_id);
 }
 const result=await db.run("DELETE FROM users WHERE id=? AND role='team' AND active=0",id);
 if(!result.changes)throw Object.assign(new Error('The member is no longer revoked. Refresh the team directory.'),{status:409});
}

export async function deleteMember(db,data){
 const id=Number(data.member);
 const member=await db.get("SELECT name,email FROM users WHERE id=? AND role='team' AND active=0",id);
 if(!member||data.confirmation!==member.name||data.email!==(member.email??'')){
  throw Object.assign(new Error('Only a revoked member can be deleted. Refresh the directory and check the name and email.'),{status:409});
 }
 await removeAccount(db,id);
}

// The old Delete email action left an unlinked revoked profile behind.
// A revoked member with an email can still be restored, and an active
// legacy member without an email can still be linked.
export async function cleanRemovedMembers(db){
 if(await db.get("SELECT name FROM studio_settings WHERE name='removed_members_cleaned'"))return;
 const removed=await db.all("SELECT id FROM users WHERE role='team' AND active=0 AND email IS NULL AND firebase_uid IS NULL");
 for(const row of removed)await removeAccount(db,row.id);
 await db.run("INSERT INTO studio_settings(name) VALUES('removed_members_cleaned')");
 if(removed.length)await db.run('UPDATE workspace_revision SET version=version+1 WHERE slot=1');
}
