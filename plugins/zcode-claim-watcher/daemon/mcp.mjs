// ZCode 活动领取监控 —— daemon 业务核心（自插件 mcp/server.mjs 迁移，逻辑等价）。
// 职责：
//   1. 后台按配置间隔轮询 marketing/touch 活动卡片（只读 GET），支持配置热加载、总开关与时间窗
//   2. 发现可领套餐 → 通过官方绑定的 bot 渠道推送微信/飞书通知，提醒用户回复"领取"
//      （领取由用户回复触发的 ZCode 会话执行：内置浏览器过验证码，实证可靠）
//   3. MCP 工具：watcher_status / watcher_config / watcher_history / check_now / notify_send
//
// 设计说明：监控不做自动领取——无头/CDP 浏览器的无感验证码会被风控挂起（实测），
// 能通过验证码的内嵌浏览器只在 ZCode 会话内可用；因此监控负责"发现与提醒"，
// 领取动作由用户回复触发的会话（或定时自动化）完成。
//
// 与 stdio 版的差异：客户端版本号惰性解析（首次 apiGet 前解析并缓存，/health 无需等待）；
// apiGet 遇"code=0 但缺 data"自动重解析版本号重试一次（应对版本值过期）；单实例由端口绑定保证。
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { normalizeConfig } from "./lib/config.mjs";
import { loadZcodeJwt } from "./lib/credentials.mjs";
import { appendRound, readRounds, summarize } from "./lib/history.mjs";
import { sendBotNotification } from "./lib/notify.mjs";
import {
  ensureAccountDir,
  ensureMigrated,
  historyFile,
  listAccounts,
  machineConfig,
  machineLog,
  pidFile,
  resolveAccountId,
  stateFile,
  telemetryFile,
  UNKNOWN_ACCOUNT,
} from "./lib/paths.mjs";
import { alreadyHandled, loadState, markNotified, markPlan, saveAccountState, shouldNotify } from "./lib/state.mjs";

const SELF_DIR = dirname(fileURLToPath(import.meta.url));

// 版本号：ZCODE_PLUGIN_VERSION 硬覆盖（测试/CI 用）> 优先读插件清单（daemon 同步副本随
// 插件安装的场景）> 回退仓库根 package.json（源码直跑场景）。ensure 的版本一致性自愈与
// /health 汇报共用此口径
function pluginVersion() {
  const envV = process.env.ZCODE_PLUGIN_VERSION?.trim();
  if (envV) return envV;
  for (const file of [join(SELF_DIR, "..", ".zcode-plugin", "plugin.json"), join(SELF_DIR, "..", "package.json")]) {
    try {
      const v = JSON.parse(readFileSync(file, "utf8")).version;
      if (typeof v === "string" && v) return v;
    } catch {}
  }
  return "0.0.0-dev";
}

const BASE = process.env.ZCODE_API_BASE ?? "https://zcode.z.ai";
// 共享（机器级）文件与账号级文件的位置统一由 lib/paths.mjs 解析：数据根取
// ZCODE_DATA_BASE_DIR（.zcode 的父目录），未设置回退 homedir()。配置/日志/pid 保持单份，
// 跟随端口单实例锁；状态与历史按账号分目录（见 openspec change account-scoped-state）
const CONFIG_FILE = machineConfig();
const LOG_FILE = machineLog();
const PID_FILE = pidFile();

// ---------- 客户端版本号解析（与技能 claim.mjs 同口径，细节见 references/CLAIM-LOGIC.md §6.9~6.11） ----------
// 服务端按"客户端声明的版本号"（app.asar 内 package.json 的 version，三段式如 3.17.1）
// 做定向过滤：marketing/touch 仅对该版本值下发活动卡片，其他版本值静默返回空 deliveries。
// 因此：ZCODE_APP_VERSION（任意合法格式）硬覆盖 > 动态读取 app.asar 包版本 > 内置回退值（告警）。
const FALLBACK_APP_VERSION = "3.17.1";
const VERSION_RE = /^\d+\.\d+(\.\d+){0,3}$/;

