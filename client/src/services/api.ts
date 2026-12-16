import axios from 'axios';
import type {
  Recipe,
  CreateRecipeInput,
  CreateRecipeIngredient,
  Ingredient,
  PantryItem,
  ScheduledMeal,
  CalendarEvent,
  CombinedCalendarItem,
  GroceryItem,
  GroceryPrice,
  MealPortion,
  CookHistoryEntry,
  LeftoverItem,
  LeftoverLocation,
  StorageLocation,
  KitchenEvent,
} from '../types';
import { clearApiCache } from '../utils/apiCache';

// Same origin everywhere: nginx proxies /api in production, and the Vite dev
// server does in development (vite.config.ts).
export const API_BASE_URL = '/api';
// Kept from the Home Kitchen days so existing sessions stay signed in.
const TOKEN_STORAGE_KEY = 'home_kitchen_token';

const api = axios.create({
  baseURL: API_BASE_URL,
  headers: { 'Content-Type': 'application/json' },
});

export const getToken = () => localStorage.getItem(TOKEN_STORAGE_KEY);
export const setToken = (token: string) => localStorage.setItem(TOKEN_STORAGE_KEY, token);
export const clearToken = () => localStorage.removeItem(TOKEN_STORAGE_KEY);

api.interceptors.request.use((config) => {
  const token = getToken();
  if (token) {
    config.headers.Authorization = `Bearer ${token}`;
  }
  return config;
});

api.interceptors.response.use(
  (response) => response,
  (error) => {
    if (error.response?.status === 401 && getToken()) {
      clearToken();
      clearApiCache();
      window.location.href = '/login';
    }
    return Promise.reject(error);
  }
);

// Auth
export interface AuthUser {
  id: number;
  email: string;
  name: string;
}

export interface Household {
  id: number;
  name: string;
  inviteCode: string;
}

export interface HouseholdMember {
  id: number;
  email: string;
  name: string;
}

export interface SignupInput {
  email: string;
  password: string;
  name: string;
  householdName?: string;
  inviteCode?: string;
  /** Needed to start a new household when the server sets SIGNUP_CODE. */
  signupCode?: string;
}

export interface AuthConfig {
  signupCodeRequired: boolean;
  deploymentMode?: 'self_hosted' | 'cloud';
  cloudPriceLabel?: string;
  /** Where "Support Simmer" goes; absent when the link is hidden. */
  supportUrl?: string;
}

export const authApi = {
  config: () => api.get<AuthConfig>('/auth/config'),
  signup: (data: SignupInput) =>
    api.post<{ token: string; user: AuthUser }>('/auth/signup', data),
  login: (data: { email: string; password: string }) =>
    api.post<{ token: string; user: AuthUser }>('/auth/login', data),
  me: () => api.get<{ user: AuthUser; household: Household }>('/auth/me'),
  changePassword: (data: { currentPassword: string; newPassword: string }) =>
    // The new token keeps this device signed in; every other device is signed out.
    api.post<{ success: boolean; token: string }>('/auth/change-password', data),
  signOutOthers: () => api.post<{ token: string }>('/auth/sign-out-others'),
  regenerateInviteCode: () => api.post<{ inviteCode: string }>('/auth/household/invite-code'),
  householdMembers: () => api.get<HouseholdMember[]>('/auth/household/members'),
  resetMemberPassword: (memberId: number, data: { currentPassword: string; newPassword: string }) =>
    api.post<{ success: boolean; name: string }>(`/auth/household/members/${memberId}/reset-password`, data),
};

// Your account's data
export const accountApi = {
  exportData: () => api.get<Blob>('/account/export', { responseType: 'blob' }),
  // Wrong password comes back as 400 (not 401), so this doesn't log you out mid-form.
  deleteAccount: (password: string) =>
    api.delete<{ deleted: 'account' | 'household' }>('/account', { data: { password } }),
};

