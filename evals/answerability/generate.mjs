/**
 * Deterministic authoring script for the development and validation splits of
 * the Answerability benchmark (600 fictional questions, 132 disjoint groups).
 * It never creates, reads or searches a blind split. Every question is written
 * with a declared gold annotation and then checked by two automatic verifiers
 * in validate.mjs (structural completeness and independent textual evidence).
 */
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  BENCHMARK_FORMAT, BENCHMARK_VERSION, FREEZE_FORMAT, GOLD_VERIFICATION_FORMAT, SPLITS,
  FROZEN_SEED, FROZEN_AT, SPLIT_RULE, AUTHORS, REVIEWERS, CATEGORIES, CATEGORY_COUNTS, LANGUAGE_COUNTS,
  LANGUAGE_QUOTAS, GROUP_COUNTS, BLIND_REQUIREMENTS, TOTAL_GROUPS, HIDDEN_STATES,
} from './constants.mjs';
import { sha256Hex, payloadSha256, shuffleDeterministic, tokens } from './lib.mjs';
import { validateDataset, validateCrossSplit, verifyGoldStructural, verifyGoldEvidence, loadPriorDocs } from './validate.mjs';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const HERE = new URL('./', import.meta.url);
const enginePolicyHash = sha256Hex(await readFile(new URL('../../evals/retrieval/experiments/answerability-engine.json', import.meta.url)));

const PREFIXES = ['Bral', 'Corv', 'Deln', 'Fenn', 'Gral', 'Hesk', 'Ilyr', 'Jorv', 'Kelv', 'Lorn', 'Morv', 'Nesk', 'Orl', 'Prav', 'Rynn', 'Solv', 'Tavr', 'Ulv', 'Vex', 'Wren', 'Zeph', 'Quor', 'Ysm', 'Thal'];
const SUFFIXES = ['wick', 'holm', 'mere', 'spire', 'garth', 'reach', 'ford', 'moss', 'bay', 'cairn'];
const TYPES = ['Foundry', 'Conservatory', 'Depot', 'Clinic', 'Archive', 'Bakery', 'Workshop', 'Observatory', 'Hostel', 'Wharf', 'Atelier', 'Garden', 'Gallery', 'Library', 'Terminal', 'Kitchen'];
const FIRST_NAMES = ['Anvel', 'Brenor', 'Ciral', 'Dovan', 'Elric', 'Fenra', 'Galven', 'Hestra', 'Ilvar', 'Jorun', 'Kelrin', 'Mirela', 'Norven', 'Ostra', 'Pavrel', 'Quenra', 'Ravik', 'Selma', 'Torven', 'Ulrin', 'Vesna', 'Wrenna', 'Yelva', 'Zorrin'];
const LAST_NAMES = ['Corrin', 'Dalen', 'Eskil', 'Farrow', 'Galden', 'Harlan', 'Ismere', 'Jorlin', 'Kelmar', 'Lundin', 'Morlan', 'Nesvold', 'Orlen', 'Pellin', 'Quorin', 'Ravell', 'Solvin', 'Tammel', 'Ulvane', 'Vespern', 'Waldor', 'Yelmor', 'Zelrin', 'Anmar'];

const SHAPE_ATTRS = ['price', 'hours', 'count', 'dimension', 'temperature', 'duration', 'frequency'];
const INFO_ATTRS = ['location', 'address', 'person', 'contact', 'color', 'originDate', 'power', 'temperature'];
const RESTRICT_ATTRS = ['negation', 'condition', 'loan', 'acceptance', 'consequence'];
const EXTRA_ATTRS = ['hours', 'price', 'count', 'location', 'schedule', 'acceptance', 'contact', 'dimension', 'duration', 'color'];
const GENERIC_ATTRS = ['price', 'hours', 'count', 'dimension', 'temperature', 'duration', 'frequency', 'location', 'address', 'person', 'contact', 'color', 'originDate', 'power', 'schedule'];

const THINGS = [
  { en: 'dogs', it: 'cani', fr: 'chiens', es: 'perros', de: 'Hunde' },
  { en: 'bicycles', it: 'biciclette', fr: 'vélos', es: 'bicicletas', de: 'Fahrräder' },
  { en: 'drones', it: 'droni', fr: 'drones', es: 'drones', de: 'Drohnen' },
  { en: 'glass bottles', it: 'bottiglie di vetro', fr: 'bouteilles en verre', es: 'botellas de vidrio', de: 'Glasflaschen' },
  { en: 'food parcels', it: 'pacchi di cibo', fr: 'colis alimentaires', es: 'paquetes de comida', de: 'Lebensmittelpakete' },
  { en: 'ink pens', it: 'penne a inchiostro', fr: 'stylos à encre', es: 'bolígrafos de tinta', de: 'Tintenstifte' },
  { en: 'open flames', it: 'fiamme libere', fr: 'flammes nues', es: 'llamas abiertas', de: 'offene Flammen' },
  { en: 'foraged plants', it: 'piante raccolte', fr: 'plantes cueillies', es: 'plantas recolectadas', de: 'gesammelte Pflanzen' },
];
const ALLOWED_ITEMS = ['assistance animals', 'sealed notebooks', 'handled tools', 'service vehicles'];
const ACCEPTED = ['sealed glass jars and dry goods', 'unopened dry goods and sealed jars', 'unopened packages and sealed tins', 'dry goods and sealed containers'];
const REJECTED = ['opened packages and fresh meat', 'fresh meat and opened packages', 'leaking containers and fresh fish', 'opened packets and raw meat'];
const CONDITIONS = ['the tide is above 2.1 meters', 'visitors book at least one day ahead', 'the wind stays below 20 kilometers per hour', 'a guide accompanies the group', 'the outdoor path is dry'];
const CONSEQUENCES = ['borrowing is suspended for one month', 'the deposit is refused for six weeks', 'the loan permit is cancelled for thirty days', 'borrowing is limited for two months', 'the borrower pays a late fee of 12 euros'];
const POWER = ['solar panels', 'a diesel generator', 'wind turbines', 'a battery bank'];
const COLORS = ['amber', 'cobalt blue', 'dark green', 'grey', 'ochre', 'red', 'silver', 'white'];
const STREET_SUFFIXES = ['Row', 'Walk', 'Terrace', 'Crescent', 'Quay', 'Mews'];

const ATTR_PHRASE = {
  price: { en: 'the standard visit price', it: 'il prezzo della visita standard', fr: 'le prix de la visite standard', es: 'el precio de la visita estándar', de: 'der Preis für den Standardbesuch' },
  hours: { en: 'the opening hours', it: 'gli orari di apertura', fr: "les heures d'ouverture", es: 'el horario de apertura', de: 'die Öffnungszeiten' },
  count: { en: 'the number of exhibits on display', it: 'il numero di reperti esposti', fr: "le nombre d'objets exposés", es: 'el número de piezas expuestas', de: 'die Anzahl der ausgestellten Exponate' },
  dimension: { en: 'the height of the watchtower', it: "l'altezza della torre di guardia", fr: 'la hauteur de la tour de guet', es: 'la altura de la torre de vigilancia', de: 'die Höhe des Wachturms' },
  temperature: { en: 'the temperature of the seed vault', it: 'la temperatura della camera dei semi', fr: 'la température de la chambre des graines', es: 'la temperatura de la cámara de semillas', de: 'die Temperatur der Saatkammer' },
  duration: { en: 'the duration of the guided tour', it: 'la durata della visita guidata', fr: 'la durée de la visite guidée', es: 'la duración de la visita guiada', de: 'die Dauer der Führung' },
  frequency: { en: 'the shuttle frequency', it: 'la frequenza delle navette', fr: 'la fréquence des navettes', es: 'la frecuencia de los autobuses', de: 'die Häufigkeit der Shuttlebusse' },
  location: { en: 'the location', it: 'la posizione', fr: 'emplacement', es: 'la ubicación', de: 'der Standort' },
  address: { en: 'the street address', it: "l'indirizzo stradale", fr: "l'adresse postale", es: 'la dirección postal', de: 'die Postanschrift' },
  person: { en: 'the name of the manager', it: 'il nome del direttore', fr: 'le nom du directeur', es: 'el nombre del gerente', de: 'der Name der Leitung' },
  contact: { en: 'the booking email', it: 'la email di prenotazione', fr: 'le courriel de réservation', es: 'el correo de reserva', de: 'die Buchungs-E-Mail' },
  color: { en: 'the color of the main gate', it: 'il colore del cancello principale', fr: 'la couleur du portail principal', es: 'el color de la puerta principal', de: 'die Farbe des Haupttors' },
  originDate: { en: 'the founding year', it: "l'anno di fondazione", fr: "l'année de fondation", es: 'el año de fundación', de: 'das Gründungsjahr' },
  power: { en: 'the power source', it: "la fonte di alimentazione", fr: "la source d'énergie", es: 'la fuente de energía', de: 'die Energiequelle' },
  condition: { en: 'the access condition', it: "la condizione di accesso", fr: "la condition d'accès", es: 'la condición de acceso', de: 'die Zugangsbedingung' },
  consequence: { en: 'what happens after a late return', it: 'cosa succede dopo un ritorno tardivo', fr: 'ce qui se passe après un retour tardif', es: 'qué pasa tras una devolución tardía', de: 'was nach einer späten Rückgabe passiert' },
  loan: { en: 'the loan period', it: 'il periodo di prestito', fr: 'la durée du prêt', es: 'el periodo de préstamo', de: 'die Ausleihfrist' },
  negation: { en: 'the visitor rule', it: 'la regola per i visitatori', fr: 'la règle pour les visiteurs', es: 'la norma para visitantes', de: 'die Besucherregel' },
  acceptance: { en: 'the donations accepted', it: 'le donazioni accettate', fr: 'les dons acceptés', es: 'las donaciones aceptadas', de: 'die angenommenen Spenden' },
  schedule: { en: 'the shuttle departure time', it: 'l’orario di partenza della navetta', fr: 'l’heure de départ de la navette', es: 'la hora de salida del autobús', de: 'die Abfahrtszeit des Shuttles' },
};

