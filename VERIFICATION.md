# 独立验收（Independent Verification）— furin 版本

验收矩阵由 [scripts/verify.mjs](scripts/verify.mjs) 执行：**41 项断言**（编号 C01–C42，C37 历史上就没有，因此实际 41 条）。本文档说明矩阵断言什么、怎么跑、哪些意图不能变，以及本轮文档核对时手工实测到的证据。

**最近一次定稿轮（SSE → ws 改造后，2026-12-14，构建 `d0707ff78d40`）：`bun run build && bun run verify` → PASS 41 / FAIL 0（含 C40 过期缓存 awaited 刷新、C41 手动刷新让 ISR 失效、C42 60 秒自动刷新拿到的 SPA 数据不可缓存；C38 已改为 ws 口径：普通 GET 404 + Bun 原生 WebSocket 握手 + 首帧 batch 校验；C04 单测门槛同轮从 162 抬到实测的 217 / 17 文件）。**（断言总数不变，仍是 41 条；2026-10-29 一轮为 PASS 40 / FAIL 0，C42 加入前。）

- 运行时：**Bun 1.4.4**，构建命令 `furin build --target bun`，产物根目录 `.furin/build/`。
- 服务端入口：`.furin/build/bun/server.js`（与 `bun run start` 同一个文件）；**必须先 `bun run build`**，产物缺失时脚本直接失败并提示。
- 验证端口：`VERIFY_PORT=3210`（主服务，fixture 模式 + sentinel key）、`VERIFY_ENV_PORT=3211`（隔离 `.env` 探针）、`VERIFY_LIVE_PORT=3212`（mock 上游）、`VERIFY_NO_KEY_PORT=3213`（缺 Key 探针）、`VERIFY_REFRESH_PORT=3214`（过期缓存刷新探针，mock 上游每次响应都不同）。
- 验收期间 **仓库 `.env` 逐字节不变**（C31 用快照比对）；`.env.example` 的 `BALANCE_API_URL` / `BALANCE_API_KEY` 保持空值。
- 单测门槛：**≥ 217 个用例 / 17 个文件**（只增不减；包含 `src/server/__tests__/balance-cache.test.ts` 的缓存再生成 + 手动强制刷新用例、`formatAge` 的数据年龄用例、轨迹幽灵收尾的 `ghosts.test.ts`、自动/手动刷新两种失效模式的 `src/features/dashboard/__tests__/refresh-request.test.ts`，以及额度窗口口径归一化的 `quota window normalisation` / `quota number formatting` 用例，和中转站钱包余额、无限额度、纯文字窗口的 “wallet and balance-only cards” / “balance payload schema” 用例；另有 iframe 嵌入策略的 `src/lib/__tests__/embed-policy.test.ts`、图床档位/桶内路径/公开 URL 的 `src/lib/temp-image/__tests__/upload.test.ts`、ws 帧解析的 `src/lib/routing/__tests__/compact.test.ts`）。
- **CI 已把 `bun run verify` 作为门禁**：`.github/workflows/build-deploy.yml` 的 `quality` 任务只做一次生产构建——`bun run build`（furin build + `tsc --noEmit`）→ `bun run verify`（其 C04 内部会跑 `bun run test`），任一步失败整条流水线失败（镜像不会构建、不会部署）；单文件编译由镜像构建阶段完成，不与验收重复。

## 1. 怎么跑

```bash
bun install --frozen-lockfile
bun run typecheck        # tsc --noEmit
bun run test             # vitest run：17 文件 / 217 用例
bun run build            # furin build --target bun && tsc --noEmit
bun run verify           # bun scripts/verify.mjs（内部会再跑一遍 bun run test）
```

端口被占用时可以换一组（五个端口必须都空闲）：

```bash
VERIFY_PORT=3401 VERIFY_ENV_PORT=3402 VERIFY_LIVE_PORT=3403 VERIFY_NO_KEY_PORT=3404 VERIFY_REFRESH_PORT=3405 bun run verify
```

行为约定：

