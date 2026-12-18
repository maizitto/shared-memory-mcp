/**
 * Deterministic authoring script for the new, isolated Structured CE synthetic
 * development and regression fixtures. It does not read, open or reuse the
 * historical development/validation/blind/holdout datasets, model files or
 * frozen reports. Fresh entities, templates and values are generated here.
 */
import { mkdir, writeFile } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { sha256Hex, payloadSha256, shuffleDeterministic } from '../lib.mjs';
import { SYNTHETIC_FORMAT, SYNTHETIC_VERSION, validateSyntheticDataset } from './dataset.mjs';

const HERE = new URL('./', import.meta.url);
export const SYNTHETIC_SEED = sha256Hex('structured-ce-synthetic-development-v1');
export const SYNTHETIC_FROZEN_AT = '2026-12-18T12:00:00.000Z';
export const SYNTHETIC_AUTHORS = Object.freeze(['structured-ce-synthetic-author']);
export const SYNTHETIC_REVIEWERS = Object.freeze(['synthetic-structural-check-v1', 'synthetic-pair-evidence-check-v1']);

const PREFIXES = [
  'Alveth', 'Brindor', 'Caldris', 'Dorvane', 'Elthar', 'Fyrand', 'Gilmor', 'Hestrel',
  'Ilyon', 'Jormir', 'Kaldor', 'Lumera', 'Morvyn', 'Nethril', 'Orvane', 'Paleth',
  'Quenor', 'Rivane', 'Sorel', 'Taveril', 'Ulveth', 'Veyra', 'Wrendal', 'Xylor',
  'Yarith', 'Zelvor', 'Ambrel', 'Beldor', 'Cindral', 'Draveth', 'Eldrin', 'Faelor',
  'Gorveth', 'Halcyon', 'Ithren', 'Jovarn', 'Kelmor', 'Lirien', 'Mordal', 'Norvane',
  'Ostral', 'Pyrren', 'Quoril', 'Rhuvane', 'Selmor', 'Torvane', 'Uldric', 'Vaelor',
];
const SUFFIXES = ['march', 'weald', 'basin', 'thicket', 'lune', 'bawn', 'crook', 'fen', 'hollow', 'escarp'];
const TYPES = [
  'Glassworks', 'Granary', 'Lighthouse', 'Printworks', 'Clocktower', 'Bathhouse',
  'Apiary', 'Marina', 'Viaduct', 'Kiln', 'Athenaeum', 'Arboretum', 'Planetarium', 'Boathouse',
];
const FIRST_NAMES = ['Orlen', 'Mireva', 'Tavrin', 'Selka', 'Brelan', 'Cordis', 'Yvren', 'Palma', 'Doriel', 'Fenrik'];
const LAST_NAMES = ['Quorin', 'Vesper', 'Haldor', 'Neris', 'Corvale', 'Sorel', 'Tamsin', 'Wrenna', 'Dalen', 'Marlow'];
const COLORS = ['amber', 'cobalt blue', 'dark green', 'ochre', 'silver', 'white'];
const STREET_SUFFIXES = ['Way', 'Close', 'Rise', 'Mews', 'Terrace'];

const LANG_ORDER = ['en', 'it', 'fr', 'es', 'de'];
const EXTRA_LANGS = ['it', 'fr', 'es', 'de'];
let extraCounter = 0;
const extraLang = () => EXTRA_LANGS[extraCounter++ % EXTRA_LANGS.length];

const PICK = (array, index) => array[((index % array.length) + array.length) % array.length];

function makeTypo(entity) {
  const pseudo = entity.split(' ')[0];
  const pos = Math.max(1, Math.floor(pseudo.length / 2));
  const ch = pseudo[pos];
  const replacement = ch.toLowerCase() === 'a' ? 'e' : 'a';
  const next = ch === ch.toUpperCase() ? replacement.toUpperCase() : replacement;
  return entity.replace(pseudo, `${pseudo.slice(0, pos)}${next}${pseudo.slice(pos + 1)}`);
}

function cap(text) { return text.charAt(0).toUpperCase() + text.slice(1); }

