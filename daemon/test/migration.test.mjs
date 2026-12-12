// 一次性迁移测试：旧版把状态/历史/配置直接放在 <home>/.zcode 下，新版改到数据根并
// 按账号分目录。这里验证三条规则：非空才迁、目标存在即跳过、旧文件永不删除；
// 以及旧状态因归属未知必须落 _unknown，不能污染当前账号。
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

const HERE = new URL(".", import.meta.url).pathname;
const PATHS = process.platform === "win32" ? decodeURIComponent(HERE).replace(/^\//, "") + "../lib/paths.mjs" : HERE + "../lib/paths.mjs";
const mod = await import(pathToFileURL(PATHS).href);

// 每个用例独立 home 与 dataRoot，避免相互影响。模块读 process.env，故用 withEnv 串行包裹
function makeRoots(tag) {
  const home = mkdtempSync(join(tmpdir(), `claim-mig-home-${tag}-`));
  const dataRoot = mkdtempSync(join(tmpdir(), `claim-mig-data-${tag}-`));
  return { home, dataRoot };
}

function withEnv({ home, dataRoot }, fn) {
  const keys = ["USERPROFILE", "HOME", "ZCODE_DATA_BASE_DIR", "ZCODE_CLAIM_STATE_FILE"];
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  try {
    process.env.USERPROFILE = home;
    process.env.HOME = home;
    process.env.ZCODE_DATA_BASE_DIR = dataRoot;
    delete process.env.ZCODE_CLAIM_STATE_FILE;
    return fn();
  } finally {
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
}

function writeLegacy(home, name, content) {
  const dir = join(home, ".zcode");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, name), typeof content === "string" ? content : JSON.stringify(content));
  return join(dir, name);
}

test("非空旧状态迁入 _unknown，旧文件保留", () => {
  const roots = makeRoots("nonempty");
  try {
    withEnv(roots, () => {
      writeLegacy(roots.home, "zcode-plan-claim-state.json", {
        version: 1,
        plans: { p1: { planId: "p1", claimedAt: "2026-01-01T00:00:00.000Z" } },
      });
      const legacyHistory = writeLegacy(roots.home, "zcode-claim-watcher-history.jsonl", '{"ts":"2026-01-01T00:00:00.000Z","outcome":"empty"}\n');

      const r = mod.ensureMigrated();
      assert.ok(r.migrated.includes("state"), JSON.stringify(r));
      assert.ok(r.migrated.includes("history"), JSON.stringify(r));

      const target = join(roots.dataRoot, ".zcode", "zcode-claim-watcher", "accounts", "_unknown", "zcode-plan-claim-state.json");
      assert.equal(existsSync(target), true);
      assert.equal(JSON.parse(readFileSync(target, "utf8")).plans.p1.planId, "p1");

      // 旧文件不删：回滚只需降版本
      assert.equal(existsSync(join(roots.home, ".zcode", "zcode-plan-claim-state.json")), true);
      assert.equal(existsSync(legacyHistory), true);

      // 当前账号目录不被污染
      assert.equal(existsSync(join(roots.dataRoot, ".zcode", "zcode-claim-watcher", "accounts", "9871790478269717")), false);
    });
  } finally {
    rmSync(roots.home, { recursive: true, force: true });
    rmSync(roots.dataRoot, { recursive: true, force: true });
  }
});

test("空旧状态不产生迁移产物", () => {
  const roots = makeRoots("empty");
  try {
    withEnv(roots, () => {
      writeLegacy(roots.home, "zcode-plan-claim-state.json", { version: 1, plans: {} });
      const r = mod.ensureMigrated();
      assert.ok(!r.migrated.includes("state"), JSON.stringify(r));
      assert.ok(r.skipped.includes("state(empty)"), JSON.stringify(r));
      assert.equal(
        existsSync(join(roots.dataRoot, ".zcode", "zcode-claim-watcher", "accounts", "_unknown", "zcode-plan-claim-state.json")),
        false,
      );
    });
  } finally {
    rmSync(roots.home, { recursive: true, force: true });
    rmSync(roots.dataRoot, { recursive: true, force: true });
  }
});