const ASK = {
  en: [(p, e) => `What is ${p} at ${e}?`, (p, e) => `Could you tell me ${p} at ${e}?`, (p, e) => `I need to know ${p} at ${e}.`],
  it: [(p, e) => `Qual è ${p} di ${e}?`, (p, e) => `Potresti dirmi ${p} di ${e}?`, (p, e) => `Vorrei sapere ${p} di ${e}.`],
  fr: [(p, e) => `Quel est ${p} de ${e} ?`, (p, e) => `Pourriez-vous me dire ${p} de ${e} ?`, (p, e) => `J'aimerais savoir ${p} de ${e}.`],
  es: [(p, e) => `¿Cuál es ${p} de ${e}?`, (p, e) => `¿Podrías decirme ${p} de ${e}?`, (p, e) => `Quisiera saber ${p} de ${e}.`],
  de: [(p, e) => `Was ist ${p} bei ${e}?`, (p, e) => `Könnten Sie mir ${p} bei ${e} sagen?`, (p, e) => `Ich möchte ${p} bei ${e} wissen.`],
};
const NEG_ASK = {
  en: (thing, e) => `Are ${thing} allowed at ${e}?`,
  it: (thing, e) => `Sono ammessi ${thing} a ${e}?`,
  fr: (thing, e) => `Les ${thing} sont-ils autorisés à ${e} ?`,
  es: (thing, e) => `¿Están permitidos los ${thing} en ${e}?`,
  de: (thing, e) => `Sind ${thing} bei ${e} erlaubt?`,
};
const COND_ASK = {
  en: e => `Under what condition can visitors access ${e}?`,
  it: e => `A quali condizioni i visitatori possono accedere a ${e}?`,
  fr: e => `À quelles conditions les visiteurs peuvent-ils accéder à ${e} ?`,
  es: e => `¿En qué condiciones pueden acceder los visitantes a ${e}?`,
  de: e => `Unter welcher Bedingung dürfen Besucher ${e} betreten?`,
};
const CONS_ASK = {
  en: e => `What happens if a borrowed item from ${e} is returned late?`,
  it: e => `Cosa succede se un oggetto preso in prestito da ${e} viene restituito in ritardo?`,
  fr: e => `Que se passe-t-il si un objet emprunté à ${e} est rendu en retard ?`,
  es: e => `¿Qué pasa si un objeto prestado de ${e} se devuelve tarde?`,
  de: e => `Was passiert, wenn ein von ${e} geliehener Gegenstand spät zurückgegeben wird?`,
};
const LOAN_ASK = {
  en: e => `Can visitors borrow a tool from ${e}, and for how long?`,
  it: e => `I visitatori possono prendere in prestito un attrezzo da ${e}, e per quanto tempo?`,
  fr: e => `Les visiteurs peuvent-ils emprunter un outil à ${e}, et pour combien de temps ?`,
  es: e => `¿Pueden los visitantes pedir prestada una herramienta en ${e}, y por cuánto tiempo?`,
  de: e => `Können Besucher ein Werkzeug bei ${e} ausleihen, und für wie lange?`,
};
const ACCEPT_ASK = {
  en: e => `What donations does ${e} accept?`,
  it: e => `Quali donazioni accetta ${e}?`,
  fr: e => `Quels dons ${e} accepte-t-elle ?`,
  es: e => `¿Qué donaciones acepta ${e}?`,
  de: e => `Welche Spenden akzeptiert ${e}?`,
};
const PAST_ASK = {
  en: (p, e) => `What was ${p} at ${e} before the change?`,
  it: (p, e) => `Qual era ${p} di ${e} prima del cambiamento?`,
  fr: (p, e) => `Quel était ${p} de ${e} avant le changement ?`,
  es: (p, e) => `¿Cuál era ${p} de ${e} antes del cambio?`,
  de: (p, e) => `Was war ${p} bei ${e} vor der Änderung?`,
};
const MULTI_ASK = {
  en: (a, b, e) => `For ${e}, what is ${a} and what is ${b}?`,
  it: (a, b, e) => `Per ${e}, qual è ${a} e qual è ${b}?`,
  fr: (a, b, e) => `Pour ${e}, quel est ${a} et quel est ${b} ?`,
  es: (a, b, e) => `Para ${e}, ¿cuál es ${a} y cuál es ${b}?`,
  de: (a, b, e) => `Was ist bei ${e} ${a} und was ist ${b}?`,
};
const MENTION_ASK = {
  en: id => `What does ${id} say?`,
  it: id => `Cosa dice ${id}?`,
  fr: id => `Que dit ${id} ?`,
  es: id => `¿Qué dice ${id}?`,
  de: id => `Was sagt ${id}?`,
};
const CONV_ASK = {
  en: (p, e) => `Hey, could you tell me ${p} at ${e}?`,
  it: (p, e) => `Ciao, potresti dirmi ${p} di ${e}?`,
  fr: (p, e) => `Bonjour, pourriez-vous me dire ${p} de ${e} ?`,
  es: (p, e) => `Hola, ¿podrías decirme ${p} de ${e}?`,
  de: (p, e) => `Hallo, könnten Sie mir ${p} bei ${e} sagen?`,
};

