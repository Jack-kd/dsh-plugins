# dsh-account-models 可持续开发/维护文档

> 写给以后要改这个插件/相关软件的人（包括 AI 自己）。
> 原则：先读再改，改了要验证，出事先看日志，别凭印象猜。

---

## 0. 一句话架构

**两条线，一个共享的 GitHub 仓库当"云端数据库"**：

```
┌────────────────────┐         ┌──────────────────────────────┐
│  插件 dsh-account- │         │  软件 sign-app（Android）    │
│  models（node）    │         │                              │
│  · 登录账号得凭证   │         │  · 扫码登录得凭证            │
│  · 模型进 dsh 选择器│         │  · 显示账号/余额/签到按钮     │
│  · 余额查询/领积分  │         │  · 云端文件解析 + 下拉刷新     │
│  · 云端同步 push    │         │  · 上传凭证到云端             │
└────────┬───────────┘         └────────────┬─────────────────┘
         │  REST API (api.github.com)       │  REST API
         ▼                                  ▼
     ┌──────────────────────────────────────────┐
     │  GitHub 仓库 Jack-kd/ai-sign (main)     │
     │  · scripts/*_accounts.json  凭证 JSON    │
     │  · scripts/*_checkin_multi.py 签到脚本  │
     │  · .github/workflows/*-checkin.yml      │
     │  · .github/workflows/build-apk.yml      │
     │  · sign-app/*  Android 源码             │
     └──────────────────────────────────────────┘
```

- **插件**（`/sdcard/.DSHA工作台/插件/dsh-account-models/`）跑在 DSH 容器里，`index.js` 单文件 13700 行，node ESM。
- **软件**（`/sdcard/.DSHA工作台/插件/ai-sign-src/sign-app/`）是 GitHub 仓库里的 Android 源码，本地 clone 是开发副本。
- **云端** = GitHub 仓库本身。凭证文件、签到脚本、workflow 都在里面；插件和软件各自读/写它。
- **没有独立后端**。一切"云"都是 GitHub API。

---

## 1. 目录速查

| 位置 | 内容 | 备注 |
|---|---|---|
| `/sdcard/.DSHA工作台/插件/dsh-account-models/` | 插件本体 `index.js`（13700 行）、`client.js`（前端 js）、`package.json`、`cloud/`（云端种子脚本备份）、`probe.json`、`README.md` | 运行时热加载：**改完 save 即生效**（宿主进程有 inotify） |
| `/root/.dsh/account-models/accounts.json` | 插件运行态：channels + accounts + cloud 配置 | **Store 构造时整体读进内存**，改文件不 save 不生效 |
| `/root/.dsh/.credentials.yaml` | 插件凭证库：`AM_渠道_账号ID: '{json}'`，**yaml 缩进 2 空格** | 凭证可能**折行**（单引号标量跨行），解析要支持折行折叠为空格 |
| `/sdcard/.DSHA工作台/插件/ai-sign-src/` | 云端仓库本地 clone（分支 loomy-channel / main） | 改完 push 到 GitHub，才是真的"上云" |
| `/sdcard/.DSHA工作台/插件/ai-sign-src/sign-app/` | Android 软件源码 | 编译靠 GitHub Actions（build-apk.yml），本地 gradle 环境坏了别折腾 |
| `/root/build-src/sign-app/` | sign-app 的另一个工作副本（旧） | 以 ai-sign-src 为准 |

---

## 2. 插件 index.js 结构地图（改哪块去哪找）

> 行号是 2026-11-20 快照，可能漂移；按**函数名**搜更稳。

