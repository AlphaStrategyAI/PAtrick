# T22 RecoverySet 与隔离恢复记录

记录日期：2026-11-17。工作目录：`.worktrees/impl-patrick-plan`。本记录覆盖恢复模块与真实临时 SQLite 数据库的本地验证。恢复库第三轮独立复审已通过（Spec PASS / Quality APPROVED），R1 在受支持的异步替换边界关闭，R2 及 C1/C4/H1/H2 的库内关闭结论保持有效；独立远程见证、真实主机 fencing、生产加密备份目标和设备灾难演练尚未验收。

> **2026-11-27 单机范围修订**：当前版本收敛为单机运行，暂不保证两台机器运行 PAtrick，也不考虑两台机器互为备份。已移除独立远程 mTLS 见证（`scripts/recovery-witness.mjs`、`https-witness.mjs`、`witness.ts`、`witness-admission.ts`）和离机加密备份端口（`restic.ts`），改为单机本地一致备份（`local_only`）、本地不可变撤回链、本机隔离恢复/激活以及单机本地写者准入控制器（`deploy/runtime/local-admission.ts`）。下方关于远程见证和离机 restic 的历史段落仅保留作变更前记录。

## 已实现的本地行为

`createRecoveryBackup(...).captureRecoverySet(scope)` 在冻结租约内将未决效果记为 uncertain，通过 better-sqlite3 原生 `backup()` 分别导出服务库和 Hub 库，核对前后水位、快照水位、schema 历史与 SQLite 完整性，再捕获显式登记的 Vault、blob、持久交接、vault-kit 和版本锁资源。人工稿、附件、编辑基线/意图/回执、冲突、咨询、渠道、委托、评测与业务关联包含在数据库及登记资源中。缺 blob、缺 Vault、历史撤回未成完整链或保护未确认时写明完整性缺口。

RecoverySet 使用独立注入的签名端口签出 manifest。恢复验证签名、严格字段、文件相对路径、哈希、长度、版本锁和两库水位。拒绝符号链接和路径穿越；恢复复制后的文件再次核对哈希，数据库复制/哈希以原生文件复制和流式读取完成。完成校验前目录保持 pending，不发布为完整集合。目录/文件权限分别限制为 0700/0600。

两库为整体快照，scope 必须列出其中所有实际资料域。若共享库含 company 数据而 scope 只含 personal，捕获会拒绝；不能将这些字节交给仅获准保存 personal 的备份目标。资源根必须由主机可信配置提供，不接受 HTTP 请求指定任意目录。

`createRecoveryRestorer(...).restoreRecoverySet(setId, mode='drill')` 默认建立独立演练目录，不连接同步器，不调用任何外部发送方法。它验证两库/manifest，核对独立见证与完整撤回链，保护幸存 Vault 文件，再按实际 SQL 意图逐项调用只读对账端口并重建投影。遇到不同原稿时保留幸存原稿，旧备份稿单独留在 conflicts；不会覆盖幸存源目录。

备份将每个已登记 Vault 的身份、账号、来源、原始规范物理根和资源前缀写入签名清单，并与数据库快照注册逐一核对；无关同域目录不能代替登记 Vault。同域多个 Vault 按各自身份散列映射到不同隔离根，空 Vault 也保留目录；幸存文件须绑定准确物理根和可选 Vault ID。恢复后的 Vault 映射改为隔离目录，状态为 not_connected；源配置暂停、移除凭据引用并保存新的暂停版本。旧 Web 会话、挑战和 bootstrap ticket 失效；旧 grant 撤销，旧 resume 队列不复活。飞书进入 requires_reauthorization/disabled，采用新的密码学随机安全整数 incarnation，更新 epoch/绑定版本，移除当前配对/测试/owner/chat/凭据引用。旧配对和测试失效，旧 permit 终结，未决通知隔离。原状态保存在 `recovery_quarantined_records`，原始备份仍完整保留。真实旧回调只能得到 audit_only；旧测试回调被现有门禁拒绝。

阶段回执同时持久化到恢复库和受限目录，记录计时、冲突、逐域阻挡原因、activationId 及 epoch。恢复阶段不重发 PR、答案、通知、测试或其他外部效果；`external_writes` 为 0。复核咨询和不确定效果保留原有事实及交接证据，读回不确定就保持阻挡。

## 独立见证与撤回保护

