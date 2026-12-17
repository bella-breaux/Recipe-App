(function(){
"use strict";

pdfjsLib.GlobalWorkerOptions.workerSrc = "https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js";

const DEFAULT_GENRES = ["Asian","Chinese","Japanese","Korean","Thai","Vietnamese","Indian","Italian","Mexican","American","French","Mediterranean","Middle Eastern","Southern","Vegetarian","Vegan","Healthy","Comfort Food"];
const DEFAULT_CATEGORIES = ["Breakfast","Lunch","Dinner","Dessert","Baking","Snack","Drink","Appetizer","Other"];
const CAT_COLORS = {
  Breakfast:{bg:"var(--butter)", ink:"var(--butter-ink)"},
  Lunch:{bg:"var(--sage)", ink:"var(--sage-ink)"},
  Dinner:{bg:"var(--lav)", ink:"var(--lav-ink)"},
  Dessert:{bg:"var(--rose)", ink:"#fff"},
  Baking:{bg:"var(--peach)", ink:"var(--peach-ink)"},
  Snack:{bg:"var(--sage)", ink:"var(--sage-ink)"},
  Drink:{bg:"var(--lav)", ink:"var(--lav-ink)"},
  Appetizer:{bg:"var(--peach)", ink:"var(--peach-ink)"},
  Other:{bg:"var(--rose-line)", ink:"var(--ink-soft)"}
};
function colorFor(cat){ return CAT_COLORS[cat] || CAT_COLORS.Other; }

const UNIT_LABEL = {cup:"cup",tbsp:"tbsp",tsp:"tsp",fl_oz:"fl oz",oz:"oz",lb:"lb",g:"g",kg:"kg",ml:"ml",l:"L",pinch:"pinch",count:""};

let recipes = [];
let categories = DEFAULT_CATEGORIES.slice();
let activeCategory = "All";
let activeGenres = [];    // genres ticked in the filter dropdown (lowercase); empty = show all
let formGenres = [];
let formComponents = [];   // sub-recipes attached in the form: [{id, label}]       // genres ticked in the add/edit form
let genreList = null;      // your saved, ordered genre list (null = the defaults)
let extraGenres = [];      // custom genres added this session (they persist once a recipe uses them)
let searchTerm = "";
let unitSystem = "us";
let editingRecipeId = null;
let pendingImageBlob = null; // photo/thumbnail chosen during the "add" flow, attached on save
let pendingRemoteImageUrl = null; // photo found on an imported web page, downloaded by the server on save

// ---------- Supabase connection + sign-in ----------
let sb = null;            // Supabase client
let currentUser = null;   // the signed-in user
let lastLoadedAt = 0;
let loadError = "";
let authMode = "signin";  // "signin" | "signup"
const PHOTO_BUCKET = "recipe-photos";
const PHOTO_TYPES = ["image/jpeg", "image/png", "image/webp", "image/gif"];

// localServer = true when the app is served by server.js on your laptop (AI available).
// false when opened from GitHub Pages (e.g. on your phone): AI imports go to the queue instead.
let localServer = false;

async function boot(){
  try{
    const status = await fetchJson("/api/status");
    localServer = !!(status && typeof status === "object" && "ollamaReachable" in status);
    if(!localServer){ /* not our server */ }
    else if(!status.ollamaReachable){
      showBanner(`Can't reach Ollama at the configured URL — AI features need "ollama serve" running on this computer. Adding recipes by hand still works.`);
    } else if(!status.visionModel){
      showBanner(`No vision model set for photo uploads — set OLLAMA_VISION_MODEL in .env if you want the "Upload a photo" pane to work.`);
    }
  }catch(e){ /* server not reachable yet — ignore, other calls will surface it */ }

  document.body.classList.toggle("queue-mode", !localServer);
  registerServiceWorker();

  let config = null;
  if(localServer){ try{ config = await fetchJson("/api/config"); }catch(e){ /* handled below */ } }
  if((!config || !config.configured) && window.RECIPE_BOX_CONFIG) config = window.RECIPE_BOX_CONFIG;
  if(!config || !config.configured || !window.supabase){
    showSetupNeeded(config && config.configured && !window.supabase);
    return;
  }

  sb = window.supabase.createClient(config.supabaseUrl, config.supabaseKey);
  // INITIAL_SESSION fires once at start (signed in or not); later events cover sign-in/out.
  // Supabase calls are deferred out of the callback itself to avoid a known deadlock.
  sb.auth.onAuthStateChange((event, session)=>{
    setTimeout(()=>handleAuthChange(event, session), 0);
  });
}

function showSetupNeeded(libraryMissing){
  const empty = document.getElementById("emptyState");
  empty.innerHTML = libraryMissing
    ? '<div class="display">One more install step</div><p>Run <code>npm install</code> in the project folder, then restart the app.</p>'
    : localServer
      ? '<div class="display">Finish setting up Supabase</div><p>Add SUPABASE_URL and SUPABASE_PUBLISHABLE_KEY to the .env file (see the README), then restart the app.</p>'
      : '<div class="display">Almost ready</div><p>This copy of the Recipe Box hasn\'t been connected to Supabase yet. Add the SUPABASE_URL and SUPABASE_PUBLISHABLE_KEY repository secrets on GitHub, then re-run the "Deploy phone app" workflow.</p>';
  empty.classList.remove("hidden");
}

async function handleAuthChange(event, session){
  if(event === "PASSWORD_RECOVERY") await promptNewPassword();
  if(session && session.user){
    if(currentUser && currentUser.id === session.user.id) return; // token refresh etc. — nothing to reload
    currentUser = session.user;
    hideAuth();
    document.getElementById("signOutBtn").title = "Signed in as " + (currentUser.email || "");
    if(window.Themes) Themes.attach(sb, currentUser.id).catch(()=>{});
    await loadCategories();
    await loadRecipes();
    await loadCreations();
    await refreshQueue();
    processQueue();
  } else {
    currentUser = null;
    queueItems = [];
    renderQueueBadge();
    closeQueue();
    if(window.Themes) Themes.detach();
    recipes = [];
    creations = [];
    renderGallery();
    categories = DEFAULT_CATEGORIES.slice();
    genreList = null;
    activeCategory = "All";
    loadError = "";
    closeDetail();
    document.getElementById("addOverlay").classList.add("hidden");
    renderTabs(); renderGrid();
    showAuth();
  }
}

async function promptNewPassword(){
  const pw = prompt("Choose a new password (at least 6 characters):");
  if(!pw) return;
  const { error } = await sb.auth.updateUser({ password: pw });
  if(error) alert("Couldn't change the password: " + error.message);
  else alert("Password changed.");
}

// ----- sign-in screen -----
function showAuth(){
  document.getElementById("authOverlay").classList.remove("hidden");
  setAuthMode("signin");
}
function hideAuth(){
  document.getElementById("authOverlay").classList.add("hidden");
  document.getElementById("authPassword").value = "";
  authMessage("", false);
}
function setAuthMode(mode){
  authMode = mode;
  const signup = mode === "signup";
  document.getElementById("authTitle").textContent = signup ? "Create your account" : "Sign in to your Recipe Box";
  document.getElementById("authSubmit").textContent = signup ? "Create account" : "Sign in";
  document.getElementById("authToggle").textContent = signup ? "I already have an account" : "Create an account";
  document.getElementById("authPassword").autocomplete = signup ? "new-password" : "current-password";
}
function authMessage(text, isError){
  const el = document.getElementById("authMessage");
  el.textContent = text;
  el.className = text ? (isError ? "error-line" : "status-line") : "";
}
function friendlyAuthError(e){
  const m = (e && e.message) || "";
  if(/invalid login credentials/i.test(m)) return "That email and password don't match.";
  if(/email not confirmed/i.test(m)) return "Confirm your email first — check your inbox for the link.";
  if(/already registered/i.test(m)) return "That email already has an account. Try signing in.";
  if(/rate limit|too many/i.test(m)) return "Too many attempts — wait a minute and try again.";
  return m || "Something went wrong — try again.";
}

document.getElementById("authForm").addEventListener("submit", async (e)=>{
  e.preventDefault();
  if(!sb) return;
  const email = document.getElementById("authEmail").value.trim();
  const password = document.getElementById("authPassword").value;
  const btn = document.getElementById("authSubmit");
  btn.disabled = true;
  authMessage("", false);
  try{
    if(authMode === "signin"){
      const { error } = await sb.auth.signInWithPassword({ email, password });
      if(error) throw error;
    } else {
      const { data, error } = await sb.auth.signUp({ email, password, options: { emailRedirectTo: appHomeUrl() } });
      if(error) throw error;
      if(!data.session){
        setAuthMode("signin");
        authMessage("Almost there — check your email for a confirmation link, then come back here and sign in.", false);
      }
    }
  }catch(err){ authMessage(friendlyAuthError(err), true); }
  finally{ btn.disabled = false; }
});
document.getElementById("authToggle").addEventListener("click", ()=>{
  setAuthMode(authMode === "signin" ? "signup" : "signin");
  authMessage("", false);
});
document.getElementById("authReset").addEventListener("click", async ()=>{
  if(!sb) return;
  const email = document.getElementById("authEmail").value.trim();
  if(!email){ authMessage("Type your email above first, then click Forgot password.", true); return; }
  const { error } = await sb.auth.resetPasswordForEmail(email, { redirectTo: appHomeUrl() });
  if(error) authMessage(friendlyAuthError(error), true);
  else authMessage("If that email has an account, a reset link is on its way.", false);
});
document.getElementById("signOutBtn").addEventListener("click", async ()=>{
  if(sb) await sb.auth.signOut();
});

// Pick up changes made on another computer when you come back to this window.
window.addEventListener("focus", ()=>{
  if(sb && currentUser && Date.now() - lastLoadedAt > 30000) loadRecipes();
  if(sb && currentUser){ refreshQueue(); processQueue(); }
});
// GitHub Pages serves the app from a sub-folder (/recipe-app/), so sign-in emails link back to this exact page.
function appHomeUrl(){ return location.origin + location.pathname.replace(/index\.html$/, ""); }

function showBanner(msg){
  const banner = document.createElement("div");
  banner.className = "app-banner";
  banner.style.cssText = "background:var(--butter); color:var(--butter-ink); padding:10px 20px; text-align:center; font-size:13.5px; font-weight:700;";
  banner.textContent = msg;
  document.body.prepend(banner);
}

async function fetchJson(url, opts){
  const res = await fetch(url, opts);
  let data = null;
  try{ data = await res.json(); }catch(e){ /* no body */ }
  if(!res.ok){
    const err = new Error((data && data.error) || ("Request failed (" + res.status + ")"));
    err.code = data && data.code;
    throw err;
  }
  return data;
}

// ---------- Data: Supabase rows <-> app objects ----------
function toApp(row){
  return {
    id: row.id,
    title: row.title,
    category: row.category,
    servings: row.servings,
    totalTime: row.total_time,
    genres: Array.isArray(row.genres) ? row.genres : [],
    components: Array.isArray(row.components) ? row.components : [],
    calories: (row.calories==null ? null : row.calories),
    caloriesEstimated: !!row.calories_estimated,
    ingredients: row.ingredients || [],
    instructions: row.instructions || [],
    notes: row.notes || "",
    sourceUrl: row.source_url,
    imagePath: row.image_path,
    imageUrl: null,        // filled in by signPhotoUrls()
    photoPaths: Array.isArray(row.photos) ? row.photos : [],   // extra photos (the cover is imagePath)
    photoUrls: [],
    createdAt: row.created_at
  };
}
// Photos are private, so each one is shown through a temporary signed link.
async function signPhotoUrls(list){
  const paths = [];
  list.forEach(r=>{ if(r.imagePath) paths.push(r.imagePath); (r.photoPaths||[]).forEach(p=>paths.push(p)); });
  if(!paths.length) return;
  const { data, error } = await sb.storage.from(PHOTO_BUCKET).createSignedUrls(paths, 21600);
  if(error || !data) return;
  const byPath = {};
  data.forEach(d=>{ if(d.signedUrl) byPath[d.path] = d.signedUrl; });
  list.forEach(r=>{
    if(r.imagePath) r.imageUrl = byPath[r.imagePath] || null;
    r.photoUrls = (r.photoPaths||[]).map(p=>byPath[p] || null);
  });
}
function photoExt(type){
  return type === "image/png" ? "png" : type === "image/webp" ? "webp" : type === "image/gif" ? "gif" : "jpg";
}
async function uploadPhoto(recipeId, blob){
  const type = (blob.type || "").toLowerCase();
  if(!PHOTO_TYPES.includes(type)) throw new Error("That photo type isn't supported — use a JPG, PNG, WebP or GIF.");
  const path = currentUser.id + "/" + recipeId + "-" + Date.now() + "." + photoExt(type);
  const { error } = await sb.storage.from(PHOTO_BUCKET).upload(path, blob, { contentType: type });
  if(error) throw error;
  return path;
}
async function removePhoto(path){
  if(!path) return;
  try{ await sb.storage.from(PHOTO_BUCKET).remove([path]); }catch(e){ /* a leftover file is harmless */ }
}
// Photos found on web pages are fetched by the local server (the browser can't, because of cross-site rules).
async function downloadRemoteImage(url){
  const res = await fetch("/api/fetch-image", {
    method:"POST", headers:{"Content-Type":"application/json"}, body: JSON.stringify({url})
  });
  if(!res.ok) throw new Error("Couldn't download that image.");
  return await res.blob();
}

async function loadCategories(){
  try{
    const { data, error } = await sb.from("category_lists").select("list, genres").maybeSingle();
    if(error) throw error;
    categories = (data && Array.isArray(data.list) && data.list.length) ? data.list : DEFAULT_CATEGORIES.slice();
    genreList = (data && Array.isArray(data.genres)) ? data.genres : null;
  }catch(e){ categories = DEFAULT_CATEGORIES.slice(); genreList = null; }
  renderTabs();
  fillCategorySelect();
}
async function saveCategoryList(list){
  const { error } = await sb.from("category_lists").upsert({ user_id: currentUser.id, list }, { onConflict: "user_id" });
  if(error) throw error;
  categories = list;
  renderTabs();
  fillCategorySelect();
}

async function loadRecipes(){
  try{
    const { data, error } = await sb.from("recipes").select("*").order("created_at", { ascending: false });
    if(error) throw error;
    recipes = data.map(toApp);
    await signPhotoUrls(recipes);
    loadError = "";
    lastLoadedAt = Date.now();
  }catch(e){
    recipes = [];
    loadError = (e && e.message) ? e.message : "Check your internet connection and reload.";
  }
  renderTabs();
  renderGrid();
}

// ---------- Tabs / categories ----------
function renderTabs(){
  const col = document.getElementById("tabsCol");
  const counts = {};
  recipes.forEach(r=>{ counts[r.category] = (counts[r.category]||0)+1; });
  let html = "";
  html += tabHtml("All", recipes.length);
  categories.forEach(c=>{ html += tabHtml(c, counts[c]||0); });
  col.innerHTML = html;
  col.querySelectorAll(".tab-item").forEach(el=>{
    el.addEventListener("click", ()=>{ activeCategory = el.dataset.cat; renderTabs(); renderGrid(); });
  });
  col.querySelectorAll(".tab-delete").forEach(el=>{
    el.addEventListener("click", (e)=>{ e.stopPropagation(); deleteCategory(el.dataset.cat); });
  });
  const addBtn = document.createElement("button");
  addBtn.className = "tab-add";
  addBtn.textContent = "+ Add category";
  addBtn.addEventListener("click", addCategory);
  col.appendChild(addBtn);
}
function tabHtml(name, count){
  const active = activeCategory === name ? "active" : "";
  const canDelete = name !== "Other" && name !== "All";
  const delBtn = canDelete ? `<button type="button" class="tab-delete" data-cat="${escapeAttr(name)}" title="Delete category">✕</button>` : "";
  return `<div class="tab-item ${active}" data-cat="${escapeAttr(name)}"><span>${escapeHtml(name)}</span><span style="display:flex;align-items:center;gap:6px;"><span class="tab-count">${count}</span>${delBtn}</span></div>`;
}
async function addCategory(){
  const name = prompt("New category name (e.g. \"Sunday Roasts\", \"Kids' lunches\")");
  if(!name) return;
  const trimmed = name.trim();
  if(!trimmed || categories.includes(trimmed)) return;
  try{ await saveCategoryList(categories.concat(trimmed)); }
  catch(e){ alert("Couldn't save that category — try again."); }
}
async function deleteCategory(name){
  if(name === "Other"){ alert('"Other" can\'t be deleted — it\'s the fallback for uncategorized recipes.'); return; }
  const count = recipes.filter(r=>r.category===name).length;
  const warn = count > 0
    ? `Delete "${name}"? ${count} recipe${count===1?"":"s"} in it will move to "Other".`
    : `Delete "${name}"?`;
  if(!confirm(warn)) return;
  try{
    if(count > 0){
      const { error } = await sb.from("recipes").update({ category: "Other" }).eq("category", name);
      if(error) throw error;
      recipes.forEach(r=>{ if(r.category === name) r.category = "Other"; });
    }
    await saveCategoryList(categories.filter(c=>c!==name));
    if(activeCategory === name) activeCategory = "All";
    renderTabs(); renderGrid();
  }catch(e){ alert("Couldn't delete that category — try again."); }
}
function fillCategorySelect(){
  const sel = document.getElementById("pCategory");
  if(!sel) return;
  const current = sel.value;
  sel.innerHTML = categories.map(c=>`<option value="${escapeAttr(c)}">${escapeHtml(c)}</option>`).join("");
  if(current) sel.value = current;
}

// ---------- Grid ----------
// ---------- Genres ----------
function allGenres(){
  const list = (genreList || DEFAULT_GENRES).slice();
  const add = g=>{ if(g && !list.some(x=>x.toLowerCase()===g.toLowerCase())) list.push(g); };
  recipes.forEach(r=>(r.genres||[]).forEach(add));
  extraGenres.forEach(add);
  formGenres.forEach(add);
  return list;
}
function renderGenreChips(){
  const wrap = document.getElementById("genreChips");
  wrap.innerHTML = allGenres().map(g=>
    `<button type="button" class="chip ${formGenres.some(x=>x.toLowerCase()===g.toLowerCase())?"on":""}" data-genre="${escapeAttr(g)}" aria-pressed="${formGenres.includes(g)}">${escapeHtml(g)}</button>`).join("");
}
document.getElementById("genreChips").addEventListener("click", (e)=>{
  const b = e.target.closest("[data-genre]");
  if(!b) return;
  const g = b.dataset.genre;
  const i = formGenres.findIndex(x=>x.toLowerCase()===g.toLowerCase());
  if(i>=0) formGenres.splice(i,1);
  else if(formGenres.length < 12) formGenres.push(g);
  renderGenreChips();
});
function addCustomGenre(){
  const input = document.getElementById("newGenreInput");
  const g = input.value.trim().replace(/\s+/g," ").slice(0,30);
  if(!g) return;
  const existing = allGenres().find(x=>x.toLowerCase()===g.toLowerCase()) || g;
  if(!extraGenres.some(x=>x.toLowerCase()===existing.toLowerCase())) extraGenres.push(existing);
  if(!formGenres.some(x=>x.toLowerCase()===existing.toLowerCase()) && formGenres.length < 12) formGenres.push(existing);
  input.value = "";
  renderGenreChips();
  const base = (genreList || DEFAULT_GENRES);
  if(!base.some(x=>x.toLowerCase()===existing.toLowerCase())) saveGenreList(base.concat(existing)).catch(()=>{});
}

// ---------- Manage genres (add / delete / reorder, saved to Supabase) ----------
async function saveGenreList(list){
  const { error } = await sb.from("category_lists").upsert({ user_id: currentUser.id, genres: list }, { onConflict: "user_id" });
  if(error) throw error;
  genreList = list.slice();
}
function renderGenreManager(){
  const list = allGenres();
  const box = document.getElementById("genreManageList");
  box.innerHTML = list.map((g,i)=>{
    const n = recipes.filter(r=>(r.genres||[]).some(x=>x.toLowerCase()===g.toLowerCase())).length;
    return `<div class="genre-manage-row" data-i="${i}">
      <span class="genre-manage-name">${escapeHtml(g)}</span>
      <span class="tab-count" title="Recipes using this genre">${n}</span>
      <button type="button" class="gm-btn" data-act="up" title="Move up" ${i===0?"disabled":""}>↑</button>
      <button type="button" class="gm-btn" data-act="down" title="Move down" ${i===list.length-1?"disabled":""}>↓</button>
      <button type="button" class="ing-remove" data-act="del" title="Delete genre">✕</button>
    </div>`;
  }).join("") || '<p class="hint">No genres yet — add one below.</p>';
}
function refreshGenreViews(){
  renderGenreManager();
  renderGenreChips();
  renderGrid();
}
async function commitGenres(list){
  try{ await saveGenreList(list); }
  catch(e){ alert("Couldn't save your genres — try again."); }
  refreshGenreViews();
}
function openGenreManager(){
  document.getElementById("genreOverlay").classList.remove("hidden");
  renderGenreManager();
}
function closeGenreManager(){ document.getElementById("genreOverlay").classList.add("hidden"); }
document.getElementById("manageGenresFormBtn").addEventListener("click", openGenreManager);
document.getElementById("closeGenreBtn").addEventListener("click", closeGenreManager);
document.getElementById("genreOverlay").addEventListener("click", e=>{ if(e.target.id==="genreOverlay") closeGenreManager(); });
document.getElementById("genreManageList").addEventListener("click", async (e)=>{
  const b = e.target.closest("[data-act]");
  if(!b) return;
  const list = allGenres();
  const i = +b.closest(".genre-manage-row").dataset.i;
  const g = list[i];
  if(b.dataset.act === "up" && i > 0){ [list[i-1], list[i]] = [list[i], list[i-1]]; return commitGenres(list); }
  if(b.dataset.act === "down" && i < list.length-1){ [list[i+1], list[i]] = [list[i], list[i+1]]; return commitGenres(list); }
  if(b.dataset.act === "del"){
    const using = recipes.filter(r=>(r.genres||[]).some(x=>x.toLowerCase()===g.toLowerCase()));
    const msg = using.length
      ? `Delete "${g}"? It will be removed from ${using.length} recipe${using.length===1?"":"s"}.`
      : `Delete "${g}"?`;
    if(!confirm(msg)) return;
    try{
      for(const r of using){
        const next = r.genres.filter(x=>x.toLowerCase()!==g.toLowerCase());
        const { error } = await sb.from("recipes").update({ genres: next }).eq("id", r.id);
        if(error) throw error;
        r.genres = next;
      }
    }catch(err){ alert("Couldn't remove that genre from every recipe — try again."); refreshGenreViews(); return; }
    formGenres = formGenres.filter(x=>x.toLowerCase()!==g.toLowerCase());
    extraGenres = extraGenres.filter(x=>x.toLowerCase()!==g.toLowerCase());
    activeGenres = activeGenres.filter(x=>x!==g.toLowerCase());
    return commitGenres(list.filter((_,j)=>j!==i));
  }
});
function addManagedGenre(){
  const input = document.getElementById("genreManageInput");
  const g = input.value.trim().replace(/\s+/g," ").slice(0,30);
  if(!g) return;
  const list = allGenres();
  input.value = "";
  if(list.some(x=>x.toLowerCase()===g.toLowerCase())) return;
  commitGenres(list.concat(g));
}
document.getElementById("genreManageAddBtn").addEventListener("click", addManagedGenre);
document.getElementById("genreManageInput").addEventListener("keydown", e=>{ if(e.key==="Enter"){ e.preventDefault(); addManagedGenre(); } });
document.getElementById("genreSortBtn").addEventListener("click", ()=>{
  commitGenres(allGenres().sort((a,b)=>a.localeCompare(b, undefined, {sensitivity:"base"})));
});
document.getElementById("genreResetBtn").addEventListener("click", ()=>{
  if(!confirm("Reset the order to the original list? Your own genres stay, added at the end.")) return;
  const list = DEFAULT_GENRES.slice();
  allGenres().forEach(g=>{ if(!list.some(x=>x.toLowerCase()===g.toLowerCase())) list.push(g); });
  commitGenres(list);
});
document.getElementById("addGenreBtn").addEventListener("click", addCustomGenre);
document.getElementById("newGenreInput").addEventListener("keydown", (e)=>{ if(e.key==="Enter"){ e.preventDefault(); addCustomGenre(); } });

// Genre filter: a dropdown with search, Select all / Clear and a checkbox per genre.
// Nothing ticked = show every recipe. Ticked = show recipes with ANY of the ticked genres.
let genreFilterOpen = false;
let genreFilterSearch = "";
function usedGenres(){
  const used = [];
  recipes.forEach(r=>(r.genres||[]).forEach(g=>{ if(!used.some(x=>x.toLowerCase()===g.toLowerCase())) used.push(g); }));
  const order = allGenres().map(x=>x.toLowerCase());
  return used.sort((a,b)=>order.indexOf(a.toLowerCase()) - order.indexOf(b.toLowerCase()));
}
function renderGenreFilter(){
  const el = document.getElementById("genreFilter");
  const used = usedGenres();
  const usedLc = used.map(g=>g.toLowerCase());
  activeGenres = activeGenres.filter(g=>usedLc.includes(g));
  const n = activeGenres.length;
  el.classList.remove("hidden");
  el.innerHTML = `
    <div class="gf-wrap">
      <button type="button" class="gf-toggle ${n?"on":""}" data-gtoggle aria-expanded="${genreFilterOpen}">
        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 5h18l-7 8v6l-4 2v-8z"/></svg>
        Genres${n?` <span class="gf-count">${n}</span>`:""} <span class="gf-caret">▾</span>
      </button>
      <div class="gf-pop ${genreFilterOpen?"":"hidden"}">
        <div class="gf-search">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="M20 20l-4-4"/></svg>
          <input type="text" id="gfSearchInput" placeholder="Search genres" value="${escapeAttr(genreFilterSearch)}">
        </div>
        <div class="gf-actions">
          <button type="button" data-gall>Select all</button>
          <button type="button" data-gclear>Clear</button>
        </div>
        <div class="gf-list">
          ${used.length ? used.map(g=>`<label class="gf-item" data-gname="${escapeAttr(g.toLowerCase())}">
            <input type="checkbox" value="${escapeAttr(g.toLowerCase())}" ${activeGenres.includes(g.toLowerCase())?"checked":""}>
            <span>${escapeHtml(g)}</span></label>`).join("")
          : '<p class="hint" style="margin:4px 2px;">None of your recipes have a genre yet.</p>'}
        </div>
        <button type="button" class="gf-edit" data-gmanage>🏷 Edit genres…</button>
      </div>
    </div>
    ${n ? `<button type="button" class="gf-reset" data-gclear>Clear filter</button>` : ""}`;
  applyGenreSearch();
}
function applyGenreSearch(){
  const q = genreFilterSearch.trim().toLowerCase();
  document.querySelectorAll("#genreFilter .gf-item").forEach(it=>{
    it.classList.toggle("hidden", !!q && !it.dataset.gname.includes(q));
  });
}
const genreFilterEl = document.getElementById("genreFilter");
genreFilterEl.addEventListener("click", (e)=>{
  if(e.target.closest("[data-gmanage]")){ genreFilterOpen = false; renderGenreFilter(); openGenreManager(); return; }
  if(e.target.closest("[data-gtoggle]")){
    genreFilterOpen = !genreFilterOpen;
    if(!genreFilterOpen) genreFilterSearch = "";
    renderGenreFilter();
    if(genreFilterOpen){ const i = document.getElementById("gfSearchInput"); if(i) i.focus(); }
    return;
  }
  if(e.target.closest("[data-gall]")){
    // "Select all" ticks every genre currently shown (respects the search box)
    const shown = Array.from(document.querySelectorAll("#genreFilter .gf-item:not(.hidden) input")).map(i=>i.value);
    shown.forEach(g=>{ if(!activeGenres.includes(g)) activeGenres.push(g); });
    renderGrid(); return;
  }
  if(e.target.closest("[data-gclear]")){ activeGenres = []; renderGrid(); return; }
});
genreFilterEl.addEventListener("change", (e)=>{
  const cb = e.target.closest(".gf-item input");
  if(!cb) return;
  if(cb.checked){ if(!activeGenres.includes(cb.value)) activeGenres.push(cb.value); }
  else activeGenres = activeGenres.filter(g=>g!==cb.value);
  renderGrid();
});
genreFilterEl.addEventListener("input", (e)=>{
  if(e.target.id !== "gfSearchInput") return;
  genreFilterSearch = e.target.value;
  applyGenreSearch();
});
document.addEventListener("click", (e)=>{
  if(!e.target.isConnected) return; // clicked something we just re-drew inside the menu
  if(genreFilterOpen && !e.target.closest("#genreFilter .gf-wrap")){ genreFilterOpen = false; genreFilterSearch = ""; renderGenreFilter(); }
});
document.addEventListener("keydown", (e)=>{
  if(e.key === "Escape" && genreFilterOpen){ genreFilterOpen = false; genreFilterSearch = ""; renderGenreFilter(); }
});

function renderGrid(){
  const grid = document.getElementById("grid");
  const empty = document.getElementById("emptyState");
  renderGenreFilter();
  let list = recipes;
  if(activeCategory !== "All") list = list.filter(r=>r.category === activeCategory);
  if(activeGenres.length) list = list.filter(r=>(r.genres||[]).some(g=>activeGenres.includes(g.toLowerCase())));
  if(searchTerm.trim()){
    const q = searchTerm.trim().toLowerCase();
    list = list.filter(r=>{
      if((r.title||"").toLowerCase().includes(q)) return true;
      return onlyIngredients(r.ingredients).some(ing=>(ing.name||"").toLowerCase().includes(q) || (ing.raw||"").toLowerCase().includes(q));
    });
  }
  if(list.length === 0){
    grid.innerHTML = "";
    empty.classList.remove("hidden");
    empty.querySelector(".display").textContent = loadError ? "Couldn't load your recipes" : (recipes.length===0 ? "Your box is empty" : "No recipes match");
    empty.querySelector("p").textContent = loadError ? loadError : (recipes.length===0 ? "Add your first recipe from a photo, a PDF, or by pasting the text." : "Try a different category or search term.");
    return;
  }
  empty.classList.add("hidden");
  grid.innerHTML = list.map(cardHtml).join("");
  grid.querySelectorAll(".recipe-card").forEach(el=>{
    el.addEventListener("click", ()=>openDetail(el.dataset.id));
  });
}
function cardHtml(r){
  const col = colorFor(r.category);
  const img = r.imageUrl
    ? `<img class="recipe-thumb" src="${escapeAttr(r.imageUrl)}" alt="">`
    : `<div class="recipe-thumb-fallback">🍽️</div>`;
  const metaBits = [];
  if(r.servings) metaBits.push(servingsText(r.servings));
  if(cleanTimeText(r.totalTime)) metaBits.push(cleanTimeText(r.totalTime));
  if(r.calories!=null) metaBits.push((r.caloriesEstimated?"~":"") + r.calories + " cal");
  const nParts = (r.components||[]).filter(c=>recipes.some(x=>x.id===c.id)).length;
  if(nParts) metaBits.push("+" + nParts + (nParts===1 ? " part" : " parts"));
  return `<div class="recipe-card" data-id="${escapeAttr(r.id)}">
    ${img}
    <div class="recipe-body">
      <span class="recipe-cat" style="background:${col.bg}; color:${col.ink}">${escapeHtml(r.category||"Other")}</span>
      <h3 class="recipe-title">${escapeHtml(r.title||"Untitled recipe")}</h3>
      <div class="recipe-meta">${escapeHtml(metaBits.join(" · "))}</div>
      ${(r.genres||[]).length ? `<div class="genre-tags">${r.genres.map(g=>`<span class="genre-tag">${escapeHtml(g)}</span>`).join("")}</div>` : ""}
    </div>
  </div>`;
}

document.getElementById("searchInput").addEventListener("input", e=>{
  searchTerm = e.target.value; renderGrid(); renderGallery();
});
document.getElementById("unitUsBtn").addEventListener("click", ()=>setUnitSystem("us"));
document.getElementById("unitMetricBtn").addEventListener("click", ()=>setUnitSystem("metric"));
function setUnitSystem(sys){
  unitSystem = sys;
  document.getElementById("unitUsBtn").classList.toggle("active", sys==="us");
  document.getElementById("unitMetricBtn").classList.toggle("active", sys==="metric");
  const open = document.getElementById("detailOverlay");
  if(!open.classList.contains("hidden") && open.dataset.recipeId){
    openDetail(open.dataset.recipeId);
  }
}

// ---------- Unit conversion ----------
const ML_PER = {cup:236.588, tbsp:14.7868, tsp:4.92892, fl_oz:29.5735, ml:1, l:1000};
const G_PER = {oz:28.3495, lb:453.592, g:1, kg:1000};
function isVolume(u){ return u in ML_PER; }
function isWeight(u){ return u in G_PER; }
const METRIC_UNITS = ["ml","l","g","kg"];
function convert(qty, unit, target){
  if(qty == null || !unit) return {qty, unit};
  if(target === "us"){
    // Already a US unit: leave it exactly as written (1/2 cup stays 1/2 cup, not 8 tbsp).
    if(unit in ML_PER || unit in G_PER){
      if(!METRIC_UNITS.includes(unit)) return {qty, unit};
    }
    if(isVolume(unit)){
      const ml = qty * ML_PER[unit];
      if(ml >= 59) return {qty: round(ml/236.588), unit:"cup"};
      if(ml >= 14) return {qty: round(ml/14.7868), unit:"tbsp"};
      return {qty: round(ml/4.92892), unit:"tsp"};
    }
    if(isWeight(unit)){
      const g = qty * G_PER[unit];
      if(g >= 453.592) return {qty: round(g/453.592), unit:"lb"};
      return {qty: round(g/28.3495), unit:"oz"};
    }
  } else if(target === "metric"){
    if(isVolume(unit)){
      const ml = qty * ML_PER[unit];
      if(ml >= 1000) return {qty: round(ml/1000), unit:"l"};
      return {qty: round(ml), unit:"ml"};
    }
    if(isWeight(unit)){
      const g = qty * G_PER[unit];
      if(g >= 1000) return {qty: round(g/1000), unit:"kg"};
      return {qty: round(g), unit:"g"};
    }
  }
  return {qty: round(qty), unit};
}
function round(n){ if(n >= 10) return Math.round(n*10)/10; return Math.round(n*100)/100; }
// Kitchen fractions: 0.5 -> "1/2", 1.5 -> "1 1/2", 0.333 -> "1/3". Anything that isn't
// close to a common fraction falls back to a plain decimal. Metric units use decimals.
const FRACTIONS = [[0,""],[1/8,"1/8"],[1/4,"1/4"],[1/3,"1/3"],[3/8,"3/8"],[1/2,"1/2"],[5/8,"5/8"],[2/3,"2/3"],[3/4,"3/4"],[7/8,"7/8"],[1,""]];
function formatQty(n, useFractions = true){
  if(n == null || isNaN(n)) return "";
  const plain = String(Math.round(n*100)/100);
  if(!useFractions || n < 0.1) return plain;
  let whole = Math.floor(n + 1e-9);
  const rem = n - whole;
  let best = null;
  for(const f of FRACTIONS){
    const d = Math.abs(rem - f[0]);
    if(d < 0.03 && (!best || d < Math.abs(rem - best[0]))) best = f;
  }
  if(!best) return plain;
  if(best[0] === 1) whole += 1;
  if(!best[1]) return String(whole);
  return whole > 0 ? whole + " " + best[1] : best[1];
}
// Lets you type quantities the way recipes write them: 0.5, 1/2, 1 1/2, 1½
function parseQty(s){
  s = String(s || "").trim();
  if(!s) return null;
  const glyphs = {"½":0.5,"¼":0.25,"¾":0.75,"⅓":1/3,"⅔":2/3,"⅛":0.125,"⅜":0.375,"⅝":0.625,"⅞":0.875};
  s = s.replace(/[½¼¾⅓⅔⅛⅜⅝⅞]/g, g => " " + glyphs[g]);
  let total = 0;
  for(const part of s.trim().split(/\s+/)){
    let v;
    if(/^\d+\/\d+$/.test(part)){
      const [a, b] = part.split("/").map(Number);
      if(!b) return NaN;
      v = a / b;
    } else {
      v = Number(part);
    }
    if(!isFinite(v)) return NaN;
    total += v;
  }
  return total;
}
function unitText(unit, qty){
  if(unit === "cup" && qty > 1) return "cups";
  return UNIT_LABEL[unit] || "";
}
function convertTempText(text, target){
  if(!text) return text;
  if(target === "metric"){
    return text.replace(/(\d{2,3})\s?°?\s?F\b/g, (m,num)=>{ const c = Math.round((parseInt(num)-32)*5/9); return c+"°C"; });
  }
  return text.replace(/(\d{2,3})\s?°?\s?C\b/g, (m,num)=>{ const f = Math.round(parseInt(num)*9/5+32); return f+"°F"; });
}

// ---------- Add modal ----------
document.getElementById("openAddBtn").addEventListener("click", openAddWindow);
function openAddWindow(){
  // An import still running or finished-but-unsaved comes back as you left it instead of being wiped.
  if(importState === "idle") resetAddModal();
  else if(importState === "failed") importState = "idle";
  document.getElementById("addOverlay").classList.remove("hidden");
  renderImportPill();
}
document.getElementById("closeAddBtn").addEventListener("click", ()=>{
  document.getElementById("addOverlay").classList.add("hidden");
});
document.getElementById("sourceSeg").addEventListener("click", (e)=>{
  const btn = e.target.closest("button");
  if(!btn) return;
  document.querySelectorAll("#sourceSeg button").forEach(b=>b.classList.remove("active"));
  btn.classList.add("active");
  document.querySelectorAll(".pane").forEach(p=>p.classList.remove("active"));
  document.getElementById(btn.dataset.pane).classList.add("active");
  document.getElementById("parseStatus").innerHTML = "";
  document.getElementById("previewForm").classList.add("hidden");
});
function resetAddModal(){
  document.getElementById("textInput").value = "";
  document.getElementById("sourceUrlInput").value = "";
  document.getElementById("textImageInput").value = "";
  document.getElementById("textDropzoneLabel").textContent = "Click to add a photo of the finished dish";
  document.getElementById("photoInput").value = "";
  document.getElementById("photoDropzoneLabel").textContent = "Click to choose a photo — a recipe card, a cookbook page, or a finished dish";
  document.getElementById("pdfInput").value = "";
  document.getElementById("pdfDropzoneLabel").textContent = "Click to choose a PDF";
  document.getElementById("videoInput").value = "";
  document.getElementById("videoCaption").value = "";
  document.getElementById("videoDropzoneLabel").textContent = "Click to choose a video (a saved reel, a screen recording…)";
  formGenres = [];
  formComponents = [];
  document.getElementById("parseStatus").innerHTML = "";
  document.getElementById("previewForm").classList.add("hidden");
  document.querySelectorAll(".pane").forEach((p,i)=>p.classList.toggle("active", i===0));
  document.querySelectorAll("#sourceSeg button").forEach((b,i)=>b.classList.toggle("active", i===0));
  document.getElementById("sourcePickArea").classList.remove("hidden");
  document.getElementById("addModalTitle").textContent = "Add a recipe";
  document.getElementById("saveRecipeBtn").textContent = "Save to box";
  document.getElementById("cancelPreviewBtn").textContent = "Start over";
  pendingImageBlob = null;
  pendingRemoteImageUrl = null;
  editingRecipeId = null;
  importState = "idle";
  fillCategorySelect();
}
function startEditRecipe(id){
  const r = recipes.find(x=>x.id===id);
  if(!r) return;
  if(importState === "busy" || importState === "ready"){
    alert(importState === "busy"
      ? "A recipe is still being organized. Edit this one once it's done (watch the bar at the bottom)."
      : "You have an imported recipe waiting for review. Save it or press Start over first, then edit this one.");
    return;
  }
  closeDetail();
  resetAddModal();
  editingRecipeId = id;
  document.getElementById("sourcePickArea").classList.add("hidden");
  document.getElementById("addModalTitle").textContent = "Edit recipe";
  document.getElementById("saveRecipeBtn").textContent = "Save changes";
  document.getElementById("cancelPreviewBtn").textContent = "Cancel";
  document.getElementById("sourceUrlInput").value = r.sourceUrl || "";
  showPreview(normalizeRecipe(r));
  document.getElementById("addOverlay").classList.remove("hidden");
}

function wireDropzone(zoneId, inputId, labelId){
  const zone = document.getElementById(zoneId);
  const input = document.getElementById(inputId);
  zone.addEventListener("click", ()=>input.click());
  input.addEventListener("change", ()=>{
    if(input.files && input.files[0]){
      document.getElementById(labelId).textContent = input.files[0].name;
      zone.classList.add("has-file");
    }
  });
}
wireDropzone("textDropzone","textImageInput","textDropzoneLabel");
wireDropzone("photoDropzone","photoInput","photoDropzoneLabel");
wireDropzone("pdfDropzone","pdfInput","pdfDropzoneLabel");
wireDropzone("videoDropzone","videoInput","videoDropzoneLabel");

function setStatus(html){ document.getElementById("parseStatus").innerHTML = html; }
let importStartedAt = 0;
function statusLoading(msg){
  if(!editingRecipeId){
    if(importState !== "busy") importStartedAt = Date.now();
    setImportState("busy");
  }
  setStatus(`<div class="status-line"><div class="spinner"></div><span>${escapeHtml(msg)} <span class="elapsed"></span></span></div>`);
  tickElapsed();
}
// Long recipes can take a few minutes on a laptop GPU — show how long it's been so it's clearly still working.
function tickElapsed(){
  const secs = Math.round((Date.now() - importStartedAt) / 1000);
  const text = importState === "busy" && secs >= 15 ? "(" + Math.floor(secs / 60) + ":" + String(secs % 60).padStart(2, "0") + ")" : "";
  document.querySelectorAll(".elapsed").forEach(el=>{ el.textContent = text; });
}
setInterval(tickElapsed, 1000);
function statusError(msg){
  if(importState === "busy") setImportState(addWindowOpen() ? "idle" : "failed");
  setStatus(`<div class="error-line">${escapeHtml(msg)}</div>`);
}

// ----- Imports keep going when the Add window is closed -----
// idle → busy (AI working) → ready (preview waiting for you) or failed. A small bar at the bottom shows it.
let importState = "idle";
function addWindowOpen(){ return !document.getElementById("addOverlay").classList.contains("hidden"); }
function setImportState(st){ importState = st; renderImportPill(); }
function renderImportPill(){
  const pill = document.getElementById("importPill");
  const show = importState !== "idle" && !addWindowOpen();
  pill.classList.toggle("hidden", !show);
  if(!show) return;
  pill.dataset.state = importState;
  pill.innerHTML = importState === "busy"
    ? '<span class="spinner"></span><span>Organizing your recipe… you can keep browsing. <span class="elapsed"></span></span>'
    : importState === "ready"
      ? '<span>✓ Your recipe is ready to review</span><b>Open</b>'
      : '<span>Couldn\'t organize that recipe</span><b>See why</b>';
}
document.getElementById("importPill").addEventListener("click", openAddWindow);
// Any way the window closes (✕, clicking outside, Esc, saving) updates the bar.
new MutationObserver(renderImportPill).observe(document.getElementById("addOverlay"), { attributes:true, attributeFilter:["class"] });

// ---------- PDF text + thumbnail extraction ----------
// Rebuild the page's lines from the PDF's text pieces, in reading order (top to bottom, left to right).
// PDFs often store text in drawing order instead, e.g. every bold heading first, which would separate
// headings like "For the Raspberry Frosting" from the ingredients under them.
function pdfPageText(items){
  const pieces = items.filter(it=>it && typeof it.str === "string" && it.str.trim() && it.transform)
    .map(it=>({str: it.str, x: it.transform[4], y: it.transform[5], w: it.width || 0, h: Math.abs(it.transform[3]) || it.height || 10}));
  pieces.sort((a,b)=> (b.y - a.y) || (a.x - b.x));
  const lines = [];
  for(const p of pieces){
    const line = lines.find(l=>Math.abs(l.y - p.y) <= Math.max(2, Math.min(l.h, p.h) * 0.4));
    if(line) line.pieces.push(p); else lines.push({y: p.y, h: p.h, pieces: [p]});
  }
  lines.sort((a,b)=>b.y - a.y);
  return lines.map(l=>{
    l.pieces.sort((a,b)=>a.x - b.x);
    let out = "", end = null;
    for(const p of l.pieces){
      if(end !== null && p.x - end > 1 && !/\s$/.test(out) && !/^\s/.test(p.str)) out += " ";
      out += p.str; end = p.x + p.w;
    }
    return out.trim();
  }).join("\n");
}
async function extractPdf(file){
  const buf = await file.arrayBuffer();
  const pdf = await pdfjsLib.getDocument({data: buf}).promise;
  let text = "";
  const pageCount = Math.min(pdf.numPages, 5);
  for(let i=1;i<=pageCount;i++){
    const page = await pdf.getPage(i);
    const content = await page.getTextContent();
    text += pdfPageText(content.items) + "\n";
  }
  const page1 = await pdf.getPage(1);
  const viewport = page1.getViewport({scale: 1.0});
  const targetWidth = 500;
  const scale = targetWidth / viewport.width;
  const scaledViewport = page1.getViewport({scale});
  const canvas = document.createElement("canvas");
  canvas.width = scaledViewport.width;
  canvas.height = scaledViewport.height;
  const ctx = canvas.getContext("2d");
  await page1.render({canvasContext: ctx, viewport: scaledViewport}).promise;
  const blob = await new Promise(res=>canvas.toBlob(res, "image/jpeg", 0.72));
  return {text: text.trim(), thumbBlob: blob};
}

// ---------- Parse flows ----------
document.getElementById("importUrlBtn").addEventListener("click", async ()=>{
  const url = document.getElementById("sourceUrlInput").value.trim();
  if(!url){ statusError("Paste a recipe link first."); return; }
  if(!localServer){
    if(!/^https?:\/\/\S+$/i.test(url)){ statusError("That doesn't look like a web link — it should start with https://"); return; }
    return enqueueImport({ kind:"url", source_url: url }, document.getElementById("textImageInput").files[0] || null, document.getElementById("importUrlBtn"));
  }
  const isInsta = /^https?:\/\/([\w-]+\.)?(instagram\.com|instagr\.am)\//i.test(url);
  statusLoading(isInsta ? "Reading the Instagram post… if the amounts aren't written down I'll watch the video, which can take a few minutes." : "Fetching the page and reading the recipe…");
  try{
    const data = await fetchJson("/api/ai/import-url", {
      method:"POST", headers:{"Content-Type":"application/json"}, body: JSON.stringify({url})
    });
    // A photo you picked yourself wins over the one found on the page.
    pendingImageBlob = document.getElementById("textImageInput").files[0] || null;
    pendingRemoteImageUrl = pendingImageBlob ? null : (data.imageUrl || null);
    const imported = normalizeRecipe(data.recipe);
    imported._warnings = data.warnings || [];
    showPreview(imported);
    setStatus("");
  }catch(e){ statusError(aiErrorMessage(e)); }
});

document.getElementById("parseTextBtn").addEventListener("click", async ()=>{
  const text = document.getElementById("textInput").value.trim();
  if(!text){ statusError("Paste some recipe text first."); return; }
  const file = document.getElementById("textImageInput").files[0] || null;
  if(!localServer){
    const src = document.getElementById("sourceUrlInput").value.trim();
    return enqueueImport({ kind:"text", text_content: text.slice(0, 60000), source_url: /^https?:\/\//i.test(src) ? src : null }, file, document.getElementById("parseTextBtn"));
  }
  pendingImageBlob = file;
  pendingRemoteImageUrl = null;
  statusLoading("Organizing your recipe…");
  try{
    const data = await fetchJson("/api/ai/parse-text", {
      method:"POST", headers:{"Content-Type":"application/json"}, body: JSON.stringify({text})
    });
    showPreview(normalizeRecipe(data));
    setStatus("");
  }catch(e){ statusError(aiErrorMessage(e)); }
});

document.getElementById("parseVideoBtn").addEventListener("click", async ()=>{
  const file = document.getElementById("videoInput").files[0];
  if(!file){ statusError("Choose a video first."); return; }
  const btn = document.getElementById("parseVideoBtn");
  btn.disabled = true;
  statusLoading("Watching the video… this can take a few minutes on a local model.");
  try{
    const fd = new FormData();
    fd.append("caption", document.getElementById("videoCaption").value.trim());
    fd.append("video", file);
    const data = await fetchJson("/api/ai/parse-video", {method:"POST", body: fd});
    pendingImageBlob = null; pendingRemoteImageUrl = null;
    if(data.thumbnail){ try{ pendingImageBlob = await (await fetch(data.thumbnail)).blob(); }catch(e){ pendingImageBlob = null; } }
    const parsed = normalizeRecipe(data.recipe);
    parsed._warnings = data.warnings || [];
    showPreview(parsed);
    setStatus("");
  }catch(e){ statusError(aiErrorMessage(e)); }
  finally{ btn.disabled = false; }
});

document.getElementById("parsePhotoBtn").addEventListener("click", async ()=>{
  const file = document.getElementById("photoInput").files[0];
  if(!file){ statusError("Choose a photo first."); return; }
  if(!localServer) return enqueueImport({ kind:"photo" }, file, document.getElementById("parsePhotoBtn"));
  statusLoading("Looking at the photo…");
  try{
    const fd = new FormData();
    fd.append("image", file);
    const data = await fetchJson("/api/ai/parse-image", {method:"POST", body: fd});
    if(data && data.noRecipeFound){
      renderDishGuess(data, file);
      return;
    }
    pendingImageBlob = file;
    showPreview(normalizeRecipe(data));
    setStatus("");
  }catch(e){ statusError(aiErrorMessage(e)); }
});

function renderDishGuess(data, originalFile){
  if(importState === "busy") setImportState("ready");   // waiting on you to pick what to do
  const q = encodeURIComponent((data.suggestedSearch || data.dishGuess || "") + " recipe");
  setStatus(`<div class="status-line" style="flex-direction:column; align-items:flex-start; gap:10px;">
    <div>No recipe text found in that photo — looks like <strong>${escapeHtml(data.dishGuess||"a dish")}</strong>.</div>
    <div style="display:flex; gap:8px; flex-wrap:wrap;">
      <a class="btn-ghost" href="https://www.google.com/search?q=${q}" target="_blank" rel="noopener">Search the web →</a>
      <button class="btn-ghost" id="genAiRecipeBtn" type="button">Generate a starting-point recipe</button>
    </div>
  </div>`);
  const btn = document.getElementById("genAiRecipeBtn");
  if(btn) btn.addEventListener("click", async ()=>{
    statusLoading("Drafting a starting-point recipe…");
    try{
      const recipe = await fetchJson("/api/ai/dish-recipe", {
        method:"POST", headers:{"Content-Type":"application/json"}, body: JSON.stringify({dishName: data.dishGuess||"the dish"})
      });
      pendingImageBlob = originalFile;
      showPreview(normalizeRecipe(recipe));
      setStatus("");
    }catch(e){ statusError(aiErrorMessage(e)); }
  });
}

document.getElementById("parsePdfBtn").addEventListener("click", async ()=>{
  const file = document.getElementById("pdfInput").files[0];
  if(!file){ statusError("Choose a PDF first."); return; }
  statusLoading("Reading the PDF…");
  try{
    const {text, thumbBlob} = await extractPdf(file);
    if(!text || text.length < 20){
      statusError("Couldn't find readable text in that PDF — try pasting the recipe text instead.");
      return;
    }
    if(!localServer) return enqueueImport({ kind:"text", text_content: text.slice(0, 60000) }, thumbBlob, document.getElementById("parsePdfBtn"));
    pendingImageBlob = thumbBlob;
    statusLoading("Organizing the recipe…");
    const data = await fetchJson("/api/ai/parse-text", {
      method:"POST", headers:{"Content-Type":"application/json"}, body: JSON.stringify({text})
    });
    showPreview(normalizeRecipe(data));
    setStatus("");
  }catch(e){ statusError(aiErrorMessage(e) || "Couldn't read that PDF. Try a different file, or paste the text instead."); }
});

document.getElementById("manualRecipeBtn").addEventListener("click", ()=>{
  pendingImageBlob = document.getElementById("textImageInput").files[0] || null;
  pendingRemoteImageUrl = null;
  setStatus("");
  showPreview(normalizeRecipe({}));
  document.getElementById("pTitle").value = "";
  document.getElementById("pTitle").focus();
});

function aiErrorMessage(e){
  if(e && (e.code === "no_vision_model" || e.code === "ollama_unreachable")) return e.message;
  return (e && e.message) ? e.message : "Something went wrong — try again.";
}

// ---------- Normalize + preview form ----------
// Times: turn an ISO duration like "PT3H30M" into "3 hrs 30 mins"; hide unbelievable ones.
function cleanTimeText(t){
  const s = String(t||"").trim();
  const m = s.match(/^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?)?$/i);
  if(!/^P[\dDTHMS.\-]*$/i.test(s) || s.length < 3) return s;
  if(!m || (!m[1] && !m[2] && !m[3] && !m[4])) return "";
  const total = (+m[1]||0)*1440 + (+m[2]||0)*60 + (+m[3]||0) + Math.round((+m[4]||0)/60);
  if(total <= 0 || total > 14*1440) return "";
  const d = Math.floor(total/1440), h = Math.floor((total%1440)/60), mi = total%60, bits = [];
  if(d) bits.push(d + (d===1 ? " day" : " days"));
  if(h) bits.push(h + (h===1 ? " hr" : " hrs"));
  if(mi) bits.push(mi + (mi===1 ? " min" : " mins"));
  return bits.join(" ");
}

// Sub-sections: a recipe's ingredient and step lists can hold heading entries like {section:"Crumble topping"}.
// Everything after a heading (until the next one) belongs to that part of the recipe.
function isSection(x){ return !!x && typeof x === "object" && typeof x.section === "string"; }
function sectionText(x){ return String(x.section||"").trim().slice(0,60); }
function onlyIngredients(list){ return (list||[]).filter(i=>!isSection(i)); }

function normalizeRecipe(data){
  data = data || {};
  const ingredients = Array.isArray(data.ingredients) ? data.ingredients.filter(i=>i && typeof i==="object").map(i=> isSection(i) ? {section: sectionText(i)} : ({
    quantity: (typeof i.quantity === "number") ? i.quantity : null,
    unit: UNIT_LABEL.hasOwnProperty(i.unit) ? i.unit : null,
    estimated: !!i.estimated && typeof i.quantity === "number",
    name: String(i.name||"").trim(),
    raw: String(i.raw||i.name||"").trim()
  })) : [];
  const instructions = Array.isArray(data.instructions) ? data.instructions.map(s=> isSection(s) ? {section: sectionText(s)} : String(s==null?"":s).trim()).filter(s=> isSection(s) ? s.section : s) : [];
  return {
    title: String(data.title||"").trim() || "Untitled recipe",
    servings: String(data.servings||"").trim(),
    totalTime: cleanTimeText(data.totalTime),
    components: (Array.isArray(data.components) ? data.components : []).filter(c=>c && typeof c.id==="string").map(c=>({id:c.id, label:String(c.label||"").slice(0,30)})).slice(0,12),
    genres: (Array.isArray(data.genres) ? data.genres : []).map(g=>String(g||"").trim().slice(0,30)).filter(Boolean)
      .filter(g=>!genreList || allGenres().some(x=>x.toLowerCase()===g.toLowerCase())).slice(0,12),
    calories: (Number.isFinite(Number(data.calories)) && data.calories!==null && data.calories!=="" && Number(data.calories)>=0) ? Math.round(Number(data.calories)) : null,
    caloriesEstimated: !!data.caloriesEstimated,
    category: categories.includes(data.category) ? data.category : (DEFAULT_CATEGORIES.includes(data.category) ? data.category : "Other"),
    ingredients: ingredients.length ? ingredients : [{quantity:null, unit:null, name:"", raw:""}],
    instructions: instructions.length ? instructions : [""],
    notes: String(data.notes||"").trim()
  };
}

// ---------- Calories ----------
// ---------- Photos in the add/edit form ----------
// Each item: {path, url} (already saved), {blob, url} (new upload) or {remote, url} (photo found on an imported page).
// The first photo is the cover.
const MAX_PHOTOS = 12;
let formPhotos = [];
let removedPhotoPaths = [];
function renderFormPhotos(){
  const wrap = document.getElementById("formPhotos");
  if(!wrap) return;
  wrap.innerHTML = formPhotos.map((ph,i)=>`
    <div class="fp-item ${i===0?"cover":""}" data-i="${i}">
      <img src="${escapeAttr(ph.url)}" alt="">
      ${i===0 ? '<span class="fp-badge">Cover</span>' : '<button type="button" class="fp-cover" data-act="cover" title="Use as cover">★ Cover</button>'}
      <button type="button" class="fp-remove" data-act="remove" title="Remove photo">✕</button>
    </div>`).join("") +
    (formPhotos.length < MAX_PHOTOS ? `<button type="button" class="fp-add" id="fpAddBtn"><span>＋</span>Add photos</button>` : "");
}
function addFormPhotoFiles(files){
  Array.from(files||[]).forEach(f=>{
    if(formPhotos.length >= MAX_PHOTOS) return;
    if(!PHOTO_TYPES.includes((f.type||"").toLowerCase())) return;
    formPhotos.push({ blob: f, url: URL.createObjectURL(f) });
  });
  renderFormPhotos();
}
document.getElementById("formPhotos").addEventListener("click", (e)=>{
  if(e.target.closest("#fpAddBtn")){ document.getElementById("formPhotoInput").click(); return; }
  const b = e.target.closest("[data-act]");
  if(!b) return;
  const i = +b.closest(".fp-item").dataset.i;
  if(b.dataset.act === "remove"){
    const [ph] = formPhotos.splice(i,1);
    if(ph.path) removedPhotoPaths.push(ph.path);
  } else if(b.dataset.act === "cover"){
    const [ph] = formPhotos.splice(i,1);
    formPhotos.unshift(ph);
  }
  renderFormPhotos();
});
document.getElementById("formPhotoInput").addEventListener("change", (e)=>{
  addFormPhotoFiles(e.target.files);
  e.target.value = "";
});
// Upload new photos and return the ordered list of storage paths. Newly uploaded paths are pushed into `uploaded`.
async function saveFormPhotos(recipeId, uploaded){
  const paths = [];
  for(const ph of formPhotos){
    if(ph.path){ paths.push(ph.path); continue; }
    let blob = ph.blob;
    if(!blob && ph.remote){
      try{ blob = await downloadRemoteImage(ph.remote); }catch(e){ continue; }  // a page's photo is optional
    }
    if(!blob) continue;
    try{
      const path = await uploadPhoto(recipeId, blob);
      uploaded.push(path); paths.push(path);
    }catch(e){ if(ph.blob) throw e; }   // a photo you chose must work; a page's photo can be skipped
  }
  return paths;
}

let calEstimated = false;
let calSourceNote = "";
function readCalories(){
  const v = document.getElementById("pCalories").value.trim();
  if(v==="") return null;
  const n = Math.round(Number(v));
  return (Number.isFinite(n) && n>=0 && n<=20000) ? n : null;
}
function updateCalHint(){
  const el = document.getElementById("calHint");
  if(!el) return;
  const has = readCalories()!==null;
  el.textContent = !has ? "Leave blank and we'll estimate it when you save."
    : (calEstimated ? (calSourceNote || "Estimate — edit it if you know the real number.") : "");
}
document.getElementById("pCalories").addEventListener("input", ()=>{ calEstimated = false; updateCalHint(); });
async function estimateCalories(fields, timeoutMs){
  const ctrl = new AbortController();
  const timer = setTimeout(()=>ctrl.abort(), timeoutMs||90000);
  try{
    const data = await fetchJson("/api/ai/estimate-calories", {
      method:"POST", headers:{"Content-Type":"application/json"}, signal: ctrl.signal,
      body: JSON.stringify({title: fields.title, servings: fields.servings,
        ingredients: onlyIngredients(fields.ingredients).map(i=>({quantity:i.quantity, unit:i.unit, name:i.name, raw:i.raw||i.name}))})
    });
    const n = Math.round(Number(data && data.caloriesPerServing));
    if(!(Number.isFinite(n) && n>0 && n<=5000)) return null;
    calSourceNote = data.source === "usda"
      ? "Estimated from USDA nutrition data" + (data.skipped && data.skipped.length ? ` (couldn't match: ${data.skipped.slice(0,4).join(", ")}${data.skipped.length>4?"…":""})` : "") + " — edit it if you know the real number."
      : "AI estimate — edit it if you know the real number.";
    return n;
  } finally { clearTimeout(timer); }
}
document.getElementById("estimateCalBtn").addEventListener("click", async ()=>{
  const btn = document.getElementById("estimateCalBtn");
  const fields = readRecipeForm();
  if(!onlyIngredients(fields.ingredients).length){ document.getElementById("calHint").textContent = "Add some ingredients first."; return; }
  btn.disabled = true; btn.textContent = "Estimating…";
  try{
    const n = await estimateCalories(fields);
    if(n===null) throw new Error("no estimate");
    document.getElementById("pCalories").value = n; calEstimated = true; updateCalHint();
  }catch(e){
    document.getElementById("calHint").textContent = "Couldn't get an estimate — is Ollama running? You can type a number instead.";
  }finally{ btn.disabled = false; btn.textContent = "✨ Estimate"; }
});

function showPreview(recipe){
  if(!editingRecipeId && importState === "busy") setImportState("ready");
  fillCategorySelect();
  removedPhotoPaths = [];
  const editing = editingRecipeId ? recipes.find(x=>x.id===editingRecipeId) : null;
  if(editing){
    formPhotos = [];
    if(editing.imagePath) formPhotos.push({ path: editing.imagePath, url: editing.imageUrl || "" });
    (editing.photoPaths||[]).forEach((p,i)=>formPhotos.push({ path: p, url: (editing.photoUrls||[])[i] || "" }));
  } else if(pendingImageBlob){
    formPhotos = [{ blob: pendingImageBlob, url: URL.createObjectURL(pendingImageBlob) }];
  } else if(pendingRemoteImageUrl){
    formPhotos = [{ remote: pendingRemoteImageUrl, url: pendingRemoteImageUrl }];
  } else formPhotos = [];
  renderFormPhotos();
  document.getElementById("pTitle").value = recipe.title;
  document.getElementById("pCategory").value = recipe.category;
  document.getElementById("pServings").value = recipe.servings;
  document.getElementById("pTime").value = recipe.totalTime;
  formGenres = (recipe.genres||[]).slice();
  renderGenreChips();
  formComponents = (recipe.components||[]).map(c=>({id:c.id, label:c.label||""}));
  renderComponentForm();
  const anyEst = (recipe.ingredients||[]).some(i=>i.estimated);
  const noteEl = document.getElementById("importNote");
  const notes = [];
  if(anyEst) notes.push("Amounts marked with a dashed box and ~ were estimated from the video — please check them.");
  (recipe._warnings||[]).forEach(w=>notes.push(w));
  noteEl.textContent = notes.join(" ");
  noteEl.classList.toggle("hidden", !notes.length);
  document.getElementById("pCalories").value = (recipe.calories==null ? "" : recipe.calories);
  calEstimated = !!recipe.caloriesEstimated;
  updateCalHint();
  document.getElementById("pNotes").value = recipe.notes;
  renderIngRows(recipe.ingredients);
  renderStepRows(recipe.instructions);
  document.getElementById("previewForm").classList.remove("hidden");
  document.getElementById("previewForm").scrollIntoView({behavior:"smooth", block:"nearest"});
}
function renderIngRows(list){
  const wrap = document.getElementById("ingRows");
  wrap.innerHTML = "";
  list.forEach(ing=>addIngRow(ing));
}
// The amount lives in its own boxes, so the description should not repeat it.
// Strips a leading bullet, amount and unit word, plus a leading "(113 grams)" style equivalent.
const UNIT_WORDS = "cups?|c|tablespoons?|tbsps?|tbs|teaspoons?|tsps?|fluid ounces?|fl\\.? ?oz|ounces?|oz|pounds?|lbs?|grams?|g|kilograms?|kg|milliliters?|millilitres?|ml|liters?|litres?|l|pinch(?:es)?";
const LEAD_AMOUNT_RE = new RegExp("^(?:\\d+\\s+\\d+\\/\\d+|\\d+\\/\\d+|\\d+(?:\\.\\d+)?\\s*[½¼¾⅓⅔⅛⅜⅝⅞]?|[½¼¾⅓⅔⅛⅜⅝⅞])\\s*(?:(?:" + UNIT_WORDS + ")\\b\\.?)?\\s*", "i");
const LEAD_PAREN_RE = new RegExp("^\\(\\s*[\\d½¼¾⅓⅔⅛⅜⅝⅞][^)]*\\b(?:" + UNIT_WORDS + ")\\b[^)]*\\)\\s*", "i");
function ingredientLabel(ing){
  let text = String((ing && ((ing.name && ing.name !== ing.raw) ? ing.name : (ing.raw || ing.name))) || "").trim().replace(/^[-•*]\s*/, "");
  if(ing && ing.quantity != null){
    const stripped = text.replace(LEAD_AMOUNT_RE, "").replace(LEAD_PAREN_RE, "").replace(/^(?:of\s+)/i, "").trim();
    if(stripped) text = stripped;
  }
  return text;
}

function roundEstimate(q){
  const step = q < 1 ? 0.125 : q < 10 ? 0.25 : q < 50 ? 1 : 5;
  return Math.max(step, Math.round(q/step)*step);
}

// A heading row in the editor. The arrows move the heading up or down past other rows,
// which changes which ingredients or steps fall under it.
// Drag to reorder: grab a row by its ⠿ handle (mouse or finger) and move it up or down.
// Works for ingredients, steps and sub-section headings alike; moving a heading changes which rows fall under it.
function makeSortable(list, onDrop){
  let dragRow = null, lastY = 0, scroller = null, timer = null;
  function placeAt(y){
    const others = Array.from(list.children).filter(r=>r!==dragRow);
    const before = others.find(r=>{ const b = r.getBoundingClientRect(); return y < b.top + b.height/2; });
    if(before){ if(dragRow.nextElementSibling !== before) list.insertBefore(dragRow, before); }
    else if(list.lastElementChild !== dragRow) list.appendChild(dragRow);
  }
  function autoScroll(){
    if(!dragRow || !scroller) return;
    const b = scroller.getBoundingClientRect();
    const step = lastY < b.top + 50 ? -14 : lastY > b.bottom - 50 ? 14 : 0;
    if(step){ scroller.scrollTop += step; placeAt(lastY); }
  }
  function end(){
    if(!dragRow) return;
    dragRow.classList.remove("dragging"); list.classList.remove("is-sorting");
    dragRow = null; clearInterval(timer);
    window.removeEventListener("pointermove", move); window.removeEventListener("pointerup", end); window.removeEventListener("pointercancel", end);
    onDrop();
  }
  function move(e){ if(!dragRow) return; e.preventDefault(); lastY = e.clientY; placeAt(lastY); }
  list.addEventListener("pointerdown", (e)=>{
    const handle = e.target.closest(".drag-handle");
    if(!handle || e.button > 0) return;
    const row = handle.closest(".ing-row, .step-row, .section-row");
    if(!row || row.parentNode !== list) return;
    e.preventDefault();
    if(document.activeElement && document.activeElement.blur) document.activeElement.blur();
    dragRow = row; lastY = e.clientY;
    scroller = list.closest(".modal");
    row.classList.add("dragging"); list.classList.add("is-sorting");
    timer = setInterval(autoScroll, 30);
    window.addEventListener("pointermove", move, {passive:false});
    window.addEventListener("pointerup", end); window.addEventListener("pointercancel", end);
  });
}
makeSortable(document.getElementById("ingRows"), ()=>{});
makeSortable(document.getElementById("stepRows"), ()=>renumberSteps());

function sectionRow(text, onChange){
  const row = document.createElement("div");
  row.className = "section-row";
  row.innerHTML = `<span class="drag-handle" title="Drag to move" aria-hidden="true">⠿</span><input type="text" class="section-input" maxlength="60" placeholder="Sub-section name, e.g. Crumble topping" value="${escapeAttr(text||"")}">
    <button type="button" class="ing-remove" title="Remove sub-section">✕</button>`;
  row.querySelector(".ing-remove").addEventListener("click", ()=>{ row.remove(); onChange(); });
  return row;
}
function addIngSectionRow(text, focus){
  const row = sectionRow(text, ()=>{});
  document.getElementById("ingRows").appendChild(row);
  if(focus) row.querySelector("input").focus();
}
document.getElementById("addIngSectionBtn").addEventListener("click", ()=>addIngSectionRow("", true));
function addStepSectionRow(text, focus){
  const row = sectionRow(text, renumberSteps);
  document.getElementById("stepRows").appendChild(row);
  renumberSteps();
  if(focus) row.querySelector("input").focus();
}
document.getElementById("addStepSectionBtn").addEventListener("click", ()=>addStepSectionRow("", true));

function addIngRow(ing){
  if(isSection(ing)) return addIngSectionRow(sectionText(ing));
  ing = ing || {quantity:null, unit:null, name:"", raw:""};
  const row = document.createElement("div");
  row.className = "ing-row";
  const unitOptions = ["", "cup","tbsp","tsp","fl_oz","oz","lb","g","kg","ml","l","pinch","count"]
    .map(u=>`<option value="${u}" ${u===(ing.unit||"")?"selected":""}>${u===""?"—":UNIT_LABEL[u]||u}</option>`).join("");
  row.innerHTML = `
    <span class="drag-handle" title="Drag to move" aria-hidden="true">⠿</span>
    <input type="text" class="ing-qty-input ${ing.estimated?"est":""}" ${ing.estimated?'title="Estimated from the video — check this amount"':""} value="${ing.quantity!=null?escapeAttr(formatQty(ing.quantity, !METRIC_UNITS.includes(ing.unit))):""}" placeholder="qty">
    <select class="ing-unit-input">${unitOptions}</select>
    <input type="text" class="ing-name-input" value="${escapeAttr(ingredientLabel(ing))}" placeholder="ingredient">
    <button type="button" class="ing-remove" title="Remove">✕</button>
  `;
  row.dataset.estimated = ing.estimated ? "1" : "";
  row.querySelector(".ing-qty-input").addEventListener("input", (e)=>{ row.dataset.estimated = ""; e.target.classList.remove("est"); e.target.removeAttribute("title"); });
  row.querySelector(".ing-remove").addEventListener("click", ()=>row.remove());
  document.getElementById("ingRows").appendChild(row);
}
document.getElementById("addIngRowBtn").addEventListener("click", ()=>addIngRow());

function renderStepRows(list){
  const wrap = document.getElementById("stepRows");
  wrap.innerHTML = "";
  list.forEach(s=>addStepRow(s));
}
function addStepRow(text){
  if(isSection(text)) return addStepSectionRow(sectionText(text));
  const wrap = document.getElementById("stepRows");
  const row = document.createElement("div");
  row.className = "step-row";
  const num = wrap.children.length + 1;
  row.innerHTML = `<span class="drag-handle" title="Drag to move" aria-hidden="true">⠿</span><div class="step-num">${num}</div><textarea>${escapeHtml(text||"")}</textarea><button type="button" class="ing-remove step-remove" title="Remove step">✕</button>`;
  row.querySelector(".step-remove").addEventListener("click", ()=>{ row.remove(); renumberSteps(); });
  wrap.appendChild(row);
  renumberSteps();
}
function renumberSteps(){
  let n = 0;
  document.querySelectorAll("#stepRows > div").forEach(row=>{
    if(row.classList.contains("section-row")) n = 0;
    else row.querySelector(".step-num").textContent = ++n;
  });
}
document.getElementById("addStepRowBtn").addEventListener("click", ()=>addStepRow(""));

document.getElementById("cancelPreviewBtn").addEventListener("click", ()=>{
  if(editingRecipeId){
    document.getElementById("addOverlay").classList.add("hidden");
    editingRecipeId = null;
    return;
  }
  document.getElementById("previewForm").classList.add("hidden");
  pendingImageBlob = null;
  pendingRemoteImageUrl = null;
  setImportState("idle");
});

document.getElementById("saveRecipeBtn").addEventListener("click", saveRecipe);
// Ctrl+S / Cmd+S saves while the recipe form is open.
document.addEventListener("keydown", (e)=>{
  if((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s" && addWindowOpen()
     && !document.getElementById("previewForm").classList.contains("hidden")){
    e.preventDefault();
    if(!document.getElementById("saveRecipeBtn").disabled) saveRecipe();
  }
});

function readRecipeForm(){
  const ingredients = Array.from(document.querySelectorAll("#ingRows > div")).map(row=>{
    if(row.classList.contains("section-row")){
      const t = row.querySelector(".section-input").value.trim().slice(0,60);
      return t ? {section: t} : null;
    }
    const qtyRaw = row.querySelector(".ing-qty-input").value.trim();
    const unit = row.querySelector(".ing-unit-input").value || null;
    const raw = row.querySelector(".ing-name-input").value.trim();
    const qty = parseQty(qtyRaw);
    // Something like "2-3" can't be a single number, so keep it in the ingredient text instead of losing it.
    if(Number.isNaN(qty)) return {quantity: null, unit: null, raw: (qtyRaw + " " + raw).trim(), name: (qtyRaw + " " + raw).trim()};
    return {quantity: qty, unit, raw, name: raw, estimated: row.dataset.estimated==="1" && qty!==null};
  }).filter(i=>i && (i.section || i.raw));
  const instructions = Array.from(document.querySelectorAll("#stepRows > div")).map(row=>{
    if(row.classList.contains("section-row")){
      const t = row.querySelector(".section-input").value.trim().slice(0,60);
      return t ? {section: t} : null;
    }
    return row.querySelector("textarea").value.trim();
  }).filter(Boolean);

  return {
    title: document.getElementById("pTitle").value.trim() || "Untitled recipe",
    category: document.getElementById("pCategory").value || "Other",
    servings: document.getElementById("pServings").value.trim(),
    total_time: document.getElementById("pTime").value.trim(),
    genres: formGenres.slice(0,12),
    components: formComponents.map(c=>({id:c.id, label:String(c.label||"").trim().slice(0,30)})).slice(0,12),
    calories: readCalories(),
    calories_estimated: readCalories()!==null && calEstimated,
    ingredients,
    instructions,
    notes: document.getElementById("pNotes").value.trim(),
    source_url: document.getElementById("sourceUrlInput").value.trim() || null
  };
}

async function saveRecipe(){
  const btn = document.getElementById("saveRecipeBtn");
  const idleLabel = editingRecipeId ? "Save changes" : "Save to box";
  btn.disabled = true; btn.textContent = "Saving…";
  try{
    const fields = readRecipeForm();
    if(localServer && fields.calories===null && fields.ingredients.length){
      btn.textContent = "Estimating calories…";
      try{
        const n = await estimateCalories(fields, 60000);
        if(n!==null){ fields.calories = n; fields.calories_estimated = true; }
      }catch(e){ /* AI unavailable — save without calories */ }
      btn.textContent = "Saving…";
    }

    const uploaded = [];
    if(editingRecipeId){
      if(formPhotos.some(p=>!p.path)) btn.textContent = "Uploading photos…";
      let paths;
      try{ paths = await saveFormPhotos(editingRecipeId, uploaded); }
      catch(e){ for(const p of uploaded) await removePhoto(p); throw e; }
      btn.textContent = "Saving…";
      const { data, error } = await sb.from("recipes")
        .update({ ...fields, image_path: paths[0] || null, photos: paths.slice(1) })
        .eq("id", editingRecipeId).select().single();
      if(error){ for(const p of uploaded) await removePhoto(p); throw error; }
      for(const p of removedPhotoPaths) await removePhoto(p);
      removedPhotoPaths = [];
      const idx = recipes.findIndex(x=>x.id===editingRecipeId);
      if(idx !== -1){
        const updated = toApp(data);
        await signPhotoUrls([updated]);
        recipes[idx] = updated;
      }
    } else {
      const id = crypto.randomUUID();
      if(formPhotos.length) btn.textContent = "Uploading photos…";
      let paths;
      try{ paths = await saveFormPhotos(id, uploaded); }
      catch(e){ for(const p of uploaded) await removePhoto(p); throw e; }
      btn.textContent = "Saving…";
      const { data, error } = await sb.from("recipes").insert({ id, ...fields, image_path: paths[0] || null, photos: paths.slice(1) }).select().single();
      if(error){ for(const p of uploaded) await removePhoto(p); throw error; }
      const created = toApp(data);
      await signPhotoUrls([created]);
      recipes.unshift(created);
      const parentId = document.getElementById("useInPicker").value;
      if(parentId) await attachAsComponent(parentId, id);
    }
    editingRecipeId = null;
    importState = "idle";
    document.getElementById("addOverlay").classList.add("hidden");
    renderTabs(); renderGrid();
  }catch(e){
    statusError("Couldn't save that recipe — " + ((e && e.message) ? e.message : "try again."));
  }finally{
    btn.disabled = false; btn.textContent = idleLabel;
  }
}

// ---------- Detail view ----------
// ---------- Sub-recipes ----------
// Does recipe `fromId` contain `targetId` somewhere in its parts? (used to stop loops like A -> B -> A)
function reaches(fromId, targetId, seen){
  seen = seen || new Set();
  if(fromId === targetId) return true;
  if(seen.has(fromId)) return false;
  seen.add(fromId);
  const r = recipes.find(x=>x.id===fromId);
  return !!r && (r.components||[]).some(c=>reaches(c.id, targetId, seen));
}
function attachableRecipes(){
  const attached = new Set(formComponents.map(c=>c.id));
  return recipes.filter(r=>r.id!==editingRecipeId && !attached.has(r.id) && !(editingRecipeId && reaches(r.id, editingRecipeId)))
                .slice().sort((a,b)=>(a.title||"").localeCompare(b.title||""));
}
function renderComponentForm(){
  const rows = document.getElementById("componentRows");
  rows.innerHTML = formComponents.map((c,i)=>{
    const rec = recipes.find(x=>x.id===c.id);
    return `<div class="comp-row" data-i="${i}">
      <span class="comp-title">${escapeHtml(rec ? rec.title : "(recipe no longer exists)")}</span>
      <input class="comp-label" maxlength="30" placeholder="Label, e.g. Filling (optional)" value="${escapeAttr(c.label||"")}">
      <button type="button" class="comp-btn" data-act="up" title="Move up" ${i===0?"disabled":""}>↑</button>
      <button type="button" class="comp-btn" data-act="down" title="Move down" ${i===formComponents.length-1?"disabled":""}>↓</button>
      <button type="button" class="comp-btn" data-act="remove" title="Remove">✕</button>
    </div>`;
  }).join("");
  const opts = attachableRecipes();
  const picker = document.getElementById("componentPicker");
  picker.innerHTML = `<option value="">${opts.length ? "Choose a recipe to attach…" : "No other recipes to attach yet"}</option>` +
    opts.map(r=>`<option value="${escapeAttr(r.id)}">${escapeHtml(r.title||"Untitled")}</option>`).join("");
  document.getElementById("addComponentBtn").disabled = !opts.length || formComponents.length >= 12;
  // "add this as a part of…" only makes sense for a brand-new recipe
  const useIn = document.getElementById("useInField");
  useIn.classList.toggle("hidden", !!editingRecipeId || !recipes.length);
  const up = document.getElementById("useInPicker");
  const keep = up.value;
  up.innerHTML = `<option value="">— none —</option>` + recipes.slice().sort((a,b)=>(a.title||"").localeCompare(b.title||""))
    .map(r=>`<option value="${escapeAttr(r.id)}">${escapeHtml(r.title||"Untitled")}</option>`).join("");
  up.value = keep && recipes.some(r=>r.id===keep) ? keep : "";
}
document.getElementById("componentRows").addEventListener("click", (e)=>{
  const b = e.target.closest("[data-act]"); if(!b) return;
  const i = Number(b.closest(".comp-row").dataset.i);
  if(b.dataset.act==="remove") formComponents.splice(i,1);
  else if(b.dataset.act==="up" && i>0) [formComponents[i-1], formComponents[i]] = [formComponents[i], formComponents[i-1]];
  else if(b.dataset.act==="down" && i<formComponents.length-1) [formComponents[i+1], formComponents[i]] = [formComponents[i], formComponents[i+1]];
  renderComponentForm();
});
document.getElementById("componentRows").addEventListener("input", (e)=>{
  if(!e.target.classList.contains("comp-label")) return;
  const i = Number(e.target.closest(".comp-row").dataset.i);
  if(formComponents[i]) formComponents[i].label = e.target.value;
});
document.getElementById("addComponentBtn").addEventListener("click", ()=>{
  const id = document.getElementById("componentPicker").value;
  if(!id || formComponents.length >= 12) return;
  formComponents.push({id, label:""});
  renderComponentForm();
});

// Adding a new recipe as a part of an existing one: attach it to that recipe once the new one is saved.
async function attachAsComponent(parentId, childId){
  const parent = recipes.find(x=>x.id===parentId);
  if(!parent) return;
  const comps = (parent.components||[]).slice();
  if(comps.some(c=>c.id===childId) || comps.length >= 12 || reaches(childId, parentId)) return;
  comps.push({id:childId, label:""});
  const { error } = await sb.from("recipes").update({components: comps}).eq("id", parentId);
  if(error){ alert(`Saved, but couldn't attach it to "${parent.title}": ${error.message}`); return; }
  parent.components = comps;
}

// Grouped display: each attached recipe appears as its own block under the main one.
// "4" -> "4 servings", but "2 cups" or "1 loaf" stay as written
function servingsText(s){
  s = String(s).trim();
  return /^\d+(\s*[-–]\s*\d+)?$/.test(s) ? s + " servings" : s;
}
// With sub-sections, each part becomes its own group (heading + its own list), so the print view
// can lay out every part in two columns under a full-width heading.
function buildIngHtml(r){
  const list = r.ingredients||[];
  if(!list.some(isSection)) return list.map(ingItemHtml).join("");
  const groups = [];
  list.forEach(ing=>{
    if(isSection(ing)) groups.push({name: sectionText(ing), items: []});
    else { if(!groups.length) groups.push({name: "", items: []}); groups[groups.length-1].items.push(ing); }
  });
  return groups.filter(g=>g.items.length).map(g=>`<li class="ing-group">
      ${g.name ? `<div class="list-section">${escapeHtml(g.name)}</div>` : ""}
      <ul class="ing-list ing-sub${g.items.length <= 4 ? " ing-few" : ""}">${g.items.map(ingItemHtml).join("")}</ul>
    </li>`).join("");
}
function ingItemHtml(ing){
  {
    let qtyLabel = "";
    if(ing.quantity != null && ing.unit){
      const conv = convert(ing.quantity, ing.unit, unitSystem);
      if(ing.estimated) conv.qty = roundEstimate(conv.qty);   // a guess shouldn't look precise (not "7.05 oz")
      const u = unitText(conv.unit, conv.qty);
      qtyLabel = formatQty(conv.qty, !METRIC_UNITS.includes(conv.unit)) + (u ? " " + u : "");
    } else if(ing.quantity != null){
      qtyLabel = formatQty(ing.quantity);
    }
    if(ing.estimated && qtyLabel) qtyLabel = "~" + qtyLabel;
    const name = ingredientLabel(ing);
    return `<li><span class="ing-qty">${escapeHtml(qtyLabel)}</span><span>${escapeHtml(name || ing.raw || "")}</span></li>`;
  }
}
// Step numbers start again at 1 under each sub-section.
function buildStepsHtml(r){
  let n = 0;
  return (r.instructions||[]).map(s=>{
    if(isSection(s)){ n = 0; return `<li class="list-section">${escapeHtml(sectionText(s))}</li>`; }
    return `<li><span class="step-badge">${++n}</span><span>${escapeHtml(convertTempText(String(s), unitSystem))}</span></li>`;
  }).join("");
}
function subRecipesHtml(r, seen, depth){
  seen = new Set(seen || []); seen.add(r.id);
  return (r.components||[]).map(c=>({c, rec: recipes.find(x=>x.id===c.id)}))
    .filter(x=>x.rec && !seen.has(x.rec.id))
    .map(({c, rec})=>{
      const bits = [];
      if(rec.servings) bits.push(servingsText(rec.servings));
      if(cleanTimeText(rec.totalTime)) bits.push(cleanTimeText(rec.totalTime));
      const nested = depth < 2 ? subRecipesHtml(rec, seen, depth+1) : "";
      // The photo and "For: …" line only show when printing, where each included recipe gets its own page.
      return `<section class="sub-recipe">
        ${rec.imageUrl ? `<div class="sub-photo-wrap print-only"><img class="detail-hero sub-photo" src="${escapeAttr(rec.imageUrl)}" alt=""></div>` : ""}
        ${c.label ? `<div class="sub-label">${escapeHtml(c.label)}</div>` : ""}
        <div class="sub-for print-only">For: ${escapeHtml(r.title||"Untitled recipe")}</div>
        <div class="sub-head"><h3 class="display">${escapeHtml(rec.title||"Untitled recipe")}</h3>
          <button type="button" class="link-btn" data-open="${escapeAttr(rec.id)}">Open recipe →</button></div>
        ${bits.length ? `<div class="sub-meta">${escapeHtml(bits.join(" · "))}</div>` : ""}
        <h4>Ingredients</h4><ul class="ing-list">${buildIngHtml(rec)}</ul>
        <h4>Steps</h4><ol class="steps-list">${buildStepsHtml(rec)}</ol>
        ${rec.notes ? `<h4>Notes</h4><div class="notes-box">${escapeHtml(rec.notes)}</div>` : ""}
        ${nested}
      </section>`;
    }).join("");
}

function openDetail(id){
  const r = recipes.find(x=>x.id===id);
  if(!r) return;
  const overlay = document.getElementById("detailOverlay");
  overlay.dataset.recipeId = id;
  const col = colorFor(r.category);
  const hero = r.imageUrl
    ? `<div class="detail-hero-wrap" style="position:relative;">
         <img class="detail-hero" src="${escapeAttr(r.imageUrl)}" alt="">
         <button type="button" class="icon-btn" id="changePhotoBtn" title="Change photo" style="position:absolute; top:12px; right:12px; background:rgba(255,255,255,0.85);">📷</button>
       </div>`
    : `<div class="detail-hero-fallback" id="addPhotoZone" style="cursor:pointer; flex-direction:column; gap:8px;" title="Add a photo">
         <span style="font-size:38px;">🍽️</span>
         <span style="font-size:13px; font-weight:700; color:var(--peach-ink);">+ Add a photo</span>
       </div>`;

  const ingHtml = buildIngHtml(r);
  const stepsHtml = buildStepsHtml(r);
  const subsHtml = subRecipesHtml(r, null, 0);
  const partOf = recipes.filter(x=>(x.components||[]).some(c=>c.id===r.id));

  const metaBits = [];
  if(r.servings) metaBits.push(servingsText(r.servings));
  if(cleanTimeText(r.totalTime)) metaBits.push(cleanTimeText(r.totalTime));
  if(r.calories!=null) metaBits.push(`${r.caloriesEstimated?"~":""}${r.calories} cal per serving${r.caloriesEstimated?" (estimate)":""}`);

  const allShots = r.imageUrl ? [r.imageUrl].concat((r.photoUrls||[]).filter(Boolean)) : [];
  const gallery = allShots.length > 1
    ? `<div class="detail-gallery">${allShots.map((u,i)=>`<button type="button" class="dg-thumb ${i===0?"on":""}" data-shot="${escapeAttr(u)}"><img src="${escapeAttr(u)}" alt=""></button>`).join("")}</div>`
    : "";
  document.getElementById("detailModalInner").innerHTML = `
    ${hero}
    ${gallery}
    <input type="file" id="detailPhotoInput" accept="image/*" style="display:none">
    <div class="modal-body">
      <div class="detail-top-row">
        <div>
          <div class="detail-tags"><span class="pill" style="background:${col.bg};color:${col.ink}">${escapeHtml(r.category||"Other")}</span>${(r.genres||[]).map(g=>`<span class="genre-tag">${escapeHtml(g)}</span>`).join("")}</div>
          <h2 class="display" style="font-size:26px; margin:4px 0 0;">${escapeHtml(r.title||"Untitled recipe")}</h2>
          ${metaBits.length ? `<div class="detail-meta-row">${metaBits.map(escapeHtml).join(" · ")}</div>` : ""}
          ${partOf.length ? `<div class="part-of">Part of: ${partOf.map(p=>`<button type="button" class="link-btn" data-open="${escapeAttr(p.id)}">${escapeHtml(p.title||"Untitled")}</button>`).join(", ")}</div>` : ""}
        </div>
        <div style="display:flex; gap:8px;">
          <button class="icon-btn" id="printRecipeBtn" title="Print">🖨️</button>
          <button class="icon-btn" id="editRecipeBtn" title="Edit">✏️</button>
          <button class="icon-btn" id="deleteRecipeBtn" title="Delete">🗑</button>
          <button class="modal-close" id="closeDetailBtn">✕</button>
        </div>
      </div>

      <div class="detail-section">
        <h3>Ingredients</h3>
        <ul class="ing-list">${ingHtml}</ul>
        ${(r.ingredients||[]).some(i=>i.estimated) ? '<p class="est-note">~ amounts were estimated from a video.</p>' : ""}
      </div>

      <div class="detail-section">
        <h3>Steps</h3>
        <ol class="steps-list">${stepsHtml}</ol>
      </div>

      ${r.notes ? `<div class="detail-section"><h3>Notes</h3><div class="notes-box">${escapeHtml(r.notes)}</div></div>` : ""}
      ${recipeCreationsHtml(r)}
      ${r.sourceUrl ? `<div class="detail-section"><a class="source-link" href="${escapeAttr(r.sourceUrl)}" target="_blank" rel="noopener">View original source →</a></div>` : ""}
      ${/* Last, so when printing each included recipe follows the whole main recipe on its own page */""}
      ${subsHtml ? `<div class="detail-section included-section"><h3>Included recipes</h3>${subsHtml}</div>` : ""}
    </div>
  `;
  document.getElementById("detailModalInner").querySelectorAll("[data-open]").forEach(b=>b.addEventListener("click", ()=>{
    openDetail(b.dataset.open);
    document.getElementById("detailModalInner").scrollTop = 0;
  }));
  document.getElementById("detailModalInner").querySelectorAll("[data-shot]").forEach(b=>b.addEventListener("click", ()=>{
    const heroImg = document.querySelector("#detailModalInner .detail-hero");
    if(heroImg) heroImg.src = b.dataset.shot;
    document.querySelectorAll("#detailModalInner .dg-thumb").forEach(x=>x.classList.toggle("on", x===b));
  }));
  document.getElementById("detailModalInner").querySelectorAll("[data-creation]").forEach(b=>b.addEventListener("click", ()=>{
    closeDetail(); openCreationView(b.dataset.creation);
  }));
  const madeBtn = document.getElementById("madeThisBtn");
  if(madeBtn) madeBtn.addEventListener("click", ()=>{ closeDetail(); openCreationForm(null, id); });
  document.getElementById("closeDetailBtn").addEventListener("click", closeDetail);
  document.getElementById("deleteRecipeBtn").addEventListener("click", ()=>deleteRecipe(id));
  document.getElementById("printRecipeBtn").addEventListener("click", openPrintOptions);
  document.getElementById("editRecipeBtn").addEventListener("click", ()=>startEditRecipe(id));
  const photoInput = document.getElementById("detailPhotoInput");
  const addZone = document.getElementById("addPhotoZone");
  const changeBtn = document.getElementById("changePhotoBtn");
  if(addZone) addZone.addEventListener("click", ()=>photoInput.click());
  if(changeBtn) changeBtn.addEventListener("click", ()=>photoInput.click());
  photoInput.addEventListener("change", ()=>{
    if(photoInput.files && photoInput.files[0]) attachPhotoToRecipe(id, photoInput.files[0]);
  });
  overlay.classList.remove("hidden");
}
async function attachPhotoToRecipe(id, file){
  const r = recipes.find(x=>x.id===id);
  if(!r) return;
  const zone = document.getElementById("addPhotoZone");
  const changeBtn = document.getElementById("changePhotoBtn");
  if(zone) zone.innerHTML = `<span style="font-size:13px; font-weight:700; color:var(--peach-ink);">Uploading…</span>`;
  if(changeBtn) changeBtn.disabled = true;
  let newPath = null, saved = false;
  try{
    newPath = await uploadPhoto(id, file);
    const { data, error } = await sb.from("recipes").update({ image_path: newPath }).eq("id", id).select().single();
    if(error) throw error;
    saved = true;
    const oldPath = r.imagePath;
    const updated = toApp(data);
    await signPhotoUrls([updated]);
    const idx = recipes.findIndex(x=>x.id===id);
    if(idx !== -1) recipes[idx] = updated;
    await removePhoto(oldPath);
    renderGrid();
    openDetail(id);
  }catch(e){
    if(newPath && !saved) await removePhoto(newPath);
    alert("Couldn't upload that photo — " + ((e && e.message) ? e.message : "try again."));
    openDetail(id);
  }
}
// Printing uses the browser's print dialog; the print stylesheet shows only the open recipe, in plain black on white.
// The print options ask how big the photo should be. "Small" floats it beside the title so the recipe
// usually fits on one page. The choice is remembered on this device.
const PRINT_PHOTO_HINTS = {
  large: "Full width across the top.",
  small: "A small photo beside the title. Usually fits on one page.",
  none: "No photo, just the recipe."
};
let printPhoto = "small";
try{ const saved = localStorage.getItem("printPhoto"); if(PRINT_PHOTO_HINTS[saved]) printPhoto = saved; }catch(e){}
function setPrintPhoto(choice){
  printPhoto = choice;
  try{ localStorage.setItem("printPhoto", choice); }catch(e){}
  document.querySelectorAll("#printPhotoToggle button").forEach(b=>b.classList.toggle("active", b.dataset.photo===choice));
  document.getElementById("printPhotoHint").textContent = PRINT_PHOTO_HINTS[choice];
}
// True when the open recipe or any recipe included in it has a photo.
function printHasPhoto(){
  return !!document.querySelector("#detailModalInner .detail-hero");
}
function openPrintOptions(){
  if(!printHasPhoto()) return printRecipe();     // nothing to size, print straight away
  setPrintPhoto(printPhoto);
  document.getElementById("printOverlay").classList.remove("hidden");
}
function closePrintOptions(){ document.getElementById("printOverlay").classList.add("hidden"); }
document.querySelectorAll("#printPhotoToggle button").forEach(b=>b.addEventListener("click", ()=>setPrintPhoto(b.dataset.photo)));
document.getElementById("closePrintBtn").addEventListener("click", closePrintOptions);
document.getElementById("cancelPrintBtn").addEventListener("click", closePrintOptions);
document.getElementById("doPrintBtn").addEventListener("click", ()=>{ closePrintOptions(); setTimeout(printRecipe, 50); });

function printRecipe(){
  const r = recipes.find(x=>x.id===document.getElementById("detailOverlay").dataset.recipeId);
  document.body.dataset.printPhoto = printHasPhoto() ? printPhoto : "none";
  const oldTitle = document.title;
  if(r && r.title) document.title = r.title;     // becomes the suggested file name when saving as PDF
  const restore = ()=>{ document.title = oldTitle; window.removeEventListener("afterprint", restore); };
  window.addEventListener("afterprint", restore);
  window.print();
}

function closeDetail(){
  document.getElementById("detailOverlay").classList.add("hidden");
  document.getElementById("detailOverlay").dataset.recipeId = "";
}
async function deleteRecipe(id){
  const usedBy = recipes.filter(x=>x.id!==id && (x.components||[]).some(c=>c.id===id));
  const warn = usedBy.length ? `\n\nIt's also a part of: ${usedBy.map(x=>x.title).join(", ")}. It will be removed from there too.` : "";
  if(!confirm("Remove this recipe from your box?" + warn)) return;
  try{
    const r = recipes.find(x=>x.id===id);
    const { error } = await sb.from("recipes").delete().eq("id", id);
    if(error) throw error;
    await removePhoto(r && r.imagePath);
    for(const p of ((r && r.photoPaths) || [])) await removePhoto(p);
    recipes = recipes.filter(x=>x.id!==id);
    for(const p of usedBy){
      const comps = (p.components||[]).filter(c=>c.id!==id);
      const { error: cerr } = await sb.from("recipes").update({components: comps}).eq("id", p.id);
      if(!cerr) p.components = comps;
    }
    for(const c of creations.filter(c=>c.recipeIds.includes(id))){
      const ids = c.recipeIds.filter(x=>x!==id);
      const { error: gerr } = await sb.from("creations").update({ recipe_ids: ids }).eq("id", c.id);
      if(!gerr) c.recipeIds = ids;
    }
    closeDetail();
    renderTabs(); renderGrid(); renderGallery();
  }catch(e){ alert("Couldn't delete that recipe — try again."); }
}

document.getElementById("addOverlay").addEventListener("click", e=>{
  if(e.target.id === "addOverlay") document.getElementById("addOverlay").classList.add("hidden");
});
document.getElementById("detailOverlay").addEventListener("click", e=>{
  if(e.target.id === "detailOverlay") closeDetail();
});
document.addEventListener("keydown", e=>{
  if(e.key === "Escape"){
    if(!document.getElementById("creationFormOverlay").classList.contains("hidden")){ closeCreationForm(); return; }
    if(!document.getElementById("creationViewOverlay").classList.contains("hidden")){ closeCreationView(); return; }
    document.getElementById("addOverlay").classList.add("hidden");
    closeDetail();
  }
});


// ---------- Gallery: "My creations" ----------
let creations = [];
let currentView = "recipes";
let creationEditId = null;
let creationPhotos = [];        // same shape as formPhotos: {path,url} | {blob,url}
let creationRemovedPaths = [];
let creationRecipeIds = [];

function toCreation(row){
  return {
    id: row.id, title: row.title || "", notes: row.notes || "", madeOn: row.made_on || null,
    photoPaths: Array.isArray(row.photos) ? row.photos : [], photoUrls: [],
    recipeIds: Array.isArray(row.recipe_ids) ? row.recipe_ids : [], createdAt: row.created_at
  };
}
async function signCreationUrls(list){
  const paths = [];
  list.forEach(c=>c.photoPaths.forEach(p=>paths.push(p)));
  if(!paths.length) return;
  const { data, error } = await sb.storage.from(PHOTO_BUCKET).createSignedUrls(paths, 21600);
  if(error || !data) return;
  const byPath = {};
  data.forEach(d=>{ if(d.signedUrl) byPath[d.path] = d.signedUrl; });
  list.forEach(c=>{ c.photoUrls = c.photoPaths.map(p=>byPath[p] || null); });
}
async function loadCreations(){
  try{
    const { data, error } = await sb.from("creations").select("*")
      .order("made_on", { ascending: false, nullsFirst: false }).order("created_at", { ascending: false });
    if(error) throw error;
    creations = data.map(toCreation);
    await signCreationUrls(creations);
  }catch(e){ creations = []; }
  renderGallery();
}
function creationDateText(c){
  if(!c.madeOn) return "";
  const d = new Date(c.madeOn + "T00:00:00");
  return isNaN(d) ? "" : d.toLocaleDateString(undefined, { month:"short", day:"numeric", year:"numeric" });
}
function linkedRecipes(c){ return c.recipeIds.map(id=>recipes.find(r=>r.id===id)).filter(Boolean); }

function setView(view){
  currentView = view;
  document.querySelectorAll(".view-tab").forEach(b=>{
    const on = b.dataset.view === view;
    b.classList.toggle("active", on); b.setAttribute("aria-selected", on);
  });
  document.getElementById("recipesView").classList.toggle("hidden", view !== "recipes");
  document.getElementById("galleryView").classList.toggle("hidden", view !== "gallery");
  document.getElementById("searchInput").placeholder = view === "gallery" ? "Search your creations…" : "Search recipes or ingredients…";
  try{ localStorage.setItem("recipeBoxView", view); }catch(e){}
  if(view === "gallery") renderGallery();
}
document.querySelectorAll(".view-tab").forEach(b=>b.addEventListener("click", ()=>setView(b.dataset.view)));
try{ if(localStorage.getItem("recipeBoxView") === "gallery") setView("gallery"); }catch(e){}

function renderGallery(){
  const grid = document.getElementById("galleryGrid");
  const empty = document.getElementById("galleryEmpty");
  if(!grid) return;
  let list = creations;
  const q = (searchTerm||"").trim().toLowerCase();
  if(q) list = list.filter(c=>(c.title+" "+c.notes+" "+linkedRecipes(c).map(r=>r.title).join(" ")).toLowerCase().includes(q));
  document.getElementById("galleryCount").textContent = creations.length
    ? `${creations.length} creation${creations.length===1?"":"s"} — photos of what you've made, linked to the recipes you used.`
    : "Photos of what you've made, linked to the recipes you used.";
  if(!list.length){
    grid.innerHTML = "";
    empty.classList.remove("hidden");
    empty.querySelector(".display").textContent = creations.length ? "Nothing matches" : "No creations yet";
    empty.querySelector("p").textContent = creations.length ? "Try a different search." : "Made something? Add a photo and link the recipe you used.";
    return;
  }
  empty.classList.add("hidden");
  grid.innerHTML = list.map(c=>{
    const cover = c.photoUrls[0];
    const recs = linkedRecipes(c);
    return `<button type="button" class="creation-card" data-id="${escapeAttr(c.id)}">
      ${cover ? `<img src="${escapeAttr(cover)}" alt="" loading="lazy">` : `<div class="recipe-thumb-fallback">📸</div>`}
      ${c.photoPaths.length > 1 ? `<span class="cc-count">${c.photoPaths.length} photos</span>` : ""}
      <div class="cc-body">
        <div class="cc-title">${escapeHtml(c.title || (recs[0] ? recs[0].title : "Untitled"))}</div>
        <div class="cc-meta">${[creationDateText(c), recs.length ? "🔗 " + recs.map(r=>escapeHtml(r.title)).join(", ") : ""].filter(Boolean).join(" · ")}</div>
      </div>
    </button>`;
  }).join("");
}
document.getElementById("galleryGrid").addEventListener("click", e=>{
  const card = e.target.closest(".creation-card");
  if(card) openCreationView(card.dataset.id);
});
document.getElementById("addCreationBtn").addEventListener("click", ()=>openCreationForm(null));

// Recipe detail: "Your creations" strip + "I made this" button
function recipeCreationsHtml(r){
  const mine = creations.filter(c=>c.recipeIds.includes(r.id));
  return `<div class="detail-section no-print">
    <h3>Your creations${mine.length ? ` (${mine.length})` : ""}</h3>
    ${mine.length ? `<div class="detail-gallery" style="padding:0 0 10px;">${mine.map(c=>
      `<button type="button" class="dg-thumb on" data-creation="${escapeAttr(c.id)}" title="${escapeAttr(c.title || creationDateText(c))}">${c.photoUrls[0] ? `<img src="${escapeAttr(c.photoUrls[0])}" alt="">` : "📸"}</button>`).join("")}</div>` : ""}
    <button type="button" class="small-add" id="madeThisBtn">📸 I made this — add a photo</button>
  </div>`;
}

// ----- viewer -----
function openCreationView(id){
  const c = creations.find(x=>x.id===id);
  if(!c) return;
  const urls = c.photoUrls.filter(Boolean);
  const recs = linkedRecipes(c);
  const inner = document.getElementById("creationViewInner");
  inner.innerHTML = `
    ${urls[0] ? `<img class="detail-hero cv-hero" src="${escapeAttr(urls[0])}" alt="">` : `<div class="detail-hero-fallback">📸</div>`}
    ${urls.length > 1 ? `<div class="detail-gallery">${urls.map((u,i)=>`<button type="button" class="dg-thumb ${i===0?"on":""}" data-shot="${escapeAttr(u)}"><img src="${escapeAttr(u)}" alt=""></button>`).join("")}</div>` : ""}
    <div class="modal-body">
      <div class="detail-top-row">
        <div>
          <h2 class="display" style="margin:0 0 4px;">${escapeHtml(c.title || (recs[0] ? recs[0].title : "Untitled"))}</h2>
          ${creationDateText(c) ? `<div class="hint" style="margin:0;">Made ${escapeHtml(creationDateText(c))}</div>` : ""}
        </div>
        <div style="display:flex; gap:8px; flex:none;">
          <button type="button" class="icon-btn" id="editCreationBtn" title="Edit">✏️</button>
          <button type="button" class="icon-btn" id="deleteCreationBtn" title="Delete">🗑️</button>
          <button type="button" class="icon-btn" id="closeCreationViewBtn" title="Close">✕</button>
        </div>
      </div>
      ${recs.length ? `<div class="detail-section"><h3>Recipes used</h3><div class="chip-row">${recs.map(r=>
        `<button type="button" class="chip" data-recipe="${escapeAttr(r.id)}">📖 ${escapeHtml(r.title)} →</button>`).join("")}</div></div>` : ""}
      ${c.notes ? `<div class="detail-section"><h3>Notes</h3><div class="notes-box">${escapeHtml(c.notes)}</div></div>` : ""}
    </div>`;
  inner.querySelectorAll("[data-shot]").forEach(b=>b.addEventListener("click", ()=>{
    inner.querySelector(".cv-hero").src = b.dataset.shot;
    inner.querySelectorAll(".dg-thumb").forEach(x=>x.classList.toggle("on", x===b));
  }));
  inner.querySelectorAll("[data-recipe]").forEach(b=>b.addEventListener("click", ()=>{ closeCreationView(); openDetail(b.dataset.recipe); }));
  document.getElementById("closeCreationViewBtn").addEventListener("click", closeCreationView);
  document.getElementById("editCreationBtn").addEventListener("click", ()=>{ closeCreationView(); openCreationForm(id); });
  document.getElementById("deleteCreationBtn").addEventListener("click", ()=>deleteCreation(id));
  document.getElementById("creationViewOverlay").classList.remove("hidden");
  inner.scrollTop = 0;
}
function closeCreationView(){ document.getElementById("creationViewOverlay").classList.add("hidden"); }
document.getElementById("creationViewOverlay").addEventListener("click", e=>{ if(e.target.id === "creationViewOverlay") closeCreationView(); });

async function deleteCreation(id){
  const c = creations.find(x=>x.id===id);
  if(!c || !confirm("Delete this creation and its photos? Your recipes aren't affected.")) return;
  try{
    const { error } = await sb.from("creations").delete().eq("id", id);
    if(error) throw error;
    for(const p of c.photoPaths) await removePhoto(p);
    creations = creations.filter(x=>x.id!==id);
    closeCreationView(); renderGallery();
  }catch(e){ alert("Couldn't delete that — try again."); }
}

// ----- add / edit form -----
function todayIso(){
  const d = new Date(); d.setMinutes(d.getMinutes() - d.getTimezoneOffset());
  return d.toISOString().slice(0,10);
}
function openCreationForm(id, linkRecipeId){
  const c = id ? creations.find(x=>x.id===id) : null;
  creationEditId = c ? c.id : null;
  creationRemovedPaths = [];
  creationPhotos = c ? c.photoPaths.map((p,i)=>({ path:p, url:c.photoUrls[i] || "" })) : [];
  creationRecipeIds = c ? c.recipeIds.filter(rid=>recipes.some(r=>r.id===rid)) : (linkRecipeId ? [linkRecipeId] : []);
  document.getElementById("creationFormTitle").textContent = c ? "Edit creation" : "Add a creation";
  document.getElementById("cTitle").value = c ? c.title : "";
  document.getElementById("cDate").value = c ? (c.madeOn || "") : todayIso();
  document.getElementById("cNotes").value = c ? c.notes : "";
  document.getElementById("creationFormMsg").textContent = "";
  renderCreationPhotos(); renderCreationRecipes();
  document.getElementById("creationFormOverlay").classList.remove("hidden");
}
function closeCreationForm(){ document.getElementById("creationFormOverlay").classList.add("hidden"); creationEditId = null; }
document.getElementById("closeCreationFormBtn").addEventListener("click", closeCreationForm);
document.getElementById("cancelCreationBtn").addEventListener("click", closeCreationForm);
document.getElementById("creationFormOverlay").addEventListener("click", e=>{ if(e.target.id === "creationFormOverlay") closeCreationForm(); });

function renderCreationPhotos(){
  const wrap = document.getElementById("creationPhotos");
  wrap.innerHTML = creationPhotos.map((ph,i)=>`
    <div class="fp-item ${i===0?"cover":""}" data-i="${i}">
      <img src="${escapeAttr(ph.url)}" alt="">
      ${i===0 ? '<span class="fp-badge">Cover</span>' : '<button type="button" class="fp-cover" data-act="cover" title="Use as cover">★ Cover</button>'}
      <button type="button" class="fp-remove" data-act="remove" title="Remove photo">✕</button>
    </div>`).join("") +
    (creationPhotos.length < MAX_PHOTOS ? `<button type="button" class="fp-add" data-act="add"><span>＋</span>Add photos</button>` : "");
}
document.getElementById("creationPhotos").addEventListener("click", e=>{
  const b = e.target.closest("[data-act]");
  if(!b) return;
  if(b.dataset.act === "add"){ document.getElementById("creationPhotoInput").click(); return; }
  const i = +b.closest(".fp-item").dataset.i;
  const [ph] = creationPhotos.splice(i,1);
  if(b.dataset.act === "remove"){ if(ph.path) creationRemovedPaths.push(ph.path); }
  else creationPhotos.unshift(ph);
  renderCreationPhotos();
});
document.getElementById("creationPhotoInput").addEventListener("change", e=>{
  Array.from(e.target.files||[]).forEach(f=>{
    if(creationPhotos.length < MAX_PHOTOS && PHOTO_TYPES.includes((f.type||"").toLowerCase()))
      creationPhotos.push({ blob:f, url:URL.createObjectURL(f) });
  });
  e.target.value = "";
  renderCreationPhotos();
});
function renderCreationRecipes(){
  document.getElementById("cRecipeChips").innerHTML = creationRecipeIds.map(rid=>{
    const r = recipes.find(x=>x.id===rid);
    return r ? `<span class="chip on" style="cursor:default;">${escapeHtml(r.title)} <button type="button" class="chip-x" data-unlink="${escapeAttr(rid)}" title="Unlink">✕</button></span>` : "";
  }).join("") || '<span class="hint" style="margin:0;">No recipes linked yet.</span>';
  const avail = recipes.filter(r=>!creationRecipeIds.includes(r.id)).slice().sort((a,b)=>a.title.localeCompare(b.title));
  document.getElementById("cRecipePicker").innerHTML = `<option value="">Choose a recipe…</option>` +
    avail.map(r=>`<option value="${escapeAttr(r.id)}">${escapeHtml(r.title)}</option>`).join("");
}
document.getElementById("cRecipeChips").addEventListener("click", e=>{
  const b = e.target.closest("[data-unlink]");
  if(!b) return;
  creationRecipeIds = creationRecipeIds.filter(x=>x!==b.dataset.unlink);
  renderCreationRecipes();
});
function linkPickedRecipe(){
  const v = document.getElementById("cRecipePicker").value;
  if(v && !creationRecipeIds.includes(v) && creationRecipeIds.length < 12){ creationRecipeIds.push(v); renderCreationRecipes(); }
}
document.getElementById("cLinkRecipeBtn").addEventListener("click", linkPickedRecipe);
document.getElementById("cRecipePicker").addEventListener("change", linkPickedRecipe);

document.getElementById("saveCreationBtn").addEventListener("click", async ()=>{
  const btn = document.getElementById("saveCreationBtn");
  const msg = document.getElementById("creationFormMsg");
  if(!creationPhotos.length){ msg.textContent = "Add at least one photo."; return; }
  btn.disabled = true; btn.textContent = "Saving…"; msg.textContent = "";
  const id = creationEditId || crypto.randomUUID();
  const uploaded = [];
  try{
    const paths = [];
    for(const ph of creationPhotos){
      if(ph.path){ paths.push(ph.path); continue; }
      btn.textContent = "Uploading photos…";
      const path = await uploadPhoto("creations/" + id, ph.blob);
      uploaded.push(path); paths.push(path);
    }
    btn.textContent = "Saving…";
    const row = {
      title: document.getElementById("cTitle").value.trim().slice(0,120),
      made_on: document.getElementById("cDate").value || null,
      notes: document.getElementById("cNotes").value.trim(),
      photos: paths, recipe_ids: creationRecipeIds.slice(0,12), updated_at: new Date().toISOString()
    };
    const q = creationEditId
      ? sb.from("creations").update(row).eq("id", id).select().single()
      : sb.from("creations").insert({ id, ...row }).select().single();
    const { data, error } = await q;
    if(error) throw error;
    for(const p of creationRemovedPaths) await removePhoto(p);
    const saved = toCreation(data);
    await signCreationUrls([saved]);
    creations = creations.filter(x=>x.id!==id).concat(saved)
      .sort((a,b)=>(b.madeOn||"").localeCompare(a.madeOn||"") || (b.createdAt||"").localeCompare(a.createdAt||""));
    closeCreationForm();
    renderGallery();
    if(currentView !== "gallery") setView("gallery");
    openCreationView(saved.id);
  }catch(e){
    for(const p of uploaded) await removePhoto(p);
    msg.textContent = "Couldn't save — " + ((e && e.message) ? e.message : "try again.");
  }finally{ btn.disabled = false; btn.textContent = "Save"; }
});

// ---------- helpers ----------
// ---------- Import queue (phone → laptop) ----------
// On the phone (no local server) AI imports are saved to the import_queue table in Supabase.
// Whenever the Recipe Box is open on the laptop, it organizes waiting imports with Ollama and adds them to the box.
let queueItems = [];
let queuePoll = null;
let processingQueue = false;
const QUEUE_STATUS = { pending:"Waiting for your laptop", processing:"Organizing…", done:"Added to your box", failed:"Couldn't organize" };
const QUEUE_ICON = { url:"🔗", text:"📝", photo:"📷" };

async function refreshQueue(){
  if(!sb || !currentUser) return;
  const { data, error } = await sb.from("import_queue").select("*").order("created_at", { ascending:false }).limit(100);
  if(error) return;
  const paths = data.map(q=>q.photo_path).filter(Boolean);
  if(paths.length){
    const { data: signed } = await sb.storage.from(PHOTO_BUCKET).createSignedUrls(paths, 3600);
    const byPath = {};
    (signed||[]).forEach(d=>{ if(d.signedUrl) byPath[d.path] = d.signedUrl; });
    data.forEach(q=>{ q._thumb = q.photo_path ? (byPath[q.photo_path] || null) : null; });
  }
  queueItems = data;
  renderQueueBadge();
  if(!document.getElementById("queueOverlay").classList.contains("hidden")) renderQueueList();
}

function renderQueueBadge(){
  const open = queueItems.filter(q=>q.status !== "done");
  const badge = document.getElementById("queueBadge");
  badge.textContent = open.length;
  badge.classList.toggle("hidden", !open.length);
  badge.classList.toggle("has-failed", open.some(q=>q.status === "failed"));
}

function queueLabel(q){
  if(q.kind === "url" && q.source_url){
    try{ const u = new URL(q.source_url); return u.hostname.replace(/^www\./, "") + (u.pathname.length > 1 ? u.pathname.replace(/\/$/, "") : ""); }
    catch(e){ return q.source_url; }
  }
  if(q.kind === "text"){
    const line = String(q.text_content||"").split("\n").map(l=>l.trim()).find(Boolean) || "Pasted text";
    return line.length > 70 ? line.slice(0, 70) + "…" : line;
  }
  return "Photo";
}
function timeAgo(iso){
  const mins = Math.round((Date.now() - new Date(iso).getTime()) / 60000);
  if(mins < 1) return "just now";
  if(mins < 60) return mins + " min ago";
  const hrs = Math.round(mins / 60);
  if(hrs < 24) return hrs + (hrs === 1 ? " hr ago" : " hrs ago");
  const days = Math.round(hrs / 24);
  return days + (days === 1 ? " day ago" : " days ago");
}

function renderQueueList(){
  document.getElementById("queueIntro").textContent = localServer
    ? "Imports saved from your phone. They're organized automatically while the Recipe Box is open on this computer."
    : "These are organized and added to your box automatically the next time the Recipe Box is open on your laptop.";
  const list = document.getElementById("queueList");
  document.getElementById("queueEmpty").classList.toggle("hidden", queueItems.length > 0);
  document.getElementById("clearDoneBtn").classList.toggle("hidden", !queueItems.some(q=>q.status === "done"));
  document.getElementById("processNowBtn").classList.toggle("hidden", !queueItems.some(q=>q.status === "pending"));
  list.innerHTML = queueItems.map(q=>{
    const recipe = q.recipe_id ? recipes.find(r=>r.id === q.recipe_id) : null;
    const title = recipe ? recipe.title : queueLabel(q);
    const thumb = q._thumb ? `<img src="${escapeAttr(q._thumb)}" alt="">` : `<span>${QUEUE_ICON[q.kind] || "📄"}</span>`;
    const spin = q.status === "processing" ? '<span class="spinner"></span>' : "";
    return `<div class="q-item q-${escapeAttr(q.status)}" data-id="${escapeAttr(q.id)}">
      <div class="q-thumb">${thumb}</div>
      <div class="q-main">
        <div class="q-title">${escapeHtml(title)}</div>
        <div class="q-meta"><span class="q-pill">${spin}${escapeHtml(QUEUE_STATUS[q.status] || q.status)}</span><span>${escapeHtml(timeAgo(q.created_at))}</span></div>
        ${q.status === "failed" && q.error ? `<div class="q-error">${escapeHtml(q.error)}</div>` : ""}
      </div>
      <div class="q-actions">
        ${recipe ? '<button type="button" class="btn-ghost" data-act="open">View</button>' : ""}
        ${q.status === "failed" ? '<button type="button" class="btn-ghost" data-act="retry">Retry</button>' : ""}
        ${q.status !== "processing" ? '<button type="button" class="icon-btn" data-act="remove" title="Remove from queue" aria-label="Remove from queue">✕</button>' : ""}
      </div>
    </div>`;
  }).join("");
}

function openQueue(){
  document.getElementById("queueOverlay").classList.remove("hidden");
  renderQueueList();
  refreshQueue();
  clearInterval(queuePoll);
  queuePoll = setInterval(refreshQueue, 10000);
}
function closeQueue(){
  document.getElementById("queueOverlay").classList.add("hidden");
  clearInterval(queuePoll); queuePoll = null;
}
document.getElementById("queueBtn").addEventListener("click", openQueue);
document.getElementById("noteOpenQueue").addEventListener("click", openQueue);
document.getElementById("closeQueueBtn").addEventListener("click", closeQueue);
document.getElementById("queueOverlay").addEventListener("click", (e)=>{ if(e.target.id === "queueOverlay") closeQueue(); });
document.getElementById("parseStatus").addEventListener("click", (e)=>{ if(e.target.closest("#statusOpenQueue")) openQueue(); });
document.getElementById("processNowBtn").addEventListener("click", ()=>processQueue());
document.getElementById("clearDoneBtn").addEventListener("click", async ()=>{
  const { error } = await sb.from("import_queue").delete().eq("status", "done");
  if(error) alert("Couldn't clear the queue — " + error.message);
  refreshQueue();
});
document.getElementById("queueList").addEventListener("click", async (e)=>{
  const btn = e.target.closest("[data-act]");
  if(!btn) return;
  const q = queueItems.find(x=>x.id === btn.closest(".q-item").dataset.id);
  if(!q) return;
  if(btn.dataset.act === "open"){ closeQueue(); openDetail(q.recipe_id); return; }
  btn.disabled = true;
  if(btn.dataset.act === "retry"){
    await sb.from("import_queue").update({ status:"pending", error:null }).eq("id", q.id);
    await refreshQueue();
    processQueue();
  } else if(btn.dataset.act === "remove"){
    if(q.status !== "done" && !confirm("Remove this import from the queue? It won't be added to your box.")){ btn.disabled = false; return; }
    const { error } = await sb.from("import_queue").delete().eq("id", q.id);
    if(error){ alert("Couldn't remove it — " + error.message); btn.disabled = false; return; }
    if(q.status !== "done" && q.photo_path) await removePhoto(q.photo_path);   // a finished import's photo now belongs to the recipe
    refreshQueue();
  }
});

// Phone photos can be huge; shrink to a sensible size before uploading.
async function shrinkImage(file, maxSide){
  maxSide = maxSide || 2000;
  try{
    const bmp = await createImageBitmap(file);
    const scale = Math.min(1, maxSide / Math.max(bmp.width, bmp.height));
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(bmp.width * scale);
    canvas.height = Math.round(bmp.height * scale);
    canvas.getContext("2d").drawImage(bmp, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise(res=>canvas.toBlob(res, "image/jpeg", 0.85));
    if(blob) return blob;
  }catch(e){ /* fall through */ }
  if(PHOTO_TYPES.includes((file.type||"").toLowerCase())) return file;
  throw new Error("That photo type isn't supported — use a JPG, PNG or WebP.");
}

async function enqueueImport(row, photo, btn){
  if(!sb || !currentUser){ statusError("Sign in first."); return; }
  if(btn) btn.disabled = true;
  statusLoading(photo ? "Uploading the photo…" : "Saving to your queue…");
  let photoPath = null;
  try{
    if(photo){
      const blob = await shrinkImage(photo);
      photoPath = currentUser.id + "/queue/" + crypto.randomUUID() + "." + photoExt(blob.type);
      const up = await sb.storage.from(PHOTO_BUCKET).upload(photoPath, blob, { contentType: blob.type || "image/jpeg" });
      if(up.error) throw up.error;
    }
    const { error } = await sb.from("import_queue").insert({ ...row, photo_path: photoPath });
    if(error) throw error;
    resetAddModal();
    renderImportPill();
    setStatus(`<div class="status-line" style="flex-wrap:wrap;">✓ Saved to your queue. It'll be organized and added to your box the next time the Recipe Box is open on your laptop. <button type="button" class="link-btn" id="statusOpenQueue">View queue</button></div>`);
    document.getElementById("parseStatus").scrollIntoView({ behavior:"smooth", block:"nearest" });
    refreshQueue();
  }catch(e){
    if(photoPath) removePhoto(photoPath);
    statusError("Couldn't save to the queue — " + ((e && e.message) ? e.message : "check your connection and try again."));
  }finally{ if(btn) btn.disabled = false; }
}

// ----- laptop side: turn waiting imports into recipes -----
async function processQueue(){
  if(!localServer || !sb || !currentUser || processingQueue) return;
  processingQueue = true;
  let more = false;
  try{
    // An import stuck "organizing" for 20+ minutes was interrupted (e.g. the laptop went to sleep) — put it back in line.
    await sb.from("import_queue").update({ status:"pending" }).eq("status", "processing")
      .lt("updated_at", new Date(Date.now() - 20*60000).toISOString());
    const { data: waiting, error } = await sb.from("import_queue").select("*").eq("status", "pending")
      .order("created_at", { ascending:true }).limit(10);
    if(error || !waiting || !waiting.length) return;
    let status = null;
    try{ status = await fetchJson("/api/status"); }catch(e){ /* server busy */ }
    if(!status || !status.ollamaReachable) return;   // leave them waiting until Ollama is running
    for(const item of waiting){
      // Claim it, so a second open window doesn't organize the same import twice.
      const { data: claimed } = await sb.from("import_queue")
        .update({ status:"processing", attempts:(item.attempts||0) + 1, error:null })
        .eq("id", item.id).eq("status", "pending").select();
      if(!claimed || !claimed.length) continue;
      await refreshQueue();
      try{
        const recipeId = await processQueueItem(item);
        await sb.from("import_queue").update({ status:"done", recipe_id: recipeId, error:null }).eq("id", item.id);
      }catch(e){
        if(e && e.code === "ollama_unreachable"){
          await sb.from("import_queue").update({ status:"pending" }).eq("id", item.id);
          break;
        }
        await sb.from("import_queue").update({ status:"failed", error: String((e && e.message) || "Something went wrong.").slice(0, 300) }).eq("id", item.id);
      }
      await refreshQueue();
    }
    more = waiting.length === 10;
  }finally{
    processingQueue = false;
  }
  if(more) processQueue();
}

async function processQueueItem(item){
  const post = (url, body)=>fetchJson(url, { method:"POST", headers:{"Content-Type":"application/json"}, body: JSON.stringify(body) });
  let data, remoteImage = null, extraNote = "";
  if(item.kind === "url"){
    const res = await post("/api/ai/import-url", { url: item.source_url });
    data = res && res.recipe;
    remoteImage = (res && res.imageUrl) || null;
  } else if(item.kind === "text"){
    data = await post("/api/ai/parse-text", { text: item.text_content || "" });
  } else if(item.kind === "photo"){
    if(!item.photo_path) throw new Error("The photo is missing.");
    const dl = await sb.storage.from(PHOTO_BUCKET).download(item.photo_path);
    if(dl.error || !dl.data) throw new Error("Couldn't download the photo from storage.");
    const fd = new FormData();
    fd.append("image", dl.data, "photo." + photoExt(dl.data.type));
    data = await fetchJson("/api/ai/parse-image", { method:"POST", body: fd });
    if(data && data.noRecipeFound){
      const dish = data.dishGuess || "the dish";
      data = await post("/api/ai/dish-recipe", { dishName: dish });
      extraNote = "Starting-point recipe drafted from a photo of " + dish + " — check the amounts and steps.";
    }
  } else {
    throw new Error("Unknown import type.");
  }
  if(!data || typeof data !== "object" || data.noRecipeFound){
    throw new Error(item.kind === "url" ? "Couldn't find a recipe on that page." : "Couldn't find a recipe in that " + item.kind + ".");
  }

  const r = normalizeRecipe(data);
  const ingredients = r.ingredients.filter(i=>isSection(i) || i.raw || i.name).map(i=>{
    if(isSection(i)) return i;
    const label = ingredientLabel(i) || i.raw || i.name;   // amounts live in their own fields, same as the edit form saves
    return { quantity:i.quantity, unit:i.unit, raw:label, name:label, estimated: !!i.estimated && i.quantity !== null };
  });
  const fields = {
    title: r.title, category: r.category, servings: r.servings, total_time: r.totalTime,
    genres: r.genres, components: [],
    calories: r.calories, calories_estimated: r.calories !== null && r.caloriesEstimated,
    ingredients, instructions: r.instructions.filter(x=>isSection(x) ? x.section : x),
    notes: [r.notes, extraNote].filter(Boolean).join("\n\n"),
    source_url: item.source_url || null
  };
  if(fields.calories === null && onlyIngredients(ingredients).length){
    try{
      const n = await estimateCalories(fields, 90000);
      if(n !== null){ fields.calories = n; fields.calories_estimated = true; }
    }catch(e){ /* save without calories */ }
  }

  const id = crypto.randomUUID();
  let imagePath = item.photo_path || null;   // a photo you picked on the phone wins over the page's photo
  let uploadedPath = null;
  if(!imagePath && remoteImage){
    try{ uploadedPath = await uploadPhoto(id, await downloadRemoteImage(remoteImage)); imagePath = uploadedPath; }
    catch(e){ /* the page's photo is optional */ }
  }
  const { data: row, error } = await sb.from("recipes").insert({ id, ...fields, image_path: imagePath, photos: [] }).select().single();
  if(error){ if(uploadedPath) await removePhoto(uploadedPath); throw error; }
  const created = toApp(row);
  await signPhotoUrls([created]);
  recipes.unshift(created);
  renderTabs(); renderGrid();
  return id;
}

// While the app is open on the laptop, check for new phone imports every couple of minutes.
setInterval(()=>{ if(localServer && currentUser && document.visibilityState === "visible") { refreshQueue(); processQueue(); } }, 120000);

// Lets Chrome on the phone install the app and open it even with a weak connection.
function registerServiceWorker(){
  if(!("serviceWorker" in navigator) || location.protocol !== "https:") return;
  navigator.serviceWorker.register("sw.js").catch(()=>{});
}

function escapeHtml(s){
  return String(s==null?"":s).replace(/[&<>"']/g, c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
}
function escapeAttr(s){ return escapeHtml(s); }

boot();
})();
