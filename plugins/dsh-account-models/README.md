> **v0.8.2 更新**：WorkBuddy 国际版云端凭证改存独立文件 workbuddy-intl-accounts.json，与国内版签到脚本物理隔离，与 sign-app 独立渠道对齐
>
> **v0.8.1 更新**：WorkBuddy 国际版接入云端账号同步——与国内版共用 `workbuddy_accounts.json`、按 `domain` 分流互不串台，国际版无签到接口（隐藏签到按钮、不触发 workflow），只做凭证双向同步
>
> **v0.8.0 更新**：TRAE 接口全面对齐官方 APK 0.4.53——对话 `function` 改 `solo_work_remote`、模型清单改 `/api/ide/v1/get_detail_param`、积分/签到切到 ug() 的 VSCode 伪装头、solo 失败自动回退 remote/v1 三步会话
> （`chat_sessions` → `commit` → `events`）。旧版 `solo_work_lite` / `batch_get_detail_param` / `0.1.52` 头已全部过期。
> 上版 v0.7.2：修复豆包 / 中国移动云盘工具调用稳定性（对话模式、参数名、答非所问）；v0.7.1 起两渠道已支持 harness 工具调用
> （file / glob / grep / bash 等）。私有 API 不提供原生 function calling，采用
> 「工具清单注入系统提示词 + 解析模型输出的 `<<<TOOL_CALL>>>` 标记」来模拟，
> 并在多轮里把 tool 结果转成文本喂回模型。无工具的普通对话不受影响。

# dsh-account-models · 模型中转

登录各平台账号、拿到凭证，让该平台的模型直接出现在 dsh 的模型选择器里；账号可与云端
（GitHub 仓库）双向同步，每日签到走云端 Actions，不占本机。

**五件事**：渠道清单 → 登录拿凭证 → 凭证入池 → 模型注册进 `llm` → 账号云端同步 / 云端签到。

不做：本地 OpenAI 网关、局域网转发、token 账本、数据看板、降级链、模型组合。

## 为什么它这么薄

DSH 内核的 `llm.registerAdapter` 是**结构化校验**（调 adapter 的方法，不做 `instanceof`），所以 adapter 可以是普通 class，不必依赖版本锁定的基类。最小契约是六个方法，全部必需：

| 方法 | 作用 |
|---|---|
| `providerInfo(provider)` | 选择器里的分组名，`id` 必须等于 route |
| `providerRetryPolicy(provider)` | **必需**。内核 `prepareRoutes` 直接调用它，缺了会抛 TypeError 导致整次注册失败 |
| `listModels(provider)` | 该渠道当前提供的模型 |
| `resolveModel(provider, model)` | 上下文窗口、最大输出 |
| `prepareCall(provider, model)` | 返回 `{ model, stream }` |
| `stream(options, pinned)` | 异步迭代内核 chunk |

流式 chunk 协议：`block-start` / `text-delta` / `reasoning-delta` / `tool-call-delta` / `block-end` / `usage` / `finish`。

## 安装

**一条命令：**

```bash
dsh plugin --profile web add https://github.com/Jack-kd/dsh-plugins/releases/download/dsh-account-models-v0.8.2/dsh-account-models-plugin.tgz
```

**或者**：插件管理 →「添加插件」→ 粘贴下面地址，点安装：

```
https://github.com/Jack-kd/dsh-plugins/releases/download/dsh-account-models-v0.8.2/dsh-account-models-plugin.tgz
```

> 升级需先卸载再装新版本（当前版本安装后不自动更新）。

## 内置渠道

首次启动会把下面 15 个渠道铺进列表，端点、路径与模型清单取自 `our-free-model`
内置的 `vendor/channel-pack`（各 `-product.ts` 与 adapter 的 `*_CHAT_PATH` 常量），
不是推测值。

