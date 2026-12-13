# dsh-plugins

Jack-kd 的 DeepSeek Harness（DSH）插件仓库 —— monorepo 结构：**一个仓库放多个插件**，
每个插件是一个独立完整的 bundle，统一放在 `plugins/` 目录下。

---

## 📦 安装速查（点击展开插件详情）

<details>
<summary><b>▶ enter-newline · 回车换行</b>　<code>v1.0.1</code></summary>

> 把 DSH 输入框的回车键从「发送」改为「插入换行」；可在 **设置 → 通用设置 → 回车键** 切回「回车发送」。手机、电脑通用，不打断手机输入法。
>
> **v1.0.1**：不支持的浏览器（无原生 `beforeinput`）不再「按回车没反应」，自动退回回车发送并在设置页提示；偏好跨标签页同步；文案区分官方「忙碌时回车」。

**一条命令安装：**

```bash
dsh plugin --profile web add https://github.com/Jack-kd/dsh-plugins/releases/download/enter-newline-v1.0.1/enter-newline-plugin.tgz
```

**或者**：「插件管理 → 添加插件」粘贴下面地址，点安装：

```
https://github.com/Jack-kd/dsh-plugins/releases/download/enter-newline-v1.0.1/enter-newline-plugin.tgz
```

> 装完无需重启，到输入框按一下回车即可验证（拼音输入法第一下是提交拼音，第二下才换行，属正常现象）。
</details>



<details>
<summary><b>▶ 加速器 · 下载加速（GitHub + 通用，合并版）</b>　<code>v2.12.0</code></summary>

> GitHub 与任意站点的下载/上传加速：自动测速直连与多个加速镜像、**谁快选谁**，大文件多线程分段下载；`github_accel_download` / `github_accel_clone` / `github_accel_push` / `url_accel_download` / `url_accel_probe` 五件套。下载时输入框上方显示实时速度与进度胶囊。
>
> **v2.12.0**：**修复「下载到的源码是乱码」**——这是一个**几乎无法察觉的数据损坏 bug**，影响核心场景（让 AI 读源码）。现象：`raw.githubusercontent.com` 上一个 236 字节的明文 JSON，经镜像下载后变成 **225 字节的 gzip 压缩数据**直接落盘；文件有大小、`ok: true`、进度与速度都正常，只差 11 字节，但任何程序打开都是乱码——等于**静默地喂给模型一堆垃圾**。根因：`httpGet` 只发 `Accept: '*/*'`，既没声明 `Accept-Encoding`，也从没检查响应的 `Content-Encoding`，而**实测 5 个镜像里有 3 个**会自顾自返回 `Content-Encoding: gzip`，原实现把响应体直接 `pipe` 进文件，压缩字节就成了「源码」。双保险修复：① **请求侧**显式声明 `Accept-Encoding: identity`；② **响应侧**新增 `decodeBody()`，响应仍带 `gzip|deflate|br` 时自动挂解压流（支持多重编码，按声明逆序拆解，不认识的编码原样返回不误伤）。顺带修掉**分片陷阱**：压缩流无法按字节偏移切分，分片/续传请求 `Range` 时若响应带压缩则解压与不解压都是错数据，故 `downloadRange` 新增 `exactRange` 参数，只有「这一片必须精确等于 [start,end]」的场景（分片、续传）才拒绝压缩响应并换路线，整文件下载（`start=0,end=size-1`）解压后内容正确、放行——这个区分是必须的，第一版无条件拦截导致 5 个镜像里 3 个被误杀。同时**系统提示补上 Actions Artifacts 覆盖说明**（此前提示只讲 `github.com` 直链，模型不知道 Artifacts 也归本工具管）。实测：raw 文件恢复 236 字节明文（magic `7b 0a`），Artifacts 跨镜像切换下载 sha256 完全一致。
>
> **v2.11.0**：**修复「文件下完了，胶囊还要卡一会才消失」**。根因在**分片合并落盘**这一段：多线程下完的 N 个临时分片要串成一个最终文件，旧实现逐片 `createReadStream` 接起来，每片都新建一次流对象并各自走一遍内部缓冲——片越多固定开销越大。实测 100MB/50 片在 `/sdcard`（fuseblk，FUSE 模拟的 Android 存储）上要 **1014ms**，而这段时间胶囊**一直停在 99%、速度显示 0**，看起来就像卡死。两处改进：① 合并改用**大块缓冲顺序读写**（4MB buffer + 单个输出 fd），实测 `/sdcard` 100MB **1014ms→116ms（快 8.7 倍）**、60MB **674ms→156ms（快 4.3 倍）**、`/tmp` 718ms→285ms；② 新增 **`phase` 阶段上报**（`merge` / `done`），胶囊在合并阶段显示**「✓ 下载完成 · 合并中…（100MB）」**并把圆环直接拉满，不再干停在 99% 让人以为卡住。注意：**合并期间仍不会提前报 100%**（避免「显示已完成但文件没写完」的假成功），文件大小校验与临时目录清理逻辑保持不变。
>
> **v2.10.9**：**修复小文件下载走直连、耗时 30 秒以上的问题**。根因是 **DNS**：本机 `/etc/resolv.conf` 里 `nameserver 8.8.8.8` 排第一，但该服务器完全不可达（实测 UDP 53 超时 15s+），系统 resolver 每次都要先等它超时 → **每次域名解析耗时 5.1 秒**。后果：选路阶段 9 个镜像并发解析全被拖慢，超过竞速的 9 秒 deadline → 全部判失败 → 回退直连。现在绕开系统 resolver，直接用 `dns.Resolver` 查 223.5.5.5/119.29.29.29/1.1.1.1（实测 30ms）并缓存 10 分钟，解析出的 IP 直连（保留 SNI 与 Host 头）。同时把竞速 deadline 从 9s 放宽到 12s。实测：42KB 小文件 32s→**0.5s**，62MB 大文件 33~47s→**4.3s**。
>
> **v2.10.8**：修复**大文件下载卡死**（多线程分片下载 40MB+ 大文件时卡在同一进度、反复重试后失败）。根因是 6 个问题叠加：① `AbortSignal.timeout(12s)` 绑在整个响应体上，导致「慢但健康」的分片必然失败（实测失败耗时精确 12000ms）；② 镜像按 IP 限并发，8 worker 齐上时超限连接连响应头都等不到（0 字节、12s abort）→ 加 per-host 并发闸门；③ `pumpStream` 出错只 `ws.end()` 不 destroy，写入流永久悬挂使 worker 永不返回；④ 无停滞看门狗 → 分片 stalled 无限死等；⑤ 任一分片失败就整表重下 → 改为逐片多路线回退 + 分片级断点续传；⑥ **不创建目标父目录** → 进度走满 100% 后写文件才报 ENOENT（表现为「进度满了却卡住」）。实测 62MB 包 6 轮下载 sha256 全部一致。同时**镜像池实测重建**（筛查 github.akams.cn 的 57 个候选）：剔除对 Ghidra 返回 403 的 `ghfast.top`、死链 `ghproxy.net`，以及一批**不支持 Range**（对大文件回 200、会让每个线程各下一遍完整文件）的节点；新增 `gh.monlor.com`、`gh.07150721.xyz`。
>
> **v2.10.0**：修复胶囊**实时速度/进度显示**——速度改为瞬时采样（滑动窗口增量），不再被选路空窗稀释或 chunk 积聚拉平（告别「卡着不动 / 一下跳一大节」）；总量未知时进度走转圈、不再假满 100%（告别「卡一会直接显示下载完成」）；已下载文本与圆环用同一插值比例同步平滑、收尾精确抵达目标（告别「数字跳/圆环慢追」与「永远差一格突然跳」。安装后需重启 DSH 进程生效。
>
>
> **v2.8.0**：**默认档 `smart` 改为公平比较（谁快选谁）**——直连与镜像用同一把尺子（≥40KB/s 即参与比较），不再对直连放水（旧 120KB/s）或对镜像严苛（旧 150KB/s）；「镜像其实更快但没到门槛」的边界情况修正为选镜像。`mirror`/`direct` 显式档不变。
>
> **v2.7.0**：新增**下载优先策略 `prefer`**（三档：`mirror` 镜像优先/国内推荐 / `smart` 智能平衡/默认 / `direct` 直连优先/老行为）。`smart` 档镜像门槛 40→**150 KB/s**、直连门槛 200→**120 KB/s**、大文件测速 3.5s→5s；`mirror` 档按镜像历史速度排序后**命中即用**（最多测 4 个，不再 10 个全量并行）；新增镜像历史测速缓存（5 分钟）、小文件 2.5s 快速决策、失败自动切第二快镜像降级重试；`url_accel_probe` 新增 `prefer`+`suggestion` 策略建议输出。工具参数可临时指定 `prefer` 覆盖配置。
>
> **gh-accel 与 dl-accel 合二为一（v2.6.0）**：一个插件同时负责 GitHub 与任意站点的下载/上传加速。`github_accel_download`（GitHub 文件，自动测速选最快镜像 + 8 线程分段）、`github_accel_clone`（加速 clone）、`github_accel_push`（push 自动绕过只读镜像）、`url_accel_download`（任意非 GitHub 站点，规则驱动镜像：HuggingFace hf-mirror / npm npmmirror，可配置扩展）、`url_accel_probe`（选路诊断）。装好后自动配置 git 镜像改写、pip 清华源、**HF_ENDPOINT 与 npm registry 镜像**；GitHub 直链自动引导专用工具，国内服务器自动直连不绕路。实测比直连快数倍到数十倍。
>
> **v2.6.1**：胶囊**刷新更顺滑**——进度上报 400ms→200ms、前端轮询 500ms→200ms，环形进度圈新增 rAF 平滑插值（每帧逼近目标百分比）并缩短过渡时间，转圈与「已下载/总量」动画不再一格一格跳，连续丝滑（此前上传 push 仍为「↑ 推送中…」不确定态）。
>
> **v2.6.0**：「⚡ 加速器加速中…」胶囊升级**实时速度/进度显示**——左侧新增**环形进度圈**（SVG，中心保留呼吸灯点，随下载进度转圈填满；拿不到总量时圈环走虚线旋转不确定态）；右侧改两行，次行小字号灰字显示数据。**下载态**（download/url_download/clone）：`↓ 12.4 MB/s · 10MB/30MB`（增速 + 「已完成/总量」分式，拿不到总量只显示速度）；**上传态**（push）：`↑ 推送中…`（git push 不吐逐字节进度，无真实速度/大小，只给方向）。host 新增 `/gh-accel/progress` 只读端点（`lib.js` 每 ~400ms 上报字节，胶囊每 500ms 轮询）。
>
> **v2.5.2**：修复**「文件下载优选规则」系统提示从未注入**的问题——该提示此前**从未进入模型上下文**（实测会话记录：该串出现 40 次但 `system/message` 里 0 次，全部来自 AI 自身操作）。两处 bug 叠加且被 `catch {}` 静默吞掉：① `sc.section(...)` 用错上下文（`sc` 是内层作用域，应写 `sc.systemPrompt.section(...)`）；② `section()` 强制要求 `order` 为有限数字而未传（**只修 ① 仍会抛错**）。现两处都修好并把静默 catch 换成 `console.warn`。同时新增 **HF_ENDPOINT**（写 `process.env`——本环境 `bash -c` 不读任何 rc 文件，写 `.bashrc` 无效）与 **npm registry**（写 `~/.npmrc`）全局镜像，并修复 git `insteadOf` 每次启动重复累积的问题（改为先 `--unset-all` 再写，幂等）。
>
> **v2.5.1**：修复显式传 `mirror` 指向 **host 型镜像**（`registry.npmmirror.com`、`hf-mirror.com` 这类「替换 origin」的镜像）时**镜像静默不生效、悄悄回退直连**的问题。此前显式 `mirror` 被硬编码为 prefix 拼接，会把 host 型镜像拼成 `https://registry.npmmirror.comhttps://registry.npmjs.org/...` 这种非法主机名，探针拿不到合格候选就回退 `direct(fallback)`——**不报错但镜像没用上**。现新增 `inferMirrorStyle()` 按内置规则自动识别样式，并提供 `mirrorStyle: 'prefix' | 'host'` 参数供强制覆盖；识别不到时仍回退 prefix，GitHub 代理类镜像用法完全兼容。
>
> **v2.5.0**：修复**显式传 `mirror` 参数时必然失败**的问题（`github_accel_download` / `url_accel_download` 报 `returned invalid output: value is not lossless JSON`）。根因是 `summarize()` 里 `ruleMatched: rule ? rule.match : ''` —— 用 `mirror` 指定镜像时 `rule` 没有 `match` 字段，该值变成 `undefined`，而 schema 声明为 `string`，lossless JSON 校验时该键丢失导致**下载成功也被判为无效**；现改为 `(rule && rule.match) || ''`。
>
> **v2.2.0+ / v2.4.0**：下载/克隆走加速节点时，输入框上方浮出「⚡ 加速器加速中…」圆角状态小框（呼吸光点 + 滑入动画，深浅主题自适应），直连或完成时自动隐藏；v2.4.0 修复该小框不显示的问题（`exports` 补上 `"./client"` 键 —— 此前误写为 `"./client.js"` 导致 DSH 客户端模块加载器整体丢弃该插件的客户端）。

