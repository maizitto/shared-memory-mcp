/** Small-collection retrieval: exact ID, word-based BM25, semantic candidates and reciprocal-rank fusion. */
import {MemoryError,authorize,strict,currentRows,factView,isCurrent,getFact} from './ledger.mjs';
import {namespace,vectorId} from './vectors.mjs';
import {chunkCount,MAX_CHUNKS} from './chunks.mjs';
import {lexicalRanks,contentTerms,partialRanks} from './lexical.mjs';
import {indexedSearch} from './indexed-search.mjs';
import {DerivedIndexUnavailable,missingLexicalSchema,hydrateCandidates} from './lexical-index.mjs';
import {applyAbstentionGate,gateResponseFields,normalizeAbstentionPolicy} from './abstention.mjs';
export const SEARCH_MODES=['hybrid','semantic','lexical','exact'];
const ID=/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/,MAX_MENTIONS=5;
/** ID-shaped words inside a question ("what does decision.002 say?"): they need a separator, so ordinary words never qualify. */
export function mentionedIds(query){
 const ids=[];
 for(const word of query.match(/[A-Za-z0-9][A-Za-z0-9_.:-]*/g)??[]){
  const id=word.replace(/[_.:-]+$/,''); // sentence punctuation
  if(ID.test(id)&&/[_.:-]/.test(id)&&/[A-Za-z]/.test(id)&&!ids.includes(id))ids.push(id);
  if(ids.length===MAX_MENTIONS)break;
 }
 return ids;
}
const pendingCount=async(db,owner,collection,fingerprint)=>{
 const now=new Date().toISOString();
 return (await db.prepare(`SELECT COUNT(*) n FROM memory_facts f JOIN memory_versions v ON v.owner_id=f.owner_id AND v.collection_id=f.collection_id AND v.fact_id=f.id AND v.version=f.version
  WHERE f.owner_id=? AND f.collection_id=? AND f.deleted=0 AND json_extract(v.payload_json,'$.valid_from')<=?
  AND (json_extract(v.payload_json,'$.expires_at') IS NULL OR json_extract(v.payload_json,'$.expires_at')>?)
  AND (f.indexed_version!=f.version OR f.indexed_fingerprint IS NOT ?)`).bind(owner,collection,now,now,fingerprint??null).first()).n;
};
const response=(candidates,method,pending,extra={})=>({candidates,method,pending_current_facts:pending,source:'D1',vector_visibility_verified:false,
 evidence:candidates.length?'candidates':'no_candidates',note:'Candidates are not verified answers. Empty results do not prove that the source lacks an answer. Current versions, validity and grants are checked in D1.',...extra});
const PARTIAL_LIMIT=3;
const PARTIAL_NOTE='Partial matches: these matched only some words of the query and may be unrelated. matched_words shows the overlap.';
export const EMPTY_HINT='No match. Retry with one or two keywords, or call list_facts.';
/** Local runtime wording: the canonical store is a SQLite file, not D1. Only the response envelope changes. */
const localView=result=>({...result,source:'local-sqlite',note:result.note.replace('checked in D1','checked in the local SQLite database'),
 ...(!result.candidates.length&&{hint:EMPTY_HINT})});
/**
 * partialFallback and localStore are set by the local runtime only. exactLookup=false is for evaluation only: it measures BM25 or semantic search alone, without the exact-ID channel
 * that every client request uses. Mode "exact" always looks up IDs: the whole query, or IDs mentioned in it.
 */
