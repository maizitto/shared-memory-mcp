/**
 * N5: explicit offline migration for legacy receipt attestations.
 * Distinguishes legacy hash-only (signature over chain_hash) and legacy compact v2 receipt
 * envelopes using a trusted external public key + independently supplied fingerprint, verifies
 * archive integrity, then (with explicit owner approval) replays canonical history into a new
 * collection with fresh approvals and current v2 signatures. The original archive is never
 * modified; weak legacy signatures are never promoted or accepted as current v2 fallback.
 */
import {MemoryError,authorize,identifier,hash,strict,proposeFact,approveProposal,commitProposal} from '../ledger.mjs';
import {EXPORT_FORMAT,validateCollectionExport} from './archive.mjs';
import {VERIFIABLE_EXPORT_FORMAT,canonicalVerifiable} from './verifiable.mjs';
import {
 ATTESTATION_ALG,GENESIS_HASH,computeChainHash,computePurgeChainHash,receiptEnvelope,purgeEnvelope,
 verifyEnvelope,verifyChainHashSignature,importPublicKey,keyUsableForAttestation,publicKeyFingerprint,publicKeyId,
 attachReceiptAttestation,verifyCollectionChain
} from '../attestation.mjs';

export const LEGACY_MIGRATION_FORMAT='shared-memory-legacy-migration-v1';
export const LEGACY_MIGRATION_REVIEW_FORMAT='shared-memory-legacy-migration-review-v1';
export const LEGACY_REVOCATION_MANIFEST_FORMAT='shared-memory-legacy-revocation-snapshot-v1';
export const LEGACY_PROVENANCE=Object.freeze({HASH_ONLY:'legacy_hash_only',COMPACT_V2:'legacy_v2_compact',CURRENT_V2:'current_v2',UNSIGNED:'unsigned'});
const fail=code=>{throw new MemoryError(code);};
const HEX64=/^[0-9a-f]{64}$/;
const isObj=v=>v!==null&&typeof v==='object'&&!Array.isArray(v);
const int=(v,min=0,max=Number.MAX_SAFE_INTEGER)=>Number.isSafeInteger(v)&&v>=min&&v<=max;
const strictArchive=(args,allowed,required)=>{try{strict(args,allowed,required);}catch{fail('INVALID_LEGACY_ARCHIVE');}};
const payloadDigest=(owner,payloadJson)=>hash(JSON.stringify({owner_id:owner,...JSON.parse(payloadJson)}));
const logicalFor=data=>({format:EXPORT_FORMAT,format_version:1,exported_at_utc:data.exported_at_utc,owner_id:data.owner_id,collection:data.collection,facts:data.facts,purged:data.purged,sha256:data.canonical_sha256});

/** Signed by an independent authority after verifying the complete revocation snapshot. */
export function canonicalLegacyRevocationManifest(manifest){
 const fields=['format','format_version','owner_id','collection','archive_sha256','scope','signer_key_id','signer_fingerprint','signature'];
 if(!isObj(manifest)||Object.keys(manifest).length!==fields.length||fields.some(k=>!Object.hasOwn(manifest,k))
  ||manifest.format!==LEGACY_REVOCATION_MANIFEST_FORMAT||manifest.format_version!==1||manifest.scope!=='complete_revocation_snapshot'
  ||typeof manifest.owner_id!=='string'||typeof manifest.collection!=='string'
  ||!HEX64.test(manifest.archive_sha256)||!HEX64.test(manifest.signer_fingerprint)
  ||typeof manifest.signer_key_id!=='string'||typeof manifest.signature!=='string'||!/^[A-Za-z0-9_-]{1,128}$/.test(manifest.signature)) fail('INVALID_REVOCATION_MANIFEST');
 return JSON.stringify({domain:LEGACY_REVOCATION_MANIFEST_FORMAT,format:manifest.format,format_version:manifest.format_version,
  owner_id:manifest.owner_id,collection:manifest.collection,archive_sha256:manifest.archive_sha256,scope:manifest.scope,
  signer_key_id:manifest.signer_key_id,signer_fingerprint:manifest.signer_fingerprint});
}

async function revocationEvidence(data,{revocationManifest,revocationTrustedKey,revocationFingerprint}){
 const supplied=[revocationManifest,revocationTrustedKey,revocationFingerprint].map(v=>v!==undefined);
 if(!supplied.some(Boolean)) return {status:'legacy_unverified',authenticated:false};
 if(!supplied.every(Boolean)) fail('INVALID_REVOCATION_MANIFEST');
 const input=canonicalLegacyRevocationManifest(revocationManifest);
 const authority=await trustedLegacyKey(revocationTrustedKey,revocationFingerprint);
 if(authority.revoked_at_ms!==null) fail('REVOCATION_AUTHORITY_REVOKED');
 if(revocationManifest.owner_id!==data.owner_id||revocationManifest.collection!==data.collection||revocationManifest.archive_sha256!==data.sha256
  ||revocationManifest.signer_key_id!==authority.key_id||revocationManifest.signer_fingerprint!==authority.fingerprint) fail('REVOCATION_MANIFEST_MISMATCH');
 if(!await verifyChainHashSignature(authority.public_jwk,await hash(input),revocationManifest.signature)) fail('REVOCATION_MANIFEST_SIGNATURE_INVALID');
 return {status:'authenticated_snapshot',authenticated:true,signer_key_id:authority.key_id,signer_fingerprint:authority.fingerprint,manifest_digest:await hash(JSON.stringify(revocationManifest))};
}

