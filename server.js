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
// How much the model can "hold in mind" at once (prompt + answer). Ollama's default on an 8 GB GPU is only 4096,
// which a long recipe or PDF overflows — the model then forgets its instructions and rambles until it times out.
const OLLAMA_NUM_CTX = parseInt(process.env.OLLAMA_NUM_CTX, 10) || 8192;
// Long recipes on a laptop GPU can take several minutes, which is fine as long as the AI keeps writing.
// Give up only if it goes quiet for this long, or runs past the overall limit.
const OLLAMA_STALL_MS = (parseInt(process.env.OLLAMA_STALL_SECONDS, 10) || 90) * 1000;
const OLLAMA_TIMEOUT_MS = (parseInt(process.env.OLLAMA_TIMEOUT_SECONDS, 10) || 900) * 1000;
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

// The GitHub Pages copy (phone app) gets its Supabase settings from config.js; here they come from /api/config.
app.get("/config.js", (req, res) => { res.type("application/javascript").send("window.RECIPE_BOX_CONFIG = null;\n"); });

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
const RECIPE_JSON_SHAPE = `{"title": string, "servings": string, "totalTime": string, "category": one of ["Breakfast","Lunch","Dinner","Dessert","Baking","Snack","Drink","Appetizer","Other"], "ingredients": [{"quantity": number or null, "unit": one of ["cup","tbsp","tsp","fl_oz","oz","lb","g","kg","ml","l","pinch","count", null], "name": string, "estimated"?: true, "raw"?: string} or {"section": string}], "instructions": [string or {"section": string}, ...], "notes": string, "genres": [0 to 3 strings from the genre list]}`;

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
const SECTION_RULE = `- If the recipe has separate parts (for example a crumble or streusel topping, a glaze, a filling, a sauce), put a heading entry {"section": "Crumble topping"} in "ingredients" right before that part's ingredients, and a matching {"section": "Crumble topping"} in "instructions" before that part's steps. Name the main part too (for example {"section": "Bread"}) when there are other parts. Keep each ingredient under the part it belongs to, even if the same ingredient (like flour or sugar) appears in more than one part. If the recipe has only one part, use no headings. Lines like "For the Raspberry Frosting" are part headings.
- If the recipe names pan sizes or equipment (for example "three 9-inch cake pans" or an "Equipment" list), mention the specific pans with their count and size in every step that pours, divides or bakes the batter in them (for example "Divide the batter between the three 9-inch cake pans"), and mention other listed equipment in the step that uses it.
- Ignore lines inside the instructions that only repeat ingredient amounts.`;
const GENRE_RULE = `- "genres": up to 3 that fit, chosen ONLY from: ${GENRES.join(", ")}. Use [] if none fit.
- Add "estimated": true only for an amount you guessed rather than read; otherwise leave "estimated" out.
${SECTION_RULE}`;