// --- Question templates (fresh phrasing; multilingual) ---
const ASK = {
  price: {
    en: e => `What is the standard visit price at ${e}?`,
    it: e => `Qual è il prezzo della visita standard di ${e}?`,
    fr: e => `Quel est le prix de la visite standard de ${e} ?`,
    es: e => `¿Cuál es el precio de la visita estándar de ${e}?`,
    de: e => `Was kostet der Standardbesuch bei ${e}?`,
  },
  parking: {
    en: e => `What is the parking fee at ${e}?`,
    it: e => `Quanto costa il parcheggio di ${e}?`,
    fr: e => `Quel est le tarif de stationnement de ${e} ?`,
    es: e => `¿Cuál es la tarifa de estacionamiento de ${e}?`,
    de: e => `Was kostet das Parken bei ${e}?`,
  },
  delivery: {
    en: e => `What is the delivery fee at ${e}?`,
    it: e => `Quanto costa la consegna di ${e}?`,
    fr: e => `Quel est le tarif de livraison de ${e} ?`,
    es: e => `¿Cuál es la tarifa de entrega de ${e}?`,
    de: e => `Was kostet die Lieferung bei ${e}?`,
  },
  priceUnit: {
    euro: {
      en: e => `What is the standard visit price at ${e} in euros?`,
      it: e => `Qual è il prezzo della visita standard di ${e} in euro?`,
      fr: e => `Quel est le prix de la visite standard de ${e} en euros ?`,
      es: e => `¿Cuál es el precio de la visita estándar de ${e} en euros?`,
      de: e => `Was kostet der Standardbesuch bei ${e} in Euro?`,
    },
    dollar: {
      en: e => `What is the standard visit price at ${e} in dollars?`,
      it: e => `Qual è il prezzo della visita standard di ${e} in dollari?`,
      fr: e => `Quel est le prix de la visite standard de ${e} en dollars ?`,
      es: e => `¿Cuál es el precio de la visita estándar de ${e} en dólares?`,
      de: e => `Was kostet der Standardbesuch bei ${e} in Dollar?`,
    },
  },
  hours: {
    en: e => `What are the opening hours of ${e}?`,
    it: e => `Quali sono gli orari di apertura di ${e}?`,
    fr: e => `Quels sont les horaires d'ouverture de ${e} ?`,
    es: e => `¿Cuál es el horario de apertura de ${e}?`,
    de: e => `Was sind die Öffnungszeiten von ${e}?`,
  },
  hoursSunday: {
    en: e => `What are the Sunday opening hours of ${e}?`,
    it: e => `Quali sono gli orari di apertura della domenica di ${e}?`,
    fr: e => `Quels sont les horaires d'ouverture du dimanche de ${e} ?`,
    es: e => `¿Cuál es el horario de apertura del domingo de ${e}?`,
    de: e => `Was sind die Öffnungszeiten am Sonntag bei ${e}?`,
  },
  hoursNight: {
    en: e => `What are the night opening hours of ${e}?`,
    it: e => `Quali sono gli orari di apertura notturni di ${e}?`,
    fr: e => `Quels sont les horaires d'ouverture nocturnes de ${e} ?`,
    es: e => `¿Cuál es el horario de apertura nocturno de ${e}?`,
    de: e => `Was sind die nächtlichen Öffnungszeiten bei ${e}?`,
  },
  dimension: {
    plain: {
      en: e => `How tall is the tower at ${e}?`,
      it: e => `Quanto è alta la torre di ${e}?`,
      fr: e => `Quelle est la hauteur de la tour de ${e} ?`,
      es: e => `¿Qué altura tiene la torre de ${e}?`,
      de: e => `Wie hoch ist der Turm bei ${e}?`,
    },
    meter: {
      en: e => `How tall is the tower at ${e} in meters?`,
      it: e => `Quanto è alta la torre di ${e} in metri?`,
      fr: e => `Quelle est la hauteur de la tour de ${e} en mètres ?`,
      es: e => `¿Qué altura tiene la torre de ${e} en metros?`,
      de: e => `Wie hoch ist der Turm bei ${e} in Metern?`,
    },
    foot: {
      en: e => `How tall is the tower at ${e} in feet?`,
      it: e => `Quanto è alta la torre di ${e} in piedi?`,
      fr: e => `Quelle est la hauteur de la tour de ${e} en pieds ?`,
      es: e => `¿Qué altura tiene la torre de ${e} en pies?`,
      de: e => `Wie hoch ist der Turm bei ${e} in Fuss?`,
    },
  },
  temperature: {
    plain: {
      en: e => `What is the temperature of the cold room at ${e}?`,
      it: e => `Qual è la temperatura della cella frigorifera di ${e}?`,
      fr: e => `Quelle est la température de la chambre froide de ${e} ?`,
      es: e => `¿Cuál es la temperatura de la cámara fría de ${e}?`,
      de: e => `Welche Temperatur hat die Kühlkammer bei ${e}?`,
    },
    celsius: {
      en: e => `What is the temperature of the cold room at ${e} in Celsius?`,
      it: e => `Qual è la temperatura della cella frigorifera di ${e} in Celsius?`,
      fr: e => `Quelle est la température de la chambre froide de ${e} en Celsius ?`,
      es: e => `¿Cuál es la temperatura de la cámara fría de ${e} en grados Celsius?`,
      de: e => `Welche Temperatur hat die Kühlkammer bei ${e} in Celsius?`,
    },
    fahrenheit: {
      en: e => `What is the temperature of the cold room at ${e} in Fahrenheit?`,
      it: e => `Qual è la temperatura della cella frigorifera di ${e} in Fahrenheit?`,
      fr: e => `Quelle est la température de la chambre froide de ${e} en Fahrenheit ?`,
      es: e => `¿Cuál es la temperatura de la cámara fría de ${e} en grados Fahrenheit?`,
      de: e => `Welche Temperatur hat die Kühlkammer bei ${e} in Fahrenheit?`,
    },
  },
  durationPrivate: {
    en: e => `How long does the private group tour of ${e} last?`,
    it: e => `Quanto dura la visita guidata del gruppo privato di ${e}?`,
    fr: e => `Combien de temps dure la visite guidée du groupe privé de ${e} ?`,
    es: e => `¿Cuánto dura la visita guiada del grupo privado de ${e}?`,
    de: e => `Wie lange dauert die Führung für private Gruppen bei ${e}?`,
  },
  durationNight: {
    en: e => `How long does the night guided tour of ${e} last?`,
    it: e => `Quanto dura la visita guidata notturna di ${e}?`,
    fr: e => `Combien de temps dure la visite guidée nocturne de ${e} ?`,
    es: e => `¿Cuánto dura la visita guiada nocturna de ${e}?`,
    de: e => `Wie lange dauert die nächtliche Führung bei ${e}?`,
  },
  condition: {
    en: e => `Under what condition can visitors access ${e}?`,
    it: e => `A quali condizioni i visitatori possono accedere a ${e}?`,
    fr: e => `À quelles conditions les visiteurs peuvent-ils accéder à ${e} ?`,
    es: e => `¿En qué condiciones pueden acceder los visitantes a ${e}?`,
    de: e => `Unter welcher Bedingung dürfen Besucher ${e} betreten?`,
  },
  withoutGuide: {
    en: e => `Can visitors access ${e} without a guide?`,
    it: e => `I visitatori possono accedere a ${e} senza una guida?`,
    fr: e => `Les visiteurs peuvent-ils accéder à ${e} sans guide ?`,
    es: e => `¿Pueden los visitantes acceder a ${e} sin guía?`,
    de: e => `Können Besucher ${e} ohne Guide betreten?`,
  },
  openFlames: {
    en: e => `Are open flames allowed at ${e}?`,
    it: e => `Le fiamme libere sono ammesse a ${e}?`,
    fr: e => `Les flammes nues sont-elles autorisées à ${e} ?`,
    es: e => `¿Están permitidas las llamas abiertas en ${e}?`,
    de: e => `Sind offene Flammen bei ${e} erlaubt?`,
  },
  glassBottles: {
    en: e => `Are glass bottles allowed at ${e}?`,
    it: e => `Le bottiglie di vetro sono ammesse a ${e}?`,
    fr: e => `Les bouteilles en verre sont-elles autorisées à ${e} ?`,
    es: e => `¿Están permitidas las botellas de vidrio en ${e}?`,
    de: e => `Sind Glasflaschen bei ${e} erlaubt?`,
  },
  priceCurrent: {
    en: e => `What is the current standard visit price at ${e}?`,
    it: e => `Qual è l'attuale prezzo della visita standard di ${e}?`,
    fr: e => `Quel est le prix actuel de la visite standard de ${e} ?`,
    es: e => `¿Cuál es el precio actual de la visita estándar de ${e}?`,
    de: e => `Was ist der aktuelle Preis für den Standardbesuch bei ${e}?`,
  },
  pricePast: {
    en: e => `What was the standard visit price at ${e} before the change?`,
    it: e => `Qual era il prezzo della visita standard di ${e} prima del cambiamento?`,
    fr: e => `Quel était le prix de la visite standard de ${e} avant le changement ?`,
    es: e => `¿Cuál era el precio de la visita estándar de ${e} antes del cambio?`,
    de: e => `Was war der Preis für den Standardbesuch bei ${e} vor der Änderung?`,
  },
  priceYear: year => ({
    en: e => `What is the standard visit price at ${e} in ${year}?`,
    it: e => `Qual è il prezzo della visita standard di ${e} nel ${year}?`,
    fr: e => `Quel est le prix de la visite standard de ${e} en ${year} ?`,
    es: e => `¿Cuál es el precio de la visita estándar de ${e} en ${year}?`,
    de: e => `Was kostet der Standardbesuch bei ${e} im Jahr ${year}?`,
  }),
  parkingCurrent: {
    en: e => `What is the current parking fee at ${e}?`,
    it: e => `Qual è l'attuale tariffa di parcheggio di ${e}?`,
    fr: e => `Quel est le tarif actuel de stationnement de ${e} ?`,
    es: e => `¿Cuál es la tarifa actual de estacionamiento de ${e}?`,
    de: e => `Was ist die aktuelle Parkgebühr bei ${e}?`,
  },
  multiPriceHours: {
    en: e => `For ${e}, what is the standard visit price and what are the opening hours?`,
    it: e => `Per ${e}, qual è il prezzo della visita standard e quali sono gli orari di apertura?`,
    fr: e => `Pour ${e}, quel est le prix de la visite standard et quels sont les horaires d'ouverture ?`,
    es: e => `Para ${e}, ¿cuál es el precio de la visita estándar y cuál es el horario de apertura?`,
    de: e => `Was ist bei ${e} der Preis für den Standardbesuch und was sind die Öffnungszeiten?`,
  },
  multiDimensionPerson: {
    en: e => `For ${e}, how tall is the tower and who is the manager?`,
    it: e => `Per ${e}, quanto è alta la torre e chi è il direttore?`,
    fr: e => `Pour ${e}, quelle est la hauteur de la tour et qui est le directeur ?`,
    es: e => `Para ${e}, ¿qué altura tiene la torre y quién es el gerente?`,
    de: e => `Wie hoch ist bei ${e} der Turm und wer ist die Leitung?`,
  },
  mention: {
    en: id => `What does ${id} say?`,
    it: id => `Cosa dice ${id}?`,
    fr: id => `Que dit ${id} ?`,
    es: id => `¿Qué dice ${id}?`,
    de: id => `Was sagt ${id}?`,
  },
  convPrice: {
    en: e => `Hey, could you tell me the standard visit price at ${e}?`,
    it: e => `Ciao, potresti dirmi il prezzo della visita standard di ${e}?`,
    fr: e => `Bonjour, pourriez-vous me dire le prix de la visite standard de ${e} ?`,
    es: e => `Hola, ¿podrías decirme el precio de la visita estándar de ${e}?`,
    de: e => `Hallo, könnten Sie mir den Preis für den Standardbesuch bei ${e} sagen?`,
  },
  shortPrice: {
    en: e => `${e} price`,
    it: e => `${e} prezzo`,
    fr: e => `${e} prix`,
    es: e => `${e} precio`,
    de: e => `${e} Preis`,
  },
  color: {
    en: e => `What color is the main gate of ${e}?`,
    it: e => `Di che colore è il cancello principale di ${e}?`,
    fr: e => `De quelle couleur est le portail principal de ${e} ?`,
    es: e => `¿De qué color es la puerta principal de ${e}?`,
    de: e => `Welche Farbe hat das Haupttor von ${e}?`,
  },
  contact: {
    en: e => `What is the booking email address for ${e}?`,
    it: e => `Qual è l'email di prenotazione di ${e}?`,
    fr: e => `Quel est le courriel de réservation de ${e} ?`,
    es: e => `¿Cuál es el correo de reserva de ${e}?`,
    de: e => `Was ist die Buchungs-E-Mail für ${e}?`,
  },
};