`RecoveryWitnessPort` 要求独立权威目标、线性一致读和精确 revision CAS。它只持有控制记录：domain、writer epoch/identity、open/sealed、撤回 seq/hash、交接证书、activationId 和前一 sealed revision。没有使用恢复库中的 SQL 伪装见证；默认缺端口或缺证书验证即返回 unconfirmed。

候选只能以当前封存 revision 执行 sealed → open，生成新随机 epoch。候选持久化 activationId 后，见证客户端重新读取封存记录并校验证书。发起 CAS 前，恢复器重新核对旧写者隔离证明、两库切面和本域门禁。任一复核失败即保留封存状态，其他合格候选仍可竞争。CAS 成功或响应丢失后都必须从权威目标读回自身 activationId、新 epoch 与父封存 revision。竞争者只会有一个 acquired；旧 revision、其他获胜 ID、open 状态及不可达见证都不能获得新写权限。

`0023_recovery.sql` 在原撤回写事务中由触发器建立 durable pending 项并把本地域置为 protection_pending；历史撤回也进入待核定队列。`createRecoveryWithdrawalJournal(...).protectPending` 先形成完整有序 hash 链，调用独立撤回日志的持久写入/读回，再 CAS 推进权威见证水位并权威读回。仅此后才标 protected，并继续保持 blocked，等待正常准入。外部工具启动成功不等于撤回保护确认。

恢复应用的是完整独立日志，保留原 event ID、版本、epoch 和链，并核对备份水位是当前日志的前缀。若补采或对账过程中出现新的未保护撤回，先前的开放证据失效，禁止领取 epoch。

真正开放还要求封存证明、当前旧写者停止且写凭据撤销的独立 fencing 证明、完整撤回、新稿保护、全部对账，以及获胜 epoch 的实际运行时安装和门禁读回。没有 `activation.enableDomain` 时不会尝试 CAS，也不会开放。实际安装前先持久化关闭的激活代次与精确对账切面；安装和注入回调后重新读权威见证，最终在无回调的 immediate 事务内同时比较 gate、代次、见证和两库切面，再发布准入及权威回执。更新的撤回或后续意图变化会保持关闭；失败会条件撤销旧准入能力，并在提供时调用运行时撤销端口。数据库 gate 不是进程 fencing，主机所有写入口必须实际消费它。

### 部署独立见证

在独立于当前和候选写者的主机上，使用专用服务账户运行仓库的 `scripts/recovery-witness.mjs`。使用本机持久文件系统中的 `0700` 目录保存 SQLite 文件及其 WAL/SHM，设置由同一账户持有的 `0600` 配置文件和 TLS 私钥。CA 证书与服务端证书也由该账户持有，禁止组或其他用户写入。服务端证书须覆盖客户端访问的名称，客户端证书按独立身份发放。

首次登记每个域时，从可信主机登记读回当前写者及 epoch，再执行 `node scripts/recovery-witness.mjs initialize STORE DOMAIN WRITER EPOCH`。`STORE` 指向见证主机上的状态文件。重复登记已有域会失败。日常启动执行 `node scripts/recovery-witness.mjs serve CONFIG`。状态文件丢失或登记域不存在时，启动失败。应保留现有故障证据并重新核定权威状态，避免用初始值覆盖已推进的写者 epoch 或撤回水位。

`CONFIG` 是 JSON，字段为 `store`、`authorityId`、`host`（监听 IP）、`port`、`caPath`、`certPath`、`keyPath` 和 `clients`。文件值使用绝对物理路径。`clients` 中每项包含客户端证书的 `fingerprint`（冒号分隔的 SHA-256 指纹）和 `domains`，只有包含 `writerId` 的证书可以对登记域提交 CAS。持久状态只保存控制记录。每次 CAS 使用原子 SQL 更新精确比较 revision，服务端按证书绑定的写者身份检查状态转换。

写者侧从 `@patrick/host/recovery/https-witness` 导入 `createHttpsRecoveryWitnessPort`，使用 HTTPS `origin`、相同 `authorityId`、CA 证书及本机客户端证书和私钥建立端口，再交给 `createRecoveryWitness`。恢复运行时仍须从已登记的可信控制端口核验封存证明、旧写者隔离和完整撤回日志。正式验收在独立主机上记录权威读回和 RPO/RTO。

