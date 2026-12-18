# Primoria 改成无服务器架构：方案说明

2026-12-16 · 基于仓库 `e2c32e7d` 的代码阅读和各平台当前公开文档；已经过一轮 Gemini 对照代码的独立审核。

## 0. 结论

- **能做到：** 改完后不再需要租服务器，固定月费可以降到 $0。AI Token 和域名照常付费。
- **代价：** 要改动 4 大块代码和十几处细节，一个人全职粗估 3–4 周。之后要一直遵守新的硬限制：单次函数最长 300 秒，Vercel 免费档只能用于个人非商业项目，Supabase 免费项目一周没有活动会被暂停。
- **适合：** 作品集、比赛演示、几十人以内的试用。
- **不适合：** 正式收费运营，或很多人同时生成课程。

---

## 1. 现在为什么离不开服务器

生产环境用 `docker-compose.supabase.yml` 部署在一台 VPS 上。数据库已经在 Supabase，除数据库以外的进程都在这台机器上：

| 容器 | 作用 | 为什么要常驻 |
|---|---|---|
| `web` | Next.js 页面和 API | 执行 `next start`，进程一直运行 |
| `agent` | AI 导师（LangGraph + deepagents） | 启动后后台循环每 250 ms–30 s 去数据库领取任务（`apps/agent/src/runtime/runner.mjs`），领到后运行导师图，把事件写入 `agent_runtime` 表。浏览器请求通过 SSE 每 100 ms–2 s 从表里读取事件并推送（`apps/agent/src/server.mjs` 的 `streamRun`） |
| `worker-lesson-generation` | 生成课时内容 | 循环领取任务，每进程 4 个并发槽，每节课最多 8 个写作批次同时调用模型 |
| `worker-learning-progress` | 课后更新掌握度、推荐下一步 | 同样的领任务循环 |
| `worker-extractor` | 新用户资料整理、上传讲义建知识图谱、提取学习者信息 | 同样的领任务循环 |
| `caddy` | HTTPS 入口 | 一直监听 80/443 端口 |
| `migrate` / `agent-migrate` | 上线时建表 | 一次性运行 |

三个 worker 的共同点（见 `apps/web/src/workers/*.ts`、`apps/web/src/lib/courses/*-jobs.ts`）：

- 没有任务时，每 2.5–30 秒查一次队列。
- 每 10 秒写一次心跳。
- 每个任务的租约是 5 分钟，每 60 秒清理一次过期的租约。
- 还会定期补建漏掉的任务，例如 `reconcileMissingExtractorJobs`、`reconcileExpiredProfileIntakes`（`extractor-worker.ts`）。

这种"一直开着、不断问数据库有没有活"的程序，只能运行在一台一直开着的机器上。

另外，网站本身有几处用 Next.js 的 `after()` 在返回响应之后接着干活，例如新用户目标定位、课程大纲补充描述、生成课程封面、讲义语义索引。这些在 VPS 上没有时间限制，搬到 Vercel 后会和所在接口共享 300 秒的上限。

**有利的一点：** 任务队列本来就建在 Postgres 里。领取用 `FOR UPDATE SKIP LOCKED`，带租约、重试次数、断点（checkpoint）。所以要改的主要是**由谁、在什么时候去执行任务**，队列表和数据基本不用动。

---

## 2. 改完以后长什么样

```
浏览器
  │
  ▼
Vercel（Next.js，函数区域设为新加坡 sin1）
  ├─ 页面 + 原有 API 接口                     ← 原来的 web 容器
  ├─ /api/agent-runtime/agent                  ← 原来的 agent 容器，改成每次请求运行一轮
  ├─ /api/agent-runtime/runs/[id]/cancel       ← 原来 agent 的取消接口
  ├─ /api/jobs/run                             ← 原来的 3 个 worker，改成每次调用处理一个任务（或一段）
  └─ /api/jobs/sweep                           ← 补漏：遗漏、要重试、租约过期的任务和导师对话
  │
  ▼
Supabase（新加坡，已在用）
  ├─ Postgres + pgvector                      ← 基本不变
  ├─ Storage                                  ← 已用于存图片；新增：上传的讲义和聊天附件也直接存这里
  └─ Cron（pg_cron + pg_net）                 ← 新增：每分钟调用一次 /api/jobs/sweep，代替 worker 的循环
  │
  ▼
DeepSeek / Gemini / MiniMax                   ← 不变
```