export async function searchFacts(db,principal,args,options={}){
 const result=await search(db,principal,args,options);
 return options.localStore?localView(result):result;
}
async function search(db,principal,args,{embedding,vectors,minSimilarity=0,defaultSearchMode='semantic',semanticCollections,lexicalIndex=false,exactLookup=true,abstentionPolicy=null,partialFallback=false}){
 strict(args,['collection','query','limit','mode'],['collection','query']);const[owner,collection]=authorize(principal,args.collection,'memory:read');
 const limit=args.limit??5,mode=args.mode??defaultSearchMode,lookup=exactLookup||mode==='exact';
 if(!Number.isInteger(limit)||limit<1||limit>10||!SEARCH_MODES.includes(mode))throw new MemoryError('INVALID_ARGUMENTS');
 if(typeof args.query!=='string'||args.query.trim().length<2||args.query.length>500)throw new MemoryError('INVALID_QUERY');
 if(typeof minSimilarity!=='number'||!Number.isFinite(minSimilarity)||minSimilarity<0||minSimilarity>1)throw new MemoryError('INVALID_ARGUMENTS');
 // Opt-in calibrated abstention (semantic and hybrid results only); null keeps the 0.8.0 behaviour exactly.
 const policy=abstentionPolicy==null?null:normalizeAbstentionPolicy(abstentionPolicy);
 // Request-local only: never retain private text or rankings after a purge or across principals.
 const payloads=new WeakMap(),counts=new WeakMap();
 const payload=row=>{if(!payloads.has(row))payloads.set(row,JSON.parse(row.payload_json));return payloads.get(row);};
 const windows=row=>{if(!counts.has(row))counts.set(row,chunkCount(payload(row).content));return counts.get(row);};
 const load=async()=>(await currentRows(db,owner,collection)).filter(r=>isCurrent(r));
 let rows=[];
 const pending=()=>rows.filter(r=>r.indexed_version!==r.version||r.indexed_fingerprint!==embedding?.fingerprint).length;
 // Exact IDs need neither an embedding nor a full collection scan.
 if(lookup&&ID.test(args.query.trim())){
  let exact;try{exact=await getFact(db,principal,{collection,id:args.query.trim()});}catch(e){if(!['NOT_FOUND','NOT_CURRENT'].includes(e.code))throw e;}
  if(exact)return response([{...exact,retrieval:{channels:['exact_id']}}],'exact',await pendingCount(db,owner,collection,embedding?.fingerprint),{degraded:false});
 }
 if(mode==='exact')return withMentions(response([],'exact',await pendingCount(db,owner,collection,embedding?.fingerprint),{degraded:false}));
 const result=await ranked();
 const found=gate(lookup?await withMentions(result):result);
 // Never alongside strict results, never around a calibrated abstention, never for semantic-only search.
 return partialFallback&&!found.candidates.length&&(mode==='lexical'||(mode==='hybrid'&&!policy))?partial(found):found;
 /** Second pass over a fresh canonical snapshot: facts matching at least one topic word. */
 async function partial(result){
  const terms=contentTerms(args.query);if(!terms.length)return result;
  rows=await load();
  const hits=partialRanks(rows,terms,payload).slice(0,Math.min(PARTIAL_LIMIT,limit));
  if(!hits.length)return result;
  return {...result,match:'partial',query_words:terms,evidence:'partial_matches',note:`${PARTIAL_NOTE} ${result.note}`,
   candidates:hits.map(({row,score,matched})=>({...factView(row),retrieval:{channels:['lexical'],lexical_score:score,match:'partial',matched_words:matched}}))};
 }
 /** Last step, after mention merging and every external await, so exact_id candidates are known and always pass. A lexical fallback has no semantic evidence to calibrate: it is returned as is, still reported as degraded. */
 function gate(result){
  if(!policy||!['hybrid','semantic'].includes(result.method))return result;
  const g=applyAbstentionGate(result.candidates,{query:args.query,mode:result.method,policy});
  return {...result,candidates:g.candidates,evidence:g.candidates.length?'candidates':'no_candidates',...gateResponseFields(g)};
 }
 /** Read after every other channel and external await, so a mentioned fact is the current canonical version. */
 async function withMentions(result){
  const ids=mentionedIds(args.query);if(!ids.length)return result;
  const current=new Map((await hydrateCandidates(db,owner,collection,ids)).filter(r=>isCurrent(r)).map(r=>[r.id,r]));
  const exact=ids.filter(id=>current.has(id)).map(id=>{
   const other=result.candidates.find(c=>c.id===id),fact=factView(current.get(id));
   return {...fact,...(other?.similarity!==undefined&&{similarity:other.similarity}),retrieval:{...other?.retrieval,channels:['exact_id',...other?.retrieval.channels??[]]}};
  });
  // A mentioned fact deleted or expired since the other channels read it must not survive through them either.
  const rest=result.candidates.filter(c=>!ids.includes(c.id));
  if(!exact.length&&rest.length===result.candidates.length)return result;
  const candidates=[...exact,...rest].slice(0,limit);
  return {...result,candidates,evidence:candidates.length?'candidates':'no_candidates',exact_mentions:exact.length};
 }
 async function ranked(){
 if(mode==='lexical'&&!lexicalIndex){rows=await load();return response(lexicalRanks(rows,args.query,payload).slice(0,limit).map(({row,score})=>({...factView(row),retrieval:{channels:['lexical'],lexical_score:score}})),'lexical',pending(),{degraded:false});}
 let matches=[],semanticError;
 if(mode!=='lexical')try{
  if(!embedding||!vectors?.query||(semanticCollections&&!semanticCollections.includes(collection)))throw new Error('not configured');
  const values=await embedding.embed(args.query),result=await vectors.query(values,{namespace:await namespace(owner,collection),topK:50,returnMetadata:'all',
   filter:{kind:'fact',owner_id:owner,collection_id:collection,embedding_version:embedding.fingerprint}});
  if(!Array.isArray(result?.matches))throw new Error('Invalid vector response');
  // Validate all asynchronous derived IDs BEFORE the final canonical D1 read.
  for(const match of result.matches){
   const meta=match?.metadata??{},chunk=meta.chunk??0;
   if(meta.owner_id!==owner||meta.collection_id!==collection||meta.kind!=='fact'||meta.embedding_version!==embedding.fingerprint||
    typeof meta.fact_id!=='string'||!Number.isSafeInteger(meta.version)||meta.version<1||!Number.isInteger(chunk)||chunk<0||chunk>=MAX_CHUNKS||
    typeof match.score!=='number'||!Number.isFinite(match.score)||match.score<minSimilarity||match.score>1+1e-6||
    match.id!==await vectorId(owner,collection,meta.fact_id,meta.version,chunk))continue;
   matches.push({...match,score:Math.min(1,match.score),chunk});
  }
 }catch{if(mode==='semantic')throw new MemoryError('SEMANTIC_UNAVAILABLE');semanticError='SEMANTIC_UNAVAILABLE';}
 if(lexicalIndex){
  try{return await indexedSearch(db,{owner,collection,query:args.query,limit,mode,matches,semanticError,embedding,minSimilarity,response});}
  catch(error){if(!(error instanceof DerivedIndexUnavailable)&&!missingLexicalSchema(error))throw error;}
 }
 if(mode==='lexical'){rows=await load();return response(lexicalRanks(rows,args.query,payload).slice(0,limit).map(({row,score})=>({...factView(row),retrieval:{channels:['lexical'],lexical_score:score}})),'lexical',pending(),{degraded:false});}
 // A correction or purge while AI/Vectorize was awaited cannot resurrect the previous snapshot.
 rows=await load();const byId=new Map(rows.map(r=>[r.id,r])),best=new Map();
 for(const match of matches){
  const row=byId.get(match.metadata.fact_id);
  if(!row||row.version!==match.metadata.version||match.chunk>=windows(row))continue;
  if(!best.has(row.id)||best.get(row.id).similarity<match.score)best.set(row.id,{row,similarity:match.score,chunk:match.chunk});
 }
 const semantic=[...best.values()].sort((a,b)=>b.similarity-a.similarity||a.row.id.localeCompare(b.row.id));
 if(mode==='semantic')return response(semantic.slice(0,limit).map(({row,similarity,chunk})=>({...factView(row),similarity,retrieval:{channels:['semantic'],chunk}})),'semantic',pending(),{degraded:false,semantic_min_similarity:minSimilarity});
 const lexical=lexicalRanks(rows,args.query,payload),combined=new Map();
 for(const [channel,list]of[['lexical',lexical],['semantic',semantic]])list.forEach((item,i)=>{
  const r=combined.get(item.row.id)??{row:item.row,score:0,channels:[]};r.score+=1/(60+i+1);r.channels.push(channel);
  if(channel==='semantic'){r.similarity=item.similarity;r.chunk=item.chunk;}else r.lexical_score=item.score;combined.set(item.row.id,r);
 });
 const found=[...combined.values()].sort((a,b)=>b.score-a.score||a.row.id.localeCompare(b.row.id)).slice(0,limit).map(({row,score,channels,similarity,chunk,lexical_score})=>({
  ...factView(row),...(similarity!==undefined&&{similarity}),retrieval:{channels,fusion_score:score,...(chunk!==undefined&&{chunk}),...(lexical_score!==undefined&&{lexical_score})}}));
 return response(found,semanticError?'lexical':'hybrid',pending(),{degraded:!!semanticError,...(semanticError&&{semantic_error:semanticError}),semantic_min_similarity:minSimilarity});
 }
}