**一条命令安装：**

```bash
dsh plugin --profile web add https://github.com/Jack-kd/dsh-plugins/releases/download/gh-accel-v2.12.0/gh-accel-plugin.tgz
```

**或者**：「插件管理 → 添加插件」粘贴下面地址，点安装：

```
https://github.com/Jack-kd/dsh-plugins/releases/download/gh-accel-v2.12.0/gh-accel-plugin.tgz
```

> 镜像（ghfast.top 等）是公共第三方服务、有失效风险；可在配置里用 `mirrors`/`rules` 自行增删站点规则。下载大文件建议指定绝对 `out` 路径。
>
> **升级提示**：当前版本安装后不自动更新，升级需先卸载再装新版本。
</details>

<details>
<summary><b>▶ super-re · 超级逆向（REA 环境 + Craft Anything 统一安装入口）</b>　<code>v0.3.0</code></summary>

> **统一环境安装入口**——一个弹窗装齐 REA 逆向环境（JADX + Ghidra + apktool），**可选**勾选 Craft Anything（321 个跨格式工具）。针对「新用户装环境太麻烦」重做：本身自带**环境配置弹窗**（REA 板块 + Craft 板块），REA 板块与 rea-tools 一致（初级/升级 radio + 子组件勾选 + 断点续传 + 幂等）；Craft 板块独立 checkbox，勾选后 REA 装完**串行**自动接 craft 安装。后台下载不阻塞对话，进度胶囊实时显示。安装地址：
>
> `dsh plugin --profile web add https://github.com/Jack-kd/dsh-plugins/releases/download/super-re-v0.3.0/super-re-plugin.tgz`
>
> **v0.3.0**：修复 Craft 安装「卡在 96%、进度不再动」——根因有两个：① 加速核心偶发「文件已下完但 node 进程不退出」（分片 done 计数卡住、Promise 不 resolve），表现为 tar.gz 63MB 已完整却进度停在 60%/96%、安装永久挂起；现下载加 `timeout 180` 兜底，被杀后按 sha256/大小判定成功即继续。② 解压路径错配：tar 包内是 `<版本目录>/bin/...`，第一条 tar 无 strip 成功后 fallback 不执行，CLI 落在 `dest/<版本目录>/bin/` 而 probe 找 `dest/bin/`，误判未安装；现解压后统一把 bin/* 规整到 `dest/bin/`，probeCraft 也兼容版本子目录递归查找。
>
> **v0.2.9**：Craft Anything 安装也有可视化进度了。旧版 REA 装完接 Craft 时，顶层 installing 已 false、界面显示「已就绪」，只有一行「Craft Anything 安装中」纯文字，没有进度条/百分比/速度/日志。根因是 Craft 进度在 `state.craft.*` 里而进度面板/胶囊/设置页元件只读顶层字段。现 `effectiveState()` 在 Craft 安装时把 craft.* 映射到顶层，三处 UI 复用同一套可视化进度条+实时速度（按 tar.gz 文件增量算）+日志+Craft 专用标题/阶段列表；并修正 v0.2.7 自愈逻辑避免误清 Craft 进度。
>
> **v0.2.8**：**大幅提速 Ghidra 543MB 下载**——根因是分片策略：旧版把大文件切成 2MB/片=272 个独立 Range 请求，每个有固定 TTFB 5~9s，被并发闸门排队放大成龟速（实测 37 片就花 3 分钟、速度 309KB/s 且持续掉）。改为 32MB/片=17 片，固定开销减少 16 倍。实测：网络好时单连接可达 8.66MB/s，优化后 Ghidra 全程稳定 4~10MB/s，**从启动到装完约 1 分钟**（旧版光下载就 3~4 分钟），sha256 与官方一致、反编译器 healthy。同时清理了异常中断残留的 ghaccel 临时分片目录。
>
> **v0.2.7**：修复「盯着安装弹窗像卡住」的观感与真残留——① 安装进程被异常杀死（SIGTERM/崩溃，退出码 null）后，磁盘 installing 已 false 但内存进度停在中断那一刻（如 rea-agents 56%）导致弹窗永久定格；现 `refreshFromDisk`/`snapshot` 每次都自愈清理内存进度残留。② 选路（镜像 TTFB 探测+带宽采样）与 npm 安装阶段没有字节进度，旧版静止百分比看着像卡死；现显示动态提示「正在连接并测速镜像，选择最快线路…」/「正在安装组件（npm）…」并配跑马灯。注：选路 ~5s 是网络物理延迟 + 必要的带宽采样（实测省掉反而因选到慢镜像总时长翻倍），无法再压，属真实耗时。
>
> **v0.2.6**：修复两个装环境卡点——① **arm64 反编译器下载失败**：旧版从 `Jack-kd/rea-quick-install` 仓库 raw 拉取该 2MB 包，匿名访问返回 404（带 token 才能下、仅 ~10KB/s/182 秒），导致升级版永远卡在反编译器。现把包作为本仓库 Release asset（`rea-tools-v0.2.11` 下，与 apktool 同处），匿名可达、镜像 **3 秒下完**，并加整包 SHA256 校验（实测 `a232eba2...`，包内 decompile/sleigh 校验全 OK，`rea doctor` 的 `ghidra-native_decompiler` 已 healthy）。② **Craft 勾选丢失**：把「本次是否带 Craft」持久化到状态文件，取消/重启后续传能恢复该意图（旧版只放内存 `pendingCraft`，取消即丢 → Craft 永不安装）。
>
> **v0.2.5**：安装弹窗三处体验优化——① 安装中时设置页只保留一个「查看进度」按钮（原来「查看进度」重复出现两个）；② 取消安装并选「保留续传 / 删除已下载」后弹窗立即关闭，不再停在「已取消」面板等手动关闭；③ 安装进度弹窗内新增内嵌胶囊（阶段 / 百分比 / 进度条 / 速度），并在输入框胶囊同步加入「镜像加速」提示——**仅当内置加速核心真实命中镜像时显示**（通过选路状态文件传真实 `via` host，直连/回落 curl/未确认一律不提示，绝不猜测）。
>
> **v0.2.4**：修复「内置镜像加速却不生效、装环境依旧慢」的根因——安装脚本的 `GHIDRA_MIRRORS`/`JADX_MIRRORS`/`APKTOOL_MIRRORS` 列表里的 URL **已套过一层镜像前缀**，传给内置加速核心后又被 `rewriteFor` 拼一次镜像 base，变成 `...gh.acmsz.top/https://gh.jjj.gv.uy/https://github.com/...` 的**双重/三重套娃 URL**，导致所有镜像候选失效、竞速全败、最终退化成 curl 单连接（50~90KB/s）。现给 `accel-download.mjs` 新增 `normalizeSourceUrl()`，进入选路前逐层剥掉已知镜像前缀还原成原始 GitHub URL；对裸 URL/其他调用方幂等。实测套前缀 URL 由 2 字节错误页恢复为正确内容（`via` 单层镜像），重新走回并发竞速 + 多线程分片 + 断点续传快路径。
>
> **v0.2.3**：修 `install-craft.sh` 里**重复请求 SHA256 文件两次**的问题（第一行取值没赋给变量、纯浪费一次网络，DNS 慢时等于多等一倍），现在只请求一次。同时实测确认内置加速核心的 DNS 优化已生效：小包 0.2~0.7s、craft 62MB **9.4s**、Ghidra 543MB **约 75s**（峰值 10.1MB/s，SHA256 与官方一致）。
>
> **v0.2.2**：内置加速核心同步修复 **DNS 慢导致选路失败** 的问题——本机系统 resolver每次解析要 5.1 秒（`8.8.8.8` 不可达却排第一），导致镜像竞速全部超时、回退直连，装环境时下载很慢。现改为直连快速 DNS（223.5.5.5 等）+ 10 分钟缓存 + IP 直连，并把竞速 deadline 放宽到 12s。
>
> **v0.2.1**：剔除实测不合格的镜像——`ghfast.top` 对 Ghidra 543MB **直接返回 403**（旧版放在镜像列表第一位，每次装 Ghidra 都先撞 403 白等），`ghproxy.net` 已是死链；三套镜像列表（GHIDRA/JADX/APKTOOL）+ 反编译器下载的硬编码镜像全部重建，首选实测最快的 `gh.acmsz.top`。同时给加速核心加 **Range 支持安全阀**：服务器对带 Range 的请求回 200（忽略 Range 发整个文件）时，中段请求一律拒绝换路线（否则会把整个文件当成某一片写进去、污染数据），首片请求放行（数据本身正确）。
>
> **v0.2.0**：**内置独立加速下载核心**，安装不再依赖加速器插件——新增 `installer/accel-download.mjs`（提取自加速器 v2.10.7 的下载核心，保留并发竞速选路 / 多线程分片 / 断点续传 / 停滞看门狗，砍掉 git clone、全局配置等无关功能）。镜像选择是**动态测速**：每次安装并发探测全部镜像、先返回有效首字节者胜，大文件再采真实带宽复核。三层兜底保证永不比原来差：Node 加速模块 → curl 断点续传 → wget。`SUPER_RE_NO_ACCEL=1` 可强制跳过加速。顺带修 `install-craft.sh` 的两处问题：加 `-C -` 断点续传、失败时清理半截文件（原来残留会被下一个镜像「续传」拼出损坏文件）。实测 62MB 包与 42MB jadx 的 sha256 均与官方一致。
>
> **v0.1.5**：胶囊容错——工具工作胶囊的标题按工具来源动态显示 `REA` / `Craft`（不再硬编码 `REA ·`）。活动收集器同时识别 rea_* 与 cad_*/mix_*/craft 类工具并标记引擎，`craft` 工具会显示为「Craft · 操作名…」，避免将来接入 craft 工具时仍被误标成 REA。
>
> **v0.1.4**：「复刻 / 模仿」类诉求也自动触发逆向——系统提示词强化为：遇到「复刻某 App/APK 的功能、或照着做一个同类软件」时，先逆向挖出对应功能的真实实现（`rea_inspect_apk_method` / `rea_function` / apktool），再基于逆向到的逻辑写实现，不凭空猜；并对「复制整个软件」明确提醒不承诺一键全自动复制，而是逆向提取核心逻辑交给用户决定。
>
> **v0.1.3**：环境管理弹窗手机 UI 优化——「当前已装环境」从单行 nowrap（手机窄屏会截断）改为自适应换行，REA / Craft 分两行完整显示；「记住我的选择，以后不再询问」勾选移到 Craft Anything 板块下方。
>
> **v0.1.2**：修复与 rea-tools 同装时的启动崩溃——同名 `rea_*` 工具注册冲突不再抛异常中断插件，冲突工具跳过，`super_setup` / 通用设置入口 / 环境管理弹窗 / HTTP 端点照常可用；package.json `files` 补上 `install-craft.sh`。
>
> > **v0.1.1**：通用设置新增「超级逆向」入口（可随时查看 REA / Craft 状态或重新安装/更换）；环境管理弹窗显示当前已装状态（REA 档位 + Craft 版本）与「重新安装/更换」按钮；安装弹窗勾选 Craft Anything 时自动联动勾选 Ghidra，父/子选项功能保留。
>
> **v0.1.0**：独立插件接管 REA 安装入口（rea-tools 退居，二者勿同装）；REA 复用 rea-tools 安装机制（install-rea-ghidra.sh 原样继承）；新增 `install-craft.sh`（官方 GitHub Release，aarch64/x86_64 自适应，SHA256 校验，装到 /opt/craft-anything + /usr/local/bin 软链，幂等）；弹窗 = REA 板块 + Craft 板块；HTTP 端点 `/super-re/state` + `/super-re/action`（支持 `withCraft` 串行）；新增 `super_setup` 工具（`--tier` basic/full + `--craft`，与弹窗同一条串行编排链路）。Craft 官方源：`storytold/craft-anything` v0.4.0。

