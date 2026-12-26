/** Exact normalized-word BM25 contract, shared by canonical fallback and derived statistics. */
const STOP=new Set('a ad al alla alle allo agli ai anche che chi ci coi col come con da dal dalla dalle degli dei del della delle dello di dove e ed è era essere fa fare gli ha hai hanno i il in io la le lo ma mi ne nel nella nelle nello noi non o ogni per più quale quali quando quanto se si sia sono su sul sulla sulle tra un una uno voi the a an and or is of to for in how what when where'.split(' '));
export const LEXICAL_POLICY='nfkd-it-word-bm25-v1';
const normalized=text=>/^[\x00-\x7f]*$/.test(text) ? text.toLowerCase() : text.normalize('NFKD').replace(/\p{M}/gu,'').toLocaleLowerCase('it');
const WORDS=/[a-z0-9]+(?![\p{L}\p{N}])|[\p{L}\p{N}]+/gu;
export const queryTerms=text=>[...new Set((normalized(text).match(WORDS)??[]).filter(t=>!STOP.has(t)))];
export function documentStatistics(id,payload){
 const words=normalized(id+' '+payload.source+' '+payload.content).match(WORDS)??[],frequencies=Object.create(null);
 for(const word of words)frequencies[word]=(frequencies[word]??0)+1;
 return {length:words.length,frequencies};
}
const queryPattern=terms=>new RegExp('(?<![\\p{L}\\p{N}])(?:'+terms.join('|')+')(?![\\p{L}\\p{N}])','gu');
export function queryDocument(row,terms,payload,wanted=queryPattern(terms)){
 const c=payload(row),text=normalized(row.id+' '+c.source+' '+c.content),frequency=new Map();
 for(const word of text.match(wanted)??[])frequency.set(word,(frequency.get(word)??0)+1);
 return {row,length:(text.match(WORDS)??[]).length,frequency};
}
export function rankDocuments(docs,terms,minimum=Math.ceil(terms.length/2)){
 if(!terms.length)return [];
 const df=new Map(terms.map(t=>[t,0]));
 for(const d of docs)for(const word of d.frequency.keys())df.set(word,df.get(word)+1);
 const avg=docs.reduce((s,d)=>s+d.length,0)/Math.max(1,docs.length);
 const idf=new Map(terms.map(t=>[t,Math.log(1+(docs.length-df.get(t)+0.5)/(df.get(t)+0.5))]));
 const results=[];
 for(const d of docs){
  let matched=0,score=0;
  for(const term of terms){const tf=d.frequency.get(term)??0;if(!tf)continue;matched++;score+=idf.get(term)*tf*2.2/(tf+1.2*(0.25+0.75*d.length/Math.max(1,avg)));}
  if(matched>=minimum)results.push({row:d.row,score});
 }
 return results.sort((a,b)=>b.score-a.score||a.row.id.localeCompare(b.row.id));
}
export function lexicalRanks(rows,query,payload){
 const terms=queryTerms(query);
 if(!terms.length)return [];
 const wanted=queryPattern(terms);
 return rankDocuments(rows.map(row=>queryDocument(row,terms,payload,wanted)),terms);
}
/** Used only by the opt-in partial fallback, never by strict ranking: English and Italian words that carry no topic. */
const FUNCTION_WORDS=new Set(('am are was were be been being do does did done doing have has had having can could shall should will would may might must '+
 'me my mine we us our ours you your yours he him his she her hers it its they them their theirs this that these those there here who whom whose which why '+
 'if then than so as at by on from with without about into over under between after before not no nor but any some all each more most other such only own same too very just also '+
 'mio mia miei mie tuo tua tuoi tue suo sua suoi sue nostro nostra nostri nostre vostro vostra vostri vostre loro lui lei egli essi esse ci vi ti li ne '+
 'questo questa questi queste quello quella quelli quelle cosa cui dove perche poi anzi pero quindi allora ancora gia solo sempre mai molto poco tutto tutta tutti tutte '+
 'sto sta stai stiamo stanno sei siamo siete ero eri erano abbiamo avete avevo aveva faccio fai fanno facciamo posso puoi puo possiamo possono devo devi deve dobbiamo devono voglio vuoi vuole '+
 'nei sui dai coi fra senza sopra sotto dopo prima').split(' '));
export const contentTerms=text=>queryTerms(text).filter(t=>!/^\p{L}$/u.test(t)&&!FUNCTION_WORDS.has(t));
/** BM25 over facts matching at least one term. matched: the terms found in each fact, in question order. */
export function partialRanks(rows,terms,payload){
 if(!terms.length)return [];
 const wanted=queryPattern(terms),docs=rows.map(row=>queryDocument(row,terms,payload,wanted));
 const frequencies=new Map(docs.map(d=>[d.row,d.frequency]));
 return rankDocuments(docs,terms,1).map(hit=>({...hit,matched:terms.filter(t=>frequencies.get(hit.row).has(t))}));
}