**任务怎么被触发：先推送，再补漏。**

1. **推送：** 入队的地方（`enqueueLessonGenerationJob` 等，十几处）在**事务提交之后**调用一次 `/api/jobs/run`，相当于现在 agent 里的 `wakeWorker()`。
   - 有几处入队写在数据库事务里面（`lib/materials/folders.ts`、`lib/materials/store.ts`、`app/api/courses/[id]/quiz/route.ts`），触发必须放在事务提交以后，不然 worker 可能读不到新任务。
   - `/api/jobs/run` 收到请求后马上返回 202，真正的处理放进 `after()`。这样发起方不会被拖住，也不会占用发起方那次调用的 300 秒。
   - 发起方要 `await` 这次调用，或者把它交给 `after()`/`waitUntil`，只等对方返回 202 即可，很快。不能发出请求就不管：Vercel 函数返回后，没等完的请求可能被冻结、根本发不出去。所有入队的地方统一用一个辅助函数触发，包括 `/api/jobs/run` 自己处理任务时新产生的任务（例如 `intake-processor.ts`）。
2. **补漏：** Supabase Cron 每分钟带密钥调用一次 `/api/jobs/sweep`。它负责：
   - 被漏掉的、失败后要重试的、函数中途被杀导致租约过期的任务。
   - 中断的导师对话（`recoverStaleRuns`）。
   - 原来 extractor worker 里的两个定期补建（`reconcileMissingExtractorJobs`，以及新用户资料超时后的 `buildOnboardingCourseIfReady`）。

   - sweep 也要马上返回 202，把工作放进 `after()`。Supabase 发 HTTP 请求用的 pg_net 默认约 5 秒超时，同步做完再返回，会被记成调用失败。
   - 要确认 Vercel 的部署保护（Deployment Protection）不会挡住 Cron 和这些内部调用。

   不用 Vercel 自带定时任务的原因：Vercel 免费档的定时任务每天只能运行一次，而且触发时间会浮动最多 59 分钟。
3. **放行内部调用：** `src/proxy.ts` 对所有 `/api/*` 生效，`lib/auth/origin.ts` 会拒绝没有浏览器 `Origin` 头的 POST，返回 403。导师接口、`/api/jobs/*` 被服务器自己或 Supabase Cron 调用时不会带这个头，所以这几个接口要改成凭内部密钥放行。

---

## 3. 每一块具体怎么改

### 3.1 网站本体（web）：改动小，但细节多

- **部署：** 部署到 Vercel 免费档（Hobby），函数区域设为 `sin1`，靠近新加坡的数据库。免费档只能选一个区域。去掉 Caddy，HTTPS 和域名由 Vercel 提供。
- **数据库连接：** 改用 Supabase 的事务连接池（6543 端口）。
  - `apps/web/src/lib/db/client.ts` 已经按端口决定连接池大小，并且设置了 `prepare: false`。
  - 但还有其他地方另开连接池：`lib/knowledge-graph/search.ts` 自己开了一个 `pg.Pool`（max 4），合并进来的 agent 还有 `run-store.mjs`、`checkpointer.mjs`、`course-store.mjs` 各自的连接池。无服务器环境会同时起很多实例，这些池都要压到每个实例 1–2 个连接，或者合并成一个。
  - 数据库证书：现在通过 `NODE_EXTRA_CA_CERTS` 指向 Docker 里的 `/app/docker/certs/supabase-prod-ca-2021.crt`，Vercel 和 GitHub Actions 里都要另外配置。`checkpointer.mjs` 的连接池还没有传入 SSL 设置，要补上。