- **3210 / 3211 已被占用 → 直接打印 FAIL 并退出 1**，脚本不会复用或杀掉未知进程；3212 / 3213 / 3214 被占用时，对应的探针项 FAIL。
- 每个子进程都按 `SIGTERM → SIGKILL →（Windows）taskkill /T /F` 清理；C21 断言主服务与临时端口释放、子进程 pid 消失，C28 / C29 / C40 各自在 `finally` 里断言自己的探针端口释放、pid 消失。
- 输出是「矩阵 + 原始证据」：每项一条 `ID / RESULT / CHECK / TIME` 与一行细节，最后打印 `PASS n  FAIL m`，任何 FAIL 都以非零码退出。

## 2. 验收矩阵总览

编号分组（逐项语义以脚本里的 `check('Cxx', ...)` 为准）：

| 组 | 编号 | 断言什么（furin 口径） |
| --- | --- | --- |
| 启动与冒烟 | C01 | 产物存在、服务在 3210 就绪（fixture 强制、sentinel key）；就绪探测走 HTTP（首页或 `/_furin/health/ready`） |
| 仓库状态 | C02 | `bun@1.4.4`、`bun.lock`、Bun 脚本；依赖含 `@teyik0/furin` 与 `elysia`，**不含**旧框架依赖；根目录有 `bunfig.toml` + `furin.config.ts`，且显式断言旧框架的构建配置文件不存在；`dev` 脚本以 `bun` 开头且指向 `src/server.ts`；`scripts/build-worker.mjs` 存在，且 `dev` / `build` / `build:binary` **三条**脚本都串了 SharedWorker 预构建（页面写死的 `/public/routing-worker.js` 必须先被生成；`--compile embed` 的单文件二进制也把 `public/` 打进产物，少了这一步二进制里就是旧 worker 或者干脆没有） |
| 运行时与产物 | C03 | Bun 版本、`.furin/build/manifest.json` 可解析（`targets` 含 `bun`、`buildId` 非空）、响应头 `x-furin-build-id` 与 manifest 的 `buildId` 一致、服务进程是 bun |
| 单测 | C04 | 脚本自己跑 `bun run test`，要求 **≥ 217** 个用例（17 个文件）通过 |
| 完整文档 | C05 | `<!DOCTYPE html>`、`<html lang>`、head/body、标题；ISR 响应带 `ETag` + `Content-Length`（也接受 chunked），不再强制 chunked |
| 无残留 | C06 | 文档首块是 doctype、结尾是 `</html>`，没有旧功能（用量洞察等）的标记或文案 |
| 主题与样式 | C07 | head 里有主题桥接脚本（`themeMode` / `prefers-color-scheme` / `window.parent` / `?theme=`），**不出现 `localStorage`**；CSS 是外链 `/_client/*.css`（200 + `text/css`），含 `--font-ui-sans` 与 `@layer`，不含 `@font-face` / `Public Sans` / 品牌词；文档内 `<style` 计数为 0 |
| 首页数据 | C08 | `data-ssr-dashboard`、`data-filtered-count`、fixture 标记（JSON 里 `"mode":"fixture"`）、示例数据警告文案 |
| 打码 | C09 / C10 / C19 | 序列化的 `user` 全是等长 `*`（`"user":"\*+"`），没有原始邮箱/用户名/手机号片段；`id` 形如 `provider::<hash>`；原始标识只允许出现在服务端 fixture 与测试输入里；客户端产物里没有身份、没有 `BALANCE_*` |
| 路由裁剪 | C11 / C12 / C13 | `/providers/*`、`/settings`、`/api/*` 全部 404，且源码/产物里没有对应路由文件 |
| 品牌词 | C15 / C16 / C17 | HTML、构建产物、docs/源码/package/lockfile 三层扫描（verify 用 charCode 拼出品牌词，所以脚本自身也不含它） |
| 密钥 | C18 | sentinel key 不出现在 HTML 与客户端 JS 里 |
| 环境加载 | C20 | 隔离目录 + Bun 子进程证明 `.env` 自动加载；应用侧用显式空环境变量覆盖，展示 `ttlSeconds` 与不可达警告，key 不出现 |
| 退出 | C21 | 主服务与探针都停止、端口释放、pid 消失 |
| 首页文案/布局 | C22 / C23 / C24 | h1 唯一 + hero 文案与顺序（标题 → 欢迎语 → 叙事段落 → 高亮召唤语 → 契约提示 → 进入按钮）；按钮带 `data-hero-cta`、链接 new-api 控制台且 `target="_top"`；section 顺序 hero < 搜索表单 < 账户卡 < 用量概览；没有 `<nav>` / `sticky top-0` / 主题开关 |
| 本地搜索 | C25 / C36 | 表单 `role="search" action="/" method="get"` + 隐藏 `status/sort/view`；`/?q=…` 与 `/?status=error` 由服务端用同一套本地过滤逻辑渲染首屏结果；输入即筛：`onChange` 只改本地搜索词、不 `navigate`、不发请求；筛选（status/sort/view）点击只改本地 state；工具栏/页面里没有 `navigate` / `resetScroll`（搜索与清除筛选都不导航） |
| 客户端请求边界 | C26 | 客户端只允许一条同源 ws 长连接 + 一条缓存失效请求：这条连接由 **SharedWorker 独占**——`src/features/routing/routing.worker.ts` 必须是 `new PartySocket(` + `basePath: 'feed/routing/stream'`（真正开连接的一侧），并用真实的 `onconnect = (` 赋值（或等价的 `addEventListener('connect'` 注册）接端口、用 `.postMessage(` 调用把帧发回页面（**断言跑在剥掉注释与块注释后的源码上**，且不认类型声明里的 `onconnect:` / `postMessage(...)` 词形——上一轮就是因为只 `indexOf` 这两个词，注释与类型声明能替真实现顶包）；`routing.tsx` 必须 `new SharedWorker(` + 加载写死的 `/public/routing-worker.js` + 固定 `name: 'routing-stream'`（同名才会被浏览器复用成同一个实例 = 全页一条 ws），并**保留主线程直连的降级路径**（sandbox iframe 是不透明源，SharedWorker 可能构造/加载失败），所以 `routing.tsx` 里同样要有 `new PartySocket(` + `basePath: 'feed/routing/stream'`；降级**只在失败之后**才允许走通，这一条按结构断言而不按“字符串出现过”：`degradeToDirect()` 存在且带 `if (stopped || mode === 'direct') return` 的不重试守卫、`mode` 默认值是 `'worker'`（先试 SharedWorker）、挂载时的首次失败分支必须是 `if (!attachWorker()) { mode = 'direct'; connectDirect() }`、`connectDirect()` 的**调用点数量恰好 3 处**（降级函数内 / direct 模式下按可见性重连 / `attachWorker()` 失败；`disconnectDirect()` 的子串与 `const connectDirect =` 定义处不算）、`degradeToDirect()` 的**每一处**调用点都必须落在失败语境里（worker 的 `error` 事件 / worker 装死的 watchdog 超时 / 端口 write 抛错的 `catch` / `attachWorker()` 返回 false）、`routing.tsx` 里只有一处 `new PartySocket(`，且必须有 watchdog（`WORKER_WATCHDOG_MS` + `clearWatchdog()`）兜住“worker 构造成功但永远不回消息”——**这条计数断言就是用来挡「把 `connectDirect()` 提到无条件执行、worker 降格成装饰（两条 ws 并存）」这种回归的，只要求“存在 `new PartySocket(`”挡不住**；`EventSource` / `fetch(` / `/feed/routing?after=` 的否定断言对 worker 与 `routing.tsx` **两侧**都做，`visibilitychange` 只断言在 `routing.tsx`（worker 里没有 `document`，暂停/恢复只能由页面发消息，worker 侧不许出现 `visibilitychange`）；worker **不进** `fetch` allowlist——把它列进去等于让全局客户端扫描对它整份失效（上一轮就是这么自相矛盾的），worker 侧的“不许 `fetch(`”由针对 `routing.worker.ts` 的那条否定断言兜底；`refresh-request.ts` 负责 `POST /feed/refresh`（只让服务端失效缓存、不取数据）；其它源码不出现 `fetch(` / `axios` / `useSWR`。另断言 `src/pages/page.tsx` 的 `useDashboardRefresh` 存在、调用 `router.refresh()`、且不含 `fetch(`（页面数据刷新走路由，不走第二条数据通路）；**节奏固定 60 秒**（`DASHBOARD_REFRESH_INTERVAL_MS = 60_000`）；**自动刷新必须先 `requestServerRefresh({ reloadUpstream: false })` 让 ISR 条目失效**（只调 `router.refresh()` 会命中 60 秒旧条目），且 `refresh-request.ts` 里确实有 `reload=0` 这个非强制模式；**手动刷新要重置节奏**（`restartCadence`）；搜索与筛选分别走 `onQueryChange` / `onFilterChange` 本地回调，工具栏与页面都不再有导航 |
| 认证 | C27 / C28 / C29 / C30 | `BALANCE_API_KEY` 默认 Bearer（已有 `Bearer ` 前缀时不重复）；mock 上游恰好收到 **1** 次请求且带正确头，live 模式渲染打码数据；缺 Key 时 **0** 次上游请求 + fixture 警告；旧命名与密钥在文档/产物/源码里都不出现 |
| `.env` 保持 | C31 | 仓库 `.env` 运行前后 SHA-256 一致；扫描时排除运行时 `.env` |
| 名称可见性 | C32 | provider slug、icon、`provider:"workbuddy"` 等字段可见（名称/渠道不参与打码） |
| 打码范围 | C33 | 只有用户身份被打码，provider/名称/套餐保持可读（与 README「账号打码规则」一致） |
| furin 契约 | C34 | `package.json` 有 `@teyik0/furin` + `elysia` 且无旧框架；`src/server.ts` 有 `furin({ pagesDir: './src/pages', style: 'nextjs' })` 与 `export default app`；`src/pages/page.tsx` 有 `defineRoute('/')` / `mode: 'isr'` / `revalidate: 60` / `.loader(` / `.head(`；`src/pages/layout.tsx` 有 `defineRootRoute()` / `<HeadContent` / `<Scripts`；`src/api/routing.ts` 注册 `/feed/routing/stream` 的 **ws 路由**（含 `websocket` 与 `.ws(`，且不再出现 `text/event-stream`） |
| 路由数据 | C35 | 首页 `<script id="__FURIN_DATA__">` 的 JSON 可解析、`query` 里 `q` 为空（或缺省）、路径为 `/`；`/?q=open` 的 `q` 为 `open` 且计数为 1/4；两种页面都有 `data-ssr-dashboard` |
| 本地搜索（静态） | C36 | 见上「本地搜索」；另断言工具栏源码里没有 `setTimeout` / `debounce`、`onChange` 直接写本地搜索词、页面用 `useState(search.q)` 持有搜索词并调用 `applyDashboardFilters(dashboard.accounts, filters)` |
| CORS / sandbox iframe | C38 | `OPTIONS` → 204 + `ACAO: *` + 允许 GET（回显 `access-control-request-headers`）；带 `Origin` 的文档与 `/_client/*.js` 静态资源都带 ACAO，并暴露 `x-furin-build-id`；轨迹改判 ws：`/feed/routing/stream` 的**普通 GET 必须是 404 页面**（不再是 200 事件流、不带 `text/event-stream`），随后用 Bun 原生 `WebSocket` 真握手一次——`open` 事件必须触发，超时内必须收到至少一帧，帧能 `JSON.parse` 且是合法 batch（`rows` / `feed` / `source` 三键，`source.state` 为字符串）；SharedWorker 脚本 `/public/routing-worker.js`（由 `scripts/build-worker.mjs` 预构建）也必须能被不透明源取到——`Origin: null` 的 GET 必须是 200、`content-type` 含 `javascript`、带 `ACAO: *`，**并且响应体必须还是当前这一版 worker**——陈旧产物同样能拿到 200 + JS + ACAO，所以再验内容：响应体要包含 `feed/routing/stream`（路径没变）与 partysocket 的退避重连特征（`minReconnectionDelay`、`reconnectionDelayGrowFactor`，两串都用 `grep` 在 `public/routing-worker.js` 里确认过存在）；**构建产物 `.furin/build/bun/public/routing-worker.js` 不存在时这条记为 skip 而不是 FAIL**（预构建失败由 C02 / C26 暴露，C38 不为此假红，失败文案里会区分“源产物在、build 过期”与“预构建没跑过”） |
| 更新时间 | C39 | 每个 `readAt` 恰好渲染一个 `<time dateTime>`，值与 payload 一致，标签等于 `Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Shanghai' })` |
| 过期缓存刷新 | C40 | 独立 mock 上游 + TTL=1s + 两个不同 ISR URL（`/`、`/?q=open`）：首个 live 页面 `source.cache === 'miss'` 且恰好 1 次上游；等过期后第二次 loader 必须 awaited 刷新——上游请求 ≥ 2、新页面仍为 `miss`（从 `__FURIN_DATA__.dashboard.source.cache` 读，不能是 `stale`）、`source.fetchedAt` 前进、HTML 渲染新的 `data[3].balance` marker 且不再出现旧 marker、健康路径没有 stale / 上游失败 badge；探针端口与子进程在 `finally` 清理并断言释放 |
| 手动刷新 | C41 | 静态断言 `src/api/dashboard.ts` 注册 `/feed/refresh`、调用 `reloadBalanceSnapshot()` 与 `revalidatePath()`，客户端 `refresh-request.ts` 指向该接口、工具栏有 `onRefresh`；运行时 `POST /feed/refresh` → 200 `{ok:true, mode, cache}` + `cache-control: no-store`；随后 `GET /` 仍 200 且重新渲染 `4 / 4`（ISR 条目被清掉后能再生成） |
| 自动刷新拿到新数据 | C42 | 60 秒一轮的自动刷新打的是 `GET /?_furin=data`：200 `application/x-ndjson` 且 `cache-control` 含 `no-store`、**不含** `stale-while-revalidate`（否则浏览器会把上一轮的 body 交给 fetch，页面永远慢一轮）；`POST /feed/refresh?reload=0` → 200 `{ok:true, reload:false}` + `no-store`（只失效 ISR、不强制重读上游）；随后 `GET /` 仍 200 且重新渲染 `4 / 4` |

