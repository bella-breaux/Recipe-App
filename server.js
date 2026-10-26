require("dotenv").config();
const express = require("express");
const multer = require("multer");
const path = require("path");
const dns = require("dns").promises;
const net = require("net");
const fs = require("fs");
const os = require("os");
const video = require("./video-import");
const usda = require("./usda");

const PORT = process.env.PORT || 3000;
const OLLAMA_URL = (process.env.OLLAMA_URL || "http://localhost:11434").replace(/\/$/, "");
const OLLAMA_MODEL = process.env.OLLAMA_MODEL || "qwen3:8b";
const OLLAMA_VISION_MODEL = process.env.OLLAMA_VISION_MODEL || "";
// USDA FoodData Central key for calorie lookups. Free key: https://fdc.nal.usda.gov/api-key-signup
// DEMO_KEY works for testing but only allows ~30 lookups an hour.
const USDA_API_KEY = (process.env.USDA_API_KEY || "").trim();

// ---------- Supabase connection details (recipes and photos live in Supabase) ----------
const SUPABASE_URL = (process.env.SUPABASE_URL || "").trim().replace(/\/$/, "");
const SUPABASE_PUBLISHABLE_KEY = (process.env.SUPABASE_PUBLISHABLE_KEY || "").trim();

const app = express();
app.use(express.json({ limit: "4mb" }));
app.use(express.static(path.join(__dirname, "public")));

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 20 * 1024 * 1024 } });

// The Supabase browser library, served from node_modules so no CDN is needed.
app.get("/vendor/supabase.js", (req, res) => {
  res.sendFile(path.join(__dirname, "node_modules", "@supabase", "supabase-js", "dist", "umd", "supabase.js"));
});

// Settings for the browser. The publishable key is designed to be public: what each
// person can see is enforced by row-level security inside the database.
app.get("/api/config", (req, res) => {
  res.json({
    supabaseUrl: SUPABASE_URL,
    supabaseKey: SUPABASE_PUBLISHABLE_KEY,
    configured: !!(SUPABASE_URL && SUPABASE_PUBLISHABLE_KEY)
  });
});

// Photos found on imported pages: the browser can't fetch them itself (cross-site rules), so the server does.
app.post("/api/fetch-image", async (req, res) => {
  try {
    const url = String((req.body && req.body.url) || "").trim();
    if (!url) return res.status(400).json({ error: "No image link provided." });
    const { buffer, mimetype } = await downloadImage(url);
    res.set("Content-Type", mimetype).send(buffer);
  } catch (e) { res.status(400).json({ error: e.message || "Couldn't download that image." }); }
});

// ---------- AI parsing (done by your local Ollama model) ----------
const RECIPE_JSON_SHAPE = `{"title": string, "servings": string, "totalTime": string, "category": one of ["Breakfast","Lunch","Dinner","Dessert","Baking","Snack","Drink","Appetizer","Other"], "ingredients": [{"quantity": number or null, "unit": one of ["cup","tbsp","tsp","fl_oz","oz","lb","g","kg","ml","l","pinch","count", null], "name": string, "raw": string, "estimated": boolean} or {"section": string}], "instructions": [string or {"section": string}, ...], "notes": string, "genres": [0 to 3 strings from the genre list]}`;

// Genre tags (cuisine / style). The AI picks from this list; you can add your own in the app.
const GENRES = ["Asian","Chinese","Japanese","Korean","Thai","Vietnamese","Indian","Italian","Mexican","American","French","Mediterranean","Middle Eastern","Southern","Vegetarian","Vegan","Healthy","Comfort Food"];
function sanitizeGenres(list) {
  const out = [];
  for (const g of [].concat(list || [])) {
    const hit = GENRES.find(x => x.toLowerCase() === String(g || "").trim().toLowerCase());
    if (hit && !out.includes(hit)) out.push(hit);
  }
  return out.slice(0, 3);
}
// Recipes made of parts (a bread with a crumble topping, a cake with a glaze) keep each part under its own heading.
const SECTION_RULE = `- If the recipe has separate parts (for example a crumble or streusel topping, a glaze, a filling, a sauce), put a heading entry {"section": "Crumble topping"} in "ingredients" right before that part's ingredients, and a matching {"section": "Crumble topping"} in "instructions" before that part's steps. Name the main part too (for example {"section": "Bread"}) when there are other parts. Keep each ingredient under the part it belongs to, even if the same ingredient (like flour or sugar) appears in more than one part. If the recipe has only one part, use no headings.`;
const GENRE_RULE = `- "genres": up to 3 that fit, chosen ONLY from: ${GENRES.join(", ")}. Use [] if none fit.
- "estimated" is true only for an amount you guessed rather than read; otherwise false.
${SECTION_RULE}`;

