// Cross-shell wrapper that locates makensis.exe on Windows even when PATH
// hasn't been refreshed (e.g. immediately after `winget install NSIS.NSIS`).
// Falls back to `makensis` on POSIX / when it's already on PATH.

const { spawnSync } = require("child_process");
const fs = require("fs");

function findMakensis() {
  if (process.platform !== "win32") return "makensis";
  const candidates = [
    "C:/Program Files (x86)/NSIS/makensis.exe",
    "C:/Program Files/NSIS/makensis.exe",
  ];
  for (const c of candidates) if (fs.existsSync(c)) return c;
  return "makensis"; // last resort — assume on PATH
}

const exe = findMakensis();
console.log(`[run-nsis] using ${exe}`);
const r = spawnSync(exe, ["installer.nsi"], { stdio: "inherit" });
process.exit(r.status ?? 1);
