# CLAUDE.md — AI Gateway 项目指引

跑在 Cloudflare Workers 上的 AI 聚合网关：单 Worker + 单 D1，把多个 OpenAI 兼容上游聚合成统一入口，对外提供 OpenAI / Responses / Anthropic Messages 协议，自带多用户密钥、精确计费、额度控制与内联管理后台。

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
    auth.ts          下游 Key 校验、额度检查、reserveQuota 原子预扣
    adminAuth.ts     管理会话（Cookie ag_session，库里只存 SHA-256）、登录失败限流
    bootstrap.ts     checkSecrets 状态机（ok / missing / mismatch / no-db）、DEFAULT_SITE_NAME
    crypto.ts        randomToken / sha256Hex / timingSafeEqual / AES-256-GCM
    db.ts            all / first / run / batch / paginate / recordUsage / getSetting
    protocols.ts     渠道能力（chat / responses / anthropic）与 protocolMismatch 识别
    upstream.ts      渠道选择、URL/请求头构造、SSE 转发与空闲看门狗、usage 解析
    upstreamBalance.ts 上游余额查询
    billing.ts       usage 提取、字符估算、缓存命中、computeCost
    responses.ts     Responses ⇄ Chat 双向翻译与 SSE 状态机（约 1500 行）
    anthropic.ts     Anthropic Messages ⇄ Chat 双向翻译与事件流（约 1550 行）
    modelAccess.ts   API Key 的 allowed_models 判定
    ratelimit.ts / maintenance.ts / errors.ts / validate.ts / setup.ts
  routes/
    openai.ts        /v1/models、/v1/* 代理选路、协议降级、reserveQuota / settleUsage
    admin.ts         /admin/api/* 全部管理接口（约 1800 行）
    balance.ts       /user/balance 四种路径
    test.ts          /admin/api/__test__/*（仅开发构建）
  home/index.html   公开首页；admin/index.html 管理后台单页（内联脚本，零外部依赖）
migrations/          0001…0014，只增不改
scripts/             deploy.mjs + lib/cf.mjs（部署脚本）
tests/               bun:test 单元测试 + Miniflare 集成测试（workerHarness.ts）
docs/                ARCHITECTURE.md、API_KEY_MODEL_ACCESS.md
```

依赖方向保持单向：`routes/* → lib/* → types.ts`。`lib/bootstrap.ts` 是密钥的唯一来源，被 adminAuth / upstream / upstreamBalance / admin 复用。

## 修改代码时的关键规则

- **协议感知选路**：`channels.capabilities` 空格分隔 `chat / responses / anthropic`，空串等价 `chat`。能力只影响候选排序，不做硬筛；下游 chat / responses / messages 三个方向都能双向翻译。上游回「请改用 /v1/xxx」时由 `protocolMismatch` 识别并换渠道重试（`failover: protocolMismatch`），不要把它当普通 4xx 直接返回给客户端。
- **错误分类决定容灾**：硬状态码 401/402/403、429 以及明确的欠费/限流文案属于**渠道**故障（冷却 + 换渠道）；其余 4xx 一律视作调用方问题原样回传，不能因宽泛关键词（裸 `quota`/`authentication`/`unauthor`）误冷却渠道。404 模型不存在只换渠道、仅记 `last_error`，不累加 `fail_count` 也不冷却；网络超时、流空闲超时与 408/5xx 首次即短冷却 30s，连续失败 3 次进入指数退避；`timeout_ms` 默认 30s，是「等响应头」与「流空闲」两个上限，不是总时长。
- **计费口径**：优先上游 `usage`，缺失才字符估算并标 `estimated=1`；缓存命中单独计价（美元 / 1M token）。`reserveQuota` 的预扣值必须原样传到 `settleUsage` 的 `reservedUsd`，结算只补差额。失败请求也写 `usage_logs`，但连鉴权都没过的匿名请求不入库。
- **API Key 模型授权**：`api_keys.allowed_models` 为 `NULL` 表示全部模型，JSON 数组表示白名单（`[]` 禁止全部）；不绕过模型停用、渠道可用性、额度等检查；越权返回 403 `model_not_allowed` 且不转发上游。
- **D1 写入很贵**：单写者，每请求控制在 2~3 行写入；`last_used_at` 做 60 秒节流；零费用请求不写额度。缓存/会话/Responses 的 `store` 都只用内存，不引入 KV / R2 / DO。
- **数据约定**：时间戳一律 Unix 毫秒，金额单位美元，界面按北京时间（UTC+8）分桶。`usage_logs.meta IS NULL` 为普通明细，非 NULL 为合并汇总行；请求数/失败数从 `meta` 的 `REQ_COUNT`/`ERR_COUNT` 还原，不用 `COUNT(*)`。
- **HTML 内联**：`wrangler.jsonc` 用 `Text` 规则把 `**/*.html` 打进 Worker，改完两个 HTML 务必检查内联脚本语法与视图锚点。

## 验证命令

```bash
npm run typecheck                       # tsc --noEmit（含 scripts/**/*.mjs）
bun test ./tests --timeout 60000        # tests/ 下的 bun:test 单元与 Miniflare 集成测试
npx wrangler deploy --dry-run           # 生产打包冒烟
```

注意：`package.json` 中的 `dev` / `test` / `check:inline` / `seed:dev` 指向 `dev-scripts/`，该目录被 `.gitignore` 忽略、当前检出中不存在，是新环境从原开发目录拷回的本地脚本，**不是仓库缺文件**。单元测试与集成测试在 `tests/`，用 `bun test` 直接跑（Miniflare 本地 D1 + 假上游，无需 Cloudflare 账号或外网）。

## 文档可信度

`docs/ARCHITECTURE.md` 是整体设计参考，但部分章节滞后于当前代码，以代码为准：

- §3 把协议翻译写作 `src/routes/responses.ts` / `anthropic.ts`，实际在 `src/lib/responses.ts` / `src/lib/anthropic.ts`；
- §16 仍写「只实现 OpenAI 兼容协议，Anthropic `/v1/messages` 一律 404」，实际已支持 Responses、Anthropic 与双向降级；
- §11 称 `wrangler.jsonc` 没有 D1 段，实际有不含 `database_id` 的 `d1_databases` 段；
- `src/types.ts` 注释提到 `wrangler.jsonc` 声明了 `secrets.required`，实际有意未声明。

最近提交：`13750c0 feat: 协议感知选路与双向降级（chat <-> responses/messages）`。
