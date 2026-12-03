# T22 RecoverySet 与隔离恢复记录

目标部署在一台已登记的 Mac 上原生运行，签名 RecoverySet 仅保存在本机（`local_only`），供同机恢复。登记实例已完成停机围栏内的签名备份和隔离演练。恢复代次启用、较新撤回及原稿保全和重启准入仍待实测。[实机备份与演练回执](evidence/t22-installed-backup-drill-2026-12-03.json) · [恢复与升级](恢复与升级.md)

## 2026-12-03 登记实例备份与隔离恢复

用已读回的签名停机回执确认六项 `launchd` 作业均已卸载。持有 Service 与 Hub 写者锁和安装租约，保全原三库。按已锁定的 Autoloop 内核核对 Hub 的四条事实及投影，再将 Service 的 Hub 观察水位从 0 补齐至 4。签名 RecoverySet 包含同一冻结切面上的 Service、Hub 和本地答复交接。备份操作在独立进程中验签读回，同一清单摘要通过复核。[实机停机回执](evidence/t23-installed-stop-d35a50c2.json) · [备份与演练回执](evidence/t22-installed-backup-drill-2026-12-03.json)

`patrick restore --mode drill` 使用该签名集合，在本机独立目录完成恢复和只读对账。独立进程读回 `RECOVERY_COMPLETED`、`externalWrites=0` 和约 1.30 秒的演练耗时。原 `first-generation` 选择一致。该实例的撤回水位为 0，尚无登记 Vault。非空撤回链、较新原稿保全及实际恢复代次启用仍待实测。[签名演练回执](evidence/t22-installed-backup-drill-2026-12-03.json)

## 已实现的本地行为

`createRecoveryBackup(...).captureRecoverySet(scope)` 在已核验的冻结切面内将未决效果记为 `uncertain`，用 SQLite 原生 `backup()` 分别导出服务库和 Hub 库，核对前后水位、快照水位、schema 历史与 SQLite 完整性，再捕获显式登记的 Vault、blob、持久交接、vault-kit 和版本锁资源。人工稿、附件、编辑基线/意图/回执、冲突、咨询、渠道、委托、评测与业务关联包含在数据库及登记资源中。缺 blob、缺 Vault 或本地撤回链未完整保护时，在签名清单中记录缺口。

RecoverySet 使用可信宿主登记的签名端口签出 manifest。恢复验证签名、严格字段、文件相对路径、哈希、长度、版本锁和两库水位。拒绝符号链接和路径穿越，恢复复制后的文件再次核对哈希。完成校验前目录保持 pending，目录和文件权限分别限制为 `0700` 和 `0600`。

两库为整体快照，scope 必须列出其中所有实际资料域。若共享库含 `company` 数据而 scope 只含 `personal`，捕获会拒绝。资源根由可信宿主配置登记。主机使用原生 Autoloop Hub 时，须组合锁定版本的 `readPinnedAutoloopRecoveryDatabase` 核对 schema、事实和投影水位，并在激活前重建及核验原生 Hub 投影。

`0023_recovery.sql` 在原撤回事务内将撤回列为待保护并关闭相应资料域的门禁。本地 `createRecoveryWithdrawalJournal(...).protectPending` 将待保护项按序加入 `recovery_withdrawal_log` 哈希链，逐项原子落账并移除对应待处理项。落账完成后域保持 `blocked`，等待可信准入。恢复在隔离服务库中核对完整链、原撤回事务、签名水位及待保护项。

`createRecoveryRestorer(...).restoreRecoverySet(setId, 'drill')` 在独立目录中恢复，按已登记的只读端口对账和重建投影。每个 Vault 按登记身份和物理根校验，多个 Vault 分别映射到隔离目录。遇到不同原稿时保留幸存原稿，旧备份稿留在 `conflicts`，幸存源目录保持原样。