| 渠道 | 端点 | 协议 | 状态 |
|---|---|---|---|
| CodeArts（华为云） | `snap-access.cn-north-4.myhuaweicloud.com/api/v2` | 私有 | 需专用适配器 |
| CodeBuddy（腾讯） | `copilot.tencent.com` | 私有 | 需专用适配器 |
| WorkBuddy 国际版 | `www.workbuddy.ai` | 私有 | 需专用适配器 |
| LobsterAI（有道） | `lobsterai-server.youdao.com` | OpenAI 兼容 | **可直接用** |
| Qoder | `api2-v2.qoder.sh` | 加密信封 | 需专用适配器 |
| Qoder 中国版 | `openapi.qoder.com.cn` | 私有 | 需专用适配器 |
| TRAE（字节） | `trae-api-cn.mchost.guru` | SOLO 私有协议 | **可直接用**（已内置对话适配） |
| 豆包（字节） | `www.doubao.com` | 私有 `/chat/completion` | **可直接用**（粘贴 Cookie，已内置对话适配） |
| 中国移动云盘（灵犀） | `ai.yun.139.com` | 私有 `chat/v2/add` | **可直接用**（粘贴 Basic 凭据，已内置对话适配） |

> **v0.7.0**：豆包 / 中国移动云盘接入云端账号同步（与定时云签软件共用账号文件）。修复云端拉取门槛（豆包 Cookie 串 / 云盘 Basic 串此前无 `access_token` 会被判失败）。mcloud 上游无签到接口，只同步账号。
| Cline | `api.cline.bot` | OpenAI 兼容 | **可直接用** |
| Loomy（讯飞） | `loomyad.xunfei.cn/api/v1` | 私有 | 需专用适配器 |
| Raccoon（商汤） | `xiaohuanxiong.com` | 私有 | 需专用适配器 |
| MiniMax Code | `agent.minimax.cn` | 私有 | 需专用适配器 |
| ZCode（智谱） | `api.z.ai` | Anthropic 兼容 | **可直接用** |
| Gemini Code Assist | `cloudcode-pa.googleapis.com` | streamGenerateContent | 需专用适配器 |

「可直接用」的渠道：填上凭证就能发对话。TRAE 的 SOLO 协议已内置适配（`/api/agent/v3/llm_utils_chat` + 自定义 SSE）；
solo 直连失败（4001 / 5xx / 零输出断流）时自动回退到 **remote/v1 三步会话**（`chat_sessions` → `commit` → `events`，`agent_type=solo_agent`、`scope=marscode-cn`），与官方 APK 行为一致。
豆包走私有 `/chat/completion`：凭证是浏览器登录 doubao.com 后复制的完整 Cookie 串（粘贴到「粘贴凭证」，支持从剪贴板一键导入），
中国移动云盘走私有 `chat/v2/add`：凭证是 `Basic base64(mobile:手机号:令牌)` 整串（用 TokenCatcher APK 登录云盘抓取，或手动从授权头复制）。上游无 messages 数组、模型是账号级切换，插件已内置适配与账号级串行锁；userId 自动用凭据换取。
模型清单从首页 HTML 的 `modeSelectConfig.menu_item_list` 动态解析（18 个，跨天刷新），积分余额走 `get_credit_num_optional_tasks`。
协议移植自 doubao2api（Nu0vo1212/doubao2api），2026-11-28 用真实 Cookie 实测对话与 SSE 全部跑通。
「需专用适配器」意味着该平台用的是加密信封、agent API 或自定义签名头，
本插件统一发的 OpenAI 请求会被它拒绝——预置的真实端点和模型清单仍然有用
（凭证能存、「测试」会返回真实 HTTP 状态，可据此判断鉴权是否通），
但要真正对话，需要为它补一套协议适配。

预设只在首次启动铺一次。删掉的渠道不会自己回来，要补回用「从模板…」下拉。

## 浏览器登录（OAuth）

配了 OAuth 的渠道，卡片上有「**浏览器登录**」按钮：点它 → 弹出浏览器 →
你在平台页面完成登录 → 平台把浏览器重定向回本机 → 插件自动拿到凭证并接入账号。

### 回调是怎么回来的

这是 RFC 8252（原生应用的 OAuth）的标准做法，和 `channel-pack` 一致：

1. 点击后，插件在 `127.0.0.1` 上起一个临时 HTTP 监听（系统分配端口，
   若分到 1024 以下则换随机高位端口重试）
2. 把这个监听地址当作 `redirect_uri` 交给平台：
   `http://127.0.0.1:<port>/oauth/callback`
3. 平台在浏览器里完成登录后，把浏览器**重定向回这个地址**，
   带上 `?code=...&state=...`
4. 本机监听接住请求：校验 `state` 防伪造 → 用 `code` + `code_verifier`
   （PKCE / S256）POST 到 token 端点换凭证