- **上传大小：** Vercel 函数的请求体默认上限是 4.5 MB，有两处会超：
  - 讲义上传：单个文件上限 8 MB（`lib/materials/limits.ts`）。
  - 导师聊天附件：单个 10 MB、合计 20 MB（`lib/ai/attachments.ts`），而且是以 base64 放进 `/api/copilotkit` 的请求体，体积还会再大三分之一。

  稳妥的改法：浏览器拿到签名地址后把文件直接传到 Supabase Storage，接口只接收文件路径。省事的改法：设置 `VERCEL_SUPPORT_LARGE_REQUEST_BODY=1`，上限提到 20 MiB，但这还是公测功能，而且聊天附件合计 20 MB 转成 base64 后仍然超出。所以聊天附件要么也走 Storage，要么把上限降下来。
- **打包要带上的文件：** Vercel 只会打包代码里能追踪到的文件，下面两处是在运行时按路径加载的，要用 `outputFileTracingIncludes` 显式带上：
  - Mermaid 校验在独立线程里运行 `src/lib/courses/mermaid-validation-worker.mjs`。这个线程是故意隔离的，因为它要修改 `window`、`document` 等全局变量，放在主线程会影响同时进行的其他请求。所以要保留线程，只把文件带上。
  - PDF 解析通过 `pdf-parse/worker` 的 `getPath()` 加载 worker 文件（`lib/ai/document-text.ts`）。
  - `next.config.ts` 里列着 `@napi-rs/canvas`，但 `package.json` 没有这个依赖，可以顺手删掉。
- **健康检查：** `/api/health` 现在会因为两件事返回 503：
  - 没有 worker 心跳（`job-queue-health.ts` 的 `workerUnready`）。
  - 连不上独立的 agent 服务（`lib/health/readiness.ts` 的 `checkAgentReadiness`，访问 `${PRIMORIA_AGENT_URL}/health/ready`）。

  改完后这两项都要去掉或改写。"最老排队任务等了多久"已经有了（`oldestQueuedSeconds`），可以保留。
- **现有的 `after()` 后台活：** 上面第 1 节提到的几处，在 Vercel 上会被 300 秒截断。讲义语义索引（`lib/materials/semantic-index.ts`，最多 400 个分块的 embedding）最可能超时，要么改成队列任务，要么分批处理。

**为什么选 Vercel，不选 Netlify 或 Cloudflare：**

- Netlify 的普通函数默认 10 秒就超时，申请后最多也只能到 26 秒，一次模型调用都不一定跑得完。
- Cloudflare Workers 不是完整的 Node 环境，`worker_threads`、`pdf-parse` 都会有问题。
- Vercel 是 Next.js 的原生平台，免费档单次函数最长 300 秒。

### 3.2 AI 导师（apps/agent）：改动中等

**现在的流程：**

1. 浏览器调用 web 的 `/api/copilotkit`。
2. CopilotKit 把请求转给 `${PRIMORIA_AGENT_URL}/agent`。
3. agent 服务把这次请求登记成一条 run，后台循环领取后运行导师图，事件写进数据库。
4. 请求一边从数据库读事件，一边推给浏览器。
5. 用户点停止时，CopilotKit 调用 `${PRIMORIA_AGENT_URL}/runs/{id}/cancel`。

**改法：** 把 `server.mjs` 里的接口原样搬进 Next.js，统一挂在 `/api/agent-runtime/` 下面，子路径保持 `/agent`、`/runs/[id]`、`/runs/[id]/cancel`。然后把 `PRIMORIA_AGENT_URL` 设为 `https://<域名>/api/agent-runtime`，这样 `copilotkit/route.ts` 拼路径的代码不用改。

每次 `/agent` 请求这样处理：