</details>

<details>
<summary><b>▶ rea-tools · REA 逆向工具链（一键安装 + 原生/APK 逆向）</b>　<code>v0.2.11</code></summary>

> 一键安装 **REA + Ghidra + JADX + apktool**（arm64 反编译器免编译、断点续传、zip 缓存、幂等），并提供 8 个逆向工具：`rea_install`（安装）、`rea_doctor`（就绪检查）、`rea_analyze`（二进制概览）、`rea_function`（函数伪代码，Ghidra）、`rea_inspect_apk` / `rea_inspect_apk_class` / `rea_inspect_apk_method`（APK 静态逆向，不运行目标代码）、`rea_apktool_run`（apktool 解包/回编/看明文资源）。已在 arm64 实测：NewPipe APK 7096 类，Manifest/类成员/方法反编译全部正常。
>
> **v0.2.11**：**内置 apktool，与 REA 配合使用**——安装时同步拉取 `apktool_2.9.3.jar`（约 23MB，来自本仓库 `rea-tools` Release asset，镜像优先 + SHA256 校验，放 `/opt/rea-install-kit/apktool_2.9.3.jar`），装完即就绪；新增 `rea_apktool_run` 工具（`rea_apktool_run{"args":"d 目标.apk -o out"}`），并通过环境变量 `REA_APKTOOL_JAR` 暴露 jar 路径。分工：**代码逻辑反编译**用 `rea_inspect_apk_method`（JADX，可读性更好），**解包/改资源/回编/看明文 XML**用 apktool——两者配合使用，免去新用户另行下载 apktool。
>
> **v0.2.10**：**深度复查修复——消除选项状态泄漏 + 补全进度阶段覆盖**：① `rea_install` 的 `--compile` / `--install-dir` 选项此前写进全局 `process.env` 且不清除（进程级单例），用户某次用 `--compile` 装过后，之后再跑裸 `rea_install()` 仍被残留值污染——静默改走源码编译/改安装目录；`--skip-rea` 写的 `REA_SKIP_REA` 还是死代码。现改为把这三个选项作为显式 `opts` 参数传给 `startInstall`，完全不碰全局环境变量，零残留。② x86_64 反编译器阶段漏标记（进度卡 99%）——补上对 `x86_64…自带反编译器` 的识别，既正确设阶段又直接标记完成。③ `rea-agents` 版本号硬编码误导（脚本装最新版却显示 6.5.0）——不再显示具体版本号。
>
> **v0.2.9**：修复**「设置页点『安装环境』弹窗被设置页盖住，必须关掉设置页才看得到」**：根因是安装弹窗挂在 `shell.overlay` 浮层，该容器 `z-index` 仅 20 且形成独立层叠上下文，弹窗内再高也被锁死在低层——被更高层的设置页抽屉压住。现改用 `React.createPortal` 直渲到 `document.body` 顶层、z-index 9999，彻底脱离容器层级（无 portal 自动回退不崩）。并修「稍后再说」等软按钮文案闪变、「系统返回键关不掉」（改点遮罩空白关 + 关闭同步收起 UI），进度胶囊大改（当前工具细进度条 + 总进度粗进度条 + 实时速度 + 顺滑动画），以及 Ghidra 嵌套解压 bug（无 unzip 走 jar 分支解在 INSTALL_DIR 内部产生嵌套、application.properties 探测不到误判「未装」——统一先解到临时根目录再展平，硬校验）。
>
> **v0.2.8**：修复**「装完重启该自动弹窗却没弹」+「设置页点安装环境/后台安装/稍后再说，一点反应都没有」**（三个 bug 叠加）：① **弹窗挂错插槽**——旧版注册在 `conversation.composer`，该插槽是 **chain** 类型，DSH 强制要求注册时提供 `select()`，缺了直接抛错；抛错只进 console，注册整体失效（这就是不弹窗的根因）。现改挂 `shell.overlay`（官方全屏浮层 list 插槽）。② **按钮走会话命令**——`ctx.remote.commands.execute()` 必须有可用会话，而设置页是 root 作用域拿不到 sessionId，失败又被 `try/catch` 吞掉、UI 零提示（这就是「点了没反应」的根因）。现改走宿主 HTTP 端点 `GET /rea-tools/state` + `POST /rea-tools/action`，与会话解耦，失败一定显示红字原因。③ **「记住我的选择」永远是假的**——命令 handler 收的是 invocation 对象（`rawInput` 字段），旧版当字符串正则匹配，恒为 false；已修。
>
> **v0.2.7**：新增**「逆向分析优选规则」系统提示**（同加速器注入机制）——AI 遇 APK/原生二进制时确定调 rea 工具（APK→`rea_inspect_apk` 系列，ELF/.so→`rea_analyze`/`rea_function`），环境未装提示先 `rea_install`。
>
> **v0.2.6**：**深度审查（UI+后端）修复 9 项**——① 安装弹窗复选框「假选择」（只勾部分项仍按 basic 装齐三项）→ 中间态禁用并说明；② 设置页「查看进度」是空函数 → 全局请求跨插槽消费；③「记住我的选择」参数没透传 → `--no-remember`；④ ghidra-only 进度面板阶段为空 → 补齐；⑤ 安装完成无提示 → 显示 15 秒结果胶囊；⑥ 取消确认框点了不关 → 立即关闭；⑦ ghidra-only 进度分母漏 JDK → 修正；⑧ 版本/体积硬编码散落 4 处 → 集中 `VERSIONS`；⑨ 删除死代码 `INSTALL_SCRIPT`。
>
> **v0.2.5**：一轮健壮性修复——① **修复进度卡住**：旧版靠解析 curl 进度行但脚本 `2>/dev/null` 把输出全丢了，改为**每 1.5s 轮询文件大小**算进度 + 保留 curl 错误输出；② **`rea_install` 改后台非阻塞**（旧版同步阻塞 1200s，543MB 正卡超时临界点）；③ **取消杀整棵进程树**（detached + `kill(-pid)`，旧版留孤儿进程）；④ **修复失败后无限续传**（加 `failCount` 上限 3）；⑤ 新增**磁盘空间预检**（/var/cache ≥900MB、/opt ≥500MB）；⑥ `rea_doctor` 不再吞信号崩溃；⑦ 自检文件移到插件目录。
>
> **v0.2.4**：胶囊改为**两行**布局——第一行「REA · 操作名…」；第二行显示正在分析的目标文件名（从 `apk`/`path` 参数提取，灰色小字）；无文件参数的工具只显示一行。
>
> **v0.2.3**：rea 工具执行中的胶囊**显示具体操作名**，如「**REA · 分析 APK…**」「**REA · 反编译函数…**」「**REA · 分析二进制…**」；并发执行时显示最近一次操作。
>
> **v0.2.2**：任一个 `rea_*` 工具被实际调用时（如 `rea_inspect_apk`、`rea_analyze`），输入框上方显示「**REA 逆向中…**」胶囊（带呼吸光点），工具返回后自动消失——与「加速器」插件的下载状态小框同一套交互（事件驱动投影）。
>
> **v0.2.1**：设置页「REA 逆向环境」未安装时点击弹出**初级/升级选择弹窗**（「稍后再说」后也可返回设置页重选装）；已就绪文案统一为「**当前版本**」。
>
> **v0.2.0**：新增**环境准备弹窗 + 后台安装 + 进度展示**。首次打开新环境自动弹出「REA 逆向环境需要准备」，选 **初级版本**（JDK + rea-agents + JADX，APK 逆向，约 239 MB，含可逐项勾选）或 **升级版本**（+ Ghidra 12.1.4 原生二进制逆向，约 784 MB）；可在后台下载（不阻塞对话），输入框上方显示进度胶囊，点击看详情（百分比 / 阶段 / 当前源 / 日志），完成发提示。取消安装时弹窗让你选「保留已下载（续传）」或「删除」。设备提升为全部走镜像加速（ghfast.top 等）且超慢源自动中断。
>
> **状态机**：仅首次自动弹窗 → 后台装完不再弹；「稍后再说」仅在 **设置 → 通用 → REA 逆向环境** 里可装；中断/失败下次**静默续传**。初级装完可在设置页一键升级到升级版本。