// Recipes
export const recipesApi = {
  getAll: () => api.get<Recipe[]>('/recipes'),
  /** Add Simmer's budget staple recipes to the cookbook (skips ones already added). */
  addStaplesPack: () => api.post<{ added: number; skipped: number; recipe_ids: number[] }>('/recipes/staples-pack'),
  getOne: (id: number) => api.get<Recipe>(`/recipes/${id}`),
  create: (recipe: CreateRecipeInput) => api.post<Recipe>('/recipes', recipe),
  // Ingredients are sent like a new recipe's (name, amount), not as saved rows.
  update: (id: number, recipe: Partial<Omit<Recipe, 'ingredients'>> & { ingredients?: CreateRecipeIngredient[] }) =>
    api.put<Recipe>(`/recipes/${id}`, recipe),
  delete: (id: number) => api.delete(`/recipes/${id}`),
  toggleFavorite: (id: number) => api.patch<{ is_favorite: boolean }>(`/recipes/${id}/favorite`),
  // Any link: TikTok / YouTube / Instagram video or a recipe website.
  importFromUrl: (url: string) => api.post<Recipe & { duplicate?: boolean }>('/recipes/import', { url }),
  pantryMatch: () => api.get<Record<number, PantryCoverage>>('/recipes/pantry-match'),
  importBulk: (urls: string[]) => api.post<BulkImportResult>('/recipes/import-bulk', { urls }),
  importArchive: (data: { format: ArchiveFormat; filename?: string; data_base64: string }) =>
    api.post<ArchiveImportResult>('/recipes/import-archive', data),
  importFromSpoonacular: (id: number) => api.post<Recipe>(`/recipes/import-spoonacular/${id}`),
  filterByNutrition: (params: { maxCarbs?: number; minProtein?: number; dietaryTag?: string }) =>
    api.get<Recipe[]>('/recipes/filter/nutritional', { params }),
  uploadImage: (data: { image: string; mediaType: string }) =>
    api.post<{ url: string }>('/recipes/upload-image', data),
  parsePhoto: (data: { image: string; mediaType: string }) =>
    api.post<ParsedRecipePhoto>('/recipes/parse-photo', data),
};

export interface PantryCoverage {
  have: number;
  total: number;
  missing: string[];
}

// Share key for the iPhone Shortcut
export const shareApi = {
  status: () => api.get<{ hasKey: boolean }>('/share/key'),
  createKey: () => api.post<{ key: string }>('/share/key'),
  revokeKey: () => api.delete('/share/key'),
};

/** Server error message, if the server sent one. */
export const errorMessage = (error: unknown, fallback: string): string =>
  (axios.isAxiosError(error) && typeof error.response?.data?.error === 'string' && error.response.data.error) || fallback;

/** HTTP status of a failed request, if it got a response. */
export const errorStatus = (error: unknown): number | undefined =>
  axios.isAxiosError(error) ? error.response?.status : undefined;

export interface ParsedRecipePhoto {
  name: string;
  description?: string;
  category?: string;
  servings?: number;
  prep_time?: number;
  cook_time?: number;
  instructions?: string;
  ingredients: Array<{ name: string; quantity?: number; unit?: string; notes?: string }>;
}

// Ingredients
export const ingredientsApi = {
  getAll: () => api.get<Ingredient[]>('/ingredients'),
  getOne: (id: number) => api.get<Ingredient>(`/ingredients/${id}`),
  create: (ingredient: Partial<Ingredient>) => api.post<Ingredient>('/ingredients', ingredient),
  update: (id: number, ingredient: Partial<Ingredient>) =>
    api.put<Ingredient>(`/ingredients/${id}`, ingredient),
  delete: (id: number) => api.delete(`/ingredients/${id}`),
};

export interface UseItUpExpiringItem {
  id: number;
  quantity: number;
  unit: string;
  expiration_date: string;
  ingredient_name: string;
  category: string;
  days_until_expiry: number;
}

export interface UseItUpRecipe {
  id: number;
  name: string;
  image_url?: string;
  category?: string;
  servings?: number;
  calories?: number;
  prep_time?: number;
  cook_time?: number;
  difficulty?: string;
  dietary_tags?: string[];
  is_favorite?: boolean;
  expiring_ingredient_count: number;
  expiring_ingredients: { name: string; expiration_date: string; days_until_expiry: number }[];
}

