/**
 * An offline, negative-only check: a retrieved passage about the right subject
 * need not carry the requested kind of value. No IDs, labels, or corpus terms
 * are consulted. This is not an entailment or answer-generation system.
 */
const fold = text => text.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase();
const NUMBER = String.raw`\b\d+(?:[.,]\d+)*`;
const amount = units => new RegExp(`${NUMBER}\\s*(?:${units})\\b`);
const money = /(?:[$€£]\s*\d|\d[\d.,]*\s*(?:[$€£]|\b(?:eur(?:os?)?|usd|gbp|dollars?|pounds?|pesos?|francs?)\b))/;
const time = /\b(?:\d{1,2}[:h]\d{2}|\d{1,2}\s*(?:am|pm)|mondays?|tuesdays?|wednesdays?|thursdays?|fridays?|saturdays?|sundays?|weekdays?|weekends?|morning[s]?|afternoons?|evenings?|noon|midnight|dawn|dusk|lunedi|martedi|mercoledi|giovedi|venerdi|sabato|domenica|lundi|mardi|mercredi|jeudi|vendredi|samedi|dimanche|lunes|martes|miercoles|jueves|viernes|sabado|domingo|montag|dienstag|mittwoch|donnerstag|freitag|samstag|sonntag)\b/;
const date = /\b(?:[12]\d{3}|january|february|march|april|may|june|july|august|september|october|november|december|gennaio|febbraio|marzo|aprile|maggio|giugno|luglio|agosto|settembre|ottobre|novembre|dicembre|janvier|fevrier|mars|avril|mai|juin|juillet|aout|septembre|octobre|novembre|decembre|enero|febrero|mayo|junio|julio|septiembre|octubre|diciembre|januar|februar|marz|juni|juli|oktober|dezember)\b/;
const length = amount('m|km|cm|mm|ft|feet|inches?|met(?:er|re)s?|metr[oi]|feet|kilometers?|miles?');
const duration = amount('s|ms|seconds?|minutes?|hours?|days?|weeks?|months?|years?|secondi|minuti|ore|giorni|settimane|mesi|anni|heures?|jours?|semaines?|mois|ans?|horas?|dias?|semanas?|meses?|anos?|stunden?|tage?|wochen?|monate?|jahre?');
const personName = /\p{Lu}[\p{Ll}'’-]+\s+\p{Lu}[\p{Ll}'’-]+/u;
const cardinal = /\b(?:\d+|zero|one|two|three|four|five|six|seven|eight|nine|ten|none|uno|due|tre|quattro|un|une|deux|trois|dos|tres|kein\w*|eins|zwei|drei)\b/g;
const polarStart = /^(?:can|could|does|do|is|are|has|have|will|would|may|must|should)\b/;
// Predicate groups for yes/no questions. A negative assertion can be evidence
// just as a positive assertion can. Never infer "no" from missing evidence.
const polarPredicates = [
  /\b(?:lend\w*|loan\w*|borrow\w*)\b/,
  /\b(?:sell\w*|sale|sold|buyers?|buy\w*|purchas\w*|stock\w*)\b/,
  /\b(?:insur\w*|cover(?:s|ed|age)?)\b/,
  /\b(?:accept\w*|admi[ts]\w*|eligib\w*|qualif\w*)\b/,
  /\b(?:allow\w*|permit\w*|prohibit\w*|forbi[dt]\w*|ban(?:ned|s)?)\b/,
  /\b(?:require\w*|compulsor\w*|mandat\w*|necess\w*)\b/,
];
const polar = query => polarStart.test(query) && polarPredicates.find(re => re.test(query));
const nearCountedNoun = (query, text) => {
  const head = query.match(/^how many\s+([\p{L}-]+)(?:\s+([\p{L}-]+s)\b)?/u);
  if (!head) return [...text.matchAll(cardinal)].length > 0;
  const noun = (head[2] ?? head[1]).replace(/s$/, '');
  const tokens = s => s.match(/[\p{L}\d]+/gu) ?? [];
  return [...text.matchAll(cardinal)].some(match => {
    const neighbor = [...tokens(text.slice(0, match.index)).slice(-3), ...tokens(text.slice(match.index + match[0].length)).slice(0, 3)];
    return neighbor.some(word => word.replace(/s$/, '') === noun);
  });
};