async function detectAsarPackageVersion() {
  const { open } = await import("node:fs/promises");
  let fh = null;
  try {
    fh = await open("D:\\Program Files\\ZCode\\resources\\app.asar", "r");
    const headBuf = Buffer.alloc(16);
    await fh.read(headBuf, 0, 16, 0);
    const jsonSize = headBuf.readUInt32LE(12);
    const head = Buffer.alloc(jsonSize);
    await fh.read(head, 0, jsonSize, 16);
    const header = JSON.parse(head.toString("utf8"));
    const pkgNode = header.files?.["package.json"];
    if (!pkgNode) return null;
    const dataBase = 16 + jsonSize;
    const body = Buffer.alloc(pkgNode.size);
    await fh.read(body, 0, pkgNode.size, dataBase + Number(pkgNode.offset));
    const version = JSON.parse(body.toString("utf8")).version;
    return VERSION_RE.test(String(version).trim()) ? String(version).trim() : null;
  } catch {
    return null;
  } finally {
    await fh?.close().catch(() => {});
  }
}

async function resolveAppVersion() {
  const env = process.env.ZCODE_APP_VERSION?.trim();
  if (env && VERSION_RE.test(env)) return { version: env, source: "env" };
  if (process.platform === "win32") {
    const detected = await detectAsarPackageVersion();
    if (detected) return { version: detected, source: "detect" };
  }
  log(`警告：未能动态获取客户端版本号，回退内置值 ${FALLBACK_APP_VERSION}（可用 ZCODE_APP_VERSION 指定）`);
  return { version: FALLBACK_APP_VERSION, source: "fallback" };
}

// 惰性解析：首次 apiGet 前才解析并缓存 promise（/health 不触发，daemon 监听立即可用）；
// resetAppVersion 供"缺 data 自动重试"与 CLI 诊断使用
let appVersionPromise = null;
function getAppVersion() {
  if (!appVersionPromise) appVersionPromise = resolveAppVersion();
  return appVersionPromise;
}
function resetAppVersion() {
  appVersionPromise = null;
}

// 日志行内带账号，便于在单份日志里看清账号切换序列；账号未知时标注为 _unknown
function log(msg, accountId) {
  const tag = accountId ? ` [account=${accountId}]` : "";
  const line = `[${new Date().toISOString()}]${tag} ${msg}`;
  console.error(`[claim-watcher]${tag} ${msg}`);
  try { appendFileSync(LOG_FILE, line + "\n"); } catch {}
}

// ---------- 账号解析 ----------
// 每轮检查解析一次，解析结果在轮内复用（读与写必须落同一账号目录）。daemon 是长驻进程，
// 不跨轮缓存：用户切号后下一轮自动转向新账号目录。
async function resolveRoundAccount() {
  let jwt = null;
  try {
    jwt = await loadZcodeJwt();
  } catch (e) {
    log(`凭证解密失败，按历史账号兜底: ${e?.message ?? e}`, UNKNOWN_ACCOUNT);
  }
  const { accountId, source } = resolveAccountId(jwt);
  if (source === "unknown") log("警告：无法确定账号，本轮使用 _unknown 目录", accountId);
  ensureAccountDir(accountId);
  return { jwt, accountId, source };
}