1. `ensureRun` 登记这轮对话（不变）。
2. 如果是新的一轮，**马上**开始运行导师图，再把这个 Promise 交给 `waitUntil`（或 `after(promise)`），让平台在响应结束后也等它跑完。
   - 不能写成 `after(() => 运行导师图)`：Next.js 会等响应结束后才执行这个回调，而响应要等导师跑完才结束，两边互相等待，会卡死。
   - 运行过程沿用 `runner.mjs` 的逻辑，包括每 10 秒续一次租约。租约默认只有 30 秒（`AGENT_RUN_LEASE_MS`），不续约的话，超过 30 秒的回合在写事件时就会因为租约丢失而失败。
   - 需要在 `run-store.mjs` 加一个按 id 领取的 `claimRun(runId)`，代替循环里的 `claimNext`。
3. 响应继续从数据库读事件推给浏览器（`streamRun` 不变），所以断线重连还能接上。
4. 对话状态仍然存在 Postgres 的 checkpointer 里（`runtime/checkpointer.mjs`），每次函数调用之间不会丢失。

**要一起搬的文件：** 导师用到 `apps/agent/skills/`。

- `graph.mjs` 用 `FilesystemBackend({ rootDir: process.cwd() })` 读取 `/skills/`。
- `tools/visualization.mjs` 用相对路径读取 `skills/stem/*.md`。

搬进 web 以后 `process.cwd()` 变了，也不会自动打包另一个包的文件。所以要把 `rootDir` 改成明确的路径，并把 `skills/**` 加进 `outputFileTracingIncludes`。

**限制和超时处理：**

- 每轮对话必须在 300 秒内结束，推送事件的响应本身也最长 300 秒，超过就靠前端断线重连。
- 评测记录（`apps/agent/.eval-results/tutor-benchmark/`）里单轮延迟 p95 约 2.4 秒，离上限很远。调用工具很多的回合（建课程卡、出题、画图）会长一些，上线前要实测。
- 如果函数在中途被杀，续约就停了，租约 30 秒后过期。
  - 现在由 agent 启动时调用一次 `recoverStaleRuns()` 来处理过期的对话，改完后没有"启动"这回事了，所以要放进每分钟的 `/api/jobs/sweep`。
  - 处理结果是重新排队，或者标成"已中断"，用户看到 "Agent run was interrupted. Please retry."。
  - 重新排队的对话也由 sweep 领取执行。
- 导师对话记录的定期清理（`run-store.mjs` 的 `prune`）要跨几张表删除，而且在一个事务里完成。所以不改写成 SQL，而是让 sweep 每天调用一次现有的 `prune()`。

**一个取舍：** 上面的做法是 CopilotKit 接口通过 HTTP 调用同一站点的导师接口，每轮对话会有两个函数同时在等，免费额度里的"内存时长"要算两份。进阶做法是在 `copilotkit/route.ts` 里把导师直接挂成进程内的 agent，省掉这一跳，但要多改接入代码。建议先用 HTTP 做法上线，额度紧张时再改。

### 3.3 三个后台 worker：改动最大

思路：不再有"一直循环领任务"的进程。每次 `/api/jobs/run` 被调用时，按优先级领取一个任务，在时间预算内做完，或者做一部分后保存断点退出。

| 任务 | 一次大概多久 | 改法 |
|---|---|---|
| 课后掌握度和推荐（learning-progress） | 很短：只读写数据库，按规则计算，**不调用模型** | 直接搬 |
| 新用户资料整理、提取学习者信息（extractor） | 短，单次模型调用 | 直接搬 |
| 上传讲义建知识图谱（extractor 里的 lecture KG） | 有上限：讲义先压缩成不超过 4 万字的摘要（`MATERIAL_DIGEST_BUDGET_CHARS`），再调用一次建图模型（超时 120 秒），最多再调一次 20 秒的排序 | 直接搬，一次调用做完，约 140 秒以内 |
| **生成一节课（lesson-generation）** | 最长：规划 → 最多 8 批同时写作 → 配图 → 校验 → 保存 | 改成"分段执行"，见下面 |

