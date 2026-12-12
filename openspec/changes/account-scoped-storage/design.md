# Design

## Context

- 客户端 `getDataBaseDir()` 的语义（从桌面端 app.asar 与 CLI bundle 双向确认）：`ZCODE_DATA_BASE_DIR?.trim() || homedir()`，随后拼 `.zcode`。该变量在本机仅由 ZCode 进程注入（注册表 HKCU/HKLM 均无），因此**在外部终端里运行二进制时它不存在**。
- CLI 的插件安装根来自 `~/.zcode/cli/config.json` 的 `storage.dir`（缺省 `~/.zcode`），与数据根无关；本机实测 `D:\ProgramData\ZCode\.zcode\cli` 不存在，插件只存在于 home 下。
- 当前 daemon 的两处路径已按数据根解析（`lib/credentials.mjs`、`lib/notify.mjs`），其余五处仍绑定 home，技能脚本完全不认数据根。
- 技能脚本受"单文件、零第三方依赖、可被独立拷贝执行"约束，不能 import daemon 模块。
- 现有测试夹具（`daemon/test/*`、`plugins/zcode-claim-watcher/test/*`）已通过 `ZCODE_DATA_BASE_DIR`、`ZCODE_CLAIM_STATE_FILE` 等变量隔离，可复用。

## Goals / Non-Goals

**Goals:**

- 一处定义、两端等价：daemon 与技能脚本对同一环境输入给出逐字相同的路径。
- 账号维度只在"属于账号"的数据上体现，机器级文件保持单份。
- 迁移可重复执行且不破坏旧版本运行（旧文件不删）。
- 现有测试不因路径变更而需要重写夹具，只复核断言。

**Non-Goals:**

- 不改变请求协议、不改动领取/验证码流程。
- 不做跨机器同步，也不引入数据库。
- 不迁移大文件（日志不搬迁，仅新建）。
- 不重构 `claim.mjs` 的整体结构，只替换路径来源与账号解析。

## Decisions

### 决定 1：路径解析抽成纯函数模块，两端各存一份逐字副本

`daemon/lib/paths.mjs` 与 `skills/zcode-plan-claim/scripts/paths.mjs` 内容完全相同，导出 `resolvePath`、`dataBaseDir`、`zcodeRoot`、`credentialsFile`、`telemetryFile`、`machineConfig`、`pidFile`、`machineLog`、`accountDir`、`stateFile`、`historyFile`、`accountIdFile`。

- 为什么不用共享包：技能脚本必须能被单独拷走执行（`npx`、插件缓存、用户技能目录），引入相对 import 会在拷贝后失效。
- 为什么不用符号链接或构建期拼接：Windows 上 symlink 需要权限，构建步骤会让"源码直跑"与"插件安装"行为分叉。
- 防漂移：契约测试同时 import 两份模块，用同一 env 矩阵对比输出。这是唯一能廉价保证两端不跑偏的手段。

### 决定 2：账号标识用 JWT `sub`，不用路径哈希

- 客户端钥匙串的 account 是 `sha256(凭证文件绝对路径)`，那只是"密钥寻址"标识；同一账号在不同数据根下会有不同哈希，无法用来判断"是不是同一个人"。
- `sub`/`user_id` 是服务端下发、billing 接口实际认证的主体，跨路径、跨设备稳定。
- 备选：直接用 `oauth:zai_cn:user_info` 的 `user_id`。否决——该条目在只登录 bigmodel 的账号下不存在（本机旧 profile 即缺此键），会让识别退化为猜测。

### 决定 3：目录用账号数字 ID，附 `meta.json` 存显示名

`accounts/9871790478269717/` 而非哈希目录。

- 收益：`watcher_status`、日志、人工排查时可直接对上账号。
- 损失：账号 ID 明文落盘。评估为可接受——它不是凭证，且客户端同类文件（`onboarding-record.json`）本就明文记录 `userId`。
- `meta.json` 存 `displayName` 只是便利信息，不参与任何判定。

### 决定 4：状态与历史按账号，配置/日志/pid 不按账号

| 文件 | 归属 | 依据 |
|---|---|---|
| config | 机器级 | 操作者偏好，切号不该重置 |
| log | 机器级 + 行内 `account=` | 单写者（daemon），单文件便于看账号切换序列 |
| pid | 机器级 | 端口即单实例锁，按账号分会抢 47823 |
| state / history | 账号级 | 含 planId 级去重语义，混用会误判已领取 |