2026-11-25 的本机验证覆盖双向 TLS、域和写者权限、双候选竞争、CAS 后响应丢失、独立进程重启读回，以及缺失状态、未登记域、不安全文件权限和 SQLite 辅助文件符号链接的拒绝路径。`npm run test:recovery` 通过 385 项，`npm run lint` 和 `npm run typecheck` 通过。

### 登记独立撤回日志

有序交接时，在见证主机执行 `node scripts/recovery-witness.mjs initialize-log LOG_STORE`，并在 `CONFIG` 的 `withdrawalStore` 字段登记该 SQLite 文件的绝对物理路径。见证控制记录和撤回事件分别写入各自的数据库。日志文件使用同一套服务账户、物理目录和文件权限检查。已有撤回水位的部署启用日志前须保留对应的完整历史。启动时校验从见证水位回溯到创世记录的哈希链。登记同时绑定日志 UUID、设备号和 inode。遗漏日志配置、换用副本或缺失链条都会阻止启动。

为有权访问撤回事件的客户端配置 `withdrawals: true`。客户端从 `@patrick/host/recovery/https-witness` 导入 `createHttpsRecoveryWithdrawalLogPort`，使用已登记的 HTTPS 身份，将端口交给 `createRecoveryWithdrawalJournal` 和恢复器。追加由客户端证书登记的资料域、当前写者和 epoch 共同授权。见证先持久化待确认项的序号及摘要，再追加日志。水位 CAS 核对日志条目并在同一事务内清除待确认项。追加中断后，重启仍保留该项并拒绝封存。由当前写者重放同一条目并推进水位后，才可重新申请封存。恢复端以见证提供的水位为起点读完哈希链，再校验备份水位和恢复范围。

登记控制器可为锁定版本的 Autoloop Hub 显式选择 `readPinnedAutoloopRecoveryDatabase`。原生库按整库备份，冻结前核对备份范围与该库连接登记的资料域。备份和恢复校验用户表、索引、视图以及最后一条 `facts` 记录与投影水位。备份暂存副本移除依赖主密钥的派生卡片索引，再执行 SQLite 完整性校验和签名。恢复将原生库写入独立的 `databases/hub/hub.db`。有序交接在只读对账阶段初始化锁定版 Hub，保持入口和调度暂停。重建索引并核实 Hub 与服务库水位相符后才允许领取写者资格。激活一致性摘要覆盖库结构、完整事实日志和四张投影表。

撤回日志按条数和字节数分页。超过普通一页容量的条目单独读回，保留原理由及哈希。使用长条目历史的部署需同步升级见证、写者和恢复端。

已有水位且尚未绑定日志时，可先初始化日志库，再执行 `node scripts/recovery-witness.mjs import-log WITNESS_STORE LOG_STORE DOMAIN SERVICE_SNAPSHOT`。`SERVICE_SNAPSHOT` 使用受保护的 RecoverySet 中的 `databases/service.sqlite`，放在见证服务账户的私有目录。命令只读快照，把该资料域的连续哈希链核对到见证水位后提交日志，可重复执行。见证绑定日志后拒绝导入。超出见证水位的撤回由当前写者按正常流程重试并对账。

升级前停止该权威的所有旧版见证进程，保留原见证库与当前登记的日志库。新版启动会迁移见证表并阻止旧版访问，同时登记旧日志中已落地、待确认的条目。启动失败时保持权威停止，使用原库修正配置后再运行新版。迁移后的库只支持新版二进制。切换后产生写入时，恢复旧快照需先核对并保全这些写入。

本机恢复套件通过 386 项。双向 TLS 演练从签名 RecoverySet 恢复，在隔离库读回并补齐备份后产生的 18 条撤回，核对飞书需重新授权且外部写入为零。测试还覆盖独立进程内的持久化、见证封存、跨 epoch 接续，以及日志缺失或更换时的拒绝。登记主机部署和实测 RPO/RTO 待验收。

加固后的恢复套件通过 389 项。新增用例覆盖写入中断后重启与重试、拒绝同 UUID 的日志副本，以及旧版见证表迁移与完整链条核验。

## 可选加密离机备份端口

`createResticRecoveryBackup` 提供真实的无 shell 子进程与流式输出适配器。只接受明确授权并已确认离机性质的登记远程目标，核对精确 restic 版本、资料域和独立恢复凭据引用。密钥通过凭据端口注入进程环境，不进入 manifest/回执或命令参数。

