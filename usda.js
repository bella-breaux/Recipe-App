// Calorie lookup using USDA FoodData Central (https://fdc.nal.usda.gov).
// Each ingredient is searched in the USDA database, its amount is converted to grams
// using USDA's own portion weights (1 cup, 1 tbsp, 1 large...), and kcal per 100 g is applied.
"use strict";

const FDC_URL = "https://api.nal.usda.gov/fdc/v1/foods/search";
const cache = new Map();   // search query -> best USDA food (kept while the app runs)

const ML_PER = { cup: 236.6, tbsp: 14.79, tsp: 4.93, fl_oz: 29.57, ml: 1, l: 1000 };
const G_PER = { g: 1, kg: 1000, oz: 28.35, lb: 453.6 };

// Words that describe prep, not the food itself — dropped before searching.
const FILLER = /\b(chopped|diced|minced|sliced|grated|shredded|crushed|softened|melted|cold|warm|hot|room temperature|fresh|freshly|finely|roughly|thinly|sifted|packed|lightly|firmly|divided|to taste|optional|for serving|for garnish|plus more|about|heaping|level|cubed|peeled|seeded|toasted|ground|beaten|whisked|at|of|and|or)\b/g;
const SIZE = /\b(large|medium|small|extra[- ]large|jumbo)\b/;

function cleanQuery(name) {
  let q = String(name || "").toLowerCase()
    .replace(/\([^)]*\)/g, " ")
    .split(/[,;]/)[0]
    .replace(SIZE, " ")
    .replace(/\b(cups?|tbsps?|tablespoons?|tsps?|teaspoons?|oz|ounces?|lbs?|pounds?|grams?|g|kg|ml|liters?|litres?|cloves?|pinch(es)?|cans?|sticks?)\b/g, " ")
    .replace(FILLER, " ")
    .replace(/[^a-z\s-]/g, " ")
    .replace(/\s+/g, " ").trim();
  return q;
}

function energyPer100g(food) {
  const list = Array.isArray(food.foodNutrients) ? food.foodNutrients : [];
  const pick = (test) => list.find(n => test(n) && Number.isFinite(Number(n.value)));
  const hit =
    pick(n => n.nutrientId === 1008 || String(n.nutrientNumber) === "208") ||
    pick(n => n.nutrientId === 2047 || n.nutrientId === 2048) ||
    pick(n => /energy/i.test(n.nutrientName || "") && /kcal/i.test(n.unitName || ""));
  return hit ? Number(hit.value) : null;
}

function leadingAmount(text) {
  const m = String(text || "").trim().match(/^(\d+)\s+(\d+)\/(\d+)|^(\d+)\/(\d+)|^(\d*\.?\d+)/);
  if (!m) return 1;
  if (m[1]) return +m[1] + (+m[2] / +m[3]);
  if (m[4]) return +m[4] / +m[5];
  return +m[6] || 1;
}

// Grams per one unit of a household measure, from the food's USDA portions.
function gramsPerMeasure(food, unit, sizeWord) {
  const measures = (Array.isArray(food.foodMeasures) ? food.foodMeasures : [])
    .filter(m => Number(m.gramWeight) > 0)
    .map(m => ({ text: String(m.disseminationText || m.measureUnitName || "").toLowerCase(), g: Number(m.gramWeight) }));
  const per = (re) => {
    const m = measures.find(x => re.test(x.text));
    return m ? m.g / leadingAmount(m.text) : null;
  };
  if (unit === "count") {
    if (sizeWord) { const s = per(new RegExp("\\b" + sizeWord + "\\b")); if (s) return s; }
    return per(/\bmedium\b/) || per(/\blarge\b/) || per(/\b(whole|each|piece|item|clove|slice|egg)\b/) ||
      (() => { const m = measures.find(x => !/(cup|tbsp|tablespoon|tsp|teaspoon|oz|ounce|lb|pound|ml|liter|gram|\bg\b|quart|pint)/.test(x.text)); return m ? m.g / leadingAmount(m.text) : null; })();
  }
  // volume: find a cup / tbsp / tsp portion and scale between them
  const cup = per(/\bcups?\b/), tbsp = per(/\b(tbsp|tablespoons?)\b/), tsp = per(/\b(tsp|teaspoons?)\b/);
  const gPerMl = cup ? cup / ML_PER.cup : tbsp ? tbsp / ML_PER.tbsp : tsp ? tsp / ML_PER.tsp : null;
  if (gPerMl == null) return null;
  return gPerMl * ML_PER[unit];
}

