const fs = require("node:fs/promises");
const path = require("node:path");

const ROOT = process.cwd();
const LOCAL_PREFIXES = ["/assets/", "/images/", "/keyboard/assets/", "/keyboard/images/"];

async function walk(dir) {
  const out = [];
  let entries = [];
  try { entries = await fs.readdir(dir, { withFileTypes: true }); }
  catch (error) { if (error.code === "ENOENT") return out; throw error; }
  for (const entry of entries) {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...await walk(file));
    else if (entry.isFile()) out.push(file);
  }
  return out;
}

async function assertLocalReference(raw, originFile, counts) {
  if (!raw || /^(?:data:|blob:|https?:|#|\/\/)/i.test(raw)) return;
  let url;
  try { url = new URL(raw, "http://127.0.0.1/"); } catch { return; }
  if (url.origin !== "http://127.0.0.1") return;
  const pathname = decodeURIComponent(url.pathname);
  if (!LOCAL_PREFIXES.some(prefix => pathname.startsWith(prefix))) return;
  const target = path.join(ROOT, pathname.replace(/^\/+/, ""));
  try { await fs.access(target); counts.ok++; }
  catch { counts.missing.push({ from: path.relative(ROOT, originFile), url: raw, target: path.relative(ROOT, target) }); }
}

(async () => {
  const counts = { ok: 0, missing: [] };
  for (const htmlPath of ["index.html", "keyboard/index.html"]) {
    const html = await fs.readFile(path.join(ROOT, htmlPath), "utf8");
    const re = /(?:src|href)\s*=\s*["']([^"']+)["']/gi;
    let match;
    while ((match = re.exec(html))) await assertLocalReference(match[1], path.join(ROOT, htmlPath), counts);
  }
  for (const root of ["assets", "keyboard/assets"]) {
    for (const cssPath of (await walk(path.join(ROOT, root))).filter(file => file.endsWith(".css"))) {
      const css = await fs.readFile(cssPath, "utf8");
      const re = /url\(\s*["']?([^)"']+)["']?\s*\)/gi;
      let match;
      while ((match = re.exec(css))) await assertLocalReference(match[1].trim(), cssPath, counts);
    }
  }
  const main = await fs.readFile(path.join(ROOT, "main.js"), "utf8");
  if (!main.includes("JSON.stringify({ data: [] })")) {
    throw new Error("Keyboard feature-flags endpoint must return { data: [] }.");
  }
  if (counts.missing.length) {
    for (const item of counts.missing) console.error("Missing local asset:", item);
    throw new Error(counts.missing.length + " local asset reference(s) are missing.");
  }
  console.log("Offline asset verification passed:", counts.ok, "local references; feature-flags schema valid.");
})().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