export interface UseItUpResult {
  expiringItems: UseItUpExpiringItem[];
  recipes: UseItUpRecipe[];
}

export interface ParsedReceiptItem {
  ingredient_id: number;
  name: string;
  quantity: number;
  unit: string;
  category: string;
  expiration_date: string | null;
  /** Line price read off the receipt, when it could be. */
  price?: number | null;
  /** Package size printed on the line ("12 oz"), when there is one. */
  package_size?: string | null;
}

export interface ParsedReceipt {
  items: ParsedReceiptItem[];
  total: number | null;
  store: string | null;
  purchased_on: string | null;
}

export interface BarcodeProduct {
  barcode: string;
  name: string;
  category: string;
  imageUrl: string | null;
}

export interface ThawReminder {
  meal_id: number;
  recipe_id: number;
  recipe_name: string;
  meal_date: string;
  meal_type: string | null;
  thaw_date: string;
  pantry_id: number;
  ingredient_name: string;
  quantity_to_thaw: number | null;
  unit: string | null;
  quantity_on_hand: number | null;
  unit_on_hand: string | null;
  enough_in_freezer: boolean | null;
  thaw_lead_days: number;
}

export interface NewLeftoverInput {
  recipe_id?: number | null;
  name: string;
  servings_remaining: number;
  storage_location?: LeftoverLocation;
  expiration_date?: string | null;
  notes?: string;
}

export interface LeftoverUpdate {
  servings_remaining?: number;
  storage_location?: LeftoverLocation;
  expiration_date?: string | null;
  notes?: string;
}

/** What the server returns when an update leaves no servings and it removes the leftover. */
export interface DeletedLeftover {
  deleted: true;
  id: number;
}

export interface ReconcileReceiptItem {
  ingredient_id?: number;
  name: string;
  quantity?: number;
  unit?: string;
  category?: string;
  storage_location?: StorageLocation;
  expiration_date?: string | null;
  price?: number | null;
  package_size?: string | null;
  /** Put this line in the pantry (false: only record its price). */
  stock_pantry?: boolean;
}

export interface ReconcileReceiptInput {
  store_name?: string | null;
  purchased_on?: string | null;
  /** Counted against the grocery budget when set. */
  total?: number | null;
  /** Check off matching items on this week's grocery list. */
  week_start_date?: string | null;
  items: ReconcileReceiptItem[];
}

export interface ReconcileReceiptResult {
  receipt_id: number | null;
  stocked_count: number;
  priced_count: number;
  checked_off_count: number;
}