function textParsePrompt(text) {
  return `Read the following recipe text and reorganize it into clean, structured JSON. Group all ingredients together with clear quantities, and number the steps clearly and concisely (rewrite rambling steps in your own words, keep them short and actionable).

Reply with ONLY a JSON object of exactly this shape, no other text:
${RECIPE_JSON_SHAPE}

Rules:
- "quantity" is a plain number (use decimals for fractions, e.g. 0.5 for half). Use null if there truly is no quantity (e.g. "salt to taste").
- "unit" must be one of the listed options or null — pick the closest match, and put anything unusual in "raw" instead.
- "name" is ONLY the ingredient itself plus any prep note (e.g. "unsalted butter, softened"). Never include the amount, the unit, or metric equivalents like "(113 grams)" in "name" — those belong in "quantity" and "unit".
- "raw" is the original ingredient line as written.
- "totalTime" is the TOTAL time (prep + cook) written in plain words like "3 hrs 30 mins" or "45 mins". Never output ISO codes like "PT3H30M". If no time is given, use "".
${GENRE_RULE}
- Keep "notes" empty ("") if there are none.

Recipe text:
"""
${text.slice(0, 6000)}
"""`;
}
function imagePrompt() {
  return `Look at this image of a recipe. Two cases:

1. If it shows WRITTEN TEXT (a recipe card, a cookbook page, a handwritten note, a screenshot), transcribe and organize it into JSON of exactly this shape, no other text:
${RECIPE_JSON_SHAPE}

2. If it does NOT contain a written recipe — it's just a photo of a finished dish with no legible recipe text — reply with ONLY this JSON shape instead:
{"noRecipeFound": true, "dishGuess": string (your best guess at the dish name), "suggestedSearch": string (a short search phrase to find this recipe online)}

Reply with ONLY the JSON object, nothing else.`;
}
function dishRecipePrompt(dishName) {
  return `Write a solid, classic home-cook recipe for "${dishName}" from your own general knowledge (this is not from any specific source — a reasonable standard version). Reply with ONLY a JSON object of exactly this shape, no other text:
${RECIPE_JSON_SHAPE}
Set "notes" to: "AI-generated starting point — not from a specific source. Adjust to taste."`;
}

function extractJson(text) {
  try { return JSON.parse(text); } catch (e) { /* fall through */ }
  const fenceMatch = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenceMatch) {
    try { return JSON.parse(fenceMatch[1]); } catch (e) { /* fall through */ }
  }
  const start = text.search(/[{[]/);
  const endCurly = text.lastIndexOf("}");
  const endSquare = text.lastIndexOf("]");
  const end = Math.max(endCurly, endSquare);
  if (start !== -1 && end !== -1 && end > start) {
    try { return JSON.parse(text.slice(start, end + 1)); } catch (e) { /* fall through */ }
  }
  throw new Error("No parseable JSON in the model's reply.");
}

async function callOllama({ prompt, imageBuffer, imageBuffers }) {
  const images = imageBuffers || (imageBuffer ? [imageBuffer] : null);
  const model = images ? (OLLAMA_VISION_MODEL || OLLAMA_MODEL) : OLLAMA_MODEL;
  if (images && !OLLAMA_VISION_MODEL) {
    const err = new Error(
      `"${OLLAMA_MODEL}" likely can't read images. Set OLLAMA_VISION_MODEL in your .env to a vision-capable ` +
      `Ollama model (e.g. "qwen2.5vl:7b" or "llava:7b") and run "ollama pull <that model>" first.`
    );
    err.code = "no_vision_model";
    throw err;
  }

  const body = {
    model,
    prompt,
    stream: false,
    format: "json",
    options: { temperature: 0.2 }
  };
  if (!images) body.think = false;   // Qwen3 etc. "think" out loud first by default — slow and not needed here
  if (images) {
    body.images = images.map(b => b.toString("base64"));
    if (images.length > 1) body.options.num_ctx = 12288;   // room for several frames
  }

  let resp;
  try {
    resp = await fetch(OLLAMA_URL + "/api/generate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body)
    });
    if (resp.status === 400 && "think" in body) {   // model or Ollama version doesn't support the think switch
      delete body.think;
      resp = await fetch(OLLAMA_URL + "/api/generate", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body)
      });
    }
  } catch (e) {
    const err = new Error(
      `Couldn't reach Ollama at ${OLLAMA_URL}. Make sure Ollama is running ("ollama serve") and OLLAMA_URL in .env is correct.`
    );
    err.code = "ollama_unreachable";
    throw err;
  }
  if (!resp.ok) {
    const errBody = await resp.text().catch(() => "");
    const err = new Error(
      `Ollama returned an error (${resp.status}). Is "${model}" pulled? Run: ollama pull ${model}\n${errBody.slice(0, 300)}`
    );
    err.code = "upstream_error";
    throw err;
  }
  const data = await resp.json();
  return extractJson(data.response || "");
}

