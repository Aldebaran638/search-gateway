# Search Gateway

个人自托管的统一搜索与网页抓取网关。TypeScript + Node.js，底层使用 [`search2ai@0.3.2`](https://github.com/fatwang2/search2ai) 的 Core SDK，通过自定义 `fetch` 扩展多 Key 管理，不 Fork、不修改上游源码。仅监听本机回环地址，默认端口 `4785`。

## 快速开始

要求 Node.js ≥ 22.19（使用 Node 内置 TypeScript 类型剥离与 `node:sqlite`）。

```bash
npm ci
npm start        # 默认 http://127.0.0.1:4785
npm test         # 使用本地模拟上游的自动化测试，不消耗真实额度
npm run typecheck
```

- 默认配置目录：`~/.config/search-gateway`（可用 `SEARCH_GATEWAY_HOME` 覆盖）
- 配置文件：`~/.config/search-gateway/config.json`（权限 `0600`，包含网关令牌与上游密钥，请勿公开或提交）
- 持久化数据库：`~/.config/search-gateway/gateway.sqlite`（SQLite，保存请求日志、Key 状态、额度快照、缓存）
- 环境变量：`SEARCH_GATEWAY_HOST`（默认 `127.0.0.1`）、`SEARCH_GATEWAY_PORT`（默认 `4785`）、`SEARCH_GATEWAY_NO_SYNC=1`（禁用后台额度同步，测试/维护用）
- 搜索服务商请求自动遵循 `HTTP_PROXY` / `HTTPS_PROXY` / `NO_PROXY`（兼容小写变量），支持代理连接；未设置代理时直连。网页直连抓取降级不使用该代理，继续做公网地址校验。

首次启动时若已有旧版 `config.json` / `logs.sqlite`，会先完整备份到 `~/.config/search-gateway/backups/migration-<时间>/`，再创建新数据库并导入旧日志；旧 `logs.sqlite` 原样保留。现有网关令牌、渠道密钥、`exa_service`、渠道顺序与开关均继续沿用。

## 核心功能

- **统一搜索与抓取**：`/v1/search` 与 `/v1/fetch` 共用多 Key 管理，但各自独立配置渠道优先级。
- **多 Key 轮换与故障切换**：按最近最少使用轮换；鉴权失败、额度耗尽、限流、网络/上游异常会写入冷却并尝试同渠道下一个 Key，再按优先级切换渠道。搜索上游返回 400 时停止当前请求。
- **渠道**：内置 Brave、Exa、Tavily；`src/providers.ts` 提供渠道注册表，可按 SDK 能力扩展其他渠道而不修改上游。
- **官方额度同步**：后台按设置间隔（默认 60 秒）同步 Tavily 用量、Exa 团队额度；调用成功后异步刷新对应渠道；支持管理后台与 `/refresh` 手动刷新。Brave 仅记录响应头中的限流窗口，不虚构余额。
- **额度语义**：官方余额、本地调用估算、未知额度分开展示；共享额度（Exa 团队余额、Tavily 账户套餐）按共享标识去重且从不累加；本地估算明确标识不代表官方余额。
- **日志与统计**：记录操作类型、目标、状态、耗时、尝试的渠道/Key 指纹/状态码、缓存命中；管理后台支持筛选与分页，统计成功率、平均响应时间与近 7 天请求量。
- **缓存与正文处理**：搜索结果与抓取正文持久化缓存在 SQLite，可分别设置 TTL（0 关闭）；抓取正文做 Markdown 清洗（去脚本/样式/控制字符、压缩空行、截断）；清理后的正文支持分页与关键词定位。
- **公开网页策略**：仅允许 `http/https` 标准端口的公开域名，拒绝带凭据、片段、敏感路径/参数（如 token、signature、api_key 等）、内网/保留/回环/链路本地地址及 IPv4 映射地址；每次抓取前做本地 DNS 校验，上游请求禁止自动跳转。下游 DNS 与跳转由上游服务处理。
- **不调用大模型**：网关只返回搜索结果或清洗后的网页正文；智能提取由 Pi Mobile 负责。
- **安全**：Bearer Token 鉴权、常量时间比较、请求体限制 64 KiB、上游不跟随重定向、管理接口与日志绝不返回或记录密钥原文。

## API

所有 POST 接口（除 `GET /` 管理页面外）都需要：

```http
Authorization: Bearer <~/.config/search-gateway/config.json 中的 token>
Content-Type: application/json
```

### `POST /v1/search`

请求：

```json
{"query": "example"}
```

成功返回：

```json
{
  "provider": "brave",
  "results": [
    {"title": "Example", "url": "https://example.org/", "snippet": "…"}
  ],
  "attempts": [["brave", "848b34e821", 200]]
}
```

- `attempts` 为 `[渠道, Key 指纹, HTTP 状态码]`，网络异常为 `0`。
- 查询词去空白后需 1–1000 字；参数无效或上游返回 400 时返回 `400`。
- 失败响应统一包含 `error`（可读原因）、`code`（机器码）、`retryable`、可选 `retryAfterSeconds` 与 `attempts`；网络失败另带脱敏的 `networkReason`（证书、DNS、拒绝连接、连接重置、代理或兜底），不包含上游地址或凭据。常见状态：参数/上游拒绝 `400`、限流 `429`、超时 `504`、渠道/网络/配置异常 `503`；不会返回渠道名或 Key。上游 429/5xx、超时或其它失败如带有 `Retry-After`，会保留该 `retryAfterSeconds`；限流无响应头时使用限流冷却窗口，超时无响应头时使用网络冷却窗口，保证可重试错误带有明确等待时间。

### `POST /v1/fetch`

请求：

```json
{"url": "https://docs.python.org/3/"}
```

成功返回：

```json
{"markdown": "# …", "attempts": [["tavily", "3cd7cc1602", 200]]}
```

可选扩展参数（不传时保持旧契约，返回完整清洗后的正文）：

- `page`（从 1 开始）、`page_size`（或 `pageSize`）：按字符分页，响应增加 `page`（页码、页大小、总页数、总字符、上一页/下一页）与分页后的 `markdown`。
- `keyword`：在完整正文中定位关键词，响应增加 `matches`（偏移、行、列、片段，最多 100 条）与 `keyword`。

公开网页校验失败返回 `400`；失败响应同样包含 `error`、`code`、`retryable`、可选 `retryAfterSeconds` 与 `attempts`（限流 `429`、超时 `504`、其他失败 `503`）。
常见查询参数允许 `q`、`query`、`search`、`type` 等安全名称与公开搜索词值，敏感或未知参数仍拒绝并返回具体原因。
当上游只返回导航/页脚、空正文或超时时，网关会用固定公网解析直连页面 HTML，按 Readability 正文、JSON-LD FAQ、内嵌 JSON/BBCode FAQ（如 Steam 的 `data-faqstore`）、可见正文顺序降级提取；日志中的 `provider` 记为 `direct`，`attempts` 追加 `["direct", null, 200]`。正文默认最多 120000 字符，可在设置中调整。

### 兼容别名

`POST /refresh` 触发官方额度同步并返回 `{}`，鉴权方式与 `/v1/*` 相同。

## 管理后台

浏览器打开 `http://127.0.0.1:4785`，输入配置文件中的网关令牌连接。令牌只保存在页面内存中，不写入 `localStorage`；接口与页面不会显示令牌或密钥原文。

包含七个页面：

1. **总览**：今日请求/成功率/平均响应/缓存命中、渠道状态、额度概览、最近请求。
2. **渠道管理**：分别调整搜索与抓取优先级，单独启用/停用渠道。
3. **密钥管理**：按渠道导入（多把空格分隔）与删除密钥，仅显示 SHA-256 指纹与状态、冷却、限流窗口。
4. **额度与用量**：官方额度/本地估算/未知状态分开展示；共享额度标记且不累加；手动刷新；成功率、平均响应、缓存与近 7 天请求条形图。
5. **请求日志**：按操作、结果、渠道、缓存筛选；分页；展开查看尝试记录。
6. **搜索与抓取调试**：分别调试搜索与公开网页抓取；抓取正文可翻页、定位并高亮关键词。
7. **系统设置**：缓存 TTL、日志保留天数、超时、默认结果数、正文上限、分页大小、各类冷却与额度同步间隔；运行信息与清空缓存。

接口统一位于 `/admin/api/*`（与应用同源，仅 Bearer Token 可用）。界面遵循极简前端规范，中文、移动端优先并适配桌面端，可通过：

```bash
python3 ~/.pi/agent/skills/minimalist-frontend-ui/scripts/check_motion.py public/index.html
```

做静态动效与布局约束检查。

## 配置结构

`config.json` 保持旧版字段兼容，新增字段均有默认值：

```jsonc
{
  "token": "…",
  "channels": {"brave": ["…"], "exa": ["…"], "tavily": ["…"]},
  "off": [],
  "search_off": [],
  "fetch_off": [],
  "search_order": ["brave", "exa", "tavily"],
  "fetch_order": ["tavily", "exa"],
  "disabled_search": [],
  "disabled_fetch": [],
  "exa_service": "…",
  "provider_options": {
    "brave": {"base_url": "…"},
    "exa": {"base_url": "…", "admin_base_url": "…"},
    "tavily": {"base_url": "…"}
  },
  "settings": {
    "cacheSearchTtlSeconds": 300,
    "cacheFetchTtlSeconds": 1800,
    "logRetentionDays": 7,
    "timeoutMs": 10000,
    "maxResults": 5,
    "maxMarkdownChars": 120000,
    "fetchPageSize": 8000,
    "cooldownAuthSeconds": 3600,
    "cooldownRateSeconds": 60,
    "cooldownNetworkSeconds": 60,
    "quotaExhaustedSeconds": 3600,
    "quotaSyncSeconds": 60
  }
}
```

- 迁移自旧版时，`off` 映射为搜索与抓取都停用，`fetch_off` 映射为抓取停用；保存时同时同步旧字段便于回退。
- `provider_options` 仅用于测试或代理覆盖上游地址，默认为官方地址；测试中指向本地模拟上游。
- 任何真实密钥只存在于 `~/.config/search-gateway/config.json`，不要提交到仓库或在日志/聊天中输出。

## 测试

`npm test` 会为每个用例创建临时配置目录与本地模拟上游 HTTP 服务，覆盖：

- 配置与旧日志迁移前备份、密钥/令牌保留、旧日志导入
- 搜索多渠道故障切换、多 Key 最近最少使用轮换、冷却跳过、400 停止、503 错误与网络故障分类
- 服务商代理环境（HTTP_PROXY / HTTPS_PROXY / NO_PROXY）、无代理直连与 CONNECT 隧道
- 抓取公开 URL/私网 DNS 拒绝、空正文回退、Markdown 清洗、缓存命中、分页、关键词定位
- 官方额度/共享额度去重/本地估算/未知额度、调用后更新与手动刷新
- 管理接口鉴权、渠道排序与开关、密钥导入删除、日志分页筛选、设置校验、缓存清理、调试接口

测试全程不访问真实上游、不消耗真实搜索额度。

## 从旧 Python 版本切换

1. 旧版服务继续运行在 `4785`，开发与测试使用临时端口/临时配置目录。
2. 验收通过后停止旧 Python 进程，启动 `npm start`（Node 服务仍监听 `127.0.0.1:4785`）。
3. 首次启动自动备份旧配置与 `logs.sqlite`，在 `gateway.sqlite` 中导入历史日志；旧数据库保留可用于回退。
4. 管理后台与 `/v1/search`、`/v1/fetch` 契约、Bearer Token 及 Pi Mobile 调用方式保持不变。