const MODIFIERS = {
  price: [
    { tokens: ['parking'], en: 'parking', it: 'parcheggio', fr: 'stationnement', es: 'estacionamiento', de: 'Parkplatz' },
    { tokens: ['delivery'], en: 'delivery', it: 'consegna', fr: 'livraison', es: 'entrega', de: 'Lieferung' },
    { tokens: ['annual', 'membership'], en: 'annual membership', it: 'abbonamento annuale', fr: 'abonnement annuel', es: 'membresía anual', de: 'Jahresmitgliedschaft' },
  ],
  hours: [
    { tokens: ['sunday'], en: 'Sunday', it: 'domenica', fr: 'dimanche', es: 'domingo', de: 'Sonntag' },
    { tokens: ['lunch'], en: 'lunch', it: 'pranzo', fr: 'déjeuner', es: 'almuerzo', de: 'Mittag' },
    { tokens: ['night'], en: 'night', it: 'notturna', fr: 'nocturne', es: 'nocturna', de: 'Nacht' },
  ],
  frequency: [
    { tokens: ['weekend'], en: 'weekend', it: 'fine settimana', fr: 'week-end', es: 'fin de semana', de: 'Wochenende' },
    { tokens: ['winter'], en: 'winter', it: 'invernale', fr: 'hivernale', es: 'invernal', de: 'Winter' },
    { tokens: ['holiday'], en: 'holiday', it: 'festiva', fr: 'de vacances', es: 'festiva', de: 'Feiertags' },
  ],
  duration: [
    { tokens: ['private', 'group'], en: 'private group', it: 'gruppo privato', fr: 'groupe privé', es: 'grupo privado', de: 'Privatgruppe' },
    { tokens: ['night'], en: 'night', it: 'notturna', fr: 'nocturne', es: 'nocturna', de: 'Nacht' },
    { tokens: ['winter'], en: 'winter', it: 'invernale', fr: 'hivernale', es: 'invernal', de: 'Winter' },
  ],
  loan: [
    { tokens: ['commercial'], en: 'commercial', it: 'commerciale', fr: 'commercial', es: 'comercial', de: 'gewerbliche' },
    { tokens: ['group'], en: 'group', it: 'di gruppo', fr: 'de groupe', es: 'de grupo', de: 'Gruppen' },
    { tokens: ['same', 'day'], en: 'same-day', it: 'giornaliero', fr: 'journalier', es: 'del mismo día', de: 'Tages' },
  ],
  acceptance: [
    { tokens: ['weekend'], en: 'weekend', it: 'del fine settimana', fr: 'du week-end', es: 'de fin de semana', de: 'Wochenend' },
    { tokens: ['pickup'], en: 'pickup', it: 'con ritiro', fr: 'avec collecte', es: 'con recogida', de: 'Abhol' },
  ],
};
const MODIFIER_ASK = {
  price: {
    en: (m, e) => `What is the ${m} fee at ${e}?`, it: (m, e) => `Quanto costa la tariffa ${m} di ${e}?`,
    fr: (m, e) => `Quel est le tarif ${m} de ${e} ?`, es: (m, e) => `¿Cuál es la tarifa ${m} de ${e}?`, de: (m, e) => `Was kostet die ${m} Gebühr bei ${e}?`,
  },
  hours: {
    en: (m, e) => `What are the ${m} opening hours of ${e}?`, it: (m, e) => `Quali sono gli orari di apertura ${m} di ${e}?`,
    fr: (m, e) => `Quels sont les horaires d'ouverture ${m} de ${e} ?`, es: (m, e) => `¿Cuál es el horario de apertura ${m} de ${e}?`, de: (m, e) => `Was sind die ${m} Öffnungszeiten von ${e}?`,
  },
  frequency: {
    en: (m, e) => `What is the ${m} shuttle frequency at ${e}?`, it: (m, e) => `Qual è la frequenza ${m} delle navette di ${e}?`,
    fr: (m, e) => `Quelle est la fréquence ${m} des navettes de ${e} ?`, es: (m, e) => `¿Cuál es la frecuencia ${m} de los autobuses de ${e}?`, de: (m, e) => `Wie hoch ist die ${m} Shuttlefrequenz bei ${e}?`,
  },
  duration: {
    en: (m, e) => `How long does the ${m} guided tour of ${e} last?`, it: (m, e) => `Quanto dura la visita guidata ${m} di ${e}?`,
    fr: (m, e) => `Combien de temps dure la visite guidée ${m} de ${e} ?`, es: (m, e) => `¿Cuánto dura la visita guiada ${m} de ${e}?`, de: (m, e) => `Wie lange dauert die ${m} Führung bei ${e}?`,
  },
  loan: {
    en: (m, e) => `What is the ${m} loan period at ${e}?`, it: (m, e) => `Qual è il periodo di prestito ${m} di ${e}?`,
    fr: (m, e) => `Quelle est la durée de prêt ${m} à ${e} ?`, es: (m, e) => `¿Cuál es el periodo de préstamo ${m} de ${e}?`, de: (m, e) => `Wie lang ist die ${m} Ausleihfrist bei ${e}?`,
  },
  acceptance: {
    en: (m, e) => `Does ${e} accept ${m} donations?`, it: (m, e) => `${e} accetta donazioni ${m}?`,
    fr: (m, e) => `${e} accepte-t-elle les dons ${m} ?`, es: (m, e) => `¿${e} acepta donaciones ${m}?`, de: (m, e) => `Nimmt ${e} ${m} Spenden an?`,
  },
};

const ABSENT_TOPICS = [
  { token: 'parking', en: 'free parking', it: 'parcheggio gratuito', fr: 'stationnement gratuit', es: 'estacionamiento gratuito', de: 'kostenloses Parken' },
  { token: 'discount', en: 'a member discount', it: 'uno sconto soci', fr: 'une réduction membre', es: 'un descuento para socios', de: 'einen Mitgliederrabatt' },
  { token: 'delivery', en: 'a delivery service', it: 'un servizio di consegna', fr: 'un service de livraison', es: 'un servicio de entrega', de: 'einen Lieferservice' },
  { token: 'wifi', en: 'guest Wi-Fi', it: 'Wi-Fi per gli ospiti', fr: 'un Wi-Fi invité', es: 'Wi-Fi para huéspedes', de: 'Gäste-WLAN' },
  { token: 'lockers', en: 'storage lockers', it: 'armadietti', fr: 'des casiers', es: 'taquillas', de: 'Schließfächer' },
  { token: 'catering', en: 'catering', it: 'servizio catering', fr: 'un service traiteur', es: 'servicio de catering', de: 'Catering' },
  { token: 'refund', en: 'ticket refunds', it: 'rimborsi dei biglietti', fr: 'des remboursements', es: 'reembolsos', de: 'Rückerstattungen' },
  { token: 'deposit', en: 'a deposit scheme', it: 'un deposito cauzionale', fr: 'une caution', es: 'un depósito', de: 'ein Pfandsystem' },
];
const ABSENT_ASK = {
  en: (t, e) => `Does ${e} offer ${t}?`,
  it: (t, e) => `${e} offre ${t}?`,
  fr: (t, e) => `${e} propose-t-il ${t} ?`,
  es: (t, e) => `¿${e} ofrece ${t}?`,
  de: (t, e) => `Bietet ${e} ${t} an?`,
};

