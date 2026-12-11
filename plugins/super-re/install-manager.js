// install-manager.js —— REA 环境的「状态 + 后台安装」宿主侧逻辑。
//
// 职责：
//   * 探测当前安装状态（未装 / 初级版本 / 升级版本 / 部分完成）
//   * 后台启动 install-rea-ghidra.sh（非阻塞），解析日志得到进度
//   * 把状态与进度落盘（供下次启动续传判断）+ 写内存快照（供投影/客户端读取）
//   * 支持取消（kill 进程；保留或清理已下载缓存由调用方决定）
//
// 设计要点：
//   * 安装**不占用工具调用**，因此不受工具超时（1200s）限制 —— 543MB 镜像下载约 20 分钟，
//     正好卡在旧的阻塞式超时临界点，改后台后该问题自然消失。
//   * 状态判断用「三重依据」（状态文件 + 下载缓存残留 + 组件就绪探测），不依赖单一标记。

import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { spawn, execFileSync } from 'node:child_process'

// ---------- 版本常量（v0.2.6：集中一处，升级 Ghidra/JADX 只改这里）----------
// 旧版把 12.1.4 / 0.7.1 / 20260921 散落在 PATHS、index.js 的 ENV_DEFAULTS、client.js
// 的 ITEMS 里，升级时要改 4+ 个文件，极易漏改导致探测/安装路径对不上。
export const VERSIONS = {
  ghidra: '12.1.4',
  ghidraBuild: '20260921',   // Ghidra release zip 的构建日期后缀
  jadx: '0.7.1',
  apktool: '2.9.3',
  rea: '6.5.0',
}

// ---------- 路径常量（与 install-rea-ghidra.sh 保持一致，由 VERSIONS 生成）----------
const GHIDRA_DIR = `/opt/ghidra_${VERSIONS.ghidra}_PUBLIC`
export const PATHS = {
  ghidraDir: GHIDRA_DIR,
  ghidraMarker: `${GHIDRA_DIR}/Ghidra/application.properties`,
  javaHome: '/usr/lib/jvm/java-21-openjdk-arm64',
  jadxJar: `/opt/rea-install-kit/jadx-headless-mcp-${VERSIONS.jadx}-all.jar`,
  apktoolJar: `/opt/rea-install-kit/apktool_${VERSIONS.apktool}.jar`,
  zipCache: `/var/cache/rea-install/ghidra_${VERSIONS.ghidra}_PUBLIC_${VERSIONS.ghidraBuild}.zip`,
  decompiler: `${GHIDRA_DIR}/Ghidra/Features/Decompiler/os/linux_arm_64/decompile`,
}

// ---------- 体积常量（用于弹窗展示与进度换算，单位 MB）----------
export const SIZES = {
  jdk: 148,
  rea: 50,
  jadx: 41,
  apktool: 23,
  ghidra: 543,
  decompiler: 2,
}

/**
 * 每个阶段对应的「下载输出文件」——用于按文件大小轮询算进度。
 * v0.2.5 修复：旧实现靠正则解析 curl 的 `\r` 进度行，而脚本把 curl 的
 * stderr 丢掉了（`2>/dev/null`），进度行根本到不了这里 → stageMB 恒为 0 →
 * 百分比卡在阶段起点不动，用户看到「进度不动」。
 * 现在改成每 1.5 秒 stat 一次输出文件大小 ÷ 阶段总大小，最可靠。
 */
const STAGE_FILES = {
  ghidra: PATHS.zipCache,
  jadx: PATHS.jadxJar,
  apktool: PATHS.apktoolJar,
}

/** 状态文件：记录用户选择、目标环境、安装阶段。放在插件目录下，随插件走。 */
export function statePath(pluginDir) {
  return path.join(pluginDir, '.rea-install-state.json')
}

function exists(p) {
  try { fs.accessSync(p); return true } catch { return false }
}

/** 探测各组件是否就绪（只看关键文件，毫秒级） */
export function probeComponents() {
  return {
    jdk: exists(PATHS.javaHome),
    rea: exists('/usr/local/bin/rea'),
    jadx: exists(PATHS.jadxJar),
    apktool: exists(PATHS.apktoolJar),
    ghidra: exists(PATHS.ghidraMarker),
  }
}

