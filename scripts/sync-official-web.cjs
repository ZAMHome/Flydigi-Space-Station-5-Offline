const fs = require("node:fs/promises");
const path = require("node:path");

const ROOT = process.cwd();
const EXT = "https://raw.githubusercontent.com/ZAMHome/Space-Station-5-web-/main/Flydigi-Space-Station-RU-Extension-2.0.0";
const SITES = {
  station: "https://space_station.flydigi.com/",
  keyboard: "https://keyboard.flydigi.com/"
};
const USER_AGENT = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36";
const ASSET_EXT = /\.(?:m?js|css|wasm|json|png|jpe?g|webp|svg|woff2?|ttf|otf|eot|gif|ico|mp4|webm)$/i;

async function get(url) {
  let lastError;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const response = await fetch(url, {
        headers: { "user-agent": USER_AGENT, "accept": "*/*" },
        redirect: "follow",
        signal: AbortSignal.timeout(75000)
      });
      if (response.ok) return response;

      const error = new Error("HTTP " + response.status + " for " + url);
      if (response.status < 500 || attempt === 3) throw error;
      lastError = error;
    } catch (error) {
      lastError = error;
      const retryable = error?.name === "TimeoutError" ||
        error?.name === "AbortError" ||
        error?.name === "TypeError" ||
        /HTTP 5\d\d/.test(String(error));
      if (!retryable || attempt === 3) {
        const detailed = new Error("Request failed for " + url + " after " + attempt + " attempt(s): " + String(error?.message || error));
        detailed.name = error?.name || "Error";
        throw detailed;
      }
    }

    console.warn("[FSS5] Temporary download failure; retrying", attempt + "/2:", url);
    await new Promise(resolve => setTimeout(resolve, attempt * 1500));
  }
  throw lastError;
}
async function getAsset(url) {
  let lastError;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const response = await fetch(url, {
        headers: { "user-agent": USER_AGENT, "accept": "*/*" },
        redirect: "follow",
        signal: AbortSignal.timeout(75000)
      });
      if (!response.ok) throw new Error("HTTP " + response.status + " for " + url);
      const buffer = Buffer.from(await response.arrayBuffer());
      if (!buffer.length) throw new Error("Empty asset: " + url);
      return { response, buffer };
    } catch (error) {
      lastError = error;
      const retryable = error?.name === "TimeoutError" ||
        error?.name === "AbortError" ||
        error?.name === "TypeError" ||
        /HTTP 5\d\d/.test(String(error));
      if (!retryable || attempt === 3) {
        const detailed = new Error("Asset transfer failed for " + url + " after " + attempt + " attempt(s): " + String(error?.message || error));
        detailed.name = error?.name || "Error";
        throw detailed;
      }
      console.warn("[FSS5] Asset transfer interrupted; retrying", attempt + "/2:", url);
      await new Promise(resolve => setTimeout(resolve, attempt * 1500));
    }
  }
  throw lastError;
}
async function getText(url) { return (await get(url)).text(); }
function safeDestination(baseDir, pathname) {
  const clean = decodeURIComponent(pathname).replace(/^\/+/, "");
  const dest = path.resolve(baseDir, clean);
  const rel = path.relative(baseDir, dest);
  if (rel.startsWith("..") || path.isAbsolute(rel)) throw new Error("Unsafe asset path: " + pathname);
  return dest;
}
function refsFrom(source, currentUrl) {
  const found = new Set();
  const patterns = [
    /(?:from\s*|import\s*\(\s*)["']([^"']+)["']/g,
    /url\(\s*["']?([^)"']+)["']?\s*\)/g,
    /["']((?:\/|\.{1,2}\/)?(?:assets|images|static)\/[^"' ]+\.(?:m?js|css|wasm|json|png|jpe?g|webp|svg|woff2?|ttf|otf|eot|gif|ico|mp4|webm)(?:\?[^"']*)?)["']/g,
    /(\/(?:assets|images|static)\/[^"'()\s<>]+?\.(?:m?js|css|wasm|json|png|jpe?g|webp|svg|woff2?|ttf|otf|eot|gif|ico|mp4|webm)(?:\?[^"'()\s<>]*)?)/g
  ];
  for (const re of patterns) {
    let match;
    while ((match = re.exec(source))) {
      const raw = match[1];
      if (!raw || raw.startsWith("data:") || raw.startsWith("blob:")) continue;
      try {
        const rootAsset = raw.replace(/^(?:\.\/|\/)/, "");
        const url = /^(?:assets|images|static)\//.test(rootAsset)
          ? new URL("/" + rootAsset, new URL(currentUrl).origin)
          : new URL(raw, currentUrl);
        if (url.origin !== new URL(currentUrl).origin || !ASSET_EXT.test(url.pathname)) continue;
        if (!/^\/(?:assets|images|static)\//.test(url.pathname)) continue;
        url.hash = "";
        found.add(url.href);
      } catch {}
    }
  }
  return [...found];
}
function htmlEntryUrls(html, base) {
  const out = new Set(refsFrom(html, base));
  const re = /<[^>]+(?:src|href)\s*=\s*["']([^"']+)["'][^>]*>/gi;
  let m;
  while ((m = re.exec(html))) {
    try {
      const u = new URL(m[1], base);
      if (u.origin === new URL(base).origin && ASSET_EXT.test(u.pathname) && /^\/(?:assets|images|static)\//.test(u.pathname)) out.add(u.href);
    } catch {}
  }
  return [...out];
}
async function downloadGraph(html, base, outDir, prefix) {
  const queue = htmlEntryUrls(html, base);
  const queued = new Set(queue);
  const required = new Set(queue.filter(url => /\.(?:m?js|css|wasm)$/i.test(new URL(url).pathname)));
  const seen = new Set();
  let completed = 0;
  console.log("Starting official asset graph:", base, "initial assets:", queue.length);

  async function downloadOne(url) {
    if (seen.has(url)) return [];
    seen.add(url);
    const parsed = new URL(url);
    const dest = safeDestination(outDir, prefix + parsed.pathname);
    await fs.mkdir(path.dirname(dest), { recursive: true });

    let response;
    let buffer;
    try {
      const asset = await getAsset(url);
      response = asset.response;
      buffer = asset.buffer;
    } catch (error) {
      const optionalPath = /\/(?:locales|configs)\//i.test(parsed.pathname);
      const optionalFailure = /HTTP 404/.test(String(error)) || error?.name === "TimeoutError" || error?.name === "AbortError";
      if ((!required.has(url) || optionalPath) && optionalFailure) {
        console.warn("Skipping optional resource not published by Flydigi:", parsed.pathname);
        completed++;
        return [];
      }
      throw error;
    }
    const type = (response.headers.get("content-type") || "").toLowerCase();
    const isTextAsset = /javascript|ecmascript|text\/css/.test(type) || /\.(?:m?js|css)$/i.test(parsed.pathname);
    const source = isTextAsset ? buffer.toString("utf8") : null;
    const localSource = prefix === "keyboard" && source !== null
      ? rewriteKeyboardAssetPaths(source)
      : source;
    await fs.writeFile(dest, localSource === null || localSource === source ? buffer : Buffer.from(localSource, "utf8"));

    const refs = source === null ? [] : refsFrom(source, url);
    for (const ref of refs) {
      if (/\.(?:m?js|css|wasm)(?:\?|$)/i.test(new URL(ref).pathname)) required.add(ref);
    }
    completed++;
    if (completed % 25 === 0) console.log("Downloaded", completed, "assets for", base, "(queued:", queue.length - completed, ")");
    return refs;
  }

  let cursor = 0;
  while (cursor < queue.length) {
    const batch = queue.slice(cursor, cursor + 12);
    cursor += batch.length;
    const additions = await Promise.all(batch.map(downloadOne));
    for (const refs of additions) {
      for (const ref of refs) {
        if (!queued.has(ref)) {
          queued.add(ref);
          queue.push(ref);
        }
      }
    }
  }

  console.log("Downloaded", seen.size, "official assets from", base);
  return seen;
}
function externalHeadTags(html) {
  const tags = [];
  const re = /<(?:script|link)\b[^>]*>/gi;
  let m;
  while ((m = re.exec(html))) {
    const tag = m[0];
    if (/^<script\b/i.test(tag) && /\btype=["']module["']/i.test(tag) && /\bsrc=/i.test(tag)) tags.push(tag);
    else if (/^<link\b/i.test(tag) && /\brel=["'](?:modulepreload|stylesheet)["']/i.test(tag)) tags.push(tag);
  }
  return [...new Set(tags)];
}
function replaceExternalHead(existing, official) {
  const tags = externalHeadTags(official);
  const entry = tags.find(tag => /^<script\b/i.test(tag));
  const headAssets = tags.filter(tag => /^<link\b/i.test(tag));
  if (!entry || !headAssets.some(tag => /rel=["']stylesheet["']/i.test(tag))) {
    throw new Error("Official Space Station page has no module entry point or stylesheet.");
  }

  // Keep preload/styles in <head>, but run React only after the body and #root
  // have been parsed. This also neutralizes an accidental async module tag.
  const safeEntry = entry
    .replace(/\sasync(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+))?/i, "")
    .replace(/\sdefer(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+))?/i, "");
  let clean = existing
    .replace(/<script\b(?=[^>]*\btype=["']module["'])(?=[^>]*\bsrc=)[^>]*>\s*<\/script>/gi, "")
    .replace(/<link\b(?=[^>]*\brel=["'](?:modulepreload|stylesheet)["'])[^>]*>/gi, "");
  if (!/<div\s+id=["']root["']\s*>\s*<\/div>/i.test(clean)) {
    throw new Error("Offline shell is missing the React #root container.");
  }
  clean = clean.replace(/<\/head>/i, "\n" + headAssets.join("\n") + "\n</head>");
  if (!/<body\b/i.test(clean) || !/<\/body>/i.test(clean)) {
    throw new Error("Offline shell has no complete body element.");
  }
  return clean.replace(/<\/body>/i, "\n" + safeEntry + "\n</body>");
}
function extractObject(source, name) {
  const marker = "const " + name + "={";
  const start = source.indexOf(marker);
  if (start < 0) throw new Error("Could not locate " + name + " dictionary in localization source.");
  const open = source.indexOf("{", start);
  let depth = 0, quote = null, escaped = false;
  for (let i = open; i < source.length; i++) {
    const c = source[i];
    if (quote) {
      if (escaped) escaped = false;
      else if (c === "\\") escaped = true;
      else if (c === quote) quote = null;
      continue;
    }
    if (c === '"' || c === "'" || c === "\`") { quote = c; continue; }
    if (c === "{") depth++;
    else if (c === "}" && --depth === 0) return source.slice(open, i + 1);
  }
  throw new Error("Unterminated " + name + " dictionary.");
}
async function writeText(file, text) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, text, "utf8");
}

function rewriteKeyboardAssetPaths(source) {
  return source
    .replaceAll("https://keyboard.flydigi.com/assets/", "/keyboard/assets/")
    .replaceAll("https://keyboard.flydigi.com/images/", "/keyboard/images/")
    .replace(/(["'`(])\/assets\//g, "$1/keyboard/assets/")
    .replace(/(["'`(])\/images\//g, "$1/keyboard/images/");
}

async function collectFiles(dir, relative = "") {
  const result = [];
  let entries = [];
  try { entries = await fs.readdir(dir, { withFileTypes: true }); }
  catch (error) { if (error.code === "ENOENT") return result; throw error; }
  for (const entry of entries) {
    const rel = path.join(relative, entry.name);
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) result.push(...await collectFiles(full, rel));
    else if (entry.isFile()) result.push({ full, relative: rel });
  }
  return result;
}

async function copySharedStaticAssets() {
  const keyboardRoot = path.join(ROOT, "keyboard", "assets");
  const stationRoot = path.join(ROOT, "assets");
  const media = /\.(?:woff2?|ttf|otf|eot|svg|png|jpe?g|webp|gif|ico)$/i;
  let copied = 0;
  for (const file of await collectFiles(keyboardRoot)) {
    if (!media.test(file.relative)) continue;
    const destination = path.join(stationRoot, file.relative);
    try { await fs.access(destination); continue; }
    catch (error) { if (error.code !== "ENOENT") throw error; }
    await fs.mkdir(path.dirname(destination), { recursive: true });
    await fs.copyFile(file.full, destination);
    copied++;
  }
  return copied;
}

async function repairMissingFontSources() {
  let trimmed = 0;
  let removed = 0;
  for (const root of ["assets", "keyboard/assets"]) {
    for (const file of await collectFiles(path.join(ROOT, root))) {
      if (!file.full.endsWith(".css")) continue;
      const css = await fs.readFile(file.full, "utf8");
      const blocks = [...css.matchAll(/@font-face\s*\{[^}]*\}/g)];
      let output = css;
      for (const match of blocks.reverse()) {
        const block = match[0];
        if (/url\(\s*["']?data:/i.test(block)) continue;
        const srcMatch = block.match(/\bsrc\s*:\s*([^;]+);/i);
        if (!srcMatch) continue;
        const sources = srcMatch[1].split(/,(?![^()]*\))/).map(x => x.trim());
        const valid = [];
        for (const source of sources) {
          const urlMatch = source.match(/url\(\s*["']?([^)"']+)["']?\s*\)/i);
          if (!urlMatch || /^(?:data:|https?:|\/\/)/i.test(urlMatch[1])) {
            valid.push(source);
            continue;
          }
          const cssRelative = path.relative(ROOT, file.full).split(path.sep).join("/");
          const url = new URL(urlMatch[1], "http://127.0.0.1/" + cssRelative);
          if (url.origin !== "http://127.0.0.1") {
            valid.push(source);
            continue;
          }
          const target = path.join(ROOT, decodeURIComponent(url.pathname).replace(/^\/+/, ""));
          try { await fs.access(target); valid.push(source); } catch {}
        }
        let replacement;
        if (!valid.length) {
          replacement = "";
          removed++;
        } else {
          replacement = block.replace(srcMatch[0], "src:" + valid.join(",") + ";");
          if (valid.length !== sources.length) trimmed++;
        }
        output = output.slice(0, match.index) + replacement + output.slice(match.index + block.length);
      }
      if (output !== css) await fs.writeFile(file.full, output, "utf8");
    }
  }
  return { trimmed, removed };
}

async function preserveCustomLocaleAssets() {
  const relativePaths = [
    "assets/AppLanguage",
    "assets/keyboard-XQURQ1BV.svg",
    "assets/ru.js",
    "assets/ru.json",
    "keyboard/assets/AppLanguage"
  ];
  const backupRoot = path.join(ROOT, ".sync-preserve");
  await fs.rm(backupRoot, { recursive: true, force: true });
  const saved = [];
  for (const relative of relativePaths) {
    const source = path.join(ROOT, relative);
    try {
      await fs.access(source);
      const backup = path.join(backupRoot, relative);
      await fs.mkdir(path.dirname(backup), { recursive: true });
      await fs.cp(source, backup, { recursive: true });
      saved.push(relative);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
  return async () => {
    for (const relative of saved) {
      const backup = path.join(backupRoot, relative);
      const destination = path.join(ROOT, relative);
      await fs.mkdir(path.dirname(destination), { recursive: true });
      await fs.cp(backup, destination, { recursive: true, force: false, errorOnExist: false });
    }
    await fs.rm(backupRoot, { recursive: true, force: true });
  };
}

(async () => {
  const stationHtml = await getText(SITES.station);
  const keyboardHtml = await getText(SITES.keyboard);
  const stationDir = path.join(ROOT, "assets");
  const keyboardAssetsDir = path.join(ROOT, "keyboard", "assets");
  const restoreCustomLocales = await preserveCustomLocaleAssets();
  try {
    await fs.rm(stationDir, { recursive: true, force: true });
    await fs.rm(keyboardAssetsDir, { recursive: true, force: true });
    await fs.mkdir(stationDir, { recursive: true });
    await fs.mkdir(keyboardAssetsDir, { recursive: true });

    await downloadGraph(stationHtml, SITES.station, ROOT, "");
    await downloadGraph(keyboardHtml, SITES.keyboard, ROOT, "keyboard");
  } catch (error) {
    await restoreCustomLocales();
    throw error;
  }
  await restoreCustomLocales();
  const copiedSharedAssets = await copySharedStaticAssets();
  const fontRepair = await repairMissingFontSources();
  console.log("Shared assets copied:", copiedSharedAssets, "font sources trimmed:", fontRepair.trimmed, "font faces removed:", fontRepair.removed);

  const stationIndex = await fs.readFile(path.join(ROOT, "index.html"), "utf8");
  await writeText(path.join(ROOT, "index.html"), replaceExternalHead(stationIndex, stationHtml));

  const localeBootstrap = '<script>try{if(!localStorage.getItem("keyboard.standalone.locale"))localStorage.setItem("keyboard.standalone.locale","ru");document.documentElement.lang=localStorage.getItem("keyboard.standalone.locale")||"ru"}catch(e){}</script>';
  let localKeyboardHtml = keyboardHtml
    .replace(/(["'])\/assets\//g, "$1/keyboard/assets/")
    .replace(/(["'])\/images\//g, "$1/keyboard/images/");
  if (!/name=["']keyboard-standalone["']/i.test(localKeyboardHtml)) {
    localKeyboardHtml = localKeyboardHtml.replace(/<head[^>]*>/i, m => m + '<meta name="keyboard-standalone" content="true"/>');
  }
  if (!localKeyboardHtml.includes("keyboard.standalone.locale")) {
    localKeyboardHtml = localKeyboardHtml.replace(/<head[^>]*>/i, m => m + localeBootstrap);
  }
  await writeText(path.join(ROOT, "keyboard", "index.html"), localKeyboardHtml);

  const manifest = JSON.parse(await getText(EXT + "/manifest.json"));
  const runtime = await getText(EXT + "/patched/i18n-runtime.js");
  const controller = await getText(EXT + "/patched/i18n-controller.js");
  const keyboardPatch = await getText(EXT + "/patched/keyboard-index.js");
  const stationEntrySrc = /<script\b[^>]*\btype=["']module["'][^>]*\bsrc=["']([^"']+)["'][^>]*>/i.exec(stationHtml)?.[1];
  if (!stationEntrySrc) throw new Error("Could not identify the official Space Station entry bundle.");
  const stationEntryUrl = new URL(stationEntrySrc, SITES.station).href;
  const stationEntrySource = await getText(stationEntryUrl);

  // The official entry bundle initializes i18next before mounting React.
  // Keep this initialization synchronous so an Electron renderer cannot remain
  // on a blank #root while waiting for the deferred init callback.
  const stationEntryName = path.posix.basename(new URL(stationEntryUrl).pathname);
  const stationEntryPath = path.join(ROOT, "assets", stationEntryName);
  let stationEntryLocal = await fs.readFile(stationEntryPath, "utf8");
  const asyncI18nInit = "resources:{},lng:e.readLanguage(),detection:";
  const syncI18nInit = "resources:{},lng:e.readLanguage(),initImmediate:!1,detection:";
  const initCount = stationEntryLocal.split(asyncI18nInit).length - 1;
  if (initCount === 1) {
    stationEntryLocal = stationEntryLocal.replace(asyncI18nInit, syncI18nInit);
    await writeText(stationEntryPath, stationEntryLocal);
    console.log("Applied Electron-safe synchronous i18n initialization to", stationEntryName);
  } else if (initCount === 0 && stationEntryLocal.includes(syncI18nInit)) {
    console.log("Electron-safe synchronous i18n initialization already present in", stationEntryName);
  } else {
    throw new Error("Could not safely patch the official i18n startup sequence in " + stationEntryName + " (matches: " + initCount + "). Refusing to produce a potentially blank application.");
  }
  const i18nNames = [...new Set([...stationEntrySource.matchAll(/from["']\.\/(i18n-[^"']+\.js)["']/g)].map(match => match[1]))];
  if (i18nNames.length < 2) throw new Error("The current Space Station entry bundle no longer exposes the two expected i18n modules; localization patch must be reviewed.");
  const i18nSources = await Promise.all(i18nNames.map(name => getText(new URL("assets/" + name, SITES.station).href)));
  const runtimeIndex = i18nSources.findIndex(source => source.includes("createContext") && source.includes("useTranslation"));
  const controllerIndex = i18nSources.findIndex((source, index) => index !== runtimeIndex && /from["']\.\/i18n-[^"']+\.js["']/.test(source));
  if (runtimeIndex < 0 || controllerIndex < 0) throw new Error("Could not safely match localization patches to the current i18n module roles.");
  const runtimeName = i18nNames[runtimeIndex];
  const controllerName = i18nNames[controllerIndex];
  const runtimeFile = runtime.replaceAll("https://space_station.flydigi.com/assets/", "/assets/");
  const controllerFile = controller
    .replaceAll("https://space_station.flydigi.com/assets/", "/assets/")
    .replaceAll("./i18n-runtime.js", "./" + runtimeName);
  const keyboardFile = rewriteKeyboardAssetPaths(keyboardPatch)
    .replaceAll("https://space_station.flydigi.com/assets/", "/assets/");
  await writeText(path.join(ROOT, "assets", runtimeName), runtimeFile);
  await writeText(path.join(ROOT, "assets", controllerName), controllerFile);

  const keyboardEntry = /<script\b[^>]*\bsrc=["']([^"']+\.js)["'][^>]*>/i.exec(keyboardHtml)?.[1] || "";
  const keyboardEntryName = path.posix.basename(new URL(keyboardEntry, SITES.keyboard).pathname);
  if (keyboardEntryName === "index-BBTFRQvA.js") {
    await writeText(path.join(ROOT, "keyboard", "assets", keyboardEntryName), keyboardFile);
    console.log("Applied verified Keyboard localization patch to", keyboardEntryName);
  } else {
    throw new Error(
      "Keyboard bundle changed to " + keyboardEntryName +
      "; the RU patch was built for index-BBTFRQvA.js. Refusing to produce a partially localized build."
    );
  }

  const extensionContent = await getText(EXT + "/content.js");
  const newDictionary = extractObject(extensionContent, "TEXT_RU");
  const overlayPath = path.join(ROOT, "offline-ru-overlay.js");
  let overlay = await fs.readFile(overlayPath, "utf8");
  const overlayDictionary = extractObject(overlay, "TEXT_RU");
  overlay = overlay.replace(overlayDictionary, newDictionary);
  await writeText(overlayPath, overlay);

  const buildInfo = {
    generatedAt: new Date().toISOString(),
    spaceStationUrl: SITES.station,
    keyboardUrl: SITES.keyboard,
    localizationExtensionVersion: manifest.version,
    spaceStationEntry: externalHeadTags(stationHtml).find(x => /<script/i.test(x)) || null,
    keyboardEntry: keyboardEntryName,
    keyboardPatchApplied: keyboardEntryName === "index-BBTFRQvA.js",
    localizationModules: ["assets/" + runtimeName, "assets/" + controllerName],
    preservedLocaleAssets: ["assets/AppLanguage", "assets/keyboard-XQURQ1BV.svg", "assets/ru.js", "assets/ru.json", "keyboard/assets/AppLanguage"],
    copiedSharedAssets,
    fontRepair,
    notes: "Official web assets refreshed at build time; RU patches sourced from the ZAMHome localization extension. Keyboard absolute asset paths are rebased to /keyboard/assets/; unavailable font sources are removed only as a last resort."
  };
  await writeText(path.join(ROOT, "BUILD_INFO.json"), JSON.stringify(buildInfo, null, 2) + "\n");
  console.log("Official web assets and localization refreshed successfully. Extension:", manifest.version);
})().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
