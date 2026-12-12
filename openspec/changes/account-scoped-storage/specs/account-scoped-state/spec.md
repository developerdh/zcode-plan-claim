## Purpose

定义"哪份数据属于哪个 ZCode 账号"的判定与存放规则，使同一台电脑上切换登录账号后，领取记录、去重冷却与轮询历史互不串扰。

## ADDED Requirements

### Requirement: 账号标识取自已解密的凭证主体

系统 SHALL 从解出的 `zcodejwttoken` 的 JWT payload 中取 `sub`（缺失时取 `user_id`）作为账号标识；该标识 MUST 作为账号目录名使用。系统 MUST NOT 使用文件路径、设备标识或用户名代替它。

#### Scenario: 正常解析出账号

- **WHEN** 凭证解密成功且 payload 含 `sub` 为 `9871790478269717`
- **THEN** 本次执行使用的账号标识为 `9871790478269717`

#### Scenario: payload 无 sub 字段

- **WHEN** payload 不含 `sub` 但含 `user_id` 为 `991783559682680`
- **THEN** 账号标识为 `991783559682680`

### Requirement: 账号标识在一次检查轮次内只解析一次

系统 SHALL 在每次检查轮次开始时最多解析一次账号标识，并在该轮次后续所有读写中复用同一结果；MUST NOT 允许同一轮检查的读取与写入落在不同账号目录下。长期驻留的进程 MUST NOT 跨轮次复用已解析的账号，以免用户切换登录后继续写入旧账号目录。

#### Scenario: 轮询中途账号被切换

- **WHEN** 一轮检查开始时解析出账号 A，随后凭证文件被客户端改写为账号 B 的内容
- **THEN** 该轮次对状态文件与历史的读写都仍指向账号 A 的目录

#### Scenario: 下一轮使用新账号

- **WHEN** 账号从 A 切换为 B，daemon 开始下一轮检查
- **THEN** 该轮次使用账号 B 的目录，A 的目录不再被写入

### Requirement: 无法确定账号时的兜底顺序

解密失败或凭证暂缺时，系统 SHALL 依次回退：上次成功解析并记录的账号标识；仍不可得时使用固定占位标识 `_unknown`。使用占位标识时，面向用户的输出 MUST 给出明确告警。

#### Scenario: 客户端正在切换账号

- **WHEN** 读取 `credentials.json` 时其中不含可用的 JWT 条目，且此前记录过账号 `9871790478269717`
- **THEN** 本次执行沿用 `9871790478269717`，不写入 `_unknown`

#### Scenario: 首次运行即无法解密

- **WHEN** 解密失败且没有历史账号记录
- **THEN** 使用 `_unknown` 目录，并在输出中包含账号无法确定的告警

### Requirement: 状态与历史按账号隔离存放

分账号持久化的文件 SHALL 位于 `accounts/<accountId>/` 下，包括领取状态 `zcode-plan-claim-state.json` 与轮询历史 `history.jsonl`。不同账号的这两类文件 MUST NOT 被写入同一路径。

#### Scenario: 两个账号先后使用

- **WHEN** 账号 A 与账号 B 先后被使用
- **THEN** 分别生成 `accounts/A/zcode-plan-claim-state.json` 与 `accounts/B/zcode-plan-claim-state.json`，A 的已领取记录不影响 B 的判定

#### Scenario: 账号级去重互不影响

- **WHEN** 账号 A 已领取某 planId，同一 planId 出现在账号 B 的活动卡片中
- **THEN** 账号 B 仍被判为可领取并触发通知

### Requirement: 共享文件不按账号拆分

与账号无关的文件 SHALL 保持单份，包括监控配置、运行日志与进程记录；同一台机器 MUST 只存在一个 daemon 实例对外服务，端口即单实例锁。

#### Scenario: 切换账号后重启 daemon

- **WHEN** 账号从 A 切换为 B 并重新拉起 daemon
- **THEN** 使用的仍是同一份 `zcode-claim-watcher.json` 与同一 pid 记录路径，配置无需重建

### Requirement: 账号目录附带可读元数据

每个账号目录 SHALL 在首次创建时写入 `meta.json`，至少包含账号标识、发现时间与最近使用时间；可选记录显示名与登录来源，用于人工核对。

#### Scenario: 首次为某账号写入状态

- **WHEN** 账号 `9871790478269717` 首次产生状态写入
- **THEN** 该目录下出现 `meta.json`，含 `accountId`、`firstSeenAt`、`lastSeenAt`

### Requirement: 旧版本数据的一次性迁移

系统 SHALL 在新位置首次运行且旧位置存在数据时执行迁移，且 MUST NOT 删除旧文件。旧配置 SHALL 复制到新的共享配置位置；旧状态与旧历史因无法证明归属某账号，MUST 迁移到 `_unknown` 账号目录，不得归入当前账号。

#### Scenario: 旧状态归属未知

- **WHEN** 主目录存在非空的旧 `zcode-plan-claim-state.json`，且新数据根下尚无账号目录
- **THEN** 其内容迁入 `accounts/_unknown/zcode-plan-claim-state.json`，当前账号目录里的已领取记录不被填充

#### Scenario: 已迁移过则跳过

- **WHEN** 新位置的目标文件已存在
- **THEN** 迁移不再执行，旧文件内容被忽略但保留

#### Scenario: 旧文件为空则丢弃

- **WHEN** 旧状态文件存在但其 `plans` 为空对象
- **THEN** 不产生任何迁移产物

### Requirement: 诊断输出暴露账号与路径归属

面向用户的状态查询 SHALL 报告当前账号标识、账号目录位置，以及可枚举的账号列表，使"查错账号"可被直接观察。

#### Scenario: 查询监控状态

- **WHEN** 用户查询监控状态
- **THEN** 结果包含当前账号标识、该账号的状态与历史路径，以及已知账号列表