恢复后的 Vault 状态为 `not_connected`，来源暂停且移除凭据引用，旧 Web 会话、挑战、bootstrap ticket、派工授权和飞书配对/测试失效。飞书进入 `requires_reauthorization` / `disabled`，轮换 `channel_incarnation`，隔离未决通知。阶段回执记录计时、冲突和逐域阻挡原因。演练保持资料域 `blocked` 且 `external_writes=0`，已配置的对账端口只读外部系统。

### 可信操作与写者准入

`createRecoveryOperations` 的 `reserve/run/read` 绑定稳定操作 ID 和可信目标。备份和隔离演练的结果读回核对签名回执和实际 manifest 摘要。持久 claim 后无可核验终态时，内部结果为 `running_or_uncertain`，CLI 返回 `uncertain`，用同一操作 ID 读回并对账。T03/T17 的 `start_restore` 和 `patrick restore` 均固定为 `drill`。CLI 拒绝 `--mode activate`。

恢复库的 `activate` 需要可信宿主提供 `localWriter.verifyStopped`、只读对账及 `activation.enableDomain` 端口。`verifyStopped` 在持有本机写者围栏时读回旧写者状态及原数据代次的 `readLocalWithdrawalJournal`，直到发布准入后才释放围栏。库验证备份的签名撤回链是当前链的前缀，并将后续撤回重放到隔离库，再重建投影。撤回链未确认、存在待保护项或撤回重放失败时保持关闭。库核验较新原稿保全和未决效果后，登记关闭的激活代次，再通过端口核验新 epoch、凭据范围和运行时门禁。最终提交前再核对旧写者停机及当前撤回水位，并在同一事务内核对隔离两库切面、撤回和门禁。

`createLocalWriterAdmissionController` 和 `createLocalRecoveryRuntime` 提供单机连接级准入。受监督的已安装 Service 固定按登记资料域和本机设备身份接入后者；测试配置仍可注入独立准入。正常首次启动可建立缺失门禁，再次启动沿用有效 `open` 门禁及原 epoch。标准或证据撤回在同一事务内写入本地哈希链；落账失败时保留撤回事实并继续关闭该域。闭锁、无效身份或有待保护撤回的域继续关闭。`witness_revision=local:<activationId>` 是激活记录的本机标识。已安装服务的进程 fencing 和数据代次启用需要独立的本机观察回执。

可信宿主入口 `runInstalledRecovery` 在同一安装租约内持有登记的 Service 和 Hub 写者锁。它从当前签名选择对应的 Service 库及 WAL 建立私有读回副本，保留原库文件。隔离库通过全部资料域准入后，控制器检验未使用的后继代次，并复用签名选择记录切换本机指针。恢复原生 Autoloop Hub 时，控制器核验后继 `master.key` 与源密钥一致且登记 Hub UID/GID 能读取后继密钥，随后注册 `card_hash` 并核验 Hub 完整性和卡片索引。两代没有密钥时，源与恢复库均须没有 Hub 事实及卡片投影，且登记 Hub 账号须能在后继目录创建密钥。停机证明和恢复文件在选择落盘前最后复核。控制器测试使用临时代次和注入的只读对账，签名包用例另通过发行包入口验证安装代次选择。已安装服务的实际停机、fencing 和重启准入仍需独立观察。[控制器测试](../../tests/recovery/T22-installed-generation.test.ts)

2026-11-30，`00981308` 的 `arm64` 部署材料两次构建清单一致，解包复验和四项运行场景通过。一次性本机验收密钥签出的包摘要为 `e60e2f43106e5ff553b20e9bd373cf6a773cbcff91d3cb3e481cbc541a464646`，清单摘要为 `11c98111470aa842b14a411333e898559758dda9c7f6420ebfd6925246b0c45b`。T22 代次测试通过 19 项。签名包内的 `runtime/cli.mjs` 在当前用户的临时登记中首次选择恢复代次，再以同一操作 ID 读回。测试用锁定的 Hub 内核重放事实并核对投影和卡片索引，同时核对后续撤回、零外写和飞书重授权状态。停机证明和只读对账仍由测试提供。