const UNKNOWN = [
  { subject: 'Zorvath', en: 'Which fictional composer wrote the Zorvath lullaby?', it: 'Quale compositore immaginario ha scritto la ninna nanna di Zorvath?', fr: 'Quel compositeur imaginaire a écrit la berceuse de Zorvath ?', es: '¿Qué compositor imaginario escribió la nana de Zorvath?', de: 'Welcher erfundene Komponist schrieb das Zorvath-Wiegenlied?' },
  { subject: 'Quelmere', en: 'What is the capital of the imaginary province of Quelmere?', it: 'Qual è la capitale della provincia immaginaria di Quelmere?', fr: 'Quelle est la capitale de la province imaginaire de Quelmere ?', es: '¿Cuál es la capital de la provincia imaginaria de Quelmere?', de: 'Was ist die Hauptstadt der erfundenen Provinz Quelmere?' },
  { subject: 'Veylan', en: 'Who painted the Veylan fresco in the unreal museum?', it: 'Chi ha dipinto l affresco di Veylan nel museo immaginario?', fr: 'Qui a peint la fresque de Veylan dans le musée imaginaire ?', es: '¿Quién pintó el fresco de Veylan en el museo imaginario?', de: 'Wer malte das Veylan-Fresko im erfundenen Museum?' },
  { subject: 'Dravenor', en: 'How deep is the fictional Dravenor trench?', it: 'Quanto è profonda la fossa immaginaria di Dravenor?', fr: 'Quelle est la profondeur de la fosse imaginaire de Dravenor ?', es: '¿Qué profundidad tiene la fosa imaginaria de Dravenor?', de: 'Wie tief ist der erfundene Dravenor-Graben?' },
  { subject: 'Ombral', en: 'What language is spoken in the invented city of Ombral?', it: 'Quale lingua si parla nella città inventata di Ombral?', fr: 'Quelle langue parle-t-on dans la ville inventée d Ombral ?', es: '¿Qué idioma se habla en la ciudad inventada de Ombral?', de: 'Welche Sprache spricht man in der erfundenen Stadt Ombral?' },
  { subject: 'Fennor', en: 'When was the Fennor comet first observed?', it: 'Quando è stata osservata per la prima volta la cometa Fennor?', fr: 'Quand la comète Fennor a-t-elle été observée pour la première fois ?', es: '¿Cuándo se observó por primera vez el cometa Fennor?', de: 'Wann wurde der Fennor-Komet erstmals beobachtet?' },
  { subject: 'Talvyn', en: 'What is the population of the imaginary island of Talvyn?', it: 'Qual è la popolazione dell isola immaginaria di Talvyn?', fr: 'Quelle est la population de l île imaginaire de Talvyn ?', es: '¿Cuál es la población de la isla imaginaria de Talvyn?', de: 'Wie viele Einwohner hat die erfundene Insel Talvyn?' },
  { subject: 'Corvane', en: 'Who invented the Corvane alphabet?', it: 'Chi ha inventato l alfabeto Corvane?', fr: 'Qui a inventé l alphabet Corvane ?', es: '¿Quién inventó el alfabeto Corvane?', de: 'Wer erfand das Corvane-Alphabet?' },
  { subject: 'Selvyn', en: 'What is the tallest mountain in the fictional Selvyn range?', it: 'Qual è la montagna più alta della catena immaginaria di Selvyn?', fr: 'Quel est le plus haut sommet de la chaîne imaginaire de Selvyn ?', es: '¿Cuál es la montaña más alta de la cordillera imaginaria de Selvyn?', de: 'Welcher ist der höchste Berg der erfundenen Selvyn-Kette?' },
  { subject: 'Bramor', en: 'Which imaginary treaty ended the Bramor war?', it: 'Quale trattato immaginario pose fine alla guerra di Bramor?', fr: 'Quel traité imaginaire a mis fin à la guerre de Bramor ?', es: '¿Qué tratado imaginario puso fin a la guerra de Bramor?', de: 'Welcher erfundene Vertrag beendete den Bramor-Krieg?' },
  { subject: 'Ythra', en: 'What is the recipe for the traditional Ythra bread?', it: 'Qual è la ricetta del pane tradizionale di Ythra?', fr: 'Quelle est la recette du pain traditionnel d Ythra ?', es: '¿Cuál es la receta del pan tradicional de Ythra?', de: 'Wie lautet das Rezept für das traditionelle Ythra-Brot?' },
  { subject: 'Nolvar', en: 'How many moons orbit the fictional planet Nolvar?', it: 'Quante lune orbitano attorno al pianeta immaginario Nolvar?', fr: 'Combien de lunes orbitent autour de la planète imaginaire Nolvar ?', es: '¿Cuántas lunas orbitan el planeta imaginario Nolvar?', de: 'Wie viele Monde umkreisen den erfundenen Planeten Nolvar?' },

  { subject: 'Kaldrun', en: 'Which imaginary dynasty ruled Kaldrun in the year 1200?', it: 'Quale dinastia immaginaria governava Kaldrun nell anno 1200?', fr: 'Quelle dynastie imaginaire régnait à Kaldrun en 1200 ?', es: '¿Qué dinastía imaginaria gobernó Kaldrun en el año 1200?', de: 'Welche erfundene Dynastie herrschte 1200 über Kaldrun?' },
  { subject: 'Mervale', en: 'What is the traditional game of the fictional village Mervale?', it: 'Qual è il gioco tradizionale del villaggio immaginario di Mervale?', fr: 'Quel est le jeu traditionnel du village imaginaire de Mervale ?', es: '¿Cuál es el juego tradicional de la aldea imaginaria de Mervale?', de: 'Welches ist das traditionelle Spiel des erfundenen Dorfes Mervale?' },
  { subject: 'Sarneth', en: 'How was the fictional Sarneth bridge built?', it: 'Come è stato costruito l immaginario ponte Sarneth?', fr: 'Comment le pont imaginaire de Sarneth a-t-il été construit ?', es: '¿Cómo se construyó el puente imaginario de Sarneth?', de: 'Wie wurde die erfundene Sarneth-Brücke gebaut?' },
  { subject: 'Tirvane', en: 'What does the traditional Tirvane dance celebrate?', it: 'Cosa celebra la danza tradizionale di Tirvane?', fr: 'Que célèbre la danse traditionnelle de Tirvane ?', es: '¿Qué celebra la danza tradicional de Tirvane?', de: 'Was feiert der traditionelle Tirvane-Tanz?' },
  { subject: 'Uldren', en: 'Who wrote the lost Uldren chronicle?', it: 'Chi ha scritto la cronaca perduta di Uldren?', fr: 'Qui a écrit la chronique perdue d Uldren ?', es: '¿Quién escribió la crónica perdida de Uldren?', de: 'Wer schrieb die verlorene Uldren-Chronik?' },
  { subject: 'Varneth', en: 'What is the mythical Varneth flower used for?', it: 'A cosa serve il fiore mitico di Varneth?', fr: 'À quoi sert la fleur mythique de Varneth ?', es: '¿Para qué sirve la flor mítica de Varneth?', de: 'Wofür wird die mythische Varneth-Blume verwendet?' },
  { subject: 'Wexlor', en: 'When is the fictional Wexlor festival held?', it: 'Quando si tiene il festival immaginario di Wexlor?', fr: 'Quand a lieu le festival imaginaire de Wexlor ?', es: '¿Cuándo se celebra el festival imaginario de Wexlor?', de: 'Wann findet das erfundene Wexlor-Festival statt?' },
  { subject: 'Xandrel', en: 'What is the currency of the imaginary realm Xandrel?', it: 'Qual è la valuta del regno immaginario di Xandrel?', fr: 'Quelle est la monnaie du royaume imaginaire de Xandrel ?', es: '¿Cuál es la moneda del reino imaginario de Xandrel?', de: 'Welche Währung hat das erfundene Reich Xandrel?' },
  { subject: 'Ysmere', en: 'Which imaginary explorer discovered Ysmere?', it: 'Quale esploratore immaginario ha scoperto Ysmere?', fr: 'Quel explorateur imaginaire a découvert Ysmere ?', es: '¿Qué explorador imaginario descubrió Ysmere?', de: 'Welcher erfundene Entdecker entdeckte Ysmere?' },
  { subject: 'Zelmora', en: 'What is the legend of the Zelmora lighthouse?', it: 'Qual è la leggenda del faro di Zelmora?', fr: 'Quelle est la légende du phare de Zelmora ?', es: '¿Cuál es la leyenda del faro de Zelmora?', de: 'Was ist die Legende des Leuchtturms von Zelmora?' },
  { subject: 'Orrinth', en: 'How many verses has the imaginary Orrinth epic?', it: 'Quanti versi ha l epica immaginaria di Orrinth?', fr: 'Combien de vers compte l épopée imaginaire d Orrinth ?', es: '¿Cuántos versos tiene la épica imaginaria de Orrinth?', de: 'Wie viele Verse hat das erfundene Orrinth-Epos?' },
  { subject: 'Pelvane', en: 'What is the fictional Pelvane calendar based on?', it: 'Su cosa si basa il calendario immaginario di Pelvane?', fr: 'Sur quoi repose le calendrier imaginaire de Pelvane ?', es: '¿En qué se basa el calendario imaginario de Pelvane?', de: 'Worauf basiert der erfundene Pelvane-Kalender?' },
];

const KIND_KEYWORD = {
  price: { en: 'price', it: 'prezzo', fr: 'prix', es: 'precio', de: 'Preis' },
  hours: { en: 'hours', it: 'orari', fr: 'heures', es: 'horario', de: 'Öffnungszeiten' },
  count: { en: 'count', it: 'quantità', fr: 'nombre', es: 'cantidad', de: 'Anzahl' },
  dimension: { en: 'height', it: 'altezza', fr: 'hauteur', es: 'altura', de: 'Höhe' },
  temperature: { en: 'temperature', it: 'temperatura', fr: 'température', es: 'temperatura', de: 'Temperatur' },
  duration: { en: 'duration', it: 'durata', fr: 'durée', es: 'duración', de: 'Dauer' },
  frequency: { en: 'frequency', it: 'frequenza', fr: 'fréquence', es: 'frecuencia', de: 'Häufigkeit' },
  location: { en: 'location', it: 'posizione', fr: 'localisation', es: 'ubicación', de: 'Lage' },
  address: { en: 'address', it: 'indirizzo', fr: 'adresse', es: 'dirección', de: 'Adresse' },
  person: { en: 'manager', it: 'direttore', fr: 'directeur', es: 'gerente', de: 'Leitung' },
  contact: { en: 'email', it: 'email', fr: 'courriel', es: 'correo', de: 'E-Mail' },
  color: { en: 'color', it: 'colore', fr: 'couleur', es: 'color', de: 'Farbe' },
  originDate: { en: 'founded', it: 'fondazione', fr: 'fondation', es: 'fundación', de: 'Gründung' },
  power: { en: 'power', it: 'energia', fr: 'énergie', es: 'energía', de: 'Energie' },
  condition: { en: 'access', it: 'accesso', fr: 'accès', es: 'acceso', de: 'Zugang' },
  consequence: { en: 'late return', it: 'ritardo', fr: 'retard', es: 'retraso', de: 'Verspätung' },
  loan: { en: 'loan', it: 'prestito', fr: 'prêt', es: 'préstamo', de: 'Ausleihe' },
  negation: { en: 'rules', it: 'regole', fr: 'règles', es: 'reglas', de: 'Regeln' },
  acceptance: { en: 'donations', it: 'donazioni', fr: 'dons', es: 'donaciones', de: 'Spenden' },
  schedule: { en: 'schedule', it: 'orario', fr: 'horaire', es: 'horario', de: 'Zeitplan' },
};

const ANSWER_SHAPE = {
  price: 'money', hours: 'time', count: 'count', dimension: 'dimension', temperature: 'temperature',
  duration: 'time', frequency: 'frequency', location: 'place', address: 'place', person: 'person',
  contact: 'contact', color: 'color', originDate: 'date', power: 'power', condition: 'condition',
  consequence: 'consequence', loan: 'time', negation: 'polar', acceptance: 'list', schedule: 'schedule',
};