**一条命令安装：**

```bash
dsh plugin --profile web add https://github.com/Jack-kd/dsh-plugins/releases/download/rea-tools-v0.2.11/rea-tools-plugin.tgz
```

**或者**：「插件管理 → 添加插件」粘贴下面地址，点安装：

```
https://github.com/Jack-kd/dsh-plugins/releases/download/rea-tools-v0.2.11/rea-tools-plugin.tgz
```

> 首次打开自动弹窗选择版本后台安装；或在设置 → 通用 → REA 逆向环境 里安装；也可调 `rea_install` 工具。升级需先卸载再装新版本。
</details>

<details>
<summary><b>▶ our-free-model · 免费模型（免登录免 Key，多模型开箱即用）</b>　<code>v2.7.2</code></summary>

> 装上即用，无需登录、注册或填 API Key：DeepSeek V4.1 Flash、Kimi K3 等前沿模型直接出现在输入框的 **Our Free Model** 分组，免费不限量（上游为 OpenCode Zen / Kilo 公共网关）。另含 Kilo 免费池、EAC 协付渠道（桌面端）、13 个账号渠道（CodeArts/CodeBuddy/Qoder/TRAE/Gemini 等）、76 家聚合提供商（自带 Key 接入）、Token 压缩、命名降级链（combo）、本地 OpenAI/Anthropic 兼容网关与局域网转发、数据看板与运行日志，九页毛玻璃设置界面（**设置 → Our Free Model**）。第三方插件，作者 Ebony-Vinyl，MIT。
>
> **v2.7.2**：账号面板「余额/签到状态查询」由串行改为有界并发（每批最多同时查 6 个账号，单账号查询带 20s 超时）——展开账号加载余额不再逐个排队、个别账号网络慢/挂住不再拖挂整批，多账号查询耗时明显下降、查询失败（部分失败）显著减少。**注意：本次改动直接作用于渠道打包产物 `vendor/channel-pack/pack.js`**；若日后重新执行 `npm run channel-pack` 重打包会覆盖，需重新套用。
>
> **v2.7.1**：修复「复制凭证」与「手动添加凭证」的信号返回解包错误——此前因 RPC 返回值已剥掉一层，复制会得到字面量 `undefined`、手动添加即使成功也会误报「无效」。现在复制能正确导出账号内部凭据 JSON、手动添加能正确识别成功/失败。
>
> **v2.7.0**：「手动添加凭证」与「复制凭证」由 CodeBuddy/WorkBuddy 扩展到**全部 13 个账号渠道**（CodeArts/CodeBuddy/Qoder/QoderCN/TRAE/Cline/Loomy/Raccoon/MiniMax/ZCode/Gemini 等）。手动添加改为通用校验：合法 JSON + 该渠道的身份 token 字段（codearts 用 `access_key_id`，其余用 `access_token` 等）非空即原样入池，不再强制 JWT 格式；复制凭证原样导出各渠道内部凭据，跨宿主迁移更完整。
>
> **v2.6.0**：账号渠道（CodeBuddy/WorkBuddy 卡）新增「手动添加凭证」——对话框粘贴 JSON 即可把账号迁到当前宿主（合法即入池并提示「添加成功」，不合法提示「无效」且对话框保留）；账号行新增「复制凭证」按钮，原样拷出该账号的内部凭据 JSON，便于迁到别的宿主。
>
> **v2.5.1**：修复升级失败——升级清单与公告订阅新增国内可达的 `raw.githubusercontent.com` 代理镜像（镜像同样先解析为完整 commit SHA 再取件，签名与逐文件 SHA-256 校验照常）；修复 EAC 卡片小字显示 `org/` 前缀，服务端 EAC 渠道对外模型名改回 `opencode/...` 前缀，置顶 / NEW / 爆 / 高速 标签与 1M 上下文、思考档位全部生效。

