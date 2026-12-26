/**
 * Verifiable collection recovery archive: the canonical logical export plus public attestation
 * material (public keys, receipts, receipt/purge attestations) and the configured capacity.
 * It never contains private keys, passphrases, tokens, sessions or proposals. Restoration verifies
 * every signature and chain link before writing and reconstructs receipts/keys/capacity alongside
 * the canonical rows, so verifyCollectionChain holds after restore.
 */
import {MemoryError,authorize,identifier,hash,strict,DEFAULT_CAPACITY,MAX_CAPACITY} from '../ledger.mjs';
import {EXPORT_FORMAT,canonicalExport,validateCollectionExport} from './archive.mjs';
import {RESTORE_MAX_STATEMENTS,RESTORE_BIND_BYTES,RECOVERY_SCHEMA,restorePlan} from './restore.mjs';
import {SCHEMA} from '../schema.mjs';
import {
 GENESIS_HASH,ATTESTATION_ALG,computeChainHash,computePurgeChainHash,receiptEnvelope,purgeEnvelope,
 verifyEnvelope,keyUsableForAttestation,importPublicKey
} from '../attestation.mjs';

export const VERIFIABLE_EXPORT_FORMAT='persistent-memory-verifiable-export';
const fail=code=>{throw new MemoryError(code);};
const strictArchive=(args,allowed,required)=>{try{strict(args,allowed,required);}catch{fail('INVALID_VERIFIABLE_EXPORT');}};
const HEX64=/^[0-9a-f]{64}$/;
const isObj=v=>v!==null&&typeof v==='object'&&!Array.isArray(v);
const int=(v,min=0,max=Number.MAX_SAFE_INTEGER)=>Number.isSafeInteger(v)&&v>=min&&v<=max;
const bytes=text=>new TextEncoder().encode(text).length;
const payloadDigest=(owner,payloadJson)=>hash(JSON.stringify({owner_id:owner,...JSON.parse(payloadJson)}));

export const canonicalVerifiable=data=>JSON.stringify({
 format:data.format,format_version:data.format_version,exported_at_utc:data.exported_at_utc,
 owner_id:data.owner_id,collection:data.collection,canonical_sha256:data.canonical_sha256,
 capacity:data.capacity,keys:data.keys,
 ...(data.key_revocations!==undefined&&{key_revocations:data.key_revocations}),
 ...(data.revocation_thresholds!==undefined&&{revocation_thresholds:data.revocation_thresholds}),
 receipts:data.receipts,
 receipt_attestations:data.receipt_attestations,purge_attestations:data.purge_attestations,
 facts:data.facts,purged:data.purged
});
const logicalFor=(data,exported_at_utc=undefined)=>({
 format:EXPORT_FORMAT,format_version:1,exported_at_utc:exported_at_utc??data.exported_at_utc,
 owner_id:data.owner_id,collection:data.collection,facts:data.facts,purged:data.purged,sha256:data.canonical_sha256
});

async function validateRows(data,owner,collection){
 strictArchive(data,['format','format_version','exported_at_utc','owner_id','collection','canonical_sha256','capacity','keys','key_revocations','revocation_thresholds','receipts','receipt_attestations','purge_attestations','facts','purged','sha256'],
  ['format','format_version','exported_at_utc','owner_id','collection','canonical_sha256','capacity','keys','receipts','receipt_attestations','purge_attestations','facts','purged','sha256']);
 if(data.format!==VERIFIABLE_EXPORT_FORMAT||data.format_version!==1) fail('INVALID_VERIFIABLE_EXPORT');
 if(typeof data.exported_at_utc!=='string'||!Number.isFinite(Date.parse(data.exported_at_utc))||new Date(data.exported_at_utc).toISOString()!==data.exported_at_utc) fail('INVALID_VERIFIABLE_EXPORT');
 if(data.owner_id!==owner||data.collection!==collection||typeof data.canonical_sha256!=='string'||!HEX64.test(data.canonical_sha256)) fail('INVALID_VERIFIABLE_EXPORT');
 if(!int(data.capacity,1,MAX_CAPACITY)) fail('INVALID_VERIFIABLE_EXPORT');
 if(!Array.isArray(data.keys)||!Array.isArray(data.receipts)||!Array.isArray(data.receipt_attestations)||!Array.isArray(data.purge_attestations)) fail('INVALID_VERIFIABLE_EXPORT');
 if(data.sha256!==await hash(canonicalVerifiable(data))) fail('INVALID_VERIFIABLE_EXPORT');
}