// ---------- 只读查询 ----------
async function apiGet(path, extraHeaders, { retried = false, jwt, accountId } = {}) {
  const APP_VERSION = (await getAppVersion()).version;
  // JWT 解密走共享模块（enc:v1 兼容 + enc:v2：os 来源读系统钥匙串，env 来源管理密文派生）；
  // 轮内已解析时直接复用，避免中途切号导致请求身份与状态目录不一致
  const token = jwt ?? (await loadZcodeJwt());
  const telemetry = JSON.parse(readFileSync(telemetryFile(), "utf8"));
  if (!telemetry.deviceMid) throw new Error("telemetry-state.json 中无 deviceMid");
  const res = await fetch(BASE + path, { headers: { Authorization: `Bearer ${token}`, "X-Device-Mid": telemetry.deviceMid, "X-ZCode-App-Version": APP_VERSION, "X-Platform": "windows", ...extraHeaders } });
  const text = await res.text();
  let body;
  try { body = JSON.parse(text); } catch { throw new Error(`HTTP ${res.status} 非JSON响应: ${text.slice(0, 200)}`); }
  if (body.code !== 0) throw new Error(`HTTP ${res.status} code=${body.code} ${body.msg ?? ""}`);
  if (body.data === undefined) {
    if (!retried) {
      // 版本值可能已过期（ZCode 升级后 env 覆盖/缓存未更新）：重解析一次再试
      resetAppVersion();
      return apiGet(path, extraHeaders, { retried: true, jwt: token, accountId });
    }
    throw new Error(`接口 ${path} 返回 code=0 但缺 data 字段——版本值 ${APP_VERSION} 下该接口不返回信封（各接口版本口径不一致，可设置 ZCODE_APP_VERSION 换其他版本值）`);
  }
  return body.data;
}

// 活动卡片轮询（权威判定源）：解析 claim_zcode_plan 按钮，返回卡片上全部可领套餐（不做本地过滤，
// 已领取/已通知的去重由 runRound 依据本地状态处理）。卡片类活动不出现在 billing/preview 中。
async function pollCampaigns(auth) {
  const data = await apiGet(`/api/v1/marketing/touch?seq=1`, { "X-Client-Language": "zh-CN" }, auth);
  const seen = new Map();
  for (const d of data.deliveries ?? []) {
    const meta = d.banner?.background?.args?.zcode_plan ?? d.banner?.hero?.args?.zcode_plan ?? null;
    for (const b of d.banner?.buttons ?? []) {
      if (b.action?.type !== "claim_zcode_plan" || !b.action?.args?.plan_id) continue;
      const planId = b.action.args.plan_id;
      const priority = meta?.priority ?? d.priority ?? 0;
      const prev = seen.get(planId);
      if (!prev || priority > prev.priority) {
        seen.set(planId, {
          planId,
          name: meta?.name ?? planId,
          priority,
          entitlements: (meta?.entitlements ?? []).map((e) => ({ model: e.show_name, grantUnits: e.grant_units, unitType: e.unit_type, period: e.period })),
        });
      }
    }
  }
  const plans = [...seen.values()].sort((a, b) => b.priority - a.priority);
  return { serverTime: data.server_time, claimable: plans.length > 0, plans };
}

function planLabel(plan) {
  const ents = (plan.entitlements ?? []).map((e) => `${e.model} ${(e.grantUnits / 1e8).toFixed(1).replace(/\.0$/, "")}亿 token`).join(" + ");
  return `${plan.name}（${ents || "额度未知"}）`;
}

