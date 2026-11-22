// Turns a recipe ingredient line into what you'd type into a store's search:
//   "garlic cloves, finely chopped (about 1/3 cup)"  -> "garlic cloves"
//   "freshly grated Parmesan or pecorino (2 ounces)" -> "parmesan"
//   "(8-oz.) boneless, skinless chicken breasts"     -> "skinless chicken breasts"
// Imported recipes keep the author's full line as the ingredient name, and a
// store search can't make sense of that. Deterministic and free; no AI.

// Preparation and serving words that describe what you do, not what you buy.
const PREP = new Set([
  'freshly', 'finely', 'thinly', 'coarsely', 'roughly', 'grated', 'chopped', 'minced',
  'diced', 'sliced', 'torn', 'peeled', 'halved', 'quartered', 'trimmed', 'cubed',
  'shredded', 'crumbled', 'softened', 'melted', 'divided', 'rinsed', 'drained',
  'packed', 'optional', 'store-bought', 'storebought', 'homemade', 'shelf-stable',
  'refrigerated', 'small', 'medium', 'large', 'medium-size', 'medium-sized', 'extra-large',
  'about', 'such', 'like', 'other', 'good', 'quality', 'good-quality', 'ribbed', 'short',
  'very', 'pitted', 'scrubbed', 'stemmed', 'seeded', 'thawed', 'smashed', 'preferably', 'squeezed',
  'fresh', 'cooked', 'fried', 'boiled', 'medium-boiled', 'hard-boiled', 'soft-boiled', 'steamed',
]);

// A PREP word that is part of the product name before these words.
const KEEP_BEFORE: Record<string, string[]> = {
  fresh: ['mozzarella'],
  diced: ['tomatoes'],
};

// Words that only qualify a cut or form. Skipped when they make up a whole
// comma-separated segment ("boneless, skinless chicken breasts").
const QUALIFIERS = new Set([
  'boneless', 'skinless', 'skin-on', 'bone-in', 'whole', 'fresh', 'dried', 'raw',
  'roasted', 'salted', 'toasted', 'unsalted',
]);

// Leading amounts and units: "3/4 c.", "to 10 cloves", "pints", "packages".
const UNIT = /^(c|cups?|tbsps?|tablespoons?|tsps?|teaspoons?|oz|ounces?|lbs?|pounds?|g|grams?|kg|ml|l|liters?|pints?|quarts?|cans?|packages?|pkgs?|bunch(es)?|heads?|cloves?|sprigs?|pinch(es)?|dash(es)?|sticks?|slices?|pieces?|handfuls?|boxe?s?|jars?|tubes?|bags?|containers?)\.?$/;
// Also sizes like "14-ounce" or "1-inch".
const AMOUNT = /^([\d.\/½⅓⅔¼¾⅛-]+|\d[\d.\/-]*-?(inch|ounce|oz|pound|lb|gram|g)s?|to|of|a|an|plus|one|two|three|four|six|half)$/;

// What the store calls things that recipes name differently. Garlic must not
// fall through to "cloves", which a store search reads as the spice.
const STORE_NAMES: Record<string, string> = {
  'garlic cloves': 'garlic',
  'garlic clove': 'garlic',
  'fat garlic cloves': 'garlic',
  'red pepper flakes': 'crushed red pepper',
  'crushed red pepper flakes': 'crushed red pepper',
  'ground black pepper': 'black pepper',
  'bay leaf': 'bay leaves',
  'celery stalks': 'celery',
  'celery stalk': 'celery',
  'celery ribs': 'celery',
  'flat leaf parsley': 'parsley',
  'italian parsley': 'parsley',
  scallions: 'green onions',
  scallion: 'green onions',
  'neutral oil': 'vegetable oil',
  pitas: 'pita bread',
  pita: 'pita bread',
};

// Describing words: an "A or B" whose A ends in one of these shares B's noun
// ("ground sweet or smoked paprika" is sweet paprika).
const ADJECTIVES = new Set([
  'sweet', 'smoked', 'hot', 'mild', 'spicy', 'red', 'yellow', 'white', 'green', 'black', 'brown',
  'light', 'dark', 'ground', 'whole', 'low-sodium', 'unsalted', 'salted', 'plain', 'regular',
]);

// Nouns an "A or B" can share: in "low-sodium chicken or vegetable stock" the
// first option is chicken stock, not chicken.
const SHARED_NOUNS = new Set([
  'broth', 'stock', 'oil', 'vinegar', 'sauce', 'paste', 'cheese', 'milk', 'juice', 'flour', 'sugar',
]);

// Things on a list that aren't bought at the store.
const NOT_BOUGHT = new Set(['water', 'ice', 'hot water', 'boiling water', 'cold water', 'ice water']);

function words(text: string): string[] {
  return text.split(/\s+/).filter(Boolean);
}