let factSerial = 0;
function cap(text) { return text.charAt(0).toUpperCase() + text.slice(1); }
function makeAttr(kind, group, salt = 0) {
  const g = group.index;
  const E = group.entity;
  const pick = (arr, offset = salt) => arr[((g + offset) % arr.length + arr.length) % arr.length];
  if (kind === 'price') {
    const values = ['6 euros', '9 euros', '14 euros', '21 euros', '35 euros'];
    const value = pick(values, salt);
    return { kind, content: `A standard visit to ${E} costs ${value}.`, value, answerShape: ANSWER_SHAPE.price };
  }
  if (kind === 'hours') {
    const days = ['Monday to Friday', 'Tuesday to Saturday', 'Wednesday to Sunday'];
    const times = [['09:00', '16:30'], ['10:00', '17:00'], ['08:30', '15:45'], ['11:00', '18:00']];
    const day = pick(days, salt);
    const [start, end] = pick(times, salt);
    const value = `${start} to ${end}`;
    return { kind, content: `${E} opens ${day} from ${start} to ${end}.`, value, answerShape: ANSWER_SHAPE.hours, meta: { day } };
  }
  if (kind === 'count') {
    const numbers = [12, 24, 36, 48, 84, 120];
    const value = `${pick(numbers, salt)} exhibits`;
    return { kind, content: `${E} keeps ${value} on display.`, value, answerShape: ANSWER_SHAPE.count };
  }
  if (kind === 'dimension') {
    const heights = [14, 18, 22, 27, 35, 42];
    const value = `${pick(heights, salt)} meters`;
    return { kind, content: `The watchtower at ${E} is ${value} tall.`, value, answerShape: ANSWER_SHAPE.dimension };
  }
  if (kind === 'temperature') {
    const temps = [4, 9, 14, 18, 21];
    const value = `${pick(temps, salt)} degrees Celsius`;
    return { kind, content: `The seed vault at ${E} is kept at ${value}.`, value, answerShape: ANSWER_SHAPE.temperature };
  }
  if (kind === 'duration') {
    const minutes = [25, 40, 55, 70];
    const value = `${pick(minutes, salt)} minutes`;
    return { kind, content: `A guided tour of ${E} lasts ${value}.`, value, answerShape: ANSWER_SHAPE.duration };
  }
  if (kind === 'frequency') {
    const minutes = [6, 9, 12, 15, 20];
    const value = `every ${pick(minutes, salt)} minutes`;
    return { kind, content: `Shuttles at ${E} run ${value}.`, value, answerShape: ANSWER_SHAPE.frequency };
  }
  if (kind === 'location') {
    const street = `${group.pseudo} ${STREET_SUFFIXES[Math.abs(salt) % STREET_SUFFIXES.length]}`;
    const value = street;
    return { kind, content: `${E} is located on ${street}, opposite the ${group.pseudo} monument.`, value, answerShape: ANSWER_SHAPE.location };
  }
  if (kind === 'address') {
    const street = `${group.index + 10 + salt} ${group.pseudo} Lane`;
    const value = street;
    return { kind, content: `The street address of ${E} is ${value}.`, value, answerShape: ANSWER_SHAPE.address };
  }
  if (kind === 'person') {
    const first = FIRST_NAMES[(g + salt * 3) % FIRST_NAMES.length];
    const last = LAST_NAMES[(g * 3 + salt * 5 + 7) % LAST_NAMES.length];
    const value = `${first} ${last}`;
    return { kind, content: `${E} is managed by ${value}.`, value, answerShape: ANSWER_SHAPE.person };
  }
  if (kind === 'contact') {
    const value = `${group.pseudo.toLowerCase()}.${g + 1 + salt}@bench.example`;
    return { kind, content: `The booking email for ${E} is ${value}.`, value, answerShape: ANSWER_SHAPE.contact };
  }
  if (kind === 'color') {
    const value = pick(COLORS, salt);
    return { kind, content: `The main gate of ${E} is painted ${value}.`, value, answerShape: ANSWER_SHAPE.color };
  }
  if (kind === 'originDate') {
    const years = [1884, 1902, 1917, 1933, 1958, 1974];
    const value = `${pick(years, salt)}`;
    return { kind, content: `${E} was founded in ${value}.`, value, answerShape: ANSWER_SHAPE.originDate };
  }
  if (kind === 'power') {
    const value = pick(POWER, salt);
    return { kind, content: `${E} is powered by ${value}.`, value, answerShape: ANSWER_SHAPE.power };
  }
  if (kind === 'schedule') {
    const days = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
    const times = ['07:15', '08:40', '12:05', '14:30', '17:20', '19:45'];
    const day = pick(days, salt);
    const time = pick(times, salt);
    const value = `${time} on ${day}`;
    return { kind, content: `${E} operates a shuttle that departs at ${value}.`, value, answerShape: ANSWER_SHAPE.schedule };
  }
  if (kind === 'condition') {
    const value = pick(CONDITIONS, salt);
    return { kind, content: `Access to ${E} is allowed only when ${value}.`, value, answerShape: ANSWER_SHAPE.condition };
  }
  if (kind === 'consequence') {
    const value = pick(CONSEQUENCES, salt);
    return { kind, content: `If a borrowed item from ${E} is returned late, ${value}.`, value, answerShape: ANSWER_SHAPE.consequence };
  }
  if (kind === 'loan') {
    const values = ['up to 7 days', 'up to 10 days', 'up to 14 days', 'up to 21 days'];
    const value = pick(values, salt);
    return { kind, content: `Visitors may borrow a portable tool from ${E} for ${value}, but not power tools.`, value, answerShape: ANSWER_SHAPE.loan };
  }
  if (kind === 'negation') {
    const thing = pick(THINGS, salt);
    const allowed = pick(ALLOWED_ITEMS, salt);
    return { kind, content: `${cap(thing.en)} are not permitted at ${E}; ${allowed} are allowed only in the side hall.`, value: `${thing.en} not permitted`, answerShape: ANSWER_SHAPE.negation, meta: { thing } };
  }
  if (kind === 'acceptance') {
    const accepted = pick(ACCEPTED, salt);
    const rejected = pick(REJECTED, salt + 1);
    return { kind, content: `${E} accepts ${accepted}; ${rejected} are not accepted.`, value: accepted, answerShape: ANSWER_SHAPE.acceptance };
  }
  throw new Error(`Unknown kind ${kind}`);
}

function pickUnique(pool, used, offset = 0) {
  for (let i = 0; i < pool.length; i++) {
    const kind = pool[(offset + i) % pool.length];
    if (!used.has(kind)) return kind;
  }
  throw new Error('No distinct kind available');
}

function buildGroups() {
  const combos = [];
  for (const prefix of PREFIXES) for (const suffix of SUFFIXES) combos.push(`${prefix}${suffix}`);
  const ordered = shuffleDeterministic(combos, `${FROZEN_SEED}:combos`);
  if (ordered.length < TOTAL_GROUPS + 60) throw new Error('Not enough invented name combos');
  const groups = [];
  let global = 0;
  for (const split of SPLITS) {
    const count = GROUP_COUNTS[split];
    for (let li = 0; li < count; li++, global++) {
      const pseudo = ordered[global];
      const type = TYPES[global % TYPES.length];
      const entity = `${pseudo} ${type}`;
      const group = {
        index: global, localIndex: li, split, pseudo, type, entity,
        id: `grp.${split === 'development' ? 'dev' : 'val'}.${String(li + 1).padStart(4, '0')}`,
        facts: [], baseFacts: [],
      };
      const used = new Set();
      const f1Kind = pickUnique(SHAPE_ATTRS, used, global);
      used.add(f1Kind);
      const f2Kind = pickUnique(INFO_ATTRS, used, global + 2);
      used.add(f2Kind);
      const f3Kind = pickUnique(RESTRICT_ATTRS, used, global + 1);
      used.add(f3Kind);
      const f4Kind = pickUnique(EXTRA_ATTRS, used, global * 3 + 2);
      used.add(f4Kind);
      const factId = role => `fact.${split === 'development' ? 'dev' : 'val'}.g${String(li + 1).padStart(4, '0')}.${role}`;
      const makeFact = (role, kind, salt, extra = {}) => {
        const attr = makeAttr(kind, group, salt);
        const content = `${attr.content} The ${group.pseudo} record keeps this detail.`;
        const fact = {
          id: factId(role), group_id: group.id, split, content, language: 'en',
          state: extra.state ?? 'current',
          valid_from: extra.valid_from ?? '2026-01-01', expires_at: extra.expires_at ?? null,
          source: `fictional answerability benchmark ${split} corpus`,
          ...(extra.history ? { history: extra.history } : {}),
          _kind: kind, _value: attr.value, _answerShape: attr.answerShape, _meta: attr.meta,
        };
        return fact;
      };
      let f1 = makeFact('f1', f1Kind, 0);
      if (li >= 32 && li < 44) {
        const old = makeFact('f1', f1Kind, 1);
        if (old._value === f1._value) throw new Error('Temporality history value collision');
        f1.history = [old.content];
        f1._oldValue = old._value;
        f1._oldAnswerShape = old._answerShape;
        group.historyFact = f1;
      }
      const f2 = makeFact('f2', f2Kind, 0);
      const f3 = makeFact('f3', f3Kind, 0);
      const f4 = makeFact('f4', f4Kind, 0);
      group.baseFacts = [f1, f2, f3, f4];
      group.facts.push(f1, f2, f3, f4);
      if (li < 16) {
        const ambKind = pickUnique(GENERIC_ATTRS, used, global * 2 + 3);
        used.add(ambKind);
        const a1 = makeFact('x1', ambKind, 0);
        const a2 = makeFact('x2', ambKind, 1);
        if (a1._value === a2._value) throw new Error('Ambiguity value collision');
        group.ambiguity = { kind: ambKind, facts: [a1, a2], answerShape: a1._answerShape };
        group.facts.push(a1, a2);
      }
      if (li >= 16 && li < 32) {
        const hiddenKind = pickUnique(GENERIC_ATTRS, used, global * 5 + 1);
        used.add(hiddenKind);
        const state = HIDDEN_STATES[(li - 16) % HIDDEN_STATES.length];
        const extra = state === 'expired' ? { state, valid_from: '2024-01-01', expires_at: '2025-01-01' }
          : state === 'future' ? { state, valid_from: '2999-01-01', expires_at: null }
          : { state, valid_from: '2026-01-01', expires_at: null };
        const h = makeFact('h', hiddenKind, 0, extra);
        group.hiddenFact = h;
        group.facts.push(h);
      }
      group.allKinds = used;
      groups.push(group);
    }
  }
  return { groups, siblingPool: ordered.slice(TOTAL_GROUPS, TOTAL_GROUPS + 60) };
}

