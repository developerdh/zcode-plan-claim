// 路径解析契约测试：daemon 与技能脚本各持一份 paths.mjs，必须逐字相同、行为一致。
// 技能脚本要能被整目录拷走执行，所以无法共享模块——两份副本靠本测试锁住漂移。
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const DAEMON_PATHS = join(HERE, "..", "lib", "paths.mjs");
const SKILL_PATHS = join(HERE, "..", "..", "skills", "zcode-plan-claim", "scripts", "paths.mjs");

const daemon = await import(pathToFileURL(DAEMON_PATHS).href);
const skill = await import(pathToFileURL(SKILL_PATHS).href);

const IMPLS = [
  ["daemon", daemon],
  ["skill", skill],
];

// 用临时 home 隔离：paths.mjs 的 home 回退走 os.homedir()，Node 在 win32 读 USERPROFILE
function withEnv(env, fn) {
  const saved = { USERPROFILE: process.env.USERPROFILE, HOME: process.env.HOME };
  const keys = [
    "ZCODE_DATA_BASE_DIR",
    "ZCODE_CREDENTIALS_FILE",
    "ZCODE_TELEMETRY_FILE",
    "ZCODE_CLAIM_STATE_FILE",
    "ZCODE_CLAIM_WATCHER_CONFIG",
  ];
  const savedKeys = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  try {
    process.env.USERPROFILE = env.home;
    process.env.HOME = env.home;
    for (const k of keys) {
      if (env[k] === undefined) delete process.env[k];
      else process.env[k] = env[k];
    }
    return fn();
  } finally {
    if (saved.USERPROFILE === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = saved.USERPROFILE;
    if (saved.HOME === undefined) delete process.env.HOME;
    else process.env.HOME = saved.HOME;
    for (const k of keys) {
      if (savedKeys[k] === undefined) delete process.env[k];
      else process.env[k] = savedKeys[k];
    }
  }
}

test("两份实现文件逐字相同", () => {
  assert.equal(readFileSync(DAEMON_PATHS, "utf8"), readFileSync(SKILL_PATHS, "utf8"));
});

const HOME = process.platform === "win32" ? "C:\\fake-home" : "/fake-home";

const MATRIX = [
  { name: "未设置任何变量", env: {} },
  { name: "数据根为绝对路径", env: { ZCODE_DATA_BASE_DIR: "D:\\ProgramData\\ZCode" } },
  { name: "数据根带尾斜杠", env: { ZCODE_DATA_BASE_DIR: "D:\\ProgramData\\ZCode\\" } },
  { name: "数据根只有空白", env: { ZCODE_DATA_BASE_DIR: "   " } },
  { name: "数据根为空串", env: { ZCODE_DATA_BASE_DIR: "" } },
  { name: "数据根用波浪号", env: { ZCODE_DATA_BASE_DIR: "~/.zcode-alt" } },
  { name: "数据根为波浪号本身", env: { ZCODE_DATA_BASE_DIR: "~" } },
  {
    name: "四个覆盖变量均设置",
    env: {
      ZCODE_DATA_BASE_DIR: "D:\\ProgramData\\ZCode",
      ZCODE_CREDENTIALS_FILE: "E:\\fixtures\\credentials.json",
      ZCODE_TELEMETRY_FILE: "E:\\fixtures\\telemetry-state.json",
      ZCODE_CLAIM_STATE_FILE: "E:\\fixtures\\state.json",
      ZCODE_CLAIM_WATCHER_CONFIG: "E:\\fixtures\\watcher.json",
    },
  },
];

const CALLS = [
  "dataBaseDir",
  "zcodeRoot",
  "credentialsFile",
  "telemetryFile",
  "machineConfig",
  "pidFile",
  "machineLog",
  "watcherDir",
  "accountsRoot",
];

for (const { name, env } of MATRIX) {
  test(`两份实现输出一致：${name}`, () => {
    withEnv({ home: HOME, ...env }, () => {
      for (const fn of CALLS) {
        assert.equal(daemon[fn](), skill[fn](), `${fn} 不一致（${name}）`);
      }
      for (const fn of ["stateFile", "historyFile", "metaFile", "accountDir"]) {
        assert.equal(daemon[fn]("123"), skill[fn]("123"), `${fn} 不一致（${name}）`);
      }
    });
  });
}

test("数据根缺省回退 home，且拼 .zcode", () => {
  withEnv({ home: HOME }, () => {
    assert.equal(daemon.dataBaseDir(), resolve(HOME));
    assert.equal(daemon.zcodeRoot(), join(resolve(HOME), ".zcode"));
    assert.equal(daemon.credentialsFile(), join(resolve(HOME), ".zcode", "v2", "credentials.json"));
  });
});

test("数据根优先于 home", () => {
  withEnv({ home: HOME, ZCODE_DATA_BASE_DIR: "D:\\ProgramData\\ZCode" }, () => {
    assert.equal(daemon.zcodeRoot(), join("D:\\ProgramData\\ZCode", ".zcode"));
    assert.equal(
      daemon.stateFile("9871790478269717"),
      join("D:\\ProgramData\\ZCode", ".zcode", "zcode-claim-watcher", "accounts", "9871790478269717", "zcode-plan-claim-state.json"),
    );
  });
});

test("波浪号展开到 home，不留字面 ~ 目录", () => {
  withEnv({ home: HOME, ZCODE_DATA_BASE_DIR: "~/.zcode-alt" }, () => {
    const got = daemon.dataBaseDir();
    assert.equal(got, join(resolve(HOME), ".zcode-alt"));
    assert.ok(!got.includes("~"));
  });
});

test("显式覆盖状态文件时不追加账号层级", () => {
  withEnv({ home: HOME, ZCODE_DATA_BASE_DIR: "D:\\ProgramData\\ZCode", ZCODE_CLAIM_STATE_FILE: "E:\\fixtures\\state.json" }, () => {
    assert.equal(daemon.stateFile("123"), resolve("E:\\fixtures\\state.json"));
    assert.equal(daemon.stateFile("456"), resolve("E:\\fixtures\\state.json"));
  });
});

test("账号目录名只接受安全字符，异常值落 _unknown", () => {
  withEnv({ home: HOME }, () => {
    assert.equal(daemon.safeAccountId("9871790478269717"), "9871790478269717");
    assert.equal(daemon.safeAccountId("../escape"), "_unknown");
    assert.equal(daemon.safeAccountId("a/b"), "_unknown");
    assert.equal(daemon.safeAccountId(".."), "_unknown");
    assert.equal(daemon.safeAccountId(""), "_unknown");
    assert.equal(daemon.safeAccountId(null), "_unknown");
  });
});

test("从 JWT payload 取账号：sub 优先，缺失取 user_id", () => {
  const mk = (claims) =>
    `x.${Buffer.from(JSON.stringify(claims), "utf8").toString("base64url")}.y`;
  withEnv({ home: HOME }, () => {
    assert.equal(daemon.accountIdFromJwt(mk({ sub: "9871790478269717" })), "9871790478269717");
    assert.equal(daemon.accountIdFromJwt(mk({ user_id: "991783559682680" })), "991783559682680");
    assert.equal(daemon.accountIdFromJwt(mk({ sub: "111", user_id: "222" })), "111");
    assert.equal(daemon.accountIdFromJwt(mk({})), null);
    assert.equal(daemon.accountIdFromJwt("not-a-jwt"), null);
    assert.equal(daemon.accountIdFromJwt(null), null);
  });
});
