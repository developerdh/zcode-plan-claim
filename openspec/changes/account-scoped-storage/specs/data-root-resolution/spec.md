## Purpose

定义本工具所有本机数据文件位置的唯一解析规则，使 daemon 与技能脚本在任意启动环境下（ZCode 内、终端、定时任务）都指向同一组文件，且与 ZCode 客户端自身的数据根口径一致。

## ADDED Requirements

### Requirement: 数据根以 ZCODE_DATA_BASE_DIR 为准

系统 SHALL 把 `ZCODE_DATA_BASE_DIR` 解释为 `.zcode` 目录的父目录；该变量存在且去除首尾空白后非空时，数据根 MUST 为它，否则 MUST 回退用户主目录。数据根本身 MUST NOT 再被拼接 `.zcode` 以外的推断路径。

#### Scenario: 设置了 ZCODE_DATA_BASE_DIR

- **WHEN** 环境变量 `ZCODE_DATA_BASE_DIR` 为 `D:\ProgramData\ZCode`
- **THEN** 数据根为 `D:\ProgramData\ZCode`，ZCode 数据目录为 `D:\ProgramData\ZCode\.zcode`

#### Scenario: 变量为空或未设置

- **WHEN** `ZCODE_DATA_BASE_DIR` 未设置、或只包含空白字符
- **THEN** 数据根为用户主目录（`os.homedir()`），ZCode 数据目录为 `<home>/.zcode`

### Requirement: 路径值支持波浪号展开

路径类配置值 SHALL 按以下规则归一：值等于 `~` 时替换为用户主目录；值以 `~/` 开头时替换为主目录后拼接余下部分；其余值按绝对路径解析。系统 MUST NOT 把未展开的 `~` 原样当作字面目录名。

#### Scenario: 波浪号写法

- **WHEN** `ZCODE_DATA_BASE_DIR` 的值为 `~/.zcode-alt`
- **THEN** 解析结果指向主目录下的 `.zcode-alt`，而不是当前工作目录下名为 `~` 的目录

#### Scenario: 相对路径

- **WHEN** `ZCODE_DATA_BASE_DIR` 的值为相对路径 `data/zcode`
- **THEN** 解析结果为其相对当前工作目录的绝对路径

### Requirement: 显式文件覆盖优先于推导路径

当存在对应的 `ZCODE_CREDENTIALS_FILE`、`ZCODE_TELEMETRY_FILE`、`ZCODE_CLAIM_STATE_FILE` 或 `ZCODE_CLAIM_WATCHER_CONFIG` 时，系统 SHALL 直接使用该值作为文件位置，并且 MUST NOT 在其基础上再拼接数据根或账号目录。

#### Scenario: 覆盖凭证文件

- **WHEN** 设置了 `ZCODE_CREDENTIALS_FILE=E:\fixtures\credentials.json`
- **THEN** 读取凭证时使用 `E:\fixtures\credentials.json`，数据根取值不影响结果

#### Scenario: 显式覆盖状态文件时不做账号分目录

- **WHEN** 设置了 `ZCODE_CLAIM_STATE_FILE`
- **THEN** 状态文件读写仅使用该路径，不追加 `accounts/<accountId>` 层级

### Requirement: 共享文件与账号文件的位置

系统 SHALL 把与登录账号无关的文件放在 ZCode 数据目录下，把账号相关的文件放在账号目录下，具体为：

- 共享配置：`<zcodeRoot>/zcode-claim-watcher.json`
- 进程记录：`<zcodeRoot>/zcode-claim-daemon.json`
- 运行日志：`<zcodeRoot>/zcode-claim-watcher.log`
- 客户端凭证与设备标识：`<zcodeRoot>/v2/credentials.json`、`<zcodeRoot>/v2/telemetry-state.json`
- 账号状态与历史：`<zcodeRoot>/zcode-claim-watcher/accounts/<accountId>/`

#### Scenario: 未设置任何覆盖变量

- **WHEN** 数据根为 `D:\ProgramData\ZCode` 且未设置任何 `ZCODE_*_FILE` 覆盖
- **THEN** 共享配置位于 `D:\ProgramData\ZCode\.zcode\zcode-claim-watcher.json`，账号 `9871790478269717` 的状态位于 `D:\ProgramData\ZCode\.zcode\zcode-claim-watcher\accounts\9871790478269717\zcode-plan-claim-state.json`

### Requirement: 插件安装目录不随数据根迁移

ZCode CLI 的插件安装缓存 SHALL 继续以用户主目录（或 CLI 配置的存储目录）为基准解析，MUST NOT 因 `ZCODE_DATA_BASE_DIR` 改变而改变；仅当该基准下不存在候选安装时，系统 MAY 回退到数据根下的同名位置。

#### Scenario: 数据根与主目录不同

- **WHEN** 数据根为 `D:\ProgramData\ZCode`、主目录为 `C:\Users\IDEA`，插件安装缓存在 `C:\Users\IDEA\.zcode\cli\plugins\cache\...`
- **THEN** 全局启动器仍解析到该缓存目录，而不是 `D:\ProgramData\ZCode\.zcode\cli\plugins\cache\...`

### Requirement: 两份实现保持行为一致

daemon 模块与技能脚本各自携带的路径解析实现 SHALL 在相同环境输入下产出完全相同的结果；系统 MUST 提供自动化检查，使任一实现单独修改后被检出。

#### Scenario: 契约测试发现漂移

- **WHEN** 两份实现对同一组环境输入（无变量、带尾斜杠、波浪号、相对路径、各覆盖变量）返回不同路径
- **THEN** 测试失败并指出差异项
