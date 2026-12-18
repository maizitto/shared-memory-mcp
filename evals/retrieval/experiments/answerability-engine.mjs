/**
 * Deterministic Answerability Engine prototype (offline experiment, not wired
 * into MCP, search, the public Worker or any user-facing path).
 *
 * Pure JavaScript: no Node built-ins, no network, no model calls, no mutable
 * global state. It consumes a query and the already-authorized, canonically
 * hydrated candidates produced by retrieval, and decides for each candidate
 * whether the same evidence (a fact text) links the requested entity,
 * attribute and value, including explicit negation/restriction, temporality,
 * ambiguity and answer shape. It never grants access, fetches facts or changes
 * ranking. Candidate objects are returned unchanged when supported.
 *
 * Result contract (`shared-memory-answerability-result-v1`):
 *   status: 'supported' | 'uncertain' | 'abstained'
 *   candidates: original, unchanged candidate objects, in original order,
 *               only for `supported` (always the full input for exact_id);
 *               always [] for `uncertain` and `abstained`.
 *   diagnostics: counts, generic frame names and reason keys only. It never
 *                contains candidate IDs, candidate text, query text or any
 *                excluded/withheld item metadata.
 *
 * `uncertain` is intentionally not `abstained` and not `supported`: a caller
 * measuring abstention or recall must count it separately.
 */

export const ANSWERABILITY_ENGINE_VERSION = 'answerability-engine-v1';
export const ANSWERABILITY_RESULT_FORMAT = 'shared-memory-answerability-result-v1';
export const ANSWERABILITY_STATUSES = Object.freeze(['supported', 'uncertain', 'abstained']);

export const DEFAULT_ANSWERABILITY_POLICY = Object.freeze({
  version: ANSWERABILITY_ENGINE_VERSION,
  maxFuzzyDistance: 1,
  minKeywordCoverage: 0.75,
  minSubjectCoverage: Object.freeze({
    price: 0.6, hours: 0.5, schedule: 0.5, frequency: 0.5, location: 0.5,
    address: 0.5, contact: 0.5, credential: 0.5, color: 0.5, person: 0.5,
    originDate: 0.5, dimension: 0.75, count: 0.5, duration: 0.5,
    temperature: 0.5, power: 0.5, condition: 0.5, consequence: 0.5,
    loan: 0.6, polar: 0.85, acceptance: 0.5, keyword: 0.75, unknown: 0.75,
  }),
});

const POLICY_KEYS = ['version', 'maxFuzzyDistance', 'minKeywordCoverage', 'minSubjectCoverage'];
const FRAME_KEYS = Object.keys(DEFAULT_ANSWERABILITY_POLICY.minSubjectCoverage);
const isUnit = v => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 1;
const fail = code => { const e = new Error(code); e.code = code; throw e; };

export function normalizeAnswerabilityPolicy(policy) {
  if (policy == null) return DEFAULT_ANSWERABILITY_POLICY;
  if (typeof policy !== 'object' || Array.isArray(policy)) fail('INVALID_ARGUMENTS');
  if (Object.keys(policy).some(k => !POLICY_KEYS.includes(k))) fail('INVALID_ARGUMENTS');
  if (policy.version !== undefined && policy.version !== ANSWERABILITY_ENGINE_VERSION) fail('INVALID_ARGUMENTS');
  const fuzzy = policy.maxFuzzyDistance ?? DEFAULT_ANSWERABILITY_POLICY.maxFuzzyDistance;
  if (!Number.isInteger(fuzzy) || fuzzy < 0 || fuzzy > 1) fail('INVALID_ARGUMENTS');
  const keyword = policy.minKeywordCoverage ?? DEFAULT_ANSWERABILITY_POLICY.minKeywordCoverage;
  if (!isUnit(keyword)) fail('INVALID_ARGUMENTS');
  const coverage = { ...DEFAULT_ANSWERABILITY_POLICY.minSubjectCoverage, ...(policy.minSubjectCoverage ?? {}) };
  if (policy.minSubjectCoverage !== undefined && (typeof policy.minSubjectCoverage !== 'object' || Array.isArray(policy.minSubjectCoverage))) fail('INVALID_ARGUMENTS');
  if (policy.minSubjectCoverage && Object.keys(policy.minSubjectCoverage).some(k => !FRAME_KEYS.includes(k))) fail('INVALID_ARGUMENTS');
  for (const v of Object.values(coverage)) if (!isUnit(v)) fail('INVALID_ARGUMENTS');
  return Object.freeze({
    version: ANSWERABILITY_ENGINE_VERSION,
    maxFuzzyDistance: fuzzy,
    minKeywordCoverage: keyword,
    minSubjectCoverage: Object.freeze(coverage),
  });
}