app.post("/api/ai/parse-text", async (req, res) => {
  try {
    const text = (req.body.text || "").trim();
    if (!text) return res.status(400).json({ error: "No text provided." });
    const data = await callOllama({ prompt: textParsePrompt(text) });
    if (data && typeof data === "object" && !data.noRecipeFound) tidyRecipe(data);
    res.json(data);
  } catch (e) { handleAiError(e, res); }
});

app.post("/api/ai/parse-image", upload.single("image"), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: "No image provided." });
    const data = await callOllama({ prompt: imagePrompt(), imageBuffer: req.file.buffer });
    if (data && typeof data === "object" && !data.noRecipeFound) tidyRecipe(data);
    res.json(data);
  } catch (e) { handleAiError(e, res); }
});

app.post("/api/ai/estimate-calories", async (req, res) => {
  try {
    const title = String(req.body.title || "").slice(0, 200);
    const servingsText = String(req.body.servings || "").slice(0, 50);
    const raw = (Array.isArray(req.body.ingredients) ? req.body.ingredients : []).slice(0, 80);
    // Accept either strings or {quantity, unit, name, raw} objects
    const items = raw.filter(x => !(x && typeof x === "object" && x.section !== undefined)).map(x => (x && typeof x === "object")
      ? { quantity: typeof x.quantity === "number" ? x.quantity : null, unit: x.unit || null,
          name: String(x.name || "").slice(0, 200), raw: String(x.raw || x.name || "").slice(0, 200) }
      : { quantity: null, unit: null, name: String(x || "").slice(0, 200), raw: String(x || "").slice(0, 200) })
      .filter(i => i.name || i.raw);
    if (!items.length) throw httpError("Add some ingredients first.");
    const sm = servingsText.match(/\d+(\.\d+)?/);
    const servings = sm && +sm[0] > 0 ? +sm[0] : 4;

    // 1) USDA FoodData Central — real nutrition data, takes a couple of seconds
    if (USDA_API_KEY) {
      try {
        const r = await usda.estimateWithUsda(items, USDA_API_KEY);
        if (r.counted && r.coverage >= 0.6 && r.totalKcal > 0) {
          const n = Math.round(r.totalKcal / servings);
          if (n > 0 && n <= 5000) {
            return res.json({ caloriesPerServing: n, source: "usda", servingsUsed: servings,
              skipped: r.skipped, breakdown: r.matched });
          }
        }
      } catch (e) {
        console.warn("USDA lookup failed, falling back to AI:", e.message);
      }
    }

    // 2) Fallback: ask the local AI model
    const lines = items.map(i => i.raw || i.name);
    const prompt =
      `Estimate the calories PER SERVING for this recipe. Use typical nutrition values for the ingredients and amounts listed.\n` +
      `Recipe: ${title || "(untitled)"}\nServings: ${servings}\nIngredients:\n- ${lines.join("\n- ")}\n\n` +
      `Reply with JSON only, like {"caloriesPerServing": 350}. The value must be a whole number.`;
    const data = await callOllama({ prompt });
    const n = Math.round(Number(data && data.caloriesPerServing));
    if (!Number.isFinite(n) || n <= 0 || n > 5000) throw httpError("The AI didn't return a usable estimate.");
    res.json({ caloriesPerServing: n, source: "ai", servingsUsed: servings });
  } catch (e) { handleAiError(e, res); }
});