function textParsePrompt(text) {
  return `Read the following recipe text and reorganize it into clean, structured JSON. Group all ingredients together with clear quantities, and number the steps clearly and concisely (rewrite rambling steps in your own words, keep them short and actionable).

Reply with ONLY a JSON object of exactly this shape, no other text:
${RECIPE_JSON_SHAPE}

Rules:
- "quantity" is a plain number (use decimals for fractions, e.g. 0.5 for half). Use null if there truly is no quantity (e.g. "salt to taste").
- "unit" must be one of the listed options or null — pick the closest match. Only if the amount can't be expressed that way, add "raw" with the original line; otherwise leave "raw" out.
- "name" is ONLY the ingredient itself plus any prep note (e.g. "unsalted butter, softened"). Never include the amount, the unit, or metric equivalents like "(113 grams)" in "name" — those belong in "quantity" and "unit".
- "totalTime" is the TOTAL time (prep + cook) written in plain words like "3 hrs 30 mins" or "45 mins". Never output ISO codes like "PT3H30M". If no time is given, use "".
${GENRE_RULE}
- Keep "notes" empty ("") if there are none.

Recipe text:
"""
${text.slice(0, 12000)}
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
    stream: true,   // streamed, so a slow reply isn't cut off by Node's 5-minute wait-for-headers limit
    format: "json",
    options: { temperature: 0.2, num_ctx: contextFor(prompt), num_predict: 4096 }
  };
  if (!images) body.think = false;   // Qwen3 etc. "think" out loud first by default — slow and not needed here
  if (images) {
    body.images = images.map(b => b.toString("base64"));
    if (images.length > 1) body.options.num_ctx = Math.max(OLLAMA_NUM_CTX, 12288);   // room for several frames
  }

  const ctrl = new AbortController();
  let why = "";
  const overall = setTimeout(() => { why = "total"; ctrl.abort(); }, OLLAMA_TIMEOUT_MS);
  let stall = null;
  const resetStall = () => { clearTimeout(stall); stall = setTimeout(() => { why = "stall"; ctrl.abort(); }, OLLAMA_STALL_MS); };
  const timeout = ctrl.signal;
  const tooSlow = () => {
    const err = new Error(why === "stall"
      ? `The AI stopped responding for ${Math.round(OLLAMA_STALL_MS / 1000)} seconds, so the import was cancelled. Check the Ollama window, then try again.`
      : `The AI was still writing after ${Math.round(OLLAMA_TIMEOUT_MS / 60000)} minutes, so it was stopped. Try again, or paste just the ingredients and steps.`);
    err.code = "ollama_timeout";
    return err;
  };
  const finish = () => { clearTimeout(overall); clearTimeout(stall); };
  resetStall();
  let resp;
  try {
    resp = await fetch(OLLAMA_URL + "/api/generate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: timeout
    });
    if (resp.status === 400 && "think" in body) {   // model or Ollama version doesn't support the think switch
      delete body.think;
      resp = await fetch(OLLAMA_URL + "/api/generate", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal: timeout
      });
    }
  } catch (e) {
    finish();
    if (timeout.aborted) throw tooSlow();
    const err = new Error(
      `Couldn't reach Ollama at ${OLLAMA_URL}. Make sure Ollama is running ("ollama serve") and OLLAMA_URL in .env is correct.`
    );
    err.code = "ollama_unreachable";
    throw err;
  }
  if (!resp.ok) {
    finish();
    const errBody = await resp.text().catch(() => "");
    const err = new Error(
      `Ollama returned an error (${resp.status}). Is "${model}" pulled? Run: ollama pull ${model}\n${errBody.slice(0, 300)}`
    );
    err.code = "upstream_error";
    throw err;
  }
  // Collect the streamed reply (one JSON object per line, each carrying a piece of the text).
  let text = "", buffered = "";
  const decoder = new TextDecoder();
  const take = (line) => {
    if (!line.trim()) return;
    let chunk;
    try { chunk = JSON.parse(line); } catch (e) { return; }
    if (chunk.error) {
      const err = new Error("Ollama stopped with an error: " + String(chunk.error).slice(0, 300));
      err.code = "upstream_error";
      throw err;
    }
    text += chunk.response || "";
    if (chunk.response) resetStall();
  };
  // Some models finish the JSON and then keep emitting blank lines; stop as soon as the object is complete.
  let depth = 0, inStr = false, esc = false, started = false, scanned = 0;
  const jsonDone = () => {
    for (; scanned < text.length; scanned++) {
      const c = text[scanned];
      if (inStr) { if (esc) esc = false; else if (c === "\\") esc = true; else if (c === '"') inStr = false; continue; }
      if (c === '"') inStr = true;
      else if (c === "{") { depth++; started = true; }
      else if (c === "}" && started && --depth === 0) { scanned++; return true; }
    }
    return false;
  };
  try {
    for await (const part of resp.body) {
      buffered += decoder.decode(part, { stream: true });
      const lines = buffered.split("\n");
      buffered = lines.pop();
      lines.forEach(take);
      if (jsonDone()) { ctrl.abort(); break; }
    }
    if (!timeout.aborted) take(buffered);
  } catch (e) {
    if (timeout.aborted && !why) { finish(); return extractJson(text); }   // we stopped it: the answer was complete
    finish();
    if (timeout.aborted) throw tooSlow();
    if (e.code === "upstream_error") throw e;
    const err = new Error("Lost the connection to Ollama while it was writing. Try again.");
    err.code = "ollama_unreachable";
    throw err;
  }
  finish();
  return extractJson(text);
}