适配器保留捕获或验证时的原始 manifest 字节、摘要和文件清单，只上传这些明确文件；上传前后及读回均与原始证据核对，替换 envelope 不能获得保护回执。适配器执行 backup，确认 snapshot ID，执行 `check --read-data`，再对签名 manifest 和每一文件执行 dump 并校验哈希及字节数。完成全部读回后才生成离机保护回执。immutable manifest 的状态保留 local_only；经验证的后续保护结果单独记录为 `off-host-receipt.json`，不会重签/改写已备份的原 manifest。未配置备份端口时只声明本地集合。

本次测试使用注入的命令 runner。启用离机备份的部署应在获准目标上验证实际二进制、加密存储、真实 dump/restore 和独立密钥恢复材料。本地备份与隔离演练可独立验收，正式交接仍需独立见证和旧写者隔离证明。

## 见证不可达时的本人核定导入

`createOwnerRecoveryImporter(...).importSurvivors(input)` 需要当前所有者本人认证、可信控制回执和明确逐域文件清单；若能读到权威见证记录，拒绝以这条路径绕过正常交接。新随机 epoch、批准文件字节及哈希分别写入独立目录和 `recovery_import_objects` 账本，控制回执不可重复消费。导入未完成时域保持关闭；失败保留 blocked。

`authorizeRead` 单独核定当前所有者与资料域，不能消费一次性写控制证明。相同导入 ID 和全部不可变请求字段匹配时，先读回持久回执，再考虑原始文件或写入；原始文件消失仍可恢复已完成响应。新导入在消费控制证明前先持久预留身份和关闭状态；中断操作返回其持久结果，改变不可变字段的同 ID 请求拒绝。

成功状态为 imported，含义是批准的幸存原稿已进入新账本；不是外部写权限 open。它不采用旧渠道/委托/标准权威，不重发旧效果。后续 Vault/source indexing 必须将这些文件作为新输入，另行通过现有资料准入与外部写门禁。导入计时独立，`orderlyHandoff=false`、`rpoMs=null`，不计入有序交接的两小时 RTO。

## 共享接线与真实验收缺口

控制器交接文件：`/private/tmp/patrick-plan-continuation-20261117/T22-architecture.md`。恢复库修复仅修改库、RecoverySet schema 和两份恢复测试；package export、迁移登记和跨模块组合由控制器维护。

- `0023_recovery.sql` 已登记到迁移清单，T02 表清单已同步。当前 SHA-256：`180e72b7b4c1a8ef3a580850b827104a3e5e290ed68dbc784cb339b657e819f2`；新增八个 recovery 表、索引与触发器。修复后的 SQL 若有变化，需重新核对摘要与兼容检查。
- `@patrick/host/recovery` 已导出 `src/recovery/index.ts`；T03/T17 已提供基于宿主可信配置的 backup/restore 接线，见下文。生产资源、独立恢复端口与恢复凭据仍须在宿主实际登记。
- 所有 auth、claim、dispatch、effect、source 与渠道写门禁必须查询当前 `recovery_domain_gates` 并绑定真实获准 writer epoch。新主机写者放行前必须从独立权威确认 open 状态；不能因本地没有 gate 行而推断见证已准入。
- 绑定真实冻结/排空/执行树停止与持久入站交接；绑定实际 Hub schema/watermark 读取。默认 reader 只理解本仓库管理的 SQLite schema，不能冒充原生 Autoloop Hub 适配器。
- 绑定独立强一致见证、完整日志、签名及实际 fencing；绑定基于隔离数据库的 `recoverAnswer`、`reconcilePr`、Hub/卡片、配置、通知、咨询、补采与投影/统计重建。缺任一正面证据保持关闭。
- 绑定获胜 epoch 的运行时安装/读回与复核失败后的控制流程。activationId 已在 CAS 前持久化，见证管理器支持原 ID 权威读回；服务重启后的阶段调度/重入由宿主集成负责，不应重新生成 ID 来掩盖未知。
- 原生 Mac 停机/凭据撤销、真实独立存储断连/双候选、加密备份与密钥恢复、两架构与真实飞书重新配对/往返测试/可信启用均未实测。

本地临时数据库及 runner 的耗时只用于测试，不证明 RPO≤24h 或 RTO≤2h。真实 RPO/RTO、撤回无复活、跨域目标一致性与持久断电恢复必须由授权灾难演练提供计时证据。