/**
 * 汇总当前环境状态。
 * tier: 'none' | 'basic' | 'full' | 'partial'
 *   basic = 初级版本（JDK+rea+JADX 齐、无 Ghidra）
 *   full  = 升级版本（再加 Ghidra+反编译器）
 *   partial = 装了一半
 */
export function detectState(pluginDir) {
  const c = probeComponents()
  const baseReady = c.jdk && c.rea && c.jadx && c.apktool
  const ghidraReady = c.ghidra && exists(PATHS.decompiler)

  let tier = 'none'
  if (baseReady && ghidraReady) tier = 'full'
  else if (baseReady) tier = 'basic'
  else if (c.jdk || c.rea || c.jadx || c.apktool || c.ghidra) tier = 'partial'

  let saved = {}
  try { saved = JSON.parse(fs.readFileSync(statePath(pluginDir), 'utf8')) } catch { /* 无状态文件 */ }

  // 是否有未完成的下载缓存（用于判断"中断可续传"）
  let cacheBytes = 0
  try { cacheBytes = fs.statSync(PATHS.zipCache).size } catch { /* 无缓存 */ }

  return {
    tier,
    components: c,
    installed: tier === 'basic' || tier === 'full',
    // 用户此前点过「后台安装」但还没装完 → 下次静默续传
    //
    // v0.2.5 修复无限续传：旧判断只看 `saved.installing === true`，而进程崩溃/被 kill
    // 时 `installing` 会残留 true，下次启动就自动续传 → 再失败 → 再续传，无限循环。
    // 现在额外要求：没有 lastError（上次不是失败退出）+ 失败次数未超上限。
    resumable: saved.installing === true
      && tier !== 'full'
      && !saved.lastError
      && (saved.failCount || 0) < 3,
    dismissed: saved.dismissed === true,
    remembered: saved.remembered || null,
    cacheMB: Math.round(cacheBytes / 1048576),
    lastError: saved.lastError || null,
    failCount: saved.failCount || 0,
    // v0.2.8：把「状态文件里标记正在装」也暴露出来。进程内 current 为 null 但
    // 磁盘标记仍在（刚重启 / 上次崩溃）时，客户端仍需显示「安装中/可续传」，
    // 否则会误判成「未安装」又一次弹窗。
    installing: saved.installing === true,
  }
}

export async function readState(pluginDir) {
  try { return JSON.parse(await fsp.readFile(statePath(pluginDir), 'utf8')) } catch { return {} }
}

export async function writeState(pluginDir, patch) {
  const cur = await readState(pluginDir)
  const next = { ...cur, ...patch }
  try { await fsp.writeFile(statePath(pluginDir), JSON.stringify(next, null, 2)) } catch { /* 写不了不影响功能 */ }
  return next
}

// ---------- 日志解析：把脚本输出转成结构化进度 ----------

