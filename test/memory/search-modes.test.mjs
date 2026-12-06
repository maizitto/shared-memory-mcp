/** v2 search modes: exact IDs (whole query or mentioned in a question) and channel isolation for evaluation. */
import {test,beforeEach,afterEach} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {LocalD1,writer,localSearch} from './testkit.mjs';
import {proposeFact,approveProposal,commitProposal,MemoryError} from '../../src/memory/ledger.mjs';
import {runIndexJob,searchFacts} from '../../src/memory/indexer.mjs';
import {mentionedIds,SEARCH_MODES} from '../../src/memory/search.mjs';
import {TOOLS} from '../../src/memory/mcp.mjs';
const root=new URL('../../',import.meta.url);
const corpus=JSON.parse(readFileSync(new URL('evals/retrieval/corpus.json',root))),fixture=JSON.parse(readFileSync(new URL('evals/retrieval/vectors.minilm.json',root)));
const text=id=>corpus.facts.find(f=>f.id===id).content,question=id=>corpus.queries.find(q=>q.id===id).query;
const principal=writer(),approver=owner=>({...writer(owner),scopes:['memory:approve']});
let db,search;
async function store(id,content,{expected_version=0,owner='owner-demo',operation='put',extra={}}={}){
 const p=await proposeFact(db,writer(owner),{collection:'shared',fact_id:id,request_id:`${id}-${expected_version}-${operation}`,operation,expected_version,
  ...(operation==='put'&&{content,source:'fictional-search-modes-test',observed_at:'2020-01-01',...extra})});
 await approveProposal(db,approver(owner),{collection:'shared',proposal_id:p.proposal_id,expected_digest:p.digest});
 return commitProposal(db,writer(owner),{collection:'shared',proposal_id:p.proposal_id},operation);
}
async function indexAll(){for(let i=0;i<200;i++){const r=await runIndexJob(db,search);if(r.status==='idle')return;assert.notEqual(r.status,'retry_pending');}throw new Error('Jobs did not drain');}
const find=(query,mode='hybrid',options={})=>searchFacts(db,principal,{collection:'shared',query,mode,limit:5},{...search,minSimilarity:0.45,...options});
beforeEach(async()=>{db=await new LocalD1().init();search=localSearch(fixture);});
afterEach(()=>db.close());

test('ID mentions need a separator, drop sentence punctuation and are bounded',()=>{
 assert.deepEqual(mentionedIds('What did decision.002 conclude about the brochures?'),['decision.002']);
 assert.deepEqual(mentionedIds('Check office.coffee. Then pref.dark-mode, then office.coffee again'),['office.coffee','pref.dark-mode']);
 assert.deepEqual(mentionedIds('meeting at 09:30 about the budget'),[]);
 assert.equal(mentionedIds('a.1 b.2 c.3 d.4 e.5 f.6 g.7').length,5);
 assert.deepEqual(SEARCH_MODES,['hybrid','semantic','lexical','exact']);
 assert.deepEqual(TOOLS.find(t=>t.name==='search_facts').inputSchema.properties.mode.enum,SEARCH_MODES);
});

test('exact mode answers whole IDs and mentioned IDs without calling the embedder',async()=>{
 await store('decision.002',text('decision.002'));await store('decision.003',text('decision.003'));
 const whole=await find('decision.003','exact');
 assert.equal(whole.method,'exact');assert.deepEqual(whole.candidates.map(c=>c.id),['decision.003']);
 const mention=await find(question('mention.01'),'exact');
 assert.deepEqual(mention.candidates.map(c=>c.id),['decision.002']);assert.deepEqual(mention.candidates[0].retrieval.channels,['exact_id']);
 assert.equal(mention.exact_mentions,1);assert.equal(mention.candidates[0].content,text('decision.002'));
 const none=await find('Which supplier prints our flyers?','exact');
 assert.equal(none.candidates.length,0);assert.equal(none.evidence,'no_candidates');
 assert.equal(search.state.embeddingCalls,0);
});

test('hybrid puts a mentioned ID first and keeps the evidence of the other channels',async()=>{
 for(const id of ['decision.001','decision.002','decision.003','decision.004','kestrel.invoice'])await store(id,text(id));await indexAll();
 const r=await find(question('mention.01'));
 assert.equal(r.method,'hybrid');assert.equal(r.candidates[0].id,'decision.002');
 assert.equal(r.candidates[0].retrieval.channels[0],'exact_id');assert.ok(r.candidates[0].retrieval.channels.length>1,'also found by BM25 or embeddings');
 assert.equal(new Set(r.candidates.map(c=>c.id)).size,r.candidates.length);
 const one=await searchFacts(db,principal,{collection:'shared',query:'Compare decision.004 with decision.001 and the brochures',mode:'hybrid',limit:1},{...search,minSimilarity:0.45});
 assert.deepEqual(one.candidates.map(c=>c.id),['decision.004'],'limit applies after the mentioned IDs, first mention first');
});