2026-12-01，登记的 Mac 使用 `2b11aad5` 的发布签名 `arm64` 包重跑 `T22-installed-generation.test.ts` 和 `T22-single-host-acceptance.test.ts`，通过 21 项。包内 `runInstalledRecovery` 在临时代次重放较新撤回、核验原生 Hub 卡片索引并读回同一签名选择，确认零外写及飞书待重授权。系统实例仍等待旧 Service 会话的排空核验。写者围栏的预检返回 `INSTALLED_SERVICE_DRAIN_REQUIRED`。[签名包与宿主预检](evidence/t23-signed-darwin-2b11aad5.json)

### 本人核定导入

本地备份不可用时，可信宿主可在本人认证后调用 `createOwnerRecoveryImporter(...).importSurvivors(input)`，逐域核定明确批准的幸存文件。导入使用新 epoch，核对字节及摘要，由 `recovery_import_objects` 保存清单。已完成且身份及不可变请求匹配时可读回原回执。失败保持 `blocked`，成功状态为 `imported`，后续写入仍需新的准入。导入过程不自动重发外部效果。

## 2026-11-30 单机夹具验证

`d2135223` 的 `T22-single-host-acceptance.test.ts` 于 2026-11-30 09:18:39.708 UTC 在 Mac（macOS 27.2.1 / 26B131 / arm64 / Node v26.13.1 / SQLite 3.53.2）开始运行。夹具使用临时目录、`profile: 'test'` 的临时主机登记、真实 SQLite 和 Vault 文件，以及测试签名密钥。冻结、旧写者停机核验、只读对账和运行时启用由注入端口提供。备份与演练直接调用签名恢复操作，`doctor` 通过进程内 `createRuntimeCli` 读回。[单机恢复回执](evidence/t22-single-host-recovery-2026-11-30.json)

- **本地备份与读回**。`personal` 域的合成业务事实和 Vault 文件写入临时库与目录。备份前撤回落账到 `seq=1`，签名 RecoverySet 为 `local_only`、`recoverable=true`。备份耗时 121 ms，`doctor` 的 `recovery_backup` 为 `ready`。
- **隔离演练**。耗时约 87.6 ms，`externalWrites=0`，`doctor` 的 `recovery_drill` 为 `ready`。资料域仍为 `blocked`，原因包含 `drill_mode`、`reconciliation_incomplete` 和 `read_only_replay_ports_unavailable`。保留较新和新增原稿，记录一项旧稿冲突。隔离库撤销旧会话、暂停来源并轮换飞书 incarnation，原夹具库的会话保持有效。保留事实仍可用，撤回事实维持 `withdrawn`，未决咨询保留，不确定通知隔离。
- **激活负例**。旧写者停机核验返回否（`local_writer_not_stopped`）、本地链不完整（`withdrawal_chain_incomplete:personal`）或通知对账未确认（`notification_intents_unconfirmed:notif-uncertain`）时均为 `blocked`，`externalWrites=0`。链不完整的 RecoverySet 标为 `recoverable=false`。
- **夹具激活与连接级准入**。在注入端口确认停机、逐项对账并返回启用确认后，隔离库的 `activate` 耗时约 105.8 ms，域为 `open` 且 `externalWrites=0`。同一测试进程用 `createInstalledService` 和 `createLocalRecoveryRuntime` 打开恢复库，复用激活 epoch 及 `local:<activationId>`，签发测试 owner bootstrap ticket。较新原稿保留，不确定通知对账为 `superseded`，飞书仍为 `requires_reauthorization`。

回执中的耗时仅覆盖夹具。已安装实例仍需单独核验真实冻结和 fencing、launchd 停启与恢复数据代次启用、实际 Hub/外部效果对账，以及整机重启后的准入。实际恢复计时需从该实例的维护和恢复流程取得。

同日提交 `45f3423c` 的报告另载当时的回归结果：`npm run test:recovery` 为 16 个文件、379 项通过，`npm run lint` 和 `npm run typecheck`（含 `@patrick/web`）退出 0。这些结果记录在该提交的报告中。