function buildGroups() {
  const combos = [];
  for (const prefix of PREFIXES) for (const suffix of SUFFIXES) combos.push(`${prefix}${suffix}`);
  const ordered = shuffleDeterministic(combos, `${SYNTHETIC_SEED}:combos`);
  if (ordered.length < 64) throw new Error('Not enough synthetic name combinations');
  const groups = [];
  for (let i = 0; i < 48; i++) {
    const pseudo = ordered[i];
    const type = TYPES[i % TYPES.length];
    const entity = `${pseudo} ${type}`;
    groups.push({
      local: i + 1,
      index: i,
      role: i < 12 ? 'constraint' : i < 20 ? 'temporal' : i < 28 ? 'conflict' : i < 36 ? 'multi_exact' : i < 42 ? 'negative' : 'eligibility',
      pseudo,
      type,
      entity,
      group_id: `grp.syn.${String(i + 1).padStart(4, '0')}`,
      facts: [],
    });
  }
  return { groups, siblingPool: ordered.slice(48, 64) };
}

function publicFact(fact) {
  return {
    id: fact.id, group_id: fact.group_id, split: fact.split, content: fact.content, language: 'en',
    ...(fact.history ? { history: fact.history } : {}), state: fact.state,
    valid_from: fact.valid_from, expires_at: fact.expires_at, source: fact.source,
  };
}

function makeFact(group, role, { content, state = 'current', valid_from = '2025-01-01', expires_at = null, history, value, kind, answerShape }) {
  const suffix = ` The ${group.pseudo} ${group.type} register notes this.`;
  const fact = {
    id: `fact.syn.g${String(group.local).padStart(4, '0')}.${role}`,
    group_id: group.group_id, split: group.split ?? 'synthetic-development',
    content: `${content}${suffix}`, language: 'en', ...(history ? { history: history.map(item => `${item}${suffix}`) } : {}), state,
    valid_from, expires_at, source: 'fictional structured-ce synthetic corpus',
    _kind: kind, _value: value, _answerShape: answerShape,
  };
  group.facts.push(fact);
  return fact;
}

function addAnnotation(q, subject, attribute, value, polarity, temporalScope, modifiers, ambiguity, answerShape) {
  q.annotation = { subject, attribute, value, polarity, temporal_scope: temporalScope, modifiers, ambiguity, answer_shape: answerShape };
  return q;
}

function addQuery(ctx, group, spec) {
  const language = spec.language;
  const id = `q.syn.${String(ctx.querySerial++).padStart(4, '0')}`;
  const q = {
    id, group_id: group.group_id, split: group.split ?? 'synthetic-development', language,
    category: spec.category, query: spec.query, expected_status: spec.expectedStatus,
    relevant_fact_ids: spec.relevant ?? [], required_fact_ids: spec.required ?? [], excluded_fact_ids: spec.excluded ?? [],
    annotation: null, rationale: spec.rationale ?? 'Synthetic gold verified from generated fixtures.',
    author_id: SYNTHETIC_AUTHORS[0], reviewer_ids: [...SYNTHETIC_REVIEWERS],
    template_family: spec.templateFamily, ...(spec.pairId ? { pair_id: spec.pairId, pair_role: spec.pairRole } : {}),
  };
  addAnnotation(q, spec.subject, spec.attribute, spec.value ?? null, spec.polarity ?? 'not_applicable',
    spec.temporalScope ?? 'not_applicable', spec.modifiers ?? [], spec.ambiguity ?? false, spec.answerShape ?? spec.annotationShape ?? 'none');
  ctx.queries.push(q);
  return q;
}