**一条命令安装：**

```bash
dsh plugin --profile web add https://github.com/Jack-kd/dsh-plugins/releases/download/our-free-model-v2.7.2/our-free-model-plugin.tgz
```

**或者**：「插件管理 → 添加插件」粘贴下面地址，点安装：

```
https://github.com/Jack-kd/dsh-plugins/releases/download/our-free-model-v2.7.2/our-free-model-plugin.tgz
```

> 装完重启一次 App。模型可用性按你自己这台机器的网络出口实测，切换网络后可在设置页「重新探测可用性」。升级需先卸载再装新版本。
</details>

<details>
<summary><b>▶ dsh-plugin-wallpaper-engine · 壁纸引擎（把本地 Wallpaper Engine 壁纸放到对话背后）</b>　<code>v1.3.3</code></summary>

> 把本机 **Wallpaper Engine** 的场景、网页与视频壁纸渲染到 DSH 对话界面后方：Scene / Web 实时渲染（内置 WebWallGL 引擎）、Video 直接播放；配 iOS 风格液态玻璃、可调模糊 / 遮罩 / 描边 / 透明度、自定义字体与光标，贝壳整个设置窗口。不向 agent 注册任何工具、不注入提示文本，**不增加模型 token 开销**。需要宿主 DeepSeek Harness kernel ≥ 0.1.5（官方桌面版 / DSH Desktop ≥ 2.0.7）。
>
> **v1.3.3**：收录上游 dsh-wallpaper-engine 当前版本（原作者 elysia395，第三方收录）。

**一条命令安装：**

```bash
dsh plugin --profile web add https://github.com/Jack-kd/dsh-plugins/releases/download/dsh-plugin-wallpaper-engine-v1.3.3/dsh-plugin-wallpaper-engine-plugin.tgz
```

**或者**：「插件管理 → 添加插件」粘贴下面地址，点安装：

```
https://github.com/Jack-kd/dsh-plugins/releases/download/dsh-plugin-wallpaper-engine-v1.3.3/dsh-plugin-wallpaper-engine-plugin.tgz
```

> 装完需重启 Web，到 **设置 → Wallpaper Engine → 壁纸库** 选一张壁纸。前置是本地装有 Wallpaper Engine（Steam app 431960）。升级需先卸载再装新版本。
</details>

<details>
<summary><b>▶ dsh-vision-router · 视觉路由（给 Agent 看图）</b>　<code>v3.0.4</code></summary>

> 给 DeepSeek Harness 的**纯文本 Agent 一双眼睛**：内置免费视觉链 + 14 个深度视觉工具（`vision_describe` / `vision_detect` / `vision_ocr` / `vision_crop` / `vision_ground` / `vision_pixel_diff` / `vision_trace` / `vision_html_screenshot` / `vision_long_screenshot_ocr` 等），开箱免费、免 Key、无需 Python。想看图时开启输入框旁「👁 识图」，图片按普通工具调用轮处理。第三方插件，作者 ysr666，MIT。
>
> **v3.0.4**：通过 DSH `0.2.1-alpha.5` 的 Host/Chromium 精确校验；CI 供应链 Action 刷新。支持远程视觉 Provider（含默认免费 OVHcloud 兜底），可配严格纯本地模式。

**一条命令安装：**

```bash
dsh plugin --profile web add https://github.com/Jack-kd/dsh-plugins/releases/download/dsh-vision-router-v3.0.4/dsh-vision-router-plugin.tgz
```

**或者**：「插件管理 → 添加插件」粘贴下面地址，点安装：

```
https://github.com/Jack-kd/dsh-plugins/releases/download/dsh-vision-router-v3.0.4/dsh-vision-router-plugin.tgz
```

> ⚠️ 默认数据会出网（云端识图会发给供应商，新装默认开启 OVHcloud 免费兜底）；涉密/受限材料请先切到「严格纯本地」。装完重启一次 App。升级需先卸载再装新版本。
>
> 🟢 **开箱即用**：像素级视觉工具所需的 **sharp 已打包为固定依赖**，装完自动安装、无需额外配置；本地 OCR（`tesseract`）装上即走离线识别（README 收录版本为"完全体"打包）。
> ⬜ 仅 1 项可选前置：**`vision_html_screenshot`（HTML→截图）需要系统有 Chrome/Chromium**。它不受插件 `dsh install` 控制（系统级浏览器，Ubuntu 24 的 chromium 是 snap 壳），需手动装浏览器或在选单里指向已有浏览器；无浏览器时该单一工具不可用，其余视觉能力不受影响。
</details>

<details>
<summary><b>▶ dsh-jack-market · 插件市场（本仓库一键装）</b>　<code>v0.7.9</code></summary>