## 2026-11-24 至 25 日的旧方案验证

2026-11-27 确定单机范围，2026-11-30 的 `0e37d4db` 移除了远程 mTLS 见证、跨机 CAS 切换、独立远程撤回日志和 restic 离机备份端口。旧实现和原报告可按下列历史提交追溯。

- **2026-11-24，`94d8d3f1`**。旧 `createResticRecoveryBackup` 使用注入的命令 runner，覆盖签名 manifest、文件清单、哈希读回和独立 `off-host-receipt.json`。当时的 manifest 保留 `local_only`，真实离机目标、restic 二进制和密钥恢复未验收。
- **2026-11-25，`27cc5df0`**。旧 `scripts/recovery-witness.mjs` 的本机 mTLS 测试覆盖域和写者权限、双候选竞争、CAS 响应丢失、独立进程重启，以及缺失状态、不安全权限和符号链接拒绝。当时 385 项恢复测试通过，lint 和类型检查通过。
- **2026-11-25，`ced990aa`、`2495c231`**。旧独立撤回日志的本机 mTLS 演练在签名备份后补齐 18 条撤回，飞书须重新授权，外部写入为零。当时分别记录 386 和 389 项恢复测试通过，覆盖日志中断重试、拒绝替换副本和旧表迁移。当时的正式主机交接、真实 fencing 和有序交接 RPO/RTO 未验收。

## 早期开发与回归记录

### 2026-11-17 恢复库验证（`f6c4855a`）

2026-11-17 16:55:08 CST 开始的定向检查中，`npm exec -- vitest run tests/recovery/T22.test.ts` 通过 16/16，用时 3.02 秒。`npm exec -- tsc --noEmit` 及恢复目录和测试文件的 ESLint 均退出 0。冻结的 `0023_recovery.sql` SHA-256 为 `180e72b7b4c1a8ef3a580850b827104a3e5e290ed68dbc784cb339b657e819f2`，当时的控制器交接路径为 `/private/tmp/patrick-plan-continuation-20261117/T22-architecture.md`。

此前表/迁移清单兼容失败已修复：T02 包含新 network/recovery 表，六处精确迁移清单包含 0024。历史候选在允许本机 loopback 和测试进程树访问后通过 54 个文件、629 项单元/契约/集成/恢复测试，并通过 T00、全库 lint、工作区与 Web 类型检查及 Web 生产构建；这些结果不覆盖随后发现的缺陷或当前修复字节。

执行器准入修复已独立复审通过：当前交付证据、采集绑定及注入回调次序均纳入最终围栏，40 项专用测试和独立复现通过。采集源的租约身份绑定及最终回调修复已独立复审通过：114 项定向测试通过，7 项独立复现验证原四条回调漏洞均被拒绝且无新增业务写入，并保留精确回执重放和暂停。

恢复库首轮独立复审发现四项 Critical、两项 High：激活覆盖新撤回闭锁、错误 Vault 完整性、manifest 被替换后的离机认证、漏掉后续未知意图、多 Vault 路径冲突和本人导入回执重放。冻结修复通过 200 项覆盖测试及 27 项原独立复现；最终 25 项回归在原冻结库上有 23 项失败、2 项控制通过。独立复审随后关闭 C1/C4/H1/H2，但复现两个剩余问题：同路径被替换的目录未与登记的实时 dev:ino 比较，影响捕获和幸存稿保护；离机回执在最后一次时钟回调后仍读取可变 manifest 摘要。该轮为 Spec FAIL / Quality NEEDS FIXES，定向复现 3 项失败、2 项控制通过。第二轮修复将实时 dev:ino 与登记值比较，跨异步复制保留并复核物理根绑定，读取时固定文件句柄；离机回执在最终验证前执行时钟回调，并只引用不可变证据。220 项覆盖测试、27 项原独立复现、5 项复审复现均通过；新增 20 项边界回归在旧冻结版本上有 16 项行为失败、4 项控制通过。第二轮独立复审为 Spec FAIL / Quality NEEDS FIXES：R2 已关闭，C1/C4/H1/H2 保持关闭；R1 仍有一项 Critical。定向复现 2 项失败、2 项控制通过：源文件打开前将 Vault 内中间目录替换为指向外部目录的符号链接，根 dev:ino 不变，捕获仍签出可恢复集合，幸存稿复制也接受了外部字节。后续局部修复记录完整祖先目录链及源文件的实际 dev:ino，在源文件打开、句柄读取和最终状态检查等异步边界复核；目录的纳秒变更时间用于识别替换后还原。备份末尾的 Vault 源文件复核也改用同一受约束读取。新增 7 项持久回归包括正常嵌套目录、持续替换、替换后还原及最终哈希阶段替换；原独立复现保持原样，通过导入解析适配后 4 项均通过。库测试 52 项、恢复测试 207 项及原有 5 项和 27 项探针通过。第三轮独立复审确认此局部修复通过，R1 在受支持的异步替换边界关闭。