export async function validateVerifiableExport(principal,data){
 if(!isObj(data)) fail('INVALID_VERIFIABLE_EXPORT');
 // Validate logical canonical rows/digest first (this also enforces owner/collection authorization).
 if(typeof data.collection!=='string'||typeof data.owner_id!=='string') fail('INVALID_VERIFIABLE_EXPORT');
 const logical=logicalFor(data);
 const logicalSummary=await validateCollectionExport(principal,logical);
 if(data.owner_id!==logicalSummary.owner||data.collection!==logicalSummary.collection) fail('INVALID_VERIFIABLE_EXPORT');
 await validateRows(data,logicalSummary.owner,logicalSummary.collection);
 if(data.capacity<logicalSummary.active) fail('INVALID_VERIFIABLE_EXPORT');
 const owner=logicalSummary.owner,collection=logicalSummary.collection;

 // Public keys only; reject any private or unexpected JWK field.
 const keys=new Map();
 if(data.keys.length>64) fail('INVALID_VERIFIABLE_EXPORT');
 for(const key of data.keys){
  strictArchive(key,['key_id','alg','public_jwk','label','created_at_ms','revoked_at_ms'],['key_id','alg','public_jwk','label','created_at_ms','revoked_at_ms']);
  if(typeof key.key_id!=='string'||!/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(key.key_id)||key.alg!==ATTESTATION_ALG||typeof key.label!=='string'||!key.label.trim()||key.label.length>100
   ||!int(key.created_at_ms)||!(key.revoked_at_ms===null||int(key.revoked_at_ms))) fail('INVALID_VERIFIABLE_EXPORT');
  if(!isObj(key.public_jwk)) fail('INVALID_VERIFIABLE_EXPORT');
  strictArchive(key.public_jwk,['kty','crv','x','y'],['kty','crv','x','y']);
  try{await importPublicKey(key.public_jwk);}catch{fail('INVALID_VERIFIABLE_EXPORT');}
  if(keys.has(key.key_id)) fail('INVALID_VERIFIABLE_EXPORT');
  keys.set(key.key_id,key);
 }
 const keyRevocations=new Map();
 if(data.key_revocations!==undefined){
  if(!Array.isArray(data.key_revocations)||data.key_revocations.length>64) fail('INVALID_VERIFIABLE_EXPORT');
  for(const rev of data.key_revocations){
   strictArchive(rev,['key_id','revoked_at_ms','seq_revocation'],['key_id','revoked_at_ms','seq_revocation']);
   if(typeof rev.key_id!=='string'||!keys.has(rev.key_id)||!int(rev.revoked_at_ms)||![0,1].includes(rev.seq_revocation)) fail('INVALID_VERIFIABLE_EXPORT');
   if(keys.get(rev.key_id).revoked_at_ms!==rev.revoked_at_ms||keyRevocations.has(rev.key_id)) fail('INVALID_VERIFIABLE_EXPORT');
   keyRevocations.set(rev.key_id,rev);
  }
 }
 const revocationThresholds=new Map();
 if(data.revocation_thresholds!==undefined){
  if(!Array.isArray(data.revocation_thresholds)||data.revocation_thresholds.length>256) fail('INVALID_VERIFIABLE_EXPORT');
  for(const threshold of data.revocation_thresholds){
   strictArchive(threshold,['key_id','collection_id','cutoff_seq','cutoff_hash'],['key_id','collection_id','cutoff_seq','cutoff_hash']);
   if(typeof threshold.key_id!=='string'||!keys.has(threshold.key_id)||threshold.collection_id!==collection||!int(threshold.cutoff_seq)
    ||typeof threshold.cutoff_hash!=='string'||!HEX64.test(threshold.cutoff_hash)) fail('INVALID_VERIFIABLE_EXPORT');
   if(keyRevocations.get(threshold.key_id)?.seq_revocation!==1||revocationThresholds.has(threshold.key_id)) fail('INVALID_VERIFIABLE_EXPORT');
   revocationThresholds.set(threshold.key_id,threshold);
  }
 }

 const factsById=new Map(data.facts.map(f=>[f.id,f]));
 const purgedById=new Map(data.purged.map(p=>[p.fact_id,p]));
 const receipts=new Map();
 for(const receipt of data.receipts){
  strictArchive(receipt,['request_id','digest','proposal_id','approval_id','fact_id','operation','version','actor','committed_at_ms'],
   ['request_id','digest','proposal_id','approval_id','fact_id','operation','version','actor','committed_at_ms']);
  for(const value of [receipt.request_id,receipt.proposal_id,receipt.approval_id,receipt.fact_id]){if(typeof value!=='string'||!value)fail('INVALID_VERIFIABLE_EXPORT');try{identifier(value);}catch{fail('INVALID_VERIFIABLE_EXPORT');}}
  if(typeof receipt.digest!=='string'||(receipt.digest!=='purged'&&!HEX64.test(receipt.digest))) fail('INVALID_VERIFIABLE_EXPORT');
  if(!['put','delete'].includes(receipt.operation)||!int(receipt.version,1)||typeof receipt.actor!=='string'||!receipt.actor||receipt.actor.length>200||!int(receipt.committed_at_ms)) fail('INVALID_VERIFIABLE_EXPORT');
  if(receipts.has(receipt.request_id)) fail('INVALID_VERIFIABLE_EXPORT');
  receipts.set(receipt.request_id,receipt);
 }
 const receiptAtts=new Map(),purgeAtts=new Map();
 const parseAtt=(att,kind)=>{
  const fields=kind==='receipt'?['request_id','seq','prev_hash','chain_hash','key_id','alg','signature_b64','signed_at_ms']:['fact_id','last_version','purged_by','purged_at_ms','seq','prev_hash','chain_hash','key_id','alg','signature_b64','signed_at_ms'];
  strictArchive(att,fields,fields);
  const id=kind==='receipt'?att.request_id:att.fact_id;
  if(typeof id!=='string'||!id||!int(att.seq,1)||typeof att.prev_hash!=='string'||!HEX64.test(att.prev_hash)||typeof att.chain_hash!=='string'||!HEX64.test(att.chain_hash)
   ||typeof att.key_id!=='string'||!att.key_id||att.alg!==ATTESTATION_ALG||typeof att.signature_b64!=='string'||!att.signature_b64||!int(att.signed_at_ms)) fail('INVALID_VERIFIABLE_EXPORT');
  if(kind==='purge'&&(!int(att.last_version,1)||typeof att.purged_by!=='string'||!att.purged_by||att.purged_by.length>200||!int(att.purged_at_ms))) fail('INVALID_VERIFIABLE_EXPORT');
 };
 for(const att of data.receipt_attestations){parseAtt(att,'receipt');if(receiptAtts.has(att.request_id))fail('INVALID_VERIFIABLE_EXPORT');receiptAtts.set(att.request_id,att);}
 for(const att of data.purge_attestations){parseAtt(att,'purge');if(purgeAtts.has(att.fact_id))fail('INVALID_VERIFIABLE_EXPORT');purgeAtts.set(att.fact_id,att);}

 // Every attestation must point at a receipt/purge row in this archive.
 for(const att of receiptAtts.values()) if(!receipts.has(att.request_id)) fail('INVALID_VERIFIABLE_EXPORT');
 for(const att of purgeAtts.values()){
  const purge=purgedById.get(att.fact_id);
  if(!purge||purge.last_version!==att.last_version||purge.purged_by!==att.purged_by||purge.purged_at_ms!==att.purged_at_ms) fail('INVALID_VERIFIABLE_EXPORT');
 }

 // Receipts must match archived versions; redacted receipts are only valid for purged facts.
 for(const receipt of receipts.values()){
  const redacted=receipt.digest==='purged';
  if(redacted){
   if(receipt.actor!=='purged'||!purgedById.has(receipt.fact_id)) fail('INVALID_VERIFIABLE_EXPORT');
  }else{
   const fact=factsById.get(receipt.fact_id);const version=fact?.versions?.find(v=>v.version===receipt.version);
   if(!version||version.operation!==receipt.operation||version.actor!==receipt.actor||version.recorded_at_ms!==receipt.committed_at_ms) fail('INVALID_VERIFIABLE_EXPORT');
   let digest=null;try{digest=await payloadDigest(owner,JSON.stringify(version.payload));}catch{fail('INVALID_VERIFIABLE_EXPORT');}
   if(digest!==receipt.digest) fail('INVALID_VERIFIABLE_EXPORT');
  }
 }
 for(const receipt of receipts.values()){
  if(!receiptAtts.has(receipt.request_id)&&purgedById.has(receipt.fact_id)&&(receipt.digest!=='purged'||receipt.actor!=='purged')) fail('INVALID_VERIFIABLE_EXPORT');
 }

 const ring=[...[...receiptAtts.values()].map(a=>({kind:'receipt',att:a})),...[...purgeAtts.values()].map(a=>({kind:'purge',att:a}))].sort((a,b)=>a.att.seq-b.att.seq);
 let expectedSeq=1,prevChain=GENESIS_HASH,verifiedCount=0,purgedCount=0,tipSeq=0,tipHash=GENESIS_HASH,seen=null;
 for(const {kind,att} of ring){
  if(att.seq===seen||att.seq!==expectedSeq) fail('INVALID_VERIFIABLE_EXPORT');
  seen=att.seq;
  const key=keys.get(att.key_id);if(!key||!keyUsableForAttestation(key,keyRevocations.get(att.key_id)??null,revocationThresholds.get(att.key_id)??null,att)) fail('INVALID_VERIFIABLE_EXPORT');
  if(att.prev_hash!==prevChain) fail('INVALID_VERIFIABLE_EXPORT');
  if(kind==='receipt'){
   const receipt=receipts.get(att.request_id);
   const redacted=receipt.digest==='purged';
   if(!redacted&&await computeChainHash({owner_id:owner,collection_id:collection,...receipt},att.prev_hash)!==att.chain_hash) fail('INVALID_VERIFIABLE_EXPORT');
   const envelope=receiptEnvelope({chain_hash:att.chain_hash,prev_hash:att.prev_hash,seq:att.seq,key_id:att.key_id,alg:att.alg,signed_at_ms:att.signed_at_ms},{...receipt,owner_id:owner,collection_id:collection});
   if(!await verifyEnvelope(key.public_jwk,envelope,att.signature_b64)) fail('INVALID_VERIFIABLE_EXPORT');
   if(redacted) purgedCount++;else verifiedCount++;
  }else{
   const purge=purgedById.get(att.fact_id);
   const purgeRow={owner_id:owner,collection_id:collection,fact_id:purge.fact_id,last_version:purge.last_version,purged_by:purge.purged_by,purged_at_ms:purge.purged_at_ms};
   if(await computePurgeChainHash(purgeRow,att.prev_hash)!==att.chain_hash) fail('INVALID_VERIFIABLE_EXPORT');
   const envelope=purgeEnvelope({chain_hash:att.chain_hash,seq:att.seq,key_id:att.key_id,alg:att.alg,signed_at_ms:att.signed_at_ms});
   if(!await verifyEnvelope(key.public_jwk,envelope,att.signature_b64)) fail('INVALID_VERIFIABLE_EXPORT');
  }
  expectedSeq=att.seq+1;prevChain=att.chain_hash;tipSeq=att.seq;tipHash=att.chain_hash;
 }
 const unsigned=receipts.size-receiptAtts.size+data.purged.length-purgeAtts.size;
 return {...logicalSummary,capacity:data.capacity,keys:data.keys.length,receipts:data.receipts.length,verified_count:verifiedCount,unsigned_count:unsigned,purged_count:purgedCount,tip_seq:tipSeq,tip_hash:tipHash};
}