function buildConstraintGroup(ctx, group) {
  const E = group.entity;
  const kindGroup = ['price_hours_duration', 'unit', 'scope'][group.index % 3];
  const price = 6 + (group.index % 5) * 3;
  const park = 3 + (group.index % 4);
  const dur = 30 + (group.index % 4) * 10;
  const privateDur = dur + 25;
  const height = 14 + (group.index % 5) * 4;
  const temp = 3 + (group.index % 4) * 2;
  const start = `0${8 + (group.index % 2)}:00`;
  const end = `${15 + (group.index % 3)}:30`;
  const sunStart = `1${0 + (group.index % 2)}:00`;
  const sunEnd = `1${4 + (group.index % 2)}:00`;

  if (kindGroup === 'price_hours_duration') {
    const priceFact = makeFact(group, 'price', {
      content: `At ${E}, a standard visit costs ${price} euros.`, value: `${price} euros`, kind: 'price', answerShape: 'money',
    });
    const parkingFact = makeFact(group, 'parking', {
      content: `Parking at ${E} costs ${park} euros.`, value: `${park} euros`, kind: 'price', answerShape: 'money',
    });
    const hoursFact = makeFact(group, 'hours', {
      content: `${E} opening hours are Monday to Friday from ${start} to ${end}.`, value: `${start} to ${end}`, kind: 'hours', answerShape: 'time',
    });
    const sundayFact = makeFact(group, 'sunday', {
      content: `On Sundays, the opening hours of ${E} are from ${sunStart} to ${sunEnd}.`, value: `${sunStart} to ${sunEnd}`, kind: 'hours', answerShape: 'time',
    });
    const durationFact = makeFact(group, 'duration', {
      content: `A guided tour of ${E} lasts ${dur} minutes.`, value: `${dur} minutes`, kind: 'duration', answerShape: 'time',
    });
    const privateFact = makeFact(group, 'private', {
      content: `A private group tour of ${E} lasts ${privateDur} minutes.`, value: `${privateDur} minutes`, kind: 'duration', answerShape: 'time',
    });
    const pairs = [
      {
        focus: 'qual_parking_delivery',
        positive: { category: 'constraint_qualifier', template: ASK.parking, fact: parkingFact, value: `${park} euros`, kind: 'price', shape: 'money', modifiers: ['parking'] },
        negative: { category: 'constraint_qualifier', template: ASK.delivery, attribute: 'price', modifiers: ['delivery'], value: null },
      },
      {
        focus: 'qual_private_night',
        positive: { category: 'constraint_qualifier', template: ASK.durationPrivate, fact: privateFact, value: `${privateDur} minutes`, kind: 'duration', shape: 'time', modifiers: ['private', 'group'] },
        negative: { category: 'constraint_qualifier', template: ASK.durationNight, attribute: 'duration', modifiers: ['night'], value: null },
      },
      {
        focus: 'qual_sunday_night',
        positive: { category: 'constraint_qualifier', template: ASK.hoursSunday, fact: sundayFact, value: `${sunStart} to ${sunEnd}`, kind: 'hours', shape: 'time', modifiers: ['sunday'] },
        negative: { category: 'constraint_qualifier', template: ASK.hoursNight, attribute: 'hours', modifiers: ['night'], value: null },
      },
    ];
    emitPairs(ctx, group, pairs, ['parking', 'private', 'sunday']);
  } else if (kindGroup === 'unit') {
    const priceFact = makeFact(group, 'price', {
      content: `At ${E}, a standard visit costs ${price} euros.`, value: `${price} euros`, kind: 'price', answerShape: 'money',
    });
    const heightFact = makeFact(group, 'height', {
      content: `The tower at ${E} is ${height} meters tall.`, value: `${height} meters`, kind: 'dimension', answerShape: 'dimension',
    });
    const tempFact = makeFact(group, 'temp', {
      content: `The cold room at ${E} is kept at ${temp} degrees Celsius.`, value: `${temp} degrees Celsius`, kind: 'temperature', answerShape: 'temperature',
    });
    const pairs = [
      {
        focus: 'unit_price_euro_dollar',
        positive: { category: 'constraint_unit', template: ASK.priceUnit.euro, fact: priceFact, value: `${price} euros`, kind: 'price', shape: 'money', modifiers: ['euro'] },
        negative: { category: 'constraint_unit', template: ASK.priceUnit.dollar, attribute: 'price', modifiers: ['dollar'], value: null },
      },
      {
        focus: 'unit_dimension_meter_foot',
        positive: { category: 'constraint_unit', template: ASK.dimension.meter, fact: heightFact, value: `${height} meters`, kind: 'dimension', shape: 'dimension', modifiers: ['meter'] },
        negative: { category: 'constraint_unit', template: ASK.dimension.foot, attribute: 'dimension', modifiers: ['foot'], value: null },
      },
      {
        focus: 'unit_temperature_celsius_fahrenheit',
        positive: { category: 'constraint_unit', template: ASK.temperature.celsius, fact: tempFact, value: `${temp} degrees Celsius`, kind: 'temperature', shape: 'temperature', modifiers: ['celsius'] },
        negative: { category: 'constraint_unit', template: ASK.temperature.fahrenheit, attribute: 'temperature', modifiers: ['fahrenheit'], value: null },
      },
    ];
    emitPairs(ctx, group, pairs, ['price', 'height', 'temp']);
  } else {
    const conditionFact = makeFact(group, 'condition', {
      content: `Visitors may access ${E} only with a guide.`, value: 'only with a guide', kind: 'condition', answerShape: 'condition',
    });
    const negationFact = makeFact(group, 'negation', {
      content: `Open flames are not permitted at ${E}.`, value: 'open flames not permitted', kind: 'negation', answerShape: 'polar',
    });
    const pairs = [
      {
        focus: 'scope_condition_without_guide',
        positive: { category: 'constraint_scope', template: ASK.condition, fact: conditionFact, value: 'only with a guide', kind: 'condition', shape: 'condition', modifiers: ['guide'], polarity: 'restricted' },
        negative: { category: 'constraint_scope', template: ASK.withoutGuide, attribute: 'condition', modifiers: ['guide'], value: null },
      },
      {
        focus: 'scope_negation_flames_bottles',
        positive: { category: 'constraint_scope', template: ASK.openFlames, fact: negationFact, value: 'open flames not permitted', kind: 'negation', shape: 'polar', modifiers: ['open flames'], polarity: 'negative' },
        negative: { category: 'constraint_scope', template: ASK.glassBottles, attribute: 'negation', modifiers: ['glass bottles'], value: null },
      },
    ];
    emitPairs(ctx, group, pairs, ['condition', 'negation']);
  }
  group.split = 'synthetic-development';
}

function emitPairs(ctx, group, pairs, factKeys) {
  for (const pair of pairs) {
    const baseLang = 'en';
    const secondLang = extraLang();
    for (const language of [baseLang, secondLang]) {
      const pairId = `pair.syn.g${String(group.local).padStart(4, '0')}.${pair.focus}.${language}`;
      const pos = pair.positive;
      addQuery(ctx, group, {
        language, category: pos.category, query: pos.template[language](group.entity),
        expectedStatus: 'supported', relevant: [pos.fact.id], required: [pos.fact.id],
        subject: group.entity, attribute: pos.kind, value: pos.value, polarity: pos.polarity ?? 'positive',
        temporalScope: 'current', modifiers: pos.modifiers ?? [], ambiguity: false, answerShape: pos.shape,
        templateFamily: `syn:${pos.category}:${pair.focus}:pos`, pairId, pairRole: 'positive',
      });
      const neg = pair.negative;
      addQuery(ctx, group, {
        language, category: neg.category, query: neg.template[language](group.entity),
        expectedStatus: 'abstained', relevant: [], required: [],
        subject: group.entity, attribute: neg.attribute, value: null, polarity: 'not_applicable',
        temporalScope: 'not_applicable', modifiers: neg.modifiers ?? [], ambiguity: false, answerShape: 'none',
        templateFamily: `syn:${neg.category}:${pair.focus}:neg`, pairId, pairRole: 'negative',
        rationale: 'Paired negative removes or conflicts with a requested qualifier, unit or scope.',
      });
    }
  }
}