// Each frame has independently recognisable question syntax and an evidence
// signature. Narrow frames precede broad ones; broad "where" and generic
// yes/no questions intentionally remain unclassified.
const FRAME = {
  contact: [
    /\b(?:phone number|telephone number|fax number|e-?mail (?:address|for|of)|numero (?:di telefono|telefonico)|correo electronico|telefonnummer|rufnummer|adresse e-?mail)\b/,
    /(?:[\w.+-]+@[\w.-]+\.[a-z]{2,}|(?:\+?\d[\s().-]*){7,15}\b)/,
  ],
  credential: [
    /(?:\b(?:password|passphrase|pin code|access code|codice di accesso|mot de passe|contrasena|passwort)\b)/,
    /\b(?:password|passphrase|pin|access code|mot de passe|contrasena|passwort|codice di accesso)\b/,
  ],
  address: [
    /\b(?:street address|postal address|zip code|post(?:al)?code|which street|what street|indirizzo|code postal|quelle rue|codigo postal|direccion postal|postleitzahl|welcher strasse)\b/,
    /\b(?:street|strasse|avenue|boulevard|road|lane|rue|via|viale|piazza|calle|avenida|plaza|postcode|postal code|address)\b/,
  ],
  paint: [
    /\b(?:what colou?r|which colou?r|di che colore|quelle couleur|de que color|welche farbe)\b/,
    /\b(?:black|white|grey|gray|red|orange|yellow|green|blue|purple|violet|brown|pink|gold|silver|beige|amber|bianco|nero|rosso|verde|blu|giallo|rosa|noir|blanc|rouge|vert|bleu|jaune|negro|blanco|rojo|azul|amarillo|schwarz|weiss|grun|blau|gelb|braun)\b/,
  ],
  person: [
    /(?:^(?:who|chi|qui|quien|wer)\b|\b(?:name of the|nome del|nom (?:du|de la)|nombre del) (?:manager|owner|director|founder|president|author|responsabile|proprietario|directeur|propietario)\b)/,
    /\b(?:appointed|serves as|managed by|owned by|founded by|founded|named|dirig[ée] par|fondato da|fundado por|gegrundet von)\b/,
    personName,
  ],
  originDate: [
    /\b(?:when (?:was|were|did)|in (?:which|what) year|in che anno|en quelle annee|en que ano|in welchem jahr)\b.*\b(?:founded|formed|built|construct\w*|establish\w*|open\w*|launch\w*|beg[ia]n|start\w*)\b/,
    /\b(?:founded|formed|built|construct\w*|establish\w*|open\w*|launch\w*|beg[ia]n|start\w*)\b/,
    date,
  ],
  price: [
    /\b(?:how much (?:is|are|does|do|would|will)|(?:what|which) (?:is|are) (?:the |an? )?(?:price|cost|fee|fare|budget)|quanto costa|qual e il prezzo|combien coute|quel est le prix|cuanto cuesta|wie viel kostet)\b/,
    text => money.test(text) || /\b(?:free|complimentary|gratis|gratuit\w*|kostenlos|no charge|no cost)\b/.test(text),
  ],
  duration: [
    /\b(?:how long|(?:what|which) (?:is the )?duration|per quanto tempo|combien de temps|cuanto tiempo|wie lange)\b/,
    text => duration.test(text) || /\b(?:until|immediately|indefinitely|permanent\w*|as long as)\b/.test(text),
  ],
  dimension: [
    /\b(?:how (?:high|tall|wide|deep|far)|wie (?:hoch|tief|weit)|quale altezza|altitude|depth|altura|altitud|profondeur)\b/,
    length,
  ],
  count: [
    /\b(?:how many|quanti|quante|combien de|cuantos|cuantas|wie viele)\b/,
    (text, query) => nearCountedNoun(query, text),
  ],
  schedule: [
    /\b(?:when|what (?:time|days?)|which days?|opening hours|orari di apertura|quando|quand|a quelle heure|cuando|zu welcher uhrzeit|wann)\b/,
    text => time.test(text) || date.test(text) || duration.test(text) || /\b(?:daily|weekly|every|once|twice|weekends?|on demand|always|never)\b/.test(text),
  ],
  polar: [
    polar,
    (text, query) => {
      const predicate = polar(query);
      const requestedObject = query.split(predicate)[1]?.match(/^\s+(?:(?:the|an?|their|any|my)\s+)?([a-z-]+)\b/)?.[1];
      // Weak grammatical heuristic: constrain concrete objects after the
      // predicate, not recipients, infinitives, or temporal conditions.
      if (!predicate.test(text)) return false;
      if (!requestedObject || /^(?:to|for|by|from|at|if|when|that|not|in|on|with|without)$/.test(requestedObject)) return true;
      return text.split(/[^a-z-]+/).some(t => t.replace(/s$/, '') === requestedObject.replace(/s$/, ''));
    },
  ],
};