## 本次验证结果

2026-11-17 16:55:08 CST 开始的最终定向检查：`npm exec -- vitest run tests/recovery/T22.test.ts` 通过 16/16，用时 3.02 秒；`npm exec -- tsc --noEmit` 及恢复目录/测试文件的 ESLint 均退出 0。0023 的 SHA-256 再次核对一致，SQL 已冻结交由控制器登记。

此前表/迁移清单兼容失败已修复：T02 包含新 network/recovery 表，六处精确迁移清单包含 0024。历史候选在允许本机 loopback 和测试进程树访问后通过 54 个文件、629 项单元/契约/集成/恢复测试，并通过 T00、全库 lint、工作区与 Web 类型检查及 Web 生产构建；这些结果不覆盖随后发现的缺陷或当前修复字节。

执行器准入修复已独立复审通过：当前交付证据、采集绑定及注入回调次序均纳入最终围栏，40 项专用测试和独立复现通过。采集源的租约身份绑定及最终回调修复已独立复审通过：114 项定向测试通过，7 项独立复现验证原四条回调漏洞均被拒绝且无新增业务写入，并保留精确回执重放和暂停。

恢复库首轮独立复审发现四项 Critical、两项 High：激活覆盖新撤回闭锁、错误 Vault 完整性、manifest 被替换后的离机认证、漏掉后续未知意图、多 Vault 路径冲突和本人导入回执重放。冻结修复通过 200 项覆盖测试及 27 项原独立复现；最终 25 项回归在原冻结库上有 23 项失败、2 项控制通过。独立复审随后关闭 C1/C4/H1/H2，但复现两个剩余问题：同路径被替换的目录未与登记的实时 dev:ino 比较，影响捕获和幸存稿保护；离机回执在最后一次时钟回调后仍读取可变 manifest 摘要。该轮为 Spec FAIL / Quality NEEDS FIXES，定向复现 3 项失败、2 项控制通过。第二轮修复将实时 dev:ino 与登记值比较，跨异步复制保留并复核物理根绑定，读取时固定文件句柄；离机回执在最终验证前执行时钟回调，并只引用不可变证据。220 项覆盖测试、27 项原独立复现、5 项复审复现均通过；新增 20 项边界回归在旧冻结版本上有 16 项行为失败、4 项控制通过。第二轮独立复审为 Spec FAIL / Quality NEEDS FIXES：R2 已关闭，C1/C4/H1/H2 保持关闭；R1 仍有一项 Critical。定向复现 2 项失败、2 项控制通过：源文件打开前将 Vault 内中间目录替换为指向外部目录的符号链接，根 dev:ino 不变，捕获仍签出可恢复集合，幸存稿复制也接受了外部字节。后续局部修复记录完整祖先目录链及源文件的实际 dev:ino，在源文件打开、句柄读取和最终状态检查等异步边界复核；目录的纳秒变更时间用于识别替换后还原。备份末尾的 Vault 源文件复核也改用同一受约束读取。新增 7 项持久回归包括正常嵌套目录、持续替换、替换后还原及最终哈希阶段替换；原独立复现保持原样，通过导入解析适配后 4 项均通过。库测试 52 项、恢复测试 207 项及原有 5 项和 27 项探针通过。第三轮独立复审确认此局部修复通过，R1 在受支持的异步替换边界关闭。

2026-11-17 19:56:20 CST 开始的控制器历史候选回归（早于上述两个剩余问题的修复）：`node node_modules/vitest/vitest.mjs run tests/unit tests/contract tests/integration tests/recovery --reporter dot`，55 个文件、732 项通过，退出 0；全库 `npm run lint` 和 `npm run typecheck`（含 Web）均退出 0。T00 和 Web 生产构建也已通过；这些本地结果不代表真实 witness、fencing、restic 或原生灾难演练验收完成。

控制器对第二轮修复冻结版本独立执行全量回归：55 个文件、752 项测试通过，退出 0；全库 `npm run lint` 和 `npm run typecheck`（含 Web）均退出 0。日志为 `checkpoint-final2-suite.log`、`checkpoint-final2-lint.log` 和 `checkpoint-final2-typecheck.log`。该全量通过记录早于第二轮独立复审发现的子目录符号链接问题，不能证明该问题已关闭，也不替代上述原生验收。