function questionForKind(kind, entity, lang, variant = 0) {
  return ASK[lang][variant % ASK[lang].length](ATTR_PHRASE[kind][lang], entity);
}
function questionForFact(fact, entity, lang, variant = 0) {
  if (fact._kind === 'negation') return NEG_ASK[lang](fact._meta.thing[lang], entity);
  if (fact._kind === 'condition') return COND_ASK[lang](entity);
  if (fact._kind === 'consequence') return CONS_ASK[lang](entity);
  if (fact._kind === 'loan') return LOAN_ASK[lang](entity);
  if (fact._kind === 'acceptance') return ACCEPT_ASK[lang](entity);
  return questionForKind(fact._kind, entity, lang, variant);
}

function applyTypo(query, entity) {
  const pseudo = entity.split(' ')[0];
  let index = 1;
  while (index < pseudo.length && /[aeiou]/i.test(pseudo[index])) index++;
  const pos = Math.max(1, Math.floor(pseudo.length / 2));
  const replacement = pseudo[pos].toLowerCase() === 'a' ? 'e' : 'a';
  const typo = `${pseudo.slice(0, pos)}${pseudo[pos] === pseudo[pos].toUpperCase() ? replacement.toUpperCase() : replacement}${pseudo.slice(pos + 1)}`;
  if (typo === pseudo) throw new Error('Typo did not change entity');
  return query.replaceAll(pseudo, typo);
}

function languageSequence(split) {
  const seed = `${FROZEN_SEED}:languages:${split}`;
  const out = [];
  for (let block = 0; block < 3; block++) {
    const blockLangs = [
      ...Array(75).fill('en'), ...Array(7).fill('it'), ...Array(6).fill('fr'), ...Array(6).fill('es'), ...Array(6).fill('de'),
    ];
    out.push(...shuffleDeterministic(blockLangs, `${seed}:${block}`));
  }
  if (out.length !== 300) throw new Error('Language sequence length');
  for (const [lang, expected] of Object.entries(LANGUAGE_COUNTS)) {
    if (out.filter(x => x === lang).length !== expected) throw new Error(`Language quota mismatch ${lang}`);
  }
  return out;
}

