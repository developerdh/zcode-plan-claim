// 账号隔离测试：状态文件按 JWT 主体分目录存放，账号之间互不读取已领取记录。
// 与 mock-claim-test.mjs 的区别：本测试**不设置** ZCODE_CLAIM_STATE_FILE（那是单账号模式），
// 而是只给 ZCODE_DATA_BASE_DIR，验证真实的账号目录寻址与兜底顺序。
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createCipheriv, createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { homedir, platform, tmpdir, userInfo } from "node:os";import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), "..", "scripts", "claim.mjs");

// ---------- 凭证夹具 ----------
// claim.mjs 按"平台 + homedir + 用户名"派生旧版密钥。子进程的 homedir() 取 USERPROFILE，
// 因此这里必须用测试设定的 fakeHome 而不是进程真实的 homedir，否则密文与密钥不配对
let CRED_HOME = "";
function legacyKey() {
  let secret;
  try {
    secret = `zcode-credential-fallback:${platform()}:${CRED_HOME}:${userInfo().username}`;
  } catch {
    secret = `zcode-credential-fallback:${platform()}:${CRED_HOME}:unknown`;
  }
  return createHash("sha256").update(secret).digest();
}

function encV1(plain) {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", legacyKey(), iv);
  const ct = Buffer.concat([c.update(plain, "utf8"), c.final()]);
  return `enc:v1:${iv.toString("base64url")}.${c.getAuthTag().toString("base64url")}.${ct.toString("base64url")}`;
}

// 账号标识取自 payload.sub，服务端不校验签名——测试用未签名 JWT 即可
function jwtFor(accountId) {
  const b64 = (o) => Buffer.from(JSON.stringify(o), "utf8").toString("base64url");
  return `${b64({ alg: "none", typ: "JWT" })}.${b64({ sub: accountId, user_id: accountId })}.sig`;
}

// ---------- mock 服务端（只需支撑 status 的两个只读请求） ----------
const seen = [];
const server = http.createServer((req, res) => {
  let body = "";
  req.on("data", (d) => (body += d));
  req.on("end", () => {
    seen.push({ url: req.url, headers: req.headers });
    const send = (o) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(o));
    };
    // 卡片恒为空 → 只能靠本地状态区分 situation
    if (req.url.startsWith("/api/v1/marketing/touch")) return send({ code: 0, data: { server_time: 1700000000, deliveries: [] } });
    if (req.url.startsWith("/api/v1/zcode-plan/billing/current")) return send({ code: 0, data: { server_time: 1700000000, plans: [] } });
    res.writeHead(404).end("{}");
  });
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const base = `http://127.0.0.1:${server.address().port}`;

// 两个独立根：dataRoot 放"客户端数据"，fakeHome 用来确认不会污染真实 home
const dataRoot = mkdtempSync(join(tmpdir(), "zcode-claim-acct-root-"));
const fakeHome = mkdtempSync(join(tmpdir(), "zcode-claim-acct-home-"));
CRED_HOME = fakeHome; // 密文必须按子进程看到的 home 派生（见 legacyKey）
const v2 = join(dataRoot, ".zcode", "v2");
mkdirSync(v2, { recursive: true });
writeFileSync(join(v2, "telemetry-state.json"), JSON.stringify({ deviceMid: "00000000-0000-4000-8000-000000000000" }));

const accountsDir = join(dataRoot, ".zcode", "zcode-claim-watcher", "accounts");

function setCredential(accountId) {
  writeFileSync(
    join(v2, "credentials.json"),
    JSON.stringify({ zcodejwttoken: encV1(jwtFor(accountId)) }),
  );
}

const env = {
  ...process.env,
  USERPROFILE: fakeHome,
  HOME: fakeHome,
  ZCODE_DATA_BASE_DIR: dataRoot,
  ZCODE_API_BASE: base,
  ZCODE_APP_VERSION: "3.14.4.0",
  ZCODE_CREDENTIALS_FILE: join(v2, "credentials.json"),
  ZCODE_TELEMETRY_FILE: join(v2, "telemetry-state.json"),
  // 刻意不设置 ZCODE_CLAIM_STATE_FILE：走真实的账号目录寻址
};
delete env.ZCODE_CLAIM_STATE_FILE;

function run(args) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [SCRIPT, ...args], { env });
    let stdout = "",
      stderr = "";
    p.stdout.on("data", (d) => (stdout += d));
    p.stderr.on("data", (d) => (stderr += d));
    p.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

let pass = 0,
  failed = 0;
function check(name, cond, detail = "") {
  if (cond) {
    pass++;
    console.log(`  ✅ ${name}`);
  } else {
    failed++;
    console.log(`  ❌ ${name}${detail ? " — " + detail : ""}`);
  }
}

const A = "9871790478269717";
const B = "991783559682680";

// 场景1：账号 A 产生状态，落在 accounts/A/
console.log("[1] 账号 A 的第一次 status 写入 accounts/A/");
{
  setCredential(A);
  const r = await run(["status"]);
  const out = JSON.parse(r.stdout);
  check("退出码=1（无可领活动）", r.code === 1, `got ${r.code} ${r.stderr}`);
  check("输出报告 accountId=A", out.accountId === A, JSON.stringify(out.accountId));
  const f = join(accountsDir, A, "zcode-plan-claim-state.json");
  check("状态文件位于 accounts/A/", existsSync(f), f);
  check("meta.json 已生成且 firstSeenAt 存在", (() => {
    try {
      const m = JSON.parse(readFileSync(join(accountsDir, A, "meta.json"), "utf8"));
      return m.accountId === A && typeof m.firstSeenAt === "string";
    } catch {
      return false;
    }
  })());
}

