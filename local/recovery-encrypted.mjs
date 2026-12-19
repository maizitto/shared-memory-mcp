/**
 * Offline encrypted container for verifiable recovery archives (0.9.2 Trust Boundary).
 * Container: magic | uint32BE header length | canonical JSON header | ciphertext | 16-byte GCM tag.
 * The header (format, version, cipher, fixed scrypt profile, fresh salt and nonce) is authenticated as AAD
 * together with the magic and length prefix. Only Node crypto AES-256-GCM and scrypt are used.
 * The passphrase is accepted only through a hidden interactive TTY prompt by the CLI, never argv/env/output.
 * This module is Node-only and never imported by the Worker or public bundle.
 */
import {createCipheriv,createDecipheriv,randomBytes,scrypt} from 'node:crypto';
import {constants,writeSync} from 'node:fs';
import {open,unlink} from 'node:fs/promises';
import {MemoryError} from '../src/memory/ledger.mjs';

export const ENCRYPTED_RECOVERY_FORMAT='shared-memory-encrypted-recovery';
export const ENCRYPTED_RECOVERY_VERSION=1;
export const RECOVERY_CONTAINER_MAGIC=Buffer.from('SMREC001');
/** Fixed robust scrypt profile. Any other value (higher or lower) is rejected before spending KDF work. */
export const SCRYPT_PROFILE=Object.freeze({alg:'scrypt',N:131072,r:8,p:1,key_length:32});
export const AES_GCM_PROFILE=Object.freeze({alg:'AES-256-GCM',key_length:32,nonce_length:12,tag_length:16,tag_bits:128});
export const SALT_LENGTH=16;
export const MAX_ARCHIVE_BYTES=32*1024*1024;
export const MAX_HEADER_BYTES=2048;
export const MAX_CONTAINER_BYTES=MAX_ARCHIVE_BYTES+65536;
const SCRYPT_MAX_MEMORY=256*1024*1024;
const fail=code=>{throw new MemoryError(code);};
const isObj=value=>value!==null&&typeof value==='object'&&!Array.isArray(value);
const exactKeys=(value,keys)=>isObj(value)&&Object.keys(value).length===keys.length&&keys.every(key=>Object.hasOwn(value,key));

function encodeHeader({salt,nonce}){
 return Buffer.from(JSON.stringify({
  format:ENCRYPTED_RECOVERY_FORMAT,
  version:ENCRYPTED_RECOVERY_VERSION,
  cipher:{alg:AES_GCM_PROFILE.alg,tag_bits:AES_GCM_PROFILE.tag_bits,nonce_b64:nonce.toString('base64')},
  kdf:{alg:SCRYPT_PROFILE.alg,N:SCRYPT_PROFILE.N,r:SCRYPT_PROFILE.r,p:SCRYPT_PROFILE.p,key_length:SCRYPT_PROFILE.key_length,salt_b64:salt.toString('base64')}
 }),'utf8');
}

function decodeBase64(value,length){
 if(typeof value!=='string'||value.length>256||!/^[A-Za-z0-9+/]+={0,2}$/.test(value))fail('RECOVERY_CONTAINER_INVALID');
 const bytes=Buffer.from(value,'base64');
 if(bytes.length!==length||bytes.toString('base64')!==value)fail('RECOVERY_CONTAINER_INVALID');
 return bytes;
}