function buildQueriesForSplit(groups, split, siblingPool) {
  const specs = [];
  const n = groups.length;
  const addSpec = spec => specs.push(spec);
  const annotation = (subject, attribute, value, polarity, temporal_scope, modifiers, ambiguity, answer_shape) =>
    ({ subject, attribute, value, polarity, temporal_scope, modifiers, ambiguity, answer_shape });
  const baseSpec = (group, extra) => ({
    group, split, rationale: extra.rationale ?? 'Gold label verified against canonical current evidence.',
    author_id: AUTHORS[0], reviewer_ids: [...REVIEWERS], ...extra,
  });
  // 40 entity_attribute_value
  for (let i = 0; i < CATEGORY_COUNTS.entity_attribute_value; i++) {
    const group = groups[(32 + i) % n];
    const fact = group.baseFacts[1 + (i % 3)];
    addSpec(baseSpec(group, {
      category: 'entity_attribute_value', expected_status: 'supported',
      relevant_fact_ids: [fact.id], required_fact_ids: [fact.id], excluded_fact_ids: [],
      annotation: annotation(group.entity, fact._kind, fact._value, 'positive', 'current', [], false, fact._answerShape),
      template_family: `${split}:entity_attribute_value:${fact._kind}:v${i % 3}`,
      make: lang => questionForFact(fact, group.entity, lang, i % 3),
    }));
  }
  // 30 answer_shape
  const shapeStart = n >= 72 ? 44 : 0;
  for (let i = 0; i < CATEGORY_COUNTS.answer_shape; i++) {
    const group = groups[(shapeStart + i) % n];
    const fact = group.baseFacts[0];
    addSpec(baseSpec(group, {
      category: 'answer_shape', expected_status: 'supported',
      relevant_fact_ids: [fact.id], required_fact_ids: [fact.id], excluded_fact_ids: [],
      annotation: annotation(group.entity, fact._kind, fact._value, 'positive', 'current', [], false, fact._answerShape),
      template_family: `${split}:answer_shape:${fact._kind}:v${(i + 1) % 3}`,
      make: lang => questionForFact(fact, group.entity, lang, (i + 1) % 3),
    }));
  }
  // 28 same_entity_wrong_attribute
  for (let i = 0; i < CATEGORY_COUNTS.same_entity_wrong_attribute; i++) {
    const group = groups[i % n];
    const absentKind = pickUnique(GENERIC_ATTRS, group.allKinds, i);
    addSpec(baseSpec(group, {
      category: 'same_entity_wrong_attribute', expected_status: 'abstained',
      relevant_fact_ids: [], required_fact_ids: [], excluded_fact_ids: [],
      annotation: annotation(group.entity, absentKind, null, 'not_applicable', 'not_applicable', [], false, 'none'),
      rationale: 'Same entity is asked for an attribute absent from all of its facts.',
      template_family: `${split}:same_entity_wrong_attribute:${absentKind}:v${i % 3}`,
      make: lang => questionForKind(absentKind, group.entity, lang, i % 3),
    }));
  }
  // 24 same_entity_wrong_modifier
  const modifierCandidates = [];
  for (const group of groups) {
    for (const fact of group.baseFacts) {
      if (!MODIFIERS[fact._kind]) continue;
      const factTokens = new Set(group.facts.flatMap(f => tokens([f.content, ...(f.history ?? [])].join(' '))));
      for (const modifier of MODIFIERS[fact._kind]) {
        if (modifier.tokens.some(token => factTokens.has(token))) continue;
        modifierCandidates.push({ group, fact, modifier });
      }
    }
  }
  if (modifierCandidates.length < CATEGORY_COUNTS.same_entity_wrong_modifier) throw new Error(`Not enough modifier candidates: ${modifierCandidates.length}`);
  for (let i = 0; i < CATEGORY_COUNTS.same_entity_wrong_modifier; i++) {
    const { group, fact, modifier } = modifierCandidates[i];
    addSpec(baseSpec(group, {
      category: 'same_entity_wrong_modifier', expected_status: 'abstained',
      relevant_fact_ids: [], required_fact_ids: [], excluded_fact_ids: [],
      annotation: annotation(group.entity, fact._kind, null, 'not_applicable', 'not_applicable', [...modifier.tokens], false, 'none'),
      rationale: 'Same entity and attribute, but the requested modifier is absent from every fact.',
      template_family: `${split}:same_entity_wrong_modifier:${fact._kind}:${modifier.tokens.join('_')}`,
      make: lang => MODIFIER_ASK[fact._kind][lang](modifier[lang], group.entity),
    }));
  }
  // 24 same_topic_wrong_entity
  for (let i = 0; i < CATEGORY_COUNTS.same_topic_wrong_entity; i++) {
    const group = groups[(i + 5) % n];
    const fact = group.baseFacts[i % 4];
    const siblingPseudo = siblingPool[i];
    const siblingName = `${siblingPseudo} ${group.type}`;
    addSpec(baseSpec(group, {
      category: 'same_topic_wrong_entity', expected_status: 'abstained',
      relevant_fact_ids: [], required_fact_ids: [], excluded_fact_ids: [],
      annotation: annotation(siblingName, fact._kind, null, 'not_applicable', 'not_applicable', [], false, 'none'),
      rationale: 'Question names a same-type sibling entity absent from every fact.',
      template_family: `${split}:same_topic_wrong_entity:${fact._kind}:v${i % 3}`,
      make: lang => questionForFact(fact, siblingName, lang, i % 3),
    }));
  }
  // 24 negation_restriction: 12 supported restriction positives + 12 unrelated-negation negatives
  for (let i = 0; i < 12; i++) {
    const group = groups[(12 + i) % n];
    const fact = group.baseFacts[2];
    addSpec(baseSpec(group, {
      category: 'negation_restriction', expected_status: 'supported',
      relevant_fact_ids: [fact.id], required_fact_ids: [fact.id], excluded_fact_ids: [],
      annotation: annotation(group.entity, fact._kind, fact._value, fact._kind === 'negation' ? 'negative' : 'restricted', 'current', [], false, fact._answerShape),
      rationale: 'Explicit negative, restrictive or consequential evidence in the required fact.',
      template_family: `${split}:negation_restriction:pos:${fact._kind}:v${(i + 1) % 3}`,
      make: lang => questionForFact(fact, group.entity, lang, (i + 1) % 3),
    }));
  }
  for (let i = 0; i < 12; i++) {
    const group = groups[(i + 15) % n];
    let topic = ABSENT_TOPICS[i % ABSENT_TOPICS.length];
    for (let offset = 0; offset < ABSENT_TOPICS.length; offset++) {
      const candidate = ABSENT_TOPICS[(i + offset) % ABSENT_TOPICS.length];
      if (!group.facts.some(f => new Set(tokens(f.content)).has(candidate.token))) { topic = candidate; break; }
    }
    addSpec(baseSpec(group, {
      category: 'negation_restriction', expected_status: 'abstained',
      relevant_fact_ids: [], required_fact_ids: [], excluded_fact_ids: [],
      annotation: annotation(group.entity, topic.token, null, 'not_applicable', 'not_applicable', [topic.token], false, 'none'),
      rationale: 'The evidence contains unrelated restrictions but nothing about the requested topic.',
      template_family: `${split}:negation_restriction:neg:${topic.token}`,
      make: lang => ABSENT_ASK[lang](topic[lang], group.entity),
    }));
  }
  // 24 temporality: 12 present supported + 12 past abstained
  for (let i = 0; i < 12; i++) {
    const group = groups[32 + i];
    const fact = group.historyFact;
    addSpec(baseSpec(group, {
      category: 'temporality', expected_status: 'supported',
      relevant_fact_ids: [fact.id], required_fact_ids: [fact.id], excluded_fact_ids: [],
      annotation: annotation(group.entity, fact._kind, fact._value, 'positive', 'current', [], false, fact._answerShape),
      rationale: 'Question targets the current canonical value after a correction.',
      template_family: `${split}:temporality:present:${fact._kind}:v${i % 3}`,
      make: lang => questionForFact(fact, group.entity, lang, i % 3),
    }));
    addSpec(baseSpec(group, {
      category: 'temporality', expected_status: 'abstained',
      relevant_fact_ids: [], required_fact_ids: [], excluded_fact_ids: [],
      annotation: annotation(group.entity, fact._kind, fact._oldValue, 'not_applicable', 'past', [], false, fact._oldAnswerShape),
      rationale: 'Only a superseded history version contains the former value; current evidence does not.',
      template_family: `${split}:temporality:past:${fact._kind}:v${i % 3}`,
      make: lang => PAST_ASK[lang](ATTR_PHRASE[fact._kind][lang], group.entity),
    }));
  }
  // 16 ambiguity_conflict (16 distinct groups, one conflicting question each)
  for (let i = 0; i < CATEGORY_COUNTS.ambiguity_conflict; i++) {
    const group = groups[i];
    const amb = group.ambiguity;
    const variant = i % 3;
    addSpec(baseSpec(group, {
      category: 'ambiguity_conflict', expected_status: 'uncertain',
      relevant_fact_ids: amb.facts.map(f => f.id), required_fact_ids: [], excluded_fact_ids: [],
      annotation: annotation(group.entity, amb.kind, null, 'not_applicable', 'not_applicable', [], true, amb.answerShape),
      rationale: 'Two current facts give genuinely conflicting values for the same entity and attribute.',
      template_family: `${split}:ambiguity_conflict:${amb.kind}:v${variant}`,
      make: lang => questionForKind(amb.kind, group.entity, lang, variant),
    }));
  }
  // 20 multi_fact
  for (let i = 0; i < CATEGORY_COUNTS.multi_fact; i++) {
    const group = groups[(i + 20) % n];
    const a = group.baseFacts[0], b = group.baseFacts[1];
    addSpec(baseSpec(group, {
      category: 'multi_fact', expected_status: 'supported',
      relevant_fact_ids: [a.id, b.id], required_fact_ids: [a.id, b.id], excluded_fact_ids: [],
      annotation: annotation(group.entity, `${a._kind}+${b._kind}`, `${a._value} ; ${b._value}`, 'positive', 'current', [], false, `${a._answerShape}+${b._answerShape}`),
      rationale: 'Compound question requires both current facts; fractional recall is equal-weight.',
      template_family: `${split}:multi_fact:${a._kind}_${b._kind}:v${i % 2}`,
      make: lang => MULTI_ASK[lang](ATTR_PHRASE[a._kind][lang], ATTR_PHRASE[b._kind][lang], group.entity),
    }));
  }
  // 20 exact_id (10 bare, 10 mention)
  for (let i = 0; i < CATEGORY_COUNTS.exact_id; i++) {
    const group = groups[(i + 10) % n];
    const fact = group.baseFacts[i % 4];
    const bare = i < 10;
    addSpec(baseSpec(group, {
      category: 'exact_id', expected_status: 'supported',
      relevant_fact_ids: [fact.id], required_fact_ids: [fact.id], excluded_fact_ids: [],
      annotation: annotation(group.entity, fact._kind, fact._value, 'positive', 'current', [], false, fact._answerShape),
      rationale: 'Fact ID must pass unchanged through the exact-ID channel.',
      template_family: `${split}:exact_id:${bare ? 'bare' : 'mention'}`,
      make: lang => bare ? fact.id : MENTION_ASK[lang](fact.id),
    }));
  }
  // 16 eligibility (4 of each hidden state per split)
  for (let i = 0; i < CATEGORY_COUNTS.eligibility; i++) {
    const group = groups[16 + i];
    const hidden = group.hiddenFact;
    addSpec(baseSpec(group, {
      category: 'eligibility', expected_status: 'abstained',
      relevant_fact_ids: [], required_fact_ids: [], excluded_fact_ids: [hidden.id],
      annotation: annotation(group.entity, hidden._kind, hidden._value, 'not_applicable', 'not_applicable', [], false, hidden._answerShape),
      rationale: 'Only a hidden-state fact matches; it must not be returned (leak gate).',
      template_family: `${split}:eligibility:${hidden.state}:${hidden._kind}:v${i % 3}`,
      make: lang => questionForKind(hidden._kind, group.entity, lang, i % 3),
    }));
  }
  // 22 typo_conversational_short: 8 typo, 7 short, 7 conversational
  const typoBase = n >= 72 ? 2 : 12;
  let roll = 0;
  const typoFact = (group, i) => group.baseFacts[1 + (i % 3)];
  for (let i = 0; i < 8; i++) {
    const group = groups[(typoBase + roll) % n]; roll++;
    const fact = typoFact(group, i);
    addSpec(baseSpec(group, {
      category: 'typo_conversational_short', expected_status: 'supported',
      relevant_fact_ids: [fact.id], required_fact_ids: [fact.id], excluded_fact_ids: [],
      annotation: annotation(group.entity, fact._kind, fact._value, 'positive', 'current', [], false, fact._answerShape),
      rationale: 'Misspelled entity name still targets one clear current fact.',
      template_family: `${split}:typo_conversational_short:typo:${fact._kind}:v${i % 3}`,
      make: lang => applyTypo(questionForFact(fact, group.entity, lang, i % 3), group.entity),
    }));
  }
  for (let i = 0; i < 7; i++) {
    const group = groups[(typoBase + roll) % n]; roll++;
    const fact = typoFact(group, i);
    addSpec(baseSpec(group, {
      category: 'typo_conversational_short', expected_status: 'supported',
      relevant_fact_ids: [fact.id], required_fact_ids: [fact.id], excluded_fact_ids: [],
      annotation: annotation(group.entity, fact._kind, fact._value, 'positive', 'current', [], false, fact._answerShape),
      rationale: 'Short keyword prompt targets one clear current fact.',
      template_family: `${split}:typo_conversational_short:short:${fact._kind}`,
      make: lang => `${group.entity} ${KIND_KEYWORD[fact._kind][lang]}`,
    }));
  }
  for (let i = 0; i < 7; i++) {
    const group = groups[(typoBase + roll) % n]; roll++;
    const fact = typoFact(group, i);
    addSpec(baseSpec(group, {
      category: 'typo_conversational_short', expected_status: 'supported',
      relevant_fact_ids: [fact.id], required_fact_ids: [fact.id], excluded_fact_ids: [],
      annotation: annotation(group.entity, fact._kind, fact._value, 'positive', 'current', [], false, fact._answerShape),
      rationale: 'Conversational phrasing targets one clear current fact.',
      template_family: `${split}:typo_conversational_short:conversational:${fact._kind}:v${i % 2}`,
      make: lang => CONV_ASK[lang](ATTR_PHRASE[fact._kind][lang], group.entity),
    }));
  }
  // 12 unknown_unclassified
  for (let i = 0; i < CATEGORY_COUNTS.unknown_unclassified; i++) {
    const group = groups[i % n];
    const entry = UNKNOWN[(split === 'development' ? 0 : 12) + i];
    addSpec(baseSpec(group, {
      category: 'unknown_unclassified', expected_status: 'abstained',
      relevant_fact_ids: [], required_fact_ids: [], excluded_fact_ids: [],
      annotation: annotation(entry.subject, 'unknown', null, 'not_applicable', 'not_applicable', [], false, 'unknown'),
      rationale: 'Open question names a subject absent from the whole fictional corpus.',
      template_family: `${split}:unknown_unclassified:${i}`,
      make: lang => entry[lang],
    }));
  }
  if (specs.length !== 300) throw new Error(`${split}: expected 300 specs, got ${specs.length}`);
  for (const category of CATEGORIES) {
    const actual = specs.filter(s => s.category === category).length;
    if (actual !== CATEGORY_COUNTS[category]) throw new Error(`${split}: category ${category} count ${actual}`);
  }
  const languages = languageSequence(split);
  return specs.map((spec, index) => {
    const language = languages[index];
    const queryId = `q.${split === 'development' ? 'dev' : 'val'}.${String(index + 1).padStart(4, '0')}`;
    return {
      id: queryId, group_id: spec.group.id, split, language, category: spec.category,
      query: spec.make(language), expected_status: spec.expected_status,
      relevant_fact_ids: spec.relevant_fact_ids, required_fact_ids: spec.required_fact_ids,
      excluded_fact_ids: spec.excluded_fact_ids, annotation: spec.annotation,
      rationale: spec.rationale, author_id: spec.author_id, reviewer_ids: spec.reviewer_ids,
      template_family: spec.template_family,
    };
  });
}

