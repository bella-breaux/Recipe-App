// One-time import of recipes saved by the old local version (Documents\Recipes)
// into your Supabase account.   Usage:  node scripts/import-local-recipes.js [folder]
// Safe to re-run: recipes already imported (same id) are skipped.
require("dotenv").config();
const fs = require("fs"), path = require("path"), os = require("os"), readline = require("readline");
const { createClient } = require("@supabase/supabase-js");

const URL = process.env.SUPABASE_URL, KEY = process.env.SUPABASE_PUBLISHABLE_KEY;
if (!URL || !KEY) { console.error("Set SUPABASE_URL and SUPABASE_PUBLISHABLE_KEY in .env first."); process.exit(1); }
const dir = process.argv[2] || path.join(os.homedir(), "Documents", "Recipes");

const FR = {"½":.5,"¼":.25,"¾":.75,"⅓":1/3,"⅔":2/3,"⅛":.125,"⅜":.375,"⅝":.625,"⅞":.875};
const UNITS = {cup:"cup",cups:"cup",c:"cup",tablespoon:"tbsp",tablespoons:"tbsp",tbsp:"tbsp",tbsps:"tbsp",
  teaspoon:"tsp",teaspoons:"tsp",tsp:"tsp",tsps:"tsp",ounce:"oz",ounces:"oz",oz:"oz",pound:"lb",pounds:"lb",lb:"lb",lbs:"lb",
  gram:"g",grams:"g",g:"g",kilogram:"kg",kilograms:"kg",kg:"kg",milliliter:"ml",milliliters:"ml",ml:"ml",liter:"l",liters:"l",l:"l"};

// The old version stored wrong amounts for fractions (e.g. 1/2 cup saved as 1), so re-read them from the text.
function cleanIngredient(ing) {
  let raw = String(ing.raw || ing.name || "").trim().replace(/^[-•*]\s*/, "");
  const m = raw.match(/^((?:\d+\s+)?\d+\/\d+|\d+(?:\.\d+)?\s*[½¼¾⅓⅔⅛⅜⅝⅞]?|[½¼¾⅓⅔⅛⅜⅝⅞])\s*(.*)$/);
  if (!m) return { quantity: null, unit: null, name: raw, raw };
  let q = 0;
  for (const part of m[1].trim().split(/\s+/)) {
    if (FR[part]) q += FR[part];
    else if (/^\d+\/\d+$/.test(part)) { const [a, b] = part.split("/"); q += a / b; }
    else if (/^\d+(\.\d+)?[½¼¾⅓⅔⅛⅜⅝⅞]$/.test(part)) q += parseFloat(part) + FR[part.slice(-1)];
    else q += parseFloat(part);
  }
  let rest = m[2], unit = null;
  const w = rest.match(/^([A-Za-z]+)\.?\s*(.*)$/);
  if (w && UNITS[w[1].toLowerCase()]) { unit = UNITS[w[1].toLowerCase()]; rest = w[2]; }
  rest = rest.replace(/^\(\s*[\d½¼¾⅓⅔⅛⅜⅝⅞][^)]*\)\s*/, "");   // drop a leading "(113 grams)" equivalent
  return { quantity: Math.round(q * 1000) / 1000, unit, name: rest.trim() || raw, raw };
}

function ask(q, hide) {
  return new Promise(res => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    if (hide) rl._writeToOutput = s => { if (s.includes(q)) process.stdout.write(s); };
    rl.question(q, a => { rl.close(); if (hide) console.log(); res(a.trim()); });
  });
}

(async () => {
  const dataDir = path.join(dir, "data");
  if (!fs.existsSync(dataDir)) { console.error("No data folder found in " + dir); process.exit(1); }
  const files = fs.readdirSync(dataDir).filter(f => f.endsWith(".json"));
  console.log(`Found ${files.length} recipe(s) in ${dir}`);

  const sb = createClient(URL, KEY);
  const email = await ask("Your Recipe Box email: ");
  const password = await ask("Password: ", true);
  const { data: auth, error: aerr } = await sb.auth.signInWithPassword({ email, password });
  if (aerr) { console.error("Sign-in failed: " + aerr.message + "\n(Create your account in the app and confirm the email first.)"); process.exit(1); }
  const userId = auth.user.id;

  // categories: add any the old list had that the account doesn't
  try {
    const old = JSON.parse(fs.readFileSync(path.join(dir, "categories.json"), "utf8")).list || [];
    const { data: cur } = await sb.from("category_lists").select("list").maybeSingle();
    if (old.length && !cur) await sb.from("category_lists").upsert({ user_id: userId, list: old }, { onConflict: "user_id" });
  } catch (e) { /* no categories file */ }

  let ok = 0, skipped = 0, failed = 0;
  for (const f of files) {
    const r = JSON.parse(fs.readFileSync(path.join(dataDir, f), "utf8"));
    try {
      const { data: exists } = await sb.from("recipes").select("id").eq("id", r.id).maybeSingle();
      if (exists) { console.log("Skipped (already imported): " + r.title); skipped++; continue; }
      let imagePath = null;
      if (r.imageUrl) {
        const file = path.join(dir, r.imageUrl.replace(/^\/+/, "").split("/").join(path.sep));
        if (fs.existsSync(file)) {
          const ext = (path.extname(file).slice(1) || "jpg").toLowerCase();
          const type = { jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", webp: "image/webp", gif: "image/gif" }[ext] || "image/jpeg";
          imagePath = `${userId}/${r.id}-${Date.now()}.${ext === "jpeg" ? "jpg" : ext}`;
          const { error: uerr } = await sb.storage.from("recipe-photos").upload(imagePath, fs.readFileSync(file), { contentType: type });
          if (uerr) { console.warn("  Photo upload failed (" + uerr.message + "); importing without photo."); imagePath = null; }
        }
      }
      const { error } = await sb.from("recipes").insert({
        id: r.id, user_id: userId, title: r.title || "Untitled recipe", category: r.category || "Other",
        servings: r.servings || "", total_time: r.totalTime || "",
        ingredients: (r.ingredients || []).map(cleanIngredient), instructions: r.instructions || [],
        notes: r.notes || "", source_url: r.sourceUrl || null, image_path: imagePath,
        created_at: r.createdAt || new Date().toISOString()
      });
      if (error) throw error;
      console.log("Imported: " + r.title); ok++;
    } catch (e) { console.error(`Failed: ${r.title || f} - ${e.message || e}`); failed++; }
  }
  console.log(`\nDone. ${ok} imported, ${skipped} skipped, ${failed} failed.`);
  process.exit(failed ? 1 : 0);
})();
