# CLAUDE.md — AI Gateway 项目指引

跑在 Cloudflare Workers 上的 AI 聚合网关：单 Worker + 单 D1，把多个 OpenAI 兼容上游聚合成统一入口，对外只提供 OpenAI chat 协议（Responses / Anthropic Messages 协议翻译已移除），自带多用户密钥与内联管理后台。

代码注释与文档均为中文，修改时保持中文风格。

## 不可破坏的契约

1. **部署只能走 `npm run deploy`**（`scripts/deploy.mjs`）。它负责查找/创建 D1（库 ID 缓存到 `.wrangler/d1.json`）→ 生成 `.wrangler/deploy.jsonc` → 远端应用 `migrations/` → `wrangler deploy --define __TEST_ENDPOINTS__:false`。直接 `npx wrangler deploy` 会按配置整体覆盖绑定，清掉 D1 绑定。
2. **仓库里绝不写死 `database_id` 或任何 Secret**。`wrangler.jsonc` 中的 `d1_databases` 段只有 `binding: DB` / `database_name: ai-gateway` / `migrations_dir`，不含 `database_id`；也刻意不声明 `secrets.required`（否则首次部署死锁）。
3. **必需的两个 Secret**：`ADMIN_TOKEN`（后台登录）与 `ENCRYPTION_KEY`（渠道密钥 AES-256-GCM 主密钥，换了已保存渠道密钥解不开）。缺配置由 `src/lib/bootstrap.ts` 的 `checkSecrets` + `src/lib/setup.ts` 说明页在运行时拦截，绝不回退默认值。
4. **迁移只增不改**：`migrations/` 按文件名升序执行，新需求写新编号 SQL，不要编辑已发布的迁移。
5. **测试端点靠构建期常量摇树**：`__TEST_ENDPOINTS__` 在 `src/index.ts` / `src/routes/admin.ts` 中写成 `(() => __TEST_ENDPOINTS__)()` 配合动态 `import('./routes/test.js')`，保证正式产物里不含 `/admin/api/__test__`，不要用运行时开关替代。

## 代码地图

```
src/
  index.ts           Hono 挂载、重复 /v1 前缀折叠、CORS、缺配置拦截、404、测试端点
  types.ts           Env 与数据行类型（UserRow / ApiKeyRow / ChannelRow / ModelRow / UsageEntry）
  modules.d.ts       *.html 文本模块与 __TEST_ENDPOINTS__ / __BUILD_VERSION__ 声明
  lib/
    auth.ts          下游 Key 校验（无额度与限流）
    adminAuth.ts     管理会话（Cookie ag_session，库里只存 SHA-256）、登录失败限流
    bootstrap.ts     checkSecrets 状态机（ok / missing / mismatch / no-db）、DEFAULT_SITE_NAME
    crypto.ts        randomToken / sha256Hex / timingSafeEqual / AES-256-GCM
    db.ts            all / first / run / batch / paginate / recordUsage / getSetting
    protocols.ts     渠道能力（chat / responses / anthropic，仅后台展示字段）与 protocolMismatch 端点错误识别（仅测试覆盖，无路由调用）
    upstream.ts      渠道选择、URL/请求头构造、SSE 转发与空闲看门狗、usage 解析
    billing.ts       usage 提取、字符估算、缓存命中（仅日志）
    modelAccess.ts   API Key 的 allowed_models 判定
    ratelimit.ts（仅管理登录防爆破）/ maintenance.ts / errors.ts / validate.ts / setup.ts
  routes/
    openai.ts        /v1/models、/v1/* 代理选路、settleUsage（仅 OpenAI chat 透传）
    admin.ts         /admin/api/* 全部管理接口（约 1800 行）
    test.ts          /admin/api/__test__/*（仅开发构建）
  home/index.html   公开首页；admin/index.html 管理后台单页（内联脚本，零外部依赖）
migrations/          0001…0014，只增不改
scripts/             deploy.mjs + lib/cf.mjs（部署脚本）
tests/               bun:test 单元测试 + Miniflare 集成测试（workerHarness.ts）
docs/                ARCHITECTURE.md、API_KEY_MODEL_ACCESS.md
```

依赖方向保持单向：`routes/* → lib/* → types.ts`。`lib/bootstrap.ts` 是密钥的唯一来源，被 adminAuth / upstream / admin 复用。

## 修改代码时的关键规则

