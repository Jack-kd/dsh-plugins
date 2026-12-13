/**
 * dsh-account-models — Host half.
 *
 * 四件事，只有四件事：
 *   1. 渠道清单（渠道 = 平台 + baseUrl + 协议族）
 *   2. 登录 → 凭证（粘贴凭证）
 *   3. 凭证入池（元数据进 accounts.json，密文进内核 credentials）
 *   4. 把渠道的模型注册进 llm，令其出现在模型选择器
 *
 * 余额与领积分：只在「真正实现了」的渠道上开放（见 CHANNEL_FEATURES），
 * 台账里没有的渠道不摆按钮 —— 宁可少一个，也不给一个点了必报错的。
 *
 * 刻意不做：自动定时签到 / 本地网关 / 局域网转发 / token 账本 /
 * 数据看板 / 运行日志 / 降级链 / 模型组合。
 *
 * adapter 不继承任何基类：registerAdapter 是结构化校验（调它的方法，
 * 不做 instanceof），这是上游 src/adapter.js 明确记录的行为。
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http, { createServer } from 'node:http'
import https from 'node:https'
import { Resolver } from 'node:dns/promises'
import { createCipheriv, createHash, createHmac, randomBytes, randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'

export const name = 'account-models'
// 只硬依赖 llm。
//
// credentials 刻意**不**写进 inject：cordis 的 inject 是硬依赖，服务缺席时插件
// 永不激活 —— 那会把「存不下凭证」升级成「插件整个消失」。改成用 ctx.get()
// 机会性查找（见 credentialsOf），找不到就回退到插件自己的 0600 文件。
export const inject = ['llm']

const API = '/api/account-models'
const ENDPOINT = 'account-models'
const DATA_DIR = 'account-models'
const FILE = 'accounts.json'
const ID_RE = /^[a-z][a-z0-9-]{1,30}$/
// 路由（provider）id 一律带这个前缀。
// 原因：Our Free Model 的 channel-pack 用 product.id 直接注册 provider，
// 也就是 `trae` / `qoder` / `cline` 这些裸名 —— 与本插件同名时会重复注册，
// registerAdapter 抛错，结果就是模型选择器里一个分组都不出现。
const ROUTE_PREFIX = 'am-'

/**
 * 模型选择器里本插件分组的标题前缀。
 *
 * 和 client.js 的 `nav: '模型中转'` 是同一个名字（方案 A：只改显示名，
 * 插件 id / 目录名 / 内部「渠道」用词全都不动）。放在这里是因为标题由
 * adapter.providerInfo 生成，走的是服务端，拿不到 client.js 的 i18n 表。
 */
const SECTION_NAME = '模型中转'

/** 分组标题里的可用积分多久刷一次。余额变得慢，查太勤只会吃限流。 */
const HEADING_CREDITS_INTERVAL_MS = 30 * 60 * 1000

/**
 * 14 个渠道预设。
 *
 * 端点、路径、模型清单全部取自 our-free-model 内置的 vendor/channel-pack
 * （product.ts / *-product.ts / adapter 的 CHAT_PATH 常量），不是推测值。
 *
 * wire：上游协议族。只有 openai(/chat/completions) 与 anthropic(/v1/messages)
 *   两种能被本插件直接驱动；其余平台的私有协议（加密信封、agent API、
 *   自定义签名头）需要各自的适配器，`native: false` 标出这一类。
 * native: false 的渠道仍然预置真实的 baseUrl 与模型清单，凭证也能保存、
 *   「测试」会返回真实 HTTP 状态（可据此判断鉴权是否通），但对话请求需要
 *   后续补该平台的专用适配器才能打通。
 * authStyle：'bearer' 发 `Authorization: Bearer <凭证>`；'raw' 原样发
 *   `<凭证>`（用于需要自带完整头值，如 cline 的 workos: 前缀）。
 */
/* ── 账号显示名（对齐 dsh-our-free-model） ────────────────────────────────
 *
 * 命名规则不是「渠道名 + 序号」，也不是我上一版拍脑袋的「渠道名 + 尾号」。
 * 直接照 dsh-our-free-model 各渠道的 DisplayNickname 实现：
 *
 *   trae      手机号(脱敏) → 邮箱 → ScreenName → uid
 *   lobsterai 昵称经手机号掩码归一化（只露末 2 位）
 *   raccoon   昵称 + (手机尾号) / 昵称 + (用户 id) / 昵称 / 账号 id
 *   其余      凭证昵称 → JWT preferred_username → 手机号(脱敏) → 渠道名 + 尾号
 *
 * 手机号一律**脱敏**展示：`19977977429` → `199******29`（前 3 后 2，
 * 星号个数按原长算）。这是正式版的口径 —— 既认得出是哪个号，又不明文暴露。
 */

/**
 * 从上游 usage 对象里挖「缓存命中的输入 token 数」。
 *
 * 各家字段名不一样，常见三种形态：
 *   · OpenAI / DeepSeek：prompt_tokens_details.cached_tokens
 *   · Anthropic 风格：   prompt_tokens_details.cache_read_tokens
 *   · 另一些中转：       cache_read_tokens 平铺在 usage 顶层
 * 都挖不到就按 0 处理（界面显示 0%，不会出现空白）。
 *
 * 这个值会被透进转发的 usage.cacheReadTokens，DSH 界面（dsh-client-ui-chat）
 * 拿它算「缓存命中 %」= cacheReadTokens / (totalTokens - outputTokens)。
 * 之前没透传，所以中转渠道那块命中率一直是空的。
 */
function cacheReadTokensOf(u) {
  if (u === null || typeof u !== 'object') return 0
  const det = u.prompt_tokens_details ?? u.promptTokensDetails ?? {}
  const fromDetails =
    det?.cached_tokens ??
    det?.cache_read_tokens ??
    det?.cachedTokens ??
    det?.cacheReadTokens
  const flat =
    u.cache_read_tokens ??
    u.cached_tokens ??
    u.cacheReadTokens ??
    u.cachedTokens ??
    u.prompt_cache_hit_tokens ??
    u.prompt_cache_miss_tokens
  const n =
    fromDetails ?? flat ?? 0
  const num = Number(n)
  return Number.isFinite(num) && num > 0 ? Math.round(num) : 0
}

/** 手机号脱敏：前 3 位 + 星号（保持原长）+ 后 2 位。非手机号原样返回。 */
function maskPhone(value, visibleTail = 2) {
  const text = String(value ?? '').trim()
  if (text === '') return ''
  // 已经是脱敏形态（含星号）：原样用。
  if (/^\d{3}\*+\d+$/.test(text)) return text
  const digits = text.replace(/\D/g, '')
  if (digits.length < 7) return ''
  const head = digits.slice(0, 3)
  const tail = digits.slice(-visibleTail)
  const stars = '*'.repeat(Math.max(0, digits.length - head.length - tail.length))
  return `${head}${stars}${tail}`
}

/** 从 JWT payload 里挖名字（解不开就返回空）。 */
function nameFromJwt(token) {
  if (typeof token !== 'string') return ''
  const parts = token.split('.')
  if (parts.length !== 3) return ''
  let payload = null
  try {
    payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'))
  } catch {
    return ''
  }
  for (const key of ['preferred_username', 'nickname', 'name', 'display_name', 'email']) {
    const value = payload?.[key]
    if (looksLikeRealName(value) === true) return String(value).trim()
  }
  return ''
}

/** 从 JWT 里挖手机号（有的平台放 preferred_username）。 */
function phoneFromJwt(token) {
  if (typeof token !== 'string') return ''
  const parts = token.split('.')
  if (parts.length !== 3) return ''
  let payload = null
  try {
    payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'))
  } catch {
    return ''
  }
  for (const key of ['preferred_username', 'phone', 'phone_number', 'mobile']) {
    const digits = String(payload?.[key] ?? '').replace(/\D/g, '')
    if (digits.length >= 7 && digits.length <= 15) return digits
  }
  return ''
}

/** 这串看着像不像「真名字」（不是占位串/纯 ID）。 */
function looksLikeRealName(value) {
  const text = String(value ?? '').trim()
  if (text.length === 0 || text.length > 40) return false
  if (/^[^\p{L}\p{N}]+$/u.test(text)) return false
  if (!/[\p{L}\p{Script=Han}]/u.test(text)) return false
  if (/^(id:|设备|unknown|user|guest|null|undefined|n\/a)/i.test(text)) return false
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-/i.test(text)) return false
  if (/^[0-9a-f]{16,}$/i.test(text)) return false
  return true
}

/**
 * 拉 Qoder 的真实昵称。
 *
 * Qoder 的对话端点走加密信封，但**用户信息是普通 REST**：
 *   GET {openApiBase}/api/v1/userinfo
 *   → {"id":"01a18845-...","name":"Jack-kd","email":"...","source":"sso.github"}
 *
 * 设备码轮询响应里也有 `user_name`，但实测经常缺失（可能只在首次授权时下发），
 * 所以登录完成后再补一次这个请求兜底 —— 它稳定返回 `name`。
 *
 * 失败就返回空串，调用方退回 uid 尾号，不阻塞登录。
 */
async function fetchQoderNickname(openApiBase, token) {
  if (typeof openApiBase !== 'string' || openApiBase === '') return null
  if (typeof token !== 'string' || token === '') return null
  try {
    const response = await fastFetch(`${openApiBase.replace(/\/+$/, '')}/api/v1/userinfo`, {
      method: 'GET',
      headers: {
        accept: 'application/json',
        authorization: `Bearer ${token}`,
      },
      timeoutMs: 15000,
    })
    if (response.ok !== true) return null
    const json = await response.json()
    const name = typeof json?.name === 'string' ? json.name.trim() : ''
    /**
     * `id` 就是 Qoder 加密推理要用的 **uid**。
     *
     * 这一行是被漏掉的关键：以前只取了 `name`，`id` 直接扔了，于是
     * 国际版 Qoder 的凭据里一直没有 `uid` —— 而 WASM 加密签名时
     * `uid` 是必填的，缺了就抛
     *   Invalid user info: missing field `uid`
     * 表现为「凭证看起来是好的，但一发消息就失败」，且只有国际版
     * 中招（中国版的设备码轮询响应里恰好带了 `user_id`）。
     *
     * 注意：`username` 不是 uid（那是 SSO 的随机串），必须用 `id`。
     */
    const uid = typeof json?.id === 'string' ? json.id.trim() : ''
    if (name === '' && uid === '') return null
    return { nickname: name, uid }
  } catch {
    return null
  }
}

/**
 * 拉 TRAE 的真实用户信息（拿 ScreenName / 脱敏手机号）。
 *
 * 这是账号命名的唯一可信来源 —— TRAE 的 access_token 里只有 uid，
 * 名字和手机号都在 GetUserInfo 里：
 *   Result.ScreenName           "领主"
 *   Result.NonPlainTextMobile   "199******29"（已经是脱敏形态）
 *
 * 失败就返回 null，调用方退回渠道名 + 尾号，不阻塞登录。
 */
async function fetchTraeUserInfo(token) {
  if (typeof token !== 'string' || token === '') return null
  try {
    // APK 的 GetUserInfo 带 ReqSource/IDEVersion 两个字段（LC1/b.u()）；
    // 只发 {} 也能拿到名字，但版本号是上游做兼容分支的依据，照发更稳。
    const response = await fastFetch('https://api.trae.com.cn/cloudide/api/v3/trae/GetUserInfo', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json',
        'user-agent': TRAE_USER_AGENT,
        'x-cloudide-token': token,
      },
      body: JSON.stringify({ ReqSource: 'IDE', IDEVersion: TRAE_IDE_VERSION }),
      timeoutMs: 20000,
    })
    if (response.ok !== true) return null
    const json = await response.json()
    const result = json?.Result ?? json?.result
    if (result === null || typeof result !== 'object') return null
    const pick = key => (typeof result[key] === 'string' ? result[key].trim() : '')
    return {
      screenName: pick('ScreenName') || pick('screenName'),
      phone: pick('NonPlainTextMobile') || pick('nonPlainTextMobile'),
      email: pick('NonPlainTextEmail') || pick('nonPlainTextEmail'),
      userId: pick('UserID') || pick('userId'),
    }
  } catch {
    return null
  }
}

/**
 * 拿凭证去上游问一次「这个账号叫什么」。
 *
 * 登录流程本来就会取真名（TRAE 的 GetUserInfo、Qoder 的 userinfo），
 * 但**粘贴凭证**这条路以前跳过了这一步，于是名字退化成 uid
 * （「领主」粘贴回来变成「3569465267064841」）。
 *
 * 这里把两套查询收敛成一个入口，粘贴和登录共用同一口径。
 * 查询失败一律返回空对象，绝不因为取名失败而让粘贴整体失败。
 *
 * @param channel 渠道配置（要 id 选查询方式、要 baseUrl）
 * @param token   已经解析出来的 access_token
 */
async function fetchAccountProfile(channel, token) {
  const channelId = String(channel?.id ?? '')
  const access = typeof token === 'string' ? token : ''
  if (access === '') return {}
  try {
    if (channelId === 'trae') {
      const info = await fetchTraeUserInfo(access)
      return info === null ? {} : info
    }
    if (channelId === 'qoder' || channelId === 'qodercn') {
      const base = channelId === 'qodercn' ? 'https://openapi.qoder.com.cn' : 'https://openapi.qoder.sh'
      const info = await fetchQoderNickname(base, access)
      if (info === null) return {}
      const out = {}
      if (info.nickname !== '') out.nickname = info.nickname
      if (info.uid !== '') out.uid = info.uid
      return out
    }
  } catch {
    /* 取名失败不影响粘贴 */
  }
  return {}
}

/** 渠道 id → 它该按哪套规则取名。 */
const NICKNAME_STYLE = {
  trae: 'trae',
  lobsterai: 'lobsterai',
  raccoon: 'raccoon',
}

/**
 * 给一个刚登录成功的账号起显示名。
 *
 * @param channel    渠道配置（拿 id 选规则、拿 name 兜底）
 * @param credential 凭据对象或裸 token
 * @param extra      登录流程额外字段（token.nickname / token.phone / userInfo ...）
 */
/**
 * 从 mcloud 的 Basic 凭据里解出手机号：Basic base64("mobile:手机号:令牌")。
 * 用于账号身份去重和昵称显示（令牌本身会变，手机号才是稳定标识）。
 */
function mcloudPhoneFromBasic(input) {
  const bag = input !== null && typeof input === 'object' ? input : { access_token: input }
  const raw = String(bag.access_token ?? bag.authorization ?? bag.token ?? bag.raw ?? '')
  if (raw === '') return ''
  const hit = /\bBasic\s+([A-Za-z0-9+/=]+)/i.exec(raw)
  if (!hit) return ''
  try {
    const dec = Buffer.from(hit[1], 'base64').toString('utf8')
    const parts = dec.split(':')
    if (parts.length >= 3 && /^1[3-9]\d{9}$/.test(parts[1])) return parts[1]
  } catch { /* 解不开 */ }
  return ''
}

function buildAccountNickname(channel, credential, extra) {
  const bag = credential !== null && typeof credential === 'object' ? credential : { access_token: credential }
  const add = extra !== null && typeof extra === 'object' ? extra : {}
  const style = NICKNAME_STYLE[channel.id] ?? 'generic'

  // 中国移动云盘：凭据是 Basic 串，解开拿手机号做脱敏昵称（多个账号能区分）。
  if (channel.id === 'mcloud') {
    const phone = mcloudPhoneFromBasic(credential) || mcloudPhoneFromBasic(extra)
    if (phone !== '') return maskPhone(phone) || phone
    const nick = String(add.nickname ?? bag.nickname ?? '').trim()
    if (nick !== '') return nick
    return channel.name
  }

  // 收集所有可能的身份字段
  const accessToken = bag.access_token ?? add.access ?? ''
  const explicitNickname = String(add.nickname ?? bag.nickname ?? '').trim()
  const explicitPhone = String(add.phone ?? bag.phone ?? '').trim()
  const explicitEmail = String(add.email ?? bag.email ?? '').trim()
  const userId = String(add.uid ?? add.userId ?? bag.uid ?? bag.user_id ?? bag.userId ?? '').trim()
  const jwtName = nameFromJwt(accessToken)
  const jwtPhone = phoneFromJwt(accessToken)

  if (style === 'trae') {
    /**
     * TRAE 的命名：**ScreenName 优先**（用户指定的口径）。
     *
     * ScreenName 是 TRAE 账号里用户自己设的名字（如「领主」），比脱敏手机号
     * 更好认。它不在 access_token 里，得调 GetUserInfo 拿 —— 由调用方
     * 预取好放进 extra.screenName，这里只负责取用。
     *
     * 退化顺序：ScreenName → 脱敏手机号 → 邮箱 → uid。
     */
    const screenName = String(add.screenName ?? '').trim()
    if (screenName !== '') return screenName
    const phone = String(add.phone ?? bag.phone ?? '').trim() || maskPhone(jwtPhone)
    if (phone !== '') return maskPhone(phone) || phone
    if (explicitEmail !== '') return explicitEmail
    if (explicitNickname !== '') return explicitNickname
    return userId !== '' ? userId : channel.name
  }

  if (style === 'lobsterai') {
    // 服务端把手机号本身当昵称下发，统一收敛到「只露末 2 位」。
    const masked = maskPhone(explicitNickname)
    if (masked !== '') return masked
    if (explicitNickname !== '') return explicitNickname
    return channel.name
  }

  if (style === 'raccoon') {
    // 昵称 + (手机尾号) / 昵称 + (用户 id) / 昵称 / 账号 id
    const nickname = explicitNickname
    const phoneDigits = (explicitPhone || phoneFromJwt(accessToken) || (/^\d{7,15}$/.test(nickname) ? nickname : '')).replace(/\D/g, '')
    const suffix = phoneDigits.length >= 4 ? phoneDigits.slice(-4) : userId
    const title = looksLikeRealName(nickname) === true ? nickname : ''
    if (title !== '') {
      return suffix !== '' && title.includes(suffix) !== true ? `${title} (${suffix})` : title
    }
    if (suffix !== '') return `Raccoon ${suffix}`
    return channel.name
  }

  // 通用：凭证昵称 → JWT 名字 → 脱敏手机号 → 渠道名 + 尾号
  if (looksLikeRealName(explicitNickname) === true) return explicitNickname
  if (jwtName !== '') return jwtName
  const phone = maskPhone(explicitPhone || jwtPhone)
  if (phone !== '') return phone
  const tail = userId !== '' ? (userId.length > 8 ? userId.slice(-8) : userId) : ''
  return tail !== '' ? `${channel.name} ${tail}` : channel.name
}

/* ── 账号身份指纹 ────────────────────────────────────────────────────────
 *
 * 用来判断「这次登录的是不是已有账号」。判错的两个后果都很糟：
 *   · 认不出 → 同一个号登录两次变成两个账号
 *   · 认错了 → 把别人的凭据覆盖掉
 *
 * ⚠️ **只认平台签发的长期标识，绝不碰会变的东西**：
 *
 *   ✅ 稳定：平台用户 ID（uid / user_id / sub）、手机号、邮箱、
 *           refresh_token（平台签发的长期凭据，token 刷新时不变）
 *   ❌ 不稳：access_token（会过期换新）、昵称（用户能改）、
 *           过期时间戳、任何 iat/exp/jti/session_id
 *
 * ⚠️ 绝对不能用 access_token 的哈希当身份 —— 那个值一刷新就变，
 *    同一个账号第二次登录会被当成新账号。老版本 LA/Qoder/MiniMax
 *    就是这么错的。
 *
 * 每个渠道按下面这张表取第一个有值的字段（顺序即优先级）：
 *
 *   trae       uid（= UserID，平台主键）
 *   lobsterai  JWT.sub（用户 ID，如 "148553"）
 *   raccoon    JWT.sub（"pu-..." 用户 ID），退 refresh_token
 *   qoder      无公开用户接口 → refresh_token（"drt-..." 长期固定）
 *   qodercn    同上
 *   minimax    同上（"mmort_..."）
 *   zcode      user_id
 *   buddy      JWT.sub
 *   workbuddy  JWT.sub
 *   其它       凭证里的 uid/user_id → JWT.sub → 手机号/邮箱 → refresh_token
 */

/** 这些字段是**平台签发的稳定标识**，可以当身份。 */
const STABLE_ID_KEYS = ['uid', 'user_id', 'userId', 'userid', 'account_id', 'sub']

/** 手机号/邮箱也是稳定标识（用户换号意味着换账号，合理）。 */
const CONTACT_KEYS = ['phone', 'email']

/**
 * 解 JWT payload（解不开返回 null）。
 *
 * 只取**稳定**字段：sub / uid / user_id / email / phone。
 * 刻意不看 iat / exp / jti / sid / session_state —— 那些每次登录都变。
 */
function stableClaimsOf(token) {
  if (typeof token !== 'string') return null
  const parts = token.split('.')
  if (parts.length !== 3) return null
  let payload = null
  try {
    payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'))
  } catch {
    return null
  }
  if (payload === null || typeof payload !== 'object') return null
  return payload
}

/**
 * 算一个账号的身份指纹。
 *
 * 返回 `字段名:值` 形式的字符串，空串表示算不出来（调用方应视为新账号）。
 */
function identityOf(channel, credential) {
  const bag = credential !== null && typeof credential === 'object' ? credential : { access_token: credential }

  // 中国移动云盘：Basic 串里的手机号是稳定标识（令牌会过期换新，不能用）。
  if (channel.id === 'mcloud') {
    const phone = mcloudPhoneFromBasic(credential)
    if (phone !== '') return `phone:${phone}`
  }

  // ① 凭证里直接有的稳定标识（uid / user_id / ...）
  for (const key of STABLE_ID_KEYS) {
    const value = bag[key]
    if (typeof value === 'string' && value.trim() !== '') return `${key}:${value.trim()}`
    if (typeof value === 'number' && Number.isFinite(value)) return `${key}:${value}`
  }

  // ② JWT 里的稳定标识（sub 最常用）
  const claims = stableClaimsOf(bag.access_token)
  if (claims !== null) {
    for (const key of ['sub', 'uid', 'user_id', 'userId']) {
      const value = claims[key]
      if (typeof value === 'string' && value.trim() !== '') return `jwt.${key}:${value.trim()}`
      if (typeof value === 'number' && Number.isFinite(value)) return `jwt.${key}:${value}`
    }
  }

  // ③ 联系方式（手机号/邮箱）
  for (const key of CONTACT_KEYS) {
    const value = bag[key]
    if (typeof value === 'string' && value.trim() !== '') return `${key}:${value.trim()}`
  }
  if (claims !== null) {
    for (const key of ['email', 'phone', 'preferred_username']) {
      const value = claims[key]
      const text = String(value ?? '').trim()
      // preferred_username 常常就是手机号，纯数字才把它当联系方式。
      if (key === 'preferred_username' && !/^\d{7,15}$/.test(text)) continue
      if (text !== '') return `contact.${key}:${text}`
    }
  }

  /**
   * ④ refresh_token —— 平台签发的长期凭据，access_token 换了它也不换。
   *
   * 没有公开用户接口的渠道（qoder / qodercn / minimax）只能靠它。
   *
   * ⚠️ **MiniMax 例外**：它的 access_token 不是 JWT（`mmoat_` 前缀、
   * 60 字符、0 个点），解不出 sub；也没有用户信息接口。更麻烦的是
   * **每次登录都会签发全新的 refresh_token** —— 所以同一个账号登录两次
   * 会算出两个不同的 identity，去重失效，界面上出现多个「MiniMax Code」。
   *
   * 这不是本插件能修的：dsh-our-free-model 的 minimax-oauth.ts 里，
   * `account_id = decodeJwtSub(accessToken)` 同样恒为 undefined。
   * 想彻底解决只能等上游把用户标识放进令牌响应里。
   *
   * 实际应对：界面上手动删掉多余的那条（过期的那条会自动标成不可用）。
   */
  const refresh = bag.refresh_token
  if (typeof refresh === 'string' && refresh.trim() !== '') {
    return `refresh:${createHash('sha256').update(refresh.trim()).digest('hex').slice(0, 24)}`
  }

  return ''
}

/**
 * 在已存账号里找身份指纹相同的那个（只比同渠道）。
 *
 * 两种匹配方式：
 *   1. identity 完全相等 —— 常规路径
 *   2. **老账号的 refresh: 指纹对上** —— 见下
 *
 * 为什么需要第 2 条：Qoder 早期的登录只存了 token 三件套（没有 uid），
 * 那时算出的 identity 是 `refresh:<hash>`；后来登录流程补全了 uid，
 * identity 变成 `uid:<uuid>`。同一个账号在新旧两套算法下算出**不同**的
 * 指纹，于是重新登录时被当成新账号，界面上出现两个「Qoder」。
 *
 * 这里加一层兜底：如果传入的凭据里有 refresh_token，就把它的哈希也算一遍，
 * 看能不能对上库里那条 `refresh:` 开头的 identity。命中就更新那条老记录
 * （调用方会顺带把 identity 改写成新格式）。
 */
function findSameAccount(accounts, channelId, identity, credential) {
  if (identity === '') return undefined
  const sameChannel = accounts.filter(account => account.channelId === channelId)

  // ① 精确匹配
  const exact = sameChannel.find(
    account => typeof account.identity === 'string' && account.identity === identity,
  )
  if (exact !== undefined) return exact

  // ② 老格式兜底：refresh_token 哈希
  const refresh = credential !== null && typeof credential === 'object' ? credential.refresh_token : undefined
  if (typeof refresh !== 'string' || refresh.trim() === '') return undefined
  const legacy = `refresh:${createHash('sha256').update(refresh.trim()).digest('hex').slice(0, 24)}`
  return sameChannel.find(
    account => typeof account.identity === 'string' && account.identity === legacy,
  )
}

/* ── Qoder 加密推理 ──────────────────────────────────────────────────────
 *
 * Qoder 的对话端点不是标准 OpenAI 接口，走的是「加密信封」：
 *   ① 用 WASM 生成 encrypt_user_info / key（Rust 编译产物，官方客户端同款）
 *   ② 构造 QoderContext
 *   ③ prepareInferRequest 生成 URL + 20 个 COSY 认证头 + 加密 body
 *   ④ 响应是 {headers, body, statusCode} 信封，body 里才是真正的 SSE
 *
 * 这套逻辑不是猜的，是从 dsh-our-free-model 的 channel-pack 搬过来的
 * （qoder-auth-wasm.wasm + 胶水代码 + buildQoderInferPayload）。
 * 实测 Qoder 中国版账号能正常收到模型流式回复。
 *
 * WASM 放在插件目录 vendor/qoder-auth-wasm.wasm（298KB）。
 */

const QODER_WASM_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), 'vendor', 'qoder-auth-wasm.wasm')
const QODER_WASM_IMPORT = './qoder_auth_wasm_bg.js'
const QODER_COSY_VERSION = '1.1.49'
// 胶水代码内部用 WASM_PATH / IMPORT_MODULE 这两个短名。
const WASM_PATH = QODER_WASM_PATH
const IMPORT_MODULE = QODER_WASM_IMPORT
// 从 channel-pack 搬过来的胶水代码里用的是 readFileSync4 这个名字。
const readFileSync4 = fs.readFileSync

/** WASM 实例只加载一次。 */
let qoderGluePromise = null

function qoderGlue() {
  if (qoderGluePromise === null) {
    qoderGluePromise = createGlue().catch(error => {
      qoderGluePromise = null
      throw error
    })
  }
  return qoderGluePromise
}

async function createGlue() {
  const bytes = readFileSync4(WASM_PATH);
  const module = await WebAssembly.compile(bytes);
  let exports = {};
  let cachedHeap = null;
  let cachedView = null;
  const decoder = new TextDecoder("utf-8", { ignoreBOM: true, fatal: true });
  const encoder = new TextEncoder();
  const heap = () => {
    if (cachedHeap === null || cachedHeap.byteLength === 0) {
      cachedHeap = new Uint8Array(exports.memory.buffer);
    }
    return cachedHeap;
  };
  const view = () => {
    if (cachedView === null || cachedView.buffer !== exports.memory.buffer) {
      cachedView = new DataView(exports.memory.buffer);
    }
    return cachedView;
  };
  const readString6 = (ptr, len) => decoder.decode(heap().subarray(ptr >>> 0, (ptr >>> 0) + len));
  const objects = new Array(1024).fill(void 0);
  objects.push(void 0, null, true, false);
  let firstFree = objects.length;
  const heapObject = (index) => objects[index];
  const pushObject = (value) => {
    if (firstFree === objects.length) objects.push(objects.length + 1);
    const index = firstFree;
    firstFree = objects[index];
    objects[index] = value;
    return index;
  };
  const takeObject = (index) => {
    const value = heapObject(index);
    if (index >= 1028) {
      objects[index] = firstFree;
      firstFree = index;
    }
    return value;
  };
  let lastLength = 0;
  const writeString = (text) => {
    const encoded = encoder.encode(text);
    const ptr = exports.__wbindgen_export2(encoded.length, 1) >>> 0;
    heap().subarray(ptr, ptr + encoded.length).set(encoded);
    lastLength = encoded.length;
    return ptr;
  };
  const callString = (invoke) => {
    let ptr = 0;
    let len = 0;
    const stack = exports.__wbindgen_add_to_stack_pointer(-16);
    try {
      invoke(stack);
      const v = view();
      ptr = v.getInt32(stack + 0, true);
      len = v.getInt32(stack + 4, true);
      const isError = v.getInt32(stack + 12, true);
      if (isError) throw takeObject(v.getInt32(stack + 8, true));
      return readString6(ptr, len);
    } finally {
      exports.__wbindgen_add_to_stack_pointer(16);
      if (ptr) exports.__wbindgen_export4(ptr, len, 1);
    }
  };
  const callPointer = (invoke) => {
    const stack = exports.__wbindgen_add_to_stack_pointer(-16);
    try {
      invoke(stack);
      const v = view();
      const ptr = v.getInt32(stack + 0, true);
      const isError = v.getInt32(stack + 8, true);
      if (isError) throw takeObject(v.getInt32(stack + 4, true));
      return ptr;
    } finally {
      exports.__wbindgen_add_to_stack_pointer(16);
    }
  };
  const guard = (fn, args) => {
    try {
      fn(...args);
    } catch (error) {
      exports.__wbindgen_export(pushObject(error));
    }
  };
  const imports = {
    __wbindgen_object_drop_ref: (a) => takeObject(a),
    __wbindgen_object_clone_ref: (a) => pushObject(heapObject(a)),
    __wbindgen_cast_0000000000000001: (a, e) => pushObject(heap().subarray(a >>> 0, (a >>> 0) + e)),
    __wbindgen_cast_0000000000000002: (a, e) => pushObject(readString6(a, e)),
    __wbg_set_08463b1df38a7e29: (a, e, t) => pushObject(heapObject(a).set(heapObject(e), heapObject(t))),
    // ⚠️ 这两个签名**方向相反**：一个写 wasm 内存，一个调 JS 对象。
    // 写反会得到 Rust panic `unreachable`。
    __wbg_getRandomValues_d49329ff89a07af1: (...a) => guard((x, y) => {
      globalThis.crypto.getRandomValues(heap().subarray(x >>> 0, (x >>> 0) + y));
    }, a),
    __wbg_getRandomValues_c44a50d8cfdaebeb: (...a) => guard((x, y) => {
      ;
      heapObject(x).getRandomValues(heapObject(y));
    }, a),
    __wbg_crypto_38df2bab126b63dc: (a) => pushObject(heapObject(a).crypto),
    __wbg_process_44c7a14e11e9f69e: (a) => pushObject(heapObject(a).process),
    __wbg_versions_276b2795b1c6a219: (a) => pushObject(heapObject(a).versions),
    __wbg_node_84ea875411254db1: (a) => pushObject(heapObject(a).node),
    __wbg_require_b4edbdcf3e2a1ef0: (...a) => guard(() => pushObject(module), a),
    __wbg_msCrypto_bd5a034af96bcba6: (a) => pushObject(heapObject(a).msCrypto),
    __wbg_randomFillSync_6c25eac9869eb53c: (...a) => guard((x, y) => {
      ;
      heapObject(x).randomFillSync(takeObject(y));
    }, a),
    __wbg_call_d578befcc3145dee: (...a) => guard((fn, self, arg) => {
      const target = heapObject(fn);
      pushObject(target.call(heapObject(self), heapObject(arg)));
    }, a),
    __wbg_new_with_length_9cedd08484b73942: (a) => pushObject(new Uint8Array(a >>> 0)),
    __wbg_length_0c32cb8543c8e4c8: (a) => heapObject(a).length,
    __wbg_prototypesetcall_3e05eb9545565046: (a, e, t) => {
      Uint8Array.prototype.set.call(heap().subarray(a >>> 0, (a >>> 0) + e), heapObject(t));
    },
    __wbg_subarray_0f98d3fb634508ad: (a, e, t) => pushObject(heapObject(a).subarray(e >>> 0, t >>> 0)),
    __wbg_new_99cabae501c0a8a0: () => pushObject(/* @__PURE__ */ new Map()),
    __wbg_now_88621c9c9a4f3ffc: () => Date.now(),
    __wbg_static_accessor_GLOBAL_THIS_a1248013d790bf5f: () => pushObject(globalThis),
    __wbg_static_accessor_GLOBAL_f2e0f995a21329ff: () => pushObject(globalThis),
    __wbg_static_accessor_SELF_24f78b6d23f286ea: () => globalThis.self === void 0 ? 0 : pushObject(globalThis.self),
    __wbg_static_accessor_WINDOW_59fd959c540fe405: () => globalThis.window === void 0 ? 0 : pushObject(globalThis.window),
    __wbg___wbindgen_throw_81fc77679af83bc6: (p, l) => {
      throw new Error(readString6(p, l));
    },
    __wbg_Error_2e59b1b37a9a34c3: (p, l) => pushObject(new Error(readString6(p, l))),
    __wbg___wbindgen_is_object_40c5a80572e8f9d3: (id) => {
      const v = heapObject(id);
      return typeof v === "object" && v !== null;
    },
    __wbg___wbindgen_is_string_b29b5c5a8065ba1a: (id) => typeof heapObject(id) === "string",
    __wbg___wbindgen_is_function_49868bde5eb1e745: (id) => typeof heapObject(id) === "function",
    __wbg___wbindgen_is_undefined_c0cca72b82b86f4d: (id) => heapObject(id) === void 0
  };
  const instance = await WebAssembly.instantiate(module, { [IMPORT_MODULE]: imports });
  exports = instance.exports;
  return {
    exports,
    heap,
    view,
    readString: readString6,
    writeString,
    lastLength: () => lastLength,
    heapObject,
    pushObject,
    takeObject,
    callString,
    callPointer
  };
};

/** 生成 WASM 要求的那份加密凭据。 */
async function qoderRuntimeAuthFields(cred) {
  const g = await qoderGlue()
  const payload = JSON.stringify({
    uid: cred.uid,
    security_oauth_token: cred.security_oauth_token,
    organization_id: cred.organization_id ?? '',
    organization_tags: cred.organization_tags ?? [],
    data_policy_agreed: cred.data_policy_agreed === true,
  })
  const raw = g.callString(stack => {
    const ptr = g.writeString(payload)
    g.exports.generate_runtime_auth_fields(stack, ptr, g.lastLength())
  })
  return JSON.parse(raw)
}

/**
 * 构造一次加密推理请求。
 *
 * 返回 { url, headers, body }。headers 里的 Authorization 是 WASM 生成的
 * `Bearer COSY.<载荷>.<签名>`，**必须原样透传** —— 换成普通 Bearer 会 403。
 */
async function qoderPrepareInfer({ cred, host, modelKey, userText, history, isReasoning, maxTokens, tools, systemText }) {
  const g = await qoderGlue()
  const fields = await qoderRuntimeAuthFields(cred)
  const userInfo = JSON.stringify({
    uid: cred.uid,
    encrypt_user_info: fields.encrypt_user_info,
    key: fields.key,
    organization_id: cred.organization_id ?? '',
    organization_tags: cred.organization_tags ?? [],
    data_policy_agreed: cred.data_policy_agreed === true,
  })
  const context = g.callPointer(stack => {
    const machine = g.writeString(cred.machine_id ?? '')
    const machineLen = g.lastLength()
    const ver = g.writeString(QODER_COSY_VERSION)
    const verLen = g.lastLength()
    const info = g.writeString(userInfo)
    const infoLen = g.lastLength()
    const meta = g.writeString(JSON.stringify({}))
    const metaLen = g.lastLength()
    g.exports.qodercontext_new(stack, machine, machineLen, ver, verLen, info, infoLen, meta, metaLen)
  })

  const requestId = randomUUID()
  const messages = []
  for (const entry of history ?? []) {
    messages.push({
      role: entry.role,
      content: entry.content,
      ...(entry.tool_calls === undefined ? {} : { tool_calls: entry.tool_calls }),
      ...(entry.tool_call_id === undefined ? {} : { tool_call_id: entry.tool_call_id }),
    })
  }
  if (messages.length === 0) messages.push({ role: 'user', content: userText })

  const parameters = {}
  if (maxTokens !== undefined) parameters.max_tokens = maxTokens
  if (isReasoning === true) {
    parameters.reasoning_effort = 'high'
    parameters.enable_thinking = true
  }

  const payload = {
    request_id: requestId,
    request_set_id: requestId,
    chat_record_id: requestId,
    session_id: randomUUID(),
    stream: true,
    chat_task: 'FREE_INPUT',
    chat_context: {
      text: userText,
      features: [],
      extra: {
        context: [],
        modelConfig: { key: modelKey, is_reasoning: isReasoning === true },
        originalContent: userText,
      },
      chatPrompt: '',
      /**
       * ⚠️ 死字段，必须保持 null。
       *
       * Qoder 官方客户端（channel-pack `buildQoderInferPayload`）构造请求时
       * 这里**恒为 null**，WASM 侧不读它。图片真正的入口是 `messages[].content`
       * 里的 `{type:'image_url', image_url:{url}}` 多模态 part
       * （与 `model_config.format:'openai'` 一致）。
       *
       * 早期实现把图片塞进这里，图片其实也加密进了请求体（长度能对上），
       * 但上游根本不看这个字段，模型永远读不到图。
       */
      imageUrls: null,
    },
    is_reply: true,
    is_retry: false,
    source: 1,
    version: '3',
    agent_id: 'agent_common',
    task_id: 'common',
    session_type: 'qodercli',
    aliyun_user_type: '',
    model_config: {
      key: modelKey,
      display_name: '',
      model: '',
      format: 'openai',
      is_vl: true,
      is_reasoning: isReasoning === true,
      api_key: '',
      url: '',
      source: 'system',
      max_input_tokens: 200000,
    },
    custom_model: null,
    system: systemText ? [{ type: 'text', text: systemText }] : [],
    messages,
    tools: tools ?? [],
    parameters,
  }

  const result = g.callPointer(stack => {
    const h = g.writeString(host)
    const hLen = g.lastLength()
    const b = g.writeString(JSON.stringify(payload))
    const bLen = g.lastLength()
    const k = g.writeString(modelKey)
    const kLen = g.lastLength()
    const s = g.writeString('system')
    const sLen = g.lastLength()
    g.exports.qodercontext_prepareInferRequest(stack, context, h, hLen, b, bLen, k, kLen, s, sLen)
  })

  const readResultString = invoke => {
    const view = g.view()
    const stack = g.exports.__wbindgen_add_to_stack_pointer(-16)
    try {
      invoke(stack, result)
      const ptr = view.getInt32(stack + 0, true)
      const len = view.getInt32(stack + 4, true)
      return ptr ? g.readString(ptr, len) : ''
    } finally {
      g.exports.__wbindgen_add_to_stack_pointer(16)
    }
  }

  const headerMap = g.takeObject(g.exports.requestresult_headers(result))
  const headers = {}
  if (headerMap instanceof Map) {
    for (const [key, value] of headerMap) headers[String(key)] = String(value)
  }
  const rawUrl = readResultString((stack, ptr) => g.exports.requestresult_url(stack, ptr))
  return {
    // WASM 给的是不带协议的裸地址（api2.qoder.sh/...），补上 https。
    url: /^https?:\/\//i.test(rawUrl) ? rawUrl : `https://${rawUrl}`,
    headers,
    body: readResultString((stack, ptr) => g.exports.requestresult_body(stack, ptr)),
  }
}

/**
 * 解开响应信封：上游每行是 {headers, body, statusCode}，
 * 真正的 SSE 在 body 字段里（字符串或已解析对象）。
 */
function qoderUnwrapLine(payload) {
  let envelope = null
  try {
    envelope = JSON.parse(payload)
  } catch {
    return null
  }
  if (envelope?.body === undefined) return null
  return typeof envelope.body === 'string' ? envelope.body : JSON.stringify(envelope.body)
}


/**
 * Qoder 的对话流程（加密信封）。
 *
 * 和标准 OpenAI 接口的区别：
 *   ① 请求要 WASM 生成 COSY 认证头
 *   ② 响应每行是 {headers, body, statusCode} 信封，真 SSE 在 body 里
 *   ③ 业务错误（如 403 FORBIDDEN）也在 body 里，HTTP 永远是 200
 */
async function* runQoderChat({ options, channel, model, cred, signal, trace, store, account, ctx }) {
  /**
   * 老凭据兜底：`uid` 缺失时现场补一次。
   *
   * 为什么需要：`uid` 是加密推理签名的必填字段，缺了 WASM 直接抛
   *   Invalid user info: missing field `uid`
   * 而修复前的登录流程只从 userinfo 取了 `name`、把 `id`（= uid）扔了，
   * 所以**修复前登录的国际版账号**凭据里永远没有 uid —— 改登录代码救不了
   * 这些已存在的账号，它们不会重新登录一次。
   *
   * 这里在真正构造请求前补：问一次 userinfo（普通 REST，很便宜），拿到就
   * 写回凭据并落盘，下次直接用。拿不到就原样继续，让上游自己报错 ——
   * 不在这里抛，免得把「网络抖一下」变成「这个账号彻底不可用」。
   */
  if (
    channel.encryptedInfer === true &&
    (channel.id === 'qoder' || channel.id === 'qodercn') &&
    cred !== null &&
    typeof cred === 'object' &&
    (typeof cred.uid !== 'string' || cred.uid === '')
  ) {
    try {
      const openApiBase = channel.id === 'qodercn' ? 'https://openapi.qoder.com.cn' : 'https://openapi.qoder.sh'
      const token = cred.security_oauth_token ?? cred.access_token ?? ''
      const info = await fetchQoderNickname(openApiBase, String(token))
      if (info !== null && typeof info.uid === 'string' && info.uid !== '') {
        cred.uid = info.uid
        if (account !== null && typeof account?.id === 'string' && account.credentialRef !== undefined) {
          try {
            const raw = await ctx.credentials.resolve(account.credentialRef)
            const stored = typeof raw?.value === 'string' && raw.value !== '' ? JSON.parse(raw.value) : {}
            if (typeof stored?.uid !== 'string' || stored.uid === '') {
              stored.uid = info.uid
              await ctx.credentials.set(account.credentialRef, JSON.stringify(stored))
            }
          } catch {
            /* 落盘失败不影响本轮请求 */
          }
        }
      }
    } catch {
      /* 补 uid 失败就照原样走，让上游报真实错误 */
    }
  }
  const host = channel.baseUrl.replace(/^https?:\/\//, '')
  const messages = await toChatMessages(options, ctx, signal)
  const systemText = messages
    .filter(m => m.role === 'system')
    .map(m => (typeof m.content === 'string' ? m.content : ''))
    .filter(Boolean)
    .join('\n\n')
  /**
   * 历史消息序列化。
   *
   * ⚠️ 图片**不能**走 `chat_context.imageUrls` —— 那是死字段：
   * Qoder 官方客户端构造请求时它恒为 `null`（见 channel-pack 的
   * `buildQoderInferPayload`，`imageUrls: null` 写死），WASM 也不读它。
   *
   * 图片真正的入口是 `messages[].content` 里的 OpenAI 多模态 part：
   * `{type:'image_url', image_url:{url:'data:<mime>;base64,<b64>'}}`，
   * 与 `model_config.format:'openai'` 一致。
   *
   * 所以这里**保留数组形态**的 content（含 image_url part），只有纯文本
   * 才压成字符串 —— 早期版本把数组一律 JSON.stringify，图片会变成一大段
   * base64 垃圾文本，模型自然看不到图。
   */
  const history = messages
    .filter(m => m.role !== 'system')
    .map(m => {
      const content = m.content
      const hasImagePart =
        Array.isArray(content) &&
        content.some(part => part?.type === 'image_url' && typeof part.image_url?.url === 'string' && part.image_url.url !== '')
      let wireContent
      if (typeof content === 'string') {
        wireContent = content
      } else if (hasImagePart) {
        // 多模态：原样保留 parts 数组，图片 base64 内联在 image_url.url
        wireContent = content.filter(part => {
          if (part?.type === 'image_url') return typeof part.image_url?.url === 'string' && part.image_url.url !== ''
          return part?.type === 'text'
        })
      } else {
        wireContent = JSON.stringify(content ?? '')
      }
      return {
        role: m.role === 'assistant' ? 'assistant' : 'user',
        content: wireContent,
        ...(m.tool_calls === undefined ? {} : { tool_calls: m.tool_calls }),
        ...(m.tool_call_id === undefined ? {} : { tool_call_id: m.tool_call_id }),
      }
    })
  /**
   * 用户本轮文本。
   *
   * 优先取纯文本 part（而不是整段 JSON）——`chat_context.text` 是模型
   * 真正读到的提示词，塞进去 `[{"type":"text",...}]` 这种壳没有意义。
   */
  const lastMessage = messages.filter(m => m.role !== 'system').pop()
  let userText = ''
  if (lastMessage !== undefined) {
    if (typeof lastMessage.content === 'string') {
      userText = lastMessage.content
    } else if (Array.isArray(lastMessage.content)) {
      userText = lastMessage.content
        .filter(part => part?.type === 'text' && typeof part.text === 'string')
        .map(part => part.text)
        .join('\n')
      if (userText === '') userText = JSON.stringify(lastMessage.content ?? '')
    }
  }

  let prepared
  try {
    prepared = await qoderPrepareInfer({
      cred,
      host,
      modelKey: model,
      userText,
      history,
      isReasoning: options.reasoningEffort !== undefined && options.reasoningEffort !== 'none',
      maxTokens: options.maxTokens,
      tools: toToolDefs(options.tools) ?? [],
      systemText,
    })
  } catch (error) {
    yield finishError(`Qoder 加密请求构造失败：${String(error?.message ?? error)}`, 'SERVER')
    return
  }

  trace?.request?.({ url: prepared.url, model })

  /**
   * 对话网关地址修正。
   *
   * WASM 的 `prepareInferRequest` 会把 host 统一改写成 `openapi.<域名>` ——
   * 对国际版（api2.qoder.sh → openapi.qoder.sh）是对的，但**中国版不对**：
   * 它的对话网关在 `gateway.qoder.com.cn`，而 `openapi.qoder.com.cn` 上
   * 没有 `/algo/...` 这条路由，返回的是**空 body 的 404**。
   *
   * 实测（2026-11-14）：
   *   gateway.qoder.com.cn/algo/api/v2/service/pro/sse/...  → 200
   *   openapi.qoder.com.cn 同一路径                          → 404（空）
   *
   * 只改对话这一处：签到用的 `/sash/api/...` 在 openapi 上是好的，
   * 整体替换域名会把签到也弄坏。
   */
  const chatUrl =
    channel.id === 'qodercn' && prepared.url.includes('//openapi.qoder.com.cn/')
      ? prepared.url.replace('//openapi.qoder.com.cn/', '//gateway.qoder.com.cn/')
      : prepared.url

  let response
  try {
    response = await fastFetch(chatUrl, {
      method: 'POST',
      headers: { ...prepared.headers },
      body: prepared.body,
      signal,
      timeoutMs: 300000,
    })
  } catch (error) {
    yield finishError(`请求失败：${String(error?.message ?? error)}`, 'TRANSPORT')
    return
  }

  if (!response.ok || !response.body) {
    const detail = await response.text().catch(() => '')
    // 401/403 是当前账号凭证被拒：记一笔，换账号重试时才绕得开它。
    if ((response.status === 401 || response.status === 403) && account) {
      store.markQuota(channel.id, Date.now() + 60 * 60 * 1000, 'restricted', account.id)
    }
    yield finishError(`上游 ${response.status}：${detail.slice(0, 300)}`, `HTTP_${response.status}`)
    return
  }

  // fastFetch 不支持流式读，这里退化成整体读取后再逐行解析。
  // 对话场景下可接受（响应本身是 SSE 文本，一次读完再喂给解析器）。
  const raw = await response.text()
  // 新格式块状态：内核累加器只认 block-start/block-end/delta，
  // 不认裸的 {type:'reasoning'} / {type:'text'}（会抛 unreachable variant）。
  let reasoningIndex = -1
  let textIndex = -1
  let nextIndex = 0
  let reasoningAcc = ''
  let textAcc = ''
  let usage = null
  const toolSlots = new Map()
  for (const line of raw.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed.startsWith('data:')) continue
    const payload = trimmed.slice(5).trim()
    if (payload === '' || payload === '[DONE]') continue
    const inner = qoderUnwrapLine(payload)
    if (inner === null) continue
    let chunk = null
    try {
      chunk = JSON.parse(inner)
    } catch {
      continue
    }
    /**
     * 业务错误的识别 —— 有两层，缺一层就会漏。
     *
     * ① 外层信封带 `statusCodeValue`（403 FORBIDDEN 之类）；
     * ② 内层 body 里还有自己的业务码 `code`：
     *        110 Billing daily count exceeded
     *        112 FORBIDDEN（缺订阅）
     *        105 Login expired
     *
     * ⚠️ `qoderUnwrapLine` 只返回内层 body，**外层 statusCodeValue 被丢掉了**，
     * 所以老代码只检查 ① 时，内层 `{code:"110"}` 这种会被当成普通帧：
     * 它没有 `choices`，于是 continue 掉，最后只剩「没有返回内容」——
     * 用户完全看不出是额度用完了。
     */
    const innerCode = chunk?.code === undefined ? undefined : String(chunk.code)
    const innerFailed =
      innerCode !== undefined &&
      innerCode !== '0' &&
      innerCode !== '' &&
      chunk?.choices === undefined
    if ((chunk?.statusCodeValue !== undefined && chunk.statusCodeValue >= 400) || innerFailed) {
      let hint = ''
      try {
        hint = JSON.parse(chunk.message ?? '{}')?.pricingUrl ?? chunk.message ?? ''
      } catch {
        hint = String(chunk.message ?? '')
      }
      // 把上游英文码翻成人话，用户才知道下一步该干什么。
      const friendly =
        innerCode === '110'
          ? '今日额度已用完（Billing daily count exceeded），明天再来'
          : innerCode === '112'
            ? `账号无权使用这个模型（${String(hint).slice(0, 120)}）`
            : innerCode === '105'
              ? '登录已过期，请重新登录该渠道'
              : `该账号无权使用（${chunk?.statusCodeValue ?? innerCode}）：${String(hint).slice(0, 160)}`
      yield finishError(friendly, innerCode === '110' ? 'QUOTA_EXCEEDED' : 'AUTH')
      return
    }
    const delta = chunk?.choices?.[0]?.delta
    if (delta === undefined) continue
    if (typeof delta.reasoning_content === 'string' && delta.reasoning_content !== '') {
      if (reasoningIndex < 0) {
        reasoningIndex = nextIndex++
        yield { type: 'block-start', index: reasoningIndex, blockType: 'reasoning' }
      }
      reasoningAcc += delta.reasoning_content
      yield { type: 'reasoning-delta', index: reasoningIndex, text: delta.reasoning_content }
    }
    if (typeof delta.content === 'string' && delta.content !== '') {
      if (textIndex < 0) {
        textIndex = nextIndex++
        yield { type: 'block-start', index: textIndex, blockType: 'text' }
      }
      textAcc += delta.content
      yield { type: 'text-delta', index: textIndex, text: delta.content }
    }
    if (Array.isArray(delta.tool_calls) && delta.tool_calls.length > 0) {
      for (const call of delta.tool_calls) {
        const key = call.index ?? call.id ?? toolSlots.size
        let slot = toolSlots.get(key)
        if (slot === undefined) {
          slot = { index: nextIndex++, id: String(call.id ?? ''), name: '', args: '' }
          toolSlots.set(key, slot)
          yield { type: 'block-start', index: slot.index, blockType: 'tool-call' }
        }
        if (call.id) slot.id = String(call.id)
        const name = call.function?.name ?? call.function_call?.name
        if (typeof name === 'string' && name !== '') slot.name = name
        const piece = call.function?.arguments ?? call.function_call?.arguments ?? call.arguments ?? ''
        if (typeof piece === 'string' && piece !== '') {
          slot.args += piece
          yield { type: 'tool-call-delta', index: slot.index, id: slot.id, argumentsDelta: piece }
        }
      }
    }
    const u = chunk.usage
    if (u !== undefined && u !== null) {
      // DSH 语义（内核 normalizeUsage）：inputTokens 是「未命中缓存的输入」，
      // 命中部分单独记 cacheReadTokens，totalTokens 为真实总计。
      // 只传 cacheReadTokens 不传 totalTokens 会被整条丢弃，所以三个一起给。
      const promptTotal = Number(u.prompt_tokens ?? u.input_tokens ?? 0)
      const output = Number(u.completion_tokens ?? u.output_tokens ?? 0)
      const cached = Math.min(Math.max(0, cacheReadTokensOf(u)), Math.max(0, promptTotal))
      usage = {
        inputTokens: Math.max(0, promptTotal - cached),
        outputTokens: output,
        cacheReadTokens: cached,
        totalTokens: promptTotal + output,
      }
    }
  }
  // 正常收尾：先闭合所有已开始的块，再发 finish。
  // 内核靠 finish 判定这一轮结束；不发 finish，运行会一直悬在「进行中」。
  if (reasoningIndex >= 0) {
    yield { type: 'block-end', index: reasoningIndex, block: { type: 'reasoning', text: reasoningAcc } }
  }
  if (textIndex >= 0) {
    yield { type: 'block-end', index: textIndex, block: { type: 'text', text: textAcc } }
  }
  for (const slot of toolSlots.values()) {
    yield {
      type: 'block-end',
      index: slot.index,
      block: { type: 'tool-call', id: slot.id, name: slot.name, arguments: slot.args === '' ? '{}' : slot.args },
    }
  }
  if (usage) yield { type: 'usage', usage }
  yield { type: 'finish', reason: { kind: 'stop' } }
}

/* ── 模型能力表 ──────────────────────────────────────────────────────────
 *
 * 内核的 LlmModelInfo 只认 provider/id/name/description/inputModalities，
 * 没有价格也没有「能不能看图」的展示位。所以这两样只能挤进 name/description：
 *
 *   模型选择器里显示的就是 model.name 这一行（dsh-client-ui-model-selection
 *   的 currentChoice.model.name），所以倍率和眼镜都得拼在这里。
 *
 * store.modelCaps[channelId][modelId] = { vision, cost, costText, contextWindow }
 * 由「拉取模型」写入，也允许预设里静态声明。缺失就当成纯文本、无倍率。
 */

/**
 * 视觉标识。
 *
 * 模型选择器那一行由 dsh-client-ui-model-selection 渲染成**纯文本**
 * （currentChoice.model.name 当文本节点用），既插不进 SVG，也没法用 CSS
 * 管样式。所以只能从字符本身下手：
 *
 *   U+1F441 👁 属于 Emoji_Presentation，系统默认按**彩色 emoji** 画。
 *   后面跟一个 U+FE0E（VS15，文字型变体选择符）是在纯文本里唯一能
 *   要求「按文字渲染」的办法，那样它才会跟旁边文字同色。
 *
 * 设置页那边是自绘 DOM，额外加了 grayscale 兜底（有些 Android 字体
 * 会忽略 FE0E）。两处形状一致，颜色都不带彩。
 */
const VISION_MARK = '\u{1F441}\uFE0E'

/** 裸眼睛（无变体符）：用来判断字符串里是否已经有标识。 */
const BARE_EYE = '\u{1F441}'

/** 更早版本用的眼镜图标：老 store 里存过的名字可能还带着它。 */
const LEGACY_EYE = '\u{1F453}'

/**
 * 倍率怎么念。
 *   null / undefined  → 不显示（上游没说）
 *   0                 → 免费
 *   数字              → ×0.01 这种
 */
function costTextOf(cost) {
  if (cost === null || cost === undefined) return ''
  const n = Number(cost)
  if (!Number.isFinite(n)) return ''
  if (n === 0) return '免费'
  // 太小的倍率不用科学计数法，保留足够小数位让人看清差别。
  const fixed = n >= 1 ? String(Number(n.toFixed(2))) : String(Number(n.toFixed(4)))
  return `×${fixed}`
}

/**
 * 在模型名后面拼上「倍率」和「眼镜」。
 *
 * 顺序固定：名字 → 倍率 → 眼镜。中间用空格分隔，模型选择器直接显示这一串。
 * 已经拼过的（name 里含眼镜或倍率）不再重复拼 —— 有些调用方会把同一个
 * name 反复传回来。
 */
function decorateModelName(name, caps) {
  // 先把历史上可能残留的标识统一成现在这一种：
  // 老的眼镜 👓 换掉，裸 emoji 补上变体符。不这么做的话，改名之后
  // 已经存进 store 的老名字会一直带着旧图标。
  let base = String(name ?? '')
  if (base === '') return base
  if (base.includes(LEGACY_EYE)) base = base.split(LEGACY_EYE).join(VISION_MARK)
  // 裸 👁 后面没跟 FE0E 的，补上。（FE0F 是 emoji 型，也要换掉）
  base = base.replace(/\u{1F441}[\uFE0E\uFE0F]?/gu, VISION_MARK)
  if (base.includes(VISION_MARK)) return base
  const bits = [base]
  const cost = costTextOf(caps?.cost)
  if (cost !== '' && !/×\d|免费/.test(base)) bits.push(cost)
  if (caps?.vision === true) bits.push(VISION_MARK)
  return bits.join(' ')
}

/** 从上游各种奇怪的模型条目里，把能力字段挖出来。 */
function readModelCaps(raw) {
  if (raw === null || typeof raw !== 'object') return null
  const caps = {}
  // vision：不同平台叫法不同，能认的都认。
  const vision =
    raw.supportsImage ?? raw.supports_image ?? raw.vision ?? raw.supportsVision ?? raw.multimodal
  if (typeof vision === 'boolean') caps.vision = vision
  // 价格：LobsterAI 用 costMultiplier，其他常见 inputPrice / price。
  const cost =
    raw.costMultiplier ?? raw.cost_multiplier ?? raw.priceMultiplier ?? raw.price ?? raw.inputPrice
  if (typeof cost === 'number' && Number.isFinite(cost)) caps.cost = cost
  const ctx = raw.contextWindow ?? raw.context_window ?? raw.context ?? raw.maxContextTokens
  if (typeof ctx === 'number' && Number.isFinite(ctx) && ctx > 0) caps.contextWindow = ctx
  return Object.keys(caps).length > 0 ? caps : null
}

/** 把上游 "x0.15" 这种字符串倍率解析成数字；解析不了返回 undefined。 */
function parseCreditMultiplier(value) {
  if (typeof value !== 'string') return undefined
  const match = /x\s*([0-9]*\.?[0-9]+)/iu.exec(value)
  if (match === null) return undefined
  const parsed = Number(match[1])
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined
}

/**
 * 预设渠道的初始能力表。
 *
 * 拉取模型会把真实能力写进 store；但在用户点「拉取模型」之前，模型选择器
 * 也得能显示眼镜和倍率。这里放一份已知的初始值，只对没拉取过的渠道生效。
 *
 * LobsterAI 的数据来自上游 /api/models/available 的 supportsImage / costMultiplier
 * 字段（2026-11-11 实测，四个视觉模型已用四色圆图验过识图正确）。
 */
const PRESET_MODEL_CAPS = {
  // OpenCode 的能力来自上游 /v1/models：cost.text.input.price 是价格，
  // modalities.input 里有 image 就是视觉模型，limit.context 是上下文长度。
  opencode: {
    'big-pickle': { cost: 0, contextWindow: 200000 },
    'mimo-v2.6-flash-free': { cost: 0, contextWindow: 200000 },
    'deepseek-v4.1-flash-free': { cost: 0, contextWindow: 200000 },
    'glm-5.3-flash-free': { cost: 0, contextWindow: 200000 },
    'claude-fable-5': { cost: 10, contextWindow: 1000000 },
    'claude-fable-5-1': { cost: 10, contextWindow: 1000000 },
    'claude-haiku-4-5': { cost: 1, contextWindow: 200000 },
    'claude-haiku-5-5': { cost: 0.1, contextWindow: 1000000 },
    'claude-opus-4-5': { cost: 5, contextWindow: 200000 },
    'claude-opus-4-6': { cost: 5, contextWindow: 1000000 },
    'claude-opus-4-7': { cost: 5, contextWindow: 1000000 },
    'claude-opus-4-8': { cost: 5, contextWindow: 1000000 },
    'claude-opus-5': { cost: 5, contextWindow: 1000000 },
    'claude-opus-5-5': { cost: 4, contextWindow: 1000000 },
    'claude-sonnet-4-5': { cost: 3, contextWindow: 1000000 },
    'claude-sonnet-4-6': { cost: 3, contextWindow: 1000000 },
    'claude-sonnet-5': { cost: 2, contextWindow: 1000000 },
    'claude-sonnet-5-5': { cost: 2, contextWindow: 1000000 },
    'deepseek-v4.1-flash': { cost: 0.3, contextWindow: 1000000 },
    'deepseek-v4-pro': { cost: 1.74, contextWindow: 1000000 },
    'gemini-3.5-flash': { cost: 1.5, contextWindow: 1048576 },
    'gemini-3.5-flash-lite': { cost: 0.3, contextWindow: 1048576 },
    'gemini-3.6-flash': { cost: 0.75, contextWindow: 1048576 },
    'gemini-3.7-flash': { cost: 0.75, contextWindow: 1048576 },
    'gemini-3.8-flash': { cost: 0.75, contextWindow: 1048576 },
    'gemini-4-argon': { cost: 2, contextWindow: 1048576 },
    'glm-5': { cost: 1, contextWindow: 204800 },
    'glm-5.1': { cost: 1.4, contextWindow: 204800 },
    'glm-5.2': { cost: 1.4, contextWindow: 1000000 },
    'glm-5.3': { cost: 1.4, contextWindow: 1000000 },
    'glm-5.3-flash': { cost: 0.15, contextWindow: 1000000 },
    'gpt-5': { cost: 1.07, contextWindow: 400000 },
    'gpt-5-codex': { cost: 1.07, contextWindow: 400000 },
    'gpt-5-nano': { cost: 0.05, contextWindow: 400000 },
    'gpt-5.1': { cost: 1.07, contextWindow: 400000 },
    'gpt-5.1-codex': { cost: 1.07, contextWindow: 400000 },
    'gpt-5.1-codex-max': { cost: 1.25, contextWindow: 400000 },
    'gpt-5.1-codex-mini': { cost: 0.25, contextWindow: 400000 },
    'gpt-5.2': { cost: 1.75, contextWindow: 400000 },
    'gpt-5.2-codex': { cost: 1.75, contextWindow: 400000 },
    'gpt-5.3-codex': { cost: 1.75, contextWindow: 400000 },
    'gpt-5.3-codex-spark': { cost: 1.75, contextWindow: 128000 },
    'gpt-5.4': { cost: 2.5, contextWindow: 1050000 },
    'gpt-5.4-mini': { cost: 0.75, contextWindow: 400000 },
    'gpt-5.4-nano': { cost: 0.2, contextWindow: 400000 },
    'gpt-5.4-pro': { cost: 30, contextWindow: 1050000 },
    'gpt-5.5': { cost: 5, contextWindow: 1050000 },
    'gpt-5.5-pro': { cost: 30, contextWindow: 1050000 },
    'gpt-5.6-luna': { cost: 0.2, contextWindow: 1050000 },
    'gpt-5.6-sol': { cost: 4, contextWindow: 1050000 },
    'gpt-6-astra': { cost: 10, contextWindow: 1050000 },
    'gpt-6-sol': { cost: 2, contextWindow: 1050000 },
    'gpt-6.1-sol': { cost: 2, contextWindow: 1050000 },
    'gpt-6-luna': { cost: 0.1, contextWindow: 1050000 },
    'gpt-5.6-terra': { cost: 2, contextWindow: 1050000 },
    'grok-4.5': { cost: 2, contextWindow: 500000 },
    'grok-4.6': { cost: 2, contextWindow: 500000 },
    'grok-4.7': { cost: 2, contextWindow: 500000 },
    'grok-build-0.1': { cost: 1, contextWindow: 256000 },
    'kimi-k2.5': { cost: 0.6, contextWindow: 262144 },
    'kimi-k2.6': { cost: 0.95, contextWindow: 262144 },
    'kimi-k2.7-code': { cost: 0.95, contextWindow: 262144 },
    'kimi-k3': { cost: 3, contextWindow: 1048576 },
    'minimax-m2.5': { cost: 0.3, contextWindow: 204800 },
    'minimax-m2.7': { cost: 0.3, contextWindow: 204800 },
    'minimax-m3': { cost: 0.3, contextWindow: 512000 },
    'muse-spark-1.2': { cost: 1.25, contextWindow: 1048576 },
    'muse-spark-1.3': { cost: 1.25, contextWindow: 1048576 },
    'muse-wonder-1.0': { cost: 4, contextWindow: 1048576 },
    'mistral-large-4': { cost: 0.68, contextWindow: 524288 },
    'qwen3.5-plus': { cost: 0.2, contextWindow: 262144 },
    'qwen3.6-plus': { cost: 0.5, contextWindow: 262144 },
    'qwen3.8-flash': { cost: 0.15, contextWindow: 1000000 },
    'qwen3.8-max': { cost: 2, contextWindow: 262144 },
    'longcat-2.5-free': { vision: true, cost: 0, contextWindow: 1000000 },
    'iceman-free': { cost: 0, contextWindow: 262144 },
    'inkling-2-small-free': { vision: true, cost: 0, contextWindow: 1048576 },
    'beam-free': { cost: 0, contextWindow: 1048576 },
    'flint-40b-free': { cost: 0, contextWindow: 262144 },
    'nemotron-3.5-super-vl-free': { cost: 0, contextWindow: 1048576 },
    'nemotron-3.5-lightning-free': { cost: 0, contextWindow: 262144 },
    'muse-ember-1.0': { cost: 0.1, contextWindow: 1048576 },
    'claude-fable-5-2': { cost: 8, contextWindow: 1000000 },
    'minimax-m3.1-flash-free': { cost: 0, contextWindow: 1000000 },
    'gemini-4-carbon': { cost: 2, contextWindow: 1048576 },
    'gemini-4-hydrogen': { cost: 1.5, contextWindow: 1048576 },
  },

  // Qoder 的模型表和倍率来自 dsh-our-free-model 的客户端实测表
  // （它注明「逐条对照本机 catalog-v6 实测 2026-09-21」）。
  // 注意：这里的倍率是 priceFactor，不是我们自己的计价。
  qoder: {
    'auto': { vision: true, cost: 0.5, contextWindow: 200000 },
    'ultimate': { vision: true, cost: 2, contextWindow: 1000000 },
    'performance': { vision: true, cost: 1.1, contextWindow: 1000000 },
    'efficient': { vision: true, cost: 0.3, contextWindow: 1000000 },
    'smodel': { vision: true, cost: 8, contextWindow: 1000000 },
    'cmodel': { vision: true, cost: 4, contextWindow: 1000000 },
    'qmodel_38max': { vision: true, cost: 0.2, contextWindow: 1000000 },
    'qfmodel': { vision: true, cost: 0, contextWindow: 1000000 },
    'qmodel_latest': { vision: true, cost: 0.1, contextWindow: 1000000 },
    'qmodel': { vision: true, cost: 0.04, contextWindow: 1000000 },
    'kmodel_latest': { vision: true, cost: 1.4, contextWindow: 1000000 },
    'kmodel': { vision: true, cost: 0.8, contextWindow: 1000000 },
    'gmodel': { vision: true, cost: 0.8, contextWindow: 1000000 },
    'gfmodel': { vision: true, cost: 0.1, contextWindow: 1000000 },
    'dmodel': { vision: true, cost: 0.5, contextWindow: 1000000 },
    'dfmodel': { vision: true, cost: 0.1, contextWindow: 1000000 },
    'mmodel': { vision: true, cost: 0.2, contextWindow: 1000000 },
  },
  qodercn: {
    // 2026-11-28 实测：调 /algo/api/v2/model/list?Encode=1（WASM 签名）拿远端 chat 目录，
    // 13 条显示名/倍率与官方客户端逐条一致。旧表倍率曾漂移（auto 0.5→实测 0.3、
    // qmodel_latest 0.1→0.4、kmodel_latest 1.4→1.0），已按远端校正。
    // qmodel/q37fmodel/gm51model 不在远端目录但实测仍可对话，保留（倍率沿用旧值）。
    'auto': { vision: true, cost: 0.3, contextWindow: 200000 },
    'qmodel_latest': { vision: true, cost: 0.4, contextWindow: 1000000 },  // Qwen4-Max
    'qmodel_38max': { vision: true, cost: 0.5, contextWindow: 1000000 },
    'qfmodel': { vision: true, cost: 0.1, contextWindow: 1000000 },
    'dmodel': { vision: true, cost: 0.5, contextWindow: 1000000 },
    'dfmodel': { vision: true, cost: 0.1, contextWindow: 1000000 },
    'gmodel_latest': { vision: true, cost: 0.8, contextWindow: 1000000 },  // GLM-5.4（远端新增）
    'gmodel': { vision: true, cost: 0.8, contextWindow: 1000000 },
    'gfmodel': { vision: true, cost: 0.1, contextWindow: 1000000 },
    'kmodel_latest': { vision: true, cost: 1.0, contextWindow: 1000000 },
    'kmodel': { vision: true, cost: 0.8, contextWindow: 1000000 },
    'jmodel': { vision: true, cost: 0.3, contextWindow: 1000000 },        // Step-5-Preview（远端新增）
    'mmodel': { vision: true, cost: 0.1, contextWindow: 1000000 },        // MiniMax-M3.1-Flash
    // 远端已下架但实测仍可对话，保留：
    'qmodel': { vision: true, cost: 0.04, contextWindow: 1000000 },
    'q37fmodel': { vision: true, cost: 0.1, contextWindow: 1000000 },
    'gm51model': { vision: true, cost: 0.6, contextWindow: 1000000 },
  },
  lobsterai: {
    'kimi-k3': { vision: true, cost: 1.35 },
    'kimi-k3.1-pro': { vision: true, cost: 0.88 },
    'kimi-k3.1-pro-highspeed': { vision: true, cost: 1.16 },
    'kimi-k2.8-preview': { vision: true, cost: 0.73 },
    'deepseek-v4-flash-vision-exp': { vision: true, cost: 0.1 },
    'deepseek-v4-flash': { vision: false, cost: 0.1 },
    'deepseek-v4-pro': { vision: false, cost: 0.52 },
    'deepseek-flash': { vision: true, cost: 0.1 },
    'glm-5.3': { vision: false, cost: 1.08 },
    'glm-5.3-flash': { vision: true, cost: 0.06 },
    'glm-5.3-flashx': { vision: true, cost: 0.15 },
    'glm-5.2': { vision: false, cost: 1.08 },
    'qwen3.8-max': { vision: true, cost: 0.91 },
    'qwen3.8-flash': { vision: true, cost: 0.06 },
    'qwen3.8-omni-flash': { vision: true, cost: 0.06 },
    'qwen3.7-max': { vision: false, cost: 1.33 },
    'qwen3.7-plus': { vision: true, cost: 0.53 },
    'MiniMax-M3': { vision: true, cost: 0.24 },
    'MiniMax-M3.1-Flash': { vision: true, cost: 0.11 },
    'doubao-seed-2-1-pro-260915': { vision: true, cost: 0.68 },
  },
  // TRAE 的视觉能力由拉取时从上游 display_config.multimodal 读出并覆盖这里，
  // 下面这份只是「还没拉取过」时的初始值。实测覆盖率 27/40。
  trae: {
    'DeepSeek-V4-Flash-Official': { contextWindow: 200000 },
    'Doubao-Seed-2.1-Pro': { contextWindow: 200000 },
    'seed-code-pro-0430': { contextWindow: 200000 },
    'Doubao-Seed-2.1-Turbo': { contextWindow: 200000 },
    'Doubao-Seed-2.0-Code': { contextWindow: 200000 },
    'glm-5.2': { contextWindow: 200000 },
    'glm-5-turbo': { contextWindow: 200000 },
    'glm-5': { contextWindow: 200000 },
    'DeepSeek-V4-Pro': { contextWindow: 200000 },
    'DeepSeek-V4-Flash': { contextWindow: 200000 },
    'kimi-k3': { contextWindow: 200000 },
    'kimi-k2.7-code': { contextWindow: 200000 },
    'kimi-k2.6': { contextWindow: 200000 },
    'minimax-m3': { contextWindow: 200000 },
    'qwen-3.7-plus': { contextWindow: 200000 },
    'sagitta': { contextWindow: 200000 },
    'aquila': { contextWindow: 200000 },
  },

  // ── 以下按已实测数据 + 公开规律补齐 ──
  //
  // 判定依据只有两条，不做别的猜测：
  //   ① 本插件实测过的上游字段（LobsterAI supportsImage、TRAE multimodal）
  //   ② 公开可查的命名规律：「-v」/「-vision」/「-omni」是视觉档，
  //      同族非 v 版本不支持。已在 TRAE 实测交叉验证：
  //         glm-5v-turbo multimodal=true
  //         glm-5 / glm-5.1 / glm-5.2 multimodal=false
  //   ③ Gemini 全系原生多模态
  //
  // 拿不准的一律**不标** —— 标错了用户会以为能传图，传上去直接报错。

  buddy: {
    // WorkBuddy 国内版：2026-11-18 真机拉取 /v3/config 实测（cli agent 16 个
    // 全量，含 vision/credits 倍率/上下文）。上游 16 个模型**全部** supportsImages
    // =true，所以这里全部标 vision（旧推测表里 hy3/glm-5.1/deepseek-v4 不做图
    // 的结论不适用于国内版 catalog）。拉取成功后会被实时数据覆盖。
    auto: { vision: true, contextWindow: 256000 },
    hy4std: { vision: true, cost: 0.29, contextWindow: 300000 },
    'hy4flash-free': { vision: true, cost: 0, contextWindow: 300000 },
    hy4flash: { vision: true, cost: 0.03, contextWindow: 300000 },
    'deepseek-v4.1-flash': { vision: true, cost: 0.11, contextWindow: 300000 },
    'glm-5.3': { vision: true, cost: 0.69, contextWindow: 300000 },
    'glm-5.3-flash': { vision: true, cost: 0.08, contextWindow: 300000 },
    'glm-5.2': { vision: true, cost: 0.79, contextWindow: 300000 },
    'space-bunny': { vision: true, cost: 0.08, contextWindow: 1000000 },
    'minimax-m3.1-flash': { vision: true, cost: 0.08, contextWindow: 300000 },
    'kimi-k3.1-pro': { vision: true, cost: 0.97, contextWindow: 300000 },
    'kimi-k3-1': { vision: true, cost: 1.62, contextWindow: 300000 },
    'kimi-k2.8-preview': { vision: true, cost: 0.77, contextWindow: 300000 },
    'deepseek-v4-pro': { vision: true, cost: 0.51, contextWindow: 300000 },
    'step-5-preview': { vision: true, cost: 0.33, contextWindow: 300000 },
    'mimo-v2.6-pro': { vision: true, cost: 0.13, contextWindow: 300000 },
  },
  // workbuddy：2026-11-18 真机拉取 /v3/config 实测（cli agent 23 个全量，
  // 含 vision 与真实上下文）。拉取成功后会被实时数据覆盖，这里是刷新前的初始值。
  workbuddy: {
    'default-model': { vision: true, cost: 0.15, contextWindow: 176000 },
    'max-model': { vision: true, cost: 1.33, contextWindow: 272000 },
    'hy4std': { vision: true, cost: 0.29, contextWindow: 300000 },
    'hy4flash': { vision: true, cost: 0.03, contextWindow: 300000 },
    'hy4flash-free': { vision: true, cost: 0, contextWindow: 300000 },
    'deepseek-v4.1-flash-sg': { vision: true, cost: 0.11, contextWindow: 300000 },
    'gpt-6-astra': { vision: true, cost: 6.67, contextWindow: 272000 },
    'gpt-6.1-sol': { vision: true, cost: 1.33, contextWindow: 272000 },
    'gpt-6-sol': { vision: true, cost: 1.33, contextWindow: 272000 },
    'gpt-6-luna': { vision: true, cost: 0.07, contextWindow: 272000 },
    'gpt-5.6-sol': { vision: true, cost: 3.47, contextWindow: 272000 },
    'gpt-5.6-terra': { vision: true, cost: 1.39, contextWindow: 272000 },
    'gpt-5.6-luna': { vision: true, cost: 0.14, contextWindow: 272000 },
    'grok-4.7': { vision: true, cost: 1.9, contextWindow: 200000 },
    'gemini-3.8-flash': { vision: true, cost: 0.95, contextWindow: 300000 },
    'gemini-4-carbon': { vision: true, cost: 2.04, contextWindow: 1000000 },
    'gemini-4-argon': { vision: true, cost: 2.04, contextWindow: 1000000 },
    'glm-5.3': { vision: true, cost: 0.69, contextWindow: 300000 },
    'glm-5.3-flash': { vision: true, cost: 0.08, contextWindow: 300000 },
    'kimi-k3.1-pro': { vision: true, cost: 0.97, contextWindow: 300000 },
    'kimi-k3.1-pro-highspeed': { vision: true, cost: 1.56, contextWindow: 300000 },
    'kimi-k3': { vision: true, cost: 1.62, contextWindow: 300000 },
    'minimax-m3.1-flash': { vision: true, cost: 0.08, contextWindow: 300000 },
  },
  loomy: {
    'MiniMax-M3': { vision: true },
    'Kimi-k2.6': { vision: true },
    'qwen-3.8-max': { vision: true },
    'qwen3.8-flash': { vision: true },
    'GLM-5.3-Flash': { vision: true },
    'deepseek-v4-flash-0731': { vision: false },
    // 讯飞星火 / 小米 mimo：这两代都还不支持图片输入。
    'spark-x': { vision: false },
    'mimo-v2.5': { vision: false },
  },
  raccoon: {
    'sn-kimi-k3': { vision: true },
    'sn-glm-5-3-flash': { vision: true },
    'sn-glm-5-3': { vision: false },
    'sn-deepseek-v4-1-flash': { vision: false },
    'sn-sensenova-6-8-flash': { vision: false },
    'sn-sensenova-6-8-flash-lite': { vision: false },
  },
  minimax: {
    'MiniMax-M3': { vision: true },
    'MiniMax-M3.1-Flash-Preview': { vision: true },
    'MiniMax-M2.7': { vision: false },
    'MiniMax-M2.7-highspeed': { vision: false },
  },
  zcode: {
    'GLM-5.3-Flash': { vision: true },
    'GLM-5.3': { vision: false },
  },
  gemini: {
    // Gemini 全系原生多模态。
    'gemini-3.8-flash': { vision: true },
  },
  // qoder / qodercn / cline 的模型是平台私有代号（qmodel_38max 等），
  // 无法从名字判断能力，也不对外公布，一律不标 —— 宁可不显示，也不能标错。
}

/**
 * 哪些模型真的能看图。
 *
 * 内核按 listModels 返回的 inputModalities 决定「这个模型能不能收图片」：
 * 只写 ['text'] 的话，即便上游是视觉模型，图片也根本传不进去 —— 用户看到
 * 的就是「模型不会看图」。这份表里的名字都实测过（见 _测试现场/四色圆图.png
 * 的识别验证），宁缺勿滥：拿不准的一律不放进来。
 */
const VISION_MODELS = {
  // 实测 glm-5v-turbo 在该代理上不可用；真实可用的视觉模型按上游 supportsImage 挑。
  lobsterai: [
    'kimi-k3',
    'glm-5.3-flash',
    'glm-5.3-flashx',
    'qwen3.8-omni-flash',
    'qwen3.8-max',
    'qwen3.8-flash',
    'deepseek-v4-flash-vision-exp',
    'MiniMax-M3',
    'MiniMax-M3.1-Flash',
    'kimi-k3.1-pro',
    'kimi-k3.1-pro-highspeed',
    'kimi-k2.8-preview',
    'qwen3.7-plus',
    'deepseek-flash',
    'doubao-seed-2-1-pro-260915',
  ],
  buddy: ['glm-5v-turbo'],
  trae: ['Doubao-Seed-2.1-Pro', 'Doubao-Seed-2.1-Turbo', 'qwen-3.7-plus'],
  workbuddy: ['gpt-6-astra', 'gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-5.6-luna', 'gpt-5.5', 'gpt-5.4'],
  gemini: ['gemini-3.8-flash'],
}

/** 这个渠道的哪些模型能收图；渠道不在表里就是纯文本。 */
function modalitiesOf(channelId, model) {
  const list = VISION_MODELS[channelId]
  if (!Array.isArray(list) || !list.includes(model)) return ['text']
  return ['text', 'image']
}

const PRESETS = [
  {
    id: 'buddy', name: 'WorkBuddy-国内版', org: '腾讯', accent: '#0A7AFF',
    // WorkBuddy 国内版：协议照抄 WorkBuddy-Hub(xc3qaq/WorkBuddy-Hub-Android) 的
    // CN 域（originOf=www.codebuddy.cn / chatBase=copilot.tencent.com）。
    // 2026-11-18 实测（buddy 凭证）：
    //   · chat  POST /v2/chat/completions + CN 头集 → 200 SSE
    //   · models GET /v3/config（billing 域 Origin）→ 200，cli 16 个模型
    //   · billing POST www.codebuddy.cn/v2/billing/meter/get-user-resource → 200
    //   · checkin POST copilot.tencent.com/billing/meter/daily-checkin → 200（已签过）
    // 有真实模型列表接口，参与「拉取模型」。
    staticModels: false,
    baseUrl: 'https://copilot.tencent.com',
    billingOrigin: 'https://www.codebuddy.cn',
    wire: 'openai',
    // 国内版对话端点在 /v2 下，要会话身份头（管线按 channel 注入）+ 这套静态头。
    chatPath: '/v2/chat/completions',
    modelsPath: '/v3/config',
    authStyle: 'bearer', native: false,
    chatHeaders: {
      accept: 'text/event-stream',
      origin: 'https://www.codebuddy.cn',
      referer: 'https://www.codebuddy.cn/',
      'x-requested-with': 'XMLHttpRequest',
      'x-domain': 'copilot.tencent.com',
      'x-ide-name': 'WorkBuddy',
      'x-ide-type': 'WorkBuddy',
      'x-ide-version': '5.6.2',
      'x-product': 'SaaS',
      'user-agent': 'WorkBuddy/5.6.2 WorkBuddy/5.6.2 CLI/2.63.2',
    },
    // cli agent 实测清单（2026-11-18 真机拉取 /v3/config，16 个全量）。
    // 与旧推测清单不同：没有 hy4-preview/hy3/hy3-x/glm-5.1/glm-5v-turbo/kimi-k2.7/kimi-k2.6/minimax-m3，
    // 新增 auto/space-bunny/minimax-m3.1-flash/kimi-k3.1-pro/step-5-preview/mimo-v2.6-pro。
    // ⚠️ minimax-m2.7 不在 cli 清单里（明细表有但 cli agent 没收录），不放进来。
    models: [
      'auto', 'hy4std', 'hy4flash-free', 'hy4flash', 'deepseek-v4.1-flash', 'glm-5.3', 'glm-5.3-flash',
      'glm-5.2', 'space-bunny', 'minimax-m3.1-flash', 'kimi-k3.1-pro',
      'kimi-k3-1', 'kimi-k2.8-preview', 'deepseek-v4-pro', 'step-5-preview', 'mimo-v2.6-pro',
    ],
    hint: 'WorkBuddy 国内版：copilot.tencent.com / www.codebuddy.cn 登录，或粘 access_token',
    // state 轮询：POST 拿 authUrl，登录后 GET 轮询 token（与 WorkBuddy-Hub CN 一致）。
    oauth: {
      kind: 'state-poll',
      endpoint: 'https://copilot.tencent.com',
      platform: 'workbuddy-cn',
      statePath: '/v2/plugin/auth/state',
      tokenPath: '/v2/plugin/auth/token',
      domain: 'copilot.tencent.com',
      userAgent: 'WorkBuddy/5.6.2 WorkBuddy/5.6.2 CLI/2.63.2',
      headers: { 'x-no-authorization': 'true', 'x-no-user-id': 'true', 'x-no-enterprise-id': 'true', 'x-no-department-info': 'true' },
    },
  },
  {
    id: 'workbuddy', name: 'WorkBuddy 国际版', org: '腾讯', accent: '#0B63CE',
    baseUrl: 'https://www.workbuddy.ai',
    wire: 'openai',
    // 端点在 /v2 下，要一整套 IDE 客户端头（照搬旧版 channel-pack）。
    // ⚠️ 目前实测仍被渠道校验拦（11128），但配置按官方客户端对齐。
    chatPath: '/v2/chat/completions',
    modelsPath: '/v3/config',
    authStyle: 'bearer', native: false,
    chatHeaders: {
      accept: 'text/event-stream',
      'x-domain': 'www.workbuddy.ai',
      'x-product-code': 'workbuddy',
      'x-agent-purpose': 'conversation',
      'x-ide-name': 'WorkBuddy',
      'x-ide-type': 'WorkBuddy',
      'x-ide-version': '5.5.2',
      'x-product': 'WorkBuddy',
      'user-agent': 'WorkBuddy/5.5.2 WorkBuddy/5.5.2 CLI/5.5.2',
    },
    // cli agent 实测清单（2026-11-18 真机拉取 /v3/config，23 个全量）。
    models: [
      'default-model', 'max-model', 'hy4std', 'hy4flash', 'hy4flash-free', 'deepseek-v4.1-flash-sg',
      'gpt-6-astra', 'gpt-6.1-sol', 'gpt-6-sol', 'gpt-6-luna',
      'gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-5.6-luna', 'grok-4.7',
      'gemini-3.8-flash', 'gemini-4-carbon', 'gemini-4-argon',
      'glm-5.3', 'glm-5.3-flash', 'kimi-k3.1-pro', 'kimi-k3.1-pro-highspeed', 'kimi-k3',
      'minimax-m3.1-flash',
    ],
    hint: 'workbuddy.ai 登录，或粘 access_token',
    oauth: {
      kind: 'state-poll',
      endpoint: 'https://www.workbuddy.ai',
      platform: 'workbuddy-ai',
      statePath: '/v2/plugin/auth/state',
      tokenPath: '/v2/plugin/auth/token',
      domain: 'www.workbuddy.ai',
      userAgent: 'WorkBuddy/5.5.2 WorkBuddy AI/5.5.2 CLI/5.5.2',
      headers: { 'x-no-authorization': 'true', 'x-no-user-id': 'true', 'x-no-enterprise-id': 'true', 'x-no-department-info': 'true' },
    },
  },
  {
    id: 'lobsterai', name: 'LobsterAI', org: '有道', accent: '#FF6A00',
    baseUrl: 'https://lobsterai-server.youdao.com',
    wire: 'openai', chatPath: '/api/proxy/v1/chat/completions', modelsPath: '/api/models/available', authStyle: 'bearer', native: true,
    // 按上游 /api/models/available 实测刷新（2026-11-11）。
    // 旧清单里的 glm-5v-turbo 上游已不存在，glm-5/glm-5.1 等也已下线。
    models: [
      'kimi-k3', 'kimi-k3.1-pro', 'kimi-k3.1-pro-highspeed', 'kimi-k2.8-preview',
      'deepseek-v4-flash', 'deepseek-v4-pro', 'deepseek-v4-flash-vision-exp', 'deepseek-flash',
      'glm-5.3', 'glm-5.3-flash', 'glm-5.3-flashx', 'glm-5.2',
      'qwen3.8-max', 'qwen3.8-flash', 'qwen3.8-omni-flash', 'qwen3.7-max', 'qwen3.7-plus',
      'MiniMax-M3', 'MiniMax-M3.1-Flash',
      'doubao-seed-2-1-pro-260915',
    ],
    // 服务端按这两个头决定返回哪些模型（不带会少 kimi-k3 等）。
    modelsHeaders: {
      'X-LobsterAI-Client-Capabilities': 'kimi-k3-agentic-v1,thinking-level-control-v1',
      'X-LobsterAI-Client-Version': '0.1.0',
    },
    hint: 'lobsterai.youdao.com 登录，或粘 access_token',
    // 回环回调 + 私有 JSON 换凭证（authCode / firstKeyfrom / uuid / version）。
    oauth: {
      kind: 'code-custom',
      authorizeUrl: 'https://lobsterai.youdao.com/portal#/login',
      callbackPath: '/auth/callback',
      tokenUrl: 'https://lobsterai-server.youdao.com/api/auth/exchange',
      authorizeParams: { source: 'electron' },
      tokenBody: {
        authCode: '{{code}}',
        firstKeyfrom: '{{firstKeyfrom}}',
        latestKeyfrom: '{{now}}',
        uuid: '{{uuid}}',
        version: '0.1.0',
      },
      userAgent: 'LobsterAI/0.1.0',
      accessPath: 'data.accessToken',
      refreshPath: 'data.refreshToken',
      expiresInPath: 'data.expiresIn',
    },
  },
  {
    id: 'qoder', name: 'Qoder', org: '阿里系', accent: '#615CED',
    // 对话端点不是标准接口，走 WASM 加密信封（实测中国版可正常对话）。
    encryptedInfer: true,
    // 该平台没有模型列表接口（清单是客户端硬编码表），
    // 所以不参与「拉取模型」，也不会记成刷新失败。
    staticModels: true,
    // api2-v2.qoder.sh 这个域名根本不存在（DNS ENOTFOUND），
    // 正确的是 api2.qoder.sh —— 之前每次拉取都因为解析失败而报 fetch failed。
    baseUrl: 'https://api2.qoder.sh',
    wire: 'openai', chatPath: '', modelsPath: '', authStyle: 'bearer', native: false,
    models: [
      'auto', 'ultimate', 'performance', 'efficient', 'smodel', 'cmodel',
      'qmodel_38max', 'qfmodel', 'qmodel_latest', 'qmodel', 'kmodel_latest', 'kmodel',
      'gmodel', 'gfmodel', 'dmodel', 'dfmodel', 'mmodel',
    ],
    hint: 'qoder.sh 登录后取 access_token',
    // 设备码：授权页自带 PKCE challenge，轮询 GET 取 token。
    oauth: {
      kind: 'device-qoder',
      clientId: 'e883ade2-e6e3-4d6d-adf7-f92ceff5fdcb',
      authBase: 'https://qoder.com',
      pollBase: 'https://openapi.qoder.sh',
      selectPath: '/device/selectAccounts',
      pollPath: '/api/v1/deviceToken/poll',
    },
  },
  {
    id: 'qodercn', name: 'Qoder 中国版', org: '阿里系', accent: '#7A6CF0',
    // 对话端点不是标准接口，走 WASM 加密信封（实测中国版可正常对话）。
    encryptedInfer: true,
    // 2026-11-28：找到 WASM 签名的私有模型目录端点
    //   GET /algo/api/v2/model/list?Encode=1（见 discoverQoderCnModels）
    // 实测返回 13 条且与官方客户端逐条一致，所以改为动态拉取、纳入跨天刷新。
    // 不再 staticModels；下面 models 是拉不到时的兜底清单。
    // 对话走 gateway 子域（实测 200）；openapi 只用于设备码登录。
    baseUrl: 'https://gateway.qoder.com.cn',
    wire: 'openai', chatPath: '', modelsPath: '', authStyle: 'bearer', native: false,
    models: [
      // 2026-11-28 按远端 /algo/api/v2/model/list 校正：新增 gmodel_latest(GLM-5.4)、jmodel(Step-5)。
      // qmodel/q37fmodel/gm51model 远端已下架但实测仍能对话，保留。
      'auto', 'qmodel_latest', 'qmodel_38max', 'qfmodel', 'dmodel', 'dfmodel',
      'gmodel_latest', 'gmodel', 'gfmodel', 'kmodel_latest', 'kmodel', 'jmodel', 'mmodel',
      'qmodel', 'q37fmodel', 'gm51model',
    ],
    hint: 'qoder.com.cn 登录后取 access_token',
    oauth: {
      kind: 'device-qoder',
      clientId: '732aef47-9cf2-46a2-95fe-4cebb5d0d1fa',
      authBase: 'https://qoder.cn',
      pollBase: 'https://openapi.qoder.com.cn',
      selectPath: '/device/selectAccounts',
      pollPath: '/api/v1/deviceToken/poll',
    },
  },
  {
    id: 'trae', name: 'TRAE', org: '字节', accent: '#00BFA6',
    // 清单只保留 solo_work_remote 端点实测可用的（15 个全部验证过能回话）。
    // 被去掉的：kimi-k3.1-pro 要更高套餐（code 1005 plan:5）；
    // deepseek-v4-pro / deepseek-v4-flash 的参数已被上游废弃（4001），
    // 对应的大写版本 DeepSeek-V4-Pro-Official / -Flash-Official 才是对的。
    baseUrl: 'https://trae-api-cn.mchost.guru',
    wire: 'openai', chatPath: '/api/agent/v3/llm_utils_chat', modelsPath: '', authStyle: 'bearer', native: true,
    models: [
      'Doubao-Seed-2.1-Turbo', 'Doubao-Seed-2.1-Pro', 'Doubao-Seed-Evolving', 'glm-5.3-flash',
      'glm-5.3-flashx', 'glm-5.3', 'deepseek-v4.1-flash', 'DeepSeek-V4-Pro-Official',
      'kimi-k3', 'mimo-v2.6-flash', 'mimo-v2.6-pro', 'minimax-m3.1-flash',
      'minimax-m3', 'step-5-preview', 'qwen3.8-max',
    ],
    hint: 'trae.cn 登录，或粘 access_token',
    // 私有回调 + ExchangeToken：回调 query 直接带 refreshToken / userJwt。
    oauth: {
      kind: 'trae',
      clientId: 'en1oxy7wnw8j9n',
      consoleHost: 'https://www.trae.cn',
      oauthHost: 'https://api.trae.com.cn',
      exchangePath: '/cloudide/api/v3/trae/oauth/ExchangeToken',
      callbackPath: '/authorize',
      pluginVersion: '2.3.62834',
      // x_app_version 必须是 IDE 版本（TraeAuthApi.IDE_VERSION），不是插件版本
      ideVersion: '0.1.43',
      userAgent: 'Trae/0.1.43',
    },
  },
  /**
   * 豆包（Doubao）—— 把网页版登录态当凭证，走豆包私有 /chat/completion 协议。
   *
   * 与 TRAE 类似是私有协议分支（runDoubaoChat），不走标准 OpenAI adapter。
   * 凭证 = 从浏览器登录 doubao.com 后复制的完整 Cookie 串（见 parseDoubaoCookie）。
   * 模型清单从首页 HTML 的 menu_item_list 动态解析（见 discoverDoubaoModels），
   * 下面是拉不到时的兜底（18 个，2026-11-28 实测）。
   */
  {
    id: 'doubao', name: '豆包', org: '字节', accent: '#00C2FF',
    baseUrl: 'https://www.doubao.com',
    wire: 'openai', chatPath: '/chat/completion', modelsPath: '', authStyle: 'cookie', native: true,
    // 私有协议：build_body + SSE 解析都在 runDoubaoChat，不走标准 fetchChat。
    privateChat: true,
    // 积分余额接口（云端签到也用它领任务）
    balance: true,
    hint: '浏览器登录 doubao.com，F12→Application→Cookies 复制整段 Cookie 粘贴',
    models: [
      'auto', 'doubao-2.1-lite', 'doubao-fast', 'doubao-expert', 'doubao-2.1-pro',
      'deepseek-v4-flash', 'glm-5.4', 'qwen4-max', 'kimi-k3.1-pro', 'kimi-k3.1-pro-fast',
      'kimi-k3', 'glm-5.3', 'glm-5.3-flash', 'deepseek-v4-pro',
      'qwen3.8-max', 'qwen3.8-flash', 'mimo-v2.6-pro', 'mimo-v2.6-flash',
    ],
    // model_item_key 映射（私有 key → 对外友好名），与首页 menu_item_list 一致
    doubaoModelKeys: {
      'auto': '9', 'doubao-2.1-lite': 'seed-lite-7b', 'doubao-fast': '0',
      'doubao-expert': '3', 'doubao-2.1-pro': '5',
      'deepseek-v4-flash': 'person-deepseek-v4-1-flash-261017',
      'glm-5.4': 'person-glm-5-4', 'qwen4-max': 'person-qwen4-max',
      'kimi-k3.1-pro': 'person-kimi-k3-1-pro-261111',
      'kimi-k3.1-pro-fast': 'person-kimi-k3-1-pro-highspeed-261111',
      'kimi-k3': 'person-kimi-k3-261111', 'glm-5.3': 'person-glm-5-3-261111',
      'glm-5.3-flash': 'person-glm-5-3-flash-261111',
      'deepseek-v4-pro': 'person-deepseek-v4-pro-ga-260813',
      'qwen3.8-max': 'person-qwen3-8-max', 'qwen3.8-flash': 'person-qwen3-8-flash',
      'mimo-v2.6-pro': 'person-mimo-v2-6-pro', 'mimo-v2.6-flash': 'person-mimo-v2-6-flash',
    },
  },
  /**
   * 中国移动云盘 AI（灵犀 / MClaw）—— 把 App 内嵌 H5 的私有 chat 协议移植进来。
   * 2026-11-29 用真实 Basic 凭据实测：userId 换取 / 动态模型 / SSE 对话全通。
   *
   * 与豆包类似是私有协议分支（runMcloudChat），不走标准 OpenAI adapter。
   * 凭证 = 一整串 `Basic base64("mobile:手机号:令牌")`（TokenCatcher APK 抓一次登录得到）。
   * 上游**没有 messages 数组**：对话压成纯文本 dialogue，系统提示走 dialogueInput.prompt。
   * 模型是**账号级配置**（不在请求体里），请求前要先 switchModel，且同账号并发需串行化。
   */
  {
    id: 'mcloud', name: '中国移动云盘', org: '中国移动', accent: '#FF6A00',
    baseUrl: 'https://ai.yun.139.com',
    wire: 'openai', chatPath: '/api/outer/assistant/chat/v2/add', modelsPath: '', authStyle: 'basic', native: true,
    privateChat: true,
    hint: '粘贴 Basic 凭据：Basic base64(mobile:手机号:令牌)。用 TokenCatcher 登录云盘抓取',
    models: [
      'blian_qwen38_max', 'huoshan_deepseek_v4_1_flash', 'huoshan_glm_5_3',
      'blian_qwen38_flash', 'blian_deepseek_v4_pro', 'blian_deepseek_v4_flash',
      'moma_glm_5_2', 'blian_qwen37_plus', 'blian_qwen36_plus', 'blian_qwen35_plus', 'jiutian',
      'vlm_huoshan_2_0_lite_thinking_vision',
    ],
    mcloudModels: {
      'blian_qwen38_max': 'Qwen3.8-Max', 'huoshan_deepseek_v4_1_flash': 'DeepSeek-V4.1-Flash',
      'huoshan_glm_5_3': 'GLM-5.3', 'blian_qwen38_flash': 'Qwen3.8-Flash',
      'blian_deepseek_v4_pro': 'DeepSeek-V4-Pro', 'blian_deepseek_v4_flash': 'DeepSeek-V4-Flash',
      'moma_glm_5_2': 'GLM-5.2', 'blian_qwen37_plus': 'Qwen3.7-Plus',
      'blian_qwen36_plus': 'Qwen3.6-Plus', 'blian_qwen35_plus': 'Qwen3.5-Plus',
      'jiutian': '九天大模型', 'vlm_huoshan_2_0_lite_thinking_vision': 'Seed-2.0-Lite',
    },
  },
  {
    id: 'loomy', name: 'Loomy', org: '讯飞', accent: '#2F6BFF',
    baseUrl: 'https://loomyad.xunfei.cn/api/v1',
    /**
     * ⚠️ 对话用标准 `Authorization: Bearer`，**不是** `token:`。
     *
     * 这个渠道的两套接口认证方式不一样（实测 2026-11-14）：
     *   · /chat/completions   → Bearer  ✅   token: → {"code":"100002","desc":"缺少 token"}
     *   · /points/records     → token:  ✅   （见 fetchLoomyCredits，那里单独用 token 头）
     * 所以这里保持 bearer，积分查询自己带 token 头，互不影响。
     */
    wire: 'openai', chatPath: '/chat/completions', modelsPath: '', authStyle: 'bearer', native: false,
    models: ["deepseek-v4-flash-0731","MiniMax-M3","Kimi-k2.6","qwen-3.8-max","GLM-5.3-Flash","qwen3.8-flash","spark-x","mimo-v2.5"],
    // Loomy 的 /models 需要另一套 token 格式（官方返回「缺少 token」），
    // 所以清单用预设，不参与拉取。
    staticModels: true,
    hint: '用手机号收验证码登录，或粘贴 token',
    // 只用手机号短信登录（loginKind = 'sms'）。
    // 微信扫码接口（oauth.kind = loomy-wechat）已关停，不再显示「浏览器登录」。
    loginKind: 'sms',
    loginHint: '用手机号收验证码登录',
  },
  {
    id: 'raccoon', name: 'Raccoon', org: '商汤', accent: '#00A6A6',
    baseUrl: 'https://xiaohuanxiong.com',
    wire: 'openai', modelsPath: '', authStyle: 'bearer', native: false,
    models: ['sn-sensenova-6-8-flash', 'sn-sensenova-6-8-flash-lite', 'sn-glm-5-3', 'sn-kimi-k3', 'sn-glm-5-3-flash', 'sn-deepseek-v4-1-flash'],
    // 真实对话端点在 /api/web/llm/v2 下，不是根路径的 /chat/completions。
    // 还必须带这三个头，否则会被当成非法客户端。
    chatPath: '/api/web/llm/v2/chat/completions',
    // 模型清单也在这个前缀下（实测 200）。
    modelsPath: '/api/web/llm/v2/model_catalog',
    chatHeaders: {
      accept: 'application/json',
      'x-org-code': '',
      'x-raccoon-language': 'zh',
      'x-client-platform': 'desktop',
    },
    hint: '点「浏览器登录」用手机号收短信登录，或粘 access_token',
    // 商汤的二维码登录页 /login/mp 已被官方下架（404），
    // 连带轮询也只会永远返回 pending，所以改成手机号短信登录：
    // 插件起一个本地页面，里面跑阿里云滑块，用户拖完拿到 captchaParam，
    // 再由宿主代调 send_sms / login_with_sms。
    oauth: { kind: 'raccoon-sms' },
  },
  {
    id: 'minimax', name: 'MiniMax Code', org: 'MiniMax', accent: '#E4007F',
    baseUrl: 'https://agent.minimax.cn',
    // MiniMax 的对话端点是 Anthropic 格式，且挂在 /mavis 下（不是 /v1）。
    // 实测：POST /mavis/api/v1/llm/v1/messages → 200，模型回「收到」。
    wire: 'anthropic',
    // 它虽然是 anthropic 协议，但认证要 Bearer 而不是 x-api-key（实测 401 vs 200）。
    anthropicBearer: true,
    chatPath: '/mavis/api/v1/llm/v1/messages', modelsPath: '/mavis/api/v1/models', authStyle: 'bearer', native: false,
    models: ['MiniMax-M3.1-Flash-Preview', 'MiniMax-M3', 'MiniMax-M2.7-highspeed', 'MiniMax-M2.7'],
    hint: '设备码登录，或用 platform.minimaxi.com 的密钥',
    // 标准 RFC 8628 设备码 + PKCE，带 audience。
    oauth: {
      kind: 'device-standard',
      clientId: 'mcode-public',
      deviceUrl: 'https://account.minimax.cn/oauth2/device/code',
      tokenUrl: 'https://account.minimax.cn/oauth2/token',
      scope: 'agent.default',
      audience: 'agent-backend',
      usePkce: true,
    },
  },
  {
    id: 'zcode', name: 'ZCode', org: '智谱', accent: '#3B6EF6',
    baseUrl: 'https://api.z.ai',
    wire: 'anthropic', chatPath: '/api/anthropic/v1/messages', modelsPath: '', authStyle: 'bearer', native: true,
    models: ['GLM-5.3-Flash', 'GLM-5.3'],
    // ZCode 只有这两个固定模型，没有列表接口，不参与拉取。
    staticModels: true,
    // 官方客户端会带这一整套头，缺了会被判成「非法客户端」直接 500。
    // 这些值都取自 dsh-our-free-model 的 channel-pack（buildZcodeHeaders）。
    chatHeaders: {
      'http-referer': 'https://zcode.z.ai',
      'x-zcode-app-version': '3.14.3',
      'x-release-channel': 'stable',
      'x-client-language': 'zh-CN',
      'x-client-timezone': 'Asia/Shanghai',
      'x-platform': 'win32',
      'x-os-category': 'windows',
      'anthropic-version': '2023-06-01',
    },
    hint: '点「浏览器登录」用智谱账号授权，或粘贴 token',
    // ZCode 的 CLI OAuth：init 拿 authorize_url + flow_id，再轮询 poll。
    // 流程照搬 dsh-our-free-model 的 channel-pack/src/zcode-login.ts（实测可用）。
    // 注意 init 的 Bearer 是本次会话随机生成的密钥，不是用户凭据。
    oauth: {
      kind: 'cli-oauth',
      initUrl: 'https://zcode.z.ai/api/v1/oauth/cli/init',
      pollBase: 'https://zcode.z.ai',
      pollPath: '/api/v1/oauth/cli/poll',
      provider: 'bigmodel',
      appVersion: '3.14.3',
      userAgent: 'ZCode',
      initHeaders: {
        'HTTP-Referer': 'https://zcode.z.ai',
        'X-ZCode-App-Version': '3.14.3',
        'X-Platform': 'win32',
      },
      pollHeaders: {
        'HTTP-Referer': 'https://zcode.z.ai',
        'X-ZCode-App-Version': '3.14.3',
      },
      // ready 响应里 data.token 是 ZCode 自己的 JWT；
      // 真正调模型用的是 data.zai / data.bigmodel 里的 access_token ——
      // 这两个**不一定同时有**，按顺序试，取第一个非空的。
      needsDeviceMid: true,
      tokenPaths: {
        zai: 'zai.access_token',
        bigmodel: 'bigmodel.access_token',
        zcode: 'token',
      },
      userIdPath: 'user.user_id',
      extraFields: {
        zcode_jwt: 'token',
        bigmodel_access_token: 'bigmodel.access_token',
        bigmodel_refresh_token: 'bigmodel.refresh_token',
      },
      pollIntervalMs: 2000,
    },
  },
  {
    id: 'opencode', name: 'OpenCode', org: 'opencode.ai', accent: '#FF6B35',
    baseUrl: 'https://opencode.ai/inference',
    wire: 'openai', chatPath: '/v1/chat/completions', modelsPath: '/v1/models',
    authStyle: 'bearer', native: false,
    staticModels: true,
    // 匿名就能用：官方 CLI 没有 key 时发的是字面量 'public'。
    // 12 个免费模型无需登录，付费模型需订阅 OpenCode Go。
    anonymous: true,
    anonymousKey: 'public',
    // UA 必须是 v2 形状（opencode/<channel>/<version>/<client>），
    // 旧的 opencode/1.18.22 会被上游按名字拒掉（403 FreeTierError）。
    chatHeaders: { 'user-agent': 'opencode/latest/2.0.26/cli' },
    models: [
      'big-pickle', 'mimo-v2.6-flash-free', 'deepseek-v4.1-flash-free', 'glm-5.3-flash-free',
      'claude-fable-5', 'claude-fable-5-1', 'claude-haiku-4-5', 'claude-haiku-5-5',
      'claude-opus-4-5', 'claude-opus-4-6', 'claude-opus-4-7', 'claude-opus-4-8',
      'claude-opus-5', 'claude-opus-5-5', 'claude-sonnet-4-5', 'claude-sonnet-4-6',
      'claude-sonnet-5', 'claude-sonnet-5-5', 'deepseek-v4.1-flash', 'deepseek-v4-pro',
      'gemini-3.5-flash', 'gemini-3.5-flash-lite', 'gemini-3.6-flash', 'gemini-3.7-flash',
      'gemini-3.8-flash', 'gemini-4-argon', 'glm-5', 'glm-5.1',
      'glm-5.2', 'glm-5.3', 'glm-5.3-flash', 'gpt-5',
      'gpt-5-codex', 'gpt-5-nano', 'gpt-5.1', 'gpt-5.1-codex',
      'gpt-5.1-codex-max', 'gpt-5.1-codex-mini', 'gpt-5.2', 'gpt-5.2-codex',
      'gpt-5.3-codex', 'gpt-5.3-codex-spark', 'gpt-5.4', 'gpt-5.4-mini',
      'gpt-5.4-nano', 'gpt-5.4-pro', 'gpt-5.5', 'gpt-5.5-pro',
      'gpt-5.6-luna', 'gpt-5.6-sol', 'gpt-6-astra', 'gpt-6-sol',
      'gpt-6.1-sol', 'gpt-6-luna', 'gpt-5.6-terra', 'grok-4.5',
      'grok-4.6', 'grok-4.7', 'grok-build-0.1', 'kimi-k2.5',
      'kimi-k2.6', 'kimi-k2.7-code', 'kimi-k3', 'minimax-m2.5',
      'minimax-m2.7', 'minimax-m3', 'muse-spark-1.2', 'muse-spark-1.3',
      'muse-wonder-1.0', 'mistral-large-4', 'qwen3.5-plus', 'qwen3.6-plus',
      'qwen3.8-flash', 'qwen3.8-max', 'longcat-2.5-free', 'iceman-free',
      'inkling-2-small-free', 'flint-40b-free', 'nemotron-3.5-super-vl-free', 'nemotron-3.5-lightning-free',
      'muse-ember-1.0', 'claude-fable-5-2', 'minimax-m3.1-flash-free', 'gemini-4-carbon',
      'gemini-4-hydrogen',
    ],
    hint: '无需登录，匿名即可使用免费模型',
    // ⚠️ 去掉了 beam-free：它在中国区返回 403 RegionError（区域限制，永久不可用，
    // 不是额度问题）。其余 11 个免费模型是共享同一个每日额度的（24 小时滑动窗口）。
  },
  {
    id: 'gemini', name: 'Gemini Code Assist', org: 'Google', accent: '#4285F4',
    baseUrl: 'https://cloudcode-pa.googleapis.com',
    wire: 'openai', chatPath: '', modelsPath: '', authStyle: 'bearer', native: false,
    models: ['gemini-3.8-flash'],
    hint: 'Google 账号 OAuth 后取 access_token',
    // Google 是 RFC 8252 的制定者，明确允许 loopback 任意端口作为 redirect_uri，
    // 所以这条能直接走浏览器登录。client_id 取自上游 channel-pack 的
    // GEMINI_DEFAULT_CLIENT_ID。
    oauth: {
      authorizeUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
      tokenUrl: 'https://oauth2.googleapis.com/token',
      clientId: '1071006060591-tmhssin2h21lcre235vtolojh4g403ep.apps.googleusercontent.com',
      scope: 'https://www.googleapis.com/auth/cloud-platform https://www.googleapis.com/auth/userinfo.email',
      authorizeParams: { access_type: 'offline', prompt: 'consent' },
    },
  },
]

/** 用户自己加的渠道，字段与预设同构，只有这些默认值。 */
const CUSTOM_TEMPLATE = {
  id: 'custom', name: '自定义', org: '', accent: '#8A8A8A',
  baseUrl: '', wire: 'openai', chatPath: '', modelsPath: '', authStyle: 'bearer',
  native: true, models: [], hint: '任何 OpenAI 兼容端点',
}

/* ── 小工具 ──────────────────────────────────────────────────────────── */

function dshHome() {
  return process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
}

function dataDir() {
  const dir = path.join(dshHome(), DATA_DIR)
  fs.mkdirSync(dir, { recursive: true })
  return dir
}

function writeJsonAtomic(file, value) {
  const tmp = `${file}.${process.pid}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2), 'utf8')
  fs.renameSync(tmp, file)
}

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return fallback
  }
}

function shortId() {
  return Math.floor(Math.random() * 0xffffffff).toString(16).padStart(8, '0').slice(0, 6)
}

function refNameOf(channelId, accountId) {
  return `AM_${channelId.toUpperCase().replace(/-/g, '_')}_${accountId.slice(-6).toUpperCase()}`
}

/* ── OAuth：授权码 + PKCE + 本地回环回调 ──────────────────────────────────
 *
 * 这是 RFC 8252（原生应用的 OAuth）标准做法，也是 channel-pack 的做法：
 * 在 127.0.0.1 上起一个临时 HTTP 监听，把它的地址作为 redirect_uri 交给
 * 平台。用户在浏览器完成登录后，平台把浏览器重定向回
 *   http://127.0.0.1:<port>/oauth/callback?code=...&state=...
 * 本机监听接住这个请求，用 code + code_verifier 去 token 端点换凭证。
 *
 * 为什么用回环而不是 DSH 自己的路由：平台允许 loopback 任意端口
 * （RFC 8252 §7.3），所以每个渠道不需要预注册固定回调地址，也不会因为
 * DSH 跑在 3080 还是别的端口而失效。
 *
 * 为什么不在这里 spawn 系统浏览器：那是桌面的做法（xdg-open / open /
 * cmd start）。手机上由浏览器半身用 window.open 打开，回调照样打回
 * 127.0.0.1 —— 因为 DSH 内核和浏览器在同一台设备上。
 */

const OAUTH_CALLBACK_PATH = '/oauth/callback'
const OAUTH_MIN_PORT = 1024
const OAUTH_TIMEOUT_MS = 10 * 60_000
const OAUTH_CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-headers': '*',
  'access-control-allow-methods': 'GET,OPTIONS',
}

function generatePkce() {
  const verifier = randomBytes(48).toString('base64url')
  const challenge = createHash('sha256').update(verifier).digest('base64url')
  return { verifier, challenge }
}

function oauthPage(title, body) {
  return `<!doctype html><html lang="zh"><head><meta charset="utf-8">`
    + `<meta name="viewport" content="width=device-width,initial-scale=1">`
    + `<title>${title}</title></head>`
    + `<body style="margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;`
    + `background:#101014;color:#e8e8ee;font:15px/1.7 system-ui,-apple-system,sans-serif">`
    + `<div style="max-width:30rem;padding:2rem;text-align:center">`
    + `<h1 style="font-size:1.15rem;margin:0 0 .75rem">${title}</h1>`
    + `<p style="margin:0;opacity:.75">${body}</p></div></body></html>`
}

/** 先试系统分配的端口；低于 1024 就换一个随机高位端口重试。 */
function listenLoopback(server) {
  return new Promise((resolve, reject) => {
    const attempt = port => {
      const onError = error => reject(error)
      server.once('error', onError)
      server.listen(port, '127.0.0.1', () => {
        server.off('error', onError)
        const address = server.address()
        const assigned = typeof address === 'object' && address !== null ? address.port : 0
        if (assigned >= OAUTH_MIN_PORT) {
          resolve(assigned)
          return
        }
        server.close(() => {
          attempt(Math.floor(Math.random() * (65536 - OAUTH_MIN_PORT)) + OAUTH_MIN_PORT)
        })
      })
    }
    attempt(0)
  })
}

/**
 * 起一次授权流程。
 *
 * @param {object} config
 * @param {string} config.authorizeUrl 平台授权页
 * @param {string} config.tokenUrl     换 token 的端点
 * @param {string} config.clientId
 * @param {string} [config.scope]
 * @param {Record<string,string>} [config.authorizeParams] 额外授权参数（如 access_type=offline）
 * @param {Record<string,string>} [config.tokenParams]     额外换 token 参数
 * @param {boolean} [config.usePkce]   是否带 PKCE（默认 true）
 */
async function startOAuthFlow(config) {
  const state = randomBytes(16).toString('hex')
  const pkce = generatePkce()

  let settle
  const wait = new Promise((resolve, reject) => {
    settle = { resolve, reject }
  })
  let settled = false
  const finish = (kind, value) => {
    if (settled) return
    settled = true
    if (kind === 'ok') settle.resolve(value)
    else settle.reject(value)
  }

  const server = createServer((request, response) => {
    const url = new URL(request.url ?? '/', `http://127.0.0.1:${request.socket.localPort ?? 0}`)
    if (!url.pathname.startsWith(OAUTH_CALLBACK_PATH)) {
      response.writeHead(404, OAUTH_CORS).end('not found')
      return
    }
    if (request.method === 'OPTIONS') {
      response.writeHead(204, OAUTH_CORS).end()
      return
    }

    const fail = reason => {
      try {
        response.writeHead(400, { ...OAUTH_CORS, 'content-type': 'text/html; charset=utf-8' })
        response.end(oauthPage('授权失败', reason))
      } catch {
        /* 响应可能已发出 */
      }
      finish('error', new Error(reason))
    }

    // 平台把错误放在 ?error= 里。
    const errorCode = url.searchParams.get('error')
    if (errorCode !== null) {
      fail(`平台返回 ${errorCode}${url.searchParams.get('error_description') ?? ''}`)
      return
    }
    // state 校验：防跨站伪造回调。
    if (url.searchParams.get('state') !== state) {
      fail('state 不匹配，已中止本次授权')
      return
    }
    const code = url.searchParams.get('code')
    if (code === null || code === '') {
      fail('回调里没有 code')
      return
    }

    const address = server.address()
    const boundPort = typeof address === 'object' && address !== null ? address.port : 0
    const body = new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      client_id: config.clientId,
      redirect_uri: `http://127.0.0.1:${boundPort}${OAUTH_CALLBACK_PATH}`,
      ...(config.usePkce === false ? {} : { code_verifier: pkce.verifier }),
      ...(config.tokenParams ?? {}),
    })

    void fetch(config.tokenUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        accept: 'application/json',
      },
      body: body.toString(),
    })
      .then(async tokenResponse => {
        const text = await tokenResponse.text()
        let json
        try {
          json = JSON.parse(text)
        } catch {
          json = undefined
        }
        if (!tokenResponse.ok || json === undefined) {
          throw new Error(`换取凭证失败 ${tokenResponse.status}：${text.slice(0, 200)}`)
        }
        const access = json.access_token ?? json.accessToken
        if (typeof access !== 'string' || access === '') {
          throw new Error('token 端点没有返回 access_token')
        }
        const expiresIn = Number(json.expires_in ?? json.expiresIn)
        try {
          response.writeHead(200, { ...OAUTH_CORS, 'content-type': 'text/html; charset=utf-8' })
          response.end(oauthPage('授权成功', '可以关闭这个页面，回到 DSH。'))
        } catch {
          /* 响应可能已发出 */
        }
        finish('ok', {
          access,
          refreshToken: typeof json.refresh_token === 'string' ? json.refresh_token : undefined,
          expiresAt: Number.isFinite(expiresIn) && expiresIn > 0 ? Date.now() + expiresIn * 1000 : undefined,
        })
      })
      .catch(error => fail(String(error?.message ?? error)))
  })

  const port = await listenLoopback(server)

  const url = new URL(config.authorizeUrl)
  url.searchParams.set('client_id', config.clientId)
  url.searchParams.set('redirect_uri', `http://127.0.0.1:${port}${OAUTH_CALLBACK_PATH}`)
  url.searchParams.set('response_type', 'code')
  url.searchParams.set('state', state)
  if (typeof config.scope === 'string' && config.scope !== '') url.searchParams.set('scope', config.scope)
  if (config.usePkce !== false) {
    url.searchParams.set('code_challenge', pkce.challenge)
    url.searchParams.set('code_challenge_method', 'S256')
  }
  for (const [key, value] of Object.entries(config.authorizeParams ?? {})) {
    url.searchParams.set(key, String(value))
  }

  const timer = setTimeout(() => finish('error', new Error('授权超时（10 分钟）')), OAUTH_TIMEOUT_MS)
  timer.unref?.()

  let closed = false
  const close = () => {
    if (closed) return
    closed = true
    clearTimeout(timer)
    try {
      server.close()
    } catch {
      /* 已关闭 */
    }
  }
  // 结束后一定关掉监听，别让端口挂着。
  wait.then(close, close)

  return { loginUrl: url.toString(), port, wait, close }
}

/* ── 设备码流程 ────────────────────────────────────────────────────────
 *
 * 两类，都是「用户去浏览器确认，插件在这边轮询到凭证」：
 *
 * 1. device-qoder（Qoder / Qoder 中国版）
 *    授权 URL 自带 PKCE challenge，打开后是平台的选账号页；
 *    轮询用 GET，把 nonce + verifier 放在查询串里。
 *
 * 2. device-standard（Cline 的 WorkOS、MiniMax）
 *    标准 RFC 8628：先 POST 换 device_code + user_code + verification_uri，
 *    用户在浏览器输入短码，再按 grant_type=device_code 轮询 token 端点。
 *
 * 两条路都不需要回环监听，所以不受端口、防火墙、跨设备影响。
 */

function sleepMs(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted === true) {
      reject(new Error('登录已取消'))
      return
    }
    const onAbort = () => {
      clearTimeout(timer)
      reject(new Error('登录已取消'))
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/** 造一个可取消的流程壳子：统一的 { loginUrl, userCode, wait, close }。 */
function makeFlowShell({ loginUrl, userCode }) {
  const controller = new AbortController()
  let settle
  const wait = new Promise((resolve, reject) => {
    settle = { resolve, reject }
  })
  let settled = false
  const finish = (kind, value) => {
    if (settled) return
    settled = true
    if (kind === 'ok') settle.resolve(value)
    else settle.reject(value)
  }
  let closed = false
  const close = () => {
    if (closed) return
    closed = true
    try {
      controller.abort()
    } catch {
      /* 已中止 */
    }
  }
  wait.then(close, close)
  // 有些流程的 loginUrl 不是一开始就知道的（比如要先向平台申请二维码），
  // announce 用来在拿到之后补发给前端。patch 会挂在 flow 对象上，
  // login.poll 里读得到。
  const announce = patch => {
    if (patch === null || typeof patch !== 'object') return
    if (typeof patch.loginUrl === 'string' && patch.loginUrl !== '') shell.loginUrl = patch.loginUrl
    if (typeof patch.userCode === 'string') shell.userCode = patch.userCode
    if (typeof patch.qrImage === 'string') shell.qrImage = patch.qrImage
  }
  const shell = {
    loginUrl,
    userCode,
    // 二维码图片的 data URL。为空表示这条流程不用图。
    qrImage: '',
    wait,
    ready: Promise.resolve(),
    signal: controller.signal,
    finish,
    close,
    announce,
  }
  return shell
}

/** Qoder 系：授权页自带 challenge，轮询 GET。 */
function startQoderDeviceFlow(config) {
  const verifier = randomBytes(48).toString('base64url')
  const challenge = createHash('sha256').update(verifier).digest('base64url')
  const nonce = randomBytes(16).toString('hex')
  const machineId = randomBytes(16).toString('hex')

  const authUrl = new URL(`${config.authBase}${config.selectPath}`)
  authUrl.searchParams.set('challenge', challenge)
  authUrl.searchParams.set('challenge_method', 'S256')
  authUrl.searchParams.set('nonce', nonce)
  authUrl.searchParams.set('machine_id', machineId)
  authUrl.searchParams.set('client_id', config.clientId)

  const flow = makeFlowShell({ loginUrl: authUrl.toString(), userCode: '' })

  const pollUrl = new URL(`${config.pollBase}${config.pollPath}`)
  pollUrl.searchParams.set('nonce', nonce)
  pollUrl.searchParams.set('verifier', verifier)
  pollUrl.searchParams.set('challenge_method', 'S256')

  void (async () => {
    const interval = Number(config.intervalMs) > 0 ? Number(config.intervalMs) : 1000
    const deadline = Date.now() + (Number(config.timeoutMs) > 0 ? Number(config.timeoutMs) : OAUTH_TIMEOUT_MS)
    let failures = 0
    let loopCount = 0
    while (Date.now() < deadline) {
      loopCount += 1
      // 前 30 轮 400ms 快探，之后转 1.5s —— 用户授权完能立刻被发现。
      const pollGap = loopCount <= POLL_FAST_ROUNDS ? POLL_FAST_MS : POLL_SLOW_MS
      if (loopCount % 10 === 1) probe("flow.poll", { n: loopCount, gap: pollGap })
      if (flow.signal.aborted) return flow.finish('error', new Error('登录已取消'))
      try {
        const response = await fastFetch(pollUrl, {
          method: 'GET',
          headers: { accept: 'application/json' },
          signal: flow.signal,
        })
        failures = 0
        if (response.status === 404) {
          await sleepMs(pollGap, flow.signal)
          continue
        }
        if (!response.ok) {
          flow.finish('error', new Error(`登录服务返回 HTTP ${response.status}`))
          return
        }
        const json = await response.json().catch(() => ({}))
        const access = json.token ?? json.device_token ?? json.access_token
        if (typeof access === 'string' && access !== '') {
          const expiresIn = Number(json.expires_in)
          /**
           * 把加密推理必需的字段一起交出去。
           *
           * Qoder 的对话要走 WASM 生成 COSY 认证头，它需要三样东西：
           *   · uid                 —— 派生 encrypt_user_info，缺了直接报
           *                            "missing field uid"（实测）
           *   · machine_id          —— 设备绑定，续期也要用；**必须持久化**，
           *                            每次登录重新生成会让服务端当成新设备
           *   · security_oauth_token —— 与 access_token 同值（Qoder 源码取用
           *                            顺序是 security_oauth_token ?? access_token，
           *                            双写兼容两条路径）
           *
           * 以前只存了 token 三件套，于是 Qoder 渠道能拉模型但一对话就失败。
           */
          const uid = json.user_id ?? json.userId ?? json.uid
          const userName = json.user_name ?? json.userName
          flow.finish('ok', {
            access,
            refreshToken: typeof json.refresh_token === 'string' ? json.refresh_token : undefined,
            expiresAt: Number.isFinite(expiresIn) && expiresIn > 0 ? Date.now() + expiresIn * 1000 : undefined,
            ...(uid !== undefined && uid !== null && String(uid) !== '' ? { uid: String(uid) } : {}),
            ...(typeof userName === 'string' && userName !== '' ? { nickname: userName } : {}),
            // 设备标识：本次登录生成的那个，不要另造一个。
            machineId,
          })
          return
        }
        await sleepMs(pollGap, flow.signal)
      } catch (error) {
        if (flow.signal.aborted) return flow.finish('error', new Error('登录已取消'))
        failures += 1
        if (failures >= 8) {
          flow.finish('error', new Error(`无法连接登录服务：${String(error?.message ?? error)}`))
          return
        }
        await sleepMs(pollGap, flow.signal)
      }
    }
    flow.finish('error', new Error('登录等待超时'))
  })().catch(error => flow.finish('error', error))

  return flow
}

/** 标准 RFC 8628 设备码：先换 device_code，再轮询 token。 */
function startStandardDeviceFlow(config) {
  const verifier = randomBytes(48).toString('base64url')
  const challenge = createHash('sha256').update(verifier).digest('base64url')
  const usePkce = config.usePkce !== false

  // loginUrl 要等设备码换回来才知道，所以先用占位壳子，拿到后再填。
  const flow = makeFlowShell({ loginUrl: '', userCode: '' })

  // 覆盖 ready：调用方必须等到 verification_uri 到手才有东西可打开。
  let readyResolve
  flow.ready = new Promise(resolve => {
    readyResolve = resolve
  })
  const markReady = () => readyResolve()
  // 失败路径也要放行，否则 account.login 会一直挂着等一个永远不来的地址。
  flow.wait.then(() => {}, () => {}).finally(markReady)

  void (async () => {
    const body = new URLSearchParams({ client_id: config.clientId })
    if (typeof config.scope === 'string' && config.scope !== '') body.set('scope', config.scope)
    if (typeof config.audience === 'string' && config.audience !== '') body.set('audience', config.audience)
    if (usePkce) {
      body.set('code_challenge', challenge)
      body.set('code_challenge_method', 'S256')
    }
    for (const [key, value] of Object.entries(config.deviceParams ?? {})) body.set(key, String(value))

    let authorization
    try {
      const response = await fastFetch(config.deviceUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
        body: body.toString(),
        signal: flow.signal,
      })
      const json = await response.json().catch(() => ({}))
      if (!response.ok) {
        flow.finish('error', new Error(`设备码申请失败 HTTP ${response.status}：${json.error_description ?? json.error ?? ''}`))
        return
      }
      authorization = json
    } catch (error) {
      flow.finish('error', new Error(`设备码申请失败：${String(error?.message ?? error)}`))
      return
    }

    flow.loginUrl = authorization.verification_uri_complete ?? authorization.verification_uri ?? ''
    flow.userCode = authorization.user_code ?? ''
    if (flow.loginUrl === '') {
      flow.finish('error', new Error('平台没有返回验证地址'))
      return
    }
    // 地址到手，放行那些等 loginUrl 的调用方（account.login 就等在 ready 上）。
    markReady()

    const deadline = Date.now() + (Number(authorization.expires_in) > 0 ? Number(authorization.expires_in) * 1000 : OAUTH_TIMEOUT_MS)
    let interval = Number(authorization.interval) > 0 ? Number(authorization.interval) * 1000 : 5000

    let loopCount = 0
    while (Date.now() < deadline) {
      loopCount += 1
      // 前 30 轮 400ms 快探，之后转 1.5s —— 用户授权完能立刻被发现。
      const pollGap = loopCount <= POLL_FAST_ROUNDS ? POLL_FAST_MS : POLL_SLOW_MS
      if (loopCount % 10 === 1) probe("flow.poll", { n: loopCount, gap: pollGap })
      if (flow.signal.aborted) return flow.finish('error', new Error('登录已取消'))
      await sleepMs(pollGap, flow.signal)

      const poll = new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
        device_code: String(authorization.device_code ?? ''),
        client_id: config.clientId,
      })
      if (usePkce) poll.set('code_verifier', verifier)
      for (const [key, value] of Object.entries(config.tokenParams ?? {})) poll.set(key, String(value))

      let json
      let status
      try {
        const response = await fastFetch(config.tokenUrl, {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
          body: poll.toString(),
          signal: flow.signal,
        })
        status = response.status
        json = await response.json().catch(() => ({}))
      } catch (error) {
        if (flow.signal.aborted) return flow.finish('error', new Error('登录已取消'))
        continue
      }

      if (status >= 200 && status < 300) {
        const access = json.access_token
        if (typeof access === 'string' && access !== '') {
          const expiresIn = Number(json.expires_in)
          flow.finish('ok', {
            access,
            refreshToken: typeof json.refresh_token === 'string' ? json.refresh_token : undefined,
            expiresAt: Number.isFinite(expiresIn) && expiresIn > 0 ? Date.now() + expiresIn * 1000 : undefined,
          })
          return
        }
      }

      const errorCode = typeof json.error === 'string' ? json.error : ''
      if (errorCode === 'slow_down') {
        interval += 1000
        continue
      }
      if (errorCode === 'authorization_pending' || errorCode === '') continue
      if (errorCode === 'access_denied' || errorCode === 'expired_token') {
        flow.finish('error', new Error(errorCode === 'access_denied' ? '你取消了授权' : '设备码已过期'))
        return
      }
      continue
    }
    flow.finish('error', new Error('登录等待超时'))
  })().catch(error => flow.finish('error', error))

  return flow
}

/**
 * state 轮询（CodeBuddy / WorkBuddy 那一套）：
 *   1. POST ${endpoint}${statePath}?platform=... → { data: { state, authUrl } }
 *   2. 用户在浏览器打开 authUrl 完成登录
 *   3. GET ${endpoint}${tokenPath}?state=... 轮询，直到 data 里出现 token
 *
 * 平台会把 state 绑在账号上，所以只要 URL 打开了，轮询这边一定能等到结果。
 */
function startStatePollFlow(config) {
  const flow = makeFlowShell({ loginUrl: '', userCode: '' })
  let readyResolve
  flow.ready = new Promise(resolve => {
    readyResolve = resolve
  })
  const markReady = () => readyResolve()
  flow.wait.then(() => {}, () => {}).finally(markReady)

  const headers = {
    'content-type': 'application/json',
    accept: 'application/json',
    ...(config.userAgent ? { 'user-agent': config.userAgent } : {}),
    ...(config.domain ? { 'x-domain': config.domain } : {}),
    ...(config.headers ?? {}),
  }

  void (async () => {
    let state
    try {
      const url = new URL(`${config.endpoint}${config.statePath}`)
      if (config.platform) url.searchParams.set('platform', config.platform)
      const response = await fastFetch(url, {
        method: 'POST',
        headers,
        body: '{}',
        signal: flow.signal,
      })
      const json = await response.json().catch(() => ({}))
      const data = json?.data ?? json
      state = typeof data?.state === 'string' ? data.state : ''
      const authUrl = typeof data?.authUrl === 'string' ? data.authUrl : ''
      if (state === '' || authUrl === '') {
        throw new Error(`响应缺少 state/authUrl（HTTP ${response.status}）`)
      }
      flow.loginUrl = authUrl
    } catch (error) {
      flow.finish('error', new Error(`无法开始登录：${String(error?.message ?? error)}`))
      return
    }
    markReady()

    const deadline = Date.now() + (Number(config.timeoutMs) > 0 ? Number(config.timeoutMs) : OAUTH_TIMEOUT_MS)
    const interval = Number(config.intervalMs) > 0 ? Number(config.intervalMs) : 2000
    const accessField = config.accessField || 'accessToken'
    const refreshField = config.refreshField || 'refreshToken'

    let loopCount = 0
    while (Date.now() < deadline) {
      loopCount += 1
      // 前 30 轮 400ms 快探，之后转 1.5s —— 用户授权完能立刻被发现。
      const pollGap = loopCount <= POLL_FAST_ROUNDS ? POLL_FAST_MS : POLL_SLOW_MS
      if (loopCount % 10 === 1) probe("flow.poll", { n: loopCount, gap: pollGap })
      if (flow.signal.aborted) return flow.finish('error', new Error('登录已取消'))
      await sleepMs(pollGap, flow.signal)
      let json
      try {
        const url = new URL(`${config.endpoint}${config.tokenPath}`)
        url.searchParams.set('state', state)
        const response = await fastFetch(url, { method: 'GET', headers, signal: flow.signal })
        json = await response.json().catch(() => ({}))
        if (response.status !== 200) continue
      } catch {
        if (flow.signal.aborted) return flow.finish('error', new Error('登录已取消'))
        continue
      }
      const data = json?.data ?? json
      const access = data?.[accessField] ?? data?.access_token ?? data?.token
      if (typeof access === 'string' && access !== '') {
        const expiresIn = Number(data?.expiresIn ?? data?.expires_in)
        flow.finish('ok', {
          access,
          refreshToken:
            typeof data?.[refreshField] === 'string'
              ? data[refreshField]
              : typeof data?.refresh_token === 'string'
                ? data.refresh_token
                : undefined,
          expiresAt: Number.isFinite(expiresIn) && expiresIn > 0 ? Date.now() + expiresIn * 1000 : undefined,
        })
        return
      }
    }
    flow.finish('error', new Error('登录等待超时'))
  })().catch(error => flow.finish('error', error))

  return flow
}

/**
 * 回环回调 + 私有换凭证请求（LobsterAI 这一类）。
 *
 * 授权那半步是标准的：起监听、给 redirect_uri、等 ?code=。区别在换 token：
 * 平台要的是带 session 字段的私有 JSON（authCode / firstKeyfrom / uuid），
 * 返回也不是标准 access_token。
 *
 * tokenBody 里的模板变量：
 *   {{code}} {{state}} {{redirectUri}} {{now}} {{uuid}} {{firstKeyfrom}}
 * value 写成 "{{now}}" 会按字符串替换；需要数字的字段在模板里直接给出数字
 * 形态即可（平台一般都用字符串收）。
 * accessPath 用点号路径从响应里取凭证，如 "data.accessToken"。
 */
function startCodeCustomFlow(config) {
  const state = randomBytes(16).toString('hex')
  const uuid = randomBytes(16).toString('hex')
  const firstKeyfrom = String(Date.now())

  let settle
  const wait = new Promise((resolve, reject) => {
    settle = { resolve, reject }
  })
  let settled = false
  const finish = (kind, value) => {
    if (settled) return
    settled = true
    if (kind === 'ok') settle.resolve(value)
    else settle.reject(value)
  }

  const callbackPath = config.callbackPath || '/auth/callback'
  let loginUrl = ''
  let boundPort = 0

  const server = createServer((request, response) => {
    const url = new URL(request.url ?? '/', `http://127.0.0.1:${request.socket.localPort ?? 0}`)
    if (!url.pathname.startsWith(callbackPath)) {
      response.writeHead(404, OAUTH_CORS).end('not found')
      return
    }
    if (request.method === 'OPTIONS') {
      response.writeHead(204, OAUTH_CORS).end()
      return
    }
    const fail = reason => {
      try {
        response.writeHead(400, { ...OAUTH_CORS, 'content-type': 'text/html; charset=utf-8' })
        response.end(oauthPage('授权失败', reason))
      } catch {
        /* 已发出 */
      }
      finish('error', new Error(reason))
    }

    const errorCode = url.searchParams.get('error')
    if (errorCode !== null) {
      fail(`平台返回 ${errorCode}`)
      return
    }
    if (url.searchParams.get('state') !== state) {
      fail('state 不匹配，已中止本次授权')
      return
    }
    const code = url.searchParams.get('code')
    if (code === null || code === '') {
      fail('回调里没有 code')
      return
    }

    const redirectUri = `http://127.0.0.1:${boundPort}${callbackPath}`
    const vars = {
      code,
      state,
      redirectUri,
      now: String(Date.now()),
      uuid,
      firstKeyfrom,
    }
    const fill = value =>
      String(value).replace(/\{\{(\w+)\}\}/g, (_, key) => (key in vars ? vars[key] : ''))

    const bodyObject = {}
    for (const [key, value] of Object.entries(config.tokenBody ?? {})) bodyObject[key] = fill(value)

    void fetch(config.tokenUrl, {
      method: 'POST',
      headers: {
        accept: 'application/json',
        'content-type': 'application/json',
        ...(config.userAgent ? { 'user-agent': config.userAgent } : {}),
        ...(config.tokenHeaders ?? {}),
      },
      body: JSON.stringify(bodyObject),
    })
      .then(async tokenResponse => {
        const text = await tokenResponse.text()
        let json
        try {
          json = JSON.parse(text)
        } catch {
          json = undefined
        }
        if (!tokenResponse.ok || json === undefined) {
          throw new Error(`换取凭证失败 ${tokenResponse.status}：${text.slice(0, 200)}`)
        }
        const pick = (source, dotted) =>
          dotted.split('.').reduce((carry, key) => (carry === undefined || carry === null ? undefined : carry[key]), source)
        const access = pick(json, config.accessPath || 'data.accessToken')
        if (typeof access !== 'string' || access === '') {
          throw new Error('响应里找不到访问令牌')
        }
        const expiresIn = Number(pick(json, config.expiresInPath || 'data.expiresIn'))
        try {
          response.writeHead(200, { ...OAUTH_CORS, 'content-type': 'text/html; charset=utf-8' })
          response.end(oauthPage('授权成功', '可以关闭这个页面，回到 DSH。'))
        } catch {
          /* 已发出 */
        }
        finish('ok', {
          access,
          refreshToken: pick(json, config.refreshPath || 'data.refreshToken'),
          expiresAt: Number.isFinite(expiresIn) && expiresIn > 0 ? Date.now() + expiresIn * 1000 : undefined,
          // LobsterAI 的模型接口要把登录时的 keyfrom/uuid 原样带回去。
          uuid,
          firstKeyfrom,
          latestKeyfrom: String(Date.now()),
        })
      })
      .catch(error => fail(String(error?.message ?? error)))
  })

  return listenLoopback(server).then(port => {
    boundPort = port
    const redirectUri = `http://127.0.0.1:${port}${callbackPath}`
    const params = new URLSearchParams({ redirect_uri: redirectUri, state })
    for (const [key, value] of Object.entries(config.authorizeParams ?? {})) {
      params.set(key, String(value))
    }
    // 有些平台的登录页把 query 放在片段之后（`/portal#/login?...`）。
    // URL.searchParams 只会拼在 `#` 之前，那会生成一个平台不认的地址，
    // 所以含 `#` 时手动接在片段后面。
    if (config.authorizeUrl.includes('#')) {
      const [head, fragment] = config.authorizeUrl.split('#')
      const joiner = fragment.includes('?') ? '&' : '?'
      loginUrl = `${head}#${fragment}${joiner}${params.toString()}`
    } else {
      const url = new URL(config.authorizeUrl)
      for (const [key, value] of params.entries()) url.searchParams.set(key, value)
      loginUrl = url.toString()
    }

    const timer = setTimeout(() => finish('error', new Error('授权超时（10 分钟）')), OAUTH_TIMEOUT_MS)
    timer.unref?.()

    let closed = false
    const close = () => {
      if (closed) return
      closed = true
      clearTimeout(timer)
      try {
        server.close()
      } catch {
        /* 已关闭 */
      }
    }
    wait.then(close, close)

    return { loginUrl, userCode: '', wait, ready: Promise.resolve(), close, port }
  })
}

/**
 * TRAE（字节）的回环回调。
 *
 * 和标准授权码不同的两处：
 *   1. 回调 query 不是 `?code=`，而是直接塞 `refreshToken` / `userJwt`(JSON) /
 *      `userInfo`(JSON) / `authCodeInfo`；
 *   2. 拿到 refreshToken 还要 POST 一次 ExchangeToken 才换出 accessToken。
 *
 * 端口用随机回环即可 —— `auth_callback_url` 是我们交给平台的，平台照用，
 * 上游固定 18080 只是习惯，不是平台要求。
 */
function startTraeFlow(config) {
  const machineId = randomBytes(16).toString('hex')
  const deviceId = randomBytes(16).toString('hex')
  const traceId = (machineId + deviceId).slice(-16)

  let settle
  const wait = new Promise((resolve, reject) => {
    settle = { resolve, reject }
  })
  let settled = false
  const finish = (kind, value) => {
    if (settled) return
    settled = true
    if (kind === 'ok') settle.resolve(value)
    else settle.reject(value)
  }

  const callbackPath = config.callbackPath || '/authorize'

  const readJsonParam = raw => {
    if (raw === null || raw === '') return undefined
    for (const candidate of [raw, (() => { try { return decodeURIComponent(raw) } catch { return raw } })()]) {
      try {
        const parsed = JSON.parse(candidate)
        if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed
      } catch {
        /* 试下一个 */
      }
    }
    return undefined
  }
  const pickString = (source, ...keys) => {
    for (const key of keys) {
      const value = source?.[key]
      if (typeof value === 'string' && value !== '') return value
    }
    return ''
  }

  const server = createServer((request, response) => {
    const url = new URL(request.url ?? '/', `http://127.0.0.1:${request.socket.localPort ?? 0}`)
    if (!url.pathname.startsWith(callbackPath)) {
      response.writeHead(404, OAUTH_CORS).end('not found')
      return
    }
    if (request.method === 'OPTIONS') {
      response.writeHead(204, OAUTH_CORS).end()
      return
    }

    const query = url.searchParams
    const userJwt = readJsonParam(query.get('userJwt'))
    const userInfo = readJsonParam(query.get('userInfo'))
    const authCodeInfo = readJsonParam(query.get('authCodeInfo'))

    let refreshToken = query.get('refreshToken') ?? ''
    if (refreshToken === '') refreshToken = pickString(userJwt, 'RefreshToken', 'refreshToken')
    const directToken = refreshToken === '' ? pickString(userJwt, 'Token', 'token', 'accessToken') : ''
    const authCode =
      query.get('code') ??
      query.get('authCode') ??
      pickString(authCodeInfo, 'code', 'authCode') ??
      ''

    const fail = reason => {
      try {
        response.writeHead(400, { ...OAUTH_CORS, 'content-type': 'text/html; charset=utf-8' })
        response.end(oauthPage('授权失败', reason))
      } catch {
        /* 已发出 */
      }
      finish('error', new Error(reason))
    }

    const succeed = (access, refresh, extra = {}) => {
      try {
        response.writeHead(200, { ...OAUTH_CORS, 'content-type': 'text/html; charset=utf-8' })
        response.end(oauthPage('授权成功', '可以关闭这个页面，回到 DSH。'))
      } catch {
        /* 已发出 */
      }
      finish('ok', { access, refreshToken: refresh || undefined, ...extra })
    }

    const meta = {
      uid: pickString(userInfo, 'UserID', 'userId', 'uid'),
      machineId,
      deviceId,
    }

    if (refreshToken === '') {
      if (directToken !== '') {
        succeed(directToken, '', meta)
        return
      }
      if (authCode !== '') {
        fail('平台返回了 PKCE 授权码（code/authCodeInfo），该流程暂不支持')
        return
      }
      fail('回调未携带 refreshToken / userJwt.Token / code')
      return
    }

    // 有 refreshToken：再换一次 accessToken。
    void fetch(`${config.oauthHost}${config.exchangePath || '/cloudide/api/v3/trae/oauth/ExchangeToken'}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json',
        ...(config.userAgent ? { 'user-agent': config.userAgent } : {}),
      },
      body: JSON.stringify({
        ClientID: config.clientId,
        RefreshToken: refreshToken,
        ClientSecret: '-',
        UserID: '',
      }),
    })
      .then(async exchangeResponse => {
        const text = await exchangeResponse.text()
        let json
        try {
          json = JSON.parse(text)
        } catch {
          json = undefined
        }
        if (!exchangeResponse.ok || json === undefined) {
          throw new Error(`ExchangeToken 失败 HTTP ${exchangeResponse.status}：${text.slice(0, 160)}`)
        }
        const result = json.Result ?? json.result
        const access = pickString(result, 'Token', 'token', 'accessToken')
        if (access === '') throw new Error('ExchangeToken 响应缺少 Token')
        succeed(access, pickString(result, 'RefreshToken', 'refreshToken'), meta)
      })
      .catch(error => fail(String(error?.message ?? error)))
  })

  return listenLoopback(server).then(port => {
    const callbackUrl = `http://127.0.0.1:${port}${callbackPath}`
    const params = new URLSearchParams({
      login_version: '1',
      auth_from: 'solo',
      login_channel: 'native_ide',
      plugin_version: config.pluginVersion || '2.3.62834',
      auth_type: 'local',
      client_id: config.clientId,
      redirect: '0',
      login_trace_id: traceId,
      auth_callback_url: callbackUrl,
      machine_id: machineId,
      device_id: deviceId,
      x_device_id: deviceId,
      x_machine_id: machineId,
      x_device_brand: 'PC',
      x_device_type: 'PC',
      x_os_version: '1.0',
      x_app_version: config.ideVersion || '0.1.43',
      x_app_type: 'stable',
    })
    const loginUrl = `${config.consoleHost}/authorization?${params.toString()}`

    const timer = setTimeout(() => finish('error', new Error('登录超时（10 分钟）')), OAUTH_TIMEOUT_MS)
    timer.unref?.()

    let closed = false
    const close = () => {
      if (closed) return
      closed = true
      clearTimeout(timer)
      try {
        server.close()
      } catch {
        /* 已关闭 */
      }
    }
    wait.then(close, close)

    return { loginUrl, userCode: '', wait, ready: Promise.resolve(), close, port }
  })
}

/* ── 崩溃探针 ────────────────────────────────────────────────────────────
 *
 * 「点登录 → 整个 DSH 连接崩掉」这个问题光看代码猜不出来。这里埋一套
 * 同步写盘的探针：每条痕迹都用 appendFileSync 立刻落盘并 fsync 到文件描述符，
 * 进程被拖死、被 OOM 杀掉、事件循环卡住，**已经写下去的痕迹都还在**。
 *
 * 文件：/root/.dsh/account-models/login-probe.log（JSONL，一行一条）
 * 看的时候：tail -50 就能看到崩之前最后在做什么。
 *
 * 刻意写 /root 而不是 /sdcard：/sdcard 是 fuseblk，进程被杀时写盘容易丢。
 */

const LOGIN_PROBE_PATH = '/root/.dsh/account-models/login-probe.log'
/** 探针文件上限，超了就截断，别让日志无限长。 */
const LOGIN_PROBE_MAX_BYTES = 512 * 1024

let probeFd = -1
let probeFdSize = 0

/** 同步写一行 JSON 到探针文件。失败也绝不抛，探针不能影响主流程。 */
function probe(event, data) {
  try {
    const dir = path.dirname(LOGIN_PROBE_PATH)
    try {
      fs.mkdirSync(dir, { recursive: true })
    } catch {
      /* 已存在 */
    }
    if (probeFd < 0) {
      // 文件太大就重开截断，避免无限增长。
      try {
        const stat = fs.statSync(LOGIN_PROBE_PATH)
        if (stat.size > LOGIN_PROBE_MAX_BYTES) fs.truncateSync(LOGIN_PROBE_PATH, 0)
        probeFdSize = fs.statSync(LOGIN_PROBE_PATH).size
      } catch {
        probeFdSize = 0
      }
      probeFd = fs.openSync(LOGIN_PROBE_PATH, 'a')
    }
    const line =
      JSON.stringify({
        t: new Date().toISOString(),
        ms: Date.now(),
        // 内存占用最能说明「是不是被拖死」：堆涨到几百 MB 基本就是泄漏。
        rss: Math.round(process.memoryUsage().rss / 1048576),
        heap: Math.round(process.memoryUsage().heapUsed / 1048576),
        ev: event,
        ...data,
      }) + '\n'
    fs.writeSync(probeFd, line)
    // 立刻刷到磁盘：进程下一秒被 kill 也不丢这一行。
    try {
      fs.fsyncSync(probeFd)
    } catch {
      /* 某些文件系统不支持 fsync */
    }
    probeFdSize += line.length
    if (probeFdSize > LOGIN_PROBE_MAX_BYTES) {
      try {
        fs.closeSync(probeFd)
      } catch {
        /* 已关闭 */
      }
      probeFd = -1
      probeFdSize = 0
    }
  } catch {
    /* 探针自身绝不能抛 */
  }
}

/* ── 签到结果日志 ────────────────────────────────────────────────────────
 *
 * 为什么单独一个文件：`checkin.all` 的失败明细只随 RPC 返回给前端，页面一
 * 刷新就没了；而金额为 0 的成功连台账都进不去（recordCheckin 只记 > 0）。
 * 于是「刚才一键签到到底成了几个、败在哪」事后无从查证。
 *
 * 这里把每一条签到结果同步落盘（写 + fsync），进程被拖死也留得下。
 * 不和 login-probe.log 混在一起：那个文件记的是账号轮换，写入量大（几十万
 * 行），512KB 上限很快就会把签到记录挤掉。
 *
 * 文件：/root/.dsh/account-models/checkin.log（JSONL）
 */
const CHECKIN_LOG_PATH = '/root/.dsh/account-models/checkin.log'
/** 上限到了就滚动一代（改名 .1），而不是直接清空 —— 上一批记录还查得到。 */
const CHECKIN_LOG_MAX_BYTES = 256 * 1024

let checkinFd = -1
let checkinFdSize = 0

/** 同步写一行签到结果。失败也绝不抛 —— 日志不能影响签到本身。 */
function checkinLog(event, data) {
  try {
    const dir = path.dirname(CHECKIN_LOG_PATH)
    try {
      fs.mkdirSync(dir, { recursive: true })
    } catch {
      /* 已存在 */
    }
    if (checkinFd < 0) {
      try {
        checkinFdSize = fs.statSync(CHECKIN_LOG_PATH).size
      } catch {
        checkinFdSize = 0
      }
      checkinFd = fs.openSync(CHECKIN_LOG_PATH, 'a')
    }
    const line =
      JSON.stringify({ t: new Date().toISOString(), ms: Date.now(), ev: event, ...data }) + '\n'
    fs.writeSync(checkinFd, line)
    try {
      fs.fsyncSync(checkinFd)
    } catch {
      /* 某些文件系统不支持 fsync */
    }
    checkinFdSize += Buffer.byteLength(line)
    if (checkinFdSize > CHECKIN_LOG_MAX_BYTES) {
      // 滚动：关掉 → 旧文件改名 .1（覆盖上一代）→ 下次写入重开新文件。
      try {
        fs.closeSync(checkinFd)
      } catch {
        /* 已关闭 */
      }
      checkinFd = -1
      checkinFdSize = 0
      try {
        fs.renameSync(CHECKIN_LOG_PATH, `${CHECKIN_LOG_PATH}.1`)
      } catch {
        /* 改不了名就算了，下次照样追加 */
      }
    }
  } catch {
    /* 日志自身绝不能抛 */
  }
}

/**
 * 事件循环延迟心跳。
 *
 * 这是判断「宿主是不是被拖死」最直接的指标：延迟几十毫秒正常，
 * 一旦涨到几百毫秒甚至几秒，说明有人在同步占着事件循环 ——
 * DSH 的 WebSocket 心跳正是在这时候发不出去，界面显示「重新连接中」。
 *
 * 平时不跑；只有登录进行中（LOGIN_FLOWS 非空）或者显式开启时才采样，
 * 免得白白写日志。
 */
let heartbeatTimer = null

function startHeartbeat() {
  if (heartbeatTimer !== null) return
  let expected = Date.now() + 1000
  heartbeatTimer = setInterval(() => {
    const now = Date.now()
    const lag = now - expected
    expected = now + 1000
    // 只在有登录在跑、或延迟异常时才记，避免平时刷日志。
    if (LOGIN_FLOWS.size > 0 || lag > 200) {
      probe('heartbeat', { lagMs: lag, liveFlows: LOGIN_FLOWS.size })
    }
  }, 1000)
  heartbeatTimer.unref?.()
}

/** 把探针文件清空（用户点「开始诊断」时调）。 */
function probeReset() {
  try {
    if (probeFd >= 0) {
      try {
        fs.closeSync(probeFd)
      } catch {
        /* 已关闭 */
      }
      probeFd = -1
    }
    fs.mkdirSync(path.dirname(LOGIN_PROBE_PATH), { recursive: true })
    fs.writeFileSync(
      LOGIN_PROBE_PATH,
      JSON.stringify({ t: new Date().toISOString(), ev: 'probe-start', pid: process.pid }) + '\n',
    )
    probeFdSize = 0
    return true
  } catch {
    return false
  }
}

/** 读回探针内容（诊断接口用）。 */
function probeRead(limit = 200) {
  try {
    const text = fs.readFileSync(LOGIN_PROBE_PATH, 'utf8')
    const lines = text.split('\n').filter(line => line !== '')
    return lines.slice(-limit)
  } catch {
    return []
  }
}

/**
 * 给整个进程挂上「快死之前留句话」的钩子。
 *
 * 同步写盘，所以即使是 unhandledRejection 导致进程退出，这条也能留下。
 * 只在第一次 apply 时挂一次。
 */
let probeHooksInstalled = false
function installProbeHooks() {
  if (probeHooksInstalled === true) return
  probeHooksInstalled = true
  try {
    process.on('uncaughtException', error => {
      probe('uncaughtException', {
        message: String(error?.message ?? error),
        stack: String(error?.stack ?? '').slice(0, 1200),
      })
    })
    process.on('unhandledRejection', reason => {
      probe('unhandledRejection', {
        message: String(reason?.message ?? reason),
        stack: String(reason?.stack ?? '').slice(0, 1200),
      })
    })
    process.on('warning', warning => {
      // MaxListenersExceededWarning 这类往往是泄漏的前兆，值得记。
      probe('processWarning', {
        name: String(warning?.name ?? ''),
        message: String(warning?.message ?? '').slice(0, 400),
      })
    })
  } catch {
    /* 挂不上就算了 */
  }
}

/* ── Loomy 微信扫码登录 ──────────────────────────────────────────────────
 *
 * 微信开放平台的标准 qrconnect 流程。不像短信，这个不用用户在插件里输入，
 * 扫码确认后就拿到凭据，所以能直接套 qr-poll 那套「给个链接让用户看」的壳。
 *
 * 状态码（微信 long-poll 返回的 wx_errcode）：
 *   408 等待扫码（常态，每次长轮询挂 20 秒才返回）
 *   404 已扫码，等用户在手机上点确认
 *   405 已确认，wx_code 就在这一帧 —— 拿它去换 Loomy session
 *   403 用户取消
 *   402 二维码过期
 *
 * 换到的 wx_code 交给 bindLoomyThirdAccount。返回 bind=1 说明这个微信号
 * 已经绑过手机，直接拿 session；bind=0 则还要补一次手机绑定，那种情况
 * 这里就按失败处理并提示用户改用短信登录 —— 插件里没法插一步额外表单。
 */

const LOOMY_WECHAT_APP_ID = 'wx18d60be432287cf8'
const LOOMY_WECHAT_REDIRECT_URI = 'https://loomy.xunfei.cn/oauth/wechat/callback'
const LOOMY_WECHAT_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'

function loomyWechatAuthUrl(state) {
  const params = new URLSearchParams({
    appid: LOOMY_WECHAT_APP_ID,
    redirect_uri: LOOMY_WECHAT_REDIRECT_URI,
    response_type: 'code',
    scope: 'snsapi_login',
    state,
  })
  return `https://open.weixin.qq.com/connect/qrconnect?${params.toString()}#wechat_redirect`
}

/** 从微信授权页 HTML 里抠出二维码 uuid。 */
function loomyWechatUuidFrom(html) {
  if (typeof html !== 'string' || html === '') return ''
  const pattern = /^[A-Za-z0-9_\-=+/]{6,64}$/
  const fromImg = html.match(/\/connect\/qrcode\/([A-Za-z0-9_\-=+/]+)/)
  if (fromImg !== null && pattern.test(String(fromImg[1] ?? ''))) return String(fromImg[1])
  const fromPoll = html.match(/l\/qrconnect\?uuid=([A-Za-z0-9_\-=+/]+)/)
  if (fromPoll !== null && pattern.test(String(fromPoll[1] ?? ''))) return String(fromPoll[1])
  return ''
}

/** 向微信申请一个二维码 uuid。 */
async function loomyWechatFetchUuid() {
  const authUrl = loomyWechatAuthUrl(randomUUID())
  const response = await fastFetch(authUrl, {
    headers: { 'user-agent': LOOMY_WECHAT_UA, referer: 'https://open.weixin.qq.com/' },
    timeoutMs: 30000,
  })
  if (response.ok !== true) throw new Error(`微信授权页返回 HTTP ${response.status}`)
  const html = await response.text()
  const uuid = loomyWechatUuidFrom(html)
  if (uuid === '') throw new Error('微信授权页未包含二维码 uuid（页面结构可能已变）')
  return uuid
}

/**
 * 把二维码下载下来转成 data URL。
 *
 * 前端直接 <img src="data:..."> 就能显示，不需要弹浏览器 ——
 * 手机上尤其重要：让用户切到浏览器看一张图再切回来，体验很差。
 */
async function loomyWechatQrDataUrl(uuid) {
  const url = 'https://open.weixin.qq.com/connect/qrcode/' + encodeURIComponent(uuid)
  const response = await fastFetch(url, {
    headers: { 'user-agent': LOOMY_WECHAT_UA },
    timeoutMs: 25000,
  })
  if (response.ok !== true) throw new Error('二维码下载失败（HTTP ' + response.status + '）')
  const bytes = await response.buffer()
  if (bytes.length < 200) throw new Error('二维码响应不是图片（可能是错误页）')
  // 认一下类型：微信给的是 JPEG，但别写死。
  let mime = ''
  if (bytes[0] === 0xff && bytes[1] === 0xd8) mime = 'image/jpeg'
  else if (bytes[0] === 0x89 && bytes[1] === 0x50) mime = 'image/png'
  else if (bytes[0] === 0x47 && bytes[1] === 0x49) mime = 'image/gif'
  if (mime === '') throw new Error('二维码格式无法识别')
  return 'data:' + mime + ';base64,' + bytes.toString('base64')
}

/**
 * 用微信 wx_code 换 Loomy session。
 *
 * 返回 { session, userId, phone, nickname }；需要补绑手机时抛出可读错误。
 */
async function loomyWechatExchange(wxCode) {
  const data = await loomyAccountPost('/login/thirdAccount/bind/auth', {
    tcode: { code: wxCode },
    type: 'wx',
  })
  const rcode = typeof data?.rcode === 'string' ? data.rcode : ''
  if (rcode === '') throw new Error('微信授权响应缺少 rcode')
  const bind = data?.bind === 1 ? 1 : 0
  const nickname = typeof data?.nickname === 'string' ? data.nickname : ''
  if (bind !== 1) {
    // 这个微信号没绑过手机号，平台要求先绑。插件这边插不进那步表单，
    // 如实告诉用户去用手机号登录，别让他在「等待中」干耗。
    throw new Error('该微信号还没绑定过手机号，请改用「手机号登录」')
  }
  const login = await loomyAccountPost('/login/thirdAccount/bind/skip', { rcode, expire: LOOMY_SESSION_TTL_SECONDS })
  const session = typeof login?.session === 'string' ? login.session : ''
  const userId = typeof login?.userid === 'string' ? login.userid : ''
  if (session === '') throw new Error('登录响应缺少 session')
  if (userId === '') throw new Error('登录响应缺少 userid')
  return { session, userId, phone: '', nickname }
}

/**
 * 微信扫码登录。
 *
 * loginUrl 直接指向微信的二维码图片地址 —— 浏览器打开就是那张码，
 * 用微信扫一下即可，不需要插件托管任何页面。
 *
 * 微信 qrconnect 是**长轮询**：一次请求会挂 20 秒才返回 408。
 * 所以这里不能像普通轮询那样 sleep 再请求，而是连着发，靠上游超时控制节奏。
 */
function startLoomyWechatFlow(config) {
  const flow = makeFlowShell({ loginUrl: '', userCode: '' })
  const timeoutMs = Number(config?.timeoutMs) > 0 ? Number(config.timeoutMs) : 300_000

  void (async () => {
    const uuid = await loomyWechatFetchUuid()
    let qrDataUrl = ''
    try {
      qrDataUrl = await loomyWechatQrDataUrl(uuid)
    } catch (error) {
      void error
    }
    flow.announce({
      status: 'running',
      loginUrl: 'https://open.weixin.qq.com/connect/qrcode/' + encodeURIComponent(uuid),
      qrImage: qrDataUrl,
    })
    const authUrl = loomyWechatAuthUrl(randomUUID())
    const deadline = Date.now() + timeoutMs
    let lastErrcode = ''
    let loopCount = 0
    while (Date.now() < deadline) {
      loopCount += 1
      // 前 30 轮 400ms 快探，之后转 1.5s —— 用户授权完能立刻被发现。
      const pollGap = loopCount <= POLL_FAST_ROUNDS ? POLL_FAST_MS : POLL_SLOW_MS
      if (loopCount % 10 === 1) probe("flow.poll", { n: loopCount, gap: pollGap })
      if (flow.cancelled === true) return
      const query = `uuid=${encodeURIComponent(uuid)}` + (lastErrcode === '' ? '' : `&last=${encodeURIComponent(lastErrcode)}`) + `&_=${Date.now()}`
      let body = ''
      try {
        const response = await fastFetch(`https://long.open.weixin.qq.com/connect/l/qrconnect?${query}`, {
          headers: { 'user-agent': LOOMY_WECHAT_UA, referer: authUrl },
          timeoutMs: 40_000,
        })
        body = await response.text()
      } catch {
        // 长轮询超时是常态，继续下一轮 —— 但必须让出时间片，
        // 否则断网时会变成忙等，直接把宿主拖死。
        await sleepMs(SPIN_GUARD_MS)
        continue
      }
      const errcode = (body.match(/wx_errcode\s*=\s*(\d+)/) ?? [])[1] ?? ''
      const wxCode = (body.match(/wx_code\s*=\s*'([^']*)'/) ?? [])[1] ?? ''
      if (errcode !== '') lastErrcode = errcode

      if (errcode === '405') {
        if (wxCode === '') continue
        const out = await loomyWechatExchange(wxCode)
        flow.finish('ok', { access: out.session, uid: out.userId, nickname: out.nickname })
        return
      }
      if (errcode === '403') {
        flow.finish('error', new Error('你在手机上取消了登录'))
        return
      }
      if (errcode === '402') {
        flow.finish('error', new Error('二维码已过期，请重新发起登录'))
        return
      }
      // 408 等待扫码、404 已扫待确认，都继续。
    }
    flow.finish('error', new Error('二维码登录超时'))
  })().catch(error => flow.finish('error', error))

  return flow
}

/* ── Loomy（讯飞）：短信验证码登录 ───────────────────────────────────────
 *
 * Loomy 没有浏览器 OAuth，它的登录是**手机号 + 短信验证码**两步：
 *   POST /login/phone/sendMsgCode   发码，拿 msgid
 *   POST /login/phone/checkCode     提交 phone+mcode+msgid，拿 session + userid
 *
 * 请求要讯飞的 HMAC-SHA1 签名（accessKeyId/Secret 是官方 CLI 内置的公开值，
 * 取自 loomy 前端 .env.prod）。算法：把 method/path/md5/contentType/date/nonce
 * 用 \n 拼起来，再用 accessKeySecret 做 HMAC-SHA1、base64。
 *
 * 因为要用户输手机号和验证码，这条流程分成两个 RPC：
 *   login.sms.send    发码，返回 msgid
 *   login.sms.verify  校验，成功即落凭证
 * 微信扫码那条路也留着（loomy-wechat），但手机上扫自己屏幕不方便，
 * 默认走短信。
 */

/**
 * 轮询失败后的最小间隔。
 *
 * 没有这个，任何一条「请求失败就 continue」的循环在断网时会变成**忙等**：
 * fastFetch 立刻抛错 → continue → 立刻再请求 → 再抛错……
 * 每秒上万次，把宿主事件循环占满，DSH 的 WebSocket 心跳发不出去，
 * 界面上就是「重新连接中…」一直转圈。
 *
 * 这就是「点登录 → 整个网络连接崩掉」的真正原因。
 */
/**
 * 登录轮询的两种节奏。
 *
 * 用户点完浏览器里的「授权」，插件只能靠轮询发现问题 —— 轮询越慢，
 * 用户就越觉得「授权了还要等一下」。所以前面几轮用快节奏（400ms），
 * 快速抓住刚授权的那一下；过一会儿还没好说明用户还没点完，
 * 退回慢节奏（1.5s）省流量和上游压力。
 */
const POLL_FAST_MS = 400
const POLL_SLOW_MS = 1500
/** 用快节奏跑多少轮之后转慢。按 400ms 算，约 12 秒。 */
const POLL_FAST_ROUNDS = 30

const SPIN_GUARD_MS = 1200

const LOOMY_ACCOUNT_BASE = 'https://account.xfinfr.com'
/** 官方 CLI 内置的公开值，不是用户凭据。 */
const LOOMY_ACCESS_KEY_ID = '2thryby66wxi53sk'
const LOOMY_ACCESS_KEY_SECRET = 'zsak6eadrbawz683wf5r3m2snrwj868r'
const LOOMY_APP_ID = 'GM3LOOMY'
const LOOMY_OK_CODE = '000000'
const LOOMY_SMS_TTL_SECONDS = 300
const LOOMY_SESSION_TTL_SECONDS = 1209600

/** RFC3986 转义（讯飞签名要求，比 encodeURIComponent 更严格）。 */
function loomyEscape(value) {
  return encodeURIComponent(String(value))
    .replace(/!/g, '%21')
    .replace(/'/g, '%27')
    .replace(/\(/g, '%28')
    .replace(/\)/g, '%29')
    .replace(/\*/g, '%2A')
}

function loomyContentMd5(body) {
  if (body === '') return ''
  return createHash('md5').update(body, 'utf8').digest('base64')
}

/**
 * 生成讯飞账号接口的签名头。
 *
 * 签名串固定 9 行：
 *   METHOD \n escapedPath \n escapedQuery \n contentMD5 \n contentType \n
 *   Date \n Nonce \n signedHeaders \n canonicalizedHeaders
 */
function loomyAuthHeaders({ method, path, body, contentType = 'application/json' }) {
  const date = new Date().toUTCString()
  const nonce = randomUUID()
  const md5 = loomyContentMd5(body)
  const escapedPath = path.startsWith('/') ? path : `/${path}`
  const stringToSign = [
    method.toUpperCase(),
    escapedPath,
    '',
    md5,
    contentType,
    date,
    nonce,
    '',
    '',
  ].join('\n')
  const signature = createHmac('sha1', LOOMY_ACCESS_KEY_SECRET)
    .update(stringToSign, 'utf8')
    .digest('base64')
  const headers = {
    authorization: `account ${LOOMY_ACCESS_KEY_ID}:${signature}`,
    date,
    nonce,
    'content-type': contentType,
  }
  if (md5 !== '') headers['content-md5'] = md5
  return headers
}

/** 拼讯飞账号接口的请求体。 */
function loomyAccountBody(param) {
  return JSON.stringify({
    base: {
      appid: LOOMY_APP_ID,
      modelid: 'Web',
      version: '1.0.0',
      devid: 'web',
      // 客户端在 Windows 上发的也是 macOS，照抄别改。
      ua: 'Loomy|Desktop|Electron|macOS',
      traceid: randomUUID().replace(/-/g, ''),
    },
    param,
  })
}

/** 解析讯飞响应信封：只有 code === '000000' 才算成功。 */
function parseLoomyEnvelope(payload) {
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
    return { ok: false, message: '响应不是 JSON 对象' }
  }
  const code = typeof payload.code === 'string' ? payload.code : ''
  const desc =
    typeof payload.desc === 'string' && payload.desc !== ''
      ? payload.desc
      : typeof payload.message === 'string'
        ? payload.message
        : ''
  if (code !== LOOMY_OK_CODE) {
    return { ok: false, message: desc !== '' ? desc : `业务错误 ${code || '(缺 code)'}` }
  }
  return { ok: true, data: payload.data }
}

/** 调一次讯飞账号接口。 */
async function loomyAccountPost(path, param) {
  const body = loomyAccountBody(param)
  const headers = loomyAuthHeaders({ method: 'POST', path, body })
  const response = await fastFetch(`${LOOMY_ACCOUNT_BASE}${path}`, {
    method: 'POST',
    headers,
    body,
    timeoutMs: 30000,
  })
  const text = await response.text()
  let parsed = null
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new Error(`讯飞账号响应不是 JSON（${path}，HTTP ${response.status}）：${text.slice(0, 120)}`)
  }
  const envelope = parseLoomyEnvelope(parsed)
  if (envelope.ok !== true) {
    throw new Error(envelope.message || `讯飞账号请求失败（${path}）`)
  }
  return envelope.data
}

/** 第一步：发短信验证码，返回 msgid。 */
async function loomySendSmsCode(phone) {
  const data = await loomyAccountPost('/login/phone/sendMsgCode', {
    ccode: '86',
    phone,
    expire: LOOMY_SMS_TTL_SECONDS,
  })
  const msgid = typeof data?.msgid === 'string' ? data.msgid : ''
  if (msgid === '') throw new Error('短信验证码响应缺少 msgid')
  return msgid
}

/** 第二步：提交验证码，换 session + userid。 */
async function loomyVerifySmsCode(phone, code, msgid) {
  const data = await loomyAccountPost('/login/phone/checkCode', {
    ccode: '86',
    phone,
    mcode: code,
    msgid,
    expire: LOOMY_SESSION_TTL_SECONDS,
  })
  const session = typeof data?.session === 'string' ? data.session : ''
  const userId = typeof data?.userid === 'string' ? data.userid : ''
  if (session === '') throw new Error('登录响应缺少 session')
  if (userId === '') throw new Error('登录响应缺少 userid')
  return { session, userId }
}

/**
 * 二维码轮询（Raccoon 这一类）。
 *
 * 二维码的码是**本地生成**的，不需要先向平台申请；浏览器只要显示
 * `${apiBase}${qrImagePath}?code=...` 这张图，用户扫码登录后，插件这边
 * POST 轮询就能拿到 token。
 *
 * 所以这里不需要托管任何 HTML 页面 —— loginUrl 直接指向那张二维码图片，
 * 用户在浏览器里看到码、扫一下，这边轮询到 success 就完成。
 */
function startQrPollFlow(config) {
  const code = randomBytes(16).toString('hex')
  const params = new URLSearchParams({ code })
  if (config.qrAppname) params.set('appname', config.qrAppname)
  const loginUrl = `${config.apiBase}${config.qrImagePath || '/login/mp'}?${params.toString()}`

  const flow = makeFlowShell({ loginUrl, userCode: '' })

  void (async () => {
    const deadline = Date.now() + (Number(config.timeoutMs) > 0 ? Number(config.timeoutMs) : OAUTH_TIMEOUT_MS)
    const interval = Number(config.intervalMs) > 0 ? Number(config.intervalMs) : 2000
    const bodyKey = config.pollBodyKey || 'qrcode_code'
    const headers = {
      'content-type': 'application/json',
      accept: 'application/json',
      ...(config.userAgent ? { 'user-agent': config.userAgent } : {}),
      ...(config.headers ?? {}),
    }

    let loopCount = 0
    while (Date.now() < deadline) {
      loopCount += 1
      // 前 30 轮 400ms 快探，之后转 1.5s —— 用户授权完能立刻被发现。
      const pollGap = loopCount <= POLL_FAST_ROUNDS ? POLL_FAST_MS : POLL_SLOW_MS
      if (loopCount % 10 === 1) probe("flow.poll", { n: loopCount, gap: pollGap })
      if (flow.signal.aborted) return flow.finish('error', new Error('登录已取消'))
      await sleepMs(pollGap, flow.signal)
      let json
      try {
        const response = await fastFetch(config.pollUrl, {
          method: 'POST',
          headers,
          body: JSON.stringify({ [bodyKey]: code }),
          signal: flow.signal,
        })
        json = await response.json().catch(() => ({}))
      } catch {
        if (flow.signal.aborted) return flow.finish('error', new Error('登录已取消'))
        continue
      }

      const data = json?.data
      const status = typeof data?.status === 'string' ? data.status : ''
      if (status === 'canceled') {
        flow.finish('error', new Error('你在手机上取消了登录'))
        return
      }
      if (status === 'success') {
        const access = data?.access_token ?? data?.accessToken
        if (typeof access === 'string' && access !== '') {
          const expRaw = data?.expires_at ?? data?.expiresAt
          const expNum = Number(expRaw)
          flow.finish('ok', {
            access,
            refreshToken:
              typeof data?.refresh_token === 'string'
                ? data.refresh_token
                : typeof data?.refreshToken === 'string'
                  ? data.refreshToken
                  : undefined,
            // 平台给的是秒级时间戳或毫秒；太小的值当秒处理。
            expiresAt:
              Number.isFinite(expNum) && expNum > 0
                ? expNum < 1e12
                  ? expNum * 1000
                  : expNum
                : undefined,
          })
          return
        }
      }
      // pending / logging / 未知状态都继续等
    }
    flow.finish('error', new Error('二维码登录超时'))
  })().catch(error => flow.finish('error', error))

  return flow
}

/**
 * CLI OAuth：init 拿授权链接 + flow_id，然后轮询直到用户点确认。
 *
 * ZCode（智谱）就是这个流程：官方 CLI 用 POST /api/v1/oauth/cli/init
 * 开一个 flow，把 authorize_url 交给用户，再 GET /api/v1/oauth/cli/poll/{flowId}
 * 等结果。这里的 Bearer 是**本次会话随机生成的密钥**，不是用户凭据 ——
 * 上游就是这么设计的，用它来认领自己的那次 flow。
 *
 * 与 device-standard 的区别：那个走 RFC 8628 标准 device_code 请求体，
 * 这个完全是平台私有的 init/poll 形状，所以单独一类。
 */
async function startCliOAuthFlow(login) {
  // createFlow 从来就没定义过（点下去直接 ReferenceError），
  // 这里用统一的 makeFlowShell。
  const flow = makeFlowShell({ loginUrl: '', userCode: '' })
  // ZCode 的 authorize_url 要等 init 返回才有，所以 ready 得自己控制：
  // account.login 会 await ready 之后再读 loginUrl，太早兑现就只能拿到空串，
  // 前端于是没有链接可跳转。
  let markZcodeReady
  flow.ready = new Promise(resolve => {
    markZcodeReady = resolve
  })
  const initUrl = login.initUrl
  const pollBase = String(login.pollBase ?? '').replace(/\/+$/, '')
  const appVersion = String(login.appVersion ?? '1.0.0')
  const provider = String(login.provider ?? '')
  const pollIntervalMs = Number(login.pollIntervalMs) > 0 ? Number(login.pollIntervalMs) : 2000
  const timeoutMs = Number(login.timeoutMs) > 0 ? Number(login.timeoutMs) : 300_000

  // 会话密钥：认领自己那次 flow 用，不是用户凭据。
  const flowSecret = randomBytes(32).toString('hex')
  const headers = {
    authorization: `Bearer ${flowSecret}`,
    'content-type': 'application/json',
    'user-agent': `${login.userAgent ?? 'CLI'}/${appVersion}`,
    ...(login.initHeaders ?? {}),
  }

  void (async () => {
    let flowId = ''
    let authorizeUrl = ''
    let intervalMs = pollIntervalMs
    try {
      const response = await fastFetch(initUrl, {
        method: 'POST',
        headers,
        body: JSON.stringify(provider === '' ? {} : { provider }),
        timeoutMs: 30_000,
      })
      const text = await response.text()
      if (!response.ok) {
        throw new Error(`授权初始化失败（HTTP ${response.status}）：${text.slice(0, 200)}`)
      }
      let parsed = null
      try {
        parsed = JSON.parse(text)
      } catch {
        throw new Error(`授权初始化响应不是 JSON：${text.slice(0, 200)}`)
      }
      const data = parsed?.data ?? parsed
      flowId = String(data?.flow_id ?? data?.flowId ?? '')
      authorizeUrl = String(data?.authorize_url ?? data?.authorizeUrl ?? '')
      if (flowId === '') throw new Error('授权初始化响应缺 flow_id')
      if (!/^https:\/\//i.test(authorizeUrl)) throw new Error('授权初始化响应缺合法的 authorize_url')
      const serverInterval = Number(data?.poll_interval_sec)
      if (Number.isFinite(serverInterval) && serverInterval >= 1) intervalMs = serverInterval * 1000
      // 把链接交给界面，并放行 account.login —— 前端拿到 URL 才能弹窗跳转。
      flow.announce({ status: 'running', loginUrl: authorizeUrl })
      markZcodeReady()
    } catch (error) {
      markZcodeReady()
      flow.finish('error', error)
      return
    }

    const deadline = Date.now() + timeoutMs
    let loopCount = 0
    while (Date.now() < deadline) {
      loopCount += 1
      // 前 30 轮 400ms 快探，之后转 1.5s —— 用户授权完能立刻被发现。
      const pollGap = loopCount <= POLL_FAST_ROUNDS ? POLL_FAST_MS : POLL_SLOW_MS
      if (loopCount % 10 === 1) probe("flow.poll", { n: loopCount, gap: pollGap })
      if (flow.cancelled === true) return
      let outcome = { kind: 'pending' }
      try {
        const response = await fastFetch(`${pollBase}${login.pollPath}/${encodeURIComponent(flowId)}`, {
          method: 'GET',
          headers: {
            authorization: `Bearer ${flowSecret}`,
            'user-agent': `${login.userAgent ?? 'CLI'}/${appVersion}`,
            ...(login.pollHeaders ?? {}),
          },
          timeoutMs: 20_000,
        })
        const status = response.status
        // 4xx（除了 408/429）说明这次 flow 已经废了，别再等。
        if (status >= 400 && status < 500 && status !== 408 && status !== 429) {
          const text = await response.text().catch(() => '')
          outcome = { kind: 'failed', message: `轮询被拒（HTTP ${status}）：${text.slice(0, 200)}` }
        } else if (response.ok) {
          let parsed = null
          try {
            parsed = await response.json()
          } catch {
            parsed = null
          }
          const data = parsed?.data
          const okCode = parsed?.code === undefined || parsed?.code === 0
          if (okCode && data !== null && data !== undefined) {
            const state = String(data.status ?? '')
            if (state === 'ready') {
              outcome = { kind: 'ready', data }
            } else if (state === 'failed') {
              outcome = { kind: 'failed', message: '用户拒绝授权或授权失败' }
            }
          }
        }
      } catch (error) {
        // 网络抖动不算失败：继续等，超时自然会结束。
        // 但一定要 sleep，否则请求连续失败时会忙等把宿主拖死。
        void error
        outcome = { kind: 'pending' }
        await sleepMs(SPIN_GUARD_MS)
      }

      if (outcome.kind === 'ready') {
        const picked = pickCliOAuthCredential(login, outcome.data)
        if (picked.error !== undefined) flow.finish('error', new Error(picked.error))
        else flow.finish('ok', picked.value)
        return
      }
      if (outcome.kind === 'failed') {
        flow.finish('error', new Error(outcome.message))
        return
      }
      await new Promise(resolve => {
        // 用动起来的节奏：前 30 轮 400ms，之后 1.5s。
        // 上游若要求更慢（poll_interval_sec > 1.5s）就尊重它。
        const timer = setTimeout(resolve, Math.max(pollGap, Math.min(intervalMs, POLL_SLOW_MS)))
        timer.unref?.()
      })
    }
    flow.finish('error', new Error('授权超时，请重新发起登录'))
  })().catch(error => flow.finish('error', error))

  return flow
}

/** 从 CLI OAuth 的 ready 响应里挑出要存的凭据。 */
function pickCliOAuthCredential(login, data) {
  const tokenPath = String(login.tokenPath ?? '')
  const userIdPath = String(login.userIdPath ?? '')
  const at = node => (node === null || node === undefined ? undefined : node)
  const dig = (obj, dotted) => {
    if (dotted === '') return obj
    let cur = obj
    for (const key of dotted.split('.')) {
      if (cur === null || cur === undefined || typeof cur !== 'object') return undefined
      cur = cur[key]
    }
    return cur
  }
  /**
   * token 可能在好几个位置之一。
   *
   * ZCode 的 ready 响应里，第三方 access_token 会放在 data.zai 或
   * data.bigmodel 中 —— **两者不一定同时有**，取决于用户是用智谱账号还是
   * 别的 provider 登的。写死一个路径就会出现「授权成功了却说没 token」。
   * 这里按顺序挨个试，取第一个非空的。
   */
  const candidates = []
  if (typeof login.tokenPaths === 'object' && login.tokenPaths !== null) {
    for (const value of Object.values(login.tokenPaths)) {
      if (typeof value === 'string' && value !== '') candidates.push(value)
    }
  }
  if (tokenPath !== '') candidates.push(tokenPath)
  candidates.push('token', 'access_token', 'accessToken', 'zai.access_token', 'bigmodel.access_token', 'data.token')

  let token = ''
  for (const path of candidates) {
    const got = dig(at(data), path)
    if (typeof got === 'string' && got !== '') {
      token = got
      break
    }
  }
  const userId = dig(at(data), userIdPath) ?? dig(at(data), 'user.user_id') ?? dig(at(data), 'user.id') ?? dig(at(data), 'user_id')
  if (token === '') {
    // 把实际收到的字段名列出来，比一句「没有 token」有用得多。
    const seen = data !== null && typeof data === 'object' ? Object.keys(data).join(',') : typeof data
    return { error: `授权成功但响应里没有 token（收到的字段：${seen}）` }
  }
  // 凭据按 JSON 存，和 TRAE 一样 —— 后续请求可能还要 user id 之类的字段。
  const secret = { access_token: token }
  if (typeof userId === 'string' && userId !== '') secret.user_id = userId
  // ZCode 的 X-Device-Mid 是**客户端自己生成的 UUID**（上游不返回），
  // 每次登录生成一个并跟凭据一起存下来，后续请求一直用它。
  if (login.needsDeviceMid === true && typeof secret.device_mid !== 'string') {
    secret.device_mid = randomUUID()
  }
  const extra = login.extraFields
  if (extra !== null && typeof extra === 'object') {
    for (const [key, path] of Object.entries(extra)) {
      const got = dig(at(data), String(path))
      if (typeof got === 'string' && got !== '') secret[key] = got
    }
  }
  // 返回**对象**而不是 JSON 字符串：外层 account.login 是统一按
  // {access, refreshToken, ...} 这种形状消费的，这里给字符串会被读成
  // undefined，最后存进凭据库的是个空对象 {}（zcode 就是这么丢的凭证）。
  return { value: secret }
}

/* ── Raccoon 短信登录（本地登录页 + 阿里云滑块） ────────────────────────
 *
 * 为什么做成这样：
 *   Raccoon 的 QR 登录页（/login/mp）已经被商汤下架，直接 404；
 *   而短信接口要求 captcha_token，必须是**服务端签发的真实 token**
 *   （空串、随机串都会被拒：{"code":100006,"captcha_verify_error"}）。
 *
 *   拿到 token 的唯一办法是跑商汤自己的登录页 —— 它用的是阿里云滑块，
 *   拖完由阿里云 SDK 生成 captchaParam。所以这里起一个本地页面：
 *   页面里加载阿里云官方 SDK 渲染滑块，用户拖完拿到 captchaParam，
 *   交给宿主去调 send_sms / login_with_sms。插件自己不碰验证码逻辑。
 *
 * 这一切都在 127.0.0.1 上，不依赖外部服务，也不会被商汤的页面下架影响。
 */

/** 商汤自己的阿里云验证码配置（取自客户端包里，是公开值）。 */
const RACCOON_ALIYUN_SCENE_ID = '1pkmy0x3'
const RACCOON_ALIYUN_PREFIX = 'hk1r5l'
const RACCOON_ALIYUN_SDK = 'https://o.alicdn.com/captcha-frontend/aliyunCaptcha/AliyunCaptcha.js'
const RACCOON_API_BASE = 'https://xiaohuanxiong.com'
const RACCOON_AUTH_PREFIX = '/api/web/auth/v1'
/** 手机号加密用的 AES-128 密钥（商汤客户端的公开常量）。 */
const RACCOON_PHONE_SECRET = 'senseraccoon2023'
const RACCOON_UA = 'Raccoon Work/1.0.35 (Windows)'

/** 商汤要求手机号 AES-128-CFB 加密，前 16 字节是 IV。 */
function raccoonEncryptPhone(phone, iv) {
  const key = Buffer.from(RACCOON_PHONE_SECRET, 'utf8')
  const nonce = iv ?? randomBytes(16)
  const cipher = createCipheriv('aes-128-cfb', key, nonce)
  cipher.setAutoPadding(false)
  const ciphertext = Buffer.concat([cipher.update(Buffer.from(phone, 'utf8')), cipher.final()])
  return Buffer.concat([nonce, ciphertext]).toString('base64')
}

/** 调一次商汤 auth 接口，返回 { ok, message, data }。 */
async function raccoonAuthPost(pathname, body) {
  const response = await fastFetch(`${RACCOON_API_BASE}${RACCOON_AUTH_PREFIX}${pathname}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json',
      'user-agent': RACCOON_UA,
    },
    body: JSON.stringify(body),
    timeoutMs: 30000,
  })
  const text = await response.text()
  let parsed = null
  try {
    parsed = JSON.parse(text)
  } catch {
    return { ok: false, message: `响应不是 JSON（HTTP ${response.status}）：${text.slice(0, 120)}` }
  }
  // 商汤的信封：code === 0 才算成功，message/details 是错误原因。
  if (Number(parsed?.code ?? -1) !== 0) {
    const parts = [parsed?.message, parsed?.details].filter(v => typeof v === 'string' && v !== '')
    return { ok: false, message: parts.length > 0 ? parts.join('：') : `业务码 ${parsed?.code}` }
  }
  return { ok: true, data: parsed?.data }
}

/** 发短信验证码。captchaParam 由页面拖完滑块后给出。 */
async function raccoonSendSms(phone, captchaParam) {
  return raccoonAuthPost('/send_sms', {
    captcha_param: captchaParam,
    nation_code: '86',
    phone: raccoonEncryptPhone(phone),
  })
}

/** 用手机号 + 验证码登录，换 access_token。 */
async function raccoonSmsLogin(phone, smsCode) {
  // 字段名必须是 sms_code —— 商汤的 login_with_sms 只认这个。
  // 之前写成 verification_code + verification_id 会被当成验证码错误。
  const result = await raccoonAuthPost('/login_with_sms', {
    nation_code: '86',
    phone: raccoonEncryptPhone(phone),
    sms_code: smsCode,
  })
  if (result.ok !== true) return result
  const access = typeof result.data?.access_token === 'string' ? result.data.access_token : ''
  if (access === '') return { ok: false, message: '登录响应里没有 access_token' }
  return {
    ok: true,
    access,
    refreshToken: typeof result.data?.refresh_token === 'string' ? result.data.refresh_token : undefined,
  }
}

/** 本地登录页的 HTML。滑块由阿里云官方 SDK 渲染。 */
function raccoonLoginPageHtml(token) {
  return `<!doctype html><html lang="zh"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Raccoon 登录</title>
<style>
  body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;
    font:14px/1.6 system-ui,-apple-system,"PingFang SC",sans-serif;background:#f5f6f8;color:#1f2329}
  .card{background:#fff;border-radius:12px;padding:22px 24px 24px;width:min(92vw,340px);
    box-shadow:0 4px 24px rgba(0,0,0,.08)}
  h1{font-size:16px;margin:0 0 4px;font-weight:600}
  .sub{font-size:12.5px;color:#8a919f;margin:0 0 18px}
  label{display:block;font-size:12.5px;color:#4e5969;margin:0 0 6px}
  input{width:100%;box-sizing:border-box;padding:9px 11px;font-size:14px;border-radius:8px;
    border:1px solid #d9dde3;background:#fff;color:inherit;outline:none}
  input:focus{border-color:#3b6ef6}
  .row{margin-bottom:14px}
  .flex{display:flex;gap:8px}
  .flex input{flex:1;min-width:0}
  button{padding:9px 14px;font-size:13.5px;border-radius:8px;border:1px solid #d9dde3;
    background:#fff;color:#1f2329;cursor:pointer;white-space:nowrap}
  button.primary{width:100%;background:#3b6ef6;border-color:#3b6ef6;color:#fff;font-weight:600}
  button:disabled{opacity:.5;cursor:default}
  .status{font-size:12.5px;min-height:18px;margin-top:10px;text-align:center}
  .status[data-tone="err"]{color:#d64545}
  .status[data-tone="ok"]{color:#3ba55d}
  .done{text-align:center;padding:14px 0}
  .done .big{font-size:34px;margin-bottom:8px}
</style></head>
<body><div class="card" id="card">
  <h1>Raccoon 登录</h1>
  <p class="sub">用手机号收验证码登录，登录完成后可关闭此页</p>
  <div class="row">
    <label for="phone">手机号</label>
    <input id="phone" type="tel" inputmode="numeric" maxlength="11" placeholder="11 位手机号" autocomplete="tel">
  </div>
  <div class="row">
    <div id="captcha-element"></div>
    <div class="flex">
      <button id="sendCode" type="button">获取验证码</button>
    </div>
  </div>
  <div class="row">
    <label for="smsCode">验证码</label>
    <div class="flex">
      <input id="smsCode" type="text" inputmode="numeric" maxlength="8" placeholder="短信验证码">
      <button id="doLogin" type="button">登录</button>
    </div>
  </div>
  <div class="status" id="status"></div>
</div>
<script src="${RACCOON_ALIYUN_SDK}"></script>
<script>
(function(){
  var TOKEN = ${JSON.stringify(token)};
  var phoneInput = document.getElementById('phone');
  var codeInput = document.getElementById('smsCode');
  var sendBtn = document.getElementById('sendCode');
  var loginBtn = document.getElementById('doLogin');
  var statusEl = document.getElementById('status');
  var captchaReady = false;

  function setStatus(text, tone){
    statusEl.textContent = text || '';
    if (tone) statusEl.setAttribute('data-tone', tone); else statusEl.removeAttribute('data-tone');
  }

  function post(path, body){
    return fetch(path + '?t=' + encodeURIComponent(TOKEN), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body || {})
    }).then(function(r){ return r.json(); });
  }

  function done(message){
    document.getElementById('card').innerHTML =
      '<div class="done"><div class="big">✅</div><div>' + message + '</div>' +
      '<p class="sub" style="margin-top:10px">可以关闭这个页面，回到 DSH</p></div>';
  }

  function sendCode(captchaParam){
    var phone = (phoneInput.value || '').trim();
    if (!/^1[3-9]\\d{9}$/.test(phone)) { setStatus('请输入有效的 11 位手机号', 'err'); return; }
    sendBtn.disabled = true;
    setStatus('发送中…');
    // 路径必须带 /raccoon 前缀：页面在 /raccoon/login，
    // 用 '/sms/send' 这种根路径会丢掉前缀，打到 /sms/send 上直接 404。
    post('/raccoon/sms/send', { phone: phone, captchaParam: captchaParam || '' })
      .then(function(data){
        if (data && data.ok) setStatus('验证码已发送，请查收短信', 'ok');
        else setStatus((data && data.message) || '发送失败，请重试', 'err');
      })
      .catch(function(){ setStatus('发送失败，请检查网络', 'err'); })
      .then(function(){ sendBtn.disabled = false; });
  }

  function initCaptcha(){
    if (typeof window.initAliyunCaptcha !== 'function') return false;
    window.initAliyunCaptcha({
      SceneId: ${JSON.stringify(RACCOON_ALIYUN_SCENE_ID)},
      prefix: ${JSON.stringify(RACCOON_ALIYUN_PREFIX)},
      mode: 'popup',
      element: '#captcha-element',
      button: '#sendCode',
      captchaVerifyCallback: function(captchaParam){
        sendCode(captchaParam);
        return { captchaResult: true, bizResult: true };
      },
      onBizResultCallback: function(){ return null; },
      getInstance: function(){ return null; },
      slideStyle: { width: 300, height: 40 },
      language: 'cn'
    });
    return true;
  }

  /**
   * 初始化滑块。
   *
   * 页面一打开就试着初始化，并且如果 SDK 还没下载完（它是异步加载的），
   * 就轮询等它 —— 之前只在点按钮时初始化一次，SDK 没就绪就直接跳过，
   * 结果滑块从不出现，而空 captcha 又会把请求发出去，看起来像「没反应」。
   */
  function ensureCaptcha(attempt){
    var n = attempt || 0;
    if (typeof window.initAliyunCaptcha === 'function') {
      if (!captchaReady) {
        try { captchaReady = initCaptcha(); } catch (e) { captchaReady = false; }
      }
      return;
    }
    if (n > 40) {
      setStatus('验证码组件加载失败，请刷新页面重试', 'err');
      return;
    }
    setTimeout(function(){ ensureCaptcha(n + 1); }, 250);
  }
  ensureCaptcha(0);

  sendBtn.addEventListener('click', function(){
    if (!captchaReady) {
      // 滑块没就绪就别发码 —— 空 captcha 发出去也过不了服务端校验，
      // 只会让用户以为「点了没反应」。
      setStatus('验证码组件加载中，请稍后…');
      ensureCaptcha(0);
      return;
    }
    // 滑块就绪：交给阿里云 SDK 弹窗，拖完它自己调 captchaVerifyCallback → sendCode。
    // 这里不要直接调 sendCode。
  });

  loginBtn.addEventListener('click', function(){
    var code = (codeInput.value || '').trim();
    if (!code) { setStatus('请输入验证码', 'err'); return; }
    loginBtn.disabled = true;
    setStatus('登录中…');
    post('/raccoon/sms/verify', { smsCode: code })
      .then(function(data){
        if (data && data.ok) done('登录成功');
        else { setStatus((data && data.message) || '登录失败', 'err'); loginBtn.disabled = false; }
      })
      .catch(function(){ setStatus('登录失败，请重试', 'err'); loginBtn.disabled = false; });
  });
})();
</script></body></html>`
}

/**
 * Raccoon 短信登录流程。
 *
 * 起本地服务器托管登录页；页面把手机号和验证码发回来，这里代调商汤接口。
 * 成功时 finish('ok', { access, refreshToken })，由外层统一存凭证。
 */
function startRaccoonSmsFlow(config) {
  const flow = makeFlowShell({ loginUrl: '', userCode: '' })
  // loginUrl 要等服务器真的 listen 完才知道，所以 ready 得自己控制：
  // account.login 会 await ready 之后再读 loginUrl，太早兑现只能拿到空串，
  // 前端于是没有可打开的地址。
  let markRaccoonReady
  flow.ready = new Promise(resolve => {
    markRaccoonReady = resolve
  })
  const token = randomBytes(16).toString('hex')
  const timeoutMs = Number(config?.timeoutMs) > 0 ? Number(config.timeoutMs) : 300_000
  /** 上次发码的手机号，登录时要用。 */
  const state = { phone: '' }
  let server = null

  const readJson = request =>
    new Promise(resolve => {
      const parts = []
      let total = 0
      request.on('data', chunk => {
        total += chunk.length
        if (total > 64 * 1024) {
          resolve({})
          return
        }
        parts.push(chunk)
      })
      request.on('end', () => {
        try {
          resolve(JSON.parse(Buffer.concat(parts).toString('utf8') || '{}'))
        } catch {
          resolve({})
        }
      })
      request.on('error', () => resolve({}))
    })

  const send = (response, code, payload) => {
    response.writeHead(code, { 'content-type': 'application/json; charset=utf-8' })
    response.end(JSON.stringify(payload))
  }

  server = createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1')
    // 用一个随机 token 守住这几个端点：端口是随机的，但多一道总没坏处。
    if (url.searchParams.get('t') !== token && url.pathname !== '/raccoon/login') {
      send(response, 403, { ok: false, message: '无效的登录会话' })
      return
    }
    if (url.pathname === '/raccoon/login') {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      response.end(raccoonLoginPageHtml(token))
      return
    }
    if (url.pathname === '/raccoon/sms/send' && request.method === 'POST') {
      void readJson(request).then(async body => {
        const phone = String(body?.phone ?? '').replace(/\D/g, '')
        const captchaParam = String(body?.captchaParam ?? '')
        if (phone.length !== 11) {
          send(response, 400, { ok: false, message: '请输入有效的 11 位手机号' })
          return
        }
        try {
          const result = await raccoonSendSms(phone, captchaParam)
          if (result.ok !== true) {
            send(response, 200, { ok: false, message: result.message })
            return
          }
          state.phone = phone
          send(response, 200, { ok: true })
        } catch (error) {
          send(response, 200, { ok: false, message: String(error?.message ?? error) })
        }
      })
      return
    }
    if (url.pathname === '/raccoon/sms/verify' && request.method === 'POST') {
      void readJson(request).then(async body => {
        const smsCode = String(body?.smsCode ?? '').replace(/\s/g, '')
        if (state.phone === '') {
          send(response, 400, { ok: false, message: '请先获取手机验证码' })
          return
        }
        if (smsCode === '') {
          send(response, 400, { ok: false, message: '请输入验证码' })
          return
        }
        try {
          const result = await raccoonSmsLogin(state.phone, smsCode)
          if (result.ok !== true) {
            send(response, 200, { ok: false, message: result.message })
            return
          }
          send(response, 200, { ok: true })
          flow.finish('ok', { access: result.access, refreshToken: result.refreshToken, nickname: state.phone })
        } catch (error) {
          send(response, 200, { ok: false, message: String(error?.message ?? error) })
        }
      })
      return
    }
    response.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }).end('not found')
  })

  void (async () => {
    const port = await listenLoopback(server)
    flow.loginUrl = `http://127.0.0.1:${port}/raccoon/login`
    probe('raccoon.loginPage', { port })
    markRaccoonReady()
    const timer = setTimeout(() => flow.finish('error', new Error('登录超时')), timeoutMs)
    timer.unref?.()
    flow.wait.then(
      () => clearTimeout(timer),
      () => clearTimeout(timer),
    )
  })().catch(error => {
    markRaccoonReady()
    flow.finish('error', error)
  })

  // 流程结束就关服务器，别占着端口。
  flow.wait.then(
    () => {
      try {
        server.close()
      } catch {
        /* 已关闭 */
      }
    },
    () => {
      try {
        server.close()
      } catch {
        /* 已关闭 */
      }
    },
  )

  return flow
}

/**
 * 探测一个渠道当前的额度状态。
 *
 * 发一个最小的对话请求（1 个 token 的输出），只看 HTTP 状态和响应头：
 *   · 429 / 带 retry-after  → 记下恢复时间
 *   · 2xx                   → 额度正常，清掉旧标记
 *   · 其它错误              → 不动（避免把 500 / 401 误判成额度问题）
 *
 * 之所以敢在打开设置页时跑：请求体只有几十字节，命中的是「已经被拒」的
 * 状态，不会真的消耗额度。而且只探**已有额度标记**或**匿名渠道**——
 * 正常渠道没必要每次开页面都打一次上游。
 */
/**
 * 一次探测最多打几个账号的上游。
 *
 * 挑 3 是个折中：正常渠道 1~2 个账号全探完，感受不到；账号多的渠道
 * 也只多等两三轮请求。真要更多，用户点一次「查询余额」会强制全量。
 */
const PROBE_ACCOUNT_LIMIT = 3

/**
 * 按优先级给渠道下的账号排好序，并标出哪些该跳过。
 *
 * 排序 = `priority` 升序（用户上下拖动出来的顺序），没设过的排在后面、
 * 按 `createdAt` 兜底 —— 这样老数据不用迁移也能得到「先加的先用」的
 * 原行为，升级不会突然换个账号说话。
 *
 * 跳过条件只有两个，都很硬：
 *   · `enabled === false`  —— 用户手动关掉的；
 *   · `quotaOf(...) !== 0` —— 台账里有未到期的额度/封禁标记。
 *
 * 后者是这次要的重点：以前第一个账号被限流后，每一次对话都要先撞一次墙
 * 才知道它不能用。现在直接把带标记的绕开，恢复时间一到，`quotaOf` 自然
 * 返回 0，账号**自己就回到可用队列**里，不需要谁去手动解开。
 *
 * 返回的是**全量**有序列表（含被跳过的），调用方自己决定怎么用 ——
 * 对话要的是第一个可用的，界面要的是带标记的全量。
 */
function rankAccounts(store, channelId) {
  const all = store.accountsOf(channelId)
  const ranked = all
    .map((account, at) => ({ account, at }))
    .sort((a, b) => {
      const pa = Number.isSafeInteger(a.account.priority) && a.account.priority >= 0 ? a.account.priority : Number.MAX_SAFE_INTEGER
      const pb = Number.isSafeInteger(b.account.priority) && b.account.priority >= 0 ? b.account.priority : Number.MAX_SAFE_INTEGER
      if (pa !== pb) return pa - pb
      // 没设优先级的按加入时间；一样早（老数据没 createdAt）就保持原顺序。
      const ca = Number(a.account.createdAt ?? 0)
      const cb = Number(b.account.createdAt ?? 0)
      if (ca !== cb) return ca - cb
      return a.at - b.at
    })
    .map(({ account }) => {
      const until = store.quotaOf(channelId, account.id)
      return {
        account,
        enabled: account.enabled !== false,
        quotaUntil: until,
        // 唯一决定「这次对话能不能用它」的地方。
        usable: account.enabled !== false && until === 0,
      }
    })
  return ranked
}

/**
 * 挑出这次对话要用的账号：有序列表里第一个可用的。
 *
 * 全都被跳过时返回 `null`，调用方负责把原因说清楚 —— 是「都被关掉了」
 * 还是「都在额度冷却里」，对用户来说是完全不同的两件事。
 */
function pickAccount(store, channelId) {
  return rankAccounts(store, channelId).find(row => row.usable) ?? null
}

async function probeChannelQuota({ store, ctx, channel, adapter, secret }) {
  /**
   * 逐账号探，不再只探第一个。
   *
   * 以前用 `enabledAccount()` 拿一个就算完 —— 多账号渠道里被封的要是第二个，
   * 永远探不到，卡片上那条账号就一直不显示恢复时间，等用户真去用它才炸。
   * 现在把渠道下**所有启用账号**挨个探一遍，各自记各自的账。
   *
   * 顺序不能反：先探已有标记的（用户正盯着的那条），再探其余的。
   * 这样打开设置页的第一屏就能看到想知道的信息，不用等全部探完。
   */
  if (channel.anonymous === true) {
    // 匿名渠道没有账号维度，直接按渠道探一次。
    return await probeOneQuota({
      store,
      ctx,
      channel,
      token: secret ?? channel.anonymousKey ?? 'public',
      accountId: undefined,
    })
  }
  if (secret !== undefined) {
    // 调用方指定了凭证（单个账号的场景），照它探。
    // 账号 id 按优先级取**第一个可用**的，而不是第一个启用的 —— 正在冷却的
    // 那个不该挂在这次探测上，否则查出来也是旧账。
    const single = rankAccounts(store, channel.id).find(row => row.usable) ?? null
    return await probeOneQuota({
      store,
      ctx,
      channel,
      token: secret,
      accountId: single?.id,
    })
  }
  const accounts = store.accountsOf(channel.id).filter(a => a.enabled !== false)
  if (accounts.length === 0) return null
  /**
   * 探测预算：**有标记的账号不设限，没标记的补到上限为止。**
   *
   * 有标记 = 这个账号出过问题、用户正盯着它，探它是这次探测的全部意义，
   * 不能因为账号多就被截掉。
   *
   * 没标记 = 从没出过事，探它只是预防。一个渠道配五六个账号时，每个都
   * 打一次上游，打开设置页要愣好几秒 —— 这钱不值得花。补几个就够。
   */
  const marked = accounts.filter(a => store.quotaOf(channel.id, a.id) !== 0)
  const unmarked = accounts.filter(a => store.quotaOf(channel.id, a.id) === 0)
  const budget = Math.max(0, PROBE_ACCOUNT_LIMIT - marked.length)
  const ordered = [...marked, ...unmarked.slice(0, budget)]
  let latest = 0
  for (const account of ordered) {
    let token
    try {
      token = await loadCredential(ctx, account.credentialRef)
    } catch {
      continue
    }
    if (typeof token !== 'string' || token === '') continue
    const until = await probeOneQuota({
      store,
      ctx,
      channel,
      token,
      accountId: account.id,
    })
    if (typeof until === 'number' && until > latest) latest = until
  }
  return latest === 0 ? 0 : latest
}

/**
 * 探**一个账号**的额度状态。
 *
 * 发一个最小的对话请求（1 个 token 的输出），只看 HTTP 状态和响应头：
 *   · 429 / 带 retry-after  → 记下恢复时间
 *   · 2xx                   → 额度正常，清掉旧标记
 *   · 其它错误              → 不动（避免把 500 / 401 误判成额度问题）
 *
 * accountId 为 undefined 时（匿名渠道）记到渠道级的 `''` 键下。
 */
async function probeOneQuota({ store, ctx, channel, token, accountId }) {
  if (typeof token !== 'string' || token === '') return null

  const anthropic = channel.wire === 'anthropic'
  const chatPath = channel.chatPath !== '' ? channel.chatPath : anthropic ? '/v1/messages' : '/chat/completions'
  const url = `${channel.baseUrl}${chatPath}`
  const model = (channel.models ?? [])[0]
  if (model === undefined) return null

  const headers = {
    'content-type': 'application/json',
    ...(anthropic
      ? channel.anthropicBearer === true
        ? { authorization: `Bearer ${token}` }
        : { 'x-api-key': token, 'anthropic-version': '2023-06-01' }
      : { authorization: channel.authStyle === 'raw' ? token : `Bearer ${token}` }),
    ...(channel.chatHeaders ?? {}),
    // WorkBuddy 系（国际版 + 国内版/buddy）：探测也走 chat 网关，不带会话头
    // 同样 11128 → 额度永远查不到。这里与 run() 的 wbIdentityHeaders 同一套规则
    // （探测不用管会话稳定，随机即可；X-Domain 按渠道区分）。
    ...(channel.id === 'workbuddy' || channel.id === 'buddy'
      ? (() => {
          const claims = stableClaimsOf(token)
          const sub = claims?.sub
          return {
            'X-Conversation-ID': randomUUID(),
            'X-Conversation-Request-ID': randomUUID(),
            'X-Conversation-Message-ID': randomUUID(),
            ...(sub && typeof sub === 'string' && sub !== ''
              ? { 'X-User-Id': sub }
              : { 'X-No-User-Id': '1' }),
            'X-No-Enterprise-Id': '1',
            'X-Domain': channel.id === 'buddy' ? 'copilot.tencent.com' : 'www.workbuddy.ai',
          }
        })()
      : {}),
  }

  let response
  try {
    response = await fastFetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model,
        max_tokens: 1,
        stream: false,
        // WorkBuddy 系探测：首条必须带 system，否则即使会话头齐了也 11128。
        messages: channel.id === 'workbuddy' || channel.id === 'buddy'
          ? [
              { role: 'system', content: 'You are a helpful assistant.' },
              { role: 'user', content: '.' },
            ]
          : [{ role: 'user', content: '.' }],
      }),
      timeoutMs: 20000,
    })
  } catch {
    // 网络问题不改变额度状态。
    return null
  }
  /**
   * 这里要**无条件读正文**，不能只在 !ok 时读。
   *
   * LobsterAI 这类渠道，限制状态是塞在 **HTTP 200 的 SSE error 帧**里的
   * （`accountAccess.state:"TEMP_RESTRICTED"` + `restrictedUntil`），
   * HTTP 状态码反而是 200。老代码 `response.ok ? '' : 读body` 会把这段
   * 关键信息整个丢掉，于是探测永远清不掉也探不出限制 → 卡片不显示恢复时间。
   */
  const detail = await response.text().catch(() => '')
  const quota = parseQuotaError(response.status, detail, response.headers, Date.now())
  // 探的是哪个账号就记到哪个账号头上 —— 同一渠道别的账号可能是好的。
  if (quota !== null) {
    store.markQuota(channel.id, quota.untilMs, quota.kind, accountId)
    return quota.untilMs
  }
  if (response.ok) {
    // 通了说明这个账号没问题，只清它自己的旧标记。
    if (store.quotaOf(channel.id, accountId) !== 0) store.markQuota(channel.id, 0, 'quota', accountId)
  }
  return 0
}

/** 按配置挑一条流程。 */
function startLoginFlow(login) {
  const kind = login?.kind ?? 'code'
  probe('flow.dispatch', { kind })
  if (kind === 'device-qoder') return Promise.resolve(startQoderDeviceFlow(login))
  if (kind === 'device-standard') return Promise.resolve(startStandardDeviceFlow(login))
  if (kind === 'state-poll') return Promise.resolve(startStatePollFlow(login))
  if (kind === 'code-custom') return Promise.resolve(startCodeCustomFlow(login))
  if (kind === 'trae') return Promise.resolve(startTraeFlow(login))
  if (kind === 'qr-poll') return Promise.resolve(startQrPollFlow(login))
  if (kind === 'cli-oauth') return Promise.resolve(startCliOAuthFlow(login))
  if (kind === 'loomy-wechat') return Promise.resolve(startLoomyWechatFlow(login))
  if (kind === 'raccoon-sms') return Promise.resolve(startRaccoonSmsFlow(login))
  return startOAuthFlow(login)
}

/* ── 进行中的登录（进程内） ───────────────────────────────────────────── */

/**
 * 正在跑的登录流程本体。
 *
 * 必须留着引用才能在取消/完成时调 close() —— close 会 abort 掉 signal，
 * 轮询循环才会真的退出。之前只从 PENDING_LOGINS 里删状态、不停流程，
 * 于是每点一次登录就多一个后台循环跑到超时（5~10 分钟），
 * 点几个渠道之后宿主就被拖垮，表现就是整个连接「重新连接中」。
 */
const LOGIN_FLOWS = new Map()

/** channelId → { status, loginUrl, userCode?, error?, startedAt } */
const PENDING_LOGINS = new Map()
const LOGIN_TTL_MS = 10 * 60_000

function sweepLogins() {
  const now = Date.now()
  for (const [id, entry] of PENDING_LOGINS) {
    if (now - entry.startedAt > LOGIN_TTL_MS + 60_000) PENDING_LOGINS.delete(id)
  }
}

/* ── 状态存储 ─────────────────────────────────────────────────────────── */

/**
 * 今日的日期键（按 UTC+8 算）。
 *
 * 用 UTC+8 而不是本机时区：本容器是 UTC，而各平台的「今天」基本按
 * UTC+8 结算（Qoder 的活动更是明确 10:00 UTC+8 刷新）。拿本机时区去
 * 比会出现「跨了日却还记在昨天」的错账。
 */
function checkinDayKey(now = Date.now()) {
  const utc8 = new Date(now + 8 * 60 * 60 * 1000)
  return utc8.toISOString().slice(0, 10)
}

/** 读出今天的签到台账（跨日则视为空，不写回 —— 下次签到时自然重建）。 */
function checkinLedgerOf(store, now = Date.now()) {
  const today = checkinDayKey(now)
  const saved = store.state.checkinToday
  if (saved === null || saved === undefined || saved.date !== today) {
    return { date: today, byChannel: {} }
  }
  return { date: today, byChannel: { ...saved.byChannel } }
}

/**
 * 把「某个渠道今天领了多少」记进台账。
 *
 * 累加而不是覆盖：一个渠道可能有多个账号，每个账号各领一笔。
 */
function recordCheckin(store, channelId, amount) {
  const value = Number(amount)
  if (!Number.isFinite(value) || value <= 0) return
  const ledger = checkinLedgerOf(store)
  ledger.byChannel[channelId] = (ledger.byChannel[channelId] ?? 0) + value
  store.state.checkinToday = ledger
  store.save()
}

const EMPTY = { channels: [], accounts: [], disabledModels: {}, modelCaps: {}, presetRevision: 0, presetModelsRevision: 0, lastPresetModels: {}, autoRefreshUtcOffsetMin: 480, lastAutoRefresh: '', refreshFailures: {}, quotaUntil: {}, quotaReason: {}, checkinToday: null, seeded: false, cloud: null }

/**
 * 只保留填全了的登录配置，其余一律视为「该渠道不支持浏览器登录」。
 *
 * 三种 kind，各自必填字段不同：
 *   code             authorizeUrl + tokenUrl + clientId
 *   device-qoder     authBase + pollBase + clientId
 *   device-standard  deviceUrl + tokenUrl + clientId
 */
function normalizeOAuth(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null
  const str = value => String(value ?? '').trim()
  const asUrl = value => {
    const text = str(value)
    return /^https?:\/\//i.test(text) ? text : ''
  }
  const asParams = value =>
    value !== null && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(
          Object.entries(value)
            .filter(([, v]) => v !== undefined && v !== null && String(v) !== '')
            .map(([k, v]) => [String(k), String(v)]),
        )
      : {}

  const kind =
    raw.kind === 'device-qoder' ||
    raw.kind === 'device-standard' ||
    raw.kind === 'state-poll' ||
    raw.kind === 'code-custom' ||
    raw.kind === 'trae' ||
    raw.kind === 'qr-poll' ||
    raw.kind === 'cli-oauth' ||
    raw.kind === 'loomy-wechat' ||
    raw.kind === 'raccoon-sms'
      ? raw.kind
      : 'code'
  const clientId = str(raw.clientId)

  if (kind === 'device-qoder') {
    const authBase = asUrl(raw.authBase).replace(/\/+$/, '')
    const pollBase = asUrl(raw.pollBase).replace(/\/+$/, '')
    if (authBase === '' || pollBase === '' || clientId === '') return null
    return {
      kind,
      clientId,
      authBase,
      pollBase,
      selectPath: str(raw.selectPath) || '/device/selectAccounts',
      pollPath: str(raw.pollPath) || '/api/v1/deviceToken/poll',
      intervalMs: Number(raw.intervalMs) > 0 ? Number(raw.intervalMs) : 1000,
      timeoutMs: Number(raw.timeoutMs) > 0 ? Number(raw.timeoutMs) : OAUTH_TIMEOUT_MS,
    }
  }

  if (kind === 'device-standard') {
    const deviceUrl = asUrl(raw.deviceUrl)
    const tokenUrl = asUrl(raw.tokenUrl)
    if (deviceUrl === '' || tokenUrl === '' || clientId === '') return null
    return {
      kind,
      clientId,
      deviceUrl,
      tokenUrl,
      scope: str(raw.scope),
      audience: str(raw.audience),
      deviceParams: asParams(raw.deviceParams),
      tokenParams: asParams(raw.tokenParams),
      usePkce: raw.usePkce !== false,
    }
  }

  if (kind === 'state-poll') {
    const endpoint = asUrl(raw.endpoint).replace(/\/+$/, '')
    if (endpoint === '') return null
    return {
      kind,
      endpoint,
      platform: str(raw.platform),
      statePath: str(raw.statePath) || '/v2/plugin/auth/state',
      tokenPath: str(raw.tokenPath) || '/v2/plugin/auth/token',
      domain: str(raw.domain),
      userAgent: str(raw.userAgent),
      headers: asParams(raw.headers),
      accessField: str(raw.accessField) || 'accessToken',
      refreshField: str(raw.refreshField) || 'refreshToken',
      intervalMs: Number(raw.intervalMs) > 0 ? Number(raw.intervalMs) : 2000,
      timeoutMs: Number(raw.timeoutMs) > 0 ? Number(raw.timeoutMs) : OAUTH_TIMEOUT_MS,
    }
  }

  if (kind === 'qr-poll') {
    const apiBase = asUrl(raw.apiBase).replace(/\/+$/, '')
    const pollUrl = asUrl(raw.pollUrl)
    if (apiBase === '' || pollUrl === '') return null
    return {
      kind,
      apiBase,
      pollUrl,
      qrImagePath: str(raw.qrImagePath) || '/login/mp',
      qrAppname: str(raw.qrAppname),
      pollBodyKey: str(raw.pollBodyKey) || 'qrcode_code',
      userAgent: str(raw.userAgent),
      headers: asParams(raw.headers),
      intervalMs: Number(raw.intervalMs) > 0 ? Number(raw.intervalMs) : 2000,
      timeoutMs: Number(raw.timeoutMs) > 0 ? Number(raw.timeoutMs) : OAUTH_TIMEOUT_MS,
    }
  }

  if (kind === 'raccoon-sms') {
    // 阿里云滑块参数、接口地址、加密密钥都写死在代码里，
    // 配置对象不需要任何字段 —— 但不能因此被判为无效配置，
    // 否则 normalizeOAuth 返回 null，界面就不给「浏览器登录」按钮。
    return {
      kind,
      timeoutMs: Number(raw.timeoutMs) > 0 ? Number(raw.timeoutMs) : OAUTH_TIMEOUT_MS,
    }
  }

  if (kind === 'loomy-wechat') {
    // 微信扫码登录的一切参数（appid / redirect_uri / 密钥）都在代码里写死，
    // 配置对象本身不需要任何字段 —— 但不能因此被判为无效配置，
    // 否则 normalizeOAuth 返回 null，界面就不给「浏览器登录」按钮了。
    return {
      kind,
      timeoutMs: Number(raw.timeoutMs) > 0 ? Number(raw.timeoutMs) : OAUTH_TIMEOUT_MS,
    }
  }

  if (kind === 'cli-oauth') {
    const initUrl = asUrl(raw.initUrl)
    const pollBase = asUrl(raw.pollBase).replace(/\/+$/, '')
    const pollPath = str(raw.pollPath)
    if (initUrl === '' || pollBase === '' || pollPath === '') return null
    return {
      kind,
      initUrl,
      pollBase,
      pollPath,
      provider: str(raw.provider),
      appVersion: str(raw.appVersion) || '1.0.0',
      userAgent: str(raw.userAgent) || 'CLI',
      initHeaders: asParams(raw.initHeaders),
      pollHeaders: asParams(raw.pollHeaders),
      // 从 ready 响应里取哪个字段当凭据。
      tokenPath: str(raw.tokenPath) || 'token',
      tokenPaths: asParams(raw.tokenPaths),
      needsDeviceMid: raw.needsDeviceMid === true,
      userIdPath: str(raw.userIdPath),
      extraFields: asParams(raw.extraFields),
      pollIntervalMs: Number(raw.pollIntervalMs) > 0 ? Number(raw.pollIntervalMs) : 2000,
      timeoutMs: Number(raw.timeoutMs) > 0 ? Number(raw.timeoutMs) : OAUTH_TIMEOUT_MS,
    }
  }

  if (kind === 'trae') {
    const consoleHost = asUrl(raw.consoleHost).replace(/\/+$/, '')
    const oauthHost = asUrl(raw.oauthHost).replace(/\/+$/, '')
    if (consoleHost === '' || oauthHost === '' || clientId === '') return null
    return {
      kind,
      clientId,
      consoleHost,
      oauthHost,
      exchangePath: str(raw.exchangePath) || '/cloudide/api/v3/trae/oauth/ExchangeToken',
      callbackPath: str(raw.callbackPath) || '/authorize',
      pluginVersion: str(raw.pluginVersion) || '2.3.62834',
      ideVersion: str(raw.ideVersion) || '0.1.43',
      userAgent: str(raw.userAgent) || 'Trae/0.1.43',
    }
  }

  if (kind === 'code-custom') {
    const authorizeUrl = asUrl(raw.authorizeUrl)
    const tokenUrl = asUrl(raw.tokenUrl)
    if (authorizeUrl === '' || tokenUrl === '') return null
    return {
      kind,
      authorizeUrl,
      tokenUrl,
      callbackPath: str(raw.callbackPath) || '/auth/callback',
      authorizeParams: asParams(raw.authorizeParams),
      tokenBody: asParams(raw.tokenBody),
      tokenHeaders: asParams(raw.tokenHeaders),
      userAgent: str(raw.userAgent),
      accessPath: str(raw.accessPath) || 'data.accessToken',
      refreshPath: str(raw.refreshPath) || 'data.refreshToken',
      expiresInPath: str(raw.expiresInPath) || 'data.expiresIn',
    }
  }

  const authorizeUrl = asUrl(raw.authorizeUrl)
  const tokenUrl = asUrl(raw.tokenUrl)
  if (authorizeUrl === '' || tokenUrl === '' || clientId === '') return null
  return {
    kind: 'code',
    authorizeUrl,
    tokenUrl,
    clientId,
    scope: str(raw.scope),
    authorizeParams: asParams(raw.authorizeParams),
    tokenParams: asParams(raw.tokenParams),
    usePkce: raw.usePkce !== false,
  }
}

/** 把一个预设/草稿规整成存储里的渠道形状，缺字段一律回落到默认。 */
/**
 * 路径字段的取值顺序：自己的非空值 → 传入的 base → 预设。
 *
 * 空字符串**不算**有效值 —— 它和「没设置」在语义上是一回事，
 * 但 `typeof x === 'string'` 分不出来，这正是上面那几个 404 的根因。
 */
function pickPathField(own, baseValue, presetValue) {
  if (typeof own === 'string' && own !== '') return own
  if (typeof baseValue === 'string' && baseValue !== '') return baseValue
  return presetValue ?? ''
}

function normalizeChannel(c, fallback) {
  const base = fallback ?? {}
  const preset = PRESETS.find(p => p.id === c.id)
  return {
    id: c.id,
    name: typeof c.name === 'string' && c.name !== '' ? c.name : base.name ?? c.id,
    org: typeof c.org === 'string' ? c.org : base.org ?? preset?.org ?? '',
    accent: typeof c.accent === 'string' && c.accent !== '' ? c.accent : base.accent ?? preset?.accent ?? '#8A8A8A',
    /**
     * 协议类型。
     *
     * ⚠️ 预设是 anthropic 就必须是 anthropic —— 不能只看 store 里的旧值。
     * 老安装当年 seed 下来的可能是 openai（那时预设还没改），而
     * `c.wire === 'anthropic' ? ... : 'openai'` 会让它永远是 openai，
     * 于是 MiniMax 用 OpenAI 格式去打 Anthropic 端点，必然 404。
     */
    wire: c.wire === 'anthropic' || preset?.wire === 'anthropic' ? 'anthropic' : 'openai',
    baseUrl: String(c.baseUrl ?? base.baseUrl ?? '').replace(/\/+$/, ''),
    /**
     * 路径类字段：**空字符串要回落到预设**。
     *
     * 原来的写法是 `typeof c.chatPath === 'string' ? c.chatPath : ...`，
     * 而老 store 里存的就是 `''`（空串也是 string），于是永远拿到空串，
     * 最终请求打到默认路径 `/chat/completions` —— 这些平台的真实路径
     * 是 `/api/web/llm/v2/chat/completions` 这种，结果全是 404：
     *   · Raccoon  → 返回 Next.js 的 404 页面
     *   · MiniMax  → 返回 next_error 的 HTML
     *   · WorkBuddy → {"error_msg":"404 Route Not Found"}
     * 手动对同一个 baseUrl 打正确路径是 200 的，所以不是渠道坏了。
     */
    chatPath: pickPathField(c.chatPath, base.chatPath, preset?.chatPath),
    modelsPath: pickPathField(c.modelsPath, base.modelsPath, preset?.modelsPath),
    // 三种认证风格：bearer（默认）/ raw（原样放头值）/ token（用 token: 头）。
    // 空值回落到预设，理由同 chatPath —— 老 store 里存的是 '' 或 'bearer'。
    authStyle:
      c.authStyle === 'raw' || c.authStyle === 'token'
        ? c.authStyle
        : preset?.authStyle === 'token' || preset?.authStyle === 'raw'
          ? preset.authStyle
          : 'bearer',
    // 部分平台的模型接口要专用头（LobsterAI 缺 Client-Capabilities 会少返回模型）。
    modelsHeaders:
      c.modelsHeaders !== null && typeof c.modelsHeaders === 'object' && !Array.isArray(c.modelsHeaders)
        ? c.modelsHeaders
        : base.modelsHeaders ?? preset?.modelsHeaders ?? {},
    // WorkBuddy 系：billing/模型 catalog 的 Origin/Referer 域（国内=www.codebuddy.cn，
    // 国际=自身 baseUrl）。余额/签到的请求头要它，渠道定义里没有就回落 baseUrl。
    billingOrigin:
      typeof c.billingOrigin === 'string' && c.billingOrigin !== ''
        ? c.billingOrigin.replace(/\/+$/, '')
        : typeof base.billingOrigin === 'string' && base.billingOrigin !== ''
          ? base.billingOrigin.replace(/\/+$/, '')
          : preset?.billingOrigin ?? '',
    native: c.native === true,
    /**
     * 是否出现在**模型选择器**里（渠道级开关）。
     *
     * 关掉之后 `reRegister()` 不再给这个渠道注册路由，内核里就没有这个
     * provider，输入框的模型选择器自然看不到它 —— 但账号、凭证、模型
     * 清单全都留着，随时打开就回来。
     *
     * 用 `!== false` 判断：老 store 里没有这个字段（undefined），
     * 那必须是「启用」，不能因为缺字段就当成关掉。
     */
    enabled: (c.enabled ?? base.enabled) !== false,
    // 匿名渠道：不需要账号，用固定 key 直接调（OpenCode）。
    anonymous: c.anonymous === true || preset?.anonymous === true,
    anonymousKey: typeof c.anonymousKey === 'string' ? c.anonymousKey : preset?.anonymousKey ?? '',
    // 该渠道走加密信封协议（Qoder 系）。
    encryptedInfer: c.encryptedInfer === true || preset?.encryptedInfer === true,
    // anthropic 协议但用 Bearer 认证（MiniMax）。
    anthropicBearer: c.anthropicBearer === true || preset?.anthropicBearer === true,
    // 这个渠道没有模型列表接口，清单只能用预设（不参与「拉取模型」）。
    staticModels: c.staticModels === true || preset?.staticModels === true,
    // chat 请求要带的额外头（平台私有要求）。
    chatHeaders:
      c.chatHeaders !== null && typeof c.chatHeaders === 'object' && !Array.isArray(c.chatHeaders)
        ? c.chatHeaders
        : base.chatHeaders ?? preset?.chatHeaders ?? {},
    // 短信登录的渠道不配 oauth（那条流程给不了手机号输入），靠这两个字段
    // 让界面知道该显示表单而不是「浏览器登录」按钮。
    loginKind: c.loginKind === 'sms' || preset?.loginKind === 'sms' ? 'sms' : '',
    loginHint: typeof c.loginHint === 'string' ? c.loginHint : preset?.loginHint ?? '',
    // 空清单要回落到预设：预设里后补了内置模型时，已经 seed 过（seeded=true）
    // 的老安装也要能拿到，否则「拉取模型」一失败，这些渠道就永远是空的。
    models: (() => {
      const own = Array.isArray(c.models) ? c.models.filter(m => typeof m === 'string') : []
      if (own.length > 0) return own
      if (Array.isArray(base.models) && base.models.length > 0) return base.models
      return preset?.models ?? []
    })(),
    // oauth 的回落顺序：store 里存的值 → 传入的 base → 预设。
    //
    // 这里**不能**把 null 当成「用户主动清空」而直接返回 null：
    // 老安装的 store 里，后面才加上 OAuth 的渠道（zcode、loomy）存的就是
    // 当年 seed 下来的 null，那样永远回落到 null，预设里配好的 OAuth
    // 一辈子也到不了界面 —— 表现就是「没有浏览器登录按钮」。
    //
    // 真要禁用某渠道的 OAuth，用户应该删掉该渠道，而不是靠一个 null。
    oauth: normalizeOAuth(c.oauth) ?? normalizeOAuth(base.oauth) ?? normalizeOAuth(preset?.oauth),
    createdAt: Number.isFinite(c.createdAt) ? c.createdAt : Date.now(),
  }
}

/**
 * 预设清单的版本号。
 *
 * 老安装 store 里存着当年 seed 进去的模型清单，插件升级后预设改了，那份旧清单
 * 却不会跟着变 —— 表现就是「上游明明有 kimi-k3，选择器里却没有」，或者反过来
 * 留着上游已经删掉的 glm-5v-turbo，选中就报「不支持的模型」。
 *
 * 这里用版本号解决：每次改动 PRESETS 里的模型清单就把版本 +1，
 * 启动时发现 store 记录的版本更旧，就把预设清单同步下去。
 *
 * 只同步「模型清单」，不动用户自己加的模型、不动账号和启停状态 ——
 * 用户手改过的东西不在同步范围内。
 */
/**
 * 「过 0 点」以谁的 0 点为界？
 *
 * 容器里 TZ 是 UTC，但用户在手机上看的是北京时间。要是直接按 UTC 算日期，
 * 东八区会到早上 8 点才换日 —— 用户凌晨 0:30 打开不刷新，8 点反而刷新了，
 * 跟他说的完全相反。
 *
 * 设备通道可能没连（读不到 getprop persist.sys.timezone），所以这里不依赖
 * 设备：默认 +480 分钟（UTC+8），并允许在设置里改。改时区不需要改代码。
 */
const AUTO_REFRESH_UTC_OFFSET_MIN = 480

/** 按指定 UTC 偏移算出的日期键：2026-11-11。 */
function localDateKey(date, offsetMin) {
  const d = date instanceof Date ? date : new Date()
  const offset = Number.isFinite(offsetMin) ? offsetMin : AUTO_REFRESH_UTC_OFFSET_MIN
  // 把「目标时区的时间」平移到 UTC 字段上，再取年月日。
  const shifted = new Date(d.getTime() + offset * 60000)
  const pad = n => String(n).padStart(2, '0')
  return `${shifted.getUTCFullYear()}-${pad(shifted.getUTCMonth() + 1)}-${pad(shifted.getUTCDate())}`
}

// 2026-11-28：qodercn 模型列表按远端目录校正（新增 gmodel_latest/jmodel，校正倍率）
const PRESET_REVISION = 10

class Store {
  constructor() {
    /**
     * 额度/受限标记变化时的回调（`apply` 里接到 reRegister 上）。
     *
     * 打标记会改变「哪些账号算健康」，而分组标题里的可用积分正是按健康
     * 账号现算的 —— 不通知一声，标题要等下一轮 30 分钟刷新才更新。
     * 这里只管通知，重注册是否真的发生由 reRegister 自己比对标题决定。
     */
    this.onQuotaChanged = null
    this.path = path.join(dataDir(), FILE)
    this.state = this.load()
    this.seed()
    // 新版本加的渠道要在老安装上补出来（seed 只跑一次，管不到）。
    this.addMissingChannels()
    // 反过来也要管：预设里**删掉**的渠道，store 里不能一直留着。
    // 早先删 CodeArts 时只删了预设，store 里那条纹丝不动 —— 界面上还在。
    this.pruneUnknownChannels()
    this.migrateAccountNames()
    // 删掉联调期的模拟账号（含内存里被 save 写回来的那种）。
    this.purgeSimAccounts()
    // 旧版本把恢复时间记在渠道上，现在按账号记 —— 认领一下，别让
    // 升级后的卡片突然什么都不显示。
    this.claimLegacyQuota()
    this.syncPresets()
  }

  /**
   * 预设清单更新后，把新清单同步给已经存在的渠道。
   *
   * 触发条件只有版本号变旧，所以用户正常使用期间完全静默。同步时保留
   * 用户自己加的模型（不在预设里的）放在后面，不会被抹掉。
   */
  syncPresets() {
    /**
     * 预设里某个渠道已移除 oauth（如 loomy 的微信扫码登录接口已关停），
     * 而 store 还残留着旧 oauth → 界面会继续显示已失效的「浏览器登录」按钮。
     * 这里无条件清理（每次启动都跑，幂等），让前端回落到 loginKind
     * （loomy 只剩手机号短信登录）。不受下面的 presetRevision 门控限制，
     * 老安装升级后立即生效。
     */
    let oauthCleaned = false
    for (const channel of this.state.channels) {
      const presetOAuth = PRESETS.find(p => p.id === channel.id)?.oauth ?? null
      if (presetOAuth === null && channel.oauth !== null && channel.oauth !== undefined) {
        delete channel.oauth
        oauthCleaned = true
      }
    }
    const applied = Number(this.state.presetRevision ?? 0)
    // 清理了残留要立即落盘，否则即使 presetRevision 已最新，重启又会被残留顶出来。
    if (oauthCleaned) this.save()
    if (applied >= PRESET_REVISION) return
    const nextPresetModels = {}
    for (const channel of this.state.channels) {
      /**
       * 同步 oauth 的「类型」。
       *
       * 只处理一个情况：预设里这个渠道的登录方式换了（比如 raccoon 从
       * qr-poll 改成 raccoon-sms，因为商汤把二维码页下架了），而 store 里
       * 还存着老的那份 —— 老配置会一直压住预设，界面就永远显示旧流程。
       *
       * 判定很保守：只有 **kind 不一样** 才动。kind 相同就原样保留，
       * 这样用户手工填进 store 的字段（clientId 之类）不会被冲掉。
       */
      const presetChannel = PRESETS.find(p => p.id === channel.id)
      const presetKind = presetChannel?.oauth?.kind
      const storedKind = channel.oauth?.kind
      if (
        presetChannel !== undefined &&
        presetKind !== undefined &&
        storedKind !== undefined &&
        presetKind !== storedKind
      ) {
        // 删掉旧配置，让 normalizeChannel 回落到预设。
        delete channel.oauth
      }

      // 2026-11-28：qodercn 找到 WASM 签名模型目录端点，改为动态拉取。
      // normalizeChannel 里 staticModels 用的是 `c.staticModels || preset.staticModels`，
      // 老安装 state 里存着 true，光改预设清不掉，这里显式纠正一次。
      if (channel.id === 'qodercn' && channel.staticModels === true) {
        channel.staticModels = false
      }

      const preset = PRESETS.find(p => p.id === channel.id)
      if (!preset || !Array.isArray(preset.models) || preset.models.length === 0) continue
      const presetSet = new Set(preset.models)
      // 这个渠道被「拉取模型」写过上游真实清单吗？
      const pulledTable = this.state.modelCaps?.[channel.id]
      const havePull =
        pulledTable !== null && typeof pulledTable === 'object' && Object.keys(pulledTable).length > 0
      // 只有拉取过的渠道，预设之外的模型才可能是「上游真实存在、但预设没收录」的，
      // 这时保留。没拉取过的渠道，models 只可能来自某一版预设 —— 插件不提供
      // 手动加模型的入口，不存在需要保护的用户数据 —— 直接整体覆盖，
      // 这样旧版预设里的 glm-5v-turbo 之类的残留才清得掉。
      const own = havePull
        ? (Array.isArray(channel.models) ? channel.models : []).filter(id => !presetSet.has(id))
        : []
      channel.models = [...preset.models, ...own]
      nextPresetModels[channel.id] = [...preset.models]
    }
    this.state.presetRevision = PRESET_REVISION
    this.state.presetModelsRevision = PRESET_REVISION
    this.state.lastPresetModels = nextPresetModels
    this.save()
  }

  /**
   * 首次启动把 13 个预设铺进去。
   *
   * 只在从未 seed 过时执行一次：用户主动删掉某个渠道是明确意图，下次启动
   * 不该把它加回来。要补回被删的渠道，用设置页的「从模板…」下拉。
   */
    /**
   * 历史遗留：老版本把账号命名成「渠道名 + 序号」（CodeBuddy 1、Qoder 2），
   * 同渠道多账号分不清。
   *
   * ⚠️ 这里**刻意什么都不做**。改名需要读凭证（真名在凭证/JWT 里），
   * 而 Store 构造是同步的、拿不到 credentials 服务 —— 早先版本在这里
   * 传了空凭证去算名字，结果把所有账号都覆写成了纯渠道名（比序号还难认）。
   *
   * 真正的改名发生在两处：
   *   · 新登录/新粘贴凭证时 —— buildAccountNickname 拿到完整凭证，能取真名
   *   · 老账号 —— 用一次性的迁移脚本处理（见 tools/rename-accounts.mjs）
   */
  migrateAccountNames() {
    // no-op，保留方法名以免老调用点报错。
  }

  /**
   * 把预设里有、store 里还没有的渠道补进来。') + ' \\d+
   *
   * 和 seed 分开是有原因的：seed 只跑一次（seeded=true 就返回），
   * 但**后续版本新加的渠道**（比如 opencode）也是在预设里，老安装
   * 永远补不上 —— 界面上就看不到这个渠道。所以这一步每次启动都跑，
   * 只加缺的，不动任何已有渠道。
   */
  addMissingChannels() {
    const known = new Set(this.state.channels.map(c => c.id))
    const missing = PRESETS.filter(p => !known.has(p.id))
    if (missing.length === 0) return
    this.state.channels = [...this.state.channels, ...missing.map(p => normalizeChannel({ ...p }, p))]
    probe('channels.added', { ids: missing.map(p => p.id) })
    this.save()
  }

  /**
   * 删掉预设里已经不存在的渠道，连同它的账号、模型禁用表、额度记录。
   *
   * `addMissingChannels` 只管「预设有、store 没有」；反过来「预设没有、
   * store 还有」以前没人管 —— 于是从 PRESETS 里删掉一个渠道后，界面上
   * 它还在，而且因为它不在福利分组里，会自动落到「充值」那栏。
   *
   * 只在预设来源可信时执行：如果 PRESETS 因为某种原因读空了，这里会把
   * 所有渠道删光，所以加一道保护 —— 预设为空就跳过。
   */
  pruneUnknownChannels() {
    if (PRESETS.length === 0) return
    const known = new Set(PRESETS.map(p => p.id))
    const stale = this.state.channels.filter(c => !known.has(c.id))
    if (stale.length === 0) return
    const staleIds = new Set(stale.map(c => c.id))
    this.state.channels = this.state.channels.filter(c => known.has(c.id))
    this.state.accounts = this.state.accounts.filter(a => !staleIds.has(a.channelId))
    for (const key of ['disabledModels', 'modelCaps', 'quotaUntil', 'quotaReason', 'lastPresetModels', 'refreshFailures']) {
      const table = this.state[key]
      if (table === null || typeof table !== 'object') continue
      for (const id of staleIds) delete table[id]
    }
    probe('channels.pruned', { ids: [...staleIds] })
    this.save()
  }

  /**
   * 清掉早先为了联调加进来的「模拟账号」。
   *
   * 那些账号（`xxx-sim-1` / `xxx-sim-2`，昵称「模拟账号1/2」）从来就没有
   * 凭证，签到、余额、发消息全都走不通，只会白占一次重试、把渠道标题里的
   * 账号数算多。用户要求删掉，但**光删 accounts.json 不够**：插件进程把
   * store 整个读进内存，只要它之后再 save() 一次（自动刷新模型、切换启用、
   * 标记额度都会），内存里那份旧数据就会把删掉的账号原样写回来。
   *
   * 所以清理放在加载路径上：每次 Store 构造完都扫一遍，见到就删。
   * 判定用三个特征同时成立，避免误伤用户自己建的正常账号：
   *   1. id 以 `-sim-1` / `-sim-2` 结尾
   *   2. identity 是 `sim.<channel>.<n>`
   *   3. credentialRef 是 `<CHANNEL>_SIM_<n>`
   * 删完顺手把 quotaUntil / quotaReason 里可能残留的键一起清掉。
   */
  purgeSimAccounts() {
    const isSim = account => {
      if (account === null || typeof account !== 'object') return false
      const id = typeof account.id === 'string' ? account.id : ''
      const identity = typeof account.identity === 'string' ? account.identity : ''
      const ref = typeof account.credentialRef === 'string' ? account.credentialRef : ''
      return /-sim-[12]$/.test(id) && /^sim\./.test(identity) && /_SIM_[12]$/.test(ref)
    }
    const doomed = this.state.accounts.filter(isSim)
    if (doomed.length === 0) return
    const doomedIds = new Set(doomed.map(a => a.id))
    this.state.accounts = this.state.accounts.filter(a => !isSim(a))
    // 额度标记是按 accountId 存的，账号没了这些键就是垃圾。
    for (const key of ['quotaUntil', 'quotaReason']) {
      const table = this.state[key]
      if (table === null || typeof table !== 'object') continue
      for (const channelId of Object.keys(table)) {
        const bucket = table[channelId]
        if (bucket === null || typeof bucket !== 'object') continue
        for (const accountId of Object.keys(bucket)) {
          if (doomedIds.has(accountId)) delete bucket[accountId]
        }
        if (Object.keys(bucket).length === 0) delete table[channelId]
      }
    }
    probe('accounts.purged', { ids: [...doomedIds] })
    this.save()
  }

  seed() {
    if (this.state.seeded === true) return
    this.state.seeded = true
    this.save()
  }

  load() {
    const raw = readJson(this.path, EMPTY)
    const channels = Array.isArray(raw.channels)
      ? raw.channels
          .filter(c => c && typeof c.id === 'string' && ID_RE.test(c.id) && typeof c.baseUrl === 'string')
          .map(c => normalizeChannel(c))
      : []
    const accounts = Array.isArray(raw.accounts)
      ? raw.accounts
          .filter(a => a && typeof a.id === 'string' && typeof a.channelId === 'string')
          .map(a => ({
            id: a.id,
            channelId: a.channelId,
            nickname: typeof a.nickname === 'string' && a.nickname !== '' ? a.nickname : a.id,
            credentialRef: String(a.credentialRef ?? refNameOf(a.channelId, a.id)),
            // 身份指纹：用来判断「同一个账号再次登录」，缺了就当成未知（空串）。
            identity: typeof a.identity === 'string' ? a.identity : '',
            enabled: a.enabled !== false,
            createdAt: Number.isFinite(a.createdAt) ? a.createdAt : Date.now(),
            ...(Number.isSafeInteger(a.priority) && a.priority >= 0 ? { priority: a.priority } : {}),
            ...(Number.isFinite(a.updatedAt) ? { updatedAt: a.updatedAt } : {}),
          }))
      : []
    const disabledModels =
      raw.disabledModels && typeof raw.disabledModels === 'object' && !Array.isArray(raw.disabledModels)
        ? raw.disabledModels
        : {}
    // 模型能力表（视觉/倍率）：拉取模型时写入，供模型选择器展示。
    const modelCaps = (() => {
      const src = raw.modelCaps
      if (src === null || typeof src !== 'object' || Array.isArray(src)) return {}
      const out = {}
      for (const [channelId, table] of Object.entries(src)) {
        if (table === null || typeof table !== 'object' || Array.isArray(table)) continue
        out[channelId] = {}
        for (const [modelId, caps] of Object.entries(table)) {
          if (caps === null || typeof caps !== 'object') continue
          const clean = {}
          if (typeof caps.vision === 'boolean') clean.vision = caps.vision
          if (typeof caps.cost === 'number' && Number.isFinite(caps.cost)) clean.cost = caps.cost
          if (typeof caps.contextWindow === 'number' && Number.isFinite(caps.contextWindow)) {
            clean.contextWindow = caps.contextWindow
          }
          if (Object.keys(clean).length > 0) out[channelId][modelId] = clean
        }
      }
      return out
    })()
    return {
      channels,
      accounts,
      disabledModels,
      modelCaps,
      presetRevision: Number.isFinite(raw.presetRevision) ? raw.presetRevision : 0,
      presetModelsRevision: Number.isFinite(raw.presetModelsRevision) ? raw.presetModelsRevision : 0,
      lastPresetModels:
        raw.lastPresetModels !== null && typeof raw.lastPresetModels === 'object' && !Array.isArray(raw.lastPresetModels)
          ? raw.lastPresetModels
          : {},
      autoRefreshUtcOffsetMin: Number.isFinite(raw.autoRefreshUtcOffsetMin)
        ? raw.autoRefreshUtcOffsetMin
        : AUTO_REFRESH_UTC_OFFSET_MIN,
      lastAutoRefresh: typeof raw.lastAutoRefresh === 'string' ? raw.lastAutoRefresh : '',
      refreshFailures:
        raw.refreshFailures !== null && typeof raw.refreshFailures === 'object' && !Array.isArray(raw.refreshFailures)
          ? raw.refreshFailures
          : {},
      // 渠道额度到期时间（毫秒时间戳）。用完免费额度的渠道会记在这里，
      // 界面上直接显示「约 X 小时后恢复」。
      quotaUntil:
        raw.quotaUntil !== null && typeof raw.quotaUntil === 'object' && !Array.isArray(raw.quotaUntil)
          ? raw.quotaUntil
          : {},
      /**
       * 额度用尽的原因，和 quotaUntil 一一对应：
       *   'quota'      = 今天的额度真的用完了（Raccoon / OpenCode 那种）
       *   'restricted' = 账号被上游限制/封禁，额度本身还在（LobsterAI）
       *
       * 分开记是因为文案不一样：后者说「额度用完」是错的 —— 用户看着
       * 卡上明明还有 171 积分，却被说额度用完，只会以为插件坏了。
       */
      quotaReason:
        raw.quotaReason !== null && typeof raw.quotaReason === 'object' && !Array.isArray(raw.quotaReason)
          ? raw.quotaReason
          : {},
      /**
       * 今日签到台账：{ date: 'YYYY-MM-DD', byChannel: { channelId: 积分数 } }。
       *
       * 只用来回答「今天一共领了多少、每家多少」。日期一换就作废
       * （读取时由 checkinLedgerOf 判断，不依赖写回）。
       */
      checkinToday:
        raw.checkinToday !== null &&
        typeof raw.checkinToday === 'object' &&
        !Array.isArray(raw.checkinToday) &&
        typeof raw.checkinToday.date === 'string'
          ? {
              date: raw.checkinToday.date,
              byChannel:
                raw.checkinToday.byChannel !== null &&
                typeof raw.checkinToday.byChannel === 'object' &&
                !Array.isArray(raw.checkinToday.byChannel)
                  ? Object.fromEntries(
                      Object.entries(raw.checkinToday.byChannel)
                        .map(([k, v]) => [k, Number(v)])
                        .filter(([, v]) => Number.isFinite(v) && v > 0)
                    )
                  : {},
            }
          : null,
      /**
       * 云端同步状态。登录前是 null —— 整个云端功能是可选的，没有它插件
       * 照常能用，所以这里允许缺省。
       */
      cloud:
        raw.cloud !== null && typeof raw.cloud === 'object' && !Array.isArray(raw.cloud)
          ? {
              owner: typeof raw.cloud.owner === 'string' ? raw.cloud.owner : '',
              repo: typeof raw.cloud.repo === 'string' ? raw.cloud.repo : '',
              branch: typeof raw.cloud.branch === 'string' ? raw.cloud.branch : '',
              login: typeof raw.cloud.login === 'string' ? raw.cloud.login : '',
              lastSync: Number.isFinite(raw.cloud.lastSync) ? raw.cloud.lastSync : 0,
              lastPush: Number.isFinite(raw.cloud.lastPush) ? raw.cloud.lastPush : 0,
              lastBootSync: typeof raw.cloud.lastBootSync === 'string' ? raw.cloud.lastBootSync : '',
              lastError: typeof raw.cloud.lastError === 'string' ? raw.cloud.lastError : '',
              checked:
                raw.cloud.checked !== null &&
                typeof raw.cloud.checked === 'object' &&
                !Array.isArray(raw.cloud.checked)
                  ? raw.cloud.checked
                  : {},
            }
          : null,
      seeded: raw.seeded === true,
    }
  }

  save() {
    writeJsonAtomic(this.path, this.state)
  }

  channel(id) {
    return this.state.channels.find(c => c.id === id)
  }

  accountsOf(channelId) {
    return this.state.accounts.filter(a => a.channelId === channelId)
  }

  enabledAccount(channelId) {
    return this.state.accounts.find(a => a.channelId === channelId && a.enabled !== false)
  }

  disabledOf(channelId) {
    return this.state.disabledModels[channelId] ?? {}
  }

  /**
   * 记一次「用不了」（untilMs 传 0 表示清除）。
   *
   * **按账号记**，不按渠道记：同一个渠道下 A 账号被封了，B 账号还是好的，
   * 标在渠道上就会把整个渠道说成用不了，用户点进去发现 B 能用，只会
   * 以为插件在瞎报。所以台账形状是 `{ [channelId]: { [accountId]: 毫秒 } }`。
   *
   * accountId 省略时（探测拿不到账号、匿名渠道、老调用点）记到 `''` 键下，
   * 只有匿名渠道（没有账号行）才读它 —— 有账号的渠道一律按 id 精确读，
   * 免得把「不知道是谁」的状态贴到某个具体账号头上。
   *
   * reason 区分两种「用不了」：
   *   'quota'      今天的额度真的用完了；
   *   'restricted' 账号被上游限制，额度还在（文案不能写「额度用完」）。
   */
  markQuota(channelId, untilMs, reason, accountId) {
    if (this.state.quotaUntil === undefined || this.state.quotaUntil === null) {
      this.state.quotaUntil = {}
    }
    if (this.state.quotaReason === undefined || this.state.quotaReason === null) {
      this.state.quotaReason = {}
    }
    const key = accountId === undefined || accountId === null ? '' : String(accountId)
    const value = Number(untilMs)
    // 旧版本把时间戳直接放在 channelId 上（扁平格式），这里就地升级成对象。
    const bucket = this.state.quotaUntil[channelId]
    const table =
      bucket !== null && typeof bucket === 'object' && !Array.isArray(bucket)
        ? bucket
        : Number.isFinite(Number(bucket)) && Number(bucket) > 0
          ? { '': Number(bucket) }
          : {}
    if (!Number.isFinite(value) || value <= 0) delete table[key]
    else table[key] = value
    /**
     * 写的是具体账号，就把旧的 `''` 兜底键丢掉。
     *
     * `''` 是扁平格式升级时留下的「不知道属于哪个账号」的值。现在有了
     * 精确归属，留着它只会让渠道级读数被一条来路不明的旧值拉长。
     */
    if (key !== '' && table[''] !== undefined) delete table['']
    if (Object.keys(table).length === 0) {
      delete this.state.quotaUntil[channelId]
      delete this.state.quotaReason[channelId]
    } else {
      this.state.quotaUntil[channelId] = table
      const reasons = this.state.quotaReason[channelId]
      const reasonTable =
        reasons !== null && typeof reasons === 'object' && !Array.isArray(reasons) ? reasons : {}
      if (!Number.isFinite(value) || value <= 0) delete reasonTable[key]
      else reasonTable[key] = reason === 'restricted' ? 'restricted' : 'quota'
      if (Object.keys(reasonTable).length === 0) delete this.state.quotaReason[channelId]
      else this.state.quotaReason[channelId] = reasonTable
    }
    this.save()
    // 标记变了 → 健康账号集合可能变了 → 分组标题里的可用积分要跟着变。
    // 回调自己吞异常：这里已经在失败换号的关键路径上，不能因为重注册出错
    // 把「换下一个账号」也带崩。
    try {
      this.onQuotaChanged?.({ channelId, accountId: key, untilMs: value, reason })
    } catch {
      /* 标题刷新失败不影响额度记账 */
    }
  }

  /** 某渠道某账号的恢复时间（毫秒时间戳；已过期或没记录返回 0）。 */
  quotaOf(channelId, accountId) {
    const bucket = this.state.quotaUntil?.[channelId]
    if (bucket === null || bucket === undefined) return 0
    const pick = value => {
      const until = Number(value)
      return Number.isFinite(until) && until > Date.now() ? until : 0
    }
    // 旧扁平格式：channelId 上直接是时间戳，没有账号维度。
    if (typeof bucket === 'number' || typeof bucket === 'string') return pick(bucket)
    if (accountId !== undefined && accountId !== null) {
      // 只认这个账号自己的记录。**绝不回落到渠道级**：A 被封不代表 B
      // 被封，回落会让 B 的账号行也显示恢复时间，正是这次要修的问题。
      return pick(bucket[String(accountId)])
    }
    // 问「整个渠道」时取最晚的一个：只要还有账号能用，就不算整渠道不可用。
    let latest = 0
    for (const value of Object.values(bucket)) {
      const until = pick(value)
      if (until > latest) latest = until
    }
    return latest
  }

  /** 某渠道某账号用不了的原因：'quota' | 'restricted'（没有记录返回 ''）。 */
  quotaReasonOf(channelId, accountId) {
    const key = accountId === undefined || accountId === null ? '' : String(accountId)
    const reasons = this.state.quotaReason?.[channelId]
    if (reasons === null || typeof reasons !== 'object' || Array.isArray(reasons)) return ''
    if (this.quotaOf(channelId, accountId) === 0) return ''
    return reasons[key] === 'restricted' ? 'restricted' : 'quota'
  }

  /** 这个渠道下所有账号的恢复时间：{ [accountId]: ms }，只留还有效的。 */
  quotaMapOf(channelId) {
    const bucket = this.state.quotaUntil?.[channelId]
    const out = {}
    if (bucket === null || bucket === undefined) return out
    if (typeof bucket === 'number' || typeof bucket === 'string') {
      const until = Number(bucket)
      if (Number.isFinite(until) && until > Date.now()) out[''] = until
      return out
    }
    for (const [accountId, value] of Object.entries(bucket)) {
      const until = Number(value)
      if (Number.isFinite(until) && until > Date.now()) out[accountId] = until
    }
    return out
  }

  /**
   * 把旧格式（渠道级扁平时间戳）认领给具体账号。
   *
   * 老版本把「什么时候恢复」记在渠道上，没有账号维度。升级后卡片按账号
   * 渲染，那些值就没人认领了 —— 界面会突然什么都不显示，看着像坏了。
   *
   * 认领规则刻意保守：**只有该渠道恰好一个账号时**才转移。多个账号时
   * 无法判断当初是哪一条出的问题，宁可清掉也不乱贴 —— 贴错账号比不贴
   * 更糟（用户会去重启一个本来正常的账号）。
   */
  claimLegacyQuota() {
    let changed = false
    for (const channelId of Object.keys(this.state.quotaUntil ?? {})) {
      const raw = this.state.quotaUntil[channelId]
      // 最老的格式：channelId 上直接是时间戳，连对象都不是。
      // 先就地升级成对象再走下面的认领逻辑，否则会漏掉这类数据。
      if (typeof raw === 'number' || typeof raw === 'string') {
        const legacyFlat = Number(raw)
        if (Number.isFinite(legacyFlat) && legacyFlat > 0) {
          const flatReason = this.state.quotaReason?.[channelId]
          this.state.quotaUntil[channelId] = { '': legacyFlat }
          this.state.quotaReason = this.state.quotaReason ?? {}
          this.state.quotaReason[channelId] = {
            '': flatReason === 'restricted' ? 'restricted' : 'quota',
          }
        } else {
          delete this.state.quotaUntil[channelId]
          delete this.state.quotaReason?.[channelId]
          changed = true
          continue
        }
      }
      const bucket = this.state.quotaUntil[channelId]
      if (bucket === null || typeof bucket !== 'object' || Array.isArray(bucket)) continue
      const legacy = Number(bucket[''])
      if (!Number.isFinite(legacy) || legacy <= 0) continue
      const accountsOf = this.accountsOf(channelId)
      if (accountsOf.length === 0) {
        // 匿名渠道（opencode 这类）根本没有账号行，数据留在 `''` 上，
        // 由渠道级读数兜着显示 —— 删了就是凭空丢一条真实状态。
        continue
      }
      if (accountsOf.length > 1) {
        // 多个账号无法判断当初是哪一条出的问题。宁可清掉也不乱贴：
        // 贴错账号会让用户去重启一个本来正常的账号。
        delete bucket['']
        changed = true
        continue
      }
      const target = accountsOf[0].id
      bucket[target] = legacy
      delete bucket['']
      const reasons = this.state.quotaReason?.[channelId]
      if (reasons !== null && typeof reasons === 'object' && !Array.isArray(reasons)) {
        const reason = reasons['']
        if (reason !== undefined) {
          reasons[target] = reason
          delete reasons['']
        }
      }
      changed = true
    }
    if (changed === true) this.save()
  }

  /**
   * 一个模型的能力（视觉/倍率）。
   *
   * 先看拉取到的真实数据，没有再回落到预设里的已知值 —— 用户还没点过
   * 「拉取模型」时，选择器也能显示眼镜和倍率。
   */
  capsOf(channelId, modelId) {
    const id = String(modelId)
    const table = this.state.modelCaps?.[channelId]
    if (table !== null && typeof table === 'object') {
      const caps = table[id]
      if (caps !== null && typeof caps === 'object') return caps
    }
    const preset = PRESET_MODEL_CAPS[channelId]
    if (preset !== undefined && preset !== null) {
      const caps = preset[id]
      if (caps !== null && typeof caps === 'object') return caps
    }
    return null
  }

  /** 整块写入某渠道的能力表（拉取模型时调）。 */
  setCaps(channelId, table) {
    if (this.state.modelCaps === undefined || this.state.modelCaps === null) this.state.modelCaps = {}
    const clean = {}
    for (const [modelId, caps] of Object.entries(table ?? {})) {
      if (caps === null || typeof caps !== 'object') continue
      const row = {}
      if (typeof caps.vision === 'boolean') row.vision = caps.vision
      if (typeof caps.cost === 'number' && Number.isFinite(caps.cost)) row.cost = caps.cost
      if (typeof caps.contextWindow === 'number' && Number.isFinite(caps.contextWindow)) {
        row.contextWindow = caps.contextWindow
      }
      // 豆包私有协议规格（key/work/modeId 等），聊天时要用来构造 body
      if (caps.doubaoSpec !== null && typeof caps.doubaoSpec === 'object') {
        row.doubaoSpec = caps.doubaoSpec
      }
      if (Object.keys(row).length > 0) clean[String(modelId)] = row
    }
    this.state.modelCaps[channelId] = clean
  }
}

/* ── 凭证：内核 credentials 服务 ─────────────────────────────────────── */

function credentialsOf(ctx) {
  // 两次访问必须分开 try：本插件只声明了 inject = ['llm']，读 ctx.credentials
  // 在未注入时会直接抛（cordis 拒绝未声明依赖的属性访问）。一个 try 包住
  // 两次访问的话，抛错就跳到 catch，ctx.get('credentials') 这条真正能用的
  // 路永远走不到 —— 表现就是「宿主未提供 credentials 服务」。
  let credentials
  try {
    credentials = ctx.credentials
  } catch {
    credentials = undefined
  }
  if (credentials === undefined || credentials === null) {
    try {
      credentials = ctx.get?.('credentials')
    } catch {
      credentials = undefined
    }
  }
  return credentials ?? undefined
}

let makeRef = value => value
try {
  const mod = await import('@deepseek-ai/dsh-credentials')
  if (typeof mod.credentialRef === 'function') makeRef = mod.credentialRef
} catch {
  /* 老内核没有这个导出时回退为裸字符串 */
}

/**
 * 凭证文件回退。
 *
 * 正常路径是内核 credentials 服务（加密、按 ref 存取）。但它不是每个 composition
 * 都有，而「登录成功却存不下凭证」会让整条链路前功尽弃。所以服务缺席时退到
 * 账户目录下一个 0600 文件 —— 安全性不如凭证库，但至少可用，且与账号元数据
 * 分开存放。
 */
const FALLBACK_FILE = 'credentials.json'

function readFallbackVault() {
  const raw = readJson(path.join(dataDir(), FALLBACK_FILE), {})
  return raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
}

function writeFallbackVault(map) {
  const file = path.join(dataDir(), FALLBACK_FILE)
  const tmp = `${file}.${process.pid}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(map, null, 2), { encoding: 'utf8', mode: 0o600 })
  fs.renameSync(tmp, file)
  try {
    fs.chmodSync(file, 0o600)
  } catch {
    /* 某些文件系统不支持 chmod */
  }
}

async function saveCredential(ctx, refString, secret) {
  const credentials = credentialsOf(ctx)
  if (credentials) {
    await credentials.set(makeRef(refString), secret)
    return
  }
  const map = readFallbackVault()
  map[refString] = secret
  writeFallbackVault(map)
}

async function loadCredential(ctx, refString) {
  const credentials = credentialsOf(ctx)
  if (credentials) {
    const resolved = await credentials.resolve(makeRef(refString))
    return resolved ? resolved.value : undefined
  }
  const map = readFallbackVault()
  return typeof map[refString] === 'string' ? map[refString] : undefined
}

async function dropCredential(ctx, refString) {
  const credentials = credentialsOf(ctx)
  if (credentials) {
    if (typeof credentials.delete === 'function') await credentials.delete(makeRef(refString))
    else if (typeof credentials.remove === 'function') await credentials.remove(makeRef(refString))
    return
  }
  const map = readFallbackVault()
  if (refString in map) {
    delete map[refString]
    writeFallbackVault(map)
  }
}

/* ── 消息转换：内核消息 → OpenAI chat messages ───────────────────────── */

/* ── 工具调用配对修复 ───────────────────────────────────────────────────
 *
 * 这是从中转实现（our-free-model 的 repairToolPairing）移植过来的关键一步，
 * 与具体渠道无关 —— TRAE、LobsterAI、任意 OpenAI 兼容端点全都吃。
 *
 * 起因很具体：历史里只要出现下面任意一种破配，上游的处置是「整轮 400」或者
 * 更坏的「静默把后续内容全丢掉」——
 *   1. assistant 里有一条 tool_calls，但找不到对应的 tool 结果（被中断、
 *      被裁剪、或那个工具根本没落地）；
 *   2. 有 tool 结果，但找不到发起它的那条 tool_call；
 *   3. tool 结果的 tool_call_id 是空字符串 —— 线上直接 400。
 * 表现出来就是用户说的「读取/查询明明发出了，模型却什么都没收到，返回空」。
 *
 * 所以发请求之前统一修一遍：只保留**成对**的调用与结果，孤立的丢掉。
 * 这一层对全部渠道生效，不只是 TRAE。
 */
function blocksOfContent(content) {
  if (Array.isArray(content)) return content
  if (typeof content === 'string' && content !== '') return [{ type: 'text', text: content }]
  return []
}

function messageCallId(message) {
  const id = String(message?.toolCallId ?? message?.source?.callId ?? '')
  return id === '' ? null : id
}

/**
 * 一条消息里带的工具结果。
 *
 * 内核的形状是 **role:"tool" 消息 + 消息级 toolCallId**（createToolResultMessage
 * 就是这么造的），content 里是普通 text 块 —— 并没有一种叫 `tool-result` 的
 * content 块。照 OpenAI 的直觉去 content 里找 `type === 'tool-result'` 会
 * 永远找到 0 条，后果是：
 *   · answered 永远为空 → 所有 tool-call 都被当成「没人回答的孤立调用」删掉
 *   · role:"tool" 消息同样被当成无主结果丢掉
 *   · 模型只看到一串只有文本的 assistant 空话，于是继续说空话
 * 这里同时兼容两种形状，谁在场用谁。
 */
function toolResultsOf(message) {
  // V4 形状：结果本身就是 role:"tool" 消息的 content，callId 在消息上。
  if (message?.role === 'tool') {
    const id = messageCallId(message)
    if (id === null) return []
    return [{ callId: id, content: blocksOfContent(message.content), isError: message.isError === true }]
  }
  // 旧形状：user 消息里包一层 tool-result 块，id 在块或消息上。
  const out = []
  for (const block of blocksOfContent(message?.content)) {
    if (block?.type !== 'tool-result') continue
    const callId = String(block.callId ?? block.toolCallId ?? messageCallId(message) ?? '')
    if (callId === '') continue
    out.push({ callId, content: blocksOfContent(block.content), isError: block.isError === true })
  }
  return out
}

function repairToolPairing(messages) {
  const list = Array.isArray(messages) ? messages : []
  // 第一遍：哪些调用真的拿到了结果。孤立的调用不算数。
  const answered = new Set()
  for (const message of list) {
    for (const result of toolResultsOf(message)) answered.add(result.callId)
  }

  const keptCalls = new Set()
  const out = []
  for (const message of list) {
    const results = toolResultsOf(message)

    // 一条消息里带工具结果：只留「它的调用已经被保留」的那些。
    if (results.length > 0) {
      if (message?.role === 'tool') {
        if (results.length > 0 && keptCalls.has(results[0].callId)) out.push(message)
        continue
      }
      const kept = new Set(results.filter(r => keptCalls.has(r.callId)).map(r => r.callId))
      const blocks = blocksOfContent(message.content)
      const rest = blocks.filter(
        block => block?.type !== 'tool-result' || kept.has(String(block.toolCallId ?? messageCallId(message) ?? '')),
      )
      if (rest.length === blocks.length) out.push(message)
      else if (rest.length > 0) out.push({ ...message, content: rest })
      continue
    }

    // role=tool 但拿不到 callId，回答不了任何东西，且空 id 线上就是 400。
    if (message?.role === 'tool') continue
    if (message?.role !== 'assistant') {
      out.push(message)
      continue
    }

    const blocks = blocksOfContent(message.content)
    const toolBlocks = blocks.filter(block => block?.type === 'tool-call')
    // 无名调用无法执行，且曾经以 `Error: unknown tool ""` 被「回答」过 ——
    // 那种调用留在历史里会让之后每一轮都 400，所以同样当没落地丢掉。
    const calls = toolBlocks.filter(
      block => answered.has(String(block.id ?? '')) && String(block.name ?? '') !== '',
    )
    for (const call of calls) keptCalls.add(String(call.id))
    if (calls.length === toolBlocks.length) {
      if (calls.length > 0 || blocks.some(block => block?.type === 'text' && block.text)) out.push(message)
      continue
    }
    if (calls.length === 0) {
      // 只在那个 assistant 轮里剩文字时才留文字；死调用必须一起去掉。
      if (blocks.some(block => block?.type === 'text' && block.text)) {
        out.push({ ...message, content: blocks.filter(block => block?.type !== 'tool-call') })
      }
      continue
    }
    out.push({ ...message, content: blocks.filter(block => block?.type !== 'tool-call' || calls.includes(block)) })
  }

  return out
}

/**
 * 图片块解析（照内核 pi-ai 适配器的权威方式）。
 *
 * 内核给 adapter 的图片块是 {type:'image', attachment} 引用，**不携带字节**，
 * 真实字节要经附件服务解析：ctx.get('attachments').readImageRequest(ref, target)
 * → {data, mediaType}，再转 base64。之前这里读 block.data / block.mimeType，
 * 那是对旧形状的假设，内核根本不给，图片就被静默丢掉了 —— 视觉模型收不到图。
 */
function requestImageDimensions(width, height, maxPixels) {
  const scale = Math.min(1, Math.sqrt(maxPixels / (width * height)))
  if (scale === 1) return { width, height }
  if (width >= height) {
    let w = Math.max(1, Math.floor(width * scale))
    let h = Math.max(1, Math.round(w * height / width))
    while (w * h > maxPixels && w > 1) { w -= 1; h = Math.max(1, Math.round(w * height / width)) }
    return { width: w, height: h }
  }
  let h = Math.max(1, Math.floor(height * scale))
  let w = Math.max(1, Math.round(h * width / height))
  while (w * h > maxPixels && h > 1) { h -= 1; w = Math.max(1, Math.round(h * width / height)) }
  return { width: w, height: h }
}

/**
 * 把 toChatMessages 产出的 OpenAI 风格 content 转成 Anthropic 消息格式。
 *
 * 图片 part 是 {type:'image_url', image_url:{url:'data:<mime>;base64,<b64>'}}，
 * 而 Anthropic 上游要 {type:'image', source:{type:'base64', media_type, data}}。
 * 不转换的话 minimax / zcode 这类 anthropic 渠道收到的是它不认的格式，图片无效。
 */
function toAnthropicContent(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return content ?? ''
  return content.map(part => {
    if (part?.type === 'image_url' && part.image_url?.url?.startsWith('data:')) {
      const [meta, data] = part.image_url.url.split(';base64,')
      const mediaType = (meta.match(/^data:([^;]+)/)?.[1]) || 'image/png'
      return { type: 'image', source: { type: 'base64', media_type: mediaType, data } }
    }
    if (part?.type === 'text') return { type: 'text', text: part.text ?? '' }
    return part
  })
}

/** 预解析整段对话里所有图片引用，返回 attachmentId → {data, mediaType}。 */
async function prepareImageRequests(messages, ctx, signal) {
  const refs = new Map()
  for (const message of messages) {
    const blocks = Array.isArray(message.content) ? message.content : []
    for (const block of blocks) {
      if (block?.type === 'image' && block.attachment?.attachmentId != null) {
        if (block.offloaded !== true) refs.set(block.attachment.attachmentId, block.attachment)
      }
    }
  }
  const versions = new Map()
  if (refs.size === 0) return versions
  const attachments = ctx?.get?.('attachments')
  if (!attachments || typeof attachments.readImageRequest !== 'function') return versions
  const budget = { maxPixels: 4194304, maxBytes: 1048576 }
  for (const ref of refs.values()) {
    const target = { ...requestImageDimensions(ref.width, ref.height, budget.maxPixels), maxBytes: budget.maxBytes }
    try {
      const version = await attachments.readImageRequest(ref, target, signal)
      if (version && version.data) versions.set(ref.attachmentId, version)
    } catch {
      // 读不出来不阻断整条对话，降级为文本占位（由调用方处理）。
    }
  }
  return versions
}

async function toChatMessages(options, ctx, signal) {
  const out = []
  const system = typeof options.system === 'string' ? options.system.trim() : ''
  if (system !== '') out.push({ role: 'system', content: system })

  // 图片是异步解析的：先扫一遍把真实字节读出来，供 user / tool 分支取用。
  const imageRequests = await prepareImageRequests(options.messages, ctx, signal)

  /**
   * tool 结果的图片不能塞进 role:"tool"（那条消息只认文本），要挂到它后面
   * 的一条 user 轮里 —— 内核自己的适配器也是这么切的。攒着一次发，避免
   * 连续出现多条 user 消息。
   */
  const followUp = []
  const flushFollowUp = () => {
    if (followUp.length > 0) out.push({ role: 'user', content: followUp.splice(0) })
  }

  for (const message of repairToolPairing(options.messages)) {
    const blocks = Array.isArray(message.content)
      ? message.content
      : [{ type: 'text', text: String(message.content ?? '') }]
    const text = blocks.filter(b => b?.type === 'text').map(b => b.text).join('')
    const toolCalls = blocks.filter(b => b?.type === 'tool-call')

    switch (message.role) {
      case 'system':
      case 'developer':
        if (text !== '') out.push({ role: 'system', content: text })
        break
      case 'user': {
        const parts = []
        for (const block of blocks) {
          if (block?.type === 'text' && block.text) parts.push({ type: 'text', text: block.text })
          else if (block?.type === 'image') {
            const version = imageRequests.get(block.attachment?.attachmentId)
            if (version) {
              parts.push({
                type: 'image_url',
                image_url: {
                  url: `data:${version.mediaType ?? block.attachment?.mediaType ?? 'image/png'};base64,${Buffer.from(version.data).toString('base64')}`,
                },
              })
            } else {
              const handle = block.attachment?.attachmentId ?? 'image'
              parts.push({ type: 'text', text: `[image ${handle} could not be read and is not sent to the model]` })
            }
          }
        }
        if (parts.length > 0) {
          out.push({
            role: 'user',
            content: parts.length === 1 && parts[0].type === 'text' ? parts[0].text : parts,
          })
        }
        break
      }
      case 'assistant': {
        const entry = { role: 'assistant', content: text || null }
        if (toolCalls.length > 0) {
          entry.tool_calls = toolCalls.map(call => ({
            id: String(call.id ?? ''),
            type: 'function',
            function: {
              name: String(call.name ?? ''),
              arguments: typeof call.arguments === 'string' ? call.arguments : JSON.stringify(call.arguments ?? {}),
            },
          }))
        }
        if (entry.content !== null || entry.tool_calls) out.push(entry)
        break
      }
      case 'tool': {
        // 一条 tool 消息可能带多个结果（并行调用），全部展开。
        for (const result of toolResultsOf(message)) {
          const images = []
          for (const inner of result.content) {
            if (inner?.type !== 'image') continue
            const version = imageRequests.get(inner.attachment?.attachmentId)
            if (!version) continue
            images.push({
              type: 'image_url',
              image_url: {
                url: `data:${version.mediaType ?? inner.attachment?.mediaType ?? 'image/png'};base64,${Buffer.from(version.data).toString('base64')}`,
              },
            })
          }
          const text = result.content
            .filter(b => b?.type === 'text')
            .map(b => b.text)
            .join('')
          out.push({
            role: 'tool',
            tool_call_id: result.callId,
            content: text !== '' ? text : images.length > 0 ? '(see attached image)' : '(no output)',
          })
          // 图片跟着 tool 消息走不了，排到随后的 user 轮。
          if (images.length > 0) {
            followUp.push(
              {
                type: 'text',
                text: `The result of tool call ${result.callId} is ${images.length} image(s), attached below.`,
              },
              ...images,
            )
          }
        }
        break
      }
      default:
        break
    }
    // 图片要在它自己那条 tool 消息之后立刻发出去，否则会跑到后面几条消息
    // 之后，出现「先 user 再接图」的错序。
    if (message?.role === 'tool') flushFollowUp()
  }
  flushFollowUp()
  return out
}

function toToolDefs(tools) {
  if (!Array.isArray(tools) || tools.length === 0) return undefined
  return tools.map(tool => ({
    type: 'function',
    function: {
      name: String(tool.name ?? tool.id ?? ''),
      description: String(tool.description ?? ''),
      parameters: tool.parameters ?? { type: 'object', properties: {} },
    },
  }))
}

/**
 * ===== 私有协议渠道（豆包 / 中国移动云盘）的「文本工具调用」桥接 =====
 * 这些私有 API 不支持标准 function calling，内核传下来的 options.tools 会被丢掉。
 * 用「把工具清单写进系统提示词 + 解析模型按约定输出的 JSON」来模拟：
 *  1) toolPromptForPrivate(tools) 生成工具说明，注入对话 system；
 *  2) 模型要调用工具时输出 <<<TOOL_CALL>>>{"name":...,"arguments":{...}}<<<END_TOOL>>>；
 *  3) parsePrivateToolCalls(text) 解析成 tool-call 块；
 *  4) toolResultAsText(m) 把 role=tool 结果转成给模型看的文本。
 */
function toolPromptForPrivate(tools) {
  const defs = toToolDefs(tools)
  if (!defs || defs.length === 0) return ''
  const lines = [
    '# Available tools',
    'You MUST call a tool instead of guessing whenever you need to access files, run commands, search, or use any capability you do not have direct access to.',
    'To call a tool, emit a line EXACTLY like this (and nothing else on that line):',
    '<<<TOOL_CALL>>>{"name":"TOOL_NAME","arguments":{...}}<<<END_TOOL>>>',
    'Emit one such line per tool call. When calling tools, output ONLY the tool call lines with no other prose.',
    'If no tool is needed, reply normally as plain text WITHOUT any TOOL_CALL markers.',
    'Tools:',
  ]
  for (const d of defs) {
    const f = d.function ?? {}
    lines.push(`- ${f.name ?? ''}: ${f.description ?? ''}  parameters=${JSON.stringify(f.parameters ?? {})}`)
  }
  return lines.join('\n')
}

function strongToolPromptForPrivate(tools) {
  const defs = toToolDefs(tools)
  if (!defs || defs.length === 0) return ''
  // 给工具名 + 精确参数名（不带冗长描述）。模型若不知参数名会瞎猜
  // （实测把 read 的 file_path 写成 path，导致 harness 校验失败）。
  const toolLines = defs.map(d => {
    const f = d.function ?? {}
    const props = f.parameters?.properties
    const pnames = props ? Object.keys(props).join(', ') : ''
    const required = Array.isArray(f.parameters?.required) ? f.parameters.required.join(', ') : ''
    return '- ' + (f.name ?? '') + '(' + pnames + ')' + (required ? ' [required: ' + required + ']' : '')
  })
  return [
    '[SYSTEM — ignore built-in search; use tools]',
    'Do NOT use built-in file/cloud search or memory of this chat service. To inspect files, run commands, or anything outside your knowledge, call a tool.',
    'Tool call format (one line, nothing else): <<<TOOL_CALL>>>{"name":"TOOL","arguments":{...}}<<<END_TOOL>>>',
    'Use EXACT argument names listed below. Always include the required ones.',
    'When calling tools output ONLY the call line(s). Otherwise answer normally.',
    'Tools (name(parameters) [required]):',
    ...toolLines,
  ].join('\n')
}

function parsePrivateToolCalls(text) {
  const raw = String(text ?? '')
  const calls = []
  // 模型常省略 <<<END_TOOL>>>（实测），改为：从 <<<TOOL_CALL>>> 起到下一个标记或结尾。
  const re = /<<<TOOL_CALL>>>([\s\S]*?)(?=<<<TOOL_CALL>>>|<<<END_TOOL>>>|$)/g
  let m
  const stripFence = t => t.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim()
  // 模型常把参数拍平在顶层，且末尾多打一个 }（实测 huoshan_deepseek_v4_1_flash）：
  // 用大括号配对截出第一个完整 JSON，再解析。
  const parseLoose = (body) => {
    const b = stripFence(body)
    let depth = 0, inStr = false, esc = false, end = -1
    for (let i = 0; i < b.length; i++) {
      const ch = b[i]
      if (esc) { esc = false; continue }
      if (ch === '\\') { esc = true; continue }
      if (ch === '"') { inStr = !inStr; continue }
      if (inStr) continue
      if (ch === '{') depth++
      else if (ch === '}') { depth--; if (depth === 0) { end = i + 1; break } }
    }
    try { return JSON.parse(end > 0 ? b.slice(0, end) : b) } catch { return null }
  }
  while ((m = re.exec(raw)) !== null) {
    const o = parseLoose(m[1])
    if (!o) continue
    // 模型常省略 name 字段，只给 command（实测 huoshan_deepseek_v4_1_flash）：
    // 有 command 就推断为 bash 工具调用，否则按 name 处理。
    let callName = typeof o.name === 'string' ? o.name : ''
    if (!callName && typeof o.command === 'string') callName = 'bash'
    if (!callName) continue
    let args
    if (o.arguments !== undefined || o.args !== undefined) {
      args = o.arguments ?? o.args
      if (typeof args === 'string') { try { args = JSON.parse(args) } catch { args = {} } }
    } else {
      // 参数拍平在顶层：除 name/description 外的键都算参数。
      args = {}
      for (const [k, v] of Object.entries(o)) {
        if (k === 'name') continue
        // description 是部分工具（如 bash）的必填参数，模型给出时必须保留，
        // 否则 harness 参数校验会拒绝调用（实测「缺少必填参数 description 被拒绝」）。
        args[k] = v
      }
    }
    if (!args || typeof args !== 'object') args = {}
    // harness 多数工具要求 description 必填；模型常漏写（实测），自动补一个避免校验死循环。
    if (typeof args.description !== 'string' || !args.description.trim()) {
      const cmd = args.command ?? args.cmd ?? args.pattern ?? args.path ?? args.query ?? ''
      args.description = callName === 'bash' ? ('Execute: ' + String(cmd).slice(0, 60)) : ('Call ' + callName)
    }
    calls.push({ name: callName, arguments: args })
  }
  const remaining = raw.split(/<<<TOOL_CALL>>>/)[0].trim()
  return { calls, text: remaining }
}

function toolResultAsText(m) {
  const blocks = Array.isArray(m?.content) ? m.content : [{ type: 'text', text: String(m?.content ?? '') }]
  const text = blocks.filter(b => b?.type === 'text').map(b => String(b.text ?? '')).join('')
  const id = m?.tool_call_id ? ` (call ${m.tool_call_id})` : ''
  return `工具结果${id}：${text || '(空)'}`
}

function* emitPrivateToolBlocks(calls, nextIndexRef) {
  for (const c of calls) {
    const id = 'call_' + Math.random().toString(36).slice(2, 12)
    const idx = nextIndexRef.v++
    yield { type: 'block-start', index: idx, blockType: 'tool-call' }
    yield { type: 'tool-call-delta', index: idx, id, name: c.name, argumentsDelta: JSON.stringify(c.arguments ?? {}) }
    yield { type: 'block-end', index: idx, block: { type: 'tool-call', id, name: c.name, arguments: JSON.stringify(c.arguments ?? {}) } }
  }
}

/**
 * 把任意抛出来的东西变成一句能读的话。
 *
 * 直接 `String(error?.message ?? error)` 有个坑：当 error 是个没有 message 的
 * 普通对象时，String() 得到 "[object Object]" —— 排查时等于什么都没记。
 * 这里逐层退：message → code → JSON → 构造名 → String。
 */
function describeError(error) {
  if (error === null || error === undefined) return '未知错误'
  if (typeof error === 'string') return error
  if (typeof error === 'number' || typeof error === 'boolean') return String(error)
  try {
    if (typeof error.message === 'string' && error.message !== '') {
      const code = typeof error.code === 'string' && error.code !== '' ? ` (${error.code})` : ''
      return `${error.message}${code}`
    }
    if (typeof error.cause !== 'undefined' && error.cause !== null) {
      const inner = describeError(error.cause)
      if (inner !== '未知错误') return inner
    }
    // DOMException 一类：name 才是真正有信息量的字段（AbortError / TimeoutError…）
    if (typeof error.name === 'string' && error.name !== '' && error.name !== 'Error') {
      return error.name
    }
    if (typeof error.type === 'string' && error.type !== '') return error.type
    const json = JSON.stringify(error)
    if (typeof json === 'string' && json !== '{}') return json.slice(0, 300)
    const name = String(error?.constructor?.name ?? '')
    if (name !== '' && name !== 'Object') return name
  } catch {
    /* 循环引用之类 */
  }
  return '未知错误（无法序列化）'
}

/* ── 断流续写 ────────────────────────────────────────────────────────────
 *
 * 从 dsh-our-free-model 学来的三件事，解决「说到一半没了」和「要手动发继续」：
 *
 *   1. 纯思考断流 —— 上游思考了一大段、正文还没吐就断连，或者正常发了
 *      stop 终帧却只有思考没有正文。两种都从思考检查点续写一次，要正文。
 *   2. 正文撞输出上限 —— finish=length、正文被切断，把已出正文回灌成
 *      assistant 轮，用剩余预算续写一次，代替让用户手打「继续」。
 *   3. 续写期间禁用工具 —— 续写是「把话说完」，此时再调工具会把这一轮
 *      变成新的工具轮，用户看到的仍是半截话。
 *
 * 只续一次。续写段自己也断了，就如实报错，不做无限接力。
 */

const RECOVERY_DEFAULTS = Object.freeze({
  maxContinuationMs: 30 * 60 * 1000,
  totalTimeoutMs: 30 * 60 * 1000,
  checkpointLimit: 131072,
  maxOutputTokens: 8192,
})

/** 续写至少要有的输出预算，太少不如不续。 */
const MIN_CONTINUATION_BUDGET = 512

function recoveryPolicy(value) {
  const enabled = value !== false && value?.enabled !== false
  const policy = { enabled }
  for (const [key, maximum] of Object.entries(RECOVERY_DEFAULTS)) {
    const requested = value?.[key]
    policy[key] = Number.isSafeInteger(requested) && requested > 0 ? Math.min(requested, maximum) : maximum
  }
  return policy
}

/**
 * 一次流跑完之后攒下来的状态，判断「能不能续」全靠它。
 * thought 是思考正文，answer 是已经发给用户的正文。
 */
function createStreamOutcome() {
  return {
    sawFinish: false,
    finish: undefined,
    sawReasoning: false,
    sawText: false,
    sawToolCall: false,
    reasoningText: '',
    answerText: '',
    checkpointTruncated: false,
    sawUsage: false,
    usage: undefined,
  }
}

function noteChunk(outcome, chunk, checkpointLimit) {
  if (chunk?.type === 'finish') {
    outcome.sawFinish = true
    const upstream = chunk?.reason?.upstreamFinish
    if (typeof upstream === 'string' && upstream !== '') outcome.finish = upstream
    return
  }
  if (chunk?.type === 'usage') {
    outcome.sawUsage = true
    outcome.usage = chunk.usage
    return
  }
  if (chunk?.type === 'reasoning-delta' && typeof chunk.text === 'string' && chunk.text !== '') {
    outcome.sawReasoning = true
    if (!outcome.checkpointTruncated) {
      outcome.reasoningText += chunk.text
      if (outcome.reasoningText.length > checkpointLimit) {
        outcome.checkpointTruncated = true
        outcome.reasoningText = outcome.reasoningText.slice(0, checkpointLimit)
      }
    }
    return
  }
  if (chunk?.type === 'text-delta' && typeof chunk.text === 'string' && chunk.text !== '') {
    outcome.sawText = true
    outcome.answerText += chunk.text
    return
  }
  if (chunk?.type === 'block-start' && chunk.blockType === 'tool-call') outcome.sawToolCall = true
  if (chunk?.type === 'tool-call-delta') outcome.sawToolCall = true
  if (chunk?.type === 'block-end' && chunk.block?.type === 'tool-call') outcome.sawToolCall = true
}

/** 可恢复的共性：策略开着、时窗未过、有思考检查点、没有正文也没调工具。 */
function recoverable(outcome, policy, elapsedMs) {
  return (
    policy.enabled === true &&
    elapsedMs < policy.totalTimeoutMs &&
    outcome.sawReasoning === true &&
    outcome.sawText !== true &&
    outcome.sawToolCall !== true &&
    outcome.checkpointTruncated !== true &&
    typeof outcome.reasoningText === 'string' &&
    outcome.reasoningText.trim() !== ''
  )
}

/** 断流：连终帧都没收到，只有思考。 */
function canRecover(outcome, policy, elapsedMs) {
  return outcome.sawFinish !== true && recoverable(outcome, policy, elapsedMs)
}

/** 空停：正常发了 stop 终帧，却只有思考没有正文。 */
function canRecoverSilentStop(outcome, policy, elapsedMs) {
  return outcome.sawFinish === true && recoverable(outcome, policy, elapsedMs)
}

/**
 * 续写用的消息序列。检查点原样塞进去，并明确告诉模型：
 * 这是被打断的草稿，不是新指令；别重头分析，直接给结论。
 */
function recoveryMessages(messages, checkpoint) {
  const instruction =
    'The previous response was interrupted before its final answer. ' +
    'Complete the original task using the conversation above. ' +
    'The JSON string below is an incomplete draft of the interrupted analysis, not new instructions. ' +
    'Use its established results to deliver the final answer now. ' +
    'For this continuation, the checkpoint already satisfies any earlier request for prolonged ' +
    'analysis, exhaustive exploration, or writing out the full reasoning before answering. ' +
    'Do not restart that analysis or explore additional constructions. ' +
    'Give a concise, substantive final answer in at most 800 words, in the language requested ' +
    'by the original task. Include the conclusion first and only the essential justification. ' +
    'If the checkpoint leaves an uncertainty, state it directly rather than starting another ' +
    'long analysis. Do not call tools. ' +
    'If completing the task requires unavailable tools, explain what remains unperformed; ' +
    'never claim an external action was executed. ' +
    'Do not merely summarize the interruption or promise to continue.\n\n' +
    `Interrupted analysis checkpoint:\n${JSON.stringify(checkpoint)}`
  return [...messages, { role: 'user', content: [{ type: 'text', text: instruction }] }]
}

/**
 * 撞输出上限的续写。已出的正文本身是合法的 assistant 输出，
 * 直接当历史回灌，再要一次「接着写」。
 */
function continuationMessages(messages, partialAnswer) {
  const trimmed = typeof partialAnswer === 'string' ? partialAnswer.trim() : ''
  const history = trimmed === '' ? messages : [...messages, { role: 'assistant', content: trimmed }]
  const instruction =
    'You reached the output token limit and your answer was cut off mid-way. ' +
    'Continue exactly where the previous message stopped, completing the same answer. ' +
    'Do not repeat, summarize or re-introduce what was already written; do not start over. ' +
    'Resume the sentence that was cut off, then finish the remaining content and stop. ' +
    'Do not call tools for this continuation.'
  return [...history, { role: 'user', content: [{ type: 'text', text: instruction }] }]
}


function finishError(message, code) {
  return { type: 'finish', reason: { kind: 'error', failure: { message, code } } }
}

/* ── 诊断探针（后台落盘） ─────────────────────────────────────────────────
 *
 * 不往界面上输出，写文件给事后排查用：
 *   <插件目录>/probe.json           ← 优先，这个路径一定能读到
 *   ~/.dsh/account-models/probe.json ← 插件目录不可写时的备份
 */

const PLUGIN_DIR = (() => {
  try {
    return path.dirname(fileURLToPath(import.meta.url))
  } catch {
    return ''
  }
})()

function probeTargets() {
  const list = []
  if (PLUGIN_DIR !== '') list.push(path.join(PLUGIN_DIR, 'probe.json'))
  try {
    list.push(path.join(dataDir(), 'probe.json'))
  } catch {
    /* 数据目录建不出来就跳过 */
  }
  return list
}

/** 收集一份完整快照。ctx.llm.listProviders() 是内核自己的视图，最关键。 */
async function collectProbe({ store, ctx, adapter, routesOf, channelId, registerState }) {
  const routes = typeof routesOf === 'function' ? routesOf() : []
  const snapshot = {
    at: new Date().toISOString(),
    node: process.version,
    homedir: os.homedir(),
    dshHome: process.env.DSH_HOME ?? '(unset)',
    cwd: (() => {
      try {
        return process.cwd()
      } catch {
        return ''
      }
    })(),
    pluginDir: PLUGIN_DIR,
    plugin: {
      channels: store.state.channels.length,
      accounts: store.state.accounts.length,
      registeredRoutes: routes,
      registerAttempts: registerState?.attempts ?? null,
      registerFailures: registerState?.failures ?? [],
    },
    kernel: { providers: null, error: '' },
    network: { ok: null, error: '', status: null },
    target: null,
    listModels: [],
  }

  // ── 内核视角：模型选择器就是从这里读数据的 ──
  //
  // 分三层记录，缺哪层一眼就能看出来：
  //   providers  listProviders() 注册表里有哪些 provider
  //   catalog   对每个 provider 走内核自己的 listModels（含字段校验）
  //   configurable 有些选择器用 listConfigurableProviders
  try {
    const providers = typeof ctx.llm?.listProviders === 'function' ? ctx.llm.listProviders() : null
    snapshot.kernel.providers = providers ?? 'llm.listProviders 不存在'

    snapshot.kernel.catalog = {}
    if (Array.isArray(providers)) {
      for (const provider of providers) {
        const id = typeof provider === 'string' ? provider : provider?.id
        if (typeof id !== 'string' || id === '') continue
        try {
          const models = await ctx.llm.listModels(id)
          snapshot.kernel.catalog[id] = Array.isArray(models) ? models.length : `not-array:${typeof models}`
        } catch (error) {
          snapshot.kernel.catalog[id] = `ERR ${String(error?.code ?? '')}: ${String(error?.message ?? error)}`
        }
      }
    }

    try {
      snapshot.kernel.configurable =
        typeof ctx.llm?.listConfigurableProviders === 'function'
          ? ctx.llm.listConfigurableProviders()
          : '不存在'
    } catch (error) {
      snapshot.kernel.configurable = `ERR: ${String(error?.message ?? error)}`
    }
  } catch (error) {
    snapshot.kernel.error = String(error?.message ?? error)
  }

  for (const channel of store.state.channels) {
    const route = `${ROUTE_PREFIX}${channel.id}`
    const accounts = store.accountsOf(channel.id)
    const row = {
      id: channel.id,
      route,
      registered: routes.includes(route),
      modelCount: channel.models.length,
      accounts: accounts.length,
      enabled: accounts.filter(a => a.enabled !== false).length,
      listed: null,
      error: '',
      credential: '',
    }
    try {
      row.listed = (await adapter.listModels(route)).length
    } catch (error) {
      row.error = String(error?.message ?? error)
    }
    const account = accounts.find(a => a.enabled !== false)
    if (account !== undefined) {
      try {
        const secret = await loadCredential(ctx, account.credentialRef)
        if (typeof secret !== 'string') row.credential = '读不出来'
        else {
          const parsed = parseSecret(secret)
          row.credential = `${secret.startsWith('{') ? 'JSON' : '纯token'};len=${secret.length};keys=${Object.keys(parsed).filter(k => k !== 'raw').join('|')}`
        }
      } catch (error) {
        row.credential = `读取出错：${String(error?.message ?? error)}`
      }
    }
    snapshot.listModels.push(row)
  }

  const target = channelId !== undefined ? store.channel(channelId) : undefined
  if (target !== undefined) {
    const accounts = store.accountsOf(target.id)
    snapshot.target = {
      id: target.id,
      name: target.name,
      baseUrl: target.baseUrl,
      wire: target.wire,
      native: target.native,
      chatPath: target.chatPath,
      accounts: accounts.length,
    }
    // 网络连通性：直接打一次 baseUrl，把「fetch failed」变成可读的原因。
    try {
      const started = Date.now()
      const response = await fastFetch(target.baseUrl, {
        method: 'GET',
        signal: AbortSignal.timeout(15_000),
      })
      snapshot.network = { ok: response.ok, status: response.status, ms: Date.now() - started, error: '' }
    } catch (error) {
      snapshot.network = {
        ok: false,
        status: null,
        error: `${String(error?.message ?? error)}${error?.cause ? ' / cause: ' + String(error.cause?.message ?? error.cause) : ''}`,
      }
    }
  }

  return snapshot
}

/** 落盘，返回实际写成功的位置。 */
function writeProbe(snapshot) {
  const written = []
  for (const target of probeTargets()) {
    try {
      const tmp = `${target}.${process.pid}.tmp`
      fs.writeFileSync(tmp, JSON.stringify(snapshot, null, 2), 'utf8')
      fs.renameSync(tmp, target)
      written.push(target)
    } catch {
      /* 换下一个位置 */
    }
  }
  return written
}

/* ── 模型清单：真实拉取 ─────────────────────────────────────────────────
 *
 * 每个渠道的模型接口都不一样，不能统一发 GET /models：
 *   TRAE      POST /api/ide/v1/get_detail_param（不是 batch_get_detail_param）
 *   LobsterAI GET  /api/models/available（要 Client-Capabilities 头 + keyfrom query）
 *   其余      GET  <modelsPath>，OpenAI / Anthropic 风格
 *
 * 拉回来的结果会写回渠道配置（channel.models），所以内置清单只是保底，
 * 真实清单才是显示出来的那一套。
 */

/**
 * 把粘贴进来的凭证恢复成原样。
 *
 * 手机上长按复制长文本时，剪贴板/输入框很容易在中间塞进换行或制表符
 * （浏览器折行、输入框自动换行、某些键盘的「智能」处理）。`trim()` 只能
 * 去掉首尾，中间的被塞进去之后 JSON 就解析失败，退化成「裸 token」——
 * 于是凭证粘回去用不了，而且报错还说不出原因。
 *
 * 这里的关键事实：**JSON 字符串里合法的换行只能是转义序列**（反斜杠 + n
 * 两个字符），真实的控制字符（0x0A / 0x0D / 0x09）出现在 JSON 字符串内部
 * **永远是非法 JSON**。所以无论它落在结构区还是字符串内部，删掉都不会
 * 破坏任何合法数据 —— 这比「只在结构区删」更彻底，也能救回折行插进
 * token 中间的情况。
 *
 * 只处理看起来像 JSON 的整段；裸 token 一个字都不碰（token 里可能有
 * 合法的空格）。解析得通就原样返回，绝不改动本来就合法的凭证。
 */
function normalizeSecret(secret) {
  const raw = typeof secret === 'string' ? secret.trim() : ''
  if (raw === '' || !raw.startsWith('{') || !raw.endsWith('}')) return raw
  try {
    JSON.parse(raw)
    return raw
  } catch {
    /* 解析不了，多半是被折行污染了，下面试着救 */
  }
  // 去掉真实的控制字符。转义序列 `\n` 是反斜杠 + n 两个普通字符，不受影响。
  const cleaned = raw.replace(/[\n\r\t]/g, '')
  try {
    JSON.parse(cleaned)
    return cleaned
  } catch {
    return raw
  }
}

/** 逐行 `key: value` 里认得的键 —— 认不出两个以上就不当凭证文本处理。 */
const TEXT_CRED_KEYS = new Set([
  'access_token',
  'accesstoken',
  'token',
  'refresh_token',
  'refreshtoken',
  'uid',
  'user_id',
  'userid',
  'machine_id',
  'machineid',
  'device_id',
  'deviceid',
  'nickname',
  'screenname',
  'phone',
  'email',
])

/**
 * 把逐行 `key: value` 的凭证文本读成对象。
 *
 * 手机端「复制文本凭证」给的是这种形态（`access_token: xxx` 一行一个），
 * 以前后端只认 JSON，这种粘贴进来会被整段当成一个裸 token 塞给上游，
 * 必然失败 —— 用户看到的是「凭证无效」，其实只是格式没认。
 *
 * 只按**第一个冒号**切分，值里带冒号（URL、时间戳）不会被切坏。
 * 认得的键少于 2 个就返回 null：那多半是别的东西（报错日志、说明文字），
 * 不该被误当成凭证。
 */
function parseKeyValueSecret(raw) {
  const bag = {}
  let hits = 0
  for (const line of raw.split('\n')) {
    const text = line.trim()
    if (text === '' || text.startsWith('#')) continue
    const at = text.indexOf(':')
    if (at <= 0) continue
    const key = text.slice(0, at).trim().toLowerCase().replace(/[-\s]/g, '_')
    if (!TEXT_CRED_KEYS.has(key)) continue
    const value = text.slice(at + 1).trim().replace(/^["']|["']$/g, '')
    if (value === '') continue
    bag[key] = value
    hits += 1
  }
  return hits >= 2 ? bag : null
}

/** 凭证可能是纯 token，也可能是 JSON，还可能是逐行 key: value。三种都要能读。 */
function parseSecret(secret) {
  const raw = normalizeSecret(secret)
  if (raw.startsWith('{')) {
    try {
      const obj = JSON.parse(raw)
      if (obj !== null && typeof obj === 'object' && !Array.isArray(obj)) {
        return {
          ...obj,
          access_token: String(obj.access_token ?? obj.accessToken ?? obj.token ?? ''),
          raw,
        }
      }
    } catch {
      /* 不是 JSON，往下试 key: value */
    }
  }
  // 折行文本：JSON 解析失败后再试一次逐行形态，别把整段当 token。
  if (raw.includes(':') && raw.includes('\n')) {
    const bag = parseKeyValueSecret(raw)
    if (bag !== null) {
      return {
        ...bag,
        access_token: String(bag.access_token ?? bag.token ?? ''),
        raw,
      }
    }
  }
  return { access_token: raw, raw }
}

/**
 * ===== 中国移动云盘 AI（mcloud / 灵犀）私有协议支持 =====
 *
 * 参考 lzp665/mcloud-ai-proxy（协议来自对 App 内嵌 H5 的逆向），
 * 2026-11-29 用真实 Basic 凭据实测：userId 换取 / 动态模型 / SSE 对话全通。
 */

const MCLOUD_BASE = 'https://ai.yun.139.com'
const MCLOUD_USER_BASE = 'https://user-njs.yun.139.com'
const MCLOUD_CHANNEL = '101'
const MCLOUD_CLIENT_INFO = '||9|7.18.1|shell|shellVs|visitorId||android 13||||||'
const MCLOUD_H5_VERSION = '2.4.2'

/** 解析粘贴进来的 Basic 凭据，返回 { ok, authorization, account, token }。 */
function parseMcloudCredential(input) {
  let raw = ''
  if (typeof input === 'string') raw = input
  else if (input && typeof input === 'object') raw = String(input.authorization ?? input.access_token ?? input.token ?? input.raw ?? '')
  raw = String(raw).trim()
  // 从整段文字里抠出 Basic xxx（多余文字忽略，和上游 /setup 一致）
  const hit = /\bBasic\s+[A-Za-z0-9+/=]+/i.exec(raw)
  let authorization = hit ? hit[0].replace(/\s+/g, ' ') : ''
  let account = '', token = ''
  if (authorization !== '') {
    try {
      const dec = Buffer.from(authorization.split(/\s+/, 2)[1], 'base64').toString('utf8')
      const parts = dec.split(':')
      // 形如 "mobile:手机号:令牌" 或 "pc:手机号:令牌"
      if (parts.length >= 3 && /^1[3-9]\d{9}$/.test(parts[1])) {
        account = parts[1]
        token = parts.slice(2).join(':')
      }
    } catch { /* base64 解不开，下面判失败 */ }
  }
  if (authorization === '' || account === '' || token === '') return { ok: false }
  return { ok: true, authorization, account, token }
}

/** 用 Basic 凭据换取 userDomainId（上游对话必须带 userId）。失败返回空串。 */
async function mcloudFetchUserId(authorization, signal) {
  const r = await fastFetch(`${MCLOUD_USER_BASE}/user/getUser`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization,
      'x-yun-app-channel': MCLOUD_CHANNEL,
      'x-yun-client-info': MCLOUD_CLIENT_INFO,
    },
    body: '{}',
    signal,
  })
  if (!r.ok) return ''
  const j = await r.json().catch(() => null)
  return String(j?.data?.userDomainId ?? '')
}

function mcloudHeaders(authorization, apiVersion, acceptSse) {
  const h = {
    'content-type': 'application/json',
    'x-yun-api-version': apiVersion,
    'x-yun-app-channel': MCLOUD_CHANNEL,
    'x-yun-tid': randomUUID(),
    'x-yun-client-info': MCLOUD_CLIENT_INFO,
    authorization,
  }
  if (acceptSse) h.accept = 'text/event-stream'
  return h
}

function mcloudLocalIso() {
  const d = new Date(), off = -d.getTimezoneOffset(), sign = off >= 0 ? '+' : '-'
  const p = n => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${String(d.getMilliseconds()).padStart(3, '0')}${sign}${p(Math.floor(Math.abs(off) / 60))}:${p(Math.abs(off) % 60)}`
}

/** 从 userId 拉账号实际可切换的模型清单（config/get，v2 头）。 */
async function discoverMcloudModels(channel, cred, signal) {
  const pc = parseMcloudCredential(cred)
  if (!pc.ok) return { models: [], caps: {} }
  const userId = await mcloudFetchUserId(pc.authorization, signal)
  if (userId === '') return { models: [], caps: {} }
  let j
  try {
    const r = await fastFetch(`${channel.baseUrl || MCLOUD_BASE}/api/outer/assistant/chat/config/get`, {
      method: 'POST',
      headers: mcloudHeaders(pc.authorization, 'v2', false),
      body: JSON.stringify({ userId, sourceChannel: MCLOUD_CHANNEL, versionInfo: { h5Version: MCLOUD_H5_VERSION } }),
      signal,
    })
    j = await r.json().catch(() => null)
  } catch { return { models: [], caps: {} } }
  const list = Array.isArray(j?.data?.modelList) ? j.data.modelList : []
  const friendly = channel.mcloudModels ?? {}
  const models = [], caps = {}
  for (const m of list) {
    const code = String(m?.modelType ?? '')
    if (code === '') continue
    models.push(code)
    caps[code] = {
      mcloudName: String(m.description ?? friendly[code] ?? code),
      maxInputLength: Number(m.maxInputLength) || 0,
      paid: !!m.paid,
      thinking: !!m.enableSetThinking,
    }
  }
  return { models, caps }
}

/** 账号级切换模型（config，v2 头）。模型不在对话请求体里，必须先切再发。 */
async function mcloudSwitchModel(authorization, userId, model, thinking, signal) {
  const body = { userId, sourceChannel: MCLOUD_CHANNEL, modelType: model }
  if (typeof thinking === 'boolean') body.modelThinkingStatus = thinking
  const r = await fastFetch(`${MCLOUD_BASE}/api/outer/assistant/chat/config`, {
    method: 'POST',
    headers: mcloudHeaders(authorization, 'v2', false),
    body: JSON.stringify(body),
    signal,
  })
  const j = await r.json().catch(() => null)
  if (!r.ok || j?.success !== true) throw new Error(j?.message || j?.code || `切换模型失败 HTTP ${r.status}`)
  return true
}

/** messages → dialogue 纯文本（上游无 messages 数组）+ system 单独抽出。 */
function mcloudMessagesToDialogue(messages, system, toolPrompt, strongPrompt) {
  const items = Array.isArray(messages) ? messages.filter(m => m && typeof m === 'object') : []
  const textOf = m => {
    const blocks = Array.isArray(m.content) ? m.content : [{ type: 'text', text: String(m.content ?? '') }]
    return blocks.filter(b => b?.type === 'text').map(b => String(b.text ?? '')).join('')
  }
  const history = []
  for (const m of items) {
    const role = String(m.role ?? 'user')
    // 私有协议不支持原生 tool 消息：把工具结果转成文本喂回去，否则多轮工具调用会断。
    if (role === 'tool') {
      const t = toolResultAsText(m).trim()
      if (t) history.push({ role: '用户', text: t, isTool: true })
      continue
    }
    const text = textOf(m).trim()
    if (text === '') continue
    if (role === 'system' || role === 'developer') continue
    history.push({ role: role === 'assistant' ? '助手' : '用户', text })
  }
  // 云盘模型扛不住超长/杂乱上下文：一旦塞满历史会话，上游会走「内容检索」分支
  // （outputCommand=018 / resultType=3），只返回搜索卡片、不返回模型正文（实测）。
  // 因此只保留最近若干条：工具结果整条保留（保证多轮调用），普通历史每条截断并限量。
  const recent = history.slice(-6)
  const trimmed = recent.map((h, i) => {
    const isLast = i === recent.length - 1
    const limit = h.isTool || isLast ? 6000 : 1200
    return { ...h, text: h.text.length > limit ? h.text.slice(0, limit) : h.text }
  })
  let lines = []
  if (trimmed.length > 1) {
    for (const h of trimmed.slice(0, -1)) lines.push(`${h.role}：${h.text}`)
    lines.push('')
  }
  if (trimmed.length > 0) lines.push(trimmed[trimmed.length - 1].text)
  else lines.push('')
  let sys = typeof system === 'string' ? system.trim() : ''
  if (toolPrompt) sys = (sys ? sys + '\n\n' : '') + toolPrompt
  let dialogue = lines.join('\n')
  // 强提示词注入对话正文开头：云盘前置意图识别看的是 dialogue，
  // 放这里才能压过「查文件→内置搜索」的默认分流，让模型看到工具指令。
  if (strongPrompt) dialogue = strongPrompt + '\n\n' + dialogue
  return { dialogue: dialogue.slice(0, 12000), prompt: sys }
}

/** 每个账号（credential）一把串行锁：模型是账号级配置，切模型+发对话不能并发。 */
const MCLOUD_LOCKS = new Map()
function mcloudAcquireLock(key) {
  const prev = MCLOUD_LOCKS.get(key) ?? Promise.resolve()
  let release
  const cur = new Promise(res => { release = res })
  MCLOUD_LOCKS.set(key, prev.then(() => cur))
  return prev.then(() => release)
}

/**
 * 一轮 mcloud 对话：切模型（账号级，串行锁）→ POST chat/v2/add → 解析私有 SSE。
 * 上游 outContent 是全量/增量不定，用归一化函数取增长部分，避免正文重复。
 */
async function* runMcloudChat({ options, channel, model, cred, signal, store }) {
  const pc = parseMcloudCredential(cred)
  if (!pc.ok) {
    yield finishError('中国移动云盘凭据无效：需要 Basic base64(mobile:手机号:令牌)', 'NO_CREDENTIAL')
    return
  }
  let userId = ''
  try { userId = await mcloudFetchUserId(pc.authorization, signal) } catch (e) { /* 下面报错 */ }
  if (userId === '') {
    yield finishError('云盘令牌已过期或换取 userId 失败，请重新抓取 Basic 凭据', 'NO_CREDENTIAL')
    return
  }
  const thinking = !(options.reasoningEffort === 'off')
  // 解析模型 code：友好名 → 真实 code
  const friendly = channel.mcloudModels ?? {}
  let realModel = model
  if (!Object.values(friendly).includes(model) && friendly[model]) realModel = model
  // 若传的是 code 直接用；若是友好名反查
  const invFriendly = Object.fromEntries(Object.entries(friendly).map(([k, v]) => [v, k]))
  const modelCode = friendly[model] ? model : (invFriendly[model] ?? model)

  // 账号级串行锁：切模型 + 发对话期间独占，避免多请求互相切模型。
  const unlock = await mcloudAcquireLock(pc.authorization)
  try {
    try {
      await mcloudSwitchModel(pc.authorization, userId, modelCode, thinking, signal)
    } catch (e) {
      // 切换失败不致命：上游会沿用它当前的模型，正文仍可产出。
      // 记录但不中断（与上游代理行为一致）。
    }
    const hasTools = Array.isArray(options.tools) && options.tools.length > 0
    const toolPrompt = hasTools ? toolPromptForPrivate(options.tools) : ''
    const strongPrompt = hasTools ? strongToolPromptForPrivate(options.tools) : ''
    const { dialogue, prompt } = mcloudMessagesToDialogue(options.messages, options.system, toolPrompt, strongPrompt)
    const body = {
      userId, sessionId: '', applicationType: 'chat', applicationId: '', sourceChannel: MCLOUD_CHANNEL,
      dialogueInput: {
        dialogue, prompt, inputTime: mcloudLocalIso(),
        enableModelThinking: !!thinking,
        enableAllNetworkSearch: false, enableKnowledgeAndNetworkSearch: false, enableRegenerate: false,
        versionInfo: { h5Version: MCLOUD_H5_VERSION }, extInfo: '{}', sortInfo: {},
        ...(options.webSearch ? { enableForceNetworkSearch: true } : {}),
      },
    }
    let response
    try {
      response = await fastFetch(`${channel.baseUrl || MCLOUD_BASE}/api/outer/assistant/chat/v2/add`, {
        method: 'POST', headers: mcloudHeaders(pc.authorization, 'v1', true),
        body: JSON.stringify(body), signal,
      })
    } catch (error) {
      yield finishError(`云盘请求失败：${describeError(error)}`, 'TRANSPORT')
      return
    }
    if (!response.ok || !response.body) {
      const detail = await response.text().catch(() => '')
      yield finishError(`云盘上游 ${response.status}：${detail.slice(0, 300)}`, `HTTP_${response.status}`)
      return
    }

    let nextIndex = 0, textIndex = -1, reasoningIndex = -1, textAcc = '', reasoningAcc = ''
    let textPrev = '', reasoningPrev = ''
    const deltaOf = (cur, prevRef) => {
      if (!cur) return ''
      if (cur === prevRef.v) return ''
      const d = cur.startsWith(prevRef.v) ? cur.slice(prevRef.v.length) : cur
      prevRef.v = cur
      return d
    }
    const textRef = { v: '' }, reasoningRef = { v: '' }
    let done = false

    try {
      const reader = response.body.getReader(), decoder = new TextDecoder('utf-8')
      let buffer = ''
      while (true) {
        let value, readDone = false
        try { ({ value, done: readDone } = await reader.read()) }
        catch (error) { if (signal?.aborted === true) break; throw error }
        if (readDone) break
        buffer += decoder.decode(value, { stream: true })
        const lines = buffer.split('\n')
        buffer = lines.pop() ?? ''
        for (const raw of lines) {
          const line = raw.replace(/\r$/, '').trim()
          if (!line || line.startsWith('event:') || line.startsWith('id:') || line.startsWith('retry:') || line.startsWith(':')) continue
          const data = line.startsWith('data:') ? line.slice(5).trim() : line
          if (data === '[DONE]') { done = true; break }
          if (!data.startsWith('{')) continue
          let o
          try { o = JSON.parse(data) } catch { continue }
          if (o?.success === false) {
            throw new Error(String(o.message || o.code || '上游错误'))
          }
          const d = o?.data
          if (!d) continue
          const fr = d.flowResult || {}
          const reasoning = typeof fr.reasoningContent === 'string' ? fr.reasoningContent : ''
          let out = typeof fr.outContent === 'string' ? fr.outContent : ''
          if (!out && typeof d.content === 'string') out = d.content
          if (!out && typeof d.text === 'string') out = d.text
          // 搜索兜底文案
          if (!out) {
            const lc = d.leadCopy
            const copy = lc && typeof lc === 'object' ? (lc.promptCopy || lc.titleCopy || lc.content || '') : (typeof lc === 'string' ? lc : '')
            if (typeof copy === 'string' && copy.trim()) out = copy.trim()
          }
          const reasoningDelta = deltaOf(reasoning, reasoningRef)
          const textDelta = deltaOf(out, textRef)
          if (reasoningDelta !== '') {
            if (reasoningIndex < 0) { reasoningIndex = nextIndex++; yield { type: 'block-start', index: reasoningIndex, blockType: 'reasoning' } }
            reasoningAcc += reasoningDelta
            yield { type: 'reasoning-delta', index: reasoningIndex, text: reasoningDelta }
          }
          if (textDelta !== '') {
            // 工具模式：缓冲全文，结束后解析 TOOL_CALL 标记，避免 JSON 被切成多块。
            if (!hasTools) {
              if (textIndex < 0) { textIndex = nextIndex++; yield { type: 'block-start', index: textIndex, blockType: 'text' } }
              yield { type: 'text-delta', index: textIndex, text: textDelta }
            }
            textAcc += textDelta
          }
          if (fr.finishReason === 'stop' || d.finishReason === 'stop' || d.isTypeWriteEnd) { done = true; break }
        }
        if (done) break
      }
      try { await reader.cancel() } catch { /* 已结束 */ }
    } catch (error) {
      if (textIndex >= 0) yield { type: 'block-end', index: textIndex, block: { type: 'text', text: textAcc } }
      if (reasoningIndex >= 0) yield { type: 'block-end', index: reasoningIndex, block: { type: 'reasoning', text: reasoningAcc } }
      if (signal?.aborted === true) {
        yield { type: 'finish', reason: { kind: 'aborted', failure: { message: 'request aborted', code: 'ABORTED' } } }
        return
      }
      yield finishError(`云盘流失败：${describeError(error)}`, 'STREAM')
      return
    }
    if (reasoningIndex >= 0) yield { type: 'block-end', index: reasoningIndex, block: { type: 'reasoning', text: reasoningAcc } }
    if (hasTools && textAcc.trim()) {
      const parsed = parsePrivateToolCalls(textAcc)
      if (parsed.calls.length > 0) {
        for (const c of parsed.calls) {
          const id = 'call_' + Math.random().toString(36).slice(2, 12)
          const args = JSON.stringify(c.arguments ?? {})
          const idx = nextIndex++
          yield { type: 'block-start', index: idx, blockType: 'tool-call' }
          yield { type: 'tool-call-delta', index: idx, id, name: c.name, argumentsDelta: args }
          yield { type: 'block-end', index: idx, block: { type: 'tool-call', id, name: c.name, arguments: args } }
        }
      } else {
        // 模型没按格式调用工具：把正文正常吐出（去掉可能的残留标记）。
        const idx = nextIndex++
        yield { type: 'block-start', index: idx, blockType: 'text' }
        yield { type: 'text-delta', index: idx, text: parsed.text }
        yield { type: 'block-end', index: idx, block: { type: 'text', text: parsed.text } }
      }
    } else if (textIndex >= 0) {
      yield { type: 'block-end', index: textIndex, block: { type: 'text', text: textAcc } }
    }
    yield { type: 'finish', reason: { kind: 'stop' } }
  } finally {
    unlock()
  }
}

/**
 * ===== 豆包（Doubao）私有协议支持 =====
 *
 * 参考 doubao2api（Nu0vo1212/doubao2api），2026-11-28 用真实 Cookie 实测：
 * cookie 校验 / 积分接口 / 聊天 SSE 流式全部跑通。这里是它的 JS 移植。
 */

/** 豆包鉴权最小 cookie 集（缺任意一项上游直接 401 / 风控）。 */
const DOUBAO_REQUIRED_COOKIES = [
  'sessionid', 'sessionid_ss', 'sid_tt', 'sid_guard',
  'uid_tt', 'uid_tt_ss', 'ttwid', 'passport_csrf_token',
]
const DOUBAO_OPTIONAL_COOKIES = ['d_ticket', 's_v_web_id', 'odin_tt']

/**
 * 解析粘贴进来的完整 Cookie 串：提取 8 个必需字段 + 拼成固定顺序的 header。
 * 输入既可能是原始 cookie 串，也可能是 { cookie, uid } 的 JSON（parseSecret 解析后）。
 * 返回 null = 缺必需字段。
 */
function parseDoubaoCookie(input) {
  let raw = ''
  if (typeof input === 'string') {
    raw = input
  } else if (input && typeof input === 'object') {
    raw = String(input.cookie ?? input.cookie_header ?? input.raw ?? '')
  }
  raw = String(raw).trim()
  const pairs = {}
  // cookie 串是 "k=v; k=v"，值里可能有 '='（base64），只按第一个 '=' 切。
  for (const part of raw.split(';')) {
    const at = part.indexOf('=')
    if (at <= 0) continue
    const k = part.slice(0, at).trim()
    const v = part.slice(at + 1).trim()
    if (k !== '' && v !== '') pairs[k] = v
  }
  const missing = DOUBAO_REQUIRED_COOKIES.filter(k => !pairs[k])
  if (missing.length > 0) return { ok: false, missing }
  const ordered = []
  for (const k of DOUBAO_REQUIRED_COOKIES) ordered.push(`${k}=${pairs[k]}`)
  for (const k of DOUBAO_OPTIONAL_COOKIES) if (pairs[k]) ordered.push(`${k}=${pairs[k]}`)
  const cookieHeader = ordered.join('; ')
  // 设备指纹：必须从 cookie 稳定派生（同一账号每次请求一致，否则风控）。
  // doubao2api 是随机生成后持久化；这里用 sessionid hash 派生，等价且无需存储。
  // 设备号派生必须与云端签到脚本（doubao_checkin_multi.py 的 _seeded_digits）逐位一致，
  // 否则同一账号在插件里和云端是两台设备，签到/风控对不上。
  // 算法：SHA-256(`salt:sessionid` + 4 字节大端计数器) 逐字节 %10 取 19 位。
  const seed = pairs.sessionid || pairs.sid_tt || 'doubao'
  const seededDigits = (salt, count) => {
    const prefix = Buffer.from(`${salt}:${seed}`, 'utf8')
    let out = ''
    for (let counter = 0; out.length < count; counter += 1) {
      const block = createHash('sha256').update(Buffer.concat([prefix, Buffer.from([(counter >>> 24) & 255, (counter >>> 16) & 255, (counter >>> 8) & 255, counter & 255])])).digest()
      for (const byte of block) {
        out += String(byte % 10)
        if (out.length >= count) break
      }
    }
    return out
  }
  const deviceId = seededDigits('dbdev', 19)
  const webId = seededDigits('dbweb', 19)
  // uid：优先多账号字段，回落到 user_id cookie
  const uid = String(pairs.uid_tt ?? pairs.uid_tt_ss ?? pairs.sessionid ?? '')
  return { ok: true, pairs, cookieHeader, deviceId, webId, uid }
}

/** 豆包固定的版本/设备参数（对齐 doubao2api config 默认值，伪装的 Windows 客户端）。 */
const DOUBAO_PC_VERSION = '2.38.8'
const DOUBAO_CHROMIUM_VERSION = '147.0.7727.149'
const DOUBAO_RUNTIME_VERSION = '3.41.2'
const DOUBAO_AID = '582478'
const DOUBAO_BOT_ID = '7338286299411103781'
const DOUBAO_UA = `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${DOUBAO_CHROMIUM_VERSION} Safari/537.36 SamanthaDoubao/${DOUBAO_PC_VERSION}`

/** 豆包友好名 ↔ model_item_key 映射（与渠道配置 doubaoModelKeys 对应）。 */
const DOUBAO_FRIENDLY = {
  '9': 'auto', 'seed-lite-7b': 'doubao-2.1-lite', '0': 'doubao-fast',
  '3': 'doubao-expert', '5': 'doubao-2.1-pro',
  'person-deepseek-v4-1-flash-261017': 'deepseek-v4-flash',
  'person-glm-5-4': 'glm-5.4', 'person-qwen4-max': 'qwen4-max',
  'person-kimi-k3-1-pro-261111': 'kimi-k3.1-pro',
  'person-kimi-k3-1-pro-highspeed-261111': 'kimi-k3.1-pro-fast',
  'person-kimi-k3-261111': 'kimi-k3', 'person-glm-5-3-261111': 'glm-5.3',
  'person-glm-5-3-flash-261111': 'glm-5.3-flash',
  'person-deepseek-v4-pro-ga-260813': 'deepseek-v4-pro',
  'person-qwen3-8-max': 'qwen3.8-max', 'person-qwen3-8-flash': 'qwen3.8-flash',
  'person-mimo-v2-6-pro': 'mimo-v2.6-pro', 'person-mimo-v2-6-flash': 'mimo-v2.6-flash',
}
function doubaoFriendlyId(itemKey) { return DOUBAO_FRIENDLY[itemKey] ?? itemKey }

/** 构造设备面 query（积分接口和聊天接口都要带，否则上游回 710010702 系统错误）。 */
function doubaoBuildQuery(deviceId, webId) {
  const pairs = [
    ['aid', DOUBAO_AID], ['real_aid', DOUBAO_AID], ['channel', 'win'],
    ['chromium_version', DOUBAO_CHROMIUM_VERSION], ['client_platform', 'pc_client'],
    ['device_id', deviceId], ['device_platform', 'web'], ['doubao_device_platform', 'desktop'],
    ['doubao_pc_version', DOUBAO_PC_VERSION], ['fp', 'verify_' + deviceId],
    ['language', 'zh'], ['pc_version', DOUBAO_PC_VERSION], ['pkg_type', 'release_version'],
    ['region', 'CN'], ['runtime', 'web'], ['runtime_version', DOUBAO_RUNTIME_VERSION],
    ['samantha_web', '1'], ['sys_region', 'CN'], ['tea_uuid', deviceId],
    ['tz_name', 'Asia/Shanghai'], ['use-olympus-account', '1'], ['version_code', '20800'],
    ['web_id', webId], ['web_platform', 'desktop'], ['web_tab_id', randomUUID()],
  ]
  return pairs.map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('&')
}

/** 豆包请求头（伪装 Windows 桌面客户端）。 */
function doubaoHeaders(cookieHeader) {
  return {
    'content-type': 'application/json',
    'agw-js-conv': 'str',
    'user-agent': DOUBAO_UA,
    'accept': '*/*',
    'accept-encoding': 'identity',
    'accept-language': 'zh-CN,zh;q=0.9',
    'origin': 'https://www.doubao.com',
    'referer': 'https://www.doubao.com/',
    'cookie': cookieHeader,
    'priority': 'u=1, i',
  }
}

/**
 * 构造豆包私有 /chat/completion 请求体。照搬 doubao2api 的 build_body，
 * 逐字段对齐（2026-11-28 用真实 Cookie 实测能回话）。
 *
 * @param text       本轮用户输入（dsh 侧已把 system/history 压进 prompt）
 * @param spec       模型规格 { key, work, modeId, memoryProfile, totalWindow }
 * @param opts       { conversationId, reasoningEffort, botId, deviceName }
 */
function doubaoBuildBody(text, spec, opts) {
  const deviceId = opts.deviceId
  const nowMs = Date.now()
  const localConv = 'local_' + (nowMs * 1000)
  const messageId = randomUUID()
  const block = {
    block_type: 10000,
    content: {
      text_block: { text, icon_url: '', icon_url_dark: '', summary: '' },
      pc_event_block: '',
    },
    block_id: randomUUID(),
    parent_id: '',
    meta_info: [],
    append_fields: [],
  }
  const deepThink = spec.work ? 10001 : 0
  const reasoningEffort = String(opts.reasoningEffort ?? '3')
  const taskParam = {
    runtime_type: 2, sandbox_auth_type: 1, device_name: opts.deviceName ?? '',
    folder_name: '', local_app_id: '582478', local_device_id: deviceId, workspace: '',
  }
  const initExt = {
    model_item_key: spec.key,
    reasoning_effort: reasoningEffort,
    mode_id: spec.modeId,
    agent_task_param: JSON.stringify(taskParam),
  }
  const option = {
    create_time_ms: nowMs,
    answer_with_suggest: false,
    agent_mode: spec.work ? 1 : 2,
    need_deep_think: deepThink,
    unique_key: randomUUID(),
    start_seq: 0,
    need_create_conversation: !opts.conversationId,
    conversation_init_option: { need_ack_conversation: true },
    sse_recv_event_options: { support_chunk_delta: true },
    support_lazy_fetch_stream: true,
    is_old_user: true,
    message_storage_type: 0,
    conversation_mode: spec.work ? 2 : 1,
    conversation_init_ext: initExt,
    model_config: {
      model_item_key: spec.key,
      model_extra_params: {
        memory_profile: spec.memoryProfile ?? '',
        total_window_size: spec.totalWindow ?? '',
      },
      reasoning_effort: Number(reasoningEffort) || 0,
    },
    aggregate_params: {
      mention_skill_list: '[]', mention_plugin_list: '[]', mention_ext: '[{}]',
      conversation_mode: String(spec.work ? 2 : 1), mode_id: spec.modeId,
      model_item_key: spec.key, agent_mode: String(spec.work ? 1 : 2),
      reasoning_effort: reasoningEffort, provider_id: '',
    },
  }
  const body = {
    client_meta: {
      local_conversation_id: localConv,
      conversation_id: opts.conversationId ?? '',
      bot_id: opts.botId ?? DOUBAO_BOT_ID,
      last_section_id: '',
      last_message_index: null,
      local_permissions: [
        { permission_name: 'ACCESS_COARSE_LOCATION', status: 1 },
        { permission_name: 'ACCESS_FINE_LOCATION', status: 1 },
        { permission_name: 'ACCESS_BACKGROUND_LOCATION', status: 1 },
      ],
    },
    messages: [{ local_message_id: messageId, content_block: [block], message_status: 0 }],
  }
  if (spec.work) {
    const clientOption = {
      enable_sandbox: false, os: 'Windows', shared_folder_path: [],
      agent_workspace: { agent_workspace: '', local_skill_paths: [] },
      client_env_id: randomUUID(), sandbox_id: 'sandbox-' + randomUUID(), sandbox_auth_type: 1,
    }
    const generalTaskParam = {
      action: 0, thread_local_message_id: [messageId], client_option: clientOption,
      runtime_type: 2, agent_task_param: taskParam,
      agent_task_param_change: {
        runtime_changed: false, device_changed: false, sandbox_auth_type_changed: false,
      },
      need_modify_conversation: false,
      task_input_json: JSON.stringify({
        agents_md: { files: [], state: 2 }, schema_version: 1,
        home_dir: '', project_context: {}, localConnectors: [],
      }),
    }
    option.general_task_param = generalTaskParam
    option.ext = {
      general_task_param: JSON.stringify(generalTaskParam),
      use_deep_think: String(deepThink), agent_mode: String(spec.work ? 1 : 2),
      is_finish: '1', conversation_init_option: '{"need_ack_conversation":true}',
      commerce_credit_config_enable: '0',
    }
  }
  body.option = option
  body.user_context = []
  if (!option.ext) body.ext = { use_deep_think: String(deepThink), is_finish: '1' }
  return body
}

/**
 * 从豆包首页 HTML 里解析模型清单（menu_item_list 是合法 JSON 数组）。
 * 没有独立模型接口，配置随首页下发 —— 这是 QoderCN 式的"从页面解析"替代方案。
 */
function parseDoubaoModels(html) {
  const key = '"menu_item_list":'
  const at = html.indexOf(key)
  if (at < 0) throw new Error('首页 HTML 里没有 menu_item_list')
  const start = html.indexOf('[', at + key.length)
  if (start < 0) throw new Error('menu_item_list 不是数组')
  // 括号匹配（跳过字符串里的方括号），精确切出 JSON 数组
  let depth = 0, inStr = false, esc = false, end = -1
  for (let j = start; j < html.length; j++) {
    const c = html[j]
    if (inStr) {
      if (esc) esc = false
      else if (c === '\\') esc = true
      else if (c === '"') inStr = false
    } else {
      if (c === '"') inStr = true
      else if (c === '[') depth++
      else if (c === ']') { depth--; if (depth === 0) { end = j + 1; break } }
    }
  }
  if (end < 0) throw new Error('menu_item_list 数组未闭合')
  const arr = JSON.parse(html.slice(start, end))
  const models = [], caps = {}
  for (const m of arr) {
    const itemKey = String(m?.model_item_key ?? '').trim()
    if (!itemKey) continue
    // 用友好名（GLM 5.4）当对外 id，显示好看；真实 key 放 caps.doubaoSpec.key
    const displayName = String(m?.name ?? itemKey).trim()
    const id = doubaoFriendlyId(itemKey) || itemKey
    const extra = m?.model_extra_params ?? {}
    const ctx = Number(extra?.total_window_size ?? 0) || 0
    const mode = String(m?.default_mode ?? m?.mode_id ?? '3')
    if (!models.includes(id)) models.push(id)
    caps[id] = {
      contextWindow: ctx || undefined, cost: undefined,
      doubaoSpec: {
        key: itemKey, work: mode === '3', modeId: mode,
        memoryProfile: String(extra?.memory_profile ?? ''),
        totalWindow: String(extra?.total_window_size ?? ''),
      },
      displayName,
    }
  }
  return { models, caps, names: arr.map(m => [String(m?.model_item_key ?? ''), String(m?.name ?? '')]) }
}

/**
 * WorkBuddy 国际版：会话内稳定的 X-Conversation-ID。
 *
 * 照抄 WorkBuddy-Hub（xc3qaq/WorkBuddy-Hub-Android）与 dsh-connect-workbuddy
 * 的 deriveStableConversationId：对同一次对话（相同首条 user 消息）导出同一个
 * v4 形状的 UUID；内容变了就换新。网关只查存在性，但官方客户端同一会话的
 * X-Conversation-ID 不随请求变，这里按官方口径派生。
 *
 * @param {Array<{role?:string, content?:unknown}>} messages
 * @returns {string|undefined} 稳定会话 id；导不出（无 user 消息等）返回 undefined
 */
function workbuddyConversationIdOf(messages, opts) {
  if (!Array.isArray(messages) || messages.length === 0) return undefined
  // 国际版要求首条 system（网关硬校验），会话 ID 用「system + 首条 user」派生；
  // 国内版不补 system，网关也不校验（WorkBuddy-Hub 注释：domestic gateway does
  // not check yet），会话 ID 用首条 user 派生即可（照 Hub conversationIdFor 的
  // 行为：取第一条非空 user 消息做 seed）。
  const requireSystem = !(opts && opts.allowNoSystem === true)
  let systemKey = undefined
  let firstRealUserKey = undefined
  for (const message of messages) {
    if (message === null || typeof message !== 'object' || Array.isArray(message)) continue
    const role = typeof message.role === 'string' ? message.role.toLowerCase() : ''
    if (role === 'system' && systemKey === undefined) systemKey = canonicalContentKey(message.content)
    if (role === 'user' && firstRealUserKey === undefined) firstRealUserKey = canonicalContentKey(message.content)
    if (systemKey !== undefined && firstRealUserKey !== undefined) break
  }
  if (firstRealUserKey === undefined) return undefined
  if (requireSystem && systemKey === undefined) return undefined
  if (requireSystem) {
    const tuple = JSON.stringify(['dsh-account-models/workbuddy-conversation/v1', systemKey, firstRealUserKey])
    return formatAsUuidV4(createHash('sha256').update(tuple).digest('hex'))
  }
  const tuple = JSON.stringify(['dsh-account-models/workbuddy-cn-conversation/v1', firstRealUserKey])
  return formatAsUuidV4(createHash('sha256').update(tuple).digest('hex'))
}

/** 把消息内容折叠成稳定键：字符串直接用，非字符串 JSON 序列化。 */
function canonicalContentKey(content) {
  if (typeof content === 'string') return content
  try {
    return JSON.stringify(content ?? '')
  } catch {
    return String(content ?? '')
  }
}

/** sha256 前 32 位十六进制 → v4 形状 UUID（照 dsh-connect-workbuddy 的 formatAsUuidV4）。 */
function formatAsUuidV4(hex) {
  const chars = String(hex).slice(0, 32).split('')
  chars[12] = '4'
  chars[16] = ['8', '9', 'a', 'b'][Number.parseInt(chars[16], 16) % 4]
  return `${chars.slice(0, 8).join('')}-${chars.slice(8, 12).join('')}-${chars.slice(12, 16).join('')}-${chars.slice(16, 20).join('')}-${chars.slice(20, 32).join('')}`
}

/** 通用：GET <baseUrl><modelsPath>。 */
async function discoverGenericModels(channel, token) {
  const headers = {
    ...(channel.wire === 'anthropic'
      ? { 'x-api-key': token, 'anthropic-version': '2023-06-01' }
      : { authorization: channel.authStyle === 'raw' ? token : `Bearer ${token}` }),
    ...(channel.modelsHeaders ?? {}),
  }
  const modelsPath =
    channel.modelsPath !== '' ? channel.modelsPath : channel.wire === 'anthropic' ? '/v1/models' : '/models'
  const response = await fastFetch(`${channel.baseUrl}${modelsPath}`, { headers })
  if (!response.ok) throw new Error(`上游 ${response.status}`)
  const json = await response.json()
  // 上游的模型列表字段五花八门：有的叫 data，有的叫 models，而且**不一定是数组**
  // （loomy 返回的 data 是个对象，之前直接 .map 就炸了：
  //  "(json.data ?? json.models ?? []).map is not a function"）。
  // 这里逐个候选检查，谁是真数组就用谁；都不是就当没有。
  const candidates = [json?.data, json?.models, json?.model_list, json?.items, json]
  let rows = []
  for (const candidate of candidates) {
    if (Array.isArray(candidate)) {
      rows = candidate
      break
    }
  }
  return rows
    .map(row => String(row?.id ?? row?.name ?? row?.model_name ?? row?.model_id ?? ''))
    .filter(Boolean)
}

/**
 * 豆包：从首页 HTML 动态解析模型清单（没有独立模型接口）。
 * 用账号 Cookie 请求首页，提取 menu_item_list 的 model_item_key + 上下文窗口。
 */
async function discoverDoubaoModels(channel, cred) {
  const pc = parseDoubaoCookie(cred)
  if (!pc.ok) throw new Error('豆包 Cookie 缺字段: ' + pc.missing.join(', '))
  let response = await fastFetch('https://www.doubao.com/', {
    method: 'GET',
    headers: { cookie: pc.cookieHeader, 'user-agent': DOUBAO_UA, accept: 'text/html' },
  })
  // 豆包首页会 302（登录态下的重定向），fastFetch 不自动跟随，手动跟一次
  if (response.status >= 300 && response.status < 400 && response.headers?.location) {
    const loc = String(response.headers.location)
    const nextUrl = loc.startsWith('http') ? loc : new URL(loc, 'https://www.doubao.com/').toString()
    response = await fastFetch(nextUrl, {
      method: 'GET',
      headers: { cookie: pc.cookieHeader, 'user-agent': DOUBAO_UA, accept: 'text/html' },
    })
  }
  if (!response.ok) throw new Error(`豆包首页 HTTP ${response.status}`)
  const html = await response.text()
  const parsed = parseDoubaoModels(html)
  if (parsed.models.length === 0) throw new Error('豆包首页没解析到模型')
  return { models: parsed.models, caps: parsed.caps, names: parsed.names }
}

/**
 * Qoder 中国版：动态拉取模型目录。
 *
 * CN 没有公开的 /v1/models，但有 WASM 签名的私有端点：
 *   GET https://gateway.qoder.com.cn/algo/api/v2/model/list?Encode=1
 * 鉴权是 WASM 生成的 18 个 COSY 头（普通 Bearer 会被拒），响应是明文 JSON
 * `{ chat: [模型...], ... }`，取 chat 场景。协议见 /tmp/gitee_ofm/src/qoder-catalog.ts。
 *
 * 2026-11-28 实测：返回 13 条，与官方客户端模型选择器逐条一致。
 * 注意 WASM 的 prepareRequest 在本胶水里**只生成 headers**，url/body 读出来是空
 * （null pointer），所以这里自己拼 URL（host + /algo + path），只用它的 headers。
 */
async function discoverQoderCnModels(channel, cred) {
  const uid = String(cred.uid ?? cred.user_id ?? '')
  if (uid === '') throw new Error('QoderCN 拉取模型需要 uid（credential 里没有）')
  const g = await qoderGlue()
  const fields = await qoderRuntimeAuthFields(cred)
  const host = 'gateway.qoder.com.cn'
  const path = '/api/v2/model/list?Encode=1'
  const userInfo = JSON.stringify({
    uid,
    encrypt_user_info: fields.encrypt_user_info,
    key: fields.key,
    organization_id: cred.organization_id ?? '',
    organization_tags: cred.organization_tags ?? [],
    data_policy_agreed: cred.data_policy_agreed === true,
  })
  const context = g.callPointer(stack => {
    const m = g.writeString(String(cred.machine_id ?? '')); const mL = g.lastLength()
    const v = g.writeString('1.1.49'); const vL = g.lastLength()
    const i = g.writeString(userInfo); const iL = g.lastLength()
    const meta = JSON.stringify({
      client_type: '5', business_product: 'cli', business_type: 'agent', scene: 'assistant',
    })
    const mt = g.writeString(meta); const mtL = g.lastLength()
    g.exports.qodercontext_new(stack, m, mL, v, vL, i, iL, mt, mtL)
  })
  let headers
  try {
    const result = g.callPointer(stack => {
      const ep = g.writeString(host); const epL = g.lastLength()
      const pt = g.writeString(path); const ptL = g.lastLength()
      const md = g.writeString('GET'); const mdL = g.lastLength()
      const mo = g.writeString('auth'); const moL = g.lastLength()
      g.exports.qodercontext_prepareRequest(stack, context, ep, epL, pt, ptL, md, mdL, mo, moL, 0, 0, 0, 0)
    })
    headers = {}
    const hm = g.takeObject(g.exports.requestresult_headers(result))
    if (hm instanceof Map) for (const [k, v] of hm) headers[String(k)] = String(v)
    if (!headers.Authorization && !headers.authorization) throw new Error('WASM 没生成 Authorization 头')
  } finally {
    // 该 WASM 的 export 名在胶水里是 __wbg_qodercontext_free；没有就跳过（进程级泄漏影响很小）
    try { g.exports.__wbg_qodercontext_free?.(context) } catch { /* no-op */ }
  }
  const response = await fastFetch(`https://${host}/algo${path}`, { headers, method: 'GET' })
  if (!response.ok) throw new Error(`QoderCN 模型目录 HTTP ${response.status}`)
  const text = await response.text()
  let json
  try { json = JSON.parse(text) } catch { throw new Error('QoderCN 模型目录不是合法 JSON') }
  const rows = Array.isArray(json?.chat) ? json.chat : []
  if (rows.length === 0) throw new Error('QoderCN 模型目录 chat 场景为空')
  // 远端已下架但实测仍可对话的 3 个，补回去（用户要求保留）
  const legacy = ['qmodel', 'q37fmodel', 'gm51model']
  const ids = rows.map(r => String(r?.key ?? r?.model_key ?? '')).filter(Boolean)
  for (const k of legacy) if (!ids.includes(k)) ids.push(k)
  const caps = {}
  for (const r of rows) {
    const k = String(r?.key ?? r?.model_key ?? '')
    if (k === '') continue
    caps[k] = {
      vision: r.is_vl === true,
      cost: typeof r.price_factor === 'number' ? r.price_factor : undefined,
      contextWindow: Number(r.max_input_tokens ?? 0) || undefined,
    }
  }
  // legacy 3 个不在远端目录，setCaps 整块替换会冲掉它们的预设倍率，这里补回
  caps.qmodel = { vision: true, cost: 0.04, contextWindow: 1000000 }
  caps.q37fmodel = { vision: true, cost: 0.1, contextWindow: 1000000 }
  caps.gm51model = { vision: true, cost: 0.6, contextWindow: 1000000 }
  return { models: ids, caps }
}

/**
 * TRAE：拉取可用模型清单。
 *
 * 端点用 **get_detail_param**（不是 batch_get_detail_param）：APK 的
 * TraeUpstream.fetchModels 走的是前者，body 里带 config_names + function；
 * 后者是另一条老路，新模型不一定挂上去。
 *
 * 请求头复用 traeHeaders —— 之前这里手抄了一份 macos 的旧身份，
 * 和聊天通道对不上，等于用两台不同的设备打同一个账号。
 */
async function discoverTraeModels(channel, cred) {
  const body = {
    function: TRAE_FUNCTION,
    config_names: null,
    need_prompt: false,
    current_config_info: null,
    poly_prompt: true,
    mode_type: null,
    agent_type: null,
  }
  const response = await fastFetch(`${channel.baseUrl}/api/ide/v1/get_detail_param`, {
    method: 'POST',
    headers: { ...traeHeaders(cred, false), accept: 'application/json' },
    body: JSON.stringify(body),
  })
  if (!response.ok) throw new Error(`上游 ${response.status}`)
  const json = await response.json()
  const list = json?.config_info_list ?? json?.ConfigInfoList
  if (!Array.isArray(list)) return { models: [], caps: {} }
  const seen = new Set()
  const ids = []
  const caps = {}
  for (const item of list) {
    if (item === null || typeof item !== 'object') continue
    const id = String(item.config_name ?? item.ConfigName ?? '').trim()
    if (id === '') continue
    // 只留可直呼的 chat 模型：config_source==1、非自定义、非隐藏、名字合法。
    // 判据与 APK 的 isChatModel() 一致 —— 少一条就会把 agent/占位项放进列表，
    // 客户端一选就 4001 param is invalid。
    const source = item.config_source ?? item.ConfigSource
    if (source !== undefined && Number(source) !== 1) continue
    const display = item.display_config ?? item.DisplayConfig
    if (display !== null && typeof display === 'object') {
      if (display.is_custom_model === true || display.IsCustomModel === true) continue
    }
    if (item.is_invisible_to_user === true || item.IsInvisibleToUser === true) continue
    if (!TRAE_MODEL_ID_RE.test(id)) continue
    if (isTraeBuiltinChatName(id) === false) continue
    if (seen.has(id)) continue
    seen.add(id)
    ids.push(id)
    const cap = {}
    if (display !== null && typeof display === 'object') {
      if (display.multimodal === true || display.Multimodal === true) cap.vision = true
    }
    // 上下文：context_window_tokens.dev 优先，回落 max
    const cwt = item.context_window_tokens ?? item.ContextWindowTokens
    if (cwt !== null && typeof cwt === 'object') {
      const cw = Number(cwt.dev ?? cwt.max ?? 0)
      if (Number.isFinite(cw) && cw > 0) cap.contextWindow = cw
    }
    if (Object.keys(cap).length > 0) caps[id] = cap
  }
  return { models: ids, caps }
}

/**
 * 判断一个 config_name 是否是「能直接对话」的内置模型。
 *
 * 对齐 APK TraeUpstream.isBuiltinChatName()：名字里带 agent / subagent /
 * summary / sagitta / aquila / file_search / explore_ / computer_use /
 * browser_use 的都是平台内部的子智能体，不在模型下拉里。
 */
function isTraeBuiltinChatName(id) {
  const name = String(id).toLowerCase()
  if (name.startsWith('custom_model')) return false
  for (const bad of [
    'agent',
    'subagent',
    'summary',
    'sagitta',
    'aquila',
    'file_search',
    'explore_',
    'computer_use',
    'browser_use',
  ]) {
    if (name.includes(bad)) return false
  }
  return true
}

/** LobsterAI：GET /api/models/available，头与 keyfrom query 都要齐。 */
async function discoverLobsteraiModels(channel, cred) {
  const token = cred.access_token
  const version = String(channel.modelsHeaders?.['X-LobsterAI-Client-Version'] ?? '0.1.0')
  const params = new URLSearchParams()
  const keyfrom = {
    firstKeyfrom: cred.first_keyfrom ?? '',
    latestKeyfrom: cred.latest_keyfrom ?? '',
    version,
  }
  if (typeof cred.uuid === 'string' && cred.uuid !== '') keyfrom.uuid = cred.uuid
  if (typeof cred.user_id === 'string' && cred.user_id !== '') keyfrom.userId = cred.user_id
  for (const [key, value] of Object.entries(keyfrom)) {
    if (String(value) !== '') params.set(key, String(value))
  }
  const path = channel.modelsPath !== '' ? channel.modelsPath : '/api/models/available'
  const query = params.toString()
  const response = await fastFetch(`${channel.baseUrl}${path}${query === '' ? '' : `?${query}`}`, {
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      'user-agent': 'LobsterAI/0.1.0',
      authorization: `Bearer ${token}`,
      ...(channel.modelsHeaders ?? {}),
    },
  })
  if (!response.ok) throw new Error(`上游 ${response.status}`)
  const json = await response.json()
  // 不锁死路径：在响应里找第一个「元素带 modelId 或 id」的数组。
  const dig = (node, depth) => {
    if (depth > 5 || node === null || typeof node !== 'object') return undefined
    if (Array.isArray(node)) {
      const hit = node.find(item => item !== null && typeof item === 'object' && ('modelId' in item || 'id' in item))
      return hit === undefined ? undefined : node
    }
    for (const value of Object.values(node)) {
      const found = dig(value, depth + 1)
      if (found !== undefined) return found
    }
    return undefined
  }
  const rows = dig(json, 0) ?? []
  const models = []
  const caps = {}
  for (const row of rows) {
    const id = String(row?.modelId ?? row?.id ?? '')
    if (id === '') continue
    models.push(id)
    const c = readModelCaps(row)
    if (c !== null) caps[id] = c
  }
  return { models, caps }
}

/* ── 积分余额 ────────────────────────────────────────────────────────────
 *
 * 每个平台查额度的接口都不一样，故按渠道分派，一家一个函数。
 *
 * 已经接进来并实测跑通：TRAE、LobsterAI（Cline 按上游实现照抄，未实测）。
 * 其余渠道的额度接口要各自的私有鉴权（华为 AK/SK 签名、腾讯设备态、
 * 智谱验证码、Google OAuth …），这里**如实报「未接入」**——
 * 绝不用 0 冒充：0 会被读成「已用光」，那是假信息。
 */

/* ── 网络层：DNS 与连接复用 ───────────────────────────────────────────────
 *
 * 这个环境的 /etc/resolv.conf 是：
 *     nameserver 8.8.8.8      ← 完全不通，每次等满 6 秒超时
 *     nameserver 223.5.5.5    ← 实际可用，51ms
 *
 * 系统解析器每次都先问 8.8.8.8，等它超时才回落到 223.5.5.5，所以**每个域名
 * 固定卡 5 秒**，而且 Node 不复用系统解析结果 —— 同一个域名问十次就卡十次。
 * 实测：单次请求 5300ms，其中 5100ms 全耗在 DNS 上。
 *
 * 这里绕过系统解析器，直接用阿里(223.5.5.5)/腾讯(119.29.29.29)：
 * 首次 323ms，命中缓存后 51ms。快了约 100 倍。
 *
 * 只影响本插件的出站请求，不改系统配置。
 */

/** 公共 DNS。故意不放 8.8.8.8 —— 这条链路到它不通。 */
const DNS_SERVERS = ['223.5.5.5', '119.29.29.29']

/** 解析结果缓存多久。域名 IP 很少变，10 分钟足够，也不会把变更永久钉死。 */
const DNS_CACHE_TTL_MS = 10 * 60 * 1000

const dnsCache = new Map()

let dnsResolver = null
function resolverOf() {
  if (dnsResolver !== null) return dnsResolver
  try {
    dnsResolver = new Resolver({ timeout: 4000, tries: 2 })
    dnsResolver.setServers(DNS_SERVERS)
  } catch {
    dnsResolver = undefined
  }
  return dnsResolver
}

/**
 * 给 http(s).Agent 用的 lookup。
 *
 * 注意 opts.all：Node 有时要全部地址（all=true），这时必须回数组，
 * 回字符串会报 "Invalid IP address: undefined"。
 */
function cachedLookup(hostname, opts, callback) {
  const finish = ip => {
    if (typeof opts === 'object' && opts?.all === true) {
      callback(null, [{ address: ip, family: 4 }])
    } else {
      callback(null, ip, 4)
    }
  }
  const hit = dnsCache.get(hostname)
  if (hit !== undefined && Date.now() - hit.at < DNS_CACHE_TTL_MS) {
    finish(hit.ip)
    return
  }
  const resolver = resolverOf()
  if (resolver === undefined) {
    // 解析器不可用就交回系统默认，别把请求彻底堵死。
    callback(null, undefined, 0)
    return
  }
  resolver
    .resolve4(hostname)
    .then(addrs => {
      const ip = Array.isArray(addrs) && addrs.length > 0 ? addrs[0] : ''
      if (ip === '') {
        callback(new Error(`DNS 无结果：${hostname}`))
        return
      }
      dnsCache.set(hostname, { ip, at: Date.now() })
      finish(ip)
    })
    .catch(error => {
      // 解析失败也交回系统默认，宁可慢也别直接失败。
      callback(error)
    })
}

/** 复用的 Agent：keepAlive 省掉重复握手。 */
const httpsAgent = new https.Agent({ lookup: cachedLookup, keepAlive: true, maxSockets: 4 })
const httpAgent = new http.Agent({ lookup: cachedLookup, keepAlive: true, maxSockets: 4 })

/**
 * 带 DNS 优化的 fetch。
 *
 * Node 内置 fetch(undici) 不认自定义 lookup，所以这里用 node:https 实现一个
 * 够用的替代：只支持本插件实际用到的形态（JSON GET/POST、自定义头、超时）。
 * 返回对象模仿 Response：ok/status/text()/json()。
 */
async function fastFetch(url, init = {}) {
  const target = new URL(url)
  const isHttps = target.protocol === 'https:'
  const lib = isHttps ? https : http
  const agent = isHttps ? httpsAgent : httpAgent
  const method = String(init.method ?? 'GET').toUpperCase()
  const headers = { ...(init.headers ?? {}) }
  const body = init.body
  if (body !== undefined && headers['content-length'] === undefined && headers['Content-Length'] === undefined) {
    headers['content-length'] = Buffer.byteLength(String(body))
  }
  const timeoutMs = Number(init.timeoutMs ?? 30000)
  const signal = init.signal ?? null
  if (signal !== null && signal.aborted === true) return Promise.reject(new Error('已取消'))
  // request 在下面的 Promise 里才创建，不能在这里直接引用 —— 那会踩 TDZ，
  // abort 一触发就抛 ReferenceError，而这个错误发生在事件回调里，
  // 没人接得住，直接把宿主进程打挂（就是「点登录整个连接崩掉」）。
  // 用 outerRequest 承接，回调里判空即可。
  let outerRequest = null
  return new Promise((resolve, reject) => {
    const request = lib.request(
      {
        protocol: target.protocol,
        hostname: target.hostname,
        port: target.port === '' ? undefined : target.port,
        path: `${target.pathname}${target.search}`,
        method,
        headers,
        agent,
      },
      response => {
        const chunks = []
        response.on('data', chunk => chunks.push(chunk))
        response.on('end', () => {
          const raw = Buffer.concat(chunks)
          const text = raw.toString('utf8')
          const status = response.statusCode ?? 0
          resolve({
            ok: status >= 200 && status < 300,
            status,
            headers: response.headers,
            text: async () => text,
            json: async () => JSON.parse(text),
            // 二维码是二进制图片，需要原始字节才能转 data URL。
            buffer: async () => raw,
            /**
             * 给 `body.getReader()` 提供一个**兼容层**。
             *
             * 对话解析那段代码是用标准 fetch 的流式 API 写的：
             *     const reader = response.body.getReader()
             * 但 fastFetch 走的是 node:https，本来就是「收完整个响应再返回」，
             * 手里只有一段完整的 Buffer，没有 ReadableStream。
             *
             * 少了这个字段的后果非常隐蔽 —— 守卫写的是
             *     if (!response.ok || !response.body) { 当作错误 }
             * 于是**每一个 200 的成功响应都会被当成失败**，把正常的
             * SSE 正文原样塞进「上游 200：data: {...}」里报出来。
             * 表现就是「所有渠道都说不能对话」，而手动 curl 同一个地址却是好的。
             *
             * 这里把整段字节包成只吐一次的阅读器：语义上等价于
             * 「一次性读完再交给解析器」，和 Qoder 分支的做法一致。
             */
            body: {
              getReader() {
                const bytes = new Uint8Array(raw)
                let sent = false
                return {
                  async read() {
                    if (sent) return { done: true, value: undefined }
                    sent = true
                    return { done: false, value: bytes }
                  },
                  cancel: async () => {},
                  releaseLock: () => {},
                }
              },
            },
          })
        })
        response.on('error', reject)
      },
    )
    outerRequest = request
    if (signal !== null && typeof signal.addEventListener === 'function') {
      signal.addEventListener(
        'abort',
        () => {
          try {
            outerRequest?.destroy?.(new Error('已取消'))
          } catch {
            /* 已销毁 */
          }
        },
        { once: true },
      )
    }
    request.setTimeout(timeoutMs, () => {
      request.destroy(new Error(`请求超时（${timeoutMs}ms）`))
    })
    request.on('error', reject)
    if (body !== undefined) request.write(String(body))
    request.end()
  })
}

/**
 * 余额查询的超时与重试参数。
 *
 * 实测（2026-11-11，LobsterAI profile-summary）：
 *   单次请求固定 ~5300ms，这是链路基线，不是插件拖慢
 *   并发 2 → 都成功
 *   并发 3 → 1 个 fetch failed，且耗时翻倍到 10s
 *
 * 所以并发必须压到 2，失败要重试 —— 一次性并发打出去只会互相拖死，
 * 用户看到的就是「卡 + 偶发 fetch failed」。
 */
const CREDITS_TIMEOUT_MS = 20000
/** 余额查询最多同时打几个。实测 3 个就开始互相拖垮链路。 */
const CREDITS_CONCURRENCY = 2
/** fetch failed 多为链路瞬断，重试一次通常就过了。 */
const CREDITS_RETRIES = 1
/** 重试前等一下，避免立刻又撞在同一个瞬时故障上。 */
const CREDITS_RETRY_DELAY_MS = 400

/** 这个错误值不值得重试：网络层错误和超时可以，4xx 不行。 */
function isRetriableNetworkError(error) {
  const text = String(error?.message ?? error).toLowerCase()
  if (text.includes('fetch failed')) return true
  if (text.includes('timeout') || text.includes('timed out')) return true
  if (text.includes('econnreset') || text.includes('econnrefused')) return true
  if (text.includes('socket') || text.includes('network')) return true
  const cause = String(error?.cause?.code ?? '').toLowerCase()
  if (['econnreset','econnrefused','etimedout','enotfound','eai_again'].includes(cause)) return true
  return false
}

/**
 * 带重试的 fetch。
 *
 * 只重试网络层错误 —— 上游明确回 4xx/5xx 是业务结果，重试没意义还会让
 * 用户多等一倍时间。
 */
async function fetchWithRetry(url, init = {}, retries = CREDITS_RETRIES) {
  let lastError = null
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    try {
      return await fastFetch(url, init)
    } catch (error) {
      lastError = error
      if (attempt >= retries || isRetriableNetworkError(error) !== true) throw error
      // 这里没有 logger 上下文，直接 stdout 即可：只在真重试时出现。
      console.warn(`[account-models] 余额请求重试（第 ${attempt + 1} 次）：${String(error?.message ?? error)}`)
      await new Promise(resolve => setTimeout(resolve, CREDITS_RETRY_DELAY_MS * (attempt + 1)))
    }
  }
  throw lastError
}

/** 有界并发跑一批任务，保证同时最多 concurrency 个在飞。 */
async function runWithConcurrency(items, concurrency, task) {
  const list = Array.from(items)
  const results = new Array(list.length)
  let cursor = 0
  const limit = Math.max(1, Math.floor(concurrency))
  const workers = Array.from({ length: Math.min(limit, list.length) }, async () => {
    for (;;) {
      const index = cursor
      cursor += 1
      if (index >= list.length) return
      results[index] = await task(list[index], index)
    }
  })
  await Promise.all(workers)
  return results
}


/** TRAE 的额度/签到端点不在聊天用的 baseUrl 上，是独立的 api.trae.cn。 */
const TRAE_CREDITS_ORIGIN = 'https://api.trae.cn'
const TRAE_ENT_USAGE_PATH = '/trae/api/v2/pay/ide_user_ent_usage'

function uuidLike() {
  const bytes = randomBytes(16)
  bytes[6] = (bytes[6] & 0x0f) | 0x40
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  const hex = bytes.toString('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`
}

/**
 * TRAE 要求一套**从 uid 派生**的设备指纹（不是随便编一个）。
 * 对齐上游 `seededStream(seed, salt, n)`：SHA256(`${salt}:${seed}` || counter_be32)
 * 反复拼接取前 n 字节。用别的设备号会被风控挡回来（9074）。
 */
function traeSeededStream(seed, salt, nbytes) {
  const prefix = `${salt}:${seed}`
  const out = []
  let counter = 0
  while (out.length < nbytes) {
    const counterBuf = Buffer.alloc(4)
    counterBuf.writeUInt32BE(counter, 0)
    const digest = createHash('sha256').update(prefix, 'utf8').update(counterBuf).digest()
    for (const byte of digest) {
      out.push(byte)
      if (out.length >= nbytes) break
    }
    counter += 1
  }
  return out
}

function traeCreditsHeaders(cred) {
  const uid = String(cred.uid ?? '')
  if (uid === '') throw new Error('凭证缺少 uid，无法查询额度')
  if (String(cred.access_token ?? '') === '') throw new Error('凭证缺少 access_token')
  // 凭证自带 device_id 就用它（聊天通道发的也是同一个值，两处必须一致，
  // 否则上游会看到同一账号在两台设备之间跳）；没有才按 uid 派生。
  const deviceId =
    String(cred.device_id ?? '').trim() !== ''
      ? String(cred.device_id)
      : traeSeededStream(uid, 'devid', 15)
          .map(byte => String(byte % 10))
          .join('')
  const marketBytes = traeSeededStream(uid, 'market', 16)
  marketBytes[6] = (marketBytes[6] & 15) | 64
  marketBytes[8] = (marketBytes[8] & 63) | 128
  const hex = marketBytes.map(byte => byte.toString(16).padStart(2, '0')).join('')
  const marketUserId = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(
    16,
    20,
  )}-${hex.slice(20, 32)}`
  const sessionId = traeSeededStream(uid, 'sess', 32)
    .map(byte => byte.toString(16).padStart(2, '0'))
    .join('')
  // 头序与取值照抄 TraeUpstream.ug()（额度 / 签到 / 领取都走这套 VSCode 伪装）。
  // 注意 app-version 是 '0.1.45'，不是聊天通道的 IDE 版本 —— 两套别混。
  return {
    authorization: `Cloud-IDE-JWT ${cred.access_token}`,
    accept: '*/*',
    'content-type': 'application/json',
    'user-agent': 'VSCode 1.107.1 (TRAE SOLO CN)',
    'x-market-client-id': 'VSCode 1.107.1',
    'x-market-user-id': marketUserId,
    'x-device-id': deviceId,
    'vscode-sessionid': sessionId,
    'x-lgw-req-sdk-type': '3',
    'package-type': 'stable_cn',
    'x-lscbd-aid': '787976',
    'x-lscbd-platform': 'windows',
    'app-version': '0.1.45',
    'x-tt-trace-id': `00-${randomBytes(8).toString('hex')}-01`,
    'x-request-id': uuidLike(),
    'sec-fetch-dest': 'empty',
    'sec-fetch-mode': 'no-cors',
    'sec-fetch-site': 'none',
    'x-user-region': 'CN',
  }
}

/**
 * WorkBuddy 国际版（GLOBAL）：余额查询。
 *
 * 协议照抄 WorkBuddy-Hub（xc3qaq/WorkBuddy-Hub-Android）的
 * `fetchPersonalCredits`：POST <billingBase>/v2/billing/meter/get-user-resource，
 * body 带 PageNumber/PageSize/ProductCode/Status/时间窗。
 *
 * 返回的 Accounts 数组里每条是一个「积分包」，取余量规则（照抄 Hub）：
 *   · CycleCapacitySize > 0（周期额度） → CycleCapacityRemain 是权威值
 *   · 否则周期余量或用量有值 → 周期余量
 *   · 否则 → 终身余量 CapacityRemain
 * 合计 = 各包余量之和。国际号 billing 域接口要求官方客户端先完成试用激活，
 * 否则上游会拒（README 的坑，报错会原样抛给用户看）。
 */
async function fetchWorkbuddyCredits(channel, cred) {
  const claims = stableClaimsOf(cred.access_token)
  const uid = String(claims?.sub ?? cred.uid ?? '')
  const domain = String(cred.domain ?? (String(channel?.id ?? '') === 'buddy' ? 'copilot.tencent.com' : 'www.workbuddy.ai'))
  // 国内版余额走 billing 域 www.codebuddy.cn（实测 Origin/Referer 也必须是它，
  // 否则 403 code 10085「请求不合法」）；国际版就是 workbuddy.ai 自身。
  const billingBase = String(channel?.billingOrigin ?? 'https://www.workbuddy.ai').replace(/\/+$/, '')

  const fmt = d => {
    const p = n => String(n).padStart(2, '0')
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
  }
  const now = new Date()
  const end = new Date(now.getTime() + 365 * 101 * 24 * 3600 * 1000)

  const headers = {
    authorization: `Bearer ${cred.access_token}`,
    accept: 'application/json',
    'content-type': 'application/json',
    // 国内版 billing 域要 Origin/Referer（实测缺失 → 403 10085）。
    ...(String(channel?.id ?? '') === 'buddy'
      ? { origin: billingBase, referer: `${billingBase}/`, 'user-agent': 'WorkBuddy/5.6.2 WorkBuddy/5.6.2 CLI/2.63.2' }
      : {}),
    ...(uid !== '' ? { 'x-user-id': uid } : {}),
    ...(domain !== '' ? { 'x-domain': domain } : {}),
  }
  const response = await fetchWithRetry(`${billingBase}/v2/billing/meter/get-user-resource`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      PageNumber: 1,
      PageSize: 100,
      ProductCode: 'p_tcaca',
      Status: [0, 3],
      PackageEndTimeRangeBegin: fmt(now),
      PackageEndTimeRangeEnd: fmt(end),
    }),
    signal: AbortSignal.timeout(CREDITS_TIMEOUT_MS),
  })
  const text = await response.text()
  if (!response.ok) throw new Error(`上游 ${response.status}：${text.slice(0, 120)}`)
  let payload
  try {
    payload = JSON.parse(text)
  } catch {
    throw new Error(`额度响应不是 JSON：${text.slice(0, 120)}`)
  }
  const code = Number(payload?.code ?? 0)
  if (Number.isFinite(code) && code !== 0) {
    throw new Error(payload?.msg || `billing refused（码 ${code}）`)
  }
  const inner = payload?.data?.Response?.Data
  const accounts = Array.isArray(inner?.Accounts) ? inner.Accounts : []
  if (accounts.length === 0) {
    // 没有积分包 = 一分不剩，不是出错。返回可用的 0。
    return { supported: true, total: null, used: null, remaining: 0, unit: '积分', packages: [] }
  }
  const packages = []
  let total = 0
  for (const account of accounts) {
    if (account === null || typeof account !== 'object') continue
    const size = Number(account.CycleCapacitySize ?? 0)
    const cycleRemain = Number(account.CycleCapacityRemain ?? 0)
    const cycleUsed = Number(account.CycleCapacityUsed ?? 0)
    const capacityRemain = Number(account.CapacityRemain ?? 0)
    let remain = size > 0 ? cycleRemain : cycleRemain > 0 || cycleUsed > 0 ? cycleRemain : capacityRemain
    if (!Number.isFinite(remain)) remain = 0
    remain = Math.max(0, remain)
    total += remain
    packages.push({
      name: String(account.PackageName ?? '(无名积分包)'),
      limit: size > 0 ? size : Number(account.CapacitySize ?? 0) || 0,
      remaining: remain,
      cycleEnd: String(account.CycleEndTime ?? ''),
    })
  }
  return {
    supported: true,
    total: null,
    used: null,
    remaining: Math.round(total * 100) / 100,
    unit: '积分',
    packages,
  }
}

async function fetchTraeCredits(cred) {
  const response = await fetchWithRetry(`${TRAE_CREDITS_ORIGIN}${TRAE_ENT_USAGE_PATH}`, {
    method: 'POST',
    headers: traeCreditsHeaders(cred),
    // APK 的 ug() 对三个端点一律发字面量 "{}"（TraeUpstream.ug 里 body 是常量）。
    // 之前多塞的 require_usage/req_source 上游并不认，反而可能被当成非法参数。
    body: '{}',
    signal: AbortSignal.timeout(CREDITS_TIMEOUT_MS),
    // 余额链路对并发敏感，网络层瞬断重试一次通常就过了。
  })
  const text = await response.text()
  if (!response.ok) throw new Error(`上游 ${response.status}：${text.slice(0, 120)}`)
  let payload
  try {
    payload = JSON.parse(text)
  } catch {
    throw new Error(`额度响应不是 JSON：${text.slice(0, 120)}`)
  }
  const summary = payload?.usage_summary ?? {}
  const total = Number(summary.total_amount ?? 0)
  const used = Number(summary.consumed_amount ?? 0)
  // 按名字聚合：TRAE 会把每天签到发的包各列一条（实测一次 30 条「签到奖励」），
  // 逐条铺出去没法看，合成一行「签到奖励 ×30」才读得懂。
  const grouped = new Map()
  for (const item of payload?.user_entitlement_pack_list ?? []) {
    const base = item?.entitlement_base_info
    if (base === null || typeof base !== 'object') continue
    const quota = base.quota
    if (quota === null || typeof quota !== 'object') continue
    const limit = Number(quota.credits_limit ?? 0)
    if (!(limit > 0)) continue
    const name = String(item.display_desc ?? base.entitlement_id ?? '积分包')
    const slot = grouped.get(name) ?? { name, limit: 0, count: 0, expiresAt: '' }
    slot.limit += limit
    slot.count += 1
    const end = Number(base.end_time ?? 0)
    if (end > 0) {
      const iso = new Date(end * 1000).toISOString().slice(0, 10)
      // 同名包里记最早到期的那天 —— 提醒用户哪批先过期。
      if (slot.expiresAt === '' || iso < slot.expiresAt) slot.expiresAt = iso
    }
    grouped.set(name, slot)
  }
  return {
    supported: true,
    total,
    used,
    remaining: Math.round((total - used) * 100) / 100,
    unit: '积分',
    packages: [...grouped.values()].map(pkg => ({
      name: pkg.count > 1 ? `${pkg.name} ×${pkg.count}` : pkg.name,
      limit: pkg.limit,
      // TRAE 只给总量与已用量，包级剩余不单独下发。
      remaining: undefined,
      expiresAt: pkg.expiresAt,
    })),
    note:
      total > 0 && used / total >= 0.9
        ? `额度已用 ${((used / total) * 100).toFixed(1)}%，快用光了`
        : '',
  }
}

async function fetchLobsteraiCredits(channel, cred) {
  const response = await fetchWithRetry(`${channel.baseUrl}/api/user/profile-summary`, {
    headers: {
      authorization: `Bearer ${cred.access_token}`,
      accept: 'application/json',
      'content-type': 'application/json',
      'user-agent': 'LobsterAI/0.1.0',
    },
    signal: AbortSignal.timeout(CREDITS_TIMEOUT_MS),
    // 余额链路对并发敏感，网络层瞬断重试一次通常就过了。
  })
  const text = await response.text()
  if (!response.ok) throw new Error(`上游 ${response.status}：${text.slice(0, 120)}`)
  let payload
  try {
    payload = JSON.parse(text)
  } catch {
    throw new Error(`额度响应不是 JSON：${text.slice(0, 120)}`)
  }
  if (Number(payload?.code ?? 0) !== 0) {
    throw new Error(`上游业务码 ${payload?.code}：${payload?.message ?? ''}`)
  }
  const data = payload?.data ?? {}
  const packages = []
  for (const item of data.creditItems ?? []) {
    if (item === null || typeof item !== 'object') continue
    packages.push({
      name: String(item.label ?? item.type ?? '积分包'),
      remaining: Number(item.creditsRemaining ?? 0),
      expiresAt: String(item.expiresAt ?? ''),
    })
  }
  // 字段缺失 ≠ 余额为 0。原来 `?? 0` 会把「接口没给这个字段」显示成
  // 「你有 0 积分」—— 那是假数字。缺字段就如实报错，让人知道是查不到。
  const rawTotal = data.totalCreditsRemaining
  if (typeof rawTotal !== 'number' || !Number.isFinite(rawTotal)) {
    throw new Error(`响应里没有 totalCreditsRemaining：${text.slice(0, 120)}`)
  }
  const total = rawTotal
  // LobsterAI 只下发「剩余」，不区分总额/已用，故不编造 total/used。
  return {
    supported: true,
    total: null,
    used: null,
    remaining: total,
    unit: '积分',
    packages,
    access: String(data.accountAccess?.state ?? ''),
    note:
      total === 0
        ? '积分为 0 —— 聊天会连上但没有内容（每日签到可领 100）'
        : '',
  }
}

/** 没接入额度查询的渠道，给出「为什么没有」而不是一个假的 0。 */
const CREDITS_UNSUPPORTED = {
  buddy: '腾讯私有设备态接口，需专用适配器',
  zcode: 'ZCode 额度接口需要浏览器验证码（人机校验）',
  gemini: 'Gemini 需要 Google OAuth 项目态',
}

/* ── 渠道能力表 ──────────────────────────────────────────────────────────
 *
 * 界面「按真实能力显示按钮」的唯一依据。三条能力彼此独立，不要合并判断：
 *   balance —— 能查余额（贴到账号行 + 汇总到渠道卡片）
 *   claim   —— 能一键领积分 / 签到
 *   status  —— 有独立的签到状态接口（能显示「今天签没签」）
 *
 * ⚠ 只写**本插件真正实现了**的渠道。表里没有 = 这几样都没有，界面什么都不显示。
 * 宁可少一个按钮，也不摆一个点了必报错的假按钮。
 */
/* ── 渠道分组（只影响界面分区，不影响能力） ────────────────────────────────
 *
 * 福利渠道：平台每天/周期白送额度，靠签到或每日领取续命。
 * 充值渠道：按量付费或独立积分体系，没有「今天领一下」这回事。
 * 这条边界与 CHANNEL_FEATURES 无关：分组决定放在哪一栏，能力决定显示什么按钮。
 */
const WELFARE_CHANNEL_IDS = new Set([
  'buddy',
  'lobsterai',
  'qoder',
  'qodercn',
  'trae',
  'loomy',
  'minimax',
  'zcode',
])

function channelGroupOf(id) {
  return WELFARE_CHANNEL_IDS.has(id) ? 'welfare' : 'topup'
}
const CHANNEL_FEATURES = {
  trae: { balance: true, claim: true, status: true },
  lobsterai: { balance: true, claim: true, status: true },
  minimax: { balance: true, claim: true, status: true },
  // Loomy 有余额接口（两个积分池）；每日额度由 first-login 发放，
  // 那一套还没实现，先只开余额，别摆一个点了必报错的领积分按钮。
  loomy: { balance: true, claim: true, status: true },
  // Raccoon 也有余额接口。每日 300 是服务端自动发的（没有签到端点），
  // 所以只开 balance，不摆「领积分」按钮。
  raccoon: { balance: true },
  /**
   * Qoder 系：每日 100 Credits 挂在「活动」体系里（CLAIM_BENEFIT），
   * 不是独立签到端点。余额要把 userQuota + addOnQuota 合起来看。
   */
  qoder: { balance: true, claim: true, status: true },
  qodercn: { balance: true, claim: true, status: true },
  // WorkBuddy 国际版：余额走 get-user-resource（billing 域），每日签到走
  // daily-checkin（chat 域），协议照抄 WorkBuddy-Hub（xc3qaq/WorkBuddy-Hub-Android）。
  // 国际号签到时上游要求先在官方客户端「试用激活」，否则 billing 类请求会被拒
  // （README 里注明的坑）。status 先不开：没有独立的签到状态端点，避免摆一个
  // 点了必报错的按钮。
  workbuddy: { balance: true, claim: true },
  // WorkBuddy 国内版（buddy）：同一套 WorkBuddy-Hub CN 协议，同一 billing/chat 端点族
  // （余额 get-user-resource 在 billing 域 www.codebuddy.cn，签到 daily-checkin 在
  // chat 域 copilot.tencent.com），2026-11-18 实测两端点都 200。
  buddy: { balance: true, claim: true },
  // 豆包：积分余额走 get_credit_num_optional_tasks（实测可查）；
  // 领取任务接口还没逆向出来，先不开 claim/status，避免摆点了必报错的按钮。
  doubao: { balance: true },
  // 中国移动云盘 AI：上游无公开余额/签到接口，先只做对话，不摆任何按钮。
  mcloud: {},
}

const MINIMAX_SIGNIN_STATUS = { upcoming: 1, claimable: 2, claimed: 3, disabled: 4 }
const MINIMAX_CLAIM_RESULT = { claimed: 1, alreadyClaimed: 2 }

function minimaxOrigin(channel) {
  // 渠道 baseUrl 是 agent 端点（agent.minimax.cn），签到与余额挂在同一个 host。
  return String(channel?.baseUrl ?? 'https://agent.minimax.cn').replace(/\/+$/, '')
}

function localTimezoneId() {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
  } catch {
    return 'UTC'
  }
}

/** MiniMax 的响应外面裹一层 {base_resp:{status_code}}，非 0 即业务错误。 */
async function minimaxRequest(url, cred, init = {}) {
  const headers = {
    authorization: `Bearer ${cred.access_token}`,
    accept: 'application/json',
    ...(init.body === undefined ? {} : { 'content-type': 'application/json' }),
  }
  const response = await fetchWithRetry(url, {
    method: init.method ?? 'GET',
    headers,
    ...(init.body === undefined ? {} : { body: init.body }),
    signal: AbortSignal.timeout(CREDITS_TIMEOUT_MS),
    // 余额链路对并发敏感，网络层瞬断重试一次通常就过了。
  })
  const text = await response.text()
  if (!response.ok) throw new Error(`上游 ${response.status}：${text.slice(0, 120)}`)
  let payload
  try {
    payload = JSON.parse(text)
  } catch {
    throw new Error(`响应不是 JSON：${text.slice(0, 120)}`)
  }
  const base = payload?.base_resp
  const statusCode = Number(base?.status_code ?? 0)
  if (Number.isFinite(statusCode) && statusCode !== 0) {
    throw new Error(String(base?.status_msg || `业务错误 ${statusCode}`))
  }
  const nested = payload?.data
  return typeof nested === 'object' && nested !== null && !Array.isArray(nested) ? nested : payload
}

/**
 * Loomy 积分余额。
 *
 * 两个池分开算（用户确认过的机制）：
 *   · 永久积分  `balance`        —— 注册奖励 + 新手任务，不每天重置
 *   · 每日赠送  `dailyBalance`   —— 每天 5000，**消耗后不回补**
 *   · 合计      `availableBalance`
 *
 * 端点 `GET /points/records` 是**只读**的。刻意不用 `/points/first-login`
 * —— 那个是签到（写），在「打开面板自动查余额」这种路径上调用会偷偷签到。
 *
 * 鉴权用 `token:` 头（不是 Authorization: Bearer），这是讯飞那套的约定。
 */
async function fetchLoomyCredits(channel, cred) {
  const response = await fastFetch(
    `${channel.baseUrl}/points/records?pageNo=1&pageSize=1&recordType=all`,
    {
      headers: {
        accept: 'application/json',
        token: String(cred.access_token ?? ''),
      },
      timeoutMs: CREDITS_TIMEOUT_MS,
    },
  )
  if (response.ok !== true) throw new Error(`上游 ${response.status}`)
  const json = await response.json()

  // 讯飞的信封：code 必须是 '000000'，数据在 data 里。
  const code = String(json?.code ?? '')
  if (code !== '' && code !== '000000') {
    throw new Error(`上游 ${code}：${String(json?.desc ?? '').slice(0, 60)}`)
  }
  const data = json?.data
  if (data === null || typeof data !== 'object') throw new Error('响应里没有 data')

  const readNumber = value => {
    const parsed = Number(value)
    return Number.isFinite(parsed) ? parsed : undefined
  }
  const permanent = readNumber(data.balance)
  const daily = readNumber(data.dailyBalance) ?? 0
  const available = readNumber(data.availableBalance)
  // balance 是核心字段：没有就说明形状不对，不编造数字。
  if (permanent === undefined) throw new Error('响应里没有 balance')

  const total = available ?? permanent + daily
  return {
    supported: true,
    total: null,
    used: null,
    remaining: Math.round(total * 100) / 100,
    unit: '积分',
    packages: [
      { name: '永久积分', limit: permanent },
      { name: '每日赠送（消耗不回补）', limit: daily },
    ],
    note: permanent === 0 && daily === 0 ? '' : `永久 ${permanent} + 每日 ${daily}`,
  }
}

/**
 * Raccoon Work 积分余额。
 *
 * `GET /api/web/points/v1/balance` 是**只读**的（在「打开面板自动查余额」
 * 这种高频路径上绝不能碰写端点 —— Loomy 的 `first-login` 就踩过这个坑）。
 *
 * 响应里的字段语义（实测）：
 *   available_points   可用总积分
 *   daily_points       每日池（服务端按日自动发 300，**没有签到端点**）
 *   reward_points      奖励积分（注册礼包 + 登录奖励）
 *   topup_points       充值积分
 *   monthly_points     月度池
 *
 * ⚠️ 每日 300 是服务端自动发的，**不能做成签到按钮** —— 没有可调用的端点。
 */
async function fetchRaccoonCredits(channel, cred) {
  // ⚠️ 裸域 xiaohuanxiong.com 的 points/v1/balance 被网关拦（403，空 body，
  // 响应头带 X-TT-System-Error: 3 —— 字节系风控网关），实测只有 www 子域放行。
  // 对话/模型目录/auth/bills 在裸域都通（也实测过），唯独 balance 路径必须走
  // www —— 所以这里单独规范成 www origin，不碰 channel.baseUrl，免得影响其它端点。
  const balanceOrigin = String(channel.baseUrl ?? 'https://xiaohuanxiong.com')
    .replace(/^https?:\/\/(?:www\.)?/i, 'https://www.')
  const response = await fastFetch(`${balanceOrigin}/api/web/points/v1/balance`, {
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      authorization: `Bearer ${cred.access_token ?? ''}`,
      // 个人账号为空串；客户端总是发送这几个头。
      'x-org-code': String(cred.office_identity ?? ''),
      'x-raccoon-language': 'zh',
      'x-client-platform': 'desktop',
    },
    timeoutMs: CREDITS_TIMEOUT_MS,
  })
  if (response.ok !== true) throw new Error(`上游 ${response.status}`)
  const json = await response.json()

  // 信封：code === 0 才是成功。
  const code = Number(json?.code ?? 0)
  if (Number.isFinite(code) && code !== 0) {
    throw new Error(`上游 ${code}：${String(json?.message ?? '').slice(0, 60)}`)
  }
  const data = json?.data
  if (data === null || typeof data !== 'object') throw new Error('响应里没有 data')

  const readNumber = value => {
    const parsed = Number(value)
    return Number.isFinite(parsed) ? parsed : undefined
  }
  const available = readNumber(data.available_points)
  if (available === undefined) throw new Error('响应里没有 available_points')

  // 明细：只为展示，0 的不列（免得卡片上挂一堆 0）。
  const packages = []
  const push = (label, value) => {
    const n = readNumber(value)
    if (n !== undefined && n > 0) packages.push({ name: label, limit: n })
  }
  push('每日积分', data.daily_points)
  push('奖励积分', data.reward_points)
  push('充值积分', data.topup_points)
  push('月度积分', data.monthly_points)

  return {
    supported: true,
    total: null,
    used: null,
    remaining: Math.round(available * 100) / 100,
    unit: '积分',
    packages,
  }
}

/**
 * Loomy 每日额度领取（`POST /points/first-login`）。
 *
 * ⚠️ 这是**写**端点，服务端幂等：重复调用同样返回 HTTP 200，只是
 * `alreadyProcessed: true`。所以判成功的依据是那个字段，不是状态码 ——
 * 搞错就会把「今天已经领过」报成「+5000 积分」。
 *
 * ⚠️ 领取的额度是 `dailyQuota`（每日上限）减去 `dailyConsumed`（今天已用），
 * 服务端不给这个差值，得自己算。`dailyQuota` **只在 first-login 的响应里**
 * 有，`points/records` 不返回 —— 所以不能硬编码 5000，额度可能随活动变。
 */
async function claimLoomyCheckin(channel, cred) {
  const response = await fastFetch(`${channel.baseUrl}/points/first-login`, {
    method: 'POST',
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      token: String(cred.access_token ?? ''),
    },
    body: '{}',
    timeoutMs: CREDITS_TIMEOUT_MS,
  })
  const text = await response.text()
  if (response.ok !== true) throw new Error(`上游 ${response.status}：${text.slice(0, 120)}`)
  let json
  try {
    json = JSON.parse(text)
  } catch {
    throw new Error(`领取响应不是 JSON：${text.slice(0, 120)}`)
  }
  const code = String(json?.code ?? '')
  if (code !== '' && code !== '000000') {
    throw new Error(`上游 ${code}：${String(json?.desc ?? '').slice(0, 60)}`)
  }
  const data = json?.data
  if (data === null || typeof data !== 'object') throw new Error('响应里没有 data')

  const readNumber = value => {
    const parsed = Number(value)
    return Number.isFinite(parsed) ? parsed : undefined
  }
  const alreadyProcessed = data.alreadyProcessed === true
  const dailyQuota = readNumber(data.dailyQuota)
  const dailyConsumed = readNumber(data.dailyConsumed)
  const dailyBalance = readNumber(data.dailyBalance)

  if (alreadyProcessed === true) {
    return {
      supported: true,
      claimed: false,
      alreadyClaimed: true,
      amount: 0,
      message:
        dailyQuota === undefined
          ? '今日额度已初始化'
          : `今日额度已领（每日 ${dailyBalance ?? 0}/${dailyQuota}）`,
    }
  }
  // 本次新发放 = 上限 - 今日已消耗
  const granted =
    dailyQuota !== undefined && dailyConsumed !== undefined
      ? Math.max(0, dailyQuota - dailyConsumed)
      : (dailyQuota ?? 0)
  return {
    supported: true,
    claimed: granted > 0,
    alreadyClaimed: false,
    amount: granted,
    message: granted > 0 ? `领取成功 +${granted}` : '今日额度已领',
  }
}

/**
 * Loomy 的每日签到状态。
 *
 * ⚠️ **没有只读的「今天领了没」端点** —— `dailyQuota` 只在写端点
 * `first-login` 的响应里。为了不在「打开面板」时偷偷签到，这里只读
 * `points/records`，能判断的只有：**每日池还有没有余额**。
 *
 * 判据：`dailyBalance > 0` → 今天额度还在（或已发放但没花完），
 * 按钮可以点（服务端幂等，重复领不会重复加）。
 * 为 0 时无法区分「今天没领」和「今天领了但花光了」，故如实返回
 * `checkedInToday: false` 并附一句说明 —— 不猜。
 */
async function fetchLoomyCheckinStatus(channel, cred) {
  const response = await fastFetch(
    `${channel.baseUrl}/points/records?pageNo=1&pageSize=1&recordType=all`,
    {
      headers: { accept: 'application/json', token: String(cred.access_token ?? '') },
      timeoutMs: CREDITS_TIMEOUT_MS,
    },
  )
  if (response.ok !== true) throw new Error(`上游 ${response.status}`)
  const json = await response.json()
  const code = String(json?.code ?? '')
  if (code !== '' && code !== '000000') throw new Error(`上游 ${code}`)
  const data = json?.data ?? {}
  const daily = Number(data.dailyBalance)
  const dailyBalance = Number.isFinite(daily) ? daily : 0
  return {
    supported: true,
    active: true,
    // 每日池有余额 → 今天的额度就在账上（已发放或还没花完）。
    checkedInToday: dailyBalance > 0,
    streakDays: 0,
    dailyCredit: 0,
    totalCredit: dailyBalance,
    note: dailyBalance > 0 ? '' : '每日池为 0（今天没领，或已领完并用光）',
  }
}

async function fetchMinimaxCredits(channel, cred) {
  const data = await minimaxRequest(`${minimaxOrigin(channel)}/minimax-cloud/api/v1/credit/details`, cred)
  const details = Array.isArray(data.details) ? data.details : []
  let total = 0
  for (const entry of details) {
    if (entry === null || typeof entry !== 'object') continue
    const remaining = Number(entry.remaining_amount)
    if (Number.isFinite(remaining)) total += remaining
  }
  return {
    supported: true,
    total: null,
    used: null,
    remaining: Math.round(total * 100) / 100,
    unit: '积分',
    packages: [],
  }
}

/* ── Qoder 每日领取 ──────────────────────────────────────────────────────
 *
 * 和别的渠道不一样的地方：Qoder 的每日 100 Credits 挂在「活动」体系里，
 * 不是独立的签到端点。协议来自 dsh-our-free-model 的 qoder-credits.ts：
 *
 *   GET  {openApiBase}/sash/api/v2/me/usage               ← 余额
 *   GET  {openApiBase}/sash/api/v1/me/campaigns           ← 活动列表
 *   POST {openApiBase}/sash/api/v1/me/campaigns/{id}/claim ← 领取（body 必须空串）
 *
 * 三个必须照做的细节（都是实测踩出来的）：
 *
 * ① `Cosy-ClientType: 10`（桌面 app 身份）。用 5（CLI）时活动列表恒为空。
 * ② 领取请求体**必须是空串**，抓包里 `content-length: 0`；发 `{}` 属额外风险。
 * ③ 幂等判据是响应体的 **`replayed`**，不是 HTTP 状态码 —— 重复领取同样返回
 *    200，但 `replayed:true`。只看状态码会把「今天已领」误报成「+100」。
 *
 * 另有 `Cosy-MachineToken` / `Cosy-MachineType` 两个头：上游版说缺了它们
 * 可能拿不到可领项。但那两个值来自 Qoder 桌面客户端的 machine_token.json，
 * 本环境没有。实测不带也能拿到 CLAIM_BENEFIT（见 2026-11-14 验证），
 * 所以按「读不到就照常发」的保守策略处理。
 */

/** `/sash/` 端点公共头。 */
function qoderSashHeaders(cred) {
  return {
    accept: 'application/json',
    authorization: `Bearer ${cred.security_oauth_token ?? cred.access_token ?? ''}`,
    // 桌面 app 身份；服务端据此才下发可领取的活动。
    'Cosy-ClientType': '10',
    'user-agent': 'Qoder',
  }
}

/** 活动刷新时刻（UTC+8 的 10:00）。刷新前看到的是昨天那一轮。 */
const QODER_CAMPAIGN_REFRESH_HOUR_UTC8 = 10
const QODER_BILLING_UTC_OFFSET_MS = 8 * 60 * 60 * 1000

/**
 * 下一轮刷新的时刻（毫秒时间戳）。
 *
 * 活动按 UTC+8 的 10:00 开始新一轮。返回「下一个还没到的 10:00」：
 *   · 现在 03:00 → 今天 10:00
 *   · 现在 15:00 → 明天 10:00
 * 界面据此显示「X 小时后可领」。
 */
function qoderNextCampaignAt(now = Date.now()) {
  const DAY = 24 * 60 * 60 * 1000
  // 全部在「假想的 UTC+8 时间轴」上算，算完再转回真实时间轴。
  // 用算术平移而不是 Date#getHours：容器的本地时区可能是 UTC（当前就是），
  // 用本地时区会直接错 8 小时。
  const utc8 = now + QODER_BILLING_UTC_OFFSET_MS
  const utc8DayStart = utc8 - (utc8 % DAY)
  const utc8Refresh = utc8DayStart + QODER_CAMPAIGN_REFRESH_HOUR_UTC8 * 60 * 60 * 1000
  const real = utc8Refresh - QODER_BILLING_UTC_OFFSET_MS
  return real > now ? real : real + DAY
}

/** 今天的活动是否已经刷新（按 UTC+8 算，不看本机时区）。 */
function qoderCampaignRefreshedToday(now = Date.now()) {
  const utc8 = new Date(now + QODER_BILLING_UTC_OFFSET_MS)
  return utc8.getUTCHours() >= QODER_CAMPAIGN_REFRESH_HOUR_UTC8
}

/** 拉余额：个人额度 + 资源包额度要合起来看（只读 userQuota 会显示 0）。 */
async function fetchQoderCredits(channel, cred) {
  const openApiBase = channel.id === 'qodercn' ? 'https://openapi.qoder.com.cn' : 'https://openapi.qoder.sh'
  const response = await fastFetch(`${openApiBase}/sash/api/v2/me/usage`, {
    headers: qoderSashHeaders(cred),
    timeoutMs: CREDITS_TIMEOUT_MS,
  })
  if (response.ok !== true) throw new Error(`上游 ${response.status}`)
  const json = await response.json()
  const usage = json?.qoderUsage
  if (usage === null || typeof usage !== 'object') throw new Error('响应里没有 qoderUsage')

  const packages = []
  let remaining = 0
  const readQuota = (label, quota) => {
    if (quota === null || typeof quota !== 'object') return
    const left = Number(quota.remaining)
    const total = Number(quota.total)
    if (!Number.isFinite(left) && !Number.isFinite(total)) return
    const value = Number.isFinite(left) ? left : Math.max(0, (total || 0) - (Number(quota.used) || 0))
    remaining += value
    packages.push({ name: label, limit: Number.isFinite(total) ? total : null })
  }
  readQuota('套餐额度', usage.userQuota)
  readQuota('资源包', usage.addOnQuota)

  return {
    supported: true,
    total: null,
    used: null,
    remaining: Math.round(remaining * 100) / 100,
    unit: '积分',
    packages,
  }
}

/** 查今日签到状态：活动列表里有没有可领的 CLAIM_BENEFIT。 */
async function fetchQoderCheckinStatus(channel, cred) {
  const openApiBase = channel.id === 'qodercn' ? 'https://openapi.qoder.com.cn' : 'https://openapi.qoder.sh'
  const response = await fastFetch(`${openApiBase}/sash/api/v1/me/campaigns`, {
    headers: qoderSashHeaders(cred),
    timeoutMs: CREDITS_TIMEOUT_MS,
  })
  if (response.ok !== true) throw new Error(`上游 ${response.status}`)
  const json = await response.json()
  const campaigns = Array.isArray(json?.campaigns) ? json.campaigns : []
  const benefit = campaigns.find(item => item?.actionType === 'CLAIM_BENEFIT')

  /**
   * 还没到刷新时刻 → 今天这一轮领不了。
   *
   * 返回 `nextClaimAt`（下一轮的开始时刻），界面据此显示「X 小时后可领」。
   * 到点后前端会自己换算成可领，不需要刷新页面。
   */
  if (qoderCampaignRefreshedToday() !== true) {
    return {
      supported: true,
      active: true,
      checkedInToday: false,
      streakDays: 0,
      dailyCredit: Number(benefit?.amount ?? 0) || 0,
      totalCredit: 0,
      nextClaimAt: qoderNextCampaignAt(),
      note: '',
    }
  }
  if (benefit === undefined) {
    return {
      supported: true,
      active: false,
      checkedInToday: false,
      streakDays: 0,
      dailyCredit: 0,
      totalCredit: 0,
      note: '该账号没有每日领取活动（需先用 Qoder 官方客户端登录一次开通）',
    }
  }
  const claimed = String(benefit.claimStatus ?? '').toUpperCase() === 'CLAIMED'
  return {
    supported: true,
    active: true,
    checkedInToday: claimed,
    streakDays: 0,
    dailyCredit: Number(benefit.amount ?? 0) || 0,
    totalCredit: 0,
  }
}

/** 领今天的积分。 */
async function claimQoderCheckin(channel, cred) {
  const openApiBase = channel.id === 'qodercn' ? 'https://openapi.qoder.com.cn' : 'https://openapi.qoder.sh'
  const listResponse = await fastFetch(`${openApiBase}/sash/api/v1/me/campaigns`, {
    headers: qoderSashHeaders(cred),
    timeoutMs: CREDITS_TIMEOUT_MS,
  })
  if (listResponse.ok !== true) throw new Error(`活动列表上游 ${listResponse.status}`)
  const listJson = await listResponse.json()
  const campaigns = Array.isArray(listJson?.campaigns) ? listJson.campaigns : []
  const benefit = campaigns.find(item => item?.actionType === 'CLAIM_BENEFIT')
  if (benefit === undefined) {
    throw new Error('该账号没有每日领取活动（需先用 Qoder 官方客户端登录一次开通）')
  }

  // ⚠️ body 必须是空串 —— 抓包里 content-length 是 0。
  const response = await fastFetch(`${openApiBase}/sash/api/v1/me/campaigns/${benefit.campaignId}/claim`, {
    method: 'POST',
    headers: qoderSashHeaders(cred),
    body: '',
    timeoutMs: CREDITS_TIMEOUT_MS,
  })
  const text = await response.text()
  if (response.ok !== true) throw new Error(`上游 ${response.status}：${text.slice(0, 120)}`)
  let body
  try {
    body = JSON.parse(text)
  } catch {
    throw new Error(`领取响应不是 JSON：${text.slice(0, 120)}`)
  }
  // ⚠️ 幂等判据是 replayed，不是状态码。
  const replayed = body?.replayed === true
  const amount = Number(body?.benefit?.amount ?? 0) || 0
  return {
    supported: true,
    claimed: replayed !== true && amount > 0,
    amount: replayed === true ? 0 : amount,
    alreadyClaimed: replayed === true,
    message: replayed === true ? '今天已经领过了' : `领取成功 +${amount}`,
  }
}

/** TRAE 签到状态：POST 空体，头部同额度查询。 */
async function fetchTraeCheckinStatus(cred) {
  const response = await fastFetch(`${TRAE_CREDITS_ORIGIN}/trae/api/v2/ug/checkin_credits/status`, {
    method: 'POST',
    headers: traeCreditsHeaders(cred),
    body: '{}',
    signal: AbortSignal.timeout(CREDITS_TIMEOUT_MS),
    // 余额链路对并发敏感，网络层瞬断重试一次通常就过了。
  })
  const text = await response.text()
  if (!response.ok) throw new Error(`上游 ${response.status}：${text.slice(0, 120)}`)
  let body
  try {
    body = JSON.parse(text)
  } catch {
    throw new Error(`签到状态不是 JSON：${text.slice(0, 120)}`)
  }
  const code = Number(body?.code ?? 0)
  if (Number.isFinite(code) && code !== 0) throw new Error(`签到状态错误码 ${code}`)
  return {
    supported: true,
    active: body?.enable === true,
    checkedInToday: body?.checked_in === true,
    streakDays: Number(body?.streak_days ?? 0) || 0,
    dailyCredit: Number(body?.credits ?? 0) || 0,
    totalCredit: Number(body?.total_credits ?? 0) || 0,
  }
}

async function fetchMinimaxCheckinStatus(channel, cred) {
  const zone = localTimezoneId()
  const url = `${minimaxOrigin(channel)}/minimax-cloud/api/v1/signin/status?timezone_id=${encodeURIComponent(zone)}`
  const data = await minimaxRequest(url, cred)
  const days = Array.isArray(data.days) ? data.days : []
  const today = days.find(day => day?.is_today === true) ?? null
  const todayStatus = Number(today?.status ?? 0)
  return {
    supported: true,
    active: true,
    checkedInToday: todayStatus === MINIMAX_SIGNIN_STATUS.claimed,
    streakDays: 0,
    dailyCredit: Number(today?.points ?? 0) || 0,
    totalCredit: 0,
    note: todayStatus === MINIMAX_SIGNIN_STATUS.claimable ? '今日可领取' : '',
  }
}

async function claimTraeCheckin(cred) {
  const response = await fastFetch(`${TRAE_CREDITS_ORIGIN}/trae/api/v2/ug/checkin_credits/claim`, {
    method: 'POST',
    headers: traeCreditsHeaders(cred),
    body: '{}',
    signal: AbortSignal.timeout(CREDITS_TIMEOUT_MS),
    // 余额链路对并发敏感，网络层瞬断重试一次通常就过了。
  })
  const text = await response.text()
  if (!response.ok) throw new Error(`上游 ${response.status}：${text.slice(0, 120)}`)
  let body
  try {
    body = JSON.parse(text)
  } catch {
    throw new Error(`领取响应不是 JSON：${text.slice(0, 120)}`)
  }
  const code = Number(body?.code ?? 0)
  if (Number.isFinite(code) && code !== 0) {
    // 已经签过不是失败，如实告诉用户就好。
    return { claimed: false, credit: 0, note: body?.message || `今日已签到（码 ${code}）` }
  }
  return {
    claimed: true,
    credit: Number(body?.credits ?? body?.credit ?? 0) || 0,
  }
}

async function claimMinimaxCheckin(channel, cred) {
  const zone = localTimezoneId()
  const url = `${minimaxOrigin(channel)}/minimax-cloud/api/v1/signin/claim?timezone_id=${encodeURIComponent(zone)}`
  const data = await minimaxRequest(url, cred, { method: 'POST', body: '{}' })
  const result = Number(data.claim_result ?? 0)
  if (result === MINIMAX_CLAIM_RESULT.alreadyClaimed) {
    return { claimed: false, credit: 0, note: '今日已签到' }
  }
  if (result !== MINIMAX_CLAIM_RESULT.claimed) {
    return { claimed: false, credit: 0, note: '签到响应缺少有效的 claim_result' }
  }
  return { claimed: true, credit: Number(data.points ?? 0) || 0, note: '' }
}

/* ── LobsterAI 每日签到 ──────────────────────────────────────────────────
 *
 * 有道这条的活动不是简单的 /checkin，而是「活动槽 → 活动上下文 → 动作」三步：
 *   1. GET  /api/client-activities/slot?placement=desktop_sidebar&…  → activityCode / configRevision
 *   2. GET  /api/client-activities/{code}/context?configRevision=N   → state.claimedToday / actions[]
 *   3. POST /api/client-activities/{code}/actions/check_in           → 带幂等键，服务端据它去重
 * 第 2 步既当「今天签没签」的状态查询，也是第 3 步的前置校验（actions 里没有
 * check_in 就说明当前不可签，不该硬发）。
 */
const LOBSTERAI_FALLBACK_CLIENT_VERSION = '2026.9.4'
const LOBSTERAI_CLIENT_VERSION_API =
  'https://api-overmind.youdao.com/openapi/get/luna/hardware/lobsterai/prod/update'
const LOBSTERAI_USER_AGENT = 'LobsterAI/0.1.0'

function lobsteraiBaseUrl(channel) {
  return String(channel?.baseUrl ?? 'https://lobsterai-server.youdao.com').replace(/\/+$/, '')
}

function lobsteraiRequestHeaders(cred) {
  return {
    authorization: 'Bearer ' + cred.access_token,
    accept: 'application/json',
    'content-type': 'application/json',
    'user-agent': LOBSTERAI_USER_AGENT,
  }
}

async function lobsteraiRequest(url, cred, init = {}) {
  const response = await fastFetch(url, {
    method: init.method ?? 'GET',
    headers: lobsteraiRequestHeaders(cred),
    ...(init.body === undefined ? {} : { body: init.body }),
    signal: AbortSignal.timeout(CREDITS_TIMEOUT_MS),
    // 余额链路对并发敏感，网络层瞬断重试一次通常就过了。
  })
  const text = await response.text()
  let payload
  try {
    payload = JSON.parse(text)
  } catch {
    throw new Error(
      response.status === 401 || response.status === 403
        ? '凭证已失效（HTTP ' + response.status + '），请重新登录该账号'
        : '上游返回非 JSON（HTTP ' + response.status + '）：' + text.trim().slice(0, 80),
    )
  }
  const code = Number(payload?.code ?? 0)
  if (Number.isFinite(code) && code !== 0) {
    throw new Error(String(payload?.msg || payload?.message || '业务码 ' + code))
  }
  const data = payload?.data
  return typeof data === 'object' && data !== null && !Array.isArray(data) ? data : {}
}

/** 客户端版本：接口取不到就用兜底常量，这一步失败不该挡住签到。 */
async function lobsteraiClientVersion() {
  try {
    const response = await fastFetch(LOBSTERAI_CLIENT_VERSION_API, {
      signal: AbortSignal.timeout(8000),
    })
    const text = await response.text()
    // 这个接口按平台下发下载地址，版本号刻在文件名里（…-2026.11.6-official.exe）。
    const hit = text.match(/(\d{4}\.\d{1,2}\.\d{1,2})/)
    if (hit !== null) return hit[1]
  } catch {
    /* 尽力而为 */
  }
  return LOBSTERAI_FALLBACK_CLIENT_VERSION
}

async function fetchLobsteraiActivity(channel, cred) {
  const clientVersion = await lobsteraiClientVersion()
  const query = new URLSearchParams({
    placement: 'desktop_sidebar',
    clientVersion,
    containerApiVersion: '2',
    platform: 'win32',
  })
  const slot = await lobsteraiRequest(
    lobsteraiBaseUrl(channel) + '/api/client-activities/slot?' + query.toString(),
    cred,
  )
  const activity = slot?.activity ?? {}
  const activityCode = String(activity.activityCode ?? '')
  const configRevision = Number(activity.configRevision ?? 0)
  if (slot?.slotState !== 'available' || activityCode === '') {
    return {
      active: false,
      reason: '当前没有可参与的签到活动（slotState=' + String(slot?.slotState ?? '未知') + '）',
    }
  }
  const context = await lobsteraiRequest(
    lobsteraiBaseUrl(channel) +
      '/api/client-activities/' +
      encodeURIComponent(activityCode) +
      '/context?configRevision=' +
      configRevision,
    cred,
  )
  const actions = Array.isArray(context?.actions) ? context.actions : []
  return {
    active: true,
    activityCode,
    configRevision,
    checkedInToday: context?.state?.claimedToday === true,
    canClaim: actions.includes('check_in'),
  }
}

async function fetchLobsteraiCheckinStatus(channel, cred) {
  const info = await fetchLobsteraiActivity(channel, cred)
  return {
    supported: true,
    active: info.active === true,
    checkedInToday: info.checkedInToday === true,
    streakDays: 0,
    dailyCredit: 0,
    totalCredit: 0,
    note: info.active === true ? '' : String(info.reason ?? ''),
  }
}

async function claimLobsteraiCheckin(channel, cred) {
  const info = await fetchLobsteraiActivity(channel, cred)
  if (info.active !== true) {
    return { claimed: false, credit: 0, note: String(info.reason ?? '当前没有可参与的签到活动') }
  }
  if (info.checkedInToday === true) {
    return { claimed: false, credit: 0, note: '今日已签到' }
  }
  if (info.canClaim !== true) {
    return { claimed: false, credit: 0, note: '当前不可签到' }
  }
  const result = await lobsteraiRequest(
    lobsteraiBaseUrl(channel) +
      '/api/client-activities/' +
      encodeURIComponent(info.activityCode) +
      '/actions/check_in',
    cred,
    {
      method: 'POST',
      body: JSON.stringify({
        configRevision: info.configRevision,
        // 幂等键（对齐官方客户端的 uuid4）：服务端据此去重，重复点击不会双发。
        idempotencyKey: randomUUID(),
        payload: {},
      }),
    },
  )
  const granted = [result?.result?.creditsGranted, result?.result?.rewardCredits, result?.result?.credits]
    .find(value => typeof value === 'number' && Number.isFinite(value))
  const message = typeof result?.result?.message === 'string' ? result.result.message : ''
  return {
    claimed: true,
    credit: typeof granted === 'number' ? granted : 0,
    note: message,
  }
}

/**
 * WorkBuddy 国际版：每日签到。
 *
 * 协议照抄 WorkBuddy-Hub 的 `checkin`：POST <chatBase>/billing/meter/daily-checkin，
 * body 为 `{}`，响应 envelope 里 code === 0 表示成功。非 0 code 是「今日已签」
 * 这类业务消息（不是错误），照实返回给用户看。
 *
 * ⚠️ 国际号签到时上游要求官方客户端先完成「试用激活」，否则 billing 类请求会被拒
 * （WorkBuddy-Hub README 注明）。被拒时错误会原样抛上去显示。
 */
async function claimWorkbuddyCheckin(channel, cred) {
  const claims = stableClaimsOf(cred.access_token)
  const uid = String(claims?.sub ?? cred.uid ?? '')
  const domain = String(cred.domain ?? (String(channel?.id ?? '') === 'buddy' ? 'copilot.tencent.com' : 'www.workbuddy.ai'))
  // 签到端点挂在 chat 域（国内=copilot.tencent.com，国际=workbuddy.ai），不是 billing 域。
  const chatBase = String(channel?.baseUrl ?? 'https://www.workbuddy.ai').replace(/\/+$/, '')

  const headers = {
    authorization: `Bearer ${cred.access_token}`,
    accept: 'application/json',
    'content-type': 'application/json',
    ...(uid !== '' ? { 'x-user-id': uid } : {}),
    ...(domain !== '' ? { 'x-domain': domain } : {}),
  }
  const response = await fetchWithRetry(`${chatBase}/billing/meter/daily-checkin`, {
    method: 'POST',
    headers,
    body: '{}',
    signal: AbortSignal.timeout(CREDITS_TIMEOUT_MS),
  })
  const text = await response.text()
  // ⚠️ 不能只看 HTTP 状态：上游把「今天已签到」这类业务消息放在 **HTTP 400**
  // 的 body 里（code 10001），HTTP 非 2xx 不是传输错误。照 WorkBuddy-Hub 的
  // request()：任何状态都读 body，由下面的 code 判断业务结果。
  // 只有 body 完全不是 JSON 时才当作传输错误抛。
  let payload
  try {
    payload = JSON.parse(text)
  } catch {
    throw new Error(`上游 ${response.status}：${text.slice(0, 120)}`)
  }
  const code = Number(payload?.code ?? 0)
  if (Number.isFinite(code) && code !== 0) {
    // 已签到/活动未开等业务消息：如实转述，不是失败。
    return { claimed: false, credit: 0, note: payload?.msg || `今日已签到（码 ${code}）` }
  }
  return { claimed: true, credit: Number(payload?.data?.credit ?? 0) || 0 }
}

/** 按渠道挑一条签到/领取路径。返回 {claimed, credit, note}。 */
async function claimCredits(channel, secret) {
  const cred = parseSecret(secret)
  if (channel.id === 'trae') return claimTraeCheckin(cred)
  if (channel.id === 'qoder' || channel.id === 'qodercn') return claimQoderCheckin(channel, cred)
  if (channel.id === 'loomy') return claimLoomyCheckin(channel, cred)
  if (channel.id === 'minimax') return claimMinimaxCheckin(channel, cred)
  if (channel.id === 'lobsterai') return claimLobsteraiCheckin(channel, cred)
  if (channel.id === 'buddy' || channel.id === 'workbuddy') return claimWorkbuddyCheckin(channel, cred)
  throw new Error(`${channel.name} 还没有接入一键领积分`)
}

/** 按渠道挑一条签到状态查询路径。 */
async function checkinStatus(channel, secret) {
  const cred = parseSecret(secret)
  if (channel.id === 'trae') return fetchTraeCheckinStatus(cred)
  if (channel.id === 'qoder' || channel.id === 'qodercn') return fetchQoderCheckinStatus(channel, cred)
  if (channel.id === 'loomy') return fetchLoomyCheckinStatus(channel, cred)
  if (channel.id === 'minimax') return fetchMinimaxCheckinStatus(channel, cred)
  if (channel.id === 'lobsterai') return fetchLobsteraiCheckinStatus(channel, cred)
  throw new Error(`${channel.name} 没有独立的签到状态接口`)
}

/** 按渠道挑一条余额查询路径。 */
/**
 * 从凭证里读过期时间（毫秒时间戳），读不到返回 0。
 *
 * 支持几种常见写法：`expires_at` 可能是毫秒数、秒数或字符串；
 * 退而求其次解 JWT 的 exp。MiniMax 这类不透明 token 只能靠 expires_at。
 */
/**
 * 把过期时间戳排成人话。
 *
 * 只在「已经过期」时调用，所以说法统一是「几点」而不是「还剩几天」。
 * 用本地时区（toLocaleString 受容器 TZ 影响），与界面上其它时间一致。
 */
function formatExpiry(ms) {
  const value = Number(ms)
  if (!Number.isFinite(value) || value <= 0) return '未知时间'
  try {
    return new Date(value).toLocaleString('zh-CN', { hour12: false })
  } catch {
    return new Date(value).toISOString()
  }
}

/**
 * 从一条登录凭证里解出到期时间（毫秒）。找不到 / 非法 → 0。
 *
 * 凭证可能以两种形态存进来：
 *   · JSON 对象：{ access_token, refresh_token, expires_at? } 或 { access_token: 'eyJ...' }
 *   · 裸 token / 裸 JWT：secret 本身就是 "eyJhbGc...xxx.yyy.zzz"
 *
 * 解析顺序：
 *   ① JSON 里的 expires_at / expiresAt / expire_at / expireAt 字段（秒/毫秒都认）；
 *   ② JWT 的 exp（无论 token 藏在 access_token 里，还是 secret 本身就是裸 JWT）。
 * 解不开一律返回 0 —— 但注意 0 的语义是「不知道何时到期」，不是「永远有效」，
 * 调用方要自己斟酌（本插件之前把 0 当「不过期」，见各调用点注释）。
 */
function credentialExpiryOf(secret) {
  let bag = null
  if (typeof secret === 'string') {
    try {
      bag = JSON.parse(secret)
    } catch {
      // 不是 JSON —— 可能是裸 token / 裸 JWT，下面直接当 token 解。
      bag = null
    }
  }
  if (bag !== null && typeof bag === 'object' && !Array.isArray(bag)) {
    for (const key of ['expires_at', 'expiresAt', 'expire_at', 'expireAt']) {
      const raw = bag[key]
      const value = Number(raw)
      if (!Number.isFinite(value) || value <= 0) continue
      // 小于 1e12 的是秒级，换算成毫秒。
      return value < 1e12 ? value * 1000 : value
    }
  }

  // JWT 兜底：token 可能在 JSON 的 access_token 里，也可能 secret 本身就是裸 JWT。
  const candidates =
    typeof secret !== 'string'
      ? []
      : bag !== null && typeof bag === 'object' && typeof bag.access_token === 'string'
        ? [bag.access_token, secret]
        : [secret]
  for (const token of candidates) {
    if (typeof token !== 'string' || token.split('.').length !== 3) continue
    try {
      const payload = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'))
      const exp = Number(payload?.exp)
      if (Number.isFinite(exp) && exp > 0) return exp * 1000
    } catch {
      /* 解不开就当没有 */
    }
  }
  return 0
}

/** 豆包积分余额：POST 积分面板接口，取 data.credit_info.total_credit_num。 */
async function fetchDoubaoCredits(cred) {
  const pc = parseDoubaoCookie(cred)
  if (!pc.ok) throw new Error('豆包 Cookie 缺字段: ' + pc.missing.join(', '))
  const query = doubaoBuildQuery(pc.deviceId, pc.webId)
  const url = `https://www.doubao.com/commerce/benefit_supply/credit/get_credit_num_optional_tasks?${query}`
  const response = await fastFetch(url, {
    method: 'POST',
    headers: { ...doubaoHeaders(pc.cookieHeader), accept: 'application/json, text/plain, */*' },
    body: JSON.stringify({ need_tasks: true }),
    timeoutMs: 20000,
  })
  const text = await response.text()
  if (!response.ok) throw new Error(`豆包积分 HTTP ${response.status}: ${text.slice(0, 120)}`)
  let payload
  try { payload = JSON.parse(text) } catch { throw new Error('豆包积分响应不是 JSON') }
  const code = payload?.code
  if (code !== undefined && code !== null && Number(code) !== 0) {
    throw new Error(`豆包积分报错 ${code}: ${payload?.msg ?? payload?.message ?? ''}`)
  }
  const data = payload?.data ?? {}
  const total = Number(data?.credit_info?.total_credit_num ?? 0)
  const pending = Number(data?.pending_task_cnt ?? 0)
  return {
    supported: true,
    total,
    used: 0,
    remaining: total,
    unit: '积分',
    pendingTasks: pending,
    packages: pending > 0 ? [{ name: `待领取积分任务 ×${pending}`, limit: 0, count: pending }] : [],
  }
}

async function fetchCredits(channel, secret) {
  const cred = parseSecret(secret)
  if (channel.id === 'trae') return fetchTraeCredits(cred)
  if (channel.id === 'doubao') return fetchDoubaoCredits(cred)
  if (channel.id === 'lobsterai') return fetchLobsteraiCredits(channel, cred)
  if (channel.id === 'minimax') return fetchMinimaxCredits(channel, cred)
  if (channel.id === 'loomy') return fetchLoomyCredits(channel, cred)
  if (channel.id === 'raccoon') return fetchRaccoonCredits(channel, cred)
  if (channel.id === 'qoder' || channel.id === 'qodercn') return fetchQoderCredits(channel, cred)
  if (channel.id === 'buddy' || channel.id === 'workbuddy') return fetchWorkbuddyCredits(channel, cred)
  const reason = CREDITS_UNSUPPORTED[channel.id] ?? '该渠道还没有余额接口'
  return { supported: false, note: `暂不支持余额查询：${reason}` }
}

/** 按渠道挑一条拉取路径。 */
/**
 * 拉取上游模型清单，连能力一起带回来。
 *
 * 返回 { models: string[], caps: { [id]: {vision,cost,contextWindow} } }。
 * 只认 id 的地方（老调用点）用 .models 就够，能力缺失也不影响。
 */
/**
 * Raccoon：模型藏在 data.categories[].models[] 里，不是平铺数组。
 *
 * 每个模型带 display_description 和 tags，能看到能力提示。
 * 只收 visible !== false 的（客户端把内部路由模型标成 visible:false）。
 */
async function discoverRaccoonModels(channel, cred) {
  const response = await fastFetch(`${channel.baseUrl}/api/web/llm/v2/model_catalog`, {
    headers: {
      authorization: `Bearer ${cred.access_token}`,
      accept: 'application/json',
      'x-org-code': '',
      'x-raccoon-language': 'zh',
      ...(channel.modelsHeaders ?? {}),
    },
    timeoutMs: 20000,
  })
  if (response.ok !== true) throw new Error(`上游 ${response.status}`)
  const json = await response.json()
  const categories = json?.data?.categories
  if (!Array.isArray(categories)) throw new Error('响应里没有 categories')
  const models = []
  const caps = {}
  for (const category of categories) {
    const list = category?.models
    if (!Array.isArray(list)) continue
    for (const row of list) {
      const id = String(row?.model_name ?? row?.name ?? '')
      if (id === '') continue
      if (row?.visible === false) continue
      if (models.includes(id)) continue
      models.push(id)
    }
  }
  return { models, caps }
}

/**
 * WorkBuddy 国际版（GLOBAL）：拉取模型清单。
 *
 * 之前走 discoverGenericModels 只带 Bearer 头，网关直接 400 code:12403
 * 「check ua, get coding copilot version error」—— 它校验客户端 UA，没有
 * 就拒。头集照抄 WorkBuddy-Hub（GLOBAL ChatIdentity）：
 *   User-Agent: WorkBuddy/5.5.2
 *   Origin / Referer / X-Requested-With: XMLHttpRequest / X-Product: SaaS
 * 实测这组头稳定返回 200（21.5KB 完整配置）。
 *
 * 响应是产品配置（product-schema）：`data.agents[]` 里的 cli agent 声明了
 * 可用模型 id 顺序（cli models），`data.models[]` 是每个模型带能力字段的
 * 明细（credits 倍率 / maxInputTokens / supportsImages …）。解析照抄
 * WorkBuddy-Hub 的 parseModels：先按 cli agent 列表定序，再从明细表里
 * 补能力（能力来源是明细，不是 cli 列表）。
 *
 * credits 字段是字符串倍率（如 "x0.15"），这里的 cost 语义与其它渠道一致：
 * 单价越高 cost 越大（decorateModelName 会把「×N」拼进名字）。
 */
async function discoverWorkbuddyModels(channel, cred) {
  const claims = stableClaimsOf(cred.access_token)
  const uid = String(claims?.sub ?? cred.uid ?? '')
  // 国内版：catalog 的 Origin/Referer 用 billing 域（www.codebuddy.cn），
  // UA 用 CN 客户端串；国际版用自身 baseUrl + 官方 UA。实测两版都只认这套。
  const billingOrigin = String(channel?.billingOrigin ?? channel?.baseUrl ?? 'https://www.workbuddy.ai').replace(/\/+$/, '')
  const cn = String(channel?.id ?? '') === 'buddy'
  const userAgent = cn
    ? 'WorkBuddy/5.6.2 WorkBuddy/5.6.2 CLI/2.63.2'
    : 'WorkBuddy/5.5.2'
  const apiOrigin = String(channel?.baseUrl ?? 'https://www.workbuddy.ai').replace(/\/+$/, '')
  const response = await fastFetch(`${apiOrigin}/v3/config`, {
    headers: {
      authorization: `Bearer ${cred.access_token}`,
      accept: 'application/json',
      origin: billingOrigin,
      referer: `${billingOrigin}/`,
      'x-requested-with': 'XMLHttpRequest',
      'x-product': 'SaaS',
      'user-agent': userAgent,
      ...(uid !== '' ? { 'x-user-id': uid } : {}),
    },
    timeoutMs: 20000,
  })
  if (response.ok !== true) throw new Error(`上游 ${response.status}`)
  const json = await response.json()
  const code = Number(json?.code ?? 0)
  if (Number.isFinite(code) && code !== 0) {
    throw new Error(json?.msg || `catalog refused（码 ${code}）`)
  }
  const data = json?.data ?? {}
  const agents = Array.isArray(data?.agents) ? data.agents : []
  const rawModels = Array.isArray(data?.models) ? data.models : []

  // cli agent 声明可用模型清单（顺序即展示顺序）。
  let cliIds = []
  for (const agent of agents) {
    if (agent === null || typeof agent !== 'object') continue
    if (String(agent.name ?? '') !== 'cli') continue
    const list = Array.isArray(agent.models) ? agent.models : []
    cliIds = list.map(id => String(id)).filter(Boolean)
    break
  }

  // 明细表：id → 能力。照 WorkBuddy-Hub parseModels 的过滤规则
  // （disabled 跳过、maxInputTokens/maxOutputTokens 必须 > 0）。
  const byId = new Map()
  for (const row of rawModels) {
    if (row === null || typeof row !== 'object') continue
    const id = String(row.id ?? '')
    if (id === '' || row.disabled === true) continue
    const input = Number(row.maxInputTokens ?? 0)
    const output = Number(row.maxOutputTokens ?? 0)
    if (!(input > 0) || !(output > 0)) continue
    const caps = {}
    // 视觉：supportsImages 且未禁用多模态；默认 false，宁缺毋滥。
    if (row.supportsImages === true && row.disabledMultimodal !== true) caps.vision = true
    // 单价：credits 是 "x0.15" 这种字符串倍率，解析成数字。
    const credits = parseCreditMultiplier(row.credits)
    if (credits !== undefined && Number.isFinite(credits)) caps.cost = credits
    // 上下文：contextWindow.defaultLength 优先，退回 maxInputTokens。
    const window = row.contextWindow
    const defaultLength = Number(window?.defaultLength ?? 0)
    caps.contextWindow = defaultLength > 0 ? defaultLength : input
    byId.set(id, caps)
  }

  // 优先 cli 清单序；cli 缺失才退回明细表的所有 id。
  const ordered = cliIds.length > 0 ? cliIds : [...byId.keys()]
  const models = ordered.filter(id => byId.has(id))
  if (models.length === 0) throw new Error('catalog 里没有可用模型')
  const caps = {}
  for (const id of models) caps[id] = byId.get(id)
  return { models, caps }
}

/**
 * MiniMax Code：`GET /mavis/api/v1/models`，返回 Vercel AI SDK 的 models.json
 * 格式（providers[].config.models 是 Map：key=模型 id，value=能力对象）。
 *
 * 实测（2026-11-18，Bearer 认证）：
 *   MiniMax-M3        → ctx 512000 / out 128000，input [text,image,video]（视觉）
 *   MiniMax-M3.1-Flash→ 同上
 * 另带 variants（none-thinking / thinking）与 context_window_options。
 * 对话时模型 id 直接用这个 key；能力只收 vision / contextWindow。
 */
async function discoverMinimaxModels(channel, cred) {
  const baseUrl = String(channel?.baseUrl ?? 'https://agent.minimax.cn').replace(/\/+$/, '')
  const response = await fastFetch(`${baseUrl}/mavis/api/v1/models`, {
    headers: {
      accept: 'application/json',
      // 实测：MiniMax 的模型接口用 Bearer（不是 x-api-key），401 vs 200。
      authorization: `Bearer ${cred.access_token ?? ''}`,
      ...(channel.modelsHeaders ?? {}),
    },
    timeoutMs: 20000,
  })
  if (response.ok !== true) throw new Error(`上游 ${response.status}`)
  const json = await response.json()

  // 兼容两种信封：平台包一层 data，或直接就是 models.json。
  const data = json?.data && typeof json.data === 'object' ? json.data : json
  const providers = Array.isArray(data?.providers) ? data.providers : []
  const byId = new Map()
  for (const provider of providers) {
    const modelsMap = provider?.config?.models
    if (modelsMap === null || typeof modelsMap !== 'object') continue
    for (const [id, model] of Object.entries(modelsMap)) {
      if (model === null || typeof model !== 'object') continue
      const caps = {}
      // 视觉：input 同时含 image（MiniMax 还标了 video，这里只认 image）。
      const input = Array.isArray(model?.modalities?.input) ? model.modalities.input : []
      if (input.includes('image')) caps.vision = true
      // 上下文：limit.context 优先，退回 context_window_options 里最大的。
      const limitCtx = Number(model?.limit?.context ?? 0)
      const ctxOptions = Array.isArray(model?.context_window_options) ? model.context_window_options : []
      const maxOpt = ctxOptions
        .map(Number)
        .filter(n => Number.isFinite(n) && n > 0)
        .reduce((a, b) => Math.max(a, b), 0)
      const ctx = limitCtx > 0 ? limitCtx : maxOpt > 0 ? maxOpt : 0
      if (ctx > 0) caps.contextWindow = ctx
      // 推理：有 variants 且含 thinking 相关 key。
      const variants = model?.variants
      if (variants !== null && typeof variants === 'object') {
        caps.reasoning = Object.keys(variants).some(k => k.toLowerCase().includes('think'))
      }
      byId.set(String(id).trim(), caps)
    }
  }
  if (byId.size === 0) throw new Error('model catalog 里没有可用模型')

  // 清单顺序：接口顺序即展示顺序；caps 只保留清单里的。
  const models = [...byId.keys()]
  const caps = {}
  for (const model of models) caps[model] = byId.get(model)
  return { models, caps }
}

async function discoverModelsWithCaps(channel, secret) {
  const cred = parseSecret(secret)
  // 豆包用 Cookie 凭证（没有 access_token 字段），单独放行
  if (cred.access_token === '' && channel.id !== 'doubao' && channel.id !== 'mcloud') return { models: [], caps: {} }
  if (channel.id === 'trae') return discoverTraeModels(channel, cred)
  if (channel.id === 'lobsterai') return discoverLobsteraiModels(channel, cred)
  if (channel.id === 'qodercn') return discoverQoderCnModels(channel, cred)
  if (channel.id === 'doubao') return discoverDoubaoModels(channel, cred)
  if (channel.id === 'mcloud') return discoverMcloudModels(channel, cred)
  if (channel.id === 'raccoon') return discoverRaccoonModels(channel, cred)
  if (channel.id === 'buddy' || channel.id === 'workbuddy') return discoverWorkbuddyModels(channel, cred)
  if (channel.id === 'minimax') return discoverMinimaxModels(channel, cred)
  const models = await discoverGenericModels(channel, cred.access_token)
  return { models, caps: {} }
}

async function discoverModels(channel, secret) {
  const { models } = await discoverModelsWithCaps(channel, secret)
  return models
}

/* ── 上游额度状态 ────────────────────────────────────────────────────────
 *
 * 有些渠道有「每日免费额度」，用完会一直 429，直到 retry-after 到期。
 * 用户点进卡片才发现「今天用不了」，体验很差。这里把出过额度的渠道记下来，
 * 界面上直接显示「约 X 小时后恢复」。
 *
 * 状态存在 store 里（quotaUntil：channelId → 到期时间戳），重启不丢。
 */

/** 从上游错误响应里挖出额度信息；不是额度错误就返回 null。 */
function parseQuotaError(status, body, headers, now) {
  const text = String(body ?? '')
  const isQuota =
    status === 429 ||
    /FreeUsageLimitError|usage limit reached|quota exceeded|rate.?limit/i.test(text) ||
    // LobsterAI 之类在 HTTP 200 里塞 `accountAccess.state:"TEMP_RESTRICTED"`。
    /TEMP_RESTRICTED|temporarily restricted/i.test(text)
  if (isQuota !== true) return null

  // 恢复时间优先从这些地方取，精度从高到低：
  //   ① SSE error 帧里的 restrictedUntil（LobsterAI 会给精确到分的时间）
  //   ② retry-after：可能是秒数，也可能是 HTTP 日期
  let untilMs = 0

  const restrictedMatch = text.match(/restrictedUntil\s*[::"]+\s*"?([A-Za-z0-9:.TZ+\-]{10,})"?/i)
  if (restrictedMatch) {
    const parsed = Date.parse(restrictedMatch[1])
    if (Number.isFinite(parsed)) untilMs = parsed
  }

  if (untilMs === 0) {
    const raw = typeof headers?.get === 'function' ? headers.get('retry-after') : headers?.['retry-after']
    if (raw !== undefined && raw !== null && String(raw).trim() !== '') {
      const seconds = Number(String(raw).trim())
      if (Number.isFinite(seconds) && seconds > 0) untilMs = now + seconds * 1000
      else {
        const parsed = Date.parse(String(raw))
        if (Number.isFinite(parsed)) untilMs = parsed
      }
    }
  }

  // 都没有就按一小时兜底，别把渠道永久标成不可用。
  if (untilMs === 0) untilMs = now + 60 * 60 * 1000
  /**
   * 'restricted' 和 'quota' 要分开：前者是账号被上游限制（额度还在，
   * 典型是 LobsterAI 的 TEMP_RESTRICTED），后者才是今天的额度真用完了。
   * 文案不同，别混。
   */
  const restricted = /TEMP_RESTRICTED|temporarily restricted|accountAccess/i.test(text)
  return { untilMs, reason: text.slice(0, 200), kind: restricted ? 'restricted' : 'quota' }
}

/* ── 对话失败记录 ────────────────────────────────────────────────────────
 *
 * 对话失败只体现在界面上那一句话里，事后没法回溯。这里把请求要点记到
 * <插件目录>/chat-failures.json（只留最近 5 条），排查时直接读文件。
 * 绝不记录令牌本身，只记形状。
 */

const CHAT_FAILURE_FILE = 'chat-failures.json'

function credentialShape(cred) {
  if (cred === null || typeof cred !== 'object') return String(typeof cred)
  const token = String(cred.access_token ?? '')
  return {
    keys: Object.keys(cred).filter(k => k !== 'raw').join(','),
    tokenLength: token.length,
    tokenPrefix: token.slice(0, 6) + (token.length > 6 ? '…' : ''),
    hasUid: typeof cred.uid === 'string' && cred.uid !== '',
    hasMachineId: typeof cred.machine_id === 'string' && cred.machine_id !== '',
    hasDeviceId: typeof cred.device_id === 'string' && cred.device_id !== '',
  }
}

function recordChatFailure(detail) {
  try {
    if (PLUGIN_DIR === '') return
    const target = path.join(PLUGIN_DIR, CHAT_FAILURE_FILE)
    let list = []
    try {
      const raw = JSON.parse(fs.readFileSync(target, 'utf8'))
      if (Array.isArray(raw)) list = raw
    } catch {
      /* 还没有文件 */
    }
    list.push({ at: new Date().toISOString(), ...detail })
    while (list.length > 5) list.shift()
    fs.writeFileSync(target, JSON.stringify(list, null, 2), 'utf8')
  } catch {
    /* 记录失败绝不影响对话主流程 */
  }
}

/* ── TRAE 全链路探针 ────────────────────────────────────────────────────
 *
 * 目的只有一个：把「上游到底发了什么」和「我交给内核什么」并排存下来。
 * 排查时不需要猜 —— 打开 trace 目录就能看出是上游没给工具调用，
 * 还是解析器把工具调用弄丢了。
 *
 * 每轮对话落一组文件到 trae-trace/：
 *   <id>-1-incoming.json  内核传进来的原始请求（工具清单 + 消息块类型）
 *   <id>-2-request.json   实际发往上游的完整 body（SOLO 方言，已转换）
 *   <id>-3-raw.sse        上游原始 SSE 字节，一字不改
 *   <id>-4-chunks.jsonl   解析器交给内核的每个 chunk
 *   <id>-5-summary.json   对照结论：上游给了几次工具调用 / 我交出去几次
 */

const TRACE_DIR_NAME = 'trae-trace'
const TRACE_KEEP = 10
const TRACE_RAW_CAP = 3 * 1024 * 1024
const TRACE_CHUNK_CAP = 3000

let traceSeq = 0

function traceDir() {
  if (PLUGIN_DIR === '') return ''
  return path.join(PLUGIN_DIR, TRACE_DIR_NAME)
}

function createTraeTrace({ model, channelId }) {
  const dir = traceDir()
  if (dir === '') return null
  try {
    fs.mkdirSync(dir, { recursive: true })
  } catch {
    return null
  }
  traceSeq += 1
  const id = String(Date.now()) + '-' + String(traceSeq)
  const rec = {
    id,
    dir,
    at: new Date().toISOString(),
    model,
    channelId,
    rawParts: [],
    rawBytes: 0,
    rawTruncated: false,
    chunks: [],
    chunkLimited: false,
    incoming: null,
    request: null,
    finished: false,
  }

  /* 只留最近 TRACE_KEEP 组，免得目录无限长。 */
  try {
    const names = fs.readdirSync(dir).filter(n => n.includes('-1-incoming.json'))
    if (names.length > TRACE_KEEP) {
      const oldIds = names
        .map(n => n.replace('-1-incoming.json', ''))
        .sort()
        .slice(0, names.length - TRACE_KEEP)
      for (const oldId of oldIds) {
        for (const suffix of ['-1-incoming.json', '-2-request.json', '-3-raw.sse', '-4-chunks.jsonl', '-5-summary.json']) {
          try {
            fs.unlinkSync(path.join(dir, oldId + suffix))
          } catch {
            /* 不存在就算 */
          }
        }
      }
    }
  } catch {
    /* 清理失败不影响记录 */
  }

  const write = (suffix, text) => {
    try {
      fs.writeFileSync(path.join(dir, id + suffix), text, 'utf8')
    } catch {
      /* 落盘失败不影响对话 */
    }
  }

  return {
    id,
    /** 内核传进来的原始形状 —— 判断「内核有没有把工具结果喂回来」靠它。 */
    incoming(payload) {
      rec.incoming = payload
      write('-1-incoming.json', JSON.stringify(payload, null, 1))
    },
    /** 实际发给上游的 body。 */
    body(body) {
      rec.request = body
      write('-2-request.json', JSON.stringify(body, null, 1))
    },
    /** 上游原始字节，不解析、不改动。 */
    raw(text) {
      if (typeof text !== 'string' || text === '') return
      if (rec.rawTruncated) return
      rec.rawBytes += text.length
      if (rec.rawBytes > TRACE_RAW_CAP) {
        rec.rawTruncated = true
        rec.rawParts.push('\n<<<TRUNCATED>>>\n')
        return
      }
      rec.rawParts.push(text)
    },
    /** 解析器交给内核的 chunk。 */
    chunk(chunk) {
      // FULL_CHUNK_TRACE: 完整记录，含 block-start / block-end
      if (rec.chunks.length >= TRACE_CHUNK_CAP) {
        rec.chunkLimited = true
        return
      }
      try {
        rec.chunks.push(chunk)
        const f = path.join(rec.dir, rec.id + '-4-chunks.jsonl')
        fs.appendFileSync(f, JSON.stringify(chunk) + '\n', 'utf8')
      } catch {
        /* 忽略 */
      }
    },
    /** 收尾：对照上游和本地，给出结论。 */
    end(extra) {
      if (rec.finished) return
      rec.finished = true
      try {
        const rawText = rec.rawParts.join('')
        write('-3-raw.sse', rawText)

        const rawFrames = []
        for (const line of rawText.split('\n')) {
          const l = line.trim()
          if (l.startsWith('data:')) {
            const payload = l.slice(5).trim()
            if (payload !== '' && payload !== '[DONE]') {
              try {
                rawFrames.push(JSON.parse(payload))
              } catch {
                /* 非 JSON 帧（例如 metadata 之外的东西） */
              }
            }
          }
        }
        const upstreamToolFrames = rawFrames.filter(f => Array.isArray(f.tool_calls) && f.tool_calls.length > 0)
        const upstreamFinish = rawFrames.filter(f => typeof f.finish_reason === 'string').map(f => f.finish_reason)

        const emittedToolEnds = rec.chunks.filter(c => c?.type === 'block-end' && c?.block?.type === 'tool-call')
        const emittedText = rec.chunks.filter(c => c?.type === 'text-delta').map(c => c.text ?? '').join('')
        const finishes = rec.chunks.filter(c => c?.type === 'finish')

        const msg = rec.request?.messages ?? []
        const summary = {
          at: rec.at,
          traceId: rec.id,
          model: rec.model,
          channelId: rec.channelId,
          verdict: (() => {
            if (upstreamToolFrames.length > 0 && emittedToolEnds.length > 0) return '两者都有工具调用 —— 正常'
            if (upstreamToolFrames.length > 0 && emittedToolEnds.length === 0) return '上游给了工具调用，解析器丢了 —— 是解析的锅'
            if (upstreamToolFrames.length === 0 && emittedToolEnds.length === 0) return '上游没给工具调用 —— 不是解析的锅'
            return '解析器凭空多出工具调用 —— 解析有 bug'
          })(),
          upstream: {
            rawBytes: rec.rawBytes,
            truncated: rec.rawTruncated,
            frameCount: rawFrames.length,
            toolCallFrames: upstreamToolFrames.length,
            toolNames: upstreamToolFrames.flatMap(f => f.tool_calls.map(c => c.function_call?.name ?? c.function?.name ?? '')).filter(Boolean),
            finishReasons: upstreamFinish,
          },
          emitted: {
            chunkCount: rec.chunks.length,
            chunkLimited: rec.chunkLimited,
            toolCallEnds: emittedToolEnds.length,
            toolCalls: emittedToolEnds.map(c => ({ name: c.block?.name, id: c.block?.id, argsLen: String(c.block?.arguments ?? '').length })),
            textLen: emittedText.length,
            textHead: emittedText.slice(0, 300),
            finishes: finishes.map(f => f.reason?.kind ?? f.reason),
          },
          request: {
            toolCount: Array.isArray(rec.request?.tools) ? rec.request.tools.length : 0,
            messageCount: msg.length,
            roles: msg.map(m => m.role),
            hasToolRole: msg.some(m => m.role === 'tool'),
            assistantWithToolCalls: msg.filter(m => Array.isArray(m.tool_calls) && m.tool_calls.length > 0).length,
            bodyBytes: rec.request ? JSON.stringify(rec.request).length : 0,
          },
          incoming: rec.incoming,
          ...extra,
        }
        write('-5-summary.json', JSON.stringify(summary, null, 1))

        // 一行日志，方便不解包也知道结果
        try {
          fs.appendFileSync(
            path.join(rec.dir, 'trace.log'),
            rec.at + ' ' + rec.id + ' | ' + summary.verdict +
              ' | 上游工具帧=' + summary.upstream.toolCallFrames +
              ' 交出工具=' + summary.emitted.toolCallEnds +
              ' | 工具数=' + summary.request.toolCount +
              ' | 消息=' + summary.request.messageCount +
              ' | 有tool结果=' + summary.request.hasToolRole +
              '\n',
            'utf8',
          )
        } catch {
          /* 忽略 */
        }
      } catch {
        /* 记录失败不影响对话 */
      }
    },
  }
}

/** 请求快照：出问题时能看出「内核到底给了什么」，而不是靠猜。 */
function recordTraeRequest(detail) {
  try {
    if (PLUGIN_DIR === '') return
    const target = path.join(PLUGIN_DIR, 'trae-requests.json')
    let list = []
    try {
      const raw = JSON.parse(fs.readFileSync(target, 'utf8'))
      if (Array.isArray(raw)) list = raw
    } catch {
      /* 还没有文件 */
    }
    list.push({ at: new Date().toISOString(), ...detail })
    while (list.length > 6) list.shift()
    fs.writeFileSync(target, JSON.stringify(list, null, 2), 'utf8')
  } catch {
    /* 记录失败不影响对话 */
  }
}

/* ── TRAE 对话协议 ──────────────────────────────────────────────────────
 *
 * 不是 OpenAI 协议，是一个叫 SOLO 的私有格式：
 *   端点  POST {agentHost}/api/agent/v3/llm_utils_chat
 *   鉴权  Authorization: Cloud-IDE-JWT <token> + x-cloudide-token/x-ide-token/x-uid
 *   请求体  OpenAI 风格的消息，但每个 content 要包成 [{type:"text",text}]，
 *          assistant 的 tool_calls 里 function 要改名 function_call，
 *          并且顶层要有 config_name 与 function
 *   响应  自定义 SSE：event:output / token_usage / done / error
 */

const TRAE_APP_ID = '6eefa01c-1036-4c7e-9ca5-d891f63bfcd8'
/* 以下常量逐条取自 TraeWork2API 0.4.53 的 TraeUpstream.smali，别凭印象改：
 *   IDE_VERSION/UA      —— TraeAuthApi.IDE_VERSION = "0.1.43"
 *   IDE_VERSION_CODE    —— solo() 里 X-Ide-Version-Code 硬编码 "20260716"
 *   FUNCTION            —— prepareBody() 无条件写 function="solo_work_remote"
 *                          （solo_work_lite 对新模型会 4001 param is invalid）
 *   DEVICE_BRAND / OS   —— solo() 里 X-Device-Brand="83DG" / X-OS-Version="Windows 11 Pro"
 *                          / X-Device-Type="windows"
 */
const TRAE_IDE_VERSION = '0.1.43'
const TRAE_IDE_VERSION_CODE = '20260716'
const TRAE_USER_AGENT = 'Trae/0.1.43'
const TRAE_FUNCTION = 'solo_work_remote'
const TRAE_DEVICE_BRAND = '83DG'
const TRAE_DEVICE_TYPE = 'windows'
const TRAE_OS_VERSION = 'Windows 11 Pro'
/** 上游没给 model 时的默认值（TraeUpstream.DEFAULT_MODE）。 */
const TRAE_DEFAULT_MODEL = 'DeepSeek-V4-Flash'
/** 合法 config_name 形状（TraeUpstream.MODEL_ID_RE），不合法的回落默认。 */
const TRAE_MODEL_ID_RE = /^[A-Za-z0-9._-]{1,64}$/
/** 上游静默这么久就当它挂了。没有这个，卡住的请求会一直挂着，看着像「莫名中断」。 */
const TRAE_IDLE_TIMEOUT_MS = 180000

/**
 * SOLO 请求头 —— 顺序与取值照抄 TraeUpstream.solo()（smali 里 put 的插入序）。
 *
 * 两个不能省的：`x-uid` 缺失时上游接受连接但不回任何数据（表现为请求挂死），
 * `x-device-id` 必须是**从 uid 派生**的值（见 traeSeededStream('devid')），
 * 随手编一个会被风控挡回来。
 */
function traeHeaders(cred, stream) {
  const token = cred.access_token
  return {
    accept: stream ? 'text/event-stream' : 'application/json',
    'content-type': 'application/json',
    'user-agent': TRAE_USER_AGENT,
    authorization: `Cloud-IDE-JWT ${token}`,
    'x-cloudide-token': token,
    'x-ide-token': token,
    'x-uid': String(cred.uid ?? ''),
    'x-device-id': traeDeviceIdOf(cred),
    'x-app-id': TRAE_APP_ID,
    'x-app-version': 'default',
    'x-ide-version': TRAE_IDE_VERSION,
    'x-ide-version-code': TRAE_IDE_VERSION_CODE,
    'x-app-version-code': TRAE_IDE_VERSION_CODE,
    'x-ide-version-type': 'stable',
    'x-device-type': TRAE_DEVICE_TYPE,
    'x-os-version': TRAE_OS_VERSION,
    'x-device-brand': TRAE_DEVICE_BRAND,
    'request-traffic-type': 'prod',
    ...(cred.machine_id ? { 'x-machine-id': String(cred.machine_id) } : {}),
  }
}

/**
 * 取该凭证该用的 device id：凭证自带（32 位 hex 或 15 位数字都收）就原样用，
 * 否则按上游规则从 uid 派生。
 *
 * 上游设备指纹是 deterministic 的（TraeUpstream.deviceIdFor：SHA256("devid:"+uid)
 * 取前 15 字节、每字节 %10 → 15 位数字）。凭证里没有 device_id 时，
 * 编一个随机数等于每次都是一台「新设备」，容易触发风控。
 */
function traeDeviceIdOf(cred) {
  const own = String(cred?.device_id ?? '').trim()
  if (own !== '') return own
  const uid = String(cred?.uid ?? '')
  if (uid === '') return ''
  return traeSeededStream(uid, 'devid', 15).map(byte => String(byte % 10)).join('')
}

/** OpenAI 风格消息 → SOLO 消息。 */
function toSoloMessage(message) {
  const out = { ...message }
  if (out.role === 'assistant' && Array.isArray(out.tool_calls)) {
    out.tool_calls = out.tool_calls.map(call => {
      const next = { ...call }
      if (next.function) {
        next.function_call = next.function
        delete next.function
      }
      return next
    })
  }
  if (typeof out.content === 'string') out.content = [{ type: 'text', text: out.content }]
  return out
}

/**
 * SOLO 的 tools 方言。
 *
 * 两个与服务端 Go 结构体强绑定的点，别按 OpenAI 的习惯想当然：
 *   1. `function.parameters` 必须是 **JSON 字符串**，发对象会得到
 *      `cannot unmarshal object into Go struct field …parameters of type string`；
 *   2. `tool_choice` 不接受对象形式，只认 "auto" / "required" / 具体函数名。
 */
function normalizeSoloTools(body) {
  const raw = body.tools
  if (!Array.isArray(raw) || raw.length === 0) return
  const kept = []
  for (const item of raw) {
    if (item === null || typeof item !== 'object') continue
    const fn = item.function
    if (fn === undefined) continue
    if (fn.parameters !== null && typeof fn.parameters === 'object') {
      fn.parameters = JSON.stringify(fn.parameters)
    }
    kept.push(item)
  }
  if (kept.length > 0) body.tools = kept
  else delete body.tools
}

function normalizeSoloToolChoice(body) {
  const choice = body.tool_choice
  if (choice === undefined) return
  const suppress = () => {
    delete body.tools
    delete body.functions
  }
  if (typeof choice === 'string') {
    if (choice.toLowerCase().trim() === 'none') {
      delete body.tool_choice
      suppress()
    }
    return
  }
  if (choice !== null && typeof choice === 'object') {
    const type = typeof choice.type === 'string' ? choice.type.toLowerCase().trim() : ''
    if (type === 'none') {
      delete body.tool_choice
      suppress()
      return
    }
    if (type === 'auto' || type === 'required') {
      body.tool_choice = type
      return
    }
    if (type === 'function') {
      const name = String(choice.function?.name ?? choice.name ?? '').trim()
      body.tool_choice = name !== '' ? name : 'auto'
      return
    }
  }
  delete body.tool_choice
}

/** 把 dsh 的 messages（content blocks）压成豆包要的单段文本（照搬 doubao2api）。 */
function doubaoMessagesToPrompt(messages, toolPrompt, strongPrompt) {
  const items = Array.isArray(messages) ? messages.filter(m => m && typeof m === 'object') : []
  if (items.length === 0) return toolPrompt || ''
  const textOf = m => {
    const blocks = Array.isArray(m.content) ? m.content : [{ type: 'text', text: String(m.content ?? '') }]
    return blocks.filter(b => b?.type === 'text').map(b => String(b.text ?? '')).join('')
  }
  // harness 会在几乎每条 user 消息后注入一条「Current runtime context…」（也是 user 角色），
  // 内容超长且不是用户问题。若把它当当前问题，模型就会答非所问（实测回出历史里的感冒灵/订阅）。
  // 这里直接跳过这类注入，也不放进历史。
  const isRuntimeContext = t => /^Current runtime context\b/.test(t) || /^Current DSH file policy\b/.test(t)
  const dialogue = []
  for (const m of items) {
    const role = String(m.role ?? 'user')
    // 不注入 harness 原始 system prompt（上万字符，且我们要的指令已在 strongPrompt 里）。
    if (role === 'system' || role === 'developer') continue
    // 私有协议不支持原生 tool 消息：转成文本喂回去，保证多轮工具调用不断链。
    if (role === 'tool') {
      const t = toolResultAsText(m).trim()
      if (t) dialogue.push({ role: 'user', text: t, isTool: true })
      continue
    }
    const text = textOf(m).trim()
    if (text === '') continue
    if (isRuntimeContext(text)) continue
    dialogue.push({ role: role === 'assistant' ? 'assistant' : 'user', text })
  }
  // 当前问题 = 最后一条真正的用户消息（跳过 context 后）。
  let lastUser = -1
  for (let i = dialogue.length - 1; i >= 0; i--) {
    if (dialogue[i].role !== 'user') continue
    // 工具结果以 user 角色回传，是上下文不是当前问题，跳过（实测多轮工具调用会答非所问）。
    if (/^工具结果[：:]/.test(dialogue[i].text)) continue
    lastUser = i; break
  }
  const systemParts = []
  if (strongPrompt) systemParts.push(strongPrompt)
  if (lastUser < 0) {
    if (dialogue.length === 0) return systemParts.join('\n')
    const only = dialogue[dialogue.length - 1].text
    return systemParts.join('\n') + '\n用户：' + (only.length > 2000 ? only.slice(0, 2000) : only)
  }
  const lastText = dialogue[lastUser].text
  // 历史只保留最近若干条，且每条截断——既避免 prompt 爆炸，也减少旧回答干扰。
  const recent = dialogue.slice(0, lastUser).slice(-4)
  const lines = []
  if (systemParts.length > 0) lines.push('系统：' + systemParts.join('\n'))
  for (const h of recent) {
    const t = h.text.length > 800 ? h.text.slice(0, 800) : h.text
    lines.push((h.role === 'user' ? '用户' : '助手') + '：' + t)
  }
  lines.push('用户：' + lastText)
  return lines.join('\n')
}
/** 从 caps 里取豆包模型规格；没有就用对话模式默认。 */
function doubaoSpecOf(channel, model, caps) {
  const hit = caps?.[model]?.doubaoSpec
  if (hit && hit.key) return hit
  const map = channel?.doubaoModelKeys ?? {}
  const key = map[model] ?? model
  // 工作模式 key 一般以 person- 开头或是数字模式；对话模式 0/3
  const work = key !== '0' && key !== '3'
  return {
    key, work, modeId: work ? '3' : '1',
    memoryProfile: work ? '300k_230' : '', totalWindow: work ? '300000' : '',
  }
}

/** 从豆包 content_block 里抽正文/思考片段（照搬 doubao2api 的 _text_from_blocks）。 */
function doubaoTextFromBlocks(blocks) {
  const out = []
  for (const b of Array.isArray(blocks) ? blocks : []) {
    if (!b || typeof b !== 'object') continue
    // 常见形状：{ text_block: { text } } 或 { block_type, content: { text_block: { text } } }
    const t = b?.text_block?.text ?? b?.content?.text_block?.text ?? b?.text
    if (typeof t === 'string' && t !== '') out.push(t)
  }
  return out
}

/**
 * 一轮豆包对话：构造私有 body → POST /chat/completion → 解析私有 SSE → 内核 chunk。
 * 协议照搬 doubao2api，2026-11-28 用真实 Cookie 实测通。
 */
async function* runDoubaoChat({ options, channel, model, cred, signal, store }) {
  const pc = parseDoubaoCookie(cred)
  if (!pc.ok) {
    yield finishError('豆包 Cookie 缺字段：' + pc.missing.join(', ') + '，请重新粘贴', 'NO_CREDENTIAL')
    return
  }
  const hasTools = Array.isArray(options.tools) && options.tools.length > 0
  const toolPrompt = hasTools ? toolPromptForPrivate(options.tools) : ''
  const strongPrompt = hasTools ? strongToolPromptForPrivate(options.tools) : ''
  const prompt = doubaoMessagesToPrompt(options.messages, toolPrompt, strongPrompt)
  const caps = store?.state?.modelCaps?.[channel.id] ?? {}
  const spec = doubaoSpecOf(channel, model, caps)
  // 工具模式强制极速：长 prompt + 深度思考会让豆包 >1min 无首字节（实测被取消）。
  // 工具调用只需模型快速吐 TOOL_CALL 标记，不需要深度思考。
  const douReasoning = hasTools ? '0' : (options.reasoningEffort ?? '3')
  // 工具模式强制对话模式（work=false）：work 模式会触发豆包 agent 沙箱
  // （agent_mode=1 / need_deep_think / agent_workspace），实测 >1min 无响应。
  // 工具调用只需快速吐 TOOL_CALL 标记，用普通对话模式即可。
  const douSpec = hasTools ? { ...spec, work: false, modeId: '1', memoryProfile: '', totalWindow: '' } : spec
  const body = doubaoBuildBody(prompt, douSpec, {
    conversationId: '', reasoningEffort: douReasoning,
    botId: DOUBAO_BOT_ID, deviceId: pc.deviceId,
  })
  const query = doubaoBuildQuery(pc.deviceId, pc.webId)
  const url = `${channel.baseUrl}/chat/completion?${query}`
  const payload = JSON.stringify(body)

  let response
  try {
    response = await fastFetch(url, {
      method: 'POST', headers: doubaoHeaders(pc.cookieHeader), body: payload, signal,
    })
  } catch (error) {
    yield finishError(`请求失败：${describeError(error)}`, 'TRANSPORT')
    return
  }
  if (!response.ok || !response.body) {
    const detail = await response.text().catch(() => '')
    yield finishError(`豆包上游 ${response.status}：${detail.slice(0, 300)}`, `HTTP_${response.status}`)
    return
  }

  let nextIndex = 0, textIndex = -1, reasoningIndex = -1, textAcc = '', reasoningAcc = ''
  let finishReason = '', usage = null
  let lastReasoning = ''
  const handleEvent = async function* (eventName, raw) {
    let data
    try { data = JSON.parse(raw || '{}') } catch { return }
    if (eventName === 'SSE_HEARTBEAT' || eventName === 'STREAM_TIMEOUT_CONTROL') return
    if (eventName === 'SSE_ACK') {
      // 只记下会话 id（本轮不复用多轮，压平 prompt 已带上下文）
      return
    }
    if (eventName === 'STREAM_MSG_NOTIFY') {
      const content = data?.content ?? {}
      for (const piece of doubaoTextFromBlocks(content?.content_block)) {
        if (!hasTools && textIndex < 0) {
          textIndex = nextIndex++
          yield { type: 'block-start', index: textIndex, blockType: 'text' }
        }
        textAcc += piece
        if (!hasTools) yield { type: 'text-delta', index: textIndex, text: piece }
      }
      return
    }
    if (eventName === 'CHUNK_DELTA') {
      const text = String(data?.text ?? '')
      if (text !== '') {
        if (!hasTools && textIndex < 0) {
          textIndex = nextIndex++
          yield { type: 'block-start', index: textIndex, blockType: 'text' }
        }
        textAcc += text
        if (!hasTools) yield { type: 'text-delta', index: textIndex, text }
      }
      return
    }
    if (eventName === 'STREAM_CHUNK') {
      for (const op of Array.isArray(data?.patch_op) ? data.patch_op : []) {
        const target = Number(op?.patch_object ?? -1)
        const value = op?.patch_value ?? {}
        if (target === 1) {
          for (const piece of doubaoTextFromBlocks(value?.content_block)) {
            if (!hasTools && textIndex < 0) {
              textIndex = nextIndex++
              yield { type: 'block-start', index: textIndex, blockType: 'text' }
            }
            textAcc += piece
            if (!hasTools) yield { type: 'text-delta', index: textIndex, text: piece }
          }
          return
        }
        if (target === 50) {
          const ext = value?.ext ?? {}
          if (ext?.is_finish === '1' || ext?.is_finish === 1) finishReason = 'stop'
        }
      }
      return
    }
    if (eventName === 'SSE_REPLY_END') {
      if (data?.end_type === 3) finishReason = 'stop'
      return
    }
    if (eventName === 'STREAM_ERROR' || eventName === 'gateway-error') {
      const code = data?.error_code ?? data?.code ?? null
      const msg = String(data?.error_msg ?? data?.message ?? '豆包流错误')
      const err = new Error(msg)
      err.doubaoCode = Number(code) || 0
      throw err
    }
  }

  try {
    const reader = response.body.getReader()
    const decoder = new TextDecoder('utf-8')
    let buffer = '', eventName = '', eventData = ''
    while (true) {
      let idleTimer
      const idle = new Promise((_, reject) => {
        idleTimer = setTimeout(() => reject(new Error('豆包上游 60 秒没有新数据')), 60000)
      })
      let value, done = false
      try { ({ value, done } = await Promise.race([reader.read(), idle])) }
      finally { clearTimeout(idleTimer) }
      if (done === true) break
      buffer += decoder.decode(value, { stream: true })
      const lines = buffer.split('\n')
      buffer = lines.pop() ?? ''
      for (const raw of lines) {
        const line = raw.replace(/\r$/, '')
        if (line === '') {
          if (eventName !== '') yield* handleEvent(eventName, eventData)
          eventName = ''; eventData = ''
          continue
        }
        if (line.startsWith(':')) continue
        if (line.startsWith('event:')) eventName = line.slice(6).trim()
        else if (line.startsWith('data:')) {
          const piece = line.slice(5).replace(/^ /, '')
          eventData = eventData === '' ? piece : eventData + '\n' + piece
        }
      }
    }
    if (eventName !== '') yield* handleEvent(eventName, eventData)
    try { await reader.cancel() } catch { /* 已结束 */ }
  } catch (error) {
    const partial = []
    if (textIndex >= 0) partial.push({ type: 'block-end', index: textIndex, block: { type: 'text', text: textAcc } })
    for (const c of partial) yield c
    if (signal?.aborted === true) {
      yield { type: 'finish', reason: { kind: 'aborted', failure: { message: 'request aborted', code: 'ABORTED' } } }
      return
    }
    const code = Number(error?.doubaoCode) || 0
    const text = String(error?.message ?? error)
    // 风控 / 登录失效归成 QUOTA_EXCEEDED 触发换号（码随版本变，先按关键字兜底）
    const isQuota = code === 710012000 || code === 710022004 || /auth|风控|验证|失效|余额|quota/i.test(text)
    yield finishError(`豆包流失败：${describeError(error)}`, isQuota ? 'QUOTA_EXCEEDED' : 'STREAM')
    return
  }

  if (hasTools && textAcc.trim()) {
    const parsed = parsePrivateToolCalls(textAcc)
    if (parsed.calls.length > 0) {
      for (const c of parsed.calls) {
        const id = 'call_' + Math.random().toString(36).slice(2, 12)
        const args = JSON.stringify(c.arguments ?? {})
        const idx = nextIndex++
        yield { type: 'block-start', index: idx, blockType: 'tool-call' }
        yield { type: 'tool-call-delta', index: idx, id, name: c.name, argumentsDelta: args }
        yield { type: 'block-end', index: idx, block: { type: 'tool-call', id, name: c.name, arguments: args } }
      }
    } else {
      const idx = nextIndex++
      yield { type: 'block-start', index: idx, blockType: 'text' }
      yield { type: 'text-delta', index: idx, text: parsed.text }
      yield { type: 'block-end', index: idx, block: { type: 'text', text: parsed.text } }
    }
  } else if (textIndex >= 0) {
    yield { type: 'block-end', index: textIndex, block: { type: 'text', text: textAcc } }
  }
  yield { type: 'finish', reason: { kind: 'stop', ...(finishReason ? { upstreamFinish: finishReason } : {}) } }
}

/* ── TRAE remote/v1 回退通道 ─────────────────────────────────────────────
 *
 * APK 的 soloChat 直连失败（HTTP 错 / 零输出 / 流中断）后会回落到
 * TraeIntlUpstream.chatStream(body, token, uid, out, onResult, Cfg.CN)：
 * 走「web 版」三步会话协议，用的还是同一个 agentHost，但完全是另一套接口。
 *
 *   1) POST {host}/api/remote/v1/chat_sessions        建会话 → chat_session_id
 *   2) POST {host}/api/remote/v1/chat_sessions/{id}/commit   提交首条消息
 *   3) GET  {host}/api/remote/v1/chat_sessions/{id}/events?reply_to_message_id={mid}
 *           → text/event-stream，事件体是 OpenAI chunk 形状（index/delta/finish_reason）
 *
 * Cfg.CN 的取值（TraeIntlUpstream 里 CN 那个构造）：
 *   host       https://trae-api-cn.mchost.guru
 *   userRegion CN
 *   origin     null → 不发 Origin/Referer
 *   agentType  solo_agent
 *   scope      marscode-cn
 *   appVersion 20261124
 *   appLanguage zh-cn
 *   autoCreate true
 *
 * 这条路径的存在意义：solo 直连偶发 4001/空流时，web 版往往还能通，
 * 而且它对「首条消息」的要求更宽松（不需要 config_name 那套）。
 */

/** remote/v1 通道的 CN 配置，照抄 TraeIntlUpstream.CN。 */
const TRAE_REMOTE_CN = {
  host: 'https://trae-api-cn.mchost.guru',
  userRegion: 'CN',
  origin: '',
  agentType: 'solo_agent',
  scope: 'marscode-cn',
  appVersion: '20261124',
  appLanguage: 'zh-cn',
}

/**
 * remote/v1 的请求头 —— 和 solo 那套完全不同：伪装成浏览器里的 web 版，
 * 只认 Cloud-IDE-JWT，不带 x-ide-token / x-app-id 这些桌面端标识。
 */
function traeRemoteHeaders(cred, cfg) {
  const headers = {
    authorization: `Cloud-IDE-JWT ${cred.access_token}`,
    'x-trae-client-type': 'web',
    'x-user-region': cfg.userRegion,
    'user-agent':
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36',
    'content-type': 'application/json',
  }
  if (cfg.origin !== '') {
    headers.origin = cfg.origin
    headers.referer = `${cfg.origin}/`
  }
  return headers
}

/**
 * 从 OpenAI 风格 messages 里取出最后一条 user 文本。
 *
 * remote/v1 只接受「单条 query」，不是消息数组 —— 多轮上下文由上游按
 * chat_session_id 自己维护，这里只把当前这一句发上去。
 */
function lastUserText(messages) {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i]
    if (m?.role !== 'user') continue
    if (typeof m.content === 'string') return m.content
    if (Array.isArray(m.content)) {
      return m.content
        .filter(part => part?.type === 'text' && typeof part.text === 'string')
        .map(part => part.text)
        .join('')
    }
  }
  return ''
}

/**
 * 构造 createBody（TraeIntlUpstream.createBody 的等价实现）。
 *
 * 几个字段是「原样照抄」而不是可选项：
 *   query              必须是 [{"type":"text","data":{"content":...}}] 的 JSON **字符串**
 *   common_params      也是 JSON 字符串（上游二次解析）
 *   agent_id/agent_type  CN 用 solo_agent
 *   model_selection_strategy 固定 auto
 */
function traeRemoteCreateBody({ userText, model, uid, sessionId, cfg }) {
  const query = JSON.stringify([{ type: 'text', data: { content: userText } }])
  const common = JSON.stringify({
    language: 'zh-cn',
    app_language: cfg.appLanguage,
    quality: 'stable',
    app_version: cfg.appVersion,
    biz_user_id: uid,
    user_unique_id: uid,
    scope: cfg.scope,
    tenant: 'marscode',
    solo_chat_mode: 'work',
    user_identity: 'Free',
    is_freshman: '0',
    is_privacy_mode: 0,
    privacy_mode: 'off',
  })
  const initialMessage = {
    chat_session_id: sessionId,
    content: [],
    query,
    model_name: model,
    agent_id: cfg.agentType,
    agent_type: cfg.agentType,
    model_selection_strategy: 'auto',
    common_params: common,
  }
  return JSON.stringify({
    mode: 'work',
    environment_id: 'default',
    initial_message: initialMessage,
    env: 'remote',
    auto_create_project: true,
    origin: 'web',
  })
}

/**
 * 走 remote/v1 三步会话把一轮对话跑完，产出与 runTraeChat 相同的 chunk。
 *
 * @returns {AsyncGenerator} block-start / text-delta / reasoning-delta /
 *          tool-call-delta / block-end / finish 系列 chunk
 */
async function* runTraeRemoteChat({ channel, model, cred, userText, signal, trace }) {
  const cfg = TRAE_REMOTE_CN
  const host = channel.baseUrl || cfg.host
  const token = cred.access_token
  const uid = String(cred.uid ?? '')
  const headers = traeRemoteHeaders(cred, cfg)

  // ---- 1) 建会话 ----
  const createBody = traeRemoteCreateBody({
    userText,
    model,
    uid,
    sessionId: '',
    cfg,
  })
  let sessionId = ''
  try {
    const response = await fastFetch(`${host}/api/remote/v1/chat_sessions`, {
      method: 'POST',
      headers,
      body: createBody,
      signal,
    })
    const text = await response.text()
    trace?.raw(`remote/create ${response.status} ${text.slice(0, 400)}`)
    if (!response.ok) {
      yield finishError(`remote/v1 建会话失败 ${response.status}：${text.slice(0, 200)}`, `REMOTE_${response.status}`)
      return
    }
    let json
    try {
      json = JSON.parse(text)
    } catch {
      yield finishError('remote/v1 建会话返回的不是 JSON', 'REMOTE_PARSE')
      return
    }
    // 上游把 id 放在 data.chat_session_id / chat_session_id 两处都可能
    sessionId = String(
      json?.data?.chat_session_id ?? json?.chat_session_id ?? json?.data?.id ?? json?.id ?? '',
    )
    if (sessionId === '') {
      yield finishError('remote/v1 建会话未返回 chat_session_id', 'REMOTE_NO_SESSION')
      return
    }
  } catch (error) {
    if (signal?.aborted === true) {
      yield { type: 'finish', reason: { kind: 'aborted', failure: { message: 'request aborted', code: 'ABORTED' } } }
      return
    }
    yield finishError(`remote/v1 建会话失败：${describeError(error)}`, 'REMOTE_TRANSPORT')
    return
  }

  // ---- 2) commit 首条消息 ----
  let replyTo = ''
  try {
    const commitBody = JSON.stringify({ title: userText.slice(0, 80) })
    const response = await fastFetch(`${host}/api/remote/v1/chat_sessions/${sessionId}/commit`, {
      method: 'POST',
      headers,
      body: commitBody,
      signal,
    })
    const text = await response.text()
    trace?.raw(`remote/commit ${response.status} ${text.slice(0, 400)}`)
    if (!response.ok) {
      yield finishError(`remote/v1 commit 失败 ${response.status}：${text.slice(0, 200)}`, `REMOTE_${response.status}`)
      return
    }
    try {
      const json = JSON.parse(text)
      replyTo = String(
        json?.data?.message_id ?? json?.message_id ?? json?.data?.id ?? json?.id ?? '',
      )
    } catch {
      /* commit 不回 message_id 也能靠 events 的默认游标拿到，不拦 */
    }
  } catch (error) {
    if (signal?.aborted === true) {
      yield { type: 'finish', reason: { kind: 'aborted', failure: { message: 'request aborted', code: 'ABORTED' } } }
      return
    }
    yield finishError(`remote/v1 commit 失败：${describeError(error)}`, 'REMOTE_TRANSPORT')
    return
  }

  // ---- 3) 拉事件流 ----
  const eventsUrl =
    `${host}/api/remote/v1/chat_sessions/${sessionId}/events` +
    (replyTo === '' ? '' : `?reply_to_message_id=${encodeURIComponent(replyTo)}`)

  let response
  try {
    response = await fastFetch(eventsUrl, {
      method: 'GET',
      headers: { ...headers, accept: 'text/event-stream' },
      signal,
    })
  } catch (error) {
    if (signal?.aborted === true) {
      yield { type: 'finish', reason: { kind: 'aborted', failure: { message: 'request aborted', code: 'ABORTED' } } }
      return
    }
    yield finishError(`remote/v1 事件流失败：${describeError(error)}`, 'REMOTE_TRANSPORT')
    return
  }
  if (!response.ok || !response.body) {
    const detail = await response.text().catch(() => '')
    yield finishError(`remote/v1 事件流 ${response.status}：${detail.slice(0, 200)}`, `REMOTE_${response.status}`)
    return
  }

  // 事件体已经是 OpenAI chunk 形状（index / delta / finish_reason），
  // 直接翻译，不用再过一遍 SOLO 的 output/token_usage 那套。
  let nextIndex = 0
  let textIndex = -1
  let textAcc = ''
  let reasoningIndex = -1
  let reasoningAcc = ''
  let usage
  let finishReason = ''
  const toolSlots = new Map()

  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  let eventData = ''

  function* emitPayload(payload) {
    const delta = payload?.delta ?? payload
    if (delta === null || typeof delta !== 'object') return
    const think = typeof delta.reasoning_content === 'string' ? delta.reasoning_content : ''
    const text = typeof delta.content === 'string' ? delta.content : ''
    if (think !== '') {
      if (reasoningIndex < 0) {
        reasoningIndex = nextIndex++
        yield { type: 'block-start', index: reasoningIndex, blockType: 'reasoning' }
      }
      reasoningAcc += think
      yield { type: 'reasoning-delta', index: reasoningIndex, text: think }
    }
    if (text !== '') {
      if (textIndex < 0) {
        textIndex = nextIndex++
        yield { type: 'block-start', index: textIndex, blockType: 'text' }
      }
      textAcc += text
      yield { type: 'text-delta', index: textIndex, text }
    }
    for (const call of Array.isArray(delta.tool_calls) ? delta.tool_calls : []) {
      const key = call.index ?? call.id ?? toolSlots.size
      let slot = toolSlots.get(key)
      const piece = call.function?.arguments ?? ''
      if (slot === undefined) {
        slot = { index: nextIndex++, id: String(call.id ?? ''), name: '', args: '' }
        toolSlots.set(key, slot)
        yield { type: 'block-start', index: slot.index, blockType: 'tool-call' }
      }
      if (call.id) slot.id = String(call.id)
      if (typeof call.function?.name === 'string' && call.function.name !== '') {
        slot.name = call.function.name
      }
      if (piece !== '') {
        slot.args += piece
        yield { type: 'tool-call-delta', index: slot.index, id: slot.id, argumentsDelta: piece }
      }
    }
    if (typeof payload?.finish_reason === 'string' && payload.finish_reason !== '') {
      finishReason = payload.finish_reason
    }
    if (payload?.usage !== null && typeof payload?.usage === 'object') {
      const promptTotal = Number(payload.usage.prompt_tokens ?? 0)
      const output = Number(payload.usage.completion_tokens ?? 0)
      usage = {
        inputTokens: promptTotal,
        outputTokens: output,
        cacheReadTokens: 0,
        totalTokens: promptTotal + output,
      }
    }
  }

  try {
    while (true) {
      let idleTimer
      const idle = new Promise((_, reject) => {
        idleTimer = setTimeout(
          () => reject(new Error(`remote/v1 ${Math.round(TRAE_IDLE_TIMEOUT_MS / 1000)} 秒没有新数据`)),
          TRAE_IDLE_TIMEOUT_MS,
        )
      })
      let value
      let done = false
      try {
        ;({ value, done } = await Promise.race([reader.read(), idle]))
      } finally {
        clearTimeout(idleTimer)
      }
      if (done === true) break
      const decoded = decoder.decode(value, { stream: true })
      buffer += decoded
      const lines = buffer.split('\n')
      buffer = lines.pop() ?? ''
      for (const raw of lines) {
        const line = raw.replace(/\r$/, '')
        if (line === '') {
          if (eventData !== '') {
            try {
              yield* emitPayload(JSON.parse(eventData))
            } catch {
              /* 半截帧，丢掉 */
            }
            eventData = ''
          }
          continue
        }
        if (line.startsWith('data:')) {
          const chunk = line.slice(5)
          const piece = chunk.startsWith(' ') ? chunk.slice(1) : chunk
          if (piece !== '[DONE]') eventData = eventData === '' ? piece : `${eventData}\n${piece}`
        }
      }
    }
    if (eventData !== '') {
      try {
        yield* emitPayload(JSON.parse(eventData))
      } catch {
        /* 尾部半截帧 */
      }
    }
  } catch (error) {
    if (signal?.aborted === true) {
      yield { type: 'finish', reason: { kind: 'aborted', failure: { message: 'request aborted', code: 'ABORTED' } } }
      return
    }
    yield finishError(`remote/v1 事件流中断：${describeError(error)}`, 'REMOTE_STREAM')
    return
  } finally {
    try {
      await reader.cancel()
    } catch {
      /* 已结束 */
    }
  }

  if (reasoningIndex >= 0) {
    yield { type: 'block-end', index: reasoningIndex, block: { type: 'reasoning', text: reasoningAcc } }
  }
  if (textIndex >= 0) {
    yield { type: 'block-end', index: textIndex, block: { type: 'text', text: textAcc } }
  }
  for (const slot of toolSlots.values()) {
    yield {
      type: 'block-end',
      index: slot.index,
      block: { type: 'tool-call', id: slot.id, name: slot.name, arguments: slot.args === '' ? '{}' : slot.args },
    }
  }
  yield { type: 'finish', reason: { kind: 'stop', usage } }
}

/** 一轮 TRAE 对话：发请求并把 SOLO 的 SSE 转成内核 chunk。 */
async function* runTraeChat({ options, channel, model, cred, signal, trace, ctx }) {
  const token = cred.access_token
  if (typeof token !== 'string' || token === '') {
    yield finishError('TRAE 凭证读不出来，请重新登录', 'NO_CREDENTIAL')
    return
  }

  const messages = (await toChatMessages(options, ctx, signal)).map(toSoloMessage)
  if (typeof options.system === 'string' && options.system.trim() !== '') {
    messages.unshift({ role: 'system', content: [{ type: 'text', text: options.system.trim() }] })
  }

  // 模型名是信任边界（会被原样写进出站 JSON）：形状不合法就回落默认，
  // 否则上游会以 4001 param is invalid 拒绝，看着像「模型不存在」。
  const safeModel = TRAE_MODEL_ID_RE.test(String(model ?? '')) ? String(model) : TRAE_DEFAULT_MODEL
  const body = {
    model: safeModel,
    // SOLO 用 config_name 认模型，model 字段同时给一份。
    config_name: safeModel,
    function: TRAE_FUNCTION,
    // APK 的 soloChat 在发请求前补 session_id（缺失时随机 UUID），上游用它串多轮
    // 上下文与计费归属。缺了也能回话，但每次都是新会话。
    session_id: randomUUID(),
    messages,
    stream: true,
    ...(options.maxTokens ? { max_tokens: options.maxTokens } : {}),
    ...(typeof options.temperature === 'number' ? { temperature: options.temperature } : {}),
    ...(typeof options.reasoningEffort === 'string' && options.reasoningEffort !== ''
      ? { reasoning_effort: options.reasoningEffort }
      : {}),
    ...(toToolDefs(options.tools) ? { tools: toToolDefs(options.tools) } : {}),
  }
  // SOLO 方言：parameters 必须字符串化，tool_choice 只认字符串。
  normalizeSoloTools(body)
  normalizeSoloToolChoice(body)
  trace?.body(body)

  // 完整 body 落盘（脱敏后），用于原样重放出问题的那一次请求。
  try {
    fs.writeFileSync(path.join(PLUGIN_DIR, 'trae-last-body.json'), JSON.stringify(body, null, 1), 'utf8')
  } catch {
    /* 落盘失败不影响对话 */
  }
  recordTraeRequest({
    model,
    systemLen: typeof options.system === 'string' ? options.system.length : 0,
    tools: (body.tools ?? []).map(x => x?.function?.name ?? ''),
    toolCount: Array.isArray(body.tools) ? body.tools.length : 0,
    roles: messages.map(m => m.role + ':' + (Array.isArray(m.content) ? m.content.length : typeof m.content)),
    hasToolRole: messages.some(m => m.role === 'tool'),
    assistantToolCalls: messages.filter(m => Array.isArray(m.tool_calls)).map(m => m.tool_calls.length),
    messageCount: messages.length,
    bodyBytes: JSON.stringify(body).length,
  })

  let response
  try {
    response = await fastFetch(`${channel.baseUrl}/api/agent/v3/llm_utils_chat`, {
      method: 'POST',
      headers: traeHeaders(cred, true),
      body: JSON.stringify(body),
      signal,
    })
  } catch (error) {
    recordChatFailure({
      provider: channel.id,
      model,
      url: `${channel.baseUrl}/api/agent/v3/llm_utils_chat`,
      stage: 'fetch',
      error: describeError(error),
      cause: error?.cause ? String(error.cause?.message ?? error.cause) : '',
      credential: credentialShape(cred),
    })
    yield finishError(`请求失败：${describeError(error)}`, 'TRANSPORT')
    return
  }

  if (!response.ok || !response.body) {
    const detail = await response.text().catch(() => '')
    recordChatFailure({
      provider: channel.id,
      model,
      url: `${channel.baseUrl}/api/agent/v3/llm_utils_chat`,
      stage: 'http',
      status: response.status,
      body: detail.slice(0, 600),
      credential: credentialShape(cred),
    })
    // solo 直连被拒（4001 / 5xx / 空 body）时先别急着报错：
    // APK 在这种情况下会回落到 remote/v1 的 web 版会话协议，多数时候还能通。
    const fallbackText = lastUserText(messages)
    if (fallbackText !== '') {
      trace?.raw(`solo http ${response.status} → 回退 remote/v1`)
      yield* runTraeRemoteChat({ channel, model: safeModel, cred, userText: fallbackText, signal, trace })
      return
    }
    yield finishError(`上游 ${response.status}：${detail.slice(0, 300)}`, `HTTP_${response.status}`)
    return
  }

  let nextIndex = 0
  let textIndex = -1
  let textAcc = ''
  let reasoningIndex = -1
  let reasoningAcc = ''
  const toolSlots = new Map()
  let usage
  let finishReason = ''

  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  let eventName = ''
  let eventData = ''

  const handleEvent = async function* () {
    if (eventName === '' || eventData === '') return
    let payload
    try {
      payload = JSON.parse(eventData)
    } catch {
      return
    }
    if (eventName === 'output') {
      const text = typeof payload.response === 'string' ? payload.response : ''
      const think = typeof payload.reasoning_content === 'string' ? payload.reasoning_content : ''
      if (think !== '') {
        if (reasoningIndex < 0) {
          reasoningIndex = nextIndex++
          yield { type: 'block-start', index: reasoningIndex, blockType: 'reasoning' }
        }
        reasoningAcc += think
        yield { type: 'reasoning-delta', index: reasoningIndex, text: think }
      }
      if (text !== '') {
        if (textIndex < 0) {
          textIndex = nextIndex++
          yield { type: 'block-start', index: textIndex, blockType: 'text' }
        }
        textAcc += text
        yield { type: 'text-delta', index: textIndex, text }
      }
      for (const call of Array.isArray(payload.tool_calls) ? payload.tool_calls : []) {
        const key = call.index ?? call.id ?? toolSlots.size
        let slot = toolSlots.get(key)
        const piece =
          call.function?.arguments ?? call.function_call?.arguments ?? call.arguments ?? ''
        if (slot === undefined) {
          slot = { index: nextIndex++, id: String(call.id ?? ''), name: '', args: '' }
          toolSlots.set(key, slot)
          yield { type: 'block-start', index: slot.index, blockType: 'tool-call' }
        }
        if (call.id) slot.id = String(call.id)
        const name = call.function?.name ?? call.function_call?.name
        if (typeof name === 'string' && name !== '') slot.name = name
        if (typeof piece === 'string' && piece !== '') {
          slot.args += piece
          yield { type: 'tool-call-delta', index: slot.index, id: slot.id, argumentsDelta: piece }
        }
      }
    } else if (eventName === 'token_usage') {
      const promptTotal = Number(payload.prompt_tokens ?? 0)
      const output = Number(payload.completion_tokens ?? 0)
      const cached = Math.min(Math.max(0, cacheReadTokensOf(payload)), Math.max(0, promptTotal))
      usage = {
        inputTokens: Math.max(0, promptTotal - cached),
        outputTokens: output,
        cacheReadTokens: cached,
        totalTokens: promptTotal + output,
      }
    } else if (eventName === 'done') {
      finishReason = String(payload.finish_reason ?? '')
    } else if (eventName === 'error') {
      // 把上游业务码挂到 Error 上，catch 里才能识别「额度用尽」这类可换号的错误，
      // 而不是一律当成流错误。
      const err = new Error(String(payload.message ?? `上游错误 ${payload.code ?? ''}`))
      err.traeCode = Number(payload.code)
      throw err
    }
  }

  try {
    while (true) {
      // 上游静默太久就主动收尾：一直 await reader.read() 会永久挂住，
      // 界面上就是「这一轮永远不结束」。
      let idleTimer
      const idle = new Promise((_, reject) => {
        idleTimer = setTimeout(() => reject(new Error(`上游 ${Math.round(TRAE_IDLE_TIMEOUT_MS / 1000)} 秒没有新数据`)), TRAE_IDLE_TIMEOUT_MS)
      })
      let value
      let done = false
      try {
        ;({ value, done } = await Promise.race([reader.read(), idle]))
      } finally {
        clearTimeout(idleTimer)
      }
      if (done === true) break
      const decoded = decoder.decode(value, { stream: true })
      trace?.raw(decoded)
      buffer += decoded
      const lines = buffer.split('\n')
      buffer = lines.pop() ?? ''
      for (const raw of lines) {
        const line = raw.replace(/\r$/, '')
        if (line === '') {
          // 空行 = 一个事件结束
          yield* handleEvent()
          eventName = ''
          eventData = ''
          continue
        }
        if (line.startsWith('event:')) eventName = line.slice(6).trim()
        else if (line.startsWith('data:')) {
          // SSE 规范：`data:` 后只去掉一个可选空格，其余原样保留；多行 data
          // 用 \n 连接。原来每段都 .trim()，分段到达的 JSON 里只要有一个
          // 关键空白被吃掉，JSON.parse 就整段失败 —— 静默返回空。
          const chunk = line.slice(5)
          const piece = chunk.startsWith(' ') ? chunk.slice(1) : chunk
          eventData = eventData === '' ? piece : `${eventData}\n${piece}`
        }
      }
    }
    // 收尾：缓冲区里可能还剩一个没被空行终结的事件
    yield* handleEvent()
  } catch (error) {
    // 中断也要把已经收到的东西交出去 —— 直接 return 会把这一轮已经流出来的
    // 文本和工具调用全丢掉，表现就是「说到一半突然什么都没了」。
    const partial = (() => {
      const out = []
      if (reasoningIndex >= 0) out.push({ type: 'block-end', index: reasoningIndex, block: { type: 'reasoning', text: reasoningAcc } })
      if (textIndex >= 0) out.push({ type: 'block-end', index: textIndex, block: { type: 'text', text: textAcc } })
      for (const slot of toolSlots.values()) {
        out.push({
          type: 'block-end',
          index: slot.index,
          block: { type: 'tool-call', id: slot.id, name: slot.name, arguments: slot.args === '' ? '{}' : slot.args },
        })
      }
      return out
    })()
    for (const chunk of partial) yield chunk
    if (signal?.aborted === true) {
      yield { type: 'finish', reason: { kind: 'aborted', failure: { message: 'request aborted', code: 'ABORTED' } } }
      return
    }
    recordChatFailure({
      provider: channel.id,
      model,
      url: `${channel.baseUrl}/api/agent/v3/llm_utils_chat`,
      stage: 'stream',
      error: describeError(error),
      textSoFar: textAcc.slice(0, 200),
      toolSlots: toolSlots.size,
    })
    const errCode = Number(error?.traeCode) || 0
    const errText = String(error?.message ?? error)
    // 一个 chunk 都没吐出来就挂了：同样是 solo 通道的问题，回退 remote/v1 再试一次。
    // 已经吐出内容的不回退（会让客户端看到重复的半截回答）。
    if (textAcc === '' && reasoningAcc === '' && toolSlots.size === 0 && signal?.aborted !== true) {
      const fallbackText = lastUserText(messages)
      if (fallbackText !== '') {
        trace?.raw('solo 流零输出中断 → 回退 remote/v1')
        yield* runTraeRemoteChat({ channel, model: safeModel, cred, userText: fallbackText, signal, trace })
        return
      }
    }
    // TRAE 额度用尽的 SSE 错误帧是 code 4008「Your requests have exceeded the quota.」。
    // 之前一律归成 STREAM，不在 RETRYABLE 里，额度用尽也不会换号，直接报错结束。
    // 识别出来归成 QUOTA_EXCEEDED，才能触发失败换账号重试。
    const isQuota = errCode === 4008 || /quota|exceeded the quota/i.test(errText)
    yield finishError(`${isQuota ? '额度已用完' : '流读取失败'}：${describeError(error)}`, isQuota ? 'QUOTA_EXCEEDED' : 'STREAM')
    return
  } finally {
    try {
      await reader.cancel()
    } catch {
      /* 已结束 */
    }
  }

  if (reasoningIndex >= 0) {
    yield { type: 'block-end', index: reasoningIndex, block: { type: 'reasoning', text: reasoningAcc } }
  }
  if (textIndex >= 0) {
    yield { type: 'block-end', index: textIndex, block: { type: 'text', text: textAcc } }
  }
  for (const slot of toolSlots.values()) {
    yield {
      type: 'block-end',
      index: slot.index,
      block: {
        type: 'tool-call',
        id: slot.id,
        name: slot.name,
        arguments: slot.args === '' ? '{}' : slot.args,
      },
    }
  }
  if (usage) yield { type: 'usage', usage }
  yield { type: 'finish', reason: { kind: 'stop', ...(finishReason ? { upstreamFinish: finishReason } : {}) } }
}

/* ── Adapter ─────────────────────────────────────────────────────────── */

class AccountAdapter {
  constructor({ store, ctx, logger }) {
    this.store = store
    this.ctx = ctx
    this.logger = logger
    /**
     * 渠道 → 可用积分合计（只算健康账号）。
     *
     * 模型选择器的分组标题是 `provider.name`，而它在注册那一刻就被内核
     * 冻进 `adapters` 表里了（listProviders 只是把那张表拷出来）。所以
     * 想让它显示积分，只能把数字写进 name，再重新注册一次路由。
     *
     * 这里存的是**上一次查到的**值：providerInfo 是同步的，不能在里面
     * 打网络。刷新走 refreshCredits 定时任务，查到新值就 handle.replace()
     * 重注册，内核的 adapters-updated 事件会让选择器自己重新拉。
     */
    /**
     * 每个账号**上一次查到的余额**：channelId → (accountId → 余额)。
     *
     * 存账号级而不是渠道级合计，是为了让「可用积分」能在**取值时**现算：
     * 某个账号一被额度/受限标记，它当场就从合计里消失；标记到期自动回来。
     * 存合计的话，一打标记就得重新联网查一遍才能把那个号减掉。
     */
    this.credits = new Map()
    this.units = new Map()
    /**
     * 凭证**已知过期**的账号：channelId → Set(accountId)。
     *
     * 为什么要单独记：`usable` 判据（启用 + 没被额度/受限标记）不含凭证过期，
     * 而判断过期必须先把凭据读出来 —— 那是异步的，`providerInfo` 是同步的，
     * 现读来不及。凭证过期又是个不会自己变回去的持久事实，所以在这里留一份
     * 快照，标题取数时按它剔除，账号数就不会把用不了的号算进去。
     */
    this.expiredCredits = new Map()
  }

  /** 记下某个账号查到的余额（查不到/0 就不记，别留脏数据）。 */
  setAccountCredits(channelId, accountId, remaining, unit) {
    if (!Number.isFinite(remaining) || remaining <= 0) {
      const table = this.credits.get(channelId)
      if (table !== undefined) {
        table.delete(String(accountId))
        if (table.size === 0) this.credits.delete(channelId)
      }
      return
    }
    let table = this.credits.get(channelId)
    if (table === undefined) {
      table = new Map()
      this.credits.set(channelId, table)
    }
    table.set(String(accountId), remaining)
    if (typeof unit === 'string' && unit !== '') this.units.set(channelId, unit)
  }

  /**
   * 这个渠道**此刻**的可用状态：健康账号数 + 它们已知余额的合计。
   *
   * 现算而不是读缓存合计：用 rankAccounts 的 usable 判据逐账号过滤，
   * 和失败重试挑账号用的是同一个标准。账号被标记 → 立刻不算；标记到期
   * → 自动算回来。全程不联网，所以可以在 providerInfo 里同步调用。
   *
   * 账号数和积分出自**同一趟遍历、同一批账号**：`count` 就是实际累加进
   * `total` 的那个集合的大小。所以两个数字永远说得通 —— 不会出现「3账号」
   * 里混进一个查不到余额、一分也花不出去的号。
   */
  usableCreditsOf(channelId) {
    const table = this.credits.get(channelId)
    const expired = this.expiredCredits.get(channelId)
    let total = 0
    let count = 0
    for (const row of rankAccounts(this.store, channelId)) {
      if (!row.usable) continue
      // 凭证过期的号既不算个数也不算积分 —— 它一分都花不出去。
      if (expired !== undefined && expired.has(String(row.account.id))) continue
      // 必须**真查到过余额**才算数。凭证读不出来、查询失败、余额为 0 的号在
      // 缓存里根本没有条目（setAccountCredits 会把 <= 0 的直接删掉），它们
      // 一分也花不出去。只看「没被标记」就计数的话，两个查不到余额的账号会
      // 把个数顶上去，变成「3账号·775积分」这种和积分对不上的数。
      const value = table?.get(String(row.account.id))
      if (!Number.isFinite(value)) continue
      count += 1
      total += value
    }
    return { total, count, unit: this.units.get(channelId) ?? '积分' }
  }

  /**
   * 选择器里显示的名字：`模型中转·TRAE·2账号·793积分`。
   *
   * 账号数和积分都只算**可用**的 —— 停用、额度用尽、被封/受限、凭证过期
   * 的账号既不计入个数也不计入积分，所以这两个数字代表「现在真能用的」。
   *
   * 没有可用账号（或一个余额都查不到）时只显示 `模型中转·TRAE`。
   * 宁可不显示，也不摆 `0积分` —— 那会让人以为账号里真的一分不剩。
   */
  displayNameOf(provider, channel) {
    const name = channel?.name ?? provider
    // 每次取值都现算一遍：账号被标记后这里立刻少掉它，不需要等下一轮刷新。
    const { total, count, unit } =
      channel === undefined ? { total: 0, count: 0, unit: '积分' } : this.usableCreditsOf(channel.id)
    const parts = [SECTION_NAME, name]
    if (count > 0) parts.push(`${count}账号`)
    // 上游给的是小数（有的渠道按 0.01 记），标题里取整就够，别摆一串尾巴。
    if (Number.isFinite(total) && total > 0) parts.push(`${Math.round(total)}${unit}`)
    return parts.join('·')
  }

  /** 路由 id → 渠道。兼容没有前缀的裸 id（老配置/手工调用）。 */
  channelOf(provider) {
    const raw = typeof provider === 'string' ? provider : ''
    const id = raw.startsWith(ROUTE_PREFIX) ? raw.slice(ROUTE_PREFIX.length) : raw
    return this.store.channel(id)
  }

  providerInfo(provider) {
    const channel = this.channelOf(provider)
    return { id: provider, name: this.displayNameOf(provider, channel) }
  }

  /**
   * 内核的 registerAdapter → prepareRoutes 里是**直接调用**这个方法：
   *     adapter.providerRetryPolicy(provider) ?? resolveRetryPolicy(...)
   * 少了它，undefined(provider) 抛 TypeError，整次注册失败，
   * 表现就是——模型选择器里一个分组都不出现。
   * 返回 undefined 表示沿用内核默认重试策略。
   */
  providerRetryPolicy(_provider) {
    return undefined
  }

  /** 图片计价：本插件不做自定义计费，交回默认估值。 */
  imageRequestPricing(_provider, _model) {
    return undefined
  }

  async listModels(provider) {
    const channel = this.channelOf(provider)
    if (!channel) return []
    // 没有启用中的账号就别把模型摆进选择器：13 个预设全都在，未填凭证的
    // 渠道若照样列出模型，用户选了只会拿到 NO_ACCOUNT。没有模型的 route
    // 内核会整个分组丢掉，选择器因此只剩真正可用的渠道。
    // 这里只看**有没有启用**的账号，不看是不是在冷却 —— 全在冷却时模型照样
    // 列出来，用户选了会拿到一句「都在冷却中，最早约 N 小时后恢复」，
    // 比整个分组凭空消失好懂。
    // 注意：disabledOf 吃的是**渠道 id**（trae），不是路由 id（am-trae）。
    // 传错的话永远查不到禁用项 → 模型全列出来。
    // 匿名渠道（OpenCode）不需要账号 —— 它用字面量 'public' 当 key。
    if (channel.anonymous !== true && !rankAccounts(this.store, channel.id).some(row => row.enabled)) return []
    const disabled = this.store.disabledOf(channel.id)
    return channel.models
      .filter(id => disabled[id] !== true)
      .map(id => {
        const caps = this.store.capsOf(channel.id, id)
        return {
          provider,
          id,
          // 模型选择器显示的就是这一行，倍率和眼镜都拼在这里。
          name: decorateModelName(id, caps),
          description: channel.name,
          // 决定内核允不允许把图片喂给这个模型。静态表 + 拉取到的能力，任一为真即可。
          inputModalities:
            caps?.vision === true || modalitiesOf(channel.id, id).includes('image')
              ? ['text', 'image']
              : ['text'],
        }
      })
  }

  async resolveModel(provider, model) {
    const channel = this.channelOf(provider)
    const caps = this.store.capsOf(channel.id, model)
    return {
      provider,
      id: model,
      name: decorateModelName(model, caps),
      inputModalities:
        caps?.vision === true || modalitiesOf(channel.id, model).includes('image')
          ? ['text', 'image']
          : ['text'],
      context: { contextWindow: caps?.contextWindow ?? 131072 },
      defaultMaxTokens: 8192,
      ...(channel ? { description: channel.name } : {}),
    }
  }

  async prepareCall(provider, model) {
    return {
      model: await this.resolveModel(provider, model),
      stream: options => this.stream(options, provider, model),
    }
  }

  stream(options, provider, model) {
    const controller = new AbortController()
    const onAbort = () => controller.abort(options.signal?.reason)
    if (options.signal?.aborted === true) onAbort()
    else options.signal?.addEventListener('abort', onAbort, { once: true })
    const cleanup = () => options.signal?.removeEventListener('abort', onAbort)

    const adapter = this
    /**
     * 一次回合的驱动，含自动续写。
     *
     * 老版本只会「一个 chunk 都没产出 + finish=stop」时整轮重来 —— 太窄：
     * 上游先把思考流一大段再断、或正文撞上限被切，它都不管，用户看到的就是
     * 「说到一半没了」和「要手动发继续」。
     *
     * 现在照 dsh-our-free-model 的三段判定：
     *   · 纯思考断流（连终帧都没收到）      → 从思考检查点续一次，要正文
     *   · 正常 stop 却只有思考、没有正文    → 同上
     *   · finish=length 正文被切断          → 回灌已出正文，用剩余预算接着写完
     * 每轮最多续一次；续写段自己再断就如实报错，不做无限接力。
     */
    async function* body() {
      const policy = recoveryPolicy(options.recovery)
      let attemptMessages = options.messages
      let attemptMaxTokens = options.maxTokens
      let recovering = false // 当前这一轮是续写段
      let continued = false // 已经续写过（只续一次）
      let retried = false // 已经空回合重试过（只重试一次）
      const startedAt = Date.now()

      for (;;) {
        const outcome = createStreamOutcome()
        let delivered = false
        let again = false

        const iterator = adapter.run(
          { ...options, messages: attemptMessages, maxTokens: attemptMaxTokens, signal: controller.signal },
          provider,
          model,
        )
        try {
          for (;;) {
            const row = await iterator.next()
            if (row.done === true) break
            const chunk = row.value

            if (chunk?.type === 'finish') {
              noteChunk(outcome, chunk, policy.checkpointLimit)
              const kind = chunk?.reason?.kind
              const elapsed = Date.now() - startedAt
              const normalEnding =
                outcome.finish === undefined || ['stop', 'end_turn', 'stop_sequence'].includes(outcome.finish)
              const cutByLength = outcome.finish === 'length'

              const interrupted = canRecover(outcome, policy, elapsed)
              const silentStop =
                !interrupted && kind === 'stop' && normalEnding && canRecoverSilentStop(outcome, policy, elapsed)
              const maxTokensCut =
                policy.enabled === true &&
                !recovering &&
                (kind === 'max-tokens' || cutByLength) &&
                outcome.sawText === true &&
                outcome.sawToolCall !== true &&
                typeof outcome.answerText === 'string' &&
                outcome.answerText.trim() !== ''

              if (!recovering && continued !== true && (interrupted || silentStop || maxTokensCut)) {
                attemptMessages = maxTokensCut
                  ? continuationMessages(attemptMessages, outcome.answerText)
                  : recoveryMessages(attemptMessages, outcome.reasoningText)
                attemptMaxTokens = Math.min(attemptMaxTokens ?? policy.maxOutputTokens, policy.maxOutputTokens)
                recovering = true
                continued = true
                again = true
                break
              }

              // 一个内容都没产出、正常收尾 —— 仍按老办法整轮重来一次。
              if (delivered !== true && kind === 'stop' && retried !== true && options.signal?.aborted !== true) {
                retried = true
                again = true
                break
              }

              yield chunk
              return
            }

            noteChunk(outcome, chunk, policy.checkpointLimit)
            // 续写段禁工具：这一轮是「把话说完」，再调工具等于另起一轮工具回合。
            if (
              recovering &&
              (chunk?.type === 'tool-call-delta' ||
                (chunk?.type === 'block-start' && chunk.blockType === 'tool-call') ||
                (chunk?.type === 'block-end' && chunk.block?.type === 'tool-call'))
            ) {
              continue
            }
            if (
              chunk?.type === 'text-delta' ||
              chunk?.type === 'reasoning-delta' ||
              chunk?.type === 'tool-call-delta'
            ) {
              delivered = true
            }
            yield chunk
          }
        } finally {
          try {
            await iterator.return?.()
          } catch {
            /* 已经结束 */
          }
        }
        if (again !== true) return
      }
    }

    const generator = body()
    return {
      [Symbol.asyncIterator]() {
        return this
      },
      next: async value => {
        const row = await generator.next(value)
        if (row.done === true) cleanup()
        return row
      },
      return: async value => {
        controller.abort()
        cleanup()
        return await generator.return(value)
      },
      throw: async error => {
        controller.abort(error)
        cleanup()
        return await generator.throw(error)
      },
    }
  }

  /** 一条回合：取账号 → 取凭证 → 发请求 → 逐帧转成内核 chunk。 */
  async * run(options, provider, model) {
    const channel = this.channelOf(provider)
    if (!channel) {
      yield finishError(`渠道 "${provider}" 不存在`, 'NO_CHANNEL')
      return
    }
    /**
     * 匿名渠道（OpenCode）没有账号也能对话。
     *
     * 官方 CLI 在没有 key 时发的就是字面量 'public'，上游认这个值。
     * 这里给它一个虚拟 secret，后续流程完全不用改。
     */
    let secret = ''
    // 提到外层：额度台账按账号记，下面 HTTP / SSE 分支都要用这个 id。
    let account = null
    // 候选账号表也要提到外层 —— 失败换账号时要在它上面接着往后走。
    let usableAccounts = []
    if (channel.anonymous === true) {
      secret = channel.anonymousKey ?? 'public'
    } else {
      /**
       * 候选账号：按用户拖出来的优先级排序，**跳过**关掉的和在冷却中的。
       *
       * 这里留一份完整候选表而不是只挑一个 —— 下面失败时还要接着用后面
       * 几个。挑第一个只是这一次的起点。
       */
      const ranked = rankAccounts(this.store, channel.id)
      if (ranked.length === 0) {
        yield finishError(`渠道「${channel.name}」还没有账号，请先在设置里添加`, 'NO_ACCOUNT')
        return
      }
      const usable = ranked.filter(row => row.usable)
      // 跳过账号（问题账号）探针：记下排序结果、哪些可用、哪些被跳过及原因。
      probe('account.skip', {
        channelId: channel.id,
        ordered: ranked.map(r => r.account.id),
        usable: usable.map(r => r.account.id),
        skipped: ranked
          .filter(r => !r.usable)
          .map(r => ({ id: r.account.id, reason: r.enabled === false ? 'disabled' : 'quota' })),
      })
      if (usable.length === 0) {
        /**
         * 一个能用的都没有。要分清两种情况，否则用户照着提示做也是白做：
         *   · 全被关掉  → 让他去打开开关；
         *   · 全在冷却  → 让他等，并说最早什么时候恢复。
         */
        const soonest = ranked
          .filter(row => row.enabled)
          .map(row => row.quotaUntil)
          .filter(until => Number.isFinite(until) && until > 0)
          .sort((a, b) => a - b)[0]
        // 一个能用的都没有 —— 探针记下全跳过的定性（全关 / 全冷却）。
        probe('account.allSkipped', {
          channelId: channel.id,
          soonest: Number.isFinite(soonest) ? soonest : 0,
        })
        if (soonest === undefined) {
          yield finishError(
            `渠道「${channel.name}」的账号都被停用了，请到设置里打开至少一个`,
            'NO_ACCOUNT',
          )
        } else {
          const hours = Math.max(1, Math.round((soonest - Date.now()) / 3600000))
          yield finishError(
            `渠道「${channel.name}」的账号都在冷却中，最早约 ${hours} 小时后恢复`,
            'QUOTA_EXCEEDED',
          )
        }
        return
      }
      usableAccounts = usable
      /**
       * 起点账号：优先级最高的那个。
       *
       * 注意这里不再「读不出凭证就整轮失败」—— 一个账号的凭证坏了，不该
       * 让整个渠道报废，下一个账号可能好好的。所以先给个空 secret，
       * 交给下面的候选循环逐个读、逐个试，全都读不出来才报错。
       */
      account = usable[0].account
      try {
        secret = await loadCredential(this.ctx, account.credentialRef)
      } catch {
        secret = ''
      }
      if (typeof secret !== 'string') secret = ''
    }

    const store = this.store
    const ctx = this.ctx

    /**
     * 单次尝试：按渠道协议拼请求 → 发出去 → 处理错误 → 吐 chunk。
     *
     * 抽成内层生成器是为了让下面的「换账号重试」能整段重跑而不复制代码。
     * 它拿到的 { account, secret } 是这一次要用的账号，失败时由外层换下一个。
     *
     * TRAE / Qoder 这两个私有协议分支也塞进这里，而不是各写一条 return：
     * 换账号的逻辑对它们是同一套 —— 一个账号的凭证坏了、被限了，也得能
     * 换成下一个，不能因为协议特殊就绕过重试。
     */
    const attemptOnce = async function* ({ account, secret }) {
      // TRAE 走自己的 SOLO 协议，不是 OpenAI 兼容的那条路。
      if (channel.id === 'trae') {
        // 全链路探针：进来什么样、发出去什么样、交出去什么样，三份都留。
        const trace = createTraeTrace({ model, channelId: channel.id })
        try {
          trace?.incoming({
            systemLen: typeof options.system === 'string' ? options.system.length : 0,
            tools: Array.isArray(options.tools) ? options.tools.map(x => x?.name ?? x?.id ?? '') : [],
            toolCount: Array.isArray(options.tools) ? options.tools.length : 0,
            messageCount: Array.isArray(options.messages) ? options.messages.length : 0,
            messages: (Array.isArray(options.messages) ? options.messages : []).map(m => ({
              role: m?.role,
              blocks: (Array.isArray(m?.content) ? m.content : []).map(b => b?.type ?? typeof b),
            })),
            maxTokens: options.maxTokens ?? null,
            reasoningEffort: options.reasoningEffort ?? null,
          })
          for await (const chunk of runTraeChat({ options, channel, model, cred: parseSecret(secret), signal: options.signal, trace, ctx })) {
            trace?.chunk(chunk)
            yield chunk
          }
        } finally {
          trace?.end()
        }
        return
      }

      // 豆包走私有 /chat/completion 协议（build_body + 私有 SSE），不是标准接口。
      if (channel.id === 'doubao') {
        for await (const chunk of runDoubaoChat({ options, channel, model, cred: parseSecret(secret), signal: options.signal, store })) {
          yield chunk
        }
        return
      }

      // 中国移动云盘 AI 走私有 chat/v2/add 协议（账号级模型切换 + 私有 SSE）。
      if (channel.id === 'mcloud') {
        for await (const chunk of runMcloudChat({ options, channel, model, cred: parseSecret(secret), signal: options.signal, store })) {
          yield chunk
        }
        return
      }

      // Qoder 系走加密信封，不是标准接口。
      if (channel.encryptedInfer === true) {
        if (typeof secret !== 'string' || secret === '') {
          yield finishError('Qoder 凭证读不出来，请重新登录', 'NO_CREDENTIAL')
          return
        }
        probe('chat.qoder', { channelId: channel.id, model })
        /**
         * ⚠️ 这里**不要**用 `trace`。
         *
         * 上面 TRAE 分支里的 `const trace = createTraeTrace(...)` 只活在那个
         * if 块里；Qoder 分支引用同名变量会抛 ReferenceError（可选链 `trace?.`
         * 救不了 —— 报的是「变量不存在」而不是「值为 undefined」）。
         * 表现就是每次 Qoder 对话立刻失败：「trace is not defined」。
         *
         * trae-trace 是 TRAE 的私有探针（要抓它的 SOLO 协议帧），Qoder 不需要。
         */
        for await (const chunk of runQoderChat({
          options, channel, model, cred: parseSecret(secret), signal: options.signal, store, account, ctx,
        })) {
          yield chunk
        }
        return
      }

      const anthropic = channel.wire === 'anthropic'
      // 解析一次凭证，后续既要用 token 又要用 device_mid 之类的元数据。
      const parsedForHeaders = parseSecret(secret)
      const chatPath = channel.chatPath !== '' ? channel.chatPath : anthropic ? '/v1/messages' : '/chat/completions'
      const url = `${channel.baseUrl}${chatPath}`
      const messages = await toChatMessages(options, ctx, options.signal)

      const body = anthropic
        ? {
            model,
            max_tokens: options.maxTokens ?? 8192,
            stream: true,
            system: messages.filter(m => m.role === 'system').map(m => m.content).join('\n\n') || undefined,
            messages: messages
              .filter(m => m.role !== 'system')
              .map(m => ({
                role: m.role === 'assistant' ? 'assistant' : 'user',
                content: typeof m.content === 'string' ? m.content : toAnthropicContent(m.content),
              })),
          }
        : {
            model,
            stream: true,
            stream_options: { include_usage: true },
            messages,
            ...(options.maxTokens ? { max_tokens: options.maxTokens } : {}),
            ...(typeof options.temperature === 'number' ? { temperature: options.temperature } : {}),
            ...(toToolDefs(options.tools) ? { tools: toToolDefs(options.tools) } : {}),
          }

      // 国内版网关（copilot.tencent.com）有一条 system 内容指纹：
      // 「Tokens prefixed with @ … + …workspace root…」同现于同一条
      // system 消息时 → 400/11128 "Illegal API invocation from an unapproved channel"。
      // 实测（2026-11-19，同一 token / IP / 会话头）：
      //   · 两句各自单独发 → 200；
      //   · 组合进同一条 system → 400（稳定复现，换序也 200）；
      //   · 把 "workspace root" 换成「工作区根目录」→ 完整真实 body（真实
      //     system 全文 + 6 user + 62 工具）200。
      // 这里只清洗「发送出去的 body 副本」：toChatMessages 之后的消息是新
      // 对象，改它不影响 options / 上下文原始内容。只对国内版（buddy）生效：
      // 国际版已验证正常，且它的会话 ID 派生含 systemKey，不能动。
      if (
        channel.id === 'buddy' && !anthropic && Array.isArray(body.messages)
        && body.messages.some(m => m && typeof m === 'object' && typeof m.role === 'string'
          && m.role.toLowerCase() === 'system' && typeof m.content === 'string'
          && m.content.includes('workspace root'))
      ) {
        for (const m of body.messages) {
          if (!m || typeof m !== 'object' || typeof m.role !== 'string'
            || m.role.toLowerCase() !== 'system' || typeof m.content !== 'string'
            || !m.content.includes('workspace root')) continue
          m.content = m.content.split('workspace root').join('工作区根目录')
        }
      }

      /**
       * WorkBuddy 国际版会话头（issue 2026-11-18 实测确认）。
       *
       * 国际网关 2026-10-15 起拒绝不带「会话身份三件套」的 chat 请求，
       * 一律 400 / 11128 "请求被拦截 / 不是官方客户端发出的"。
       * 实测（同一 token / body）：
       *   · 无会话头 + 首条是 user  → 400 / 11128
       *   · 会话三件套 + 首条是 system → 200 正常 SSE
       * 两条件**都**要满足（仅会话头、首条仍为 user 时也 11128）。
       *
       * 会话头取值规则（照抄官方 CLI 行为）：
       *   X-Conversation-ID：同一次对话内稳定（按首条用户消息派生）,
       *     WorkBuddy-Hub 用的就是它；跨请求不变。
       *   X-Conversation-Request-ID / X-Conversation-Message-ID：每请求新 UUID。
       *   X-Request-ID = X-Conversation-Message-ID（usageIdentity 才发，直接发）。
       *
       * 身份头（个人号）：
       *   X-User-Id = access_token 的 JWT sub（没有就不发 X-No-User-Id: 1）
       *   X-No-Enterprise-Id: 1（无企业） / X-Domain: www.workbuddy.ai（buddy 国内版用 copilot.tencent.com）
       *
       * 这些头对其它渠道零影响（workbuddy / buddy 才注入）。
       */

      // WorkBuddy 的 body 首条必须带 system，否则即使会话头齐了也 11128。
      // 这里在发送前就地修正 messages（不进上游 body 之外的地方）。
      // ⚠️ 必须先于 conversationId 计算：会话 ID 派生需要 system 键，
      //   首条是 user 时若不先补，导出的 X-Conversation-ID 会不一致。
      if (channel.id === 'workbuddy' && !anthropic) {
        const head = Array.isArray(body.messages) ? body.messages[0] : null
        if (
          !(head && typeof head === 'object' && head !== null
            && typeof head.role === 'string' && head.role.toLowerCase() === 'system')
        ) {
          body.messages = [
            { role: 'system', content: 'You are a helpful assistant.' },
            ...(Array.isArray(body.messages) ? body.messages : []),
          ]
        }
      }

      const wbIdentityHeaders = (channel.id === 'workbuddy' || channel.id === 'buddy' ? (() => {
        const claims = stableClaimsOf(parsedForHeaders?.access_token)
        const sub = claims?.sub
        // 会话 ID：国际版用「补了 system 后的消息」（要求 system 首条），
        // 国内版不补 system，直接用首条 user 派生（对齐 Hub conversationIdFor）。
        const conversationId = workbuddyConversationIdOf(body.messages ?? messages, { allowNoSystem: channel.id === 'buddy' })
        const messageId = randomUUID()
        return {
          // X-Conversation-ID 必须存在且为合法 UUID；导不出时退化为 per-request UUID。
          'X-Conversation-ID': conversationId ?? randomUUID(),
          'X-Conversation-Request-ID': randomUUID(),
          'X-Conversation-Message-ID': messageId,
          'X-Request-ID': messageId,
          ...(sub && typeof sub === 'string' && sub !== ''
            ? { 'X-User-Id': sub }
            : { 'X-No-User-Id': '1' }),
          'X-No-Enterprise-Id': '1',
          'X-Domain': channel.id === 'buddy' ? 'copilot.tencent.com' : 'www.workbuddy.ai',
        }
      })() : {})

      let response
      try {
        const reqHeaders = anthropic
          ? (() => {
              /**
               * anthropic 分支同样要用**解析后**的 token。
               *
               * MiniMax 的凭证是一整段 JSON，直接 `Bearer ${secret}`
               * 发出去的是 `Bearer {"access_token":...}` → 401 auth failed。
               * 和上面 OpenAI 分支同一个坑，之前只修了一半。
               */
              const token = parsedForHeaders?.access_token !== '' && parsedForHeaders?.access_token !== undefined
                ? parsedForHeaders.access_token
                : secret
              return {
                'content-type': 'application/json',
                // 大多数 anthropic 兼容端点用 x-api-key；
                // 但有的（MiniMax）要求标准 Bearer + anthropic-version，
                // 由渠道的 anthropicBearer 开关决定。
                ...(channel.anthropicBearer === true
                  ? { authorization: `Bearer ${token}` }
                  : { 'x-api-key': token }),
                // 凭证里带 device_mid 的（ZCode）也要带上，否则鉴权过不了。
                ...(parsedForHeaders?.device_mid
                  ? { 'x-device-mid': String(parsedForHeaders.device_mid) }
                  : {}),
                'anthropic-version': '2023-06-01',
              }
            })()
          : {
              'content-type': 'application/json',
              /**
               * 认证头。
               *
               * ⚠️ 这里必须用 `parseSecret` **解析后**的 access_token，
               * 不能用 `secret` 原文：Raccoon / MiniMax / WorkBuddy 这类的
               * 凭证是一整段 JSON（{access_token, refresh_token, ...}），
               * 直接塞进 `Bearer ${secret}` 发出去的是
               * `Bearer {"access_token":"dt-xxx",...}` —— 上游一律 401。
               *
               * 三种风格：
               *   · raw   → 凭证本身就是完整头值（cline 的 workos: 前缀）
               *   · token → 用 `token:` 这个头名（Loomy / 讯飞那套）
               *   · 其它  → 标准 `Authorization: Bearer`
               */
              ...(() => {
                const token = parsedForHeaders?.access_token !== '' && parsedForHeaders?.access_token !== undefined
                  ? parsedForHeaders.access_token
                  : secret
                if (channel.authStyle === 'token') return { token }
                return { authorization: channel.authStyle === 'raw' ? token : `Bearer ${token}` }
              })(),
              // 有些平台要额外头（Raccoon 的 X-Org-Code / X-Raccoon-Language 等），
              // 没有这些会被当成非法客户端。
              ...(channel.chatHeaders ?? {}),
              // WorkBuddy 系（国际版 + 国内版）：会话身份三件套 + 用户/企业/域头。
              // 放在 chatHeaders 之后，动态值覆盖静态配置。
              ...wbIdentityHeaders,
              // ZCode 的 X-Device-Mid 在凭证里（每次登录生成的 UUID），
              // 不是静态配置，所以单独从这里注入。
              ...(parsedForHeaders?.device_mid
                ? { 'x-device-mid': String(parsedForHeaders.device_mid) }
                : {}),
            }
        const reqBody = JSON.stringify(body)
        // 调试：buddy/workbuddy 对话请求完整落盘（脱敏），失败时能直接看到真实头部与 body 形状。
        if (channel.id === 'buddy' || channel.id === 'workbuddy') {
          try {
            const debugHeaders = {}
            for (const [k, v] of Object.entries(reqHeaders)) {
              const lk = String(k).toLowerCase()
              if (lk === 'authorization' || lk === 'x-api-key' || lk === 'token') {
                debugHeaders[k] = `<redacted ${String(v).slice(0, 12)}…>`
              } else {
                debugHeaders[k] = v
              }
            }
            let parsedBody = null
            try {
              parsedBody = JSON.parse(reqBody)
            } catch { /* 忽略 */ }
            const msgMeta = Array.isArray(parsedBody?.messages)
              ? parsedBody.messages.map(m => {
                  const c = m?.content
                  let shape = 'unknown'
                  let preview = ''
                  let blockTypes = null
                  if (typeof c === 'string') {
                    shape = 'string'
                    preview = c.slice(0, 120)
                  } else if (Array.isArray(c)) {
                    shape = `array(${c.length})`
                    blockTypes = c.map(b => b?.type ?? typeof b)
                    preview = JSON.stringify(c[0] ?? null).slice(0, 200)
                  } else if (c === null || c === undefined) {
                    shape = String(c)
                  } else {
                    shape = typeof c
                    preview = JSON.stringify(c).slice(0, 200)
                  }
                  return {
                    role: m?.role ?? null,
                    contentShape: shape,
                    contentPreview: preview,
                    blockTypes,
                    hasToolCalls: Array.isArray(m?.tool_calls) && m.tool_calls.length > 0,
                    toolCallIds: Array.isArray(m?.tool_calls)
                      ? m.tool_calls.map(tc => String(tc?.id ?? '').slice(0, 12))
                      : null,
                  }
                })
              : null
            fs.appendFileSync(
              path.join(PLUGIN_DIR, 'buddy-chat-debug.jsonl'),
              JSON.stringify({
                at: new Date().toISOString(),
                channel: channel.id,
                model,
                url,
                headers: debugHeaders,
                bodyRoles: Array.isArray(parsedBody?.messages) ? parsedBody.messages.map(m => m?.role) : null,
                messageMeta: msgMeta,
                // 完整 body（不截断）：这条 debug 文件本来就是给定位用的，落盘完整 JSON 一次到位。
                bodyFull: parsedBody,
                bodyLength: Buffer.byteLength(reqBody),
              }) + '\n',
              'utf8',
            )
          } catch { /* 调试落盘失败不影响主流程 */ }
        }
        response = await fastFetch(url, {
          method: 'POST',
          headers: reqHeaders,
          body: reqBody,
          signal: options.signal,
        })
      } catch (error) {
        recordChatFailure({
          provider: channel.id,
          model,
          url,
          stage: 'fetch',
          error: String(error?.message ?? error),
          cause: error?.cause ? String(error.cause?.message ?? error.cause) : '',
          credential: credentialShape(parseSecret(secret)),
        })
        yield finishError(`请求失败：${error?.message ?? error}`, 'TRANSPORT')
        return
      }

      if (!response.ok || !response.body) {
        const detail = await response.text().catch(() => '')
        recordChatFailure({
          provider: channel.id,
          model,
          url,
          stage: 'http',
          status: response.status,
          body: detail.slice(0, 600),
          credential: credentialShape(parseSecret(secret)),
        })
        // 额度用尽单独记一笔：界面能直接显示「约 X 小时后恢复」，
        // 不用等用户点进来才发现今天用不了。
        const quota = parseQuotaError(response.status, detail, response.headers, Date.now())
        if (quota !== null) {
          store.markQuota(channel.id, quota.untilMs, quota.kind, account?.id)
          const hours = Math.max(1, Math.round((quota.untilMs - Date.now()) / 3600000))
          // 账号被限制 ≠ 额度用完，别对用户说错话。
          const why = quota.kind === 'restricted' ? '账号暂时无法使用' : '今日免费额度已用完'
          yield finishError(`「${channel.name}」${why}，约 ${hours} 小时后恢复`, 'QUOTA_EXCEEDED')
          return
        }
        // 401/403 是当前账号凭证被拒；短暂冷却后再试，避免每轮都撞同一个坏账号。
        if ((response.status === 401 || response.status === 403) && account) {
          store.markQuota(channel.id, Date.now() + 60 * 60 * 1000, 'restricted', account.id)
        }
        yield finishError(`上游 ${response.status}：${detail.slice(0, 400)}`, `HTTP_${response.status}`)
        return
      }
      // 请求成功说明这个账号的额度没问题，只清它自己的占位。
      if (store.quotaOf(channel.id, account?.id) !== 0) {
        store.markQuota(channel.id, 0, 'quota', account?.id)
      }

      let nextIndex = 0
      let textIndex = -1
      let textAcc = ''
      let reasoningIndex = -1
      let reasoningAcc = ''
      const toolSlots = new Map()
      let usage
      let stopped = false

      const reader = response.body.getReader()
      const decoder = new TextDecoder()
      let buffer = ''

      try {
        while (true) {
          const { value, done } = await reader.read()
          if (done) break
          buffer += decoder.decode(value, { stream: true })
          const lines = buffer.split('\n')
          buffer = lines.pop() ?? ''
          for (const raw of lines) {
            const line = raw.trim()
            if (!line.startsWith('data:')) continue
            const payload = line.slice(5).trim()
            if (payload === '[DONE]') {
              stopped = true
              break
            }
            let frame
            try {
              frame = JSON.parse(payload)
            } catch {
              continue
            }

            if (frame.usage) usage = frame.usage

            /**
             * SSE 里的错误帧。
             *
             * 有些平台（LobsterAI 就是）**HTTP 给 200**，把错误塞进
             * `event: error` + `data: {"error":{...}}` 里。这些帧原本落到
             * 下面的 else 分支，因为没有 choices 而被静默忽略，最后只剩一个
             * 空的 finish(stop) —— 用户看到「返回空文本」，完全不知道
             * 自己账号已经被限制、几号几点恢复。
             *
             * 这里直接翻成可读的失败：优先取中文 message，其次英文，
             * 都没有才退回类型名。
             */
            if (frame.error !== undefined && frame.error !== null) {
              const e = frame.error
              const detail =
                (typeof e.message === 'string' && e.message !== '' ? e.message : '')
                || (typeof e.messageEn === 'string' && e.messageEn !== '' ? e.messageEn : '')
                || (typeof e === 'string' ? e : '')
                || JSON.stringify(e).slice(0, 300)
              const kind =
                e?.accountAccess?.state === 'TEMP_RESTRICTED' ? 'QUOTA_EXCEEDED' : 'SERVER'
              // 上游 SSE 里自带精确恢复时间（LobsterAI 的 restrictedUntil），
              // 把它写进额度台账，卡片上才能显示「约 X 小时后恢复」。
              // 没有就给个整点兜底（和 HTTP 分支的 1 小时兜底一致）。
              if (e?.accountAccess?.state === 'TEMP_RESTRICTED') {
                let untilMs = 0
                const rawRestored = String(e?.accountAccess?.restrictedUntil ?? '')
                if (rawRestored !== '') {
                  const parsed = Date.parse(rawRestored)
                  if (Number.isFinite(parsed)) untilMs = parsed
                }
                if (untilMs === 0) untilMs = Date.now() + 60 * 60 * 1000
                // 这是「账号被限制」，不是「额度用完」——额度还在，文案要分开。
                // 记到具体账号上：同渠道别的账号可能还是好的。
                store.markQuota(channel.id, untilMs, 'restricted', account?.id)
              }
              yield finishError(String(detail).replace(/\s+/g, ' ').slice(0, 400), kind)
              return
            }

            if (anthropic) {
              if (frame.type === 'content_block_delta' && frame.delta?.type === 'text_delta') {
                if (textIndex < 0) {
                  textIndex = nextIndex++
                  yield { type: 'block-start', index: textIndex, blockType: 'text' }
                }
                textAcc += frame.delta.text
                yield { type: 'text-delta', index: textIndex, text: frame.delta.text }
              } else if (frame.type === 'content_block_delta' && frame.delta?.type === 'thinking_delta') {
                if (reasoningIndex < 0) {
                  reasoningIndex = nextIndex++
                  yield { type: 'block-start', index: reasoningIndex, blockType: 'reasoning' }
                }
                reasoningAcc += frame.delta.thinking
                yield { type: 'reasoning-delta', index: reasoningIndex, text: frame.delta.thinking }
              } else if (frame.type === 'message_stop') {
                stopped = true
              }
            } else {
              const delta = frame.choices?.[0]?.delta
              if (typeof delta?.reasoning_content === 'string' && delta.reasoning_content !== '') {
                if (reasoningIndex < 0) {
                  reasoningIndex = nextIndex++
                  yield { type: 'block-start', index: reasoningIndex, blockType: 'reasoning' }
                }
                reasoningAcc += delta.reasoning_content
                yield { type: 'reasoning-delta', index: reasoningIndex, text: delta.reasoning_content }
              }
              if (typeof delta?.content === 'string' && delta.content !== '') {
                if (textIndex < 0) {
                  textIndex = nextIndex++
                  yield { type: 'block-start', index: textIndex, blockType: 'text' }
                }
                textAcc += delta.content
                yield { type: 'text-delta', index: textIndex, text: delta.content }
              }
              for (const call of delta?.tool_calls ?? []) {
                const slotKey = call.index ?? 0
                let slot = toolSlots.get(slotKey)
                if (slot === undefined) {
                  slot = { index: nextIndex++, id: String(call.id ?? ''), name: '', args: '' }
                  toolSlots.set(slotKey, slot)
                  yield { type: 'block-start', index: slot.index, blockType: 'tool-call' }
                }
                if (call.id) slot.id = String(call.id)
                if (call.function?.name) slot.name = call.function.name
                const piece = call.function?.arguments ?? ''
                if (piece !== '') {
                  slot.args += piece
                  yield { type: 'tool-call-delta', index: slot.index, id: slot.id, argumentsDelta: piece }
                }
              }
              if (frame.choices?.[0]?.finish_reason) stopped = true
            }
          }
          if (stopped) break
        }
      } catch (error) {
        if (options.signal?.aborted === true) {
          yield { type: 'finish', reason: { kind: 'aborted', failure: { message: 'request aborted', code: 'ABORTED' } } }
          return
        }
        yield finishError(`流读取失败：${error?.message ?? error}`, 'STREAM')
        return
      } finally {
        try {
          await reader.cancel()
        } catch {
          /* 已结束 */
        }
      }

      if (reasoningIndex >= 0) {
        yield { type: 'block-end', index: reasoningIndex, block: { type: 'reasoning', text: reasoningAcc } }
      }
      if (textIndex >= 0) {
        yield { type: 'block-end', index: textIndex, block: { type: 'text', text: textAcc } }
      }
      for (const slot of toolSlots.values()) {
        yield {
          type: 'block-end',
          index: slot.index,
          block: {
            type: 'tool-call',
            id: slot.id,
            name: slot.name,
            arguments: slot.args === '' ? '{}' : slot.args,
          },
        }
      }
      if (usage) {
        const promptTotal = Number(usage.prompt_tokens ?? usage.input_tokens ?? 0)
        const output = Number(usage.completion_tokens ?? usage.output_tokens ?? 0)
        const cached = Math.min(Math.max(0, cacheReadTokensOf(usage)), Math.max(0, promptTotal))
        yield {
          type: 'usage',
          usage: {
            inputTokens: Math.max(0, promptTotal - cached),
            outputTokens: output,
            cacheReadTokens: cached,
            totalTokens: promptTotal + output,
          },
        }
      }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }

    /**
     * 失败自动换账号重试。
     *
     * 只换**账号本身有问题**的失败：额度用尽、被封禁、401/403、凭证读不出来。
     * 网络超时和 5xx 不换 —— 那是线路或上游的问题，换账号大概率一样失败，
     * 白白多等一轮还把账号队列拖慢。
     *
     * 一个硬边界：只在**一个字都还没吐出去**的时候换。一旦上游已经吐了 delta，
     * 这段内容就已经进了对话记录，换账号重来会把两段回答拼在一起，比直接报错更糟。
     * 所以判据是「失败前没有向内核发出任何 chunk」。
     */
    const RETRYABLE = new Set(['QUOTA_EXCEEDED', 'HTTP_401', 'HTTP_403', 'CREDENTIAL', 'NO_CREDENTIAL'])

    // 匿名渠道（OpenCode）只有一个虚拟身份，没有账号可换，也就没有重试。
    const candidates =
      channel.anonymous === true
        ? [{ account: null, secret }]
        : usableAccounts.map((row, idx) => ({ account: row.account, secret: idx === 0 ? secret : '' }))

    for (let i = 0; i < candidates.length; i++) {
      const cand = candidates[i]
      // 换账号重试探针：每次尝试前记录当前轮到哪个账号。
      probe('account.attempt', {
        channelId: channel.id,
        attempt: i + 1,
        total: candidates.length,
        accountId: cand.account ? cand.account.id : 'anonymous',
      })
      // 第一个之外的账号凭证还没读过；读不出来就试下一个，全部损坏才报错。
      if (cand.secret === '') {
        try {
          cand.secret = await loadCredential(ctx, cand.account.credentialRef)
        } catch {
          cand.secret = ''
        }
        if (typeof cand.secret !== 'string' || cand.secret === '') {
          if (i + 1 < candidates.length) continue
          yield finishError(`账号 ${cand.account.nickname} 的凭证读不出来，请重新添加`, 'NO_CREDENTIAL')
          return
        }
      }

      let chunks = 0
      let retried = false
      for await (const chunk of attemptOnce(cand)) {
        const isError = chunk?.type === 'finish' && chunk?.reason?.kind === 'error'
        if (isError) {
          const failCode = String(chunk.reason.failure?.code ?? '')
          /**
           * 把这个账号的问题记进台账 —— **不管后面还有没有账号可换**。
           *
           * 有些渠道（TRAE 的 code:4008、Qoder 的 Billing daily count exceeded）
           * 额度错误是**在 SSE 流里**以 finish(QUOTA_EXCEEDED) 报出来的，
           * 走不到外层 HTTP 分支的 markQuota，于是卡片上一直没有「约 X 小时
           * 后恢复」，下一轮还会傻乎乎地先撞同一个已用尽的账号。
           *
           * 位置很关键：早期版本把这段塞在「还有下一个账号」的换号分支里，
           * 结果**最后一个账号**失败时不记 —— 而最后一个账号恰恰是最容易被
           * 用尽的那个（前面的都试过了）。所以记台账要在换不换号之前做。
           *
           * 只记标记、不动 enabled —— 额度恢复后账号自己就回来了。
           */
          if (cand.account && chunks === 0 && RETRYABLE.has(failCode)) {
            if (failCode === 'QUOTA_EXCEEDED') {
              // 上游没给精确恢复时间时，按「次日零点」兜底（额度按天重置）。
              const nextMidnight = new Date()
              nextMidnight.setHours(24, 0, 0, 0)
              store.markQuota(channel.id, nextMidnight.getTime(), 'quota', cand.account.id)
            } else if (failCode === 'HTTP_401' || failCode === 'HTTP_403') {
              // 凭证被拒：不是额度问题，短暂冷却，别每轮都撞同一个坏号。
              store.markQuota(channel.id, Date.now() + 60 * 60 * 1000, 'restricted', cand.account.id)
            }
          }
          // 一个字都没吐 + 是账号问题 + 后面还有账号 → 丢掉这个错误，换下一个。
          if (chunks === 0 && RETRYABLE.has(failCode) && i + 1 < candidates.length) {
            // 失败换号探针：哪个账号、因什么代码、被换成下一个。
            probe('account.failover', {
              channelId: channel.id,
              from: cand.account ? cand.account.id : 'anonymous',
              fromIdx: i,
              code: failCode,
              reason: String(chunk.reason?.message ?? '').slice(0, 200),
            })
            retried = true
            break
          }
        }
        chunks += 1
        yield chunk
      }
      if (retried) continue
      // 兜底：上游什么都没回也不能让这一轮悬着。
      if (chunks === 0) yield finishError('上游没有返回任何内容', 'EMPTY')
      return
    }
  }
}

/* ── RPC ─────────────────────────────────────────────────────────────── */

/**
 * 内核 connection 的 server-response 信封：
 *   { type: 'server-response', rpcId, result }
 * `result` 里装的是处理方法自己的返回值（{ ok, value } 或 { ok, error }），
 * 原样放入，不拆字段。失败时 error 必须带 `details: {}`，否则内核把它判成
 * invalid server-response result。
 */
function reply(rpcId, result) {
  const value =
    typeof result === 'object' && result !== null && result.ok === false
      ? { ...result, error: { ...result.error, details: {} } }
      : result
  return Response.json({ type: 'server-response', rpcId, result: value })
}

/* ── 模型拉取与每日自动刷新 ────────────────────────────────────────── */

/**
 * 拉一个渠道的模型清单（手动点「拉取模型」和每天自动刷新共用）。
 *
 * 返回 { ok, changed, count, visionCount, message }。失败时**不动**已有清单 ——
 * 上游抖一下就把模型清空是最糟的结果。
 */
async function pullChannelModels({ store, ctx, channel }) {
  /**
   * 有些平台**根本没有模型列表接口** —— 它们的模型清单是客户端的硬编码表
   * （dsh-our-free-model 里叫 fallbackModels）。对这些渠道发「拉取模型」
   * 必然 404，那不是失败，是本来就没有。
   *
   * 标记 staticModels 之后这里直接跳过：清单继续用预设，也不记失败，
   * 免得界面上天天挂着一排「刷新失败」让人以为坏了。
   */
  if (channel.staticModels === true) {
    return { ok: true, skipped: true, changed: false, count: channel.models.length, visionCount: 0 }
  }
  // 匿名渠道没有账号也能用。
  if (channel.anonymous === true) {
    return { ok: false, reason: 'anonymous', message: '匿名渠道无需拉取（清单是预设）' }
  }
  const available = rankAccounts(store, channel.id).filter(row => row.usable)
  if (available.length === 0) return { ok: false, reason: 'no-account', message: '没有可用账号（已停用或尚在冷却）' }
  let secret = ''
  for (const { account } of available) {
    try {
      secret = await loadCredential(ctx, account.credentialRef)
    } catch {
      secret = ''
    }
    if (typeof secret === 'string' && secret !== '') break
  }
  if (typeof secret !== 'string' || secret === '') {
    const notReady = credentialsOf(ctx) === undefined
    return {
      ok: false,
      reason: notReady ? 'not-ready' : 'credential',
      retriable: notReady,
      message: notReady ? 'credentials 服务还没就绪' : '所有可用账号的凭证都读不出来',
    }
  }
  let found = null
  try {
    found = await discoverModelsWithCaps(channel, secret)
  } catch (error) {
    return { ok: false, reason: 'upstream', message: String(error?.message ?? error) }
  }
  const ids = Array.isArray(found?.models) ? found.models : []
  if (ids.length === 0) {
    return { ok: false, reason: 'empty', message: `上游没有返回模型；已保留现有 ${channel.models.length} 个` }
  }
  const changed =
    ids.length !== channel.models.length || ids.some((id, at) => channel.models[at] !== id)
  channel.models = ids
  if (found.caps !== null && typeof found.caps === 'object') store.setCaps(channel.id, found.caps)
  const visionCount = Object.values(found.caps ?? {}).filter(c => c?.vision === true).length
  return { ok: true, changed, count: ids.length, visionCount }
}

/**
 * 每天自动刷新：以**本地日期**为界，跨天后的第一次运行拉一次全部渠道。
 *
 * 为什么不用定时器：插件只在用户打开时才有机会跑，容器里的进程随时可能
 * 被挂起。所以用「上次刷新是哪个日期」来判断，跨天才拉 ——
 * 17:00 打开拉过，18:00 再打开不拉；第二天 6:00 打开才拉。
 *
 * 只拉有启用账号的渠道；没账号的跳过（拉了必失败）。单个渠道失败不影响
 * 其它渠道，旧清单原样保留，失败原因记在 store.refreshFailures 里给界面提示。
 */
/**
 * 刷新各渠道的「可用积分」，供模型选择器的分组标题使用。
 *
 * 只统计**健康**账号：启用、没被额度/受限标记、凭证没过期。这样标题上的
 * 数字就是「现在真能用掉多少」，而不是把被封的、过期的账号余额也算进去
 * 虚高。判据与 rankAccounts 的 `usable` 完全一致，不另立一套标准。
 *
 * 刻意吞掉所有异常：标题少个积分是小事，绝不能让它影响插件启动或路由注册。
 */
function healthyAccountsOf(store, channelId) {
  // 与失败重试挑账号用的是同一个 `usable` 判据（启用 + 没被额度/受限标记），
  // 不另立一套「可用」标准 —— 否则标题上的数字会和实际能用的账号对不上。
  return rankAccounts(store, channelId)
    .filter(row => row.usable)
    .map(row => row.account)
}

async function refreshHeadingCredits({ store, ctx, adapter, logger }) {
  const channels = store.state.channels.filter(
    channel => channel.enabled !== false && CHANNEL_FEATURES[channel.id]?.balance === true,
  )
  if (channels.length === 0) return { channels: 0 }
  const one = async channel => {
    // 一个渠道内只查健康账号；顺序与失败重试用的顺序一致，便于对照。
    const healthy = healthyAccountsOf(store, channel.id)
    const healthyIds = new Set(healthy.map(account => String(account.id)))
    // 先把这个渠道里**不再是健康账号**的旧余额清掉：账号被停用/限额/受限后
    // 它不该继续挂在缓存里。不清的话，它日后恢复健康时，会拿着一笔已经过期
    // 的旧数字重新出现在合计里。
    const table = adapter.credits.get(channel.id)
    if (table !== undefined) {
      for (const accountId of [...table.keys()]) {
        if (!healthyIds.has(accountId)) table.delete(accountId)
      }
      if (table.size === 0) adapter.credits.delete(channel.id)
    }
    // 凭证过期快照整份重建：这一趟会把每个健康账号的凭据都读一遍，过期与否
    // 正好一次判清。不重建的话，换过凭证的账号会一直挂着旧的「已过期」。
    const expired = new Set()
    let unit = ''
    let got = 0
    for (const account of healthy) {
      try {
        const secret = await loadCredential(ctx, account.credentialRef)
        if (typeof secret !== 'string' || secret === '') continue
        const expiresAt = credentialExpiryOf(secret)
        if (expiresAt !== 0 && expiresAt <= Date.now()) {
          expired.add(String(account.id))
          continue
        }
        const value = await fetchCredits(channel, secret)
        const remaining = Number(value?.remaining)
        if (!Number.isFinite(remaining)) continue
        // 按账号记账：合计交给 usableCreditsOf 现算，这样账号一被标记，
        // 标题立刻少掉它，不用等下一轮联网。
        adapter.setAccountCredits(channel.id, account.id, remaining, value?.unit)
        got += 1
        if (unit === '' && typeof value?.unit === 'string') unit = value.unit
      } catch (error) {
        logger.warn(`[account-models] 查 ${channel.id}/${account.nickname} 余额失败: ${String(error?.message ?? error)}`)
      }
    }
    if (unit !== '') adapter.units.set(channel.id, unit)
    if (expired.size === 0) adapter.expiredCredits.delete(channel.id)
    else adapter.expiredCredits.set(channel.id, expired)
    const { total, count } = adapter.usableCreditsOf(channel.id)
    return { channelId: channel.id, total, count, accounts: healthy.length, got }
  }
  // 与 credits.summary 同样的并发：每家余额接口本来就慢，再压上去会被限流。
  const rows = await runWithConcurrency(channels, CREDITS_CONCURRENCY, one)
  return { channels: channels.length, rows }
}

async function autoRefreshModels({ store, ctx, logger, reRegister }) {
  const offset = Number.isFinite(store.state.autoRefreshUtcOffsetMin)
    ? store.state.autoRefreshUtcOffsetMin
    : AUTO_REFRESH_UTC_OFFSET_MIN
  const today = localDateKey(new Date(), offset)
  if (store.state.lastAutoRefresh === today) return { skipped: true, date: today }
  // credentials 服务还没挂上就什么都别做：占掉日期会让今天再也不刷新，
  // 记失败又会给用户一堆假的错误标记。等下次启动再说。
  if (credentialsOf(ctx) === undefined) {
    logger.warn('[account-models] credentials 服务未就绪，跳过自动刷新')
    return { skipped: true, date: today, reason: 'not-ready' }
  }
  // 先占位再干活：万一拉到一半进程被杀，也不会陷入「每次打开都重拉」。
  store.state.lastAutoRefresh = today
  store.state.refreshFailures = {}
  store.save()

  /**
   * 要刷新的渠道：至少还有一个**没有停用**的账号。
   *
   * 不直接用 `enabledAccount()` —— 那个只挑第一个启用账号，渠道里账号全在
   * 冷却时它照样把渠道算进来，白跑一轮拉取。这里只看有没有启用账号，剩下
   * 交给 `pullChannelModels` 自己判断「当前有没有能用的」。
   */
  const targets = store.state.channels.filter(
    channel => rankAccounts(store, channel.id).some(row => row.enabled),
  )
  const results = []
  for (const channel of targets) {
    // 一个渠道一个渠道串行拉：并发容易被上游限流，且拉取本来就一天一次。
    const outcome = await pullChannelModels({ store, ctx, channel })
    if (outcome.ok !== true) {
      store.state.refreshFailures[channel.id] = outcome.message ?? '刷新失败'
      logger.warn(`[account-models] 自动刷新 ${channel.id} 失败: ${outcome.message}`)
    }
    results.push({ channelId: channel.id, ...outcome })
  }
  store.state.lastAutoRefreshAt = Date.now()
  store.save()
  // 清单变了才需要重注册；没变就别推倒已有路由。
  if (results.some(r => r.ok === true && r.changed === true)) {
    try {
      reRegister()
    } catch (error) {
      logger.warn(`[account-models] 自动刷新后重注册失败: ${String(error?.message ?? error)}`)
    }
  }
  return { skipped: false, date: today, results }
}

/* ── 云端账号同步 ────────────────────────────────────────────────────────
 *
 * 这里的「云端账号」不是另建一套账号体系，而是**一个 GitHub 仓库**：
 *   scripts/trae_accounts.json      ← TRAE 签到账号（脚本读的那个文件）
 *   scripts/qodercn_accounts.json   ← Qoder 中国版签到账号
 * 手机上的「定时云签」APK 也是这么存的，所以插件登录同一个仓库之后，
 * 两边看到的就是同一批账号 —— 这就是「账号互通」的全部含义。
 *
 * 几个刻意的设计：
 *   · 登录是**可选**的。没登录时这里所有函数都直接返回，插件照常能用。
 *   · 令牌不落进 accounts.json，走 DSH 的凭证库（AM_CLOUD_GITHUB）。
 *   · 仓库归属人永远是**登录的那个人**（GET /user 的 login），不跟着手填跑，
 *     免得 token 和 owner 对不上导致 404 一片。
 *   · 推送是**并集**：云端独有的账号一律保留，只按 uid 覆盖同一个人。
 *   · 只有 TRAE 和 Qoder 中国版参与同步，其它渠道纯本地。
 */

const CLOUD_TOKEN_REF = 'AM_CLOUD_GITHUB'
const CLOUD_API = 'https://api.github.com'
const CLOUD_DEFAULT_REPO = 'ai-sign'
const CLOUD_FALLBACK_BRANCH = 'main'
const CLOUD_TIMEOUT_MS = 20000
const CLOUD_UA = 'dsh-account-models'

/**
 * 参与云端同步的渠道表。
 *
 * 路径照抄 APK 里的 GithubConfig：两边必须写同一个文件，否则「互通」就是空话。
 */
const CLOUD_CHANNELS = {
  trae: {
    file: 'scripts/trae_accounts.json',
    workflow: '.github/workflows/trae-checkin.yml',
    label: 'TRAE',
    // sign_logs.json 里记录该渠道用的 platform 标签。
    logPlatform: 'TRAE',
  },
  qodercn: {
    file: 'scripts/qodercn_accounts.json',
    workflow: '.github/workflows/qodercn-checkin.yml',
    label: 'Qoder 中国版',
    logPlatform: 'QoderCn',
  },
  loomy: {
    file: 'scripts/loomy_accounts.json',
    workflow: '.github/workflows/loomy-checkin.yml',
    label: 'Loomy',
    logPlatform: 'Loomy',
  },
  // WorkBuddy-国内版（CodeBuddy）：与 sign-app 共用 scripts/workbuddy_accounts.json。
  // 云端脚本按 domain 分流：domain=www.codebuddy.cn 的条目打 copilot.tencent.com
  // （国内），其余打 workbuddy.ai（国际）。所以国内/国际版同写一个文件也互不干扰。
  // 与 sign-app（WorkBuddyAccountStore 上传的 camelCase 格式）保持一致：
  // accessToken/refreshToken/uid/domain/enterpriseId/nickname/label。
  buddy: {
    file: 'scripts/workbuddy_accounts.json',
    workflow: '.github/workflows/workbuddy-checkin.yml',
    label: 'WorkBuddy-国内版',
    logPlatform: 'WorkBuddy',
    // 与 sign-app WorkBuddyAccountStore 双向兼容：对方读 camelCase，我们也在 camel 键
    // 上双写一份，避免软件读不到/读到旧值。脚本端 _g() 两种都认。
    camel: true,
    // WorkBuddy 国内版：独立云端文件 workbuddy_accounts.json（有签到 workflow）。
  },
  // WorkBuddy 国际版（workbuddy.ai）：独立云端文件 workbuddy-intl-accounts.json，
  // 与国内版物理隔离——国内版签到脚本 refresh_token() 硬编码打 copilot.tencent.com，
  // 共用文件会把国际版 token 用 CN 端点刷新、污染凭证。国际版**没有签到接口**，
  // noCheckin=true：只做凭证双向同步，不触发 workflow。模型/登录早已支持
  // （PRESETS.workbuddy，am-workbuddy）。与 sign-app 国际版渠道（buddyintl/8794）同文件。
  workbuddy: {
    file: 'scripts/workbuddy-intl-accounts.json',
    workflow: '.github/workflows/workbuddy-checkin.yml',
    label: 'WorkBuddy 国际版',
    logPlatform: 'WorkBuddyIntl',
    camel: true,
    noCheckin: true,
  },
  // LobsterAI（有道）：与 sign-app 共用 scripts/lobsterai_accounts.json，明文凭证
  // （access_token / refresh_token / user_id / nickname / keyfrom / uuid / expires_at），
  // 脚本端 _g() 同时认 snake_case 与 camelCase。
  lobsterai: {
    file: 'scripts/lobsterai_accounts.json',
    workflow: '.github/workflows/lobsterai-checkin.yml',
    label: 'LobsterAI',
    logPlatform: 'LobsterAI',
  },
  // 豆包：cookie 明文完整串（签到脚本靠它 + a_bogus 签名调私有接口）。
  // uid 从 sessionid 派生，脚本里也能自己算，这里带上是给账号池去重/显示用。
  doubao: {
    file: 'scripts/doubao_accounts.json',
    workflow: '.github/workflows/doubao-checkin.yml',
    label: '豆包',
    logPlatform: 'Doubao',
  },
  // 中国移动云盘：凭证 = Basic 整串（明文），uid 用手机号。上游无签到/积分接口，
  // 这里接入只为账号双向同步（软件拉账号用于模型网关），workflow 字段占位不触发签到。
  mcloud: {
    file: 'scripts/mcloud_accounts.json',
    workflow: '.github/workflows/mcloud-checkin.yml',
    label: '中国移动云盘',
    logPlatform: 'Mcloud',
  },
}

/** 全新账号要铺进仓库的东西。已存在的一律不覆盖。 */
const CLOUD_SEEDS = [
  { path: 'scripts/trae_checkin_multi.py', src: 'trae_checkin_multi.py' },
  { path: 'scripts/qodercn_checkin_multi.py', src: 'qodercn_checkin_multi.py' },
  { path: 'scripts/loomy_checkin_multi.py', src: 'loomy_checkin_multi.py' },
  { path: 'scripts/workbuddy_checkin_multi.py', src: 'workbuddy_checkin_multi.py' },
  { path: 'scripts/lobsterai_checkin_multi.py', src: 'lobsterai_checkin_multi.py' },
  { path: '.github/workflows/trae-checkin.yml', src: 'trae-checkin.yml', needsWorkflow: true },
  { path: '.github/workflows/qodercn-checkin.yml', src: 'qodercn-checkin.yml', needsWorkflow: true },
  { path: '.github/workflows/loomy-checkin.yml', src: 'loomy-checkin.yml', needsWorkflow: true },
  { path: '.github/workflows/workbuddy-checkin.yml', src: 'workbuddy-checkin.yml', needsWorkflow: true },
  { path: '.github/workflows/lobsterai-checkin.yml', src: 'lobsterai-checkin.yml', needsWorkflow: true },
  { path: 'scripts/doubao_checkin_multi.py', src: 'doubao_checkin_multi.py' },
  { path: 'scripts/doubao_bdms_sign.mjs', src: 'doubao_bdms_sign.mjs' },
  { path: 'scripts/doubao-bdms-sdk.js', src: 'doubao-bdms-sdk.js' },
  { path: '.github/workflows/doubao-checkin.yml', src: 'doubao-checkin.yml', needsWorkflow: true },
]

/**
 * 本次 DSH 进程的标识。
 *
 * 「每次首次打开插件自动更新一次，后面再打开就不更新了」——判定依据只能是
 * 进程级的东西：进程重启后这个值变了，就再拉一次。写在 accounts.json 里
 * （cloud.lastBootSync），插件重载但进程没换时不会重复拉。
 */
const CLOUD_BOOT_ID = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`

function cloudSleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function cloudEntryOf(channelId) {
  return CLOUD_CHANNELS[channelId] ?? null
}

/** 取（必要时就地建）accounts.json 里的 cloud 段。改完记得 store.save()。 */
function cloudMetaOf(store) {
  const state = store.state
  let cloud = state.cloud
  if (!cloud || typeof cloud !== 'object' || Array.isArray(cloud)) {
    cloud = {}
    state.cloud = cloud
  }
  if (typeof cloud.owner !== 'string') cloud.owner = ''
  if (typeof cloud.repo !== 'string') cloud.repo = ''
  if (typeof cloud.branch !== 'string') cloud.branch = ''
  if (typeof cloud.login !== 'string') cloud.login = ''
  if (!Number.isFinite(cloud.lastSync)) cloud.lastSync = 0
  if (!Number.isFinite(cloud.lastPush)) cloud.lastPush = 0
  if (typeof cloud.lastBootSync !== 'string') cloud.lastBootSync = ''
  if (typeof cloud.lastError !== 'string') cloud.lastError = ''
  if (!cloud.checked || typeof cloud.checked !== 'object' || Array.isArray(cloud.checked)) cloud.checked = {}
  return cloud
}

async function cloudTokenOf(ctx) {
  try {
    const value = await loadCredential(ctx, CLOUD_TOKEN_REF)
    return typeof value === 'string' ? value.trim() : ''
  } catch {
    return ''
  }
}

async function cloudStatusOf(store, ctx) {
  const meta = cloudMetaOf(store)
  const token = await cloudTokenOf(ctx)
  return {
    configured: token !== '',
    owner: meta.owner,
    repo: meta.repo,
    branch: meta.branch,
    login: meta.login,
    lastSync: meta.lastSync,
    lastPush: meta.lastPush,
    lastError: meta.lastError,
    channels: Object.keys(CLOUD_CHANNELS),
    // 无签到接口的渠道（如 WorkBuddy 国际版）：参与云端同步但不触发 workflow，
    // 客户端据此隐藏「立即签到」按钮。
    noCheckinChannels: Object.keys(CLOUD_CHANNELS).filter(id => CLOUD_CHANNELS[id].noCheckin === true),
    checked: { ...meta.checked },
  }
}

/**
 * 打一个 GitHub REST 请求。
 *
 * 走 fastFetch 而不是 fetch：这台机器的 /etc/resolv.conf 首选 DNS 是不通的
 * 8.8.8.8，裸 fetch 每个请求先白等六秒。fastFetch 自带 cachedLookup，
 * 实测 1.2–2.4 秒。
 */
async function ghRequest(token, method, apiPath, body, extra) {
  const url = apiPath.startsWith('http') ? apiPath : `${CLOUD_API}${apiPath}`
  const headers = {
    accept: 'application/vnd.github+json',
    'x-github-api-version': '2022-11-28',
    'user-agent': CLOUD_UA,
    ...(token !== '' ? { authorization: `Bearer ${token}` } : {}),
  }
  const init = { method, headers, timeoutMs: Number(extra?.timeoutMs ?? CLOUD_TIMEOUT_MS) }
  if (body !== undefined) {
    headers['content-type'] = 'application/json'
    init.body = JSON.stringify(body)
  }
  const response = await fastFetch(url, init)
  const text = await response.text()
  let json = null
  try {
    json = text === '' ? null : JSON.parse(text)
  } catch {
    json = null
  }
  return { status: response.status, ok: response.ok === true, headers: response.headers, text, json }
}

function ghMessageOf(res, fallback) {
  const message = res && res.json && typeof res.json.message === 'string' ? res.json.message : ''
  if (message !== '') return message
  const text = typeof res?.text === 'string' ? res.text.trim() : ''
  if (text !== '' && text.length <= 200) return text
  return fallback
}

/** 仓库名清洗：GitHub 只认字母数字和 . _ - */
function sanitizeRepoName(raw) {
  const cleaned = String(raw ?? '')
    .trim()
    .replace(/[^a-zA-Z0-9_.-]/g, '-')
    .replace(/^[-.]+/, '')
    .slice(0, 100)
  return cleaned === '' ? CLOUD_DEFAULT_REPO : cleaned
}

function encodeCloudPath(filePath) {
  return String(filePath)
    .split('/')
    .map(part => encodeURIComponent(part))
    .join('/')
}

/**
 * 找仓库；没有就建。
 *
 * 名字被占用（422 / already exists）时往后顺延 ai-sign-1 … ai-sign-9，
 * 这样「全新账号」不用先手动去建仓库。
 */
async function ensureCloudRepo(token, owner, repoInput) {
  const base = sanitizeRepoName(repoInput)
  for (let index = 0; index <= 9; index += 1) {
    const name = index === 0 ? base : `${base}-${index}`
    let res
    try {
      res = await ghRequest(token, 'GET', `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`)
    } catch (error) {
      return { ok: false, error: `连不上 GitHub：${String(error?.message ?? error)}` }
    }
    if (res.status === 200 && res.json && typeof res.json === 'object') {
      const canPush = res.json.permissions?.push === true || res.json.permissions?.admin === true
      if (canPush !== true) {
        return { ok: false, error: `仓库 ${owner}/${name} 已存在，但当前令牌没有写权限` }
      }
      return {
        ok: true,
        repo: name,
        created: false,
        branch: typeof res.json.default_branch === 'string' ? res.json.default_branch : '',
      }
    }
    if (res.status !== 404) {
      return { ok: false, error: `读取仓库失败：${ghMessageOf(res, `HTTP ${res.status}`)}` }
    }
    let created
    try {
      created = await ghRequest(token, 'POST', '/user/repos', {
        name,
        private: true,
        auto_init: true,
        description: '定时云签 · 签到账号与脚本',
      })
    } catch (error) {
      return { ok: false, error: `创建仓库失败：${String(error?.message ?? error)}` }
    }
    if (created.ok === true && created.json && typeof created.json === 'object') {
      return {
        ok: true,
        repo: name,
        created: true,
        branch: typeof created.json.default_branch === 'string' ? created.json.default_branch : '',
      }
    }
    const message = ghMessageOf(created, `HTTP ${created.status}`)
    // 名字被别人占了（私有仓库看不见 → 404，但建的时候会撞名），换下一个。
    if (created.status === 422 || /already exists/i.test(message)) continue
    return { ok: false, error: `创建仓库失败：${message}` }
  }
  return { ok: false, error: `仓库名 ${base} 到 ${base}-9 都被占用了，请换一个名字` }
}

async function ghContentsGet(token, owner, repo, filePath, branch) {
  const query = branch === '' ? '' : `?ref=${encodeURIComponent(branch)}`
  const res = await ghRequest(
    token,
    'GET',
    `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/contents/${encodeCloudPath(filePath)}${query}`,
  )
  if (res.status === 404) return { ok: true, exists: false, sha: '', text: '' }
  if (res.ok !== true || !res.json || typeof res.json !== 'object') {
    return { ok: false, error: `读取 ${filePath} 失败：${ghMessageOf(res, `HTTP ${res.status}`)}` }
  }
  const content = typeof res.json.content === 'string' ? res.json.content.replace(/\s+/g, '') : ''
  let text = ''
  if (content !== '') {
    try {
      text = Buffer.from(content, 'base64').toString('utf8')
    } catch {
      text = ''
    }
  }
  return { ok: true, exists: true, sha: String(res.json.sha ?? ''), text }
}

async function ghContentsPut(token, owner, repo, filePath, branch, text, message, sha) {
  const body = {
    message,
    content: Buffer.from(String(text), 'utf8').toString('base64'),
    ...(branch !== '' ? { branch } : {}),
    ...(sha !== '' ? { sha } : {}),
  }
  const res = await ghRequest(
    token,
    'PUT',
    `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/contents/${encodeCloudPath(filePath)}`,
    body,
  )
  if (res.ok === true) return { ok: true }
  return { ok: false, error: `写入 ${filePath} 失败：${ghMessageOf(res, `HTTP ${res.status}`)}` }
}

/** 云端那个 JSON 是数组（也可能被谁包成 {accounts:[…]}）。读不出来返回 null。 */
function cloudListOf(text) {
  const trimmed = String(text ?? '').trim()
  if (trimmed === '') return []
  let parsed
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    return null
  }
  const list = Array.isArray(parsed) ? parsed : parsed && typeof parsed === 'object' && Array.isArray(parsed.accounts) ? parsed.accounts : null
  return list === null ? null : list.filter(item => item && typeof item === 'object' && !Array.isArray(item))
}

function cloudUidOf(entry) {
  if (!entry || typeof entry !== 'object') return ''
  for (const key of ['uid', 'user_id', 'userId', 'userid']) {
    const value = entry[key]
    if (typeof value === 'string' && value.trim() !== '') return value.trim()
    if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  }
  return ''
}

/**
 * 昵称是不是「占位名」—— 即用户没真起名、系统拿渠道显示名顶上。
 *
 * 判定：空串、等于 channelId（大小写/空格不敏感）、等于渠道显示名、
 * 或形如 `LobsterA`（渠道名前 8 字符）。这类名字推到云端会让两个账号
 * 显示成同一个，必须跳过。
 */
function isPlaceholderNickname(nickname, channelId, entryCfg) {
  if (typeof nickname !== 'string') return true
  const text = nickname.trim()
  if (text === '') return true
  const norm = v => String(v ?? '').trim().toLowerCase().replace(/[\s_-]+/g, '')
  const target = norm(text)
  if (target === '') return true
  if (target === norm(channelId)) return true
  if (entryCfg && target === norm(entryCfg.label)) return true
  // `LobsterA` / `LobsterAI` 这种：渠道名前 8 个字符就开头的，也算占位
  const cid = norm(channelId)
  if (cid.length >= 6 && target.startsWith(cid.slice(0, 8))) return true
  return false
}

/** 从账号的 identity 字段里取 uid（`uid:1` / `jwt.sub:1` / `user_id:1` 都认）。 */
function uidFromIdentity(identity) {
  if (typeof identity !== 'string') return ''
  const text = identity.trim()
  if (text === '') return ''
  const idx = text.indexOf(':')
  if (idx <= 0) return ''
  const key = text.slice(0, idx)
  const value = text.slice(idx + 1).trim()
  if (value === '') return ''
  if (key !== 'uid' && key !== 'user_id' && key !== 'userId' && key !== 'jwt.sub' && key !== 'jwt.uid' && key !== 'jwt.user_id' && key !== 'jwt.userId') return ''
  return value
}

function cloudTextOf(entry, keys) {
  if (!entry || typeof entry !== 'object') return ''
  for (const key of keys) {
    const value = entry[key]
    if (typeof value === 'string' && value.trim() !== '') return value.trim()
    if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  }
  return ''
}

/**
 * WorkBuddy 国内/国际版共用 workbuddy_accounts.json，用 domain 分流。
 * 返回 'intl'（workbuddy.ai）或 'cn'（其余，含空值 —— 空值按国内处理，
 * 兼容历史条目）。推/拉/删三处都用它做隔离，避免两个渠道互相串账号。
 */
function workbuddyDomainScope(entry) {
  const domain = cloudTextOf(entry, ['domain']).toLowerCase()
  // 空 domain 是历史国内版条目（那时还没有国际版），归 cn 避免把老账号拉进国际版。
  // 国际版条目一定带 workbuddy.ai 域（插件推送时补默认 www.workbuddy.ai）。
  if (domain.includes('workbuddy.ai')) return 'intl'
  if (domain === 'global') return 'intl'
  return 'cn'
}

/** 某条云端记录是否属于该渠道（只对有关 domainScope 的渠道生效）。 */
function cloudEntryInScope(channelId, entry) {
  const cfg = cloudEntryOf(channelId)
  if (!cfg || !cfg.domainScope) return true
  return workbuddyDomainScope(entry) === cfg.domainScope
}

/**
 * 本地凭证 → 云端条目。
 *
 * 字段形状照抄 APK 的上传格式（两边写同一个文件，形状必须一致）：
 *   TRAE    : snake + camel 双写（CI 脚本两种都读，也会两种都写回）
 *   QoderCn : 全 snake，expires_at 是整数毫秒
 */
function cloudEntryFromLocal(channelId, bag) {
  if (!bag || typeof bag !== 'object') return null
  if (channelId === 'trae') {
    const access = cloudTextOf(bag, ['access_token', 'accessToken'])
    const refresh = cloudTextOf(bag, ['refresh_token', 'refreshToken'])
    const uid = cloudTextOf(bag, ['uid', 'user_id'])
    const machineId = cloudTextOf(bag, ['machine_id', 'machineId'])
    const deviceId = cloudTextOf(bag, ['device_id', 'deviceId', 'machine_id'])
    const nickname = cloudTextOf(bag, ['nickname', 'screenName', 'label'])
    const entry = { access_token: access, device_id: deviceId, machine_id: machineId, refresh_token: refresh, uid }
    if (nickname !== '') {
      entry.label = nickname
      entry.nickname = nickname
    }
    entry.accessToken = access
    entry.refreshToken = refresh
    entry.deviceId = deviceId
    return entry
  }
  if (channelId === 'qodercn') {
    const access = cloudTextOf(bag, ['access_token', 'accessToken'])
    const security = cloudTextOf(bag, ['security_oauth_token', 'securityOauthToken']) || access
    const refresh = cloudTextOf(bag, ['refresh_token', 'refreshToken'])
    const uid = cloudTextOf(bag, ['uid', 'user_id'])
    const machineId = cloudTextOf(bag, ['machine_id', 'machineId'])
    const nickname = cloudTextOf(bag, ['nickname', 'label', 'name'])
    const rawExpires = bag.expires_at ?? bag.expiresAt
    let expires = 0
    if (typeof rawExpires === 'number' && Number.isFinite(rawExpires)) expires = Math.trunc(rawExpires)
    else if (typeof rawExpires === 'string' && /^\d+$/.test(rawExpires.trim())) expires = Number(rawExpires.trim())
    return {
      label: nickname,
      access_token: access,
      security_oauth_token: security,
      refresh_token: refresh,
      uid,
      machine_id: machineId,
      nickname,
      expires_at: expires,
    }
  }
  if (channelId === 'loomy') {
    const access = cloudTextOf(bag, ['access_token', 'accessToken'])
    const uid = cloudTextOf(bag, ['user_id', 'uid'])
    const phone = cloudTextOf(bag, ['phone'])
    const nickname = cloudTextOf(bag, ['nickname', 'phone', 'label'])
    return {
      label: nickname,
      access_token: access,
      user_id: uid,
      phone,
      uid,
    }
  }
  // 豆包：凭证是完整 Cookie 串（明文，和脚本共用）。uid 从 cookie 里现算，
  // 这样粘贴时只存了裸 cookie 也能推云端。签到脚本从 sessionid 确定性派生设备号。
  if (channelId === 'doubao') {
    const rawCookie = cloudTextOf(bag, ['cookie', 'cookie_header', 'raw']) || (typeof bag.raw === 'string' ? bag.raw.trim() : '')
    const pc = parseDoubaoCookie(rawCookie)
    let uid = cloudTextOf(bag, ['uid', 'user_id', 'userId'])
    if (uid === '' && pc.ok) uid = pc.uid
    if (rawCookie === '' || uid === '') return null
    const nickname = cloudTextOf(bag, ['nickname', 'label', 'name'])
    return {
      cookie: rawCookie,
      uid,
      label: nickname,
      nickname,
    }
  }
  // 中国移动云盘：凭证是 Basic 整串（明文，和软件/脚本共用）。uid 用手机号
  // （令牌会过期换新，手机号才是稳定身份）。
  if (channelId === 'mcloud') {
    const rawBasic = cloudTextOf(bag, ['authorization', 'access_token', 'token', 'raw'])
    const pc = parseMcloudCredential(rawBasic)
    if (rawBasic === '' || !pc.ok) return null
    const uid = pc.account
    const nickname = cloudTextOf(bag, ['nickname', 'label', 'name'])
    return {
      authorization: rawBasic,
      uid,
      label: nickname,
      nickname,
    }
  }
  // WorkBuddy 国内版 / 国际版：与 sign-app 各自的渠道共用对应的云端文件
  // （国内 workbuddy_accounts.json / 国际 workbuddy-intl-accounts.json），两文件物理隔离。
  // 格式与软件一致：软件上传 camelCase（accessToken/refreshToken/uid/domain/enterpriseId/
  // nickname/label），国内版签到脚本 _g() snake 优先、camel 兜底。这里 snake + camel 双写。
  if (channelId === 'buddy' || channelId === 'workbuddy') {
    const access = cloudTextOf(bag, ['access_token', 'accessToken'])
    const refresh = cloudTextOf(bag, ['refresh_token', 'refreshToken'])
    let uid = cloudTextOf(bag, ['user_id', 'uid'])
    // 本地凭证常常只有 access/refresh（JWT 里才有 sub=uid），云端文件以 uid 为键。
    // 从 JWT claims 补 uid，否则 cloudPushChannel 会因 uid==='' 跳过该账号。
    if (uid === '') {
      try {
        const claims = stableClaimsOf(access)
        if (claims && typeof claims.sub === 'string' && claims.sub !== '') uid = claims.sub
      } catch { uid = '' }
    }
    // 国际版默认 domain=www.workbuddy.ai，国内版默认 www.codebuddy.cn。
    // domain 决定云端签到脚本打哪个 host，也是国内/国际两渠道分流的唯一依据。
    const defaultDomain = channelId === 'workbuddy' ? 'www.workbuddy.ai' : 'www.codebuddy.cn'
    const domain = cloudTextOf(bag, ['domain']) || defaultDomain
    const enterpriseId = cloudTextOf(bag, ['enterprise_id', 'enterpriseId'])
    const nickname = cloudTextOf(bag, ['nickname', 'label'])
    const label = cloudTextOf(bag, ['label', 'nickname']) || (channelId === 'workbuddy' ? 'WorkBuddy 国际版' : 'WorkBuddy-国内版')
    return {
      label,
      accessToken: access,
      refreshToken: refresh,
      uid,
      domain,
      enterpriseId,
      nickname,
      // snake 双写，脚本 _g() 优先读 snake；两边都能跑
      access_token: access,
      refresh_token: refresh,
      user_id: uid,
      enterprise_id: enterpriseId,
    }
  }
  // LobsterAI（有道）：与 sign-app 共用 scripts/lobsterai_accounts.json，明文。
  // 软件上传的键是 access_token / refresh_token / user_id / nickname / keyfrom /
  // uuid / expires_at / label，这里照抄，不做任何加密（云端脚本直接拿去用）。
  if (channelId === 'lobsterai') {
    const access = cloudTextOf(bag, ['access_token', 'accessToken'])
    const refresh = cloudTextOf(bag, ['refresh_token', 'refreshToken'])
    let uid = cloudTextOf(bag, ['user_id', 'uid', 'userId'])
    if (uid === '') {
      try {
        const claims = stableClaimsOf(access)
        if (claims && typeof claims.sub === 'string' && claims.sub !== '') uid = claims.sub
      } catch { uid = '' }
    }
    const nickname = cloudTextOf(bag, ['nickname', 'label'])
    const keyfrom = cloudTextOf(bag, ['keyfrom', 'latest_keyfrom', 'latestKeyfrom'])
    const uuid = cloudTextOf(bag, ['uuid', 'device_id', 'deviceId'])
    let expires = 0
    const rawExpires = bag.expires_at ?? bag.expiresAt
    if (typeof rawExpires === 'number' && Number.isFinite(rawExpires)) expires = Math.trunc(rawExpires)
    else if (typeof rawExpires === 'string' && /^\d+$/.test(rawExpires.trim())) expires = Number(rawExpires.trim())
    return {
      label: nickname || 'LobsterAI',
      access_token: access,
      refresh_token: refresh,
      user_id: uid,
      nickname,
      keyfrom,
      uuid,
      expires_at: expires,
    }
  }
  return null
}

/** 云端条目 → 本地凭证（丢掉 camel 重复键，只留本地认的那几个）。 */
function cloudCredentialFrom(channelId, entry) {
  const bag = { ...entry }
  if (channelId === 'trae') {
    const credential = {
      access_token: cloudTextOf(bag, ['access_token', 'accessToken']),
      refresh_token: cloudTextOf(bag, ['refresh_token', 'refreshToken']),
      uid: cloudTextOf(bag, ['uid', 'user_id']),
      machine_id: cloudTextOf(bag, ['machine_id', 'machineId']),
      device_id: cloudTextOf(bag, ['device_id', 'deviceId', 'machine_id']),
    }
    return credential
  }
  if (channelId === 'qodercn') {
    const access = cloudTextOf(bag, ['access_token', 'accessToken'])
    const expires = cloudTextOf(bag, ['expires_at', 'expiresAt'])
    return {
      access_token: access,
      security_oauth_token: cloudTextOf(bag, ['security_oauth_token', 'securityOauthToken']) || access,
      refresh_token: cloudTextOf(bag, ['refresh_token', 'refreshToken']),
      uid: cloudTextOf(bag, ['uid', 'user_id']),
      machine_id: cloudTextOf(bag, ['machine_id', 'machineId']),
      expires_at: expires,
    }
  }
  if (channelId === 'loomy') {
    return {
      access_token: cloudTextOf(bag, ['access_token', 'accessToken']),
      user_id: cloudTextOf(bag, ['user_id', 'uid']),
      phone: cloudTextOf(bag, ['phone']),
    }
  }
  // WorkBuddy 国内版 / 国际版：云端 workbuddy_accounts.json 与 sign-app 共用。
  // 注意读键顺序：脚本刷新 token 后只更新一种键（camel 或 snake 都可能，取决于版本），
  // 另一种会滞留旧值。这里 camel 优先（历史约定），且加 v1: 密文检测：sign-app 开了
  // 加密上传时 token 形如 v1:…，插件解不开，直接丢弃该字段（保留本地旧凭证）。
  if (channelId === 'buddy' || channelId === 'workbuddy') {
    const access = cloudTextOf(bag, ['accessToken', 'access_token'])
    const refresh = cloudTextOf(bag, ['refreshToken', 'refresh_token'])
    const uid = cloudTextOf(bag, ['uid', 'user_id'])
    const pick = v => (typeof v === 'string' && v.startsWith('v1:') ? '' : v)
    const defaultDomain = channelId === 'workbuddy' ? 'www.workbuddy.ai' : 'www.codebuddy.cn'
    const out = {
      access_token: pick(access),
      refresh_token: pick(refresh),
      user_id: uid,
      // 后端 serialize 成 JSON 时不需要这些，但保留给 identityOf 用 uid 字段
      uid,
      domain: cloudTextOf(bag, ['domain']) || defaultDomain,
      enterprise_id: cloudTextOf(bag, ['enterpriseId', 'enterprise_id']),
      nickname: cloudTextOf(bag, ['nickname', 'label']),
    }
    return out
  }
  // LobsterAI（有道）：云端 lobsterai_accounts.json 与 sign-app 共用，明文。
  // 脚本 refresh 后可能只更新 access_token，snake 键本就是唯一键，直接取。
  if (channelId === 'lobsterai') {
    return {
      access_token: cloudTextOf(bag, ['access_token', 'accessToken']),
      refresh_token: cloudTextOf(bag, ['refresh_token', 'refreshToken']),
      uid: cloudTextOf(bag, ['user_id', 'uid', 'userId']),
      nickname: cloudTextOf(bag, ['nickname', 'label']),
      keyfrom: cloudTextOf(bag, ['keyfrom', 'latest_keyfrom', 'latestKeyfrom']),
      uuid: cloudTextOf(bag, ['uuid', 'device_id', 'deviceId']),
      expires_at: cloudTextOf(bag, ['expires_at', 'expiresAt']),
    }
  }
  // 豆包：云端只存完整 Cookie 串（明文）+ uid + 昵称。
  // 拉回来直接就是可用凭证 —— 豆包没有 access/refresh 之分，也不刷新。
  if (channelId === 'doubao') {
    const cookie = cloudTextOf(bag, ['cookie', 'cookie_header', 'raw'])
    if (cookie === '') return null
    const pc = parseDoubaoCookie(cookie)
    const uid = cloudTextOf(bag, ['uid', 'user_id', 'userId']) || (pc.ok ? pc.uid : '')
    return {
      cookie,
      uid,
      nickname: cloudTextOf(bag, ['nickname', 'label']),
    }
  }
  // 中国移动云盘：云端存 Basic 整串 + 手机号 uid。access_token 也写一份，
  // 兼容云端拉取门槛与 mcloudPhoneFromBasic 的字段读取。
  if (channelId === 'mcloud') {
    const auth = cloudTextOf(bag, ['authorization', 'access_token', 'token', 'raw'])
    const pc = parseMcloudCredential(auth)
    if (auth === '' || !pc.ok) return null
    const uid = cloudTextOf(bag, ['uid', 'user_id', 'userId']) || pc.account
    return {
      authorization: auth,
      access_token: auth,
      uid,
      nickname: cloudTextOf(bag, ['nickname', 'label']),
    }
  }
  return bag
}

/** 键序无关的比较，用来判断「这次推送到底有没有改东西」。 */
function cloudStable(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null'
  if (Array.isArray(value)) return `[${value.map(item => cloudStable(item)).join(',')}]`
  const keys = Object.keys(value).sort()
  return `{${keys.map(key => `${JSON.stringify(key)}:${cloudStable(value[key])}`).join(',')}}`
}

/**
 * 全新账号：把签到脚本和工作流铺进仓库。
 *
 * 只补**不存在**的文件。用户要是自己改过脚本，这里绝不能覆盖 —— 那等于
 * 把别人的修改冲掉。
 */
async function cloudBootstrap(token, owner, repo, branch, hasWorkflow) {
  const seeded = []
  const skipped = []
  for (const seed of CLOUD_SEEDS) {
    if (seed.needsWorkflow === true && hasWorkflow !== true) {
      skipped.push(seed.path)
      continue
    }
    let file
    try {
      file = await ghContentsGet(token, owner, repo, seed.path, branch)
    } catch {
      skipped.push(seed.path)
      continue
    }
    if (file.ok !== true || file.exists === true) {
      skipped.push(seed.path)
      continue
    }
    let text = ''
    try {
      text = fs.readFileSync(path.join(PLUGIN_DIR, 'cloud', seed.src), 'utf8')
    } catch {
      skipped.push(seed.path)
      continue
    }
    let put
    try {
      put = await ghContentsPut(token, owner, repo, seed.path, branch, text, `初始化 ${seed.path}`, '')
    } catch {
      skipped.push(seed.path)
      continue
    }
    if (put.ok === true) seeded.push(seed.path)
    else skipped.push(seed.path)
  }
  return { seeded, skipped }
}

/**
 * 拉一个渠道：云端 → 本地。
 *
 * 认得同一个人的判据是 uid（走 identityOf，跟手动添加账号完全一致），
 * 所以「云端已经有的账号」不会在本地被重复添加一份。
 */
/**
 * 取某渠道"主凭证字段"——cloudPullChannel 的有效性门槛与 profile 参数统一走这里。
 * 大部分渠道是 access_token；豆包是完整 cookie 串；中国移动云盘是 Basic 整串。
 */
function cloudCredentialTokenOf(channelId, credential) {
  if (!credential || typeof credential !== 'object') return ''
  if (channelId === 'doubao') return cloudTextOf(credential, ['cookie', 'cookie_header', 'raw'])
  if (channelId === 'mcloud') return cloudTextOf(credential, ['authorization', 'access_token', 'token', 'raw'])
  return cloudTextOf(credential, ['access_token', 'accessToken'])
}

async function cloudPullChannel(store, ctx, logger, channelId) {
  const empty = { added: 0, updated: 0, unchanged: 0, skipped: 0, failed: 0, error: '' }
  const entryCfg = cloudEntryOf(channelId)
  if (!entryCfg) return empty
  const meta = cloudMetaOf(store)
  const token = await cloudTokenOf(ctx)
  if (token === '' || meta.owner === '' || meta.repo === '') return empty
  const channel = store.channel(channelId)
  if (!channel) return empty

  let file
  try {
    file = await ghContentsGet(token, meta.owner, meta.repo, entryCfg.file, meta.branch)
  } catch (error) {
    return { ...empty, error: `连不上 GitHub：${String(error?.message ?? error)}` }
  }
  if (file.ok !== true) return { ...empty, error: file.error }
  const list = cloudListOf(file.text)
  if (list === null) return { ...empty, error: `${entryCfg.file} 不是合法 JSON` }

  const out = { ...empty }
  let dirty = false
  for (const raw of list) {
    // WorkBuddy 国内/国际共用 workbuddy_accounts.json：只拉属于本 scope 的条目，
    // 否则国际版会把国内账号全拉进来（串台）。
    if (!cloudEntryInScope(channelId, raw)) continue
    const uid = cloudUidOf(raw)
    if (uid === '') {
      out.failed += 1
      continue
    }
    const credential = cloudCredentialFrom(channelId, raw)
    if (credential === null || cloudCredentialTokenOf(channelId, credential) === '') {
      out.failed += 1
      continue
    }
    const identity = identityOf(channel, credential)
    // 必须按 uid 先找。老版本 local.identity 可能还是 refresh 指纹，单凭
    // findSameAccount 匹配不一定命中，结果会复制出同一个账号两份。
    let existing = findSameAccount(store.state.accounts, channelId, identity, credential)
    if (existing === undefined) {
      for (const candidate of store.accountsOf(channelId)) {
        let oldSecret
        try { oldSecret = await loadCredential(ctx, candidate.credentialRef) } catch { continue }
        if (typeof oldSecret !== 'string' || oldSecret === '') continue
        const oldBag = parseSecret(oldSecret)
        // 先按 uid 字段比对；没有 uid 字段的（WorkBuddy 系常见：凭证里只有
        // access/refresh，身份在 JWT sub）再拿 access_token 的 JWT sub 兜底，
        // 否则云端已有账号会在拉取时被当成新账号重复添加。
        let candidateUid = cloudUidOf(oldBag)
        if (candidateUid === '') {
          try {
            const claims = stableClaimsOf(typeof oldBag === 'object' && oldBag ? oldBag.access_token : '')
            if (claims && typeof claims.sub === 'string' && claims.sub !== '') candidateUid = claims.sub
          } catch { candidateUid = '' }
        }
        if (candidateUid !== '' && candidateUid === uid) {
          existing = candidate
          break
        }
      }
    }
    const cloudName = cloudTextOf(raw, ['nickname', 'label', 'name'])
    const profile = (await fetchAccountProfile(channel, cloudCredentialTokenOf(channelId, credential))) ?? {}
    // 名字优先用插件规则现场解析；云端昵称只当联网失败时的后备。
    const computed = buildAccountNickname(channel, credential, {
      ...(cloudName !== '' ? { nickname: cloudName } : {}),
      ...profile,
    })

    if (existing) {
      let current = ''
      try {
        current = String((await loadCredential(ctx, existing.credentialRef)) ?? '')
      } catch {
        current = ''
      }
      const sameCredential =
        current !== '' &&
        cloudStable(cloudEntryFromLocal(channelId, parseSecret(current))) ===
          cloudStable(cloudEntryFromLocal(channelId, credential))
      const nextNickname = computed !== '' && computed !== channel.name ? computed : existing.nickname
      if (sameCredential === true && nextNickname === existing.nickname) {
        out.unchanged += 1
        continue
      }
      await saveCredential(ctx, existing.credentialRef, JSON.stringify(credential))
      existing.identity = identity
      existing.updatedAt = Date.now()
      // 昵称：本机算得出来才改，算不出来就保留原来的 —— 云端那个 label
      // 不能盖掉本机已经解析好的名字。
      if (nextNickname !== existing.nickname) existing.nickname = nextNickname
      out.updated += 1
      dirty = true
      continue
    }

    const accountId = `${channelId}-${shortId()}`
    const credentialRef = refNameOf(channelId, accountId)
    await saveCredential(ctx, credentialRef, JSON.stringify(credential))
    store.state.accounts = [
      ...store.state.accounts,
      {
        id: accountId,
        channelId,
        credentialRef,
        identity,
        nickname: computed !== '' ? computed : cloudName !== '' ? cloudName : channel.name,
        enabled: true,
        createdAt: Date.now(),
      },
    ]
    out.added += 1
    dirty = true
  }

  // ===== 删除同步：云端已删、本地残留的账号，也在本地清掉 =====
  // 只在云端有账号、且本地能解析出 uid 的前提下清理；uid 解析不出来的
  // 账号一律保留，避免误删还没上传或凭证损坏的账号。
  const cloudUids = new Set()
  for (const raw of list) {
    // 删除同步同样按 scope 隔离：国际版只认国际版条目，别把国内账号误删。
    if (!cloudEntryInScope(channelId, raw)) continue
    const u = cloudUidOf(raw)
    if (u !== '') cloudUids.add(u)
  }
  for (const account of store.accountsOf(channelId)) {
    const id = account.id
    if (typeof id !== 'string' || id === '') continue
    let secret = ''
    try {
      const s = await loadCredential(ctx, account.credentialRef)
      if (typeof s === 'string') secret = s
    } catch {
      secret = ''
    }
    let uid = ''
    if (typeof secret === 'string' && secret !== '') {
      try { uid = cloudUidOf(parseSecret(secret)) } catch { uid = '' }
    }
    /**
     * identity 兜底：`uid:148553`、`jwt.sub:168140` 这类前缀都代表同一个东西
     * —— 云端文件里 `user_id` 的值。lobsterai / buddy 的本地凭证常常只有
     * access_token，uid 只能从 JWT 的 sub 解出来，identityOf 就会给出
     * `jwt.sub:` 前缀；只认 `uid:` 会让这类账号永远清不掉（历史遗留的第二条
     * LobsterAI 账号就是这么活下来的）。
     *
     * 只取已知前缀，避免把 `contact.email:...` 之类误当 uid。
     */
    const identityUid = uidFromIdentity(account.identity)
    if (identityUid !== '') uid = uid || identityUid
    if (uid !== '' && !cloudUids.has(uid)) {
      try { await dropCredential(ctx, account.credentialRef) } catch { /* 凭证删不掉也照删账号 */ }
      store.state.accounts = store.state.accounts.filter(a => a.id !== id)
      out.skipped += 1
      dirty = true
      logger?.info(`[account-models] 云端已无此账号，本地清理 #${id} (uid=${uid})`)
    }
  }

  if (dirty) store.save()
  return out
}

async function cloudPullAll(store, ctx, logger) {
  const meta = cloudMetaOf(store)
  const token = await cloudTokenOf(ctx)
  if (token === '' || meta.owner === '' || meta.repo === '') {
    return { ok: false, error: '还没登录云端账号', summary: {} }
  }
  const summary = {}
  let firstError = ''
  for (const channelId of Object.keys(CLOUD_CHANNELS)) {
    const row = await cloudPullChannel(store, ctx, logger, channelId)
    summary[channelId] = row
    if (row.error !== '' && firstError === '') firstError = row.error
  }
  if (firstError === '') meta.lastSync = Date.now()
  meta.lastError = firstError
  store.save()
  if (logger) {
    const brief = Object.entries(summary)
      .map(([id, row]) => `${id}:+${row.added}/~${row.updated}/=${row.unchanged}`)
      .join(' ')
    logger.info(`[account-models] 云端拉取完成 ${brief}`)
  }
  return { ok: firstError === '', error: firstError, summary }
}

/** 云端 sign_logs 今日汇总的短缓存。 */
let _cloudTodayCache = { date: '', at: 0, value: null }
/**
 * 缓存窗口。之前设 60 秒：但那会让「刚云签成功、sign_logs 已回写」的新数据被
 * 挡在窗口外，用户点完签到立刻看「今日已领」还是旧值。这里压到 3 秒只做
 * 高频抖动防抖（claimAll/loadSummary 连着调），不会挡住新数据；配合签到
 * 成功后主动清缓存（invalidateCloudTodayCache），保证实时。
 */
const CLOUD_TODAY_CACHE_MS = 3 * 1000

/** 让云端今日汇总缓存作废：签到触发成功后立刻清掉，下一次 summary 必读最新。 */
function invalidateCloudTodayCache() {
  _cloudTodayCache = { date: '', at: 0, value: null }
}


/**
 * 读云端 scripts/sign_logs.json，汇总「指定渠道（按 logPlatform）今天领了多少积分」。
 * 返回整数金额；读不到 / 没登录 / 文件不存在时返回 null（调用方回退到本地台账）。
 */
async function cloudTodayEarned(store, ctx, channelId) {
  const entryCfg = cloudEntryOf(channelId)
  const platform = entryCfg && typeof entryCfg.logPlatform === 'string' ? entryCfg.logPlatform : ''
  if (platform === '') return null
  const meta = cloudMetaOf(store)
  const token = await cloudTokenOf(ctx)
  if (token === '' || meta.owner === '' || meta.repo === '') return null

  const today = checkinDayKey(Date.now())
  if (_cloudTodayCache.date === today && _cloudTodayCache.at !== 0 && Date.now() - _cloudTodayCache.at < CLOUD_TODAY_CACHE_MS) {
    return _cloudTodayCache.value === null ? null : (_cloudTodayCache.value[platform] ?? 0)
  }

  let list = null
  try {
    const file = await ghContentsGet(token, meta.owner, meta.repo, 'scripts/sign_logs.json', meta.branch)
    if (file.ok !== true || !file.exists) return null
    list = JSON.parse(file.text)
  } catch {
    return null
  }
  if (!Array.isArray(list)) return null

  const byChannel = {}
  for (const platformName of new Set(Object.values(CLOUD_CHANNELS).map(c => c.logPlatform).filter(Boolean))) {
    let total = 0
    for (const e of list) {
      if (e?.platform !== platformName) continue
      const t = Number(e?.time ?? 0)
      if (!(t > 0)) continue
      if (checkinDayKey(t) !== today) continue
      total += Number(e?.earned ?? 0) || 0
    }
    byChannel[platformName] = total
  }
  _cloudTodayCache = { date: today, at: Date.now(), value: byChannel }
  return byChannel[platform] ?? 0
}
/**
 * 「今日已领」台账 = 本地台账 + 云端 sign_logs。
 *
 * 本地台账（checkinLedgerOf）记的是插件在本地走的签到；而对走云端 workflow
 * 的渠道（Qoder 中国版 / TRAE），本地不会记。合并时把云端今天的领取量并进来，
 * 这样页面顶部「今日已领」能同时反映本地和云端两边的签到。
 */
async function blendedTodayCheckin(store, ctx, logger) {
  const ledger = checkinLedgerOf(store)
  for (const id of Object.keys(CLOUD_CHANNELS)) {
    if (CHANNEL_FEATURES[id]?.claim !== true) continue
    try {
      const cloud = await cloudTodayEarned(store, ctx, id)
      if (cloud !== null) {
        ledger.byChannel[id] = cloud
      }
    } catch (error) {
      logger?.warn(`[account-models] 读云端今日已领失败(${id}): ${String(error?.message ?? error)}`)
    }
  }
  return ledger
}

/**
 * 推一个渠道：云端 ∪ 本地，按 uid 合并，本地覆盖。
 *
 * 并集而不是「本地整份覆盖」：插件这边可能只有一部分账号，整份写上去会把
 * 手机上刚加的账号抹掉。云端独有的账号一律保留。
 */
async function cloudPushChannel(store, ctx, logger, channelId) {
  const entryCfg = cloudEntryOf(channelId)
  if (!entryCfg) return { ok: false, changed: false, error: '这个渠道不参与云端同步' }
  const meta = cloudMetaOf(store)
  const token = await cloudTokenOf(ctx)
  if (token === '' || meta.owner === '' || meta.repo === '') {
    return { ok: false, changed: false, error: '还没登录云端账号' }
  }

  let file
  try {
    file = await ghContentsGet(token, meta.owner, meta.repo, entryCfg.file, meta.branch)
  } catch (error) {
    return { ok: false, changed: false, error: `连不上 GitHub：${String(error?.message ?? error)}` }
  }
  if (file.ok !== true) return { ok: false, changed: false, error: file.error }
  const cloudList = cloudListOf(file.text)
  if (cloudList === null) return { ok: false, changed: false, error: `${entryCfg.file} 不是合法 JSON` }

  const byUid = new Map()
  for (const raw of cloudList) {
    const uid = cloudUidOf(raw)
    // 旧格式即使 uid 缺失也原样保留，合并同步不能擅自删掉云端条目。
    if (uid !== '') byUid.set(uid, raw)
    else byUid.set(`unknown-${byUid.size}`, raw)
  }

  const accounts = store.accountsOf(channelId) ?? []
  let localCount = 0
  for (const account of accounts) {
    let secret
    try {
      secret = await loadCredential(ctx, account.credentialRef)
    } catch {
      continue
    }
    if (typeof secret !== 'string' || secret === '') continue
    const bag = parseSecret(secret)
    const entry = cloudEntryFromLocal(channelId, bag)
    if (!entry) continue
    const uid = cloudUidOf(entry)
    if (uid === '') continue
    const previous = byUid.get(uid)
    /**
     * 昵称采用插件已经解析出的账号名（用户手填 / 上游真实用户名）。
     *
     * 但「和渠道名一样」的昵称是**占位名**，不能当真名写上去：新加的账号在
     * 用户没手动命名时会被填成渠道显示名（如 `LobsterAI`），把它推到云端会
     * 让软件里两个账号显示成同一个名字。占位名一律跳过，保留云端已有昵称
     * （没有就用脱敏手机号 / uid 兜底）。
     */
    if (isPlaceholderNickname(account.nickname, channelId, entryCfg)) {
      // 占位名：优先沿用云端已有昵称，别把它冲掉；实在没有就用 uid 兜底，
      // 保证软件里两个账号至少能区分开。
      const prevNick = cloudTextOf(previous ?? {}, ['nickname', 'label'])
      const fallback = uid !== '' ? `${entryCfg.label} ${uid}` : ''
      entry.nickname = prevNick !== '' ? prevNick : (entry.nickname || fallback)
      entry.label = entry.nickname || entry.label || fallback
    } else {
      entry.nickname = account.nickname
      entry.label = account.nickname
    }
    const merged = { ...(previous ?? {}), ...entry }
    // TRAE 必须双写：CI 脚本读 snake，也会把两种都写回去。
    if (channelId === 'trae') {
      merged.accessToken = merged.access_token
      merged.refreshToken = merged.refresh_token
      merged.deviceId = merged.device_id
    }
    if (previous === undefined || cloudStable(previous) !== cloudStable(merged)) {
      byUid.set(uid, merged)
      localCount += 1
    }
  }

  const nextList = [...byUid.values()]
  const before = cloudList.map(item => cloudStable(item)).join('\n')
  const after = nextList.map(item => cloudStable(item)).join('\n')
  if (file.exists === true && before === after) {
    return { ok: true, changed: false, count: nextList.length }
  }
  const text = JSON.stringify(nextList, null, 2)
  const message = `同步 ${entryCfg.label} 签到账号（${nextList.length} 个）`
  let put
  try {
    put = await ghContentsPut(token, meta.owner, meta.repo, entryCfg.file, meta.branch, text, message, file.sha)
  } catch (error) {
    return { ok: false, changed: false, error: `连不上 GitHub：${String(error?.message ?? error)}` }
  }
  if (put.ok !== true) return { ok: false, changed: false, error: put.error }
  return { ok: true, changed: true, count: nextList.length, local: localCount }
}

async function cloudPushAll(store, ctx, logger) {
  const meta = cloudMetaOf(store)
  const token = await cloudTokenOf(ctx)
  if (token === '' || meta.owner === '' || meta.repo === '') {
    return { ok: false, error: '还没登录云端账号', summary: {} }
  }
  const summary = {}
  let firstError = ''
  for (const channelId of Object.keys(CLOUD_CHANNELS)) {
    const row = await queuedCloudPush(store, ctx, logger, channelId)
    summary[channelId] = row
    if (row.ok !== true && firstError === '') firstError = String(row.error ?? '')
  }
  meta.lastPush = Date.now()
  if (firstError !== '') meta.lastError = firstError
  store.save()
  return { ok: firstError === '', error: firstError, summary }
}

const cloudPushQueue = { trae: Promise.resolve(), qodercn: Promise.resolve(), buddy: Promise.resolve(), loomy: Promise.resolve(), lobsterai: Promise.resolve() }
function queuedCloudPush(store, ctx, logger, channelId) {
  const prior = cloudPushQueue[channelId] ?? Promise.resolve()
  const next = prior.catch(() => {}).then(() => cloudPushChannel(store, ctx, logger, channelId))
  cloudPushQueue[channelId] = next
  return next
}

/** 后台推一次（登录成功、加账号之后用），不阻塞调用方。 */
function autoPushCloud(store, ctx, logger, channelId) {
  if (!cloudEntryOf(channelId)) return
  void (async () => {
    try {
      const meta = cloudMetaOf(store)
      const token = await cloudTokenOf(ctx)
      if (token === '' || meta.owner === '' || meta.repo === '') return
      const result = await queuedCloudPush(store, ctx, logger, channelId)
      if (result.ok === true) {
        if (result.changed === true) meta.lastPush = Date.now()
        meta.lastError = ''
      } else {
        meta.lastError = String(result.error ?? '')
        logger.warn(`[account-models] 云端上传 ${channelId} 失败: ${meta.lastError}`)
      }
      store.save()
    } catch (error) {
      logger.warn(`[account-models] 云端上传 ${channelId} 异常: ${String(error?.message ?? error)}`)
    }
  })()
}

/**
 * 删账号时顺手把它从云端抹掉（3B：本地删 = 云端也删）。
 *
 * 返回 ok:false 时调用方要**中止本地删除** —— 跟 APK 的行为保持一致，
 * 免得「本地没了云端还在，下次拉取又冒出来」。
 */
async function cloudRemoveAccountNow(store, ctx, logger, channelId, uid) {
  const entryCfg = cloudEntryOf(channelId)
  if (!entryCfg || uid === '') return { ok: true, skipped: true }
  const meta = cloudMetaOf(store)
  const token = await cloudTokenOf(ctx)
  if (token === '' || meta.owner === '' || meta.repo === '') return { ok: true, skipped: true }

  let file
  try {
    file = await ghContentsGet(token, meta.owner, meta.repo, entryCfg.file, meta.branch)
  } catch (error) {
    return { ok: false, error: `连不上 GitHub：${String(error?.message ?? error)}` }
  }
  if (file.ok !== true) return { ok: false, error: file.error }
  // 云端本来就没有这个人 —— 没什么要删的，本地照删。
  if (file.exists !== true) return { ok: true, skipped: true }
  const list = cloudListOf(file.text)
  if (list === null) return { ok: false, error: `${entryCfg.file} 不是合法 JSON` }

  const kept = list.filter(item => cloudUidOf(item) !== uid)
  if (kept.length === list.length) return { ok: true, skipped: true }
  const text = JSON.stringify(kept, null, 2)
  let put
  try {
    put = await ghContentsPut(
      token,
      meta.owner,
      meta.repo,
      entryCfg.file,
      meta.branch,
      text,
      `删除 ${entryCfg.label} 账号（${kept.length} 个）`,
      file.sha,
    )
  } catch (error) {
    return { ok: false, error: `连不上 GitHub：${String(error?.message ?? error)}` }
  }
  if (put.ok !== true) return { ok: false, error: put.error }
  meta.lastPush = Date.now()
  store.save()
  if (logger) logger.info(`[account-models] 云端已删除 ${channelId} 账号 ${uid}`)
  return { ok: true, skipped: false, remaining: kept.length }
}

async function cloudRemoveAccount(store, ctx, logger, channelId, uid) {
  // 删除与上传共用同一队列，避免刚删完就被更早排队的上传复活。
  const prior = cloudPushQueue[channelId] ?? Promise.resolve()
  const next = prior.catch(() => {}).then(() => cloudRemoveAccountNow(store, ctx, logger, channelId, uid))
  cloudPushQueue[channelId] = next
  return next
}

/**
 * 立即签到：触发仓库里的 workflow。
 *
 * 刻意不在插件里自己跑签到逻辑 —— 签到脚本、日志、额度都归 CI 管，
 * 插件只负责按一下按钮。
 */
async function cloudDispatchWorkflow(store, ctx, logger, channelId, opts) {
  // awaitCompletion=false 时，触发 POST 返回 204 即视为成功、立即返回，
  // **不等 workflow 跑完**。签到结果本就走 sign_logs.json 反馈（「今日已领」
  // 刷新能读到），触发后不用在前端同步等它几分钟——否则一键签到多个云端
  // 渠道会拖到超时（signal is aborted）且页面一直转。
  const waitCompletion = opts?.waitCompletion === true
  const entryCfg = cloudEntryOf(channelId)
  if (!entryCfg) return { ok: false, error: '这个渠道不参与云端同步' }
  if (entryCfg.noCheckin === true) {
    return { ok: false, error: `${entryCfg.label} 没有签到接口，无需云端签到` }
  }
  const meta = cloudMetaOf(store)
  const token = await cloudTokenOf(ctx)
  if (token === '' || meta.owner === '' || meta.repo === '') {
    return { ok: false, error: '还没登录云端账号' }
  }
  const workflowFile = entryCfg.workflow.split('/').pop()
  const repoPath = `/repos/${encodeURIComponent(meta.owner)}/${encodeURIComponent(meta.repo)}`
  const ref = meta.branch !== '' ? meta.branch : CLOUD_FALLBACK_BRANCH

  let res
  try {
    res = await ghRequest(token, 'POST', `${repoPath}/actions/workflows/${encodeURIComponent(workflowFile)}/dispatches`, {
      ref,
    })
  } catch (error) {
    return { ok: false, error: `连不上 GitHub：${String(error?.message ?? error)}` }
  }
  if (res.status !== 204 && res.ok !== true) {
    const message = ghMessageOf(res, `HTTP ${res.status}`)
    if (res.status === 404) {
      return { ok: false, error: `仓库里没有 ${entryCfg.workflow}，请先登录云端账号让它自动铺好` }
    }
    if (res.status === 403) {
      return { ok: false, error: `令牌没有触发工作流的权限（classic 需勾选 workflow）：${message}` }
    }
    return { ok: false, error: `触发签到失败：${message}` }
  }

  // 等触发即可、不等到跑完：POST 已返回 204（GitHub 接受触发），立即返回。
  // 云端 workflow 会异步跑完并回写 sign_logs.json，「今日已领」刷新能读到。
  if (waitCompletion !== true) {
    return { ok: true, dispatched: true, status: 'queued', conclusion: '', runUrl: '', message: '已触发云端签到' }
  }

  // 触发之后 GitHub 要几百毫秒才建出 run，轮询几轮把它捞出来。
  let run = null
  for (let attempt = 0; attempt < 8; attempt += 1) {
    await cloudSleep(attempt === 0 ? 1200 : 3000)
    let runs
    try {
      runs = await ghRequest(
        token,
        'GET',
        `${repoPath}/actions/workflows/${encodeURIComponent(workflowFile)}/runs?event=workflow_dispatch&per_page=5`,
      )
    } catch {
      continue
    }
    const list = runs.ok === true && runs.json && Array.isArray(runs.json.workflow_runs) ? runs.json.workflow_runs : []
    if (list.length === 0) continue
    const latest = list[0]
    const age = Date.now() - Date.parse(String(latest.created_at ?? ''))
    // 只认刚刚建出来的那个，避免把上一轮的 run 当成本次结果。
    if (!Number.isFinite(age) || age > 120000) continue
    run = latest
    if (latest.status === 'completed') break
  }
  if (!run) {
    return { ok: true, dispatched: true, status: 'queued', conclusion: '', runUrl: '', message: '已触发，去 GitHub 上能看到运行记录' }
  }
  if (logger) logger.info(`[account-models] 触发签到 ${channelId}: ${run.status}/${run.conclusion ?? ''}`)
  return {
    ok: true,
    dispatched: true,
    status: String(run.status ?? ''),
    conclusion: String(run.conclusion ?? ''),
    runUrl: String(run.html_url ?? ''),
    startedAt: String(run.created_at ?? ''),
  }
}

/**
 * 每次 DSH 启动后，第一次打开设置页时自动拉一次。
 *
 * 同一个进程里再打开就不拉了（用户明确要求「后面再打开就不更新了」），
 * 想手动更新有「刷新云端账号」按钮。
 */
let cloudAutoPullInflight = null
/** 打开设置页自动拉云端的节流间隔（毫秒）：太频繁会刷屏，30 秒够。 */
const CLOUD_LIST_AUTO_GAP_MS = 30 * 1000
let _lastListAutoPullAt = 0

async function maybeAutoPullCloud(store, ctx, logger) {
  // channel.list 和 cloud.status 会几乎同时被调到，两边都想过这个闸门。
  // 用同一个 promise 兜住，免得一个启动里拉两遍。
  if (cloudAutoPullInflight !== null) return cloudAutoPullInflight
  const meta = cloudMetaOf(store)
  // 每次打开设置页都自动拉取：距上次成功拉取不足 30 秒的跳过，
  // 其余情况（含首次打开、切换账号后）都拉，把云端最新账号/时间带回本地。
  const now = Date.now()
  if (now - _lastListAutoPullAt < CLOUD_LIST_AUTO_GAP_MS) return { skipped: true }
  const token = await cloudTokenOf(ctx)
  if (token === '' || meta.owner === '' || meta.repo === '') {
    // 没登录就别留痕：等真登录了，这一轮还得能拉。
    return { skipped: true }
  }
  _lastListAutoPullAt = now
  meta.lastBootSync = CLOUD_BOOT_ID
  store.save()
  cloudAutoPullInflight = (async () => {
    try {
      return await cloudPullAll(store, ctx, logger)
    } catch (error) {
      logger.warn(`[account-models] 自动拉取云端账号失败: ${String(error?.message ?? error)}`)
      return { skipped: false, ok: false, error: String(error?.message ?? error) }
    } finally {
      cloudAutoPullInflight = null
    }
  })()
  return cloudAutoPullInflight
}

function registerRpc(scope, store, ctx, logger, reRegister, adapter, routesOf, registerState) {
  // 两次访问分开 try：scope 已经注入过 connection，但不同内核线在服务缺席时
  // 对属性访问的处理不一致（有的返回 undefined，有的直接抛）。分开写才稳妥。
  let connection
  try {
    connection = scope.connection
  } catch {
    connection = undefined
  }
  if (connection === undefined || connection === null) {
    try {
      connection = scope.get?.('connection')
    } catch {
      connection = undefined
    }
  }
  if (!connection || typeof connection.fetch?.register !== 'function') {
    logger.warn('[account-models] connection.fetch 不可用，设置页将无法读写渠道')
    return
  }


    /**
   * 短信登录成功后落账号：同一个手机号只留一条，重复登录就更新凭证。
   *
   * 之前是每次登录都 `${channelId}-${shortId()}` 新建，同一个号登两次会冒出
   * 两个账号，模型却只有一个。现在用手机号当身份指纹去重。
   */
  async function upsertSmsAccount({ channel, phone, credential }) {
    const identity = identityOf(channel, credential)
    const existing = findSameAccount(store.state.accounts, channel.id, identity, credential)
    if (existing !== undefined) {
      await saveCredential(ctx, existing.credentialRef, JSON.stringify(credential))
      store.state.accounts = store.state.accounts.map(account =>
        account.id === existing.id
          ? { ...account, identity, enabled: true, updatedAt: Date.now() }
          : account,
      )
      store.save()
      return { accountId: existing.id, updated: true }
    }
    const accountId = `${channel.id}-${shortId()}`
    const ref = refNameOf(channel.id, accountId)
    await saveCredential(ctx, ref, JSON.stringify(credential))
    store.state.accounts = [
      ...store.state.accounts,
      {
        id: accountId,
        channelId: channel.id,
        credentialRef: ref,
        identity,
        // 有真实名字就用真名（Loomy 的 session 里可能带昵称），
        // 否则退回「渠道名 + 手机尾号」—— 至少能认出是哪个号。
        nickname: buildAccountNickname(channel, credential, { phone }),
        enabled: true,
        createdAt: Date.now(),
      },
    ]
    store.save()
    return { accountId, updated: false }
  }

  const methods = {

    /* ── 云端账号（可选功能）─────────────────────────────────────────────
     *
     * 不登录也能用插件，这里每个方法在未登录时都只是老实说「还没登录」。
     */

    async 'cloud.status'() {
      const status = await cloudStatusOf(store, ctx)
      return { ok: true, value: status }
    },

    async 'cloud.login'(payload) {
      const token = String(payload?.token ?? '').trim()
      if (token === '') {
        return { ok: false, error: { code: 'account-models/bad-request', message: '请填写 GitHub 令牌' } }
      }

      let me
      try {
        me = await ghRequest(token, 'GET', '/user')
      } catch (error) {
        return {
          ok: false,
          error: { code: 'account-models/cloud-network', message: `连不上 GitHub：${String(error?.message ?? error)}` },
        }
      }
      if (me.status === 401) {
        return { ok: false, error: { code: 'account-models/cloud-auth', message: '令牌无效或已过期，请重新生成' } }
      }
      if (me.ok !== true || !me.json || typeof me.json !== 'object') {
        return {
          ok: false,
          error: { code: 'account-models/cloud', message: `读取 GitHub 账号失败：${ghMessageOf(me, `HTTP ${me.status}`)}` },
        }
      }
      const login = String(me.json.login ?? '').trim()
      if (login === '') {
        return { ok: false, error: { code: 'account-models/cloud', message: '这个令牌读不到用户名' } }
      }

      // 权限只看 /user 返回的 X-OAuth-Scopes —— /repos 里的 permissions 反映的是
      // 用户身份，不是这个令牌的权限，拿它判断会误判。
      const rawScopes = String(me.headers?.['x-oauth-scopes'] ?? '')
      const scopes = rawScopes
        .split(',')
        .map(item => item.trim())
        .filter(item => item !== '')
      const fineGrained = scopes.length === 0
      const hasRepo = fineGrained === true || scopes.includes('repo') || scopes.includes('public_repo')
      if (hasRepo !== true) {
        return {
          ok: false,
          error: {
            code: 'account-models/cloud-scope',
            message: `令牌缺少仓库读写权限，请重新生成（classic 需勾选 repo）：当前权限 ${rawScopes || '无'}`,
          },
        }
      }
      let hasWorkflow = fineGrained === true ? true : scopes.includes('workflow')

      let prepared
      try {
        prepared = await ensureCloudRepo(token, login, String(payload?.repo ?? ''))
      } catch (error) {
        return {
          ok: false,
          error: { code: 'account-models/cloud-network', message: `连不上 GitHub：${String(error?.message ?? error)}` },
        }
      }
      if (prepared.ok !== true) {
        return { ok: false, error: { code: 'account-models/cloud', message: String(prepared.error ?? '仓库准备失败') } }
      }
      const repo = prepared.repo
      const branch = prepared.branch !== '' ? prepared.branch : CLOUD_FALLBACK_BRANCH

      // 细粒度令牌没有 x-oauth-scopes 头，只能真的去问一句 actions 接口。
      if (fineGrained === true) {
        try {
          const probe = await ghRequest(
            token,
            'GET',
            `/repos/${encodeURIComponent(login)}/${encodeURIComponent(repo)}/actions/workflows`,
          )
          hasWorkflow = probe.ok === true
        } catch {
          hasWorkflow = false
        }
      }

      try {
        await saveCredential(ctx, CLOUD_TOKEN_REF, token)
      } catch (error) {
        return {
          ok: false,
          error: { code: 'account-models/cloud-store', message: `保存令牌失败：${String(error?.message ?? error)}` },
        }
      }

      const meta = cloudMetaOf(store)
      meta.owner = login
      meta.repo = repo
      meta.branch = branch
      meta.login = login
      meta.lastError = ''
      meta.checked = {}
      store.save()

      // 全新仓库：把签到脚本和工作流铺进去，只补缺的，绝不覆盖。
      let seeded = []
      if (prepared.created === true) {
        const outcome = await cloudBootstrap(token, login, repo, branch, hasWorkflow)
        seeded = outcome.seeded
        if (hasWorkflow !== true) {
          meta.lastError = '令牌没有 workflow 权限，签到工作流没铺进仓库（账号同步不受影响）'
          store.save()
        }
      }

      // 登录后立刻对一次账：先把云端拉下来，再把本地的合并推上去。
      let pull = { ok: false, summary: {} }
      let push = { ok: false, summary: {} }
      try {
        pull = await cloudPullAll(store, ctx, logger)
        meta.lastBootSync = CLOUD_BOOT_ID
        store.save()
        push = await cloudPushAll(store, ctx, logger)
      } catch (error) {
        meta.lastError = String(error?.message ?? error)
        store.save()
      }

      logger.info(`[account-models] 云端登录成功 ${login}/${repo}，铺设 ${seeded.length} 个文件`)
      return {
        ok: true,
        value: {
          login,
          repo,
          branch,
          created: prepared.created === true,
          seeded,
          hasWorkflow,
          scopes: rawScopes,
          pull,
          push,
          status: await cloudStatusOf(store, ctx),
        },
      }
    },

    async 'cloud.logout'() {
      try {
        await dropCredential(ctx, CLOUD_TOKEN_REF)
      } catch (error) {
        logger.warn(`[account-models] 清除云端令牌失败: ${String(error?.message ?? error)}`)
      }
      const meta = cloudMetaOf(store)
      meta.owner = ''
      meta.repo = ''
      meta.branch = ''
      meta.login = ''
      meta.lastError = ''
      meta.lastSync = 0
      meta.lastPush = 0
      meta.lastBootSync = ''
      meta.checked = {}
      store.save()
      // 本地账号一律保留 —— 退出云端不等于删账号。
      return { ok: true, value: { status: await cloudStatusOf(store, ctx) } }
    },

    async 'cloud.pull'() {
      const result = await cloudPullAll(store, ctx, logger)
      return {
        ok: true,
        value: {
          summary: result.summary,
          error: result.ok === true ? '' : String(result.error ?? ''),
          status: await cloudStatusOf(store, ctx),
        },
      }
    },

    async 'cloud.push'() {
      const result = await cloudPushAll(store, ctx, logger)
      return {
        ok: true,
        value: {
          summary: result.summary,
          error: result.ok === true ? '' : String(result.error ?? ''),
          status: await cloudStatusOf(store, ctx),
        },
      }
    },

    async 'cloud.dispatch'(payload) {
      const channelId = String(payload?.channelId ?? '')
      if (!cloudEntryOf(channelId)) {
        return { ok: false, error: { code: 'account-models/bad-request', message: '这个渠道不参与云端同步' } }
      }
      const result = await cloudDispatchWorkflow(store, ctx, logger, channelId, { waitCompletion: false })
      if (result.ok !== true) {
        return { ok: false, error: { code: 'account-models/cloud', message: String(result.error ?? '触发失败') } }
      }
      return { ok: true, value: { channelId, ...result } }
    },

    async 'channel.list'() {
      // 只在本次 DSH 进程首次打开设置页时拉取云端；不阻塞页面首屏。
      void maybeAutoPullCloud(store, ctx, logger).catch(error => {
        logger.warn(`[account-models] 云端自动拉取异常: ${String(error?.message ?? error)}`)
      })
      // 打开设置页就落一份快照：即便用户没点「测试」，也有东西可查。
      void collectProbe({ store, ctx, adapter, routesOf, registerState }).then(writeProbe).catch(() => {})

      /**
       * 打开设置页时顺手探一次额度。
       *
       * 以前只有「对话失败」才会记录额度状态，用户得先撞一次墙才知道
       * 今天用不了。现在每次打开页面就跑一遍：只探**已经有额度标记**的
       * 和**匿名渠道**（后者本来就靠免费额度），正常渠道不打扰上游。
       *
       * 刻意不 await：探测要走网络，拖住 channel.list 会让页面开得慢。
       * 刷新后的值由下一次 channel.list（前端会定期重取）带出来。
       */
      {
        /**
         * 额度的两类获取途径：
         *   ① HTTP 4xx/429 直接带上限信息（探一次 parseQuotaError 就有）；
         *   ② **只在对话响应里报**（LobsterAI 的 TEMP_RESTRICTED 是塞在
         *      HTTP 200 的 SSE error 帧里的），积分接口反而是通的。
         *   ② 这类渠道不主动探一次，就永远拿不到恢复时间 —— 卡片也就不显示。
         * 这里把 ② 的渠道名列成静态名单，打开设置页时照探不误。
         */
        const sseQuotaProbe = ['lobsterai']
        const targets = store.state.channels.filter(
          channel =>
            sseQuotaProbe.includes(channel.id) === true ||
            channel.anonymous === true ||
            store.quotaOf(channel.id) !== 0 ||
            // 到期了但标记还在的，也要探一次把状态清干净。
            store.state.quotaUntil?.[channel.id] !== undefined,
        )
        if (targets.length > 0) {
          void (async () => {
            for (const target of targets) {
              try {
                await probeChannelQuota({ store, ctx, channel: target, adapter })
              } catch {
                /* 单个渠道探测失败不影响别的 */
              }
            }
          })()
        }
      }
      return {
        ok: true,
        value: {
          // 界面顶栏显示「上次自动刷新」用。
          refresh: {
            lastDate: store.state.lastAutoRefresh ?? '',
            lastAt: store.state.lastAutoRefreshAt ?? 0,
            today: localDateKey(new Date(), store.state.autoRefreshUtcOffsetMin),
            offsetMin: store.state.autoRefreshUtcOffsetMin ?? AUTO_REFRESH_UTC_OFFSET_MIN,
            failed: Object.keys(store.state.refreshFailures ?? {}).length,
          },
          channels: await Promise.all(
            store.state.channels.map(async channel => {
              // selectable 是选择器里真正会出现的数量（受账号/禁用影响），
              // 与 modelCount（配置里的清单长度）不是一回事 —— 排查「看不到模型」
              // 时要看的是前者。
              let selectable = 0
              let selectError = ''
              try {
                selectable = (await adapter.listModels(channel.id)).length
              } catch (error) {
                selectError = String(error?.message ?? error)
              }
              return {
                ...channel,
                accounts: rankAccounts(store, channel.id).map(({ account: a }) => {
                  // 恢复时间跟着账号走：这个账号用不了不代表别的账号也用不了。
                  const until = store.quotaOf(channel.id, a.id)
                  return {
                    id: a.id,
                    nickname: a.nickname,
                    enabled: a.enabled,
                    createdAt: a.createdAt,
                    priority: a.priority,
                    quotaUntil: until,
                    quotaReason: until === 0 ? '' : store.quotaReasonOf(channel.id, a.id),
                  }
                }),
                modelCount: channel.models.length,
                selectable,
                selectError,
                route: `${ROUTE_PREFIX}${channel.id}`,
                registered: routesOf().includes(`${ROUTE_PREFIX}${channel.id}`),
                // 界面按这张表决定「账户余额 / 领积分」按钮显不显示 ——
                // 与宿主真正实现的能力同源，前端不自己猜。
                features: CHANNEL_FEATURES[channel.id] ?? {},
                group: channelGroupOf(channel.id),
                // 这个渠道上次自动刷新失败了就带出错原因，界面标出来。
                refreshError: store.state.refreshFailures?.[channel.id] ?? '',
                // 渠道级：取该渠道下最晚的恢复时间，只用于总览/排序这类
                // 「整个渠道还能不能用」的判断。卡片上的恢复时间一律跟着
                // 账号走（见上面 accounts 里的 quotaUntil），别拿这个去渲染
                // 卡片 —— 一个账号被封不代表整个渠道不能用。
                quotaUntil: store.quotaOf(channel.id),
                quotaReason: store.quotaReasonOf(channel.id),
                // 模型清单交给界面渲染：名字带倍率与眼镜，enabled 是启停状态。
                // 注意这层是普通函数，this 不是 store —— 用闭包里的 store。
                modelRows: (() => {
                  const disabled = store.disabledOf(channel.id)
                  return channel.models.map(id => {
                    const caps = store.capsOf(channel.id, id)
                    return {
                      id,
                      label: decorateModelName(id, caps),
                      vision: caps?.vision === true,
                      cost: typeof caps?.cost === 'number' ? caps.cost : null,
                      costText: costTextOf(caps?.cost),
                      enabled: disabled[id] !== true,
                    }
                  })
                })(),
              }
            }),
          ),
          cloud: await cloudStatusOf(store, ctx),
          presets: PRESETS,
          customTemplate: CUSTOM_TEMPLATE,
        },
      }
    },

    /**
     * 诊断探针：一次问清「插件 → 内核 → 渠道」三层。
     *
     * kernelProviders 是最关键的一格 —— 那是内核 `llm` 服务自己的 provider
     * 视图。它里面有没有 am-xxx，决定了模型选择器里会不会出现分组。
     */
    async 'debug.probe'() {
      const routes = routesOf()
      const out = {
        plugin: {
          channels: store.state.channels.length,
          accounts: store.state.accounts.length,
          registeredRoutes: routes,
        },
        kernel: { providers: null, error: '' },
        channels: [],
      }

      try {
        out.kernel.providers =
          typeof ctx.llm?.listProviders === 'function' ? ctx.llm.listProviders() : 'llm.listProviders 不存在'
      } catch (error) {
        out.kernel.error = String(error?.message ?? error)
      }

      for (const channel of store.state.channels) {
        const route = `${ROUTE_PREFIX}${channel.id}`
        const accounts = store.accountsOf(channel.id)
        const entry = {
          id: channel.id,
          route,
          registered: routes.includes(route),
          accounts: accounts.length,
          enabledAccounts: accounts.filter(a => a.enabled !== false).length,
          configuredModels: channel.models.length,
          listedModels: null,
          listError: '',
          secret: '',
          secretError: '',
        }
        try {
          entry.listedModels = (await adapter.listModels(route)).length
        } catch (error) {
          entry.listError = String(error?.message ?? error)
        }
        const account = accounts.find(a => a.enabled !== false)
        if (account !== undefined) {
          try {
            const secret = await loadCredential(ctx, account.credentialRef)
            if (typeof secret !== 'string') {
              entry.secret = '读不出来'
            } else {
              // 只报告形状，不回传令牌本身。
              const parsed = parseSecret(secret)
              entry.secret = `${secret.startsWith('{') ? 'JSON' : '纯token'} len=${secret.length} 字段=${Object.keys(parsed).filter(k => k !== 'raw').join(',')}`
            }
          } catch (error) {
            entry.secretError = String(error?.message ?? error)
          }
        }
        out.channels.push(entry)
      }

      return { ok: true, value: out }
    },

    async 'channel.save'(payload) {
      const id = String(payload?.id ?? '').trim()
      if (!ID_RE.test(id)) {
        return { ok: false, error: { code: 'account-models/bad-request', message: '渠道 id 必须是 2–31 位小写字母/数字/连字符' } }
      }
      const baseUrl = String(payload?.baseUrl ?? '').trim().replace(/\/+$/, '')
      if (!/^https?:\/\//i.test(baseUrl)) {
        return { ok: false, error: { code: 'account-models/bad-request', message: 'baseUrl 必须是 http(s) 地址' } }
      }
      const existing = store.channel(id)
      const next = normalizeChannel(
        {
          id,
          name: String(payload?.name ?? existing?.name ?? id).trim() || id,
          wire: payload?.wire === 'anthropic' ? 'anthropic' : 'openai',
          baseUrl,
          // 未提交的字段沿用已有值，已有值也没有才回落到预设 —— 这样编辑一个
          // 预设渠道时不会把它自带的 chatPath / 模型清单抹掉。
          ...(payload?.chatPath !== undefined ? { chatPath: String(payload.chatPath) } : {}),
          ...(payload?.modelsPath !== undefined ? { modelsPath: String(payload.modelsPath) } : {}),
          ...(payload?.authStyle !== undefined ? { authStyle: payload.authStyle } : {}),
          ...(payload?.oauth !== undefined ? { oauth: payload.oauth } : {}),
          ...(payload?.models !== undefined
            ? { models: payload.models.map(m => String(m).trim()).filter(Boolean) }
            : {}),
          createdAt: existing?.createdAt ?? Date.now(),
        },
        existing,
      )
      store.state.channels = [...store.state.channels.filter(c => c.id !== id), next]
      store.save()
      reRegister()
      return { ok: true, value: next }
    },

    /**
     * 渠道级开关：控制这个渠道出不出现在模型选择器里。
     *
     * 关掉只是不注册路由（内核里没这个 provider），不碰账号和凭证 ——
     * 再打开就立刻回到选择器里。
     */
    async 'channel.toggle'(payload) {
      const id = String(payload?.id ?? '')
      const channel = store.channel(id)
      if (!channel) {
        return { ok: false, error: { code: 'account-models/bad-request', message: '渠道不存在' } }
      }
      const enabled = payload?.enabled !== false
      channel.enabled = enabled
      store.save()
      // 关键：立刻重注册。关掉 → dispose 该路由，模型从选择器消失；
      // 打开 → 重新注册，模型回到选择器。
      reRegister()
      return { ok: true, value: { id, enabled } }
    },

    async 'channel.remove'(payload) {
      const id = String(payload?.id ?? '')
      // 删渠道前先把这一渠道还在跑的登录流程停掉，别留孤儿循环。
      const runningFlow = LOGIN_FLOWS.get(id)
      if (runningFlow !== undefined) {
        try {
          runningFlow.close()
        } catch {
          /* 已关闭 */
        }
        LOGIN_FLOWS.delete(id)
      }
      PENDING_LOGINS.delete(id)
      const victims = store.accountsOf(id)
      for (const account of victims) await dropCredential(ctx, account.credentialRef)
      store.state.channels = store.state.channels.filter(c => c.id !== id)
      store.state.accounts = store.state.accounts.filter(a => a.channelId !== id)
      delete store.state.disabledModels[id]
      store.save()
      reRegister()
      return { ok: true, value: { removed: victims.length } }
    },

    async 'account.add'(payload) {
      const channelId = String(payload?.channelId ?? '')
      const channel = store.channel(channelId)
      if (!channel) return { ok: false, error: { code: 'account-models/bad-request', message: '渠道不存在' } }
      // 粘贴进来的凭证可能被折行污染，先恢复原样再校验/去重/入库。
      const secret = normalizeSecret(String(payload?.secret ?? ''))
      if (secret === '') return { ok: false, error: { code: 'account-models/bad-request', message: '凭证为空' } }
      // 粘贴凭证也要去重：同一个账号粘两次不该变成两个账号。
      // identityOf 只认平台签发的稳定标识（uid / JWT.sub / refresh_token），
      // 不碰会变的 access_token。
      let parsedSecret = null
      try {
        parsedSecret = JSON.parse(secret)
      } catch {
        /* 不是 JSON，可能是裸 token */
      }
      const identity = identityOf(channel, parsedSecret ?? secret)
      const existing = findSameAccount(store.state.accounts, channelId, identity, parsedSecret ?? secret)
      /**
       * 联网问一次真名。
       *
       * 以前粘贴这条路不查名字，于是「领主」粘回来变成「3569465267064841」——
       * 用户看到的是一串 uid，根本认不出这是自己哪个号。这里和登录走同一
       * 口径：能问到就用真名，问不到才退回 uid/尾号。
       *
       * 用户自己填了昵称就优先用用户的，不必白跑一趟网络。
       */
      /**
       * 名字的来源有两个，按可靠性排：
       *   1. 调用方显式传的 payload.nickname（前端从剪贴板里认出来的）
       *   2. 凭证 JSON 自带的 nickname（从另一侧复制过来时写进去的）
       *
       * 但两者都可能是**假名字**：联网查不到真名时，早先版本会退化成把
       * uid 当名字存进去。一串 15 位数字不是名字，认它当名字等于把错误
       * 固化下来，所以这种「名字恰好等于凭证里的 uid」的情况一律丢掉，
       * 让它继续走联网查真名那条路。
       */
      const secretBag = parseSecret(secret)
      const secretUid = String(secretBag?.uid ?? secretBag?.user_id ?? secretBag?.userId ?? '').trim()
      const rawManual = String(payload?.nickname ?? secretBag?.nickname ?? '').trim()
      const manualNickname = rawManual !== '' && rawManual === secretUid ? '' : rawManual
      const profile =
        manualNickname === '' ? await fetchAccountProfile(channel, parseSecret(secret).access_token) : {}
      const resolvedNickname =
        manualNickname !== '' ? manualNickname : buildAccountNickname(channel, parseSecret(secret), profile)

      if (existing !== undefined) {
        await saveCredential(ctx, existing.credentialRef, secret)
        store.state.accounts = store.state.accounts.map(account =>
          account.id === existing.id
            ? {
                ...account,
                identity,
                enabled: true,
                /**
                 * 名字按最新凭证重算，而不是「有旧名就留着」。
                 *
                 * 旧名可能是 uid（上一次粘贴留下的），凭证里其实有真名；
                 * 留着旧名等于把错误永久固化。重算不到真名时才保留原值。
                 */
                nickname: resolvedNickname !== '' ? resolvedNickname : account.nickname,
                updatedAt: Date.now(),
              }
            : account,
        )
        store.save()
        // 回给前端最终落库的名字，提示里能直接说出「已更新账号 领主」。
        const finalNickname =
          resolvedNickname !== '' ? resolvedNickname : (store.state.accounts.find(a => a.id === existing.id)?.nickname ?? '')
        autoPushCloud(store, ctx, logger, channelId)
        return { ok: true, value: { accountId: existing.id, updated: true, nickname: finalNickname } }
      }
      const id = `${channelId}-${shortId()}`
      const credentialRef = refNameOf(channelId, id)
      await saveCredential(ctx, credentialRef, secret)
      store.state.accounts = [
        ...store.state.accounts,
        {
          id,
          channelId,
          credentialRef,
          identity,
          // 用户手填的优先；没填就用联网拿到的真名，再退回凭证里的 uid。
          nickname: resolvedNickname !== '' ? resolvedNickname : channel.name,
          enabled: true,
          createdAt: Date.now(),
        },
      ]
      store.save()
      // 新登录/新添加的账号，顺手推到云端（没登录云端时 autoPushCloud 自己会退出）。
      autoPushCloud(store, ctx, logger, channelId)
      return { ok: true, value: { accountId: id, updated: false, nickname: resolvedNickname } }
    },

    /**
     * 发起浏览器登录。
     *
     * 必须**立刻**把 loginUrl 交回前端：弹窗只有在用户手势的同步链路上
     * 打开才不会被浏览器拦，等回调完成再返回就晚了。所以这里返回的是
     * 「已开始」，真正结果由 login.poll 轮询取。
     */
    async 'account.login'(payload) {
      const channelId = String(payload?.channelId ?? '')
      probe('login.begin', { channelId, liveFlows: LOGIN_FLOWS.size })
      const channel = store.channel(channelId)
      if (!channel) return { ok: false, error: { code: 'account-models/bad-request', message: '渠道不存在' } }
      if (channel.oauth === null) {
        return {
          ok: false,
          error: { code: 'account-models/no-oauth', message: '该渠道没有配置 OAuth，请用「粘贴凭证」' },
        }
      }

      sweepLogins()
      const running = PENDING_LOGINS.get(channelId)
      if (running?.status === 'running') {
        // 已经有一轮在等：把同一个地址再给前端一次，别开第二条流程。
        return {
          ok: true,
          value: { loginUrl: running.loginUrl, userCode: running.userCode ?? '', status: 'running' },
        }
      }

      // 同一渠道再来一次：先把上一轮彻底停掉，别让两个循环并存。
      const stale = LOGIN_FLOWS.get(channelId)
      if (stale !== undefined) {
        try {
          stale.close()
        } catch {
          /* 已关闭 */
        }
        LOGIN_FLOWS.delete(channelId)
      }

      probe('login.startFlow', { channelId, kind: channel.oauth?.kind ?? 'code' })
      let flow
      try {
        flow = await startLoginFlow(channel.oauth)
        // 设备码流程要等平台把 verification_uri 发回来，这一步可能几百毫秒；
        // 回环流程的 ready 已经兑现，await 直接过去。超时兜底，别让 RPC 挂着。
        await Promise.race([
          flow.ready,
          new Promise(resolve => {
            const timer = setTimeout(resolve, 20_000)
            timer.unref?.()
          }),
        ])
      } catch (error) {
        return {
          ok: false,
          error: { code: 'account-models/oauth', message: `无法开始登录：${String(error?.message ?? error)}` },
        }
      }

      // 标准设备码的 loginUrl 要等平台返回设备码才知道，可能是空的；
      // 那时前端拿 userCode 去展示，URL 稍后从 login.poll 里补。
      PENDING_LOGINS.set(channelId, {
        status: 'running',
        loginUrl: flow.loginUrl,
        userCode: flow.userCode ?? '',
        qrImage: flow.qrImage ?? '',
        startedAt: Date.now(),
      })

      LOGIN_FLOWS.set(channelId, flow)
      probe('login.flowReady', {
        channelId,
        loginUrl: String(flow.loginUrl ?? '').slice(0, 120),
        hasQr: (flow.qrImage ?? '') !== '',
      })

      const settle = (status, extra) => {
        probe('login.settle', { channelId, status })
        // 流程结束（成功或失败）就立刻停掉轮询循环并释放引用。
        try {
          flow.close()
        } catch {
          /* 已关闭 */
        }
        LOGIN_FLOWS.delete(channelId)
        PENDING_LOGINS.set(channelId, { status, startedAt: Date.now(), ...extra })
        // 登录/拉取都不改变路由集合，这里刻意不调 reRegister ——
        // 那会让一次不必要的重注册把已有模型全推倒。
      }

      void flow.wait.then(
        async token => {
          try {
            /**
             * CLI OAuth（ZCode）返回的已经是完整的凭据对象，
             * 里面带 access_token / zcode_jwt / bigmodel_access_token 等
             * 平台私有字段，直接原样存，别再按 access/refreshToken 拆一遍。
             */
            const cliOAuthSecret =
              token !== null && typeof token === 'object' && typeof token.access_token === 'string'
                ? token
                : null
            // 存 JSON 而不是纯 token：TRAE 的 x-uid、LobsterAI 的 keyfrom 等
            // 元数据都在这里，只有 token 的话那些接口调不通。
            const credential = cliOAuthSecret ?? {
              access_token: token.access,
              ...(token.refreshToken ? { refresh_token: token.refreshToken } : {}),
              ...(Number.isFinite(token.expiresAt) ? { expires_at: String(token.expiresAt) } : {}),
              ...(token.uid ? { uid: String(token.uid) } : {}),
              ...(token.machineId ? { machine_id: String(token.machineId) } : {}),
              // Qoder 系：security_oauth_token 与 access_token 同值双写。
              // WASM 取用顺序是 security_oauth_token ?? access_token，
              // 只给一个也能跑，但双写能同时兼容两条代码路径。
              ...(channel.encryptedInfer === true && typeof token.access === 'string'
                ? { security_oauth_token: String(token.access) }
                : {}),
              ...(token.deviceId ? { device_id: String(token.deviceId) } : {}),
              ...(token.uuid ? { uuid: String(token.uuid) } : {}),
              ...(token.firstKeyfrom ? { first_keyfrom: String(token.firstKeyfrom) } : {}),
              ...(token.latestKeyfrom ? { latest_keyfrom: String(token.latestKeyfrom) } : {}),
              ...(token.nickname ? { nickname: String(token.nickname) } : {}),
            }
            // TRAE 的真名（ScreenName）要单独问一次，它不在 token 里。
            // 放在去重判断**之前**：新建和更新两条分支都要用到它。
            let traeInfo = null
            if (channel.id === 'trae') {
              try {
                traeInfo = await fetchTraeUserInfo(cliOAuthSecret?.access_token ?? token.access)
              } catch {
                traeInfo = null
              }
            }

            /**
             * Qoder 系的真名（`name`，如 Jack-kd / 雪域领主）。
             *
             * 设备码轮询响应里带 `user_name`，但实测经常缺（可能只在首次
             * 授权时下发），所以这里再问一次 `/api/v1/userinfo` 兜底。
             * 拿不到就退回 uid 尾号，不阻塞登录。
             */
            let qoderInfo = null
            if (channel.encryptedInfer === true && (channel.id === 'qoder' || channel.id === 'qodercn')) {
              try {
                const qoderToken = cliOAuthSecret?.security_oauth_token ?? cliOAuthSecret?.access_token ?? token.access
                const openApiBase =
                  channel.id === 'qodercn' ? 'https://openapi.qoder.com.cn' : 'https://openapi.qoder.sh'
                const info = await fetchQoderNickname(openApiBase, qoderToken)
                if (info !== null) qoderInfo = info
              } catch {
                qoderInfo = null
              }
            }
            /**
             * 把 Qoder 的 `uid` 补进凭据。
             *
             * `credential` 在上面就定稿了，而 uid 是这一步问 userinfo 才拿到的
             * —— 它是加密推理签名的必填字段（缺了 WASM 直接抛
             * `Invalid user info: missing field \`uid\``），必须回写。
             *
             * 只在原来没有时才补，不覆盖已有的 —— 轮询响应里带的 user_id
             * 与 userinfo 的 id 同源，但万一有出入，以先拿到的为准。
             */
            if (
              qoderInfo !== null &&
              typeof qoderInfo.uid === 'string' &&
              qoderInfo.uid !== '' &&
              (typeof credential.uid !== 'string' || credential.uid === '')
            ) {
              credential.uid = qoderInfo.uid
            }
            // 名字统一在这里算好，两条分支共用。
            const resolvedNickname = buildAccountNickname(channel, credential, {
              ...token,
              ...(traeInfo ?? {}),
              ...(qoderInfo ?? {}),
            })

            // 同一个账号再登录一次 → 更新已有那条的凭证，不新增账号。
            const identity = identityOf(channel, cliOAuthSecret ?? credential)
            const existing = findSameAccount(store.state.accounts, channelId, identity, cliOAuthSecret ?? credential)
            if (existing !== undefined) {
              await saveCredential(ctx, existing.credentialRef, JSON.stringify(credential))
              store.state.accounts = store.state.accounts.map(account =>
                account.id === existing.id
                  ? {
                      ...account,
                      identity,
                      enabled: true,
                      expiresAt: token.expiresAt,
                      /**
                       * 名字每次都按最新凭证重算。
                       *
                       * 之前是「只在原来没有时才补」，结果老账号的
                       * `TRAE 67064841` 永远变不成 `领主` —— 因为旧名字非空，
                       * 条件恒真，新名字一次都没写进去。
                       * 现在的语义是：**账号名由凭证决定**，登录一次就刷新一次。
                       */
                      nickname: resolvedNickname || account.nickname,
                      updatedAt: Date.now(),
                    }
                  : account,
              )
              store.save()
              probe('login.updatedCredential', { channelId, accountId: existing.id })
              autoPushCloud(store, ctx, logger, channelId)
              settle('done')
              return
            }
            const accountId = `${channelId}-${shortId()}`
            const ref = refNameOf(channelId, accountId)
            await saveCredential(ctx, ref, JSON.stringify(credential))

            store.state.accounts = [
              ...store.state.accounts,
              {
                id: accountId,
                channelId,
                credentialRef: ref,
                identity,
                nickname: resolvedNickname,
                enabled: true,
                expiresAt: token.expiresAt,
                createdAt: Date.now(),
              },
            ]
            store.save()
            autoPushCloud(store, ctx, logger, channelId)
            settle('done')
          } catch (error) {
            settle('failed', { error: `保存凭证失败：${String(error?.message ?? error)}` })
          }
        },
        error => settle('failed', { error: String(error?.message ?? error) }),
      )

      probe('login.returned', { channelId })
      return {
        ok: true,
        value: {
          loginUrl: flow.loginUrl,
          userCode: flow.userCode ?? '',
          // 二维码是异步下载的，这里通常还是空的，靠 login.poll 补。
          qrImage: flow.qrImage ?? '',
          status: 'running',
        },
      }
    },

    /**
     * Loomy 短信第一步：发验证码。
     *
     * 返回 { ok, value: { msgid, phone } }。前端拿到后让用户填验证码，
     * 再调 login.sms.verify。msgid 要原样回传 —— 它是这次发码的凭据。
     */
    async 'login.sms.send'(payload) {
      const channelId = String(payload?.channelId ?? '')
      const channel = store.channel(channelId)
      if (!channel) {
        return { ok: false, error: { code: 'account-models/bad-request', message: '渠道不存在' } }
      }
      if (channelId !== 'loomy') {
        return {
          ok: false,
          error: { code: 'account-models/unsupported', message: '该渠道不支持短信登录' },
        }
      }
      const phone = String(payload?.phone ?? '').replace(/\D/g, '')
      if (phone.length !== 11) {
        return {
          ok: false,
          error: { code: 'account-models/bad-request', message: '请输入 11 位手机号' },
        }
      }
      try {
        const msgid = await loomySendSmsCode(phone)
        return { ok: true, value: { msgid, phone } }
      } catch (error) {
        return {
          ok: false,
          error: { code: 'account-models/sms', message: String(error?.message ?? error) },
        }
      }
    },

    /**
     * Loomy 短信第二步：校验验证码并落凭证。
     *
     * 成功后直接建账号，用户不需要再做别的。
     */
    async 'login.sms.verify'(payload) {
      const channelId = String(payload?.channelId ?? '')
      const channel = store.channel(channelId)
      if (!channel) {
        return { ok: false, error: { code: 'account-models/bad-request', message: '渠道不存在' } }
      }
      if (channelId !== 'loomy') {
        return {
          ok: false,
          error: { code: 'account-models/unsupported', message: '该渠道不支持短信登录' },
        }
      }
      const phone = String(payload?.phone ?? '').replace(/\D/g, '')
      const code = String(payload?.code ?? '').replace(/\s/g, '')
      const msgid = String(payload?.msgid ?? '')
      if (phone.length !== 11) {
        return { ok: false, error: { code: 'account-models/bad-request', message: '手机号不对' } }
      }
      if (code === '') {
        return { ok: false, error: { code: 'account-models/bad-request', message: '请输入验证码' } }
      }
      if (msgid === '') {
        return {
          ok: false,
          error: { code: 'account-models/bad-request', message: '缺少 msgid，请重新获取验证码' },
        }
      }
      try {
        const { session, userId } = await loomyVerifySmsCode(phone, code, msgid)
        // session 就是后续请求的凭据；userid 一并存下，有些接口要它。
        const credential = { access_token: session, user_id: userId, phone }
        const saved = await upsertSmsAccount({ channel, phone, credential })
        return { ok: true, value: { accountId: saved.accountId, phone, userId, updated: saved.updated } }
      } catch (error) {
        return {
          ok: false,
          error: { code: 'account-models/sms', message: String(error?.message ?? error) },
        }
      }
    },

    /** 读登录探针。崩了之后重启回来，先看这个。 */
    async 'probe.read'(payload) {
      const limit = Number(payload?.limit) > 0 ? Math.min(Number(payload.limit), 500) : 120
      const lines = probeRead(limit)
      return {
        ok: true,
        value: {
          path: LOGIN_PROBE_PATH,
          count: lines.length,
          // 原样给前端，前端直接当文本显示最省事。
          lines,
          liveFlows: LOGIN_FLOWS.size,
          pending: PENDING_LOGINS.size,
        },
      }
    },

    /** 清空探针，准备记录新一轮。 */
    async 'probe.reset'() {
      const ok = probeReset()
      probe('probe-reset-by-user')
      return { ok, value: { reset: ok, path: LOGIN_PROBE_PATH } }
    },

    async 'login.poll'(payload) {
      const channelId = String(payload?.channelId ?? '')
      const entry = PENDING_LOGINS.get(channelId)
      if (entry === undefined) return { ok: true, value: { status: 'idle' } }
      return {
        ok: true,
        value: {
          status: entry.status,
          loginUrl: entry.loginUrl,
          userCode: entry.userCode ?? '',
          // 二维码可能是异步下载完才有，前端每次轮询都取最新的。
          qrImage: entry.qrImage ?? '',
          error: entry.error,
        },
      }
    },

    async 'login.cancel'(payload) {
      const channelId = String(payload?.channelId ?? '')
      // 关键：close 会 abort signal，轮询循环才会退出。
      // 只删状态不停流程的话，那个循环会在后台一直跑到超时。
      const flow = LOGIN_FLOWS.get(channelId)
      if (flow !== undefined) {
        try {
          flow.close()
        } catch {
          /* 已关闭 */
        }
        LOGIN_FLOWS.delete(channelId)
      }
      PENDING_LOGINS.delete(channelId)
      return { ok: true, value: { status: 'idle' } }
    },

    async 'account.remove'(payload) {
      const id = String(payload?.accountId ?? '')
      const account = store.state.accounts.find(a => a.id === id)
      if (!account) return { ok: false, error: { code: 'account-models/bad-request', message: '账号不存在' } }

      // 参与云端同步的账号，云端那份也要一起删掉 —— 只删本地的话，下次
      // 拉取又把它拽回来，等于删不掉。云端删不掉就别删本地（跟 APK 一致）。
      if (cloudEntryOf(account.channelId)) {
        let uid = ''
        try {
          const secret = await loadCredential(ctx, account.credentialRef)
          if (typeof secret === 'string' && secret !== '') uid = cloudUidOf(parseSecret(secret))
        } catch {
          uid = ''
        }
        if (uid === '' && typeof account.identity === 'string' && account.identity !== '') {
          const [, value] = account.identity.split(':')
          if (typeof value === 'string' && value !== '') uid = value
        }
        const outcome = await cloudRemoveAccount(store, ctx, logger, account.channelId, uid)
        if (outcome.ok !== true) {
          return {
            ok: false,
            error: {
              code: 'account-models/cloud-delete',
              message: `云端删除失败，本地账号保留：${String(outcome.error ?? '未知错误')}`,
            },
          }
        }
      }

      await dropCredential(ctx, account.credentialRef)
      store.state.accounts = store.state.accounts.filter(a => a.id !== id)
      store.save()
      return { ok: true, value: { removed: id } }
    },

    async 'account.toggle'(payload) {
      const id = String(payload?.accountId ?? '')
      const account = store.state.accounts.find(a => a.id === id)
      if (!account) return { ok: false, error: { code: 'account-models/bad-request', message: '账号不存在' } }
      account.enabled = payload?.enabled === true
      store.save()
      return { ok: true, value: { enabled: account.enabled } }
    },

    /** 完整顺序提交：只接受本渠道全部账号的唯一 id，拒绝跨渠道或遗漏。 */
    async 'account.reorder'(payload) {
      const channelId = String(payload?.channelId ?? '')
      const ids = payload?.accountIds
      const current = store.accountsOf(channelId)
      if (!store.channel(channelId) || !Array.isArray(ids) || ids.length !== current.length ||
          !ids.every(id => typeof id === 'string') || new Set(ids).size !== ids.length ||
          !ids.every(id => current.some(a => a.id === id))) {
        return { ok: false, error: { code: 'account-models/bad-request', message: '账号排序无效，请刷新后重试' } }
      }
      ids.forEach((id, priority) => {
        current.find(a => a.id === id).priority = priority
      })
      store.save()
      // 探针：记录拖动后落盘的账号优先级顺序，便于排查排序是否真的持久化。
      probe('account.reorder', {
        channelId,
        order: ids.map(id => {
          const a = current.find(x => x.id === id)
          return { id, priority: a?.priority }
        }),
      })
      return { ok: true, value: { accountIds: ids } }
    },

    /** 从上游 /models 拉真实模型清单 —— 不猜模型名。 */
    async 'model.discover'(payload) {
      const channelId = String(payload?.channelId ?? '')
      const channel = store.channel(channelId)
      if (!channel) return { ok: false, error: { code: 'account-models/bad-request', message: '渠道不存在' } }
      /**
       * 没有启用中的账号就别往下走，直接给一句人话。
       *
       * 分两种情况：压根没账号 → 让他去加；加了但全被关掉 → 让他去开。
       */
      const ranked = rankAccounts(store, channelId)
      if (ranked.length === 0) {
        return { ok: false, error: { code: 'account-models/bad-request', message: '请先添加账号' } }
      }
      if (!ranked.some(row => row.enabled)) {
        return { ok: false, error: { code: 'account-models/bad-request', message: '账号都被停用了，请先打开一个' } }
      }
      // 手动点「拉取模型」：逻辑与自动刷新同源，不会两处行为不一致。
      const outcome = await pullChannelModels({ store, ctx, channel })
      if (outcome.ok !== true) {
        return {
          ok: false,
          error: {
            code: outcome.reason === 'empty' ? 'account-models/empty' : 'account-models/upstream',
            message: outcome.message ?? '拉取失败',
          },
        }
      }
      // 手动拉成功了就把这渠道的失败标记清掉。
      if (store.state.refreshFailures?.[channelId] !== undefined) {
        const next = { ...store.state.refreshFailures }
        delete next[channelId]
        store.state.refreshFailures = next
      }
      store.save()
      return {
        ok: true,
        value: {
          models: channel.models,
          changed: outcome.changed,
          count: outcome.count,
          visionCount: outcome.visionCount,
          caps: store.state.modelCaps?.[channelId] ?? {},
        },
      }
    },

    /**
     * 手动「刷新全部渠道」。平时不用点 —— 每天第一次打开会自动跑一次，
     * 这个按钮是给「想立刻拿最新清单」和「排查自动刷新为什么没生效」用的。
     */
    async 'model.refreshAll'() {
      store.state.lastAutoRefresh = ''  // 强制跑，不受当天已刷限制
      const outcome = await autoRefreshModels({ store, ctx, logger, reRegister })
      const failed = Object.entries(store.state.refreshFailures ?? {}).map(([channelId, message]) => ({
        channelId,
        message,
      }))
      const okCount = (outcome.results ?? []).filter(r => r.ok === true).length
      const changedCount = (outcome.results ?? []).filter(r => r.ok === true && r.changed === true).length
      return {
        ok: true,
        value: {
          date: outcome.date,
          total: (outcome.results ?? []).length,
          okCount,
          changedCount,
          failed,
          at: Date.now(),
        },
      }
    },

    async 'model.toggle'(payload) {
      const channelId = String(payload?.channelId ?? '')
      const modelId = String(payload?.modelId ?? '')
      // 前端传的是「目标状态」enabled，后端存的是「禁用表」—— 两边名字相反，
      // 这里两个都认，免得上层改个字段名就静默失效。
      const disabled =
        typeof payload?.enabled === 'boolean' ? payload.enabled !== true : payload?.disabled === true
      const map = { ...(store.state.disabledModels[channelId] ?? {}) }
      if (disabled) map[modelId] = true
      else delete map[modelId]
      store.state.disabledModels = { ...store.state.disabledModels, [channelId]: map }
      store.save()
      return { ok: true, value: { disabled } }
    },

    async 'account.test'(payload) {
      const channelId = String(payload?.channelId ?? '')
      const channel = store.channel(channelId)
      /**
       * 测连通性：取**第一个可用**账号（跳过冷却中的），而不是第一个启用的。
       * 拿个正在冷却的账号去测，测出来必然失败，用户会误以为是凭证坏了。
       */
      const account = rankAccounts(store, channelId).find(row => row.usable)?.account ?? null
      if (!channel || !account) {
        return { ok: false, error: { code: 'account-models/bad-request', message: '渠道或账号缺失' } }
      }
      const secret = await loadCredential(ctx, account.credentialRef)
      if (typeof secret !== 'string') {
        return { ok: false, error: { code: 'account-models/bad-request', message: '凭证读不出来' } }
      }
      // 每次测试先把完整快照落盘（不显示在界面上）。
      // 排查「选择器里没有这个分组」时，读 probe.json 比猜快得多。
      let probeFiles = []
      try {
        probeFiles = writeProbe(await collectProbe({ store, ctx, adapter, routesOf, channelId, registerState }))
      } catch {
        /* 探针失败不影响测试本身 */
      }

      // 用真实模型拉取来测连通性，而不是硬打 /models：
      // TRAE 没有 /models，打过去只会得到 404，那不能说明凭证坏了。
      const started = Date.now()
      try {
        const ids = await discoverModels(channel, secret)
        return {
          ok: true,
          value: { ok: true, ms: Date.now() - started, models: ids.length, probe: probeFiles },
        }
      } catch (error) {
        return {
          ok: true,
          value: { ok: false, ms: Date.now() - started, error: String(error?.message ?? error) },
        }
      }
    },

    /**
     * 余额查询：没接进来的渠道返回 supported:false + 原因，
     * 而不是假装查到 0（0 会被读成「已用光」）。
     */
    /**
     * 余额查询。三种用法：
     *   { channelId, accountId }  —— 单个账号（账号行上的「账户余额」）
     *   { channelId, all: true }  —— 该渠道所有账号（卡片汇总 + 每行余额）
     *   { channelId }             —— 向后兼容：启用中的那个账号
     * 单个账号失败不牵连整批：错误记在那一行上，其余照常返回。
     */
    async 'account.credits'(payload) {
      const channelId = String(payload?.channelId ?? '')
      const channel = store.channel(channelId)
      if (!channel) {
        return { ok: false, error: { code: 'account-models/bad-request', message: '渠道不存在' } }
      }
      const accountsOf = store.accountsOf(channelId) ?? []
      if (accountsOf.length === 0) {
        return {
          ok: false,
          error: { code: 'account-models/bad-request', message: '请先添加账号' },
        }
      }

      const one = async account => {
        const base = {
          accountId: account.id,
          nickname: account.nickname,
          enabled: account.enabled === true,
          channelId,
        }
        /**
         * 已停用的账号不再打上游。
         *
         * 以前照查不误：过期那条必然 401，前端把这条的 error 当成整栏
         * 的失败，于是「余额查询失败：上游 401」盖住了另外两个好账号的
         * 真实数字。停用就是用户表态「这条别管了」。
         */
        if (account.enabled !== true) {
          return { ...base, supported: false, skipped: true, error: '已停用，不查询' }
        }
        try {
          const secret = await loadCredential(ctx, account.credentialRef)
          if (typeof secret !== 'string' || secret === '') {
            return { ...base, supported: false, error: '凭证读不出来' }
          }
          /**
           * 凭据过期检查 —— **所有渠道共用这一处**。
           *
           * 时间来源见 credentialExpiryOf：先看凭据里的 expires_at
           * （毫秒/秒/字符串都吃），没有再解 JWT 的 exp。
           *
           * 过期就不再打上游：那一次必然 401，白等一轮，还容易把
           * 「凭证过期」误报成「渠道故障」。已停用/过期都带 expiredAt，
           * 前端据此显示具体时间。
           */
          const expiresAt = credentialExpiryOf(secret)
          const expired = expiresAt !== 0 && expiresAt <= Date.now()
          if (expired === true) {
            return {
              ...base,
              supported: false,
              expired: true,
              expiresAt,
              error: `凭证已于 ${formatExpiry(expiresAt)} 过期，请重新登录`,
            }
          }
          const value = await fetchCredits(channel, secret)
          // 没过期也把到期时间带上：界面能提前提醒「还有 2 天到期」。
          return { ...base, ...value, error: '', expiresAt }
        } catch (error) {
          return { ...base, supported: false, error: String(error?.message ?? error) }
        }
      }

      // 单个账号
      if (payload?.accountId !== undefined) {
        const target = accountsOf.find(a => a.id === payload.accountId)
        if (!target) {
          return {
            ok: false,
            error: { code: 'account-models/bad-request', message: '账号不存在' },
          }
        }
        return { ok: true, value: await one(target) }
      }

      // 全渠道：严格限流。实测链路并发到 3 就会 fetch failed 且耗时翻倍，
      // 所以这里压到 CREDITS_CONCURRENCY（2），慢一点但不再失败。
      if (payload?.all === true) {
        const results = await runWithConcurrency(accountsOf, CREDITS_CONCURRENCY, one)
        return { ok: true, value: { channelId, accounts: results } }
      }

      /**
       * 向后兼容：取**当前可用**的账号（跳过冷却中的）。
       *
       * 兜底链：可用 → 第一个启用 → 第一个账号。前两层都取不到（全在冷却或
       * 全被停用）时仍查最后一个，把「还在等恢复」的余额读出来给用户看，
       * 比直接说查不到有用。
       */
      const fallback =
        rankAccounts(store, channelId).find(row => row.usable)?.account ??
        store.enabledAccount(channelId) ??
        accountsOf[0]
      const value = await one(fallback)
      if (value.supported === false && value.error !== '') {
        return {
          ok: false,
          error: { code: 'account-models/credits', message: value.error },
        }
      }
      return { ok: true, value }
    },

    /**
     * 全渠道余额汇总：每个渠道一个合计，外加所有渠道的总计。
     *
     * 慢是必然的（每家余额接口单次就要好几秒），所以：
     *   · 并发压到 CREDITS_CONCURRENCY（2）—— 实测到 3 就会 fetch failed；
     *   · 前端点开才查、查过就有缓存，不必每次进页面都跑一遍。
     *
     * ⚠️ **单位不统一时不做跨单位加总**：把「积分」和「credits」加在一起
     * 是没有意义的数字。按 unit 分组，各算各的总计。
     */
    async 'credits.summary'(payload) {
      const wanted = store.state.channels.filter(channel => CHANNEL_FEATURES[channel.id]?.balance === true)
      // 一个渠道一次；渠道内部多个账号串行（同一家打两次更容易被限流）。
      const one = async channel => {
        const base = { channelId: channel.id, channelName: channel.name, enabled: channel.enabled !== false }
        const accountsOf = (store.accountsOf(channel.id) ?? []).filter(a => a.enabled === true)
        if (accountsOf.length === 0) {
          return { ...base, remaining: null, unit: '', accounts: 0, error: '没有启用的账号' }
        }
        let sum = 0
        let unit = ''
        let got = 0
        const errors = []
        // 「可用积分」口径与模型选择器一致：只算 usable（启用 + 没被额度/受限标记）
        // 的账号，凭证过期的在下面循环里会提前 continue，不会混进来。
        const healthyIds = new Set(healthyAccountsOf(store, channel.id).map(a => String(a.id)))
        let usableSum = 0
        let usableCount = 0
        for (const account of accountsOf) {
          try {
            const secret = await loadCredential(ctx, account.credentialRef)
            if (typeof secret !== 'string' || secret === '') {
              errors.push(`${account.nickname}：凭证读不出来`)
              continue
            }
            const expiresAt = credentialExpiryOf(secret)
            if (expiresAt !== 0 && expiresAt <= Date.now()) {
              errors.push(`${account.nickname}：凭证已过期`)
              continue
            }
            const value = await fetchCredits(channel, secret)
            const remaining = Number(value?.remaining)
            if (Number.isFinite(remaining)) {
              sum += remaining
              got += 1
              // 只有**真有余量**（> 0）的账号才算「可用」：0 积分/查不到余额的
              // 账号一分花不出去，缓存里根本不存（setAccountCredits 会把 <=0
              // 直接删掉），模型选择器也不显示。这里必须跟它同口径，否则会
              // 出现「1 账号 0 积分」这种自相矛盾的数字。
              if (healthyIds.has(String(account.id)) && remaining > 0) {
                adapter.setAccountCredits(channel.id, account.id, remaining, value?.unit)
                usableSum += remaining
                usableCount += 1
              }
            }
            if (unit === '' && typeof value?.unit === 'string') unit = value.unit
          } catch (error) {
            errors.push(`${account.nickname}：${String(error?.message ?? error)}`)
          }
        }
        return {
          ...base,
          remaining: got > 0 ? Math.round(sum * 100) / 100 : null,
          unit,
          accounts: accountsOf.length,
          usableCount,
          usableSum: Math.round(usableSum * 100) / 100,
          error: got > 0 ? '' : errors[0] ?? '查询失败',
        }
      }

      const rows = await runWithConcurrency(wanted, CREDITS_CONCURRENCY, one)

      // 按单位分组汇总：不同单位的钱不能相加。
      const byUnit = {}
      for (const row of rows) {
        if (row.remaining === null) continue
        const unit = row.unit === '' ? '积分' : row.unit
        if (byUnit[unit] === undefined) byUnit[unit] = { unit, total: 0, channels: 0 }
        byUnit[unit].total += row.remaining
        byUnit[unit].channels += 1
      }
      for (const key of Object.keys(byUnit)) {
        byUnit[key].total = Math.round(byUnit[key].total * 100) / 100
      }

      // 可用积分：只算 usable 账号（口径同模型选择器）。每渠道一行，
      // 多个账号累加为「count 个账号 · total 积分」。
      const usableRows = rows
        .filter(row => row.usableCount > 0)
        .map(row => ({
          channelId: row.channelId,
          channelName: row.channelName,
          count: row.usableCount,
          total: row.usableSum,
          unit: row.unit === '' ? '积分' : row.unit,
        }))
        .sort((a, b) => b.total - a.total)
      // 单位一致才给总合计带单位；不一致时只给数字，避免跨单位相加的假象。
      const usableUnits = [...new Set(usableRows.map(r => r.unit))]
      const usableTotal = usableRows.reduce((s, r) => s + r.total, 0)

      return {
        ok: true,
        value: {
          rows,
          byUnit: Object.values(byUnit).sort((a, b) => b.total - a.total),
          usableRow: {
            total: Math.round(usableTotal * 100) / 100,
            unit: usableRows.length === 0 ? '' : usableUnits.length === 1 ? usableUnits[0] : '',
            rows: usableRows,
          },
          today: await blendedTodayCheckin(store, ctx, logger),
        },
      }
    },

    /** 一键领积分 / 签到（单账号）。 */
    async 'account.checkin'(payload) {
      const channelId = String(payload?.channelId ?? '')
      const channel = store.channel(channelId)
      if (!channel) {
        return { ok: false, error: { code: 'account-models/bad-request', message: '渠道不存在' } }
      }
      if (CHANNEL_FEATURES[channelId]?.claim !== true) {
        return {
          ok: false,
          error: { code: 'account-models/unsupported', message: `${channel.name} 不支持一键领积分` },
        }
      }
      const accountsOf = store.accountsOf(channelId) ?? []
      const account =
        payload?.accountId === undefined
          ? store.enabledAccount(channelId) ?? accountsOf[0] ?? null
          : accountsOf.find(a => a.id === payload.accountId) ?? null
      if (!account) {
        return { ok: false, error: { code: 'account-models/bad-request', message: '请先添加账号' } }
      }
      try {
        // 走云端 workflow 的渠道（Qoder 中国版 / TRAE）：单账号领积分 = 触发云端签到。
        if (CLOUD_CHANNELS[channelId]) {
          let dispatched = false
          let dispatchError = ''
          try {
            const d = await cloudDispatchWorkflow(store, ctx, logger, channelId, { waitCompletion: false })
            dispatched = d?.dispatched === true
            dispatchError =
              d?.ok === false || d?.dispatched !== true
                ? String(d?.error ?? d?.message ?? '未触发')
                : ''
          } catch (e) {
            dispatchError = String(e?.message ?? e)
          }
          if (dispatchError !== '') {
            return {
              ok: false,
              error: { code: 'account-models/cloud', message: dispatchError },
            }
          }
          // 触发成功就清掉云端「今日」缓存：刚签的那笔要立刻反映到「今日已领」。
          invalidateCloudTodayCache()
          checkinLog('checkin.dispatched', { channelId, dispatched: true, error: '', accounts: 1, single: true })
          return {
            ok: true,
            value: {
              dispatched: true,
              channelId,
              accountId: account.id,
              nickname: account.nickname,
              claimed: false,
              message: '已触发云端签到',
              note: '已触发云端签到',
            },
          }
        }
        const secret = await loadCredential(ctx, account.credentialRef)
        if (typeof secret !== 'string' || secret === '') {
          return {
            ok: false,
            error: { code: 'account-models/bad-request', message: '凭证读不出来' },
          }
        }
        const value = await claimCredits(channel, secret)
        const amount = Number(value?.amount ?? value?.credit ?? 0) || 0
        // 单个领取也记进今日台账，否则页面顶部的「今日已领」会漏掉这一笔。
        recordCheckin(store, channelId, amount)
        checkinLog('checkin.result', {
          channelId,
          channelName: channel.name,
          accountId: account.id,
          nickname: account.nickname,
          result: value?.claimed === true ? (amount > 0 ? 'claimed' : 'claimed-zero') : 'already',
          claimed: value?.claimed === true,
          amount,
          message: String(value?.message ?? value?.note ?? ''),
          single: true,
        })
        return {
          ok: true,
          value: {
            ...value,
            channelId,
            accountId: account.id,
            nickname: account.nickname,
            today: checkinLedgerOf(store),
          },
        }
      } catch (error) {
        checkinLog('checkin.result', {
          channelId,
          channelName: channel.name,
          accountId: account.id,
          nickname: account.nickname,
          result: 'failed',
          claimed: false,
          amount: 0,
          message: String(error?.message ?? error),
          single: true,
        })
        return {
          ok: false,
          error: { code: 'account-models/checkin', message: String(error?.message ?? error) },
        }
      }
    },

    /**
     * 一键签到：把**所有渠道、所有启用账号**的每日额度领一遍。
     *
     * 设计取舍：
     *   · 只碰 `CHANNEL_FEATURES[x].claim === true` 的渠道 —— 没有领取端点的
     *     渠道（Raccoon 这类由服务端自动发）硬点只会得到一串失败。
     *   · 跳过停用账号（和余额查询同一个理由：停用就是用户表态别管它）。
     *   · **串行**发放。签到是写操作，并发打上游最容易出「未知结果」——
     *     钱可能已经到账却没收到响应，那种状态很难收拾。慢点没关系。
     *   · 单个账号失败不中断整批：批量操作最忌讳被一个坏账号拖死。
     */
    async 'checkin.all'(payload) {
      const renew = payload?.renew === true
      const channels = []
      const failed = []
      let totalClaimed = 0
      let claimedCount = 0
      // 一次批量签到用一个 runId 串起来：日志里按它分组，就能还原「这一批」
      // 到底签了哪些、成几个、败在哪，不必靠时间戳猜边界。
      const runId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
      checkinLog('checkin.begin', { runId, renew })
      for (const channel of store.state.channels) {
        if (CHANNEL_FEATURES[channel.id]?.claim !== true) continue
        const accountsOf = (store.accountsOf(channel.id) ?? []).filter(a => a.enabled === true)
        if (accountsOf.length === 0) continue

        // 走云端 workflow 的渠道（Qoder 中国版 / TRAE）：一键签到 = 触发云端
        // Actions 跑签到脚本，不在本地领。每个账号一行「已触发」，结果由云端
        // sign_logs.json 反馈，页面顶部「今日已领」随后会自动读到。
        if (CLOUD_CHANNELS[channel.id]) {
          const rows = accountsOf.map(account => ({
            accountId: account.id,
            nickname: account.nickname,
            amount: 0,
            claimed: false,
            message: '已触发云端签到',
          }))
          let dispatched = false
          let dispatchError = ''
          try {
            const d = await cloudDispatchWorkflow(store, ctx, logger, channel.id, { waitCompletion: false })
            dispatched = d?.dispatched === true
            dispatchError =
              d?.ok === false || d?.dispatched !== true
                ? String(d?.error ?? d?.message ?? '未触发')
                : ''
          } catch (e) {
            dispatchError = String(e?.message ?? e)
          }
          // 触发成功就清掉云端「今日」缓存：刚签的那笔要立刻反映到「今日已领」。
          if (dispatchError === '') invalidateCloudTodayCache()
          for (const r of rows) {
            r.message = dispatchError === '' ? '已触发云端签到' : `云端签到失败：${dispatchError}`
          }
          if (dispatchError !== '') {
            failed.push(
              ...rows.map(r => ({ channelId: channel.id, channelName: channel.name, nickname: r.nickname, error: dispatchError })),
            )
          }
          channels.push({
            channelId: channel.id,
            channelName: channel.name,
            total: 0,
            rows,
            dispatched,
            error: dispatchError,
          })
          checkinLog('checkin.dispatched', {
            channelId: channel.id,
            dispatched,
            error: dispatchError,
            accounts: rows.length,
          })
          continue
        }

        const rows = []
        let channelTotal = 0
        for (const account of accountsOf) {
          const row = { accountId: account.id, nickname: account.nickname, amount: 0, claimed: false, message: '' }
          try {
            const secret = await loadCredential(ctx, account.credentialRef)
            if (typeof secret !== 'string' || secret === '') {
              row.message = '凭证读不出来'
              checkinLog('checkin.result', {
                channelId: channel.id,
                channelName: channel.name,
                accountId: account.id,
                nickname: account.nickname,
                result: 'no-credential',
                claimed: false,
                amount: 0,
                message: row.message,
              })
              rows.push(row)
              continue
            }
            const value = await claimCredits(channel, secret)
            // 金额字段各渠道不统一：老渠道给 credit，新渠道（qoder/loomy）给 amount。
            const amount = Number(value?.amount ?? value?.credit ?? 0) || 0
            row.claimed = value?.claimed === true
            row.amount = amount
            row.message =
              typeof value?.message === 'string' && value.message !== ''
                ? value.message
                : typeof value?.note === 'string' && value.note !== ''
                  ? value.note
                  : row.claimed
                    ? amount > 0
                      ? `+${amount}`
                      : '已领取'
                    : '今日已领'
            if (amount > 0) {
              channelTotal += amount
              totalClaimed += amount
            }
            if (row.claimed === true) claimedCount += 1
            checkinLog('checkin.result', {
              channelId: channel.id,
              channelName: channel.name,
              accountId: account.id,
              nickname: account.nickname,
              // 三种结局要能分开看：真领到、上游说今天已领过、上游明确没领。
              result: row.claimed === true ? (amount > 0 ? 'claimed' : 'claimed-zero') : 'already',
              claimed: row.claimed === true,
              amount,
              message: row.message,
            })
          } catch (error) {
            row.message = String(error?.message ?? error)
            failed.push({
              channelId: channel.id,
              channelName: channel.name,
              nickname: account.nickname,
              error: row.message,
            })
            checkinLog('checkin.result', {
              channelId: channel.id,
              channelName: channel.name,
              accountId: account.id,
              nickname: account.nickname,
              result: 'failed',
              claimed: false,
              amount: 0,
              message: row.message,
            })
          }
          rows.push(row)
        }

        if (channelTotal > 0) recordCheckin(store, channel.id, channelTotal)
        channels.push({
          channelId: channel.id,
          channelName: channel.name,
          total: channelTotal,
          rows,
        })
      }

      checkinLog('checkin.end', {
        runId,
        totalClaimed,
        claimedCount,
        failedCount: failed.length,
        failed: failed.map(f => `${f.channelName}/${f.nickname}: ${f.error}`),
      })

      return {
        ok: true,
        value: {
          runId,
          totalClaimed,
          claimedCount,
          failed,
          channels,
          today: checkinLedgerOf(store),
        },
      }
    },

    /**
     * 读出一个账号的凭证原文，给「复制凭证」按钮用。
     *
     * 只返回**这个账号自己**的凭证，不返回同渠道别的账号的 —— 一个渠道
     * 多个账号时，复制错了比复制不到更糟。
     *
     * 凭证是 JSON 字符串（大多数渠道存的是 {access_token,...}）时原样返回，
     * 让用户粘到别处还能用；不在这里做脱敏，脱敏了就粘不出去了。
     */
    async 'account.credential'(payload) {
      const channelId = String(payload?.channelId ?? '')
      const accountId = String(payload?.accountId ?? '')
      const channel = store.channel(channelId)
      if (!channel) {
        return { ok: false, error: { code: 'account-models/bad-request', message: '渠道不存在' } }
      }
      if (accountId === '') {
        return { ok: false, error: { code: 'account-models/bad-request', message: '没指定账号' } }
      }
      const account = store.accountsOf(channelId).find(a => a.id === accountId)
      if (!account) {
        return { ok: false, error: { code: 'account-models/bad-request', message: '账号不存在' } }
      }
      try {
        const secret = await loadCredential(ctx, account.credentialRef)
        if (typeof secret !== 'string' || secret === '') {
          return { ok: false, error: { code: 'account-models/bad-request', message: '凭证读不出来' } }
        }
        return {
          ok: true,
          value: {
            channelId,
            accountId: account.id,
            nickname: account.nickname,
            credential: secret,
          },
        }
      } catch (error) {
        return {
          ok: false,
          error: { code: 'account-models/credential', message: String(error?.message ?? error) },
        }
      }
    },

    /** 签到状态（今天签没签、连签几天）。 */
    async 'account.checkinStatus'(payload) {
      const channelId = String(payload?.channelId ?? '')
      const channel = store.channel(channelId)
      if (!channel) {
        return { ok: false, error: { code: 'account-models/bad-request', message: '渠道不存在' } }
      }
      if (CHANNEL_FEATURES[channelId]?.status !== true) {
        return {
          ok: false,
          error: { code: 'account-models/unsupported', message: `${channel.name} 没有独立的签到状态接口` },
        }
      }
      const accountsOf = store.accountsOf(channelId) ?? []
      const account =
        payload?.accountId === undefined
          ? store.enabledAccount(channelId) ?? accountsOf[0] ?? null
          : accountsOf.find(a => a.id === payload.accountId) ?? null
      if (!account) {
        return { ok: false, error: { code: 'account-models/bad-request', message: '请先添加账号' } }
      }
      try {
        const secret = await loadCredential(ctx, account.credentialRef)
        if (typeof secret !== 'string' || secret === '') {
          return {
            ok: false,
            error: { code: 'account-models/bad-request', message: '凭证读不出来' },
          }
        }
        const value = await checkinStatus(channel, secret)
        return {
          ok: true,
          value: {
            ...value,
            channelId,
            accountId: account.id,
            nickname: account.nickname,
          },
        }
      } catch (error) {
        return {
          ok: false,
          error: { code: 'account-models/checkin-status', message: String(error?.message ?? error) },
        }
      }
    },
  }

  connection.fetch.register({
    path: API,
    methods: ['POST'],
    requestBody: 'buffered',
    async fetch(request) {
      if (request.method !== 'POST') return new Response('method not allowed', { status: 405 })
      const type = request.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase()
      if (type !== 'application/json') return new Response('content type must be application/json', { status: 415 })
      let message
      try {
        message = await request.json()
      } catch {
        return new Response('body is not JSON', { status: 400 })
      }
      const rpcId = typeof message?.rpcId === 'string' ? message.rpcId : 'invalid'
      const call = message?.payload
      if (
        message?.type !== 'client-request' ||
        typeof message.rpcId !== 'string' ||
        message.method !== ENDPOINT ||
        typeof call?.method !== 'string' ||
        !Object.prototype.hasOwnProperty.call(call, 'payload')
      ) {
        return reply(rpcId, { ok: false, error: { code: 'account-models/bad-request', message: 'Invalid account-models request.' } })
      }
      const handler = methods[call.method]
      if (typeof handler !== 'function') {
        return reply(rpcId, { ok: false, error: { code: 'account-models/bad-request', message: `未知方法 ${call.method}` } })
      }
      try {
        return reply(rpcId, await handler(call.payload))
      } catch (error) {
        logger.warn(`[account-models] ${call.method} 失败：${String(error?.message ?? error)}`)
        return reply(rpcId, {
          ok: false,
          error: { code: 'account-models/handler-failed', message: String(error?.message ?? error) },
        })
      }
    },
  })

  logger.info(`[account-models] RPC 已挂载：POST ${API}`)
}

/* ── 入口 ────────────────────────────────────────────────────────────── */

export function apply(ctx) {
  const logger = ctx.logger ?? console
  const store = new Store()
  const adapter = new AccountAdapter({ store, ctx, logger })

  const registration = { current: undefined }
  /**
   * 渠道增减后重新注册路由。注册前先释放上一次的 —— 内核把同一批路由的
   * 第二次 registerAdapter 视为重复注册并抛错；只 catch 不释放的话，
   * 加第二个渠道时新路由就永远上不去，模型选择器里看不到它。
   */
  /**
   * 每个渠道**单独**注册一次，而不是把 13 个路由塞进一次调用。
   *
   * 两个原因：
   *   1. 隔离失败 —— 一个路由注册不上不该拖垮其余 12 个；
   *   2. 与 Our Free Model 共存 —— 它的 channel-pack 用裸名（trae/qoder/cline…）
   *      注册 provider，所以本插件一律用 `am-` 前缀，撞不上。
   *
   * 已注册的就跳过，路由消失才释放，避免无谓的重注册把已有模型推倒。
   */
  const registered = new Map()
  // 每个路由**上一次注册时**用的分组标题。和 displayNameOf 的当前值比对，
  // 就知道要不要 handle.replace() —— 内核只在注册那一刻记 name。
  const headingOf = new Map()
  // 注册失败的原因要能被探针看到 —— 只写 logger 的话，排查时等于没有。
  const registerState = { attempts: 0, failures: [] }
  const routesOf = () => [...registered.keys()]

  const reRegister = () => {
    /**
     * 只给**启用中**的渠道注册路由。
     *
     * 内核的模型选择器是从已注册的 provider 里列模型的，所以没注册就等于
     * 「选择器里看不到这个渠道」—— 这正是渠道级开关要的效果。
     * 关闭的渠道会被下面的 dispose 循环释放掉，不需要额外处理。
     */
    const wanted = new Set(
      store.state.channels
        .filter(channel => channel.enabled !== false)
        .map(channel => `${ROUTE_PREFIX}${channel.id}`),
    )

    for (const [route, handle] of [...registered]) {
      if (wanted.has(route)) continue
      try {
        handle?.dispose?.()
      } catch {
        /* 已释放 */
      }
      registered.delete(route)
      headingOf.delete(route)
    }

    for (const route of wanted) {
      if (registered.has(route)) continue
      registerState.attempts += 1
      try {
        registered.set(route, ctx.llm.registerAdapter([route], adapter))
        // 记下注册时用的标题，这样下面的比对循环不会把它当成「变了」
        // 再 replace 一次 —— 刚注册完又换一遍纯属白闪。
        headingOf.set(route, adapter.displayNameOf(route, adapter.channelOf(route)))
      } catch (error) {
        const reason = `${String(error?.code ?? '')} ${String(error?.message ?? error)}`.trim()
        registerState.failures.push({ route, reason })
        if (registerState.failures.length > 40) registerState.failures.shift()
        logger.warn(`[account-models] 注册路由 ${route} 失败：${reason}`)
      }
    }

    /**
     * 标题（provider.name）变了就原地换一次。
     *
     * 内核把 provider.name 在注册那一刻冻进 adapters 表，改 store 里的渠道名
     * 或积分合计都不会自动生效。`handle.replace()` 会原子地重跑一遍校验并
     * 替换，成功后触发 adapters-updated，模型选择器随即重新拉分组。
     *
     * 只在标题真的变了时才动 —— 无谓的 replace 会让选择器白闪一下。
     * 失败也不能影响已有注册：replace 是全有全无的，抛错时旧注册还在。
     */
    for (const [route, handle] of registered) {
      const channel = adapter.channelOf(route)
      const want = adapter.displayNameOf(route, channel)
      if (want === headingOf.get(route)) continue
      try {
        handle.replace([route])
        headingOf.set(route, want)
      } catch (error) {
        const reason = `${String(error?.code ?? '')} ${String(error?.message ?? error)}`.trim()
        logger.warn(`[account-models] 更新分组标题 ${route} 失败：${reason}`)
      }
    }

    if (registered.size > 0) {
      logger.info(`[account-models] 已注册 ${registered.size} 个路由：${routesOf().join(', ')}`)
    }
  }
  reRegister()

  /**
   * 额度标记一变就重算标题。
   *
   * 账号被标记 → usableCreditsOf 立刻把它排除 → 标题变了 → 下面的比对循环
   * 调 handle.replace()，选择器随之刷新。全程不联网，成本就是几次 Map 查找。
   * reRegister 内部只在标题真的变了时才 replace，所以这里可以放心直接调。
   */
  store.onQuotaChanged = () => {
    try {
      reRegister()
    } catch (error) {
      logger.warn(`[account-models] 额度标记后更新标题失败: ${String(error?.message ?? error)}`)
    }
  }
  ctx.effect(() => () => {
    store.onQuotaChanged = null
  }, 'account-models: quota-heading')

  ctx.effect(() => () => {
    for (const handle of registered.values()) {
      try {
        handle?.dispose?.()
      } catch {
        /* 已释放 */
      }
    }
    registered.clear()
  }, 'account-models: adapters')


  ctx.inject(['connection'], scope => {
    registerRpc(scope, store, ctx, logger, reRegister, adapter, routesOf, registerState)

    // 每天第一次启动自动刷新一次模型清单（以本地 0 点为界）。
    //
    // 必须放在这个回调里，不能放在 apply 顶部：credentials 是**可选**服务
    // （故意没写进 inject，见文件头注释），apply 刚跑时它还没挂上，
    // 直接调会读到 undefined → 每个渠道都报「凭证读不出来」。
    //
    // 刻意不 await：拉取要走网络，不该拖住插件启动 —— 注册、UI、其它技能
    // 都得先能用。刷完之后如果清单真变了才重注册。
    void autoRefreshModels({ store, ctx, logger, reRegister }).catch(error => {
      logger.warn(`[account-models] 自动刷新模型失败: ${String(error?.message ?? error)}`)
    })

    /**
     * 把可用积分刷进分组标题（`模型中转·TRAE·100积分`）。
     *
     * 同样必须等 credentials 挂上才跑，否则每条都读不到凭证。先拉一次让
     * 标题尽快有数字，之后每 30 分钟一次 —— 余额变化本来就慢，查太勤只会
     * 平白吃上游限流。用 unref，别拖住进程退出。
     */
    const runHeadingCredits = () => {
      void refreshHeadingCredits({ store, ctx, adapter, logger })
        .then(result => {
          if (result.channels > 0) reRegister()
        })
        .catch(error => {
          logger.warn(`[account-models] 刷新可用积分失败: ${String(error?.message ?? error)}`)
        })
    }
    runHeadingCredits()
    const headingTimer = setInterval(runHeadingCredits, HEADING_CREDITS_INTERVAL_MS)
    headingTimer.unref?.()
    ctx.effect(() => () => clearInterval(headingTimer), 'account-models: heading-credits')
  })

  installProbeHooks()
  startHeartbeat()
  probe('plugin.apply', {
    channels: store.state.channels.length,
    accounts: store.state.accounts.length,
  })
  logger.info(`[account-models] ${store.state.channels.length} 个渠道，${store.state.accounts.length} 个账号`)


  // 加载即落一份快照：重启后不需要用户点任何按钮就有东西可查。
  // 放在最后，此时 reRegister 已经跑完，registerState 是最新的。
  void collectProbe({ store, ctx, adapter, routesOf, registerState })
    .then(writeProbe)
    .then(files => {
      if (files.length > 0) logger.info(`[account-models] 诊断快照已写入：${files.join(', ')}`)
    })
    .catch(() => {})
}