const fold = text => String(text ?? '').normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase()
  .replace(/[’']/g, ' ').replace(/ß/g, 'ss');
const TOKEN_RE = /[\p{L}\p{N}]+/gu;

// Phrase normalization applied before tokenization. It is language knowledge,
// not corpus-derived vocabulary.
const PHRASE_ALIASES = [
  [/round[\s-]+trip/g, 'roundtrip'], [/andata\s+e\s+ritorno/g, 'roundtrip'], [/aller[\s-]+retour/g, 'roundtrip'],
  [/ida\s+y\s+vuelta/g, 'roundtrip'], [/hin[\s-]+und[\s-]+ruck/g, 'roundtrip'],
  [/wi[\s-]*fi/g, 'wifi'], [/e[\s-]*mail/g, 'email'], [/drying[\s-]+room/g, 'dryingroom'],
];

// Stop/question words and generic auxiliaries across English, Italian, French,
// Spanish and German. Attribute cues are removed per frame; these never bind
// an entity or a value.
const STOP = new Set(`
a an the and or but of to for from in on at by with without into onto as is are was were be been being am
do does did done can could may might must should will would shall have has had having i you he she it we they
me my your our their his her its this that these those there here what which who whom whose where when why how
much many long often kind name tell hey please about over under between after before during each every per
un una uno di del della delle degli dei da dal dalla dalle in con su per tra fra e ed o ma che chi come dove quando quanto quanti quante
quale quali cosa cosa che si il lo la i gli le al alla allo ai agli nel nella nelle nello nel non più anche
le la les un une des du de et ou mais que qui quoi comment combien quand où pourquoi est sont avec pour dans sur sous entre
el la los las un una unos unas de del en con por para que quien como cuanto cuanta cuantos cuantas cuando donde porque
der die das den dem des ein eine einen einem einer und oder aber wie viel viele was wer wo wann warum mit fur von zu im in am auf
ils chaque cada ogni trova adesso liegt set sets
`.split(/\s+/).filter(Boolean));

// Canonical concepts: folds common plurals/inflections and a small general
// multilingual synonym table. It is intentionally broad but shallow.
const SYN = new Map(Object.entries({
  // question/verb forms
  leaves: 'depart', leave: 'depart', departed: 'depart', departs: 'depart', depart: 'depart',
  circule: 'run', runs: 'run', run: 'run', operates: 'run',
  meets: 'meet', meet: 'meet', gather: 'meet', gathers: 'meet', gathered: 'meet',
  reunissent: 'meet', reunir: 'meet', reunissentils: 'meet',
  moved: 'move', move: 'move', relocated: 'move', relocate: 'move',
  opened: 'open', opens: 'open', open: 'open', closing: 'close', closes: 'close', closed: 'close', close: 'close',
  repair: 'repair', repaired: 'repair', repairs: 'repair',
  insured: 'insure', insures: 'insure', insure: 'insure', insurance: 'insure', cover: 'insure', covers: 'insure', covered: 'insure', coverage: 'insure',
  allowed: 'allow', allows: 'allow', allow: 'allow', permitted: 'allow', permit: 'allow', permits: 'allow', permission: 'allow',
  refused: 'refuse', refuses: 'refuse', refuse: 'refuse',
  prohibited: 'forbid', prohibit: 'forbid', prohibiteded: 'forbid', forbidden: 'forbid', forbiddened: 'forbid',
  photos: 'photo', photo: 'photo', photograph: 'photo', photographs: 'photo', photography: 'photo',
  bike: 'bicycle', bikes: 'bicycle', bicycle: 'bicycle', bicycles: 'bicycle',
  folding: 'folding', foldable: 'folding',
  roundtrip: 'return', return: 'return', returns: 'return', ritorno: 'return',
  andata: 'return',
  boat: 'ferry', ferries: 'ferry', ferry: 'ferry', traghetto: 'ferry', traghetti: 'ferry',
  vessel: 'ship', vessels: 'ship', ship: 'ship', ships: 'ship',
  ticket: 'ticket', tickets: 'ticket', biglietto: 'ticket', biglietti: 'ticket', billet: 'ticket', billete: 'ticket',
  single: 'single', singolo: 'single', singola: 'single',
  basket: 'basket', cesto: 'basket',
  orchard: 'orchard', frutteto: 'orchard',
  harbor: 'harbor', harbour: 'harbor', porto: 'harbor', puerto: 'harbor', hafen: 'harbor',
  office: 'office', ufficio: 'office', bureau: 'office', oficina: 'office',
  guild: 'guild', guilde: 'guild', gilda: 'guild', gremio: 'guild', gilde: 'guild',
  museum: 'museum', museo: 'museum', musee: 'museum', museen: 'museum',
  kitchen: 'kitchen', cucina: 'kitchen', cuisine: 'kitchen', cocina: 'kitchen', kuche: 'kitchen', kueche: 'kitchen',
  archive: 'archive', archivio: 'archive', archivo: 'archive', archives: 'archive', archiv: 'archive',
  workshop: 'workshop', taller: 'workshop', atelier: 'workshop', werkstatt: 'workshop',
  botanical: 'botanical', botanico: 'botanical', botanique: 'botanical', botanisch: 'botanical',
  entry: 'entry', entrada: 'entry', entree: 'entry', eingang: 'entry',
  cost: 'cost', costs: 'cost', costa: 'cost', cuesta: 'cost', coute: 'cost', kostet: 'cost', kosten: 'cost', charge: 'cost', charges: 'cost', charged: 'cost', pay: 'cost', pays: 'cost', paid: 'cost',
  price: 'price', prices: 'price', prezzo: 'price', prix: 'price', precio: 'price', preis: 'price',
  fee: 'fee', fees: 'fee', tariffa: 'fee', tarif: 'fee', tarifa: 'fee', gebuhr: 'fee',
  hour: 'hour', hours: 'hour', orari: 'hour', heures: 'hour', horario: 'hour', uhrzeit: 'hour',
  day: 'day', days: 'day', giorno: 'day', giorni: 'day', jour: 'day', jours: 'day', dia: 'day', dias: 'day', tag: 'day', tage: 'day',
  weekday: 'weekday', weekdays: 'weekday', feriale: 'weekday',
  morning: 'morning', mornings: 'morning', mattina: 'morning', matin: 'morning', manana: 'morning', morgen: 'morning',
  evening: 'evening', evenings: 'evening', sera: 'evening', soir: 'evening', tarde: 'evening', abend: 'evening',
  night: 'night', nights: 'night', notte: 'night', nuit: 'night', noche: 'night', nacht: 'night',
  saturday: 'saturday', saturdays: 'saturday', sabato: 'saturday', samedi: 'saturday', sabado: 'saturday', samstag: 'saturday',
  sunday: 'sunday', sundays: 'sunday', domenica: 'sunday', dimanche: 'sunday', domingo: 'sunday', sonntag: 'sunday',
  monday: 'monday', mondays: 'monday', lunedi: 'monday', lundi: 'monday', lunes: 'monday', montag: 'monday',
  tuesday: 'tuesday', tuesdays: 'tuesday', martedi: 'tuesday', mardi: 'tuesday', martes: 'tuesday', dienstag: 'tuesday',
  wednesday: 'wednesday', wednesdays: 'wednesday', mercoledi: 'wednesday', mercredi: 'wednesday', miercoles: 'wednesday', mittwoch: 'wednesday',
  thursday: 'thursday', thursdays: 'thursday', giovedi: 'thursday', jeudi: 'thursday', jueves: 'thursday', donnerstag: 'thursday',
  friday: 'friday', fridays: 'friday', venerdi: 'friday', vendredi: 'friday', viernes: 'friday', freitag: 'friday',
  month: 'month', months: 'month', mese: 'month', mesi: 'month', mois: 'month', mes: 'month', meses: 'month', monat: 'month', monate: 'month',
  week: 'week', weeks: 'week', settimana: 'week', semaine: 'week', semana: 'week', woche: 'week',
  year: 'year', years: 'year', anno: 'year', anni: 'year', annee: 'year', ans: 'year', ano: 'year', anos: 'year', jahr: 'year', jahre: 'year',
  member: 'member', members: 'member', membres: 'member', membro: 'member', membri: 'member', miembro: 'member', miembros: 'member', mitglied: 'member',
  volunteer: 'volunteer', volunteers: 'volunteer', volontario: 'volunteer', volontari: 'volunteer', benevole: 'volunteer', voluntario: 'volunteer', freiwillige: 'volunteer',
  shift: 'shift', shifts: 'shift', turno: 'shift', turni: 'shift', poste: 'shift',
  before: 'before', prima: 'before', avant: 'before', antes: 'before', vor: 'before',
  first: 'first', primo: 'first', premiere: 'first', primero: 'first', erste: 'first',
  debe: 'must', deve: 'must', doivent: 'must', doit: 'must', muss: 'must', must: 'must',
  faire: 'do', fare: 'do', hacer: 'do', machen: 'do',
  dining: 'dining', essraum: 'dining', comedor: 'dining', salle: 'dining', speiseraum: 'dining',
  event: 'event', events: 'event', feier: 'event', evento: 'event', evenement: 'event',
  private: 'private', privately: 'private', privat: 'private', prive: 'private', privado: 'private',
  chart: 'chart', charts: 'chart', carte: 'chart', cartes: 'chart', map: 'map', maps: 'map', mappe: 'map', mapa: 'map', mapas: 'map',
  coastal: 'coastal', cotieres: 'coastal', costieres: 'coastal', costiere: 'coastal', costeras: 'coastal', kuste: 'coastal',
  catalog: 'catalog', catalogue: 'catalog', catalogo: 'catalog', katalog: 'catalog',
  list: 'list', lists: 'list', listed: 'list', contain: 'contain', contains: 'contain', contient: 'contain', contiene: 'contain', enthalt: 'contain',
  pen: 'pen', pens: 'pen', boligrafo: 'pen', boligrafos: 'pen', stylo: 'pen', pluma: 'pen', kugelschreiber: 'pen',
  table: 'table', tables: 'table', mesa: 'table', mesas: 'table', tisch: 'table',
  ink: 'ink', inchiostro: 'ink', encre: 'ink', tinta: 'ink', tinte: 'ink',
  use: 'use', uses: 'use', usar: 'use', utilizzare: 'use', utiliser: 'use', nutzen: 'use',
  can: 'can', may: 'can', could: 'can', puedo: 'can', puede: 'can', podemos: 'can', posso: 'can', puo: 'can', peut: 'can', peux: 'can', darf: 'can', kann: 'can', konnen: 'can',
  travel: 'travel', travels: 'travel', viaggiare: 'travel', voyager: 'travel', viajar: 'travel', reisen: 'travel',
  free: 'free', gratis: 'free', gratuit: 'free', gratuita: 'free', gratuito: 'free', kostenlos: 'free', umsonst: 'free',
  costfree: 'free',
  lunch: 'lunch', pranzo: 'lunch', dejeuner: 'lunch', almuerzo: 'lunch', mittagessen: 'lunch',
  parking: 'parking', parcheggio: 'parking', stationnement: 'parking', estacionamiento: 'parking', parkplatz: 'parking',
  park: 'park', parks: 'park', parcheggiare: 'park', stationner: 'park', estacionar: 'park', parken: 'park',
  annual: 'annual', yearly: 'annual', annuo: 'annual', annuel: 'annual', anual: 'annual', jahrlich: 'annual',
  monthly: 'monthly', mensile: 'monthly', mensuel: 'monthly', mensual: 'monthly', monatlich: 'monthly',
  membership: 'membership', abonnement: 'membership', suscripcion: 'membership', mitgliedschaft: 'membership',
  budget: 'budget', bilancio: 'budget', presupuesto: 'budget', haushalt: 'budget',
  terminal: 'terminal', terminale: 'terminal',
  renovation: 'renovation', ristrutturazione: 'renovation', renovacion: 'renovation', renovierung: 'renovation',
  emergency: 'emergency', emergenza: 'emergency', urgence: 'emergency', emergencia: 'emergency', notfall: 'emergency',
  wifi: 'wifi', password: 'password', passphrase: 'password', passwort: 'password', contrasena: 'password', mot: 'password',
  dress: 'dress', code: 'code', menu: 'menu', cafe: 'cafe', food: 'food', foods: 'food', meal: 'meal', meals: 'meal',
  pasto: 'meal', pasti: 'meal', repas: 'meal', comida: 'meal', comidas: 'meal', mahlzeit: 'meal', mahlzeiten: 'meal',
  people: 'people', person: 'people', persons: 'people', persone: 'people', persona: 'people', personas: 'people', personnes: 'people', leute: 'people', mitarbeiter: 'staff',
  staff: 'staff', dipendenti: 'staff', personnel: 'staff', personal: 'staff',
  pencil: 'pen', penna: 'pen',
  speed: 'speed', velocita: 'speed', vitesse: 'speed', velocidad: 'speed', geschwindigkeit: 'speed',
  driver: 'driver', conducente: 'driver', chauffeur: 'driver', conductor: 'driver', fahrer: 'driver',
  manager: 'manager', responsabile: 'manager', directeur: 'manager', gerente: 'manager', leiter: 'manager',
  owner: 'owner', proprietario: 'owner', proprietaire: 'owner', propietario: 'owner', besitzer: 'owner',
  founder: 'founder', fondatore: 'founder', fondateur: 'founder', fundador: 'founder', grunder: 'founder',
  founded: 'found', found: 'found', fondato: 'found', fonde: 'found', fundado: 'found', gegrundet: 'found',
  built: 'build', build: 'build', constructed: 'build', construct: 'build', costruito: 'build', construit: 'build', construido: 'build', gebaut: 'build',
  designed: 'design', design: 'design', designer: 'design', architetto: 'design', architecte: 'design', arquitecto: 'design', architekt: 'design',
  weather: 'weather', wetter: 'weather', wetterstation: 'weather', tempo: 'weather',
  station: 'station', stazione: 'station', gare: 'station', estacion: 'station', bahnhof: 'station',
  instrument: 'instrument', instruments: 'instrument', strumento: 'instrument', strumenti: 'instrument',
  electricity: 'power', electric: 'power', electrical: 'power', power: 'power', energy: 'power', energia: 'power', electricite: 'power', electricidad: 'power', strom: 'power', energie: 'power',
  supply: 'supply', supplies: 'supply', provide: 'supply', provides: 'supply', powered: 'supply',
  solar: 'solar', sun: 'solar', solaire: 'solar', solare: 'solar', sonne: 'solar',
  snow: 'snow', snowfall: 'snow',
  record: 'record', records: 'record', recorded: 'record', recording: 'record',
  findet: 'find', find: 'find', neve: 'snow', neige: 'snow', nieve: 'snow', schnee: 'snow',
  depth: 'depth', deep: 'depth', profondita: 'depth', profondeur: 'depth', profundidad: 'depth', tiefe: 'depth',
  high: 'high', height: 'high', tall: 'high', altitude: 'high', altitud: 'high', altezza: 'high', hauteur: 'high', hoch: 'high',
  long: 'long', length: 'long', duration: 'long', lungo: 'long', duree: 'long', duracion: 'long', dauer: 'long', lange: 'long',
  daybreak: 'dawn', dawn: 'dawn', dusk: 'dusk',
  toll: 'fee',
  line: 'line', route: 'route',
  stop: 'stop', stops: 'stop', stopped: 'stop', ferma: 'stop', fermate: 'stop', arret: 'stop', para: 'stop', halt: 'stop', haltestelle: 'stop',
  airport: 'airport', aeroporto: 'airport', aeroport: 'airport', aeropuerto: 'airport', flughafen: 'airport',
  rent: 'rent', rents: 'rent', rental: 'rent', affittare: 'rent', louer: 'rent', alquilar: 'rent', mieten: 'rent',
  near: 'near', vicino: 'near', pres: 'near', cerca: 'near', nahe: 'near',
  hotel: 'hotel', clinic: 'clinic',
  library: 'library', biblioteca: 'library', bibliotheque: 'library', bibliothek: 'library',
  loan: 'lend', loaned: 'lend', lending: 'lend', lends: 'lend', lent: 'lend', lend: 'lend', borrow: 'borrow', borrowed: 'borrow', borrowing: 'borrow', prestito: 'borrow', preter: 'borrow', prestar: 'borrow', leihen: 'borrow',
  take: 'take', takes: 'take', taken: 'take', portare: 'take', prendre: 'take', llevar: 'take', nehmen: 'take',
  home: 'home', house: 'home', casa: 'home', maison: 'home', hogar: 'home', zuhause: 'home',
  garden: 'garden', gardening: 'garden', giardino: 'garden', jardin: 'garden', jardiner: 'garden', garten: 'garden',
  tool: 'tool', tools: 'tool', attrezzo: 'tool', outil: 'tool', herramienta: 'tool', werkzeug: 'tool',
  honey: 'honey', miele: 'honey', miel: 'honey', honig: 'honey',
  sell: 'sell', sells: 'sell', sold: 'sell', sale: 'sell', vender: 'sell', vendre: 'sell', verkaufen: 'sell',
  donate: 'accept', donation: 'accept', accept: 'accept', accepts: 'accept', accepted: 'accept', accetta: 'accept', accettare: 'accept', accepte: 'accept', acepta: 'accept', akzeptieren: 'accept',
  bring: 'bring', brings: 'bring', apporter: 'bring', traer: 'bring', bringen: 'bring',
  frozen: 'frozen', congelato: 'frozen', congele: 'frozen', congelado: 'frozen', gefroren: 'frozen',
  meat: 'meat', carne: 'meat', viande: 'meat', fleisch: 'meat',
  soup: 'soup', zuppa: 'soup', soupe: 'soup', sopa: 'soup', suppe: 'soup',
  appointment: 'appointment', appuntamento: 'appointment', rendezvous: 'appointment', cita: 'appointment', termin: 'appointment',
  reserve: 'book', reserves: 'book', reserved: 'book', booking: 'book', book: 'book', booked: 'book', prenotare: 'book', reserver: 'book', reservar: 'book', reservieren: 'book',
  guide: 'guide', guided: 'guide', guida: 'guide', visite: 'guide', visita: 'guide', fuhrung: 'guide',
  tour: 'tour', tours: 'tour', recorrido: 'tour',
  flash: 'flash', lamp: 'lamp', lamps: 'lamp', lampada: 'lamp', lampe: 'lamp', lampara: 'lamp',
  amber: 'amber', humidity: 'humidity', umidita: 'humidity', humidite: 'humidity', humedad: 'humidity', luftfeuchtigkeit: 'humidity',
  temperature: 'temperature', temperatura: 'temperature', temperatur: 'temperature',
  degree: 'degree', degrees: 'degree', gradi: 'degree', degres: 'degree', grados: 'degree', grad: 'degree',
  keep: 'keep', keeps: 'keep', kept: 'keep', storage: 'keep', store: 'keep', stored: 'keep', conserva: 'keep', garde: 'keep', guarda: 'keep', lagert: 'keep',
  cider: 'cider', sidro: 'cider', cidre: 'cider', sidra: 'cider', apfelwein: 'cider',
  entrance: 'entrance', ingresso: 'entrance',
  lane: 'lane', street: 'street', road: 'road', avenue: 'avenue', boulevard: 'boulevard', rue: 'street', calle: 'street', strasse: 'street',
  building: 'building', edificio: 'building', batiment: 'building', gebaude: 'building',
  signal: 'signal',
  radio: 'radio',
  hospital: 'clinic',
  max: 'maximum', maximum: 'maximum', massimo: 'maximum', maximal: 'maximum', maximo: 'maximum',
}));

const ALWAYS_STOP_CONCEPTS = new Set(['be', 'have', 'do', 'can', 'will', 'would', 'should', 'may', 'might', 'tell', 'please', 'hey', 'get', 'gets', 'got', 'take', 'takes', 'taken', 'use', 'uses', 'crossing', 'crossings']);

function singularize(token) {
  if (token.length <= 3 || token.endsWith('ss') || token.endsWith('us') || token.endsWith('is')) return token;
  if (token.endsWith('ies') && token.length > 4) return `${token.slice(0, -3)}y`;
  if (token.endsWith('es') && /(?:s|x|z|ch|sh)es$/.test(token)) return token.slice(0, -2);
  if (token.endsWith('s')) return token.slice(0, -1);
  return token;
}

function normalizeToken(token) {
  if (SYN.has(token)) return SYN.get(token);
  const base = singularize(token);
  if (SYN.has(base)) return SYN.get(base);
  return base;
}

function tokenize(text) {
  let folded = fold(text);
  for (const [re, replacement] of PHRASE_ALIASES) folded = folded.replace(re, replacement);
  const out = [];
  for (const match of folded.matchAll(TOKEN_RE)) {
    const raw = match[0];
    if (!raw || raw.length < 2 || STOP.has(raw)) continue;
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

function conceptMatch(wanted, present, maxFuzzy) {
  if (present.has(wanted)) return true;
  if (maxFuzzy < 1 || wanted.length < 5 || /\d/.test(wanted)) return false;
  for (const word of present) if (word.length >= 5 && !/\d/.test(word) && oneEdit(wanted, word)) return true;
  return false;
}

function conceptsOf(text) {
  return new Set(tokenize(text));
}

function properAnchors(text) {
  const folded = String(text ?? '').replace(/[’']/g, ' ');
  const words = [...folded.matchAll(/[\p{L}][\p{L}\p{N}-]*/gu)].flatMap(m => m[0].split('-').filter(Boolean));
  const anchors = [];
  for (let i = 0; i < words.length; i++) {
    const raw = words[i];
    const first = raw[0];
    if (first !== first.toUpperCase() || first === first.toLowerCase()) continue;
    const token = normalizeToken(fold(raw));
    if (!token || STOP.has(fold(raw)) || ALWAYS_STOP_CONCEPTS.has(token)) continue;
    const lower = fold(raw);
    // At sentence start, a capitalized common question/imperative word is not
    // an entity anchor.
    if (i === 0 && /^(?:what|which|who|whom|whose|where|when|why|how|does|do|did|is|are|was|were|can|could|may|might|must|should|will|would|reserve|borrow|folding|hey|tell|please|cosa|come|dove|quando|quale|quali|qual|quanto|quanta|quanti|quante|chi|combien|quel|quelle|quels|quelles|comment|pourquoi|quand|est|sont|cuanto|cuanta|cuantos|cuantas|que|quien|quienes|como|donde|porque|wie|was|wer|wo|wann|warum|ist|sind|kann|darf|hat|haben)$/.test(lower)) continue;
    if (token.length < 2) continue;
    if (!anchors.includes(token)) anchors.push(token);
  }
  return anchors;
}

const MONEY = /(?:[$€£]\s*\d|\d[\d.,]*\s*(?:[$€£]|\b(?:eur(?:os?)?|usd|gbp|dollars?|pounds?|pesos?|francs?)\b))/i;
const FREE = /\b(?:free of charge|free|complimentary|no charge|no cost|gratis|gratuit\w*)\b/i;
const TIME = /\b(?:\d{1,2}[:h]\d{2}|\d{1,2}\s*(?:am|pm)|mondays?|tuesdays?|wednesdays?|thursdays?|fridays?|saturdays?|sundays?|weekdays?|weekends?|morning[s]?|afternoons?|evenings?|noon|midnight|dawn|dusk|daily|weekly|monthly)\b/i;
const DATE = /\b(?:[12]\d{3}|january|february|march|april|may|june|july|august|september|october|november|december|gennaio|febbraio|marzo|aprile|maggio|giugno|luglio|agosto|settembre|ottobre|novembre|dicembre|janvier|fevrier|mars|avril|mai|juin|juillet|aout|septembre|octobre|novembre|decembre|enero|febrero|marzo|abril|mayo|junio|julio|agosto|septiembre|octubre|noviembre|diciembre|januar|februar|marz|april|mai|juni|juli|august|september|oktober|november|dezember)\b/i;
const LENGTH = /\b\d+(?:[.,]\d+)*\s*(?:m|km|cm|mm|ft|feet|inches?|met(?:er|re)s?|metr[oi]|kilometers?|miles?)\b/i;
const DURATION = /\b\d+(?:[.,]\d+)*\s*(?:s|ms|seconds?|minutes?|hours?|days?|weeks?|months?|years?|secondi|minuti|ore|giorni|settimane|mesi|anni|heures?|jours?|semaines?|mois|ans?|horas?|dias?|semanas?|meses?|anos?|stunden?|tage?|wochen?|monate?|jahre?)\b|\b(?:forty|thirty|twenty|ten|fifteen|twelve|one|two|three|four|five|six|seven|eight|nine)\s+(?:seconds?|minutes?|hours?|days?|weeks?|months?|years?)\b/i;
const CLOCK_RANGE = /\b\d{1,2}[:h]\d{2}\b/;
const TEMPERATURE = /\b\d+(?:[.,]\d+)*\s*(?:degrees?|°|celsius|percent|%)|\b\d+(?:[.,]\d+)*\s*degrees?\s*celsius\b/i;
const COLOR_WORD = /\b(?:black|white|grey|gray|red|orange|yellow|green|blue|purple|violet|brown|pink|gold|silver|beige|amber|bianco|nero|rosso|verde|blu|giallo|rosa|noir|blanc|rouge|vert|bleu|jaune|negro|blanco|rojo|azul|amarillo|schwarz|weiss|grun|gelb|braun)\b/i;
const PHONE_OR_EMAIL = /(?:[\w.+-]+@[\w.-]+\.[a-z]{2,}|(?:\+?\d[\s().-]*){7,15}\b)/i;
const PLACE_STREET = /\b(?:street|lane|road|avenue|boulevard|rue|via|viale|piazza|calle|avenida|plaza|strasse|postcode|postal code|zip code)\b/i;
const PLACE_CUE = /\b(?:moved|relocated|located|situated|entrance|address)\b|\b(?:in|at|on|inside|beside|near|opposite|between|behind)\s+(?:the\s+)?(?:building|station|pier|quay|hall|tower|room|street|lane|road|avenue|floor|garden|park|square|place|market|museum|archive|kitchen|workshop|quay)\b/i;
const NEGATION = /\b(?:not|no|never|without|except|outside|excluding|refuse[sd]?|prohibit\w*|forbid\w*|cannot|can't|isn't|aren't|doesn't|don't|non|pas|kein\w*|nicht|sin|nunca|jamais)\b/i;
const RESTRICTION = /\b(?:only|except|outside|unless|never|but not|however not)\b/i;
const PAST_MARKER = /\b(?:formerly|previously|used to|no longer)\b/i;
const CURRENT_MARKER = /\b(?:now|currently|moved|relocated|is now|are now|presently)\b/i;

const PERSON_ROLE = /\b(?:manager|owner|director|founder|president|author|appointed|serves as|managed by|owned by|founded by|designed by|chairman|chief|lead)\b/i;
const PERSON_NAME = /\b\p{Lu}[\p{Ll}'’-]+\s+\p{Lu}[\p{Ll}'’-]+\b/u;
const FOUND_VERB = /\b(?:founded|formed|built|constructed|established|opened|launched|began|created|designed)\b/i;
const CONSEQUENCE_VERB = /\b(?:suspend\w*|charge[sd]?|refuse[sd]?|cancel\w*|lose[s]?|lost|ban\w*|reject\w*|fine[sd]?|fee|bar\w*|prevent\w*|apply|applies|pay|pays|cost\w*|allow\w*|grant\w*)\b/i;
const CONDITION_CUE = /\b(?:only|when|if|unless|above|below|must|requires?|required|provided)\b/i;
const POWER_CUE = /\b(?:solar|panels?|generator|diesel|battery|batteries|turbine|electric\w*|power(?:ed)?|suppl(?:y|ies)|mains|grid)\b/i;
const ACCEPT_CUE = /\b(?:accept\w*|allow\w*|welcome\w*|take[s]?|bring\w*|donat\w*|sealed|goods|vegetables?|food)\b/i;
const LOAN_CUE = /\b(?:borrow\w*|lend\w*|loaned|leave\s+the\s+building|never\s+leave|rent\w*|permit\w*|allow\w*|may\s+borrow|not\s+lend|does\s+not\s+lend)\b/i;

const SERIES = [
  ['price', /\b(?:how much|price|cost|costs|fee|fares?|budget|charge|pay|quanto costa|quanto|prezzo|costo|tariffa|combien coute|combien|prix|tarif|cuanto cuesta|cuanto|precio|tarifa|wie viel kostet|wie viel|kostet|kosten|preis|gebuhr)\b/i],
  ['originDate', /\b(?:founded|formed|built|constructed|established|when was .* (?:built|constructed|founded|formed|opened|established)|in which year|in che anno|en quelle annee|en que ano|in welchem jahr)\b/i],
  ['hours', /\b(?:opening hours?|open(?:s|ed)?\b.*\b(?:when|hours)|hours? of operation|orari(?: di apertura)?|orario|apertura|heures d ouverture|horaires?|horario|abierto|offnungszeiten|oeffnungszeiten|when (?:is|are) .* open)\b/i],
  ['frequency', /\b(?:how often|how frequently|frequency|every how long|ogni quanto|combien de fois|avec quelle frequence|con que frecuencia|cada cuanto|wie oft)\b/i],
  ['schedule', /\b(?:when|what time|what days?|which days?|depart\w*|leave|leaves|starts?|start|gather|meets?|pick|picks|harvest|quand|quando|cuando|wann|opening|open|closes?|closed|orari|heures|horario)\b/i],
  ['address', /\b(?:street address|postal address|zip code|postcode|post code|which street|what street|street|indirizzo|code postal|codigo postal|direccion postal|postleitzahl|welcher strasse|strasse|adresse)\b/i],
  ['location', /\b(?:where|located|location|entrance|dove|dove si trova|où|ou est|wo|donde|donde esta)\b/i],
  ['contact', /\b(?:phone number|telephone number|fax number|email address|e mail address|numero di telefono|numero telefonico|telefonnummer|rufnummer|adresse email|correo electronico)\b/i],
  ['credential', /\b(?:password|passphrase|pin code|access code|wifi password|wifi|codice di accesso|mot de passe|contrasena|passwort)\b/i],
  ['color', /\b(?:what colou?r|which colou?r|di che colore|quelle couleur|de que color|welche farbe|colou?r)\b/i],
  ['person', /\b(?:who|chi|qui|quien|wer)\b/i],
  ['dimension', /\b(?:how high|how tall|how wide|how deep|how far|altitude|height|depth|tall|high|dimension|wie hoch|wie tief|wie weit|quale altezza|altitudine|altura|altura|altitude|profondeur|hohe|hohe2)\b/i],
  ['count', /\b(?:how many|quanti|quante|combien de|cuantos|cuantas|wie viele)\b/i],
  ['duration', /\b(?:how long|duration|per quanto tempo|combien de temps|cuanto tiempo|wie lange)\b/i],
  ['temperature', /\b(?:temperature|degrees?|celsius|humidity|umidita|humidite|humedad|temperatur|grados|gradi|grad)\b/i],
  ['condition', /\b(?:conditions?|requirements?|what lets|what (?:is|are) needed|under what)\b/i],
  ['consequence', /\b(?:what happens|what if|cosa succede|que se passe|que pasa|was passiert)\b/i],
  ['power', /\b(?:electricity|electric|power|energy|energia|electricite|electricidad|strom|energie)\b/i],
];

function containsAny(folded, re) { return re.test(folded); }

function detectFrame(text) {
  const folded = fold(text);
  if (/\b(?:what kind of|what can i (?:bring|donate|give)|what may i (?:bring|donate|give)|what (?:food|goods) can)\b/i.test(folded)) return 'acceptance';
  if (/\b(?:borrow|lend|loan|take\s+.*\s+home|prendere in prestito|prestare)\b/i.test(folded)) return 'loan';
  const trimmed = folded.trim().replace(/^[¿¡]+/, '');
  const startsWh = /^(?:what|which|who|whom|whose|where|when|why|how|how much|how many|cosa|che|quale|quali|chi|come|dove|quando|quanto|quanta|quanti|quante|combien|quel|quelle|quels|quelles|comment|pourquoi|où|ou|que|quien|quienes|como|cuando|donde|cuanto|cuanta|cuantos|cuantas|was|wer|wie|wo|wann|warum|welche|welcher|welches|wessen)\b/i.test(trimmed);
  const startsPolar = /^(?:can|could|does|do|is|are|has|have|will|would|may|must|should|did|puoi|posso|puo|puedo|puede|podemos|peux|peut|est ce que|est-ce que|darf|kann|konnen|konnen|ist|sind|hat|haben)\b/i.test(trimmed)
    || /[a-z]-t-il\b/i.test(folded);
  if (!startsWh && startsPolar) return 'polar';
  if (/\b(?:electricity|electric|power|energy|energia|electricite|electricidad|strom|energie)\b/i.test(folded)) return 'power';
  for (const [frame, re] of SERIES) if (frame !== 'power' && re.test(folded)) return frame;
  if (/\b(?:what|which|how|why|where|when|who|cosa|che|quale|qual|come|perche|combien|quel|quelle|comment|pourquoi|que|como|cual|porque|was|welche|wer|warum)\b/i.test(folded)) return 'unknown';
  return 'keyword';
}

const FRAME_CUES = new Set([
  'price','cost','fee','fare','budget','charge','pay','quanto','prezzo','costo','tariffa','combien','coute','prix','tarif','cuanto','cuesta','precio','wie','viel','kostet','kosten','preis','gebuhr',
  'when','time','day','hour','opening','open','closes','closed','depart','leave','start','gather','meet','pick','harvest','often','frequency',
  'where','located','location','entrance','address','street','postal','zip','postcode','who','name','manager','owner','director','founder','president','author',
  'how','many','much','long','kind','what','which','why','chi','dove','quando','quale','quali','come','combien','quel','quelle','comment','pourquoi','donde','cuando','como','quien','cual','wie','was','wer','wo','wann','warum','quanti','quante',
  'high','tall','wide','deep','far','altitude','height','depth','dimension','long','duration',
  'temperature','degree','celsius','humidity','conditions','requirement','happens','electricity','electric','power','energy','instrument',
  'phone','telephone','fax','email','number','password','passphrase','pin','access','wifi','color','colour','farbe','couleur','colore',
  'founded','formed','built','constructed','established','launched','created','designed',
]);

const SCOPED_QUALIFIERS = new Set([
  'budget','renovation','terminal','parking','lunch','breakfast','dinner','monthly','annual','membership',
  'private','emergency','wifi','deposit','refund','delivery','shipping','family','adult','adults','single',
  'tide','park','rent','speed','driver','manager','menu','dress','code','honey','frozen','meat','tools','tool','garden','gardening',
  'photos','photo','pen','table','pen','index','slow',
]);

function splitQuery(text) {
  const parts = String(text).split(/\s+and\s+/i).map(s => s.trim()).filter(Boolean);
  if (parts.length < 2) return [text];
  const frames = parts.map(p => detectFrame(p));
  const distinct = new Set(frames.filter(f => f !== 'keyword' && f !== 'unknown'));
  if (parts.length === 2 && distinct.size >= 2) return parts;
  return [text];
}

function queryInfo(text, policy, inheritedAnchors = []) {
  const folded = fold(text);
  const frame = detectFrame(text);
  const anchors = [...new Set([...properAnchors(text), ...inheritedAnchors])];
  const tokens = tokenize(text);
  const cueExcluded = new Set();
  if (frame === 'price') for (const c of ['how','much','price','cost','fee','fare','budget','charge','pay','quanto','prezzo','costo','tariffa','combien','coute','prix','tarif','cuanto','cuesta','precio','wie','viel','kostet','kosten','preis','gebuhr']) cueExcluded.add(c);
  if (frame === 'hours' || frame === 'schedule' || frame === 'frequency') for (const c of ['when','time','day','hour','opening','open','close','depart','leave','start','gather','meet','pick','harvest','often','frequency','quando','quand','cuando','wann','heure','heure2','orari','orario','horario']) cueExcluded.add(c);
  if (frame === 'location' || frame === 'address') for (const c of ['where','located','location','address','street','postal','zip','postcode','dove','où','wo','donde','indirizzo','adresse','strasse']) cueExcluded.add(c);
  if (frame === 'dimension') for (const c of ['high','tall','wide','deep','far','altitude','height','depth','dimension','hoch','wie','tief','weit','altura','altitud','altezza']) cueExcluded.add(c);
  if (frame === 'originDate') for (const c of ['founded','formed','built','constructed','established','launched','created','year','anno','annee','ano','jahr']) cueExcluded.add(c);
  if (frame === 'person') for (const c of ['name','manager','owner','director','founder','president','author','who','chi','qui','quien','wer']) cueExcluded.add(c);
  if (frame === 'contact') for (const c of ['phone','telephone','fax','email','number','numero','telefonnummer','rufnummer','correo']) cueExcluded.add(c);
  if (frame === 'credential') for (const c of ['password','passphrase','pin','access','code','wifi','codice','mot','passe','contrasena','passwort']) cueExcluded.add(c);
  if (frame === 'color') for (const c of ['what','which','colour','color','colore','couleur','farbe','di','che']) cueExcluded.add(c);
  if (frame === 'count') for (const c of ['how','many','quanti','quante','combien','cuantos','cuantas','wie','viele']) cueExcluded.add(c);
  if (frame === 'duration') for (const c of ['how','long','duration','combien','temps','cuanto','tiempo','wie','lange','per','quanto','tempo']) cueExcluded.add(c);
  if (frame === 'temperature') for (const c of ['temperature','degree','degrees','celsius','humidity','umidita','humidite','humedad','temperatur','grados','gradi','grad']) cueExcluded.add(c);
  if (frame === 'condition') for (const c of ['conditions','condition','requirements','requirement','what','lets','needed','under']) cueExcluded.add(c);
  if (frame === 'consequence') for (const c of ['what','happens','happen','if','cosa','succede','que','passe','pasa','was','passiert']) cueExcluded.add(c);
  if (frame === 'power') for (const c of ['electricity','electric','power','energy','energia','electricite','electricidad','strom','energie','get','their','where']) cueExcluded.add(c);
  if (frame === 'polar') for (const c of ['can','could','does','do','is','are','has','have','will','would','may','must','should','did','puoi','posso','puo','puedo','puede','podemos','peux','peut','est','ce','que','darf','kann','konnen','ist','sind','hat','haben','circule','t','il','ils','elle','elles','on']) cueExcluded.add(c);
  if (frame === 'loan') for (const c of ['can','could','may','i','you','we','borrow','lend','loan','take','prendere','prestare']) cueExcluded.add(c);
  if (frame === 'keyword') for (const c of []) cueExcluded.add(c);
  const subject = new Set();
  for (const token of tokens) {
    if (ALWAYS_STOP_CONCEPTS.has(token)) continue;
    if (cueExcluded.has(token)) continue;
    if (SCOPED_QUALIFIERS.has(token)) subject.add(token);
    else subject.add(token);
  }
  const anchorSet = new Set(anchors);
  for (const a of anchorSet) subject.delete(a);
  const scoped = new Set(tokens.filter(t => SCOPED_QUALIFIERS.has(t)));
  const temporalNow = /\b(?:now|currently|current|at present|adesso|attualmente|maintenant|actuellement|ahora|actualmente|jetzt|derzeit)\b/i.test(folded);
  return { text, folded, frame, anchors, anchorSet, tokens, subject, scoped, temporalNow, policy };
}

function segmentsOf(content) {
  const text = String(content ?? '');
  const parts = text.split(/[;!?\n]+|(?<!\d)\.(?:\s+|$)|\.(?=\s+[A-Z])/u).map(s => s.trim()).filter(Boolean);
  return parts.length ? parts : [text];
}

function coverageOf(required, present, policy) {
  if (!required.size) return { matched: 0, total: 0, ratio: 1, unmatched: [] };
  let matched = 0; const unmatched = [];
  for (const c of required) {
    if (conceptMatch(c, present, policy.maxFuzzyDistance)) matched++;
    else unmatched.push(c);
  }
  return { matched, total: required.size, ratio: matched / required.size, unmatched };
}

function scopedOk(info, contentConcepts, policy) {
  for (const q of info.scoped) {
    if (!conceptMatch(q, contentConcepts, policy.maxFuzzyDistance)) return false;
  }
  return true;
}

function anchorsOk(info, contentConcepts, policy) {
  for (const a of info.anchors) if (!conceptMatch(a, contentConcepts, policy.maxFuzzyDistance)) return false;
  return true;
}

function temporalOk(info, segmentText) {
  if (!info.temporalNow) return true;
  if (!PAST_MARKER.test(segmentText)) return true;
  return CURRENT_MARKER.test(segmentText);
}

function extractCountedNoun(text) {
  const folded = fold(text);
  const patterns = [
    /\bhow many\s+([\p{L}-]+)(?:\s+([\p{L}-]+))?/u,
    /\bhow many\s+([\p{L}-]+)/u,
    /\bquanti\s+([\p{L}-]+)/u, /\bquante\s+([\p{L}-]+)/u,
    /\bcombien de\s+([\p{L}-]+)(?:\s+([\p{L}-]+))?/u,
    /\bcuantos\s+([\p{L}-]+)/u, /\bcuantas\s+([\p{L}-]+)/u,
    /\bwie viele\s+([\p{L}-]+)(?:\s+([\p{L}-]+))?/u,
  ];
  for (const re of patterns) {
    const m = folded.match(re);
    if (m) return [m[1], m[2]].filter(Boolean).map(w => normalizeToken(w));
  }
  return [];
}

function numberTokensNear(segment, countedConcepts, policy) {
  const folded = fold(segment);
  const rawTokens = [...folded.matchAll(TOKEN_RE)].map(m => ({ raw: m[0], index: m.index }));
  const timeSpans = [];
  for (const m of folded.matchAll(/\b\d{1,2}[:h]\d{2}\b/g)) timeSpans.push([m.index, m.index + m[0].length]);
  const isTime = idx => timeSpans.some(([a, b]) => idx >= a && idx < b);
  const isNumber = raw =>
    /^\d+(?:[.,]\d+)*$/.test(raw) || /^(?:one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|zero|none|uno|due|tre|un|une|deux|trois|dos|tres|eins|zwei|drei|kein\w*)$/.test(raw);
  for (let i = 0; i < rawTokens.length; i++) {
    const t = rawTokens[i];
    if (!isNumber(t.raw) || isTime(t.index)) continue;
    if (/^(?:19|20)\d{2}$/.test(t.raw)) continue;
    const window = rawTokens.slice(Math.max(0, i - 1), i + 1).map(x => normalizeToken(x.raw))
      .concat(rawTokens.slice(i + 1, i + 5).map(x => normalizeToken(x.raw)));
    if (!countedConcepts.length) return true;
    if (countedConcepts.some(c => window.some(w => conceptMatch(c, new Set([w]), policy.maxFuzzyDistance) || w === c))) return true;
    // Also compare canonical concepts of multiword window against counted noun.
    if (countedConcepts.some(c => window.some(w => w.length >= 3 && (c.length >= 3) && (w.startsWith(c) || c.startsWith(w))))) return true;
  }
  return false;
}

function evidenceForFrame(frame, info, segment, fullConcepts, policy) {
  const folded = fold(segment);
  const segConcepts = conceptsOf(segment);
  const valueSig = values => values.filter(Boolean).join('|');

  if (frame === 'price') {
    const money = segment.match(new RegExp(MONEY.source, 'gi')) ?? [];
    const free = FREE.test(segment);
    if (!money.length && !free) return { ok: false, reason: 'missing_value' };
    if (info.subject.has('budget') && !/\b(?:budget|appropriation|funds?)\b/i.test(folded)) return { ok: false, reason: 'missing_attribute' };
    return { ok: true, signature: valueSig([...money.map(x => fold(x)), free ? 'free' : '']) };
  }
  if (frame === 'hours') {
    const clock = CLOCK_RANGE.test(segment);
    const openCue = /\b(?:open|opens|opening|closed|closes|hours|orari|apertura)\b/i.test(folded);
    const dayOpen = /\b(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday|weekday|daily)\b/i.test(folded);
    if (!clock && !(openCue && (dayOpen || /\b(?:hours|open|opens|closed)\b/i.test(folded)))) return { ok: false, reason: 'missing_value' };
    return { ok: true, signature: valueSig([...segment.matchAll(/\b\d{1,2}[:h]\d{2}\b/g)].map(m => m[0])) || 'open' };
  }
  if (frame === 'frequency') {
    if (!/\b(?:every\s+[\p{L}\d]+|once|twice|daily|weekly|monthly|hourly|times?\s+(?:a|per)\s+\w+)\b/iu.test(folded)) return { ok: false, reason: 'missing_value' };
    return { ok: true, signature: (folded.match(/\bevery\s+[a-z0-9]+(?:\s+[a-z0-9]+)?/)?.[0]) ?? 'frequency' };
  }
  if (frame === 'schedule') {
    const time = TIME.test(segment) || DATE.test(segment) || /\b(?:every|dawn|dusk|noon|midnight|morning|afternoon|evening)\b/i.test(folded);
    if (!time) return { ok: false, reason: 'missing_value' };
    const day = folded.match(/(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday|weekday|january|february|march|april|may|june|july|august|september|october|november|december)\b/)?.[0] ?? '';
    return { ok: true, signature: valueSig([...segment.matchAll(/\b\d{1,2}[:h]\d{2}\b/g)].map(m => m[0]).concat([day])) };
  }
  if (frame === 'address') {
    if (!PLACE_STREET.test(segment)) return { ok: false, reason: 'missing_value' };
    return { ok: true, signature: folded };
  }
  if (frame === 'location') {
    if (!(PLACE_CUE.test(segment) || PLACE_STREET.test(segment))) return { ok: false, reason: 'missing_value' };
    return { ok: true, signature: folded };
  }
  if (frame === 'contact') {
    if (!PHONE_OR_EMAIL.test(segment)) return { ok: false, reason: 'missing_value' };
    return { ok: true, signature: segment.match(PHONE_OR_EMAIL)?.[0] ?? 'contact' };
  }
  if (frame === 'credential') {
    if (!/\b(?:password|passphrase|pin code|access code|passwort|codice di accesso|mot de passe|contrasena)\b/i.test(folded)) return { ok: false, reason: 'missing_value' };
    return { ok: true, signature: folded };
  }
  if (frame === 'color') {
    if (!COLOR_WORD.test(segment)) return { ok: false, reason: 'missing_value' };
    return { ok: true, signature: segment.match(COLOR_WORD)?.[0] ?? 'color' };
  }
  if (frame === 'person') {
    if (!PERSON_ROLE.test(segment) || !PERSON_NAME.test(segment)) return { ok: false, reason: 'missing_value' };
    return { ok: true, signature: segment.match(PERSON_NAME)?.[0] ?? 'person' };
  }
  if (frame === 'originDate') {
    if (!DATE.test(segment) || !FOUND_VERB.test(segment)) return { ok: false, reason: 'missing_value' };
    return { ok: true, signature: segment.match(/\b[12]\d{3}\b|\b(?:january|february|march|april|may|june|july|august|september|october|november|december)\b/i)?.[0] ?? 'date' };
  }
  if (frame === 'dimension') {
    if (!LENGTH.test(segment)) return { ok: false, reason: 'missing_value' };
    if (info.subject.has('snow') && !/\bsnow\b/i.test(folded)) return { ok: false, reason: 'missing_attribute' };
    return { ok: true, signature: segment.match(LENGTH)?.[0] ?? 'length' };
  }
  if (frame === 'count') {
    const counted = extractCountedNoun(info.text);
    // Some questions place the counted noun after a relative clause; also use
    // content noun near the number in the caller's segment.
    if (!numberTokensNear(segment, counted, policy)) return { ok: false, reason: 'missing_value' };
    return { ok: true, signature: segment.match(/\b\d+(?:[.,]\d+)*\b/)?.[0] ?? 'count' };
  }
  if (frame === 'duration') {
    if (!DURATION.test(segment)) return { ok: false, reason: 'missing_value' };
    return { ok: true, signature: segment.match(DURATION)?.[0] ?? 'duration' };
  }
  if (frame === 'temperature') {
    if (!TEMPERATURE.test(segment)) return { ok: false, reason: 'missing_value' };
    return { ok: true, signature: segment.match(/\b\d+(?:[.,]\d+)*\s*(?:degrees?|°|celsius|percent|%)?/i)?.[0] ?? 'temperature' };
  }
  if (frame === 'condition') {
    if (!CONDITION_CUE.test(segment) || !/\b\d+(?:[.,]\d+)*|\b(?:above|below|only|unless|if|when)\b/i.test(folded)) return { ok: false, reason: 'missing_value' };
    return { ok: true, signature: fold(segment) };
  }
  if (frame === 'consequence') {
    if (!CONSEQUENCE_VERB.test(segment)) return { ok: false, reason: 'missing_value' };
    if (!/\b(?:late|return|borrow|lamp|expired|frozen|damage|lost|missed)\b/i.test(folded)) return { ok: false, reason: 'missing_attribute' };
    return { ok: true, signature: fold(segment) };
  }
  if (frame === 'power') {
    if (!POWER_CUE.test(segment)) return { ok: false, reason: 'missing_value' };
    return { ok: true, signature: segment.match(POWER_CUE)?.[0] ?? 'power' };
  }
  if (frame === 'acceptance') {
    if (!ACCEPT_CUE.test(segment)) return { ok: false, reason: 'missing_value' };
    return { ok: true, signature: fold(segment) };
  }
  if (frame === 'loan') {
    if (!(LOAN_CUE.test(segment) || NEGATION.test(segment) || RESTRICTION.test(segment))) return { ok: false, reason: 'missing_attribute' };
    if (!(/\b(?:borrow|lend|loan|leave|rent|permit|allow|take)\b/i.test(folded))) return { ok: false, reason: 'missing_attribute' };
    return { ok: true, signature: fold(segment) };
  }
  if (frame === 'polar') {
    if (!(NEGATION.test(segment) || RESTRICTION.test(segment) || /\b(?:allow|permit|require|must|accept|sell|insur|run|travel|free|stop|leave|hold|keep|order|provide|offer|charge|cost|permit)\w*\b/i.test(folded))) {
      return { ok: false, reason: 'missing_attribute' };
    }
    return { ok: true, signature: fold(segment) };
  }
  if (frame === 'keyword' || frame === 'unknown') {
    return { ok: true, signature: fold(segment) };
  }
  return { ok: false, reason: 'unclassified' };
}

function evaluateSingle(frame, info, candidates, policy, options = {}) {
  const { requireCoverage = true } = options;
  const minCoverage = policy.minSubjectCoverage[frame] ?? 0.5;
  const reasons = {};
  const bump = k => { reasons[k] = (reasons[k] ?? 0) + 1; };
  const supported = [];
  const uncertain = [];
  for (const candidate of candidates) {
    if (!candidate || typeof candidate.content !== 'string') { bump('invalid_candidate'); continue; }
    const content = candidate.content;
    const fullConcepts = conceptsOf(content);
    if (!anchorsOk(info, fullConcepts, policy)) { bump('missing_entity'); continue; }
    const cov = coverageOf(info.subject, fullConcepts, policy);
    if (requireCoverage && cov.ratio < minCoverage) { bump(cov.matched === 0 ? 'missing_entity' : 'missing_attribute'); continue; }
    if (!scopedOk(info, fullConcepts, policy)) { bump('missing_modifier'); continue; }
    if (frame === 'keyword' || frame === 'unknown') {
      if (frame === 'unknown') { bump('unclassified_question'); continue; }
      if (cov.ratio < policy.minKeywordCoverage) { bump('low_keyword_coverage'); continue; }
      // A keyword query needs at least one distinctive concept beyond a bare
      // candidate entity; anchors alone are not enough for unknown entities.
      const distinctive = [...info.subject].filter(c => !info.anchorSet.has(c));
      if (!distinctive.length && !info.anchors.length) { bump('no_distinctive_terms'); continue; }
      supported.push({ candidate, signature: fold(content), segment: content });
      continue;
    }
    let matchedEvidence = null;
    let temporalConflict = false;
    for (const segment of segmentsOf(content)) {
      if (!temporalOk(info, segment)) { temporalConflict = true; continue; }
      const ev = evidenceForFrame(frame, info, segment, fullConcepts, policy);
      if (!ev.ok) continue;
      // Same-evidence link: the relation segment must itself mention at least
      // one subject concept when subject terms exist, preventing a value in an
      // unrelated clause of the same fact from supporting the query.
      if (info.subject.size) {
        const segConcepts = conceptsOf(segment);
        const segCov = coverageOf(info.subject, segConcepts, policy);
        const relationShare = segCov.matched / Math.max(1, info.subject.size);
        if (!['polar','loan','consequence','acceptance'].includes(frame) && relationShare < 0.34) continue;
      }
      matchedEvidence = ev;
      break;
    }
    if (!matchedEvidence) {
      if (temporalConflict) { bump('temporal_conflict'); uncertain.push({ candidate, reason: 'temporal_conflict' }); }
      else bump('missing_relation');
      continue;
    }
    // Multiple distinct values in the same candidate for the same requested
    // attribute are treated as internal ambiguity unless the query's scoped
    // qualifiers selected one segment (already checked per segment).
    supported.push({ candidate, signature: matchedEvidence.signature, segment: matchedEvidence.segment ?? content });
  }
  if (!supported.length) {
    return { status: uncertain.length ? 'uncertain' : 'abstained', supported: [], reasons, uncertain };
  }
  // Ambiguity: more than one distinct extracted value for a single-attribute
  // query is uncertain, not supported.
  const signatures = [...new Set(supported.map(s => s.signature).filter(Boolean))];
  if (signatures.length > 1) {
    return { status: 'uncertain', supported: [], reasons: { ...reasons, ambiguous_value: 1 }, uncertain: supported.map(s => ({ candidate: s.candidate, reason: 'ambiguous_value' })) };
  }
  return { status: 'supported', supported: supported.map(s => s.candidate), reasons, uncertain };
}

function uniqueCandidates(list) {
  const seen = new Set();
  const out = [];
  for (const c of list) {
    if (!c || seen.has(c)) continue;
    seen.add(c);
    out.push(c);
  }
  return out;
}

export function evaluateAnswerability(query, candidates, { policy } = {}) {
  if (typeof query !== 'string' || query.trim().length < 2 || query.length > 500) fail('INVALID_QUERY');
  if (!Array.isArray(candidates)) fail('INVALID_CANDIDATES');
  if (candidates.length > 50) fail('INVALID_CANDIDATES');
  const p = normalizeAnswerabilityPolicy(policy);
  const baseDiagnostics = { format: ANSWERABILITY_RESULT_FORMAT, version: ANSWERABILITY_ENGINE_VERSION, examined: candidates.length, frames: [], reasons: {} };
  if (!candidates.length) return { status: 'abstained', candidates: [], diagnostics: { ...baseDiagnostics, reasons: { empty_candidates: 1 } } };
  // Exact-ID / mentioned-ID candidates are protected and pass unchanged with
  // the original ranked list and no filtering or re-ranking.
  if (candidates.some(c => Array.isArray(c?.retrieval?.channels) && c.retrieval.channels.includes('exact_id'))) {
    return { status: 'supported', candidates: [...candidates],
      diagnostics: { ...baseDiagnostics, frames: ['exact_id'], reasons: { exact_id_passthrough: 1 } } };
  }

  const parts = splitQuery(query);
  const inheritedAnchors = properAnchors(query);
  const partResults = [];
  for (const part of parts) {
    const info = queryInfo(part, p, parts.length > 1 ? inheritedAnchors : []);
    const partsFrames = info.frame === 'keyword' || info.frame === 'unknown' ? [info.frame] : [info.frame];
    let result;
    for (const frame of partsFrames) {
      result = evaluateSingle(frame, info, candidates, p);
    }
    partResults.push({ info, result });
  }

  if (partResults.length > 1) {
    const reasons = {};
    const merge = r => { for (const [k, v] of Object.entries(r ?? {})) reasons[k] = (reasons[k] ?? 0) + v; };
    for (const pr of partResults) merge(pr.result.reasons);
    const supportedUnion = uniqueCandidates(partResults.flatMap(pr => pr.result.supported));
    const anySupported = partResults.some(pr => pr.result.status === 'supported');
    const allSupported = partResults.every(pr => pr.result.status === 'supported');
    const anyUncertain = partResults.some(pr => pr.result.status === 'uncertain');
    const frames = partResults.map(pr => pr.info.frame);
    if (allSupported) {
      return { status: 'supported', candidates: supportedUnion, diagnostics: { ...baseDiagnostics, frames, reasons } };
    }
    if (anySupported || anyUncertain) {
      return { status: 'uncertain', candidates: [], diagnostics: { ...baseDiagnostics, frames, reasons: { ...reasons, partial_coverage: 1 } } };
    }
    return { status: 'abstained', candidates: [], diagnostics: { ...baseDiagnostics, frames, reasons } };
  }

  const { info, result } = partResults[0];
  if (result.status === 'supported') {
    return { status: 'supported', candidates: result.supported, diagnostics: { ...baseDiagnostics, frames: [info.frame], reasons: result.reasons } };
  }
  return { status: result.status, candidates: [], diagnostics: { ...baseDiagnostics, frames: [info.frame], reasons: result.reasons } };
}