function compactReceiptEnvelope(att){
 return JSON.stringify({v:2,kind:'receipt',chain_hash:att.chain_hash,seq:att.seq,key_id:att.key_id,alg:att.alg,signed_at_ms:att.signed_at_ms});
}

/** Validate an external trusted key record and compare its full fingerprint with the independent value. */
export async function trustedLegacyKey(trustedKey,expectedFingerprint){
 if(!isObj(trustedKey)) fail('INVALID_TRUSTED_KEY');
 const publicJwk=trustedKey.public_jwk??trustedKey;
 if(!isObj(publicJwk)||publicJwk.d!==undefined) fail('INVALID_TRUSTED_KEY');
 strictArchive(publicJwk,['kty','crv','x','y'],['kty','crv','x','y']);
 try{await importPublicKey(publicJwk);}catch{fail('INVALID_TRUSTED_KEY');}
 if(typeof expectedFingerprint!=='string'||!HEX64.test(expectedFingerprint)) fail('INVALID_TRUSTED_KEY_FINGERPRINT');
 const fingerprint=await publicKeyFingerprint(publicJwk);
 if(fingerprint!==expectedFingerprint) fail('TRUSTED_KEY_FINGERPRINT_MISMATCH');
 const keyId=await publicKeyId(publicJwk);
 if(trustedKey.key_id!==undefined&&trustedKey.key_id!==keyId) fail('INVALID_TRUSTED_KEY');
 if(trustedKey.revoked_at_ms!==undefined&&trustedKey.revoked_at_ms!==null&&!int(trustedKey.revoked_at_ms)) fail('INVALID_TRUSTED_KEY');
 return {key_id:keyId,public_jwk:{kty:publicJwk.kty,crv:publicJwk.crv,x:publicJwk.x,y:publicJwk.y},fingerprint,revoked_at_ms:trustedKey.revoked_at_ms??null};
}

async function classifyReceiptSignature(trusted,att,receipt,revocation=null,threshold=null){
 if(att.key_id!==trusted.key_id) fail('LEGACY_KEY_UNKNOWN');
 if(!keyUsableForAttestation(trusted,revocation,threshold,att)) fail('LEGACY_KEY_REVOKED');
 const fullEnvelope=receiptEnvelope(att,receipt);
 if(await verifyEnvelope(trusted.public_jwk,fullEnvelope,att.signature_b64)) return LEGACY_PROVENANCE.CURRENT_V2;
 const compactDigest=await hash(compactReceiptEnvelope(att));
 if(await verifyChainHashSignature(trusted.public_jwk,compactDigest,att.signature_b64)) return LEGACY_PROVENANCE.COMPACT_V2;
 if(await verifyChainHashSignature(trusted.public_jwk,att.chain_hash,att.signature_b64)) return LEGACY_PROVENANCE.HASH_ONLY;
 fail('LEGACY_SIGNATURE_INVALID');
}

/**
 * Pure verification of a legacy verifiable-export archive before any target write.
 * Returns distinct provenance per receipt and lists unsigned/uncovered records without promoting them.
 */