test('a mentioned fact deleted after the other channels read it disappears from every channel',async()=>{
 await store('decision.002',text('decision.002'));await indexAll();
 assert.deepEqual((await find(question('mention.01'),'lexical',{exactLookup:false})).candidates.map(c=>c.id),['decision.002'],'BM25 alone finds it');
 // Simulate a concurrent deletion landing between the BM25 read and the read of mentioned IDs.
 const prepare=db.prepare.bind(db);let fired=false;
 db.prepare=sql=>{if(!fired&&sql.includes('json_each(?3)')){fired=true;db.raw.exec("UPDATE memory_facts SET deleted=1 WHERE id='decision.002'");}return prepare(sql);};
 const r=await find(question('mention.01'),'lexical');
 assert.ok(fired);assert.deepEqual(r.candidates.map(c=>c.id),[]);assert.equal(r.evidence,'no_candidates');
});

test('mentioned IDs never expose proposals, deleted, expired, future or foreign facts',async()=>{
 await proposeFact(db,principal,{collection:'shared',fact_id:'pending.plan',request_id:'pending',operation:'put',expected_version:0,content:'Unapproved fictional plan.',source:'test'});
 await store('old.note','A fictional note that will be deleted.');await store('old.note',null,{expected_version:1,operation:'delete'});
 await store('past.offer','A fictional offer.',{extra:{valid_from:'2020-01-01',expires_at:'2021-01-01'}});
 await store('future.offer','A fictional future offer.',{extra:{valid_from:'2999-01-01'}});
 await store('other.secret','Another owner\'s fictional fact.',{owner:'owner-other'});
 for(const mode of ['exact','hybrid','lexical']){
  const r=await find('Tell me about pending.plan, old.note, past.offer, future.offer and other.secret',mode);
  assert.deepEqual(r.candidates.map(c=>c.id),[],mode);
 }
});

test('exactLookup:false measures one channel alone; clients always keep the exact channel',async()=>{
 await store('decision.003',text('decision.003'));await store('travel.policy',text('travel.policy'));await indexAll();
 assert.deepEqual((await find('decision.003','lexical')).candidates.map(c=>c.retrieval.channels),[['exact_id']]);
 assert.ok((await find('decision.003','lexical',{exactLookup:false})).candidates.every(c=>!c.retrieval.channels.includes('exact_id')));
 // BM25 alone misses this question (too few shared words); the exact channel answers it.
 assert.deepEqual((await find(question('mention.04'),'lexical',{exactLookup:false})).candidates,[]);
 assert.deepEqual((await find(question('mention.04'),'lexical')).candidates.map(c=>[c.id,c.retrieval.channels]),[['travel.policy',['exact_id']]]);
 // Found by both channels: with the exact channel off only the BM25 evidence remains.
 assert.deepEqual((await find('decision.003 backups','lexical',{exactLookup:false})).candidates.map(c=>[c.id,c.retrieval.channels]),[['decision.003',['lexical']]]);
 assert.deepEqual((await find('decision.003 backups','lexical')).candidates.map(c=>[c.id,c.retrieval.channels]),[['decision.003',['exact_id','lexical']]]);
 assert.deepEqual((await find('decision.003','exact',{exactLookup:false})).candidates.map(c=>c.id),['decision.003']);
});

test('a mentioned fact is read after the embedding await: a correction meanwhile returns the new version',async()=>{
 await store('decision.002',text('decision.002'));await indexAll();
 const embed=search.embedding.embed;
 search.embedding={...search.embedding,async embed(value){await store('decision.002','Decision 002, corrected: brochures move to a fictional second vendor.',{expected_version:1});return embed(value);}};
 const r=await find(question('mention.01'));
 assert.equal(r.candidates[0].id,'decision.002');assert.equal(r.candidates[0].version,2);assert.match(r.candidates[0].content,/corrected/);
 assert.ok(r.candidates.every(c=>!c.content.includes('Kestrel Print is the chosen vendor')));
});

test('embeddings down: exact and mentioned IDs still answer; other questions degrade explicitly',async()=>{
 await store('decision.002',text('decision.002'));await store('kestrel.invoice',text('kestrel.invoice'));await indexAll();search.state.failAI=true;
 const mention=await find(question('mention.01'));assert.equal(mention.candidates[0].id,'decision.002');assert.equal(mention.degraded,true);
 const keyword=await find(question('keyword.02'));assert.equal(keyword.method,'lexical');assert.equal(keyword.degraded,true);assert.equal(keyword.semantic_error,'SEMANTIC_UNAVAILABLE');
 assert.equal(keyword.candidates[0].id,'kestrel.invoice');
 await assert.rejects(find(question('keyword.02'),'semantic'),e=>e instanceof MemoryError&&e.code==='SEMANTIC_UNAVAILABLE');
 assert.equal((await find('decision.002','hybrid')).degraded,false,'a whole-ID answer never needed embeddings');
});