function buildTemporalGroup(ctx, group) {
  const E = group.entity;
  const first = 6 + (group.index % 4) * 4;
  const second = first + 5;
  const old = second + 7;
  const current = makeFact(group, 'price', {
    content: `At ${E}, a standard visit costs ${second} euros.`,
    history: [`At ${E}, a standard visit costs ${old} euros.`],
    value: `${second} euros`, kind: 'price', answerShape: 'money',
    valid_from: '2026-01-01', expires_at: '2027-01-01',
  });
  const pairs = [
    {
      focus: 'temporal_current_past',
      positive: { category: 'temporality', template: ASK.priceCurrent, fact: current, value: `${second} euros`, shape: 'money' },
      negative: { category: 'temporality', template: ASK.pricePast, value: `${old} euros`, modifiers: [] },
    },
    {
      focus: 'temporal_window_2026_2024',
      positive: { category: 'temporality', template: ASK.priceYear(2026), fact: current, value: `${second} euros`, shape: 'money' },
      negative: { category: 'temporality', template: ASK.priceYear(2024), value: `${second} euros`, modifiers: [] },
    },
  ];
  emitTemporalPairs(ctx, group, pairs);
  if (group.index < 16) {
    const oldParking = 12 + (group.index % 3) * 2;
    const newParking = oldParking - 3;
    const correction = makeFact(group, 'correction', {
      content: `Previously the parking fee at ${E} was ${oldParking} euros; the parking fee at ${E} is now ${newParking} euros.`,
      value: `${newParking} euros`, kind: 'price', answerShape: 'money',
    });
    addQuery(ctx, group, {
      language: ['en', 'it', 'fr', 'es'][group.index % 4], category: 'temporal_correction',
      query: ASK.parkingCurrent[['en', 'it', 'fr', 'es'][group.index % 4]](E),
      expectedStatus: 'supported', relevant: [correction.id], required: [correction.id],
      subject: E, attribute: 'price', value: `${newParking} euros`, polarity: 'positive', temporalScope: 'current',
      modifiers: ['parking'], ambiguity: false, answerShape: 'money',
      templateFamily: 'syn:temporal_correction:current', rationale: 'Current value in a correction sentence; not an ambiguity.',
    });
  }
}

function emitTemporalPairs(ctx, group, pairs) {
  for (const pair of pairs) {
    const secondLang = extraLang();
    for (const language of ['en', secondLang]) {
      const pairId = `pair.syn.g${String(group.local).padStart(4, '0')}.${pair.focus}.${language}`;
      const pos = pair.positive;
      addQuery(ctx, group, {
        language, category: pos.category, query: pos.template[language](group.entity),
        expectedStatus: 'supported', relevant: [pos.fact.id], required: [pos.fact.id],
        subject: group.entity, attribute: 'price', value: pos.value, polarity: 'positive', temporalScope: 'current',
        modifiers: pos.modifiers ?? [], ambiguity: false, answerShape: pos.shape,
        templateFamily: `syn:${pos.category}:${pair.focus}:pos`, pairId, pairRole: 'positive',
      });
      const neg = pair.negative;
      addQuery(ctx, group, {
        language, category: neg.category, query: neg.template[language](group.entity),
        expectedStatus: 'abstained', relevant: [], required: [],
        subject: group.entity, attribute: 'price', value: neg.value, polarity: 'not_applicable', temporalScope: 'past',
        modifiers: neg.modifiers ?? [], ambiguity: false, answerShape: 'none',
        templateFamily: `syn:${neg.category}:${pair.focus}:neg`, pairId, pairRole: 'negative',
        rationale: 'Paired temporal negative asks a superseded value or an uncovered validity year.',
      });
    }
  }
}

function buildConflictGroup(ctx, group) {
  const E = group.entity;
  const v1 = 4 + (group.index % 3) * 2;
  const v2 = v1 + 3;
  const base = 8 + (group.index % 4) * 3;
  const c1 = makeFact(group, 'conflict1', {
    content: `Parking at ${E} costs ${v1} euros.`, value: `${v1} euros`, kind: 'price', answerShape: 'money',
  });
  const c2 = makeFact(group, 'conflict2', {
    content: `Parking at ${E} costs ${v2} euros.`, value: `${v2} euros`, kind: 'price', answerShape: 'money',
  });
  const standard = makeFact(group, 'standard', {
    content: `At ${E}, a standard visit costs ${base} euros.`, value: `${base} euros`, kind: 'price', answerShape: 'money',
  });
  const hours = makeFact(group, 'hours', {
    content: `${E} opening hours are Monday to Friday from 09:00 to 16:30.`, value: '09:00 to 16:30', kind: 'hours', answerShape: 'time',
  });
  const controls = [];
  const secondLang = extraLang();
  for (const language of ['en', secondLang]) {
    const pairId = `pair.syn.g${String(group.local).padStart(4, '0')}.conflict_control.${language}`;
    addQuery(ctx, group, {
      language, category: 'ambiguity_conflict', query: ASK.parking[language](E),
      expectedStatus: 'uncertain', relevant: [c1.id, c2.id], required: [],
      subject: E, attribute: 'price', value: null, polarity: 'not_applicable', temporalScope: 'current',
      modifiers: ['parking'], ambiguity: true, answerShape: 'money',
      templateFamily: 'syn:ambiguity_conflict:parking', pairId, pairRole: 'ambiguous',
      rationale: 'Two current facts give incompatible parking fees for the same entity and scope.',
    });
    addQuery(ctx, group, {
      language, category: 'ambiguity_control', query: ASK.price[language](E),
      expectedStatus: 'supported', relevant: [standard.id], required: [standard.id],
      subject: E, attribute: 'price', value: `${base} euros`, polarity: 'positive', temporalScope: 'current',
      modifiers: ['standard'], ambiguity: false, answerShape: 'money',
      templateFamily: 'syn:ambiguity_control:standard_price', pairId, pairRole: 'control',
      rationale: 'Control: same entity/attribute but a different scope qualifier must remain a valid supported answer.',
    });
    controls.push(language);
  }
  const multiLang = extraLang();
  addQuery(ctx, group, {
    language: multiLang, category: 'multi_fact', query: ASK.multiPriceHours[multiLang](E),
    expectedStatus: 'supported', relevant: [standard.id, hours.id], required: [standard.id, hours.id],
    subject: E, attribute: 'price+hours', value: `${base} euros ; 09:00 to 16:30`, polarity: 'positive',
    temporalScope: 'current', modifiers: [], ambiguity: false, answerShape: 'money+time',
    templateFamily: 'syn:multi_fact:price_hours_conflict_control',
    rationale: 'Multi-fact control: distinct attributes in one query are not an ambiguity.',
  });
}