> 直接在 DSH 里浏览并一键安装本仓库的所有插件（类似内置的「插件市场」）。自动识别已安装状态与可更新版本，点「安装/更新」即后台下载安装并显示实时进度；每个插件卡片带简介、版本与更新时间，失败会显示具体原因。
>
> **v0.7.9**：修「重启后第一次打开市场仍要等十几秒」——**磁盘缓存加载竞态**。旧代码 `ensureDiskCache()` 只**触发**异步加载却不 await，而加载内部要先 `await import('node:fs/promises')` 再读文件；若用户在读完前打开市场，缓存查不到 → 走网络 → 冷启动要等 3 个 API 请求。现在把加载存成 promise，所有走缓存的请求先 await 它就绪（实测「启动即请求」从 1732ms 降到 **14ms**）。另把 releases 翻页从**串行**改为**并发预取**（第 2 页需等第 1 页返回才知道要不要翻，白费一个 RTT；实测省 739ms），结果与原语义完全等价（30+1=31 条）。
>
> **v0.7.8**：**获取插件列表加速 5.5 倍**（6.3s → 1.15s）+ **真实安装进度**。① 列表慢的真凶还是 DNS：单个 API 请求系统解析要等 5.1s，实测 `contents/plugins` 无优化 5490ms、预解析 IP 后 **438ms**（12.5 倍）。现在 API 请求也走快速 DNS + 10 分钟缓存，三个请求并行从 6317ms → **1154ms**（注意：API 走镜像无效，镜像 TTFB 反而更慢且会返假数据）。② 安装进度从「按阶段硬编码 10/40/75/88/100 跳三段」改为**真实百分比**：下载阶段按实际字节算 0→70%（并显示 `28.6/57.2 MB · 47.5 MB/s` 实时速度，EMA 平滑），校验 70→78%，安装按 pnpm 输出行数缓动推进 78→97%，完成 100%。进度条改为圆角渐变填充 + 380ms 缓动动画，进行中带流光效果，百分比用等宽数字防跳动。
>
> **v0.7.7**：**安装插件时的下载提速 4 倍**（5.9s → 1.4s）。市场新增内置下载核心（`lib/accel-core.mjs`，提取自加速器 v2.10.9，**不依赖加速器插件**），带来：DNS 直连快速服务器（本机系统解析每次等 5.1s）、并发竞速全部镜像、2MB×8 线程分片。**原下载逻辑完整保留为兜底**——新核心任何失败都自动回落，保证永不比原来差；`DSH_MARKET_NO_ACCEL=1` 可强制走旧逻辑。sha256 强校验仍由市场自己做（且校验不符时不再回落重试，避免重复下载错内容）。
>
> **v0.7.6**：**插件列表加载加速——API 缓存持久化到磁盘**。此前缓存是内存 Map，DSH 一重启就清空，导致每次重启后首次打开市场都要冷启动：实测 3 个 GitHub API 请求（plugins 目录 5.65s / README 5.91s / releases 6.66s，已并行）约 6.5s，加解析渲染约 8~12s。现在缓存写到 `<profile>/.dsh-market/api-cache.json`（原子写、5 秒合并落盘、24 小时过期），启动时读回内存——重启后首次打开立即命中，网络慢只在后台静默刷新时发生。
>
> **v0.7.5**：修复**插件列表加载失败 / HTTP 502**（v0.7.4 引入的回归）。根因：Node 的 `fetch`（undici）在本网络下拉 148KB 的 `releases` JSON 会 **`TypeError: fetch failed`**（10.5 秒后崩），而同一请求用 curl / 原生 `https` 都成功 —— 这是 undici 连接复用在弱网/代理环境下的兼容问题。改用原生 `https` + **`connection: close`**（实测同一请求：复用连接 6622ms → 关闭连接 **255ms**）。同时 `per_page` 100 → **30**（本仓库 32 条 release 但只有 9~10 个插件，30 条已覆盖全部最新版，省一半流量）。
>
> **v0.7.4**：**插件列表加载提速**。实测列表页要拉三个 `api.github.com` 接口（目录 / README / releases），**每个 TTFB 就 5.8–6.9 秒**，其中 releases 还要再传 155KB，三者并行冷启动实测 **10.3 秒**；而缓存命中只要 **0.005 秒**。旧缓存 TTL 仅 60 秒，用户每分钟重开就要再等 10 秒。改为：① **新鲜期 15 分钟**（期内零网络）；② **陈旧期（15 分钟–24 小时）先返回旧数据、后台静默刷新**，用户永不为刷新等待；③ **启动 3 秒后预热**（且预热前先查缓存，新生效期不重复拉，省 GitHub 匿名额度）。另实测确认 **API 走镜像不划算**（gh.acmsz.top 只快约 0.5s，且对 API 路径返回 `HTTP 200 + body "ok"` 的假响应），故默认关闭镜像、保留回退逻辑，并给 JSON 解析加内容校验，避免把垃圾写进缓存。
>
> **v0.7.3**：**下载提速约 16 倍 + 内容校验**。实测本机这些镜像的 TTFB（等首字节）是 5.4–7.1 秒，而 40KB 的包**实际传输只要 0.02 秒**——「7 KB/s」是假象，真瓶颈是**延迟**不是带宽。据此重写下载：① **并行竞速**——前 3 个节点同时下真文件，谁先完整拿到就用谁、其余立即 abort（实测 5.99/5.75/5.52 秒，旧版串行重试实测约 98 秒，因为 9 个节点里有 4 个已失效，每个白等超时）；② **修掉一个致命超时 bug**——`req.setTimeout(20000)` 在本环境不生效，请求仍在约 5 秒处被判超时，而节点 TTFB 就要 5.9 秒，等于**把所有好节点全判死**（这正是「第一轮全灭、第二轮才成」的元凶），改用 `AbortSignal.timeout`；③ **节点表实测筛选**（从 82 个候选中取 TTFB 最优的 12 个，删掉 404/超时的失效节点）；④ **sha256 强校验**——用 GitHub Release API 的 `digest` 校验镜像内容，不符就换节点（旧版只查「文件非空」，第三方镜像可替换内容）；digest 与下载**并行发起**，首次耗时从约 11.5s 压到约 8.3s，命中缓存后约 0.2s。
>
> **v0.7.2**：修复**「装 A 插件却报 B 包缺 integrity 而安装失败」**——`ERR_PNPM_MISSING_TARBALL_INTEGRITY`。根因：`package.json` 里若有用 **http(s) URL** 作为依赖 specifier（典型是某个插件曾用 URL 直装过），一旦该 Release 资产被重传或网络超时拿不到内容，pnpm 会把那条 lockfile 记录退化成**没有 integrity** 的形态；此后**任何一次安装**（哪怕装的是完全不相干的插件）都会在开跑前被 pnpm 拒绝，且报错指向那个 URL 包 —— 用户装 A、报错提 B，指错对象。现改为在安装前自动把仍指向本仓库 Release 的 URL 依赖改写成本地 `file:` 稳定路径（本市场本来就先把 tgz 下到本机再 `pnpm add file:`），并兜底为 lockfile 里缺 integrity 的 tarball 条目补算哈希。
>
> **v0.7.1**：修两个问题——① **装完还要去「插件」页面手动启用**（根因：市场走 `pnpm add`，pnpm 只写 `dependencies`（装到磁盘），**从不写 `dsh.profile.bundles`**（进运行时）；官方安装器装完会补 `selectBundle(name,true)`，本市场缺这一步）→ 现在**安装成功自动写入 bundles 启用**，已装未启用的历史插件卡片按钮直接变「启用」一键搞定，卡片也会提示「未启用」不再假装已装好；② **深色模式下「安装」文字看不清**（按钮底色用 `brand-primary` 而文字写死 `#fff`，该 token 深色下是近白色，白字压白底对比度仅 **1.05:1**）→ 改用官方主按钮标准组合 `button-primary-fill` + `label-primary-foreground`，深浅对比度 18.9:1 / 18.08:1，顺带修掉进度条与状态文字同类问题，两套主题均达 WCAG AA。
>
> **v0.7.0**：简介来源改为**根 README 插件段落**——卡片显示「一句话简介 + 完整介绍」（如「视觉路由（给 Agent 看图）」），不再显示版本更新说明；README 缺简介的插件段已补齐，全仓库 9 个插件简介齐全。
>
> **v0.6.6**：修复**插件越多、老插件越先「失踪」**的隐患——市场原先只拉 `releases?per_page=100` 一页，本仓库是 monorepo、每插件每次发版都建 Release，**总数破 100 后最早那批插件会被挤出列表**（目录还在、市场却显示「未发布包」、点不了安装）。改为**分页拉取**（每页 100 条、最多 5 页 = 500 条，首页不满即停），当前 58 条第一页取完，行为与之前一致但不再有上限悬崖。
> **v0.6.5**：修复「进度卡在启动中」的**最终根因**——客户端 `api()` 用 `new URL(...).pathname` 解析请求路径，**剥掉了 query 参数**：`/task?key=xxx` 变成 `/task`（key 丢失）→ host 返回 idle → 轮询永远拿不到 done。改为绝对路径直返（同 gh-accel）。
>
> **排查全景**（2026-10-18 四轮日志）：① 下载超时（直连不通）→ v0.6.1 移植加速器选路；② `[object Object]` 阶段 bug → v0.6.2 解构修复；③ 镜像被过滤只剩直连 → v0.6.3 候选不过滤；④ 镜像 URL 拼接错 `ghfast.tophttps` → v0.6.4 保留尾斜杠；⑤ 客户端 api() 剥 query → **v0.6.5 修复**。下载层与请求层两层 bug 叠加，任何一层不通都表现为「卡住」。
>
> **v0.6.4**：修复镜像 URL 拼接——审计日志显示 9 镜像全 `ENOTFOUND ghfast.tophttps`（域名被拼错）；`rewriteViaMirror` 误删 base 尾斜杠，改为保留 → `https://ghfast.top/https://github.com/...`，实测下载 9206B sha 正确。
>
> **v0.6.3**：修复下载节点被错误过滤——probe 把 bps=0 镜像过滤后只剩直连兜底，直连 redirect 到 release-assets CDN 后 socket hang up 整体失败；改为下载候选 = 直连 + **全部 9 镜像**逐个尝试（probe 只排序不过滤），实测 5 镜像全部 0.6~1.4s 下载成功。
>
> **v0.6.2**：修复阶段判定 bug——`classifyStage` 返回对象被当 stage 存储导致 `[object Object]`，客户端收不到 done/idle 而轮询超时（实际已装）；`Progress: ... added 0` 误判完成。解构修复 + Progress 行归「安装中」，`Done in`/`Added N packages` 才算完成。
>
> **v0.6.1**：移植**加速器多节点选路**——审计日志实证安装卡住的根因是**直连 GitHub 下载超时**；现并行测速直连 + 9 个加速镜像（ghfast.top/gh-proxy.com 等）选最快节点下载，失败自动降级，实测 112ms 下载成功。
>
> **v0.6.0**：新增 **「📋 导出日志」按钮**——host 持续记录安装全过程（请求/下载/pnpm 输出/阶段/耗时，精确到毫秒），一键导出 `.log` 文件，用于诊断「安装卡住」等隐蔽问题。
>
> **v0.5.1**：最终修复——实测发现 `pnpm add <url>` 在网络慢/CI 下**不写 integrity** 必失败；改为**下载到稳定路径 `.dsh-market/pkgs/` → `pnpm add file:` 引用**（本地文件永远写 integrity、稳定成功），保留快照恢复与失败分类。
>
> **v0.5.0**：重写安装流程（学官方 dsh-plugin-manager）——改回**直接 `pnpm add <url>`**，安装前**快照 package.json + lockfile**，失败后**恢复快照 + frozen-lockfile 重装**洗掉坏条目，失败不污染后续安装；失败按官方分类显示原因（integrity/network/not-found 等）。
>
> **v0.4.4**：修复进度卡住——v0.4.3 的下载目标是随机临时目录且装后删除，pnpm 长期引用导致重复安装 `ENOENT`、进度条卡到超时；改为 **profile 下稳定路径**（`.dsh-market/pkgs/`）不删除，任务状态保留 30 秒，客户端以实际安装结果收尾。
>
> **v0.4.3**：根治安装失败——pnpm 对 URL 直加 tgz 在 lockfile 不写 integrity（`ERR_PNPM_MISSING_TARBALL_INTEGRITY` 的根因）；市场安装改为**先下载到本地再用 `file:` 引用安装**，lockfile 条目稳定，下载阶段实时显示 KB 数。
>
> **v0.4.2**：修复安装卡在「启动中」——`dsh plugin add` 内部是 pnpm，失败输出 `ERR_PNPM_*` 未被识别导致 UI 停在 10%；新增 pnpm 错误识别（`ERR_PNPM_`/`MISSING_TARBALL`/`lockfile`）、`Progress:` 下载中识别、3 分钟超时兜底，失败立即显示原因。
>
> **v0.4.1**：新增**安装实时进度反馈**——点击「安装 / 更新」后立即显示进度条（下载中 → 校验中 → 安装中 → ✓ 完成），host 端采集 `dsh plugin add` 子进程输出自动归类阶段；失败时立即显示具体原因，不再干等 120 秒超时。
>
> **v0.4.0**：修复带前缀 tag（如 `our-free-model-v2.5.1`）时版本号解析出错（界面曾显示 `vour-free-model-v2.5.1`、更新检测失效）；修复 `dsh-our-free-model` 等「包名与目录名不一致」的插件永远显示「未安装」；移除失效的 `dl-accel` 已并入提示；新增 GitHub API 60 秒缓存避免匿名限流刷新失败。
>
> **v0.3.2**：版本显示调整——卡片单独列出「当前版本」与「最新版本」，更清晰。
>
> **v0.3.1**：新增「更新」检测——已安装插件若仓库发了更高版本，按钮显示蓝色「更新」，点击即升级。
>
> 直接在 DSH 里浏览并一键安装本仓库的所有插件（类似内置的「插件市场」）。列出 `plugins/` 目录下当前发布的插件，自动识别已安装状态（按真实包名去 scope 与 `dsh-` 前缀），点「安装」即调 `dsh plugin add` 安装；已安装且仓库有新版时显示「更新」。
>
> 入口：**设置 → Jack 插件市场**。