// Pantry
export const pantryApi = {
  getAll: () => api.get<PantryItem[]>('/pantry'),
  getStaples: () => api.get<PantryItem[]>('/pantry/staples'),
  /** Adds stock. Same-ingredient stock merges into an existing lot unless create_new_lot is set. */
  add: (item: Partial<PantryItem> & { create_new_lot?: boolean }) => api.post<PantryItem>('/pantry', item),
  update: (id: number, item: Partial<PantryItem>) => api.put<PantryItem>(`/pantry/${id}`, item),
  remove: (id: number) => api.delete(`/pantry/${id}`),
  /** Move a frozen item to the fridge (clears the frozen flag, sets a fridge expiry). */
  thaw: (id: number) => api.post<PantryItem>(`/pantry/${id}/thaw`),
  getThawReminders: (startDate: string, endDate: string) =>
    api.get<ThawReminder[]>('/pantry/thaw-reminders', { params: { start_date: startDate, end_date: endDate } }),
  addServings: (data: { scheduled_meal_id: number; servings_made: number; date_made: string }) =>
    api.post('/pantry/add-servings', data),
  consumeServings: (data: { meal_portion_id: number; servings_consumed: number }) =>
    api.post('/pantry/consume-servings', data),
  parseReceipt: (data: { image: string; mediaType: string }) =>
    api.post<ParsedReceipt>('/pantry/parse-receipt', data),
  /** One request for a scanned receipt: stock the pantry, log prices and the total, check off the list. */
  reconcileReceipt: (data: ReconcileReceiptInput) =>
    api.post<ReconcileReceiptResult>('/pantry/reconcile-receipt', data),
  useItUp: (days = 5) =>
    api.get<UseItUpResult>('/pantry/use-it-up', { params: { days } }),
  suggestedExpiry: (name: string, category?: string) =>
    api.get<{ expiration_date: string | null }>('/pantry/suggested-expiry', {
      params: { name, category },
    }),
  lookupBarcode: (code: string) => api.get<BarcodeProduct>(`/pantry/barcode/${code}`),
  getLeftovers: () => api.get<LeftoverItem[]>('/pantry/leftovers'),
  addLeftover: (data: NewLeftoverInput) => api.post<LeftoverItem>('/pantry/leftovers', data),
  updateLeftover: (id: number, data: LeftoverUpdate) =>
    api.patch<LeftoverItem | DeletedLeftover>(`/pantry/leftovers/${id}`, data),
  deleteLeftover: (id: number) => api.delete(`/pantry/leftovers/${id}`),
  /** Record an item (or part of it) as thrown away. Without a quantity, the whole item. */
  toss: (id: number, quantity?: number) =>
    api.post<{ removed: boolean; tossed: number | null; unit: string | null; remaining: number }>(
      `/pantry/${id}/toss`, quantity === undefined ? {} : { quantity }
    ),
  /** The food log: what was stocked, used and tossed in the last `days` days. */
  events: (days = 30, kind?: KitchenEvent['kind']) =>
    api.get<KitchenEvent[]>('/pantry/events', { params: kind ? { days, kind } : { days } }),
};

// Scheduled Meals
export const mealsApi = {
  getAll: (params?: { start_date?: string; end_date?: string }) =>
    api.get<ScheduledMeal[]>('/meals', { params }),
  getOne: (id: number) => api.get<ScheduledMeal>(`/meals/${id}`),
  create: (meal: Partial<ScheduledMeal>) => api.post<ScheduledMeal>('/meals', meal),
  update: (id: number, meal: Partial<ScheduledMeal>) =>
    api.put<ScheduledMeal>(`/meals/${id}`, meal),
  delete: (id: number) => api.delete(`/meals/${id}`),
  /** Remove every planned meal between two dates (inclusive). Max 62 days. */
  clearRange: (startDate: string, endDate: string) =>
    api.delete<{ deleted: number }>('/meals', { params: { start_date: startDate, end_date: endDate } }),
  getPortions: (scheduledMealId: number) =>
    api.get<MealPortion[]>(`/meals/portions/${scheduledMealId}`),
};

// Calendar
export const calendarApi = {
  getEvents: (params?: { start_date?: string; end_date?: string }) =>
    api.get<CalendarEvent[]>('/calendar', { params }),
  getCombined: (params?: { start_date?: string; end_date?: string }) =>
    api.get<CombinedCalendarItem[]>('/calendar/combined', { params }),
  createEvent: (event: Partial<CalendarEvent>) => api.post<CalendarEvent>('/calendar', event),
  updateEvent: (id: number, event: Partial<CalendarEvent>) =>
    api.put<CalendarEvent>(`/calendar/${id}`, event),
  deleteEvent: (id: number) => api.delete(`/calendar/${id}`),
};

