# MyAgent 优化与修复汇总（OPTIMIZATIONS）

本文记录历轮审查发现并已修复的问题。每一项均满足：`npm run build` 通过、`npm test` 93/93 通过、关键行为有冒烟验证。未动项见文末「有意未动 / 后续」。

---

## 1. 执行正确性（第 1 组）

| # | 问题 | 修复 | 文件 |
|---|------|------|------|
| 1.1 | `CANCELLED` 被 `fail()` 覆盖成 `FAILED`，取消语义丢失 | 新增 `ThreadContext.cancel()`（落盘 CANCELLED + 事件），`task-runner` 取消路径改走它；`runTask` 拆 `runTaskInner` + `endTurnOnce`，异常/取消必收尾 Turn | `src/runtime/thread-context.ts`，`src/runtime/task-runner.ts` |
| 1.2 | DAG 死锁（缺依赖/环，`ready==0 && failed==0`）直接 `break` 按 COMPLETED 结算，假成功 | 改显式 `fail(plan.getBlockingReason())`；plan 创建/加载均 `validate()` | `src/runtime/task-runner.ts`，`src/engine/dag.ts` |
| 1.3 | 外部可直接 `milestone.status = ...` 绕过持久化 | `getMilestone(s)/getReady/Failed` 返回防御拷贝，只能经 `markMilestoneStatus` 修改；新增 `validate()` / `findCycle()` / `getBlockingReason()` | `src/engine/dag.ts` |
| 1.4 | `resume` 只重置单点，下游仍 FAILED 下次再死锁；`resultSummary` 残留 | `resetFailedMilestone(id, {cascade:true})` 递归重置下游 FAILED/BLOCKED + 清 `error/resultSummary`；`BreakpointResumer` 默认 cascade | `src/engine/dag.ts`，`src/runtime/breakpoint-resumer.ts` |
| 1.5 | `VerificationGuard`：命令失败但 summary 含 `PASSED/通过/成功` 即判过，幻觉一句绕过 | 删除字符串后门 + `output` 空安全，命令失败即失败 | `src/engine/verification-guard.ts` |
| 1.6 | `Worker`：`JSON.parse` 失败吞成 `{}` 空参执行；`tool_call_id` 双变量错位；失败工具回填空 output | 解析失败回结构化 tool error 自愈；统一 `toolCallId`；失败消息带 error 文本 | `src/engine/worker.ts` |
| 1.7 | `createTurn` 并发可重 ID；`markMilestoneStatus` 只改内存，崩即丢进度 | turnId 碰撞探查；新增 `persistExecutionPlan()` 静默回写，每次状态变更后调用；`setExecutionPlan` 单次序列化复用 | `src/runtime/thread-context.ts` |

---

## 2. 并发与隔离（第 2 组）

| # | 问题 | 修复 | 文件 |
|---|------|------|------|
| 2.1 | `SubagentManager` 无界 `Promise.all` + 同工作区并行写竞态 + `counter+Date.now()` 碰撞 + BLOCKED 压成 FAILED + 无 abort + 未知 role 默认全量 `developer` | 读类（explore/analyst）≤3 并行、写类串行；`allSettled` 收集不抛弃兄弟；`randomUUID`；透传 abort；BLOCKED 保留（子线程 SUSPENDED + remedy 回传）；未知 role 默认只读 analyst；嵌套深度 >2 限只读 ≤2；任务/步数上限（4000 字符/20 步/batch 4） | `src/runtime/subagent-manager.ts`，`src/tools/subagent-tool.ts` |
| 2.2 | DAG 串行跑 `ready[0]`，独立分支不能并行 | ready 批量并行（`maxParallelMilestones` / `MAX_PARALLEL_MILESTONES`，默认 3），`allSettled` 收集，BLOCKED 优先挂起。附带修 `Number(env) ?? 3` → NaN 致空批量 50 轮空转的真 bug | `src/runtime/task-runner.ts` |
| 2.3 | 同轮多 tool_call 全串行 | 只读（read/glob/grep/todowrite/skill）≤5 并行，写串行；step 预占位保序；后被统一内核取代（见 6.1） | `src/engine/worker.ts` |

