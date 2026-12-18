/**
 * Pure-JS Constraint Matcher, Temporal Reasoner and Conflict Resolver for the
 * isolated Structured CE experiment. No imports, no I/O, no model calls and no
 * mutable global state. It consumes only the query string and the already
 * authorized, canonically hydrated candidate objects returned by retrieval:
 * candidate content plus runtime metadata fields that are actually present
 * (e.g. valid_from / expires_at). It never reads gold labels, annotations,
 * fixture metadata, IDs (except the retrieval exact_id channel marker),
 * versions, sources or discarded candidate indices. Diagnostics contain only
 * counts, category names and booleans.
 */

export const STRUCTURED_ANALYSIS_FORMAT = 'shared-memory-structured-answerability-analysis-v1';

const fold = text => String(text ?? '').normalize('NFKD').replace(/\p{M}/gu, '')
  .replace(/ß/g, 'ss').toLowerCase().replace(/[’']/g, ' ');
const TOKEN_RE = /[\p{L}\p{N}]+/gu;

const PHRASE_ALIASES = [
  [/\bstandard\s+visit\b/g, 'standard'],
  [/\bvisita\s+standard\b/g, 'standard'],
  [/\bvisite\s+standard\b/g, 'standard'],
  [/\bvisita\s+estandar\b/g, 'standard'],
  [/\bstandardbesuch\b/g, 'standard'],
  [/\bstandard\s+admission\b/g, 'standard'],
  [/\bcold\s+room\b/g, 'coldroom'],
  [/\bcella\s+frigorifera\b/g, 'coldroom'],
  [/\bchambre\s+froide\b/g, 'coldroom'],
  [/\bcamara\s+fria\b/g, 'coldroom'],
  [/\bkuhlkammer\b/g, 'coldroom'],
  [/\bguided\s+tour\b/g, 'guidedtour'],
  [/\bvisita\s+guidata\b/g, 'guidedtour'],
  [/\bvisite\s+guidee\b/g, 'guidedtour'],
  [/\bvisita\s+guiada\b/g, 'guidedtour'],
  [/\bfuhrung\b/g, 'guidedtour'],
  [/\bde\s+la\s+tour\b/g, 'tower'],
  [/\bla\s+tour\b/g, 'tower'],
  [/\bopen\s+flames\b/g, 'openflame'],
  [/\bfiamme\s+libere\b/g, 'openflame'],
  [/\bflammes\s+nues\b/g, 'openflame'],
  [/\bllamas\s+abiertas\b/g, 'openflame'],
  [/\boffene\s+flammen\b/g, 'openflame'],
  [/\bglass\s+bottles?\b/g, 'glassbottle'],
  [/\bbottiglie\s+di\s+vetro\b/g, 'glassbottle'],
  [/\bbouteilles\s+en\s+verre\b/g, 'glassbottle'],
  [/\bbotellas?\s+de\s+vidrio\b/g, 'glassbottle'],
  [/\bglasflaschen\b/g, 'glassbottle'],
  [/\bhow\s+long\b/g, 'duration'],
  [/\bquanto\s+dura\b/g, 'duration'],
  [/\bcombien\s+de\s+temps\b/g, 'duration'],
  [/\bcuanto\s+dura\b/g, 'duration'],
  [/\bwie\s+lange\b/g, 'duration'],
  [/\bmain\s+gate\b/g, 'main gate'],
  [/\bcancello\s+principale\b/g, 'main gate'],
  [/\bportail\s+principal\b/g, 'main gate'],
  [/\bpuerta\s+principal\b/g, 'main gate'],
  [/\bhaupttor\b/g, 'main gate'],
];

const CONCEPT_WORDS = {
  visit: ['visit', 'visita', 'visite', 'visitas', 'besuch'],
  price: ['price', 'prezzo', 'prezzi', 'prix', 'precio', 'precios', 'preis'],
  cost: ['cost', 'costs', 'costa', 'costano', 'coute', 'coutent', 'cuesta', 'cuestan', 'kostet', 'kosten', 'coste'],
  fee: ['fee', 'fees', 'tariffa', 'tariffe', 'tarif', 'tarifs', 'tarifa', 'tarifas', 'gebuhr', 'parkgebuhr'],
  charge: ['charge', 'charges', 'pay', 'pays', 'paid'],
  parking: ['parking', 'parcheggio', 'parcheggi', 'stationnement', 'estacionamiento', 'parken', 'parkplatz'],
  delivery: ['delivery', 'consegna', 'consegne', 'livraison', 'entrega', 'entregas', 'lieferung'],
  euro: ['euro', 'euros', 'eur'],
  dollar: ['dollar', 'dollars', 'dolares', 'dolar', 'dollari'],
  pound: ['pound', 'pounds', 'gbp', 'sterline', 'livres'],
  hours: ['hours', 'orari', 'orario', 'horaires', 'horario', 'offnungszeiten', 'horas'],
  opening: ['opening', 'apertura', 'ouverture', 'opens', 'open'],
  monday: ['monday', 'mondays', 'lunedi', 'lundi', 'lunes', 'montag'],
  tuesday: ['tuesday', 'tuesdays', 'martedi', 'mardi', 'martes', 'dienstag'],
  wednesday: ['wednesday', 'wednesdays', 'mercoledi', 'mercredi', 'miercoles', 'mittwoch'],
  thursday: ['thursday', 'thursdays', 'giovedi', 'jeudi', 'jueves', 'donnerstag'],
  friday: ['friday', 'fridays', 'venerdi', 'vendredi', 'viernes', 'freitag'],
  saturday: ['saturday', 'saturdays', 'sabato', 'samedi', 'sabado', 'samstag'],
  sunday: ['sunday', 'sundays', 'domenica', 'dimanche', 'domingo', 'sonntag', 'sonntags'],
  night: ['night', 'nightly', 'notturna', 'notturni', 'notturne', 'notte', 'nocturne', 'nocturnes', 'nocturno', 'nocturna', 'noche', 'nacht', 'nachtlich', 'nachtlichen', 'nachtliche'],
  private: ['private', 'privato', 'privata', 'prive', 'privada', 'privado', 'privat'],
  group: ['group', 'groups', 'gruppo', 'gruppi', 'gruppen', 'groupe', 'groupes', 'grupo', 'grupos'],
  guidedtour: ['guidedtour', 'tour', 'tours', 'fuhrung'],
  tower: ['tower', 'towers', 'torre', 'torri', 'turm', 'turme'],
  height: ['height', 'heights', 'tall', 'high', 'hauteur', 'altura', 'altezza', 'hohe', 'hoch', 'hoher', 'alta', 'alto'],
  meter: ['meter', 'meters', 'metre', 'metres', 'metri', 'metro', 'metros', 'metern'],
  foot: ['foot', 'feet', 'ft', 'piedi', 'pied', 'pieds', 'pies', 'fuss', 'fusses'],
  temperature: ['temperature', 'temperatura', 'temperatur'],
  coldroom: ['coldroom', 'kuhlkammer', 'cella frigorifera', 'chambre froide', 'camara fria'],
  celsius: ['celsius', 'centigradi', 'centigrade', 'centigrados'],
  fahrenheit: ['fahrenheit'],
  degree: ['degree', 'degrees', 'gradi', 'grados', 'degres', 'grad', 'grade'],
  condition: ['condition', 'conditions', 'condizione', 'condizioni', 'condicion', 'condiciones', 'bedingung', 'bedingungen'],
  visitor: ['visitor', 'visitors', 'visitatori', 'visiteurs', 'visitantes', 'besucher', 'besucherinnen'],
  access: ['access', 'accesso', 'acceder', 'acceso', 'betreten', 'accedere'],
  guide: ['guide', 'guides', 'guida', 'guia', 'furher'],
  without: ['without', 'senza', 'sans', 'sin', 'ohne'],
  only: ['only', 'solely', 'solo', 'soltanto', 'seulement', 'unicamente', 'nur', 'ausschliesslich'],
  allow: ['allow', 'allowed', 'allows', 'permitted', 'permit', 'permits', 'ammesse', 'ammessi', 'ammesso', 'autorise', 'autorisee', 'autorisees', 'autorises', 'permite', 'permitidas', 'permitidos', 'erlaubt', 'erlauben', 'zugelassen'],
  openflame: ['openflame', 'flammen', 'flamme'],
  glassbottle: ['glassbottle', 'glasflaschen'],
  standard: ['standard', 'standardbesuch'],
  color: ['color', 'colour', 'colore', 'couleur', 'farbe', 'colores'],
  main: ['main', 'principale', 'principal', 'haupt'],
  gate: ['gate', 'cancello', 'portail', 'puerta', 'haupttor'],
  booking: ['booking', 'prenotazione', 'reservation', 'reserva', 'buchung'],
  email: ['email', 'emails', 'courriel', 'correo', 'mail'],
  address: ['address', 'indirizzo', 'adresse', 'direccion', 'anschrift'],
  manager: ['manager', 'managed', 'director', 'direttore', 'directeur', 'gerente', 'leitung', 'leiter'],
  founded: ['founded', 'found', 'fondato', 'fonde', 'fundado', 'gegrundet', 'grundung'],
  power: ['power', 'powered', 'electricity', 'electric', 'energy', 'energia', 'electricite', 'electricidad', 'strom', 'energie'],
  solar: ['solar', 'solare', 'solaire', 'sonne'],
  shuttle: ['shuttle', 'shuttles', 'navetta', 'navette', 'lanzadera', 'lanzaderas'],
  frequency: ['frequency', 'frequenza', 'frequence', 'frecuencia', 'haufigkeit'],
  duration: ['duration', 'last', 'lasts', 'dura', 'dure', 'dauert', 'durer', 'duree', 'duracion', 'dauer'],
  from: ['from'],
  after: ['after'],
  before: ['before'],
  previously: ['previously', 'formerly', 'precedentemente', 'prima', 'autrefois', 'auparavant', 'anteriormente', 'antes', 'fruher', 'damals', 'ehemals'],
  current: ['current', 'currently', 'now', 'present', 'today', 'attuale', 'attualmente', 'adesso', 'ora', 'actuel', 'actuellement', 'maintenant', 'actual', 'actualmente', 'ahora', 'aktuell', 'aktuelle', 'aktuellen', 'derzeit', 'jetzt'],
  change: ['change', 'cambiamento', 'changement', 'cambio', 'anderung', 'used'],
  parkingFee: ['parkingfee'],
  distance: ['distance'],
};

const SYN = new Map();
for (const [concept, words] of Object.entries(CONCEPT_WORDS)) {
  for (const word of words) SYN.set(fold(word), concept);
}

const STOP = new Set(`
a an the and or but of to for from in on at by with without into onto as is are was were be been being am
do does did done can could may might must should will would shall have has had having i you he she it we they
me my your our their his her its this that these those there here what which who whom whose where when why how
much many long often kind name tell hey please about over under between after before during each every per
un una uno di del della delle degli dei da dal dalla dalle in con su per tra fra e ed o ma che chi come dove quando quanto quanti quante
quale quali cosa si il lo la i gli le al alla allo ai agli nel nella nelle nello non piu anche sono essere puo possono deve devono ha hanno viene vengono
le la les un une des du de et ou mais que qui quoi comment combien quand ou pourquoi est sont avec pour dans sur sous entre peut peuvent doit doivent ont
el la los las un una unos unas de del en con por para que quien como cuanto cuanta cuantos cuantas cuando donde porque es son puede pueden debe deben ha han esta estan
der die das den dem des ein eine einen einem einer und oder aber wie viel viele was wer wo wann warum mit fur von zu im in am auf bei ist sind hat haben kann konnen darf durfen muss mussen wird werden wurde wurden unter ins aus vom zum zur
ils elles on chaque cada ogni trova adesso liegt set sets
qual quel quelle quels quelles lequel laquelle
cual cuales quien quienes
welche welcher welches wessen
under what
for per pour para
hallo ciao bonjour hola
current currently now present today attuale attualmente adesso ora actuel actuellement maintenant actual actualmente ahora aktuell aktuelle aktuellen derzeit jetzt
past previously formerly before after change used
precedentemente prima autrefois auparavant anteriormente antes fruher damals ehemals
cambiamento changement cambio anderung
only solely solo soltanto seulement unicamente nur ausschliesslich
without senza sans sin ohne
not no never non pas kein keine keinen nicht sin nunca jamais
also too very just then than
at to
address email
is it
`.split(/\s+/).filter(Boolean));

const FRAME_CUES = {
  price: new Set(['price', 'cost', 'fee', 'charge', 'pay']),
  hours: new Set(['hours', 'opening']),
  dimension: new Set(['height']),
  temperature: new Set(['temperature']),
  duration: new Set(['duration']),
  frequency: new Set(['frequency']),
  count: new Set([]),
  person: new Set(['manager']),
  color: new Set(['color']),
  contact: new Set(['email', 'address', 'booking']),
  originDate: new Set(['founded']),
  power: new Set(['power']),
  condition: new Set(['condition', 'visitor', 'access', 'allow', 'only']),
  polar: new Set(['allow', 'visitor', 'access', 'only', 'without']),
  acceptance: new Set(['visitor', 'access', 'allow']),
  loan: new Set(['visitor', 'access', 'allow']),
  keyword: new Set(),
  unknown: new Set(),
};

const UNIT_CONCEPTS = new Set(['euro', 'dollar', 'pound', 'meter', 'foot', 'celsius', 'fahrenheit',
  'minute', 'hour', 'day', 'week', 'month', 'year', 'second', 'percent']);
const UNIT_CLASS = {
  euro: ['currency', 'euro'], dollar: ['currency', 'dollar'], pound: ['currency', 'pound'],
  meter: ['length', 'meter'], foot: ['length', 'foot'],
  celsius: ['temperature', 'celsius'], fahrenheit: ['temperature', 'fahrenheit'],
  second: ['time', 'second'], minute: ['time', 'minute'], hour: ['time', 'hour'],
  day: ['time', 'day'], week: ['time', 'week'], month: ['time', 'month'], year: ['time', 'year'],
  percent: ['percent', 'percent'],
};
const EXTRA_UNIT_WORDS = {
  minute: ['minute', 'minutes', 'min', 'minuti', 'minuto', 'minuten', 'minutos'],
  hour: ['hour', 'hours', 'ore', 'ora', 'heure', 'heures', 'hora', 'horas', 'stunde', 'stunden'],
  day: ['day', 'days', 'giorno', 'giorni', 'jour', 'jours', 'dia', 'dias', 'tag', 'tage'],
  week: ['week', 'weeks', 'settimana', 'settimane', 'semaine', 'semaines', 'semana', 'semanas', 'woche', 'wochen'],
  month: ['month', 'months', 'mese', 'mesi', 'mois', 'mes', 'meses', 'monat', 'monate'],
  year: ['year', 'years', 'anno', 'anni', 'annee', 'ans', 'ano', 'anos', 'jahr', 'jahre'],
  second: ['second', 'seconds', 'secondi', 'seconde', 'secondes', 'segundo', 'segundos', 'sekunde', 'sekunden'],
  percent: ['percent', 'percentage', 'prozent', 'por ciento'],
};
for (const [unit, words] of Object.entries(EXTRA_UNIT_WORDS)) {
  for (const word of words) {
    const folded = fold(word);
    if (!SYN.has(folded)) SYN.set(folded, unit);
  }
}

const QUESTION_START = new Set(['what', 'which', 'who', 'whom', 'whose', 'where', 'when', 'why', 'how', 'does', 'do', 'did',
  'is', 'are', 'was', 'were', 'can', 'could', 'may', 'might', 'must', 'should', 'will', 'would', 'hey', 'tell', 'please',
  'cosa', 'come', 'dove', 'quando', 'quale', 'quali', 'quanto', 'quanta', 'quanti', 'quante', 'chi', 'qual', 'quel', 'quelle',
  'combien', 'comment', 'pourquoi', 'quand', 'est', 'sont', 'cuanto', 'cuanta', 'cuantos', 'cuantas', 'que', 'quien', 'quienes',
  'como', 'donde', 'cual', 'cuales', 'wie', 'was', 'wer', 'wo', 'wann', 'warum', 'ist', 'sind', 'kann', 'konnen', 'darf', 'hat',
  'haben', 'welche', 'welcher', 'welches', 'wessen', 'unter', 'a', 'are', 'können']);

const ALWAYS_STOP_CONCEPTS = new Set(['be', 'have', 'do', 'can', 'will', 'would', 'should', 'may', 'might', 'tell', 'please']);

function singularize(token) {
  if (token.length <= 3 || token.endsWith('ss') || token.endsWith('us') || token.endsWith('is')) return token;
  if (token.endsWith('ies') && token.length > 4) return `${token.slice(0, -3)}y`;
  if (token.endsWith('es') && /(?:s|x|z|ch|sh)es$/.test(token)) return token.slice(0, -2);
  if (token.endsWith('s')) return token.slice(0, -1);
  return token;
}

function normalizeToken(raw) {
  if (SYN.has(raw)) return SYN.get(raw);
  const base = singularize(raw);
  if (SYN.has(base)) return SYN.get(base);
  return base;
}

function foldPhrases(text) {
  let folded = fold(text);
  for (const [re, replacement] of PHRASE_ALIASES) folded = folded.replace(re, replacement);
  return folded;
}

function tokenize(text) {
  const folded = foldPhrases(text);
  const out = [];
  for (const match of folded.matchAll(TOKEN_RE)) {
    const raw = match[0];
    if (!raw || raw.length < 2 || STOP.has(raw)) continue;
    if (/^\d+$/.test(raw)) continue;
    const concept = normalizeToken(raw);
    if (!concept || STOP.has(concept)) continue;
    out.push(concept);
  }
  return out;
}

function oneEdit(a, b) {
  if (Math.abs(a.length - b.length) > 1) return false;
  if (a === b) return true;
  let i = 0, j = 0, edits = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) { i++; j++; continue; }
    if (++edits > 1) return false;
    if (a.length === b.length) { i++; j++; } else if (a.length > b.length) i++; else j++;
  }
  if (i < a.length || j < b.length) edits++;
  return edits <= 1;
}

