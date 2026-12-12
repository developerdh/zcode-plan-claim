# Tasks

## 1. 路径解析模块（两端等价实现）

- [x] 1.1 新增 `daemon/lib/paths.mjs`，导出 `resolvePath`、`dataBaseDir`、`zcodeRoot`、`credentialsFile`、`telemetryFile`、`machineConfig`、`pidFile`、`machineLog`、`accountDir`、`stateFile`、`historyFile`、`currentAccountFile`；验证：`node -e "import('./daemon/lib/paths.mjs').then(m=>console.log(Object.keys(m)))"` 列出全部导出
- [x] 1.2 把同一份内容复制为 `skills/zcode-plan-claim/scripts/paths.mjs`（保持逐字相同，不引入相对 import）；验证：`diff` 两文件无输出
- [x] 1.3 新增契约测试 `daemon/test/paths.test.mjs`：对同一 env 矩阵（未设置、带尾斜杠、`~`、相对路径、各 `ZCODE_*_FILE` 覆盖、空字符串）分别 import 两份模块并断言输出逐项相等；验证：`node --test daemon/test/paths.test.mjs` 通过
- [x] 1.4 在契约测试中覆盖 spec 场景：数据根默认值、`~` 展开、相对路径解析、显式覆盖不追加账号层级；验证：测试文件内按需求名命名用例并全部通过

## 2. daemon 接入数据根与账号

- [x] 2.1 `daemon/lib/state.mjs` 改用 `paths.mjs`：`statePath()` 接受 `accountId` 参数，删除裸 `homedir()` 拼接；验证：`plugins/zcode-claim-watcher/test/state.test.mjs` 与 `daemon/test` 相关用例通过
- [x] 2.2 `daemon/mcp.mjs` 的 `CONFIG_FILE`、`LOG_FILE`、`HISTORY_FILE`、`PID_FILE` 与 telemetry 路径改走 `paths.mjs`，删除 `joinHomedir()` 与 `USERPROFILE ?? HOME` 逻辑；验证：`grep -rn "USERPROFILE\|joinHomedir" daemon/` 无命中
- [x] 2.3 `daemon/mcp.mjs` 的 `runRound` 入口解析一次账号并下传：`loadState(accountId)`、`appendRound(historyFile(accountId), ...)`、日志行追加 `account=<id>`；验证：`daemon/test/http-protocol.test.mjs` 通过，且 `watcher_status` 返回值含 `account.id`
- [x] 2.4 `watcher_status` 输出新增 `account`（id/displayName）、`accounts`（已知账号列表）与指向账号目录的 `paths`；验证：对运行中的 daemon 调 `watcher_status`，返回体包含上述字段且 `paths.state` 位于 `accounts/<id>/`
- [x] 2.5 更新 `README.md` 的数据文件说明与 `daemon/lib/config.mjs` 注释，写明数据根口径与账号隔离布局；验证：`grep -n "ZCODE_DATA_BASE_DIR" README.md` 有命中且描述与实现一致

## 3. 技能脚本接入数据根与账号

- [x] 3.1 `skills/zcode-plan-claim/scripts/claim.mjs` 的 `credPath()`、`telemetryPath()`、`statePath()` 改走 `paths.mjs`；验证：`grep -n "homedir()" skills/zcode-plan-claim/scripts/claim.mjs` 仅剩 legacy key 派生处
- [x] 3.2 `loadJwt()` 返回 `{ jwt, accountId }`（从 payload 取 `sub`，缺失取 `user_id`），`cmdStatus`/`cmdClaim`/`cmdPending` 复用同一次解析结果，不再各自推算路径；验证：`node skills/zcode-plan-claim/tests/mock-claim-test.mjs` 全部通过
- [x] 3.3 在 `mock-claim-test.mjs` 增加用例：不同 `sub` 的两个凭证夹具分别写入不同账号目录，互不读取对方已领取记录；验证：新增用例通过且断言两个 state 文件路径不同
- [x] 3.4 无法解密时按"上次成功账号 → `_unknown`"回退，并在输出中给出告警；验证：新增用例构造不可解密凭证，断言落到 `_unknown` 且 stderr 含告警
- [x] 3.5 更新 `skills/zcode-plan-claim/SKILL.md` 与 `references/CLAIM-LOGIC.md` 的路径说明（凭证位置、状态文件位置、环境变量表），写明数据根与账号分目录；验证：文档中的路径示例与 `paths.mjs` 产出逐一对得上

## 4. 账号元数据与一次性迁移

- [x] 4.1 账号目录首次创建时写入 `meta.json`（`accountId`、`firstSeenAt`、`lastSeenAt`，可选 `displayName`），后续使用只更新 `lastSeenAt`；验证：新用例断言首次写入产生 `meta.json` 且二次写入不重置 `firstSeenAt`
- [x] 4.2 实现迁移函数（daemon 与技能脚本共享同一套规则，各自落地）：旧共享配置复制到新根；旧非空状态与历史迁入 `accounts/_unknown/`；旧空状态丢弃；目标存在即跳过；旧文件不删除；验证：新用例覆盖"非空迁移""已迁移跳过""空丢弃"三种情况
- [x] 4.3 迁移只在首次运行触发一次，且在 daemon 与技能脚本两侧都不因并发启动产生重复写入；验证：连续执行两次迁移，第二次数值不变且无新增文件

## 5. 插件安装根兜底

- [x] 5.1 `plugins/zcode-claim-watcher/bin/resolve-plugin-root.mjs` 保持 home 优先，追加数据根同名路径作为兜底；验证：`plugins/zcode-claim-watcher/test/launcher.test.mjs` 通过，并新增"home 无候选、数据根有候选"用例
- [x] 5.2 复核 `resolve-plugin-root.mjs` 的注释与 `commands/install-zcwatch-cli.md` 的路径说明，明确该位置不随数据根迁移；验证：文档描述与实现一致

## 6. 集成验证与发布

- [x] 6.1 运行全量测试 `npm test` 与 `npm run test:plugin`，确认无失败；验证：两条命令均退出码 0
- [x] 6.2 在本机真实环境执行 `node skills/zcode-plan-claim/scripts/claim.mjs status`，确认其读取的是数据根下的凭证（账号 `9871790478269717`）而非 home 旧 profile；验证：输出不含旧账号计划数据，账号目录生成在 `D:\ProgramData\ZCode\.zcode\zcode-claim-watcher\accounts\`
- [x] 6.3 版本号升到 0.3.0（根 `package.json`、插件 `package.json`、`.zcode-plugin/plugin.json`），执行 `npm run sync`，运行 `npm run test:plugin` 与 `scripts/check-release.mjs` 确认一致性；验证：`node scripts/check-release.mjs` 通过
- [x] 6.4 更新 `README.md` 的版本/迁移说明，标注存储布局为 **BREAKING** 变更与回滚方式（降版本即可，旧文件未删）；验证：README 含迁移与回滚段落

## Workflow follow-up

- 归档需在实现完成且集成验证通过后执行 `openspec archive account-scoped-storage`。
- 是否引入"上次使用的数据根"作为终端场景兜底，留待单独 change 评估，不在本次范围。