---

## 3. 持久化与查询（第 3 组 + 性能组）

| # | 问题 | 修复 | 文件 |
|---|------|------|------|
| 3.1 | 无 `WAL/busy_timeout/foreign_keys`，并发 `SQLITE_BUSY` + FK 级联失效 | 启动 `journal_mode=WAL, busy_timeout=5000, synchronous=NORMAL, foreign_keys=ON` | `src/persistence/db.ts` |
| 3.2 | 索引缺失（`parent_thread_id`、`current_state`、`session_id`、`steps(status)` 等全表扫描） | 补 11 个索引 | `src/persistence/db.ts` |
| 3.3 | `ALTER TABLE` 靠抛错控制流；`task_→session_` 迁移无事务、逐行 prepare、异常 FK 永久 OFF、Dashboard 每次请求重跑 | `user_version` 门控；迁移单事务 + 复用 prepared + finally 恢复 FK（修了第一版 FK 常开致迁移违约束静默失败的回归） | `src/persistence/db.ts` |
| 3.4 | `synthesizeSessionHistory` N+1（每 turn 一次 prepare）；`listAcpSessions` `SELECT *` 拉 MB 级 history + limit 未钳 | steps 单次 `IN` 批量；显式列 + limit 钳 1..200 | `src/persistence/db.ts` |
| 3.5 | `recordTurn/StepStart/End` 多语句非原子（并发计数漂移）；`COUNT(*)` 每 turn 全扫；每步 `SELECT parent` | 事务包裹；`total_turns+1` 原子递增；`parentCache`；`duration MAX(0,·)` | `src/persistence/telemetry-store.ts` |
| 3.6 | `getThreadMetrics` 8 查询（5 次重复子查询 + `OR` 杀索引 + 4 次 COUNT） | 单 CTE + 单次 `GROUP BY step_type,tool_name`，内存派生全部指标；`SELECT *` 改显式列 | `src/persistence/telemetry-store.ts` |
| 3.7 | `appendEvent` 高频 autocommit；`getEventsByThread` 无 LIMIT 全量 OOM | `appendEventsBatch` 单事务批量；`{after,limit}` 分页（上限 5000） | `src/persistence/event-store.ts` |
| 3.8 | 恢复半愈合（无事务）+ 只愈合 RUNNING/PLANNING（SUSPENDED_* 永卡）+ 时钟回拨 | 事务 + 全 5 态覆盖 + `MAX(0,·)` | `src/persistence/recovery.ts` |
| 3.9 | 黑板全量读改写丢计数；artifacts/milestones 无限增长；`getModifiedFiles` 拉 `diff_content` | token 计数内存主 + DB 懒播种；milestone 留 20 / artifact 留 500（内存+DB）；`DISTINCT file_path`；新增 `getFileLedger()` 轻量路径+动作 | `src/context/blackboard.ts` |
| 3.10 | `deleteSession` N×6 往返 + 只删一层子（孙子成孤儿）+ 无事务；`clear` 无事务 + 全量 VACUUM 锁库 | 递归 CTE 全后代 + 单事务批量删；clear 包事务 + `incremental_vacuum` 代全量 VACUUM | `src/dashboard/dashboard-service.ts` |
| 3.11 | `export` N+1 连接 + 双份大字符串驻留 | `streamDatabaseExport` 逐会话流式写（O(1) 内存，`threads` 别名复读）；路由改 chunked 流 + `?limit=`（默认 500）；`exportFullDatabaseJson` 保持形状兼容 | `src/dashboard/dashboard-service.ts`，`src/dashboard/dashboard-router.ts` |
| 3.12 | Dashboard POST body 无上限；HTML 每次同步读盘；`getSessionList` 全量 prompt 建树；`resumeSession` 无超时/互斥 | 1MB bounded body（413）；HTML 内存缓存 + ETag/304；prompt 截 500 + 2000 行上限；resume 互斥锁 + 120s 超时 | 同上 |

