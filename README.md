# The Recipe Box (local edition)

A pink-pastel recipe manager. Recipes, categories and photos are stored in your own
**Supabase** project, so you can sign in and see them from any computer. The AI
parts (organizing pasted text/PDFs/photos, importing links) run on a model in
**Ollama** on the computer you're using.

This repo lives at https://github.com/bella-breaux/Recipe-App.

## 1. Prerequisites

- [Node.js](https://nodejs.org) 18 or later
- [Ollama](https://ollama.com) installed and running
- At least one model pulled in Ollama, e.g.:
  ```
  ollama pull qwen3:8b
  ```
  Run `ollama list` any time to see the exact tags you have installed.

> **About images:** `qwen3:8b` is text-only. If you want the "Upload a photo"
> pane to work (reading a recipe card or guessing a dish from a photo), pull a
> vision-capable model too, e.g. `ollama pull qwen2.5vl:7b` or
> `ollama pull llava:7b`, and set `OLLAMA_VISION_MODEL` in `.env` (below).
> Pasting text and uploading PDFs work fine with a text-only model.

## 2. Install & configure (first time only)

```
npm install
copy .env.example .env      (Mac/Linux: cp .env.example .env)
```

Open `.env` and fill in:

- `SUPABASE_URL` and `SUPABASE_PUBLISHABLE_KEY` (Supabase dashboard > Project Settings > API).
  Use the *publishable* key only — never a secret/service_role key.
- `OLLAMA_MODEL` to match what you pulled (and `OLLAMA_VISION_MODEL` if you pulled a vision model).

## 3. Run it

### Option A — double-click launcher (easiest)

Make sure Ollama is running, then just double-click **`start-recipe-box.bat`**
in this folder. The first time, it installs dependencies for you; every time,
it starts the server and opens **http://localhost:3000** in your browser
automatically. Leave its console window open while you use the app — closing
it stops the server.

Want a Desktop icon? Double-click **`create-desktop-shortcut.bat`** once — it puts a
cherry blossom "The Recipe Box" shortcut on your Desktop (starts minimized). You can pin it
to the taskbar from there.

### Option B — from a terminal

```
npm start
```
then open **http://localhost:3000** yourself.

## Using it from multiple computers

On each computer: clone the repo, run `npm install`, copy `.env.example` to `.env`
with the same two Supabase values, and start the app. Sign in with the same email
and password and your recipes appear. The first time, choose **Create an account**
and confirm the email Supabase sends you. Once your account exists you can turn off
new sign-ups in the Supabase dashboard (Authentication > Sign In / Providers) so
nobody else can register.

Note: Ollama is local to each computer, so AI features (organizing text, photos,
link import) only work on machines where Ollama is running. Viewing, editing,
searching and unit conversion work anywhere.

## Using it on your phone

The front end is published to GitHub Pages by the **Deploy phone app** workflow at
`https://bella-breaux.github.io/recipe-app/`. Open it in Chrome on your phone, sign in, then use
**⋮ → Add to Home screen** (or **Install app**) to get a Recipe Box icon.

On the phone you can browse, search, edit, print and type in recipes as usual. Anything that needs
the AI (a link, Instagram post, pasted text, photo or PDF) is saved to the **import queue** instead.
The 🕒 **Queue** button shows each import and whether it's waiting, being organized, finished or failed.

Whenever the Recipe Box is open on your laptop (and Ollama is running), it picks up waiting imports,
organizes them and adds them to your box. It checks when it starts, when you switch back to the
window, and every couple of minutes while it's open. Failed imports can be retried from the queue.

Setup (once): the repository secrets `SUPABASE_URL` and `SUPABASE_PUBLISHABLE_KEY`, and
**Settings → Pages → Source: GitHub Actions**. For sign-up and password-reset emails to link back to
the phone app, add `https://bella-breaux.github.io/recipe-app/` under Supabase
**Authentication → URL Configuration → Redirect URLs**.

## Appearance and calories

- **🎨 Appearance** (top bar): choose Match my device / Light / Dark, pick a ready-made theme,
  or create your own (accent, background, cards, text) and save it. Dark versions of custom
  themes are generated automatically. Your choice follows your account to other computers.
- **Calories per serving**: type your own, or leave it blank and the local AI estimates it when
  you save (or press ✨ Estimate). Estimated values are shown with a "~" and can be overwritten.
  Estimates need Ollama running; if it isn't, the recipe just saves without calories.

## Printing

Open a recipe and click the 🖨️ button. The print view shows only that recipe in plain black on white
(whatever theme you use), with the amounts in the unit system you've chosen (US or Metric). In the
print window you can also choose **Save as PDF**.

If the recipe has a photo, you first pick its size: **Large** (full width across the top), **Small**
(beside the title) or **None**. Small usually fits a whole recipe on one page. Your choice is remembered
on that device. The print layout uses compact type and puts the ingredients in two columns.

Included recipes (like a lemon curd attached to a cake) print as their own recipe on a new page,
with a "For:" line naming the recipe they belong to.

## Instagram links, videos and genres

- **Genres**: tag recipes with things like Asian, Italian or Vegan (tick as many as you like, or add
  your own). A filter row above your recipes lets you show just one genre. The AI suggests genres
  when it organizes a recipe, and you can change them.
- **Instagram**: paste a reel or post link into *Recipe link* and click Import. The app reads the
  caption. If the caption has no amounts, it downloads the video, looks at frames from it, and
  estimates the missing amounts. Estimated amounts are marked with `~` and a dashed box so you
  can check them before saving.
- **Upload a video**: if a link won't import, save the reel to your phone/computer and use the
  *Upload a video* tab (add the caption too, if it has one).

To let it watch videos you need three one-time installs on the computer running the app:

```
winget install yt-dlp
winget install ffmpeg
ollama pull qwen2.5vl:7b        (then set OLLAMA_VISION_MODEL=qwen2.5vl:7b in .env)
```

Then restart the app. Reading video frames is the slow part (a few minutes on a local model), and
amounts guessed from a video are only rough. Instagram sometimes blocks downloads or asks for a
login; see `YTDLP_COOKIES_BROWSER` in `.env.example`. Only import posts for your own personal use,
and note that downloading from Instagram may go against its terms of service.

## Sub-sections (crumble toppings, glazes, fillings)

Small parts of a recipe that don't need to be their own saved recipe can be grouped under a heading inside it, so a pumpkin bread can list its streusel ingredients and steps separately from the bread.

- When you import a recipe, the AI adds headings when the recipe has separate parts. Website recipes that already split their steps into sections keep those names.
- In the editor, choose **+ Add sub-section** under Ingredients or Steps and type a name. Drag any row (ingredient, step or heading) by its ⠿ handle to move it, with a mouse or a finger.
- PDFs and pasted recipes that group ingredients under lines like "For the Raspberry Frosting" keep those groups, even if the AI misses them.
- When a recipe names its pans (for example "three 9-inch cake pans"), the steps that pour or divide the batter say which pans to use.
- Step numbers start again at 1 under each heading.
- For a bigger part you want to reuse in other recipes (like a lemon curd), save it as its own recipe and attach it under **Parts of this recipe** instead (see Sub-recipes).

## Sub-recipes (parts of a recipe)

A recipe can include other recipes, e.g. a Lemon Meringue Cake that includes Lemon Curd and Swiss Meringue.

- Open a recipe's edit form and use **Parts of this recipe** to attach saved recipes. Give each a label, and reorder with the arrows.
- When saving a *new* recipe (such as the lemon curd), choose **Add this as a part of another recipe** to attach it straight away.
- The parent's detail view groups each part under **Included recipes**, and each part shows a **Part of** link back to its parent. Cards show "+N parts".
- Parts are linked, not copied, so editing the curd updates every recipe that uses it. Deleting a recipe removes it from parents that use it (you get a warning first).
- Calories and shopping lists are not combined across parts.

## Moving recipes from the old local version

If you used the earlier version that saved to `Documents\Recipes`, run this once
(after creating your account and signing in at least once):

```
npm run import-local
```

It asks for your email and password, then copies every recipe, its photo, and your
category list into Supabase. Safe to re-run; recipes already imported are skipped.
Your original files are left untouched.

## 4. Turning it into a real `.exe`

The `.bat` launcher above already gives you a double-clickable way to start
the app without typing commands. If you want an actual standalone
`RecipeBox.exe` (one file, no visible Node project, shareable with another
Windows PC that has Ollama but not Node installed), build one with
[`pkg`](https://github.com/yao-pkg/pkg):

```
npm install
npm run build:exe
```

This creates `dist\RecipeBox.exe`. Double-click it (or make a desktop
shortcut) to start the server — it still reads `.env` and syncs with
Supabase exactly as before, so keep `.env` next to the `.exe` if
you move it out of this folder. It opens the server only; open
**http://localhost:3000** in your browser yourself (the `.bat` launcher is the
one that opens the browser automatically).

> `pkg` bundles Node and your code into one file but does **not** bundle
> Ollama itself — Ollama still needs to be installed and running separately
> on whatever machine runs the `.exe`.

## Project layout

```
server.js               Express server: serves the app + config, Ollama proxy, link fetching
public/index.html        App shell
public/styles.css        Pink pastel styling
public/app.js             Front-end logic
public/theme.js           Light/dark mode and custom themes
start-recipe-box.bat      Double-click launcher (installs deps, starts server, opens browser)
.env.example              Copy to .env and fill in
```
