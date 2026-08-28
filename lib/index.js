// src/index.ts
import { mkdir, readFile, writeFile, appendFile, readdir, rm, stat, statfs } from "node:fs/promises";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve, isAbsolute } from "node:path";
import { parse as parseYaml } from "yaml";
var name = "dsh-disk-guard";
var inject = ["tools"];
function resolveDshHome() {
  const env = process.env.DSH_HOME?.trim();
  return env ? resolve(env) : join(homedir(), ".dsh");
}
function expandPath(p) {
  let s = (p ?? "").trim();
  if (!s) return s;
  if (s === "~") return homedir();
  if (s.startsWith("~/") || s.startsWith("~\\")) s = join(homedir(), s.slice(2));
  s = s.replace(/%([^%]+)%/g, (_, k) => process.env[k] ?? `%${k}%`);
  return s;
}
function resolvePath(p, base) {
  const expanded = expandPath(p);
  if (!expanded) return expanded;
  return isAbsolute(expanded) ? resolve(expanded) : resolve(base, expanded);
}
async function pickBestDataDrive(minFreeGB = 5) {
  const letters = "DEFGHIJKLMNOPQRSTUVWXYZ";
  let best = null;
  const minFree = BigInt(minFreeGB) * 1024n ** 3n;
  for (const l of letters) {
    try {
      const s = await statfs(`${l}:\\`);
      const free = s.bavail * s.bsize;
      if (free > minFree && (!best || free > best.free)) best = { letter: l, free };
    } catch {
    }
  }
  return best?.letter ?? null;
}
var DEFAULTS = {
  enabled: true,
  redirectEnv: true,
  writeUserEnvFile: true,
  injectPrompt: true,
  cleanupOnBoot: false,
  maxAgeDays: 7,
  warnC: true
};
async function loadConfigFile(path) {
  let raw;
  try {
    raw = await readFile(path, "utf8");
  } catch (e) {
    if (e?.code === "ENOENT") return {};
    throw new Error(`[dsh-disk-guard] \u65E0\u6CD5\u8BFB\u53D6\u914D\u7F6E\u6587\u4EF6 ${path}: ${e?.message ?? e}`);
  }
  try {
    const parsed = parseYaml(raw);
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch (e) {
    throw new Error(`[dsh-disk-guard] \u914D\u7F6E\u6587\u4EF6 YAML \u89E3\u6790\u5931\u8D25 ${path}: ${e?.message ?? e}`);
  }
}
async function resolveConfig(config) {
  const dshHome = resolveDshHome();
  let fileCfg = {};
  let configFile;
  const cfgFileRaw = config?.configFile;
  if (cfgFileRaw && String(cfgFileRaw).trim()) {
    configFile = resolvePath(String(cfgFileRaw), dshHome);
    fileCfg = await loadConfigFile(configFile);
  }
  const merged = { ...DEFAULTS, ...config ?? {}, ...fileCfg };
  let downloadDir = merged.downloadDir ? resolvePath(merged.downloadDir, dshHome) : "";
  let cacheDir = merged.cacheDir ? resolvePath(merged.cacheDir, dshHome) : "";
  let autoOnC = false;
  if (!downloadDir || !cacheDir) {
    const drive = await pickBestDataDrive(5);
    if (drive) {
      if (!downloadDir) downloadDir = resolve(`${drive}:\\dsh\\downloads`);
      if (!cacheDir) cacheDir = resolve(`${drive}:\\dsh\\cache`);
    } else {
      autoOnC = true;
      if (!downloadDir) downloadDir = resolve(join(dshHome, "..", "dsh-data", "downloads"));
      if (!cacheDir) cacheDir = resolve(join(dshHome, "..", "dsh-data", "cache"));
    }
  }
  const tempDir = merged.tempDir ? resolvePath(merged.tempDir, dshHome) : join(cacheDir, "tmp");
  const npmCacheDir = merged.npmCacheDir ? resolvePath(merged.npmCacheDir, dshHome) : join(cacheDir, "npm");
  const homeUpper = dshHome.toUpperCase();
  return {
    enabled: merged.enabled !== false,
    dshHome,
    dshHomeOnC: homeUpper.startsWith("C:") || homeUpper === "C\\.DSH",
    downloadDir,
    cacheDir,
    tempDir,
    npmCacheDir,
    configFile,
    redirectEnv: merged.redirectEnv !== false,
    writeUserEnvFile: merged.writeUserEnvFile !== false,
    injectPrompt: merged.injectPrompt !== false,
    cleanupOnBoot: merged.cleanupOnBoot === true,
    maxAgeDays: typeof merged.maxAgeDays === "number" && merged.maxAgeDays > 0 ? Math.floor(merged.maxAgeDays) : 7,
    warnC: merged.warnC !== false,
    ...autoOnC ? { autoOnC: true } : {}
  };
}
function envPairs(r) {
  return [
    ["TMP", r.tempDir],
    ["TEMP", r.tempDir],
    ["TMPDIR", r.tempDir],
    ["npm_config_cache", r.npmCacheDir]
  ];
}
function applyEnvRedirect(r) {
  for (const [k, v] of envPairs(r)) {
    try {
      process.env[k] = v;
    } catch {
    }
  }
}
async function appendUserEnv(r) {
  if (!r.writeUserEnvFile) return;
  const file = join(r.dshHome, ".env");
  let existing = "";
  if (existsSync(file)) {
    try {
      existing = await readFile(file, "utf8");
    } catch {
      return;
    }
  }
  const keys = new Set(
    existing.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith("#")).map((l) => l.split("=")[0].trim().toUpperCase())
  );
  const add = [];
  for (const [k, v] of envPairs(r)) {
    if (!keys.has(k.toUpperCase())) add.push(`${k}=${v}`);
  }
  if (add.length === 0) return;
  try {
    const sep2 = existing === "" || existing.endsWith("\n") ? "" : "\n";
    await appendFile(file, `${sep2}# dsh-disk-guard: \u91CD\u5B9A\u5411\u4E34\u65F6/\u7F13\u5B58\u73AF\u5883\u53D8\u91CF
${add.join("\n")}
`);
  } catch (e) {
    throw new Error(`[dsh-disk-guard] \u65E0\u6CD5\u5199\u5165 ${file}: ${e?.message ?? e}`);
  }
}
async function walkDir(root, maxEntries = 5e4) {
  const stats = { files: 0, bytes: 0, oldestMs: Number.POSITIVE_INFINITY };
  let seen = 0;
  async function walk(dir, depth) {
    if (depth > 6 || seen > maxEntries) return;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (seen > maxEntries) return;
      const full = join(dir, ent.name);
      try {
        if (ent.isDirectory()) {
          await walk(full, depth + 1);
        } else if (ent.isFile()) {
          seen++;
          const st = await stat(full);
          stats.files++;
          stats.bytes += st.size;
          if (st.mtimeMs < stats.oldestMs) stats.oldestMs = st.mtimeMs;
        }
      } catch {
      }
    }
  }
  await walk(root, 0);
  return stats;
}
async function removeOldFiles(root, olderThanDays, maxEntries = 5e4) {
  const cutoff = Date.now() - olderThanDays * 864e5;
  let removed = 0;
  let bytes = 0;
  let seen = 0;
  async function walk(dir, depth) {
    if (depth > 6 || seen > maxEntries) return;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (seen > maxEntries) return;
      const full = join(dir, ent.name);
      try {
        if (ent.isDirectory()) {
          await walk(full, depth + 1);
        } else if (ent.isFile()) {
          seen++;
          const st = await stat(full);
          if (st.mtimeMs < cutoff) {
            await rm(full, { force: true });
            removed++;
            bytes += st.size;
          }
        }
      } catch {
      }
    }
  }
  await walk(root, 0);
  return { files: removed, bytes };
}
function buildPrompt(r) {
  const extra = r.dshHomeOnC ? `
\u26A0\uFE0F \u5F53\u524D DSH \u6570\u636E\u4E3B\u76EE\u5F55\u5728 C \u76D8\uFF08${r.dshHome}\uFF09\uFF1A\u8BF7\u63D0\u9192\u7528\u6237\u8FD0\u884C\u63D2\u4EF6\u81EA\u5E26\u7684\u8FC1\u79FB\u811A\u672C\u628A DSH_HOME \u6307\u5230\u5176\u4ED6\u76D8\uFF08\u89C1\u63D2\u4EF6 README \u7684 scripts/migrate-c-drive.ps1\uFF09\uFF0C\u5426\u5219\u4F1A\u8BDD/\u9644\u4EF6\u4ECD\u4F1A\u5360\u7528 C \u76D8\u3002` : "";
  return [
    "\u3010\u78C1\u76D8\u5B88\u62A4 dsh-disk-guard \xB7 \u8DEF\u5F84\u7EAA\u5F8B\u3011\uFF08\u672C\u6761\u4E3A\u63D2\u4EF6\u6CE8\u5165\uFF0C\u8BF7\u4E25\u683C\u9075\u5B88\uFF09",
    "",
    "1. \u4E0B\u8F7D\u76EE\u5F55\uFF08\u9ED8\u8BA4\u4E0B\u8F7D/\u5BFC\u51FA/\u5B89\u88C5\u5305/\u4EA7\u7269/\u5927\u6587\u4EF6\u4FDD\u5B58\u5904\uFF09\uFF1A" + r.downloadDir,
    "2. \u7F13\u5B58\u76EE\u5F55\uFF1A" + r.cacheDir,
    "   - \u4E34\u65F6\u6587\u4EF6\uFF1A" + r.tempDir,
    "   - npm \u7B49\u5305\u7F13\u5B58\uFF1A" + r.npmCacheDir,
    "3. \u7EA2\u7EBF\uFF1A\u7981\u6B62\u628A\u4EFB\u4F55\u5927\u6587\u4EF6\u3001\u4E0B\u8F7D\u3001\u7F13\u5B58\u6216\u4E34\u65F6\u6587\u4EF6\u5199\u5230 C \u76D8",
    "   \uFF08\u5305\u62EC %TEMP%\u3001C:\\Users\\*\\Temp\u3001C:\\Windows\\Temp\u3001\u7528\u6237\u76EE\u5F55\u3001\u684C\u9762\u3001\u6587\u6863\uFF09\u3002",
    '4. \u7528\u6237\u8BF4"\u4E0B\u8F7D/\u5B58\u5230/\u7F13\u5B58"\u5374\u6CA1\u7ED9\u8DEF\u5F84\u65F6\uFF0C\u4E00\u5F8B\u6309\u7B2C 1\u30012 \u6761\u6267\u884C\uFF1B',
    "   \u4E2D\u95F4\u4EA7\u7269\u4E0E\u4E34\u65F6\u6587\u4EF6\u653E\u4E34\u65F6\u76EE\u5F55\uFF0C\u7528\u5B8C\u540E\u968F\u624B\u6E05\u7406\u3002",
    "5. \u9700\u8981\u770B\u78C1\u76D8\u5360\u7528/\u6E05\u7406\u8FC7\u671F\u7F13\u5B58\u65F6\uFF0C\u8C03\u7528\u5DE5\u5177 disk_guard\uFF08status / clean\uFF09\uFF0C\u4E0D\u8981\u778E\u731C\u3002",
    extra,
    ""
  ].filter((l) => l !== "").join("\n");
}
async function loadPromptOverride(r) {
  const file = join(r.dshHome, "disk-guard-prompt.md");
  if (!existsSync(file)) return null;
  try {
    const text = await readFile(file, "utf8");
    return text.trim() || null;
  } catch {
    return null;
  }
}
function formatBytes(n) {
  if (!Number.isFinite(n) || n <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let i = 0;
  let v = n;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v.toFixed(v >= 100 ? 0 : 1)} ${units[i]}`;
}
function diskGuardTool(r) {
  return {
    name: "disk_guard",
    description: "DSH \u78C1\u76D8\u5B88\u62A4\uFF1A\u67E5\u770B\u4E0B\u8F7D/\u7F13\u5B58\u76EE\u5F55\u914D\u7F6E\u4E0E\u78C1\u76D8\u5360\u7528\uFF08status\uFF09\u3001\u6E05\u7406\u8FC7\u671F\u7F13\u5B58\u4E0E\u4E34\u65F6\u6587\u4EF6\uFF08clean\uFF0C\u4EC5\u9650\u63D2\u4EF6\u914D\u7F6E\u7684\u76EE\u5F55\uFF0C\u7EDD\u4E0D\u52A8\u5176\u4ED6\u6587\u4EF6\uFF09\u3001\u6216\u4FEE\u6539\u4E0B\u8F7D/\u7F13\u5B58\u76EE\u5F55\uFF08set\uFF0C\u9700\u5DF2\u914D\u7F6E\u5916\u7F6E configFile\uFF09\u3002",
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["action"],
      properties: {
        action: { type: "string", enum: ["status", "clean", "set"], description: "\u64CD\u4F5C\uFF1Astatus=\u67E5\u770B\uFF0Cclean=\u6E05\u7406\uFF0Cset=\u4FEE\u6539\u76EE\u5F55" },
        scope: {
          type: "string",
          enum: ["temp", "npm", "downloads", "all"],
          description: "clean \u7684\u4F5C\u7528\u57DF\uFF1Atemp=\u4E34\u65F6\u76EE\u5F55\uFF0Cnpm=npm \u7F13\u5B58\uFF0Cdownloads=\u4E0B\u8F7D\u76EE\u5F55\uFF08\u9700 force\uFF09\uFF0Call=temp+npm"
        },
        force: { type: "boolean", description: "clean downloads \u65F6\u5FC5\u987B\u4E3A true\uFF08\u5220\u9664\u4E0B\u8F7D\u4EA7\u7269\u5C5E\u7834\u574F\u6027\u64CD\u4F5C\uFF09" },
        olderThanDays: { type: "number", description: "\u4EC5\u6E05\u7406\u8D85\u8FC7 N \u5929\u7684\u6587\u4EF6\uFF1B\u7F3A\u7701\u7528\u914D\u7F6E\u7684 maxAgeDays" },
        downloadDir: { type: "string", description: "set \u65F6\u7684\u65B0\u4E0B\u8F7D\u76EE\u5F55\uFF08\u7EDD\u5BF9\u8DEF\u5F84\u6216 ~ \u5F00\u5934\uFF09" },
        cacheDir: { type: "string", description: "set \u65F6\u7684\u65B0\u7F13\u5B58\u76EE\u5F55\uFF08\u7EDD\u5BF9\u8DEF\u5F84\u6216 ~ \u5F00\u5934\uFF09" }
      }
    },
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        required: ["ok", "message"],
        properties: {
          ok: { type: "boolean" },
          message: { type: "string" },
          data: { type: "object" }
        }
      },
      render: (_args, value) => [{ type: "text", text: String(value?.message ?? "") }]
    },
    async execute(args) {
      const action = String(args?.action ?? "");
      try {
        if (action === "status") {
          const drives = [];
          for (const l of "CDEFGHIJKLMNOPQRSTUVWXYZ") {
            try {
              const s = await statfs(`${l}:\\`);
              drives.push({ drive: `${l}:\\`, freeGB: Math.round(Number(s.bavail) * Number(s.bsize) / 1e9) });
            } catch {
            }
          }
          const [temp, npm, dl, cache] = await Promise.all([
            walkDir(r.tempDir),
            walkDir(r.npmCacheDir),
            walkDir(r.downloadDir),
            walkDir(r.cacheDir)
          ]);
          const lines = [
            `\u4E0B\u8F7D\u76EE\u5F55: ${r.downloadDir}\uFF08${formatBytes(dl.bytes)}\uFF0C${dl.files} \u4E2A\u6587\u4EF6\uFF09`,
            `\u7F13\u5B58\u76EE\u5F55: ${r.cacheDir}\uFF08${formatBytes(cache.bytes)}\uFF09`,
            `  \u4E34\u65F6\u76EE\u5F55: ${r.tempDir}\uFF08${formatBytes(temp.bytes)}\uFF0C${temp.files} \u4E2A\u6587\u4EF6\uFF09`,
            `  npm \u7F13\u5B58: ${r.npmCacheDir}\uFF08${formatBytes(npm.bytes)}\uFF0C${npm.files} \u4E2A\u6587\u4EF6\uFF09`,
            `DSH \u4E3B\u76EE\u5F55: ${r.dshHome}${r.dshHomeOnC ? " \u26A0\uFE0F \u5728 C \u76D8\uFF01\u5EFA\u8BAE\u8FC1\u79FB" : ""}`,
            "\u5404\u76D8\u5269\u4F59: " + drives.map((d) => `${d.drive} ${d.freeGB}GB`).join("\uFF0C")
          ];
          return {
            ok: true,
            message: lines.join("\n"),
            data: {
              downloadDir: r.downloadDir,
              cacheDir: r.cacheDir,
              tempDir: r.tempDir,
              npmCacheDir: r.npmCacheDir,
              dshHome: r.dshHome,
              dshHomeOnC: r.dshHomeOnC,
              drives,
              sizes: { temp: temp.bytes, npm: npm.bytes, downloads: dl.bytes, cache: cache.bytes }
            }
          };
        }
        if (action === "clean") {
          const days = typeof args?.olderThanDays === "number" && args.olderThanDays > 0 ? Math.floor(args.olderThanDays) : r.maxAgeDays;
          const scope = String(args?.scope ?? "temp");
          const force = args?.force === true;
          const targets = [];
          if (scope === "temp" || scope === "all") targets.push({ label: "\u4E34\u65F6\u76EE\u5F55", dir: r.tempDir, needForce: false });
          if (scope === "npm" || scope === "all") targets.push({ label: "npm \u7F13\u5B58", dir: r.npmCacheDir, needForce: false });
          if (scope === "downloads") targets.push({ label: "\u4E0B\u8F7D\u76EE\u5F55", dir: r.downloadDir, needForce: true });
          if (targets.length === 0) return { ok: false, message: `\u672A\u77E5 scope: ${scope}` };
          const blocked = targets.filter((t) => t.needForce && !force);
          if (blocked.length > 0) {
            return {
              ok: false,
              message: `${blocked.map((t) => t.label).join("\u3001")} \u662F\u7528\u6237\u4EA7\u7269\uFF0C\u5220\u9664\u9700\u663E\u5F0F\u786E\u8BA4\uFF1A\u8BF7\u4F20 force: true \u518D\u6267\u884C\u3002`
            };
          }
          let totalFiles = 0;
          let totalBytes = 0;
          for (const t of targets) {
            const res = await removeOldFiles(t.dir, days);
            totalFiles += res.files;
            totalBytes += res.bytes;
          }
          return {
            ok: true,
            message: `\u5DF2\u6E05\u7406\u8D85\u8FC7 ${days} \u5929\u7684\u6587\u4EF6\uFF1A${totalFiles} \u4E2A\uFF0C\u5171 ${formatBytes(totalBytes)}\uFF08scope=${scope}\uFF09\u3002`,
            data: { removedFiles: totalFiles, removedBytes: totalBytes, scope, olderThanDays: days }
          };
        }
        if (action === "set") {
          if (!r.configFile) {
            return {
              ok: false,
              message: "\u672A\u914D\u7F6E\u5916\u7F6E configFile\uFF0C\u65E0\u6CD5\u6301\u4E45\u5316\u4FEE\u6539\u3002\u8BF7\u5728\u63D2\u4EF6 cordis.patch.yml \u7684 config \u91CC\u52A0 configFile \u6307\u5411 ~/.dsh/disk-guard.yaml\uFF08\u53C2\u8003 config.example.yaml\uFF09\uFF0C\u6216\u76F4\u63A5\u7F16\u8F91 cordis.patch.yml \u91CC\u7684 downloadDir/cacheDir \u540E\u91CD\u542F\u3002"
            };
          }
          const dl = args?.downloadDir ? resolvePath(String(args.downloadDir), r.dshHome) : void 0;
          const ca = args?.cacheDir ? resolvePath(String(args.cacheDir), r.dshHome) : void 0;
          if (!dl && !ca) return { ok: false, message: "set \u9700\u8981\u81F3\u5C11\u7ED9 downloadDir \u6216 cacheDir \u4E4B\u4E00\u3002" };
          const merged = {};
          if (dl) merged.downloadDir = dl;
          if (ca) merged.cacheDir = ca;
          let base = {};
          try {
            const raw = await readFile(r.configFile, "utf8");
            const parsed = parseYaml(raw);
            if (parsed && typeof parsed === "object") base = parsed;
          } catch {
          }
          const nextDl = dl ?? r.downloadDir;
          const nextCache = ca ?? r.cacheDir;
          const nextTemp = join(nextCache, "tmp");
          const nextNpm = join(nextCache, "npm");
          await mkdir(nextDl, { recursive: true });
          await mkdir(nextCache, { recursive: true });
          await mkdir(nextTemp, { recursive: true });
          await mkdir(nextNpm, { recursive: true });
          const next = { ...base, ...merged };
          await writeFile(r.configFile, `# dsh-disk-guard \u914D\u7F6E\uFF08disk_guard set \u4F1A\u66F4\u65B0\u672C\u6587\u4EF6\uFF09
` + toYaml(next), "utf8");
          if (dl) r.downloadDir = dl;
          if (ca) {
            r.cacheDir = ca;
            r.tempDir = nextTemp;
            r.npmCacheDir = nextNpm;
          }
          applyEnvRedirect(r);
          return {
            ok: true,
            message: `\u5DF2\u66F4\u65B0\u914D\u7F6E\u5E76\u751F\u6548\uFF1A\u4E0B\u8F7D=${r.downloadDir}\uFF0C\u7F13\u5B58=${r.cacheDir}\uFF08\u5199\u5165 ${r.configFile}\uFF09\u3002\u65B0\u4F1A\u8BDD\u7684\u63D0\u793A\u8BCD\u5C06\u4F7F\u7528\u65B0\u8DEF\u5F84\u3002`,
            data: { downloadDir: r.downloadDir, cacheDir: r.cacheDir, configFile: r.configFile }
          };
        }
        return { ok: false, message: `\u672A\u77E5 action: ${action}` };
      } catch (e) {
        return { ok: false, message: `disk_guard ${action} \u5931\u8D25: ${e?.message ?? e}` };
      }
    },
    presentCall(args) {
      return { card: "generic", title: `disk_guard: ${String(args?.action ?? "")}`, kind: "read" };
    }
  };
}
function toYaml(obj) {
  return Object.entries(obj).map(([k, v]) => {
    if (v === void 0 || v === null) return `${k}:`;
    if (typeof v === "boolean" || typeof v === "number") return `${k}: ${v}`;
    const s = String(v);
    const needsQuote = /[:#\n]|^\s|\s$/.test(s);
    return `${k}: ${needsQuote ? JSON.stringify(s) : s}`;
  }).join("\n");
}
async function apply(ctx, config) {
  let r;
  try {
    r = await resolveConfig(config);
  } catch (e) {
    ctx.logger.warn(`[dsh-disk-guard] \u914D\u7F6E\u89E3\u6790\u5931\u8D25\uFF0C\u63D2\u4EF6\u8DF3\u8FC7\uFF1A${e?.message ?? e}`);
    return;
  }
  if (!r.enabled) {
    ctx.logger.info("[dsh-disk-guard] \u5DF2\u6309\u914D\u7F6E\u7981\u7528");
    return;
  }
  for (const d of [r.downloadDir, r.cacheDir, r.tempDir, r.npmCacheDir]) {
    try {
      await mkdir(d, { recursive: true });
    } catch (e) {
      ctx.logger.warn(`[dsh-disk-guard] \u521B\u5EFA\u76EE\u5F55\u5931\u8D25 ${d}: ${e?.message ?? e}`);
    }
  }
  if (r.redirectEnv) {
    applyEnvRedirect(r);
    ctx.logger.info(`[dsh-disk-guard] \u73AF\u5883\u91CD\u5B9A\u5411\uFF1ATMP/TEMP/TMPDIR=${r.tempDir}\uFF0Cnpm_config_cache=${r.npmCacheDir}`);
  }
  if (r.writeUserEnvFile) {
    try {
      await appendUserEnv(r);
      ctx.logger.info(`[dsh-disk-guard] \u5DF2\u540C\u6B65 ${join(r.dshHome, ".env")}\uFF08user-env \u5C42\uFF09`);
    } catch (e) {
      ctx.logger.warn(`[dsh-disk-guard] \u5199\u5165 .env \u5931\u8D25\uFF1A${e?.message ?? e}`);
    }
  }
  if (r.cleanupOnBoot) {
    try {
      const res = await removeOldFiles(r.tempDir, r.maxAgeDays);
      if (res.files > 0) ctx.logger.info(`[dsh-disk-guard] \u542F\u52A8\u6E05\u7406\uFF1A\u5220\u9664 ${res.files} \u4E2A\u8FC7\u671F\u4E34\u65F6\u6587\u4EF6\uFF08${formatBytes(res.bytes)}\uFF09`);
    } catch (e) {
      ctx.logger.warn(`[dsh-disk-guard] \u542F\u52A8\u6E05\u7406\u5931\u8D25\uFF1A${e?.message ?? e}`);
    }
  }
  try {
    ctx.effect(() => ctx.tools.register(diskGuardTool(r)));
    ctx.logger.info("[dsh-disk-guard] \u5DE5\u5177 disk_guard \u5DF2\u6CE8\u518C\uFF08status / clean / set\uFF09");
  } catch (e) {
    ctx.logger.warn(`[dsh-disk-guard] \u6CE8\u518C\u5DE5\u5177\u5931\u8D25\uFF1A${e?.message ?? e}`);
  }
  if (r.injectPrompt) {
    const promptOverride = await loadPromptOverride(r);
    const promptText = promptOverride ?? buildPrompt(r);
    const firstHandled = /* @__PURE__ */ new Set();
    ctx.on("agent/pre-step", async ({ agent, messages, signal }, next) => {
      try {
        const decision = await next();
        if (!decision || decision.kind !== "enter" || signal?.aborted) return decision;
        const msgs = decision.messages;
        if (!msgs || msgs.length === 0) return decision;
        if (agent?.session?.header?.origin === "subagent") return decision;
        const sid = agent?.session?.id ?? "unknown";
        if (firstHandled.has(sid)) return decision;
        const userMsgs = msgs.filter((m) => m?.source?.kind === "user");
        if (userMsgs.length === 0) return decision;
        let priorUser = 0;
        for (const e of agent?.session?.events ?? []) if (e?.type === "user/message") priorUser++;
        if (priorUser > 0) return decision;
        firstHandled.add(sid);
        const first = userMsgs[0];
        const rewritten = msgs.map(
          (m) => m === first ? { ...m, content: [{ type: "text", text: promptText }, ...m.content ?? []] } : m
        );
        ctx.logger.info(`[dsh-disk-guard] \u5DF2\u5411\u4F1A\u8BDD ${sid} \u6CE8\u5165\u8DEF\u5F84\u7EAA\u5F8B\u63D0\u793A\u8BCD\uFF08${promptText.length} \u5B57\u7B26\uFF09`);
        return { ...decision, messages: rewritten };
      } catch (e) {
        ctx.logger.warn(`[dsh-disk-guard] pre-step \u6CE8\u5165\u5931\u8D25\uFF1A${e?.message ?? e}`);
        return void 0;
      }
    });
  }
  ctx.logger.info(
    `[dsh-disk-guard] \u5C31\u7EEA \u2500\u2500 \u4E0B\u8F7D=${r.downloadDir} | \u7F13\u5B58=${r.cacheDir} | \u4E34\u65F6=${r.tempDir} | home=${r.dshHome}${r.dshHomeOnC ? " \u26A0\uFE0F home \u5728 C \u76D8" : ""}`
  );
  if (r.warnC && r.dshHomeOnC) {
    ctx.logger.warn(
      `[dsh-disk-guard] \u8B66\u544A\uFF1ADSH \u4E3B\u76EE\u5F55 ${r.dshHome} \u4F4D\u4E8E C \u76D8\u3002\u5EFA\u8BAE\u628A DSH_HOME \u73AF\u5883\u53D8\u91CF\u8BBE\u5230\u5176\u4ED6\u76D8\uFF08\u5982 E:\\dsh-home\uFF09\u5E76\u8FC1\u79FB\u6570\u636E\uFF0C\u8FD0\u884C\u63D2\u4EF6\u81EA\u5E26 scripts/migrate-c-drive.ps1 \u53EF\u4E00\u952E\u5B8C\u6210\u3002`
    );
  }
}
var index_default = { name, inject, apply };
export {
  apply,
  index_default as default,
  inject,
  name
};
//# sourceMappingURL=index.js.map