| 区域 | 行 | 内容 |
|---|---|---|
| 凭证/身份 | `stableClaimsOf` @395 / `identityOf` @414 / `findSameAccount` @489 | JWT 解析、账号身份判定 |
| Qoder 加密推理 | @523-1200 | WASM 加密信封（qoder-auth-wasm） |
| 模型能力标记 | `VISION_MODELS` @1577 / `PRESET_MODEL_CAPS` @1297 | 哪些模型能收图 |
| **渠道清单** | `PRESETS` @1609 | **新增渠道主要改这里** |
| 登录流程 | `startOAuthFlow` @2127 / `startQoderDeviceFlow` @2350 / `startStandardDeviceFlow` @2445 / `startStatePollFlow` @2575 / `startTraeFlow` @2846 | 各种登录方式 |
| **探针** | `probe` @3047 -> `/root/.dsh/account-models/login-probe.log` | 调试点（JSONL） |
| 签到日志 | `checkinLog` @3118 -> `/root/.dsh/account-models/checkin.log` | 每日签到结果 |
| WebSocket/微信 | LOOMY_WECHAT @3276 | Loomy 微信扫码 |
| **余额查询** | `fetchWorkbuddyCredits` @7110 / `fetchTraeCredits` @7196 / `fetchRaccoonCredits`（raccoon） | 积分/额度查询，**一个渠道一个函数** |
| **注册路由** | `registerRpc` @11630 / methods @11692 / `connection.fetch.register` @13471 | RPC 接口（前端调） |
| **入口** | `apply(ctx)` @13517 | 生命周期：建 Store、注册 adapter、reRegister |
| **云端同步** | `CLOUD_CHANNELS` @10539 / `CLOUD_SEEDS` @10562 / `cloudPullChannel` @11053 / `cloudPushChannel` @11317 / `cloudPullAll` @11205 / `cloudPushAll` @11396 / `cloudDispatchWorkflow` @11510 | 与 GitHub 仓库同步凭证、触发签到 workflow |

---

## 3. 新增一个渠道（最常做的事）—— 完整清单

> 以「把新渠道 X 接入」为例。别漏步骤，漏一步就是白屏或查不到。

### 3.1 插件侧（index.js）

1. **PRESETS @1609 加一个渠道对象**：
   ```js
   {
     id: 'xxx', name: '渠道名', org: '厂商', accent: '#RRGGBB',
     baseUrl: 'https://api.xxx.com',
     wire: 'openai', chatPath: '/v1/chat/completions', modelsPath: '/v1/models',
     authStyle: 'bearer', native: false,
     models: ['model-a', 'model-b'],   // 静态清单；有真实接口就 staticModels:false
     hint: '登录方式提示',
     oauth: { kind: '...', ... },     // 登录流程配置
   }
   ```

2. **登录流程**：渠道登录方式千差万别。选最接近的现有 kind 抄：
   - 标准 OAuth 授权码 -> `startOAuthFlow`
   - 设备码（QR）-> `startStandardDeviceFlow` / `startQoderDeviceFlow`
   - 轮询 state -> `startStatePollFlow`（buddy/WorkBuddy 国内版就是这个）
   - 私有回调 -> `startTraeFlow`
   - 若渠道有**自定义加密**（如 Qoder 的 WASM），还要做 `qoderGlue` 那套。

3. **凭证字段**：登录成功返回 `{ access, refreshToken, expiresAt }`，会存进 credentials.yaml。渠道特有的字段（uid/machineId/etc）在登录 finish 时带上。

4. **身份判定**：`STABLE_ID_KEYS @384 = ['uid','user_id','userId','userid','account_id','sub']`。新渠道的稳定身份键务必加进去或复用 JWT sub，不然**同一账号会被当成新号反复插入**。

5. **余额查询**：写 `fetchXxxCredits(channel, cred)`（照 `fetchWorkbuddyCredits @7110` 抄）：
   - 用 `fastFetch`（自带 DNS 缓存，裸 fetch 每秒白等 6 秒，因为 resolv.conf 首选 8.8.8.8 不通）
   - 超时用 `CREDITS_TIMEOUT_MS`
   - 查不出来抛 `new Error('上游 xxx')`，前端会显示
   - **注意渠道的 Origin/Referer 要求**（buddy 国内版 billing 域必须带 `origin: https://www.codebuddy.cn`，缺了 403）

6. **（可选）云端签到**：见 §7。

### 3.2 云端侧（GitHub 仓库）

1. **CLOUD_CHANNELS @10539 注册**：
   ```js
   xxx: { file: 'scripts/xxx_accounts.json', workflow: '.github/workflows/xxx-checkin.yml', label: 'XXX' }
   ```