// Grocery List
export const groceryApi = {
  getList: (weekStartDate: string) =>
    api.get<GroceryItem[]>('/grocery', { params: { week_start_date: weekStartDate } }),
  generate: (data: { week_start_date: string; week_end_date: string }) =>
    api.post<GroceryItem[]>('/grocery/generate', data),
  addManual: (data: { ingredient_name: string; quantity?: number; unit?: string; week_start_date: string }) =>
    api.post<GroceryItem>('/grocery', data),
  addFromRecipe: (data: { recipe_id: number; week_start_date: string; servings?: number; ingredient_names?: string[] }) =>
    api.post<GroceryItem[]>('/grocery/from-recipe', data),
  markPurchased: (id: number, isPurchased: boolean) =>
    api.patch<GroceryItem>(`/grocery/${id}/purchase`, { is_purchased: isPurchased }),
  update: (id: number, item: Partial<GroceryItem>) => api.put<GroceryItem>(`/grocery/${id}`, item),
  delete: (id: number) => api.delete(`/grocery/${id}`),
  clearList: (weekStartDate: string) =>
    api.delete('/grocery/clear', { params: { week_start_date: weekStartDate } }),
  addPurchasedToPantry: (weekStartDate: string) =>
    api.post('/grocery/add-to-pantry', { week_start_date: weekStartDate }),
  getPrices: (storeName?: string) =>
    api.get<GroceryPrice[]>('/grocery/prices', { params: storeName ? { store_name: storeName } : {} }),
  addPrice: (price: Partial<GroceryPrice>) => api.post<GroceryPrice>('/grocery/prices', price),
};

export interface MonthlyBudget {
  month: string;
  budget_amount: number;
  calorie_budget?: number | null;
  protein_goal?: number | null;
  carbs_goal?: number | null;
  fat_goal?: number | null;
  estimated_cost: number;
  actual_cost: number;
}

// Budget
export interface BudgetHistoryMonth {
  month: string;
  estimated_cost: number;
  actual_cost: number;
  budget_amount: number;
}

export const budgetApi = {
  updateActual: (weekStartDate: string, actualCost: number) =>
    api.patch(`/budget/${weekStartDate}/actual`, { actual_cost: actualCost }),
  getHistory: (months = 6) =>
    api.get<BudgetHistoryMonth[]>('/budget/history', { params: { months } }),
  getMonthly: (month: string) => api.get<MonthlyBudget>('/budget/monthly', { params: { month } }),
  createOrUpdateMonthly: (data: {
    month: string;
    budget_amount: number;
    calorie_budget?: number;
    protein_goal?: number;
    carbs_goal?: number;
    fat_goal?: number;
  }) => api.post<MonthlyBudget>('/budget/monthly', data),
};

// Recommendations
export interface RecipeRecommendation {
  id: number;
  name: string;
  description: string;
  image: string;
  sourceUrl: string;
  rating: number;
  prepTime: number;
  servings: number;
  matchPercentage: number;
  missingIngredients: string[];
  availableIngredients: string[];
  calories?: number;
  // 'saved' = one of the household's own recipes ranked against the pantry;
  // undefined/'spoonacular' = a Spoonacular API result.
  source?: 'spoonacular' | 'saved';
}

export interface BulkImportResult {
  imported: number;
  skipped: number;
  failed: number;
  results: Array<{
    url: string;
    status: 'imported' | 'skipped' | 'failed';
    recipeId?: number;
    error?: string;
  }>;
}

export type ArchiveFormat = 'auto' | 'paprika' | 'mealie' | 'tandoor';

export interface ArchiveImportRecipeResult {
  id?: number;
  name: string;
  status: 'imported' | 'skipped' | 'failed';
  error?: string;
}

export interface ArchiveImportResult {
  format: 'paprika' | 'mealie' | 'tandoor';
  imported: number;
  skipped: number;
  failed: number;
  recipes: ArchiveImportRecipeResult[];
}

export interface IngredientCombo {
  id: string;
  ingredients: Array<{ name: string; image?: string }>;
  unlockedRecipes: Array<{
    id: number;
    title: string;
    image: string;
    usedIngredientCount: number;
    missedIngredientCount: number;
  }>;
  recipeCount: number;
  impact: number;
}

export const recommendationsApi = {
  get: (forceRefresh = false) =>
    api.get<RecipeRecommendation[]>('/recommendations', forceRefresh ? { params: { refresh: true } } : undefined),
  getIngredientCombos: (forceRefresh = false) =>
    api.get<IngredientCombo[]>('/recommendations/ingredient-combos', forceRefresh ? { params: { refresh: true } } : undefined),
};

