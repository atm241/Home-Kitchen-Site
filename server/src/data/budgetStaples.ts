// Budget staples: an opt-in starter set of cheap, filling recipes written for
// Simmer. They share about twenty inexpensive ingredients (rice, dried beans,
// oats, eggs, potatoes, cabbage, onions, canned tomatoes), so a plan that uses
// several of them buys each ingredient once and reuses it. Breakfasts lead
// because that's where most cookbooks run thin.
//
// Nutrition is per serving and estimated from standard USDA values for the
// listed amounts.

export interface StapleIngredient {
  name: string;
  quantity?: number;
  unit?: string;
  notes?: string;
  category: string;
}

export interface StapleRecipe {
  name: string;
  category: 'Breakfast' | 'Lunch' | 'Dinner' | 'Soups & Stews';
  servings: number;
  prep_time: number;
  cook_time: number;
  calories: number;
  protein: number;
  carbs: number;
  fat: number;
  fiber: number;
  ingredients: StapleIngredient[];
  steps: string[];
}

export const STAPLES_DESCRIPTION = 'Simmer budget staple · nutrition estimated';

const G = 'Grains & Pasta', P = 'Produce', D = 'Dairy', PR = 'Proteins', C = 'Canned Goods',
  S = 'Spices & Seasonings', O = 'Oils & Vinegars', CS = 'Condiments & Sauces', B = 'Baking';

