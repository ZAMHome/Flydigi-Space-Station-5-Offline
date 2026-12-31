const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");

const ROOT = path.resolve(__dirname, "..");
const TARGETS = [
  "assets",
  "keyboard/assets",
  "index.html",
  "keyboard/index.html",
  "offline-ru-overlay.js",
  "BUILD_INFO.json"
];

async function exists(file) {
  try { await fs.lstat(file); return true; }
  catch (error) { if (error.code === "ENOENT") return false; throw error; }
}

async function copyPath(source, destination) {
  const stat = await fs.lstat(source);
  await fs.mkdir(path.dirname(destination), { recursive: true });
  if (stat.isDirectory()) await fs.cp(source, destination, { recursive: true, force: true });
  else await fs.copyFile(source, destination);
}

async function main() {
  const backupRoot = await fs.mkdtemp(path.join(os.tmpdir(), "fss5-official-sync-"));
  const existed = new Map();
  let preserveBackup = false;

  try {
    for (const relative of TARGETS) {
      const source = path.join(ROOT, relative);
      const present = await exists(source);
      existed.set(relative, present);
      if (present) await copyPath(source, path.join(backupRoot, relative));
    }

    console.log("[FSS5] Starting transactional official-resource refresh.");
    const exitCode = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [path.join(__dirname, "sync-official-web.cjs")], {
        cwd: ROOT,
        stdio: "inherit",
        windowsHide: false
      });
      child.once("error", reject);
      child.once("close", code => resolve(code == null ? 1 : code));
    });

    if (exitCode !== 0) {
      throw new Error("Official-resource refresh failed (exit code " + exitCode + ").");
    }

    console.log("[FSS5] Official resources and localization refreshed successfully.");
  } catch (error) {
    console.error("[FSS5] Refresh failed; restoring the previous working resources.");
    try {
      for (const relative of TARGETS) {
        const destination = path.join(ROOT, relative);
        await fs.rm(destination, { recursive: true, force: true });
        if (existed.get(relative)) {
          await copyPath(path.join(backupRoot, relative), destination);
        }
      }
    } catch (restoreError) {
      preserveBackup = true;
      throw new Error(
        String(error && error.message || error) +
        "\\nAdditionally, automatic restore failed: " +
        String(restoreError && restoreError.message || restoreError) +
        "\\nBackup retained at: " + backupRoot
      );
    }
    throw error;
  } finally {
    if (!preserveBackup) await fs.rm(backupRoot, { recursive: true, force: true });
    else console.error("[FSS5] Recovery backup retained at:", backupRoot);
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