// Cook History
export interface DeductionPreviewItem {
  ingredient_id: number;
  ingredient_name: string;
  required_quantity: number | null;
  required_unit: string | null;
  matched_lot: {
    pantry_id: number;
    ingredient_name: string;
    storage_location: StorageLocation;
    quantity: number | null;
    unit: string | null;
    is_staple: boolean;
    expiration_date: string | null;
  } | null;
  /** Amount to take off the lot, in deduct_unit. Null when the units can't be converted. */
  suggested_deduct: number | null;
  deduct_unit: string | null;
  selected_by_default: boolean;
  convertible: boolean;
}

export interface DeductionPreview {
  recipe_id: number;
  recipe_name: string;
  recipe_servings: number;
  servings_cooked: number;
  items: DeductionPreviewItem[];
}

export interface CookDeductionInput {
  pantry_id: number;
  deduct_quantity?: number | null;
  /** Used the whole lot: remove it rather than subtracting. */
  remove_lot?: boolean;
}

export interface CookLeftoverInput {
  servings: number;
  storage_location?: LeftoverLocation;
  expiration_date?: string | null;
  notes?: string;
}

export interface CookLogInput {
  recipe_id?: number;
  recipe_name: string;
  servings_cooked?: number;
  /** Pantry lots to take down, applied with the log in one request. */
  deductions?: CookDeductionInput[];
  /** Save what's left over as a leftover. */
  leftover?: CookLeftoverInput;
}

export const cookHistoryApi = {
  getAll: (limit?: number) =>
    api.get<CookHistoryEntry[]>('/cook-history', limit ? { params: { limit } } : undefined),
  /** What cooking this recipe would take out of the pantry, without changing anything. */
  previewDeduction: (recipeId: number, servingsCooked?: number) =>
    api.post<DeductionPreview>('/cook-history/preview-deduction', { recipe_id: recipeId, servings_cooked: servingsCooked }),
  log: (entry: CookLogInput) => api.post<CookHistoryEntry>('/cook-history', entry),
  /** restore puts back what the cook took out of the pantry, and its leftovers (the Undo right after logging). */
  delete: (id: number, restore = false) =>
    api.delete<{ restored: number }>(`/cook-history/${id}`, restore ? { params: { restore: true } } : undefined),
};

export default api;

// Receipt totals (one per shopping trip), counted against the grocery budget
export interface GroceryReceipt {
  id: number;
  total: number;
  store_name: string | null;
  purchased_on: string;
}

export const receiptsApi = {
  list: (params: { from?: string; to?: string } = {}) => api.get<GroceryReceipt[]>('/budget/receipts', { params }),
  add: (data: { total: number; store_name?: string | null; purchased_on?: string | null }) =>
    api.post<GroceryReceipt>('/budget/receipts', data),
  remove: (id: number) => api.delete(`/budget/receipts/${id}`),
};

// Auto meal planner
export type MealSlot = 'breakfast' | 'lunch' | 'dinner';

export interface PlannerGoals {
  start_date: string;
  period_days: 7 | 14 | 30;
  daily_calories: number | null;
  protein_goal: number | null;
  fiber_goal: number | null;
  carbs_limit: number | null;
  fat_limit: number | null;
  meal_slots: MealSlot[];
  servings: number;
  budget_amount: number | null;
}

export interface PlanMeal {
  date: string;
  slot: MealSlot;
  recipe_id: number;
  servings: number;
  pinned?: boolean;
  existing_id?: number;
  /** Up to 2 short, display-only explanations, e.g. "Uses expiring spinach", "Shares cilantro", "On sale". */
  reasons?: string[];
}

export interface PlanRecipeCard {
  id: number;
  name: string;
  category: string | null;
  image_url: string | null;
  calories: number | null;
  protein: number | null;
  fiber: number | null;
  total_time: number | null;
  is_favorite: boolean;
  pantry_share: number;
  estimated_cost: number | null;
  priced_ingredients: number;
  unpriced_ingredients: number;
}

export interface PlanDay {
  date: string;
  calories: number;
  protein: number;
  unknown: number;
  target: number | null;
}

