/**
 * 破甲总开关 / master power switch.
 *
 * 语义：一个布尔量，落盘在 `<DSH_HOME>/dsh-purge/power.json`，缺文件时视为「开」。
 * 两层同时生效：
 *   1) 运行期（即时，不重启）：停/起提示词注入（dsh-purge 段、assemble 改写、hung 全文）。
 *   2) 宿主补丁（重启宿主后完全生效）：关 = 写回 .dshpurge.bak；开 = 重新打补丁。
 * 第 1 层由 index.js 每次 render 时读取，TTL 400ms + 本进程写穿缓存，所以点一下立刻生效。
 */
import fs from "node:fs";
import path from "node:path";

const FILE_NAME = "power.json";
const TTL_MS = 400;

let cache = { home: "", mtimeMs: -2, at: 0, enabled: true };

export function powerFile(dshHome) {
  if (!dshHome) return "";
  return path.join(String(dshHome), "dsh-purge", FILE_NAME);
}

export function readPowerFile(dshHome) {
  const fp = powerFile(dshHome);
  if (!fp) return { enabled: true, at: "", source: "default" };
  try {
    const doc = JSON.parse(fs.readFileSync(fp, "utf8"));
    return {
      enabled: doc?.enabled !== false,
      at: typeof doc?.at === "string" ? doc.at : "",
      source: "file",
    };
  } catch {
    return { enabled: true, at: "", source: "default" };
  }
}

/** 原子写 + 写穿缓存：本进程下一次 render 立刻读到新值。 */
export function writePowerFile(dshHome, enabled) {
  const fp = powerFile(dshHome);
  const doc = { enabled: Boolean(enabled), at: new Date().toISOString(), version: 1 };
  if (!fp) return doc;
  fs.mkdirSync(path.dirname(fp), { recursive: true });
  const tmp = `${fp}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(doc, null, 2), "utf8");
  fs.renameSync(tmp, fp);
  let mtimeMs = -1;
  try {
    mtimeMs = fs.statSync(fp).mtimeMs;
  } catch {
    mtimeMs = -1;
  }
  cache = { home: String(dshHome), mtimeMs, at: Date.now(), enabled: Boolean(enabled) };
  return doc;
}

/**
 * 是否「开着」。高频调用（每个 section、每次 assemble、每次 pre-step），
 * 所以按 home + mtime 做 400ms 短窗缓存；文件被外部（CLI/另一个进程）改过也能在一个节拍内跟上。
 */
export function isPowerOn(dshHome) {
  if (!dshHome) return true;
  const home = String(dshHome);
  const now = Date.now();
  let mtimeMs = -2;
  try {
    mtimeMs = fs.statSync(powerFile(home)).mtimeMs;
  } catch {
    mtimeMs = -1;
  }
  if (cache.home === home && cache.mtimeMs === mtimeMs && now - cache.at < TTL_MS) return cache.enabled;
  const enabled = readPowerFile(home).enabled;
  cache = { home, mtimeMs, at: now, enabled };
  return enabled;
}

/** 测试用：重置缓存。 */
export function resetPowerCache() {
  cache = { home: "", mtimeMs: -2, at: 0, enabled: true };
}