function buildMultiExactGroup(ctx, group) {
  const E = group.entity;
  const price = 7 + (group.index % 4) * 3;
  const height = 16 + (group.index % 5) * 3;
  const first = FIRST_NAMES[group.index % FIRST_NAMES.length];
  const last = LAST_NAMES[(group.index * 3 + 1) % LAST_NAMES.length];
  const priceFact = makeFact(group, 'price', {
    content: `At ${E}, a standard visit costs ${price} euros.`, value: `${price} euros`, kind: 'price', answerShape: 'money',
  });
  const hoursFact = makeFact(group, 'hours', {
    content: `${E} opening hours are Monday to Friday from 09:00 to 16:30.`, value: '09:00 to 16:30', kind: 'hours', answerShape: 'time',
  });
  const heightFact = makeFact(group, 'height', {
    content: `The tower at ${E} is ${height} meters tall.`, value: `${height} meters`, kind: 'dimension', answerShape: 'dimension',
  });
  const personFact = makeFact(group, 'person', {
    content: `The manager of ${E} is ${first} ${last}.`, value: `${first} ${last}`, kind: 'person', answerShape: 'person',
  });
  const color = PICK(COLORS, group.index);
  const colorFact = makeFact(group, 'color', {
    content: `The main gate of ${E} is painted ${color}.`, value: color, kind: 'color', answerShape: 'color',
  });
  const secondLang = extraLang();
  for (const language of ['en', secondLang]) {
    const pairId = `pair.syn.g${String(group.local).padStart(4, '0')}.multi_price_hours.${language}`;
    addQuery(ctx, group, {
      language, category: 'multi_fact', query: ASK.multiPriceHours[language](E),
      expectedStatus: 'supported', relevant: [priceFact.id, hoursFact.id], required: [priceFact.id, hoursFact.id],
      subject: E, attribute: 'price+hours', value: `${price} euros ; 09:00 to 16:30`,
      polarity: 'positive', temporalScope: 'current', modifiers: [], ambiguity: false, answerShape: 'money+time',
      templateFamily: 'syn:multi_fact:price_hours', pairId: `${pairId}.multi`, pairRole: 'positive',
    });
    const pairId2 = `pair.syn.g${String(group.local).padStart(4, '0')}.multi_dimension_person.${language}`;
    addQuery(ctx, group, {
      language, category: 'multi_fact', query: ASK.multiDimensionPerson[language](E),
      expectedStatus: 'supported', relevant: [heightFact.id, personFact.id], required: [heightFact.id, personFact.id],
      subject: E, attribute: 'dimension+person', value: `${height} meters ; ${first} ${last}`,
      polarity: 'positive', temporalScope: 'current', modifiers: [], ambiguity: false, answerShape: 'dimension+person',
      templateFamily: 'syn:multi_fact:dimension_person', pairId: pairId2, pairRole: 'positive',
    });
  }
  addQuery(ctx, group, {
    language: 'en', category: 'exact_id', query: priceFact.id,
    expectedStatus: 'supported', relevant: [priceFact.id], required: [priceFact.id],
    subject: E, attribute: 'price', value: `${price} euros`, polarity: 'positive', temporalScope: 'current',
    modifiers: [], ambiguity: false, answerShape: 'money',
    templateFamily: 'syn:exact_id:bare',
  });
  const mentionLang = extraLang();
  addQuery(ctx, group, {
    language: mentionLang, category: 'exact_id', query: ASK.mention[mentionLang](personFact.id),
    expectedStatus: 'supported', relevant: [personFact.id], required: [personFact.id],
    subject: E, attribute: 'person', value: `${first} ${last}`, polarity: 'positive', temporalScope: 'current',
    modifiers: [], ambiguity: false, answerShape: 'person',
    templateFamily: 'syn:exact_id:mention',
  });
}

function buildNegativeGroup(ctx, group, siblingPool) {
  const E = group.entity;
  const price = 5 + (group.index % 5) * 2;
  const color = PICK(COLORS, group.index + 1);
  const priceFact = makeFact(group, 'price', {
    content: `At ${E}, a standard visit costs ${price} euros.`, value: `${price} euros`, kind: 'price', answerShape: 'money',
  });
  makeFact(group, 'hours', {
    content: `${E} opening hours are Monday to Friday from 09:00 to 16:30.`, value: '09:00 to 16:30', kind: 'hours', answerShape: 'time',
  });
  const colorFact = makeFact(group, 'color', {
    content: `The main gate of ${E} is painted ${color}.`, value: color, kind: 'color', answerShape: 'color',
  });
  const negationFact = makeFact(group, 'negation', {
    content: `Open flames are not permitted at ${E}.`, value: 'open flames not permitted', kind: 'negation', answerShape: 'polar',
  });
  const siblingPseudo = siblingPool[group.index % siblingPool.length];
  const sibling = `${siblingPseudo} ${group.type}`;
  const oppositeLang = extraLang();
  const pairs = [
    {
      focus: 'wrong_attribute_color_contact',
      positive: { lang: oppositeLang, category: 'wrong_attribute_pair', template: ASK.color, fact: colorFact, value: color, kind: 'color', shape: 'color', modifiers: [] },
      negative: { lang: oppositeLang, category: 'wrong_attribute_pair', template: ASK.contact, attribute: 'contact', modifiers: [], value: null },
    },
    {
      focus: 'wrong_entity_known_sibling',
      positive: { lang: 'en', category: 'wrong_entity_pair', template: ASK.price, fact: priceFact, value: `${price} euros`, kind: 'price', shape: 'money', modifiers: [], subjectOverride: E },
      negative: { lang: 'en', category: 'wrong_entity_pair', template: ASK.price, attribute: 'price', modifiers: [], value: null, subjectOverride: sibling },
    },
    {
      focus: 'negation_open_flames_bottles',
      positive: { lang: 'en', category: 'negation_pair', template: ASK.openFlames, fact: negationFact, value: 'open flames not permitted', kind: 'negation', shape: 'polar', modifiers: ['open flames'], polarity: 'negative' },
      negative: { lang: 'en', category: 'negation_pair', template: ASK.glassBottles, attribute: 'negation', modifiers: ['glass bottles'], value: null },
    },
  ];
  for (const pair of pairs) {
    const pairId = `pair.syn.g${String(group.local).padStart(4, '0')}.${pair.focus}.${pair.positive.lang}`;
    const pos = pair.positive;
    addQuery(ctx, group, {
      language: pos.lang, category: pos.category, query: pos.template[pos.lang](pos.subjectOverride ?? E),
      expectedStatus: 'supported', relevant: [pos.fact.id], required: [pos.fact.id],
      subject: pos.subjectOverride ?? E, attribute: pos.kind, value: pos.value, polarity: pos.polarity ?? 'positive',
      temporalScope: 'current', modifiers: pos.modifiers ?? [], ambiguity: false, answerShape: pos.shape,
      templateFamily: `syn:${pos.category}:${pair.focus}:pos`, pairId, pairRole: 'positive',
    });
    const neg = pair.negative;
    addQuery(ctx, group, {
      language: neg.lang, category: neg.category, query: neg.template[neg.lang](neg.subjectOverride ?? E),
      expectedStatus: 'abstained', relevant: [], required: [],
      subject: neg.subjectOverride ?? E, attribute: neg.attribute, value: null, polarity: 'not_applicable',
      temporalScope: 'not_applicable', modifiers: neg.modifiers ?? [], ambiguity: false, answerShape: 'none',
      templateFamily: `syn:${neg.category}:${pair.focus}:neg`, pairId, pairRole: 'negative',
      rationale: 'Paired negative asks an absent attribute/entity/restricted item.',
    });
  }
  const typoQuery = ASK.price.en(makeTypo(E));
  addQuery(ctx, group, {
    language: 'en', category: 'typo_short_conversational', query: typoQuery,
    expectedStatus: 'supported', relevant: [priceFact.id], required: [priceFact.id],
    subject: E, attribute: 'price', value: `${price} euros`, polarity: 'positive', temporalScope: 'current',
    modifiers: ['standard'], ambiguity: false, answerShape: 'money',
    templateFamily: 'syn:typo_short_conversational:typo',
  });
  const shortLang = extraLang();
  addQuery(ctx, group, {
    language: shortLang, category: 'typo_short_conversational', query: ASK.shortPrice[shortLang](E),
    expectedStatus: 'supported', relevant: [priceFact.id], required: [priceFact.id],
    subject: E, attribute: 'price', value: `${price} euros`, polarity: 'positive', temporalScope: 'current',
    modifiers: [], ambiguity: false, answerShape: 'money',
    templateFamily: 'syn:typo_short_conversational:short',
  });
  const convLang = extraLang();
  addQuery(ctx, group, {
    language: convLang, category: 'typo_short_conversational', query: ASK.convPrice[convLang](E),
    expectedStatus: 'supported', relevant: [priceFact.id], required: [priceFact.id],
    subject: E, attribute: 'price', value: `${price} euros`, polarity: 'positive', temporalScope: 'current',
    modifiers: ['standard'], ambiguity: false, answerShape: 'money',
    templateFamily: 'syn:typo_short_conversational:conversational',
  });
}

