// 全局 launcher 插件根目录解析测试（方案 C 的核心保证：运行时自适应最新版本目录）
import assert from "node:assert/strict";
import test from "node:test";
import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolvePluginRoot } from "../bin/resolve-plugin-root.mjs";

const ENV_ROOT = process.env.ZCODE_PLUGIN_ROOT;

test("launcher：ZCODE_PLUGIN_ROOT 硬覆盖优先于缓存扫描", () => {
  process.env.ZCODE_PLUGIN_ROOT = "D:/custom/plugin-root";
  try {
    assert.equal(resolvePluginRoot({ home: "unused" }), "D:/custom/plugin-root");
  } finally {
    if (ENV_ROOT === undefined) delete process.env.ZCODE_PLUGIN_ROOT;
    else process.env.ZCODE_PLUGIN_ROOT = ENV_ROOT;
  }
});

test("launcher：缓存中取语义化版本最高目录（数值比较，0.10.0 > 0.2.0）", () => {
  const home = join(tmpdir(), "claim-launcher-pick-" + String(Math.random()).slice(2));
  const pluginBase = join(home, ".zcode", "cli", "plugins", "cache", "zcode-plan-claim", "zcode-claim-watcher");
  for (const v of ["0.1.0", "0.2.0", "0.10.0", "latest"]) {
    mkdirSync(join(pluginBase, v), { recursive: true });
  }
  // 另一个发布源下同插件更高版本：发布源段不假定，也应参与竞争
  mkdirSync(join(home, ".zcode", "cli", "plugins", "cache", "other-source", "zcode-claim-watcher", "0.9.0"), { recursive: true });
  try {
    assert.equal(resolvePluginRoot({ home }), join(pluginBase, "0.10.0"));
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("launcher：缓存缺失 → 抛错并提示安装/重装路径", () => {
  const home = join(tmpdir(), "claim-launcher-empty-" + String(Math.random()).slice(2));
  const savedBase = process.env.ZCODE_DATA_BASE_DIR;
  delete process.env.ZCODE_DATA_BASE_DIR;
  try {
    assert.throws(() => resolvePluginRoot({ home }), /install-zcwatch-cli/);
  } finally {
    if (savedBase === undefined) delete process.env.ZCODE_DATA_BASE_DIR;
    else process.env.ZCODE_DATA_BASE_DIR = savedBase;
    rmSync(home, { recursive: true, force: true });
  }
});

// 插件安装物由 CLI 存储目录决定（缺省 ~/.zcode），与 ZCODE_DATA_BASE_DIR 无关：
// 若让数据根优先，现有安装会全部"消失"。所以 home 必须优先，数据根只在 home 无候选时兜底
test("launcher：home 有候选时忽略数据根下的安装", () => {
  const home = join(tmpdir(), "claim-launcher-home-first-" + String(Math.random()).slice(2));
  const dataRoot = join(tmpdir(), "claim-launcher-data-root-" + String(Math.random()).slice(2));
  const homePlugin = join(home, ".zcode", "cli", "plugins", "cache", "zcode-plan-claim", "zcode-claim-watcher");
  const basePlugin = join(dataRoot, ".zcode", "cli", "plugins", "cache", "zcode-plan-claim", "zcode-claim-watcher");
  mkdirSync(join(homePlugin, "0.2.1"), { recursive: true });
  mkdirSync(join(basePlugin, "0.9.0"), { recursive: true }); // 版本更高也不该被选中
  const savedBase = process.env.ZCODE_DATA_BASE_DIR;
  process.env.ZCODE_DATA_BASE_DIR = dataRoot;
  try {
    assert.equal(resolvePluginRoot({ home }), join(homePlugin, "0.2.1"));
  } finally {
    if (savedBase === undefined) delete process.env.ZCODE_DATA_BASE_DIR;
    else process.env.ZCODE_DATA_BASE_DIR = savedBase;
    rmSync(home, { recursive: true, force: true });
    rmSync(dataRoot, { recursive: true, force: true });
  }
});

test("launcher：home 无候选时回退数据根下的同名路径", () => {
  const home = join(tmpdir(), "claim-launcher-nohome-" + String(Math.random()).slice(2));
  const dataRoot = join(tmpdir(), "claim-launcher-basedata-" + String(Math.random()).slice(2));
  const basePlugin = join(dataRoot, ".zcode", "cli", "plugins", "cache", "zcode-plan-claim", "zcode-claim-watcher");
  mkdirSync(join(basePlugin, "0.3.0"), { recursive: true });
  mkdirSync(home, { recursive: true });
  const savedBase = process.env.ZCODE_DATA_BASE_DIR;
  process.env.ZCODE_DATA_BASE_DIR = dataRoot;
  try {
    assert.equal(resolvePluginRoot({ home }), join(basePlugin, "0.3.0"));
  } finally {
    if (savedBase === undefined) delete process.env.ZCODE_DATA_BASE_DIR;
    else process.env.ZCODE_DATA_BASE_DIR = savedBase;
    rmSync(home, { recursive: true, force: true });
    rmSync(dataRoot, { recursive: true, force: true });
  }
});