完整祖先和文件身份复核覆盖受支持的异步替换边界；初始身份准入及任意外部进程并发替换仍依赖真实写者冻结。本轮没有引入原生 descriptor-relative 解析，也没有将 Node 路径采样声称为原生写者 fencing。

控制器对本轮冻结代码重新运行全量单元/契约/集成/恢复检查：55 个文件、759 项测试通过，全库 lint 和工作区与 Web 类型检查均退出 0。对应记录为 `checkpoint-final3-verification.json`；第三轮独立复审为 Spec PASS / Quality APPROVED，18 项当前文件和冻结快照的 SHA-256 在复审前后均一致。该结论只覆盖库内修复，真实写者冻结与原生验收仍待完成。

## T22 Vault 写入与发布门禁增量

连接及确认、原稿补采、编辑草稿和投影发布直接查询当前数据库中的 Vault 资料域和恢复准入。检查覆盖回调后的最终写入、异步扫描与准备之间，以及创建文件、批次目录和索引发布前的边界；最终事务再次核对持久绑定，拒绝将旧资料域的投影指针写到重绑定后的资料域。已完成且身份完全匹配的回执仍可重放；本人撤回及待处理保护记录可在关闭状态下保留，但不会因此获得新的投影权限。

新增 33 项 Vault 恢复测试；最终定向回归 56/56 通过。控制器在相同冻结字节上执行全量单元、契约、集成和恢复检查，56 个文件、792 项测试通过；全库 lint、工作区及 Web 类型检查均退出 0。沙箱内首轮因回环监听和进程树查询权限失败，获准在沙箱外重跑后全量通过。记录为 `T22-vault-root-suite-escalated.json` 和 `T22-vault-root-verification.json`；独立复审结论另行记录。

该增量阻止在观察到门禁关闭后发起新的文件发布，并在 SQL 边界阻止形成新的业务事实。已交给文件系统的操作可能留下暂存或已链接文件，发布证明仍处于 pending，业务指针不前移。已在运行的原生文件 IO、跨进程或跨主机的写者冻结与 fencing、其他领域和 HTTP 入口接线仍须分别完成；本地通过不代表整个 T22 或原生灾难恢复验收完成。

## T22 领域层普通写入门禁增量

咨询、效果、知识证据、标准、工作控制和继续执行的普通写入使用当前数据库连接及持久对象资料域的恢复门禁；检查覆盖新建和物化事务、可撤销时钟或授权回调之后，以及派工、投递等实际端口交接之前。已完成且身份匹配的回执保持可读重放。撤回、取消、暂停、停止和必要失效记录继续可用；它们不会发放新的回答、投影或继续执行权限。已观察到的付费咨询结果可作为结算事实保存，恢复关闭时不能借此物化新的回答或消息。

本次新增 37 项领域层专项测试：首轮真实红测为 23 项失败、1 项通过；自检补充的授权异步让出和不存在咨询兼容性测试另有 2 项失败，修复后全部通过。最终全量回归为 57 个文件、829 项通过；九个变更文件的 ESLint 及工作区/Web 类型检查退出 0。记录为 `T22-domain-verification.json` 与其列出的日志；T07 测试显式验证撤回后的关闭、日志保护和重新准入，T12 历史升级夹具独立构造旧数据，二者均纳入本次复审范围。独立复审结论另行记录。

该增量只建立普通领域调用边界。HTTP 命令记录、设置最终回调和可信备份/恢复组合仍待接线；跨进程或原生端口内部已在运行的操作仍依赖独立冻结、凭据约束和 fencing。隔离恢复在普通写入关闭时的专用对账能力也须单独组合；本次测试不证明真实独立见证或原生灾难演练已验收。


## T22 HTTP 与普通设置入口门禁增量

HTTP 的咨询命令、答复、编辑/采纳、来源配置、委托及工作控制入口补齐最终事务内的恢复检查；使用持久目标的资料域，在可能改变写入许可的时间、授权及绑定回调后重新检查。恢复被拒绝时，同一外围事务内新增的业务记录和命令记录一起回滚，并保留 `409 CONFLICT / recovery_write_blocked`。适配器此前已获准且独立提交的工作可能保留，例如已完成的 AnswerReceipt；后续 HTTP 命令被拒绝不会撤销该回执。飞书配对和设置确认的最终回调也受约束。精确完成回执重取、只读访问与明确的暂停、停止、撤回控制继续可用；这些控制不会恢复普通写入资格。