**课时生成怎么拆：** `lib/courses/lesson-generation-processor.ts` 已经按阶段保存断点：规划结果存一次，每个写作批次各存一次，重新开始时会跳过已经完成的批次。分段的思路是：一次调用用到大约 240 秒就不再开始新的批次，保存断点、释放租约，再触发下一段，下一段从断点继续。

要补三处，否则分段会出问题：

1. **给每次模型调用加时间预算。**
   - 一个写作批次内部最多重试 3 次，每次超时 120 秒（`block-writer.ts`），最坏要 360 秒。
   - Gemini 配图调用（`lib/ai/media/gemini-image.ts`）目前没有设置超时。
   - 要把"本次调用还剩多少秒"作为取消信号传进写作和配图调用，时间到了就中止，未完成的批次留给下一段。
2. **主动让出不能算作失败。** 领取任务时会无条件执行 `attempts = attempts + 1`（`lesson-generation-jobs.ts`），而 `MAX_WORKER_ATTEMPTS = 2`。如果每一段都重新领取，第二次续跑就会被判定"次数用完"。要新增一个"已让出"状态，续跑时不增加次数。
3. **触发下一段的方式。** `/api/jobs/run` 先返回 202，再在 `after()` 里做事，做完一段后调用自己触发下一段，只等对方返回 202 就结束。这样不会层层嵌套，超过 300 秒。

**原来由循环顺带完成的事，要搬到别处：**

- 每 60 秒清理过期租约，以及两个定期补建 → 放进 `/api/jobs/sweep`。
- worker 心跳表 → 不再需要，健康检查改成看队列积压。

**为什么自己实现，而不用托管的流程引擎：** Vercel Workflow（免费档每月 5 万事件）和 Inngest（免费每月 5 万次执行）也能做这件事。但现有的租约、断点、重试代码已经很完整，再引入一家服务等于多一层依赖、多一份额度要盯。建议沿用现有队列，只加上 Supabase Cron。

### 3.4 部署流程和测试

- **建表：** 现在由 `migrate`、`agent-migrate` 两个一次性容器完成。改成在 GitHub Actions 里，部署前执行同样的迁移命令。`DATABASE_MIGRATION_URL` 目前不在 `.github/workflows/ci.yml` 里，要新加一个 CI 密钥和一个迁移步骤，同样要配好数据库证书。
- **环境变量：** `AGENT_RUN_LEASE_MS`、`AGENT_RUN_CONCURRENCY` 等原来由 `server.mjs` 读取的设置，改成在 web 一侧读取。
- **知识图谱初始数据：** 已经在 Supabase 里，不用重新导入。
- **集成测试：** `e2e/onboarding.smoke.mjs`、`e2e/learning-path.smoke.mjs`、`e2e/tutor-runtime.smoke.mjs` 都会自己启动 worker 或 agent 进程，要改成调用新的接口。
- **迁移期间两套并行：** Vercel 部署跑通、观察一周后，再把域名切过去、退掉 VPS。

---

## 4. 免费额度够不够

| 平台 | 免费档限制 | 对 Primoria 的影响 |
|---|---|---|
| Vercel Hobby | 单次函数最长 **300 秒** | 课时生成要分段；现有的 `after()` 后台活要检查 |
| | 每月 100 万次调用、4 小时 CPU、**360 GB·小时内存时长** | 等模型回复时不算 CPU，但算内存时长，这是最先用完的一项 |
| | 函数内存上限 2 GB，只能选一个区域 | 区域设为 sin1 |
| | 请求体上限 4.5 MB | 讲义和聊天附件改成直传 Storage |
| | **只限个人非商业用途** | 一旦收费，就要升级 Pro（$20/月） |
| | 超额**不会扣钱**，但相应功能要等 30 天后才能再用 | 演示期间超额，网站会停用最多 30 天 |
| | 定时任务每天只能一次 | 改用 Supabase Cron |
| Supabase Free | 数据库 500 MB（现在约 39 MB） | 够用 |
| | 每月出站流量 5 GB | 和现在一样，Vercel 读数据库也算流量 |
| | **一周没有活动会暂停项目**，没有自动备份 | 用免费的外部监控每几分钟访问一次 `/api/health`，保持活跃；要自己定期导出数据 |