app.post("/api/ai/dish-recipe", async (req, res) => {
  try {
    const dishName = (req.body.dishName || "the dish").trim();
    const data = await callOllama({ prompt: dishRecipePrompt(dishName) });
    if (data && typeof data === "object" && !data.noRecipeFound) tidyRecipe(data);
    res.json(data);
  } catch (e) { handleAiError(e, res); }
});

// ---------- Import from a web link ----------
function isPrivateIp(ip) {
  if (net.isIPv6(ip)) {
    const l = ip.toLowerCase();
    if (l === "::1" || l === "::" || l.startsWith("fc") || l.startsWith("fd") || l.startsWith("fe80")) return true;
    const mapped = l.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    return mapped ? isPrivateIp(mapped[1]) : false;
  }
  const p = ip.split(".").map(Number);
  if (p.length !== 4 || p.some(n => Number.isNaN(n))) return true;
  return p[0] === 10 || p[0] === 127 || p[0] === 0 ||
    (p[0] === 169 && p[1] === 254) ||
    (p[0] === 172 && p[1] >= 16 && p[1] <= 31) ||
    (p[0] === 192 && p[1] === 168) ||
    (p[0] === 100 && p[1] >= 64 && p[1] <= 127);
}

// Only fetch public http(s) addresses, and re-check on every redirect.
async function safeFetch(startUrl, { maxBytes = 3 * 1024 * 1024, accept = "text/html,application/xhtml+xml" } = {}) {
  let current = startUrl;
  for (let hops = 0; hops < 5; hops++) {
    let u;
    try { u = new URL(current); } catch (e) { throw httpError("That doesn't look like a valid link."); }
    if (u.protocol !== "http:" && u.protocol !== "https:") throw httpError("Only http and https links can be imported.");
    const addrs = await dns.lookup(u.hostname, { all: true }).catch(() => { throw httpError("Couldn't find that website."); });
    if (addrs.some(a => isPrivateIp(a.address))) throw httpError("That link points to a private address, so it wasn't fetched.");

    const resp = await fetch(u, {
      redirect: "manual",
      headers: {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36",
        "Accept": accept
      },
      signal: AbortSignal.timeout(15000)
    }).catch(() => { throw httpError("Couldn't reach that website."); });

    if (resp.status >= 300 && resp.status < 400 && resp.headers.get("location")) {
      current = new URL(resp.headers.get("location"), u).toString();
      continue;
    }
    if (!resp.ok) throw httpError(`The website returned an error (${resp.status}). Some sites block automated requests — try pasting the recipe text instead.`);

    const declared = Number(resp.headers.get("content-length") || 0);
    if (declared > maxBytes) throw httpError("That page is too large to import.");
    const buf = Buffer.from(await resp.arrayBuffer());
    if (buf.length > maxBytes) throw httpError("That page is too large to import.");
    return { buffer: buf, contentType: resp.headers.get("content-type") || "", finalUrl: u.toString() };
  }
  throw httpError("Too many redirects.");
}
function httpError(message) { const e = new Error(message); e.code = "import_failed"; return e; }

