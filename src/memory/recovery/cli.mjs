#!/usr/bin/env node
/** Explicit OFFLINE owner operations. No network, tokens, remote bindings, live DB discovery or public restore endpoint. */
import {createHash} from 'node:crypto';
import {mkdir,open,lstat} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {MemoryError,identifier,MAX_CAPACITY,getCollectionCapacity} from '../ledger.mjs';
import {installSchema} from '../schema.mjs';
import {RETENTION_SCHEMA,exportCollection,restoreCollection} from '../retention.mjs';
import {indexLexicalTick,missingLexicalSchema} from '../lexical-index.mjs';
import {LEXICAL_POLICY} from '../lexical.mjs';
import {verifyCollectionChain} from '../attestation.mjs';
import {RecoverySqlite} from './sqlite.mjs';
import {packBundle,readBundle,readRegular,recoveryPrincipal} from './bundle.mjs';
import {VERIFIABLE_EXPORT_FORMAT,exportVerifiableCollection,restoreVerifiableCollection,validateVerifiableExport} from './verifiable.mjs';
import {ENCRYPTED_RECOVERY_FORMAT,ENCRYPTED_RECOVERY_VERSION,SCRYPT_PROFILE,AES_GCM_PROFILE,NEW_RECOVERY_PASSPHRASE_POLICY,encryptVerifiableArchive,decryptVerifiableArchive,readEncryptedContainer,writeEncryptedContainer,validateEncryptedContainer,readNewPassphrase,readPassphrase} from '../../../local/recovery-encrypted.mjs';
const allowed={pack:['export','output'],backup:['database','owner','collection','output'],inspect:['bundle'],restore:['bundle','owner','collection','target'],verify:['bundle','owner','collection','target'],'rebuild-lexical':['owner','collection','target'],
 'backup-verifiable':['database','owner','collection','output'],'restore-verifiable':['archive','owner','collection','target'],'verify-verifiable':['archive','owner','collection','target'],
 'backup-verifiable-encrypted':['database','owner','collection','output'],'restore-verifiable-encrypted':['archive','owner','collection','target'],'verify-verifiable-encrypted':['archive','owner','collection','target']};