---

## 4. 协议与传输（第 3 组）

| # | 问题 | 修复 | 文件 |
|---|------|------|------|
| 4.1 | `onMessage` fire-and-forget（`unhandledRejection`）；`pendingClientRequests` 永不清理 + timer 拖进程；未知响应 id 静默丢；client 可控 id 覆盖在途请求；`err.code \|\|` 误判 | catch 上报；`timer.unref()` + send 异常清理 + `closePendingRequests()`；未知 id 告警；重复在途 id 拒 `INVALID_REQUEST`；`??` + 条件 data | `src/protocol/rpc-dispatcher.ts` |
| 4.2 | stdio buffer 无界 OOM；parse 失败只 log（无 PARSE_ERROR）；`Buffer` chunk 类型错 | 4MB 单行/8MB buffer 上限；best-effort `PARSE_ERROR`（正则 recover id）；chunk 兼容 | `src/protocol/stdio-transport.ts` |
| 4.3 | HTTP body 无上限；复用 id 覆盖他人 pending（响应劫持）；close 对已发送头 `writeHead` 抛错 | 1MB 上限 413；重复 id 400；`headersSent` 守卫 | `src/protocol/http-transport.ts` |
| 4.4 | `dual` 以裸 id 为键，stdio id=1 与 http id=1 互覆盖；未知响应广播泄漏；origins 无 TTL | 复合键 `transportIdx:id`；未知/歧义响应丢弃 + 告警；5min TTL + 1000 条上限；`addTransport` 去重 | `src/protocol/dual-transport.ts` |

---

## 5. 安全（安全组）

| # | 问题 | 修复 | 文件 |
|---|------|------|------|
| 5.1 | `WorkspaceJail` 无 symlink 解析 + `startsWith` 缺分隔符（`/tmp/ws2` 绕 `/tmp/ws`）+ 敏感名单过窄 | realpath（不存在则向上找最近存在祖先）+ 分隔符感知 + root 自身 symlink 回退比对（macOS `/tmp`）；名单补 `*.pem/*.key/.aws/.docker/.npmrc/credentials/secrets/token/.pki` + basename 匹配；不存在路径不误杀（修了 `/tmp` 场景 3 用例回归） | `src/security/workspace-jail.ts` |
| 5.2 | `isReadOnlyCommand` 正则易绕（`2>file`、`$VAR`、`~/`、`sed -i''`、缺解释器全家桶）；`npm view` 联网算只读；大小写 risk 不一致 | `$`背tick`~` 直接非只读；`<>` 全禁；危险表补解释器/包管理器/网络工具（`sed` 全禁）；npm 只读集删 `view/info`；`riskLevel` 大写归一 | `src/security/policy-engine.ts` |
| 5.3 | `alwaysApproved` 按 toolName 永久全局（`bash(ls)` 放行后 `bash(rm -rf /)` 全放）；outcome `includes()` 模糊匹配 | `session:tool:fnv(args)` 作用域 + 1h 过期；精确枚举匹配，未知 outcome 默认拒绝 | `src/security/approval-gate.ts` |
| 5.4 | `authenticated` 从未检查；`authenticate` 空 token 即成功；`mcp/mount` 任意命令 + env 覆盖 `PATH/LD_PRELOAD`；`skills/reload` 任意目录 | `requireAuth` 选项 + `MYAGENT_REQUIRE_AUTH`（默认关，本地 stdio 兼容；开后特权方法 `-32000`）；token ≥8 校验；MCP env 块名单；reload 约束 workspace 内；cwd 归一化（存在性强制因与 `session/list` 过滤键语义冲突而回退，见 5.7） | `src/index.ts` |
| 5.5 | `bash` 用 `sh -c` 不受 cwd 约束 + 全量 env（含 API Key）泄漏 + 只杀 sh 留孙进程 + 无 abort + 10MB 全缓冲 | `spawn` + 白名单 env + `detached` 进程组杀 + `abortSignal` 透传 + 流式 512KB 截断 + command 8K/超时钳 | `src/tools/core-tools.ts` |
| 5.6 | `patch` 根本没应用 diff 就返 success；`question` 假交互；`skillName` 路径穿越；`invoke_subagent` 标 READ_ONLY 可写文件 | 最小 unified-diff applier（hunk 校验，失配/无 hunk/超 256KB 拒绝）；`question` 经 `elicitation/create` 真阻塞（headless 明确 UNANSWERED）；skill 名白名单；subagent 提 HIGH_RISK_EXEC | `src/tools/extended-tools.ts`，`src/tools/subagent-tool.ts`，`src/tools/tool-registry.ts`（路径参数全提取 + `requestElicitation` 通道） |
| 5.7 | `acp-client`：fs 无 handler 直读宿主任意文件；terminal 无 handler 假 `exitCode:0`；elicitation 假 submit；`respond` 可多次调用 | 全部 fail-closed（`-32601`）；respond once-guard + 首 listener 胜出 | `src/client/acp-client.ts` |