const MODIFIER = {
  price: [
    /\bpark(?:ing)?\b/, /\b(?:membership|join(?:ing)?|dues)\b/, /\b(?:budget|appropriation)\b/,
    /\b(?:deliver(?:y|ies)|shipping|postage)\b/, /\b(?:refund\w*|reimburs\w*)\b/, /\b(?:deposit|down payment)\b/,
  ],
  schedule: [
    /\bopen(?:s|ing)?\b/, /\b(?:lunch|midday)\b/, /\bclos(?:e|es|ing|ure)\b/,
    /\b(?:depart\w*|leav\w*)\b/, /\barriv\w*\b/, /\b(?:deadline|due date)\b/, /\b(?:renew\w*|expir\w*)\b/,
  ],
};

function answerFrame(query) {
  const text = fold(query);
  return Object.entries(FRAME).find(([, [ask]]) => typeof ask === 'function' ? ask(text) : ask.test(text))?.[0];
}

function supplies(frame, query, content, matchModifier) {
  const [, evidence, original] = FRAME[frame];
  const question = fold(query);
  const modifiers = matchModifier ? (MODIFIER[frame] ?? []).filter(re => re.test(question)) : [];
  // Keep the value and any predicate constraint in the same clause, not
  // anywhere in the retrieval set. Preserve decimal points and clock times.
  return content.split(/[;!?\n]+|(?<!\d)\.(?:\s+|$)|\.(?=\s+[A-Z])/u).some(clause => {
    const text = fold(clause);
    return (typeof evidence === 'function' ? evidence(text, question) : evidence.test(text)) && (!original || original.test(clause))
      && modifiers.every(re => re.test(text));
  });
}

export const ANSWER_FRAMES = Object.freeze(Object.keys(FRAME));
export function applyAnswerShape(candidates, query, { frames, matchModifier = false }) {
  if (!candidates.length || candidates.some(c => c.retrieval?.channels?.includes('exact_id'))) return candidates;
  const frame = answerFrame(query);
  // Compound questions and unknown constructions do not justify a veto.
  if (!frame || !frames.includes(frame) || /\b(?:and|or|et|oder)\s+(?:what|where|when|who|how|which|quel|qui|wann|wo)\b/.test(fold(query))) return candidates;
  // Veto the whole list only when no canonical candidate supplies a value;
  // otherwise leave rank/order/multi-fact retrieval alone.
  return candidates.some(c => supplies(frame, query, c.content ?? '', matchModifier)) ? candidates : [];
}