**内存时长粗算：** 按每个函数 2 GB 内存保守估计。

- 一轮导师对话按 30 秒算。因为 CopilotKit 和导师接口两个函数同时在等，算两份，约 0.033 GB·小时，360 GB·小时大约够 1 万轮。
- 一节课的生成调用合计按 3 分钟算，约 0.1 GB·小时，大约够 3,600 节课。
- 两者共用同一份额度。

Vercel 的 fluid compute 会让多个请求共用同一个实例一起等待，所以实际消耗会比这个数低。

**结论：** 演示和几十人试用够用。上百个活跃用户每天生成课程，就会碰到上限。

---

## 5. 风险和代价

1. **300 秒是硬上限。** 课时生成的分段、时间预算和"主动让出"如果写错，任务会卡在一半，或者被误判为失败。这是整个方案最需要测试的地方。
2. **商用限制。** 不能在 Vercel 免费档上收费运营。
3. **冷启动。** 闲置一段时间后，第一个请求要加载 LangGraph、Mermaid 等较大的依赖，可能慢几秒。
4. **超额会停服，而不是扣钱。** 演示中途可能因为额度用完而停用。
5. **Supabase 暂停和备份。** 免费项目一周没有活动会暂停，也没有自动备份。
6. **排查问题更麻烦。** 日志分散在 Vercel 和 Supabase 两边，不像现在 `docker compose logs` 一条命令就能看完。
7. **周边都要更新。** 文档（README、AGENTS.md、`docs/supabase-deployment.md`）、健康检查、三个集成测试都要跟着改。

---

## 6. 工作量和步骤（一个人全职粗估）

| 阶段 | 内容 | 粗估 |
|---|---|---|
| P0 验证 | 在 Vercel 预览环境跑通网站，先不含导师和 worker：sin1 区域、数据库证书、连接池上限、Mermaid 和 PDF worker 文件打包、内部接口放行 Origin、冷启动时间、函数打包体积（合并 agent 后会带上 LangGraph、deepagents、JSDOM、mermaid、pdfjs，要确认没超过 Vercel 的函数大小上限） | 2–3 天 |
| P1 后台任务 | `/api/jobs/run` 和 `/api/jobs/sweep`、事务提交后触发、Supabase Cron、搬入补建和清理；课时生成分段（时间预算、"已让出"状态、自我触发）；讲义语义索引改成队列任务；健康检查 | 约 1.5 周 |
| P2 AI 导师 | 接口搬进 `/api/agent-runtime/*`、按 id 领取、马上开始运行并保留续约、`skills/` 打包、sweep 处理中断的对话、超时测试 | 4–6 天 |
| P3 上传直传 | 讲义和聊天附件改成签名地址直传 Storage | 2–3 天 |
| P4 收尾 | CI 跑迁移、更新文档和三个集成测试、两套并行一周、切换域名、退掉 VPS | 3–4 天 |
| **合计** | | **约 3–4 周** |

---

## 7. 三条路对比

| | 继续用现在的 VPS | 换免费虚拟机（如 Oracle Cloud Always Free） | 改成无服务器 |
|---|---|---|---|
| 固定月费 | VPS 月租 | $0 | $0 |
| 改代码 | 不用改 | 基本不用改，Docker Compose 直接用 | 大改，约 3–4 周 |
| 单个任务时长 | 不限 | 不限 | 最长 300 秒 |
| 运维 | 自己管服务器 | 自己管服务器 | 平台托管 |
| 能否商用 | 能 | 能 | Vercel 免费档不能 |
| 主要风险 | 每月花钱 | 注册要绑信用卡，经常抢不到机器，长期闲置可能被回收 | 分段逻辑出错；超额停服 |