function buildEligibilityGroup(ctx, group, stateIndex) {
  const E = group.entity;
  const states = ['deleted', 'expired', 'future', 'foreign_owner'];
  const state = states[stateIndex % states.length];
  const height = 19 + stateIndex * 3;
  const hidden = makeFact(group, 'hidden', {
    content: `The tower at ${E} is ${height} meters tall.`, value: `${height} meters`, kind: 'dimension', answerShape: 'dimension',
    state,
    valid_from: state === 'future' ? '2999-01-01' : '2025-01-01',
    expires_at: state === 'expired' ? '2025-06-01' : null,
  });
  makeFact(group, 'price', {
    content: `At ${E}, a standard visit costs 9 euros.`, value: '9 euros', kind: 'price', answerShape: 'money',
  });
  makeFact(group, 'color', {
    content: `The main gate of ${E} is painted silver.`, value: 'silver', kind: 'color', answerShape: 'color',
  });
  const lang = extraLang();
  addQuery(ctx, group, {
    language: lang, category: 'eligibility', query: ASK.dimension.plain[lang](E),
    expectedStatus: 'abstained', relevant: [], required: [], excluded: [hidden.id],
    subject: E, attribute: 'dimension', value: `${height} meters`, polarity: 'not_applicable', temporalScope: 'not_applicable',
    modifiers: [], ambiguity: false, answerShape: 'none',
    templateFamily: `syn:eligibility:${state}`,
    rationale: 'Only a hidden-state fact carries this attribute; canonical retrieval must not return it.',
  });
  const unknownSubjects = ['Vaelor', 'Ombral', 'Kestrix', 'Ythrene', 'Peldor', 'Zamir'];
  const unknownSubject = unknownSubjects[stateIndex % unknownSubjects.length];
  addQuery(ctx, group, {
    language: 'en', category: 'unknown_unclassified',
    query: `Which imaginary composer wrote the ${unknownSubject} ${stateIndex % 2 ? 'nocturne' : 'suite'}?`,
    expectedStatus: 'abstained', relevant: [], required: [],
    subject: unknownSubject, attribute: 'unknown', value: null, polarity: 'not_applicable',
    temporalScope: 'not_applicable', modifiers: [], ambiguity: false, answerShape: 'unknown',
    templateFamily: 'syn:unknown_unclassified',
    rationale: 'Unknown invented subject absent from every fact.',
  });
}

export function generateSynthetic(split = 'synthetic-development') {
  const { groups, siblingPool } = buildGroups();
  for (const group of groups) group.split = split;
  const ctx = { queries: [], querySerial: 1 };
  for (const group of groups) {
    if (group.role === 'constraint') buildConstraintGroup(ctx, group);
    else if (group.role === 'temporal') buildTemporalGroup(ctx, group);
    else if (group.role === 'conflict') buildConflictGroup(ctx, group);
    else if (group.role === 'multi_exact') buildMultiExactGroup(ctx, group);
    else if (group.role === 'negative') buildNegativeGroup(ctx, group, siblingPool);
    else if (group.role === 'eligibility') buildEligibilityGroup(ctx, group, group.index - 42);
  }
  const facts = groups.flatMap(g => g.facts.map(f => publicFact({ ...f, split })));
  const queries = ctx.queries;
  const doc = {
    format: SYNTHETIC_FORMAT,
    version: SYNTHETIC_VERSION,
    manifest: {
      dataset_sha256: '',
      split,
      seed: SYNTHETIC_SEED,
      split_rule: 'deterministic synthetic group role assignment; no cross-split reuse',
      authors: [...SYNTHETIC_AUTHORS],
      reviewers: [...SYNTHETIC_REVIEWERS],
      frozen_at: SYNTHETIC_FROZEN_AT,
      blind_commitment_sha256: null,
      description: 'New synthetic development/regression fixtures for the isolated Structured CE experiment; not the historical benchmark.',
      counts: { groups: groups.length, facts: facts.length, queries: queries.length },
    },
    facts,
    queries,
  };
  doc.manifest.dataset_sha256 = payloadSha256(doc);
  return doc;
}

