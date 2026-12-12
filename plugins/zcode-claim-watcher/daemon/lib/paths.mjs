// 数据文件位置解析与账号目录管理。
//
// ⚠️ 本文件在 daemon/lib/paths.mjs 与 skills/zcode-plan-claim/scripts/paths.mjs 各存一份
// 逐字相同的副本（技能脚本必须能被整目录拷走独立执行，不能相对引用 daemon 代码）。
// 修改任一侧都必须同步另一侧；daemon/test/paths.test.mjs 的契约测试会检出漂移。
//
// 口径与 ZCode 客户端 getDataBaseDir() 一致：ZCODE_DATA_BASE_DIR 表示 .zcode 的父目录
// （不是 .zcode 本身），未设置或只有空白时回退 os.homedir()。各 ZCODE_*_FILE 显式覆盖
// 优先级最高，且不再追加账号层级（单账号模式，供测试与人工调试使用）。
//
// 账号维度只落在"属于某个登录账号"的数据上（领取状态、轮询历史）；配置、日志、pid
// 属机器级，保持单份——端口即 daemon 单实例锁，按账号分会互相抢占。
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

export const UNKNOWN_ACCOUNT = "_unknown";

const isOverride = (v) => typeof v === "string" && v.trim().length > 0;

// 波浪号展开与绝对化（对齐客户端 resolveDataBaseDir 的归一规则）
export function resolvePath(p) {
  const v = String(p ?? "").trim();
  if (!v) return "";
  if (v === "~") return homedir();
  if (v.startsWith("~/") || v.startsWith("~\\")) return join(homedir(), v.slice(2));
  return resolve(v);
}

export function dataBaseDir(env = process.env) {
  const v = env.ZCODE_DATA_BASE_DIR?.trim();
  return v ? resolvePath(v) : homedir();
}

export function zcodeRoot(env = process.env) {
  return join(dataBaseDir(env), ".zcode");
}

export function credentialsFile(env = process.env) {
  return isOverride(env.ZCODE_CREDENTIALS_FILE)
    ? resolvePath(env.ZCODE_CREDENTIALS_FILE)
    : join(zcodeRoot(env), "v2", "credentials.json");
}

export function telemetryFile(env = process.env) {
  return isOverride(env.ZCODE_TELEMETRY_FILE)
    ? resolvePath(env.ZCODE_TELEMETRY_FILE)
    : join(zcodeRoot(env), "v2", "telemetry-state.json");
}

// 共享（机器级）文件
export function machineConfig(env = process.env) {
  return isOverride(env.ZCODE_CLAIM_WATCHER_CONFIG)
    ? resolvePath(env.ZCODE_CLAIM_WATCHER_CONFIG)
    : join(zcodeRoot(env), "zcode-claim-watcher.json");
}
export function pidFile(env = process.env) {
  return join(zcodeRoot(env), "zcode-claim-daemon.json");
}
export function machineLog(env = process.env) {
  return join(zcodeRoot(env), "zcode-claim-watcher.log");
}

// 账号级目录
export function watcherDir(env = process.env) {
  return join(zcodeRoot(env), "zcode-claim-watcher");
}
export function accountsRoot(env = process.env) {
  return join(watcherDir(env), "accounts");
}
export function currentAccountFile(env = process.env) {
  return join(watcherDir(env), "current.json");
}

// 目录名只允许安全字符，避免凭证里出现异常主体时逃逸出 accounts 根
export function safeAccountId(accountId) {
  const v = String(accountId ?? "").trim();
  return /^[A-Za-z0-9._-]{1,64}$/.test(v) && v !== "." && v !== ".." ? v : UNKNOWN_ACCOUNT;
}

export function accountDir(accountId, env = process.env) {
  return join(accountsRoot(env), safeAccountId(accountId));
}
export function stateFile(accountId, env = process.env) {
  return isOverride(env.ZCODE_CLAIM_STATE_FILE)
    ? resolvePath(env.ZCODE_CLAIM_STATE_FILE)
    : join(accountDir(accountId, env), "zcode-plan-claim-state.json");
}
export function historyFile(accountId, env = process.env) {
  // 单账号模式（显式覆盖状态文件）下历史跟随状态文件同目录，让测试夹具与人工调试
  // 自包含在同一个临时目录里，不散落到真实数据根
  if (isOverride(env.ZCODE_CLAIM_STATE_FILE)) {
    return join(dirname(resolvePath(env.ZCODE_CLAIM_STATE_FILE)), "history.jsonl");
  }
  return join(accountDir(accountId, env), "history.jsonl");
}
export function metaFile(accountId, env = process.env) {
  return join(accountDir(accountId, env), "meta.json");
}

// 显式覆盖状态文件 = 单账号模式（测试、人工调试）：此时不落账号目录，也不写 current.json，
// 避免把临时夹具的账号信息写进真实数据根
export function accountDirsEnabled(env = process.env) {
  return !isOverride(env.ZCODE_CLAIM_STATE_FILE);
}

// ---------- 账号标识 ----------
// 取 JWT payload 的 sub（缺失时 user_id）。这是服务端认证的主体，跨路径、跨设备稳定；
// 客户端钥匙串的 account=sha256(凭证路径) 只是密钥寻址标识，同一账号换根就会变，不能用。
export function accountIdFromJwt(jwt) {
  try {
    const payload = String(jwt ?? "").split(".")[1];
    if (!payload) return null;
    const claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    const raw = claims?.sub ?? claims?.user_id;
    const id = raw == null ? "" : String(raw).trim();
    return id && safeAccountId(id) === id ? id : null;
  } catch {
    return null;
  }
}