function decodeHeader(headerBytes){
 let header;
 try{header=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(headerBytes));}catch{fail('RECOVERY_CONTAINER_INVALID');}
 if(!exactKeys(header,['format','version','cipher','kdf']))fail('RECOVERY_CONTAINER_INVALID');
 if(header.format!==ENCRYPTED_RECOVERY_FORMAT)fail('RECOVERY_CONTAINER_INVALID');
 if(!Number.isSafeInteger(header.version))fail('RECOVERY_CONTAINER_INVALID');
 if(header.version!==ENCRYPTED_RECOVERY_VERSION)fail('RECOVERY_VERSION_UNSUPPORTED');
 if(!exactKeys(header.cipher,['alg','tag_bits','nonce_b64'])||header.cipher.alg!==AES_GCM_PROFILE.alg||header.cipher.tag_bits!==AES_GCM_PROFILE.tag_bits) fail('RECOVERY_CONTAINER_INVALID');
 if(!exactKeys(header.kdf,['alg','N','r','p','key_length','salt_b64']))fail('RECOVERY_CONTAINER_INVALID');
 // Fixed profile only: lower (downgrade) and excessive parameters are refused before any scrypt call.
 if(header.kdf.alg!==SCRYPT_PROFILE.alg||header.kdf.N!==SCRYPT_PROFILE.N||header.kdf.r!==SCRYPT_PROFILE.r
  ||header.kdf.p!==SCRYPT_PROFILE.p||header.kdf.key_length!==SCRYPT_PROFILE.key_length) fail('RECOVERY_KDF_PROFILE_INVALID');
 const nonce=decodeBase64(header.cipher.nonce_b64,AES_GCM_PROFILE.nonce_length);
 const salt=decodeBase64(header.kdf.salt_b64,SALT_LENGTH);
 return {header,nonce,salt};
}

function parseContainer(container){
 if(!Buffer.isBuffer(container))fail('RECOVERY_CONTAINER_INVALID');
 if(container.length>MAX_CONTAINER_BYTES)fail('RECOVERY_FILE_TOO_LARGE');
 const magicLength=RECOVERY_CONTAINER_MAGIC.length;
 if(container.length<magicLength||!container.subarray(0,magicLength).equals(RECOVERY_CONTAINER_MAGIC))fail('RECOVERY_CONTAINER_INVALID');
 if(container.length<magicLength+4)fail('RECOVERY_TRUNCATED');
 const headerLength=container.readUInt32BE(magicLength);
 if(headerLength<2||headerLength>MAX_HEADER_BYTES)fail('RECOVERY_CONTAINER_INVALID');
 const headerStart=magicLength+4,headerEnd=headerStart+headerLength;
 if(container.length<headerEnd+AES_GCM_PROFILE.tag_length+1)fail('RECOVERY_TRUNCATED');
 const headerBytes=container.subarray(headerStart,headerEnd);
 const {header,nonce,salt}=decodeHeader(headerBytes);
 const tagStart=container.length-AES_GCM_PROFILE.tag_length;
 const ciphertext=container.subarray(headerEnd,tagStart);
 if(ciphertext.length>MAX_ARCHIVE_BYTES)fail('RECOVERY_FILE_TOO_LARGE');
 const tag=container.subarray(tagStart);
 const aad=container.subarray(0,headerEnd);
 return {header,aad,ciphertext,tag,nonce,salt};
}

/** Structure/header/KDF-profile checks only; safe to run before prompting the passphrase or deriving a key. */
export function validateEncryptedContainer(container){
 const parsed=parseContainer(container);
 return {header:parsed.header,header_bytes:parsed.aad.length-(RECOVERY_CONTAINER_MAGIC.length+4),ciphertext_bytes:parsed.ciphertext.length};
}

function deriveKey(passphrase,salt){
 return new Promise((resolve,reject)=>{
  const password=Buffer.from(passphrase,'utf8');
  try{
   scrypt(password,salt,SCRYPT_PROFILE.key_length,{N:SCRYPT_PROFILE.N,r:SCRYPT_PROFILE.r,p:SCRYPT_PROFILE.p,maxmem:SCRYPT_MAX_MEMORY},(error,key)=>{
    password.fill(0);
    if(error)reject(new MemoryError('RECOVERY_KDF_FAILED'));else resolve(key);
   });
  }catch{
   password.fill(0);
   reject(new MemoryError('RECOVERY_KDF_FAILED'));
  }
 });
}