---

## 6. 引擎与上下文（本轮）

| # | 问题 | 修复 | 文件 |
|---|------|------|------|
| 6.1 | Worker/DirectLoop 双份 ~250 行 ReAct（流聚合 + 工具执行各写一遍；DirectLoop 还有 silent-`{}`、串行、usage 覆盖三个 bug） | 新 `src/engine/agent-loop-core.ts`：`aggregateStream`（usage 累加、args 256KB 截断、`finishReason` 透传）、`parseToolCalls`（严格错返）、`runToolCalls`（读并行 ≤5/写串行、有序 step、emit、熔断记录、FATAL 分类）、`createElicitationBridge`、`reportParseErrors`、`toolKind`；两端接入，DirectLoop 顺带修掉三个 bug | `src/engine/agent-loop-core.ts`（新），`src/engine/worker.ts`，`src/engine/direct-agent-loop.ts` |
| 6.2 | 每 LLM 迭代重建 L1/L2（4+ DB 读 + 全量 schema），破坏 prefix-cache | L1 提模块常量；`MAX_CONTEXT_CHARACTERS` 构造缓存；黑板 `version` 计数 + L2（目标/总结/技能/ledger/todos/budget）按 `turnId+version+hash+skills` memoize（100 条 FIFO）；ledger 走 `getFileLedger()` 不拉 diff | `src/context/dynamic-context-assembler.ts`，`src/context/blackboard.ts` |
| 6.3 | 并行工具交错 `read-modify-write`，后写覆盖先写 | `src/tools/file-lock.ts`（新）：per-path promise 队列，同文件串行、不同文件并行，用完删键；edit/write/patch 接入 | `src/tools/file-lock.ts`（新），`src/tools/core-tools.ts`，`src/tools/extended-tools.ts` |
| 6.4 | `grep` 同步递归卡事件循环 + ReDoS + 跟随 symlink（循环/逃逸）+ 读 `.git`/二进制 OOM；`glob` 未走 jail + 正则注入 + 无界结果 + `Date.now()` 冒充 mtime + `**/*.txt` 顶层零命中 | 双双异步化：`opendir` + `lstat` 永不跟随链接 + 跳 `.git/node_modules/dist` + 文件/字节/条目上限 + 超时/abort + 二进制启发跳过；grep 并发 8 读、结果排序确定化、pattern 500 限、非法正则友好错；glob 子目录 jail 双重 containment、glob 通配转义后拼接、目录 mtime 实测、`**/` 按 basename 匹配（顺带修了顶层零命中） | `src/tools/core-tools.ts` |
| 6.5 | `read` 无大小上限（2G 日志 OOM） | 5MB 拒 + 行切片指引 | `src/tools/core-tools.ts` |
| 6.6 | 熔断器 `sha256+md5` 每次调用 + 空白/键序可躲 + 成功循环不触发 + 只认 A-B-A | FNV-1a + 参数归一化（排序键/trim）；成功重复阈值；滑动窗口任意环（A-B-C-A 照抓）；原断言文案不变；`resetTurn` 补 `modelIterations` 清零 | `src/engine/loop-detector.ts` |
| 6.7 | 错误分类仅 5 种 FATAL，429/401/overflow 全算 TRANSIENT 空转预算 | `RATE_LIMITED`/`PROVIDER_UNAVAILABLE`/`CONTEXT_OVERFLOW`(`needsCompaction`)/`ABORTED`(`retryable:false`，不破坏取消语义)/`MODEL_NOT_FOUND`；新增可选 `retryable/backoffMs/needsCompaction`，老调用方零改 | `src/engine/error-classifier.ts` |
| 6.8 | Planner `Set` 每调重建 + 同步读 package.json + 贪婪 `\{[\s\S]*\}` + catch 吞 FATAL（401/取消也回退假计划） | 模块常量；异步读；字符串感知平衡括号 `extractJsonObject()`（导出）；abort/401/403/404 重抛 | `src/engine/planner.ts` |
| 6.9 | `temperature`/`maxTokens` 定义了从没用过（硬编码 0.2） | config/env/单次三级透传进请求 body | `src/provider/openai-provider.ts` |
| 6.10 | 流解析丢 `data:{...}` 无空格帧 + `usage` 覆盖 + `finish_reason` 丢弃 + 非流 `message` 不认 + 并行 tool_call 串扰 + 逐行 warn 刷屏 | 已在前轮修空格帧/累加/截断/取消/日志截断；本轮补 `message` 回退 + `finishReason` 捕获透传（`CompletionResult.finishReason` + `StreamDeltaChunk.finishReason`） | `src/provider/stream-parser.ts`，`src/provider/types.ts` |
| 6.11 | compactor 日志无轮转/穿越/碰撞 | 文件名消毒 + 随机后缀 + LRU（100MB/200 文件） | `src/context/memory-compactor.ts` |

