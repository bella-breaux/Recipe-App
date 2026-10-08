require("dotenv").config();
const express = require("express");
const multer = require("multer");
const fs = require("fs/promises");
const fsSync = require("fs");
const path = require("path");
const os = require("os");
const crypto = require("crypto");
const dns = require("dns").promises;
const net = require("net");

const PORT = process.env.PORT || 3000;
const OLLAMA_URL = (process.env.OLLAMA_URL || "http://localhost:11434").replace(/\/$/, "");
const OLLAMA_MODEL = process.env.OLLAMA_MODEL || "qwen3:8b";
const OLLAMA_VISION_MODEL = process.env.OLLAMA_VISION_MODEL || "";

// ---------- Where recipes live ----------
const RECIPES_DIR = process.env.RECIPES_DIR && process.env.RECIPES_DIR.trim()
  ? process.env.RECIPES_DIR.trim()
  : path.join(os.homedir(), "Documents", "Recipes");
const DATA_DIR = path.join(RECIPES_DIR, "data");
const IMAGES_DIR = path.join(RECIPES_DIR, "images");
const CATEGORIES_FILE = path.join(RECIPES_DIR, "categories.json");

const DEFAULT_CATEGORIES = ["Breakfast", "Lunch", "Dinner", "Dessert", "Baking", "Snack", "Drink", "Appetizer", "Other"];

function ensureDirs() {
  for (const dir of [RECIPES_DIR, DATA_DIR, IMAGES_DIR]) {
    if (!fsSync.existsSync(dir)) fsSync.mkdirSync(dir, { recursive: true });
  }
  if (!fsSync.existsSync(CATEGORIES_FILE)) {
    fsSync.writeFileSync(CATEGORIES_FILE, JSON.stringify({ list: DEFAULT_CATEGORIES }, null, 2));
  }
}
ensureDirs();

const app = express();
app.use(express.json({ limit: "4mb" }));
app.use(express.static(path.join(__dirname, "public")));
app.use("/images", express.static(IMAGES_DIR));

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 20 * 1024 * 1024 } });

// ---------- Recipe file helpers ----------
async function readAllRecipes() {
  const files = (await fs.readdir(DATA_DIR)).filter(f => f.endsWith(".json"));
  const recipes = [];
  for (const f of files) {
    try {
      const raw = await fs.readFile(path.join(DATA_DIR, f), "utf8");
      recipes.push(JSON.parse(raw));
    } catch (e) { /* skip unreadable files */ }
  }
  recipes.sort((a, b) => (b.createdAt || "").localeCompare(a.createdAt || ""));
  return recipes;
}
async function writeRecipe(recipe) {
  await fs.writeFile(path.join(DATA_DIR, recipe.id + ".json"), JSON.stringify(recipe, null, 2), "utf8");
}
async function readRecipe(id) {
  try {
    const raw = await fs.readFile(path.join(DATA_DIR, id + ".json"), "utf8");
    return JSON.parse(raw);
  } catch (e) { return null; }
}
function extFromMime(mime) {
  if (mime === "image/png") return ".png";
  if (mime === "image/webp") return ".webp";
  if (mime === "image/gif") return ".gif";
  return ".jpg";
}
async function saveImage(id, file) {
  const filename = id + "-" + Date.now() + extFromMime(file.mimetype);
  await fs.writeFile(path.join(IMAGES_DIR, filename), file.buffer);
  return "/images/" + filename;
}
async function deleteImageIfLocal(imageUrl) {
  if (!imageUrl || !imageUrl.startsWith("/images/")) return;
  const filePath = path.join(IMAGES_DIR, imageUrl.replace("/images/", ""));
  try { await fs.unlink(filePath); } catch (e) { /* ignore */ }
}

// ---------- Recipe CRUD ----------
app.get("/api/recipes", async (req, res) => {
  try {
    res.json(await readAllRecipes());
  } catch (e) { res.status(500).json({ error: "Couldn't read recipes." }); }
});

app.post("/api/recipes", upload.single("photo"), async (req, res) => {
  try {
    const id = crypto.randomUUID();
    let imageUrl = null;
    if (req.file) {
      imageUrl = await saveImage(id, req.file);
    } else if (req.body && req.body.remoteImageUrl) {
      try { imageUrl = await saveImage(id, await downloadImage(req.body.remoteImageUrl)); }
      catch (e) { /* the photo is optional — save the recipe without it */ }
    }
    const body = req.body || {};
    const recipe = {
      id,
      title: (body.title || "Untitled recipe").trim(),
      category: (body.category || "Other").trim(),
      servings: (body.servings || "").trim(),
      totalTime: (body.totalTime || "").trim(),
      ingredients: safeParseArray(body.ingredients),
      instructions: safeParseArray(body.instructions),
      notes: (body.notes || "").trim(),
      sourceUrl: (body.sourceUrl || "").trim() || null,
      imageUrl,
      createdAt: new Date().toISOString()
    };
    await writeRecipe(recipe);
    res.json(recipe);
  } catch (e) { console.error(e); res.status(500).json({ error: "Couldn't save that recipe." }); }
});