2. **CLOUD_SEEDS @10562 铺种子**：把签到脚本 `.py` 和 workflow `.yml` 的本地模板加进去（全新仓库自动铺）。
3. **签到脚本** `scripts/xxx_checkin_multi.py`：照现有 `workbuddy_checkin_multi.py` 抄（读 accounts.json、签到、回写 sign_logs.json、GITHUB_TOKEN 提交）。
4. **workflow** `.github/workflows/xxx-checkin.yml`：定时触发（cron）跑脚本。

### 3.3 软件侧（sign-app，要融合时）

1. `data/` 加 `XxxAccountStore.kt` + `XxxModels.kt`（照 WorkBuddy 抄）
2. `net/` 加 `XxxApi.kt`（余额查询）+ `UploadService.kt` 加上传/解析
3. `ui/` 加 `MainActivity.kt` 里页签、adapter、登录 Activity
4. `GithubConfig.kt` 加 `xxxCredentialsPath` / `xxxWorkflowPath`
5. 上传格式与插件**字段名必须一致**（camel 还是 snake，见 §5.3）

---

## 4. 已接入渠道总表（2026-11-20）

| channel id | 名称 | 登录方式 | 余额/签到 | 云端 |
|---|---|---|---|---|
| buddy | WorkBuddy-国内版 | state-poll（codebuddy.cn） | OK get-user-resource / daily-checkin | OK workbuddy_accounts.json |
| workbuddy | WorkBuddy 国际版 | （同 buddy 系） | OK | OK 同一文件按 domain 分流 |
| lobsterai | LobsterAI | — | OK | — |
| qoder | Qoder | device-qoder | OK | — |
| qodercn | Qoder 中国版 | device-qoder | OK | OK qodercn_accounts.json |
| trae | TRAE | trae（私有回调） | OK | OK trae_accounts.json |
| loomy | Loomy | 微信扫码+短信 | OK | OK loomy_accounts.json（**明文**） |
| raccoon | Raccoon | — | OK | — |
| minimax | MiniMax Code | — | OK | — |
| zcode | ZCode | — | OK | — |
| opencode | OpenCode | — | OK | — |
| gemini | Gemini Code Assist | — | OK | — |
| custom | 自定义 | 手动填 | — | — |

---

## 5. 云端同步（最容易踩坑的地方）

### 5.1 读写链路

```
插件发起 --> ghRequest(token,'GET|PUT', '/repos/Jack-kd/ai-sign/contents/...')
              ^ fastFetch（DNS 缓存）
软件发起 --> OkHttp 直连 api.github.com（GithubApi.kt）
```

- **GitHub 域名**：`api.github.com` 可通；`github.com` 主域在此网络环境间歇不通（被 QoS），git push 有时要直连试、有时要换镜像。插件一律走 **api.github.com REST**，不碰 git 协议，最稳。
- **token**：`AM_CLOUD_GITHUB`（classic PAT，40 位，scope 要 `repo` + `workflow`）。在插件设置页「云端」里配，存进 credentials.yaml。

### 5.2 同步方向与优先级

- **推（push）**：本地凭证 -> 云端文件。`cloudPushChannel` 按 uid **并集合并**，**本地覆盖云端**（本地改了的 key 以本地为准），判变逻辑在 `cloudStable`。
- **拉（pull）**：云端文件 -> 本地。`cloudPullChannel` 按 uid 匹配 + `identityOf` 去重（没用 `findSameAccount` 会重复建号）。**删除同步**：云端没有的本地账号会被清掉。
- **读键顺序**：`cloudCredentialFrom` 里 **camelCase 优先**（`accessToken`/`refreshToken`/`uid`/`domain`/`enterpriseId`/`nickname`），snake 兜底。原因：云端脚本刷新 token 后只更新 camel 键，snake 键滞留旧值。
- **`v1:` 前缀**：sign-app 加密上传的凭证带 `v1:` 前缀，**插件解不开，必须丢弃**（pick() 过滤）。别拿去打上游。

### 5.3 格式约定（buddy 最重要）

