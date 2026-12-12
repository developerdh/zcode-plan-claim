// 共享状态文件（与 claim.mjs 同一布局 <zcodeRoot>/zcode-claim-watcher/accounts/<accountId>/）
// 记录已领取/终态套餐、通知去重与失败冷却，用于跨轮次判定。
// 账号隔离：状态里全是 planId 级语义（是否已领取、是否已通知），不同账号必须各存一份——
// 否则切号后 alreadyHandled 会把另一账号的活动误判为已领取，导致漏提醒。
import { readFile, writeFile } from "node:fs/promises";
import { ensureAccountDir, stateFile, UNKNOWN_ACCOUNT } from "./paths.mjs";

// accountId 由调用方在入口解析一次后下传（见 openspec change account-scoped-state）：
// 一轮检查内读与写必须落同一账号目录，不能让底层各自重新解析
export function statePath(accountId = UNKNOWN_ACCOUNT, env = process.env) {
  return stateFile(accountId, env);
}

export async function loadState(file = statePath()) {
  try {
    const s = JSON.parse(await readFile(file, "utf8"));
    if (s && typeof s === "object" && s.plans && typeof s.plans === "object") return s;
  } catch {}
  return { version: 1, plans: {} };
}

// 过期记录清理（与 claim.mjs 的 saveState 同口径）：endsAt 已过的条目落盘时移除，
// 避免状态文件长期累积无效历史。服务端不会向已结束活动下发卡片，已领记录被清后即使
// 异常重发卡片，领取也命中 1001~1005 终态码不会重复扣量；无 endsAt 的记录无法判定时效，保留
export function pruneExpiredPlans(state, nowMs = Date.now()) {
  for (const [planId, p] of Object.entries(state.plans ?? {})) {
    const ends = p?.endsAt ? Date.parse(p.endsAt) : NaN;
    if (Number.isFinite(ends) && ends < nowMs) delete state.plans[planId];
  }
}

export async function saveState(state, file = statePath()) {
  pruneExpiredPlans(state);
  try {
    await writeFile(file, JSON.stringify(state, null, 2) + "\n");
    return true;
  } catch {
    return false;
  }
}

// 带账号语义的读写：目录（含 meta.json）在写入前确保存在
export async function loadAccountState(accountId, env = process.env) {
  return loadState(statePath(accountId, env));
}

export async function saveAccountState(state, accountId, env = process.env) {
  ensureAccountDir(accountId, env);
  return saveState(state, statePath(accountId, env));
}

export function alreadyHandled(state, planId) {
  return Boolean(state.plans[planId]?.claimedAt);
}

export function markPlan(state, planId, patch) {
  const now = new Date().toISOString();
  const prev = state.plans[planId] ?? {};
  state.plans[planId] = { ...prev, planId, lastSeenAt: now, ...patch };
}

export function shouldNotify(state, planId, event, cooldownMs = 6 * 3600 * 1000, now = Date.now()) {
  const last = state.plans[planId]?.notified?.[event];
  if (last && now - Date.parse(last) < cooldownMs) return false;
  return true;
}

export function markNotified(state, planId, event, now = Date.now()) {
  const entry = state.plans[planId] ?? {};
  entry.notified = { ...(entry.notified ?? {}), [event]: new Date(now).toISOString() };
  state.plans[planId] = entry;
}
