# The Recipe Box (local edition)

A pink-pastel recipe manager that runs entirely on your own machine. Recipes are
stored as plain files in `Documents\Recipes` (or wherever you point it), and
recipe parsing is done by a model running locally in **Ollama** — nothing
leaves your computer.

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

## 2. Install & configure

```
npm install
copy .env.example .env      (Mac/Linux: cp .env.example .env)
```

Open `.env` and set `OLLAMA_MODEL` to match what you actually pulled (and
`OLLAMA_VISION_MODEL` if you pulled a vision model). The defaults for
`OLLAMA_URL` and `RECIPES_DIR` are fine for most people.

## 3. Run it

Make sure Ollama is running (`ollama serve`, or just have the Ollama app open),
then:

```
npm start
```

Open **http://localhost:3000** in your browser. Your recipes will be saved to
`Documents\Recipes` on your machine (a `data/` folder for the recipe files, an
`images/` folder for photos, and `categories.json` for your category list) —
back that folder up or sync it however you like, since it's just plain files.

## 4. Publishing this to your own GitHub repo

This project isn't pushed anywhere yet — here's how to put it on GitHub:

1. Create a new **empty** repository on GitHub (no README/license — this
   project already has one), e.g. `recipe-box`.
2. In this project folder, run:
   ```
   git init
   git add .
   git commit -m "Initial commit"
   git branch -M main
   git remote add origin https://github.com/<your-username>/recipe-box.git
   git push -u origin main
   ```
   (`.env` and `node_modules/` are already excluded via `.gitignore`, so your
   local settings and dependencies won't be uploaded.)

Anyone who clones the repo (including future-you on another machine) just
needs to repeat steps 1–3 above (`npm install`, copy `.env.example` to `.env`,
`npm start`) to get running — your actual recipes stay local since they live
in `Documents\Recipes`, not in the repo.

## Project layout

```
server.js            Express server: recipe file storage + Ollama proxy
public/index.html    App shell
public/styles.css    Pink pastel styling
public/app.js        Front-end logic
.env.example          Copy to .env and fill in
```