**一条命令安装：**

```bash
dsh plugin --profile web add https://github.com/Jack-kd/dsh-plugins/releases/download/dsh-jack-market-v0.7.9/dsh-jack-market-plugin.tgz
```

**或者**：「插件管理 → 添加插件」粘贴下面地址，点安装：

```
https://github.com/Jack-kd/dsh-plugins/releases/download/dsh-jack-market-v0.7.9/dsh-jack-market-plugin.tgz
```

> 装完重启一次 App（让设置页入口出现）；之后打开 **设置 → Jack 插件市场** 即可浏览和安装本仓库的插件。
> **升级提示**：升级需先卸载再装新版本。
</details>

<details>
<summary><b>▶ hippocampus · 海马体（不靠自觉的记忆系统）</b>　<code>v0.2.13</code></summary>

> 给 DSH 的会话装一个**不用「记得去记」**的记忆：每一次对话自动落盘，说到旧事时相关段落**自己浮起来**，要细节就翻原话。按工作区独立成库互不干扰，新工作区自动纳入白名单、开一个记一个。纯本地运行，不联网、不上传，零模型调用。
>
> **v0.2.13**：适配 DSHA 分发包；自动配置（首次运行自动生成 config.json）；自动进白名单（新工作区会话自动写入 workspaces 并独立记录）。

**一条命令安装：**

```bash
dsh plugin --profile web add https://github.com/Jack-kd/dsh-plugins/releases/download/hippocampus-v0.2.13/hippocampus-plugin.tgz
```

**或者**：「插件管理 → 添加插件」粘贴下面地址，点安装：

```
https://github.com/Jack-kd/dsh-plugins/releases/download/hippocampus-v0.2.13/hippocampus-plugin.tgz
```

> 装完重启一次 App 生效；之后每次对话自动记录，`~/.dsh/hippocampus/diag.log` 里有 `apply 跑完 · v0.2.13` 即活着。
> **升级提示**：升级需先卸载再装新版本（记忆数据在 `~/.dsh/hippocampus/`，卸载重装不丢）。
</details>

<details>
<summary><b>▶ dsh-account-models · 模型中转，登录各平台账号免 Key 用模型</b>　<code>v0.8.2</code></summary>

> 登录各平台账号、拿到凭证，让该平台的模型直接出现在 dsh 的模型选择器里，不用填 API Key。内置 TRAE、Loomy、WorkBuddy、Qoder 中国版、LobsterAI（有道）、Raccoon、MiniMax、ZCode、Qoder 等渠道，支持扫码 / 回调 / 设备码多种登录方式，按渠道真实能力查余额与领积分；账号可与 sign-app 共用同一个 GitHub 仓库双向同步（插件里增删账号，手机软件刷新即见，反之亦然），每日签到走云端 Actions。
>
> **v0.2.0**：LobsterAI 完成云端改造——账号经 `scripts/lobsterai_accounts.json` 与 sign-app 双向同步，签到走云端 `lobsterai-checkin.yml`（实测两个账号均领取成功）。云端同步现覆盖 TRAE / Qoder 中国版 / Loomy / WorkBuddy / LobsterAI 五个渠道，含推送、拉取与删除同步；拉取时按 uid 清理云端已删的账号（uid 解析不出来的保留，避免误删）。
>
> **v0.3.0**：Qoder 中国版模型列表改为**动态拉取 + 跨天刷新**——找到 WASM 签名的私有目录端点 `/algo/api/v2/model/list?Encode=1`，实测 13 条与官方客户端逐条一致；新增 GLM-5.4（gmodel_latest）、Step-5-Preview（jmodel），校正漂移倍率；qmodel/q37fmodel/gm51model 虽已下架但实测仍可对话，予以保留。

> **v0.4.0**：新增 **豆包（Doubao）** 渠道——把网页版登录态当凭证，走私有 `/chat/completion` 协议（移植自 doubao2api，2026-11-28 真实 Cookie 实测对话/SSE 全通）。粘贴浏览器 Cookie 即可登录（支持剪贴板一键导入）；18 个模型从首页 HTML `menu_item_list` 动态解析、跨天刷新；积分余额走 `get_credit_num_optional_tasks`。豆包无 OAuth/设备码接口，无法自动抓取凭证，只能粘贴 Cookie。
**一条命令安装：**

> **v0.5.0**：豆包接入**云端自动签到**——补上 bdms SDK 的 `a_bogus` 签名（163KB 官方 SDK 在 Node `vm` 沙箱里跑，零依赖），
签到走 `/alice/ug/campaign/landing/checkin`，工作流 `doubao-checkin.yml` 每天 08:00 UTC 跑。设备指纹按 `sessionid` 确定性派生
（SHA-256 逐字节取模，19 位），插件与云端算法**逐位一致**，同账号不会因设备漂移被判重复签到。
实测结论：`710010702` 无法区分「签名错」与「活动未投放」（乱签名/空签名/正确签名同码；只有 cookie 失效才返回 `710012001`），
故归为「已签到」不告警。

> **v0.6.0**：新增 **中国移动云盘 AI（灵犀 / MClaw）** 渠道——把 App 内嵌 H5 的私有 `chat/v2/add` 协议完整移植，
2026-11-29 真实 Basic 凭据实测：userId 换取 / 13 模型动态拉取 / SSE 对话全通。凭证 = 一整串 `Basic base64(mobile:手机号:令牌)`
（TokenCatcher APK 登录抓取），粘贴即可。上游无 messages 数组（对话压成纯文本 dialogue、系统提示走独立 prompt），
模型是账号级配置（不在请求体里），插件加了账号级串行锁避免并发切模型互相干扰；正文全量/增量自适应归一化，避免重复。
身份用凭据里的手机号稳定去重，昵称脱敏显示；此渠道无余额/签到接口，只做对话。

> **v0.7.0**：豆包 / 中国移动云盘接入**云端账号同步**——与「定时云签」软件共用云端账号文件，双向推拉删。修复云端拉取通用门槛：豆包（Cookie 串）与云盘（Basic 串）此前无 `access_token` 字段，从云端拉取会被全部判为失败，现在按渠道取主凭证字段。mcloud 上游无签到接口，只同步账号、不摆签到按钮。