/** 从一行日志里提取阶段与百分比信息 */
function parseLine(line, state) {
  const s = { ...state }
  const stageDone = Array.isArray(s.stageDone) ? [...s.stageDone] : []
  const markDone = (k) => { if (k && !stageDone.includes(k)) stageDone.push(k) }

  // 阶段识别：既认「开始下载/安装」也认「已存在/跳过/校验通过」
  //
  // v0.2.5 修复 stageMB 反复清零：旧代码 `if (s.stageMBKey !== key) { s.stageMB = 0 }`
  // 在**同一阶段的多行日志**里都会走一遍 setStage（因为每行都可能命中阶段关键词），
  // 于是 stageMB 被反复重置为 0，进度永远涨不上去。
  // 现在只在**阶段真的变了**时才重置（且不依赖 stageMBKey 这种易被 Object.assign 覆盖的字段）。
  const setStage = (key, label, mb) => {
    const changed = s.stage !== key
    if (changed) {
      // 切换阶段：把之前的阶段标记完成
      if (s.stage) markDone(s.stage)
      s.stage = key
      s.stageLabel = label
      s.stageTotalMB = mb
      s.stageMB = 0          // 只有换阶段才清零
      // 该阶段是否有「可 stat 的下载文件」：jadx/ghidra 有独立 tar/jar 文件可算字节
      // 百分比；jdk(apt)/rea(npm) 落地成系统组件，无法算字节进度 → 前端显示动画。
      s.stageProgressible = !!STAGE_FILES[key]
    } else if (!s.stageTotalMB) {
      // 同阶段重复命中：只补全 label/total，不动 stageMB
      s.stageLabel = label
      s.stageTotalMB = mb
    }
  }

  if (/下载 Ghidra|检测到已存在的 Ghidra/.test(line)) setStage('ghidra', 'Ghidra 12.1.4', SIZES.ghidra)
  else if (/下载 JADX|JADX 桥接已存在|JADX 桥接就绪/.test(line)) setStage('jadx', 'JADX 桥接', SIZES.jadx)
  else if (/下载 apktool|apktool 已存在|apktool 就绪/.test(line)) setStage('apktool', `apktool ${VERSIONS.apktool}`, SIZES.apktool)
  else if (/尝试从仓库拉取|使用预编译反编译器|反编译器已存在|反编译器编译完成/.test(line)) setStage('decompiler', 'arm64 反编译器', SIZES.decompiler)
  else if (/x86_64 发布包自带反编译器/.test(line)) setStage('decompiler', 'x86_64 反编译器（自带）', SIZES.decompiler)
  else if (/apt 安装 openjdk|未找到 JDK|检测到 Java/.test(line)) setStage('jdk', 'JDK 21', SIZES.jdk)
  else if (/安装 rea-agents|检测到已安装 rea-agents/.test(line)) setStage('rea', 'rea-agents', SIZES.rea)

  // 完成/跳过标记 → 该阶段直接计入已完成
  if (/跳过 Ghidra/.test(line)) markDone('ghidra')
  if (/跳过反编译器/.test(line)) markDone('decompiler')
  if (/跳过 JADX/.test(line)) markDone('jadx')
  if (/跳过 apktool/.test(line)) markDone('apktool')
  if (/检测到已存在的 Ghidra/.test(line)) markDone('ghidra')
  if (/JADX 桥接已存在且校验通过/.test(line)) markDone('jadx')
  if (/apktool 已存在且校验通过/.test(line)) markDone('apktool')
  if (/反编译器已存在且可执行/.test(line)) markDone('decompiler')
  if (/x86_64 发布包自带反编译器/.test(line)) markDone('decompiler')  // 自带无需下载，直接算完成
  if (/检测到 Java 21/.test(line)) markDone('jdk')
  if (/检测到已安装 rea-agents/.test(line)) markDone('rea')
  if (/缓存校验通过，直接复用/.test(line)) markDone('ghidra')
  if (/反编译器编译完成|JADX 桥接就绪/.test(line)) markDone(s.stage)

  s.stageDone = stageDone

  // 当前下载源
  const m = line.match(/尝试:\s*(\S+)/)
  if (m) s.source = m[1]

  // 完成标记
  if (/安装完成/.test(line)) {
    s.done = true
    s.percent = 100
    for (const k of ['jdk', 'rea', 'jadx', 'apktool', 'ghidra', 'decompiler']) markDone(k)
    s.stageDone = stageDone
  }

  return s
}

/**
 * 估算总体百分比。
 * 用「已完成阶段体积 + 当前阶段已下载体积」/ 目标总量。
 */
function computePercent(state, targetTier) {
  // v0.2.6：ghidra-only 也会装 JDK（脚本 `--skip-rea` 只跳过 rea-agents，JDK 仍要装），
  // 旧版只算 [ghidra, decompiler] → 进度分母偏小、百分比虚高。
  const order = targetTier === 'full'
    ? ['jdk', 'rea', 'jadx', 'apktool', 'ghidra', 'decompiler']
    : targetTier === 'ghidra-only'
      ? ['jdk', 'ghidra', 'decompiler']
      : ['jdk', 'rea', 'jadx', 'apktool']
  const sizeOf = { jdk: SIZES.jdk, rea: SIZES.rea, jadx: SIZES.jadx, apktool: SIZES.apktool, ghidra: SIZES.ghidra, decompiler: SIZES.decompiler }

  const total = order.reduce((a, k) => a + sizeOf[k], 0)
  let done = 0
  const curIdx = order.indexOf(state.stage)
  for (let i = 0; i < order.length; i++) {
    if (state.stageDone && state.stageDone.includes(order[i])) done += sizeOf[order[i]]
    else if (i < curIdx) done += sizeOf[order[i]]
  }
  if (curIdx >= 0 && state.stageMB) done += Math.min(state.stageMB, sizeOf[order[curIdx]])
  return { total, done, percent: total ? Math.min(99, Math.round((done / total) * 100)) : 0 }
}