5. 换到 `access_token` 后浏览器显示「授权成功」，插件把凭证写进
   `credentials` 服务、账号入池、模型进选择器

用回环而不是 DSH 自己的路由，是因为平台按 RFC 8252 §7.3 允许 loopback
任意端口——不需要每个渠道预注册固定回调地址，也不会因为 DSH 跑在哪个
端口而失效。手机上同样成立：DSH 内核和浏览器在同一台设备，回调照样打回
`127.0.0.1`。

弹窗由前端在点击的同步链路上 `window.open` 打开（先开空白窗拿句柄，等宿主
算好 URL 再导航），否则会被浏览器的弹窗拦截器挡下。

### 哪些渠道能用

| 机制 | 渠道 | 凭证怎么回来 |
|---|---|---|
| 授权码 + 回环 | **Gemini** | `127.0.0.1:<port>/oauth/callback` 收 `code`，PKCE 换 token |
| 设备码（自带 challenge） | **Qoder**、**Qoder 中国版** | 授权页自带 `code_challenge`，GET 轮询 `?nonce=&verifier=` |
| 设备码（RFC 8628） | **Cline**、**MiniMax** | 换 `user_code`，浏览器输短码，再按 `device_code` 轮询 |
| state 轮询 | **CodeBuddy**、**WorkBuddy** | POST 拿 `authUrl`+`state`，登录后 GET 轮询 token |
| 回环 + 私有换取 | **LobsterAI** | 回调收 `code`，再发私有 JSON（`authCode`/`uuid`/`firstKeyfrom`） |
| 私有回调 + Exchange | **TRAE** | 回调 query 直带 `refreshToken`/`userJwt`，再 POST ExchangeToken |
| 二维码轮询 | **Raccoon** | 码本地生成，浏览器只显示图片，插件后台轮询扫码状态 |
| 粘贴凭证 | **豆包** | 浏览器登录 doubao.com 复制完整 Cookie 串粘贴（豆包无 OAuth/设备码接口，无法自动抓取） |
| 粘贴凭证 | **中国移动云盘** | 用 TokenCatcher 登录云盘抓 Basic 凭据粘贴（上游无 OAuth/设备码接口） |

**还没做的 3 个**：

| 渠道 | 卡在哪 |
|---|---|
| Loomy | 微信扫码 → 可能还要绑定手机号 → 短信验证，需要托管一个带表单的多步页面 |
| CodeArts | 换 token 要 DPoP：ES256 签名 + `jwk` 头 + `htm`/`htu`/`jti`，且带 ticket/secret 两段轮询 |
| ZCode | 要 spawn 一个 Chrome，用 CDP 协议驱动登录，还要抓阿里验证码 |

这三个目前仍可用「粘贴凭证」。

### 给自己的渠道配 OAuth

`channel` 的 `oauth` 字段接受：

```jsonc
{
  "authorizeUrl": "https://platform.example.com/oauth/authorize",
  "tokenUrl":     "https://platform.example.com/oauth/token",
  "clientId":     "...",
  "scope":        "openid profile",
  "authorizeParams": { "access_type": "offline" },  // 可选
  "tokenParams":     {},                            // 可选
  "usePkce": true                                   // 默认 true
}
```

三项（authorizeUrl / tokenUrl / clientId）没填全，该渠道就只显示「粘贴凭证」。
平台的 `client_id` 通常能从网页版 DevTools 的授权跳转 URL 里看到。

## 使用

设置 → **模型中转**：

1. **浏览器登录** 或 **粘贴凭证** — 挑一个渠道，二选一接入
2. **拉取模型** — 从上游 models 端点拉真实清单；拉不到就用内置的静态清单
3. **测试** — 打一次 models 端点，看鉴权是否通过
4. 回到输入框，模型选择器里出现以渠道名分组的新模型

新增自己的渠道：**添加渠道** → 填 id、显示名、`baseUrl`、协议族。

### 模型清单：内置保底 + 真实拉取

13 个渠道都预置了真实模型清单（合计 106 个，取自上游各 `*_FALLBACK_MODELS`），
**开箱即见、可直接选**，不需要先点「拉取模型」。

「拉取模型」会向平台**真实请求**当前开放的模型集合，并按渠道走各自的接口：