function findRecipeNode(d) {
  if (!d) return null;
  if (Array.isArray(d)) {
    for (const x of d) { const f = findRecipeNode(x); if (f) return f; }
    return null;
  }
  if (typeof d === "object") {
    const t = d["@type"];
    if (t === "Recipe" || (Array.isArray(t) && t.includes("Recipe"))) return d;
    if (d["@graph"]) return findRecipeNode(d["@graph"]);
  }
  return null;
}
function findRecipeLd(html) {
  const re = /<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  let m;
  while ((m = re.exec(html))) {
    try {
      const node = findRecipeNode(JSON.parse(m[1].trim()));
      if (node) return node;
    } catch (e) { /* ignore malformed blocks */ }
  }
  return null;
}
function ldImage(node) {
  let img = node && node.image;
  if (Array.isArray(img)) img = img[0];
  if (img && typeof img === "object") img = img.url;
  return typeof img === "string" ? img : null;
}
function flattenInstructions(x) {
  if (!x) return [];
  if (typeof x === "string") return x.split(/\n+/).map(s => s.trim()).filter(Boolean);
  if (Array.isArray(x)) return x.flatMap(flattenInstructions);
  if (typeof x === "object") {
    if (x.itemListElement) {
      const inner = flattenInstructions(x.itemListElement);
      const kind = [].concat(x["@type"] || []).join(" ");
      return /HowToSection/i.test(kind) && x.name ? ["== " + String(x.name).trim() + " =="].concat(inner) : inner;
    }
    return flattenInstructions(x.text || x.name || "");
  }
  return [];
}
function decodeEntities(s) {
  return String(s)
    .replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"').replace(/&#0?39;|&apos;/g, "'").replace(/&nbsp;/g, " ")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)));
}
// ---------- Times: ISO 8601 durations ("PT3H30M") -> "3 hrs 30 mins" ----------
// Some sites publish nonsense like "PT-497452H27M55S"; those come back as null so the caller can fall back.
function isoDurationToMinutes(s) {
  const m = String(s || "").trim().match(/^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?)?$/i);
  if (!m || (!m[1] && !m[2] && !m[3] && !m[4])) return null;
  const total = (+m[1] || 0) * 1440 + (+m[2] || 0) * 60 + (+m[3] || 0) + Math.round((+m[4] || 0) / 60);
  return (total > 0 && total <= 14 * 1440) ? total : null;   // zero or absurdly long = not believable
}
function minutesToLabel(total) {
  const d = Math.floor(total / 1440), h = Math.floor((total % 1440) / 60), mi = total % 60;
  const bits = [];
  if (d) bits.push(d + (d === 1 ? " day" : " days"));
  if (h) bits.push(h + (h === 1 ? " hr" : " hrs"));
  if (mi) bits.push(mi + (mi === 1 ? " min" : " mins"));
  return bits.join(" ");
}
// Best "total time" for a schema.org recipe: its totalTime if believable, otherwise prep + cook (+ perform).
function structuredTotalMinutes(node) {
  const direct = isoDurationToMinutes(node.totalTime);
  if (direct) return direct;
  const parts = [node.prepTime, node.cookTime, node.performTime].map(isoDurationToMinutes).filter(Boolean);
  return parts.length ? parts.reduce((a, b) => a + b, 0) : null;
}
// Turn any ISO duration hiding inside a free-text time into words; drop it if it's unbelievable.
function cleanTimeText(t) {
  const s = String(t || "").trim();
  if (!s) return "";
  if (/^P(?=.)/i.test(s) && /^P[\dDTHMS.\-]*$/i.test(s)) {
    const mins = isoDurationToMinutes(s);
    return mins ? minutesToLabel(mins) : "";
  }
  return s;
}

function recipeNodeToText(node) {
  const lines = [];
  lines.push("Title: " + decodeEntities(node.name || ""));
  if (node.recipeYield) lines.push("Yield: " + [].concat(node.recipeYield).join(", "));
  const totalMins = structuredTotalMinutes(node);
  if (totalMins) lines.push("Total time: " + minutesToLabel(totalMins));
  if (node.recipeCategory) lines.push("Category: " + [].concat(node.recipeCategory).join(", "));
  if (node.description) lines.push("Description: " + decodeEntities(node.description));
  lines.push("Ingredients:");
  for (const i of [].concat(node.recipeIngredient || [])) lines.push("- " + decodeEntities(i));
  lines.push("Instructions:");
  let n = 0;
  flattenInstructions(node.recipeInstructions).forEach(s => {
    if (/^== .* ==$/.test(s)) { lines.push(decodeEntities(s.slice(3, -3)) + ":"); n = 0; }
    else lines.push((++n) + ". " + decodeEntities(s));
  });
  return lines.join("\n");
}
function htmlToText(html) {
  return decodeEntities(
    html
      .replace(/<(script|style|noscript|svg|nav|header|footer|form|aside)[\s\S]*?<\/\1>/gi, " ")
      .replace(/<!--[\s\S]*?-->/g, " ")
      .replace(/<\/(p|div|li|h[1-6]|tr|br)>|<br\s*\/?>/gi, "\n")
      .replace(/<[^>]+>/g, " ")
  ).replace(/[ \t]+/g, " ").replace(/\n\s*\n+/g, "\n").trim();
}
function metaContent(html, prop) {
  const re = new RegExp(`<meta[^>]+(?:property|name)=["']${prop}["'][^>]*>`, "i");
  const tag = (html.match(re) || [])[0];
  const c = tag && tag.match(/content=["']([^"']+)["']/i);
  return c ? decodeEntities(c[1]) : null;
}