function buildLogicalData({owner,collection,now,factRows,purgedRows}){
 const purgeById=new Map(purgedRows.map(p=>[p.fact_id,p]));
 for(const p of purgedRows){const head=factRows.find(r=>r.id===p.fact_id);if(!head||head.version!==null||head.deleted!==1||head.head_version!==p.last_version)fail('INVALID_EXPORT');}
 const facts=[];
 for(const r of factRows){
  if(r.version===null){if(!purgeById.has(r.id))fail('INVALID_EXPORT');continue;}
  if(facts.at(-1)?.id!==r.id) facts.push({id:r.id,head_version:r.head_version,deleted:r.deleted===1,versions:[]});
  facts.at(-1).versions.push({version:r.version,operation:r.operation,payload:JSON.parse(r.payload_json),actor:r.actor,recorded_at_ms:r.recorded_at_ms});
 }
 return {format:EXPORT_FORMAT,format_version:1,exported_at_utc:new Date(now).toISOString(),owner_id:owner,collection,facts,purged:purgedRows.map(p=>({...p}))};
}

export async function exportVerifiableCollection(db,principal,args,now=Date.now()){
 strict(args,['collection'],['collection']);
 const [owner,collection]=authorize(principal,args.collection,'memory:export');
 const snapshot=await db.batch([
  db.prepare(`SELECT f.id,f.version AS head_version,f.deleted,v.version,v.operation,v.payload_json,v.actor,v.recorded_at_ms
    FROM memory_facts f LEFT JOIN memory_versions v ON v.owner_id=f.owner_id AND v.collection_id=f.collection_id AND v.fact_id=f.id
    WHERE f.owner_id=? AND f.collection_id=? ORDER BY f.id,v.version`).bind(owner,collection),
  db.prepare('SELECT fact_id,last_version,purged_by,purged_at_ms FROM memory_purges WHERE owner_id=? AND collection_id=? ORDER BY fact_id').bind(owner,collection),
  db.prepare('SELECT * FROM memory_receipts WHERE owner_id=? AND collection_id=? ORDER BY committed_at_ms,request_id').bind(owner,collection),
  db.prepare('SELECT * FROM memory_receipt_attestations WHERE owner_id=? AND collection_id=? ORDER BY seq').bind(owner,collection),
  db.prepare('SELECT * FROM memory_purge_attestations WHERE owner_id=? AND collection_id=? ORDER BY seq').bind(owner,collection),
  db.prepare('SELECT key_id,alg,public_key_jwk,label,created_at_ms,revoked_at_ms FROM memory_attestation_keys WHERE owner_id=? ORDER BY created_at_ms,key_id').bind(owner),
  db.prepare('SELECT capacity FROM memory_collection_settings WHERE owner_id=? AND collection_id=?').bind(owner,collection),
 ]);
 const [factRows,purgedRows,receiptRows,receiptAttRows,purgeAttRows,keyRows,settingRows]=snapshot.map(r=>r?.results??[]);
 const logical=buildLogicalData({owner,collection,now,factRows:factRows??[],purgedRows:purgedRows??[]});
 const sha256=await hash(canonicalExport(logical));
 const noAuthTable=error=>{if(/no such table/i.test(String(error?.message??error)))return {results:[]};throw error;};
 const keyRevRows=(await db.prepare('SELECT key_id,revoked_at_ms,seq_revocation FROM memory_attestation_key_revocations WHERE owner_id=? ORDER BY key_id').bind(owner).all().catch(noAuthTable)).results??[];
 const thresholdRows=(await db.prepare('SELECT key_id,collection_id,cutoff_seq,cutoff_hash FROM memory_attestation_revocation_thresholds WHERE owner_id=? AND collection_id=? ORDER BY key_id').bind(owner,collection).all().catch(noAuthTable)).results??[];
 const data={
  format:VERIFIABLE_EXPORT_FORMAT,format_version:1,exported_at_utc:logical.exported_at_utc,owner_id:owner,collection,
  canonical_sha256:sha256,
  capacity:int(settingRows?.[0]?.capacity,1,MAX_CAPACITY)?settingRows[0].capacity:DEFAULT_CAPACITY,
  keys:(keyRows??[]).map(k=>({key_id:k.key_id,alg:k.alg,public_jwk:JSON.parse(k.public_key_jwk),label:k.label,created_at_ms:k.created_at_ms,revoked_at_ms:k.revoked_at_ms})),
  ...((keyRevRows.length||thresholdRows.length)&&{
   key_revocations:keyRevRows.map(r=>({key_id:r.key_id,revoked_at_ms:r.revoked_at_ms,seq_revocation:r.seq_revocation})),
   revocation_thresholds:thresholdRows.map(t=>({key_id:t.key_id,collection_id:t.collection_id,cutoff_seq:t.cutoff_seq,cutoff_hash:t.cutoff_hash}))
  }),
  receipts:(receiptRows??[]).map(r=>({request_id:r.request_id,digest:r.digest,proposal_id:r.proposal_id,approval_id:r.approval_id,fact_id:r.fact_id,operation:r.operation,version:r.version,actor:r.actor,committed_at_ms:r.committed_at_ms})),
  receipt_attestations:(receiptAttRows??[]).map(a=>({request_id:a.request_id,seq:a.seq,prev_hash:a.prev_hash,chain_hash:a.chain_hash,key_id:a.key_id,alg:a.alg,signature_b64:a.signature_b64,signed_at_ms:a.signed_at_ms})),
  purge_attestations:(purgeAttRows??[]).map(a=>({fact_id:a.fact_id,last_version:a.last_version,purged_by:a.purged_by,purged_at_ms:a.purged_at_ms,seq:a.seq,prev_hash:a.prev_hash,chain_hash:a.chain_hash,key_id:a.key_id,alg:a.alg,signature_b64:a.signature_b64,signed_at_ms:a.signed_at_ms})),
  facts:logical.facts,purged:logical.purged
 };
 data.sha256=await hash(canonicalVerifiable(data));
 // Validate before returning so a corrupted snapshot never becomes an export.
 await validateVerifiableExport({owner_id:owner,subject:principal.subject,collections:[collection],scopes:['memory:restore']},data);
 return data;
}