export function readLastAccount(env = process.env) {
  if (!accountDirsEnabled(env)) return null;
  try {
    const j = JSON.parse(readFileSync(currentAccountFile(env), "utf8"));
    const id = safeAccountId(j?.accountId);
    return id === UNKNOWN_ACCOUNT ? null : id;
  } catch {
    return null;
  }
}

// 记住最近一次成功解析的账号：客户端切号瞬间 credentials.json 可能没有可用条目，
// 用上次的值兜底比直接落 _unknown 更接近真实归属。
export function writeLastAccount(accountId, env = process.env, { source, at } = {}) {
  const id = safeAccountId(accountId);
  if (id === UNKNOWN_ACCOUNT) return false;
  if (!accountDirsEnabled(env)) return false;
  try {
    mkdirSync(watcherDir(env), { recursive: true });
    let prev = {};
    try {
      prev = JSON.parse(readFileSync(currentAccountFile(env), "utf8")) ?? {};
    } catch {}
    const next = {
      ...prev,
      accountId: id,
      ...(source ? { source } : {}),
      updatedAt: at ?? new Date().toISOString(),
    };
    writeFileSync(currentAccountFile(env), JSON.stringify(next, null, 2) + "\n");
    return true;
  } catch {
    return false;
  }
}

// 判定顺序：JWT 主体 > 上次记录 > _unknown（见 openspec change account-scoped-state）
export function resolveAccountId(jwt, env = process.env) {
  const fromJwt = accountIdFromJwt(jwt);
  if (fromJwt) {
    writeLastAccount(fromJwt, env, { source: "jwt" });
    return { accountId: fromJwt, source: "jwt" };
  }
  const remembered = readLastAccount(env);
  if (remembered) return { accountId: remembered, source: "remembered" };
  return { accountId: UNKNOWN_ACCOUNT, source: "unknown" };
}

// ---------- 账号目录生命周期 ----------
// meta.json 只服务于人工核对与诊断，不参与任何判定；firstSeenAt 只在首次创建时写入。
// 显式覆盖状态文件（单账号模式）时不创建账号目录，避免测试夹具写入真实数据根
export function ensureAccountDir(accountId, env = process.env, { displayName } = {}) {
  if (!accountDirsEnabled(env)) return null;
  const file = metaFile(accountId, env);
  const now = new Date().toISOString();
  try {
    mkdirSync(accountDir(accountId, env), { recursive: true });
    let prev = null;
    try {
      prev = JSON.parse(readFileSync(file, "utf8"));
    } catch {}
    const meta = {
      accountId: safeAccountId(accountId),
      ...(displayName ? { displayName } : prev?.displayName ? { displayName: prev.displayName } : {}),
      firstSeenAt: prev?.firstSeenAt ?? now,
      lastSeenAt: now,
    };
    writeFileSync(file, JSON.stringify(meta, null, 2) + "\n");
    return file;
  } catch {
    return null;
  }
}

export function listAccounts(env = process.env) {
  try {
    return readdirSync(accountsRoot(env), { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => {
        let meta = null;
        try {
          meta = JSON.parse(readFileSync(metaFile(e.name, env), "utf8"));
        } catch {}
        return {
          accountId: e.name,
          displayName: meta?.displayName ?? null,
          firstSeenAt: meta?.firstSeenAt ?? null,
          lastSeenAt: meta?.lastSeenAt ?? null,
        };
      });
  } catch {
    return [];
  }
}

// ---------- 一次性迁移 ----------
function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

// 0.2.x 把所有文件直接放在 <home>/.zcode，状态与历史还是全局单文件。新版改到数据根下并
// 按账号分目录。迁移只复制、不删除旧文件：旧版本仍在跑时不受影响，回滚只需降版本。
// 旧状态/历史无法证明属于哪个账号，一律进 _unknown——归错账号会让 alreadyHandled 误判
// 已领取，导致真活动被静默跳过，比丢掉历史归属严重得多。
export function ensureMigrated(env = process.env) {
  const report = { migrated: [], skipped: [] };
  // 单账号模式（显式覆盖状态文件）下不迁移：测试夹具与人工调试不该把真实 home 的旧数据
  // 搬进临时目录
  if (!accountDirsEnabled(env)) {
    report.skipped.push("all(override)");
    return report;
  }
  const legacyRoot = join(homedir(), ".zcode");

  const copyIfMissing = (from, to, label) => {
    if (existsSync(to)) {
      report.skipped.push(label);
      return false;
    }
    if (!existsSync(from)) return false;
    try {
      mkdirSync(dirname(to), { recursive: true });
      copyFileSync(from, to);
      report.migrated.push(label);
      return true;
    } catch {
      return false;
    }
  };

  // 共享配置：只在换根时补一份，避免用户重设间隔与时间窗
  const cfgFrom = join(legacyRoot, "zcode-claim-watcher.json");
  const cfgTo = machineConfig(env);
  if (resolve(cfgFrom).toLowerCase() !== resolve(cfgTo).toLowerCase()) copyIfMissing(cfgFrom, cfgTo, "config");
  else report.skipped.push("config(same-path)");

  const legacyState = join(legacyRoot, "zcode-plan-claim-state.json");
  const stateTo = stateFile(UNKNOWN_ACCOUNT, env);
  if (existsSync(stateTo)) report.skipped.push("state");
  else {
    const st = readJson(legacyState);
    if (st && typeof st === "object" && Object.keys(st.plans ?? {}).length > 0) {
      copyIfMissing(legacyState, stateTo, "state");
    } else {
      report.skipped.push("state(empty)");
    }
  }

  copyIfMissing(
    join(legacyRoot, "zcode-claim-watcher-history.jsonl"),
    historyFile(UNKNOWN_ACCOUNT, env),
    "history",
  );
  report.skipped.push("log(not-migrated)");
  report.skipped.push("pid(not-migrated)");
  return report;
}