app.post("/api/ai/import-url", async (req, res) => {
  try {
    const url = (req.body.url || "").trim();
    if (!url) return res.status(400).json({ error: "No link provided." });
    if (video.isInstagramUrl(url)) return res.json(await importInstagram(url));

    const page = await safeFetch(url);
    const html = page.buffer.toString("utf8");

    const node = findRecipeLd(html);
    let text, imageUrl;
    if (node) {
      text = recipeNodeToText(node);
      imageUrl = ldImage(node);
    } else {
      text = htmlToText(html);
      if (text.length < 80) throw httpError("Couldn't find any readable text on that page.");
    }
    if (!imageUrl) imageUrl = metaContent(html, "og:image");
    if (imageUrl) { try { imageUrl = new URL(imageUrl, page.finalUrl).toString(); } catch (e) { imageUrl = null; } }

    const recipe = await callOllama({ prompt: textParsePrompt(text) });
    const knownMins = node ? structuredTotalMinutes(node) : null;
    if (recipe && typeof recipe === "object") {
      tidyRecipe(recipe);
      if (knownMins) recipe.totalTime = minutesToLabel(knownMins);
    }
    res.json({ recipe, imageUrl: imageUrl || null, foundStructuredData: !!node });
  } catch (e) { handleAiError(e, res); }
});

async function downloadImage(url) {
  const { buffer, contentType } = await safeFetch(url, { maxBytes: 10 * 1024 * 1024, accept: "image/*" });
  const mimetype = contentType.split(";")[0].trim().toLowerCase();
  if (!mimetype.startsWith("image/")) throw httpError("Not an image.");
  return { buffer, mimetype };
}

function handleAiError(e, res) {
  console.error(e);
  if (e.code === "import_failed") return res.status(400).json({ error: e.message, code: e.code });
  if (e.code === "no_vision_model" || e.code === "ollama_unreachable") return res.status(400).json({ error: e.message, code: e.code });
  res.status(500).json({ error: e.message || "AI parsing failed.", code: e.code || "upstream_error" });
}

// ---------- Instagram links and videos ----------
function videoPrompt(caption) {
  return `These images are frames from a short cooking video, in order. Work out the full recipe.

${caption ? `The post's caption / description (may be incomplete):\n"""\n${caption.slice(0, 3000)}\n"""\n` : "There is no caption.\n"}
Reply with ONLY a JSON object of exactly this shape, no other text:
${RECIPE_JSON_SHAPE}

Rules:
- Use any amounts written in the caption or shown as text on screen exactly as given ("estimated": false).
- If an ingredient has no stated amount, ESTIMATE a sensible amount from what you can see (how much is poured, scooped or added compared with the bowl, pan, cup or spoon) and set "estimated": true. Only leave "quantity" null for things like "salt to taste".
- "quantity" is a plain number (0.5 for half). "unit" must be one of the listed options or null.
- "name" is ONLY the ingredient plus any prep note. Never put the amount or unit in "name".
- "raw" is a short plain description of the ingredient line.
- "instructions" are short, clear steps in order. "totalTime" is plain words like "30 mins", or "" if unknown.
${GENRE_RULE}
- Do not invent ingredients you can't see or read about.`;
}