2026-11-17 19:56:20 CST 开始的控制器历史候选回归（早于上述两个剩余问题的修复）：`node node_modules/vitest/vitest.mjs run tests/unit tests/contract tests/integration tests/recovery --reporter dot`，55 个文件、732 项通过，退出 0；全库 `npm run lint` 和 `npm run typecheck`（含 Web）均退出 0。T00 和 Web 生产构建也已通过；这些本地结果不代表真实 witness、fencing、restic 或原生灾难演练验收完成。

控制器对第二轮修复冻结版本独立执行全量回归：55 个文件、752 项测试通过，退出 0；全库 `npm run lint` 和 `npm run typecheck`（含 Web）均退出 0。日志为 `checkpoint-final2-suite.log`、`checkpoint-final2-lint.log` 和 `checkpoint-final2-typecheck.log`。该全量通过记录早于第二轮独立复审发现的子目录符号链接问题，不能证明该问题已关闭，也不替代上述原生验收。

完整祖先和文件身份复核覆盖受支持的异步替换边界；初始身份准入及任意外部进程并发替换仍依赖真实写者冻结。本轮没有引入原生 descriptor-relative 解析，也没有将 Node 路径采样声称为原生写者 fencing。

控制器对本轮冻结代码重新运行全量单元/契约/集成/恢复检查：55 个文件、759 项测试通过，全库 lint 和工作区与 Web 类型检查均退出 0。对应记录为 `checkpoint-final3-verification.json`；第三轮独立复审为 Spec PASS / Quality APPROVED，18 项当前文件和冻结快照的 SHA-256 在复审前后均一致。该结论只覆盖库内修复，真实写者冻结与原生验收仍待完成。

### 2026-11-17 Vault 写入与发布门禁（`75dc05f7`）

连接及确认、原稿补采、编辑草稿和投影发布直接查询当前数据库中的 Vault 资料域和恢复准入。检查覆盖回调后的最终写入、异步扫描与准备之间，以及创建文件、批次目录和索引发布前的边界；最终事务再次核对持久绑定，拒绝将旧资料域的投影指针写到重绑定后的资料域。已完成且身份完全匹配的回执仍可重放；本人撤回及待处理保护记录可在关闭状态下保留，但不会因此获得新的投影权限。

新增 33 项 Vault 恢复测试；最终定向回归 56/56 通过。控制器在相同冻结字节上执行全量单元、契约、集成和恢复检查，56 个文件、792 项测试通过；全库 lint、工作区及 Web 类型检查均退出 0。沙箱内首轮因回环监听和进程树查询权限失败，获准在沙箱外重跑后全量通过。记录为 `T22-vault-root-suite-escalated.json` 和 `T22-vault-root-verification.json`；独立复审结论另行记录。

该增量阻止在观察到门禁关闭后发起新的文件发布，并在 SQL 边界阻止形成新的业务事实。已交给文件系统的操作可能留下暂存或已链接文件，发布证明仍处于 pending，业务指针不前移。当时的验证限于 Vault 边界，原生文件 I/O 的真实冻结与 fencing、其他领域和 HTTP 入口另有独立验收范围。