// ---------- 后台安装 ----------

/** 当前正在跑的安装进程（同一时间只允许一个） */
let current = null

export function isInstalling() { return current !== null }
export function currentProgress() { return current ? current.progress : null }

/**
 * 后台启动安装。
 * @param {string} pluginDir 插件目录（含 install-rea-ghidra.sh）
 * @param {'basic'|'full'} tier 目标环境
 * @param {(progress:object)=>void} onProgress 进度回调（写投影用）
 * @param {()=>Promise<void>} onDone 结束回调
 * @param {{compile?:boolean, installDir?:string}} [opts]
 *   v0.2.10 修复：额外的安装选项改为**显式参数**传入，不再用 process.env 传递。
 *   旧实现靠 `process.env.REA_FORCE_COMPILE / REA_INSTALL_DIR`，而 process.env 是全局
 *   单例、设了不清除 → 用户在 rea_install 用了一次 `--compile`/`--install-dir`，之后
 *   再调 rea_install（不带这些选项）仍会被上一次的值污染，silently 走编译/改路径。
 */
export function startInstall(pluginDir, tier, onProgress, onDone, opts = {}) {
  if (current) return { ok: false, error: 'ALREADY_RUNNING' }

  const script = path.join(pluginDir, 'install-rea-ghidra.sh')
  const args = []
  // tier 语义：
  //   basic       = 初级版本（JDK + rea + JADX，跳过 Ghidra）  → --skip-ghidra
  //   full        = 升级版本（+ Ghidra + 反编译器）
  //   ghidra-only = 只装 Ghidra（跳过 rea）                    → --skip-rea
  if (tier === 'basic') args.push('--skip-ghidra')
  else if (tier === 'ghidra-only') args.push('--skip-rea')
  if (opts.compile) args.push('--compile')
  if (opts.installDir) args.push('--install-dir', opts.installDir)

  const child = spawn('bash', [script, ...args], {
    cwd: pluginDir,
    env: { ...process.env, NO_COLOR: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
    // v0.2.5：detached 让 bash 自成进程组，取消时可用 -pid 杀掉整棵进程树
    // （curl / tar / apt-get / npm 都是它的子进程，只 kill bash 会留下孤儿占带宽）
    detached: true,
  })

  const state = {
    tier,
    stage: null,
    stageLabel: null,
    stageMB: 0,
    stageTotalMB: 0,
    stageProgressible: false,
    stageDone: [],
    source: null,
    percent: 0,
    startedAt: Date.now(),
    logTail: [],
    done: false,
    error: null,
    // 下载速度统计（KB/s）与采样游标
    speedKBps: 0,
    lastTotalMB: 0,
    lastT: 0,
    // 真实下载路线（由 install-rea-ghidra.sh → accel-download.mjs 写的 pick 状态文件提供）。
    // 只在确为镜像时 viaMirror=true，前端据此显示「正在用镜像下载」，绝不猜。
    viaMirror: false,
    viaHost: null,
  }

  // 安装开始前清理上次的选路状态，避免残留镜像提示误导（每次安装重新判定）
  const PICK_STATE = process.env.REA_PICK_STATE || '/var/cache/rea-install/.accel-pick.json'
  try { fs.rmSync(PICK_STATE, { force: true }) } catch { /* 无旧文件 */ }

  // 记录上一阶段的完成
  const markStageDone = (st) => { if (st && !state.stageDone.includes(st)) state.stageDone.push(st) }

  // ── 文件大小轮询：可靠地推进 stageMB（P0 修复）────────────────────────
  // 每 1.5 秒 stat 当前阶段对应的输出文件；`bytes / (MB*1048576)` 即为该阶段进度。
  // 这比解析 curl 的 `\r` 进度行可靠（后者在脚本改 --no-progress-meter 后不再输出，
  // 且旧代码把 stderr 丢了根本拿不到）。文件不存在时保持 0。
  const sizeTicker = setInterval(() => {
    const now = Date.now()
    try {
      // ── 下载速度：用「总已完成体积 doneMB」采样增量 / 间隔（1.5s）→ KB/s
      // 放在 stat 之前算，避免因文件暂不存在而漏掉速度更新。
      let p = computePercent(state, tier)
      const dt = Math.max(0.001, (now - state.lastT) / 1000)
      const incMB = Math.max(0, (p.done - state.lastTotalMB))
      const kBps = dt > 0 ? Math.round((incMB * 1024) / dt) : 0
      // 平滑：与上次值平均一次，避免瞬时抖动（网络波动不至于速度乱跳）
      state.speedKBps = state.lastT > 0 ? Math.round((state.speedKBps + kBps) / 2) : kBps
      state.lastT = now
      state.lastTotalMB = p.done

      const file = STAGE_FILES[state.stage]
      if (file && state.stageTotalMB) {
        let bytes = 0
        try { bytes = fs.statSync(file).size } catch { bytes = 0 }
        if (bytes > 0) {
          const mb = state.stageTotalMB
          state.stageMB = Math.round((bytes / 1048576))
          p = computePercent(state, tier)
          state.percent = state.done ? 100 : p.percent
          state.totalMB = p.total
          state.doneMB = p.done
          state.downloadedMB = Math.round(bytes / 1048576)
        }
      }
      // ── 真实镜像下载状态：读加速核心写的 pick 状态文件 ──
      // 选路一旦完成即写入；只在 mirror=true 时向 UI 提示「正在用镜像下载」。
      // 阶段切换时文件可能是上一段的残留，用 at 时间戳 + 当前阶段判断新鲜度：
      // 只接受在本次安装启动后写入的记录。
      try {
        const raw = fs.readFileSync(PICK_STATE, 'utf8')
        const pick = JSON.parse(raw)
        if (pick && pick.at >= state.startedAt - 2000) {
          state.viaMirror = pick.mirror === true
          state.viaHost = pick.host || null
        }
      } catch { /* 文件不存在/解析失败：保持上次值，不显示镜像提示 */ }

      // 阶段已切到下一个且当前文件暂无时，percent 仍按 computePercent 推（把上一个工具
      // 计入已完成），保证总进度不倒退。
      state.percent = state.done ? 100 : p.percent
      state.totalMB = p.total
      state.doneMB = p.done
      if (onProgress) onProgress({ ...state })
    } catch { /* 轮询异常忽略，下次再试 */ }
  }, 1500)

  const handle = (chunk) => {
    const text = String(chunk)
    for (const raw of text.split('\n')) {
      const line = raw.replace(/\u001b\[[0-9;]*m/g, '').trim()
      if (!line) continue
      const before = state.stage
      Object.assign(state, parseLine(line, state))
      if (state.stage && before && state.stage !== before) {
        markStageDone(before); state.stageMB = 0
        // 阶段切换：清空上一阶段的镜像状态，等新阶段选路结果（新 pick 文件）再判定，
        // 避免上一阶段的镜像 host 残留到下一阶段误报。
        state.viaMirror = false; state.viaHost = null
        try { fs.rmSync(PICK_STATE, { force: true }) } catch { /* no-op */ }
      }

      // curl 进度行：形如 "  45  234M   45  234M    0     0  1234k ..."
      const pm = line.match(/(\d{1,3})\s+\d+(?:\.\d+)?[kKMGT]?\s+(\d{1,3})?/)
      if (pm && /[kKMGT]/.test(line)) {
        const pct = parseInt(pm[1], 10)
        if (pct >= 0 && pct <= 100 && state.stageTotalMB) state.stageMB = Math.round(state.stageTotalMB * pct / 100)
      }
      // 百分比形式的进度（curl --progress-bar 风格）
      const bm = line.match(/(\d{1,3}(?:\.\d+)?)%/)
      if (bm && state.stageTotalMB) {
        const pct = parseFloat(bm[1])
        if (pct >= 0 && pct <= 100) state.stageMB = Math.round(state.stageTotalMB * pct / 100)
      }

      state.logTail.push(line)
      if (state.logTail.length > 40) state.logTail.shift()

      const p = computePercent(state, tier)
      state.percent = state.done ? 100 : p.percent
      state.totalMB = p.total
      state.doneMB = p.done
    }
    if (onProgress) onProgress({ ...state })
  }

  child.stdout.on('data', handle)
  child.stderr.on('data', handle)

  child.on('error', (e) => {
    clearInterval(sizeTicker)
    state.error = e.message
    state.done = true
    current = null
    if (onProgress) onProgress({ ...state })
    if (onDone) onDone({ ok: false, error: e.message, tier })
  })

  child.on('close', (code) => {
    clearInterval(sizeTicker)
    state.done = true
    state.exitCode = code
    if (code !== 0 && !state.error) state.error = `安装脚本退出码 ${code}`
    current = null
    if (onProgress) onProgress({ ...state })
    if (onDone) onDone({ ok: code === 0, error: state.error, tier })
  })

  current = { child, progress: state, tier, sizeTicker }
  return { ok: true, tier }
}

/** 取消安装。cleanCache=true 时删除已下载的缓存（用户选择"不保留"）。 */
export async function cancelInstall(pluginDir, cleanCache) {
  if (!current) return { ok: false, error: 'NOT_RUNNING' }
  const { child, sizeTicker } = current
  if (sizeTicker) clearInterval(sizeTicker)

  // v0.2.5：杀**整棵进程树**。detached 模式下 bash 是进程组组长（pgid === pid），
  // 用 `-pid` 发信号可一次性带走 curl / tar / apt-get / npm 等子进程；
  // 只 `child.kill()` 会留下孤儿继续占带宽、写文件。
  const pgid = child.pid
  const killGroup = (sig) => {
    if (!pgid) return
    try { process.kill(-pgid, sig) } catch { /* 组已不存在 */ }
    try { child.kill(sig) } catch { /* 已退出 */ }
  }

  killGroup('SIGTERM')
  // 给 2 秒优雅退出，否则强杀
  await new Promise((r) => setTimeout(r, 2000))
  killGroup('SIGKILL')

  if (cleanCache) {
    try { await fsp.rm(PATHS.zipCache, { force: true }) } catch { /* 无缓存 */ }
    try { await fsp.rm('/opt/rea-install-kit', { recursive: true, force: true }) } catch { /* 不存在 */ }
  }
  current = null
  await writeState(pluginDir, { installing: false, cancelledAt: Date.now(), lastError: null })
  return { ok: true, cleaned: !!cleanCache }
}

// ============================================================
// ---- Craft Anything 安装（可选板块，独立于 REA 后台任务）----
// 与上面 REA 的 `current` 单例**完全隔离**：Craft 用独立的 CRAFT 状态，
// 不碰 REA 的 current，因此即使同时有 REA 安装在进行，Craft 也能并行/串行启动。
// 弹窗支持「勾选 craft」后：先跑 REA 安装，REA 结束再跑 craft（由 index.js 串行编排）。
// ============================================================

const CRAFT_DEST = '/opt/craft-anything'
const CRAFT_CLI = `${CRAFT_DEST}/bin/craft-anything-cli`
const CRAFT_LINK = '/usr/local/bin/craft-anything-cli'
export const CRAFT_VER = '0.4.0'

/** 探测 Craft Anything 是否就绪（只看关键文件，毫秒级） */
export function probeCraft() {
  // v0.3.0：兼容两种布局——新布局 dest/bin/craft-anything-cli（install-craft.sh 规整后），
  // 旧布局 dest/<版本目录>/bin/craft-anything-cli（tar 原始解压）。只要任一可运行的 CLI
  // 存在即视为已装，避免因解压目录层级差异误判「未安装」。
  let cli = CRAFT_CLI
  if (!exists(cli)) {
    try {
      const walk = (dir, depth) => {
        if (depth > 3 || !fs.existsSync(dir)) return null
        for (const name of fs.readdirSync(dir)) {
          const p = path.join(dir, name)
          let st
          try { st = fs.statSync(p) } catch { continue }
          if (st.isFile() && name === 'craft-anything-cli') return p
          if (st.isDirectory()) { const r = walk(p, depth + 1); if (r) return r }
        }
        return null
      }
      const found = walk(CRAFT_DEST, 0)
      if (found) cli = found
    } catch { /* 探测失败沿用默认路径 */ }
  }
  const installed = exists(cli) && exists(CRAFT_LINK)
  let version = null
  try {
    const out = execFileSync(cli, ['--version'], { encoding: 'utf8', timeout: 5000 }).trim()
    version = out || null
  } catch { /* 未装或不可执行 */ }
  return { installed, version, cli, dest: CRAFT_DEST }
}

// Craft 后台任务状态（独立于 REA 的 current）
let craftCurrent = null

export function isCraftInstalling() { return craftCurrent !== null }
export function craftProgress() { return craftCurrent ? craftCurrent.progress : null }

/**
 * 后台安装 Craft Anything。
 * @param {string} pluginDir 插件目录（含 install-craft.sh）
 * @param {(progress:object)=>void} onProgress
 * @param {()=>void} onDone
 */
export function startCraftInstall(pluginDir, onProgress, onDone) {
  if (craftCurrent) return { ok: false, error: 'ALREADY_RUNNING' }
  const script = path.join(pluginDir, 'install-craft.sh')

  const child = spawn('bash', [script], {
    cwd: pluginDir,
    env: { ...process.env, NO_COLOR: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: true,
  })

  const prog = {
    stage: 'craft',
    stageLabel: `Craft Anything v${CRAFT_VER}`,
    stageMB: 0,
    stageTotalMB: 65,
    stageProgressible: true,
    stageDone: [],
    source: null,
    percent: 0,
    speedKBps: 0,
    startedAt: Date.now(),
    logTail: [],
    done: false,
    error: null,
  }

  // 文件大小轮询：下载进度
  let lastBytes = 0        // 上次轮询的文件字节，用于算实时速度
  let lastTickAt = Date.now()
  const sizeTicker = setInterval(() => {
    try {
      const file = `${CRAFT_DEST}/craft-anything-${CRAFT_VER}-linux-aarch64.tar.gz`
      let bytes = 0
      try { bytes = fs.statSync(file).size } catch { bytes = 0 }
      if (bytes > 0 && prog.stageTotalMB) {
        prog.stageMB = Math.round(bytes / 1048576)
        prog.percent = Math.min(99, Math.round((bytes / 1048576 / prog.stageTotalMB) * 100))
      }
      // v0.2.9：算实时速度（KB/s）——文件字节增量 / 时间间隔，EMA 平滑避免锯齿。
      const now = Date.now()
      const dt = Math.max(now - lastTickAt, 1)
      const rawKbps = Math.round(Math.max(bytes - lastBytes, 0) / (dt / 1000) / 1024)
      if (rawKbps > 0) prog.speedKBps = prog.speedKBps ? Math.round(prog.speedKBps + (rawKbps - prog.speedKBps) * 0.5) : rawKbps
      lastBytes = bytes
      lastTickAt = now
      if (onProgress) onProgress({ ...prog })
    } catch { /* 忽略 */ }
  }, 1500)

  const handle = (chunk) => {
    const text = String(chunk)
    for (const raw of text.split('\n')) {
      const line = raw.replace(/\u001b\[[0-9;]*m/g, '').trim()
      if (!line) continue
      const m = line.match(/尝试:\s*(\S+)/)
      if (m) prog.source = m[1]
      prog.logTail.push(line)
      if (prog.logTail.length > 40) prog.logTail.shift()
      if (/安装完成/.test(line)) { prog.done = true; prog.percent = 100 }
    }
    if (onProgress) onProgress({ ...prog })
  }

  child.stdout.on('data', handle)
  child.stderr.on('data', handle)

  child.on('error', (e) => {
    clearInterval(sizeTicker)
    prog.error = e.message
    prog.done = true
    craftCurrent = null
    if (onProgress) onProgress({ ...prog })
    if (onDone) onDone({ ok: false, error: e.message })
  })

  child.on('close', (code) => {
    clearInterval(sizeTicker)
    prog.done = true
    prog.exitCode = code
    if (code !== 0 && !prog.error) prog.error = `Craft 安装脚本退出码 ${code}`
    craftCurrent = null
    if (onProgress) onProgress({ ...prog })
    if (onDone) onDone({ ok: code === 0, error: prog.error })
  })

  craftCurrent = { child, progress: prog }
  return { ok: true }
}

/** 取消 Craft 安装（保留已下载） */
export async function cancelCraftInstall() {
  if (!craftCurrent) return { ok: false, error: 'NOT_RUNNING' }
  const { child } = craftCurrent
  const pgid = child.pid
  try { process.kill(-pgid, 'SIGTERM') } catch {}
  try { child.kill('SIGTERM') } catch {}
  await new Promise((r) => setTimeout(r, 1500))
  try { process.kill(-pgid, 'SIGKILL') } catch {}
  craftCurrent = null
  return { ok: true }
}