补充：`/_furin/health/live` 与 `/_furin/health/ready` 都断言 200；ISR 的 `s-maxage` **不写死 60**——后台再生成的那一次框架会把它改成 0。

## 3. 不能变的验收意图

无论框架怎么换，下面这些意图是这套矩阵存在的理由：

1. **打码**：浏览器能拿到的任何东西（HTML、`__FURIN_DATA__`、客户端 JS）里都没有原始账号身份；账户名/渠道名可以可见，身份不行。`user` 用等长 `*`，id 用 `provider::<hash>`。
2. **没有对外 API**：`/api/*` 必须 404，客户端产物里不能出现 `/api/`；浏览器能主动请求的只有根路径下两条：`/feed/routing`（取增量数据）与 `POST /feed/refresh`（只让服务端失效缓存，不返回账户数据）。页面数据周期刷新（60 秒一轮）走 furin 的 `router.refresh()`（重跑路由 loader），客户端不新增第二条数据通路；但每轮刷新必须先 `POST /feed/refresh?reload=0` 让 ISR 条目失效，否则重跑的 loader 只会命中旧缓存，页面“每分钟发请求、数据却停在加载时”。手动刷新是同一接口的强制模式，并且同样算一次更新（重置 60 秒节奏）。
3. **路由裁剪**：`/providers/*` 与 `/settings` 必须 404（面板只有首页）。
4. **sandbox iframe 的 CORS**：opaque origin 下文档、静态资源、轮询接口都要能被读取——预检 204 + `ACAO: *` + 暴露构建标记头。
5. **密钥只在服务端**：`BALANCE_API_KEY` / `GATEWAY_WEB_KEY` 不出现在 HTML、客户端 JS、构建产物或日志断言里；缺 Key 时不发未认证请求。
6. **`.env` 神圣不可写**：验收期间逐字节不变，fixture 模式通过显式空环境变量覆盖实现。
7. **品牌词不出现**：HTML、构建产物、docs/源码/package/lockfile 三层扫描。
8. **无 JS 也能读**：完整文档 + 可服务端提交的搜索表单，禁用 JS 后页面内容仍然完整。