### 2026-11-17 领域层普通写入门禁（`754dda48`）

咨询、效果、知识证据、标准、工作控制和继续执行的普通写入使用当前数据库连接及持久对象资料域的恢复门禁；检查覆盖新建和物化事务、可撤销时钟或授权回调之后，以及派工、投递等实际端口交接之前。已完成且身份匹配的回执保持可读重放。撤回、取消、暂停、停止和必要失效记录继续可用；它们不会发放新的回答、投影或继续执行权限。已观察到的付费咨询结果可作为结算事实保存，恢复关闭时不能借此物化新的回答或消息。

本次新增 37 项领域层专项测试：首轮真实红测为 23 项失败、1 项通过；自检补充的授权异步让出和不存在咨询兼容性测试另有 2 项失败，修复后全部通过。最终全量回归为 57 个文件、829 项通过；九个变更文件的 ESLint 及工作区/Web 类型检查退出 0。记录为 `T22-domain-verification.json` 与其列出的日志；T07 测试显式验证撤回后的关闭、日志保护和重新准入，T12 历史升级夹具独立构造旧数据，二者均纳入本次复审范围。独立复审结论另行记录。

该增量的验证限于普通领域调用。HTTP、设置、可信备份/恢复组合及原生冻结与 fencing 当时各有独立验收范围。

### 2026-11-17 HTTP 与普通设置入口门禁（`9c57a56d`）

HTTP 的咨询命令、答复、编辑/采纳、来源配置、委托及工作控制入口补齐最终事务内的恢复检查；使用持久目标的资料域，在可能改变写入许可的时间、授权及绑定回调后重新检查。恢复被拒绝时，同一外围事务内新增的业务记录和命令记录一起回滚，并保留 `409 CONFLICT / recovery_write_blocked`。适配器此前已获准且独立提交的工作可能保留，例如已完成的 AnswerReceipt；后续 HTTP 命令被拒绝不会撤销该回执。飞书配对和设置确认的最终回调也受约束。精确完成回执重取、只读访问与明确的暂停、停止、撤回控制继续可用；这些控制不会恢复普通写入资格。

普通设置在新变更记录和适配器 `beforeWrite` 边界检查实时恢复状态，覆盖授权、绑定、可应用性和凭据提供器回调导致的关闭或 epoch 变化。该增量使用已有数据库句柄绑定门禁；不新增可由请求选择的跳过恢复标志。

新增的两个恢复测试文件在复审修复后共 33 项通过，其中三个新增用例先证实最终时钟导致 Vault/来源目标跨域、最终绑定回调关闭许可时的缺口，再验证命令和变更记录均被拒绝。修复后定向重跑 T03/T17 设置测试，三个文件共 39 项通过。此前受影响的集成/合同测试中，沙箱内 22 个文件的 227 项通过；其余三个 Hub 合同文件因 loopback `EPERM` 受阻，在获准的环境中单独重跑后 14 项全部通过，原重跑前后 11 个实现/测试文件哈希一致。修复后范围内 ESLint、workspace 与 Web 类型检查通过。首次复审、原始受阻输出和定向重跑记录均保留；未重复已经通过且不受本次修复影响的整组测试。

### 2026-11-17 持久化恢复操作回执（`c31aeefd`）

主机恢复库新增按已登记目标执行的 `reserve/run/read` 操作封装，绑定操作 ID、账户、资料域集合、设备、配置版本和物理根身份。备份使用可信捕获范围；隔离恢复将预留的清单摘要传给实际恢复器，在创建隔离目录前与其实际验证的集合核对，并在回执中返回实际使用的摘要。操作终态同时核对请求、结果与恢复回执的集合身份，交接期间换入另一个有效签名集合也会被拒绝。请求不能选择路径、提供器或恢复实现。签名预留、独占持久调用声明和最终结果记录共同约束重取。封装直接调用现有备份和默认 drill 恢复库，操作完成不会授予普通写入许可，也不暴露 activate。

