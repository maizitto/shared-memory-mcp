/** Deterministic fictional operational notes. Every statement is local to one named site. */
import { pathToFileURL } from 'node:url';

export const seed = 907241;
export function distractors() {
  let state = seed;
  function choose(values) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return values[Math.floor(state / 0x100000000 * values.length)];
  }
  const colors = ['blue', 'green', 'red', 'amber', 'violet', 'gray', 'yellow', 'silver'];
  const places = ['north wall', 'west alcove', 'east counter', 'south entrance', 'inner lobby'];
  const days = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday'];
  const notes = [
    ['meeting', () => `The meeting steward hangs the ${choose(colors)} attendance board by the ${choose(places)}.`],
    ['archive', () => `Empty archive sleeves are bundled in groups of ${choose([8, 12, 16, 20])} before storage.`],
    ['workshop', () => `The workshop folds its spare aprons into a basket by the ${choose(places)}.`],
    ['receipts', () => `The supply desk stamps internal receipt duplicates with ${choose(colors)} ink.`],
    ['transfer', () => `For a crate transfer, the porter attaches a ${choose(colors)} tag to the empty trolley.`],
    ['gallery', () => `Gallery staff count spare wall hooks every ${choose(days)} before taking down the temporary panels.`],
    ['catalog', () => `The paper catalog uses ${choose(colors)} dividers for unmounted display samples.`],
    ['printing', () => `Print proofs dry on a rack beside the ${choose(places)} before going into numbered sleeves.`],
    ['calendar', () => `The desk calendar has a ${choose(colors)} clip to mark the next stationery count.`],
    ['stock', () => `The stock clerk sets aside ${choose([3, 5, 7, 9])} empty trays at the start of each shift.`],
  ];
  const facts = [];
  for (const prefix of ['Alderwick', 'Brackenby', 'Cressford', 'Dunmere', 'Elmscar', 'Fairholt', 'Gorsebank', 'Hazelden', 'Ivydale', 'Jadewell']) {
    for (const suffix of ['Lodge', 'Annex', 'Hall', 'Depot', 'Court']) {
      const site = prefix + ' ' + suffix;
      for (const [topic, sentence] of notes) {
        facts.push({ id: `site.${prefix.toLowerCase()}-${suffix.toLowerCase()}.${topic}`, content: `${site}: ${sentence()}` });
      }
    }
  }
  return facts;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  console.log(JSON.stringify(distractors(), null, 2));
}