export async function verifyLegacyArchiveProvenance(principal,data,options={}){
 data=structuredClone(data); options=structuredClone(options);
 const {trustedKey,expectedFingerprint,revocationManifest,revocationTrustedKey,revocationFingerprint}=options;
 if(!isObj(data)) fail('INVALID_LEGACY_ARCHIVE');
 if(typeof data.collection!=='string'||typeof data.owner_id!=='string') fail('INVALID_LEGACY_ARCHIVE');
 const logical=logicalFor(data);
 const logicalSummary=await validateCollectionExport(principal,logical);
 if(data.owner_id!==logicalSummary.owner||data.collection!==logicalSummary.collection) fail('INVALID_LEGACY_ARCHIVE');
 strictArchive(data,['format','format_version','exported_at_utc','owner_id','collection','canonical_sha256','capacity','keys','key_revocations','revocation_thresholds','receipts','receipt_attestations','purge_attestations','facts','purged','sha256'],
  ['format','format_version','exported_at_utc','owner_id','collection','canonical_sha256','capacity','keys','receipts','receipt_attestations','purge_attestations','facts','purged','sha256']);
 if(data.format!==VERIFIABLE_EXPORT_FORMAT||data.format_version!==1) fail('INVALID_LEGACY_ARCHIVE');
 if(typeof data.exported_at_utc!=='string'||!Number.isFinite(Date.parse(data.exported_at_utc))||new Date(data.exported_at_utc).toISOString()!==data.exported_at_utc) fail('INVALID_LEGACY_ARCHIVE');
 if(typeof data.canonical_sha256!=='string'||!HEX64.test(data.canonical_sha256)||!int(data.capacity,1,10000)) fail('INVALID_LEGACY_ARCHIVE');
 if(!Array.isArray(data.keys)||!Array.isArray(data.receipts)||!Array.isArray(data.receipt_attestations)||!Array.isArray(data.purge_attestations)) fail('INVALID_LEGACY_ARCHIVE');
 if(data.sha256!==await hash(canonicalVerifiable(data))) fail('INVALID_LEGACY_ARCHIVE');
 if(data.capacity<logicalSummary.active) fail('INVALID_LEGACY_ARCHIVE');
 const trusted=await trustedLegacyKey(trustedKey,expectedFingerprint);
 const evidence=await revocationEvidence(data,{revocationManifest,revocationTrustedKey,revocationFingerprint});

 // Archive keys may exist only as public metadata and must agree with the external trusted key.
 const archiveKeys=new Map();
 for(const key of data.keys){
  strictArchive(key,['key_id','alg','public_jwk','label','created_at_ms','revoked_at_ms'],['key_id','alg','public_jwk','label','created_at_ms','revoked_at_ms']);
  if(!isObj(key.public_jwk)) fail('INVALID_LEGACY_ARCHIVE');
  strictArchive(key.public_jwk,['kty','crv','x','y'],['kty','crv','x','y']);
  if(key.alg!==ATTESTATION_ALG) fail('INVALID_LEGACY_ARCHIVE');
  if(archiveKeys.has(key.key_id)) fail('INVALID_LEGACY_ARCHIVE');
  archiveKeys.set(key.key_id,key);
 }
 const hasAttestations=data.receipt_attestations.length>0||data.purge_attestations.length>0;
 let archiveRevocation=null,archiveThreshold=null;
 if(hasAttestations){
  const archiveTrustedKey=archiveKeys.get(trusted.key_id);
  if(!archiveTrustedKey) fail('TRUSTED_KEY_NOT_IN_ARCHIVE');
  const archivedFp=await publicKeyFingerprint(archiveTrustedKey.public_jwk);
  if(archivedFp!==trusted.fingerprint) fail('TRUSTED_KEY_MISMATCH');
 }
 const revocations=new Map();
   if(data.key_revocations!==undefined){
    if(!Array.isArray(data.key_revocations)) fail('INVALID_LEGACY_ARCHIVE');
    for(const rev of data.key_revocations){
    strictArchive(rev,['key_id','revoked_at_ms','seq_revocation'],['key_id','revoked_at_ms','seq_revocation']);
     if(typeof rev.key_id!=='string'||!archiveKeys.has(rev.key_id)||!int(rev.revoked_at_ms)||![0,1].includes(rev.seq_revocation)) fail('INVALID_LEGACY_ARCHIVE');
     if(revocations.has(rev.key_id)||archiveKeys.get(rev.key_id).revoked_at_ms!==rev.revoked_at_ms) fail('INVALID_LEGACY_ARCHIVE');
     revocations.set(rev.key_id,rev);
    if(rev.key_id===trusted.key_id) archiveRevocation=rev;
   }
  }
  if(data.revocation_thresholds!==undefined){
   if(!Array.isArray(data.revocation_thresholds)) fail('INVALID_LEGACY_ARCHIVE');
    const seenThresholds=new Set();
    for(const threshold of data.revocation_thresholds){
    strictArchive(threshold,['key_id','collection_id','cutoff_seq','cutoff_hash'],['key_id','collection_id','cutoff_seq','cutoff_hash']);
    if(typeof threshold.key_id!=='string'||!archiveKeys.has(threshold.key_id)||threshold.collection_id!==logicalSummary.collection
      ||!int(threshold.cutoff_seq)||typeof threshold.cutoff_hash!=='string'||!HEX64.test(threshold.cutoff_hash)) fail('INVALID_LEGACY_ARCHIVE');
     if(seenThresholds.has(threshold.key_id)) fail('INVALID_LEGACY_ARCHIVE');
     seenThresholds.add(threshold.key_id);
     if(revocations.get(threshold.key_id)?.seq_revocation!==1) fail('INVALID_LEGACY_ARCHIVE');
     if(threshold.key_id===trusted.key_id) archiveThreshold=threshold;
   }
  }

 const owner=logicalSummary.owner,collection=logicalSummary.collection;
 const factsById=new Map(data.facts.map(f=>[f.id,f]));
 const purgedById=new Map(data.purged.map(p=>[p.fact_id,p]));
 const receipts=new Map(),receiptsByFV=new Map();
 for(const receipt of data.receipts){
  strictArchive(receipt,['request_id','digest','proposal_id','approval_id','fact_id','operation','version','actor','committed_at_ms'],
   ['request_id','digest','proposal_id','approval_id','fact_id','operation','version','actor','committed_at_ms']);
  for(const v of [receipt.request_id,receipt.proposal_id,receipt.approval_id,receipt.fact_id]){if(typeof v!=='string'||!v)fail('INVALID_LEGACY_ARCHIVE');try{identifier(v);}catch{fail('INVALID_LEGACY_ARCHIVE');}}
  if(typeof receipt.digest!=='string'||(receipt.digest!=='purged'&&!HEX64.test(receipt.digest))) fail('INVALID_LEGACY_ARCHIVE');
  if(!['put','delete'].includes(receipt.operation)||!int(receipt.version,1)||typeof receipt.actor!=='string'||!receipt.actor||receipt.actor.length>200||!int(receipt.committed_at_ms)) fail('INVALID_LEGACY_ARCHIVE');
  if(receipts.has(receipt.request_id)) fail('INVALID_LEGACY_ARCHIVE');
  receipts.set(receipt.request_id,receipt);
  const fv=`${receipt.fact_id}\u0000${receipt.version}`;
  if(receiptsByFV.has(fv)&&receiptsByFV.get(fv)!==receipt.request_id) fail('INVALID_LEGACY_ARCHIVE');
  receiptsByFV.set(fv,receipt.request_id);
 }
 const receiptAtts=new Map(),purgeAtts=new Map();
 const parseAtt=(att,kind)=>{
  const fields=kind==='receipt'?['request_id','seq','prev_hash','chain_hash','key_id','alg','signature_b64','signed_at_ms']:['fact_id','last_version','purged_by','purged_at_ms','seq','prev_hash','chain_hash','key_id','alg','signature_b64','signed_at_ms'];
  strictArchive(att,fields,fields);
  const id=kind==='receipt'?att.request_id:att.fact_id;
  if(typeof id!=='string'||!id||!int(att.seq,1)||typeof att.prev_hash!=='string'||!HEX64.test(att.prev_hash)||typeof att.chain_hash!=='string'||!HEX64.test(att.chain_hash)
   ||typeof att.key_id!=='string'||!att.key_id||att.alg!==ATTESTATION_ALG||typeof att.signature_b64!=='string'||!att.signature_b64||!int(att.signed_at_ms)) fail('INVALID_LEGACY_ARCHIVE');
  if(kind==='purge'&&(!int(att.last_version,1)||typeof att.purged_by!=='string'||!att.purged_by||att.purged_by.length>200||!int(att.purged_at_ms))) fail('INVALID_LEGACY_ARCHIVE');
 };
 for(const att of data.receipt_attestations){parseAtt(att,'receipt');if(receiptAtts.has(att.request_id))fail('INVALID_LEGACY_ARCHIVE');receiptAtts.set(att.request_id,att);}
 for(const att of data.purge_attestations){parseAtt(att,'purge');if(purgeAtts.has(att.fact_id))fail('INVALID_LEGACY_ARCHIVE');purgeAtts.set(att.fact_id,att);}
 for(const att of receiptAtts.values()) if(!receipts.has(att.request_id)) fail('INVALID_LEGACY_ARCHIVE');
 for(const att of purgeAtts.values()){
  const purge=purgedById.get(att.fact_id);
  if(!purge||purge.last_version!==att.last_version||purge.purged_by!==att.purged_by||purge.purged_at_ms!==att.purged_at_ms) fail('INVALID_LEGACY_ARCHIVE');
 }
 // Receipts must match archived versions; redacted receipts are valid only for purged facts.
 for(const receipt of receipts.values()){
  const redacted=receipt.digest==='purged';
  if(redacted){ if(receipt.actor!=='purged'||!purgedById.has(receipt.fact_id)) fail('INVALID_LEGACY_ARCHIVE'); }
  else{
   const fact=factsById.get(receipt.fact_id),version=fact?.versions?.find(v=>v.version===receipt.version);
   if(!version||version.operation!==receipt.operation||version.actor!==receipt.actor||version.recorded_at_ms!==receipt.committed_at_ms) fail('INVALID_LEGACY_ARCHIVE');
   let digest=null;try{digest=await payloadDigest(owner,JSON.stringify(version.payload));}catch{fail('INVALID_LEGACY_ARCHIVE');}
   if(digest!==receipt.digest) fail('INVALID_LEGACY_ARCHIVE');
  }
 }
 for(const receipt of receipts.values()){
  if(!receiptAtts.has(receipt.request_id)&&purgedById.has(receipt.fact_id)&&(receipt.digest!=='purged'||receipt.actor!=='purged')) fail('INVALID_LEGACY_ARCHIVE');
 }

 const ring=[...[...receiptAtts.values()].map(a=>({kind:'receipt',att:a})),...[...purgeAtts.values()].map(a=>({kind:'purge',att:a}))].sort((a,b)=>a.att.seq-b.att.seq);
 let expectedSeq=1,prevChain=GENESIS_HASH,seen=null;
 const provenance=[];
 for(const {kind,att} of ring){
  if(att.seq===seen||att.seq!==expectedSeq) fail('INVALID_LEGACY_ARCHIVE');
  seen=att.seq;
  if(att.key_id!==trusted.key_id) fail('LEGACY_KEY_UNKNOWN');
   if(!keyUsableForAttestation(trusted,null,null,att)||!keyUsableForAttestation(archiveKeys.get(trusted.key_id),archiveRevocation,archiveThreshold,att)) fail('LEGACY_KEY_REVOKED');
  if(att.prev_hash!==prevChain) fail('INVALID_LEGACY_ARCHIVE');
  if(kind==='receipt'){
   const receipt=receipts.get(att.request_id),redacted=receipt.digest==='purged';
   const full={...receipt,owner_id:owner,collection_id:collection};
   if(!redacted&&await computeChainHash(full,att.prev_hash)!==att.chain_hash) fail('INVALID_LEGACY_ARCHIVE');
   const fullAtt={chain_hash:att.chain_hash,prev_hash:att.prev_hash,seq:att.seq,key_id:att.key_id,alg:att.alg,signed_at_ms:att.signed_at_ms,signature_b64:att.signature_b64};
   const provenanceType=await classifyReceiptSignature(trusted,fullAtt,full,archiveRevocation,archiveThreshold);
    provenance.push({kind:'receipt',request_id:att.request_id,fact_id:receipt.fact_id,version:receipt.version,seq:att.seq,provenance:provenanceType,signature_verified:true,verified:evidence.authenticated,key_id:att.key_id,fingerprint:trusted.fingerprint});
  }else{
   const purge=purgedById.get(att.fact_id);
   const purgeRow={owner_id:owner,collection_id:collection,fact_id:purge.fact_id,last_version:purge.last_version,purged_by:purge.purged_by,purged_at_ms:purge.purged_at_ms};
   if(await computePurgeChainHash(purgeRow,att.prev_hash)!==att.chain_hash) fail('INVALID_LEGACY_ARCHIVE');
   if(!await verifyEnvelope(trusted.public_jwk,purgeEnvelope({chain_hash:att.chain_hash,seq:att.seq,key_id:att.key_id,alg:att.alg,signed_at_ms:att.signed_at_ms}),att.signature_b64)) fail('LEGACY_SIGNATURE_INVALID');
    provenance.push({kind:'purge',fact_id:att.fact_id,seq:att.seq,provenance:LEGACY_PROVENANCE.CURRENT_V2,signature_verified:true,verified:evidence.authenticated,key_id:att.key_id,fingerprint:trusted.fingerprint});
  }
  expectedSeq=att.seq+1;prevChain=att.chain_hash;
 }
 const chainBySeq=new Map(ring.map(({att})=>[att.seq,att.chain_hash]));
 for(const threshold of data.revocation_thresholds??[]){
  const cutoffHash=threshold.cutoff_seq===0?GENESIS_HASH:chainBySeq.get(threshold.cutoff_seq);
  if(cutoffHash!==threshold.cutoff_hash) fail('INVALID_LEGACY_ARCHIVE');
 }
 // Unsigned and uncovered records are explicitly not verified/promoted.
 const unsignedReceipts=[...receipts.values()].filter(r=>!receiptAtts.has(r.request_id)).map(r=>({request_id:r.request_id,fact_id:r.fact_id,version:r.version,provenance:LEGACY_PROVENANCE.UNSIGNED,verified:false}));
 const unsignedPurges=data.purged.filter(p=>!purgeAtts.has(p.fact_id)).map(p=>({fact_id:p.fact_id,last_version:p.last_version,provenance:LEGACY_PROVENANCE.UNSIGNED,verified:false}));
 const unsignedVersions=[];
 for(const fact of data.facts) for(const v of fact.versions){
  if(!receiptsByFV.has(`${fact.id}\u0000${v.version}`)) unsignedVersions.push({fact_id:fact.id,version:v.version,provenance:LEGACY_PROVENANCE.UNSIGNED,verified:false});
 }
 const counts={...Object.fromEntries(Object.values(LEGACY_PROVENANCE).map(p=>[p,0]))};
 for(const p of provenance) counts[p.provenance]++;
 const summary={owner_id:owner,collection,total_receipts:receipts.size,total_attested_receipts:receiptAtts.size,
  total_purged:data.purged.length,total_attested_purges:purgeAtts.size,
  legacy_hash_only:counts[LEGACY_PROVENANCE.HASH_ONLY],legacy_v2_compact:counts[LEGACY_PROVENANCE.COMPACT_V2],current_v2:counts[LEGACY_PROVENANCE.CURRENT_V2],
  unsigned_receipts:unsignedReceipts.length,unsigned_purges:unsignedPurges.length,unsigned_versions:unsignedVersions.length,
  tip_seq:seen??0,tip_hash:prevChain,trusted_key:{key_id:trusted.key_id,fingerprint:trusted.fingerprint}};
 return {summary,revocation_evidence:evidence,trusted_key:{key_id:trusted.key_id,fingerprint:trusted.fingerprint,revoked_at_ms:trusted.revoked_at_ms},provenance,unsigned_receipts:unsignedReceipts,unsigned_purges:unsignedPurges,unsigned_versions:unsignedVersions,
  provenance_by_request:new Map(provenance.filter(p=>p.kind==='receipt').map(p=>[p.request_id,p]))};
}