export interface PlanSummary {
  days: PlanDay[];
  avg_calories: number;
  avg_protein: number;
  avg_fiber: number;
  calorie_target: number | null;
  days_on_target: number;
  planned_days: number;
  items_to_buy: number;
  distinct_recipes: number;
  /** What known store prices add up to. */
  estimated_grocery_cost: number;
  priced_ingredients: number;
  unpriced_ingredients: number;
  /** A guess for the unpriced ingredients, at the median known product price. */
  estimated_unpriced_cost?: number;
  /** Pantry items close to expiry that the plan uses up. */
  expiring_items_used?: string[];
  /** Fresh ingredients bought once and shared across several meals. */
  shared_perishables?: string[];
  /** Dollar value of what the plan draws from the pantry instead of buying. */
  pantry_savings_estimate?: number;
  /** Where ingredient prices came from. */
  price_source?: 'store' | 'receipt' | 'mixed' | 'none';
  used_goals: { calories: number | null; protein: number | null; fiber: number | null; carbs: number | null; fat: number | null };
}

export interface BudgetStatus {
  amount: number;
  period_days: number;
  start_date: string;
  end_date: string;
  spent: number;
  remaining: number;
}

export interface PlannerStatus {
  saved: boolean;
  preferences: PlannerGoals;
  recipe_count: number;
  budget: BudgetStatus | null;
}

export interface PlanResponse {
  meals: PlanMeal[];
  recipes: Record<number, PlanRecipeCard>;
  summary: PlanSummary;
  warnings?: string[];
  /** The cookbook is too thin or pricey for these goals and the household doesn't have the budget staples yet. */
  suggest_staples?: boolean;
}

export const plannerApi = {
  status: () => api.get<PlannerStatus>('/planner/status'),
  saveBudget: (data: {
    budget_amount?: number | null;
    daily_calories?: number | null;
    protein_goal?: number | null;
    carbs_limit?: number | null;
    fat_limit?: number | null;
    period_days?: number;
  }) => api.post<{ preferences: PlannerGoals; budget: BudgetStatus | null }>('/planner/budget', data),
  generate: (data: { goals: PlannerGoals; pinned?: PlanMeal[]; keep_existing?: boolean; seed?: number }) =>
    api.post<PlanResponse>('/planner/generate', data),
  evaluate: (data: { goals: PlannerGoals; meals: PlanMeal[] }) => api.post<PlanResponse>('/planner/evaluate', data),
  alternatives: (data: { goals: PlannerGoals; meals: PlanMeal[]; date: string; slot: MealSlot }) =>
    api.post<{ recipe_ids: number[]; recipes: Record<number, PlanRecipeCard> }>('/planner/alternatives', data),
  commit: (data: { goals: PlannerGoals; meals: PlanMeal[]; add_to_grocery: boolean }) =>
    api.post<{ created: number; grocery_added: number; week_start_date: string }>('/planner/commit', data),
};

// Store shelf prices (Kroger family: Kroger, Smith's, Ralphs, Fred Meyer...)
export interface StoreChoice {
  locationId: string;
  name: string;
}

export interface RecipePriceEstimate {
  meal_id: number;
  recipe_id: number;
  recipe_servings: number;
  estimated_cost: number | null;
  priced_ingredients: number;
  unpriced_ingredients: number;
}

export interface RecipePriceEstimates {
  configured: boolean;
  store: StoreChoice | null;
  items: RecipePriceEstimate[];
}

export interface StoreSearchResult extends StoreChoice {
  chain: string;
  address: string;
}

export interface PriceEstimateItem {
  id: number;
  name: string;
  product: string | null;
  size: string | null;
  price: number | null;
  /** Set when price is a sale price. */
  regular_price: number | null;
  /** Where the store shelves it ("Aisle 7", "Produce"). */
  aisle?: string | null;
  /** 'receipt' when the price comes from the household's own receipts rather than the store. */
  source?: 'store' | 'receipt' | null;
  /** The store a receipt price was paid at. */
  store_name?: string | null;
}