调用声明落盘后，重复请求和新实例仅读回该操作。若真实库调用完成且终态已持久化，丢失响应后可以重取原结果；若在调用开始后、终态持久化前中断，结果保持 `running_or_uncertain`，不能自动再调用一次。已完成的 drill 仍保留实际受阻域、零外部写入和飞书需重新授权的状态；本地备份不能因操作完成而被解释为已离机保护。操作控制存储是主机拥有的本地持久目录，本增量没有建立防历史回滚的独立外部日志。

首次实现的专项 18 项、恢复套件 11 个文件共 328 项通过。首次复审发现实际恢复交接未绑定预留摘要，修复前新增回归有 10 项失败、17 项通过；修复后专项 27 项和受影响恢复测试两个文件共 68 项通过，范围内 ESLint、workspace 与 Web 类型检查退出 0。旧的 328 项结果保留为历史记录，本次未重复整组运行。测试使用临时真实 SQLite 和本地文件，覆盖并发调用、新实例重取、篡改、目标/集合变化、交接时有效签名替换、回执摘要不一致及终态写入前后的响应中断。跨实例验证在同一进程内完成，未做独立进程强杀或真实主机恢复演练。首次实现的临时路径拒绝输出曾被后续日志覆盖，此限制在实现报告中保留；本次修复的命令、退出码、日志和文件哈希另有独立验证记录。

### 2026-11-17 T03/T17 备份与隔离演练设置接线（`ed0c823b`）

服务端通过可信 `RecoverySettingsConfiguration` 登记恢复操作根、签名 authority 和目标。目标绑定账户、scope、资料域、设备、配置修订及精确 RecoverySet；恢复还须有宿主登记的 manifest 摘要。HTTP 只提交已列出的固定目标与输入。缺必要的本机宿主端口时目标不可用。T03/T17 的配置修订为非负安全整数的规范字符串；宿主使用非数字修订时，此设置适配器会将目标报告为不可用。静态目标只代表其配置的精确集合；新的不同备份请求与已存在集合冲突时拒绝，尚无动态备份目录管理。

`start_backup` 与 `start_restore` 通过已有验证、本人控制、确认及持久变更流程调用 `createRecoveryOperations`；`start_restore` 固定为隔离 drill。本人恢复动作可在普通资料域门禁关闭时进入，但不会开放普通业务准入。会话、权限、控制证明、有效期和完整目标绑定在异步交接后、真实恢复库调用前再次核对；外部 I/O 在 SQLite 写事务外执行。

操作 ID 绑定原验证、控制回执与不可变输入。持久 claim 后无法确认结果时保留 uncertain；恢复设置提供 `readback_recovery_backup`、`readback_recovery_drill` 固定读回动作，要求新的本人验证与控制证明，并核对原变更来源摘要。读回只读取原操作的签名终态，不重新调用备份或演练。回执投影还核对当前授权和来源；不能读回完成终态时不会呈现成功。

本轮最终验证覆盖 9 个相关测试文件，共 146 项通过，其中新增设置恢复集成测试 19 项。保留集成入口、撤去本轮最终交接与投影防护后，同一新增测试有 6 项失败、13 项通过；恢复修复后通过。定向 lint 与根/Web 类型检查均以退出码 0 完成。命令、时间、日志摘要及最终源码摘要保存在 `T22-settings-recovery-impl-verification.json`；这些验证使用隔离的真实恢复库与测试端口，不证明生产宿主或异地目标已验收。

### 2026-11-20 发布证据采集

提交 `9b4cd82c` 的 `recovery-set-and-restore` 在 Darwin arm64 运行 `tests/recovery/T22.test.ts`，16 项通过，退出 0。该日志记录于单机范围修订之前，覆盖隔离测试。[任务记录](../../release-evidence/impl-2026-11-19/tasks/T22.json) · [原测试日志](../../release-evidence/impl-2026-11-19/evidence/T22/recovery-set-and-restore.log)