// ---------- 轮次执行：轮询 → 发现 → bot 渠道通知 ----------
async function runRound(trigger, roundCount, cfg) {
  // 账号在轮次入口解析一次：本轮的状态读写、历史追加、日志标注都使用同一账号，
  // 避免中途切号造成"读 A 写 B"；下一轮会重新解析
  const auth = await resolveRoundAccount();
  const { accountId } = auth;
  const histFile = historyFile(accountId);
  const state = await loadState(stateFile(accountId));
  const record = { ts: new Date().toISOString(), round: roundCount, trigger, accountId, outcome: "empty" };
  try {
    const campaigns = await pollCampaigns(auth);
    if (!campaigns.claimable) {
      appendRound(histFile, record);
      return { ...record, campaigns };
    }
    const best = [...campaigns.plans].sort((a, b) => b.priority - a.priority)[0];
    record.planId = best.planId;
    record.planName = best.name;

    if (alreadyHandled(state, best.planId)) {
      record.outcome = "already_claimed";
      record.note = "本地记录已领取过，跳过通知";
      appendRound(histFile, record);
      return { ...record };
    }
    if (!shouldNotify(state, best.planId, "discovered")) {
      record.outcome = "already_notified";
      record.note = "发现通知已发送过，等待用户回复领取";
      appendRound(histFile, record);
      return { ...record };
    }

    const text = `🔔 发现可领活动：${planLabel(best)}\nplan_id: ${best.planId}\n回复「领取活动套餐」即可领取（需要 ZCode 保持运行）。`;
    const notifyResults = await sendBotNotification({ message: text, channels: cfg?.notify?.channels, failover: cfg?.notify?.failover });
    markNotified(state, best.planId, "discovered");
    markPlan(state, best.planId, { name: best.name, priority: best.priority, discoveredAt: record.ts });
    await saveAccountState(state, accountId);

    const sent = notifyResults.some((r) => r.ok);
    record.outcome = sent ? "notified" : "notify_failed";
    record.notify = notifyResults;
    log(`发现可领套餐 ${best.planId}（${best.name}），通知${sent ? "已发送" : "失败"}`, accountId);
    appendRound(histFile, record);
    return { ...record };
  } catch (e) {
    record.outcome = "error";
    record.error = String(e?.message ?? e);
    appendRound(histFile, record);
    return { ...record };
  }
}

// ---------- 配置 ----------
async function loadConfigFile() {
  try {
    return normalizeConfig(JSON.parse(readFileSync(CONFIG_FILE, "utf8")));
  } catch {
    return normalizeConfig({});
  }
}

// ---------- MCP 工具 ----------
const TOOLS = [
  { name: "watcher_status", description: "查询活动监控运行状态、配置摘要、历史与已领取/已过期套餐（只读）", inputSchema: { type: "object", properties: {}, additionalProperties: false } },
  { name: "watcher_config", description: "读取或修改监控配置（intervalMinutes≥5 / enabled / activeWindows / notify.events / notify.channels（空=自动发首个绑定渠道） / notify.failover）。传入 config 字段为修改，缺省为读取", inputSchema: { type: "object", properties: { config: { type: "object", description: "完整的新配置对象（整体替换）", additionalProperties: true } }, additionalProperties: false } },
  { name: "watcher_history", description: "查询轮询历史（默认最近 10 条，支持按 outcome/since/until 过滤）", inputSchema: { type: "object", properties: { limit: { type: "number", minimum: 1, maximum: 100 }, outcome: { type: "string", enum: ["empty", "notified", "already_claimed", "already_notified", "notify_failed", "error"] }, since: { type: "string" }, until: { type: "string" } }, additionalProperties: false } },
  { name: "check_now", description: "立即手动执行一轮检查（轮询 → 若发现可领活动则推送通知；不受开关/时间窗限制）", inputSchema: { type: "object", properties: {}, additionalProperties: false } },
  { name: "notify_send", description: "通过 bot 渠道主动推送一条通知到用户微信/飞书（供定时自动化会话在领取结束后报告结果用）。channel 缺省用配置默认渠道，可指定 weixin/feishu/all", inputSchema: { type: "object", properties: { message: { type: "string", description: "通知文本" }, channel: { type: "string", enum: ["weixin", "feishu", "all"], description: "推送渠道：缺省=配置默认（notify.channels，空则自动发首个绑定渠道）；all=全部启用渠道" } }, required: ["message"], additionalProperties: false } },
];

function jsonResult(obj) {
  return { content: [{ type: "text", text: JSON.stringify(obj, null, 2) }] };
}

function planStateView(state) {
  const now = Date.now();
  return Object.values(state.plans).map((p) => ({
    planId: p.planId,
    name: p.name ?? null,
    claimedAt: p.claimedAt ?? null,
    endsAt: p.endsAt ?? null,
    state: p.claimedAt ? (p.endsAt && Date.parse(p.endsAt) < now ? "已过期" : "已领取") : "仅发现",
  }));
}