/** The search term for a grocery item, or '' when it isn't something to buy. */
export function shoppingTerm(raw: string): string {
  let text = (raw || '').toLowerCase()
    .replace(/\([^)]*\)/g, ' ')          // "(about 1/2 cup)", "(or red)"
    .replace(/[;:].*$/, ' ')             // "paste; see Tip"
    .replace(/\band\/or\b/g, ' or ')
    .replace(/\s(plus|for|as needed|to taste|such as|with)\b.*$/, ' ')
    .replace(/["“”]/g, ' ')
    .replace(/([a-z])\/(\d)/g, '$1 $2')   // "cups/3 ounces"
    .replace(/\bjuice of\b/g, ' ');

  // A product whose name looks like an amount ("half" is otherwise stripped).
  if (/\bhalf[\s-]+and[\s-]+half\b/.test(text)) return 'half and half';

  // "X or other Y" (or "another"): X is the item.
  text = text.replace(/\bor (an)?other\b.*$/, ' ');

  // First comma segment that names something, skipping lone qualifiers.
  const segments = text.split(',').map((s) => s.trim()).filter(Boolean);
  // "beef, mushroom or vegetable broth": a list of options sharing the last
  // one's noun. Use the last option when it's the fuller phrase.
  // Only when every earlier option is one word ("polenta, egg noodles or
  // mashed potatoes" is a list of different dishes; keep "polenta").
  if (segments.length >= 2 && segments.slice(0, -1).every((seg) => words(seg).length === 1)) {
    const last = segments[segments.length - 1];
    const [beforeOr, afterOrText] = last.includes(' or ') ? [last.split(' or ')[0], last.split(' or ').pop() as string] : ['', ''];
    const afterOr = words(afterOrText);
    if (afterOr.length >= 2 && words(beforeOr).length === 1) segments.splice(0, segments.length, afterOr.join(' '));
  }
  text = segments.find((s) => words(s).some((w) => !QUALIFIERS.has(w) && !PREP.has(w) && !AMOUNT.test(w) && !UNIT.test(w))) ?? '';

  // "sprigs of thyme" / "zest" / "juice of": what you buy is the herb or fruit.
  text = text.replace(/\b(sprigs?|branch(es)?|leaves|zest)\b/g, ' ').replace(/\bof\b/g, ' ');

  const all = words(text);
  let list = all.filter((w, i) => !PREP.has(w) || (KEEP_BEFORE[w] ?? []).includes(all[i + 1]));
  // Leading amounts, units and stray punctuation.
  // Leading amounts, units, stray punctuation and parser debris ("s broccoli").
  while (list.length && (AMOUNT.test(list[0]) || UNIT.test(list[0]) || /^[^a-z]+$/.test(list[0]) || /^[b-z]$/.test(list[0]))) list.shift();

  // "kosher salt and black pepper": the first item is enough to price.
  const and = list.indexOf('and');
  if (and > 0) list = list.slice(0, and);

  // "A or B". When A is one word (or B is longer) and B ends in a different
  // noun, A was probably a modifier sharing B's noun ("coconut or canola
  // oil", "hot or sweet italian sausage"), so B is the safer search.
  // Otherwise keep A ("spaghetti or bucatini", "chili powder or ground
  // cayenne", "basmati rice or flaky flatbreads").
  const or = list.indexOf('or');
  if (or >= 0) {
    const strip = (part: string[]) => {
      const out = [...part];
      while (out.length && (AMOUNT.test(out[0]) || UNIT.test(out[0]))) out.shift();
      return out;
    };
    const first = strip(list.slice(0, or));
    const second = strip(list.slice(or + 1));
    const differentNoun = second[second.length - 1] !== first[first.length - 1];
    const sharedNoun = second[second.length - 1];
    if (first.length > 1 && ADJECTIVES.has(first[first.length - 1]) && second.length >= 2) {
      list = [...first, sharedNoun];
    } else if (first.length > 1 && second.length >= 2 && SHARED_NOUNS.has(sharedNoun) && !first.some((w) => SHARED_NOUNS.has(w))) {
      list = [...first, sharedNoun];
    } else {
      const useSecond = first.length === 0 ||
        (second.length >= 2 && differentNoun && (first.length === 1 || second.length > first.length));
      list = useSecond ? second : first;
    }
  }
  while (list.length && (AMOUNT.test(list[0]) || UNIT.test(list[0]))) list.shift();

  const term = list.join(' ').replace(/-/g, ' ').replace(/[^a-z0-9' ]/g, ' ').replace(/\s+/g, ' ').trim();
  if (NOT_BOUGHT.has(term)) return '';
  return STORE_NAMES[term] ?? term;
}

/**
 * A tidy name to show on the grocery list: "c. heavy cream" -> "Heavy cream".
 * A name that is already clean keeps the household's own spelling ("Greek
 * Yogurt"), and anything the cleanup can't use (like "water") is shown as
 * written; either way the first letter is capitalized so the list reads evenly.
 */
export function displayName(raw: string): string {
  const original = (raw || '').trim();
  const term = shoppingTerm(original);
  const capitalized = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);
  if (!term || term === original.toLowerCase().replace(/-/g, ' ')) return capitalized(original);
  return capitalized(term);
}
