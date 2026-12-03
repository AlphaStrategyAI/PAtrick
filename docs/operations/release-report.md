# 发布候选包与验签记录

目标是从一个签名入口安装到一台已登记的 Mac。入口自动选择 `arm64` 或 `x64`，随包提供固定 Node、匹配架构和 ABI 的 SQLite 原生模块、Web 及 Autoloop，并配置 `launchd`、本机同源 HTTPS、本人通行密钥和本机签名 RecoverySet。首版完全取消 Lima 和其他虚拟机路径，安装、启动、按需执行和回退均走 macOS 原生路径。[首项真实验收](维护手册.md#首项真实验收) · [历史来宾回执](evidence/executor-admission-guest.json)

`source-candidate` 的 `installable` 仍为 `false`。T23 已签出 `1c405a61` 的双架构运行时和统一安装包。登记 Mac 已完成 `d7f1043` 实例的签名停机读回，并准备和落盘 `1c405a61` 的后继代次。代次切换、统一入口系统域安装、零 CLI 首登、原生 Codex 和重启续用仍待验收。[候选签名回执](evidence/t23-signed-darwin-1c405a61.json) · [实机停机回执](evidence/t23-installed-stop-d35a50c2.json) · [升级准备回执](evidence/t23-installed-upgrade-preparation-1c405a61.json)

## 2026-12-03 升级候选签名

`1c405a61` 的 Apple Silicon 和 Intel 作业通过安装准入。核对八份托管工件的 GitHub 摘要、两架构签名前清单及各四项执行记录后，用登记的发布密钥签出运行时和统一归档。独立读回确认统一入口选择 `arm64`，拒绝篡改签名及互换架构载荷，隔离 HTTPS 健康页和工作台返回 `200`。[签名回执](evidence/t23-signed-darwin-1c405a61.json) · [双架构构建](https://github.com/AlphaStrategyAI/PAtrick/actions/runs/47063202044)

## 2026-12-03 停机等待修复候选

`d35a50c2` 的 Apple Silicon 和 Intel 作业均通过。独立复核两套各 489 个载荷文件、各四项签前执行回执及三份签名资产的摘要。统一入口在系统默认 PATH 下暂存 `arm64` 载荷，拒绝篡改签名和互换架构载荷。在已验签的运行时中核对了轮询等待作业卸载的实现。[签名回执](evidence/t23-signed-darwin-d35a50c2.json) · [双架构构建](https://github.com/AlphaStrategyAI/PAtrick/actions/runs/47034678756)

同一 `arm64` 包通过本机隔离 HTTPS 验证。健康页和工作台返回 `200`，匿名会话返回 `401`，错误 Host 返回 `421`，未受信证书被拒。该维护入口完成了登记实例的签名停机，升级切换和重启准入仍待实测。[隔离读回](evidence/t23-signed-darwin-d35a50c2.json) · [实机停机回执](evidence/t23-installed-stop-d35a50c2.json)

使用两个发布签名 `arm64` 包完成从 `b920d0dd` 至 `d35a50c2` 的隔离升级，核对切换后新增写入保全及重复读回。恢复与 Vault 隔离套件通过 24 项，其中包内恢复入口验证了本机撤回重放、Hub 索引及签名恢复代次读回。[隔离生命周期回执](evidence/t23-signed-darwin-d35a50c2.json)

完整准入首次运行 719 项通过、77 项跳过、1 项失败。`PATRICK_GENERATION_TEST_RELEASES` 的后继候选遗漏 `researchCanary` 测试配置，导致断言期待 Hub 回放状态。保留同一对签名包，将后继候选的 `researchCanary` 设为 `true` 后，定向复跑通过全部五项，覆盖正常灰度、三种异常切面和签名代次选择。[完整运行与定向复跑](evidence/t23-signed-darwin-d35a50c2.json)

以修正后的配置和 Node `26.13.0` 复跑完整准入，721 项通过、77 项按条件跳过，退出码为 0。结构化报告确认五项签名升级场景全部通过，报告摘要与两份签名包摘要一同登记。[完整准入复跑](evidence/t23-signed-darwin-d35a50c2.json)

## 2026-12-03 原生入口类型候选签名

`9acbd580` 的 Apple Silicon 和 Intel 托管作业均通过。两架构各复核 489 个载荷文件及四项签前执行回执，各自清单摘要与构建日志一致。以登记的发布密钥签出两份运行时和统一安装归档，三份资产联合验签通过。[签名回执](evidence/t23-signed-darwin-9acbd580.json) · [双架构构建](https://github.com/AlphaStrategyAI/PAtrick/actions/runs/47021213848)

在 `PATH=/usr/bin:/bin` 下从本机归档复验并暂存 `arm64` 载荷。入口拒绝篡改签名和放入 `arm64` 槽位的 `x64` 载荷。用同一签名包完成隔离 HTTPS 读回，健康页和工作台返回 `200`，匿名会话返回 `401`，错误 Host 返回 `421`，未受信证书被拒。系统域安装、本人首登、原生执行和重启续用仍待验收。[暂存和 HTTPS 回执](evidence/t23-signed-darwin-9acbd580.json)

同一提交修正 Darwin 卸载的停机围栏：卸载控制器原先没有把已确认的签名代次摘要交给共享写者围栏，前次开机的 Service 活跃会话因此不会被核对和归档。定向回归验证卸载在两把写者锁内按当前代次归档旧会话后再移除作业。

登记 Mac 使用签名入口将 `arm64` 候选暂存到受保护的维护目录，再核对包目录中登记的候选摘要。原生控制器从旧实例目录读回 APFS 卷 UUID，与 `diskutil` 报告一致。维护 CLI 对原签名 `first-generation` 返回 `UPGRADE_PREVIEW`，新旧 schema 均为 1，原指针前后的字节摘要一致。另用完整的 Node `26.13.0` 发行包运行准入测试，687 项通过，109 项按条件跳过。[宿主预检及准入结果](evidence/t23-signed-darwin-9acbd580.json)

用 `b920d0dd` 与 `9acbd580` 的签名 `arm64` 包复验隔离升级，代次切换、回执重读和切换后新增写入保全用例通过。使用同一后继候选运行隔离恢复和安装版 Service 的 Vault 回归，24 项全部通过。测试使用临时代次和合成资料，系统实例的实际停机与代次切换待验收。[签名包隔离回归](evidence/t23-signed-darwin-9acbd580.json)

`b3d8715d` 的 Apple Silicon 和 Intel 托管作业均通过。两架构各复核 489 个载荷文件及四项签前执行回执，各自清单摘要与构建日志一致。以登记的发布密钥签出两份运行时和统一安装归档，三份资产联合验签通过。[签名回执](evidence/t23-signed-darwin-b3d8715d.json) · [双架构构建](https://github.com/AlphaStrategyAI/PAtrick/actions/runs/46952973200)

在 `PATH=/usr/bin:/bin` 下从本机归档复验并暂存 `arm64` 载荷。入口拒绝篡改签名和放入 `arm64` 槽位的 `x64` 载荷。用同一签名包完成隔离 HTTPS 读回，健康页和工作台返回 `200`，匿名会话返回 `401`，错误 Host 返回 `421`，未受信证书被拒。系统域安装、本人首登、原生执行和重启续用仍待验收。[暂存和 HTTPS 回执](evidence/t23-signed-darwin-b3d8715d.json)

## 2026-12-03 首装 HTTPS 作业候选签名

`7bdedf60` 的 Apple Silicon 和 Intel 托管作业均通过。两架构各复核 489 个载荷文件及四项签前执行回执，各自清单摘要与构建日志一致。以登记的发布密钥签出两份运行时和统一安装归档，三份资产联合验签通过。[签名回执](evidence/t23-signed-darwin-7bdedf60.json) · [双架构构建](https://github.com/AlphaStrategyAI/PAtrick/actions/runs/46936618160)

在 `PATH=/usr/bin:/bin` 下从本机归档复验并暂存 `arm64` 载荷。用同一签名包完成隔离 HTTPS 读回，健康页和工作台返回 `200`，匿名会话返回 `401`，错误 Host 返回 `421`，未受信证书被拒。该回执对应 `7bdedf60`，安装态验收仍需绑定实际部署的签名包。[暂存和 HTTPS 回执](evidence/t23-signed-darwin-7bdedf60.json)

## 2026-12-03 宿主执行维护候选签名

`b920d0dd` 的 Apple Silicon 与 Intel 构建及安装器准入均通过。核对下载的八份工件、两套各 489 个载荷文件、原生控制器和各自构建日志中的待签清单摘要。以登记的发布密钥签出两份运行时及统一安装归档，联合复验签名与三份资产摘要。[签名回执](evidence/t23-signed-darwin-b920d0dd.json) · [双架构构建](https://github.com/AlphaStrategyAI/PAtrick/actions/runs/46919521109)

从 GitHub 验收草稿认证下载三份资产并复验签名和摘要。登记 Mac 用系统自带路径暂存下载归档中的 `arm64` 包，复验签名、架构、随包运行时和隔离 HTTPS。两次本机 `arm64` 构建的清单一致，四项签前运行检查通过。用官方 Node `26.13.0` 运行准入套件，669 项通过，109 项按条件跳过。隔离恢复及 Vault 回归通过 25 项，覆盖包内恢复入口的代次选择。已安装实例的实际恢复激活和 Vault 往返仍待验收。[候选读回](evidence/t23-signed-darwin-b920d0dd.json) · [验收草稿](https://github.com/AlphaStrategyAI/PAtrick/releases/tag/untagged-56e0fb6a84817561ef49)

## 2026-12-03 验收草稿下载

从 `AlphaStrategyAI/PAtrick` 的 GitHub 验收草稿 `darwin-acceptance-dc264205` 认证下载两份签名运行时与统一安装归档。草稿指向提交 `dc264205`。使用下载前独立留存的签名和摘要登记联合复验三个资产，结果与本机签名目录一致。[下载回执](evidence/t23-distributed-darwin-dc264205.json)

登记 Mac 从下载的归档解包，在 `PATH=/usr/bin:/bin` 下启动统一入口并暂存 `arm64` 载荷。读回随包 Node、SQLite ABI、Autoloop、宿主控制器和 Caddy。篡改签名和互换架构的载荷都被拒绝。隔离回环的健康页和 Web 工作台返回 `200`，匿名会话返回 `401`，错误 Host 返回 `421`，不受信证书连接被拒。该提交的 Intel 托管作业复验了精确签前运行时和安装器准入。系统域登记、激活、本人首登和正式发布仍待验收。[下载回执](evidence/t23-distributed-darwin-dc264205.json) · [Intel 准入作业](https://github.com/AlphaStrategyAI/PAtrick/actions/runs/46908243269/job/143556253355)

## 2026-12-02 宿主维护候选签名

提交 `dc264205` 包含旧宿主登记的维护 CLI 补装。`arm64` 与 `x64` 托管作业均通过。下载后以本地源码快照和两份构建日志交叉核对提交与待签清单，复核每套 489 个载荷文件、四项签前执行回执及锁定的 Node 和 Caddy 归档。用同一专用发布密钥签出两份运行时和统一安装归档，并从签名目录复读三份资产联合验签。[签名回执](evidence/t23-signed-darwin-dc264205.json) · [双架构构建](https://github.com/AlphaStrategyAI/PAtrick/actions/runs/46908243269)

统一入口从归档重新解包后，在 `PATH=/usr/bin:/bin` 环境选择 `arm64`，读回随包 Node `v26.13.0`、SQLite `3.53.2`、Caddy `v2.11.9`、首装 CLI 和 Autoloop 材料。入口拒绝篡改的签名和放入 `arm64` 槽位的 `x64` 载荷。同一签名包的隔离 HTTPS 回环实测中，健康页和工作台返回 `200`，匿名会话返回 `401`，错 Host 返回 `421`，未受信证书连接被拒。可信分发、宿主登记更新、系统域启动和本人首登待验收。[本机读回](evidence/t23-signed-darwin-dc264205.json)

## 2026-12-02 前序双架构候选

提交 `e2fd3be7` 的 `arm64` 与 `x64` 托管构建均通过。独立下载后各复核归档摘要、读回回执、清单摘要、原生控制器架构和随包 Node/SQLite 版本，再用本机专用发布密钥签出两份正式包。两份包按同一份独立登记的验收文件联合验签通过，错签名方与互换架构均被拒绝。该批签名包摘要为 `arm64` `96e94630…` 与 `x64` `00016ec9…`。[双架构正式签名回执](evidence/t23-signed-darwin-e2fd3be7.json) · [双架构构建](https://github.com/AlphaStrategyAI/PAtrick/actions/runs/46892629047)

同日用该专用发布密钥签出通用 `patrick-install`。入口内置同一公钥，绑定两份已签载荷、各自控制器、随包 Node/Caddy、清单和 SBOM。归档解包后复验入口签名，并拒绝改动签名与放入 `arm64` 槽位的 `x64` 载荷。`arm64` 运行时探针加载 Node `v26.13.0`、SQLite `3.53.2`、Caddy `v2.11.9`、首装 CLI 和 Autoloop 闭包。用同一包的 Caddy、Service、Web 和临时本机证书完成隔离 HTTPS 验证，健康页和工作台返回 `200`，匿名会话返回 `401`，错 Host 返回 `421`，不信任证书的客户端连接被拒。可信分发、系统登记和本人首登待验收。[通用入口读回](evidence/t23-signed-universal-installer-e2fd3be7.json)

同日在登记 Mac 上以管理员只读方式取得两份脱敏启动日志。Service 的失败阶段定位到 `validateSupervisedServiceAccount` 的安装根节点核验：登记的 `rootNode` 仍记录重启前的设备号，而当前卷设备号已变化，因此按节点身份比较拒绝启动。Hub 的失败发生在 `runSupervisedHubRole` 打开 `/dev/fd/3` 时返回 `EACCES`：登记的 `role-client.mjs` 仍是用旧版先重开描述符的实现。两项都落在旧安装包 `de58e40d` 的代码路径上，宿主登记需按新签名的后继包更新，而不是修改运行时判断。

## 2026-12-02 原生候选签前复核

提交 `3d21fcb9` 的 `arm64` 与 `x64` 托管构建均通过。独立下载后，各复核 489 个归档文件、四项签前执行回执、SQLite 模块和原生控制器架构，以及 Node 与 Caddy 的官方归档和固定摘要。两种架构的安装器准入各通过 11 项。两份待签清单与各自作业记录的摘要一致。[签前复核回执](evidence/t23-unsigned-darwin-3d21fcb9.json) · [双架构构建](https://github.com/AlphaStrategyAI/PAtrick/actions/runs/46835443668)

该批材料等待受保护的运行时签名端及独立批准的安装入口公钥和分离签名。历史正式签名 `2b11aad5` 已重新验签。登记 Mac 的系统作业仍指向旧 `d7f1043` 实例，Service 和 Hub 最近一次退出码均为 `1`。现有会话记录早于本次系统开机，仍须通过受信宿主完成停机对账、安装卷登记迁移和维护切点签名，之后才能切换代次。[安装卷核验](#重启后的安装卷核验)

## 生成候选

使用仓库的完整提交 SHA 和该提交中 `package.json` 的版本；打包读取已提交的 Git blob，工作目录中的未提交文件不会进入候选。

```sh
node scripts/pack-release.mjs . FULL_COMMIT VERSION arm64 SCHEMA_MIN SCHEMA_MAX /private/tmp/patrick-arm64.candidate.json
node scripts/pack-release.mjs . FULL_COMMIT VERSION x64 SCHEMA_MIN SCHEMA_MAX /private/tmp/patrick-x64.candidate.json
```

`FULL_COMMIT`、`VERSION` 和 schema 范围均须替换为本次目标的明确值。CI 当前使用源码版本 `0.0.0` 对应的 schema 声明 `1..1`，这不构成已安装数据库的迁移兼容性证明。可选的第八个位置参数是验收证据目录。输出是 canonical JSON envelope，包含 manifest、空签名数组和 base64 文件。写入使用独占临时文件及 rename；相同提交、架构、schema 和证据内容生成相同字节。

源码候选从根配置、依赖锁、apps、packages、deploy、scripts 选取输入。路径、Git blob、SHA-256、字节数和普通文件权限进入清单。Git symlink、危险或大小写歧义路径、`.node`、`node_modules` 和 `dist` 等输入拒绝打包。`patrick-lock-sbom-v1` 记录锁文件依赖。T23 的安装载荷另须列出两种架构各自随包的运行时、宿主控制器与 HTTPS 组件，并按签名清单核对实际文件。

历史候选把 `deploy/lima/executor.yaml` 作为源码材料归档，读回同一已发布操作时按原签名清单验签。新原生候选的源码与部署清单须排除来宾配方、镜像和启动器。首装预览只计算当前发行与本机数据所需空间。已有实例按登记身份保全遗留目录，针对当前原生布局重新预览和批准。T09 对实际执行账户另行验收宿主权限，并将回执绑定受测候选。[T23 安装与升级](../plans/PAtrick技术实现计划.md#t23-总安装器和升级)

### 历史来宾清单读回

验收兼容性时，使用新打包器上线前留存的已签名包及独立摘要。先在旧代次仍被选中时，从已登记的入口验证原生后继包。再分别检查旧包可凭原签名读回，以及新签名、首装和后继发布会拒绝使用旧清单。对响应丢失的旧安装，核对原操作 ID、签名日志和落盘文件，确认对账后只有一次发布。

2026-12-02，在 `arm64` Mac 的隔离目录用冻结的 v4 签名包和公钥固定值完成五项兼容回归。测试核对了原生首装容量、旧 v2 操作的读回与迟到回执、旧清单的新签名和发布拒绝，以及登记目录身份变化时停止升级。冻结包使用测试签名。登记 Mac 的正式切换、RecoverySet 读回及重启仍待实际验收。[首装回归](../../tests/admission/T23-emitted-candidate.test.ts) · [升级回归](../../tests/admission/T23-lifecycle-generation.test.ts)

## 验签与证据

`deploy/lib/release.mjs` 导出 `verifyRelease(path, { readRoot, policy, expected })`。`policy` 由可信宿主独立提供，包含固定的 Ed25519 身份/公钥和非空 `requiredEvidence` 任务列表。`expected` 精确指定版本、提交、OS、架构、当前 schema，并可指定最终 envelope 的 `packageSha256`。候选提供的公钥不会成为信任来源。

`readRoot` 必须由可信宿主独立登记为绝对、物理 staging 根，路径各级不能经过 symlink；候选必须位于根内。打包器把 `evidenceDirectory` 自身作为独立的物理读取根，检查该目录及其祖先；生产调用方须在调用前独立确定这个目录的可信来源和独占条件。宿主需在整个读包/遍历期间独占这些根及其祖先，阻止不可信进程并发修改；不能从候选内容或未经验证的 CLI 参数取得这一信任。读取会拒绝特殊文件，并在读取前后核对根、祖先与文件描述符身份。当前 Node 的路径 API 不提供原子的 openat 能力，无法单凭前后检查排除恶意进程在系统调用间替换后复原的 ABA 竞争；未能保证 staging 独占时，宿主必须保持受阻。未来原生安装入口仍需单独验收这条边界。

验证检查 canonical 编码、签名、清单与实际文件的一致性、长度/hash、schema 和目标版本。证据报告必须绑定相同 release/commit/OS/arch，每个场景有命令、版本、passed/exit 0 和对应文件摘要。缺少、待验收或摘要不符的证据拒绝准入。包大小上限 64 MiB，解码产物总量 40 MiB，单文件 16 MiB，最多 10,000 个文件。证据树单独限制为共 10,000 个条目（包括根、目录和文件），根深度为零，最多 64 层子目录；逐项枚举、在上限内排序，超限拒绝且不生成候选。

源码候选成功验签返回本进程登记的只读 `verified-candidate` 回执。`requireInstallableRelease` 同时拒绝伪造回执和源码候选。签名策略、native bootstrap 或验收缺失时，调用方必须显示具体受阻项。签名部署包的安装和生命周期读回见下文各候选记录。

源码候选首次增加签名后，envelope 摘要会改变。T25 验收与 T26 发布必须锁定最终已签名 envelope 的精确摘要，并发布同一字节；不能用未签名候选的摘要代替，也不能验收后重建。

### 生成 Darwin 签名候选

双架构原生作业各构建两次，对同一份归档读回的材料执行模块加载、服务及 CLI 排空、SQLite 迁移重开和 Worker 回执四项场景。作业上传 `unsigned-signing-input`，并在日志中记录对应的清单摘要。

在签名主机独立复验托管构建，下载同一运行的材料归档与签名输入。将解包目录和签名输入放到同一个受控工作目录中。复核任务、提交、架构、清单摘要和执行记录后，用该架构获准的提交和清单摘要调用签名入口。

```sh
node scripts/sign-runtime-candidate.mjs "$work" "$materials" "$signing_input" \
  "$approved_commit" "$approved_manifest" "$key_id" "$private_key_file"
```

私钥文件由专用签名账户持有，权限为 `0600` 或 `0400`。签名和资产发布各用专用权限，和模型执行、私有源读取、方案 PR 写入分开。命令重算清单后签名并独立验签，在工作目录的 `signed-arm64` 或 `signed-x64` 下留下签名包和 `pins.json`。安装端需单独登记获准的公钥。

### 复验已签名的 Darwin 资产

将 T25 接受的 `deployment-complete` 包的 `expected` 和 `policy` 分别保存到可信目录下的 `trusted-pins.json`。文件顶层含 `arm64` 和 `x64`，每个架构对应一组 `expected` 和 `policy`。两组预期绑定同一提交的源码身份、版本和 schema 范围。`expected` 包含最终签名 envelope 的 `packageSha256`，`policy` 包含可信 Ed25519 公钥、执行报告和必验记录的 SHA-256。

在同一验收文件的 `installer` 中登记独立核准的 `archiveSha256`、`manifestSha256`、`entrySha256` 和安装入口的 Ed25519 `publicKey`（PEM）。归档名为 `patrick-darwin-universal.tar.gz`，顶层 `bundle/` 包含入口、清单、分离签名及两个架构目录。使用签名与本机读回时留存的归档字节。

```sh
node scripts/verify-signed-darwin-assets.mjs "$trusted_pins" \
  "$arm64_envelope" "$x64_envelope" "$universal_archive"
```

发布前对待上传材料运行一次，发布后对重新下载的三份资产使用同一份验收文件复验。输入文件须位于物理路径下。复验核对归档摘要、外层签名、入口摘要及归档内两份 envelope 的精确字节，再输出提交、版本和各资产摘要。省略归档参数可复验历史的双架构运行时。T26 正式发布需要三份资产和完整试点证据。

### 登记单机实测回执

在登记的 Mac 上完成 T22 恢复、T23 安装和升级、T27 Vault 往返后，将脱敏回执保存为 `evidence/installed-host-acceptance.json`。以该证据目录为根填写相对引用，原始读回文件放在 `evidence/installed-host/` 下。每条 `readbacks` 记录包含 `path` 和该文件原始字节的 `sha256`。

| 字段 | 记录内容 |
| --- | --- |
| `format`、`observedAt` | `patrick-installed-host-acceptance-v1` 和观察时间的 ISO 8601 字符串 |
| `host`、`candidate` | `platform` 为 `darwin`，填写 `architecture`、`deviceId`、`installationId`、`serviceUid`，以及本机安装包的 `sourceCommit`、`packageSha256`、`manifestSha256` |
| `recovery` | `recoverySetSha256`、`withdrawalHeadSha256`、`previousGeneration`、`selectedGeneration`、`restartedServiceUid`、`externalWrites` 为 `0`、`feishuStatus` 为 `requires_reauthorization` |
| `recovery.readbacks` | `writerStop`、`withdrawalsAndDrafts`、`recoveryActivation`、`recoveryRestart` |
| `lifecycle` | `previousPackageSha256` 和整机重启前后的 `bootBeforeSha256`、`bootAfterSha256` |
| `lifecycle.readbacks` | `verificationRejections`、`firstAndRepeatedInstall`、`ownerSession`、`rebootAndServices`、`upgradeAndNewWrites`、`uninstallPreservation` |
| `vault` | `scopeSha256`、`generation`、`desktopUid`、`observedServiceUid` 和整机重启前后的 `bootBeforeSha256`、`bootAfterSha256` |
| `vault.readbacks` | `interruptedKitAndRetry`、`obsidianSaveAndProjection`、`editorExitAndBackgroundCollection`、`vaultServiceAfterReboot`、`permissionsAndVaultPreservation` |

审核员逐项核对原始读回、登记的安装身份和本机签名资产，再将回执原始字节的 SHA-256 写入独立维护的 `trusted-pins.json` 顶层字段 `installedHostAcceptanceSha256`。采集器将通过摘要核验的回执和读回复制到发布证据目录。发布程序用实际完成验签的包和清单摘要再次核对本机回执，再开始 GitHub 发布操作。[采集与复核命令](维护手册.md#发布复核)

### 登记原生执行回执

T09 实测后，将脱敏回执放在 `evidence/native-executor-acceptance.json`。`format` 填 `patrick-native-executor-acceptance-v1`，`observedAt` 填观察时间。`host` 和 `candidate` 沿用上节的身份字段。`host` 还要绑定 T27 同一桌面身份的 `desktopUid`，以及整机重启前后的 `bootBeforeSha256` 和 `bootAfterSha256`。同批发布的安装、恢复、Vault 和原生执行回执必须来自同一登记实例。

完整产品的发布回执在 `backends` 中分别登记 `codex`、`grok`、`dsh` 的实测，首个用户模型任务只配置并授权其中一个。完成实测的项填 `status: verified`，记录实际非管理员 `uid`、`gid`、后端 `version`、数据 `generation`、认证 `route`、`operation` 和 `dataDomain`。记录 `binarySha256`、`profileSha256`、`configSha256`、`policySha256`、`fileScopeSha256`、`destinationScopeSha256`，分别绑定二进制、专用配置目录、配置、宿主策略、文件范围和网络目的地。

每项 `readbacks` 附 `actualLaunch`、`terminalAndTool`、`fileBoundary`、`networkBoundary`、`processTreeStop`、`usage`。Codex 加 `restartAndContinue`，Grok 加 `sandboxPolicy`，DSH 加 `headlessProfile`。每条记录都使用不同的文件和内容摘要，以 `{ path, sha256 }` 指向 `evidence/native-executor/<backend>/` 内的文件。`actualLaunch` 使用 JSON，记录 `backend`、已登记账户 `registered` 和实际进程 `process`；两项都包含 `uid`、`gid` 和 `administrator: false`。执行 UID 必须区别于 Service 和桌面 UID。审核时核对获准快照、输出与网络可用，非授权访问被拒，取消后的整棵进程树已停。用量未提供时在实测记录中保留 `unknown`。

审核员核对原始读回和实际受测签名包后，将回执原始字节的 SHA-256 写入独立 `trusted-pins.json` 的 `nativeExecutorAcceptanceSha256`，并在两组架构记录中填写与 `expected`、`policy` 同级的 `manifestSha256`。采集和严格检查使用独立审核的清单摘要。发布前再次验签并按实际包与清单摘要复核。仅有历史来宾回执、安装版本或测试退出码时，原生准入保持待验。[采集命令](维护手册.md#发布复核)

### 从验收产物发布

在受保护的签名和验收流程中，用 `actions/upload-artifact@v4` 上传已审核的发布目录，并保留其 `artifact-id` 和所属运行 ID。目录根包含 `patrick-darwin-arm64.signed.json`、`patrick-darwin-x64.signed.json`、`patrick-darwin-universal.tar.gz` 和 `release-evidence/`。证据目录使用 `manifest.json`、`tasks/` 和清单引用的脱敏原始证据。此仓库公开，上传前须完成证据脱敏并核验可公开范围。

在 GitHub 的 `darwin-release` 环境中登记 `PATRICK_DARWIN_PROMOTION_ARTIFACT_ID` 和 `PATRICK_DARWIN_ACCEPTANCE_PINS`，分别保存审核后的产物 ID 和上节所述双架构验收 JSON。手动运行 `release-darwin.yml` 时填入该产物所属的 `promotion_run_id`。作业按登记的产物 ID 下载输入，用签名包的提交 SHA 核对完整证据，再按包版本建立 `v<version>` Release 草稿。留空时运行候选构建。

GitHub 要求默认分支包含该工作流文件才能手动触发。受保护的发布主机也可使用相同的验收文件和已审核目录运行 `node scripts/publish-signed-darwin-assets.mjs "$GITHUB_REPOSITORY" "$trusted_pins" "$promotion_dir"`。

发布作业默认使用 `GITHUB_TOKEN`。若候选相对默认分支修改了 `.github/workflows/`，GitHub 要求发布令牌额外具备 `Workflows: write` 权限。这种情况下通过同一环境的 `PATRICK_DARWIN_RELEASE_TOKEN` 引用已获准的仓库发布令牌。

作业从草稿下载三份资产并复验，通过后才发布。随后重新下载已发布资产，核对版本标签的提交、安装归档及两份运行时的摘要和签名，并将复验回执写入作业日志。重跑时会复核同版本的草稿或已发布资产，草稿中缺失的预期文件可以补传。发现资产不符时作业失败，已有资产保留供核查。

## 双架构构建与产物读回

`.github/workflows/release-darwin.yml` 的候选构建使用只读仓库权限。Apple Silicon 和 Intel runner 分别核对本机架构、Node 26.13.0 和匹配的头文件，按依赖锁安装并编译原生 SQLite 扩展。每种架构分别上传源码候选和 `deployment-complete` 部署材料。部署材料包含 `runtime-materials.tar`、`SHA256SUMS` 和 `readback-receipt.json`。工作流在构建时实测加载原生扩展，解包后复验归档内容、文件权限和扩展架构。

新构建将 `runtime/service-bootstrap-v1.mts` 纳入部署材料清单。签名包验签和发布目录读回会核对该文件的固定路径、权限及摘要。登记控制器可以在已校验的目录中取得路径和摘要，用于服务角色启动前的握手。历史候选仍可读取，缺少该文件时没有握手材料回执。三服务启动继续依赖生产控制器接线和目标机验收。

Darwin 候选构建通过 `--autoloop-root` 将固定提交 `45aecbf578289cda72d1fc773dcad069bfe7778b` 的 Hub 源文件和许可证纳入部署材料。构建和签名包准入逐文件核对路径与 SHA-256，SBOM 记录上游提交及完整材料清单。包含这组材料的签名包可直接初始化首个代次的 `hub/hub.db`。历史候选仍支持从登记路径提供固定初始化器。

提交 `bee6c9e9f7eed417aef7d47cc4cd256aac715e50` 的两个托管构建均通过。下载后独立核对了 GitHub ZIP 的摘要、内层 tar 的摘要、每个归档的 452 个载荷文件和清单，以及 SQLite 扩展的 Mach-O 架构。两种架构均记录了 Node ABI 137 和 SQLite 3.53.2。[GitHub Actions 构建记录](https://github.com/AlphaStrategyAI/PAtrick/actions/runs/44285957621)

| 架构 | 部署材料 tar SHA-256 | 运行时清单 SHA-256 |
| --- | --- | --- |
| arm64 | `30248b00eeefb5b1c34a3ae51d8bece5dca53180e1968fecadbaceacb58019ff` | `a9a09478bf2a22706cd1e349abd3bb2c6ab79ac2b3759ee4fbd130b92c898ac0` |
| x64 | `7550e9244cba9a7fcff0bf75b51de29151e98330b2f9c1b51397171cbec3cc36` | `7f5a1602b2e66236fcea66b7f64684d54d610ebc4a008c68fd02a3e52ae566e6` |

这些是交给后续签名和 T25 验收的构建材料。签名由独立的受保护流程执行。T25 记录通过验收的最终签名 envelope 摘要，T26 使用相同字节发布。真实签名人登记、目标主机的空机安装、重启及升级保留数据仍需实测。

## 源码候选回归

本机通过 `tests/admission/T23.test.ts` 的 35 项文件往返与拒绝场景、lint、typecheck 和语法检查。最终回归测试对原始有缺陷的实现重放时出现 7 项预期失败，覆盖 Git replacement/环境重定向、FIFO、祖先链接与目录替换；原始失败与修复验证记录均保留。另有 3 项空目录数量、跨目录总量和目录深度红测，在增加遍历限制后通过。相同 arm64 源码候选重复生成字节一致，x64 也生成了独立候选。

## 2026-11-18 安装初始化后的构建

提交 `c6867783f3f6f2c93c44d3be13b75c4770b033dd` 的 [GitHub Actions 构建](https://github.com/AlphaStrategyAI/PAtrick/actions/runs/44324514306) 中，Intel 任务首次通过；Apple Silicon 任务首次排队后被取消，单独重试后通过。下载两种 `deployment-complete` 产物后，独立核对了 GitHub ZIP 摘要、内层 tar 摘要、各自 452 个载荷的字节与模式，以及原生 SQLite 扩展的 Mach-O 架构。两者均记录 Node 24.9.0、ABI 137 和 SQLite 3.53.2。

| 架构 | GitHub ZIP SHA-256 | 部署材料 tar SHA-256 | 运行时清单 SHA-256 |
| --- | --- | --- | --- |
| arm64 | `6ec0ed70dab427945067e875f8c3be6f580711d9458561ff25c92d004865e94d` | `1d63d9c554f13fd28611dc285e28652d9f021aecbb869432871b411871fc5765` | `b48c7b8bc29a766b879df8a90dcc994686c56eeffe18c179d05f13428a8fc24c` |
| x64 | `ea6497920175379818611e368e915afe1577dbcb69653c737631eff068e0b7c2` | `55d4d4f8e86ae18a012313c79c0a4eed91b6696ced9a54cdc5a662bca0458ea7` | `cee9cf07008d0f80a10b5225fdf4d8d5e542e73bfed1b8d95af0791787a1958a` |

以上为未签名构建材料，不是通过 T25 的发布资产。签名人登记、真实主机安装与启动、重启和升级验收仍待完成。

## 2026-11-20 Node 26 LTS 双架构构建

提交 `d5b894fed0d2c99dc655a1b4d5c5a194d12ea729` 的 [GitHub Actions 构建](https://github.com/AlphaStrategyAI/PAtrick/actions/runs/44674778804) 中，Apple Silicon 与 Intel 两个任务均一次通过，均使用 Node 26.13.0（ABI 147）。下载六份产物后独立核对：工具链观察记录的 Node 头文件归档摘要为 `519e269c3e78bf513fdf53d2ab114b763173a7c9424bd477d4e182d782ea366f`（584092 字节），与工作流固定值一致；部署材料内层 tar 的摘要与随附 `SHA256SUMS` 一致；两个归档各含 456 个载荷文件；`better_sqlite3.node` 分别独立解包并用 `file` 确认为 `Mach-O 64-bit bundle arm64` 与 `Mach-O 64-bit bundle x86_64`，字节摘要与读回回执一致；两者都实测加载成功并记录 SQLite 3.53.2。源码候选的字节摘要与随附 `SHA256SUMS` 一致，清单为 322 个文件、schema `1..1`、无签名、`installable: false`。

| 架构 | GitHub ZIP SHA-256 | 部署材料 tar SHA-256 | 运行时清单 SHA-256 | 源码候选 SHA-256 |
| --- | --- | --- | --- | --- |
| arm64 | `390073de74353943e6e9f21529f94b4085a58ef54571bd49b13520d4902e335f` | `567b21943a027fe8361d488f51e3d109fbeeede8224dbfe5eccce39997e0a34d` | `72788df5c2fc3600748ce806aa3eb89bc712acef0c3ded0040e19d475431c114` | `9a09a4d6bb64cece421f401adc6aa500625bf948605d5415e9e660ded5912368` |
| x64 | `fb2894a3f2ec154b3e2dad45e04af5291f1491fd3614ac0fc7b434f262621d71` | `4002c18604bf37cc04460c3ee0bd00891256a228a17e86c7dd6bfe30e0d9ead8` | `1ff4b5034262575d12587f62f79aa655c6e357cef59e46b426a0113f87d47b75` | `7fe1cffa71fe22ade68f970835fb0dfa1b65c1348d70bbdc72dc966327c7c4ba` |

原生扩展摘要：arm64 `cd436871f37c9db23609f1c52d1ac134d4b0243834139b97e7d7f5d10097ab0d`，x64 `52ee7e68839aef1cb09a5acb1bd3d05e28b7259e8f0c18d9a760500efbf09211`。这是交给 T25 验收的未签名构建材料；签名、发布资产、目标主机的空机安装与升级仍需实测。

上述核对由 `node scripts/verify-hosted-candidates.mjs` 重新执行：脚本下载已登记运行的产物，按各自随附的摘要核对归档、清单、载荷数量与源码候选，并独立解包原生扩展读取 Mach-O 架构，任何一项不符即以非零状态拒绝。登记回执保存在 [darwin-candidates-2026-11-20.json](evidence/darwin-candidates-2026-11-20.json)，作为后续签名、T25 验收与 T26 发布的候选输入。

## 2026-11-24 双架构候选复核

包含本地备份默认配置的提交 `c37654e46e3613b3ee1e4526ed24da04ed93d5b5` 通过两个 Darwin 构建任务。`node scripts/verify-hosted-candidates.mjs 45397001813` 下载并核对两个未签名源码候选和部署归档，验证两套产物对应同一 Actions 提交，并重算各自的源码清单摘要。每套归档包含 458 个载荷文件，原生扩展的 Mach-O 架构分别为 `arm64` 和 `x86_64`。源码候选状态为 `installable: false`。[独立读回回执](evidence/darwin-candidates-2026-11-24.json)

已登记控制器可用 `patrick install --release ID` 预览，再用 `--execute --operation ID` 发布签名部署包。控制器分开登记批准公钥和操作日志公钥。批准签名绑定安装实例、发行 ID、操作 ID 和预览摘要。执行在独占租约内复核空目录、签名包和配置，按包摘要原子发布。完成回执依赖对发布目录的逐文件读回。丢失响应后用 `--readback --operation ID` 查询同一操作，也可用只含公钥的登记读回。若发布目录已经落地且回执尚未写入，用同一批准重新执行可在验证目录后补写回执。补写只读取已发布内容并同步父目录与日志。

`INSTALL_RELEASE_PUBLISHED` 表示发布目录已通过核验。目标机仍需完成可信发布签名、数据库初始化、TLS、所有者通行密钥登记、已认证会话以及服务启动、重启和升级验收。

控制器在批准安装计划之前登记首个代次 ID。发布完成后，为同一操作登记 Autoloop `kernel/evolve.ts` 的物理路径，再运行 `patrick install --release ID --operation ID --prepare-generation`。程序核验 `45aecbf578289cda72d1fc773dcad069bfe7778b` 的内核文件摘要和数据预留空间，在独占租约内应用发布包的服务库迁移，离线初始化 Hub 核心表及本地答案表。数据目录与包含三个数据库摘要的签名回执一起原子发布。重试用公钥核对同一操作的回执和实际文件。若留下暂存目录，命令报告 `INSTALL_GENERATION_INTERRUPTED`，由登记控制器检查。

新代次在权限为 `0700` 的 `hub/` 目录内初始化 `hub/hub.db`，并在签名中绑定目录和数据库的物理身份。旧代次按原签名继续读回直属的 `hub.db` 或 `hub.sqlite`。存在多个布局、Hub 目录被替换或权限过宽时，代次校验拒绝放行。隔离验证为锁定版 Autoloop 指定 `AGENT_AUTOLOOP_HOME` 和合成规则，确认它打开了同一设备和 inode 的预建数据库。生产控制器仍需登记 Hub 角色账号和适用的 `rules.json`。

`INSTALL_GENERATION_PREPARED` 记录三个 SQLite 文件的初始化完成。选择代次仍须独立签名。Hub 启动时安装依赖运行配置的视图和索引，TLS、所有者通行密钥、会话及三服务启动也分别验收。设置 `PATRICK_T23_AUTOLOOP_KERNEL` 为固定版本内核的绝对路径可在安装准入测试中复验数据库初始化。

已安装服务启动后，可信宿主控制器可从监听器调用 `issueOwnerBootstrap()`，通过受控渠道把两分钟有效的一次性口令交给登记账户的所有者。所有者在已登记的 HTTPS 源选择「首次登记通行密钥」。新口令会撤销前一个口令及尚未完成的登记挑战。控制器应将明文留在交付渠道内，安装回执只记录非敏感验证结果。已有通行密钥或当前代次失去写入许可时，服务拒绝签发。

控制器登记会话凭据和安装预览摘要后，可以运行 `patrick install --release ID --check-session`。`INSTALL_SESSION_OBSERVED` 记录固定源的 TLS 校验及账户、调用者、授权版本和资料域的只读核验。输出包含安装计划与凭据绑定摘要。数据库初始化和所有者通行密钥需要各自的验收证据。

2026-11-24 的 T23 准入回归通过 451 项，70 项依赖额外登记或夹具的用例跳过。双进程测试使用真实目录同步竞争同一认领记录，获胜进程退出后，新控制器在独立证据到位时补写同一操作的回执。

下载校验器重新复核构建 `45397001813`。它将包内清单的提交、构建环境和原生扩展记录与构建回执比对，再核验每个载荷的路径、长度、权限模式和 SHA-256。两种架构各有 458 个载荷文件通过，候选摘要与原登记回执一致。

含首次安装发布逻辑的提交 `dc74241fe616bfbd07adf357622b367726f5958d` 在构建 `45409471389` 上通过两种架构的构建。Intel 首次通过，Apple Silicon 首次排队后被取消，单独重试后通过。下载复验通过每套归档的 458 个载荷文件和各自的 Mach-O 架构。两套候选等待正式签名及目标机验收。[双架构下载回执](evidence/darwin-candidates-2026-11-24-dc74241.json)

包含安装会话核验命令的提交 `c3fd14e9e16b3a5f654b747a716c5f4c64175e3c` 在构建 `45417098683` 上通过 Apple Silicon 与 Intel 构建。下载后逐项核对每套归档的 458 个载荷文件、源码清单与原生模块架构。两套未签名候选等待发布签名和目标机验收。[双架构下载回执](evidence/darwin-candidates-2026-11-24-c3fd14e.json)

修复已登记代次答案库打开方式的提交 `c72280e9b66ca2cc15e97ad6f827841cc4d3af1e` 在构建 `45419588750` 上通过 Apple Silicon 与 Intel 构建。下载复验逐项核对了每套归档的 458 个载荷文件、源码清单与原生模块架构。两套候选等待发布签名和目标机验收。[双架构下载回执](evidence/darwin-candidates-2026-11-24-c72280e.json)

提交 `73de2d49752ae8814992f7a0b7e3baa6615261b9` 修复安装完成后只读会话核验重复要求安装预留空间的问题。构建 `45424554179` 在 Apple Silicon 和 Intel 上均通过。独立下载复验核对了两套未签名候选与各自归档中的 458 个载荷文件。[双架构下载回执](evidence/darwin-candidates-2026-11-24-73de2d4.json)

## 2026-11-25 首次安装数据代次

提交 `7b8812e67590c8ec007e2cc6b50f376c70e44d76` 的 T23 本地回归通过 92 项，8 项跳过。固定版本 Autoloop 内核用于实测首次初始化。用例覆盖三个数据库的 schema、本地签名代次回执、回执丢失后的读回、篡改拒绝以及低磁盘门禁。

构建 `45432798408` 的 Intel 任务首次通过。Apple Silicon 任务首次在排队时被取消，单独重试后通过。独立下载复验核对了两套未签名候选、各自归档中的 458 个载荷文件及其原生模块架构。Mac Pro 实机验收和发布签名待完成。[双架构下载回执](evidence/darwin-candidates-2026-11-25-7b8812e.json)

## 2026-11-25 所有者首登候选

构建 `45440694418` 从提交 `11bd94c900922398b56bc9d3c15c8ce713732b62` 生成 Apple Silicon 和 Intel 候选。下载复验逐份核对 458 个载荷文件、归档及清单摘要和原生模块架构。该批候选包含浏览器通行密钥登记、登录和宿主一次性口令签发，待正式发布签名及 Mac Pro 实机验收。[双架构下载回执](evidence/darwin-candidates-2026-11-25-11bd94c.json)

## 2026-11-25 发布作业候选

提交 `bcfb0afa7c9701300a8f4023839dcf17d0ef9780` 的本地 T23/T26 回归通过 123 项，8 项跳过。构建 `45448592602` 的 Apple Silicon 和 Intel 任务均通过，普通推送触发的发布作业跳过。独立下载复验核对了两份未签名候选、各自归档中的 458 个载荷文件及原生模块架构。正式发布仍需签名、实机验收和试点证据。[双架构下载回执](evidence/darwin-candidates-2026-11-25-bcfb0af.json)

## 2026-11-25 服务握手候选

构建 `45455019236` 的 Apple Silicon 和 Intel 任务均通过。独立下载复验重算了两份未签名部署归档的摘要，并逐份核对各自的 459 个载荷文件、Node ABI 及 SQLite 扩展架构。本机合成原生控制器直接执行打包后的握手脚本，12 项用例通过。Mac Pro 上的生产控制器及三服务生命周期待验收。[双架构下载回执](evidence/darwin-candidates-2026-11-25-4466690.json)

候选工作流增加了对两种架构归档中服务握手脚本的实跑。测试按对应 runner 的架构编译合成控制器，将测试 Node 的 SHA-256 写入登记，验证登记摘要不匹配时会在连接控制套接字前退出。本机 Apple Silicon 的独立构建路径和归档解包路径各通过 13 项。

构建 `45458890606` 的 Apple Silicon 和 Intel 各通过 13 项归档握手测试。独立下载复验重算了归档与清单摘要，逐份核对 459 个载荷文件和目标原生模块架构。[双架构下载回执](evidence/darwin-candidates-2026-11-25-284fa06.json)

构建 `45467780071` 为提交 `338869b` 生成两种架构的未签名候选。下载后核对了每份归档的 459 个载荷文件、源码清单摘要及原生模块架构。该批候选包含撤回历史导入与长条目读回，等待可信发布签名和 Mac Pro 实机验收。[双架构下载回执](evidence/darwin-candidates-2026-11-25-338869b.json)

## 2026-11-25 已选代次启动候选

构建 `45473033072` 为提交 `51399d5` 生成两种架构的未签名候选。下载复验核对了每份归档的 458 个载荷文件、源码候选摘要及 SQLite 原生模块架构。本机回归覆盖测试配置下从已确认代次启动、租约失效和启动失败后的排空读回。Mac Pro 的生产控制器、三个 launchd 任务和可信发布签名仍待验收。[双架构下载回执](evidence/darwin-candidates-2026-11-25-51399d5.json)

构建 `45475946208` 为提交 `2bd8651` 生成两种架构的未签名候选。仓库验证脚本复验了每份归档的 458 个载荷文件和运行时清单，以及源码候选摘要和 SQLite 原生模块架构。该批候选包含原生 Hub 数据库命名与旧签名代次读回修复。[双架构下载回执](evidence/darwin-candidates-2026-11-25-2bd8651.json)

构建 `45480586476` 为提交 `4cdda57` 生成两种架构的未签名候选。下载复验核对了每份归档的 459 个文件、源码候选与清单摘要，以及 SQLite 原生模块的 Mach-O 架构。该批候选包含原生 Hub 的备份和恢复校验。[双架构下载回执](evidence/darwin-candidates-2026-11-25-4cdda57.json)

构建 `45482435753` 为提交 `b0f5d5c` 生成两种架构的未签名候选。下载复验核对了每份归档的 459 个文件、源码候选与清单摘要，以及 SQLite 原生模块的 Mach-O 架构。该批候选在独立目录初始化原生 Hub，并兼容两种旧签名代次的读回。[双架构下载回执](evidence/darwin-candidates-2026-11-25-b0f5d5c.json)

构建 `45484958794` 为提交 `9673e20` 生成两种架构的未签名候选。下载复验核对了每份归档的 459 个文件、源码候选与清单摘要，以及 SQLite 原生模块的 Mach-O 架构。该批候选在恢复写者 CAS 前重新核对封存记录、旧写者隔离和本地恢复切面。[双架构下载回执](evidence/darwin-candidates-2026-11-25-9673e20.json)

## 安装控制器的跨进程锁

在本机文件系统上预建紧邻安装根的 `<安装根>.owner/lease.sqlite`，目录权限 `0700`，文件权限 `0600`，由控制器身份持有。新锁库使用 `journal_mode=DELETE` 和 `user_version=1`。在首次安装与代次登记中填写同一个 `ownerLockNode`，记录锁库的设备、inode 和出生时间。安装批准摘要和代次签名均绑定锁库身份。发布、代次选择和启动流程用登记信息打开同一把锁。宿主仍须限制其他进程对安装根和锁路径的修改。已有签名历史继续用原登记读回，切换到新锁须另行确认完整的代次迁移。

控制器在回调期间持有 SQLite 写事务。竞争操作返回 `INSTALLED_ROOT_OWNER_BUSY`，进程退出后系统释放锁。有效租约在各操作边界复核登记的物理身份，路径被替换时以 `INSTALLED_ROOT_OWNER_INVALID` 终止。Mac Pro 上的生产控制器接线和三服务实机验收仍待完成。

构建 `45488254506` 为提交 `dc57b51` 生成两种架构的未签名候选。下载复验逐一核对了每份归档的 459 个文件、源码候选与清单摘要，以及 SQLite 原生模块架构。本机另用锁定版 Autoloop 内核复验首次安装和原生 Hub 数据库初始化。[双架构下载回执](evidence/darwin-candidates-2026-11-25-dc57b51.json)

## 随包初始化 Autoloop Hub

构建 `45494660662` 为提交 `00ce953` 生成 Apple Silicon 和 Intel 未签名候选。下载复验核对了每份归档的 481 个文件、源码候选与清单摘要，以及 SQLite 原生模块架构。两种架构均使用解包后的材料生成测试签名包，并验证首次安装能从包内初始化 `hub/hub.db`。该用例聚焦首次初始化，完整安装故障注入在本机单独验证。Mac Pro 实机安装、重启和升级仍待验收。[双架构下载回执](evidence/darwin-candidates-2026-11-25-00ce953.json)

## 已确认代次的 Hub 启动

运行时入口 `startSelectedHubRole` 从签名包启动 Hub，绑定已确认代次的数据库和登记的规则摘要。进程运行期间使用启动时核验的规则内容，应用新规则需要更新登记并重启 Hub。Hub 在代次验证完成后才开放 HTTP。父进程用带一次性挑战的回环健康检查核对响应来自刚启动的子进程。

启动和代次选择共用角色租约。代次签名绑定 Hub 角色与写者锁的物理身份，Hub 子进程持有 SQLite 写者锁直至退出。代次选择在拿到角色租约和写者锁后才提交。原有签名历史可继续读回。数据库已有事实时，缺少 `master.key` 会阻止启动。

目前的安装准入覆盖同一系统账号下的签名包和合成规则。本机用例强制停止已就绪的 Hub 进程并终止控制器，验证代次选择在写者存活期间持续受阻，并在 Hub 退出后恢复。生产部署还需为独立 Hub 账号配置对发布材料、规则和数据的访问，接通原生控制器与 launchd，并在获准的 Mac Pro 上验收。

构建 `45500908733` 在 Apple Silicon 和 Intel 上通过归档复验与 Hub 启动、规则替换和控制器退出回归。下载后独立核对了每套归档的 481 个载荷文件、源码候选与清单摘要，以及 SQLite 原生模块架构。两份候选均未签名。[双架构下载回执](evidence/darwin-candidates-2026-11-25-2f1c45c.json)

## 原生角色入口

Darwin 控制器的 `run-role service`、`run-role hub` 和 `run-role worker` 共用 `/Library/Application Support/PAtrick/controller-v1` 宿主登记。该目录中的 `node` 为登记的 Node 可执行文件。每个角色目录含 `account` 和 `entry.mjs`。`account` 的一行内容为数字 `UID:GID`，末尾带换行。控制器读取已登记角色的 `account`，发现 UID 重复即拒绝启动。`entry.mjs` 由宿主提供，负责注入已登记的运行时能力和发布验签材料。

启用原生工作领取时，宿主给 `patrick-native-work` 配置专用 Hub worker 密钥，将来源变化与阶段恢复规则交给该 worker，并在 Service 登记中提供 `worker.nativeWorkKey`、`nativeExecutor.work.readClaim` 和 `nativeExecutor.work.prepare`。`readClaim` 只读核对本轮已获准的输入，返回与操作回执对应的工作快照、提示或交付资料，以及适用的会话与计费路由。`prepare` 核对实际文件、配置与出站范围，返回供 Service 复核的启动读回。对使用提示文件的后端，可信宿主按同一快照准备该文件。

Service 以当前工作代次、冻结依据及专用身份绑定 grant，按实际路由预留预算，并在私有执行账本记录启动认领与终态。未获得快照或当前操作回执时，阶段保持待领。终态已持久化而 Hub 尚未结算时，使用账本补报结果。启用前须完成[登记原生执行回执](#登记原生执行回执)的实机验证。

原生 PR 交付在 `service.prDeliveryWorker` 登记相同账号、资料域和 `callerId: 'patrick-native-work'`。Service 将当前代次的 `native-executor-ledger` 接到固定发布器，按同一 attempt 读取认领与终态。`readClaim` 收到 `attemptId` 和该次交付的 `outputDirectory`，宿主按已登记的产物根准备该目录。启动前复核工作目录的物理路径，发布器核验该次产物、发放的 grant 和当前来源修订。可写范围和发布权限仍按各自回执核对。[交付回归](../../tests/integration/T12.test.ts)

### 重启后的安装卷核验

2026-12-01 在登记 Mac 上诊断重启后的 Service 故障时，安装根的 Darwin 设备编号已变化，inode 与纳秒创建时间读回匹配。可信宿主可在代次登记和 Service 角色登记中提供同一 `volume`。字段包括已独立复核的 `apfsUuid`、受保护控制器的 `controllerPath` 和 `controllerSha256`。控制器通过 `read-volume-uuid` 从继承的安装根目录描述符读取 APFS UUID。运行时将已登记设备编号关联到当前卷设备编号，每次核验仍检查物理路径、inode、创建时间、属主及权限。旧登记缺少 `volume` 时继续执行原有设备编号检查。

更新已有宿主前，先排空角色，从独立宿主登记或经所有者核验的卷清单确认 APFS UUID。使用获准签名包中的控制器与运行时更新受保护的宿主和角色入口，保留原有设备字段、签名代次历史和写者围栏，复验当前及历史选择后再启动。发布新代次沿用该安装卷登记的设备字段。若卷或节点不匹配，保留现场与当前代次。合成设备编号变化的测试覆盖历史签名读回和本机恢复选择，实际已安装实例的升级与整机重启仍待验收。

初装预览复用同一卷登记。初装及使用安装根 `history` 目录的启停、卸载操作保留原签名回执和计划摘要。`launchd` 清单继续核对相同的目录与 plist inode、权限和文件摘要。读回升级切面的生命周期回执时，宿主在 `cut.lifecycle.volume` 提供同一安装根、历史目录节点和卷登记。

### 角色连接

Darwin 候选工作流为每种架构编译生产配置的 `patrick-host-controller`。构建作业运行一次无参数调用检查退出码，将可执行文件、SHA-256 和字节数加入运行时材料工件。验收控制器交付时运行 `node scripts/verify-hosted-candidates.mjs <run-id> --require-controller`，独立核对下载字节、回执和 Mach-O 架构，并输出供宿主登记核对的控制器摘要。原命令继续支持历史构建。宿主在发布验签和登记时使用经可信渠道审核的摘要。

控制器以目录搜索权限逐级打开宿主登记路径，检查 root 属主、权限及扩展 ACL，并核对调用进程的真实与有效 UID/GID。宿主登记的父目录可使用 `0711`，角色无需列出其中的内容。通过后以角色登记目录为工作目录执行对应入口，并清理继承的环境和额外文件描述符。角色入口可从自己的登记设置工作目录和专用 `HOME`。

角色目录登记受保护的 `supervisor-required` 文件后，控制器在执行入口前连接同目录的 `supervisor.sock`。它校验套接字的属主和物理节点，并通过 Darwin 内核核对监听端的有效 UID。连接以 fd 3 交给角色入口，环境中的 `PATRICK_SUPERVISOR_FD=3` 由控制器设置。Service、Hub 和 Worker 直接接管继承的连接并在退出时释放。Darwin 回归用例在打开 `/dev/fd/3` 会返回 `EACCES` 的条件下验证这些入口。套接字缺失、不可用或身份核验失败时，控制器返回 `EX_CONFIG`。

监听端将已接受的连接作为 fd 3 传给 `patrick-host-controller check-role-peer ROLE`。命令核对调用方是登记所有者，再通过 Darwin 内核确认对端的有效 UID/GID 与对应角色的 `account` 一致。本机准入覆盖连接交接、双向身份校验和错误端点。

`patrick-host-controller run-supervisor hub` 由宿主登记所有者执行。它从 `launchd` 的 `HubControl` 条目接收 Unix 流监听器，核对登记路径的套接字属主、Hub GID 和 `0660` 权限，再把 fd 3 交给受保护的 `hub-supervisor/entry.mjs`。原生准入在本机临时用户域启动真实 `launchd` 作业，从登记路径连接并读回测试响应。生产配置的监督入口和独立 UID/GID 仍须在 Mac Pro 验收。

Hub 监督入口 `serveInstalledHubRole` 接受带 `allowHalfOpen` 的本机连接、已登记控制器的路径与摘要，以及代次和 Hub 登记。由监督端验签并启动持有写者锁的 Hub。角色侧 `runSupervisedHubRole` 等待就绪回执，收到停止信号时半关闭连接。监督端在 Hub 退出并释放锁后发回停止回执。角色进程被强杀时，连接断开也会触发同一排空流程。登记 Mac 上的已安装角色仍需用获准签名包验证启动与排空。

宿主登记的监督入口可调用已核验发布材料中的 `runInstalledHubSupervisor`。它接管 `launchd` 交付的监听器，一次只维持一个 Hub 会话。监督进程收到 `SIGTERM` 或 `SIGINT` 后停止接收连接并等待 Hub 排空。本机的用户域作业使用签名测试部署包验证内核对端认证、Hub 健康检查、退出及写者锁释放。

已核验发布材料的 `runtime/cli.mjs` 导出宿主登记的规划、写入和读回函数，供可信安装控制器调用。写入前核对 Node 的摘要，在同一父目录下生成完整的登记树，再原子发布。重复调用核验已有文件的属主、权限和摘要，内容冲突时停止。本机准入验证了损坏输入、并发重试、登记冲突和原生控制器读回。GitHub Actions 的系统域用例使用同一写入函数准备跨 UID 测试登记。Mac Pro 上的生产入口和账号仍需实际登记。

宿主可在首次登记或补装维护入口时提供 `cli.entry`。补装时，登记所有者将原审核的登记和新入口传给 `planHostRegistry`，再调用 `applyHostRegistry`。安装器先复核既有 Node、账号、角色、监督入口、目录权限及摘要，再原子发布私有的 `cli/entry.mjs`。同一入口可重复登记，摘要冲突时停止。`patrick-host-controller run-cli doctor` 由登记所有者执行，控制器清理继承环境和额外文件描述符，再以原样参数启动登记的 Node。入口在宿主注入已核验的安装登记和发布信任材料后，可用 `createInstalledCli(provisioning).run(process.argv.slice(2))` 分派命令，并返回 JSON 和退出码。应用后用 `readHostRegistry` 核对登记摘要。登记 Mac 的系统域补装及升级仍待实测。

登记 `serviceSupervisor` 后，控制器从 `ServiceControl` 接收 Unix 流监听器，核对监听状态、登记端点的属主、服务 GID 和 `0660` 权限，再将 fd 3 交给受保护的 `service-supervisor/entry.mjs`。当 `launchd` 发布的路径与内核报告的绑定名不同时，控制器通过登记端点核对连接对端的 UID 和绑定名。部署渲染器支持生成对应的 `launchd` 配置。

2026-11-26，在获准的 Apple M1 MacBook Pro（macOS 27.2.1，`26B131`）用系统域 `launchd` 通过两项临时用例。Hub 和 Service 均以独立 UID/GID 连接，监督端均拒绝未登记身份。实机发现的绑定名差异已复现并修复，六项原生登记测试通过，覆盖发布后改名的监听端点及错误端点。构建 `45754551734` 的 `e980af4` 基线也在托管的 Apple Silicon 和 Intel 作业上通过系统域用例。T23 仍需实测服务代次授权、TLS、通行密钥、生产启动与生命周期。

代次选择可登记由 root 控制的 Service 写者锁。签名代次记录包含该登记的摘要，控制器打开锁之前和持锁期间会核对文件身份、属主、模式及目录 ACL。目标 MacBook Pro 上的临时用例验证了服务账号不能写入控制目录、并发领取被拒绝、ACL 授权变更可使持锁校验停止，以及释放后可以再次领取。生产服务仍需接入选中代次的授权和已确认排空。

Service 监督入口启动时，通过登记端点发送随机值，并要求接收的监听描述符实际收到它，随后才使用原生控制器核对角色的 UID/GID。目标 MacBook Pro 的临时系统域作业使用该入口接受登记的 Service 连接并拒绝未登记身份。单独的端点测试验证了其他监听器回显该值时无法通过。

2026-11-26，目标 MacBook Pro 使用 Caddy `v2.11.9` 验证了仓库的 TLS 配置。官方 `arm64` 归档 SHA-256 为 `d075afc620376679a77b453399bf7ada264cab3280b2833e4ed1372abc0c1c13`。Caddy 成功载入渲染后的配置。实测将监听器限制在回环地址，以临时 CA 和本地 HTTP 夹具验证 `patrick.test`。受信连接获得 HTTP `200`，错误端口的 Host 获得 `421`，错误 SNI 和未受信 CA 均被拒绝。HTTP 夹具只收到一次请求。生产 TLS、所有者通行密钥及登录会话仍待实测。

初装入口可从已核验的 `runtime/cli.mjs` 载入 `createFirstInstallCli(registration)`，注入宿主身份、发布信任材料和签名操作登记。该入口在服务数据库建立前即可预览、发布和读取已批准的签名包，并准备首个数据代次。后续代次选择及服务启动仍各自需要登记和验收。

### 统一安装入口

§6.2 安装材料使用一个通用 `patrick-install`。入口内置受审的 Ed25519 公钥，只用 macOS 的系统框架验签。它自动选择本机架构，在启动随包 Node 前核对所选材料的大小、SHA-256、发行提交、schema 和原生 Mach-O。签名清单逐架构绑定 Node、Caddy、控制器、许可证、安装引导及原候选的精确字节。外层 SBOM 绑定内层 SBOM、SQLite 的模块 ABI 和摘要。官方归档由构建端按固定摘要读取。[Node 26.13.0](https://github.com/nodejs/nodejs.org/blob/main/apps/site/pages/en/blog/release/v26.13.0.md) · [Caddy 2.11.9](https://github.com/caddyserver/caddy/releases/tag/v2.11.9)

`node scripts/pack-darwin-installer.mjs prepare <inputs> <review.json> <new-draft>` 生成两架构草稿和待独立审签的清单摘要。每个 `<inputs>/<arch>` 需要当前已验收的 `runtime.signed.json`、`patrick-host-controller` 和 `fetch-archives` 取得的官方归档。`review.json` 提供既有双架构验收 `runtimePinsPath`、独立的 `installerPublicKeyPath`、按架构审核的 `controllerSha256`。两个路径字段相对于该文件解析。受保护签名端对核准的 `install-manifest.json` 生成 64 字节 Ed25519 分离签名。`seal <draft> <approved-manifest-sha256> <public-key> <signature>` 复核签名、入口和两架构材料后写入签名文件。

双架构构建按架构和 `runtime-lock.mjs` 的摘要复用官方归档。上传作业制品前，`verify-archives` 核对归档清单及逐份 SHA-256。缓存未命中时从官方地址下载并执行相同检查。

从可信交付渠道核对 `patrick-install` 的 `entrySha256` 后，可运行 `patrick-install verify <bundle>` 或 `patrick-install stage <bundle> <new-private-path>`。暂存检查实际 Node/SQLite ABI、Caddy 版本、原生控制器及所签 CLI，并原子交付经过校验的候选、公开安装 pins 和材料目录。可信宿主可用其中的 Node 路径和摘要、`controllers/<sha256>/patrick-host-controller`、`pins.json` 和签名模板构造 `InstallPreviewEnrollment`，将原候选纳入登记的 `packages/<sha256>.json`。宿主继续提供身份、目录凭据、TLS 及操作授权。系统域登记、激活及最终分发验收仍走各自的发布门禁。

2026-12-02，`arm64` Mac 以系统路径 `/usr/bin:/bin` 暂存演练包，启动随包 Node `v26.13.0` 并加载 SQLite `3.53.2`。候选来自 `45545c86`，包 SHA-256 为 `24f39986811afbf0a3a0b3c42a1f10f90e1a07a7b79166b0aa4334f3e983ad97`。同一候选返回 `INSTALL_BOOTSTRAP_PREVIEW`，回环 HTTPS 获得 `200`，错误 Host 返回 `421`，未信任 CA 的连接被拒。演练使用测试签名、临时目录和 Intel 结构夹具。正式双架构载荷、可信分发、真实系统登记和本人首登仍待验收。

### 首装角色作业登记

受保护的宿主入口可在已发布并签名选择首个代次后调用发行包 `runtime/cli.mjs` 的 `registerFirstInstallRoleJobs`。宿主使用 `firstInstallRoleApproval` 生成待签内容，以原首装批准公钥对应的签名端单独批准。批准绑定原首装计划和操作号、当前选择摘要、`/Library/LaunchDaemons` 的物理身份、控制器脚本摘要及随包 Caddy 的路径和摘要。登记端读回原生发布和签名选择，核对两套写者围栏和本机角色身份，在安装租约内发布控制器登记和六份作业定义。每份作业先同步完整字节再发布，重复调用时读回同一文件身份。作业路径已有冲突时，预检在写入控制器登记前停止。

可信宿主预先准备 Caddy 的专用账号、目录、回环配置和对应证书。登记端核对已批准的 Caddy 二进制和 Caddyfile 字节，并检查该账号可读证书与私钥。返回的清单可纳入独立签名的启停和卸载操作。测试在临时目录核对逐份写入、重复调用、发布中断和冲突拦截。2026-12-03，以当前用户解析生成的 Caddy plist 并按其参数启动已签候选的 Caddy，在临时回环环境观察到登记源返回 `200`、错误 Host 返回 `421`。系统域启动、本人通行密钥与整机重启仍待实机读回。[落盘回归](../../tests/admission/T23-launchd-install.test.ts)

宿主可从已验签的 `runtime/cli.mjs` 完成选代与启动的交接。

1. 读回已批准的发行发布操作，再调用 `prepareFirstInstallGeneration` 取得首代次的文件身份。将返回的 `InstalledGeneration` 登记到 `GenerationEnrollment.generations`，并登记 Service 和 Hub 写者围栏。
2. 用 `firstInstallSelectionOrder` 为首代次和独立的选择操作号取得选择记录。以代次选择密钥签署记录的规范 JSON 字节，并用同一字节的 SHA-256 生成 `firstInstallRoleApproval`。由原首装批准签名端单独签署角色登记。
3. 以 `activateDarwinFirstInstall` 提交两份签批、持久选代记录签名端、启动日志签名端和宿主就绪探针。安装、选代和启动各使用独立的操作号。启动日志目录由 root 私有持有，使用与代次 `history` 分离的物理目录。启用 APFS 卷登记时，为启动日志提供同一卷上的 `start.rootNode`，其中设备编号沿用原登记，节点同时绑定 inode 和创建时间。激活先核对预备代次和两份签批，在写者围栏内确认选择，再登记六份作业并执行签名启动。

重试使用同一组操作号。已确认的选择和已完成的启动从磁盘读回。已有启动认领时，须凭相同的持久观察补记回执。选代尚无持久确认或缺少启动观察时，保留现场和不确定状态，由可信宿主核验。统一入口的 `verify` 与 `stage` 负责验签及暂存。系统域的账户、TLS、就绪探针、激活和本人首登由登记宿主执行并取证。[激活顺序回归](../../tests/admission/T23-first-install-activation.test.ts) · [磁盘签名日志回归](../../tests/admission/T23-lifecycle-journal.test.ts)

### 已登记实例的启停

已安装的 `patrick` 维护入口通过 `roleLifecycleOperations` 支持已登记 Mac 的 `start` 和 `stop`。root 控制器使用 `roleLifecyclePlanSha256` 绑定命令、安装身份、当前签名选择和 `launchd` 作业文件的物理身份与摘要，再通过 `createDarwinRoleLifecycleEnrollment` 登记操作。启动在取得安装租约并核对当前选择和作业清单后持久认领，再按依赖顺序加载系统域作业。认领前遇到租约竞争时保留预约，可用同一操作号重试。在租约外调用只读探针，核对 Service、Hub、Worker 对同一代次和进程的就绪状态。写入启动观察前再次核对签名选择和进程。[启停落盘回归](../../tests/admission/T23-role-lifecycle.test.ts)

停机先按依赖顺序从系统域卸载入口和角色作业，由监督进程完成排空。控制器释放安装租约后等待 Service 和 Hub 的写者锁，再按恢复与升级的锁顺序重新取得安装租约。它核对原签名代次仍有效且角色未重载，然后卸载监督作业并写入停机观察。Service 活跃会话仍在、锁无法取得或有角色被并发启动时，操作保持未确认。磁盘上的作业定义供 `launchd` 在重启时加载。开发测试使用临时清单、真实签名日志及模拟的 `launchd`、选代和锁端口验证这些场景。系统域验收需要在已登记的 Mac 安装当前候选并配置宿主就绪探针。

独立 Service 账号的初装登记包含 `serviceOwner`。安装器核对本机账号的 UID/GID，将服务库、应答库及服务数据放入该账号专用的 `data/<generation>/service`。代次父目录由 root 持有，各角色可穿越到其私有子目录。首装回执与签名代次记录绑定实际目录和数据库的文件身份。

安装器按登记的 Service GID 配置已验签运行时的只读访问，并在发布读回和加载代次时复核目录权限。部署模板及 Hub 专用运行时各自保留独立的访问范围。

Service 通过原生控制器交付的 fd 3 领取选定代次。监督端核对对端身份、已签名代次和写者锁，再对本次启动的随机挑战签名。Service 用宿主登记的公钥验签，复核实际 UID/GID 与代次文件身份，从已核验的发布目录启动。macOS 发布读回逐项检查目录和文件的 ACL，仅接受无 ACL 或只有拒绝项。监督端在发送授权前写入持久会话记录，收到同一会话的排空回执且连接结束后清除。连接意外断开后，记录继续阻止再次启动或重选代次。

提交 `9946cb0` 的 Apple Silicon 与 Intel 托管作业均通过 Service 和 Hub 的独立 UID 首装。Service 用例从系统域冷启动，通过签名失败后重试、健康端点读回、运行中拒绝重选及排空后恢复重选。用例使用临时系统账号和合成数据。独立下载复核了各自未签名归档的 481 个载荷文件、SQLite 扩展、原生控制器及其架构。[双架构下载回执](evidence/darwin-candidates-2026-11-26-9946cb0.json)

2026-11-26，在目标 MacBook Pro 上使用一次性验收公钥核验并安装 `9946cb0` 的本地 `arm64` 包。首次安装、重复执行和读回均返回 `INSTALL_RELEASE_PUBLISHED`，首代次初始化返回 `INSTALL_GENERATION_PREPARED`。读回核对了 481 个载荷文件，三个数据库的完整性检查均为 `ok`。验收范围为当前用户的临时根目录，系统域启动待实测。[本机隔离安装回执](evidence/t23-arm64-isolated-install-9946cb0.json)

本机单设备安装可在 `deployment` 登记 `caddyListen: 'loopback'`，将固定 HTTPS 源绑定到 `127.0.0.1` 和 `::1`。该字段和渲染结果纳入安装预览摘要，已有预览继续按其原登记读回。2026-11-26，目标 MacBook Pro 使用 Caddy `v2.11.9` 直接载入该登记渲染的配置。两个回环地址均返回 `200`，错误端口的 Host 返回 `421`，错误 SNI 和未受信 CA 均被拒绝。隔离 HTTP 上游只收到两次受信请求。正式验收实例的 TLS 和所有者登录仍待联调。

同日，在目标 Mac 上复验 `df814e2` 签名部署包的 481 个已安装载荷文件，使用签名包内的 Service 与 Web 产物，将 Caddy 配置为已登记的 `https://localhost:18443`。IPv4 `/healthz` 和 IPv6 Web 首页均返回 `200`，匿名会话请求返回 `401`，错误 Host 端口返回 `421`，未信任证书的请求被拒绝。Service 随后正常排空关闭。本次以当前用户和临时数据库运行，系统域作业和所有者认证仍待验收。

2026-11-26，在目标 MacBook Pro 上为 `c10c18e` 生成本地 `arm64` 候选包。四项执行场景通过后，用一次性 Ed25519 密钥签名。当前用户的临时目录中，首次安装、重复执行、发布读回与首代次初始化均成功。验签逐项核对 481 个载荷文件，三个数据库均通过 `integrity_check`。独立校验拒绝了错误公钥、包摘要和架构。系统域安装、启动和升级仍待验收。[本机隔离安装回执](evidence/t23-arm64-isolated-install-c10c18e.json)

初装预览和批准后的包发布均核对登记控制器的属主、执行权限、上级目录的属主和写权限，以及独立复验得到的 SHA-256。控制器路径只接受无扩展权限或只有拒绝项的 ACL。安装器在发布前后复查同一个控制器文件。实际 `launchd` 账号能否从该路径启动仍由生产作业验收。

构建 `45776562179` 的 Apple Silicon 与 Intel 作业均通过独立 UID 的系统域回归。Worker 经监督端触发签名代次的 Service，版本匹配后持久读回咨询出站回执。独立下载复验核对了两套未签名归档各自的 481 个载荷文件、SQLite 扩展和控制器。[双架构下载回执](evidence/darwin-candidates-2026-11-26-ac7fe49.json)

同日，目标 MacBook Pro 用未修改的 `ac7fe49` 源码重跑独立 UID 系统域初装测试，两项通过。测试覆盖 Hub 与 Service 数据属主、首代次重复准备、运行期间的写者锁以及 Worker 触发后持久读回的出站回执。第一次本机运行在重复准备代次时返回 `INSTALL_GENERATION_ADMISSION_FAILED`，隔离复跑未重现。通过日志的 SHA-256 为 `d27cb1d61f1590334c5136f5a89a73aacda871a57d942a5ac83466006bbb37fd`。正式登记、所有者登录及主机重启仍待验收。

目标 MacBook Pro 以构建 `45776562179` 的原生 SQLite 扩展为输入，两次复现 `ac7fe49` 的 `arm64` 载荷清单。下载的载荷通过四项本机执行检查后，以一次性 Ed25519 密钥签名。隔离初装、重复安装、首代次准备和仅凭公钥读回均通过。安装后逐项核对 481 个文件、24 条 Service 数据库迁移以及三个数据库的完整性。新公钥仅用于此次隔离验收，正式宿主登记、通行密钥、重启和升级仍待实测。[本机隔离安装回执](evidence/t23-arm64-isolated-install-ac7fe49.json)

同一签名包通过了目标 Mac 的回环 HTTPS 联调。以当前用户和已准备首代次的临时副本运行，IPv4 健康接口和 IPv6 Web 首页均返回 `200`，匿名会话返回 `401`，错误 Host 端口返回 `421`，未受信证书被拒绝。Service 排空关停后，两个回环端口均已释放。[本机 HTTPS 回执](evidence/t23-arm64-isolated-install-ac7fe49.json)

同一 `ac7fe49` 签名包在目标 MacBook Pro 通过了隔离系统域初装。验收驱动包含 `14ac2bb` 的 Node 路径预检修复，包摘要与原签名保持一致。测试核对 Service 和 Hub 数据属主及重复准备，拒绝错误 Worker 组和阻止 Service 穿越目录的 ACL。Service 从所选代次启动并返回 HTTP `200`，Worker 的出站回执持久读回为 `accepted`。Service 持有写者锁时拒绝重选代次，排空后恢复。正式登记、所有者登录和重启仍待验收。[系统域回执](evidence/t23-arm64-isolated-install-ac7fe49.json)

目标 MacBook Pro 两次本机构建 `2c25555` 的 `arm64` 材料，清单摘要一致。四项隔离执行检查通过后，用一次性 Ed25519 密钥签名。首次安装、重复执行、首代次准备和仅凭公钥读回均通过。安装后逐项核对 489 个文件，其中 8 个为 Vault kit 资源。24 条 Service 库迁移匹配，三个数据库的完整性检查均为 `ok`。[本机隔离安装回执](evidence/t23-arm64-isolated-install-2c25555.json)

同一提交的托管构建 `45791673004` 提供了另一份 `arm64` 归档及原生控制器。下载后核对两者的摘要，以归档中的原生 SQLite 扩展为输入两次复现了托管清单。直接对下载的材料运行四项本机执行检查并签名。隔离初装、重复执行、首代次准备、公钥读回、489 个载荷文件核对及三库完整性均通过。[下载候选安装回执](evidence/t23-arm64-isolated-install-2c25555.json)

构建 `45791673004` 的 Apple Silicon 和 Intel 作业均通过。`node scripts/verify-hosted-candidates.mjs 45791673004 --require-controller` 从该作业独立下载两套候选并复验每套的 489 个载荷文件、原生 SQLite 扩展和原生控制器。Intel 归档 SHA-256 为 `fef12d9e65786ff3620d5b72fa0fadac5f15f0d5769ff04696175ad6019ba0cb`，控制器为 `x86_64`。Intel 产物仍需发布签名。

构建 `45802742032` 的 `arm64` 材料包含 `b70d436` 的原生控制器修复。下载后核对了归档与控制器的 SHA-256 及 Mach-O 架构。在目标 Mac 上两次复现托管清单，直接对下载材料运行四项回归并以一次性 Ed25519 密钥签名。签名包已独立复验，宿主信任登记及系统部署待执行。[新候选验签回执](evidence/t23-arm64-hosted-signing-b70d436.json)

同一份 `b70d436` 签名包在目标 MacBook Pro 的当前用户隔离目录通过初装、重复安装、首代次准备与仅凭公钥读回。安装后核对 489 个载荷文件和 24 条 Service 库迁移，三个数据库均通过 `integrity_check`。隔离演练结束时首代次尚未选定，系统域安装仍待 macOS 管理员认证。[隔离安装回执](evidence/t23-arm64-hosted-signing-b70d436.json)

在同一台 Mac 上另建隔离目录，使用同一份签名包签发并读回首代次选择记录。包内 Service 从所选代次启动，在本机回环地址访问首页和健康端点均返回 `200`，未登录的会话请求返回 `401`。排空后确认监听器和运行时均已关闭，活动请求与连接归零，再次读回同一代次。[隔离启动回执](evidence/t23-arm64-hosted-signing-b70d436.json)

2026-11-26，目标 MacBook Pro 在系统域安装同一份 `b70d436` 签名 `arm64` 包。初次暂存时 `umask` 将新控制器权限收为 `0500`，安装预览因此未通过。续装复验签名材料和控制器摘要，将控制器权限设为 `0555`。首次发布、重复执行、首代次准备及仅凭公钥读回均通过。新实例已准备首代次，系统作业启动、所有者登录、重启和升级待实测。[系统安装回执](evidence/t23-arm64-system-intake-b70d436.json)

同日，目标 MacBook Pro 选定首代次并启动 Service、Hub、Worker、两项监督作业和 Caddy。第一次切换未等旧作业结束，重试逐项确认退出后才替换宿主登记。锁定版本的 Hub 返回健康响应，Worker 建立监督连接。以登记证书访问回环 HTTPS 时，健康端点返回 `200`，匿名会话返回 `401`。旧验收实例的代次记录通过摘要复核。所有者通行密钥、重启、升级和卸载保留待实测。[系统启动回执](evidence/t23-arm64-system-intake-b70d436.json)

`patrick uninstall --preview --operation <id>` 读取可信宿主登记，校验与登记代次绑定的 launchd 清单。清单固定登记目录和文件的设备号、inode 与摘要。`--execute` 先领取签名操作，再由宿主控制器独占执行停机与写者隔离。确认登记作业均已退出后，只移除清单内的 plist，保留数据库、Vault 和共享凭据。`--readback` 返回签名回执。操作已领取但缺完成证据时返回结果未知，同一操作 ID 禁止重复执行。

[隔离准入测试](../../tests/admission/T23-uninstall.test.ts) 验证文件范围、停机门禁、同内容文件替换、并发领取与回执丢失。可信宿主入口用 `createDarwinUninstallEnrollment` 接入系统域控制器和私有回执目录。控制器复用停机的排空与锁顺序，在两把写者锁和安装租约内移除已登记的作业文件。终态签名中断后，同一操作可从已持久化的移除证明补记回执。目标 Mac 上仍需登记操作和完成卸载实测。

目标 Mac 下载 `eff5e23` 的托管 `arm64` 部署材料，复验归档和原生控制器摘要、488 个材料文件及原生 SQLite 的 Mach-O 架构。以下载的材料重跑四项安装与启动用例，全部通过。本机从同一源码快照构建两次，材料清单一致。与托管材料相比，唯一字节差异为本机编译的原生 SQLite 扩展。

本机复现包使用独立的 Ed25519 验收签名和固定摘要，复验通过 489 个载荷文件。错误公钥、错误包摘要及错误架构均被拒绝。新公钥待宿主登记，实际系统升级和数据保留待验收。[后继包验签回执](evidence/t23-arm64-successor-eff5e23.json)

提交 `f3b4938` 让 Service 关停回执等待所有已登记连接关闭。Apple Silicon 与 Intel 的托管构建 `45817626033` 均通过。独立下载复验核对了每个架构的 489 个归档文件、原生 SQLite 扩展和宿主控制器。两份归档待发布签名。[双架构下载回执](evidence/darwin-candidates-f3b4938.json)

提交 `da82b86` 为 Service 监督握手失败记录阶段、耗时和脱敏错误码。构建 `45855678842` 在 Apple Silicon 和 Intel 上均通过，包括独立 Service 账号及签名拒绝后无活动会话的回归。独立下载复验核对了每种架构的 489 个归档文件、原生 SQLite 扩展和宿主控制器。早期 Intel 失败这次未复现，目标 Mac 上的 Service 启动仍待排查。[双架构下载回执](evidence/darwin-candidates-da82b86.json)

2026-11-27，目标 MacBook Pro 从同一源码快照复现两次 `da82b86` 的 `arm64` 部署材料，清单摘要一致。本机 Ed25519 验收签名包与验签配置已保存到用户验收目录。独立复验通过 489 个载荷文件，错误公钥、包摘要或架构均被拒绝。宿主公钥登记、系统升级和重启验收仍待完成。[签名候选回执](evidence/t23-arm64-signing-da82b86.json)

目标 MacBook Pro 用当前系统安装所用的 `b70d436` 签名包（`3c04b3c9d487bd551e6bd52c8c61e68a3093d6e0d8e886955c3fe2782ecb0df5`）和拟升级的 `da82b86` 签名包（`ce206624c4ab727b4560fe98fa3a68afd56efd84ef45d86b54b0d3a9b6e8ef33`）在临时安装根运行 `T23-lifecycle-generation.test.ts` 中的升级用例。8 项通过，26 项不在本次筛选范围。用例核对后继包替换拦截、代次切换、应答丢失后读回、重放和升级后新增记录保留。目标机系统域的升级、重启及卸载保留仍待实测。

构建 `45861869252` 的 Apple Silicon 和 Intel 作业各完成两次原生构建及四项签名前场景。两套材料从同一提交 `47d3a6a` 下载，合计复核 978 个文件。签名主机使用专用 Ed25519 验收签名签出两份包，复算签名、包摘要和架构。公钥、摘要或架构不符均被拒绝。两份包等待目标机公钥登记与准入。[双架构签名回执](evidence/t23-signed-darwin-47d3a6a.json)

在目标 MacBook Pro 的隔离目录使用 `b70d436` 与 `47d3a6a` 的签名 `arm64` 包重跑升级用例，8 项通过。测试覆盖后继包替换拒绝、代次切换、应答丢失后读回及切换后新增记录保留。

系统域的 Service 日志定位到握手期间打开 `/dev/fd/3` 时返回 `EACCES`。Service 现在直接接管并核对控制器交付的套接字。Darwin 回归使用实际继承的套接字，模拟路径打开被拒，验证握手挑战仍能送达。

2026-11-27，修复版 `d7f1043` 的 `arm64` 验收签名包通过目标 MacBook Pro 系统域初装、重复安装、首代次准备及签名回执读回。启用新实例时复核了旧实例的代次指针。launchd 停启后六个作业均变更 PID，Service UID 仍为 `402`，两个代次指针的摘要一致。Hub 健康检查和 Worker 通信通过，登记证书下的回环 HTTPS 健康端点返回 `200`，匿名会话返回 `401`。所有者通行密钥、整机重启、正式数据升级及卸载保留待验收。[系统验收回执](evidence/t23-arm64-system-intake-d7f1043.json)

2026-11-30，目标 MacBook Pro 使用 `68713bad` 的 `arm64` 归档材料通过两项临时安装测试，覆盖签名包初始化 Hub、从已确认代次启动以及持有写者锁直至退出。系统实例仍登记 `d7f1043`，Service 和 Hub 的最近退出码均为 `1`，launchd 已安排重试。读取两份系统错误日志需要 macOS 管理员认证。新版系统实例及同提交的 `x64` 包仍待验证。[本机签名恢复记录](recovery-report.md#可信操作与写者准入)

同日，提交 `cc454375` 的 Apple Silicon 和 Intel 构建 `46439920364` 均通过。下载后独立核对每个架构的 489 个载荷文件、原生 SQLite 扩展和宿主控制器。使用一次性本机演练密钥签出的两份包通过联合验签，`arm64` 验签拒绝错误公钥、包摘要和架构。签名 `arm64` 包进入临时代次后，19 项恢复测试全部通过，确认后续撤回重放、Hub 卡片索引、零外写及飞书待重授权。停机核验和只读对账使用注入端口。系统域实机验收与正式发布签名待完成。[双架构及隔离恢复回执](evidence/t23-signed-darwin-cc454375.json)

2026-12-01，提交 `30f90f28` 的 Apple Silicon 和 Intel 构建 `46458336586` 均通过。两份下载归档各独立核对 489 个文件、SQLite 原生扩展和宿主控制器，待签清单摘要与各自作业日志一致。使用一次性演练密钥签出的两份包通过联合验签，错签名方、错包摘要和错架构均被拒绝。同一提交另在本机原生 `arm64` 构建两次，清单一致，四项执行场景通过。[双架构演练回执](evidence/t23-signed-darwin-30f90f28.json)

使用上述演练签名的 `arm64` 包完成隔离恢复和安装版 Vault 后台采集回归，共 24 项通过，覆盖后继代次、较新撤回、Hub 卡片索引、零外写及飞书待重授权。首次将临时根放在 `wheel` 组下，夹具写者文件的组与登记不符，写者围栏按预期拒绝。改用当前账号默认临时目录后通过。目标 Mac 的系统实例仍为 `d7f1043`，Service 和 Hub 均反复以退出码 `1` 退出。正式验收仍需读取系统日志、完成已安装实例的恢复和生命周期验证，并核对正式签名。[回执](evidence/t23-signed-darwin-30f90f28.json)

同日，提交 `2b11aad5` 的双架构作业通过。下载后分别复核了 489 个载荷文件、SQLite 原生扩展、宿主控制器和四项签名前执行回执。两个候选使用本机新建的专用 Ed25519 发布密钥签出。重新读取留存的两个包后，使用独立读回的公钥联合验签，拒绝错误公钥和互换架构。后续验收须引用回执中的同一对签名包摘要。[双架构签名回执](evidence/t23-signed-darwin-2b11aad5.json)

管理员检查确认当前系统作业仍使用 `d7f1043`。Service 记录 `INSTALLED_SERVICE_SUPERVISOR_PROTOCOL_INVALID`，Hub 在重开 `/dev/fd/3` 时返回 `EACCES`。签名候选已包含对 Hub 和 Worker 继承套接字的修复。使用管理员拥有的临时目录和同一签名 `arm64` 包重跑系统域初装，1 项通过，核对独立 Service 账号、写者围栏和 Worker 回执。

登记实例的 APFS 设备号已变化，inode 和创建时间与原登记相符。使用复核过的原生控制器读取的 APFS 卷 UUID 与系统读数一致，按原签名读回 `first-generation`。将已验签的 `arm64` 包暂存到该实例后，从 schema 1 到 schema 1 的升级预览通过。写者围栏预检返回 `INSTALLED_SERVICE_DRAIN_REQUIRED`。受保护的会话记录与当前选择相符，写入时间为 2026-11-27 02:57:24 UTC，早于 2026-11-30 10:02:43 UTC 的整机启动。原代次继续保留，实际排空、激活与重启验收仍待完成。[宿主预检回执](evidence/t23-signed-darwin-2b11aad5.json)

提交 `bf89e52c` 的生命周期修复通过 Apple Silicon 和 Intel 候选构建。下载后每份归档独立核验 489 个文件及原生控制器。两份包用本机演练密钥签出并通过联合验签。`arm64` 归档的角色与 Vault 回归通过 37 项，使用签名包运行的恢复、代次与 Vault 回归通过 80 项。正式签名和已安装实例的验收仍待完成。[候选构建](https://github.com/AlphaStrategyAI/PAtrick/actions/runs/46575362396)

以独立分发的 Node 26.13.0 执行 `npm run test:admission -- --maxWorkers 2`，645 项通过，108 项条件跳过。同一工具链用签名候选重跑 `test:recovery`，403 项通过。首次准入使用 Homebrew Node，复制后的二进制缺少相对路径下的 `libnode`，导致两项登记测试中止，另有三项高并发用例超时。使用可迁移的 Node 和两并发后，原失败用例均通过。

升级控制器可为精确操作登记 `upgradeCutReadbacks`。`patrick upgrade --readback --release <sha256> --operation <id>` 在 Service 停止后核验未完成的签名升级认领、已签名 RecoverySet、两库和本地应答库。`readContinuousFence` 从独立控制方读回封闭证明，绑定安装实例、源代次和选择摘要、候选摘要、升级计划和认领、备份操作及围栏 epoch。控制方须记录围栏持续状态并使原 epoch 在失效后永久不可用。读回在文件核验前后检查同一认领和围栏证明。`UPGRADE_CUT_VERIFIED` 保留 `uncertain`，候选迁移、切换和启动须取得各自的完成证据。

`upgradeReleaseOperations` 为同一操作登记发布能力。`patrick upgrade --execute --release <sha256> --operation <id>` 持有本地写者锁，复验当前代次、签名候选、升级计划和维护切点，将候选发布到 `releases/<sha256>`。控制器同步两个父目录后，将绑定认领、围栏和发布目录标识的回执写入受保护的 `staging` 目录。`--readback` 只在复验回执和候选树后返回 `UPGRADE_RELEASE_PUBLISHED`。候选可见但回执缺失时返回 `UPGRADE_RELEASE_INTERRUPTED`，获准重试可复验并补写回执。若同一操作也登记了切点或日志读回，三者须引用同一套登记对象。候选发布后升级状态仍为 `uncertain`，`current` 继续指向原代次。

`patrick upgrade --prepare-generation --release <sha256> --operation <id>` 核对发布回执，在写者锁内将 RecoverySet 中登记的 Service、Hub、Answers 快照和附带资源复制到 `staging/.upgrade-<id>.data`，逐项核对路径、字节数、SHA-256 和围栏。随后用候选包签名清单中的 SQL 迁移 Service 数据库的独立副本，比对迁移历史、完整性和原有表数据，持久化回执并发布到 `staging/.upgrade-<id>.service`。同操作可重验已发布的副本，或续跑可核验的 `.service.partial`。缺少完整回执或核验失败时保留现场供检查。

原生 Autoloop Hub 的升级会核对快照结构和迁移后 Service 的 `hub_observer` 水位。控制器使用候选包内经摘要锁定的 Hub 内核，在临时数据库顺序回放事实，对照已暂存的投影、引用、待转发记录和水位。Answers 检查交接清单中登记的快照，核对表结构、答复内容和答复事件标识。全部通过后返回 `uncertain / UPGRADE_HUB_REPLAYED`。旧版 Hub 支持到 `uncertain / UPGRADE_SERVICE_MIGRATED`。其余契约回放、灰度验证和签名代次选择待验收。

目标 MacBook Pro 上的 `d337d3b3` 候选完成两次一致的 `arm64` 构建和四项签名前场景。隔离验收公钥验证了候选，验签拒绝错误公钥、包摘要和架构。使用 `d7f1043` 作为前序版本重跑三项升级测试，核对了 Hub 投影回放、拒绝不一致的投影和空事实日志，以及原数据与当前代次指针保留。系统域验收仍待完成。[隔离验收回执](evidence/t23-arm64-upgrade-replay-d337d3b3.json)

构建 `45945947843` 的 Apple Silicon 和 Intel 作业均通过。独立下载复验核对了每种架构的 489 个部署文件、原生 SQLite 扩展和宿主控制器。[双架构下载回执](evidence/darwin-candidates-d337d3b3.json)

升级准备以只读方式对账迁移后 Service 的已核验应答回执和 RecoverySet 的本地 Answers 库。控制器核对回执与意图的账号、资料域、问题、工作代次和答复内容，再用事件标识确认实际落库的答复。若历史回执采用另一张卡的同文答复，需有意图中持久化的相同事件标识。任何一项对账失败都会中止准备。未决应答等待后续恢复流程处理。

构建器根据 esbuild 的导出元数据在候选入口追加能力标记。控制器复验入口的签名摘要后读取标记。此前的候选仍可返回 `uncertain / UPGRADE_HUB_REPLAYED`。支持回放的候选在 Hub 核验通过后，以暂存目录中的合成 Service 和 Answers 数据库运行自身的 `recoverAnswer`。子进程使用 Node 的权限限制，原生 SQLite 扩展沿用候选签名的信任边界。控制器复核回放前后的写者围栏和备份证据。同一输入在合成写者获准后应生成一条已核验回执。撤销该许可后只补写一条审计回执，重试读回同一回执，续办记录和已核验应答事件均为零。通过时返回 `uncertain / UPGRADE_ANSWER_REPLAYED`。研究任务灰度和签名切换仍需验证。

`patrick upgrade --prepare-generation` 返回 `upgradePreparationSha256`。控制器将准备回执保存在私有暂存目录，绑定源代次选择、冻结切点、候选包、目标代次、迁移回执及已通过的回放阶段。重试时控制器重新核对切点和暂存结果，回执内容不一致时拒绝准备。选择签名和写者准入仍需各自的授权。

提交 `d2a6d41f` 的 Apple Silicon 和 Intel 原生作业均通过。独立下载核对了每种架构的 489 个载荷文件、原生 SQLite 扩展和宿主控制器。[双架构构建](https://github.com/AlphaStrategyAI/PAtrick/actions/runs/45958678497)

支持研究任务灰度的候选包在答复回放后，使用候选入口和独立合成数据库向本地模拟 Hub 派工。首次响应丢失后重放同一事件，核对只保留一个工作代次、一份判断依据和一份 Hub 回执。写者许可发放前和撤回后均拒绝新派工。通过时灰度回执记录 `research-canary-passed` 并保留已有的答复回执，CLI 返回 `uncertain / UPGRADE_RESEARCH_CANARY_PASSED`。后继数据发布、签名代次切换和实机启动待验收。

目标 MacBook Pro 对干净提交 `d4224c5b` 完成两次原生 `arm64` 构建、四项签名前场景和隔离验签。使用 `d7f1043` 前序包重跑升级准备，确认灰度回执、旧答复回执和源代次指针。系统域安装待验收。[隔离验收回执](evidence/t23-arm64-research-canary-d4224c5b.json)

`patrick upgrade --publish-generation --release <sha256> --operation <id>` 完成灰度后，在 Service 和 Hub 写者围栏内暂存并发布 `data/<generationId>`。三库取自已核验的迁移结果和维护快照。同机凭据、Hub 主密钥、Blob 和投影从已停止代次复制，按新代次角色账号设置权限。控制器核对文件摘要、库内 Blob 引用和私有发布回执。暂存复制中断后，控制器用留存的操作登记重新核对切点和资源，再重试。CLI 返回 `uncertain / UPGRADE_GENERATION_PUBLISHED` 及 `upgradeGenerationSha256`。签名切换仍是独立步骤。

`patrick upgrade --select-generation --release <sha256> --operation <id>` 使用受保护的 CLI 入口。控制器登记后继代次、两个回执摘要和安装实例的选择签名器，由维护控制方在提交期间持有同一冻结 epoch。控制器在同一写者围栏和安装根租约内复核切点、准备回执和发布数据。独立签名的选择证明绑定原格式的选择记录与两个回执。重复请求核验签名历史及选择证明。`UPGRADE_GENERATION_SELECTED` 确认指针切换，后续仍需核验各角色启动和写者准入。

构建 `45970619001` 的 Apple Silicon 和 Intel 作业均通过。独立下载复验核对了每种架构的 489 个部署文件、原生 SQLite 扩展和宿主控制器。[双架构下载回执](evidence/darwin-candidates-a5fff534.json)

目标 MacBook Pro 用本地验收 Ed25519 密钥签出 `a5fff534` 的双架构包。`node scripts/verify-signed-darwin-assets.mjs` 用同一份配对验收文件复验两份包并通过，错签名方、错包摘要和交换架构均被拒绝。[双架构签名回执](evidence/t23-signed-darwin-a5fff534.json)

用系统安装所用的 `d7f1043` 签名包作前序、托管签出的 `a5fff534` 签名包作后继，在目标 MacBook Pro 重跑升级用例。5 项切点故障变体均通过，覆盖发布候选、冻结切点、Hub 投影回放、应答对账、研究任务灰度、后继数据发布和签名代次切换。旧代次指针和原数据保持不变。

2026-11-27，目标 MacBook Pro 用 `d7f1043` 和带能力标记的 `arm64` 签名候选重跑三项隔离升级用例，均通过。后继包由固定工作快照构建两次，使用一次性验收公钥核对 489 个文件。包摘要为 `2a3fa411731ed01537d5741b1ae533907a761564b0214683a675c8c0e8e6337a`。测试覆盖回放结果、异常 Hub 数据拒绝和旧代次保留。系统域升级待验收。

目标 MacBook Pro 从干净提交 `4814ad80` 两次构建一致的 `arm64` 材料，通过四项签名前用例并用隔离 Ed25519 密钥验签。升级用例分别提供一致和内容不一致的已签名快照。前者通过回放，后者两次尝试均未进入切换。两项用例均验证源代次保留。[应答对账验收回执](evidence/t23-arm64-answer-reconciliation-4814ad80.json)

构建 `45930143177` 的 Apple Silicon 和 Intel 作业均通过。独立下载复核了每套归档中的 489 个部署文件、原生 SQLite 扩展和控制器。用本机生成的 `arm64` 验收包与托管材料生成的 `x64` 验收包对同一提交执行联合验签，两份包均通过。当前目标机的 `arm64` 包拒绝错误公钥、包摘要及 Intel 架构预期。系统验收库尚无 `personal` 域的写者登记，所有者首次登记口令依赖该写入准入。[验签与实机回执](evidence/t23-arm64-system-intake-d7f1043.json)

2026-11-26，目标 MacBook Pro 使用所有者确认的 Ed25519 公钥，在 `/Library/Application Support/PAtrick/t23-acceptance` 安装 `2c25555` 的托管 `arm64` 签名包。首次预览拦下了一次模式为 `0500` 的控制器。复验控制器摘要并校正为 `0555` 后，发布、重试、首代次准备及公钥读回均通过。Caddy、Service、Hub 与 Worker 已分配独立本机账号。首代次选择、三服务启动和所有者登录仍待验收。[系统目录初装回执](evidence/t23-arm64-system-intake-2c25555.json)

目标 Mac 使用 `df814e2` 与 `ac7fe49` 的已签名 `arm64` 包完成隔离代次切换。两个包均登记 schema 1。切换后写入一条合成 SQLite 记录，复核了应答丢失后的读回、同操作重试、旧代次切回拒绝与新记录保留。另验证了切换后两个目录同步故障的恢复。此次使用临时安装根与合成数据库，正式实例的备份、迁移、主机重启与卸载保留待验收。

2026-11-25，T23 本机执行构建、宿主登记和角色准入测试，79 项通过，3 项跳过。登记函数进入现有共享运行时模块后，签名归档验证通过。本机另外用锁定版 Hub 通过 4 项已签名部署准入，覆盖包内初始化、启动、关停和写者锁。复核 Mac Pro 时，SSH 主机指纹匹配，现有账户的公钥认证被拒绝。实机验收还需要可登录的账户和可信发布签名入口。

构建 `45525886907` 为提交 `ebaa243` 生成 Apple Silicon 和 Intel 未签名候选。两种架构的系统域 `launchd` 测试均验证了 Hub 跨 UID 的对端认证及错误身份拒绝。独立下载核对了每份归档的 481 个载荷文件、源码清单、控制器及 SQLite 扩展的摘要和架构。[双架构下载回执](evidence/darwin-candidates-2026-11-25-ebaa243.json)

首次安装预览可登记独立 Hub 的 UID 和 GID。安装器核对系统账户和监督作业的组，并将数字身份纳入签名批准所绑定的计划。准备代次时，只有 Hub 目录和数据库归该账户所有。签名记录落盘并发布代次目录后，该组获得目录穿越权限。重试按原签名记录和物理文件重新核对。双架构 CI 使用系统测试账户验证文件属主、权限和重复准备操作。

独立 Hub 安装时，签名发布树的根、`runtime` 和 `runtime/autoloop-hub` 各级源码目录由安装控制器持有。登记组获得 `0710` 目录穿越权限，签名文件的模式和内容按清单复验。发布读回和代次选择均核对这些目录的组和权限。目标宿主在登记时为同一组配置安装根、`releases` 及 `data` 的穿越权限。控制器持有 `runtime/hub-control`，该目录使用登记组和 `0750` 权限，供 Hub 监听规则变更。规则文件和写者锁按各自的登记权限检查。

构建 `45536318420` 为提交 `13a58c5` 生成 Apple Silicon 和 Intel 未签名候选。两个作业均实测以独立 UID 启动 Hub、读回健康状态、在运行期间阻止重选代次，并在停止后确认写者锁释放。下载后复验两套包各自的 481 个载荷文件、原生控制器和 SQLite 扩展。Mac Pro 的正式签名安装与重启待实测。[双架构下载回执](evidence/darwin-candidates-2026-11-25-13a58c5.json)

构建 `45530047120` 为提交 `964f49b` 生成 Apple Silicon 和 Intel 未签名候选。两个作业均通过独立 Hub UID 登记及首次安装的 CI 回归。下载复验核对了每份归档中的 481 个载荷文件、源码候选、原生控制器和 SQLite 扩展。Mac Pro 实机验收仍需可登录账号和可信发布签名。[双架构下载回执](evidence/darwin-candidates-2026-11-25-964f49b.json)

安装预览收到 `hubSupervisorGid` 时，会渲染 `com.patrick.autoloop-hub-supervisor` 并将其纳入预览摘要。此系统域作业由套接字连接触发，监听器归 root 和已登记的 Hub 组所有。宿主仍负责建立受保护的入口和组登记。

本机准入以测试宿主登记从 `run-role hub` 启动已选择的签名包。`runInstalledHubRole` 处理 `SIGTERM` 和 `SIGINT`，等待子进程退出和角色租约释放。准入用例验证启动中断、正常关停、子进程异常退出，以及控制器被强杀后写者锁继续阻止代次切换。Mac Pro 的 root 登记、独立账号访问权限和三个 launchd 作业的生命周期需要在生产配置下验证。

提交 `6e3a199` 的构建 `45504186987` 在 Apple Silicon 和 Intel 上通过候选构建与原生控制器准入。该构建早于本机的 Hub 关停回归。

构建 `45507203407` 的 Apple Silicon 准入通过，Intel 初次安装与 Hub 启动取消用例超时。Hub 现在在进入代次读取和验包阶段时检查停止信号。回归在归档尚未读取时发送 `SIGINT`，核对进程正常退出且写者锁可用。归档安装和角色启动用例采用独立的测试时限，运行时的关停时限保持原值。

构建 `45509660556` 为提交 `8fa9144` 生成 Apple Silicon 和 Intel 未签名候选。两种架构均通过归档 Hub 初始化、启动取消、写者锁以及 service 与 worker 前台关停回归。下载后独立核对了每份归档的 481 个载荷文件、源码候选及清单摘要，以及 SQLite 原生模块架构。[双架构下载回执](evidence/darwin-candidates-2026-11-25-8fa9144.json)

构建 `45510068726` 为提交 `408c04a` 生成两种架构的未签名候选。两种架构均通过原生控制器的重复 UID 拒绝回归及归档安装和关停测试。下载后逐份核对了 481 个载荷文件、源码候选及清单摘要和 SQLite 原生模块架构。[双架构下载回执](evidence/darwin-candidates-2026-11-25-408c04a.json)

构建 `45512953968` 为提交 `9d43258` 生成两种架构的未签名候选与生产配置的原生控制器。两个构建作业均通过。以 `--require-controller` 重新下载并核对控制器 SHA-256、字节数和 Mach-O 架构，同时复验各自归档中的 481 个载荷文件。正式签名、生产角色接线及 Mac Pro 安装、重启和升级仍待验收。[双架构下载回执](evidence/darwin-candidates-2026-11-25-9d43258.json)

构建 `45516398475` 为提交 `efae1a0` 生成两种架构的未签名候选。两个构建作业均通过。独立下载复验核对了支持 `check-role-peer` 的控制器摘要、字节数和 Mach-O 架构，以及每份归档中的 481 个载荷文件。[双架构下载回执](evidence/darwin-candidates-2026-11-25-efae1a0.json)

构建 `45517817809` 为提交 `46888f4` 生成 Apple Silicon 和 Intel 未签名候选。两种架构均通过打包后的 Hub 监督连接、停止及断连释放写者锁回归。独立下载后核对每份归档中的 481 个载荷文件、原生控制器和 SQLite 扩展的摘要与架构。Mac Pro 上的生产账号和签名包验收待完成。[双架构下载回执](evidence/darwin-candidates-2026-11-25-46888f4.json)

构建 `45520922240` 为提交 `5313af4` 生成两种架构的未签名候选。两个作业均通过，独立下载核对了每份归档的 481 个载荷文件、原生控制器和 SQLite 扩展的摘要与架构。[双架构下载回执](evidence/darwin-candidates-2026-11-25-5313af4.json)