const jsonGroups=rows=>{
 const out=[];let group=[],size=2;
 for(const row of rows){
  const encoded=JSON.stringify(row),len=bytes(encoded)+1;
  if(len+2>RESTORE_BIND_BYTES)fail('RESTORE_TOO_LARGE');
  if(group.length&&size+len>RESTORE_BIND_BYTES){out.push(JSON.stringify(group));group=[];size=2;}
  group.push(row);size+=len;
 }
 if(group.length)out.push(JSON.stringify(group));
 return out;
};

function restoreStatements(data,summary,owner,collection){
 const logical=logicalFor(data);
 const canonical=restorePlan(logical);
 const plan=canonical.map(p=>({...p,kind:'canonical'}));
 const settings=[{capacity:data.capacity,updated_at_ms:Date.now()}];
 const keys=data.keys.map(k=>({...k,public_key_jwk:JSON.stringify(k.public_jwk)}));
 const receipts=data.receipts.map(r=>({...r,owner_id:owner,collection_id:collection}));
 const receiptAtts=data.receipt_attestations.map(a=>({...a,owner_id:owner,collection_id:collection}));
 const purgeAtts=data.purge_attestations.map(a=>({...a,owner_id:owner,collection_id:collection}));
 const keyRevocations=(data.key_revocations??[]).map(r=>({...r,owner_id:owner}));
 const thresholds=(data.revocation_thresholds??[]).map(t=>({...t,owner_id:owner}));
 const groups=(rows,sql)=>{const out=[];for(const payload of jsonGroups(rows))out.push({sql,payload});return out;};
 const guardSql=SCHEMA.find(sql=>/CREATE TRIGGER IF NOT EXISTS memory_commit_guard\b/.test(sql));
 const appliedSql=SCHEMA.find(sql=>/CREATE TRIGGER IF NOT EXISTS memory_commit_applied\b/.test(sql));
 if(!guardSql||!appliedSql) fail('RECOVERY_SCHEMA_MISSING');
 const extra=[
  ...groups(settings,`INSERT INTO memory_collection_settings(owner_id,collection_id,capacity,updated_at_ms) SELECT ?1,?2,json_extract(value,'$.capacity'),json_extract(value,'$.updated_at_ms') FROM json_each(?3) WHERE true ON CONFLICT(owner_id,collection_id) DO UPDATE SET capacity=excluded.capacity,updated_at_ms=excluded.updated_at_ms`),
  ...groups(keys,`INSERT INTO memory_attestation_keys(owner_id,key_id,alg,public_key_jwk,label,created_at_ms,revoked_at_ms) SELECT ?1,json_extract(value,'$.key_id'),json_extract(value,'$.alg'),json_extract(value,'$.public_key_jwk'),json_extract(value,'$.label'),json_extract(value,'$.created_at_ms'),json_extract(value,'$.revoked_at_ms') FROM json_each(?3)`),
  ...groups(keyRevocations,`INSERT INTO memory_attestation_key_revocations(owner_id,key_id,revoked_at_ms,seq_revocation) SELECT ?1,json_extract(value,'$.key_id'),json_extract(value,'$.revoked_at_ms'),json_extract(value,'$.seq_revocation') FROM json_each(?3)`),
  ...groups(thresholds,`INSERT INTO memory_attestation_revocation_thresholds(owner_id,key_id,collection_id,cutoff_seq,cutoff_hash) SELECT ?1,json_extract(value,'$.key_id'),json_extract(value,'$.collection_id'),json_extract(value,'$.cutoff_seq'),json_extract(value,'$.cutoff_hash') FROM json_each(?3)`),
  {sql:'DROP TRIGGER IF EXISTS memory_commit_guard'},
  {sql:'DROP TRIGGER IF EXISTS memory_commit_applied'},
  ...groups(receipts,`INSERT INTO memory_receipts(owner_id,collection_id,request_id,digest,proposal_id,approval_id,fact_id,operation,version,actor,committed_at_ms) SELECT ?1,?2,json_extract(value,'$.request_id'),json_extract(value,'$.digest'),json_extract(value,'$.proposal_id'),json_extract(value,'$.approval_id'),json_extract(value,'$.fact_id'),json_extract(value,'$.operation'),json_extract(value,'$.version'),json_extract(value,'$.actor'),json_extract(value,'$.committed_at_ms') FROM json_each(?3)`),
  ...groups(receiptAtts,`INSERT INTO memory_receipt_attestations(owner_id,collection_id,request_id,seq,prev_hash,chain_hash,key_id,alg,signature_b64,signed_at_ms) SELECT ?1,?2,json_extract(value,'$.request_id'),json_extract(value,'$.seq'),json_extract(value,'$.prev_hash'),json_extract(value,'$.chain_hash'),json_extract(value,'$.key_id'),json_extract(value,'$.alg'),json_extract(value,'$.signature_b64'),json_extract(value,'$.signed_at_ms') FROM json_each(?3)`),
  ...groups(purgeAtts,`INSERT INTO memory_purge_attestations(owner_id,collection_id,fact_id,last_version,purged_by,purged_at_ms,seq,prev_hash,chain_hash,key_id,alg,signature_b64,signed_at_ms) SELECT ?1,?2,json_extract(value,'$.fact_id'),json_extract(value,'$.last_version'),json_extract(value,'$.purged_by'),json_extract(value,'$.purged_at_ms'),json_extract(value,'$.seq'),json_extract(value,'$.prev_hash'),json_extract(value,'$.chain_hash'),json_extract(value,'$.key_id'),json_extract(value,'$.alg'),json_extract(value,'$.signature_b64'),json_extract(value,'$.signed_at_ms') FROM json_each(?3)`),
  {sql:guardSql},{sql:appliedSql},
 ];
 const jobs={sql:`INSERT INTO memory_index_jobs(owner_id,collection_id,fact_id,version,operation)
   SELECT f.owner_id,f.collection_id,f.id,f.version,CASE WHEN p.fact_id IS NOT NULL THEN 'purge' WHEN f.deleted=1 THEN 'delete' ELSE 'put' END
   FROM memory_facts f LEFT JOIN memory_purges p ON p.owner_id=f.owner_id AND p.collection_id=f.collection_id AND p.fact_id=f.id
   WHERE f.owner_id=?1 AND f.collection_id=?2`};
 const jobsDelete={sql:'DELETE FROM memory_index_jobs WHERE owner_id=?1 AND collection_id=?2'};
 const all=[{sql:'INSERT INTO memory_restore_guard(owner_id,collection_id,archive_sha256,restored_at_ms) VALUES(?,?,?,?)',special:'guard'},...plan,...extra,jobsDelete,jobs];
 if(all.length>RESTORE_MAX_STATEMENTS) fail('RESTORE_TOO_LARGE');
 return {all,summary};
}