export const BUDGET_STAPLES: StapleRecipe[] = [
  {
    name: 'Overnight oats with banana and peanut butter',
    category: 'Breakfast', servings: 2, prep_time: 5, cook_time: 0,
    calories: 390, protein: 15, carbs: 53, fat: 15, fiber: 7,
    ingredients: [
      { name: 'rolled oats', quantity: 1, unit: 'cup', category: G },
      { name: 'milk', quantity: 1.5, unit: 'cup', category: D },
      { name: 'bananas', quantity: 1, unit: 'count', category: P },
      { name: 'peanut butter', quantity: 2, unit: 'tbsp', category: CS },
      { name: 'salt', quantity: 1, unit: 'pinch', category: S },
    ],
    steps: [
      'Stir the oats, milk and salt together in two jars or one container.',
      'Mash half the banana into the oats; slice the rest for the top.',
      'Cover and refrigerate overnight, or at least 4 hours.',
      'Top each serving with a spoonful of peanut butter and the banana slices. Keeps 3 days in the fridge.',
    ],
  },
  {
    name: 'Potato and egg hash',
    category: 'Breakfast', servings: 4, prep_time: 10, cook_time: 25,
    calories: 395, protein: 17, carbs: 44, fat: 17, fiber: 5,
    ingredients: [
      { name: 'potatoes', quantity: 2, unit: 'lb', notes: 'cut in ½-inch cubes', category: P },
      { name: 'eggs', quantity: 8, unit: 'count', category: PR },
      { name: 'yellow onion', quantity: 1, unit: 'count', notes: 'diced', category: P },
      { name: 'vegetable oil', quantity: 2, unit: 'tbsp', category: O },
      { name: 'salt', quantity: 1, unit: 'tsp', category: S },
      { name: 'black pepper', quantity: 0.5, unit: 'tsp', category: S },
    ],
    steps: [
      'Heat the oil in a large skillet over medium-high. Add the potatoes in one layer with the salt.',
      'Cook 12 minutes without stirring much, until browned underneath, then turn them.',
      'Add the onion and cook 8 more minutes, until the potatoes are tender.',
      'Make 8 small wells, crack an egg into each, cover and cook 4–6 minutes until the whites set.',
      'Season with pepper and serve. Leftover hash reheats well; cook fresh eggs for it.',
    ],
  },
  {
    name: 'Black bean breakfast burritos',
    category: 'Breakfast', servings: 4, prep_time: 10, cook_time: 10,
    calories: 490, protein: 27, carbs: 48, fat: 21, fiber: 7,
    ingredients: [
      { name: 'flour tortillas', quantity: 4, unit: 'count', notes: 'large', category: G },
      { name: 'eggs', quantity: 6, unit: 'count', category: PR },
      { name: 'canned black beans', quantity: 15, unit: 'oz', notes: 'drained and rinsed', category: C },
      { name: 'cheddar cheese', quantity: 1, unit: 'cup', notes: 'shredded', category: D },
      { name: 'ground cumin', quantity: 0.5, unit: 'tsp', category: S },
      { name: 'salt', quantity: 0.5, unit: 'tsp', category: S },
    ],
    steps: [
      'Warm the beans in a small pan with the cumin and a splash of water, mashing about half of them.',
      'Whisk the eggs with the salt and scramble them softly in a nonstick pan.',
      'Warm the tortillas, then fill each with beans, eggs and cheese. Roll up, tucking in the sides.',
      'Toast seam-side down in a dry pan for a minute a side. Wrapped in foil, they freeze for 2 months.',
    ],
  },
  {
    name: 'Banana oat pancakes',
    category: 'Breakfast', servings: 2, prep_time: 5, cook_time: 15,
    calories: 400, protein: 14, carbs: 56, fat: 15, fiber: 7,
    ingredients: [
      { name: 'rolled oats', quantity: 1, unit: 'cup', category: G },
      { name: 'bananas', quantity: 2, unit: 'count', notes: 'very ripe', category: P },
      { name: 'eggs', quantity: 2, unit: 'count', category: PR },
      { name: 'milk', quantity: 0.25, unit: 'cup', category: D },
      { name: 'baking powder', quantity: 1, unit: 'tsp', category: B },
      { name: 'vegetable oil', quantity: 1, unit: 'tbsp', category: O },
    ],
    steps: [
      'Blend the oats into a coarse flour (or use them whole for chewier pancakes).',
      'Mash the bananas, then whisk in the eggs, milk, oats and baking powder. Rest 5 minutes.',
      'Heat a lightly oiled pan over medium. Cook ¼-cup scoops about 2 minutes a side.',
    ],
  },
  {
    name: 'Savory rice porridge with egg',
    category: 'Breakfast', servings: 4, prep_time: 5, cook_time: 45,
    calories: 260, protein: 10, carbs: 38, fat: 6, fiber: 1,
    ingredients: [
      { name: 'jasmine rice', quantity: 1, unit: 'cup', category: G },
      { name: 'eggs', quantity: 4, unit: 'count', category: PR },
      { name: 'green onions', quantity: 4, unit: 'count', notes: 'sliced', category: P },
      { name: 'garlic', quantity: 2, unit: 'clove', notes: 'grated', category: P },
      { name: 'soy sauce', quantity: 2, unit: 'tbsp', category: CS },
      { name: 'salt', quantity: 1, unit: 'tsp', category: S },
    ],
    steps: [
      'Rinse the rice and simmer it with 8 cups of water, the garlic and salt, partly covered, for 40–45 minutes, stirring now and then, until thick and creamy.',
      'Meanwhile soft-boil the eggs for 7 minutes, cool them in cold water and peel.',
      'Serve the porridge topped with a halved egg, green onions and a little soy sauce.',
      'Thin leftovers with water when reheating.',
    ],
  },
  {
    name: 'Black beans and rice',
    category: 'Dinner', servings: 6, prep_time: 15, cook_time: 120,
    calories: 560, protein: 22, carbs: 105, fat: 6, fiber: 14,
    ingredients: [
      { name: 'dried black beans', quantity: 1, unit: 'lb', notes: 'soaked overnight', category: G },
      { name: 'jasmine rice', quantity: 2, unit: 'cup', category: G },
      { name: 'yellow onion', quantity: 1, unit: 'count', notes: 'diced', category: P },
      { name: 'garlic', quantity: 4, unit: 'clove', notes: 'minced', category: P },
      { name: 'tomato paste', quantity: 6, unit: 'oz', category: C },
      { name: 'vegetable oil', quantity: 2, unit: 'tbsp', category: O },
      { name: 'ground cumin', quantity: 2, unit: 'tsp', category: S },
      { name: 'chili powder', quantity: 1, unit: 'tbsp', category: S },
      { name: 'salt', quantity: 2, unit: 'tsp', category: S },
    ],
    steps: [
      'Dried beans must be fully cooked, never eaten raw. Soak them overnight (or boil 2 minutes and leave covered for 1 hour), then drain and rinse.',
      'Cook the onion in the oil in a large pot for 5 minutes. Add the garlic, cumin, chili powder and tomato paste and stir 1–2 minutes, until the paste darkens.',
      'Add the beans and 8 cups of water. Boil, then simmer partly covered for 1½–2 hours until creamy, adding the salt for the last 30 minutes. (Pressure cooker: 10 minutes on high with soaked beans, then natural release.)',
      'Mash a cup of the beans against the side of the pot to thicken it.',
      'Rinse the rice, then cook it with 2½ cups of water and a pinch of salt: boil, cover, cook on low 15 minutes and rest 10.',
      'Serve the beans over the rice. Refrigerate the rice within an hour of cooking; the beans freeze well in portions.',
    ],
  },
  {
    name: 'Red lentil soup',
    category: 'Soups & Stews', servings: 6, prep_time: 10, cook_time: 30,
    calories: 310, protein: 17, carbs: 45, fat: 6, fiber: 9,
    ingredients: [
      { name: 'red lentils', quantity: 2, unit: 'cup', notes: 'rinsed', category: G },
      { name: 'carrots', quantity: 3, unit: 'count', notes: 'diced', category: P },
      { name: 'yellow onion', quantity: 1, unit: 'count', notes: 'diced', category: P },
      { name: 'garlic', quantity: 3, unit: 'clove', notes: 'minced', category: P },
      { name: 'canned diced tomatoes', quantity: 14.5, unit: 'oz', category: C },
      { name: 'vegetable oil', quantity: 2, unit: 'tbsp', category: O },
      { name: 'ground cumin', quantity: 2, unit: 'tsp', category: S },
      { name: 'salt', quantity: 2, unit: 'tsp', category: S },
    ],
    steps: [
      'Cook the onion and carrots in the oil for 6 minutes. Add the garlic and cumin for 1 minute.',
      'Add the lentils, tomatoes, salt and 7 cups of water. Simmer 20–25 minutes until the lentils fall apart.',
      'Blend part of the soup for a creamier texture, or leave it chunky. Freezes for 3 months.',
    ],
  },
  {
    name: 'Chicken fried rice',
    category: 'Dinner', servings: 4, prep_time: 15, cook_time: 15,
    calories: 610, protein: 36, carbs: 70, fat: 19, fiber: 5,
    ingredients: [
      { name: 'jasmine rice', quantity: 1.5, unit: 'cup', notes: 'cooked a day ahead and chilled', category: G },
      { name: 'boneless chicken thighs', quantity: 1, unit: 'lb', notes: 'diced', category: PR },
      { name: 'eggs', quantity: 3, unit: 'count', category: PR },
      { name: 'frozen mixed vegetables', quantity: 12, unit: 'oz', category: P },
      { name: 'yellow onion', quantity: 1, unit: 'count', notes: 'diced', category: P },
      { name: 'soy sauce', quantity: 3, unit: 'tbsp', category: CS },
      { name: 'vegetable oil', quantity: 3, unit: 'tbsp', category: O },
    ],
    steps: [
      'Cook the rice with 2¼ cups of water a day ahead, spread it out to cool and refrigerate. Cold rice fries without clumping.',
      'Heat 1 tablespoon of oil in a large skillet over high. Cook the chicken until browned and cooked through, about 6 minutes; set aside.',
      'Add another tablespoon of oil and the onion and vegetables; cook 3 minutes.',
      'Push everything aside, scramble the eggs in the space, then add the last oil and the rice. Fry 3–4 minutes, pressing it against the pan.',
      'Return the chicken, add the soy sauce and toss until hot.',
    ],
  },
  {
    name: 'Pasta e fagioli',
    category: 'Soups & Stews', servings: 6, prep_time: 10, cook_time: 30,
    calories: 350, protein: 16, carbs: 57, fat: 6, fiber: 9,
    ingredients: [
      { name: 'small pasta shells', quantity: 8, unit: 'oz', category: G },
      { name: 'canned cannellini beans', quantity: 30, unit: 'oz', notes: 'two cans, drained', category: C },
      { name: 'canned diced tomatoes', quantity: 28, unit: 'oz', category: C },
      { name: 'carrots', quantity: 2, unit: 'count', notes: 'diced', category: P },
      { name: 'yellow onion', quantity: 1, unit: 'count', notes: 'diced', category: P },
      { name: 'garlic', quantity: 3, unit: 'clove', notes: 'minced', category: P },
      { name: 'vegetable oil', quantity: 2, unit: 'tbsp', category: O },
      { name: 'italian seasoning', quantity: 1, unit: 'tsp', category: S },
      { name: 'parmesan', quantity: 0.25, unit: 'cup', notes: 'grated, optional', category: D },
      { name: 'salt', quantity: 2, unit: 'tsp', category: S },
    ],
    steps: [
      'Cook the onion and carrots in the oil for 6 minutes. Add the garlic and Italian seasoning for 1 minute.',
      'Add the tomatoes, beans, salt and 6 cups of water. Simmer 10 minutes, then mash a few beans to thicken.',
      'Add the pasta and simmer 10 minutes until tender, adding water if it gets thick.',
      'Serve with parmesan. The pasta keeps absorbing broth, so add water when reheating.',
    ],
  },
  {
    name: 'Sheet-pan chicken thighs and potatoes',
    category: 'Dinner', servings: 4, prep_time: 10, cook_time: 40,
    calories: 680, protein: 40, carbs: 50, fat: 35, fiber: 7,
    ingredients: [
      { name: 'bone-in chicken thighs', quantity: 8, unit: 'count', category: PR },
      { name: 'potatoes', quantity: 2, unit: 'lb', notes: 'cut in wedges', category: P },
      { name: 'carrots', quantity: 4, unit: 'count', notes: 'cut in sticks', category: P },
      { name: 'yellow onion', quantity: 1, unit: 'count', notes: 'cut in wedges', category: P },
      { name: 'garlic', quantity: 4, unit: 'clove', notes: 'smashed', category: P },
      { name: 'vegetable oil', quantity: 2, unit: 'tbsp', category: O },
      { name: 'paprika', quantity: 2, unit: 'tsp', category: S },
      { name: 'salt', quantity: 2, unit: 'tsp', category: S },
    ],
    steps: [
      'Heat the oven to 425°F.',
      'Toss the potatoes, carrots, onion and garlic with the oil and half the salt on a large sheet pan.',
      'Rub the chicken with the paprika and remaining salt and set it skin-side up on the vegetables.',
      'Roast 40 minutes, until the skin is crisp and the thighs reach 175°F.',
    ],
  },
  {
    name: 'Cabbage and potato soup',
    category: 'Soups & Stews', servings: 4, prep_time: 15, cook_time: 30,
    calories: 335, protein: 10, carbs: 53, fat: 6, fiber: 10,
    ingredients: [
      { name: 'cabbage', quantity: 0.5, unit: 'head', notes: 'shredded', category: P },
      { name: 'potatoes', quantity: 1.5, unit: 'lb', notes: 'diced', category: P },
      { name: 'canned white beans', quantity: 15, unit: 'oz', notes: 'drained', category: C },
      { name: 'yellow onion', quantity: 1, unit: 'count', notes: 'diced', category: P },
      { name: 'carrots', quantity: 2, unit: 'count', notes: 'diced', category: P },
      { name: 'butter', quantity: 2, unit: 'tbsp', category: D },
      { name: 'vegetable broth', quantity: 6, unit: 'cup', category: C },
      { name: 'black pepper', quantity: 0.5, unit: 'tsp', category: S },
    ],
    steps: [
      'Melt the butter in a large pot and cook the onion and carrots for 6 minutes.',
      'Add the cabbage and cook 5 minutes until it wilts.',
      'Add the potatoes, beans and broth. Simmer 20 minutes until the potatoes are tender.',
      'Season with pepper and salt to taste. Freezes well.',
    ],
  },
  {
    name: 'Bean and cheese quesadillas',
    category: 'Lunch', servings: 4, prep_time: 10, cook_time: 15,
    calories: 480, protein: 21, carbs: 49, fat: 22, fiber: 6,
    ingredients: [
      { name: 'flour tortillas', quantity: 4, unit: 'count', notes: 'large', category: G },
      { name: 'canned pinto beans', quantity: 15, unit: 'oz', notes: 'drained', category: C },
      { name: 'cheddar cheese', quantity: 1.5, unit: 'cup', notes: 'shredded', category: D },
      { name: 'yellow onion', quantity: 0.5, unit: 'count', notes: 'finely diced', category: P },
      { name: 'ground cumin', quantity: 0.5, unit: 'tsp', category: S },
      { name: 'vegetable oil', quantity: 1, unit: 'tbsp', category: O },
    ],
    steps: [
      'Mash the beans with the onion and cumin.',
      'Spread the beans over half of each tortilla, top with cheese and fold.',
      'Cook in a lightly oiled pan over medium, 3 minutes a side, until golden and melted. Cut into wedges.',
    ],
  },
  {
    name: 'Garlic cabbage noodles with egg',
    category: 'Dinner', servings: 4, prep_time: 10, cook_time: 20,
    calories: 510, protein: 19, carbs: 70, fat: 17, fiber: 6,
    ingredients: [
      { name: 'spaghetti', quantity: 12, unit: 'oz', category: G },
      { name: 'cabbage', quantity: 0.5, unit: 'head', notes: 'thinly sliced', category: P },
      { name: 'eggs', quantity: 4, unit: 'count', category: PR },
      { name: 'garlic', quantity: 5, unit: 'clove', notes: 'sliced', category: P },
      { name: 'soy sauce', quantity: 2, unit: 'tbsp', category: CS },
      { name: 'vegetable oil', quantity: 3, unit: 'tbsp', category: O },
      { name: 'crushed red pepper', quantity: 0.5, unit: 'tsp', category: S },
    ],
    steps: [
      'Cook the spaghetti in salted water; save a cup of the water before draining.',
      'Meanwhile cook the garlic and red pepper in the oil over medium for 1 minute, then add the cabbage and cook 8 minutes until soft and browned in spots.',
      'Toss in the spaghetti, soy sauce and a splash of the pasta water.',
      'Fry the eggs in the same pan and serve one on each portion.',
    ],
  },
  {
    name: 'Pinto bean chili',
    category: 'Soups & Stews', servings: 6, prep_time: 15, cook_time: 120,
    calories: 360, protein: 18, carbs: 57, fat: 6, fiber: 14,
    ingredients: [
      { name: 'dried pinto beans', quantity: 1, unit: 'lb', notes: 'soaked overnight', category: G },
      { name: 'canned diced tomatoes', quantity: 28, unit: 'oz', category: C },
      { name: 'yellow onion', quantity: 1, unit: 'count', notes: 'diced', category: P },
      { name: 'garlic', quantity: 4, unit: 'clove', notes: 'minced', category: P },
      { name: 'tomato paste', quantity: 3, unit: 'oz', category: C },
      { name: 'chili powder', quantity: 2, unit: 'tbsp', category: S },
      { name: 'ground cumin', quantity: 2, unit: 'tsp', category: S },
      { name: 'vegetable oil', quantity: 2, unit: 'tbsp', category: O },
      { name: 'salt', quantity: 2, unit: 'tsp', category: S },
    ],
    steps: [
      'Dried beans must be fully cooked. Soak them overnight, then drain and rinse.',
      'Cook the onion in the oil for 5 minutes. Add the garlic, chili powder, cumin and tomato paste and stir 2 minutes.',
      'Add the beans, tomatoes and 6 cups of water. Simmer partly covered for 1½–2 hours until the beans are tender, adding the salt for the last 30 minutes.',
      'Serve over rice or with tortillas. Freezes for 3 months.',
    ],
  },
];