- **workbuddy_accounts.json**：camelCase 为主（软件 WorkBuddyAccountStore 读 camel）。插件推的时候 **snake 双写**（access_token/refresh_token/user_id/enterprise_id）兼容云脚本 `_g()`（snake 优先 camel 兜底）。**改这个文件时两个命名都要维护**。
- **国内/国际同文件分流**：`domain: www.codebuddy.cn` -> 打 copilot.tencent.com（国内）；`domain: www.workbuddy.ai` -> 打国际。往文件里塞条目时 domain 必须写对，否则签到脚本打错端点。

### 5.4 触发签到 workflow

```
cloudDispatchWorkflow(store,ctx,logger,channelId,opts)
  --> POST /repos/{owner}/{repo}/actions/workflows/{workflow}/dispatches
      { ref: 'main' }   // 只能 main，不能用分支名！
```

- workflow 文件名要和 CLOUD_CHANNELS 里 `workflow` 字段一致。
- 触发后脚本在 GitHub Actions 里跑，结果回写 sign_logs.json。

---

## 6. 余额/积分查询 —— 每个渠道的真实端点

| 渠道 | 端点 | 鉴权 | 备注 |
|---|---|---|---|
| buddy 国内 | `POST https://www.codebuddy.cn/v2/billing/meter/get-user-resource` | Bearer + **Origin/Referer 必须 www.codebuddy.cn** + `x-user-id` + `x-domain` | body: `{PageNumber:1, PageSize:100, ProductCode:'p_tcaca', Status:[0,3], ...时间窗}`；`CycleCapacityRemain` 是权威余量 |
| workbuddy 国际 | 同上，billing 域 workbuddy.ai | 同上 | 国际号要客户端先激活试用，否则上游拒 |
| trae | `fetchTraeCredits` | Bearer | — |
| loomy | POST loomyad.xunfei.cn | Bearer | 明文 token |
| raccoon | `GET {www域名}/api/web/points/v1/balance` | Bearer + x-org-code 等 | **必须 www 子域**，裸域被字节风控拦 403 |

**401 排查铁律**：先用 `python http.client`（或 curl）直接打上游端点复现，绕开插件/软件/网络配置。401 通常不是代码问题，而是 **token 被上游吊销**（JWT exp 未到也会被吊销，比如账号在别处重登）。**F 能查、M/199 401** 这种"同渠道不同账号"的现象 = 账号级吊销，不是代码 bug。

---

## 7. 每日自动签到（云端）

- **架构**：本地不跑定时任务；GitHub Actions 的 cron workflow 到点跑 `checkin_multi.py`。
- **脚本职责**（照 `workbuddy_checkin_multi.py` 抄）：
  1. 读 `scripts/xxx_accounts.json` 凭证
  2. 刷新过期 token（用 GITHUB_TOKEN 回写仓库）
  3. 调签到端点（如 `POST copilot.tencent.com/billing/meter/daily-checkin`）
  4. 结果写 `sign_logs.json`（当天去重，别重复领）
  5. git commit + push（用 GITHUB_TOKEN，Actions 里自动有）
- **踩坑**：
  - 刷新 token 后**只更新 camel 键**（见 §5.2），所以插件读键要 camel 优先。
  - sign_logs.json 多脚本并发写会冲突，靠「当天已有 key 就跳过」防重复。
  - workflow 触发 API 只认 `ref: main`。

---

## 8. 软件融合（sign-app 与插件共用一个云）

- **同一份云端文件**：软件上传（WorkBuddyAccountStore 写 camelCase），插件推送（snake 双写），两边都要能互读。
- **软件侧拉取**：`MainActivity.parseCloudWorkBuddy` 手动解析 JSON，snake 优先 camel 兜底。**改文件结构时必须同步改这里**。
- **软件侧上传**：`UploadService` 里 commit 到 `scripts/workbuddy_accounts.json`，用软件里配的 GitHub token。
- **凭证加密**：`CredentialCrypto`。loomy 必须**明文**（云端 loomy_checkin_multi.py 只认明文）；其他默认 AES。
- **字段名是圣经**：accessToken/refreshToken/uid/domain/enterpriseId/nickname/label —— 两边 + 脚本三方必须一致，改一个全改。

---

## 9. 探针 / 日志 / 排查（出事先看这些）