/** Encrypt a serialized verifiable archive in memory. No plaintext temporary file is created. */
export async function encryptVerifiableArchive(archive,passphrase){
 if(!isObj(archive))fail('RECOVERY_PAYLOAD_INVALID');
 if(typeof passphrase!=='string'||!passphrase)fail('RECOVERY_PASSPHRASE_REQUIRED');
 let plaintext;
 try{plaintext=Buffer.from(JSON.stringify(archive,null,2)+'\n','utf8');}catch{fail('RECOVERY_PAYLOAD_INVALID');}
 if(plaintext.length>MAX_ARCHIVE_BYTES){plaintext.fill(0);fail('RECOVERY_FILE_TOO_LARGE');}
 const salt=randomBytes(SALT_LENGTH),nonce=randomBytes(AES_GCM_PROFILE.nonce_length);
 const headerBytes=encodeHeader({salt,nonce});
 if(headerBytes.length>MAX_HEADER_BYTES){plaintext.fill(0);fail('RECOVERY_CONTAINER_INVALID');}
 const lengthPrefix=Buffer.alloc(4);lengthPrefix.writeUInt32BE(headerBytes.length,0);
 const aad=Buffer.concat([RECOVERY_CONTAINER_MAGIC,lengthPrefix,headerBytes]);
 let key;
 try{
  key=await deriveKey(passphrase,salt);
  const cipher=createCipheriv(AES_GCM_PROFILE.alg,key,nonce,{authTagLength:AES_GCM_PROFILE.tag_length});
  cipher.setAAD(aad);
  const ciphertext=Buffer.concat([cipher.update(plaintext),cipher.final()]);
  const tag=cipher.getAuthTag();
  return Buffer.concat([aad,ciphertext,tag]);
 }catch(error){
  if(error instanceof MemoryError)throw error;
  fail('RECOVERY_ENCRYPTION_FAILED');
 }finally{
  plaintext.fill(0);
  if(key)key.fill(0);
 }
}

/** Authenticate and decrypt in memory. Returns the parsed archive object; caller still validates owner/signatures. */
export async function decryptVerifiableArchive(container,passphrase){
 if(typeof passphrase!=='string'||!passphrase)fail('RECOVERY_PASSPHRASE_REQUIRED');
 const parsed=parseContainer(container);
 let key,decrypted;
 try{
  key=await deriveKey(passphrase,parsed.salt);
  try{
   const decipher=createDecipheriv(AES_GCM_PROFILE.alg,key,parsed.nonce,{authTagLength:AES_GCM_PROFILE.tag_length});
   decipher.setAAD(parsed.aad);
   decipher.setAuthTag(parsed.tag);
   decrypted=Buffer.concat([decipher.update(parsed.ciphertext),decipher.final()]);
  }catch{fail('RECOVERY_AUTHENTICATION_FAILED');}
  if(decrypted.length>MAX_ARCHIVE_BYTES)fail('RECOVERY_FILE_TOO_LARGE');
  let text;
  try{text=new TextDecoder('utf-8',{fatal:true}).decode(decrypted);}catch{fail('RECOVERY_PAYLOAD_INVALID');}
  try{return JSON.parse(text);}catch{fail('RECOVERY_PAYLOAD_INVALID');}
 }finally{
  if(decrypted)decrypted.fill(0);
  if(key)key.fill(0);
 }
}

/** Read a bounded regular container without following symlinks. */
export async function readEncryptedContainer(path){
 let handle;
 try{handle=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);}
 catch(error){if(error?.code==='ELOOP')fail('RECOVERY_SYMLINK_DENIED');throw error;}
 try{
  const info=await handle.stat();
  if(!info.isFile())fail('RECOVERY_CONTAINER_INVALID');
  if(info.size>MAX_CONTAINER_BYTES)fail('RECOVERY_FILE_TOO_LARGE');
  const bytes=await handle.readFile();
  if(bytes.length>MAX_CONTAINER_BYTES)fail('RECOVERY_FILE_TOO_LARGE');
  return bytes;
 }finally{await handle.close();}
}

/** Exclusive, owner-only container write; never overwrites, never follows symlinks. */
export async function writeEncryptedContainer(path,container){
 if(!Buffer.isBuffer(container))fail('RECOVERY_CONTAINER_INVALID');
 let handle;
 try{handle=await open(path,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600);}
 catch(error){if(error?.code==='ELOOP')fail('RECOVERY_SYMLINK_DENIED');throw error;}
 try{
  await handle.chmod(0o600);
  await handle.writeFile(container);
  await handle.sync();
  await handle.close();
 }catch(error){
  try{await handle.close();}catch{/* already closed */}
  try{await unlink(path);}catch{/* best effort cleanup of a file created by this call */}
  throw error;
 }
}