## 4. 本轮文档核对时的手工实测（不是 verify 输出）

下面这些是写文档时在 `.furin/build/bun/` 产物上直接 `curl` 得到的事实，用来核对文档口径；**正式结论仍以 `bun run verify` 的输出为准**：

| 探针 | 结果 |
| --- | --- |
| `GET /`（fixture 模式，独立端口 3397） | 200 `text/html`；`Cache-Control: public, max-age=0, s-maxage=60, stale-while-revalidate=60`；`ETag`、`Content-Length`、`cache-tag: /`、`x-furin-build-id: ae2909324f9f` |
| `GET /?q=WorkBuddy` / `GET /?status=error` | 各自 200，ETag 不同（ISR 以完整 URL 为缓存键），重复请求同一 URL 复用同一 ETag；筛选是本地状态，浏览器点击不再产生这些 URL 变体，但手工访问这些 URL 仍按服务端筛选渲染 |
| `POST /feed/refresh` | 200 `application/json` `{ok:true,fetchedAt,cache,mode}` + `Cache-Control: no-store`；随后 `GET /` 重新生成（ISR 条目已被 `revalidatePath` 清掉） |
| `POST /feed/refresh?reload=0` | 200 `application/json` `{ok:true,reload:false,fetchedAt,cache:"hit",mode}` + `no-store`：只清 ISR 条目，余额读取仍走 30 秒 TTL（自动刷新用） |
| `GET /?_furin=data`（SPA 数据，自动刷新打的就是它） | 200 `application/x-ndjson`；`Cache-Control: private, no-store`，**没有** `stale-while-revalidate`（`app.wrap()` 改写了框架默认头，否则浏览器会把上一轮 body 交给 fetch） |
| `GET /` + `Origin: null` | `Access-Control-Allow-Origin: *` + `Access-Control-Expose-Headers: x-furin-build-id` |
| `OPTIONS /` + 预检头 | 204 + `ACAO: *` + `Access-Control-Allow-Methods: GET,HEAD,POST,OPTIONS` + 回显 `access-control-request-headers` + `Max-Age: 600` |
| `GET /_client/*.css` / `*.js` | 200 `text/css` / `text/javascript`；`Cache-Control: public, max-age=31536000, immutable, public, max-age=86400`；带 Origin 时有 ACAO |
| `GET /public/<静态文件>` | 200，`Cache-Control: public, max-age=86400`（public 资源的前缀是 `/public/`，不是根路径） |
| `GET /feed/routing/stream`（ws） | 不带升级头 → **404 页面**（`text/html`，无 `Cache-Control`、无 `text/event-stream`）；带 `Connection: Upgrade` + `Upgrade: websocket` → **101** + `Connection: Upgrade` + `Sec-WebSocket-Accept`，随后每 300 ms 一帧纯 JSON batch（`rows` / `feed` / `source`，无 `data:` 包装） |
| `GET /api/foo`、`/providers/x`、`/settings`、`/nope` | 全部 404；404 页面不带 `Cache-Control` |
| `GET /_furin/health/live`、`/_furin/health/ready` | 均 200 |
| 压缩 | `GET /` 带 `Accept-Encoding: gzip, br` 时**没有** `Content-Encoding` / `Vary`——源站不压缩，交反向代理 |
| 打码形态（fixture 4 账户） | 页面显示 `显示 4 / 4 个账户`，序列化 `user` 为等长 `*`（11 / 9 / 22 / 23 个星号），无原始身份；标题 `余额面板 · 4 个账户` 来自页面 `.head()` |
| 页面框架数据 | 文档里是 `<script id="__FURIN_HEAD__">` 与 `<script id="__FURIN_DATA__">` 的普通 JSON；没有内联 `<style>`，CSS 是 `<link rel="stylesheet">` 外链 |
| 单测 | `bun run test` → 17 文件 / **217 passed**（balance-derive 36、embed-policy 28、geometry 24、routing-derive 20、timeline 18、temp-image upload 11、search 11、theme 11、server balance-cache 9、compact 8、host-links 8、ghosts 8、motion 6、routing-labels 6、dashboard-labels 6、wiring 4、refresh-request 3） |
| 自动刷新节奏（60 秒）+ 手动刷新也算一次更新（无头 Chrome + CDP，构建 `5bd83db3de6b`） | 页面加载后 t≈60.3 s 自动刷新（`POST /feed/refresh?reload=0` + `GET /?_furin=data`，`读取于` 前进一分钟）；t≈75 s 点「刷新」立即强制刷新（`POST /feed/refresh` 无 `reload=0`）；下一次自动刷新在 t≈135.3 s（**距点击 60.2 s**，说明节奏被重置，而不是在 t≈120 s 就来），再下一次 t≈195.3 s。标签在每轮之间从 `0–9 秒前更新` 涨到 `59 秒前更新` 后复位。修复前同一探针：标签涨到 `1–2 分钟前更新`，`读取于` 约每 2 分钟才前进一次 |

