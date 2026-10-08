# The Recipe Box (local edition)

A pink-pastel recipe manager that runs entirely on your own machine. Recipes are
stored as plain files in `Documents\Recipes` (or wherever you point it), and
recipe parsing is done by a model running locally in **Ollama** — nothing
leaves your computer.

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

Open `.env` and set `OLLAMA_MODEL` to match what you actually pulled (and
`OLLAMA_VISION_MODEL` if you pulled a vision model). The defaults for
`OLLAMA_URL` and `RECIPES_DIR` are fine for most people.

## 3. Run it

### Option A — double-click launcher (easiest)

Make sure Ollama is running, then just double-click **`start-recipe-box.bat`**
in this folder. The first time, it installs dependencies for you; every time,
it starts the server and opens **http://localhost:3000** in your browser
automatically. Leave its console window open while you use the app — closing
it stops the server.

### Option B — from a terminal

```
npm start
```
then open **http://localhost:3000** yourself.

Either way, your recipes are saved to `Documents\Recipes` on your machine (a
`data/` folder for the recipe files, an `images/` folder for photos, and
`categories.json` for your category list) — back that folder up or sync it
however you like, since it's just plain files.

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
shortcut) to start the server — it still reads `.env` and writes to
`Documents\Recipes` exactly as before, so keep `.env` next to the `.exe` if
you move it out of this folder. It opens the server only; open
**http://localhost:3000** in your browser yourself (the `.bat` launcher is the
one that opens the browser automatically).

> `pkg` bundles Node and your code into one file but does **not** bundle
> Ollama itself — Ollama still needs to be installed and running separately
> on whatever machine runs the `.exe`.

## Project layout

```
server.js               Express server: recipe file storage + Ollama proxy
public/index.html        App shell
public/styles.css        Pink pastel styling
public/app.js             Front-end logic
start-recipe-box.bat      Double-click launcher (installs deps, starts server, opens browser)
.env.example              Copy to .env and fill in
```