备选：全部机器级 + 在文件内加 `accountId` 字段。否决——`saveState` 是全量读改写，两账号并发会互相覆盖；分目录天然免锁。历史文件则因为追加 + 轮换（整文件重写），并发风险更高。

### 决定 5：每个轮次解析一次账号，显式下传

`runRound` / `cmdStatus` 在入口解析出 `{ accountId, jwt }`，把 `accountId` 作为参数传给 `loadState` / `saveState` / `appendRound`，不再让底层自行调用 `statePath()`。

- 原因：客户端切号会瞬时让 `credentials.json` 无可用条目（本机日志 `凭证条目为空` 即此现象）。若读取时解析一次、写回时再解析一次，就会出现"读 A 写 B"。
- daemon 是长驻进程，因此缓存粒度是**轮次**而非进程：下一轮重新解析，用户切号后自动转向新账号目录。
- 备选：在模块内做进程级缓存（lazy singleton）。否决——切号后 daemon 会一直写旧账号目录，直到重启。

### 决定 6：未知归属的旧数据进 `_unknown`，不猜账号

旧 `zcode-plan-claim-state.json` 无法证明属于哪个账号（它是在路径口径混乱期产生的）。若迁给当前账号，一旦它实际属于另一账号，`alreadyHandled` 会让当前账号的同类 planId 被误判为已领取 → 漏提醒。宁可丢失历史归属，也不产生错误抑制。

- 代价：`claimed_expired` 情况可能退化为 `none`。已在 spec 场景中显式接受。
- 旧空状态（`plans` 为空）直接丢弃，不留 `_unknown` 噪音。

### 决定 7：插件安装根保持 home，追加数据根兜底

官方 CLI 从 `~/.zcode/cli` 读插件，若改成数据根会让现有安装全部"消失"。设计为：home 候选存在即用；不存在时再尝试数据根下同名路径。这是唯一保留 home 优先的位置，且与"数据文件统一到数据根"不冲突——它属于安装物而非数据。

### 决定 8：`ZCODE_*_FILE` 覆盖进入"单账号模式"

显式指定状态文件时，不再拼接 `accounts/<id>`。原因：现有测试（`mock-claim-test.mjs`、`http-protocol.test.mjs`）与人工调试都依赖"给我一个确切文件路径"，强行加层级会破坏这些用法，也让覆盖失去意义。

## Risks / Trade-offs

- **终端直跑仍可能读到旧 home 数据** → 严格按"空则回退 home"实现会复现本次故障的另一种形态。缓解：`watcher_status` 与 `claim.mjs status` 输出当前使用的数据根与账号，使偏差可见；不引入"记住上次根"的隐藏状态（避免根搬迁后指向不存在的路径）。
- **插件副本不会自动生效** → 存储布局变更后，已安装的 0.2.1 仍走旧逻辑，可能出现两套文件并存。缓解：本次改动随版本号 0.3.0 发布，并在 tasks 中显式包含 `npm run sync` + 重装；迁移逻辑保留旧文件不删，回滚只需降版本。
- **两份实现漂移** → 靠契约测试覆盖；若有人只改一侧，测试立即红。
- **`_unknown` 成为垃圾桶** → 仅在无法解密且无历史时产生；一旦成功解析过账号，后续都会走真实目录。
- **账号 ID 明文出现在日志与输出** → 与客户端自身行为一致，且可在需要时改为脱敏；当前选择可读性优先。
- **`accounts/` 无限增长** → 每次登录新账号产生一个目录。缓解：目录体积极小（状态 + 历史），且历史本身 7 天/1000 行轮换；暂不做自动清理。

## Migration Plan

1. 发布 0.3.0 并执行 `npm run sync`，确保插件副本与源码一致。
2. 用户升级插件后，首次 daemon 启动或首次 `claim.mjs` 执行时触发迁移：
   - 新共享配置不存在且旧配置存在 → 复制（不删旧）。
   - 旧状态非空 → `accounts/_unknown/zcode-plan-claim-state.json`；旧历史 → `accounts/_unknown/history.jsonl`。
   - 旧日志不搬迁；新日志在数据根下新建。
3. 迁移幂等：目标存在即跳过。
4. 回滚：降回 0.2.x 即可，旧文件仍在原位未被修改；新版产生的账号目录不影响旧版读取。

## Open Questions

- 是否要在终端场景引入"上次使用的数据根"作为第三级兜底（会引入一个持久化的根选择状态，根搬迁后可能指向失效路径）。当前设计选择不做，保持"env → home"的两级确定性；若后续确认终端直跑是常用路径，可单独提 change。