const fail=code=>{throw new MemoryError(code);};
const noLink=async path=>{const s=await lstat(path);if(s.isSymbolicLink())fail('RECOVERY_SYMLINK_DENIED');return s;};
const database=async(path,readOnly)=>{if(!(await noLink(path)).isFile())fail('INVALID_RECOVERY_TARGET');return new RecoverySqlite(path,{readOnly});};
async function status(db,owner,collection){
 const counts=await db.prepare(`SELECT COUNT(*) heads,SUM(CASE WHEN deleted=0 THEN 1 ELSE 0 END) active_heads,SUM(CASE WHEN deleted=0 AND indexed_version!=version THEN 1 ELSE 0 END) semantic_pending FROM memory_facts WHERE owner_id=? AND collection_id=?`).bind(owner,collection).first();
 let lexical_pending;
 try{const r=await db.prepare(`SELECT COUNT(*) n FROM memory_facts f LEFT JOIN memory_lexical_docs d ON d.owner_id=f.owner_id AND d.collection_id=f.collection_id AND d.fact_id=f.id WHERE f.owner_id=? AND f.collection_id=? AND f.deleted=0 AND (d.version IS NULL OR d.version!=f.version OR d.policy!=?)`).bind(owner,collection,LEXICAL_POLICY).first();lexical_pending=r.n;}catch(error){if(!missingLexicalSchema(error))throw error;lexical_pending=counts.active_heads??0;}
 return {...counts,active_heads:counts.active_heads??0,semantic_pending:counts.semantic_pending??0,lexical_pending};
}
/** M12: drain lexical rebuild up to the configured/collection maximum instead of a fixed 201-tick ceiling. */
async function drainLexical(db,owner,collection){
 const before=await status(db,owner,collection);
 const maxTicks=Math.min(MAX_CAPACITY,Math.max(before.lexical_pending??0,1))+1;
 let ticks=0;
 for(let i=0;i<maxTicks;i++){
  const result=await indexLexicalTick(db,{owner_id:owner,collections:[collection]});ticks++;
  if(result.status==='idle')break;
 }
 const after=await status(db,owner,collection);
 return {lexical_ticks:ticks,lexical_complete:(after.lexical_pending??0)===0};
}
const outputMustBeNew=async path=>{
 try{const s=await lstat(path);if(s.isSymbolicLink())fail('RECOVERY_SYMLINK_DENIED');fail('EEXIST');}catch(error){if(error?.code==='ENOENT')return;throw error;}
};
/** Decrypt and validate a verifiable archive in memory before any target write or directory creation. */
const encryptedVerifiableArchive=async(file,principal)=>{
 const container=await readEncryptedContainer(resolve(file));
 validateEncryptedContainer(container);
 let passphrase=await readPassphrase(),archive;
 try{archive=await decryptVerifiableArchive(container,passphrase);}finally{passphrase=null;}
 await validateVerifiableExport(principal,archive);
 return archive;
};
async function restoreVerifiableInto({archive,target,path,principal,owner,collection,extra={}}){
 await mkdir(target,{mode:0o700});const f=await open(path,'wx',0o600);await f.close();
 const db=new RecoverySqlite(path);
 try{
  await installSchema(db);for(const sql of RETENTION_SCHEMA)await db.prepare(sql).run();
  await restoreVerifiableCollection(db,principal,archive);
  const lexical=await drainLexical(db,owner,collection);
  const chain=await verifyCollectionChain(db,owner,collection);
  const result={status:'verifiable_restored',archive_sha256:archive.canonical_sha256,archive_digest_sha256:archive.sha256,...await status(db,owner,collection),...lexical,
   capacity:await getCollectionCapacity(db,owner,collection),chain_status:chain.status,verified_count:chain.verified_count,unsigned_count:chain.unsigned_count,
   authentication_restored:false,semantic_rebuild_required:true,snapshot_only:true,ready_for_clients:false,...extra};
  const receipt=await open(join(target,'restore.json'),'wx',0o600);try{await receipt.writeFile(JSON.stringify(result,null,2)+'\n');await receipt.sync();}finally{await receipt.close();}
  return result;
 }finally{db.close();}
}
async function verifyVerifiableInto({archive,target,path,principal,owner,collection,extra={}}){
 if(!(await noLink(target)).isDirectory())fail('INVALID_RECOVERY_TARGET');
 const db=await database(path,true);
 try{
  const again=await exportCollection(db,principal,{collection});
  if(again.sha256!==archive.canonical_sha256)fail('RECOVERY_CANONICAL_MISMATCH');
  const chain=await verifyCollectionChain(db,owner,collection);
  if(chain.status==='tampered')fail('RECOVERY_ATTESTATION_MISMATCH');
  const capacity=await getCollectionCapacity(db,owner,collection);
  if(capacity!==archive.capacity)fail('RECOVERY_CAPACITY_MISMATCH');
  return {status:'verified',...extra,canonical_matches:true,attestation_status:chain.status,capacity_matches:true,...await status(db,owner,collection),snapshot_only:true,ready_for_clients:false};
 }finally{db.close();}
}
export async function runCli(argv){
 const [action,...args]=argv;if(!Object.hasOwn(allowed,action))fail('RECOVERY_USAGE');const options={};
 for(let i=0;i<args.length;i+=2){const name=args[i]?.slice(2);if(!args[i]?.startsWith('--')||!allowed[action].includes(name)||Object.hasOwn(options,name)||!args[i+1]||args[i+1].startsWith('--'))fail('RECOVERY_USAGE');options[name]=args[i+1];}
 if(allowed[action].some(k=>!options[k]))fail('RECOVERY_USAGE');
 if(action==='pack'){const data=JSON.parse(await readRegular(resolve(options.export)));return {status:'packed',...(await packBundle(data,resolve(options.output))).counts};}
 if(action==='inspect'){const {manifest}=await readBundle(resolve(options.bundle));return {status:'verified',...manifest.counts,authentication_restored:false,configuration_role:'disabled_template',private_archive:true};}
 const principal=recoveryPrincipal(options.owner,options.collection),owner=identifier(options.owner),collection=identifier(options.collection);
 if(action==='backup'){
  const db=await database(resolve(options.database),true);try{const data=await exportCollection(db,principal,{collection});const manifest=await packBundle(data,resolve(options.output));return {status:'packed',...manifest.counts,consistent_snapshot:true};}finally{db.close();}
 }
 if(action==='backup-verifiable'||action==='backup-verifiable-encrypted'){
  const db=await database(resolve(options.database),true);
  try{
   const archive=await exportVerifiableCollection(db,principal,{collection});
   const out=resolve(options.output);
   if(action==='backup-verifiable-encrypted'){
    await outputMustBeNew(out);
    let passphrase=await readNewPassphrase(),container;
    try{container=await encryptVerifiableArchive(archive,passphrase);}finally{passphrase=null;}
    await writeEncryptedContainer(out,container);
    return {status:'verifiable_packed',format:VERIFIABLE_EXPORT_FORMAT,archive_encrypted:true,
     container_sha256:createHash('sha256').update(container).digest('hex'),encrypted_format:ENCRYPTED_RECOVERY_FORMAT,encrypted_version:ENCRYPTED_RECOVERY_VERSION,
     cipher:{alg:AES_GCM_PROFILE.alg,key_length:AES_GCM_PROFILE.key_length,nonce_length:AES_GCM_PROFILE.nonce_length,tag_bits:AES_GCM_PROFILE.tag_bits},
     kdf:{...SCRYPT_PROFILE},canonical_sha256:archive.canonical_sha256,sha256:archive.sha256,
     facts:archive.facts.length,versions:archive.facts.reduce((sum,f)=>sum+f.versions.length,0),purged:archive.purged.length,
     keys:archive.keys.length,receipts:archive.receipts.length,capacity:archive.capacity,consistent_snapshot:true,plaintext_temp:false};
   }
   const serialized=JSON.stringify(archive,null,2)+'\n';
   const file=await open(out,'wx',0o600);
   try{await file.writeFile(serialized);await file.sync();}finally{await file.close();}
   return {status:'verifiable_packed',format:VERIFIABLE_EXPORT_FORMAT,canonical_sha256:archive.canonical_sha256,sha256:archive.sha256,
    facts:archive.facts.length,versions:archive.facts.reduce((sum,f)=>sum+f.versions.length,0),purged:archive.purged.length,
    keys:archive.keys.length,receipts:archive.receipts.length,capacity:archive.capacity,consistent_snapshot:true};
  }finally{db.close();}
 }
 const target=resolve(options.target),path=join(target,'memory.sqlite');
 if(action==='restore'){
  // Trust/identity/digest checks precede even creating a destination directory.
  const {data,manifest}=await readBundle(resolve(options.bundle),{owner,collection});
  // Check transaction size before creating files too.
  const {restorePlan}=await import('./restore.mjs');restorePlan(data);
  await mkdir(target,{mode:0o700});const f=await open(path,'wx',0o600);await f.close();
  const db=new RecoverySqlite(path);
  try{
   await installSchema(db);for(const sql of RETENTION_SCHEMA)await db.prepare(sql).run();
   await restoreCollection(db,principal,data);
   const lexical=await drainLexical(db,owner,collection);
   const result={status:'canonical_restored',archive_sha256:manifest.canonical_sha256,...await status(db,owner,collection),...lexical,authentication_restored:false,semantic_rebuild_required:true,snapshot_only:true,post_snapshot_deletions_checked:false,ready_for_clients:false};
   const receipt=await open(join(target,'restore.json'),'wx',0o600);try{await receipt.writeFile(JSON.stringify(result,null,2)+'\n');await receipt.sync();}finally{await receipt.close();}
   return result;
  }finally{db.close();}
 }
 if(action==='restore-verifiable'){
  const archive=JSON.parse(await readRegular(resolve(options.archive)));
  await validateVerifiableExport(principal,archive);
  return await restoreVerifiableInto({archive,target,path,principal,owner,collection});
 }
 if(action==='restore-verifiable-encrypted'){
  // Authentication and owner/collection/signature validation happen before any target directory or file creation.
  const archive=await encryptedVerifiableArchive(options.archive,principal);
  return await restoreVerifiableInto({archive,target,path,principal,owner,collection,extra:{archive_encrypted:true}});
 }
 if(action==='verify-verifiable-encrypted'){
  const archive=await encryptedVerifiableArchive(options.archive,principal);
  return await verifyVerifiableInto({archive,target,path,principal,owner,collection,extra:{archive_encrypted:true}});
 }
 if(!(await noLink(target)).isDirectory())fail('INVALID_RECOVERY_TARGET');
 if(action==='verify-verifiable'){
  const archive=JSON.parse(await readRegular(resolve(options.archive)));
  await validateVerifiableExport(principal,archive);
  return await verifyVerifiableInto({archive,target,path,principal,owner,collection});
 }
 const db=await database(path,action==='verify');
 try{
  if(action==='rebuild-lexical'){
   const lexical=await drainLexical(db,owner,collection);
   return {status:'lexical_rebuild_checked',...await status(db,owner,collection),...lexical};
  }
  const {data}=await readBundle(resolve(options.bundle),{owner,collection}),again=await exportCollection(db,principal,{collection});
  if(again.sha256!==data.sha256)fail('RECOVERY_CANONICAL_MISMATCH');
  return {status:'verified',canonical_matches:true,snapshot_only:true,ready_for_clients:false,...await status(db,owner,collection)};
 }finally{db.close();}
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)){
 try{console.log(JSON.stringify(await runCli(process.argv.slice(2))));}catch(error){const code=error instanceof MemoryError?error.code:['EEXIST','ENOENT','ELOOP'].includes(error?.code)?error.code:'RECOVERY_FAILED';console.error(JSON.stringify({error:code,...(code==='RECOVERY_PASSPHRASE_POLICY'&&{message:NEW_RECOVERY_PASSPHRASE_POLICY})}));process.exitCode=1;}
}
