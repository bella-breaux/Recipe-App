// Helpers for importing recipes from Instagram links and videos.
// Uses two optional command-line tools if they're installed: yt-dlp (fetch caption/video) and ffmpeg (grab frames).
const { execFile } = require("child_process");
const fs = require("fs");
const path = require("path");

const INSTAGRAM_HOSTS = new Set(["instagram.com", "www.instagram.com", "m.instagram.com", "instagr.am", "www.instagr.am"]);

function isInstagramUrl(raw) {
  let u;
  try { u = new URL(String(raw).trim()); } catch (e) { return false; }
  if (u.protocol !== "https:" && u.protocol !== "http:") return false;
  if (!INSTAGRAM_HOSTS.has(u.hostname.toLowerCase())) return false;
  return /^\/(?:[\w.]+\/)?(?:reel|reels|p|tv)\/[\w-]+/i.test(u.pathname);
}

function run(cmd, args, { timeout = 120000, maxBuffer = 50 * 1024 * 1024 } = {}) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout, maxBuffer, windowsHide: true }, (err, stdout, stderr) => {
      if (err) { err.stderr = String(stderr || ""); return reject(err); }
      resolve({ stdout: String(stdout), stderr: String(stderr || "") });
    });
  });
}

const toolCache = {};
async function hasTool(name, versionArg) {
  const c = toolCache[name];
  if (c && Date.now() - c.at < 30000) return c.ok;
  let ok = true;
  try { await run(name, [versionArg], { timeout: 8000 }); }
  catch (e) { ok = e.code !== "ENOENT"; }
  toolCache[name] = { ok, at: Date.now() };
  return ok;
}
const hasYtDlp = () => hasTool("yt-dlp", "--version");
const hasFfmpeg = () => hasTool("ffmpeg", "-version");

function ytdlpBase() {
  const args = ["--no-playlist", "--no-warnings", "--no-progress"];
  const b = (process.env.YTDLP_COOKIES_BROWSER || "").trim();
  if (/^[A-Za-z0-9:_\-./+]+$/.test(b)) args.push("--cookies-from-browser", b);   // e.g. "chrome" or "firefox"
  return args;
}

function explainYtdlpError(e) {
  const s = (e && e.stderr) || String(e && e.message || "");
  if (/login|log in|sign in|cookies|rate-limit|private|authentication/i.test(s))
    return "Instagram wants you signed in for that post. Set YTDLP_COOKIES_BROWSER=chrome (or firefox) in .env while you're logged in to Instagram in that browser, or upload the saved video instead.";
  if (/unsupported url|unable to extract|no video/i.test(s)) return "That post doesn't seem to contain a video I can read.";
  return "Couldn't fetch that Instagram post (" + s.split("\n").filter(Boolean).pop()?.slice(0, 160) + ").";
}

// Caption, thumbnail and length via yt-dlp (no download).
async function getPostInfo(url) {
  try {
    const { stdout } = await run("yt-dlp", [...ytdlpBase(), "--skip-download", "--dump-single-json", "--", url], { timeout: 60000 });
    const j = JSON.parse(stdout);
    return {
      caption: String(j.description || j.title || "").trim(),
      thumbnail: typeof j.thumbnail === "string" ? j.thumbnail : null,
      duration: Number(j.duration) || null
    };
  } catch (e) {
    const err = new Error(explainYtdlpError(e)); err.code = "import_failed"; throw err;
  }
}

// Instagram page meta tags look like:  123 likes, 4 comments - user on May 1, 2026: "Caption here".
function captionFromOgDescription(s) {
  const text = String(s || "").trim();
  const m = text.match(/:\s*["“]([\s\S]*)["”]\.?\s*$/);
  return (m ? m[1] : "").trim();
}

async function downloadVideo(url, dir) {
  try {
    await run("yt-dlp", [...ytdlpBase(), "-f", "mp4/best[ext=mp4]/best", "--max-filesize", "200M",
      "-o", path.join(dir, "post.%(ext)s"), "--", url], { timeout: 180000 });
  } catch (e) {
    const err = new Error(explainYtdlpError(e)); err.code = "import_failed"; throw err;
  }
  const f = fs.readdirSync(dir).find(n => n.startsWith("post."));
  if (!f) { const err = new Error("The video didn't download."); err.code = "import_failed"; throw err; }
  return path.join(dir, f);
}

// Evenly spaced frames, returned as JPEG buffers.
async function extractFrames(videoPath, dir, maxFrames = 10) {
  let duration = 0;
  try {
    const { stdout } = await run("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", videoPath], { timeout: 20000 });
    duration = parseFloat(stdout) || 0;
  } catch (e) { /* ffprobe missing: fall back to a fixed interval */ }
  const interval = duration ? Math.max(1.5, duration / (maxFrames + 1)) : 4;
  try {
    await run("ffmpeg", ["-y", "-loglevel", "error", "-i", videoPath,
      "-vf", `fps=1/${interval.toFixed(2)},scale=640:-2`, "-frames:v", String(maxFrames), "-q:v", "4",
      path.join(dir, "frame_%02d.jpg")], { timeout: 120000 });
  } catch (e) {
    const err = new Error(e.code === "ENOENT" ? "ffmpeg isn't installed (needed to look at video frames)." : "Couldn't read frames from that video.");
    err.code = "import_failed"; throw err;
  }
  const files = fs.readdirSync(dir).filter(n => /^frame_\d+\.jpg$/.test(n)).sort();
  if (!files.length) { const err = new Error("Couldn't read any frames from that video."); err.code = "import_failed"; throw err; }
  return files.map(n => fs.readFileSync(path.join(dir, n)));
}

module.exports = { isInstagramUrl, hasYtDlp, hasFfmpeg, getPostInfo, captionFromOgDescription, downloadVideo, extractFrames };
