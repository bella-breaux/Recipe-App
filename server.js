require("dotenv").config();
const express = require("express");
const multer = require("multer");
const path = require("path");
const dns = require("dns").promises;
const net = require("net");

const PORT = process.env.PORT || 3000;
const OLLAMA_URL = (process.env.OLLAMA_URL || "http://localhost:11434").replace(/\/$/, "");
const OLLAMA_MODEL = process.env.OLLAMA_MODEL || "qwen3:8b";
const OLLAMA_VISION_MODEL = process.env.OLLAMA_VISION_MODEL || "";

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
const RECIPE_JSON_SHAPE = `{"title": string, "servings": string, "totalTime": string, "category": one of ["Breakfast","Lunch","Dinner","Dessert","Baking","Snack","Drink","Appetizer","Other"], "ingredients": [{"quantity": number or null, "unit": one of ["cup","tbsp","tsp","fl_oz","oz","lb","g","kg","ml","l","pinch","count", null], "name": string, "raw": string}], "instructions": [string, ...], "notes": string}`;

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

async function callOllama({ prompt, imageBuffer }) {
  const model = imageBuffer ? (OLLAMA_VISION_MODEL || OLLAMA_MODEL) : OLLAMA_MODEL;
  if (imageBuffer && !OLLAMA_VISION_MODEL) {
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
  if (imageBuffer) body.images = [imageBuffer.toString("base64")];

  let resp;
  try {
    resp = await fetch(OLLAMA_URL + "/api/generate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body)
    });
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
    if (data && typeof data === "object") data.totalTime = cleanTimeText(data.totalTime);
    res.json(data);
  } catch (e) { handleAiError(e, res); }
});

app.post("/api/ai/parse-image", upload.single("image"), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: "No image provided." });
    const data = await callOllama({ prompt: imagePrompt(), imageBuffer: req.file.buffer });
    if (data && typeof data === "object") data.totalTime = cleanTimeText(data.totalTime);
    res.json(data);
  } catch (e) { handleAiError(e, res); }
});

app.post("/api/ai/estimate-calories", async (req, res) => {
  try {
    const title = String(req.body.title || "").slice(0, 200);
    const servings = String(req.body.servings || "").slice(0, 50);
    const ingredients = (Array.isArray(req.body.ingredients) ? req.body.ingredients : [])
      .map(x => String(x).slice(0, 200)).filter(Boolean).slice(0, 80);
    if (!ingredients.length) throw httpError("Add some ingredients first.");
    const prompt =
      `Estimate the calories PER SERVING for this recipe. Use typical nutrition values for the ingredients and amounts listed.\n` +
      `Recipe: ${title || "(untitled)"}\nServings: ${servings || "unknown (assume 4)"}\nIngredients:\n- ${ingredients.join("\n- ")}\n\n` +
      `Reply with JSON only, like {"caloriesPerServing": 350}. The value must be a whole number.`;
    const data = await callOllama({ prompt });
    const n = Math.round(Number(data && data.caloriesPerServing));
    if (!Number.isFinite(n) || n <= 0 || n > 5000) throw httpError("The AI didn't return a usable estimate.");
    res.json({ caloriesPerServing: n });
  } catch (e) { handleAiError(e, res); }
});

app.post("/api/ai/dish-recipe", async (req, res) => {
  try {
    const dishName = (req.body.dishName || "the dish").trim();
    const data = await callOllama({ prompt: dishRecipePrompt(dishName) });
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
    if (x.itemListElement) return flattenInstructions(x.itemListElement);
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
  flattenInstructions(node.recipeInstructions).forEach((s, n) => lines.push((n + 1) + ". " + decodeEntities(s)));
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
      recipe.totalTime = knownMins ? minutesToLabel(knownMins) : cleanTimeText(recipe.totalTime);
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

app.get("/api/status", async (req, res) => {
  let ollamaReachable = false;
  try {
    const r = await fetch(OLLAMA_URL + "/api/tags");
    ollamaReachable = r.ok;
  } catch (e) { /* stays false */ }
  res.json({ ollamaReachable, model: OLLAMA_MODEL, visionModel: OLLAMA_VISION_MODEL || null });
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