| 渠道 | 拉取方式 |
|---|---|
| TRAE | `POST /api/ide/v1/get_detail_param`（不是 `batch_get_detail_param`；自动滤掉下架/隐藏/非对话模型并去重） |
| LobsterAI | `GET /api/models/available`（带 `X-LobsterAI-Client-Capabilities` 与登录时的 keyfrom） |
| 其余 | `GET <modelsPath>`，OpenAI / Anthropic 风格 |

拉到结果后会**写回渠道配置**，覆盖内置清单——所以清单始终尽量新；
如果一条都没拉到，**不会清空**已有清单（避免从「有模型」掉到「没模型」）。

> TRAE 与 LobsterAI 的拉取要用到登录时拿到的 `uid` / `machine_id` / `keyfrom`，
> 这些是随凭证一起存的。**旧版本登录的账号只存了纯 token，需要重新登录一次**
> 才能让「拉取模型」拿到完整元数据。

### baseUrl 怎么填

打开该平台的网页版，DevTools → Network，随便发一条对话消息，复制那条请求的 URL，**去掉最后一段路径**就是 `baseUrl`。例如请求是

```
https://api.example.com/v1/chat/completions
```

则 baseUrl 填 `https://api.example.com/v1`。

## 账号云端同步 + 云端签到

插件与 **sign-app（Android）** 共用同一个 GitHub 仓库当"云端数据库"，两边读写同一批文件，
所以在一处增删账号，另一处刷新就能看到。

**支持云端的渠道**（`CLOUD_CHANNELS`）：

| 渠道 | 云端凭证文件 | 签到 workflow |
|---|---|---|
| TRAE | `scripts/trae_accounts.json` | `trae-checkin.yml` |
| Qoder 中国版 | `scripts/qodercn_accounts.json` | `qodercn-checkin.yml` |
| Loomy | `scripts/loomy_accounts.json` | `loomy-checkin.yml` |
| WorkBuddy 国内版 | `scripts/workbuddy_accounts.json` | `workbuddy-checkin.yml` |
| WorkBuddy 国际版 | `scripts/workbuddy-intl-accounts.json` | 无（国际版没有签到接口，只同步账号，不显示签到按钮） |
| LobsterAI（有道） | `scripts/lobsterai_accounts.json` | `lobsterai-checkin.yml` |

> 国内版与国际版用**独立的云端文件**（国内 `workbuddy_accounts.json` / 国际 `workbuddy-intl-accounts.json`），物理隔离，国内版签到脚本不会碰国际版凭证。

**同步是双向的：**

- 插件里登录 / 删除账号 → 自动推送云端 → 软件刷新即见
- 软件里登录 / 删除账号 → 写云端 → 插件拉取即见
- 拉取时会做删除同步：云端已无的账号，本地一并清掉（uid 解析不出来的账号一律保留，避免误删）

**云端签到**：每日按设置的 cron 在 GitHub Actions 里跑，结果回写 `scripts/sign_logs.json`
并推送微信（WxPusher）。签到不占本机、不要求本机在线。

---
## 数据存放

| 内容 | 位置 |
|---|---|
| 渠道与账号元数据 | `~/.dsh/account-models/accounts.json` |
| 凭证 | 优先写内核 `credentials` 服务，ref 名 `AM_<渠道>_<账号>`（加密） |
| 凭证（回退） | 服务不可用时落到 `~/.dsh/account-models/credentials.json`，权限 0600 |

凭证从不写进账号元数据 JSON，也不经过浏览器。回退文件是明文但仅本进程可读；
`credentials` 服务可用时会优先用它。

凭证从不写进 JSON，也不经过浏览器。

## 与 Our Free Model 共存

本插件的模型路由（provider id）一律带 `am-` 前缀，例如 `am-trae`、`am-qoder`。

**这不是洁癖，是必需的**：`Our Free Model` 内置的 channel-pack 用裸名注册 provider
（`trae` / `qoder` / `cline` …），两个插件用同一个名字会让 `registerAdapter`
抛重复注册，结果是**模型选择器里一个分组都不出现**。

另外每个渠道是**单独一次 `registerAdapter([route], adapter)`**，而不是 13 个
路由塞进一次调用——这样某一个注册失败只影响那一个，其余渠道照常可用。

两个插件可以同时开着，选择器里会出现两组：`Our Free Model` 的和这里
以渠道名显示的那组（比如 `TRAE`）。

## 许可

MIT
