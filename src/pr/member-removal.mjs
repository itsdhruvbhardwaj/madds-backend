// Keep the user's ID and historical relationships intact so financial and
// project records can still be joined to the original member.
async function archiveAccount(db,id){
 const result=await db.run("UPDATE users SET active=0,archived_at=COALESCE(archived_at,?) WHERE id=? AND role='team'",new Date().toISOString(),id);
 if(!result.changes)throw Object.assign(new Error('Team member unavailable.'),{status:404});
 await db.run('DELETE FROM oauth_sessions WHERE "user"=?',id);
 await db.run('DELETE FROM pr_push_devices WHERE member=?',id);
 const legacy=await db.get(db.postgres
  ?"SELECT 1 FROM information_schema.tables WHERE table_schema=current_schema() AND table_name='sessions'"
  :"SELECT 1 FROM sqlite_master WHERE type='table' AND name='sessions'");
 if(legacy)await db.run('DELETE FROM sessions WHERE "user"=?',id);
}

export async function archiveMember(db,data,{requireRevoked=false}={}){
 const id=Number(data.member);
 const member=await db.get("SELECT name,email,active FROM users WHERE id=? AND role='team'",id);
 if(!member||data.confirmation!==member.name||data.email!==(member.email??'')||(requireRevoked&&member.active)){
  throw Object.assign(new Error('Refresh the team directory and check the member name and email.'),{status:409});
 }
 await archiveAccount(db,id);
}

export async function restoreMember(db,data){
 if(![data.archived_at,data.confirmation,data.email].every(value=>typeof value==='string')){
  throw Object.assign(new Error('Check the archived member details.'),{status:409});
 }
 const result=await db.run(`UPDATE users SET archived_at=NULL,
  active=CASE WHEN COALESCE(email,'')='' THEN 0 ELSE 1 END
  WHERE id=? AND role='team' AND archived_at=? AND name=? AND COALESCE(email,'')=?`,
  Number(data.member),data.archived_at,data.confirmation,data.email);
 if(!result.changes)throw Object.assign(new Error('Refresh the archived directory and check the member details.'),{status:409});
}

// Older frontend versions may still call deleteMember. Preserve their records
// by treating that request as an archive, with the previous access requirement.
export async function deleteMember(db,data){
 return archiveMember(db,data,{requireRevoked:true});
}

// Previously removed unlinked profiles may still have retained work. Archive
// those rows during migration rather than purging their history.
export async function cleanRemovedMembers(db){
 if(await db.get("SELECT name FROM studio_settings WHERE name='removed_members_archived'"))return;
 const removed=await db.all("SELECT id FROM users WHERE role='team' AND active=0 AND email IS NULL AND firebase_uid IS NULL AND archived_at IS NULL");
 for(const row of removed)await archiveAccount(db,row.id);
 await db.run("INSERT INTO studio_settings(name) VALUES('removed_members_archived')");
 if(removed.length)await db.run('UPDATE workspace_revision SET version=version+1 WHERE slot=1');
}