async function reviewCore(archive,verification,allowUnverifiedRevocations){
 const provenanceByRequest=verification.provenance_by_request;
 const entries=[];
 for(const fact of archive.facts) for(const version of fact.versions){
  const payload=version.payload, old=provenanceByRequest.get(payload.request_id);
  entries.push({
   fact_id:fact.id,version:version.version,operation:version.operation,request_id:payload.request_id,
   content:version.operation==='put'?payload.content:null,
   source:version.operation==='put'?payload.source:null,
   observed_at:version.operation==='put'?payload.observed_at:null,
   valid_from:version.operation==='put'?payload.valid_from:null,
   expires_at:version.operation==='put'?(payload.expires_at??null):null,
   ...(payload.links!==undefined&&{links:payload.links}),
   ...(payload.witnesses!==undefined&&{witnesses:payload.witnesses}),
   command:payload,
   proposal_digest:await hash(JSON.stringify({owner_id:archive.owner_id,...payload})),
    old_provenance:old?.provenance??LEGACY_PROVENANCE.UNSIGNED,old_signature_verified:!!old?.signature_verified,old_verified:!!old?.verified,old_seq:old?.seq??null,
   requires_new_owner_approval:true
  });
 }
 return {
  format:LEGACY_MIGRATION_REVIEW_FORMAT,format_version:1,owner_id:archive.owner_id,collection:archive.collection,
  source:{canonical_sha256:archive.canonical_sha256,archive_sha256:archive.sha256,exported_at_utc:archive.exported_at_utc},
  trusted_key:{key_id:verification.trusted_key.key_id,fingerprint:verification.trusted_key.fingerprint,revoked_at_ms:verification.trusted_key.revoked_at_ms??null},
  revocation_evidence:verification.revocation_evidence,allow_unverified_revocations:allowUnverifiedRevocations,
  source_provenance:{legacy_hash_only:verification.summary.legacy_hash_only,legacy_v2_compact:verification.summary.legacy_v2_compact,current_v2:verification.summary.current_v2,
   unsigned_receipts:verification.summary.unsigned_receipts,unsigned_purges:verification.summary.unsigned_purges,unsigned_versions:verification.summary.unsigned_versions,
   unsigned_receipt_list:verification.unsigned_receipts,unsigned_purge_list:verification.unsigned_purges,unsigned_version_list:verification.unsigned_versions},
  entries,
  purged_preserved:archive.purged.map(p=>({fact_id:p.fact_id,last_version:p.last_version,purged_by:p.purged_by,purged_at_ms:p.purged_at_ms})),
  notes:['Every listed version, including unsigned/legacy records, requires a new explicit owner approval; weak provenance is never promoted.',
   'Recovery without authenticated revocation evidence is new approval of the content, never authentication of legacy provenance.',
   'review_digest binds these exact contents, provenance, proposal digests, source hashes and trusted key fingerprint.',
   'Replacing the archive after review changes review_digest and is refused until a new preview is reviewed.']
 };
}