const occupiedTables=['memory_facts','memory_versions','memory_proposals','memory_approvals','memory_receipts','memory_index_jobs','memory_purges','memory_receipt_attestations','memory_purge_attestations','memory_attestation_revocation_thresholds','memory_collection_settings'];

export async function restoreVerifiableCollection(db,principal,data,now=Date.now()){
 const summary=await validateVerifiableExport(principal,data);
 const {owner,collection}=summary;
 for(const sql of RECOVERY_SCHEMA)await db.prepare(sql).run();
 const occupied=await db.prepare(`SELECT ${occupiedTables.map(t=>`(SELECT COUNT(*) FROM ${t} WHERE owner_id=?1 AND collection_id=?2)`).join('+')} AS n`).bind(owner,collection).first();
 if(occupied?.n) fail('COLLECTION_NOT_EMPTY');
 const keysExisting=await db.prepare('SELECT COUNT(*) AS n FROM memory_attestation_keys WHERE owner_id=?').bind(owner).first();
 if(keysExisting?.n) fail('COLLECTION_NOT_EMPTY');
 const {all}=restoreStatements(data,summary,owner,collection);
 const statements=all.map(entry=>{
  if(entry.special==='guard')return db.prepare(entry.sql).bind(owner,collection,data.canonical_sha256,now);
  if(entry.payload!==undefined)return db.prepare(entry.sql).bind(owner,collection,entry.payload);
  if(entry.sql.includes('?1')||entry.sql.includes('?'))return db.prepare(entry.sql).bind(owner,collection);
  return db.prepare(entry.sql);
 });
 try{await db.batch(statements);}catch(error){
  if(String(error.message).includes('COLLECTION_NOT_EMPTY'))fail('COLLECTION_NOT_EMPTY');
  if(String(error.message).includes('UNIQUE constraint failed: memory_restore_guard'))fail('RESTORE_ALREADY_APPLIED');
  throw error;
 }
 return {status:'verifiable_restored',collection,facts:summary.facts,versions:summary.versions,purged:summary.purged,capacity:data.capacity,
  verified_count:summary.verified_count,unsigned_count:summary.unsigned_count,purged_count:summary.purged_count,tip_seq:summary.tip_seq,tip_hash:summary.tip_hash};
}