// A heading line like "For the crumble:" -> "Crumble"
function sectionName(text) {
  return String(text || "").trim().replace(/^[-#*•=\s]+|[=\s]+$/g, "").replace(/:$/, "")
    .replace(/^for\s+(the\s+)?/i, "").replace(/^\w/, c => c.toUpperCase()).trim().slice(0, 60);
}
function looksLikeHeading(text) {
  const t = String(text || "").trim();
  return t.length > 1 && t.length <= 60 && /:$/.test(t) && !/\d/.test(t) && t.split(/\s+/).length <= 6;
}
// Turns the different ways a model might write a heading into {section}, and drops empty or doubled-up headings.
function tidySections(list, isSteps) {
  const out = [];
  for (const item of [].concat(list || [])) {
    let section = null;
    if (item && typeof item === "object" && typeof item.section === "string" && !item.name && !item.raw) section = item.section;
    else if (isSteps && typeof item === "string" && looksLikeHeading(item)) section = item;
    else if (!isSteps && item && typeof item === "object" && typeof item.quantity !== "number" && looksLikeHeading(item.name || item.raw)) section = item.name || item.raw;
    if (section !== null) {
      const name = sectionName(section);
      if (!name) continue;
      if (out.length && out[out.length - 1].section !== undefined) out.pop();   // heading with nothing under it
      out.push({ section: name });
    } else if (item != null) out.push(item);
  }
  while (out.length && out[out.length - 1].section !== undefined) out.pop();
  // A single heading over everything adds nothing
  if (out.filter(x => x && x.section !== undefined).length === 1 && out[0] && out[0].section !== undefined) out.shift();
  return out;
}
function tidyRecipe(r) {
  if (!r || typeof r !== "object") return r;
  r.totalTime = cleanTimeText(r.totalTime);
  r.genres = sanitizeGenres(r.genres);
  if (Array.isArray(r.ingredients)) {
    r.ingredients = tidySections(r.ingredients, false);
    r.ingredients.forEach(i => { if (i && typeof i === "object" && i.section === undefined) i.estimated = !!i.estimated && typeof i.quantity === "number"; });
  }
  if (Array.isArray(r.instructions)) r.instructions = tidySections(r.instructions, true);
  return r;
}
function missingAmounts(recipe) {
  const ings = (recipe && Array.isArray(recipe.ingredients) ? recipe.ingredients : []).filter(i => i && i.section === undefined);
  if (!ings.length) return true;
  return ings.filter(i => typeof i.quantity !== "number").length / ings.length >= 0.3;
}

// Look at video frames (plus any caption) with the vision model.
async function recipeFromFrames(frames, caption) {
  if (!OLLAMA_VISION_MODEL) {
    const err = new Error('Watching videos needs a vision model. Set OLLAMA_VISION_MODEL in .env (for example "qwen2.5vl:7b") and run "ollama pull qwen2.5vl:7b".');
    err.code = "no_vision_model"; throw err;
  }
  return tidyRecipe(await callOllama({ prompt: videoPrompt(caption), imageBuffers: frames }));
}

async function importInstagram(url) {
  const warnings = [];
  let caption = "", thumbnail = null;
  const haveYtDlp = await video.hasYtDlp();

  if (haveYtDlp) {
    try {
      const info = await video.getPostInfo(url);
      caption = info.caption; thumbnail = info.thumbnail;
    } catch (e) { warnings.push(e.message); }
  }
  if (!caption) {            // fall back to the page's public preview tags
    try {
      const page = await safeFetch(url);
      const html = page.buffer.toString("utf8");
      caption = video.captionFromOgDescription(metaContent(html, "og:description"));
      thumbnail = thumbnail || metaContent(html, "og:image");
    } catch (e) { /* the page is often behind a login wall */ }
  }

  let recipe = null;
  if (caption.length >= 40) {
    try { recipe = tidyRecipe(await callOllama({ prompt: textParsePrompt(caption) })); }
    catch (e) { if (e.code === "ollama_unreachable") throw e; warnings.push("Couldn't read the caption as a recipe."); }
  }

  let usedVideo = false;
  if (!recipe || missingAmounts(recipe)) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "recipebox-"));
    try {
      if (!haveYtDlp) throw httpError("To watch the video the app needs yt-dlp (install: winget install yt-dlp) and ffmpeg (winget install ffmpeg).");
      if (!(await video.hasFfmpeg())) throw httpError("To look at the video the app needs ffmpeg (install: winget install ffmpeg).");
      const file = await video.downloadVideo(url, dir);
      const frames = await video.extractFrames(file, dir);
      const fromVideo = await recipeFromFrames(frames, caption);
      if (fromVideo && Array.isArray(fromVideo.ingredients) && fromVideo.ingredients.length) { recipe = fromVideo; usedVideo = true; }
    } catch (e) {
      if (e.code === "ollama_unreachable") throw e;
      warnings.push((recipe ? "Some amounts are missing and I couldn't watch the video to estimate them: " : "") + e.message);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  }

  if (!recipe) {
    const why = warnings.length ? " " + warnings.join(" ") : "";
    throw httpError("Couldn't get a recipe from that Instagram post." + why + " You can paste the caption into the text box, or upload the saved video in the Video tab.");
  }
  if (thumbnail) { try { thumbnail = new URL(thumbnail).toString(); } catch (e) { thumbnail = null; } }
  return { recipe, imageUrl: thumbnail || null, warnings, usedVideo, source: "instagram" };
}