---

## 8. 第 7 节清账（本轮）

| # | 原遗留项 | 处理 | 文件 |
|---|----------|------|------|
| 8.1 | Worker/DirectLoop 内核统一 | 新 `agent-loop-core.ts`（聚合/解析/执行/桥接/分类复用），两端接入；DirectLoop 顺带修 silent-`{}`、串行、usage 覆盖 | 见 6.1 |
| 8.2 | 三层缓存物化 | L1 常量 + 黑板 version + L2 memoize + 轻 ledger | 见 6.2 |
| 8.3 | 工具并发文件锁 | per-path promise 队列，edit/write/patch 接入（20 并发写实测无丢失） | 见 6.3 |
| 8.4 | grep/glob 异步化 | `opendir`+`lstat` 永不跟随链接 + 上限/超时/abort/并发读；另修 `**/` 顶层零命中 | 见 6.4 |
| 8.5 | export 流式 + delete 递归 CTE | chunked 流式（O(1) 内存）+ 递归 CTE 全后代单事务删（孙辈实测清零）+ clear 事务化 | 见 3.10/3.11 |
| 8.6 | cwd 存在性强制 | 折中：默认保持逻辑上下文语义（兼容 list 过滤键），新增 `strictCwd` 选项 + `MYAGENT_STRICT_CWD` 供加固部署 | `src/index.ts` |
| 8.7 | `subagentSteps` 错挂 | 按 `taskDescription` 精确匹配、每 child 只消费一次、batch 逐 spec 匹配；无 args 的老 fixture 宽容首个未消费；测试 fixture 改 realistic `{args}` 形状 | `src/dashboard/dashboard-service.ts`，`tests/hierarchical-session-telemetry.test.ts` |
| 8.8 | edit/write 跨进程 TOCTOU | `WorkspaceJail.openWorkspaceFile()`：symlink 预解（仍 jail 校验）+ `O_NOFOLLOW` 打开，fd 钉死 inode，swap 变 ELOOP 拒绝；edit 加 5MB 上限；write `O_EXCL` 原子防存在竞态 | `src/security/workspace-jail.ts`，`src/tools/core-tools.ts`，`src/tools/extended-tools.ts` |
| 8.9 | 工具级超时/并发上限 | 网关信号量（默认 8，`MAX_TOOL_CONCURRENCY`）+ 等待超时（默认 120s，`MAX_TOOL_TIMEOUT_MS`，钳 5s..600s）+ caller/timeout 联动 abort；race 兜底不等待忽略 signal 的工具；实测 hang 工具 5s 熔断并通知 abort，20 并发 fast 全过。附带修 `Promise.race` 漏 `run` 致永久 hang 的真 bug | `src/tools/tool-registry.ts` |
| 8.10 | 状态机语义 | 法定语义注释 + `isTerminalState()` / `canRetryFrom()`；`transitionTo` 报错附允许列表；终态重入仅经显式 retry（`setPrompt`/`resumeTask` + `BreakpointResumer` 全完成拒绝），COMPLETED 线程重跑保持幂等 no-op | `src/runtime/state-machine.ts` |
| 8.11 | 配置集中化 | 新 `src/config/agent-config.ts`（校验+钳制，每次 fresh 读不断测试）；loop-detector/worker/direct-loop/task-runner/assembler 全迁移 | `src/config/agent-config.ts`（新） |
| 8.12 | sanitize 丢 id + `choices[n>1]` 丢弃 | 缺 id 生成占位 id 保配对；多 choice 内容拼接 + tool index 按 choice 命名空间（`ci*1000`）；实测 `AB` + `stop` 透出 | `src/provider/openai-provider.ts`，`src/provider/stream-parser.ts` |
| 8.13 | SSE 广播鉴权/CORS/`handleDashboard` 前置 | `HttpTransport` 加 `authToken`（`MYAGENT_HTTP_TOKEN`）：`/rpc`·`/events`·`/api/*` 要 Bearer，`/health` 保持开放；开鉴权后 CORS 回显 Origin + `Vary`；非 loopback 无 token 启动告警 + `--host=` 参数。SSE 仍是可信客户端通道（见残留 R.3） | `src/protocol/http-transport.ts`，`src/index.ts` |
| 8.14 | 契约修复（顺手） | `saveRunSummary` 忽略 `workspaceRoot` 写全局目录，与 test/run-task/design.md/README 四方契约相悖，改回 workspace `.agent/tasks/<id>/`（此前靠 /tmp 残留文件假装通过） | `src/runtime/artifacts.ts` |

