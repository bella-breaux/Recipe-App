// Light/dark mode + custom themes. Settings sync to Supabase (user_settings) and are
// cached in localStorage so the right colors show instantly on load.
(function(){
  const KEY = "recipebox.appearance.v1";
  const PRESETS = [
    {id:"pink",     name:"Pink",     builtin:true, accent:"#e07f9c", bg:"#fdf2f6", card:"#fffdfd", ink:"#402334"},
    {id:"lavender", name:"Lavender", builtin:true, accent:"#8e6fd1", bg:"#f6f2fc", card:"#fffdff", ink:"#2f2547"},
    {id:"mint",     name:"Mint",     builtin:true, accent:"#3f9d74", bg:"#eff9f3", card:"#fcfffd", ink:"#1f3a2d"},
    {id:"peach",    name:"Peach",    builtin:true, accent:"#e0834a", bg:"#fff4ea", card:"#fffdfb", ink:"#47291a"},
    {id:"sky",      name:"Sky",      builtin:true, accent:"#4a8fd1", bg:"#eff6fc", card:"#fcfeff", ink:"#1f3347"}
  ];
  let state = {mode:"system", activeId:"pink", custom:[]};
  let sb = null, userId = null, saveTimer = null;

  // ---- color helpers ----
  const clamp = (n,a,b)=>Math.min(b,Math.max(a,n));
  function hexToRgb(h){ h=h.replace("#",""); if(h.length===3) h=h.split("").map(c=>c+c).join(""); const n=parseInt(h,16); return [(n>>16)&255,(n>>8)&255,n&255]; }
  function rgbToHex(r,g,b){ return "#"+[r,g,b].map(v=>clamp(Math.round(v),0,255).toString(16).padStart(2,"0")).join(""); }
  function rgbToHsl(r,g,b){ r/=255;g/=255;b/=255; const mx=Math.max(r,g,b), mn=Math.min(r,g,b); let h=0,s=0; const l=(mx+mn)/2; const d=mx-mn;
    if(d){ s=l>.5? d/(2-mx-mn) : d/(mx+mn); h = mx===r ? (g-b)/d+(g<b?6:0) : mx===g ? (b-r)/d+2 : (r-g)/d+4; h*=60; } return [h,s,l]; }
  function hslToHex(h,s,l){ h=((h%360)+360)%360; const a=s*Math.min(l,1-l); const f=n=>{ const k=(n+h/30)%12; return l-a*Math.max(-1,Math.min(k-3,9-k,1)); }; return rgbToHex(f(0)*255,f(8)*255,f(4)*255); }
  function mix(a,b,t){ const A=hexToRgb(a), B=hexToRgb(b); return rgbToHex(A[0]+(B[0]-A[0])*t, A[1]+(B[1]-A[1])*t, A[2]+(B[2]-A[2])*t); }
  function lum(hex){ const c=hexToRgb(hex).map(v=>{ v/=255; return v<=.03928? v/12.92 : Math.pow((v+.055)/1.055,2.4); }); return .2126*c[0]+.7152*c[1]+.0722*c[2]; }
  const isHex = s => typeof s==="string" && /^#[0-9a-fA-F]{6}$/.test(s);

  function paletteFor(theme, dark){
    const a = theme.accent;
    if(!dark){
      return {
        "--blush":theme.bg, "--card":theme.card, "--ink":theme.ink,
        "--ink-soft":mix(theme.ink, theme.bg, .32), "--rose":a, "--rose-deep":mix(a,"#000000",.16),
        "--rose-line":mix(theme.bg, a, .16), "--shadow":"0 10px 30px -12px "+rgba(a,.28)
      };
    }
    const [h,s] = rgbToHsl(...hexToRgb(theme.bg));
    const sat = clamp(s,.12,.35);
    const [ah,as,al] = rgbToHsl(...hexToRgb(a));
    const acc = hslToHex(ah, clamp(as,.35,.85), clamp(al+.12,.62,.78));
    return {
      "--blush":hslToHex(h,sat,.11), "--card":hslToHex(h,sat,.16), "--ink":hslToHex(h,.4,.94),
      "--ink-soft":hslToHex(h,.2,.75), "--rose":acc, "--rose-deep":hslToHex(ah,clamp(as,.35,.85),.8),
      "--rose-line":hslToHex(h,sat,.25), "--shadow":"0 10px 30px -12px rgba(0,0,0,0.5)"
    };
  }
  function rgba(hex,al){ const c=hexToRgb(hex); return `rgba(${c[0]},${c[1]},${c[2]},${al})`; }

  const VARS = ["--blush","--card","--ink","--ink-soft","--rose","--rose-deep","--rose-line","--shadow","--on-rose"];
  function allThemes(){ return PRESETS.concat(state.custom); }
  function findTheme(id){ return allThemes().find(t=>t.id===id) || PRESETS[0]; }
  function systemDark(){ return !!(window.matchMedia && matchMedia("(prefers-color-scheme: dark)").matches); }
  function effectiveDark(){ return state.mode==="dark" || (state.mode==="system" && systemDark()); }

  function apply(){
    const root = document.documentElement;
    if(state.mode==="system") root.removeAttribute("data-theme"); else root.setAttribute("data-theme", state.mode);
    VARS.forEach(v=>root.style.removeProperty(v));
    const theme = findTheme(state.activeId);
    if(theme.id !== "pink"){
      const pal = paletteFor(theme, effectiveDark());
      Object.keys(pal).forEach(k=>root.style.setProperty(k, pal[k]));
      root.style.setProperty("--on-rose", lum(pal["--rose"]) > .42 ? "#2a1620" : "#ffffff");
    }
    renderPanel();
  }

  // ---- persistence ----
  function sanitize(raw){
    const out = {mode:"system", activeId:"pink", custom:[]};
    if(!raw || typeof raw!=="object") return out;
    if(["system","light","dark"].includes(raw.mode)) out.mode = raw.mode;
    (Array.isArray(raw.custom)?raw.custom:[]).slice(0,30).forEach(t=>{
      if(t && typeof t.id==="string" && isHex(t.accent) && isHex(t.bg) && isHex(t.card) && isHex(t.ink))
        out.custom.push({id:t.id.slice(0,40), name:String(t.name||"My theme").slice(0,40), accent:t.accent, bg:t.bg, card:t.card, ink:t.ink});
    });
    if(typeof raw.activeId==="string" && (PRESETS.some(p=>p.id===raw.activeId) || out.custom.some(c=>c.id===raw.activeId))) out.activeId = raw.activeId;
    return out;
  }
  function cacheLocal(){ try{ localStorage.setItem(KEY, JSON.stringify(state)); }catch(e){} }
  function persist(){
    cacheLocal();
    if(!sb || !userId) return;
    clearTimeout(saveTimer);
    saveTimer = setTimeout(async ()=>{
      const { error } = await sb.from("user_settings").upsert(
        {user_id:userId, mode:state.mode, active_theme:state.activeId, themes:state.custom, updated_at:new Date().toISOString()},
        {onConflict:"user_id"});
      setNote(error ? "Saved on this computer only (couldn't reach your account): " + error.message : "Saved to your account.");
    }, 400);
  }
  async function attach(client, uid){
    sb = client; userId = uid;
    const { data } = await sb.from("user_settings").select("*").maybeSingle();
    if(data){
      state = sanitize({mode:data.mode, activeId:data.active_theme, custom:data.themes});
      cacheLocal(); apply();
    } else { persist(); }   // first sign-in: push whatever this computer already uses
  }
  function detach(){ sb = null; userId = null; }

  // ---- UI ----
  let draft = null;   // theme being built in the editor
  function esc(s){ return String(s).replace(/[&<>"']/g, c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c])); }
  function setNote(t){ const n=document.getElementById("themeNote"); if(n) n.textContent=t||""; }
  function swatch(t){
    return `<button type="button" class="theme-swatch ${t.id===state.activeId?"active":""}" data-theme-id="${esc(t.id)}" title="${esc(t.name)}">
      <span class="swatch-dot" style="background:linear-gradient(135deg, ${t.bg} 0 50%, ${t.accent} 50% 100%); border-color:${t.ink}33"></span>
      <span class="swatch-name">${esc(t.name)}</span>
      ${t.builtin ? "" : `<span class="swatch-del" data-del-id="${esc(t.id)}" role="button" aria-label="Delete ${esc(t.name)}" title="Delete">✕</span>`}
    </button>`;
  }
  function renderPanel(){
    const body = document.getElementById("themeBody");
    if(!body) return;
    const typing = body.contains(document.activeElement) && document.activeElement.id==="themeName";
    if(typing) return;
    body.querySelectorAll("[data-mode]").forEach(b=>b.classList.toggle("active", b.dataset.mode===state.mode));
    document.getElementById("themeList").innerHTML = allThemes().map(swatch).join("");
    const ed = document.getElementById("themeEditor");
    if(draft){
      ed.classList.remove("hidden");
      document.getElementById("themeName").value = draft.name;
      ["accent","bg","card","ink"].forEach(k=>{ document.getElementById("tc_"+k).value = draft[k]; });
    } else ed.classList.add("hidden");
  }
  function openPanel(){ document.getElementById("themeOverlay").classList.remove("hidden"); setNote(""); renderPanel(); }
  function closePanel(){ document.getElementById("themeOverlay").classList.add("hidden"); draft=null; apply(); }

  function startDraft(){
    const base = findTheme(state.activeId);
    draft = {id:null, name:"My theme", accent:base.accent, bg:base.bg, card:base.card, ink:base.ink};
    previewDraft(); renderPanel();
  }
  function previewDraft(){
    if(!draft) return;
    const root = document.documentElement;
    const pal = paletteFor(draft, effectiveDark());
    Object.keys(pal).forEach(k=>root.style.setProperty(k, pal[k]));
    root.style.setProperty("--on-rose", lum(pal["--rose"]) > .42 ? "#2a1620" : "#ffffff");
  }
  function saveDraft(){
    if(!draft) return;
    const name = (document.getElementById("themeName").value.trim() || "My theme").slice(0,40);
    if(state.custom.length >= 30){ setNote("You can keep up to 30 custom themes — delete one first."); return; }
    const t = {id:"c-"+Date.now().toString(36)+Math.random().toString(36).slice(2,6), name, accent:draft.accent, bg:draft.bg, card:draft.card, ink:draft.ink};
    state.custom.push(t); state.activeId = t.id; draft = null;
    apply(); persist();
  }

  function wire(){
    document.getElementById("themeBtn").addEventListener("click", openPanel);
    document.getElementById("closeThemeBtn").addEventListener("click", closePanel);
    document.getElementById("themeOverlay").addEventListener("click", e=>{ if(e.target.id==="themeOverlay") closePanel(); });
    document.getElementById("themeBody").addEventListener("click", e=>{
      const del = e.target.closest("[data-del-id]");
      if(del){
        e.stopPropagation();
        const id = del.dataset.delId;
        state.custom = state.custom.filter(t=>t.id!==id);
        if(state.activeId===id) state.activeId="pink";
        apply(); persist(); return;
      }
      const sw = e.target.closest("[data-theme-id]");
      if(sw){ draft=null; state.activeId = sw.dataset.themeId; apply(); persist(); return; }
      const m = e.target.closest("[data-mode]");
      if(m){ state.mode = m.dataset.mode; if(draft) previewDraft(); apply(); if(draft) previewDraft(); persist(); return; }
      if(e.target.id==="newThemeBtn") startDraft();
      if(e.target.id==="saveThemeBtn") saveDraft();
      if(e.target.id==="cancelThemeBtn"){ draft=null; apply(); }
    });
    document.getElementById("themeEditor").addEventListener("input", e=>{
      if(!draft) return;
      const id = e.target.id;
      if(id==="themeName") draft.name = e.target.value;
      else if(id.startsWith("tc_")){ draft[id.slice(3)] = e.target.value; previewDraft(); }
    });
    if(window.matchMedia) matchMedia("(prefers-color-scheme: dark)").addEventListener("change", ()=>{ if(state.mode==="system") apply(); });
  }

  // ---- start-up: apply cached choice immediately ----
  try{ state = sanitize(JSON.parse(localStorage.getItem(KEY))); }catch(e){}
  document.addEventListener("DOMContentLoaded", ()=>{ wire(); apply(); });
  window.Themes = { attach, detach };
})();
