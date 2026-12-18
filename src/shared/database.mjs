import {readOnly} from './mode.mjs';
import { AsyncLocalStorage } from 'node:async_hooks';
import { mkdirSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export async function openDatabase() {
 const connectionString = process.env.DATABASE_URL?.trim();
 const context = new AsyncLocalStorage();
 let sqlite, pool;
 if (connectionString) {
  const { Pool } = await import('pg');
  pool = new Pool({ connectionString, max: readOnly?1:5, connectionTimeoutMillis: 10000, statement_timeout: 10000 });
  pool.on('error',error=>console.error('PostgreSQL idle connection error:',error.code ?? error.name));
 } else {
  const directory = process.env.PR_DATA_DIR
   ? resolve(process.env.PR_DATA_DIR)
   : fileURLToPath(new URL('../../data/',import.meta.url));
  mkdirSync(directory,{recursive:true});
  const { DatabaseSync } = await import('node:sqlite');
  sqlite = new DatabaseSync(join(directory,'desk.sqlite'));
  sqlite.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;');
 }
 if(readOnly && sqlite)sqlite.exec('PRAGMA query_only=ON');
 async function query(sql,args) {
  if(readOnly){
   const client=await pool.connect();
   try{
    await client.query('BEGIN READ ONLY');
    const result=await client.query(sql,args);
    await client.query('ROLLBACK');
    return result;
   }catch(error){
    await client.query('ROLLBACK').catch(()=>{});
    throw error;
   }finally{client.release();}
  }
  let index=0;
  return (context.getStore() ?? pool).query(sql.replace(/\?/g,()=>'$'+ ++index),args);
 }
 let writes=Promise.resolve();
 async function transaction(work) {
  if(readOnly)throw Error('Read-only verification mode');
  if(sqlite){
   const execute=async ()=>{
    sqlite.exec('BEGIN IMMEDIATE');
    try {const value=await work();sqlite.exec('COMMIT');return value;}
    catch(error){sqlite.exec('ROLLBACK');throw error;}
   };
   const next=writes.then(execute);
   writes=next.catch(()=>{});
   return next;
  }
  const client=await pool.connect();
  try{
   await client.query('BEGIN');
   // Serialize mutations across instances to preserve quota and review checks.
   await client.query('SELECT pg_advisory_xact_lock(5190, 1)');
   const value=await context.run(client,work);
   await client.query('COMMIT');
   return value;
  }catch(error){await client.query('ROLLBACK');throw error;}
  finally{client.release();}
 }
 return {
  postgres: Boolean(pool),
  exec:sql=>sqlite?sqlite.exec(sql):query(sql,[]),
  all:async (sql,...args)=>sqlite?sqlite.prepare(sql).all(...args):(await query(sql,args)).rows,
  get:async (sql,...args)=>sqlite?sqlite.prepare(sql).get(...args):(await query(sql,args)).rows[0],
  run:async (sql,...args)=>sqlite?sqlite.prepare(sql).run(...args):{changes:(await query(sql,args)).rowCount},
  transaction,
 };
}