---

## 10. 第 9 节清账（本轮，四项全修）

| # | 原残留项 | 处理 | 文件 |
|---|----------|------|------|
| 10.1 | R.1 SSE 出站广播 | SSE 支持 `?sessionId=`（可重复/逗号分隔，上限 100）订阅；`send()` 按 `sessionId/threadId/turnId`（含嵌套 update）定向投递，未订阅该 session 的收不到；无参老客户端保持全量兼容；加 25s 心跳 + 关闭清理。实测：订阅端只收到 sess_A，兼容端两者都收到。`HttpAcpClientTransport.connect(sessionIds?)` 透传订阅 | `src/protocol/http-transport.ts`，`src/client/http-client-transport.ts` |
| 10.2 | R.2 MCP 孤儿进程 | stdio spawn 改 `detached` 进程组；`close()`/请求超时/外部 abort 一律进程组杀 + 断连标记（wedged server 不再遗留）；`request()` 接 `AbortSignal`（超时与取消竞态安全，`settled` 守卫 + timer unref）；响应 buffer 8MB 上限；HTTP 变体加 15s/60s 超时 + signal 合并；`McpManager` 注入工具透传 `ctx.abortSignal`（接口兼容，可选参数） | `src/mcp/mcp-client.ts`，`src/mcp/mcp-manager.ts` |
| 10.3 | R.3 headless question 记录式 | CLI（`run-task.ts`）注册 `onCreateElicitation`：TTY 下 readline 真阻塞问答并回 `accept/cancel`，非 TTY 明确 `cancel` 并打印问题（不再伪造 submit）。`question` 工具经 `elicitation/create` 桥接，答案写黑板；实测 `User response (accept): yes` | `scripts/run-task.ts`，`src/tools/extended-tools.ts`（桥接前轮已埋） |
| 10.4 | R.4 `getSessionDetail` 大查询 | 家族 steps 单查询（子查询代替动态 IN，999 变量上限崩溃消除）+ turns/steps 全显式列 + `user_prompt` 列缺失探测（老 fixture 库兼容，修了 `multiagent.db` 回归）+ sessionRow 显式列。往返：7→5；内存：详情仍全量（单会话级可接受，export 已流式） | `src/dashboard/dashboard-service.ts` |
| 10.5 | 顺手：回归修复 | `Promise.race` 漏 `run` 致全工具永久 hang（全量套件 180s 卡死根因）；`saveRunSummary` 无视 `workspaceRoot`（靠 /tmp 残留假装通过）改回四方契约路径；dashboard fixture 改 realistic `{args}` 形状 | `src/tools/tool-registry.ts`，`src/runtime/artifacts.ts`，`tests/hierarchical-session-telemetry.test.ts` |