export function requireTty(){
 if(!process.stdin.isTTY||!process.stderr.isTTY)fail('RECOVERY_TTY_REQUIRED');
}

export const NEW_RECOVERY_PASSPHRASE_POLICY='Use at least 12 Unicode code points, not only whitespace. Choose a long, unique passphrase.';

/** Recovery owns stdin while prompting. Only a terminal stderr receives prompt text. */
export function promptHidden(question){
  requireTty();
  return new Promise((resolve,reject)=>{
   // Enter raw mode from its own event-loop turn. On macOS Node 22, entering
   // raw mode from the microtask immediately following an async libuv/WebCrypto
   // completion can restore the terminal with lflag PENDIN set on immediate EOF.
   setImmediate(()=>{
    const stdin=process.stdin;
    const wasRaw=stdin.isRaw;
    const decoder=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true});
    const value=[];
    const signals=['SIGINT','SIGTERM','SIGHUP'];
    let escape=false,finished=false,prompted=false;
    const finish=(cancelled,error)=>{
     if(finished)return;
     finished=true;
     stdin.removeListener('data',onData);
     stdin.removeListener('end',onCancel);
     stdin.removeListener('close',onCancel);
     stdin.removeListener('error',onError);
     for(const signal of signals)process.removeListener(signal,onCancel);
     try{stdin.setRawMode(!!wasRaw);}catch{/* terminal may already be gone */}
     stdin.pause();
     if(prompted)try{writeSync(process.stderr.fd,'\n');}catch{/* terminal may already be gone */}
     const result=cancelled||error?null:value.join('');
     value.length=0;
     if(error)reject(new MemoryError(error));else resolve(result);
    };
    const onCancel=()=>finish(true);
    const onError=()=>finish(true,'RECOVERY_TERMINAL_IO');
    const onData=chunk=>{
     let decoded;
     try{decoded=decoder.decode(chunk,{stream:true});}catch{return finish(true,'RECOVERY_INVALID_UTF8');}
     for(const ch of decoded){
      if(escape){escape=false;continue;}
      if(ch==='\u001b'){escape=true;continue;}
      if(ch==='\r'||ch==='\n')return finish(false);
      if(ch==='\u0003'||ch==='\u0004')return onCancel();
      if(ch==='\u007f'||ch==='\b'){value.pop();continue;}
      if(ch>=' ')value.push(ch);
     }
    };
    if(stdin.readableEnded||stdin.destroyed){finish(true);return;}
    // Node's TTY stream can close its native handle in its own 'end'
    // listener. Restore termios before that listener runs, and register
    // cancellation/error listeners before enabling raw mode.
    stdin.prependOnceListener('end',onCancel);
    stdin.once('close',onCancel);
    stdin.once('error',onError);
    for(const signal of signals)process.once(signal,onCancel);
    try{stdin.setRawMode(true);}catch{finish(true,'RECOVERY_TTY_REQUIRED');return;}
    try{writeSync(process.stderr.fd,question);prompted=true;}catch{onError();return;}
    stdin.on('data',onData);
    stdin.resume();
   });
  });
}

export async function readNewPassphrase(){
 const first=await promptHidden(`New recovery passphrase (${NEW_RECOVERY_PASSPHRASE_POLICY}) > `);
 if(first===null)fail('RECOVERY_PASSPHRASE_CANCELLED');
 if(!first)fail('RECOVERY_PASSPHRASE_REQUIRED');
 if([...first].length<12||!/[^\p{White_Space}\uFEFF]/u.test(first))fail('RECOVERY_PASSPHRASE_POLICY');
 const repeated=await promptHidden('Repeat recovery passphrase > ');
 if(repeated===null)fail('RECOVERY_PASSPHRASE_CANCELLED');
 if(repeated!==first)fail('RECOVERY_PASSPHRASE_MISMATCH');
 return first;
}

export async function readPassphrase(){
 const value=await promptHidden('Recovery passphrase > ');
 if(value===null)fail('RECOVERY_PASSPHRASE_CANCELLED');
 if(!value)fail('RECOVERY_PASSPHRASE_REQUIRED');
 return value;
}