test("目标已存在则跳过且不覆盖", () => {
  const roots = makeRoots("exists");
  try {
    withEnv(roots, () => {
      writeLegacy(roots.home, "zcode-plan-claim-state.json", {
        version: 1,
        plans: { old: { planId: "old", claimedAt: "2026-01-01T00:00:00.000Z" } },
      });
      const target = join(roots.dataRoot, ".zcode", "zcode-claim-watcher", "accounts", "_unknown", "zcode-plan-claim-state.json");
      mkdirSync(join(roots.dataRoot, ".zcode", "zcode-claim-watcher", "accounts", "_unknown"), { recursive: true });
      writeFileSync(target, JSON.stringify({ version: 1, plans: { kept: { planId: "kept" } } }));

      const r = mod.ensureMigrated();
      assert.ok(r.skipped.includes("state"), JSON.stringify(r));
      assert.equal(JSON.parse(readFileSync(target, "utf8")).plans.kept.planId, "kept");
      assert.equal(JSON.parse(readFileSync(target, "utf8")).plans.old, undefined);
    });
  } finally {
    rmSync(roots.home, { recursive: true, force: true });
    rmSync(roots.dataRoot, { recursive: true, force: true });
  }
});

test("共享配置复制到新根，日志与 pid 不迁移", () => {
  const roots = makeRoots("config");
  try {
    withEnv(roots, () => {
      writeLegacy(roots.home, "zcode-claim-watcher.json", { enabled: false, intervalMinutes: 30 });
      writeLegacy(roots.home, "zcode-claim-watcher.log", "old log\n");
      writeLegacy(roots.home, "zcode-claim-daemon.json", { pid: 1 });

      const r = mod.ensureMigrated();
      assert.ok(r.migrated.includes("config"), JSON.stringify(r));

      const cfg = join(roots.dataRoot, ".zcode", "zcode-claim-watcher.json");
      assert.equal(existsSync(cfg), true);
      assert.equal(JSON.parse(readFileSync(cfg, "utf8")).intervalMinutes, 30);

      assert.equal(existsSync(join(roots.dataRoot, ".zcode", "zcode-claim-watcher.log")), false);
      assert.equal(existsSync(join(roots.dataRoot, ".zcode", "zcode-claim-daemon.json")), false);
    });
  } finally {
    rmSync(roots.home, { recursive: true, force: true });
    rmSync(roots.dataRoot, { recursive: true, force: true });
  }
});

test("幂等：连续两次执行结果一致", () => {
  const roots = makeRoots("idem");
  try {
    withEnv(roots, () => {
      writeLegacy(roots.home, "zcode-plan-claim-state.json", {
        version: 1,
        plans: { p1: { planId: "p1", claimedAt: "2026-01-01T00:00:00.000Z" } },
      });
      const first = mod.ensureMigrated();
      const target = join(roots.dataRoot, ".zcode", "zcode-claim-watcher", "accounts", "_unknown", "zcode-plan-claim-state.json");
      const snapshot = readFileSync(target, "utf8");
      const second = mod.ensureMigrated();
      assert.ok(first.migrated.includes("state"));
      assert.ok(!second.migrated.includes("state"), JSON.stringify(second));
      assert.equal(readFileSync(target, "utf8"), snapshot);
    });
  } finally {
    rmSync(roots.home, { recursive: true, force: true });
    rmSync(roots.dataRoot, { recursive: true, force: true });
  }
});

test("单账号模式（显式覆盖状态文件）下完全不迁移", () => {
  const roots = makeRoots("override");
  try {
    withEnv(roots, () => {
      writeLegacy(roots.home, "zcode-plan-claim-state.json", {
        version: 1,
        plans: { p1: { planId: "p1", claimedAt: "2026-01-01T00:00:00.000Z" } },
      });
      process.env.ZCODE_CLAIM_STATE_FILE = join(roots.dataRoot, "state.json");
      const r = mod.ensureMigrated();
      assert.deepEqual(r.migrated, [], JSON.stringify(r));
      assert.ok(r.skipped.includes("all(override)"), JSON.stringify(r));
    });
  } finally {
    rmSync(roots.home, { recursive: true, force: true });
    rmSync(roots.dataRoot, { recursive: true, force: true });
  }
});