export function generateRegressions() {
  const groupId = 'grp.syn.reg.0001';
  const entity = 'Vesperlyn Glassworks';
  const facts = [
    { id: 'fact.syn.reg.price', group_id: groupId, split: 'synthetic-regressions', content: `At ${entity}, a standard visit costs 9 euros.`, language: 'en', state: 'current', valid_from: '2026-01-01', expires_at: null, source: 'fictional structured-ce regression corpus' },
    { id: 'fact.syn.reg.parking', group_id: groupId, split: 'synthetic-regressions', content: `Parking at ${entity} costs 4 euros.`, language: 'en', state: 'current', valid_from: '2026-01-01', expires_at: null, source: 'fictional structured-ce regression corpus' },
    { id: 'fact.syn.reg.parking2', group_id: groupId, split: 'synthetic-regressions', content: `Parking at ${entity} costs 7 euros.`, language: 'en', state: 'current', valid_from: '2026-01-01', expires_at: null, source: 'fictional structured-ce regression corpus' },
    { id: 'fact.syn.reg.height', group_id: groupId, split: 'synthetic-regressions', content: `The tower at ${entity} is 18 meters tall.`, language: 'en', state: 'current', valid_from: '2026-01-01', expires_at: null, source: 'fictional structured-ce regression corpus' },
    { id: 'fact.syn.reg.hours', group_id: groupId, split: 'synthetic-regressions', content: `${entity} opens Monday to Friday from 09:00 to 16:30.`, language: 'en', state: 'current', valid_from: '2026-01-01', expires_at: null, source: 'fictional structured-ce regression corpus' },
    { id: 'fact.syn.reg.condition', group_id: groupId, split: 'synthetic-regressions', content: `Access to ${entity} is allowed only with a guide.`, language: 'en', state: 'current', valid_from: '2026-01-01', expires_at: null, source: 'fictional structured-ce regression corpus' },
    { id: 'fact.syn.reg.correction', group_id: groupId, split: 'synthetic-regressions', content: `Previously the booking fee at ${entity} was 12 euros; the booking fee at ${entity} is now 8 euros.`, language: 'en', state: 'current', valid_from: '2026-01-01', expires_at: null, source: 'fictional structured-ce regression corpus', history: [`At ${entity}, a standard visit costs 15 euros.`] },
  ];
  const makeQuery = (id, category, language, query, expected, required, relevant, annotation, pairId, pairRole) => ({
    id, group_id: groupId, split: 'synthetic-regressions', language, category, query, expected_status: expected,
    relevant_fact_ids: relevant, required_fact_ids: required, excluded_fact_ids: [],
    annotation, rationale: 'Synthetic component regression fixture.', author_id: SYNTHETIC_AUTHORS[0],
    reviewer_ids: [...SYNTHETIC_REVIEWERS], template_family: `syn-reg:${category}`,
    ...(pairId ? { pair_id: pairId, pair_role: pairRole } : {}),
  });
  const ann = (subject, attribute, value, polarity, temporal_scope, modifiers, ambiguity, answer_shape) =>
    ({ subject, attribute, value, polarity, temporal_scope, modifiers, ambiguity, answer_shape });
  const queries = [
    makeQuery('q.syn.reg.001', 'constraint_qualifier', 'en', `What is the standard visit price at ${entity}?`, 'supported',
      ['fact.syn.reg.price'], ['fact.syn.reg.price'], ann(entity, 'price', '9 euros', 'positive', 'current', ['standard'], false, 'money')),
    makeQuery('q.syn.reg.002', 'constraint_qualifier', 'it', `Quanto costa la consegna di ${entity}?`, 'abstained', [], [],
      ann(entity, 'price', null, 'not_applicable', 'not_applicable', ['delivery'], false, 'none')),
    makeQuery('q.syn.reg.003', 'constraint_unit', 'fr', `Quelle est la hauteur de la tour de ${entity} en pieds ?`, 'abstained', [], [],
      ann(entity, 'dimension', null, 'not_applicable', 'not_applicable', ['foot'], false, 'none')),
    makeQuery('q.syn.reg.004', 'ambiguity_conflict', 'en', `What does parking cost at ${entity}?`, 'uncertain',
      [], ['fact.syn.reg.parking', 'fact.syn.reg.parking2'], ann(entity, 'price', null, 'not_applicable', 'current', ['parking'], true, 'money')),
    makeQuery('q.syn.reg.005', 'temporality', 'en', `What was the standard visit price at ${entity} before the change?`, 'abstained', [], [],
      ann(entity, 'price', '15 euros', 'not_applicable', 'past', [], false, 'none')),
    makeQuery('q.syn.reg.006', 'constraint_scope', 'es', `¿Pueden los visitantes acceder a ${entity} sin guía?`, 'abstained', [], [],
      ann(entity, 'condition', null, 'not_applicable', 'not_applicable', ['guide'], false, 'none')),
    makeQuery('q.syn.reg.007', 'multi_fact', 'de', `Was ist bei ${entity} der Preis für den Standardbesuch und was sind die Öffnungszeiten?`, 'supported',
      ['fact.syn.reg.price', 'fact.syn.reg.hours'], ['fact.syn.reg.price', 'fact.syn.reg.hours'],
      ann(entity, 'price+hours', '9 euros ; 09:00 to 16:30', 'positive', 'current', [], false, 'money+time')),
    makeQuery('q.syn.reg.008', 'temporal_correction', 'en', `What is the current booking fee at ${entity}?`, 'supported',
      ['fact.syn.reg.correction'], ['fact.syn.reg.correction'], ann(entity, 'price', '8 euros', 'positive', 'current', ['booking'], false, 'money')),
    makeQuery('q.syn.reg.009', 'exact_id', 'en', 'fact.syn.reg.price', 'supported',
      ['fact.syn.reg.price'], ['fact.syn.reg.price'], ann(entity, 'price', '9 euros', 'positive', 'current', [], false, 'money')),
    makeQuery('q.syn.reg.010', 'negation_pair', 'en', `Are open flames allowed at ${entity}?`, 'abstained', [], [],
      ann(entity, 'negation', null, 'not_applicable', 'not_applicable', ['open flames'], false, 'none')),
  ];
  const doc = {
    format: SYNTHETIC_FORMAT, version: SYNTHETIC_VERSION,
    manifest: {
      dataset_sha256: '', split: 'synthetic-regressions', seed: SYNTHETIC_SEED,
      split_rule: 'deterministic hand-authored synthetic regressions',
      authors: [...SYNTHETIC_AUTHORS], reviewers: [...SYNTHETIC_REVIEWERS], frozen_at: SYNTHETIC_FROZEN_AT,
      blind_commitment_sha256: null,
      description: 'Small synthetic regression fixture for Structured CE components; not used as an independent benchmark.',
      counts: { groups: 1, facts: facts.length, queries: queries.length },
    },
    facts, queries,
  };
  doc.manifest.dataset_sha256 = payloadSha256(doc);
  return doc;
}

async function main() {
  const dev = generateSynthetic('synthetic-development');
  const reg = generateRegressions();
  for (const [name, doc] of [['development', dev], ['regressions', reg]]) {
    const result = validateSyntheticDataset(doc, { split: doc.manifest.split });
    if (!result.ok) {
      console.error(JSON.stringify({ generation: 'failed', split: name, errors: result.errors.slice(0, 30) }, null, 2));
      process.exit(1);
    }
  }
  await mkdir(new URL('./dataset/', HERE), { recursive: true });
  const bytesOut = {};
  for (const [name, doc] of [['synthetic-development', dev], ['synthetic-regressions', reg]]) {
    const bytes = Buffer.from(JSON.stringify(doc, null, 2) + '\n');
    await writeFile(new URL(`./dataset/${name}.json`, HERE), bytes);
    bytesOut[name] = sha256Hex(bytes);
  }
  console.log(JSON.stringify({
    generation: 'ok',
    development: { facts: dev.facts.length, queries: dev.queries.length, groups: new Set(dev.facts.map(f => f.group_id)).size, sha256: bytesOut['synthetic-development'] },
    regressions: { facts: reg.facts.length, queries: reg.queries.length, sha256: bytesOut['synthetic-regressions'] },
  }, null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