## 5. 与旧报告的差异

- 旧版本文档建立在另一套框架之上（旧的构建产物目录、server function、SSR 缓存脱水、内联 CSS、旧的静态资源与函数路径、运行时替换等）。这些章节与证据**全部作废并已删除**，不再作为验收依据。
- 语义变化的几项：C05 不再强制 chunked（ISR 是 `Content-Length` + `ETag`）；C07 从「内联 CSS」改成「外链 CSS + 无 web font」；C15–C19 的扫描根从旧产物目录换成 `.furin/build`；C26 现在允许一条 ws 长连接（`/feed/routing/stream` 取数）+ 一条 `POST /feed/refresh`（失效缓存），并断言搜索与筛选切换都走本地回调、不再导航（工具栏/页面无 `navigate` / `resetScroll`）；C34 / C35 改为 furin 契约与 `__FURIN_DATA__` 断言；C36 从「提交式搜索」改为「本地搜索：输入即筛、不导航、不请求」；C38 改为 furin 的 CORS 契约（暴露 `x-furin-build-id`），轨迹不再按 SSE 断言响应头，而是先证明普通 GET 已是 404、再用原生 WebSocket 真握手一次并校验首帧 batch；C26 另追加 `page.tsx` 的 `useDashboardRefresh` 的 `router.refresh()`、`60_000` 节奏与“手动刷新重置节奏（`restartCadence`）”静态断言；C40 新增“过期余额缓存必须 awaited 刷新”的隔离探针；C41 新增“手动刷新让 ISR 失效并重新生成”的断言；C42 新增“60 秒自动刷新拿到的 SPA 数据不可缓存 + `reload=0` 只失效不重读上游”的断言（对应 `app.wrap()` 改写缓存头与 `useDashboardRefresh` 的失效步骤）。**本轮（ws → SharedWorker）**：C26 的 ws 口径从「`routing.tsx` 自己开 PartySocket」改成「SharedWorker 持唯一一条 PartySocket + 页面侧主线程降级」——连接参数（`new PartySocket(` / `basePath`）在 worker 与 `routing.tsx` 两侧都断言，`routing.tsx` 追加 `new SharedWorker(` / `/public/routing-worker.js` / `name: 'routing-stream'` 的复用断言，worker 侧要求 `onconnect` + `postMessage`、且不许出现 `visibilitychange`；C38 追加 `/public/routing-worker.js` 对 `Origin: null` 的 200 + JS MIME + `ACAO: *`（构建产物缺失时 skip）；C02 追加 `scripts/build-worker.mjs` 与 `dev` / `build` 的串联断言。断言总数仍是 41 条（没有新增编号）。**本轮（断言加固，编号与总数都不变）**：验收审查指出「断言锁的是字符串不是行为」，逐条收紧——①新增 `stripComments()`（逐行砍 `//` + 非贪婪替换 `/* */`），C26 对 `routing.tsx` / `routing.worker.ts` 的源码断言全部改跑在剥完注释的文本上：原先 `/new\s+SharedWorker\(/` 会被 `routing.tsx` 注释里那句「而不是 `new SharedWorker(new URL(...))`」命中、`worker.indexOf('onconnect')` 会被 worker 的类型声明 `{ onconnect: ... | null }` 命中、`worker.indexOf('postMessage')` 会被注释命中；②`onconnect` 收紧成 `onconnect = (` 赋值 / `addEventListener('connect'` 注册，`postMessage` 收紧成 `.postMessage(` 调用；③补「降级通路只在失败时才走」的结构断言（`connectDirect()` 调用点计数恰好 3、`degradeToDirect()` 每处调用点都在失败语境、`if (!attachWorker())` 失败分支恰好 2 处、`mode` 默认 `'worker'`、`stopped || mode === 'direct'` 不重试守卫、watchdog、`new PartySocket(` 只一处），原来那组断言挡不住「把直连提成无条件执行、worker 当装饰」；④把 worker 从 `fetch` allowlist 里移出（列进去等于取消全局扫描对它的覆盖，与 C26 的否定断言自相矛盾）；⑤C02 把 `build:binary` 也纳入「必须串预构建」；⑥C38 补响应体内容断言（`feed/routing/stream` + partysocket 退避重连特征），陈旧产物不再靠 200/MIME/ACAO 蒙过去。
- 旧报告里的历史「运行记录」（某次 37/37、38/38 之类的快照）不再保留：它们对应的产物早已不存在，留下来只会误导。当前结果以脚本输出为准。