/**
 * Stateless offline preview: verifies source signatures and integrity and returns
 * exact contents + review_digest. No writes. Source key trust does not authenticate
 * revocation metadata; the detached evidence state and recovery choice are digest-bound.
 */
export async function previewLegacyMigration(principal,archive,options={}){
 archive=structuredClone(archive); options=structuredClone(options);
 const {allowUnverifiedRevocations=false}=options;
 if(typeof allowUnverifiedRevocations!=='boolean') fail('INVALID_LEGACY_MIGRATION_OPTION');
 if(!isObj(archive)) fail('INVALID_LEGACY_ARCHIVE');
 if(typeof archive.collection!=='string') fail('INVALID_LEGACY_ARCHIVE');
 const [owner,collection]=authorize(principal,archive.collection,'memory:read');
  const verification=await verifyLegacyArchiveProvenance({owner_id:owner,subject:principal.subject,collections:[collection],scopes:['memory:restore']},archive,options);
  const core=await reviewCore(archive,verification,allowUnverifiedRevocations);
 return {...core,review_digest:await hash(JSON.stringify(core))};
}

/** M12-like empty target check for a migrated collection (keys may already exist for the new signer). */
async function collectionOccupied(db,owner,collection){
 for(const [table,key] of [['memory_facts','id'],['memory_versions','fact_id'],['memory_proposals','fact_id'],['memory_receipts','fact_id'],['memory_receipt_attestations','request_id'],['memory_purge_attestations','fact_id'],['memory_purges','fact_id'],['memory_index_jobs','fact_id']]){
  const row=await db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE owner_id=? AND collection_id=?`).bind(owner,collection).first();
  if(row?.n) return true;
 }
 return false;
}

/**
 * Facade for the migration's single SQLite write transaction. Ledger/attestation helpers call db.batch,
 * whose local implementation issues its own BEGIN IMMEDIATE/COMMIT; inside the migration transaction
 * that would fail with a nested transaction, so batch uses a SAVEPOINT on the same connection instead.
 */
function transactionalDb(db){
 const active=new Set();
 const batch=async statements=>{
  const name=`migration_batch_${active.size+1}`;
  db.raw.exec(`SAVEPOINT ${name}`);
  active.add(name);
  try {
   const rows=statements.map(statement=>statement.direct());
   db.raw.exec(`RELEASE ${name}`);
   return rows;
  } catch(error){
   try{db.raw.exec(`ROLLBACK TO ${name}`);db.raw.exec(`RELEASE ${name}`);}catch{/* outer ROLLBACK still discards everything */}
   throw error;
  } finally { active.delete(name); }
 };
 return {prepare:(...args)=>db.prepare(...args),batch};
}

/**
 * Explicit offline migration into a new empty collection: verifies legacy provenance and requires
 * owner approval explicitly bound to the preview digest (reviewDigest); then replays every archived
 * version through propose -> owner approve -> commit with fresh current-v2 signatures. Purged
 * tombstones are preserved in the manifest/source only.
 *
 * All target writes, the final chain verification and the manifest construction run inside one
 * BEGIN IMMEDIATE transaction on the dedicated local SQLite connection. Any failure (signer throw,
 * invalid signature, commit error, tampered chain, ...) rolls the transaction back and rethrows the
 * original error, so the destination database is identical to before the call and can be retried.
 */
export async function migrateLegacyArchive(db,principal,{archive,trustedKey,expectedFingerprint,revocationManifest,revocationTrustedKey,revocationFingerprint,allowUnverifiedRevocations=false,signer,reviewDigest,now=Date.now()}={}){
 archive=structuredClone(archive);
 const options=structuredClone({trustedKey,expectedFingerprint,revocationManifest,revocationTrustedKey,revocationFingerprint,allowUnverifiedRevocations});
 if(!isObj(archive)) fail('INVALID_LEGACY_ARCHIVE');
 const [owner,collection]=authorize(principal,archive.collection,'memory:write');
 authorize(principal,collection,'memory:approve');
 if(typeof reviewDigest!=='string'||!HEX64.test(reviewDigest)) fail('OWNER_APPROVAL_REQUIRED');
 if(!signer||typeof signer.key_id!=='string'||typeof signer.sign!=='function') fail('INVALID_SIGNER');
 if(archive.owner_id!==owner||archive.collection!==collection) fail('INVALID_LEGACY_ARCHIVE');
 const reviewed=await previewLegacyMigration(principal,archive,options);
 if(reviewed.review_digest!==reviewDigest) fail('REVIEW_DIGEST_MISMATCH');
 if(!reviewed.revocation_evidence.authenticated&&!allowUnverifiedRevocations) fail('LEGACY_REVOCATION_PROOF_REQUIRED');
 const verification=await verifyLegacyArchiveProvenance({owner_id:owner,subject:principal.subject,collections:[collection],scopes:['memory:restore']},archive,options);
 if(await collectionOccupied(db,owner,collection)) fail('COLLECTION_NOT_EMPTY');
 // Ensure target signer key is registered before touching data.
 const signerKey=await db.prepare('SELECT key_id,revoked_at_ms,created_at_ms FROM memory_attestation_keys WHERE owner_id=? AND key_id=?').bind(owner,signer.key_id).first();
 if(!signerKey) fail('SIGNER_KEY_UNKNOWN');
 if(signerKey.revoked_at_ms!==null) fail('SIGNER_KEY_REVOKED');
 if(typeof db?.raw?.exec!=='function') fail('MIGRATION_DATABASE_UNSUPPORTED');
 const tx=transactionalDb(db);
 const coverage=[], newReceipts=[];
 const provenanceByRequest=verification.provenance_by_request;
 let inTx=false;
 try {
  // Dedicated connection, no other statement/transaction on it while the migration runs.
  db.raw.exec('BEGIN IMMEDIATE');
  inTx=true;
  // Re-check under the write lock so no concurrent writer can slip in between pre-checks and writes.
  if(await collectionOccupied(tx,owner,collection)) fail('COLLECTION_NOT_EMPTY');
  const lockedKey=await tx.prepare('SELECT key_id,revoked_at_ms,created_at_ms FROM memory_attestation_keys WHERE owner_id=? AND key_id=?').bind(owner,signer.key_id).first();
  if(!lockedKey) fail('SIGNER_KEY_UNKNOWN');
  if(lockedKey.revoked_at_ms!==null) fail('SIGNER_KEY_REVOKED');
  let clock=Math.max(now,Number(lockedKey.created_at_ms)||0);
  for(const fact of archive.facts){
   for(const version of fact.versions){
    const payload=version.payload;
    const proposed=await proposeFact(tx,principal,{...payload,collection});
    const approved=await approveProposal(tx,principal,{collection,proposal_id:proposed.proposal_id,expected_digest:proposed.digest});
    const committed=await commitProposal(tx,principal,{collection,proposal_id:proposed.proposal_id},version.operation);
    const att=await attachReceiptAttestation(tx,{owner_id:owner,collection_id:collection,request_id:payload.request_id,key_id:signer.key_id,signer:signer.sign,signed_at_ms:++clock});
    const old=provenanceByRequest.get(payload.request_id);
    const oldProvenance=old?.provenance??LEGACY_PROVENANCE.UNSIGNED;
     const entry={request_id:payload.request_id,fact_id:fact.id,version:version.version,operation:version.operation,old_provenance:oldProvenance,old_signature_verified:!!old?.signature_verified,old_verified:!!old?.verified,
     new_owner_approval:true,new_approval_id:approved.approval_id,new_seq:att.seq,new_chain_hash:att.chain_hash,new_key_id:att.key_id,new_provenance:LEGACY_PROVENANCE.CURRENT_V2,
     approved_by:principal.subject,committed_status:committed.status};
    coverage.push(entry); newReceipts.push({request_id:payload.request_id,seq:att.seq,chain_hash:att.chain_hash,key_id:att.key_id});
   }
  }
  const chain=await verifyCollectionChain(tx,owner,collection);
  if(chain.status==='tampered') fail('MIGRATION_TARGET_TAMPERED');
  const manifest={
   format:LEGACY_MIGRATION_FORMAT,format_version:1,created_at_utc:new Date(now).toISOString(),owner_id:owner,collection,
   source:{canonical_sha256:archive.canonical_sha256,archive_sha256:archive.sha256,exported_at_utc:archive.exported_at_utc},
    trusted_key:{key_id:verification.trusted_key.key_id,fingerprint:verification.trusted_key.fingerprint,revoked_at_ms:verification.trusted_key.revoked_at_ms??null},
    revocation_evidence:verification.revocation_evidence,allow_unverified_revocations:allowUnverifiedRevocations,
   source_provenance:{legacy_hash_only:verification.summary.legacy_hash_only,legacy_v2_compact:verification.summary.legacy_v2_compact,current_v2:verification.summary.current_v2,
    unsigned_receipts:verification.summary.unsigned_receipts,unsigned_purges:verification.summary.unsigned_purges,unsigned_versions:verification.summary.unsigned_versions,
    unsigned_receipt_list:verification.unsigned_receipts,unsigned_purge_list:verification.unsigned_purges,unsigned_version_list:verification.unsigned_versions},
   review:{format:LEGACY_MIGRATION_REVIEW_FORMAT,review_digest:reviewed.review_digest,entries:reviewed.entries.length},
   owner_approval:{approved:true,approved_by:principal.subject,approvals:coverage.length,review_digest:reviewed.review_digest,
    reason:'explicit offline owner approval bound to the reviewed preview digest; legacy provenance is preserved separately and never promoted to current v2'},
   coverage,
   purged_preserved:archive.purged.map(p=>({fact_id:p.fact_id,last_version:p.last_version,purged_by:p.purged_by,purged_at_ms:p.purged_at_ms,note:'content unavailable; preserved in source archive only'})),
   target:{key_id:signer.key_id,proposals:coverage.length,receipts:newReceipts.length,new_chain:{status:chain.status,tip_seq:chain.tip_seq,tip_hash:chain.tip_hash,verified_count:chain.verified_count,unsigned_count:chain.unsigned_count}},
    limits:['original archive is preserved untouched and remains the evidence of legacy provenance','legacy signatures are not accepted as current v2 fallback','purged text is absent from source and is not recreated','new approvals create a new current-v2 chain in a fresh collection; original request ids are re-approved by the owner','recovery without authenticated revocation evidence is new approval of content, never authentication of legacy provenance']
  };
  db.raw.exec('COMMIT');
  inTx=false;
  return manifest;
 } catch(error){
  if(inTx){try{db.raw.exec('ROLLBACK');}catch{/* preserve the original error */}}
  throw error;
 }
}