普通设置在新变更记录和适配器 `beforeWrite` 边界检查实时恢复状态，覆盖授权、绑定、可应用性和凭据提供器回调导致的关闭或 epoch 变化。该增量使用已有数据库句柄绑定门禁；不新增可由请求选择的跳过恢复标志。

新增的两个恢复测试文件在复审修复后共 33 项通过，其中三个新增用例先证实最终时钟导致 Vault/来源目标跨域、最终绑定回调关闭许可时的缺口，再验证命令和变更记录均被拒绝。修复后定向重跑 T03/T17 设置测试，三个文件共 39 项通过。此前受影响的集成/合同测试中，沙箱内 22 个文件的 227 项通过；其余三个 Hub 合同文件因 loopback `EPERM` 受阻，在获准的环境中单独重跑后 14 项全部通过，原重跑前后 11 个实现/测试文件哈希一致。修复后范围内 ESLint、workspace 与 Web 类型检查通过。首次复审、原始受阻输出和定向重跑记录均保留；未重复已经通过且不受本次修复影响的整组测试。

该增量不包含可信备份/隔离恢复设置执行器，不证明生产冻结、独立见证、旧进程或已运行适配器内部 I/O 的 fencing 已完成；这些仍须通过专用可信组合和原生验收。


## T22 持久化恢复操作回执增量

主机恢复库新增按已登记目标执行的 `reserve/run/read` 操作封装，绑定操作 ID、账户、资料域集合、设备、配置版本和物理根身份。备份使用可信捕获范围；隔离恢复将预留的清单摘要传给实际恢复器，在创建隔离目录前与其实际验证的集合核对，并在回执中返回实际使用的摘要。操作终态同时核对请求、结果与恢复回执的集合身份，交接期间换入另一个有效签名集合也会被拒绝。请求不能选择路径、提供器或恢复实现。签名预留、独占持久调用声明和最终结果记录共同约束重取。封装直接调用现有备份和默认 drill 恢复库，操作完成不会授予普通写入许可，也不暴露 activate。

调用声明落盘后，重复请求和新实例仅读回该操作。若真实库调用完成且终态已持久化，丢失响应后可以重取原结果；若在调用开始后、终态持久化前中断，结果保持 `running_or_uncertain`，不能自动再调用一次。已完成的 drill 仍保留实际受阻域、零外部写入和飞书需重新授权的状态；本地备份不能因操作完成而被解释为已离机保护。操作控制存储是主机拥有的本地持久目录，本增量没有建立防历史回滚的独立外部日志。

首次实现的专项 18 项、恢复套件 11 个文件共 328 项通过。首次复审发现实际恢复交接未绑定预留摘要，修复前新增回归有 10 项失败、17 项通过；修复后专项 27 项和受影响恢复测试两个文件共 68 项通过，范围内 ESLint、workspace 与 Web 类型检查退出 0。旧的 328 项结果保留为历史记录，本次未重复整组运行。测试使用临时真实 SQLite 和本地文件，覆盖并发调用、新实例重取、篡改、目标/集合变化、交接时有效签名替换、回执摘要不一致及终态写入前后的响应中断。跨实例验证在同一进程内完成，未做独立进程强杀或真实主机恢复演练。首次实现的临时路径拒绝输出曾被后续日志覆盖，此限制在实现报告中保留；本次修复的命令、退出码、日志和文件哈希另有独立验证记录。

该增量补齐设置组合所需的主机回执能力；真实 T03/T17 备份和恢复设置接入、生产独立端口及原生验收仍待完成。


## T03/T17 备份与隔离演练设置接线

服务端通过可信 `RecoverySettingsConfiguration` 登记恢复操作根、签名 authority 和目标。目标绑定账户、scope、资料域、设备、配置修订及精确 RecoverySet；恢复还须有宿主登记的 manifest 摘要。HTTP 只提交已列出的固定目标与输入，不能指定文件根、命令、凭据或执行实现。缺独立端口时目标不可用。T03/T17 的配置修订为非负安全整数的规范字符串；宿主使用非数字修订时，此设置适配器会将目标报告为不可用。静态目标只代表其配置的精确集合；新的不同备份请求与已存在集合冲突时拒绝，尚无动态备份目录管理。