## 6. 局限与已知边界

- **HTTP/SSR 级验证**：不跑真实浏览器，因此没有 hydration 警告、滚动位置、键盘焦点、像素级视觉回归的断言；这些靠开发期手工检查与截图。轨迹走的是真实 ws：C38 用 Bun 原生 `WebSocket` 真握手一次并读到首帧，并在构建产物存在时断言 SharedWorker 脚本可被 opaque origin 取到；但「多个标签页/多个 iframe 是否复用同一个 SharedWorker（一条 ws）、SharedWorker 不可用时主线程降级的实际接管、断线重连、切后台停流量、reconnect 补推」这类浏览器行为仍属手工实测（矩阵只做静态断言 + HTTP/ws 探针，不起浏览器）。
- **fixture 强制**：真实 relay 与真实网关凭据不参与验收（C20/C28/C29/C40 用隔离 `.env` 与本地 mock 上游代替）；TLS、真实错误码、限流不在范围内。
- **版本与端口写死**：Bun 版本、端口、依赖名都是断言的一部分，升级时要同步改脚本；断言不写死 ISR 的 `s-maxage`（后台再生成时会变成 0）。
- **不覆盖 CDN / 代理压缩**：源站本来就压缩不了（§4 实测），压缩正确性属于部署侧验证。
- **不覆盖 `/public/*` 的完整清单**：只断言 CSS/JS 资产、首页，以及 SharedWorker 脚本 `/public/routing-worker.js`（构建产物存在时）；public 资源的前缀是 `/public/`，具体的静态文件清单不在矩阵里。
- **CI 只跑 Linux runner**：门禁在 `ubuntu-latest` 上执行，Windows 下的进程清理分支（taskkill）只在本地开发时走到；两者的断言内容一致。

## 7. 复现

```bash
bun install --frozen-lockfile
bun run typecheck
bun run test
bun run build
bun run verify

# 换端口（五个都必须空闲）
VERIFY_PORT=3401 VERIFY_ENV_PORT=3402 VERIFY_LIVE_PORT=3403 VERIFY_NO_KEY_PORT=3404 VERIFY_REFRESH_PORT=3405 bun run verify
```

`scripts/verify.mjs` 的约定：品牌词用 charCode 拼出（脚本自身不含该词）；扫描 HTML / 构建产物 / docs / 源码；所有探针在 `finally` 里关闭并检查端口释放；任何 FAIL 都以非零码退出。