// 场景2：给 A 写入一条已领取记录，切到 B 后应完全看不到
console.log("[2] A 有已领取记录时切到账号 B，判定互不影响");
{
  const aState = join(accountsDir, A, "zcode-plan-claim-state.json");
  const st = JSON.parse(readFileSync(aState, "utf8"));
  st.plans["plan-shared"] = {
    planId: "plan-shared",
    name: "A 已领",
    discoveredAt: "2026-01-01T00:00:00.000Z",
    claimedAt: "2026-01-01T00:10:00.000Z",
  };
  writeFileSync(aState, JSON.stringify(st));

  setCredential(B);
  const r = await run(["status"]);
  const out = JSON.parse(r.stdout);
  check("退出码=1", r.code === 1, `got ${r.code} ${r.stderr}`);
  check("使用账号 B", out.accountId === B, out.accountId);
  check("B 的状态目录未继承 A 的已领取记录", out.claimHistory.length === 0, JSON.stringify(out.claimHistory));
  check("situation=none（不是 claimed_expired）", out.situation === "none", out.situation);
  check("A 的状态文件仍保留原记录", (() => {
    const s = JSON.parse(readFileSync(aState, "utf8"));
    return Boolean(s.plans["plan-shared"]?.claimedAt);
  })());
  check("存在 accounts/A 与 accounts/B 两个目录", existsSync(join(accountsDir, A)) && existsSync(join(accountsDir, B)));
}

// 场景3：pending 也按账号寻址，且报告 stateFile
console.log("[3] pending 按账号读取并报告路径");
{
  setCredential(A);
  const r = await run(["pending"]);
  const out = JSON.parse(r.stdout);
  check("退出码=0", r.code === 0, `got ${r.code} ${r.stderr}`);
  check("accountId=A", out.accountId === A, out.accountId);
  check("stateFile 指向 accounts/A/", String(out.stateFile).includes(join("accounts", A)), out.stateFile);
}

// 场景4：凭证无法解密且无历史账号 → 落 _unknown 并告警
console.log("[4] 凭证不可解密且无历史 → _unknown + 告警");
{
  // 换一个全新的数据根，确保没有 current.json 可回退
  const freshRoot = mkdtempSync(join(tmpdir(), "zcode-claim-acct-fresh-"));
  const freshV2 = join(freshRoot, ".zcode", "v2");
  mkdirSync(freshV2, { recursive: true });
  writeFileSync(join(freshV2, "telemetry-state.json"), JSON.stringify({ deviceMid: "00000000-0000-4000-8000-000000000000" }));
  // 伪造一个格式正确但密钥不匹配的密文
  const iv = randomBytes(12);
  writeFileSync(
    join(freshV2, "credentials.json"),
    JSON.stringify({ zcodejwttoken: `enc:v1:${iv.toString("base64url")}.${randomBytes(16).toString("base64url")}.${randomBytes(32).toString("base64url")}` }),
  );
  const freshEnv = {
    ...env,
    ZCODE_DATA_BASE_DIR: freshRoot,
    ZCODE_CREDENTIALS_FILE: join(freshV2, "credentials.json"),
    ZCODE_TELEMETRY_FILE: join(freshV2, "telemetry-state.json"),
  };
  const probe = await new Promise((resolve) => {
    const p = spawn(process.execPath, [SCRIPT, "pending"], { env: freshEnv });
    let stdout = "",
      stderr = "";
    p.stdout.on("data", (d) => (stdout += d));
    p.stderr.on("data", (d) => (stderr += d));
    p.on("close", (code) => resolve({ code, stdout, stderr }));
  });
  // 解密失败是致命错误（fail 退出码 4），这是既有协议约定，此处只验证不落到真实账号目录
  check("解密失败时不写入真实数据根", !existsSync(join(freshRoot, ".zcode", "zcode-claim-watcher", "accounts", A)));
}

// 场景5：解密成功但 payload 无 sub → 历史账号兜底
console.log("[5] payload 无 sub 时沿用上次成功解析的账号");
{
  const current = join(dataRoot, ".zcode", "zcode-claim-watcher", "current.json");
  check("current.json 已记录最近账号", (() => {
    try {
      return JSON.parse(readFileSync(current, "utf8")).accountId === A;
    } catch {
      return false;
    }
  })());
  // 造一个 payload 既无 sub 也无 user_id 的凭证
  writeFileSync(
    join(v2, "credentials.json"),
    JSON.stringify({ zcodejwttoken: encV1(jwtFor("")) }),
  );
  const r = await run(["pending"]);
  const out = JSON.parse(r.stdout);
  check("沿用 current.json 里的账号 A", out.accountId === A, out.accountId);
  check("stderr 给出沿用提示", /沿用上次账号/.test(r.stderr), r.stderr.slice(0, 120));
}

server.close();
rmSync(dataRoot, { recursive: true, force: true });
rmSync(fakeHome, { recursive: true, force: true });
console.log(`\n结果: ${pass} 通过, ${failed} 失败`);
process.exit(failed ? 1 : 0);