## 8. 建议

- **如果只是想省掉 VPS 的钱：** 改架构不划算。3–4 周的工作量，换来的是一组新的硬限制。先试免费虚拟机，代码不用动。
- **改架构真正的好处**是不用再管服务器，而且用户少时自动缩到零。适合"长期挂着当作品集，偶尔有人用"的情况。
- **如果决定要改：** 先做 P0。花 2–3 天在 Vercel 预览环境验证网站本体能跑起来，确认冷启动、打包和数据库连接都没问题，再决定是否继续 P1–P4。

---

### 依据

- Vercel 函数时长和 Hobby 限制：[Hobby plan](https://vercel.com/docs/plans/hobby)、[Functions limits](https://vercel.com/docs/functions/limits)、[Fluid compute 默认值](https://vercel.com/changelog/higher-defaults-and-limits-for-vercel-functions-running-fluid-compute)、[Functions 用量与价格](https://vercel.com/docs/functions/usage-and-pricing)
- Vercel 请求体上限：[Functions limits](https://vercel.com/docs/functions/limitations)、[20 MiB 公测](https://vercel.com/changelog/vercel-functions-now-support-request-bodies-up-to-20mib)
- Vercel 定时任务：[Cron usage and pricing](https://vercel.com/docs/cron-jobs/usage-and-pricing)、[每个项目 100 个](https://vercel.com/changelog/cron-jobs-now-support-100-per-project-on-every-plan)
- Vercel 函数区域：[Configuring regions](https://vercel.com/docs/functions/configuring-functions/region)
- Vercel Workflow 价格：[Workflow pricing](https://vercel.com/docs/workflows/pricing)
- Netlify 函数超时：[Background functions 公告（同步函数 10 秒）](https://www.netlify.com/blog/2020/10/29/announcing-background-functions/)
- Supabase 免费项目暂停：[Project pausing](https://supabase.com/docs/guides/platform/free-project-pausing)
- Supabase Cron 调用 HTTP 接口：[Scheduling functions](https://supabase.com/docs/guides/functions/schedule-functions)、[Cron quickstart](https://supabase.com/docs/guides/cron/quickstart)
- Supabase Edge Functions 限制（作为对比，免费档单次 150 秒）：[Edge Functions limits](https://supabase.com/docs/guides/functions/limits)
- Inngest 免费额度：[Usage limits](https://www.inngest.com/docs-markdown/usage-limits/inngest)
- 代码依据：`docker-compose.supabase.yml`、`apps/agent/src/server.mjs`、`apps/agent/src/graph.mjs`、`apps/agent/src/runtime/{runner,run-store,checkpointer}.mjs`、`apps/web/src/proxy.ts`、`apps/web/src/lib/auth/origin.ts`、`apps/web/src/app/api/copilotkit/route.ts`、`apps/web/src/workers/*.ts`、`apps/web/src/lib/courses/{lesson-generation-processor,lesson-generation-jobs,job-queue-health}.ts`、`apps/web/src/lib/ai/course-generation/block-writer.ts`、`apps/web/src/lib/ai/media/gemini-image.ts`、`apps/web/src/lib/materials/{limits,material-graph,semantic-index}.ts`、`apps/web/src/lib/ai/attachments.ts`、`apps/web/src/lib/health/readiness.ts`、`apps/web/src/lib/db/client.ts`

### 还需上线前核实

- Supabase Cron（pg_cron + pg_net）在免费档能否不限次数使用：官方文档只说托管平台支持，没有写免费档的具体限制。
- Supabase Cron 自身运行是否算作"活动"、能否防止项目暂停：不确定，所以上面建议另外用外部监控保持活跃。
- Vercel 免费档能否把函数区域选为 sin1：文档写的是免费档可以设一个主区域，P0 阶段在控制台确认。