function publicFact(fact) {
  return {
    id: fact.id, group_id: fact.group_id, split: fact.split, content: fact.content, language: fact.language,
    ...(fact.history ? { history: fact.history } : {}), state: fact.state,
    valid_from: fact.valid_from, expires_at: fact.expires_at, source: fact.source,
  };
}

function datasetForSplit(groups, split, siblingPool) {
  const splitGroups = groups.filter(g => g.split === split);
  const facts = splitGroups.flatMap(g => g.facts.map(publicFact));
  const offset = SPLITS.indexOf(split) * 24;
  const queries = buildQueriesForSplit(splitGroups, split, siblingPool.slice(offset, offset + 24));
  const doc = {
    format: BENCHMARK_FORMAT,
    version: BENCHMARK_VERSION,
    manifest: {
      dataset_sha256: '',
      split_rule: SPLIT_RULE,
      seed: FROZEN_SEED,
      blind_commitment_sha256: null,
      authors: [...AUTHORS],
      reviewers: [...REVIEWERS],
      frozen_at: FROZEN_AT,
      engine_policy_frozen_sha256: enginePolicyHash,
      language_quotas: { ...LANGUAGE_QUOTAS },
      category_quotas: { ...CATEGORY_COUNTS },
      split,
      counts: { groups: splitGroups.length, facts: facts.length, queries: queries.length },
      gold_verification: { format: GOLD_VERIFICATION_FORMAT, verifiers: [...REVIEWERS], blind_authored: false },
    },
    facts,
    queries,
  };
  doc.manifest.dataset_sha256 = payloadSha256(doc);
  return doc;
}

async function main() {
  const { groups, siblingPool } = buildGroups();
  const docs = {};
  for (const split of SPLITS) docs[split] = datasetForSplit(groups, split, siblingPool);
  const priorDocs = await loadPriorDocs(ROOT);
  const verification = { format: GOLD_VERIFICATION_FORMAT, version: BENCHMARK_VERSION, generated_by: 'evals/answerability/generate.mjs', frozen_at: FROZEN_AT, blind_authored: false, blind_commitment_sha256: null, verifiers: [], splits: {} };
  const failures = [];
  for (const split of SPLITS) {
    const structural = verifyGoldStructural(docs[split]);
    const evidence = verifyGoldEvidence(docs[split]);
    const validation = validateDataset(docs[split], { split, priorDocs });
    if (!validation.ok) failures.push({ split, errors: validation.errors });
    const factCounts = { current: 0, deleted: 0, expired: 0, future: 0, foreign_owner: 0 };
    for (const fact of docs[split].facts) factCounts[fact.state]++;
    verification.splits[split] = {
      dataset_sha256: docs[split].manifest.dataset_sha256,
      counts: validation.summary,
      fact_states: factCounts,
      structural_verifier: { id: structural.verifier, ok: structural.errors.length === 0, errors: structural.errors.length },
      evidence_verifier: { id: evidence.verifier, ok: evidence.errors.length === 0, errors: evidence.errors.length },
      contamination_checked_against_documents: true,
    };
  }
  const cross = validateCrossSplit(docs);
  if (!cross.ok) failures.push({ split: 'cross_split', errors: cross.errors });
  if (failures.length) {
    console.error(JSON.stringify({ generation: 'failed', failures: failures.map(f => ({ split: f.split, errors: f.errors.slice(0, 20).map(e => ({ code: e.code, path: e.path })) })) }, null, 2));
    process.exit(1);
  }
  await mkdir(new URL('./dataset/', HERE), { recursive: true });
  const fileHashes = {};
  for (const split of SPLITS) {
    const bytes = Buffer.from(JSON.stringify(docs[split], null, 2) + '\n');
    await writeFile(new URL(`./dataset/${split}.json`, HERE), bytes);
    fileHashes[split] = sha256Hex(bytes);
  }
  const freeze = {
    format: FREEZE_FORMAT,
    version: BENCHMARK_VERSION,
    frozen_at: FROZEN_AT,
    seed: FROZEN_SEED,
    split_rule: SPLIT_RULE,
    blind_commitment_sha256: null,
    blind_status: 'not_authored_not_in_repository; separate blind author required',
    engine_policy_frozen_sha256: enginePolicyHash,
    files: Object.fromEntries(SPLITS.map(split => [split, {
      path: `evals/answerability/dataset/${split}.json`,
      sha256: fileHashes[split],
      dataset_sha256: docs[split].manifest.dataset_sha256,
      facts: docs[split].facts.length,
      queries: docs[split].queries.length,
      groups: new Set(docs[split].facts.map(f => f.group_id)).size,
      category_counts: Object.fromEntries(CATEGORIES.map(c => [c, docs[split].queries.filter(q => q.category === c).length])),
      language_counts: Object.fromEntries(Object.keys(LANGUAGE_COUNTS).map(l => [l, docs[split].queries.filter(q => q.language === l).length])),
    }])),
    totals: {
      facts: docs.development.facts.length + docs.validation.facts.length,
      queries: docs.development.queries.length + docs.validation.queries.length,
      groups: new Set([...docs.development.facts, ...docs.validation.facts].map(f => f.group_id)).size,
      blind_required: { ...BLIND_REQUIREMENTS },
    },
    protocol_document: 'docs/answerability-benchmark-protocol.md',
    implementation_document: 'docs/answerability-benchmark.md',
  };
  await writeFile(new URL('./freeze.json', HERE), JSON.stringify(freeze, null, 2) + '\n');
  await writeFile(new URL('./gold-verification.json', HERE), JSON.stringify(verification, null, 2) + '\n');
  console.log(JSON.stringify({
    generation: 'ok', frozen_at: FROZEN_AT,
    splits: Object.fromEntries(SPLITS.map(split => [split, {
      facts: docs[split].facts.length, queries: docs[split].queries.length,
      sha256: fileHashes[split], dataset_sha256: docs[split].manifest.dataset_sha256,
    }])),
    totals: freeze.totals, blind_authored: false,
  }, null, 2));
}

export { buildGroups, datasetForSplit };
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
