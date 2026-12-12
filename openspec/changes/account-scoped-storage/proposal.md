# Proposal

## Why

本机同时存在两套 ZCode 数据根：`ZCODE_DATA_BASE_DIR=D:\ProgramData\ZCode`（现行，客户端实际写入）与 `C:\Users\IDEA\.zcode`（符号链接指向旧 profile）。daemon 的凭证读取走前者，技能脚本 `claim.mjs` 却固定读 home，导致同一次自动化运行里 **JWT 与本地状态分属两个不同账号**（实测 `sub` 分别为 `9871790478269717` 与 `991783559682680`，后者已停用近四个月）。此外 `zcode-plan-claim-state.json` 是全局单文件，同一台电脑切换登录账号后，planId 级去重（`alreadyHandled`）会把 B 账号的活动误判为 A 账号已领取，造成漏提醒。

## What Changes

- 新增统一的路径解析模块（daemon 与技能脚本各一份等价实现），口径为 `ZCODE_DATA_BASE_DIR`（表示 `.zcode` 的父目录，与客户端 `getDataBaseDir()` 一致）优先，为空回退 `homedir()`。
- 技能脚本 `claim.mjs` 的凭证、telemetry、状态文件路径全部改走该模块（当前完全不认 `ZCODE_DATA_BASE_DIR`，是查错账号的根因）。
- daemon 的配置、日志、pid、历史、telemetry 路径改走该模块；删除 `USERPROFILE ?? HOME` 与裸 `joinHomedir()`。
- 本地状态与轮询历史改为**按账号隔离**：`<dataRoot>/.zcode/zcode-claim-watcher/accounts/<accountId>/`。
- 账号 ID 取解出 `zcodejwttoken` 后 JWT payload 的 `sub`/`user_id`；解密失败时回退上次成功解析的账号，再失败落 `_unknown`。
- 首次运行执行一次性迁移：共享配置复制到新根、旧状态与历史归入 `_unknown`（不猜测归属），旧文件保留。
- `watcher_status` 输出增加 `account` 与 `accounts` 概览，`paths` 指向账号目录。
- **BREAKING**：数据文件位置从 `~/.zcode/*` 迁移到 `<dataRoot>/.zcode/*`，需随插件版本升级同步（建议 0.3.0）。

## Capabilities

### New Capabilities

- `data-root-resolution`: 统一的数据根与路径解析契约——`ZCODE_DATA_BASE_DIR` 优先、`homedir()` 回退、`~` 展开、各 `ZCODE_*_FILE` 覆盖优先级，以及 `.zcode/cli/**`（插件安装缓存）仍以 home 为准的例外。
- `account-scoped-state`: 账号识别与按账号隔离的持久化契约——账号 ID 来源、状态/历史目录布局、单次执行内一致性、迁移规则、未知账号兜底。

### Modified Capabilities

（无：本仓库此前未建立 spec，均为新能力。）

## Impact

- 代码：`daemon/lib/state.mjs`、`daemon/mcp.mjs`、`daemon/serve.mjs`、`daemon/cli.mjs`、`skills/zcode-plan-claim/scripts/claim.mjs`、`plugins/zcode-claim-watcher/bin/resolve-plugin-root.mjs`；新增 `daemon/lib/paths.mjs` 与 `skills/zcode-plan-claim/scripts/paths.mjs`（内容等价）。
- 数据：`~/.zcode/zcode-plan-claim-state.json`、`~/.zcode/zcode-claim-watcher*.{json,jsonl,log}` 的位置与归属发生变化；触发一次性迁移。
- 文档：`README.md`、`skills/zcode-plan-claim/SKILL.md`、`skills/zcode-plan-claim/references/CLAIM-LOGIC.md` 中的路径说明。
- 测试：新增路径解析契约测试（两份实现输出必须一致）与账号隔离/迁移测试；现有 `daemon/test`、`plugins/zcode-claim-watcher/test` 的环境变量夹具已设置 `ZCODE_DATA_BASE_DIR`，需复核断言。
- 发布：需 `npm run sync` 同步插件副本并升级版本号，否则已安装插件仍运行旧路径逻辑。