`start_backup` 与 `start_restore` 通过已有验证、本人控制、确认及持久变更流程调用 `createRecoveryOperations`；`start_restore` 固定为隔离 drill。本人恢复动作可在普通资料域门禁关闭时进入，但不会开放普通业务准入。会话、权限、控制证明、有效期和完整目标绑定在异步交接后、真实恢复库调用前再次核对；外部 I/O 在 SQLite 写事务外执行。

操作 ID 绑定原验证、控制回执与不可变输入。持久 claim 后无法确认结果时保留 uncertain；恢复设置提供 `readback_recovery_backup`、`readback_recovery_drill` 固定读回动作，要求新的本人验证与控制证明，并核对原变更来源摘要。读回只读取原操作的签名终态，不重新调用备份或演练。回执投影还核对当前授权和来源；不能读回完成终态时不会呈现成功。

本轮提供的是可信配置到实际恢复库的设置入口。生产冻结、独立见证/日志、fencing、离机目标和凭据并未因此登记；本轮也未启用真实切换。隔离演练保留 `external_writes=0` 与飞书重新授权要求，真实 RPO/RTO 仍按前述灾难演练要求验收。

本轮最终验证覆盖 9 个相关测试文件，共 146 项通过，其中新增设置恢复集成测试 19 项。保留集成入口、撤去本轮最终交接与投影防护后，同一新增测试有 6 项失败、13 项通过；恢复修复后通过。定向 lint 与根/Web 类型检查均以退出码 0 完成。命令、时间、日志摘要及最终源码摘要保存在 `T22-settings-recovery-impl-verification.json`；这些验证使用隔离的真实恢复库与测试端口，不证明生产宿主或异地目标已验收。

## 2026-11-30 单机本地准入与实机隔离恢复验收

在收敛为单机运行范围后，新增 `deploy/runtime/local-admission.ts`（`createLocalRecoveryRuntime` 与 `createLocalWriterAdmissionController`，见提交 `3c771461`）和单机实机验收测试 `tests/recovery/T22-single-host-acceptance.test.ts`（见提交 `d2135223`），在当前已登记 Mac 主机（macOS 27.2.1 / 26B131 / arm64 / Node v26.13.1 / SQLite 3.53.2）上执行完整单机备份、演练、负例阻断与激活验证，脱敏回执保存在 [单机恢复回执](evidence/t22-single-host-recovery-2026-11-30.json)。

- **本地一致备份与读回**：写入真实业务事实、已撤回知识、待决咨询、不确定飞书通知、活跃 Web 会话、飞书绑定与 Vault 文件；`createLocalRecoveryRuntime` 开放 `personal` 域，本地撤回日志器原子落账形成哈希链（`seq=1`）。签名 `createRecoveryOperations` 签出 `local_only` 且 `recoverable=true` 的 RecoverySet（耗时 121ms），`patrick doctor` 读回 `recovery_backup=ready`。
- **隔离演练与较新原稿保全**：备份后改写并新增 Vault 本地草稿，执行签名隔离 `drill`（耗时 88ms，`externalWrites=0`，`doctor` 读回 `recovery_drill=ready`）。实测较新原稿与新增草稿逐字节保全，旧稿落入冲突目录；旧 Web 会话全部撤销且实时库原会话未受影响；飞书切换为 `requires_reauthorization` 且旋转 `channel_incarnation`；来源暂停；保留事实可用、撤回事实维持 `withdrawn`、不确定通知转入隔离表、待决咨询保留。
- **负例激活门禁**：本机旧写者未停（`local_writer_not_stopped`）、本地撤回链不完整（`withdrawal_chain_incomplete:personal`）或不确定外部效果未确认（`notification_intents_unconfirmed:notif-uncertain`）三种场景均保持 `blocked` 且 `externalWrites=0`。
- **正式激活与服务重连**：确认本机旧写者停机、本地撤回链完整且逐阶段只读对账完成（`hub`、`ingest`、`consultation`、`notification`、`projections`、`enable_domain`）后完成 `activate`（耗时 106ms，`externalWrites=0`）。恢复库接入 `createLocalRecoveryRuntime` 后复用激活 epoch（`witness_revision=local:<activationId>`）并成功签发 owner bootstrap ticket，同时飞书仍保持 `requires_reauthorization`。
- **回归验证**：`npm run test:recovery` 全部 16 个文件、379 项测试通过；`npm run lint` 与 `npm run typecheck`（含 `@patrick/web`）均退出 0。