// Room for the prompt plus a long answer, without asking for more memory than needed —
// on an 8 GB GPU an oversized context pushes part of the model onto the CPU and makes it much slower.
function contextFor(prompt) {
  const promptTokens = Math.ceil(String(prompt || "").length / 3.2);
  const want = Math.ceil((promptTokens + 3500) / 1024) * 1024;
  return Math.min(Math.max(want, 4096), OLLAMA_NUM_CTX);
}

app.post("/api/ai/parse-text", async (req, res) => {
  try {
    const text = (req.body.text || "").trim();
    if (!text) return res.status(400).json({ error: "No text provided." });
    const data = await callOllama({ prompt: textParsePrompt(stripIngredientRepeats(text)) });
    if (data && typeof data === "object" && !data.noRecipeFound) tidyRecipe(data, text);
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

    const recipe = await callOllama({ prompt: textParsePrompt(stripIngredientRepeats(text)) });
    const knownMins = node ? structuredTotalMinutes(node) : null;
    if (recipe && typeof recipe === "object") {
      tidyRecipe(recipe, text);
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

// ---------- Using the original recipe text to fill gaps the AI leaves ----------
// Recipe sites print ingredient groups as "For the Raspberry Frosting" (no colon), and many repeat the
// ingredients under every step. The helpers below read that structure straight from the text, so the
// result doesn't depend on how careful the AI model was.
const FRACTIONS = { "½": 0.5, "¼": 0.25, "¾": 0.75, "⅓": 1 / 3, "⅔": 2 / 3, "⅛": 0.125, "⅜": 0.375, "⅝": 0.625, "⅞": 0.875 };
function leadingAmount(line) {
  const m = String(line).trim().match(/^(\d+(?:\.\d+)?)?(?:\s*(?:and\s+)?([½¼¾⅓⅔⅛⅜⅝⅞]|\d+\/\d+))?/);
  if (!m || (!m[1] && !m[2])) return null;
  let n = m[1] ? parseFloat(m[1]) : 0;
  if (m[2]) n += FRACTIONS[m[2]] !== undefined ? FRACTIONS[m[2]] : (() => { const [a, b] = m[2].split("/"); return +a / +b; })();
  return n || null;
}
const STOP_WORDS = new Set("a an and or of the for to at in with into on cup cups tbsp tsp tablespoon tablespoons teaspoon teaspoons oz ounce ounces lb lbs pound pounds g grams kg ml l large small medium softened room temperature packed".split(" "));
function wordsOf(s) {
  return String(s || "").toLowerCase().replace(/[^a-z\s-]/g, " ").split(/[\s-]+/).filter(w => w.length > 2 && !STOP_WORDS.has(w));
}
function isGroupHeading(line) {
  const t = line.trim();
  if (!t || /\d/.test(t) || t.length > 60) return false;
  const words = t.split(/\s+/).length;
  if (words > 7) return false;
  return /^for\s+/i.test(t) || /:$/.test(t) || (/^[A-Z][A-Z &]+$/.test(t) && words <= 4);
}
// [{name, lines:[...]}] from the Ingredients block, or [] when the text has fewer than two groups.
function ingredientGroupsFromText(text) {
  const lines = String(text || "").split(/\r?\n/);
  const start = lines.findIndex(l => /^\s*ingredients\s*:?\s*$/i.test(l));
  if (start < 0) return [];
  const groups = [];
  for (let i = start + 1; i < lines.length; i++) {
    const l = lines[i].trim();
    if (/^(instructions|directions|method|steps|preparation)\s*:?$/i.test(l)) break;
    if (!l || /^https?:\/\//i.test(l)) continue;
    if (isGroupHeading(l)) groups.push({ name: sectionName(l), lines: [] });
    else if (groups.length) groups[groups.length - 1].lines.push({ text: l, words: wordsOf(l), qty: leadingAmount(l), used: false });
  }
  const real = groups.filter(g => g.lines.length);
  return real.length >= 2 ? real : [];
}
function lineMatches(ing, line, checkQty) {
  const w = wordsOf(ing.name || ing.raw);
  if (!w.length || !w.every(x => line.words.includes(x))) return false;
  if (checkQty && typeof ing.quantity === "number" && line.qty !== null) return Math.abs(ing.quantity - line.qty) < 0.02;
  return true;
}
// Adds sub-section headings to the ingredients when the AI didn't, using the groups printed in the text.
function applySourceSections(recipe, text) {
  if (!recipe || !Array.isArray(recipe.ingredients)) return;
  if (recipe.ingredients.some(i => i && i.section !== undefined)) return;
  const groups = ingredientGroupsFromText(text);
  if (!groups.length) return;
  let g = 0, current = -1;
  const out = [];
  for (const ing of recipe.ingredients) {
    let found = -1;
    for (const checkQty of [true, false]) {
      for (let k = g; k < groups.length && found < 0; k++) {
        const line = groups[k].lines.find(l => !l.used && lineMatches(ing, l, checkQty));
        if (line) { line.used = true; found = k; }
      }
      if (found >= 0) break;
    }
    if (found >= 0) g = found;
    if (g !== current) { out.push({ section: groups[g].name }); current = g; }
    out.push(ing);
  }
  recipe.ingredients = out;
}
// Drops the lines some recipe sites print under each step that only repeat its ingredients
// ("1 1/2 cups hot water, 1 cup cocoa powder, ..."), so the AI doesn't fold them into the steps.
function stripIngredientRepeats(text) {
  const lines = String(text || "").split(/\r?\n/);
  const start = lines.findIndex(l => /^\s*(instructions|directions|method)\s*:?\s*$/i.test(l));
  if (start < 0) return text;
  const groups = ingredientGroupsFromText(text);
  const known = new Set();
  const ingStart = lines.findIndex(l => /^\s*ingredients\s*:?\s*$/i.test(l));
  for (let i = ingStart + 1; i > 0 && i < start; i++) wordsOf(lines[i]).forEach(w => known.add(w));
  groups.forEach(gr => gr.lines.forEach(l => l.words.forEach(w => known.add(w))));
  return lines.filter((l, i) => {
    if (i <= start) return true;
    const t = l.trim();
    if (!t.includes(",") || /[.!?](\s|$)/.test(t.replace(/\d\.\d/g, ""))) return true;
    const parts = t.split(",").map(p => p.trim()).filter(Boolean);
    const repeats = parts.filter(p => { const w = wordsOf(p); return w.length && w.every(x => known.has(x)); });
    return repeats.length < Math.max(2, parts.length * 0.6);
  }).join("\n");
}
// Pan sizes: when the recipe names its pans ("three 9-inch cake pans"), say so in the steps that pour,
// divide or spread batter into the pans, unless that step already gives a size.
function panSizeFromText(text) {
  const m = String(text || "").match(/\b((?:one|two|three|four|five|six|a|an|\d+)\s+)?(\d+(?:\s*(?:x|by|×)\s*\d+)?)[\s-]*(?:inch|in\.|")\s+((?:[a-z]+\s+){0,2}?(?:pans?|tins?|dish(?:es)?|skillets?|molds?|moulds?))\b/i);
  if (!m) return null;
  return ((m[1] || "") + m[2].replace(/\s*(?:by|×)\s*/i, "x").replace(/\s+/g, "") + "-inch " + m[3]).trim().replace(/^(a|an)\s+/i, "");
}
function addPanSizes(recipe, text) {
  if (!recipe || !Array.isArray(recipe.instructions)) return;
  const size = panSizeFromText(text);
  if (!size) return;
  recipe.instructions = recipe.instructions.map(s => {
    if (typeof s !== "string") return s;
    if (!/\b(pour|divide|transfer|spread|scrape|fill)\b/i.test(s) || !/\b(pans?|tins?|dish(es)?|skillets?|molds?)\b/i.test(s)) return s;
    if (/\d\s*[-‑]?\s*(inch|in\.|")|\d+\s*x\s*\d+/i.test(s)) return s;
    // "between the three pans" -> "between the three 9-inch cake pans"
    const count = (size.match(/^(one|two|three|four|five|six|\d+)\s/i) || [])[1];
    if (count) {
      const re = new RegExp("\\b" + count + "\\s+(?:prepared\\s+)?(?:cake\\s+|round\\s+|baking\\s+)?(pans?|tins?)\\b", "i");
      if (re.test(s)) return s.replace(re, size);
    }
    return s.replace(/\b(pans?|tins?|dish(?:es)?|skillets?|molds?)\b/i, m0 => `${m0} (${size})`);
  });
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
function tidyRecipe(r, sourceText) {
  if (!r || typeof r !== "object") return r;
  r.totalTime = cleanTimeText(r.totalTime);
  r.genres = sanitizeGenres(r.genres);
  if (Array.isArray(r.ingredients)) {
    r.ingredients = tidySections(r.ingredients, false);
    r.ingredients.forEach(i => { if (i && typeof i === "object" && i.section === undefined) i.estimated = !!i.estimated && typeof i.quantity === "number"; });
  }
  if (Array.isArray(r.instructions)) r.instructions = tidySections(r.instructions, true);
  fixAmountsFromSource(r, sourceText);
  if (sourceText) { applySourceSections(r, sourceText); addPanSizes(r, sourceText); }
  return r;
}
// ----- Amounts straight from the recipe text -----
// The AI sometimes writes units as words ("teaspoon"), drops them, or loses an ingredient's name.
// When the original ingredient lines are available, quantity/unit/name are read from them instead.
const UNIT_SYNONYMS = [
  [/^(cups?|c)$/i, "cup"],
  [/^(tablespoons?|tbsps?|tbs|tbl|T)$/, "tbsp"], [/^(tablespoons?|tbsps?|tbs|tbl)$/i, "tbsp"],
  [/^(teaspoons?|tsps?|t)$/, "tsp"], [/^(teaspoons?|tsps?)$/i, "tsp"],
  [/^(fluid ounces?|fl\.? ?oz\.?|fl_oz)$/i, "fl_oz"],
  [/^(ounces?|oz\.?)$/i, "oz"], [/^(pounds?|lbs?\.?)$/i, "lb"],
  [/^(grams?|g)$/i, "g"], [/^(kilograms?|kgs?)$/i, "kg"],
  [/^(milliliters?|millilitres?|ml)$/i, "ml"], [/^(liters?|litres?|l)$/i, "l"],
  [/^(pinch(es)?)$/i, "pinch"], [/^count$/i, "count"]
];
function normUnit(u) {
  if (u === null || u === undefined) return null;
  const t = String(u).trim();
  if (!t) return null;
  for (const [re, unit] of UNIT_SYNONYMS) if (re.test(t)) return unit;
  return null;
}
function parseAmount(str) {
  // "2", "1/2", "1 1/2", "2 & 3/4", "2 and 3/4", "1½", "0.5"
  const simple = String(str).match(/^\s*(\d+)\/(\d+)(?![\d.])/);
  if (simple) return { value: +simple[2] ? +simple[1] / +simple[2] : null, length: simple[0].length };
  const m = String(str).match(/^\s*(\d+(?:\.\d+)?)?\s*(?:(?:&|and|\+)\s*)?([½¼¾⅓⅔⅛⅜⅝⅞]|\d+\/\d+)?/);
  if (!m || (!m[1] && !m[2])) return null;
  let n = 0;
  if (m[1] && m[2]) n = parseFloat(m[1]) + fracValue(m[2]);
  else if (m[2]) n = fracValue(m[2]);
  else n = parseFloat(m[1]);
  return { value: n || null, length: m[0].length };
}
function fracValue(f) {
  if (FRACTIONS[f] !== undefined) return FRACTIONS[f];
  const [a, b] = f.split("/"); return +b ? +a / +b : 0;
}
function parseIngredientLine(line) {
  let rest = String(line).replace(/^[-•*–\s]+/, "").trim();
  const amt = parseAmount(rest);
  let quantity = null, unit = null;
  if (amt && amt.value) { quantity = Math.round(amt.value * 1000) / 1000; rest = rest.slice(amt.length).trim(); }
  const um = rest.match(/^(fluid ounces?|fl\.? ?oz\.?|[A-Za-z]+\.?)(?=[\s(,]|$)/);
  if (quantity !== null && um) {
    const u = normUnit(um[1]);
    if (u) { unit = u; rest = rest.slice(um[0].length).trim(); }
  }
  // "(360g)" after a unit is just the metric equivalent; without a unit ("1 can (14 oz) tomatoes") it's real information
  if (unit) rest = rest.replace(/\(\s*[\d.,/ ]+\s*(g|kg|ml|mL|l|L|oz|lb|grams?|millilit(er|re)s?)\s*\)/g, "");
  const name = rest
    .replace(/^of\s+/i, "")
    .replace(/\*+/g, "")
    .replace(/\s{2,}/g, " ")
    .replace(/^[,\s]+|[,\s]+$/g, "")
    .trim();
  return { quantity, unit, name };
}
function sourceIngredientLines(text) {
  const lines = String(text || "").split(/\r?\n/).map(l => l.trim());
  let start = lines.findIndex(l => /^ingredients\s*:?$/i.test(l));
  let end = start < 0 ? -1 : lines.findIndex((l, i) => i > start && /^(instructions|directions|method|steps|preparation)\s*:?$/i.test(l));
  const block = start < 0 ? lines : lines.slice(start + 1, end < 0 ? undefined : end);
  return block
    .filter(l => l && !/^https?:\/\//i.test(l) && !isGroupHeading(l) && parseAmount(l.replace(/^[-•*–\s]+/, "")))
    .map(l => ({ text: l, words: wordsOf(l), qty: (parseAmount(l.replace(/^[-•*–\s]+/, "")) || {}).value, used: false }));
}
function fixAmountsFromSource(recipe, text) {
  if (!recipe || !Array.isArray(recipe.ingredients)) return;
  recipe.ingredients.forEach(i => { if (i && i.section === undefined) i.unit = normUnit(i.unit); });
  if (!text) return;
  const src = sourceIngredientLines(text);
  if (!src.length) return;
  let last = -1;
  for (const ing of recipe.ingredients) {
    if (!ing || ing.section !== undefined) continue;
    let idx = -1;
    const name = String(ing.name || "").trim();
    if (wordsOf(name).length) {
      for (const checkQty of [true, false]) {
        idx = src.findIndex(l => !l.used && lineMatches(ing, l, checkQty));
        if (idx >= 0) break;
      }
    } else {
      // no name to match on: take the next unused line after the previous match, preferring the same amount
      idx = src.findIndex((l, k) => k > last && !l.used && (typeof ing.quantity !== "number" || Math.abs((l.qty || 0) - ing.quantity) < 0.02));
    }
    if (idx < 0) continue;
    src[idx].used = true; last = idx;
    const p = parseIngredientLine(src[idx].text);
    if (p.quantity !== null && (typeof ing.quantity !== "number" || p.unit !== ing.unit || Math.abs(ing.quantity - p.quantity) >= 0.02)) {
      ing.quantity = p.quantity; ing.unit = p.unit; ing.estimated = false;
    } else if (p.unit && !ing.unit) ing.unit = p.unit;
    if (!name && p.name) ing.name = p.name;
  }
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