app.put("/api/recipes/:id", upload.single("photo"), async (req, res) => {
  try {
    const existing = await readRecipe(req.params.id);
    if (!existing) return res.status(404).json({ error: "Recipe not found." });
    const body = req.body || {};
    let imageUrl = existing.imageUrl;
    if (req.file) {
      await deleteImageIfLocal(existing.imageUrl);
      imageUrl = await saveImage(existing.id, req.file);
    }
    const updated = {
      ...existing,
      title: body.title !== undefined ? body.title.trim() : existing.title,
      category: body.category !== undefined ? body.category.trim() : existing.category,
      servings: body.servings !== undefined ? body.servings.trim() : existing.servings,
      totalTime: body.totalTime !== undefined ? body.totalTime.trim() : existing.totalTime,
      ingredients: body.ingredients !== undefined ? safeParseArray(body.ingredients) : existing.ingredients,
      instructions: body.instructions !== undefined ? safeParseArray(body.instructions) : existing.instructions,
      notes: body.notes !== undefined ? body.notes.trim() : existing.notes,
      sourceUrl: body.sourceUrl !== undefined ? (body.sourceUrl.trim() || null) : existing.sourceUrl,
      imageUrl
    };
    await writeRecipe(updated);
    res.json(updated);
  } catch (e) { console.error(e); res.status(500).json({ error: "Couldn't update that recipe." }); }
});

app.delete("/api/recipes/:id", async (req, res) => {
  try {
    const existing = await readRecipe(req.params.id);
    if (existing) await deleteImageIfLocal(existing.imageUrl);
    await fs.unlink(path.join(DATA_DIR, req.params.id + ".json")).catch(() => {});
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: "Couldn't delete that recipe." }); }
});

function safeParseArray(v) {
  if (Array.isArray(v)) return v;
  if (typeof v === "string") {
    try { const parsed = JSON.parse(v); return Array.isArray(parsed) ? parsed : []; } catch (e) { return []; }
  }
  return [];
}

// ---------- Categories ----------
app.get("/api/categories", async (req, res) => {
  try {
    const raw = await fs.readFile(CATEGORIES_FILE, "utf8");
    res.json(JSON.parse(raw));
  } catch (e) { res.json({ list: DEFAULT_CATEGORIES }); }
});
app.post("/api/categories", async (req, res) => {
  try {
    const list = Array.isArray(req.body.list) ? req.body.list : DEFAULT_CATEGORIES;
    await fs.writeFile(CATEGORIES_FILE, JSON.stringify({ list }, null, 2), "utf8");
    res.json({ list });
  } catch (e) { res.status(500).json({ error: "Couldn't save categories." }); }
});

// ---------- AI parsing (proxied to the Anthropic API so your key stays on this machine) ----------
const RECIPE_JSON_SHAPE = `{"title": string, "servings": string, "totalTime": string, "category": one of ["Breakfast","Lunch","Dinner","Dessert","Baking","Snack","Drink","Appetizer","Other"], "ingredients": [{"quantity": number or null, "unit": one of ["cup","tbsp","tsp","fl_oz","oz","lb","g","kg","ml","l","pinch","count", null], "name": string, "raw": string}], "instructions": [string, ...], "notes": string}`;

function textParsePrompt(text) {
  return `Read the following recipe text and reorganize it into clean, structured JSON. Group all ingredients together with clear quantities, and number the steps clearly and concisely (rewrite rambling steps in your own words, keep them short and actionable).

Reply with ONLY a JSON object of exactly this shape, no other text:
${RECIPE_JSON_SHAPE}

Rules:
- "quantity" is a plain number (use decimals for fractions, e.g. 0.5 for half). Use null if there truly is no quantity (e.g. "salt to taste").
- "unit" must be one of the listed options or null — pick the closest match, and put anything unusual in "raw" instead.
- "raw" is the original ingredient line as written.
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
    res.json(data);
  } catch (e) { handleAiError(e, res); }
});

app.post("/api/ai/parse-image", upload.single("image"), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: "No image provided." });
    const data = await callOllama({ prompt: imagePrompt(), imageBuffer: req.file.buffer });
    res.json(data);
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
function recipeNodeToText(node) {
  const lines = [];
  lines.push("Title: " + decodeEntities(node.name || ""));
  if (node.recipeYield) lines.push("Yield: " + [].concat(node.recipeYield).join(", "));
  if (node.totalTime) lines.push("Total time (ISO 8601 duration): " + node.totalTime);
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
  res.json({ recipesDir: RECIPES_DIR, ollamaReachable, model: OLLAMA_MODEL, visionModel: OLLAMA_VISION_MODEL || null });
});

// Bind to this computer only, so other devices on your network can't use the app or its link fetcher.
app.listen(PORT, "127.0.0.1", () => {
  console.log("");
  console.log("  The Recipe Box is running:");
  console.log("  → http://localhost:" + PORT);
  console.log("  Recipes are stored in: " + RECIPES_DIR);
  console.log("  Using Ollama model: " + OLLAMA_MODEL + " at " + OLLAMA_URL);
  if (!OLLAMA_VISION_MODEL) {
    console.log("  ⚠ No OLLAMA_VISION_MODEL set — the \"upload a photo\" pane needs a vision-capable model to read images.");
  }
  console.log("");
});