| 日志 | 路径 | 内容 |
|---|---|---|
| 登录探针 | `/root/.dsh/account-models/login-probe.log`（JSONL） | ev 类型：heartbeat / flow.poll / account.attempt / account.skip / account.reorder / login.updatedCredential |
| 签到日志 | `/root/.dsh/account-models/checkin.log` | 每日签到明细 |
| 插件探针快照 | `插件目录/probe.json` | 收集的注册状态/路由/错误 |
| 前端探针 | 浏览器 DevTools -> Network `/api/account-models/*` | RPC 返回 |
| sign-app | —— | 需要时在 MainActivity 加 `Probe.log` 写 Download/sign-app-probe.txt（读屏不可用时的唯一办法） |

**排查节奏**：
1. 先看是"哪个账号"还是"哪个渠道"——账号级（一个坏一个好）= 凭证/上游；渠道级 = 代码/配置。
2. 直连打上游端点，看是不是 token 问题（绕开所有中间层）。
3. 看 login-probe.log 最近记录（reorder/attempt/skip 能看出拉取和排序发生了什么）。
4. 看插件是不是真的加载了新代码（改 index.js 后宿主进程有 inotify 热加载，但 **Store 内存态要 save 才生效**，改 accounts.json 文件没用）。

---

## 10. 环境坑（反复踩过的，直接背）

1. **resolv.conf 首选 8.8.8.8 不通**，每次 DNS 解析白等 6 秒。插件 fastFetch 自带 `cachedLookup`（DNS_SERVERS 223.5.5.5/119.29.29.29）。**自己写网络代码一定要用 fastFetch 或显式 setServers**，别用裸 fetch。
2. **github.com 主域间歇不通**，api.github.com 基本通。git push 用直连 github.com 试（可能通），不行走镜像或 REST API。
3. **credentials.yaml 凭证是 yaml 单引号折行**，解析要：行首 `key:` -> 收拢后续缩进行（折行折叠为**空格**）-> 剥掉首尾单引号 -> JSON.parse。直接当单行解析会炸。
4. **改 accounts.json 文件不生效**：Store 构造时读进内存，必须走 store.save()。
5. **sign-app 本地 gradle 是坏的**（wrapper jar + /opt gradle 缺库），**别在本地编 APK，一律 push 触发 GitHub Actions build-apk.yml**。
6. **/root/.dsh 里的文件**不能经设备桥读（FORBIDDEN），要用容器 shell 直接读。
7. **插件文件被外部高频 touch**：edit 前先 read，看到 "file changed since read" 就重读再改。
8. **Qoder 的 `chat_context.imageUrls` 是死字段**——图片塞进去模型看不到，要走别的正规图片字段。
9. **预算/额度接口**：billing 系端点要 Origin/Referer 精确匹配渠道域；缺失返回 403 code 10085「请求不合法」。
10. **Actions artifact 下载**：用户在浏览器手动下（仓库 -> Actions -> run -> Artifacts），agent 别花时间下。

---

## 11. 发布 / 构建流程（探针删除后的现状）

1. 改 `ai-sign-src/sign-app/` 源码 -> `git add` -> `git commit` -> `git push origin <branch>`（推送触发 build-apk.yml，条件 `sign-app/**` 路径变化）
2. Actions 自动编译 `assembleDebug`，产物 artifact `sign-app-debug`（约 5.7MB，30 天保留）
3. 用户浏览器下载安装
4. **版本号**：build.gradle `versionCode 1 / versionName 1.0.0`，要发新版记得递增

---

## 12. 待办/遗留（2026-11-20 快照）

- [ ] 模拟账号（`*-sim-*`，每渠道 2 个共 20 个）待用户说删除后按规则清掉
- [ ] 「失败自动换账号重试」「跳过有问题的账号」代码已好但真机端到端未测（无障碍连不上）
- [ ] buddy M 号（uid e3248682…）token 被上游吊销，需用 WorkBuddy-Hub 重登
- [ ] qodercn_accounts.json 本地 clone 有未提交改动（含真实凭证），push 时注意
- [ ] sign-app 探针已删（commit 3ec99c9），以后排查页面空白要用别的办法，或按需重加

---

*文档维护：2026-11-20。行号均为快照，改动前以 grep 为准。*