---

## 12. 第 11 节清账（本轮：R.5/R.6/R.7 + 网关/写路径/解析）

| # | 原残留项 | 处理 | 文件 |
|---|----------|------|------|
| 12.1 | R.5 MCP 超时后不自动重挂 | `McpManager.callServerTool()`：传输死亡错误（超时/abort/断连/崩溃）自动重挂一次并重试；重挂按 server 去重 + 2s 冷却；注入工具经 manager 路由（接口兼容）。实测 black-hole server 超时熔断且进程组被回收 | `src/mcp/mcp-manager.ts` |
| 12.2 | R.5b MCP 孤儿进程 | stdio `detached` 进程组；`close()`/超时/abort 组杀 + 断连；请求接 `AbortSignal`（`settled` 守卫 + timer unref）；响应 buffer 8MB 熔断；HTTP 变体超时 + signal 合并；注入工具透传 abort | `src/mcp/mcp-client.ts` |
| 12.3 | R.6 SSE 订阅自报 | `sseStrict` 选项 + `MYAGENT_SSE_STRICT`：开启后 session 定向流量只投递显式订阅者（legacy 不再兜底）；自动 sessionId 加 crypto 随机段不可猜；`connect(sessionIds?)` 透传；CLI `--host=` + 非 loopback 无 token 告警。实测 strict 下订阅端 1A/0B、legacy 0A/0B | `src/protocol/http-transport.ts`，`src/client/http-client-transport.ts`，`src/index.ts` |
| 12.4 | R.7 非 TTY question 无着落 | 新 `ElicitationBroker`（进程单例）：`createElicitationBridge` 对 dispatcher 与 broker 双赛，先答先得、输者撤销；Dashboard 新增 `GET /elicitations/pending` + `POST /elicitations/answer`（bounded body）；CLI（run-task）注册 TTY readline 真阻塞 handler，非 TTY 明确 cancel；`question` 工具加 abort 竞态；broker 条目超时 + 200 条上限。实测 ask→pending→answer 全链通 | `src/engine/elicitation-broker.ts`（新），`src/engine/agent-loop-core.ts`，`src/tools/extended-tools.ts`，`src/dashboard/dashboard-router.ts`，`scripts/run-task.ts` |
| 12.5 | 工具网关无上限 | 信号量并发门（默认 8，`MAX_TOOL_CONCURRENCY`）+ 等待超时（默认 120s，`MAX_TOOL_TIMEOUT_MS` 钳 5s..600s）+ caller/timeout 联动 abort + 不等待忽略 signal 的工具；实测 hang 工具按配置熔断并通知 abort | `src/tools/tool-registry.ts` |
| 12.6 | 写路径 TOCTOU | `WorkspaceJail.openWorkspaceFile()`：symlink 预解（仍 jail 校验）+ `O_NOFOLLOW`，fd 钉死 inode；write `O_EXCL` 原子防存在竞态；edit 5MB 上限 | `src/security/workspace-jail.ts`，`src/tools/core-tools.ts`，`src/tools/extended-tools.ts` |
| 12.7 | 配置散落 | 新 `agent-config.ts`（校验+钳制、fresh 读不断测试），loop-detector/worker/direct-loop/task-runner/assembler 全迁移 | `src/config/agent-config.ts`（新） |
| 12.8 | 解析小项 | sanitize 缺 id 生成占位保配对；多 choice 内容拼接 + tool index 按 choice 命名空间；HTTP token 门 + CORS 回显（`checkAuth` 误替换 `start` 的事故当场修复） | `src/provider/*`，`src/protocol/http-transport.ts` |