function conceptInSet(wanted, set) {
  if (set.has(wanted)) return true;
  if (wanted.length < 5 || /\d/.test(wanted)) return false;
  for (const word of set) {
    if (word.length >= 5 && !/\d/.test(word) && oneEdit(wanted, word)) return true;
  }
  return false;
}

function conceptsOf(text) { return new Set(tokenize(text)); }

function properAnchors(text) {
  const source = String(text ?? '').replace(/[’']/g, ' ');
  const words = [...source.matchAll(/[\p{L}][\p{L}\p{N}-]*/gu)].flatMap(m => m[0].split('-').filter(Boolean));
  const anchors = [];
  for (let i = 0; i < words.length; i++) {
    const raw = words[i];
    if (raw[0] !== raw[0].toUpperCase() || raw[0] === raw[0].toLowerCase()) continue;
    const lower = fold(raw);
    if (lower.length < 2 || STOP.has(lower) || QUESTION_START.has(lower) || ALWAYS_STOP_CONCEPTS.has(lower)) continue;
    if (SYN.has(lower) || SYN.has(singularize(lower))) continue;
    if (i === 0 && QUESTION_START.has(lower)) continue;
    if (!anchors.includes(lower)) anchors.push(lower);
  }
  return anchors;
}

function anchorTokensOf(content) {
  const raw = new Set();
  const folded = fold(content);
  for (const match of folded.matchAll(TOKEN_RE)) raw.add(match[0]);
  const concepts = new Set(tokenize(content));
  return { raw, concepts };
}

function anchorMatch(anchor, tokens) {
  if (tokens.raw.has(anchor)) return true;
  const mapped = tokenize(anchor);
  if (mapped.length && (tokens.concepts.has(mapped[0]) || tokens.raw.has(mapped[0]))) return true;
  if (anchor.length < 5) return false;
  for (const word of tokens.raw) if (word.length >= 5 && !/\d/.test(word) && oneEdit(anchor, word)) return true;
  for (const word of tokens.concepts) if (word.length >= 5 && !/\d/.test(word) && oneEdit(anchor, word)) return true;
  return false;
}

function anchorCoverage(anchors, content) {
  if (!anchors.length) return 0;
  const tokens = anchorTokensOf(content);
  let matched = 0;
  for (const anchor of anchors) if (anchorMatch(anchor, tokens)) matched++;
  return matched / anchors.length;
}

function extractQueryUnits(folded, frame) {
  const wantedClass = { price: 'currency', dimension: 'length', temperature: 'temperature', duration: 'time', frequency: 'time' }[frame] ?? null;
  if (!wantedClass) return [];
  const units = [];
  for (const match of folded.matchAll(TOKEN_RE)) {
    const raw = match[0];
    const concept = normalizeToken(raw);
    const spec = UNIT_CLASS[concept];
    if (!spec || spec[0] !== wantedClass) continue;
    if (!units.some(u => u.unit === spec[1])) units.push({ class: spec[0], unit: spec[1] });
  }
  return units;
}

export function detectFrame(text) {
  const f = fold(text);
  if (/\b(?:price|prices?|cost|costs?|fee|fees?|fare|charge|pay|how\s+much|prezzo|prezzi|costo|costi|costa|costano|tariffa|tariffe|combien\s+coute?|coute|couter|prix|tarif|tarifs|precio|precios|cuesta|cuestan|tarifa|tarifas|wie\s+viel|kostet|kosten|preis|gebuhr|parkgebuhr)\b/u.test(f)) return 'price';
  if (/\b(?:temperature|temperatur|temperatura|degrees?|celsius|fahrenheit|gradi|grados|degres)\b/u.test(f)) return 'temperature';
  if (/\b(?:how\s+long|duration|lasts?|quanto\s+dura|combien\s+de\s+temps|cuanto\s+dura|wie\s+lange|duree|duracion|dauer)\b/u.test(f)) return 'duration';
  if (/\b(?:how\s+tall|how\s+high|height|hauteur|altura|altezza|hohe|tall|high|tower|torre|turm|alta|alto|hoch)\b/u.test(f)) return 'dimension';
  if (/\b(?:how\s+often|frequency|frequenza|frequence|frecuencia|haufigkeit|wie\s+oft)\b/u.test(f)) return 'frequency';
  if (/\b(?:opening\s+hours|hours?|opens|orari|orario|apertura|horaires?|ouverture|horario|offnungszeiten|oeffnungszeiten|when\s+.*\s+open)\b/u.test(f)) return 'hours';
  if (/\b(?:how\s+many|count|number\s+of|quanti|quante|quantita|combien\s+de|nombre\s+de|cuantos|cuantas|cantidad|wie\s+viele|anzahl)\b/u.test(f)) return 'count';
  if (/\b(?:who|managed\s+by|manager|director|chi|direttore|qui\s+est|directeur|quien|gerente|wer\s+ist|leitung|leiter)\b/u.test(f)) return 'person';
  if (/\b(?:email|e\s+mail|courriel|correo|phone|telephone|telefono|telefon|fax)\b/u.test(f)) return 'contact';
  if (/\b(?:street\s+address|address|indirizzo|adresse|direccion|anschrift|strasse|postal)\b/u.test(f)) return 'address';
  if (/\b(?:where|located|location|dove|ou\s+se\s+trouve|ou\s+est|donde|wo\s+ist)\b/u.test(f)) return 'location';
  if (/\b(?:what\s+colou?r|which\s+colou?r|colou?r|colore|couleur|farbe)\b/u.test(f)) return 'color';
  if (/\b(?:founded|founding|foundation|fondazione|fondation|fundacion|grundung|gegrundet|when\s+was\s+.*\s+built)\b/u.test(f)) return 'originDate';
  if (/\b(?:electricity|electric|power|energy|energia|electricite|electricidad|strom|energie|powered)\b/u.test(f)) return 'power';
  if (/\b(?:condition|conditions|requirement|requirements|condizioni|condizione|condicion|condiciones|bedingung|bedingungen)\b/u.test(f)) return 'condition';
  if (/\b(?:donations?|accepts?|accept|accepted|donazioni|dons|donaciones|spenden)\b/u.test(f)) return 'acceptance';
  if (/\b(?:borrow|lend|loan|prestito|preter|pret|prestamo|ausleihen|leihen)\b/u.test(f)) return 'loan';
  const trimmed = f.trim().replace(/^[¿¡]+/, '');
  if (/^(?:can|could|does|do|is|are|has|have|will|would|may|must|should|did|puoi|posso|puo|puedo|puede|podemos|peux|peut|darf|kann|konnen|ist|sind|hat|haben|ammess\w*|sono|sind|are|est|sont|estan)\b/u.test(trimmed)
    || /\b(?:allowed|permitted|ammess\w*|autorise\w*|permitid[oa]s?|erlaubt)\b/u.test(f)) return 'polar';
  if (/\b(?:what|which|how|why|where|when|who|cosa|che|quale|qual|come|perche|cual|porque|was|welche|wer|warum)\b/u.test(f)) return 'keyword';
  return 'keyword';
}

function queryTime(text) {
  const f = fold(text);
  const yearMatch = f.match(/\b(19\d{2}|20\d{2})\b/);
  const year = yearMatch ? Number(yearMatch[1]) : null;
  const past = /\b(?:before\s+the\s+change|formerly|previously|used\s+to|former|in\s+the\s+past|old\s+value|autrefois|auparavant|avant\s+le\s+changement|precedentemente|prima\s+del\s+cambiamento|in\s+precedenza|antes\s+del\s+cambio|anteriormente|fruher|vor\s+der\s+anderung|damals|ehemals)\b/u.test(f);
  const current = /\b(?:current(?:ly)?|now|at\s+present|still|today|attual\w*|adesso|ora|actuel\w*|maintenant|actual\w*|ahora|aktuell\w*|derzeit|jetzt)\b/u.test(f);
  const required = past && !current ? 'past' : (year !== null ? 'window' : 'current');
  return { required, year, past, current, explicitPast: past, explicitCurrent: current };
}

function queryScope(folded) {
  const without = /\b(?:without|senza|sans|sin|ohne)\b/u.test(folded);
  const negation = /\b(?:not|no|never|without|non|pas|kein\w*|nicht|sin|nunca|jamais|senza|ohne)\b/u.test(folded);
  const restriction = /\b(?:only|solely|just|solo|soltanto|seulement|unicamente|nur|ausschliesslich|only\s+when|only\s+with)\b/u.test(folded);
  return { without, negation, restriction };
}

function segmentsOf(content) {
  const text = String(content ?? '');
  const parts = text.split(/[;!?\n]+|(?<!\d)\.(?:\s+|$)/u).map(s => s.trim()).filter(Boolean);
  return parts.length ? parts : [text];
}

const PAST_MARKER = /\b(?:formerly|previously|used\s+to|before\s+the\s+change|in\s+the\s+past|no\s+longer|autrefois|auparavant|precedentemente|prima\s+del\s+cambiamento|in\s+precedenza|antes\s+del\s+cambio|anteriormente|fruher|damals|ehemals|vor\s+der\s+anderung)\b/u;
const CURRENT_MARKER = /\b(?:now|currently|current|at\s+present|still|today|adesso|attualmente|ora|maintenant|actuellement|ahora|actualmente|jetzt|derzeit|aktuell\w*)\b/u;
const NEGATION_CUE = /\b(?:not|no|never|without|refuse[sd]?|prohibit\w*|forbid\w*|cannot|isn't|aren't|doesn't|don't|non|pas|kein\w*|nicht|sin|nunca|jamais|senza|ohne)\b/u;
const RESTRICTION_CUE = /\b(?:only|except|outside|unless|never|limited|requires?|required|must)\b/u;
const CONDITION_CUE = /\b(?:only|unless|if|when|requires?|required|provided|allowed\s+only)\b/u;

const MONEY_RE = /(?:\d+(?:[.,]\d+)?\s*(?:euros?|eur|dollars?|usd|pounds?|gbp|yen|yuan)\b|[$€£]\s*\d+(?:[.,]\d+)?)/gi;
const FREE_RE = /\b(?:free\s+of\s+charge|complimentary|no\s+charge|no\s+cost|free|gratis|gratuit\w*)\b/u;
const LENGTH_RE = /\b\d+(?:[.,]\d+)?\s*(?:kilometers?|kilometres?|km|centimeters?|centimetres?|cm|millimeters?|mm|meters?|metres?|metri|metro|metros?|metern|feet|foot|ft|piedi|pieds?|pies|fuss|fusses?)\b/giu;
const TEMP_RE = /\b-?\d+(?:[.,]\d+)?\s*(?:degrees?\s*)?(?:celsius|centigrade|centigradi|centigrados|fahrenheit|°c|°f|grad\s*celsius|grados?\s*celsius|gradi)\b/giu;
const DURATION_RE = /\b\d+(?:[.,]\d+)?\s*(?:seconds?|secondi|secondes?|segundos?|sekunden?|minutes?|minuti|minuten|minutos?|min|hours?|ore|heures?|horas?|stunden?|days?|giorni|jours?|dias?|tage?|weeks?|settimane|semaines?|semanas?|wochen?|months?|mesi|mois|meses?|monate?|years?|anni|ans?|anos?|jahre?)\b/giu;
const FREQUENCY_RE = /\b(?:every\s+\d+\s+(?:seconds?|minutes?|hours?|days?|weeks?|minuti|minuten|minutos?|ore|heures?|horas?|stunden?)|daily|weekly|monthly|twice\s+(?:a|per)\s+\w+|once\s+(?:a|per)\s+\w+|ogni\s+\d+\s+\w+|jede\s+\d+\s+\w+|cada\s+\d+\s+\w+)\b/iu;
const CLOCK_RE = /\b\d{1,2}[:h]\d{2}\b/gu;
const YEAR_RE = /\b(?:1[5-9]\d{2}|20\d{2})\b/u;
const EMAIL_RE = /[\w.+-]+@[\w.-]+\.[a-z]{2,}/iu;
const PHONE_RE = /(?:\+?\d[\s().-]*){7,15}\b/u;
const PERSON_NAME_RE = /\b\p{Lu}[\p{Ll}'’-]+\s+\p{Lu}[\p{Ll}'’-]+\b/u;
const COLOR_RE = /\b(?:amber|cobalt(?:\s+blue)?|dark\s+green|grey|gray|ochre|red|silver|white|black|blue|green|yellow|orange|purple|violet|brown|pink|gold|beige|bianco|nero|rosso|verde|blu|giallo|rosa|noir|blanc|rouge|vert|bleu|jaune|negro|blanco|rojo|azul|amarillo|schwarz|weiss|gelb|braun)\b/iu;
const STREET_RE = /\b(?:street|lane|road|avenue|boulevard|rue|via|viale|piazza|calle|avenida|plaza|strasse|way|close|rise|mews|terrace)\b/iu;

function numberPart(text) {
  const m = text.match(/-?\d+(?:[.,]\d+)?/);
  return m ? m[0].replace(',', '.') : '';
}

function currencyUnit(text) {
  const f = fold(text);
  if (/\b(?:euro|euros|eur)\b|€/u.test(f)) return 'euro';
  if (/\b(?:dollar|dollars|usd)\b|\$/u.test(f)) return 'dollar';
  if (/\b(?:pound|pounds|gbp)\b|£/u.test(f)) return 'pound';
  if (/\byen\b/u.test(f)) return 'yen';
  if (/\byuan\b/u.test(f)) return 'yuan';
  return null;
}

function lengthUnit(text) {
  const f = fold(text);
  if (/\b(?:meters?|metres?|metri|metro|metros?|metern|kilometers?|kilometres?|km|centimeters?|centimetres?|cm|millimeters?|mm)\b/u.test(f)) return 'meter';
  if (/\b(?:feet|foot|ft|piedi|pieds?|pies|fuss|fusses?)\b/u.test(f)) return 'foot';
  return null;
}

function tempUnit(text) {
  const f = fold(text);
  if (/fahrenheit|°f/u.test(f)) return 'fahrenheit';
  if (/celsius|centigrade|centigradi|centigrados|°c/u.test(f)) return 'celsius';
  return null;
}

function durationUnit(text) {
  const f = fold(text);
  if (/\b(?:minutes?|minuti|minuten|minutos?|min)\b/u.test(f)) return 'minute';
  if (/\b(?:hours?|ore|heures?|horas?|stunden?)\b/u.test(f)) return 'hour';
  if (/\b(?:seconds?|secondi|secondes?|segundos?|sekunden?)\b/u.test(f)) return 'second';
  if (/\b(?:days?|giorni|jours?|dias?|tage?)\b/u.test(f)) return 'day';
  if (/\b(?:weeks?|settimane|semaines?|semanas?|wochen?)\b/u.test(f)) return 'week';
  if (/\b(?:months?|mesi|mois|meses?|monate?)\b/u.test(f)) return 'month';
  if (/\b(?:years?|anni|ans?|anos?|jahre?)\b/u.test(f)) return 'year';
  return null;
}

function extractFrameValue(segment, frame, info) {
  const f = fold(segment);
  const segConcepts = conceptsOf(segment);
  const units = [];
  if (frame === 'price') {
    const matches = [...f.matchAll(MONEY_RE)].map(m => m[0]);
    const free = FREE_RE.test(f);
    if (!matches.length && !free) return { ok: false, signature: null, cue: false, units };
    const values = matches.map(m => `${numberPart(m)}${currencyUnit(m) ?? 'currency'}`).sort();
    if (free) values.push('free');
    for (const m of matches) {
      const u = currencyUnit(m);
      if (u && !units.some(x => x.unit === u)) units.push({ class: 'currency', unit: u });
    }
    return { ok: true, signature: [...new Set(values)].join('|'), cue: true, units };
  }
  if (frame === 'dimension') {
    const matches = [...f.matchAll(LENGTH_RE)].map(m => m[0]);
    if (!matches.length) return { ok: false, signature: null, cue: false, units };
    const values = matches.map(m => `${numberPart(m)}${lengthUnit(m) ?? 'length'}`).sort();
    for (const m of matches) {
      const u = lengthUnit(m);
      if (u && !units.some(x => x.unit === u)) units.push({ class: 'length', unit: u });
    }
    return { ok: true, signature: [...new Set(values)].join('|'), cue: true, units };
  }
  if (frame === 'temperature') {
    const matches = [...f.matchAll(TEMP_RE)].map(m => m[0]);
    if (!matches.length) return { ok: false, signature: null, cue: false, units };
    const values = matches.map(m => `${numberPart(m)}${tempUnit(m) ?? 'degree'}`).sort();
    for (const m of matches) {
      const u = tempUnit(m);
      if (u && !units.some(x => x.unit === u)) units.push({ class: 'temperature', unit: u });
    }
    return { ok: true, signature: [...new Set(values)].join('|'), cue: true, units };
  }
  if (frame === 'duration') {
    const matches = [...f.matchAll(DURATION_RE)].map(m => m[0]);
    if (!matches.length) return { ok: false, signature: null, cue: false, units };
    const cue = /\b(?:last|lasts|dure|dura|dauert|duration|dauer)\b/u.test(f);
    const values = matches.map(m => `${numberPart(m)}${durationUnit(m) ?? 'time'}`).sort();
    for (const m of matches) {
      const u = durationUnit(m);
      if (u && !units.some(x => x.unit === u)) units.push({ class: 'time', unit: u });
    }
    return { ok: true, signature: [...new Set(values)].join('|'), cue, units };
  }
  if (frame === 'frequency') {
    const match = f.match(FREQUENCY_RE);
    if (!match) return { ok: false, signature: null, cue: false, units };
    return { ok: true, signature: match[0].replace(/\s+/g, ''), cue: true, units };
  }
  if (frame === 'hours') {
    const clocks = [...f.matchAll(CLOCK_RE)].map(m => m[0].replace(/h/i, ':'));
    const openCue = /\b(?:open|opens|opening|closed|closes|hours|orari|apertura|offnungszeiten|horaires|horario)\b/u.test(f);
    const dayCue = /\b(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday|weekdays?|daily|lunedi|martedi|mercoledi|giovedi|venerdi|sabato|domenica|lundi|mardi|mercredi|jeudi|vendredi|samedi|dimanche|lunes|martes|miercoles|jueves|viernes|sabado|domingo|montag|dienstag|mittwoch|donnerstag|freitag|samstag|sonntag)\b/u.test(f);
    if (!clocks.length && !(openCue && dayCue)) return { ok: false, signature: null, cue: false, units };
    const signature = clocks.length ? clocks.join('-') : 'open';
    return { ok: true, signature, cue: openCue || clocks.length > 0, units };
  }
  if (frame === 'count') {
    if (info.qualifiers.length && !info.qualifiers.every(q => conceptInSet(q, segConcepts))) {
      return { ok: false, signature: null, cue: false, units };
    }
    const numbers = [...f.matchAll(/\b\d+(?:[.,]\d+)?\b/g)].map(m => m[0]).filter(n => !/^(?:1[5-9]\d{2}|20\d{2})$/.test(n));
    if (!numbers.length) return { ok: false, signature: null, cue: false, units };
    const nounCue = /\b(?:exhibits?|reperti|objets|piezas|exponate|on\s+display)\b/u.test(f);
    return { ok: true, signature: numbers.join('|'), cue: nounCue, units };
  }
  if (frame === 'person') {
    const role = /\b(?:managed\s+by|manager|director|leitung|direttore|directeur|gerente|founder|owner)\b/u.test(f);
    const names = [...segment.matchAll(new RegExp(PERSON_NAME_RE.source, 'gu'))].map(match => match[0]);
    const name = names.at(-1);
    if (!role || !name) return { ok: false, signature: null, cue: false, units };
    return { ok: true, signature: fold(name), cue: true, units };
  }
  if (frame === 'contact') {
    const match = f.match(EMAIL_RE) ?? f.match(PHONE_RE);
    if (!match) return { ok: false, signature: null, cue: false, units };
    return { ok: true, signature: match[0], cue: true, units };
  }
  if (frame === 'color') {
    if (/\d/.test(f)) { /* color words still valid */ }
    const match = segment.match(COLOR_RE);
    if (!match) return { ok: false, signature: null, cue: false, units };
    return { ok: true, signature: fold(match[0]).replace(/\s+/g, ''), cue: true, units };
  }
  if (frame === 'originDate') {
    const year = f.match(YEAR_RE)?.[0];
    if (!year || !/\b(?:founded|formed|built|constructed|established|fondato|fonde|fundado|gegrundet)\b/u.test(f)) return { ok: false, signature: null, cue: false, units };
    return { ok: true, signature: year, cue: true, units };
  }
  if (frame === 'location' || frame === 'address') {
    const cue = STREET_RE.test(f) || /\b(?:located|situated|entrance|address|indirizzo|adresse|direccion|strasse)\b/u.test(f);
    if (!cue) return { ok: false, signature: null, cue: false, units };
    return { ok: true, signature: f.trim(), cue: true, units };
  }
  if (frame === 'power') {
    const cue = /\b(?:solar|panels?|generator|diesel|battery|batteries|turbine|electric\w*|power(?:ed)?|suppl(?:y|ies)|mains|grid|energia|strom)\b/u.test(f);
    if (!cue) return { ok: false, signature: null, cue: false, units };
    return { ok: true, signature: f.trim(), cue: true, units };
  }
  if (frame === 'condition') {
    const cue = CONDITION_CUE.test(f);
    const detail = /\b(?:only|when|if|unless|with|above|below|guide|guida|guide|guia)\b/u.test(f);
    if (!cue || !detail) return { ok: false, signature: null, cue: false, units };
    return { ok: true, signature: f.trim(), cue: true, units };
  }
  if (frame === 'polar' || frame === 'negation') {
    if (info.qualifiers.length && !info.qualifiers.every(q => conceptInSet(q, segConcepts))) {
      return { ok: false, signature: null, cue: false, units };
    }
    const cue = NEGATION_CUE.test(f) || RESTRICTION_CUE.test(f) || /\b(?:allowed|permitted|accepts?|allows?|ammess\w*|autorise\w*|permite\w*|erlaubt)\b/u.test(f);
    if (!cue) return { ok: false, signature: null, cue: false, units };
    return { ok: true, signature: f.trim(), cue: true, units };
  }
  if (frame === 'acceptance' || frame === 'loan' || frame === 'consequence') {
    const cue = /\b(?:accept\w*|allow\w*|borrow\w*|lend\w*|loan\w*|suspend\w*|refus\w*|fee|late|only|not)\b/u.test(f);
    if (!cue) return { ok: false, signature: null, cue: false, units };
    return { ok: true, signature: f.trim(), cue: true, units };
  }
  // keyword / unknown: only match when qualifiers are fully present.
  if (info.qualifiers.length && !info.qualifiers.every(q => conceptInSet(q, segConcepts))) {
    return { ok: false, signature: null, cue: false, units };
  }
  return { ok: true, signature: f.trim(), cue: false, units };
}

function windowCovers(metadata, year) {
  if (year == null) return { checked: false, match: true };
  if (!metadata || typeof metadata.valid_from !== 'string') return { checked: false, match: true };
  const endOfYear = `${year}-12-31`;
  const startOfYear = `${year}-01-01`;
  const afterStart = endOfYear >= metadata.valid_from;
  const beforeEnd = !metadata.expires_at || metadata.expires_at > startOfYear;
  return { checked: true, match: afterStart && beforeEnd };
}

const SCOPE_WORDS = new Set(['without', 'only', 'not', 'allow']);

function makePartInfo(part, inheritedAnchors, time) {
  const frame = detectFrame(part);
  const folded = fold(part);
  const anchors = [...new Set([...properAnchors(part), ...inheritedAnchors])];
  const anchorSet = new Set(anchors.flatMap(a => [a, ...tokenize(a)]));
  const units = extractQueryUnits(folded, frame);
  const rawConcepts = tokenize(part);
  const cues = FRAME_CUES[frame] ?? new Set();
  const scope = queryScope(folded);
  const qualifiers = [...new Set(rawConcepts.filter(c => !anchorSet.has(c) && !cues.has(c) &&
    !UNIT_CONCEPTS.has(c) && !SCOPE_WORDS.has(c)))];
  return { text: part, folded, frame, anchors, anchorSet, units, qualifiers, scope, time };
}

function qualifierCoverage(qualifiers, concepts) {
  if (!qualifiers.length) return { total: 0, matched: 0, coverage: 1, missing: 0 };
  let matched = 0;
  for (const q of qualifiers) if (conceptInSet(q, concepts)) matched++;
  return { total: qualifiers.length, matched, coverage: matched / qualifiers.length, missing: qualifiers.length - matched };
}

function evaluateCandidatePart(info, candidate, time) {
  const content = typeof candidate?.content === 'string' ? candidate.content : '';
  const metadata = { valid_from: candidate?.valid_from, expires_at: candidate?.expires_at };
  const segments = segmentsOf(content).map((text, index) => {
    const folded = fold(text);
    const concepts = conceptsOf(text);
    const value = extractFrameValue(text, info.frame, info);
    return {
      index, text, folded, concepts, value,
      past: PAST_MARKER.test(folded),
      current: CURRENT_MARKER.test(folded),
      qual: qualifierCoverage(info.qualifiers, concepts),
    };
  });
  const valueSegments = segments.filter(s => s.value.ok);
  const eligibleSegments = valueSegments.filter(segment => {
    if (time.required === 'past') return segment.past;
    return !segment.past || segment.current;
  });
  const choose = (list, preferEligible = false) => {
    if (!list.length) return null;
    return [...list].sort((a, b) => {
      if (preferEligible && (eligibleSegments.includes(a) !== eligibleSegments.includes(b))) return eligibleSegments.includes(a) ? -1 : 1;
      if (b.qual.matched !== a.qual.matched) return b.qual.matched - a.qual.matched;
      if (b.value.cue !== a.value.cue) return Number(b.value.cue) - Number(a.value.cue);
      return a.index - b.index;
    })[0];
  };
  const anyBest = choose(valueSegments);
  const temporalBest = choose(eligibleSegments, true);
  const frameValuePresent = !!anyBest;
  const frameCueInSegment = !!anyBest && anyBest.value.cue;
  const qual = anyBest ? anyBest.qual : { total: info.qualifiers.length, matched: 0, coverage: info.qualifiers.length ? 0 : 1, missing: info.qualifiers.length };
  const chosen = temporalBest ?? null;
  const unitChecked = info.units.length > 0;
  const candidateUnits = chosen?.value.units ?? anyBest?.value.units ?? [];
  const unitMatch = !unitChecked ? 1 : (candidateUnits.some(u => info.units.some(q => q.class === u.class && q.unit === u.unit)) ? 1 : 0);
  const unitConflict = unitChecked && !!anyBest && unitMatch === 0 ? 1 : 0;

  const scopeFolded = chosen?.folded ?? anyBest?.folded ?? '';
  const candNegation = NEGATION_CUE.test(scopeFolded);
  const candRestriction = RESTRICTION_CUE.test(scopeFolded);
  let scopeMatch = 1;
  let scopeConflict = 0;
  if (info.scope.without) {
    if (candRestriction && !candNegation) { scopeMatch = 0; scopeConflict = 1; }
    else if (!candNegation) { scopeMatch = 0; }
  } else if (info.frame === 'condition') {
    if (!(candRestriction || candNegation)) scopeMatch = 0;
  } else if (info.frame === 'polar') {
    if (!(candRestriction || candNegation || /\b(?:allowed|permitted|accepts?|allows?|ammess\w*|autorise\w*|permite\w*|erlaubt)\b/u.test(scopeFolded))) scopeMatch = 0;
  } else if (info.scope.restriction) {
    if (!(candRestriction || candNegation)) scopeMatch = 0;
  }

  const contentPastOnly = valueSegments.length > 0 && valueSegments.every(s => s.past && !s.current);
  const temporalMatch = !!temporalBest;
  const temporalMismatch = frameValuePresent && !temporalMatch ? 1 : 0;
  const window = windowCovers(metadata, time.year);
  const metadataWindowMatch = window.match ? 1 : 0;
  const metadataWindowMismatch = window.checked && !window.match ? 1 : 0;
  const anchorsCov = anchorCoverage(info.anchors, content);

  return {
    features: {
      anchorCoverage: anchorsCov,
      frameValuePresent: frameValuePresent ? 1 : 0,
      qualifierCoverage: qual.coverage,
      qualifierMissingRatio: info.qualifiers.length ? qual.missing / info.qualifiers.length : 0,
      unitConflict,
      scopeMatch,
      scopeConflict,
      frameCueInSegment: frameCueInSegment ? 1 : 0,
      temporalMatch: temporalMatch ? 1 : 0,
      temporalMismatch,
      metadataWindowMatch,
      metadataWindowMismatch,
      contentPastOnly: contentPastOnly ? 1 : 0,
    },
    signature: chosen?.value.signature ?? null,
    supportCandidate: anchorsCov >= 0.999 && frameValuePresent && frameCueInSegment &&
      qual.missing === 0 && !unitConflict && scopeMatch === 1 && scopeConflict === 0 &&
      temporalMatch && metadataWindowMismatch === 0 &&
      (chosen?.value.signature ?? '').length > 0,
    inside: { anchorCoverage: anchorsCov, frameMatch: frameValuePresent, qualifierCoverage: qual.coverage, unitMatch, unitConflict, scopeMatch, scopeConflict,
      temporalMatch: temporalMatch ? 1 : 0, temporalMismatch, metadataWindowMatch, metadataWindowMismatch, contentPastOnly: contentPastOnly ? 1 : 0 },
  };
}

export function splitQueryParts(query) {
  const rawParts = String(query).split(/\s+(?:and|e|et|y|und)\s+/iu).map(p => p.trim()).filter(Boolean);
  if (rawParts.length >= 2) {
    const frames = rawParts.map(p => detectFrame(p));
    const distinct = new Set(frames.filter(f => f !== 'keyword' && f !== 'unknown'));
    if (rawParts.length === 2 && distinct.size >= 2) return rawParts;
  }
  return [String(query)];
}

export function analyzeStructured(query, candidates) {
  if (typeof query !== 'string' || !Array.isArray(candidates)) throw new Error('INVALID_ARGUMENTS');
  const fullAnchors = properAnchors(query);
  const time = queryTime(query);
  const foldedQuery = fold(query);
  const scope = queryScope(foldedQuery);
  const parts = splitQueryParts(query).map(part => makePartInfo(part, fullAnchors, time));
  const perPart = parts.map((info, partIndex) => {
    const evaluations = candidates.map(candidate => evaluateCandidatePart(info, candidate, time));
    const signatures = new Map();
    for (const ev of evaluations) {
      if (!ev.supportCandidate || typeof ev.signature !== 'string') continue;
      if (!signatures.has(ev.signature)) signatures.set(ev.signature, 0);
      signatures.set(ev.signature, signatures.get(ev.signature) + 1);
    }
    const distinctSignatures = signatures.size;
    const supportingCount = evaluations.filter(ev => ev.supportCandidate).length;
    const conflict = distinctSignatures >= 2;
    return { info, evaluations, distinctSignatures, supportingCount, conflict, partIndex };
  });

  const queryConflict = perPart.some(p => p.conflict);
  const conflictValueCount = Math.max(0, ...perPart.map(p => p.conflict ? p.distinctSignatures : 0));
  const conflictSupportingCount = Math.max(0, ...perPart.map(p => p.conflict ? p.supportingCount : 0));
  const pairFeatures = candidates.map((_, candidateIndex) => {
    const combined = {
      anchorCoverage: 0, frameValuePresent: 0, qualifierCoverage: 0, qualifierMissingRatio: 1,
      unitConflict: 0, scopeMatch: 0, scopeConflict: 0, frameCueInSegment: 0,
      temporalMatch: 0, temporalMismatch: 0, metadataWindowMatch: 0, metadataWindowMismatch: 0, contentPastOnly: 0,
      conflictSupport: 0, inConflict: 0,
    };
    for (const part of perPart) {
      const ev = part.evaluations[candidateIndex];
      for (const [key, value] of Object.entries(ev.features)) {
        if (key === 'anchorCoverage' || key === 'qualifierCoverage') combined[key] = Math.max(combined[key], value);
        else if (key === 'qualifierMissingRatio') combined[key] = Math.min(combined[key], value);
        else combined[key] = Math.max(combined[key], value);
      }
      if (ev.supportCandidate) combined.conflictSupport = 1;
      if (part.conflict && ev.supportCandidate) combined.inConflict = 1;
    }
    return combined;
  });
  const frames = parts.map(p => p.frame);
  const qualifierCount = parts.reduce((total, p) => total + p.qualifiers.length, 0);
  const unitChecked = parts.some(p => p.units.length > 0) ? 1 : 0;
  const direct = {
    queryFrameKnown: frames.some(f => f !== 'keyword' && f !== 'unknown') ? 1 : 0,
    queryQualifierCount: Math.log1p(qualifierCount),
    queryUnitChecked: unitChecked,
    queryAnchorCount: fullAnchors.length > 0 ? 1 : 0,
    queryRequiredPast: time.required === 'past' ? 1 : 0,
    queryYearPresent: time.year !== null ? 1 : 0,
    queryHasWithout: scope.without ? 1 : 0,
    queryHasRestriction: scope.restriction || frames.includes('condition') ? 1 : 0,
    queryConflict: queryConflict ? 1 : 0,
    queryConflictValueCount: Math.min(4, conflictValueCount),
    queryConflictSupportingCount: Math.min(6, conflictSupportingCount),
    queryParts: parts.length,
  };
  const reasonCounts = {};
  for (const part of perPart) {
    for (const ev of part.evaluations) {
      if (ev.features.anchorCoverage < 0.999) reasonCounts.missing_entity = (reasonCounts.missing_entity ?? 0) + 1;
      else if (!ev.features.frameValuePresent) reasonCounts.missing_value = (reasonCounts.missing_value ?? 0) + 1;
      else if (ev.features.qualifierMissingRatio > 0) reasonCounts.missing_qualifier = (reasonCounts.missing_qualifier ?? 0) + 1;
      else if (ev.features.unitConflict) reasonCounts.unit_conflict = (reasonCounts.unit_conflict ?? 0) + 1;
      else if (ev.features.scopeConflict) reasonCounts.scope_conflict = (reasonCounts.scope_conflict ?? 0) + 1;
      else if (ev.features.temporalMismatch) reasonCounts.temporal_mismatch = (reasonCounts.temporal_mismatch ?? 0) + 1;
      else if (ev.features.metadataWindowMismatch) reasonCounts.window_mismatch = (reasonCounts.window_mismatch ?? 0) + 1;
    }
  }
  if (queryConflict) reasonCounts.conflict = conflictValueCount;
  return {
    format: STRUCTURED_ANALYSIS_FORMAT,
    query: { frames, parts: parts.length, ...direct, requiredTime: time.required, queryYear: time.year ?? null },
    pairs: pairFeatures,
    conflict: queryConflict,
    diagnostics: { reasonCounts, parts: parts.length, frames, conflict: queryConflict, distinctConflictValues: conflictValueCount, supportingConflictCandidates: conflictSupportingCount },
  };
}

export const PAIR_STRUCTURED_FEATURES = Object.freeze({
  constraint: ['anchorCoverage', 'frameValuePresent', 'qualifierCoverage', 'qualifierMissingRatio', 'unitConflict', 'scopeMatch', 'scopeConflict', 'frameCueInSegment'],
  temporal: ['temporalMatch', 'temporalMismatch', 'metadataWindowMatch', 'metadataWindowMismatch', 'contentPastOnly'],
  conflict: ['conflictSupport', 'inConflict'],
});
export const QUERY_DIRECT_STRUCTURED_FEATURES = Object.freeze({
  constraint: ['queryFrameKnown', 'queryQualifierCount', 'queryUnitChecked', 'queryAnchorCount'],
  temporal: ['queryRequiredPast', 'queryYearPresent'],
  conflict: ['queryConflict', 'queryConflictValueCount', 'queryConflictSupportingCount', 'queryParts'],
});
export const CONFLICT_RULE_REQUIRES = 'conflict';