function scoreFood(food, query, unit) {
  const desc = String(food.description || "").toLowerCase();
  const words = query.split(" ").filter(w => w.length > 2);
  let s = 0;
  if (words[0] && desc.startsWith(words[0])) s += 3;
  words.forEach(w => { if (desc.includes(w)) s += 1; });
  if (/\b(baby food|infant|formula|restaurant|fast food|frozen meal|dinner)\b/.test(desc)) s -= 4;
  if (/\braw\b/.test(desc)) s += 0.5;
  if (energyPer100g(food) == null) s -= 10;
  if (unit !== "g" && unit !== "count" && !G_PER[unit] && (food.foodMeasures || []).length) s += 1;
  s -= desc.length / 120;   // prefer plain, short descriptions ("Butter, salted")
  return s;
}

async function searchFood(query, apiKey) {
  if (cache.has(query)) return cache.get(query);
  const url = FDC_URL + "?api_key=" + encodeURIComponent(apiKey) +
    "&query=" + encodeURIComponent(query) +
    "&dataType=" + encodeURIComponent("Survey (FNDDS),SR Legacy,Foundation") + "&pageSize=8";
  const resp = await fetch(url, { signal: AbortSignal.timeout(12000) });
  if (resp.status === 429) { const e = new Error("USDA rate limit reached"); e.code = "usda_rate_limit"; throw e; }
  if (resp.status === 401 || resp.status === 403) { const e = new Error("USDA API key was rejected"); e.code = "usda_bad_key"; throw e; }
  if (!resp.ok) throw new Error("USDA search failed (" + resp.status + ")");
  const data = await resp.json();
  const foods = Array.isArray(data.foods) ? data.foods : [];
  cache.set(query, foods);
  return foods;
}

// ingredients: [{quantity, unit, name}] ; returns {totalKcal, matched:[...], skipped:[names], coverage}
async function estimateWithUsda(ingredients, apiKey) {
  const withAmount = ingredients.filter(i => typeof i.quantity === "number" && i.quantity > 0 && i.name);
  const skipped = [];
  const matched = [];
  // run a few searches at a time
  const queue = withAmount.slice();
  async function worker() {
    while (queue.length) {
      const ing = queue.shift();
      const unit = ing.unit || "count";
      if (unit === "pinch") { matched.push({ name: ing.name, kcal: 0 }); continue; }
      const query = cleanQuery(ing.name);
      if (!query) { skipped.push(ing.name); continue; }
      const foods = await searchFood(query, apiKey);
      const sizeWord = (String(ing.name).toLowerCase().match(SIZE) || [])[0];
      const ranked = foods.slice().sort((a, b) => scoreFood(b, query, unit) - scoreFood(a, query, unit));
      let done = false;
      for (const food of ranked.slice(0, 4)) {
        const kcal100 = energyPer100g(food);
        if (kcal100 == null) continue;
        let grams = null;
        if (G_PER[unit]) grams = ing.quantity * G_PER[unit];
        else {
          const g1 = gramsPerMeasure(food, unit, sizeWord ? sizeWord.replace(/[- ]/g, "") : null);
          if (g1) grams = ing.quantity * g1;
        }
        if (grams == null) continue;
        matched.push({ name: ing.name, food: food.description, grams: Math.round(grams), kcal: Math.round(grams * kcal100 / 100) });
        done = true; break;
      }
      if (!done) skipped.push(ing.name);
    }
  }
  await Promise.all([worker(), worker(), worker(), worker()]);
  const totalKcal = matched.reduce((a, m) => a + m.kcal, 0);
  const coverage = withAmount.length ? matched.length / withAmount.length : 0;
  return { totalKcal, matched, skipped, coverage, counted: withAmount.length };
}

module.exports = { estimateWithUsda, cleanQuery, gramsPerMeasure, energyPer100g };