---

## 13. 残留（诚实版，v4 — 目前为空）

- 本轮后无已知 P0–P2 残留。观察项：MCP 重挂失败时错误透传（需手动 remount）；SSE strict 默认关闭（兼容优先）；broker 默认 10min 超时（`MYAGENT_ELICITATION_TIMEOUT_MS` 可调）。

---

## 11. 残留（诚实版，v3 — 历史归档，R.5/R.6/R.7 已在 §12 清账）

- **R.5 MCP 超时后不自动重挂**：超时/取消杀进程组后该 server 标记断连，后续调用 fast-fail，需手动 `mcp/unmount` + `mcp/mount`（或重启）。自动重挂待立项。
- **R.6 SSE 仍信任订阅声明**：`?sessionId=` 是客户端自报，恶意订阅者可订阅他人 session。配合 `MYAGENT_HTTP_TOKEN` 使用；细粒度 ACL 待产品决策。
- **R.7 非 TTY 的 dashboard resume 下 question 仍 UNANSWERED**：如实记录不幻觉；真阻塞需交互运行时，待立项。

---

## 9. 残留（诚实版，v2 — 历史归档，R.1–R.4 已在 §10 清账）

- **R.1 SSE 出站请求可见性**：agent→client 主动请求（permission 载荷）仍广播给全部 SSE 订阅者。根治需按 session 订阅重做传输层；现以 token 门 + 非 loopback 告警收敛到可信客户端。
- **R.2 MCP 工具超时**：网关 race 不再无限等待，但忽略 signal 的 MCP 子进程可能成孤儿。需 `mcp-client` spawn 接 signal + 进程组杀（`bash` 同款），单独立项。
- **R.3 `question` 无 dispatcher 时仍是记录式**：headless 明确 UNANSWERED，比原来诚实；真阻塞需 TUI/CLI 起事件循环，待交互运行时立项。
- **R.4 `getSessionDetail` 仍是 6 往返 + `SELECT *`**：错挂已修、list 已收敛；详情大查询重写（CTE 合并 + 列裁剪 + IN 分批）风险中等，待单独立项。

---

## 7. 有意未动 / 后续（历史归档，多数已在 §8 清账）

- **cwd 存在性强制**：试过，不兼容 `session/list` 的 cwd 过滤键语义（测试用 `/workspace/projectA` 等虚拟键）而回退。边界由每线程 jail + `requireAuth` 保证。
- **`getSessionDetail` 的 `subagentSteps` 归属启发式**（`childRows.find` 恒 true 错挂）：本轮未动——改精确匹配需调用链透传 callId，风险大于收益，待协议层加 parent 字段后修。
- **`edit/write` TOCTOU（check-then-act）**：file-lock 已消同进程竞态；跨进程/符号链接调包需 `O_NOFOLLOW` fd 化重写，待单独立项。
- **工具级超时/并发上限**（`tool.execute` 无 `Promise.race`，LLM 并发 N×bash）：待 `p-limit` + 每工具超时。
- **状态机 `COMPLETED→RUNNING` 宽松回迁**：为 retry/resume 预留，动前需先定语义。
- **配置集中化**（`MAX_STEPS` 等散落 `Number(env)`）：`AgentConfig` 单例待立项。
- **`sanitizeMessages` 连续 assistant 乱序**、**`choices[n>1]` 丢弃**：低频边缘，待 Provider 下一轮。
- **HTTP SSE 主动请求广播、`handleDashboardHttpRequest` 鉴权前置、CORS `*`**：需产品决策（鉴权模型），未动。