export interface PriceHistoryEntry {
  ingredient_key: string;
  ingredient_name: string;
  latest_price: number;
  latest_store: string;
  latest_on: string;
  best_price: number;
  best_store: string;
  observations: Array<{
    store_name: string;
    price: number;
    unit: string | null;
    package_size: string | null;
    observed_on: string;
  }>;
}

export interface AisleOrder {
  store_name: string;
  aisle_order: string[];
}

export interface PriceEstimate {
  store: StoreChoice | null;
  total: number;
  items: PriceEstimateItem[];
}

export const storesApi = {
  status: () => api.get<{ configured: boolean; store: StoreChoice | null }>('/stores/status'),
  search: (zip: string) => api.get<StoreSearchResult[]>('/stores/search', { params: { zip } }),
  choose: (store: StoreChoice) => api.put<{ store: StoreChoice }>('/stores/mine', store),
  clear: () => api.delete<{ store: null }>('/stores/mine'),
  estimate: (weekStartDate: string) =>
    api.get<PriceEstimate>('/stores/estimate', { params: { week_start_date: weekStartDate } }),
  recipeEstimates: (weekStartDate: string) =>
    api.get<RecipePriceEstimates>('/stores/recipe-estimates', { params: { week_start_date: weekStartDate } }),
  /** Prices recorded from the household's receipts, optionally filtered by name. */
  priceHistory: (q?: string) =>
    api.get<PriceHistoryEntry[]>('/stores/price-history', q ? { params: { q } } : undefined),
  getAisleOrder: (storeName: string) =>
    api.get<AisleOrder>('/stores/aisle-order', { params: { store: storeName } }),
  saveAisleOrder: (storeName: string, aisleOrder: string[]) =>
    api.put<AisleOrder>('/stores/aisle-order', { store_name: storeName, aisle_order: aisleOrder }),
};

// Live household sync. EventSource can't send an Authorization header, so the
// stream is opened with a short-lived one-time ticket fetched here first.
export type SyncTopic = 'grocery' | 'pantry' | 'meals' | 'leftovers';

export const eventsApi = {
  ticket: () => api.post<{ ticket: string }>('/events/ticket'),
};

// Web push: expiring-food reminders and household alerts.
export interface PushConfig {
  configured: boolean;
  publicKey: string | null;
  subscribed: boolean;
  notifyHour: number;
  timezone: string;
}

export const pushApi = {
  config: () => api.get<PushConfig>('/push/config'),
  subscribe: (data: {
    subscription: { endpoint: string; keys: { p256dh: string; auth: string } };
    notifyHour?: number;
    timezone?: string;
  }) => api.post<{ subscribed: boolean; notifyHour: number; timezone: string }>('/push/subscribe', data),
  updatePreferences: (data: { notifyHour?: number; timezone?: string; enabled?: boolean }) =>
    api.patch<{ notifyHour: number; timezone: string; enabled: boolean }>('/push/preferences', data),
  unsubscribe: (endpoint?: string) =>
    api.delete<{ subscribed: boolean }>('/push/subscribe', endpoint ? { data: { endpoint } } : undefined),
  sendTest: () => api.post<{ sent: number }>('/push/test'),
};

// Simmer Cloud billing & AI quotas (active only when deployment_mode === 'cloud').
export interface BillingSubscription {
  plan: 'trial' | 'cloud' | 'free' | 'past_due' | 'canceled';
  status: string;
  active: boolean;
  trial_ends_at: string | null;
  days_left_in_trial: number | null;
  current_period_end: string | null;
  cancel_at_period_end: boolean;
}

export interface AiQuotaStat {
  used: number;
  limit: number;
}

export interface BillingStatus {
  deployment_mode: 'self_hosted' | 'cloud';
  billing_configured: boolean;
  price_label: string;
  subscription: BillingSubscription;
  ai_limits: {
    video: AiQuotaStat;
    photo: AiQuotaStat;
    receipt: AiQuotaStat;
  };
}

export const billingApi = {
  status: () => api.get<BillingStatus>('/billing/status'),
  createCheckout: () => api.post<{ url: string }>('/billing/checkout'),
  createPortal: () => api.post<{ url: string }>('/billing/portal'),
};