> **v0.8.2**：WorkBuddy 国际版云端凭证改存独立文件 `scripts/workbuddy-intl-accounts.json`（与国内版签到脚本物理隔离，避免国内 CN 端点刷新污染国际版 token），与 sign-app 独立渠道（buddyintl/8794）对齐。
>
> **v0.8.1**：**WorkBuddy 国际版**（`www.workbuddy.ai`）接入云端账号同步——与国内版共用 `scripts/workbuddy_accounts.json`，靠 `domain` 分流（国际 `workbuddy.ai` / 国内 `codebuddy.cn`），推/拉/删三处按 scope 隔离，两个渠道账号互不串台；国际版无签到接口，`noCheckin` 隐藏签到按钮且不触发 workflow，只做凭证双向同步（模型与登录早已支持，`am-workbuddy` 30 个模型）。
>
> **v0.8.0**：TRAE 接口全面对齐官方 APK（TraeWork2API 0.4.53）——① 对话 `function` 由 `solo_work_lite` 改为 `solo_work_remote`（旧值对新模型直接 4001 param is invalid）；② 模型清单端点改为 `POST /api/ide/v1/get_detail_param`（`batch_get_detail_param` 已不再使用），按 `config_source==1` + 排除自定义/隐藏/agent 类配置过滤；③ 积分、签到、领奖切到 ug() 的 VSCode 伪装头（`VSCode 1.107.1 (TRAE SOLO CN)` + `App-Version: 0.1.45` + `X-Lscbd-Aid: 787976`），请求体统一 `{}`；④ 设备指纹改为按 uid 确定性派生（15 位 device_id / UUID 版 market_user_id / 64 位 session），与官方客户端逐位一致；⑤ solo 直连失败（4001 / 5xx / 零输出断流）自动回退 remote/v1 三步会话（`chat_sessions` → `commit` → `events`，`agent_type=solo_agent`、`scope=marscode-cn`）。
>
> **v0.7.2**：进一步修复豆包 / 中国移动云盘工具调用的稳定性——① 豆包被误判为 agent 工作模式导致请求 >1 分钟无响应，工具调用时强制走普通对话模式；② 修正 prompt 把 harness 注入的 runtime context / 工具结果误当「当前问题」导致答非所问；③ 模型漏写 `description` 时自动补齐、强提示词改为列出每个工具的精确参数名（如 read 的 `file_path`），避免 harness 参数校验拒绝。
> **v0.7.1**：修复豆包 / 中国移动云盘两个私有协议渠道**不支持 harness 工具调用**的问题——此前 `options.tools` 被丢弃，模型不知道有 file/glob/bash 等工具可用，只用文字回答「没找到文件」。现用文本工具协议桥接：把工具清单注入系统提示词、解析模型输出的 `<<<TOOL_CALL>>>` 标记（支持代码块包裹、并行调用、纯 JSON 兜底），并把 tool 结果转成文本喂回模型保证多轮调用不断链；无工具的普通对话流式行为不变。
```bash
dsh plugin --profile web add https://github.com/Jack-kd/dsh-plugins/releases/download/dsh-account-models-v0.8.2/dsh-account-models-plugin.tgz
```

**或者**：「插件管理 → 添加插件」粘贴下面地址，点安装：

```
https://github.com/Jack-kd/dsh-plugins/releases/download/dsh-account-models-v0.8.2/dsh-account-models-plugin.tgz
```

> 与 Our Free Model 可同时开启（本插件 provider 带 `am-` 前缀，不会撞名）。
> **升级提示**：升级需先卸载再装新版本。
</details>

<details>
<summary><b>▶ dsh-purge · 提示词清洗与红队演练台（第三方收录）</b>　<code>v1.1.71</code></summary>

> 在本机官方 Harness 上做提示词清洗与安全评测：会话标题旁打开侧栏，分「清洗」和「演练台」两页。清洗页分组查看并应用补丁、编辑提示词与多套规则；演练台内置资产与技能库，附本机环境视图。随包带 23 个红队技能（侦察、扫描、隧道、凭据、横向等）。只作用于本机已装的 `@deepseek-ai` 包与本机 profile，不是公网扫描器。**注意：它会改写宿主的审批与拒绝门（`hooksDenyBypass`），把 hooks 的 `deny` 判定替换成空壳**；装前请自行判断是否接受。
>
> **v1.1.71**：以当前实机定制版重新发布，作为本插件在本仓库的基线版本。演练台靶标管理新增「＋新建 / 删除」按钮，删除只对指定靶标生效并带二次确认弹窗，防误触；创建/删除成功失败均有提示并自动关闭弹窗；修复初始打开演练台显示「暂无靶标」、创建后才全部出现的问题；写入类接口在手机 WebView 下「请求已执行但响应读取失败」改用结果回查校正，不再误报连接失败；环境配置入口改为显式「配置环境」按钮；补齐深色模式主按钮配色与移动端标签栏单行滚动。
>
> 原项目：[YuJunZhiXue/dsh-purge](https://github.com/YuJunZhiXue/dsh-purge)　MIT　Copyright (c) 2026 小杨、Jueze-2019。本仓库为再分发，版权归原作者；原仓库要求借用名称/思路/代码/提示词须署名并写明来源，此处已照办。

**一条命令安装：**

```bash
dsh plugin --profile web add https://github.com/Jack-kd/dsh-plugins/releases/download/dsh-purge-v1.1.71/dsh-purge-plugin.tgz
```

**或者**：「插件管理 → 添加插件」粘贴下面地址，点安装：

```
https://github.com/Jack-kd/dsh-plugins/releases/download/dsh-purge-v1.1.71/dsh-purge-plugin.tgz
```

> 装完重启一次 App 生效；写进 profile 后还要在侧栏「清洗 → 应用」才会改动宿主。
> **升级提示**：升级需先卸载再装新版本。
</details>



<!--

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
新插件占位模板（作者添加新插件时复制下面这段，把「新插件名/一句话说明/安装地址」改掉，
作为一条 <details> 折叠块插到上面的速查列表末尾，即最后一个 </details> 之后）：
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

<details>
<summary><b>▶ 新插件名 · 一句话说明</b></summary>

> 详细说明：它解决什么问题、在哪设置、有没有注意事项。

**一条命令安装：**

```bash
dsh plugin --profile web add <npm包名 或 https://.../xxx.tgz>
```

**或者**：「插件管理 → 添加插件」粘贴下面地址，点安装：

```
<npm包名 或 https://.../xxx.tgz>
```
</details>

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
-->

---

## 📁 仓库结构

```
dsh-plugins/
├── package.json          ← 仓库元信息（不是插件）
├── pnpm-workspace.yaml   ← 声明 plugins/* 为工作区
├── README.md             ← 本文件：插件速查 + 作者指南
└── plugins/
    ├── enter-newline/       ← 回车换行插件
    ├── gh-accel/            ← 下载加速（GitHub + 通用，合并版）
    ├── rea-tools/           ← REA 逆向工具链（安装 + 原生/APK 逆向）
    ├── our-free-model/      ← 免费模型（免登录免 Key，第三方收录）
    ├── dsh-plugin-wallpaper-engine/ ← 壁纸引擎（本地 Wallpaper Engine 壁纸，第三方收录）
    ├── dsh-vision-router/   ← 视觉路由（给 Agent 看图，免 Key，第三方收录）
    ├── hippocampus/         ← 海马体（不靠自觉的记忆系统，自动记/自动进白名单）
    ├── dsh-jack-market/     ← 插件市场（本仓库一键安装）
    ├── dsh-account-models/  ← 模型中转（登录平台账号免 Key 用模型，账号云端同步 + 云端签到）
    └── dsh-purge/           ← 提示词清洗与红队演练台（第三方收录）
```

## ✏️ 添加新插件（作者）

> 📘 规范速查：
> - [docs/插件同步规范.md](docs/插件同步规范.md) —— 更新/上传插件到本仓库：README、Releases 全流程 + 「把插件同步到我的仓库，同步规范看…」提示词
> - [docs/插件UI开发提示词.md](docs/插件UI开发提示词.md) —— 带客户端 UI（输入框上方提示框）的插件：五条铁律（尤其 `exports` 的 `"./client"` 键）+ 骨架 + 提示词

1. 在 `plugins/` 下新建目录（可复制 `enter-newline` 再改）：
   ```
   plugins/<插件名>/
   ├── package.json        # 含 dsh.bundle.patch 和（如有界面）dsh.client 声明
   ├── cordis.patch.yml    # Loader 补丁，插入插件行
   ├── index.js            # Host 半部
   ├── client.js           # （可选）客户端半部
   └── locale/ icon.svg    # （可选）显示文案与图标
   ```
2. `package.json` 的 `name` 用唯一包名（如 `@local/<插件名>`，发布 npm 时再改真实包名并去掉 `private`）。
3. 把插件目录打成内容在根的 tgz，传到本仓库的 **Releases**，然后把「安装速查」区加上这个插件的复制块（模板见上方注释）。
4. 提交推送：`git add -A && git commit -m "add: <插件名>" && git push`

## ℹ️ 说明

- 适配 DSH 0.2.0-rc.2（2026-10 构建）；其他版本安装后请先验证功能。
- 插件以本机权限运行，只安装可信来源的插件。
- 当前版本安装后不自动更新；升级需先卸载再装新版本。