// 监控循环句柄由 serve 注入（daemon 是端口锁保证的唯一实例，恒以 watcher 身份轮询）
let loop = null;
let checkInFlight = null;
export function setLoop(l) {
  loop = l;
}

// 只读诊断用的账号视图：解析当前账号（解析失败可能落到 _unknown），并列出已知账号，
// 让"查错账号"这类偏差在输出里直接可见
async function accountView() {
  let jwt = null;
  try {
    jwt = await loadZcodeJwt();
  } catch {}
  const { accountId, source } = resolveAccountId(jwt);
  return {
    id: accountId,
    source,
    displayName: listAccounts().find((a) => a.accountId === accountId)?.displayName ?? null,
    accounts: listAccounts(),
  };
}

async function handleToolCall(name, args = {}) {
  if (name === "watcher_status") {
    const cfg = (await loadConfigFile()).config;
    const account = await accountView();
    const state = await loadState(stateFile(account.id));
    const histFile = historyFile(account.id);
    const stats = summarize(histFile);
    return jsonResult({
      mode: "daemon",
      pid: process.pid,
      version: pluginVersion(),
      running: Boolean(loop?.running),
      roundCount: loop?.roundCount ?? 0,
      checkInFlight: Boolean(checkInFlight),
      account,
      config: cfg,
      history: { total: stats.total, byOutcome: stats.byOutcome, lastRounds: readRounds(histFile, { limit: 3 }).rounds },
      plans: planStateView(state),
      paths: { config: CONFIG_FILE, state: stateFile(account.id), history: histFile, log: LOG_FILE, pid: PID_FILE },
    });
  }
  if (name === "watcher_config") {
    if (args.config === undefined) {
      const { config, warnings } = await loadConfigFile();
      return jsonResult({ config, warnings, path: CONFIG_FILE });
    }
    const { config, warnings } = normalizeConfig(args.config);
    writeFileSync(CONFIG_FILE, JSON.stringify(config, null, 2) + "\n");
    log(`配置已更新（热加载）`);
    return jsonResult({ saved: true, config, warnings, note: "配置已热加载，下一轮评估生效" });
  }
  if (name === "watcher_history") {
    const limit = Math.max(1, Math.min(100, Math.round(Number(args.limit ?? 10))));
    const account = await accountView();
    const histFile = historyFile(account.id);
    return jsonResult({ accountId: account.id, path: histFile, ...readRounds(histFile, { limit, outcome: args.outcome, since: args.since, until: args.until }) });
  }
  if (name === "check_now") {
    if (checkInFlight) return jsonResult({ busy: true, note: "已有检查在执行中" });
    checkInFlight = runRound("manual", undefined, (await loadConfigFile()).config).finally(() => (checkInFlight = null));
    return jsonResult(await checkInFlight);
  }
  if (name === "notify_send") {
    const message = String(args.message ?? "").trim();
    if (!message) throw new Error("message 不能为空");
    const channel = args.channel;
    if (channel !== undefined && !["weixin", "feishu", "all"].includes(channel)) throw new Error(`channel 非法（可选：weixin/feishu/all）`);
    const { config: cfg } = await loadConfigFile();
    const channels = channel === undefined ? cfg.notify.channels : channel === "all" ? "all" : [channel];
    return jsonResult({ results: await sendBotNotification({ message, channels, failover: cfg.notify.failover }) });
  }
  throw new Error(`未知工具: ${name}`);
}

export { TOOLS, handleToolCall, runRound, pollCampaigns, loadConfigFile, pluginVersion, getAppVersion, resetAppVersion, log, ensureMigrated, CONFIG_FILE, LOG_FILE, PID_FILE, resolveConfigPath };

// 供 serve/cli 复用：启动时执行一次迁移（幂等），并暴露实际使用的配置文件路径
function resolveConfigPath() {
  return CONFIG_FILE;
}
