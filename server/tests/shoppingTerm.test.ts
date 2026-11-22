// Real ingredient lines from imported recipes, and what a store search needs.
import { describe, it, expect } from 'vitest';
import { displayName, shoppingTerm } from '../src/services/shoppingTerm';

const CASES: Array<[string, string]> = [
  ['low-sodium chicken or vegetable stock', 'low sodium chicken stock'],
  ['large fresh thyme branches or ½ teaspoon dried thyme', 'thyme'],
  ['garlic cloves, finely chopped (about ⅓ cup)', 'garlic'],
  ['red-pepper flakes, plus more for serving', 'crushed red pepper'],
  ['(8-oz.) boneless, skinless chicken breasts, cut into 1" pieces', 'skinless chicken breasts'],
  ['freshly grated Parmesan or pecorino (2 ounces), plus more for serving', 'parmesan'],
  ['. extra-virgin olive oil', 'extra virgin olive oil'],
  ['c. heavy cream', 'heavy cream'],
  ['3/4 c. water', ''],
  ['to 10 cloves garlic, peeled', 'garlic'],
  ['to ¾ cup all-purpose flour', 'all purpose flour'],
  ['white (or red) miso', 'white miso'],
  ['sprigs of thyme, for serving', 'thyme'],
  ['freshly grated lemon zest plus ¼ cup lemon juice (from 1 to 2 lemons)', 'lemon'],
  ['Juice of ½ lemon, more to taste', 'lemon'],
  ['Freshly squeezed juice of half a lemon', 'lemon'],
  ['(12- to 18-ounce) packages shelf-stable or refrigerated potato gnocchi', 'potato gnocchi'],
  ['thinly sliced or torn basil leaves (optional), plus more for serving', 'basil'],
  ['c. store-bought or homemade pesto', 'pesto'],
  ['short, ribbed pasta, like gemelli or penne', 'pasta'],
  ['spaghetti, linguine or bucatini', 'spaghetti'],
  ['spaghetti or bucatini', 'spaghetti'],
  ['sherry vinegar or rice vinegar', 'sherry vinegar'],
  ['coconut or canola oil', 'canola oil'],
  ['hot or sweet Italian sausage, casings removed', 'sweet italian sausage'],
  ['medium red or yellow onion, thinly sliced', 'yellow onion'],
  ['medium shallot or ½ medium onion, minced', 'shallot'],
  ['chicken legs or 8 bone-in, skin-on chicken thighs', 'chicken legs'],
  ['(4.5-ounce) tube or (6-ounce) can of tomato paste', 'tomato paste'],
  ['One 14-ounce (397g) can whole peeled tomatoes, pureed', 'whole tomatoes'],
  ['(packed) cups/3 ounces baby arugula', 'baby arugula'],
  ['Kosher salt and freshly ground black pepper', 'kosher salt'],
  ['freshly ground black pepper', 'black pepper'],
  ['roasted, salted peanuts, coarsely chopped', 'salted peanuts'],
  ['gochujang paste (not sauce; see Tip)', 'gochujang paste'],
  ['whole-milk ricotta (8 ounces)', 'whole milk ricotta'],
  ['A small handful of thinly sliced scallions (optional)', 'green onions'],
  ['half and half', 'half and half'],
  ['honey', 'honey'],
  ['Polenta, egg noodles or mashed potatoes, for serving', 'polenta'],
  ['pitas', 'pita bread'],
  ['beef, mushroom or vegetable broth', 'vegetable broth'],
  ['feta or other salty cheese, such as cotija', 'feta'],
  ['ground sweet or smoked paprika', 'ground sweet paprika'],
  ['large scallions, trimmed and thinly sliced', 'green onions'],
  ['neutral oil, such as grapeseed', 'vegetable oil'],
  ['Pinch of chili powder or ground cayenne, plus more to taste', 'chili powder'],
  ['unseasoned rice vinegar or soy sauce', 'unseasoned rice vinegar'],
  ['tamari or soy sauce, plus more to taste', 'soy sauce'],
  ['(13 ½-ounce) can full-fat coconut milk', 'full fat coconut milk'],
  ['(15-ounce) can diced tomatoes with their juices', 'diced tomatoes'],
  ['Chopped flat-leaf parsley, for serving', 'parsley'],
  ['Cooked basmati rice and/or flaky flatbreads', 'basmati rice'],
  ['Fried or medium-boiled eggs, for serving (optional)', 'eggs'],
  ['flour for dredging', 'flour'],
  ['bay leaf', 'bay leaves'],
  ['celery stalks, leaves reserved and stalks thinly sliced', 'celery'],
  ['s finely chopped broccoli rabe (stems, leaves, and florets)', 'broccoli rabe'],
  ['finely grated fresh ginger (from a 3-inch piece)', 'ginger'],
  ['fresh mozzarella, cut or torn into ½-inch pieces', 'fresh mozzarella'],
];

describe('shoppingTerm', () => {
  it.each(CASES)('%s  ->  %s', (raw, expected) => {
    expect(shoppingTerm(raw)).toBe(expected);
  });
});

describe('displayName', () => {
  it.each([
    ['c. heavy cream', 'Heavy cream'],
    ['3 garlic cloves, minced', 'Garlic'],
    ['freshly grated Parmesan or pecorino (2 ounces)', 'Parmesan'],
    ['Greek Yogurt', 'Greek Yogurt'],
    ['half-and-half', 'Half-and-half'],
    ['honey', 'Honey'],
    ['water', 'Water'],
  ])('%s  ->  %s', (raw, expected) => {
    expect(displayName(raw)).toBe(expected);
  });
});