const videoUpload = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => cb(null, fs.mkdtempSync(path.join(os.tmpdir(), "recipebox-up-"))),
    filename: (req, file, cb) => cb(null, "upload" + (path.extname(file.originalname || "").toLowerCase().replace(/[^.a-z0-9]/g, "") || ".mp4"))
  }),
  limits: { fileSize: 300 * 1024 * 1024 },
  // Browsers sometimes report an odd type for .mov/.mkv, so the file extension counts too.
  fileFilter: (req, file, cb) => cb(null, /^video\//.test(file.mimetype) || /\.(mp4|m4v|mov|webm|mkv|avi)$/i.test(file.originalname || ""))
});
app.post("/api/ai/parse-video", videoUpload.single("video"), async (req, res) => {
  const uploaded = req.file ? req.file.path : null;
  const dir = uploaded ? path.dirname(uploaded) : null;
  try {
    if (!uploaded) throw httpError("Choose a video file first (mp4, mov, webm or mkv).");
    if (!(await video.hasFfmpeg())) throw httpError("To look at a video the app needs ffmpeg (install: winget install ffmpeg), then restart the app.");
    const caption = String(req.body.caption || "").slice(0, 6000).trim();
    const frames = await video.extractFrames(uploaded, dir);
    const recipe = await recipeFromFrames(frames, caption);
    const mid = frames[Math.floor(frames.length / 2)];
    res.json({ recipe, thumbnail: "data:image/jpeg;base64," + mid.toString("base64"), warnings: [], usedVideo: true });
  } catch (e) { handleAiError(e, res); }
  finally { if (dir) fs.rmSync(dir, { recursive: true, force: true }); }
});

app.get("/api/status", async (req, res) => {
  let ollamaReachable = false;
  try {
    const r = await fetch(OLLAMA_URL + "/api/tags");
    ollamaReachable = r.ok;
  } catch (e) { /* stays false */ }
  res.json({
    ollamaReachable, model: OLLAMA_MODEL, visionModel: OLLAMA_VISION_MODEL || null,
    ytDlp: await video.hasYtDlp(), ffmpeg: await video.hasFfmpeg()
  });
});

// Bind to this computer only, so other devices on your network can't use the app or its link fetcher.
app.listen(PORT, "127.0.0.1", () => {
  console.log("");
  console.log("  The Recipe Box is running:");
  console.log("  → http://localhost:" + PORT);
  console.log("  Recipes are stored in Supabase" + (SUPABASE_URL ? " (" + SUPABASE_URL + ")" : " - NOT CONFIGURED yet, see .env.example"));
  console.log("  Using Ollama model: " + OLLAMA_MODEL + " at " + OLLAMA_URL);
  if (!OLLAMA_VISION_MODEL) {
    console.log("  ⚠ No OLLAMA_VISION_MODEL set — the \"upload a photo\" pane needs a vision-capable model to read images.");
  }
  console.log("");
});