- **协议范围：仅 OpenAI chat**：本网关对外只提供 OpenAI chat 协议，`/v1/chat/completions`（及 `/completions`、`/embeddings`、`/moderations`）一律原样透传到上游同名端点。`channels.capabilities` 空格分隔 `chat / responses / anthropic`、空串等价 `chat`，但能力**仅作后台展示字段**：不决定转发协议、不参与候选筛选或排序、不触发协议降级或双向翻译（Responses / Anthropic 已整体移除，`src/lib/responses.ts`、`src/lib/anthropic.ts` 不存在）。上游回「请改用 /v1/xxx」时按调用方 4xx 原样回传，不要误触发渠道冷却。
- **错误分类决定容灾**：401/402/403、明确的欠费/账号停用文案与按天配额 429 属于**渠道硬故障**（冷却 + 换渠道）；其余 4xx 一律视作调用方问题原样回传，不能因宽泛关键词（裸 `quota`/`authentication`/`unauthor`）误冷却渠道。瞬时 429 与 404 模型不存在都是**软失败**：只记 `last_error`、不累加 `fail_count`、不写 `cooldown_until`，换下一个渠道；429 额外在进程内软降权（`noteChannelHealth`），绝不一次就熔断渠道。网络超时、流空闲超时与 408/5xx 首次即短冷却 30s，连续失败 3 次进入指数退避；写冷却用 `MAX(cooldown_until, ?)` 防止短冷却覆盖长冷却；`timeout_ms` 默认 30s，是「等响应头」与「流空闲」两个上限，不是总时长。
- **负载均衡**：`selectChannels` 一次 JOIN 取候选，按 `priority` 降序分组（硬主备），组内按 `base_url` 聚成地址池（同地址共享上游配额），先按有效权重之和在地址池间做 SWRR，再在池内做 SWRR；最终顺序为「各地址首选渠道交错在前、同地址冗余 Key 在后」。有效权重 = `max(1, weight) × 进程内健康因子`，健康因子随 429/超时/5xx 下降、成功与时间回升，不写 D1。
- **用量统计口径**：仅用于请求日志，不做金额换算或额度扣减。优先上游 `usage`，缺失才字符估算并标 `estimated=1`；`recordUsage` 只写 `usage_logs` 与按需更新 `last_used_at`，库中旧的 `cost_usd` / `quota_usd` / `used_usd` / `*_price` 列不再读写。失败请求也写日志，但连鉴权都没过的匿名请求不入库。
- **API Key 模型授权**：`api_keys.allowed_models` 为 `NULL` 表示全部模型，JSON 数组表示白名单（`[]` 禁止全部）；不绕过模型停用、渠道可用性、到期时间等检查；越权返回 403 `model_not_allowed` 且不转发上游。
- **D1 写入很贵**：单写者，每请求控制在 1~2 行写入；`last_used_at` 做 60 秒节流。缓存/会话只用内存，不引入 KV / R2 / DO。
- **数据约定**：时间戳一律 Unix 毫秒，界面按北京时间（UTC+8）分桶。`usage_logs.meta IS NULL` 为普通明细，非 NULL 为合并汇总行；请求数/失败数从 `meta` 的 `REQ_COUNT`/`ERR_COUNT` 还原，不用 `COUNT(*)`。
- **HTML 内联**：`wrangler.jsonc` 用 `Text` 规则把 `**/*.html` 打进 Worker，改完两个 HTML 务必检查内联脚本语法与视图锚点。

## 验证命令

```bash
npm run typecheck                       # tsc --noEmit（含 scripts/**/*.mjs）
bun test ./tests --timeout 60000        # tests/ 下的 bun:test 单元与 Miniflare 集成测试
npx wrangler deploy --dry-run           # 生产打包冒烟
```

注意：`package.json` 中的 `dev` / `test` / `check:inline` / `seed:dev` 指向 `dev-scripts/`，该目录被 `.gitignore` 忽略、当前检出中不存在，是新环境从原开发目录拷回的本地脚本，**不是仓库缺文件**。单元测试与集成测试在 `tests/`，用 `bun test` 直接跑（Miniflare 本地 D1 + 假上游，无需 Cloudflare 账号或外网）。

## 文档可信度

`docs/ARCHITECTURE.md` 是整体设计参考，已与当前代码同步；改代码时若涉及架构、协议、部署契约或数据约定，记得同步更新 `docs/` 与本文档对应章节。

最近提交：`3453b2f fix: 修复单次 429 误熔断，优化渠道负载均衡`（已推送 `origin/main`）。
