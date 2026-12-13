/**
 * dsh-account-models — 浏览器半身。
 *
 * 手写 ModuleLoader bundle：无构建步骤，除 shell 已提供的 react 外零依赖。
 * 只贡献一个 settings.section：渠道列表 + 粘贴凭证 + 拉取模型 + 测试。
 */
window.__ModuleLoader__.load({
  id: 'dsh-account-models',
  factory: require => {
    const module = { exports: {} }
    const exports = module.exports
    const React = require('react')
    const { createElement: h, useState, useEffect, useCallback, useRef } = React

    const NS = 'settings.accountModels'
    const ENDPOINT = 'account-models'
    const inject = ['slots', 'locale']

    const DICT = {
      zh: {
        nav: '模型中转',
        title: '模型中转',
        count: '{n} 个渠道',
        empty: '还没有渠道。点「添加渠道」开始。',
        addChannel: '添加渠道',
        fromTemplate: '从模板…',
        idField: '渠道 id（小写字母/数字/连字符）',
        nameField: '显示名',
        baseUrlField: 'baseUrl，例如 https://api.example.com/v1',
        baseUrlHint: 'baseUrl 从浏览器 DevTools → Network 里复制一条真实请求的 URL，去掉路径末段即可。',
        save: '保存',
        cancel: '取消',
        remove: '删除渠道',
        paste: '粘贴凭证',
        discover: '拉取模型',
        test: '测试',
        enable: '启用',
        disable: '停用',
        drop: '移除',
        copyCred: '复制凭证',
        copyCredOk: '凭证已复制',
        pasteAdded: '已添加账号 {name}',
        pasteUpdated: '已更新账号 {name}',
        copyCredFail: '复制失败，请手动查看',
        noAccount: '还没有账号。粘贴凭证即可接入。',
        pastePrompt: '粘贴 {name} 的凭证（access_token / API Key）',
        pasteTitle: '粘贴凭证',
        pasteHint: '把 {name} 的凭证整段粘进来。JSON 或纯 token 都认，折行、空格会自动清掉。',
        pastePh: '在这里粘贴 access_token 或整段 JSON…',
        pasteSubmit: '添加账号',
        pasteCancel: '取消',
        pastePasting: '正在添加…',
        pasteEmpty: '还没粘贴内容',
        pasteDetectJson: '识别为 JSON · {n} 个字段',
        pasteDetectToken: '识别为纯 token · {n} 字符',
        pasteDetectJwt: '识别为 JWT',
        pasteDetectUnknown: '内容不完整',
        pasteFieldToken: '令牌',
        pasteFieldRefresh: '刷新令牌',
        pasteFieldUid: '用户 ID',
        pasteFieldExpiry: '有效期至',
        pasteFieldNickname: '昵称',
        pasteNoExpiry: '凭证里没写有效期',
        pastePasted: '已粘贴',
        pastePasteBtn: '从剪贴板粘贴',
        pasteClear: '清空',
        saved: '渠道已保存',
        discovered: '拉到 {n} 个模型',
        discoveredChanged: '模型清单已更新，现有 {n} 个',
        testOk: '连接正常（{ms} ms，{n} 个模型）',
        testFail: '失败：{reason}',
        noTransport: '宿主未提供 connection 服务，渠道操作暂不可用。',
        wireOpenai: 'OpenAI 兼容（/chat/completions）',
        wireAnthropic: 'Anthropic 兼容（/v1/messages）',
        modelCount: '{n} 模型',
        models: '模型',
        modelsToggle: '模型清单',
        modelsShow: '展开模型',
        modelsHide: '收起模型',
        modelVision: '视觉',
        modelEnabled: '启用',
        modelDisabledOff: '已关闭',
        modelsSummary: '{on}/{all} 启用 · {vision} 个视觉',
        refreshAllBtn: '刷新全部渠道',
        refreshDone: '已刷新 {n} 个渠道，{c} 个有变化',
        refreshNone: '今天已经刷新过了',
        refreshFailed: '{n} 个渠道刷新失败（沿用旧清单）',
        refreshLast: '上次自动刷新：{d}',
        refreshNever: '还没自动刷新过',
        refreshErrTag: '刷新失败',
        // 用不了的账号：**先说是哪一种问题，再报恢复时间**。
        // 只报时间不说原因，用户不知道该等到点还是该去处理账号。
        quotaHours: '约 {h} 小时后恢复',
        quotaAt: '{t} 恢复',
        quotaDone: '额度已恢复',
        quotaDaily: '今日限额已用完',
        quotaDailyAt: '今日限额 · {t} 恢复',
        quotaDailyHours: '今日限额 · 约 {h} 小时后恢复',
        quotaRestricted: '账号受限',
        quotaRestrictedAt: '账号受限 · {t} 恢复',
        quotaRestrictedHours: '账号受限 · 约 {h} 小时后恢复',
        quotaDailyHint: '该账号今天的额度用完了，到点自动恢复，不用手动处理',
        quotaRestrictedHint: '该账号被上游限制或封禁，额度本身可能还在，通常需要重新登录或换号',
        ovTitle: '全部渠道总览',
        ovToday: '今日已领',
        ovTodayHint: '今天各渠道签到累计领取的积分',
        ovTodayEmpty: '今天还没有领取记录',
        ovBalance: '剩余合计',
        ovBalanceHint: '所有渠道当前剩余积分之和',
        ovBalanceNone: '暂无数据',
        ovBalanceEmpty: '还没有查到余额',
        ovUsable: '可用积分',
        ovUsableHint: '所有能用账号（启用且未被限制/未过期）的积分之和',
        ovUsableEmpty: '暂无可用的可算积分账号',
        ovDetail: '详情',
        ovHide: '收起',
        ovRefresh: '刷新总览',
        ovLoading: '查询中…',
        ovCheckinAll: '一键签到',
        ovCheckinDoing: '签到中…',
        ovCheckinHint: '把所有渠道的每日额度领一遍',
        ovCheckinResult: '领取 {n} 积分（{c} 个账号成功，{f} 个失败）',
        ovCheckinResultOk: '领取 {n} 积分（{c} 个账号）',
        chanOnHint: '开：这个渠道的模型出现在模型选择器里',
        chanOffHint: '关：模型选择器里不出现这个渠道（账号和凭证都保留）',
        chanOffTag: '不进选择器',
        smsLogin: '手机号登录',
        smsLoginBtn: '手机号登录',
        smsHint: '输入手机号获取验证码，登录后自动关闭',
        smsClose: '关闭',
        smsSubmitting: '登录中…',
        smsPhone: '手机号',
        smsPhonePh: '11 位手机号',
        smsCode: '验证码',
        smsCodePh: '6 位验证码',
        smsSendBtn: '获取验证码',
        smsResend: '{s} 秒后重发',
        smsSubmit: '登录',
        smsSent: '验证码已发送，请查收短信',
        smsDone: '登录成功',
        smsCancel: '取消',
        dismiss: '知道了',
        qrScanTitle: '用微信扫一扫登录',
        qrScanHint: '扫码后在手机上确认即可，不用输密码',
        notRegistered: '未注册路由',
        noAccountHint: '无启用账号',
        accountCount: '{n} 个账号',
        accountCountTitle: '启用 {on} 个 / 共 {all} 个',
        accountCountMixed: '{on}/{all} 个账号',
        badgeNative: '可直接用',
        badgeProtocol: '需专用协议',
        loginBrowser: '浏览器登录',
        loginWaiting: '已在浏览器打开，等待授权…',
        loginDone: '授权成功，账号已接入',
        loginFailed: '登录未完成：{reason}',
        loginNoOauth: '该渠道未配置 OAuth，请用「粘贴凭证」',
        deviceCode: '在浏览器输入这个码：',
        openLoginPage: '打开登录页',
        balanceBtn: '账户余额',
        queryBalance: '查询余额',
        groupWelfare: '福利渠道 · 每日签到领福利',
        groupTopup: '充值渠道',
        staleHost:
          '宿主好像还是旧版本：分组和余额功能没生效。刷新页面不够，请完全重启一次 DSH。',
        claimBtn: '领积分',
        balanceLoading: '查询中…',
        balanceUnsupported: '无余额接口',
        balanceFailed: '余额查询失败：{reason}',
        expiredBadge: '凭证过期',
        expiredAt: '到期时间：{time}',
        expiresAtLabel: '到期 {time}',
        expiresSoon: '即将到期 {time}',
        pkgExpiryHint: '积分包到期：{time}',
        pkgExpiresLabel: '积分包 {time}',
        bothExpiryHint: '积分包 {pkg} · 凭证到期 {cred}',
        subtotal: '合计 {sum}',
        subtotalEmpty: '合计 —',
        claimOk: '领取成功 +{n}',
        claimDone: '领取成功',
        claimAlready: '今日已签到',
        claimFailed: '领取失败：{reason}',
        checkinDone: '今日已签',
        checkinWait: '未到刷新时间',
        claimInHours: '{n} 小时后可领取积分',
        claimInMinutes: '{n} 分钟后可领取积分',
        nextClaimAt: '下一轮 {time} 开始',
        checkinTodo: '今日可签',
        streak: '连签 {n} 天',
        reorderHint: '拖动调整账号使用顺序，问题账号自动切换下一个',
        reorderOk: '重试顺序已保存',
        reorderFailed: '排序失败：{reason}',
        reorderOrder: '第 {n} 位',
        /* ── 云端账号（可选功能）── */
        cloudTitle: '云端账号（可选）',
        cloudOff: '还没登录云端账号。插件照常能用；登录后 TRAE / Qoder 中国版的账号会和「定时云签」互通。',
        cloudOnHint: '新登录的账号会自动上传；每次启动后首次打开这一页会自动拉取一次。',
        cloudOffTag: '未连接',
        cloudLogin: '登录云端账号',
        cloudLoginBtn: '登录',
        cloudLoginHint: '填一个有 repo 权限的 GitHub 令牌。仓库归属人自动用令牌本人的账号。',
        cloudLoggingIn: '正在登录…',
        cloudLogout: '退出云端',
        cloudRefresh: '刷新云端账号',
        cloudPush: '上传本地账号',
        cloudPulling: '正在拉取…',
        cloudPushing: '正在上传…',
        cloudTokenField: 'GitHub 令牌（classic 需勾 repo，铺工作流还要 workflow）',
        cloudTokenPh: 'ghp_… 或 github_pat_…',
        cloudRepoField: '仓库名（留空就用 ai-sign）',
        cloudRepoHint: '留空时按软件那套规则自动处理：没有就新建一个私有仓库，并把签到脚本铺进去；已有的文件绝不覆盖。',
        cloudNeedToken: '请填写令牌',
        cloudLoginOk: '已登录 {login}，仓库 {repo}',
        cloudLoginCreated: '已登录 {login}，新建了仓库 {repo}（签到脚本已铺好）',
        cloudNoWorkflow: '令牌没有 workflow 权限，签到工作流没铺进仓库（账号同步不受影响）',
        cloudPullOk: '云端拉取完成：新增 {added}、更新 {updated}、跳过 {skipped}',
        cloudPullDone: '云端已是最新',
        cloudPushOk: '已上传到云端',
        cloudNever: '还没同步过',
        cloudLastSync: '上次拉取 {t}',
        cloudLastPush: '上次上传 {t}',
        cloudCheckin: '立即签到',
        cloudCheckinHint: '让云端 Actions 立刻跑一遍这个渠道的签到脚本',
        cloudCheckinSent: '已触发云端签到（{status}）',
        cloudCheckinRun: '看运行记录',
        cloudError: '云端出错：{reason}',
      },
      en: {
        nav: 'Model relay',
        title: 'Model relay',
        count: '{n} channels',
        empty: 'No channels yet. Press “Add channel”.',
        addChannel: 'Add channel',
        fromTemplate: 'From template…',
        idField: 'Channel id (lowercase letters/digits/hyphen)',
        nameField: 'Display name',
        baseUrlField: 'baseUrl, e.g. https://api.example.com/v1',
        baseUrlHint: 'Copy a real request URL from DevTools → Network and drop the last path segment.',
        save: 'Save',
        cancel: 'Cancel',
        remove: 'Delete channel',
        paste: 'Paste credential',
        discover: 'Fetch models',
        test: 'Test',
        enable: 'Enable',
        disable: 'Disable',
        drop: 'Remove',
        copyCred: 'Copy credential',
        copyCredOk: 'Credential copied',
        pasteAdded: 'Account added: {name}',
        pasteUpdated: 'Account updated: {name}',
        copyCredFail: 'Copy failed — please copy manually',
        noAccount: 'No account yet. Paste a credential to connect.',
        pastePrompt: 'Paste the {name} credential (access_token / API key)',
        pasteTitle: 'Paste credential',
        pasteHint: 'Paste the whole {name} credential. JSON or a bare token both work; line breaks and spaces are cleaned up.',
        pastePh: 'Paste an access_token or a full JSON blob here…',
        pasteSubmit: 'Add account',
        pasteCancel: 'Cancel',
        pastePasting: 'Adding…',
        pasteEmpty: 'Nothing pasted yet',
        pasteDetectJson: 'JSON detected · {n} fields',
        pasteDetectToken: 'Bare token detected · {n} chars',
        pasteDetectJwt: 'JWT detected',
        pasteDetectUnknown: 'Incomplete content',
        pasteFieldToken: 'Token',
        pasteFieldRefresh: 'Refresh token',
        pasteFieldUid: 'User ID',
        pasteFieldExpiry: 'Valid until',
        pasteFieldNickname: 'Nickname',
        pasteNoExpiry: 'No expiry in this credential',
        pastePasted: 'Pasted',
        pastePasteBtn: 'Paste from clipboard',
        pasteClear: 'Clear',
        saved: 'Channel saved',
        discovered: 'Fetched {n} models',
        discoveredChanged: 'Model list updated — {n} now',
        testOk: 'Connected ({ms} ms, {n} models)',
        testFail: 'Failed: {reason}',
        noTransport: 'This host exposes no connection service, so channel actions are unavailable.',
        wireOpenai: 'OpenAI compatible (/chat/completions)',
        wireAnthropic: 'Anthropic compatible (/v1/messages)',
        modelCount: '{n} models',
        notRegistered: 'route not registered',
        noAccountHint: 'no enabled account',
        accountCount: '{n} accounts',
        accountCountTitle: '{on} enabled of {all}',
        accountCountMixed: '{on}/{all} accounts',
        badgeNative: 'Ready',
        badgeProtocol: 'Needs adapter',
        loginBrowser: 'Sign in with browser',
        loginWaiting: 'Opened in your browser — waiting for authorization…',
        loginDone: 'Authorized — the account is connected',
        loginFailed: 'Sign-in did not finish: {reason}',
        loginNoOauth: 'This channel has no OAuth configured; use “Paste credential”',
        deviceCode: 'Enter this code in the browser:',
        openLoginPage: 'Open sign-in page',
        balanceBtn: 'Balance',
        queryBalance: 'Check balance',
        groupWelfare: 'Free tiers · daily check-in',
        groupTopup: 'Pay-as-you-go',
        staleHost:
          'The host looks out of date, so grouping and balance are inactive. A page refresh is not enough — restart DSH.',
        claimBtn: 'Claim',
        balanceLoading: 'Checking…',
        balanceUnsupported: 'No balance API',
        balanceFailed: 'Balance failed: {reason}',
        expiredBadge: 'credential expired',
        expiredAt: 'expires at {time}',
        expiresAtLabel: 'expires {time}',
        expiresSoon: 'expiring {time}',
        pkgExpiryHint: 'package expiry {time}',
        pkgExpiresLabel: 'pkg {time}',
        bothExpiryHint: 'package {pkg} · credential expires {cred}',
        subtotal: 'Total {sum}',
        subtotalEmpty: 'Total —',
        claimOk: 'Claimed +{n}',
        claimDone: 'Claimed',
        claimAlready: 'Already checked in today',
        claimFailed: 'Claim failed: {reason}',
        checkinDone: 'Checked in',
        checkinWait: 'Not yet refreshed',
        claimInHours: 'claim credits in {n}h',
        claimInMinutes: 'claim credits in {n}m',
        nextClaimAt: 'next round at {time}',
        checkinTodo: 'Ready to claim',
        streak: '{n}-day streak',
        quotaDaily: 'Daily limit used up',
        quotaDailyAt: 'Daily limit used up · back {t}',
        quotaDailyHours: 'Daily limit used up · back in ~{h}h',
        quotaRestricted: 'Account restricted',
        quotaRestrictedAt: 'Account restricted · back {t}',
        quotaRestrictedHours: 'Account restricted · back in ~{h}h',
        quotaDailyHint: 'This account used up today\'s quota. It recovers automatically at the reset time.',
        quotaRestrictedHint: 'This account is restricted or blocked upstream. Credits may still remain; re-login or use another account.',
        reorderHint: 'Drag to set retry order (1st is used first)',
        reorderOk: 'Retry order saved',
        reorderFailed: 'Reorder failed: {reason}',
        reorderOrder: '#{n}',
        ovTitle: 'All channels overview',
        ovToday: 'Claimed today',
        ovTodayHint: 'Credits claimed across all channels today',
        ovTodayEmpty: 'Nothing claimed yet today',
        ovBalance: 'Total left',
        ovBalanceHint: 'Sum of remaining credits across all channels',
        ovBalanceNone: 'no data',
        ovBalanceEmpty: 'No balance fetched yet',
        ovUsable: 'Usable credits',
        ovUsableHint: 'Sum across usable accounts (enabled, not limited, not expired)',
        ovUsableEmpty: 'No usable credits yet',
        ovDetail: 'Details',
        ovHide: 'Hide',
        ovRefresh: 'Refresh',
        ovLoading: 'Loading…',
        ovCheckinAll: 'Check in all',
        ovCheckinDoing: 'Checking in…',
        ovCheckinHint: 'Claim daily credits on every channel',
        ovCheckinResult: 'Claimed {n} credits ({c} accounts ok, {f} failed)',
        ovCheckinResultOk: 'Claimed {n} credits ({c} accounts)',
        chanOnHint: 'On: this channel shows up in the model picker',
        chanOffHint: 'Off: hidden from the model picker (accounts and credentials are kept)',
        chanOffTag: 'hidden',
        /* 手机号登录（英文表里原先一条都没有，只靠中文兜底会露出 key）。 */
        smsLogin: 'Sign in with phone',
        smsLoginBtn: 'Sign in with phone',
        smsHint: 'Enter your phone to get a code; closes when signed in',
        smsPhone: 'Phone',
        smsPhonePh: '11-digit phone number',
        smsCode: 'Code',
        smsCodePh: '6-digit code',
        smsSendBtn: 'Send code',
        smsResend: 'Resend in {s}s',
        smsSubmit: 'Sign in',
        smsSubmitting: 'Signing in…',
        smsSent: 'Code sent, check your SMS',
        smsDone: 'Signed in',
        smsClose: 'Close',
        smsCancel: 'Cancel',
        /* ── cloud account (optional) ── */
        cloudTitle: 'Cloud account (optional)',
        cloudOff: 'No cloud account yet. The plugin works fine; sign in to share TRAE / Qoder CN accounts with the 定时云签 app.',
        cloudOnHint: 'Newly signed-in accounts upload automatically; accounts are pulled once the first time you open this page after a restart.',
        cloudOffTag: 'off',
        cloudLogin: 'Sign in to cloud',
        cloudLoginBtn: 'Sign in',
        cloudLoginHint: 'Paste a GitHub token with repo access. The repo owner is always the token owner.',
        cloudLoggingIn: 'Signing in…',
        cloudLogout: 'Sign out',
        cloudRefresh: 'Refresh cloud accounts',
        cloudPush: 'Upload local accounts',
        cloudPulling: 'Pulling…',
        cloudPushing: 'Uploading…',
        cloudTokenField: 'GitHub token (classic needs repo; workflow to seed the workflow)',
        cloudTokenPh: 'ghp_… or github_pat_…',
        cloudRepoField: 'Repository name (blank = ai-sign)',
        cloudRepoHint: 'Left blank, it follows the app rule: a private repo is created if missing and seeded with the check-in scripts. Existing files are never overwritten.',
        cloudNeedToken: 'Token is required',
        cloudLoginOk: 'Signed in as {login}, repo {repo}',
        cloudLoginCreated: 'Signed in as {login}, created repo {repo} (scripts seeded)',
        cloudNoWorkflow: 'Token lacks the workflow scope; the check-in workflow was not added (account sync still works)',
        cloudPullOk: 'Pulled: {added} added, {updated} updated, {skipped} skipped',
        cloudPullDone: 'Cloud is up to date',
        cloudPushOk: 'Uploaded to cloud',
        cloudNever: 'never synced',
        cloudLastSync: 'last pull {t}',
        cloudLastPush: 'last upload {t}',
        cloudCheckin: 'Check in now',
        cloudCheckinHint: 'Run this channel\u2019s check-in workflow on GitHub Actions right now',
        cloudCheckinSent: 'Cloud check-in triggered ({status})',
        cloudCheckinRun: 'View run',
        cloudError: 'Cloud error: {reason}',
      },
    }

    const CSS = `
      .am_wrap{display:flex;flex-direction:column;gap:14px;padding:4px 2px;
        overflow-x:hidden;max-width:100%}
      .am_head{display:flex;align-items:baseline;gap:10px;flex-wrap:wrap}
      .am_head h3{margin:0;font-size:15px;font-weight:600}
      .am_note{margin:0;font-size:12px;opacity:.72;line-height:1.6}
      /* 拖动排序的常驻提醒行：要让用户一眼看见「这一串能拖」，
         但不能抢主内容的戏。用主题色 + 稍大字号强调，不加边框、
         不放背景块，收敛在一行里。 */
      .am_dragnote{margin:0 0 4px;font-size:12px;line-height:1.6;
        padding-left:2px;color:var(--dsw-alias-state-business-primary,inherit);
        opacity:.9;font-weight:500}
      .am_card{min-width:0;max-width:100%;border:1px solid var(--dsw-alias-border-l2);border-radius:8px;
        background:var(--dsw-alias-bg-layer-1);padding:12px 14px;display:flex;
        flex-direction:column;gap:10px}
      .am_row{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
      .am_grow{flex:1;min-width:120px}
      .am_id{font-family:ui-monospace,monospace;font-size:12px;opacity:.7}
      .am_btn{border:1px solid var(--dsw-alias-border-l2);background:transparent;
        border-radius:6px;padding:5px 11px;font-size:13px;cursor:pointer;color:inherit}
      .am_btn:hover{border-color:var(--dsw-alias-state-business-primary)}
      .am_btn.primary{background:var(--dsw-alias-state-business-primary);
        color:var(--dsw-alias-label-primary-inverted,#fff);border-color:transparent}
      .am_btn:disabled{opacity:.5;cursor:default}
      .am_input{width:100%;box-sizing:border-box;padding:6px 9px;font-size:13px;
        border:1px solid var(--dsw-alias-border-l2);border-radius:6px;background:transparent;color:inherit}
      .am_err{font-size:12px;color:var(--dsw-alias-state-error-primary);margin:0}
      /* 错误红在深色主题下（#f25a5a on #353638）只有 3.68:1，混白提到 AA。 */
      body[data-ds-dark-theme] .am_err,
      body[data-ds-dark-theme] .am_money.err,
      body[data-ds-dark-theme] .am_chanerr_text,
      body[data-ds-dark-theme] .am_modal .am_err{
        color:color-mix(in srgb,var(--dsw-alias-state-error-primary,#e06262) 78%,#fff)}
      /* 成功色当文字用：宿主给的 #22c55e 在白底上只有 2.28:1，读不清。
         浅色主题下混一点黑压暗，深色主题下混白提亮，两边都过 AA。 */
      .am_ok{font-size:12px;margin:0;
        color:color-mix(in srgb,var(--dsw-alias-state-success-primary) 62%,#000)}
      body[data-ds-dark-theme] .am_ok{
        color:color-mix(in srgb,var(--dsw-alias-state-success-primary) 88%,#fff)}
      .am_dot{width:8px;height:8px;border-radius:50%;flex:none;display:inline-block}
      .am_badge{font-size:11px;line-height:1;padding:3px 7px;border-radius:99px;
        border:1px solid var(--dsw-alias-border-l2);opacity:.75;white-space:nowrap}
      .am_badge.ok{border-color:var(--dsw-alias-state-success-primary);
        color:var(--dsw-alias-state-success-primary);opacity:1}
      .am_badges{display:inline-flex;align-items:center;gap:4px}
      .am_grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(320px,1fr));gap:12px}
      .am_login{display:flex;flex-direction:column;gap:6px;padding:10px 12px;border-radius:7px;
        border:1px dashed var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-2)}
      .am_code{font-family:ui-monospace,monospace;font-size:17px;letter-spacing:.16em;
        font-weight:600;padding:2px 9px;border-radius:5px;
        background:var(--dsw-alias-bg-layer-1)}
      .am_link{font-size:12px;color:var(--dsw-alias-state-business-primary);text-decoration:underline}

      /* ── 账号行：一行放下昵称 + 按钮 + 余额，密但不挤 ── */
      .am_acct{display:flex;flex-direction:column;gap:3px;padding:5px 0;
        border-top:1px dashed var(--dsw-alias-border-l2)}
      .am_acct:first-child{border-top:none}
      .am_acctline{display:flex;align-items:center;gap:6px;flex-wrap:wrap;min-width:0}
      .am_acctname{flex:1 1 90px;min-width:60px;overflow:hidden;text-overflow:ellipsis;
        white-space:nowrap;font-size:13px}
      .am_acctname.off{opacity:.55}
      /* 拖动手柄：只在账号列表里出现，颜色压得比正文淡，
         让人注意到「能拖」，但不抢「这是什么账号」的注意力。 */
      .am_drag{flex:none;width:16px;height:22px;margin-left:-4px;margin-right:2px;
        display:flex;align-items:center;justify-content:center;cursor:grab;
        border-radius:4px;color:var(--dsw-alias-label-tertiary,rgba(127,127,127,.6));
        -webkit-user-select:none;user-select:none;touch-action:none}
      .am_drag:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.12));
        color:var(--dsw-alias-label-secondary,rgba(127,127,127,.85))}
      .am_drag:active{cursor:grabbing;background:var(--dsw-alias-interactive-bg-active,rgba(127,127,127,.2))}
      /* 手柄是 12×12 的 viewBox（三条横杠）。这里必须同为 12×12 ——
         之前写成 10×16 会把三个 rect 纵向拉长、横向压扁，看着像变形了。 */
      .am_drag svg{width:12px;height:12px;display:block}
      .am_acct{position:relative;transition:opacity .15s ease,box-shadow .15s ease}
      .am_acct.dragging{opacity:.45;
        box-shadow:0 0 0 2px var(--dsw-alias-state-business-primary);border-radius:6px}
      .am_acct.dragover{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.06))}
      /* 插入线：贯穿整行的一条横线，明确松手后会插到目标的上还是下。
         纯图形、无文字，落点一目了然。 */
      .am_acct.insert-above::before{content:"";position:absolute;left:0;right:0;top:-1px;
        height:2px;border-radius:2px;background:var(--dsw-alias-state-business-primary)}
      .am_acct.insert-below::after{content:"";position:absolute;left:0;right:0;bottom:-1px;
        height:2px;border-radius:2px;background:var(--dsw-alias-state-business-primary)}
      /* 优先级徽标：跟「到期 / 恢复」那一组同规格（am_badge），
         位置紧贴昵称，表示这是账号自身的排序属性，不是状态。 */
      .am_prio{flex:none;font-size:11px;line-height:1;padding:3px 7px;border-radius:99px;
        border:1px solid var(--dsw-alias-border-l2);opacity:.6;white-space:nowrap;
        font-variant-numeric:tabular-nums}
      /* 首位账号高亮：这是「优先用」的那一个，拖动时一眼能确认。 */
      .am_acct.first .am_prio{opacity:1;border-color:var(--dsw-alias-state-business-primary);
        color:var(--dsw-alias-state-business-primary);font-weight:600}
      .am_btn.xs{padding:3px 8px;font-size:12px;border-radius:5px;white-space:nowrap}
      /* 余额：跟账号同一行，等宽数字，不换行 */
      .am_money{font-family:ui-monospace,monospace;font-size:12px;white-space:nowrap;
        padding:2px 7px;border-radius:5px;background:var(--dsw-alias-bg-layer-2);opacity:.9}
      .am_money.none{opacity:.5}
      .am_money.err{color:var(--dsw-alias-state-error-primary);opacity:1;background:transparent}
      .am_money.ok{color:var(--dsw-alias-state-success-primary);opacity:1;background:transparent}
      /* 卡片内的合计 */
      .am_sum{font-size:12px;white-space:nowrap;padding:3px 8px;border-radius:99px;
        border:1px solid var(--dsw-alias-state-business-primary);
        color:var(--dsw-alias-state-business-primary);font-weight:600}
      .am_sum.none{border-color:var(--dsw-alias-border-l2);color:inherit;opacity:.6;font-weight:400}
      /* ── 顶部总览：今日已领 / 剩余合计 / 一键签到 ── */
      .am_overview{display:flex;flex-direction:column;gap:6px;min-width:0;
        padding:11px 12px;border-radius:10px;
        border:1px solid var(--dsw-alias-border-l2);
        background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.05))}
      .am_ovhead{display:flex;align-items:center;gap:8px;min-width:0;
        font-size:12px;font-weight:600;opacity:.8}
      .am_ovrow{display:flex;align-items:center;gap:8px;min-width:0}
      .am_ovlabel{flex:none;font-size:12.5px;opacity:.72}
      /* 数字用等宽数字：余额跳动时宽度不变，不会把按钮推来推去。 */
      .am_ovnum{flex:1 1 auto;min-width:0;font-size:15px;line-height:1.3;
        font-variant-numeric:tabular-nums;overflow:hidden;
        text-overflow:ellipsis;white-space:nowrap}
      .am_ovlist{display:flex;flex-direction:column;gap:2px;min-width:0;
        padding:6px 2px 2px 2px;margin:0;
        border-top:1px dashed var(--dsw-alias-border-l2)}
      .am_ovitem{display:flex;align-items:center;gap:8px;min-width:0;
        font-size:12px;line-height:1.6;opacity:.85}
      .am_ovitemnum{flex:none;font-variant-numeric:tabular-nums}

      /* ── 渠道级开关：控制这个渠道出不出现在模型选择器 ── */
      /* 关掉的渠道整张卡降透明度，一眼能看出「它现在不参与」，
         但账号/凭证/清单都还在，打开开关立刻回来。 */
      .am_card_off{opacity:.6}
      /* iOS 风格的小开关。不占版面，塞在卡片头部最右边。
         用 label 包住真实的 checkbox：无障碍和键盘都能用，
         视觉全靠 .am_knob 这个滑块。 */
      .am_switch{flex:none;position:relative;display:inline-flex;align-items:center;
        width:34px;height:20px;padding:2px;box-sizing:border-box;border-radius:99px;
        cursor:pointer;background:var(--dsw-alias-interactive-bg-active,rgba(127,127,127,.30));
        transition:background .18s ease}
      .am_switch:hover{filter:brightness(1.08)}
      .am_switch input{position:absolute;width:0;height:0;opacity:0;margin:0;pointer-events:none}
      .am_switch_on{background:var(--dsw-alias-state-success-primary,#3ba55d)}
      /* 滑块用「反色」：浅色主题下是白球，深色主题下是深球，都跟轨道有对比。 */
      .am_knob{width:16px;height:16px;border-radius:99px;
        background:var(--dsw-alias-label-primary-inverted,#fff);
        box-shadow:0 1px 3px rgba(0,0,0,.28);
        transition:transform .18s ease;transform:translateX(0)}
      .am_switch_on .am_knob{transform:translateX(14px)}
      /* 开关旁边的小字说明，只在关掉时出现。 */
      .am_offtag{flex:none;font-size:11px;line-height:1;
        padding:3px 7px;border-radius:99px;
        background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.12));
        color:var(--dsw-alias-label-secondary,inherit)}
      /**
       * 「N 个账号」小标签，跟在合计后面。
       *
       * 刻意做得比 .am_sum 轻：合计是钱，要显眼；账号数只是陪衬的计数。
       * 所以用**无边框 + 淡底**，字号与行高跟 .am_sum 对齐，两个 pill
       * 并排时基线一致、高度一致，不会一高一低。
       */
      .am_count{flex:none;display:inline-flex;align-items:center;gap:4px;
        font-size:11.5px;line-height:1;white-space:nowrap;
        padding:4px 8px;border-radius:99px;
        background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.10));
        color:var(--dsw-alias-label-secondary,inherit);
        font-variant-numeric:tabular-nums}
      /* 一个都没启用：整条置灰，跟「无启用账号」的语气一致。 */
      .am_count.off{opacity:.55}

      /* ── 分组：福利渠道 / 充值渠道 ── */
      .am_group{display:flex;flex-direction:column;gap:10px;min-width:0}
      .am_grouphead{display:flex;align-items:center;gap:8px;padding:2px 0 7px;
        border-bottom:1px solid var(--dsw-alias-border-l2);min-width:0}
      .am_grouptitle{font-size:12px;font-weight:600;opacity:.85;
        overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
      .am_groupcount{font-size:11px;line-height:1.4;opacity:.55;flex:none;
        border:1px solid var(--dsw-alias-border-l2);border-radius:99px;padding:1px 7px}

      /* ── 失败原因 / 说明：独占一行，长文本换行，绝不参与横向排布 ── */
      .am_accterr{margin:0;font-size:12px;line-height:1.5;
        color:var(--dsw-alias-state-error-primary);
        overflow-wrap:anywhere;word-break:break-word;min-width:0}
      .am_acctnote{margin:0;font-size:12px;line-height:1.5;opacity:.7;
        overflow-wrap:anywhere;word-break:break-word;min-width:0}
      .am_sumrow{flex-wrap:wrap}
      /* 概览行里的空隙必须可收缩：.am_grow 全局带着 min-width:120px
         （别处需要那个下限），在这一行会把「合计 + 查询余额」挤到放不下，
         于是 flex-wrap 把按钮甩到下一行。这里只在本行内覆盖成可缩到最小。 */
      .am_sumrow .am_grow{min-width:0;flex:1 1 0}
      /* 右侧一组：合计积分 + 查询余额。包成 inline-flex 且 flex:none，
         整体只占实际宽度、内部不会被拆开 —— 窄屏时要么两个都在第一行，
         要么一起换行，不会出现「合计在上一行、按钮掉到下一行」。
         注意注释里不要写反引号，这里是模板字符串。 */
      .am_sumright{display:inline-flex;align-items:center;gap:8px;flex:none;
        white-space:nowrap;margin-left:auto}

      /* ── 模型清单 ── */
      .am_models{display:flex;flex-direction:column;gap:6px;min-width:0;max-width:100%}
      .am_modellist{display:flex;flex-direction:column;gap:2px;min-width:0;
        max-height:320px;overflow-y:auto;overflow-x:hidden;
        border-top:1px dashed var(--dsw-alias-border-l2);padding-top:6px}
      .am_modelrow{display:flex;align-items:center;gap:7px;min-width:0;
        padding:3px 2px;border-radius:5px}
      .am_modelrow:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.08))}
      .am_dot{flex:none;width:6px;height:6px;border-radius:99px;
        background:var(--dsw-alias-state-success-primary,#3ba55d)}
      .am_dot.off{background:var(--dsw-alias-border-l2);opacity:.7}
      .am_modelname{flex:1 1 auto;min-width:0;font-size:12.5px;line-height:1.45;
        overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
      .am_modelname.off{opacity:.45;text-decoration:line-through}
      .am_cost{flex:none;font-size:11px;line-height:1.4;opacity:.7;
        font-variant-numeric:tabular-nums;white-space:nowrap}
      .am_cost.free{opacity:1;font-weight:600;
        color:color-mix(in srgb,var(--dsw-alias-state-success-primary,#3ba55d) 62%,#000)}
      body[data-ds-dark-theme] .am_cost.free{
        color:color-mix(in srgb,var(--dsw-alias-state-success-primary,#3ba55d) 88%,#fff)}
      /* 与 dsh-vision-router 的 .vr-vision-toggle-glyph 同一套规格：
         14×14 固定盒子、13px 字号、line-height:1 —— 两处眼睛看起来才一致。
         👁(U+1F441) 是 Emoji_Presentation 字符，系统默认按彩色 emoji 画，
         加 FE0E 变体符在 Android 上不生效，所以用 grayscale 直接去色：
         形状还是那只眼睛，颜色跟旁边文字一样是灰的。 */
      .am_eye{flex:0 0 auto;display:inline-flex;align-items:center;justify-content:center;
        width:14px;height:14px;font-size:13px;line-height:1;
        color:var(--dsw-alias-label-secondary,currentColor);opacity:.75}
      .am_eye_icon{display:inline-flex;align-items:center;justify-content:center;
        width:14px;height:14px;filter:grayscale(1);-webkit-filter:grayscale(1)}
      .am_modelrow:hover .am_eye{opacity:1}

      /* ── 手机号登录弹窗 ── */
      /* 遮罩铺满视口：弹窗不占卡片版面，打开只是改一个 state。 */
      /* 遮罩用宿主蒙版变量：浅色主题下是淡黑，深色主题下自动变成更深的层，
         不会把整个弹窗糊成一块黑。 */
      .am_overlay{position:fixed;inset:0;z-index:9999;
        display:flex;align-items:center;justify-content:center;padding:20px;
        background:var(--dsw-alias-bg-mask-1,rgba(0,0,0,.45))}
      .am_modal{width:100%;max-width:380px;box-sizing:border-box;
        display:flex;flex-direction:column;gap:9px;padding:16px;border-radius:12px;
        background:var(--dsw-alias-bg-layer-3,#fff);
        color:var(--dsw-alias-label-primary,inherit);
        box-shadow:0 14px 44px rgba(0,0,0,.30)}
      .am_modalhead{display:flex;align-items:center;gap:8px;min-width:0}
      .am_modalclose{flex:none;width:26px;height:26px;padding:0;border:none;border-radius:99px;
        background:transparent;color:inherit;cursor:pointer;
        font-size:18px;line-height:1;opacity:.55}
      .am_modalclose:hover{opacity:1;background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.12))}
      /* 弹窗标题两行：大标题 + 一行说明，别让说明挤在标题后面 */
      .am_modaltitle{display:flex;flex-direction:column;gap:2px;min-width:0}
      .am_modaltitle b{font-size:14px;font-weight:600}
      .am_modalsub{font-size:12px;opacity:.65;line-height:1.5}

      /* ── 粘贴凭证弹窗 ── */
      /* 多行等宽：凭证是长串 JSON，单行输入框看不清也改不了。 */
      .am_paste{width:100%;box-sizing:border-box;min-height:132px;max-height:42vh;
        padding:9px 10px;border-radius:8px;font-size:12px;line-height:1.6;
        font-family:ui-monospace,SFMono-Regular,Menlo,monospace;
        border:1px solid var(--dsw-alias-border-l2);color:inherit;
        background:var(--dsw-alias-bg-layer-1);resize:vertical;
        overflow-wrap:anywhere;word-break:break-all}
      .am_paste:focus{outline:none;border-color:var(--dsw-alias-state-business-primary);
        box-shadow:0 0 0 2px color-mix(in srgb,var(--dsw-alias-state-business-primary) 18%,transparent)}
      .am_paste::placeholder{opacity:.42}

      /* 识别结果：左边一条竖线，右侧逐行列出认出来的字段 */
      .am_scan{padding:8px 10px;border-radius:8px;font-size:12px;line-height:1.65;
        background:var(--dsw-alias-bg-layer-2);
        border-left:2px solid var(--dsw-alias-border-l2)}
      .am_scan.ok{border-left-color:var(--dsw-alias-state-success-primary)}
      .am_scan.warn{border-left-color:var(--dsw-alias-state-warn-primary,#e0a030)}
      .am_scan.idle{border-left-color:var(--dsw-alias-border-l2)}
      .am_scanhead{display:flex;align-items:center;gap:6px;font-weight:500;margin-bottom:2px}
      .am_scanhead .am_badge{margin-left:auto}
      .am_scanrow{display:flex;gap:8px;min-width:0;opacity:.8}
      .am_scankey{flex:none;min-width:56px;opacity:.72}
      .am_scanval{flex:1 1 auto;min-width:0;font-family:ui-monospace,monospace;
        overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
      .am_scanidle{opacity:.55;line-height:1.6}

      /* 底部按钮区：取消在左、确认在右，中间撑开 */
      .am_modalfoot{display:flex;align-items:center;gap:8px;flex-wrap:wrap;
        padding-top:2px}
      .am_modalfoot .am_spacer{flex:1 1 auto}
      .am_btn.sm{padding:4px 10px;font-size:12px;border-radius:6px}

      /* ── 输入框（弹窗里也用这套） ── */
      .am_input{flex:1 1 auto;min-width:0;font-size:12.5px;line-height:1.5;
        padding:5px 9px;border-radius:6px;color:inherit;
        border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-2,transparent)}
      .am_input:focus{outline:none;border-color:var(--dsw-alias-state-business-primary,#4a8cff)}

      /* ── 渠道内错误 ── */
      .am_chanerr{display:flex;align-items:flex-start;gap:8px;min-width:0;
        padding:7px 9px;border-radius:7px;
        background:var(--dsw-alias-state-error-secondary,rgba(220,60,60,.1));
        border-left:2px solid var(--dsw-alias-state-error-primary,#d64545)}
      .am_chanerr_text{flex:1 1 auto;min-width:0;font-size:12.5px;line-height:1.55;
        color:var(--dsw-alias-state-error-primary,#e06262);
        overflow-wrap:anywhere;word-break:break-word}
      .am_chanerr_close{flex:none;border:none;background:transparent;cursor:pointer;
        font-size:15px;line-height:1;padding:0 2px;opacity:.6;
        color:var(--dsw-alias-state-error-primary,#e06262)}
      .am_chanerr_close:hover{opacity:1}
      /* 卡片内的操作结果提示：绿色细条，与错误提示相邻但用色区分。 */
      /* 成功提示跟随主题：浅色下是深绿字，深色下自动换成亮绿。 */
      .am_chanok{margin:8px 0 0;padding:7px 10px;border-radius:8px;
        background:var(--dsw-alias-state-success-secondary,rgba(34,197,94,.10));
        color:color-mix(in srgb,var(--dsw-alias-state-success-primary,#15803d) 62%,#000);
        font-size:12.5px;line-height:1.55;
        border:1px solid var(--dsw-alias-state-success-secondary,rgba(34,197,94,.22));
        word-break:break-word}

      /* ── 二维码 ── */
      .am_qrbox{display:flex;flex-direction:column;align-items:center;gap:8px;
        padding:14px 10px;border-radius:9px;
        background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.07))}
      .am_qrimg{display:block;border-radius:7px;background:#fff;padding:7px;
        width:168px;height:168px;object-fit:contain}

      /* ── 云端账号（可选）── */
      /* 虚线边框 + 淡底：它是个可选功能，视觉上不该和渠道卡片抢同等分量。 */
      .am_cloud{display:flex;flex-direction:column;gap:7px;padding:9px 12px;
        border-radius:8px;border:1px dashed var(--dsw-alias-border-l2);
        background:var(--dsw-alias-bg-layer-2);min-width:0}
      .am_cloudhead{display:flex;align-items:center;gap:8px;flex-wrap:wrap;min-width:0}
      .am_cloudtitle{font-size:13px;font-weight:600;min-width:0}
      .am_cloudrow{display:flex;align-items:center;gap:7px;flex-wrap:wrap;min-width:0}
      .am_cloudbtns{display:flex;align-items:center;gap:7px;flex-wrap:wrap;min-width:0}
      .am_field{display:flex;flex-direction:column;gap:3px;min-width:0}
      .am_field label{font-size:12px;opacity:.72;line-height:1.5}
      /* 关掉同步的账号：名字和按钮一起压淡，一眼看出它不参与云端。 */
      .am_btn.xs.off{opacity:.5}

      /* ── 自动刷新状态条 ── */
      .am_refreshbar{display:flex;align-items:center;gap:8px;flex-wrap:wrap;
        min-width:0;padding:6px 0;border-bottom:1px dashed var(--dsw-alias-border-l2)}
      .am_badge.warn{color:var(--dsw-alias-state-warn-primary,#c98a00);
        border-color:currentColor;opacity:.9}
    `

    /**
     * 读一段粘贴进来的凭证，判断它是什么。
     *
     * 用户粘进来的东西形态很杂：整段 JSON、带引号转义的 JSON、只有一串
     * access_token、折行过的、前后带空格的。这里统一先清一遍再判断，
     * 让弹窗能当场告诉用户「我认出了什么」—— 而不是等他点完按钮再报错。
     *
     * 只做判断，不改内容：真正落库前的清洗在宿主 normalizeSecret 里。
     */
    function scanCredential(text) {
      const raw = typeof text === 'string' ? text.trim() : ''
      if (raw === '') return { kind: 'empty' }
      // 折行/制表符是复制时最常见的污染，先去掉再判断。
      const flat = raw.replace(/[\r\n\t]+/g, '')
      if (flat.startsWith('{') && flat.endsWith('}')) {
        try {
          const bag = JSON.parse(flat)
          if (bag !== null && typeof bag === 'object' && !Array.isArray(bag)) {
            const keys = Object.keys(bag)
            const pick = (...names) => {
              for (const name of names) {
                const value = bag[name]
                if (typeof value === 'string' && value.trim() !== '') return value.trim()
              }
              return ''
            }
            const token = pick('access_token', 'accessToken', 'token')
            const refresh = pick('refresh_token', 'refreshToken')
            const uid = pick('uid', 'user_id', 'userId')
            const nickname = pick('nickname', 'screenName', 'name')
            return {
              kind: 'json',
              keys,
              token,
              refresh,
              uid,
              nickname,
              // 过期时间：显式字段优先，没有就解 JWT 的 exp。
              expiry: expiryOfBag(bag),
              // 连令牌都没有的 JSON 多半不是凭证，标成可疑。
              suspicious: token === '',
            }
          }
        } catch {
          /* 不是合法 JSON，往下按纯 token 判断 */
        }
      }
      // 开头是 { 却没闭合 —— 复制只拷到一半，按纯 token 提交必然失败。
      const halfJson = flat.startsWith('{') && !flat.endsWith('}')
      // 纯 token：JWT 是三段点分，其他平台是长串不透明字符。
      const isJwt = !halfJson && flat.split('.').length === 3 && flat.length > 40
      return {
        kind: 'token',
        token: flat,
        jwt: isJwt,
        length: flat.length,
        // 太短、或者 JSON 没粘全，都算粘错了。
        suspicious: halfJson || flat.length < 16,
      }
    }

    /**
     * 把账号名附加到凭证上，供另一侧粘贴时识别。
     *
     * 凭证本体（JSON 或裸 token）原样保留，只在是 JSON 对象时多塞一个
     * `nickname` 键 —— 两边解析器都把它当可选字段，多这一个不会让谁拒收。
     * 裸 token 没有地方放名字，也不能为了带名字把 token 包成 JSON
     * （那会改变凭证形态，粘到不认识 JSON 的地方就废了），所以原样返回。
     *
     * 名字本来就是明文展示信息，不是密钥；凭证本身在这里已经是明文了，
     * 多带一个名字不扩大暴露面。
     */
    function withNickname(credential, nickname) {
      const name = typeof nickname === 'string' ? nickname.trim() : ''
      const raw = typeof credential === 'string' ? credential.trim() : ''
      if (raw === '' || name === '') return raw
      // 不是 JSON 对象就别动它 —— 裸 token 里塞名字等于毁掉凭证。
      if (!raw.startsWith('{') || !raw.endsWith('}')) return raw
      let bag = null
      try {
        bag = JSON.parse(raw)
      } catch {
        return raw
      }
      if (bag === null || typeof bag !== 'object' || Array.isArray(bag)) return raw
      /**
       * 名字用**这边卡片上显示的**，不是凭证里存着的那个。
       *
       * 凭证里的 nickname 是上一次粘贴时写进去的，早就可能过时（用户后来
       * 重命名过账号）；卡片上的才是用户此刻认得出的名字。两边显示一致
       * 正是这次要修的问题，所以以显示名为准。
       *
       * 两种情况不写：名字是一串 uid（联网没查到真名时的退化产物，不是名字），
       * 或者是「账号A」这类自动占位名（只是序号，带过去会顶掉对面的真名）。
       */
      const bagUid = String(bag.uid ?? bag.user_id ?? bag.userId ?? '').trim()
      if (bagUid !== '' && name === bagUid) return raw
      if (/^账号[A-Z]$/.test(name)) return raw
      bag.nickname = name
      try {
        return JSON.stringify(bag)
      } catch {
        return raw
      }
    }

    /** 从一个凭证对象里抠出过期时间（毫秒）。认不出就是 0。 */
    function expiryOfBag(bag) {
      if (bag === null || typeof bag !== 'object') return 0
      for (const key of ['expires_at', 'expiresAt', 'expire_at', 'expireAt']) {
        const value = Number(bag[key])
        if (!Number.isFinite(value) || value <= 0) continue
        // 小于 1e12 的是秒级，换算成毫秒。
        return value < 1e12 ? value * 1000 : value
      }
      const token = bag.access_token ?? bag.accessToken ?? bag.token
      if (typeof token === 'string' && token.split('.').length === 3) {
        try {
          const payload = JSON.parse(
            atob(token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')),
          )
          const exp = Number(payload?.exp)
          if (Number.isFinite(exp) && exp > 0) return exp * 1000
        } catch {
          /* 解不开就当没有 */
        }
      }
      return 0
    }

    /** 把毫秒时间戳写成「2026-11-28 02:18」。 */
    function formatExpiry(ms) {
      if (!(ms > 0)) return ''
      const date = new Date(ms)
      if (Number.isNaN(date.getTime())) return ''
      const pad = n => String(n).padStart(2, '0')
      return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(
        date.getHours(),
      )}:${pad(date.getMinutes())}`
    }

    /** 令牌只露头尾，中间省略 —— 弹窗里不需要展示完整密钥。 */
    function maskToken(token) {
      const value = typeof token === 'string' ? token : ''
      if (value === '') return ''
      if (value.length <= 18) return value
      return `${value.slice(0, 10)}…${value.slice(-6)}`
    }

    function useRpc(ctx) {
      const readTransport = useCallback(() => {
        const current = ctx
        // 两次访问必须分开 try。未声明 inject 的服务，读 ctx.xxx 会抛错；
        // 若把两次访问塞进同一个 try，ctx.connection 一抛就直接跳到 catch，
        // ctx.get('connection') 这条真正能用的路永远走不到。
        let connection
        try {
          connection = current?.connection
        } catch {
          connection = undefined
        }
        if (connection === undefined || connection === null) {
          try {
            connection = current?.get?.('connection')
          } catch {
            connection = undefined
          }
        }
        try {
          const call = connection?.rpc?.call
          return typeof call === 'function' ? { connection, call } : null
        } catch {
          return null
        }
      }, [ctx])

      const [transport, setTransport] = useState(readTransport)
      useEffect(() => {
        const timer = setInterval(() => {
          const next = readTransport()
          setTransport(previous => {
            if (previous === next) return previous
            // readTransport 每次都返回新对象，纯引用比较会让这里每 500ms
            // 触发一次重渲染。比较两个字段即可判断连接是否真的换了。
            if (
              previous !== null &&
              next !== null &&
              previous.connection === next.connection &&
              previous.call === next.call
            ) {
              return previous
            }
            return next
          })
        }, 500)
        return () => clearInterval(timer)
      }, [readTransport])

      const rpc = useCallback(
        async (method, payload = {}) => {
          const latest = readTransport()
          if (latest === null) throw new Error('no-connection')
          const controller = new AbortController()
          const timer = setTimeout(() => controller.abort(), 60_000)
          try {
            const result = await latest.call.call(
              latest.connection.rpc,
              '/api',
              ENDPOINT,
              { method, payload },
              controller.signal,
            )
            if (result?.ok === true) return result.value
            if (result?.ok === false) throw new Error(result.error?.message ?? result.error?.code ?? 'rpc failed')
            return result
          } finally {
            clearTimeout(timer)
          }
        },
        [readTransport],
      )

      return { available: transport !== null, rpc }
    }

    function Section(props) {
      const { ctx, t } = props
      const { available, rpc } = useRpc(ctx)
      const [data, setData] = useState(undefined)
      const [error, setError] = useState('')
      /**
       * 操作结果提示 —— **按渠道存**，显示在对应卡片里。
       *
       * 以前是一个全局字符串，显示在最顶上：用户点了某张卡片的「领积分」，
       * 结果提示跑到页面顶部去了，得往上翻才知道成没成。
       *
       * 现在分成两份：
       *   · notices：{ [channelId]: 文案 } —— 卡片内显示，几秒后自动消失
       *   · notice ：全局提示 —— 只给「不属于任何渠道」的操作（保存草稿等）
       */
      const [notices, setNotices] = useState({})

      /**
       * 每秒更新一次的「当前时间」。
       *
       * 只给倒计时文案用（「3 小时后可领取积分」）。到点后 this 一变，
       * 按钮就自动从倒计时变回「领积分」—— 用户挂着页面不动也能看到它亮起来。
       */
      const [nowTick, setNowTick] = useState(() => Date.now())
      useEffect(() => {
        const timer = setInterval(() => setNowTick(Date.now()), 1000)
        return () => clearInterval(timer)
      }, [])

      /** 把「还剩多少毫秒」排成人话：3 小时后可领取积分 / 12 分钟后可领取积分。 */
      const formatCountdown = ms => {
        const left = Number(ms)
        if (!Number.isFinite(left) || left <= 0) return t('claimBtn')
        const hours = Math.floor(left / 3600000)
        if (hours >= 1) return t('claimInHours').replace('{n}', String(hours))
        const minutes = Math.max(1, Math.floor(left / 60000))
        return t('claimInMinutes').replace('{n}', String(minutes))
      }

      /** 时间戳排成「10:00」这种短格式（本地时区）。 */
      const formatClock = ms => {
        try {
          return new Date(Number(ms)).toLocaleTimeString('zh-CN', {
            hour: '2-digit',
            minute: '2-digit',
            hour12: false,
          })
        } catch {
          return ''
        }
      }
      const [notice, setNotice] = useState('')

      /** 给某个渠道写一条提示。 */
      const setChanNotice = (channelId, text) => {
        if (typeof channelId !== 'string' || channelId === '') return
        setNotices(prev => ({ ...prev, [channelId]: text }))
        // 4 秒后自动清掉，别让旧提示一直挂在那儿。
        setTimeout(() => {
          setNotices(prev => {
            if (prev[channelId] !== text) return prev
            const next = { ...prev }
            delete next[channelId]
            return next
          })
        }, 4000)
      }

      /** 清掉某个渠道的提示。 */
      const clearChanNotice = channelId => {
        setNotices(prev => {
          if (prev[channelId] === undefined) return prev
          const next = { ...prev }
          delete next[channelId]
          return next
        })
      }
      const [busy, setBusy] = useState('')
      const [draft, setDraft] = useState(null)
      // { channelId, status } —— 正在等浏览器回调的那一轮
      const [login, setLogin] = useState(null)
      // channelId -> { loading, error, rows: { accountId -> {remaining, unit, supported, error, note} } }
      // 余额按账号存，卡片里的合计由这里现算 —— 不做跨渠道总账。
      const [credits, setCredits] = useState({})
      // 余额缓存的时间戳。余额是「看一眼」的信息，几分钟内没必要重查 ——
      // 每次进设置页都串行等 4 × 5 秒，体验太差。
      const creditAtRef = useRef({})
      // 正在查余额的渠道集合，用来置灰按钮
      const [creditBusy, setCreditBusy] = useState({})
      // channelId -> { accountId -> { checkedInToday, streakDays, dailyCredit } }
      const [checkins, setCheckins] = useState({})
      // 哪些渠道的模型清单是展开的（按渠道 id 记）。
      const [openModels, setOpenModels] = useState({})
      // 短信登录表单：{ channelId, phone, code, msgid, countdown }
      const [sms, setSms] = useState(null)
      /**
       * 页面顶部的总览数据（余额合计 + 今日已领）。
       *
       * 来自 credits.summary：它要挨家打上游余额接口，实测约 2.5 秒，
       * 所以**不在首屏同步等**，而是页面稳定后延迟触发一次（见下面的 effect），
       * 之后靠 summaryBusy 显示进度。
       */
      const [summary, setSummary] = useState(null)
      const [summaryBusy, setSummaryBusy] = useState(false)
      const [summaryError, setSummaryError] = useState('')
      // 三个详情面板的展开状态（默认收起，别一进页面就摊一大片）。
      const [openToday, setOpenToday] = useState(false)
      const [openBalance, setOpenBalance] = useState(false)
      // 可用积分明细的展开状态。
      const [openUsable, setOpenUsable] = useState(false)
      // 一键签到（全渠道）的结果与进度。
      const [bulk, setBulk] = useState(null)
      const [bulkBusy, setBulkBusy] = useState(false)
      /**
       * 账号拖动排序。
       *
       * 用指针事件而不是 HTML5 drag：设置页在手机触屏上也要能用，
       * 原生 drag 在触屏上基本不触发。拖动中只记「正在拖的账号」和
       * 「当前悬停的行」，松手时按新顺序调 account.reorder 落盘。
       * 排完顺序立刻 refresh 数据，让「第 1 位优先用」的新顺序马上生效。
       */
      const [drag, setDrag] = useState(null) // { channelId, id }
      const [overId, setOverId] = useState('') // 悬停行账号 id（插入点）
      // 拖动中手指落在目标行的上半 / 下半 —— 决定插入点在目标行之上还是之下，
      // 用一条清晰的「插入线」明确落点，不用文字提示。
      const [overPos, setOverPos] = useState('') // 'above' | 'below'
      // 拖动期间的 document 级监听句柄，松手时摘掉。
      const dragListenersRef = useRef(null)

      /** 拉一次全渠道汇总（余额合计 + 今日已领）。 */
      const loadSummary = useCallback(async () => {
        setSummaryBusy(true)
        setSummaryError('')
        try {
          const value = await rpc('credits.summary', {})
          setSummary(value ?? null)
        } catch (e) {
          setSummaryError(String(e?.message ?? e))
        } finally {
          setSummaryBusy(false)
        }
      }, [rpc])

      /**
       * 一键签到：领**所有渠道、所有启用账号**的每日额度。
       *
       * 串行发放（后端保证），所以慢是正常的 —— 按钮上会显示「签到中…」，
       * 期间不要重复点。领完顺手刷新一次汇总，今日已领的数字才会动。
       */
      const claimAll = async () => {
        setBulkBusy(true)
        setSummaryError('')
        try {
          const value = await rpc('checkin.all', {})
          setBulk(value ?? null)
          // 按渠道写回卡片内的提示，用户能就地看到每家领了多少。
          for (const row of value?.channels ?? []) {
            const bits = (row.rows ?? [])
              .map(r => (r.amount > 0 ? `${r.nickname} +${r.amount}` : `${r.nickname} ${r.message}`))
              .join(' · ')
            if (bits !== '') setChanNotice(row.channelId, bits)
          }
          await loadSummary()
          await load()
        } catch (e) {
          setSummaryError(String(e?.message ?? e))
        } finally {
          setBulkBusy(false)
        }
      }

      /**
       * 哪个渠道的「手机号登录」弹窗开着（channelId，null = 全关着）。
       *
       * 以前这个表单是直接铺在渠道卡片里的，占地方且一直露着。改成弹窗后
       * 卡片上只留一个按钮，输手机号/验证码才展开 —— 登录成功自动关掉。
       */
      const [smsModal, setSmsModal] = useState(null)
      /**
       * 粘贴凭证弹窗：{ channelId, text } 或 null。
       *
       * 以前用 window.prompt —— 那是浏览器原生框，样式改不了，还不能换行、
       * 不能显示识别结果。凭证是一长串 JSON，塞进单行输入框里根本看不清。
       * 现在换成插件自己的弹窗：多行、等宽字体、边打边告诉你识别到了什么。
       */
      const [pasteModal, setPasteModal] = useState(null)
      /**
       * 按渠道分开记的错误：channelId → 文本。
       *
       * 原来所有错误都塞进全局 error，显示在页面最上面 —— 卡片一多，
       * 用户根本不知道是哪一家出错。现在分开存，显示在对应卡片里。
       */
      const [chanErrors, setChanErrors] = useState({})
      /** 记一条渠道级错误。channelId 为空时退回全局。 */
      const failOf = useCallback((channelId, message) => {
        if (typeof channelId !== 'string' || channelId === '') {
          setError(String(message ?? ''))
          return
        }
        setChanErrors(prev => ({ ...prev, [channelId]: String(message ?? '') }))
      }, [])
      /** 清某渠道的错误（操作开始前调）。 */
      const clearChanError = useCallback(channelId => {
        setChanErrors(prev => {
          if (prev[channelId] === undefined) return prev
          const next = { ...prev }
          delete next[channelId]
          return next
        })
      }, [])

      const load = useCallback(async () => {
        if (!available) return
        try {
          setData(await rpc('channel.list'))
          setError('')
        } catch (e) {
          setError(String(e?.message ?? e))
        }
      }, [available, rpc])

      useEffect(() => {
        void load()
        /**
         * 宿主在 channel.list 里会顺手探测额度（不阻塞首屏）。
         * 探测要走网络，几百毫秒到几秒不等 —— 这里在打开页面后
         * 补一次重取，把探测结果带上来，用户不用手动刷新。
         *
         * 只重取一次（4 秒后），不做轮询：额度状态变化很慢，
         * 频繁打 channel.list 会让页面一直在闪。
         */
        const timer = setTimeout(() => {
          void load()
        }, 4000)
        return () => clearTimeout(timer)
      }, [load])

      /**
       * 总览（余额合计 + 今日已领）的首次加载。
       *
       * 比 channel.list 再晚一点：它要挨家打余额接口（实测约 2.5 秒），
       * 和首屏的其它请求挤在一起只会互相拖慢。等页面稳定再后台跑，
       * 用户看到的是数字慢慢出现，而不是整页转圈。
       */
      // 只自动查一次。available / rpc 抖动时不重复打上游（那要 2.5 秒）。
      const summaryLoadedRef = useRef(false)
      useEffect(() => {
        if (!available) return undefined
        if (summaryLoadedRef.current) return undefined
        const timer = setTimeout(() => {
          summaryLoadedRef.current = true
          void loadSummary()
        }, 2500)
        return () => clearTimeout(timer)
      }, [available, loadSummary])

      /** 余额多久算过期。5 分钟内的数据直接复用，不重新请求上游。 */
      const CREDIT_CACHE_MS = 5 * 60 * 1000

      /** 查一个渠道所有账号的余额（卡片汇总 + 每行的数字都来自这一份）。 */
      const loadCredits = useCallback(
        async channelId => {
          setCreditBusy(prev => ({ ...prev, [channelId]: true }))
          try {
            const value = await rpc('account.credits', { channelId, all: true })
            const rows = {}
            for (const row of value?.accounts ?? []) rows[row.accountId] = row
            creditAtRef.current[channelId] = Date.now()
            setCredits(prev => ({ ...prev, [channelId]: { loading: false, error: '', rows } }))
          } catch (e) {
            setCredits(prev => ({
              ...prev,
              [channelId]: { loading: false, error: String(e?.message ?? e), rows: {} },
            }))
          } finally {
            setCreditBusy(prev => ({ ...prev, [channelId]: false }))
          }
        },
        [rpc],
      )

      /** 签到状态（只有配了 status 的渠道才有）。逐个账号问，账号数很少。 */
      const loadCheckins = useCallback(
        async channel => {
          if (channel.features?.status !== true) return
          const rows = {}
          for (const account of channel.accounts ?? []) {
            try {
              const value = await rpc('account.checkinStatus', {
                channelId: channel.id,
                accountId: account.id,
              })
              rows[account.id] = value
            } catch {
              /* 单个账号的状态查不到不影响其它 */
            }
          }
          setCheckins(prev => ({ ...prev, [channel.id]: rows }))
        },
        [rpc],
      )

      /**
       * 有余额能力的渠道，进页面就自动查一次（不点按钮也能看到数字）。
       *
       * 关键：**串行查，不并发**。上游余额接口单次就要 5 秒多，而这条链路
       * 并发到 3 个就会 fetch failed（实测），四个渠道一起打的结果就是
       * 用户看到「卡 + 余额查询失败」。
       * 串行虽然总耗时相近，但不会互相拖垮，也不会出现假失败。
       */
      useEffect(() => {
        if (data === undefined || available !== true) return
        const now = Date.now()
        const pending = (data.channels ?? []).filter(channel => {
          if (channel.features?.balance !== true) return false
          const row = credits[channel.id]
          if (row === undefined) return true
          // 有数据但已经过期、且不是失败状态 → 重查
          const at = creditAtRef.current[channel.id] ?? 0
          return now - at > CREDIT_CACHE_MS && row.error === ''
        })
        if (pending.length === 0) {
          // 余额没有待查的，签到照旧可以并行（那是轻量接口）。
          for (const channel of data.channels ?? []) {
            if (channel.features?.status === true && checkins[channel.id] === undefined) {
              void loadCheckins(channel)
            }
          }
          return
        }
        // 用一个队列把余额查询排成一列，一个查完再查下一个。
        let cancelled = false
        void (async () => {
          for (const channel of pending) {
            if (cancelled) return
            await loadCredits(channel.id)
          }
        })()
        for (const channel of data.channels ?? []) {
          if (channel.features?.status === true && checkins[channel.id] === undefined) {
            void loadCheckins(channel)
          }
        }
        return () => {
          cancelled = true
        }
      }, [data, available, credits, checkins, loadCredits, loadCheckins])

      /**
       * 手动查一轮：余额 + 签到状态。
       *
       * 刻意**不**在打开页面时自动查 —— 有些渠道一次要打好几个上游请求，
       * 一进设置页就全量拉一遍既慢又吵。改成用户点「查询余额」才查。
       */
      const queryChannel = useCallback(
        async channel => {
          await loadCredits(channel.id)
          if (channel.features?.status === true) await loadCheckins(channel)
        },
        [loadCredits, loadCheckins],
      )

      /** 一键领积分：领完立刻刷新该渠道余额和签到状态。 */
      const claimFor = async (channel, account) => {
        setCreditBusy(prev => ({ ...prev, [channel.id]: true }))
        clearChanNotice(channel.id)
        setError('')
        try {
          const value = await rpc('account.checkin', {
            channelId: channel.id,
            accountId: account.id,
          })
          if (value?.claimed === true) {
            // TRAE 的领取响应只回 {"code":0,"message":"success"}，积分以礼包
            // 形式到账，所以 credit 常常是 0 —— 那不是失败，别显示「+0」。
            const got = Number(value.credit ?? 0)
            setChanNotice(channel.id, got > 0 ? t('claimOk').replace('{n}', String(got)) : t('claimDone'))
          } else {
            setChanNotice(channel.id, value?.note !== '' && value?.note !== undefined ? value.note : t('claimAlready'))
          }
          await loadCredits(channel.id)
          await loadCheckins(channel)
        } catch (e) {
          setError(t('claimFailed').replace('{reason}', String(e?.message ?? e)))
        } finally {
          setCreditBusy(prev => ({ ...prev, [channel.id]: false }))
        }
      }

      /**
       * 把一个账号的凭证复制到剪贴板。
       *
       * 为什么要分两条路：
       *   · `navigator.clipboard` 只在安全上下文（https / localhost）可用，
       *     而且必须由用户手势触发。宿主是 127.0.0.1 所以通常能走通。
       *   · 手机 WebView 里这条经常静默失败（权限被拒但不抛错），于是保留
       *     `execCommand('copy')` 兜底 —— 它虽然已废弃，但在 WebView 里最稳。
       *
       * 两条都失败就**把凭证显示出来**让用户手抄。复制按钮的意义是省事，
       * 不是把凭证锁死在一个拿不到的地方。
       */
      const copyCredential = async (channel, account) => {
        clearChanNotice(channel.id)
        // 报错要落在**这张卡片**里，不是页面顶部 —— 卡片一多，
        // 顶栏那句话看不出是哪一家出的问题。
        clearChanError(channel.id)
        setError('')
        try {
          const value = await rpc('account.credential', {
            channelId: channel.id,
            accountId: account.id,
          })
          const text = withNickname(String(value?.credential ?? ''), String(value?.nickname ?? ''))
          if (text === '') throw new Error('empty')
          let ok = false
          if (navigator.clipboard?.writeText !== undefined) {
            try {
              await navigator.clipboard.writeText(text)
              ok = true
            } catch {
              ok = false
            }
          }
          if (ok !== true) {
            // 兜底：塞进一个临时 textarea 里选中再 copy。
            const area = document.createElement('textarea')
            area.value = text
            area.style.position = 'fixed'
            area.style.opacity = '0'
            document.body.appendChild(area)
            area.select()
            try {
              ok = document.execCommand('copy') === true
            } catch {
              ok = false
            }
            document.body.removeChild(area)
          }
          if (ok === true) {
            setChanNotice(channel.id, t('copyCredOk'))
          } else {
            // 复制不了就把原文摊开，别让用户卡死。
            window.prompt(t('copyCred'), text)
            setChanNotice(channel.id, t('copyCredFail'))
          }
        } catch (e) {
          failOf(channel.id, t('copyCredFail') + '：' + String(e?.message ?? e))
        }
      }

      /**
       * 提交粘贴弹窗里的凭证。
       *
       * 从 window.prompt 里搬出来的那段逻辑：加账号 → 立刻回拉余额/签到 →
       * 在卡片里报「已更新 / 已添加」。现在由弹窗的按钮触发，成功后才关窗；
       * 失败就留在弹窗里，用户改一改还能再提交一次，不用从头粘。
       */
      const submitPaste = async (channel, secret) => {
        clearChanError(channel.id)
        clearChanNotice(channel.id)
        try {
          /**
           * 名字跟着凭证一起粘。
           *
           * 凭证里没名字时（裸 token、旧剪贴板）不传，让后端按自己的
           * 口径联网查真名 —— 空字符串在后端等于「没填」，会走查名那条路。
           */
          const hint = scanCredential(secret).nickname ?? ''
          const added = await rpc('account.add', {
            channelId: channel.id,
            secret,
            nickname: hint,
          })
          /**
           * 粘贴成功后**立刻**把这条账号的真实信息拉回来。
           *
           * 不刷的话用户看到的是一行空白：余额没有、过期状态没有，
           * 只有一个刚生成的名字。他得自己再点一次「查询余额」才知道
           * 这个凭证到底能不能用 —— 而「粘回来能不能用」正是他粘贴
           * 的唯一目的。
           *
           * 只查这一个渠道，并且失败不影响粘贴本身（账号已经存好了，
           * 余额查不到是上游的事）。
           */
          try {
            await loadCredits(channel.id)
            if (channel.features?.status === true) await loadCheckins(channel)
          } catch {
            /* 余额/签到查不到不影响账号已添加 */
          }
          setChanNotice(
            channel.id,
            (added?.updated === true ? t('pasteUpdated') : t('pasteAdded')).replace(
              '{name}',
              String(added?.nickname ?? ''),
            ),
          )
          setPasteModal(null)
          await load()
        } catch (e) {
          failOf(channel.id, String(e?.message ?? e))
        }
      }

      /** 某个账号那一行的余额记录（可能还没有）。 */
      const creditRow = (channelId, accountId) => credits[channelId]?.rows?.[accountId] ?? null

      /**
       * 到期时间排成短格式：今年内显示 `11-27`，跨年才带年份。
       *
       * 账号行是横排的，日期太长会把右边的按钮顶出屏幕 —— 这里刻意压短。
       * 完整时间放在 title 里，鼠标悬停能看到。
       */
      const formatShortDate = ms => {
        const value = Number(ms)
        if (!Number.isFinite(value) || value <= 0) return ''
        try {
          const d = new Date(value)
          const sameYear = d.getFullYear() === new Date().getFullYear()
          const mm = String(d.getMonth() + 1).padStart(2, '0')
          const dd = String(d.getDate()).padStart(2, '0')
          return sameYear ? `${mm}-${dd}` : `${d.getFullYear()}-${mm}-${dd}`
        } catch {
          return ''
        }
      }

      /**
       * 恢复时刻，精确到分：`04:12`，跨天才带日期 `11-15 04:12`。
       *
       * 容器时区是 UTC，用户在东八区 —— 必须按后端给的 offsetMin 换算，
       * 否则「04:12 恢复」会差 8 小时，用户照着等就白等了。
       */
      const formatRestoreAt = (ms, offsetMin) => {
        const value = Number(ms)
        if (!Number.isFinite(value) || value <= 0) return ''
        const offset = Number.isFinite(Number(offsetMin)) ? Number(offsetMin) : 480
        try {
          // 先把时间戳平移到目标时区，再用 UTC 取值，避开浏览器本地时区。
          const shifted = new Date(value + offset * 60 * 1000)
          const nowShifted = new Date(Date.now() + offset * 60 * 1000)
          const hh = String(shifted.getUTCHours()).padStart(2, '0')
          const mi = String(shifted.getUTCMinutes()).padStart(2, '0')
          const sameDay =
            shifted.getUTCFullYear() === nowShifted.getUTCFullYear() &&
            shifted.getUTCMonth() === nowShifted.getUTCMonth() &&
            shifted.getUTCDate() === nowShifted.getUTCDate()
          if (sameDay) return `${hh}:${mi}`
          const mo = String(shifted.getUTCMonth() + 1).padStart(2, '0')
          const dd = String(shifted.getUTCDate()).padStart(2, '0')
          return `${mo}-${dd} ${hh}:${mi}`
        } catch {
          return ''
        }
      }

      /** 一个数字加单位的可读串。 */
      const money = (amount, unit) => {
        const n = typeof amount === 'number' && Number.isFinite(amount) ? amount : null
        if (n === null) return null
        const shown = Math.abs(n) >= 1000 ? n.toFixed(0) : String(Math.round(n * 100) / 100)
        return `${shown} ${unit ?? ''}`.trim()
      }

      /**
       * 渠道卡片内的合计 —— **只加这个渠道自己的账号**，不是跨渠道总账。
       * 单位不一致（例如美元 vs 积分）时不硬加，退回第一个可用单位并只统计同单位。
       */
      const subtotalOf = channel => {
        const rows = Object.values(credits[channel.id]?.rows ?? {})
        const usable = rows.filter(row => typeof row?.remaining === 'number' && Number.isFinite(row.remaining))
        if (usable.length === 0) return null
        const unit = usable[0].unit ?? channel.features?.unit ?? ''
        const same = usable.filter(row => (row.unit ?? '') === (unit ?? ''))
        const sum = same.reduce((acc, row) => acc + row.remaining, 0)
        return { text: money(sum, unit), count: same.length, total: usable.length }
      }


      /**
       * 发起浏览器登录。
       *
       * 必须**同步**先把窗口打开再等 RPC：window.open 只有在用户点击的
       * 同步调用链里才不会被弹窗拦截器挡住。所以先开一个空白窗拿到句柄，
       * 等宿主把 loginUrl 算好（它要先起回环监听）再把句柄导航过去。
       */
      const startLogin = channel => {
        clearChanNotice(channel.id)
        setError('')
        clearChanError(channel.id)
        let popup = null
        try {
          popup = window.open('about:blank', '_blank')
        } catch {
          popup = null
        }
        setBusy('login')
        setLoginPollTicks(0)
        void (async () => {
          try {
            const value = await rpc('account.login', { channelId: channel.id })
            if (value.loginUrl !== '') {
              if (popup !== null && popup.closed !== true) {
                popup.location.href = value.loginUrl
              } else {
                // 句柄丢了就再开一次；这一步可能被拦，所以页面上同时给出
                // 可点的链接作为兜底。
                window.open(value.loginUrl, '_blank')
              }
            }
            setLogin({
              channelId: channel.id,
              status: 'running',
              loginUrl: value.loginUrl,
              userCode: value.userCode ?? '',
              qrImage: value.qrImage ?? '',
            })
            setChanNotice(channel.id, t('loginWaiting'))
          } catch (e) {
            try {
              popup?.close()
            } catch {
              /* 已关闭 */
            }
            failOf(channel.id, e?.message ?? e)
          } finally {
            setBusy('')
          }
        })()
      }

      /** 短信登录：发验证码。成功后开始 60 秒倒计时，避免连点。 */
      const sendSmsCode = async channelId => {
        const phone = String(sms?.phone ?? '').replace(/\D/g, '')
        if (phone.length !== 11) {
          setError(t('smsPhonePh'))
          return
        }
        setBusy('sms')
        setError('')
        clearChanError(channelId)
        try {
          const value = await rpc('login.sms.send', { channelId, phone })
          setSms(prev => ({ ...(prev ?? {}), channelId, phone, msgid: value.msgid, countdown: 60 }))
          setChanNotice(channelId, t('smsSent'))
        } catch (e) {
          failOf(channelId, e?.message ?? e)
        } finally {
          setBusy('')
        }
      }

      /** 短信登录：提交验证码，成功后自动刷新渠道列表。 */
      const verifySmsCode = async channelId => {
        const phone = String(sms?.phone ?? '').replace(/\D/g, '')
        const code = String(sms?.code ?? '').replace(/\s/g, '')
        if (code === '') {
          setError(t('smsCodePh'))
          return
        }
        setBusy('sms')
        setError('')
        clearChanError(channelId)
        try {
          await rpc('login.sms.verify', { channelId, phone, code, msgid: sms?.msgid ?? '' })
          setChanNotice(channelId, t('smsDone'))
          setSms(null)
          // 登录成功 → 自动关掉弹窗，不用用户再点一次叉。
          setSmsModal(null)
          await load()
        } catch (e) {
          failOf(channelId, e?.message ?? e)
        } finally {
          setBusy('')
        }
      }

      // 验证码倒计时。只在有 msgid 时跑。
      useEffect(() => {
        if (sms === null || sms.msgid === undefined || sms.msgid === '') return undefined
        if (Number(sms.countdown ?? 0) <= 0) return undefined
        const timer = setTimeout(() => {
          setSms(prev => (prev === null ? null : { ...prev, countdown: Number(prev.countdown ?? 0) - 1 }))
        }, 1000)
        return () => clearTimeout(timer)
      }, [sms])

      /**
       * 前端轮询间隔。
       *
       * 用户在浏览器里点完授权，最快也要等一个轮询周期才看到结果，
       * 所以前面几轮用 500ms 快速探，过了 20 秒还没好说明用户还在操作，
       * 退回 1.5s。
       */
      const [loginPollTicks, setLoginPollTicks] = useState(0)
      const loginPollGap = loginPollTicks < 40 ? 500 : 1500

      // 轮询授权结果。宿主那边回调一落地就入池，这里只是把状态搬上屏幕。
      useEffect(() => {
        if (login?.status !== 'running') return undefined
        let alive = true
        const timer = setInterval(async () => {
          try {
            setLoginPollTicks(v => v + 1)
            const value = await rpc('login.poll', { channelId: login.channelId })
            if (!alive) return
            if (value.status === 'done') {
              setLoginPollTicks(0)
              setLogin(null)
              setChanNotice(login.channelId, t('loginDone'))
              await load()
            } else if (value.status === 'failed') {
              setLoginPollTicks(0)
              setLogin(null)
              // 登录失败的原因归到这个渠道的卡片里，别丢到页面顶部。
              failOf(login.channelId, t('loginFailed').replace('{reason}', value.error ?? ''))
            } else if (value.status === 'idle') {
              setLogin(null)
            } else {
              // 还在等：把最新的二维码 / 短码 / 链接同步上来。
              // 二维码是宿主异步下载的，第一次拿可能还是空的，所以每轮都取。
              setLogin(prev =>
                prev === null || prev.channelId !== login.channelId
                  ? prev
                  : {
                      ...prev,
                      loginUrl: value.loginUrl || prev.loginUrl,
                      userCode: value.userCode || prev.userCode,
                      qrImage: value.qrImage || prev.qrImage,
                    },
              )
            }
          } catch {
            /* 宿主暂时不可达，下一轮再试 */
          }
        }, loginPollGap)
        return () => {
          alive = false
          clearInterval(timer)
        }
      }, [login, loginPollGap, rpc, load, t, failOf])

      /**
       * 跑一个操作，错误按渠道归档。
       *
       * 传 channelId 就显示在那个卡片里；不传才回落到页面顶部。
       * 卡片类操作全都传，这样用户一眼看得出是哪一家出了问题。
       */
      const run = async (task, channelId) => {
        setBusy('on')
        // 有 channelId 就清那张卡片的提示；没有（全局操作）才动顶栏。
        if (typeof channelId === 'string') clearChanNotice(channelId)
        else setNotice('')
        setError('')
        if (typeof channelId === 'string') clearChanError(channelId)
        try {
          await task()
          await load()
          return true
        } catch (e) {
          failOf(channelId, e?.message ?? e)
          return false
        } finally {
          setBusy('')
        }
      }

      /* ── 云端账号（可选）──────────────────────────────────────────────
       *
       * 这个功能是**可选**的：没登录时这里什么也不做，插件照常能用。
       * 已登录时：
       *   · 本次 DSH 进程首次打开这一页，宿主会自己拉一次（前端不用管）
       *   · 手动「刷新云端账号」/「上传本地账号」走 cloudBusy，不占用 busy ——
       *     拉取要几秒，用 busy 会把整页所有按钮一起禁掉
       */
      const [cloudModal, setCloudModal] = useState(null)
      const [cloudBusy, setCloudBusy] = useState('')

      /** 云端操作统一入口：错误进顶栏，做完重取一次 channel.list。 */
      const cloudAction = async (kind, task) => {
        setCloudBusy(kind)
        setNotice('')
        setError('')
        try {
          await task()
          await load()
        } catch (e) {
          setError(t('cloudError').replace('{reason}', String(e?.message ?? e)))
        } finally {
          setCloudBusy('')
        }
      }

      const cloudLogout = () => cloudAction('logout', () => rpc('cloud.logout', {}))

      /** 手动刷新云端：把云端账号/时间拉到本地并清掉云端已删的残留。 */
      const cloudPull = () =>
        cloudAction('refresh', async () => {
          const value = (await rpc('cloud.pull', {})) ?? {}
          const summary = value?.summary ?? {}
          let added = 0
          let updated = 0
          let skipped = 0
          for (const k of Object.keys(summary)) {
            added += Number(summary[k]?.added ?? 0)
            updated += Number(summary[k]?.updated ?? 0)
            skipped += Number(summary[k]?.skipped ?? 0)
          }
          setNotice(
            added + updated + skipped > 0
              ? t('cloudPullOk')
                  .replace('{added}', String(added))
                  .replace('{updated}', String(updated))
                  .replace('{skipped}', String(skipped))
              : t('cloudPullDone'),
          )
        })

      /** 立即签到：只在云端登录后可用 —— 它是触发仓库里的 workflow，不是本地逻辑。 */
      const cloudCheckin = channel =>
        cloudAction('checkin', async () => {
          const value = (await rpc('cloud.dispatch', { channelId: channel.id })) ?? {}
          setChanNotice(channel.id, t('cloudCheckinSent').replace('{status}', String(value.status ?? 'queued')))
        })

      /**
       * 提交云端登录。
       *
       * 不用 run()：失败要留在弹窗里让用户改令牌，而不是关掉弹窗把错误
       * 甩到页面顶部 —— 那时用户根本不知道该改哪儿。
       */
      const submitCloudLogin = async () => {
        const modal = cloudModal
        if (modal === null) return
        const token = String(modal.token ?? '').trim()
        if (token === '') {
          setCloudModal({ ...modal, error: t('cloudNeedToken') })
          return
        }
        setCloudModal({ ...modal, sending: true, error: '' })
        try {
          const value = (await rpc('cloud.login', { token, repo: String(modal.repo ?? '').trim() })) ?? {}
          const created = value.created === true
          setCloudModal(null)
          setNotice(
            (created ? t('cloudLoginCreated') : t('cloudLoginOk'))
              .replace('{login}', String(value.login ?? ''))
              .replace('{repo}', String(value.repo ?? '')),
          )
          // 没有 workflow 权限时只提示，不拦住登录 —— 账号同步照样能用。
          if (value.hasWorkflow === false) setError(t('cloudNoWorkflow'))
          await load()
        } catch (e) {
          setCloudModal({ ...modal, sending: false, error: String(e?.message ?? e) })
        }
      }

      /**
       * ── 账号拖动排序 ──
       *
       * 顺序即「重试优先级」：服务端按行序落 priority，失败换账号时
       * 从第一行开始往下试。所以拖动排的是**重试顺序**，不是界面装饰。
       *
       * 用指针事件统一鼠标 / 触屏：原生 dragstart 在触屏上基本不触发，
       * 这套设置页在手机上也要能拖。
       */

      /**
       * 拖动中的实时状态存 ref（而不是只存 state）：
       *  1. moveDrag / endDrag 是在**当前这次渲染**里挂到 document 上的，
       *     它们捕获的是当时的 drag / overId；拖动中 setState 触发重渲染后，
       *     挂在 document 上的还是旧的那份闭包 —— 用 ref 读，永远拿最新的。
       *  2. beginDrag 用的 event.preventDefault() 和 listener 在同一次调用里，
       *     不需要重渲染。
       */
      const dragRef = useRef({ dragging: null, overId: '', overPos: '' })

      /** 开始拖动：记下起始行，并挂上 document 上的移动/松手监听。 */
      const beginDrag = (event, channel, account) => {
        // 按键拖动（鼠标只按左键）才启动，避免和点击按钮的手势冲突。
        if (event.button !== undefined && event.button !== 0) return
        const channelAccounts = Array.isArray(channel.accounts) ? channel.accounts : []
        if (channelAccounts.length < 2) return
        event.preventDefault()
        dragRef.current = { dragging: { channelId: channel.id, id: account.id }, overId: '' }
        setDrag({ channelId: channel.id, id: account.id })
        setOverId('')
        setOverPos('')
        if (dragListenersRef.current !== null) {
          // 理论上不会发生（松手时必摘），双保险。
          document.removeEventListener('pointermove', dragListenersRef.current.move)
          document.removeEventListener('pointerup', dragListenersRef.current.up)
        }
        dragListenersRef.current = {
          move: moveDrag,
          up: endDrag,
        }
        document.addEventListener('pointermove', moveDrag, { passive: false })
        document.addEventListener('pointerup', endDrag)
      }

      /** 移动中：算出手指下是哪一行、插在它上半还是下半，记到 ref，渲染走 state。 */
      const moveDrag = event => {
        const { dragging } = dragRef.current
        if (dragging === null) return
        const el = document.elementFromPoint(event.clientX, event.clientY)
        const row = el?.closest?.('[data-acct-id]')
        if (row === null) {
          dragRef.current.overId = ''
          setOverId('')
          setOverPos('')
          return
        }
        const over = row.getAttribute('data-acct-id')
        const next = over === dragging.id ? '' : over
        // 落点：指针在目标行上半 → 插在它之上；下半 → 插在它之下。
        // 用一条贯穿的插入线表示，不写文字，用户直接看线在哪就知道松手会落到哪。
        const rect = row.getBoundingClientRect()
        const pos = next === '' ? '' : event.clientY < rect.top + rect.height / 2 ? 'above' : 'below'
        dragRef.current.overId = next
        dragRef.current.overPos = pos
        setOverId(next)
        setOverPos(pos)
      }

      /** 松手：把新顺序落盘。没真正移动过就什么都不做。 */
      const endDrag = () => {
        const listeners = dragListenersRef.current
        dragListenersRef.current = null
        document.removeEventListener('pointermove', listeners?.move)
        document.removeEventListener('pointerup', listeners?.up)

        const { dragging, overId, overPos } = dragRef.current
        dragRef.current = { dragging: null, overId: '', overPos: '' }
        setDrag(null)
        setOverId('')
        setOverPos('')
        if (dragging === null || overId === '' || overId === dragging.id) return

        const channel = (data?.channels ?? []).find(c => c.id === dragging.channelId)
        const accounts = Array.isArray(channel?.accounts) ? channel.accounts : []
        const from = accounts.findIndex(a => a.id === dragging.id)
        const to = accounts.findIndex(a => a.id === overId)
        if (from < 0 || to < 0) return

        // 把拖动的行从原位置拔出来，插到目标行上/下。
        // overPos 决定插在目标之前（above）还是之后（below）——
        // 松手时手指在目标行的上半还是下半，和插入线显示的一致。
        const ids = accounts.map(a => a.id)
        const [moved] = ids.splice(from, 1)
        // 移除后目标下标可能前移一位（被拔走的那一行在目标之前），先校正。
        const insertAt = (to - (from < to ? 1 : 0)) + (overPos === 'below' ? 1 : 0)
        ids.splice(insertAt, 0, moved)

        run(
          () => rpc('account.reorder', { channelId: dragging.channelId, accountIds: ids }),
          dragging.channelId,
        ).then(ok => {
          // 只有真落盘成功才说成功 —— 失败时 run 已经把原因写进卡片了，
          // 这里再补一句「已保存」会把报错盖掉，用户以为改好了。
          if (ok === true) setChanNotice(dragging.channelId, t('reorderOk'))
        })
      }

      if (!available) {
        return h('div', { className: 'am_wrap' }, h('p', { className: 'am_note' }, t('noTransport')))
      }

      const channels = data?.channels ?? []
      // 参与云端同步的渠道（宿主给的，前端不自己写死 id）。
      const cloudChannelIds = Array.isArray(data?.cloud?.channels) ? data.cloud.channels : []
      // 无签到接口的渠道（WorkBuddy 国际版）不显示「立即签到」按钮
      const cloudNoCheckinIds = Array.isArray(data?.cloud?.noCheckinChannels) ? data.cloud.noCheckinChannels : []
      const cloudOn = data?.cloud?.configured === true
      // 预设渠道已在宿主首次启动时写进 store，这里只用于「补回被删掉的预设」。
      const presets = data?.presets ?? []
      const taken = new Set(channels.map(c => c.id))
      const templates = presets.filter(p => !taken.has(p.id))

      /**
       * 渠道分两栏：福利渠道（每日签到领福利）/ 充值渠道。
       * 分组来自宿主（channel.group），前端不自作主张；空组不渲染。
       */
      // 新宿主的 channel.list 一定带 group 字段。一个都没有 ⇒ 宿主是旧进程，
      // 页面刷新只换了前端，后端还是老的 —— 这时候分组/余额自然不工作。
      const staleHost = channels.length > 0 && channels.every(channel => channel.group === undefined)

      const groups = [
        { key: 'welfare', label: t('groupWelfare') },
        { key: 'topup', label: t('groupTopup') },
      ]
        .map(group => ({
          ...group,
          rows: channels.filter(channel => (channel.group ?? 'topup') === group.key),
        }))
        .filter(group => group.rows.length > 0)

      return h(
        'div',
        { className: 'am_wrap' },
        h(
          'div',
          { className: 'am_head' },
          h('h3', null, t('title')),
          h('span', { className: 'am_note' }, t('count').replace('{n}', String(channels.length))),
        ),
        /**
         * ── 云端账号（可选）──
         *
         * 放在最上面但压得很淡：它是个可选功能，不登录什么都不影响。
         * 已登录时显示仓库、上次拉取/上传时间，以及三个手动动作。
         */
        (() => {
          const c = data?.cloud ?? null
          const configured = c?.configured === true
          const owner = typeof c?.owner === 'string' ? c.owner : ''
          const repo = typeof c?.repo === 'string' ? c.repo : ''
          const lastSync = Number(c?.lastSync ?? 0)
          const lastPush = Number(c?.lastPush ?? 0)
          const lastError = typeof c?.lastError === 'string' ? c.lastError : ''
          const stamp = ms => {
            if (!(ms > 0)) return ''
            try {
              return new Date(ms).toLocaleString('zh-CN', { hour12: false })
            } catch {
              return ''
            }
          }
          const when = [
            lastSync > 0 ? t('cloudLastSync').replace('{t}', stamp(lastSync)) : '',
            lastPush > 0 ? t('cloudLastPush').replace('{t}', stamp(lastPush)) : '',
          ]
            .filter(text => text !== '')
            .join(' · ')
          const working = busy !== '' || cloudBusy !== ''
          return h(
            'div',
            { className: 'am_cloud' },
            h(
              'div',
              { className: 'am_cloudhead' },
              h('span', { className: 'am_cloudtitle am_grow' }, t('cloudTitle')),
              configured
                ? h('span', { className: 'am_badge ok' }, `${owner}/${repo}`)
                : h('span', { className: 'am_badge' }, t('cloudOffTag')),
            ),
            h(
              'p',
              { className: 'am_note' },
              configured
                ? `${t('cloudOnHint')}${when !== '' ? ` ${when}` : ` ${t('cloudNever')}`}`
                : t('cloudOff'),
            ),
            h(
              'div',
              { className: 'am_cloudrow' },
              configured
                ? h(
                    'div',
                    { className: 'am_cloudbtns' },
                    h(
                      'button',
                      {
                        className: 'am_btn xs',
                        disabled: working,
                        onClick: () => void cloudPull(),
                      },
                      t('cloudRefresh'),
                    ),
                    h(
                      'button',
                      {
                        className: 'am_btn xs',
                        disabled: working,
                        onClick: () => void cloudLogout(),
                      },
                      t('cloudLogout'),
                    ),
                  )
                : h(
                    'button',
                    {
                      className: 'am_btn primary',
                      disabled: working,
                      onClick: () => setCloudModal({ token: '', repo: '', sending: false, error: '' }),
                    },
                    t('cloudLogin'),
                  ),
            ),
            configured && lastError !== ''
              ? h('p', { className: 'am_err' }, t('cloudError').replace('{reason}', lastError))
              : null,
          )
        })(),

        // ── 自动刷新状态条 ──
        (() => {
          const r = data?.refresh
          const lastDate = typeof r?.lastDate === 'string' ? r.lastDate : ''
          const failedCount = Number(r?.failed ?? 0)
          const lastText =
            lastDate === '' ? t('refreshNever') : t('refreshLast').replace('{d}', lastDate)
          return h(
            'div',
            { className: 'am_refreshbar' },
            h('span', { className: 'am_note am_grow' }, lastText),
            failedCount > 0
              ? h(
                  'span',
                  { className: 'am_badge warn' },
                  t('refreshFailed').replace('{n}', String(failedCount)),
                )
              : null,
            h(
              'button',
              {
                className: 'am_btn xs',
                disabled: busy !== '',
                onClick: () =>
                  run(async () => {
                    // rpc() 内部已经把 {ok,value} 解包成 value 了，
                    // 这里再读 res.ok 永远是 undefined —— 之前那样写会让
                    // 按钮每次点都抛「refresh failed」，其实请求是成功的。
                    const v = (await rpc('model.refreshAll', {})) ?? {}
                    setNotice(
                      (v.failed ?? []).length > 0
                        ? `${t('refreshDone')
                            .replace('{n}', String(v.okCount ?? 0))
                            .replace('{c}', String(v.changedCount ?? 0))} · ${t('refreshFailed').replace('{n}', String((v.failed ?? []).length))}`
                        : t('refreshDone')
                            .replace('{n}', String(v.okCount ?? 0))
                            .replace('{c}', String(v.changedCount ?? 0)),
                    )
                  }),
              },
              t('refreshAllBtn'),
            ),
          )
        })(),

        /**
         * ── 总览区 ──
         *
         * 两块：今日已领 / 剩余合计。每块的「详情」都是就地展开的列表，
         * 默认收起（渠道多的时候摊开会让首屏全被列表占满）。
         *
         * 数据同源于 credits.summary，所以两块共用一个 summary 状态和
         * 一个刷新按钮 —— 分成两次请求只会让等待翻倍。
         */
        (() => {
          const today = summary?.today ?? null
          const byChannel = today?.byChannel ?? {}
          const todayRows = Object.entries(byChannel)
            .map(([channelId, amount]) => {
              const found = channels.find(c => c.id === channelId)
              return { channelId, name: found?.name ?? channelId, amount }
            })
            .sort((a, b) => b.amount - a.amount)
          const todayTotal = todayRows.reduce((sum, row) => sum + row.amount, 0)

          const units = Array.isArray(summary?.byUnit) ? summary.byUnit : []
          const balanceTotal = units.reduce((sum, u) => sum + u.total, 0)
          const balanceUnit = units.length === 1 ? units[0].unit : ''
          const balanceRows = (summary?.rows ?? [])
            .filter(row => row.remaining !== null && row.remaining !== undefined)
            .sort((a, b) => b.remaining - a.remaining)

          /**
           * 一行「标签 + 大数字 + 详情开关」。
           *
           * 数字用 tabular-nums：余额跳动时宽度不变，不会把旁边的按钮推来推去。
           */
          const pair = (label, valueText, open, onToggle, hint) =>
            h(
              'div',
              { className: 'am_ovrow' },
              h('span', { className: 'am_ovlabel' }, label),
              h('b', { className: 'am_ovnum', title: hint }, valueText),
              h(
                'button',
                {
                  className: 'am_btn xs',
                  disabled: summaryBusy === true,
                  onClick: onToggle,
                },
                open ? t('ovHide') : t('ovDetail'),
              ),
            )

          return h(
            'div',
            { className: 'am_overview' },
            // 标题行：一眼看出这些数字是「全部渠道」的总和。
            h(
              'div',
              { className: 'am_ovhead' },
              h('span', { className: 'am_grow' }, t('ovTitle')),
              summaryBusy === true
                ? h('span', { className: 'am_note' }, t('ovLoading'))
                : h(
                    'button',
                    {
                      className: 'am_btn xs',
                      disabled: bulkBusy === true || summaryBusy === true,
                      onClick: () => void loadSummary(),
                    },
                    t('ovRefresh'),
                  ),
            ),

            // ① 今日已领
            pair(
              t('ovToday'),
              summary === null ? '—' : `${todayTotal}${balanceUnit === '' ? ' 积分' : ` ${balanceUnit}`}`,
              openToday,
              () => setOpenToday(v => !v),
              t('ovTodayHint'),
            ),
            openToday === true
              ? todayRows.length === 0
                ? h('p', { className: 'am_note am_ovlist' }, t('ovTodayEmpty'))
                : h(
                    'div',
                    { className: 'am_ovlist' },
                    todayRows.map(row =>
                      h(
                        'div',
                        { className: 'am_ovitem', key: row.channelId },
                        h('span', { className: 'am_grow' }, row.name),
                        h('b', { className: 'am_ovitemnum' }, `+${row.amount}`),
                      ),
                    ),
                  )
              : null,

            // ② 剩余合计
            pair(
              t('ovBalance'),
              summary === null
                ? '—'
                : units.length === 0
                  ? t('ovBalanceNone')
                  : units.length === 1
                    ? `${balanceTotal} ${units[0].unit}`
                    : // 单位不一致时不做跨单位加总，分别列出来。
                      units.map(u => `${u.total} ${u.unit}`).join(' + '),
              openBalance,
              () => setOpenBalance(v => !v),
              t('ovBalanceHint'),
            ),
            openBalance === true
              ? balanceRows.length === 0
                ? h('p', { className: 'am_note am_ovlist' }, t('ovBalanceEmpty'))
                : h(
                    'div',
                    { className: 'am_ovlist' },
                    balanceRows.map(row =>
                      h(
                        'div',
                        { className: 'am_ovitem', key: row.channelId },
                        h('span', { className: 'am_grow' }, row.channelName),
                        h(
                          'b',
                          { className: 'am_ovitemnum' },
                          `${row.remaining}${row.unit === '' ? '' : ` ${row.unit}`}`,
                        ),
                      ),
                    ),
                  )
              : null,

            // ③ 可用积分（口径同模型选择器：只算能正常对话的账号）
            (() => {
              const usable = summary?.usableRow ?? null
              const usableTotal = usable?.total ?? null
              const uUnit = usable?.unit ?? ''
              return h('div', null, [
                pair(
                  t('ovUsable'),
                  summary === null || usableTotal === null
                    ? '—'
                    : `${usableTotal}${uUnit === '' ? ' 积分' : ` ${uUnit}`}`,
                  openUsable,
                  () => setOpenUsable(v => !v),
                  t('ovUsableHint'),
                ),
                openUsable === true
                  ? usable === null || usable.rows.length === 0
                    ? h('p', { className: 'am_note am_ovlist' }, t('ovUsableEmpty'))
                    : h(
                        'div',
                        { className: 'am_ovlist' },
                        usable.rows.map(row =>
                          h(
                            'div',
                            { className: 'am_ovitem', key: row.channelId },
                            h('span', { className: 'am_grow' }, `${row.channelName} · ${row.count} 账号`),
                            h(
                              'b',
                              { className: 'am_ovitemnum' },
                              `${row.total}${row.unit === '' ? '' : ` ${row.unit}`}`,
                            ),
                          ),
                        ),
                      )
                  : null,
              ])
            })(),

            // ④ 一键签到
            h(
              'div',
              { className: 'am_ovrow' },
              h('span', { className: 'am_grow' }, t('ovCheckinHint')),
              h(
                'button',
                {
                  className: 'am_btn primary',
                  disabled: bulkBusy === true || busy !== '',
                  onClick: () => void claimAll(),
                },
                bulkBusy === true ? t('ovCheckinDoing') : t('ovCheckinAll'),
              ),
            ),
            bulk !== null
              ? h(
                  'p',
                  { className: 'am_note' },
                  bulk.failed.length > 0
                    ? t('ovCheckinResult')
                        .replace('{n}', String(bulk.totalClaimed))
                        .replace('{c}', String(bulk.claimedCount))
                        .replace('{f}', String(bulk.failed.length))
                    : t('ovCheckinResultOk')
                        .replace('{n}', String(bulk.totalClaimed))
                        .replace('{c}', String(bulk.claimedCount)),
                )
              : null,
            summaryError !== '' ? h('p', { className: 'am_err' }, summaryError) : null,
          )
        })(),

        staleHost === true ? h('p', { className: 'am_err' }, t('staleHost')) : null,
        error !== '' ? h('p', { className: 'am_err' }, error) : null,
        notice !== '' ? h('p', { className: 'am_ok' }, notice) : null,

        channels.length === 0 && draft === null ? h('p', { className: 'am_note' }, t('empty')) : null,

        groups.map(group =>
          h(
            'div',
            { className: 'am_group', key: group.key },
            h(
              'div',
              { className: 'am_grouphead' },
              h('span', { className: 'am_grouptitle' }, group.label),
              h('span', { className: 'am_groupcount' }, String(group.rows.length)),
            ),
            group.rows.map(channel =>
          h(
            'div',
            { className: `am_card${channel.enabled === false ? ' am_card_off' : ''}`, key: channel.id },
            h(
              'div',
              { className: 'am_row' },
              h(
                'span',
                {
                  className: 'am_dot',
                  style: { background: channel.accent ?? '#8A8A8A' },
                  'aria-hidden': 'true',
                },
              ),
              h('b', { className: 'am_grow' }, channel.name),
              channel.org !== '' ? h('span', { className: 'am_note' }, channel.org) : null,
              h('span', { className: 'am_id' }, channel.id),
              channel.native === true
                ? h('span', { className: 'am_badge ok' }, t('badgeNative'))
                : h('span', { className: 'am_badge' }, t('badgeProtocol')),
              channel.registered !== true ? h('span', { className: 'am_badge' }, t('notRegistered')) : null,
              typeof channel.refreshError === 'string' && channel.refreshError !== ''
                ? h(
                    'span',
                    { className: 'am_badge warn', title: channel.refreshError },
                    t('refreshErrTag'),
                  )
                : null,
              /**
               * 恢复时间原则上跟着**账号**走（见下面账号行里的 badge）。
               *
               * 但匿名渠道（opencode 这类）压根没有账号行，状态只能挂在
               * 渠道上。所以这里只兜这一种情况：**没有账号时**才在卡片头
               * 显示。有账号就一律交给账号行，避免「一个账号被封，整张卡
               * 都像废了」。
               */
              channel.accounts.length === 0
                ? (() => {
                    const until = Number(channel.quotaUntil ?? 0)
                    if (!Number.isFinite(until) || until <= Date.now()) return null
                    // 匿名渠道同样要说清是「今日限额」还是「账号受限」。
                    const restricted = channel.quotaReason === 'restricted'
                    const offsetMin = data?.refresh?.offsetMin
                    const at = formatRestoreAt(until, offsetMin)
                    const hours = Math.max(1, Math.round((until - Date.now()) / 3600000))
                    const title = restricted ? t('quotaRestrictedHint') : t('quotaDailyHint')
                    if (at === '') {
                      const approx = t(restricted ? 'quotaRestrictedHours' : 'quotaDailyHours').replace(
                        '{h}',
                        String(hours),
                      )
                      return h('span', { className: 'am_badge warn', title }, approx)
                    }
                    const label = t(restricted ? 'quotaRestrictedAt' : 'quotaDailyAt').replace('{t}', at)
                    return h('span', { className: 'am_badge warn', title }, label)
                  })()
                : null,
              (channel.selectable ?? 0) === 0 && channel.registered === true
                ? h('span', { className: 'am_badge' }, t('noAccountHint'))
                : null,
            ),
            /**
             * 地址行：左边 URL，右边渠道开关。
             *
             * 开关原来塞在头部那一堆 badge 里（账号数/协议/状态…），挤成一片
             * 不好看也不好找。挪到地址行：这行本来只有一行灰字、右边全空着，
             * 放个开关正好，各卡片之间的位置也一致。
             */
            h(
              'div',
              { className: 'am_row' },
              h('span', { className: 'am_note am_grow' }, channel.baseUrl),
              channel.enabled === false
                ? h('span', { className: 'am_offtag', title: t('chanOffHint') }, t('chanOffTag'))
                : null,
              h(
                'label',
                {
                  className: `am_switch${channel.enabled === false ? '' : ' am_switch_on'}`,
                  title: channel.enabled === false ? t('chanOffHint') : t('chanOnHint'),
                  // 点开关不该触发卡片的其它行为。
                  onClick: e => e.stopPropagation(),
                },
                h('input', {
                  type: 'checkbox',
                  checked: channel.enabled !== false,
                  disabled: busy !== '',
                  onChange: e =>
                    run(
                      () => rpc('channel.toggle', { id: channel.id, enabled: e.target.checked }),
                      channel.id,
                    ),
                }),
                h('span', { className: 'am_knob' }),
              ),
            ),
            // 这个渠道自己的错误。放在卡片里，别让用户去页面顶部找。
            (chanErrors[channel.id] ?? '') !== ''
              ? h(
                  'div',
                  { className: 'am_chanerr' },
                  h('span', { className: 'am_chanerr_text' }, chanErrors[channel.id]),
                  h(
                    'button',
                    {
                      className: 'am_chanerr_close',
                      title: t('dismiss'),
                      onClick: () => clearChanError(channel.id),
                    },
                    '×',
                  ),
                )
              : null,
            /**
             * 这个渠道自己的操作结果（领积分成功、登录完成、拉到模型…）。
             *
             * 以前这类提示走页面顶部的全局 notice —— 用户点了卡片里的按钮，
             * 结果跑到顶上去了，得往上翻才看得到。现在归到卡片内，几秒后
             * 自动消失（见 setChanNotice）。
             */
            (notices[channel.id] ?? '') !== ''
              ? h('p', { className: 'am_chanok' }, notices[channel.id])
              : null,
            // ── 模型清单：可展开，逐个开关 ──
            (() => {
              const rows = Array.isArray(channel.modelRows) ? channel.modelRows : []
              if (rows.length === 0) return null
              const open = openModels[channel.id] === true
              const onCount = rows.filter(r => r.enabled !== false).length
              const visionCount = rows.filter(r => r.vision === true).length
              const summary = t('modelsSummary')
                .replace('{on}', String(onCount))
                .replace('{all}', String(rows.length))
                .replace('{vision}', String(visionCount))
              return h(
                'div',
                { className: 'am_models' },
                h(
                  'div',
                  { className: 'am_row am_sumrow' },
                  h(
                    'span',
                    { className: 'am_note am_grow' },
                    `${t('modelsToggle')} · ${summary}`,
                  ),
                  h(
                    'button',
                    {
                      className: 'am_btn xs',
                      onClick: () =>
                        setOpenModels(prev => ({ ...prev, [channel.id]: prev[channel.id] !== true })),
                    },
                    open ? t('modelsHide') : t('modelsShow'),
                  ),
                ),
                open
                  ? h(
                      'div',
                      { className: 'am_modellist' },
                      rows.map(row =>
                        h(
                          'div',
                          { className: 'am_modelrow', key: row.id },
                          h('span', { className: `am_dot${row.enabled === false ? ' off' : ''}` }),
                          h(
                            'span',
                            { className: `am_modelname${row.enabled === false ? ' off' : ''}`, title: row.id },
                            row.label,
                          ),
                          row.costText !== ''
                            ? h(
                                'span',
                                {
                                  className: `am_cost${row.costText === '免费' ? ' free' : ''}`,
                                },
                                row.costText,
                              )
                            : null,
                          row.vision === true
                            ? h(
                                'span',
                                { className: 'am_eye', title: t('modelVision') },
                                // 跟 dsh-vision-router 输入框那个眼睛用同一个字符、
                                // 同一套盒子规格（14×14、13px、line-height:1），
                                // 这样两处看起来是同一只眼睛。
                                // U+FE0E 是文字型变体选择符：让这个 emoji 按文字渲染、跟字色。
                                // CSS 的 grayscale 是第二道保险（部分安卓字体忽略 FE0E）。
                                h(
                                  'span',
                                  { className: 'am_eye_icon', 'aria-hidden': 'true' },
                                  '\u{1F441}\uFE0E',
                                ),
                              )
                            : null,
                          h(
                            'button',
                            {
                              className: 'am_btn xs',
                              disabled: busy !== '',
                              onClick: () =>
                                run(
                                  () =>
                                    rpc('model.toggle', {
                                      channelId: channel.id,
                                      modelId: row.id,
                                      enabled: row.enabled === false,
                                    }),
                                  channel.id,
                                ),
                            },
                            row.enabled === false ? t('modelDisabledOff') : t('modelEnabled'),
                          ),
                        ),
                      ),
                    )
                  : null,
              )
            })(),
            /**
             * 合计积分 + 「查询余额」。
             *
             * 位置在「模型清单 · N/N 启用」那一行**下面**：先看整体规模
             * （多少个模型、几个视觉），再看这个渠道一共多少积分。
             * 两行都属于概览，且都不该压在一长串账号列表的尾巴上。
             */
            /**
             * 概览行：账号数（最左） ······ 合计积分 + 查询余额（靠右）。
             *
             *     [1 个账号]  ······弹性空隙······  [合计 287.95 积分] [查询余额]
             *
             * 左侧只放「这一家登了几个号」这一个事实，右侧才是跟钱有关的
             * 两个元素（合计数 + 刷新按钮）—— 它们是一组，必须挨着。
             * 用 `am_grow` 撑开中间，左右各归各位。
             *
             * 另外：账号数**始终显示**（即使渠道没有余额能力），它跟余额无关。
             * 之前整块裹在 balance 判断里，于是 buddy / workbuddy 这类
             * 没有余额接口的渠道根本看不到账号数。
             */
            (() => {
              const list = Array.isArray(channel.accounts) ? channel.accounts : []
              const hasBalance = channel.features?.balance === true
              // 既没账号也没余额能力 → 整行没有内容可放。
              if (list.length === 0 && hasBalance !== true) return null

              const sub = hasBalance === true ? subtotalOf(channel) : null
              const querying = creditBusy[channel.id] === true
              const on = list.filter(a => a.enabled !== false).length
              const all = list.length

              return h(
                'div',
                { className: 'am_row am_sumrow' },
                // ── 左：账号数 ──
                all > 0
                  ? h(
                      'span',
                      {
                        className: `am_count${on === 0 ? ' off' : ''}`,
                        // 悬停给出完整口径，省得猜那个 1/2 是什么。
                        title: t('accountCountTitle')
                          .replace('{on}', String(on))
                          .replace('{all}', String(all)),
                      },
                      on === all
                        ? t('accountCount').replace('{n}', String(all))
                        : t('accountCountMixed').replace('{on}', String(on)).replace('{all}', String(all)),
                    )
                  : null,
                // ── 中间：弹性空隙，把右侧那一组顶到最右 ──
                h('span', { className: 'am_grow' }),
                // ── 右：合计积分 + 查询余额，包成一组，不会被拆到两行 ──
                hasBalance === true
                  ? h(
                      'span',
                      { className: 'am_sumright' },
                      h(
                        'span',
                        { className: `am_sum${sub === null ? ' none' : ''}` },
                        sub === null
                          ? t('subtotalEmpty')
                          : t('subtotal').replace('{sum}', sub.text),
                      ),
                      // 「几个账号查到了余额」：只在两者不一致时才有意义。
                      sub !== null && sub.count !== sub.total
                        ? h('span', { className: 'am_note' }, `（${sub.count}/${sub.total}）`)
                        : null,
                      h(
                        'button',
                        {
                          className: 'am_btn xs',
                          disabled: busy !== '' || querying,
                          onClick: () => queryChannel(channel),
                        },
                        querying ? t('balanceLoading') : t('queryBalance'),
                      ),
                    )
                  : null,
              )
            })(),
            channel.accounts.length === 0
              ? h('p', { className: 'am_note' }, t('noAccount'))
              : [
                  /**
                   * 常驻可见的拖动提醒：不写一句提示，用户根本不知道
                   * 这一串账号能拖动排序。放在列表最前，作为一条轻量
                   * 说明行，而不是悬停才冒出来的 tooltip。
                   */
                  channel.accounts.length >= 2
                    ? h('p', { className: 'am_note am_dragnote', key: 'drag-note' }, t('reorderHint'))
                    : null,
                  ...channel.accounts.map((account, acctIndex) => {
                  const row = creditRow(channel.id, account.id)
                  const sum = money(row?.remaining, row?.unit ?? channel.features?.unit)
                  // skipped（已停用的账号）不算失败 —— 那是用户主动关掉的，
                  // 显示成红字报错只会让人以为渠道坏了。
                  const failed =
                    row !== null &&
                    row.error !== '' &&
                    row.error !== undefined &&
                    row.skipped !== true
                  const busyRow = creditBusy[channel.id] === true
                  // 插入线：拖动中手指悬停的目标行，按落点（上/下）显示贯穿线。
                  const isDragging = drag?.id === account.id
                  const isOver = overId === account.id
                  const insertCls =
                    isDragging === false && isOver === true
                      ? overPos === 'above'
                        ? ' insert-above'
                        : overPos === 'below'
                          ? ' insert-below'
                          : ''
                      : ''
                  return h(
                    'div',
                    {
                      className:
                        'am_acct' +
                        (isDragging ? ' dragging' : '') +
                        (isOver ? ' dragover' : '') +
                        (acctIndex === 0 ? ' first' : '') +
                        insertCls,
                      // data-acct-id：拖动移动时用 elementFromPoint 命中这一行，
                      // 拿 id 算插入点。用 DOM 属性而不是 React state，
                      // 是因为拖动期间行会随重渲染变化，但 DOM 查询要的是「现在屏幕上这行」。
                      'data-acct-id': account.id,
                      key: account.id,
                    },
                    h(
                      'div',
                      { className: 'am_acctline' },
                      /**
                       * 拖动手柄：整行都可点的按钮，唯独这里不参与，
                       * 所以放在最左，用单独的手柄区隔「拖动」和「点按」。
                       *
                       * 账号少于两个时不渲染 —— 只有一个账号没有顺序可调，
                       * 留个手柄反而让人以为能拖。
                       */
                      channel.accounts.length >= 2
                        ? h(
                            'span',
                            {
                              className: 'am_drag',
                              title: t('reorderHint'),
                              'aria-label': t('reorderHint'),
                              onPointerDown: event => beginDrag(event, channel, account),
                            },
                            // 三条横杠（≡ 式拖动手柄）：比六个点更常见、
                            // 一眼就联想到「可拖动排序」。用 inline SVG，
                            // 跟随 currentColor，深浅主题都自适应。
                            h(
                              'svg',
                              {
                                width: 12,
                                height: 12,
                                viewBox: '0 0 12 12',
                                fill: 'currentColor',
                                'aria-hidden': 'true',
                              },
                              h('rect', { x: 1, y: 2, width: 10, height: 1.4, rx: 0.7 }),
                              h('rect', { x: 1, y: 5.3, width: 10, height: 1.4, rx: 0.7 }),
                              h('rect', { x: 1, y: 8.6, width: 10, height: 1.4, rx: 0.7 }),
                            ),
                          )
                        : null,
                      h(
                        'span',
                        {
                          className: `am_acctname${account.enabled === true ? '' : ' off'}`,
                          title: account.nickname,
                        },
                        account.nickname,
                      ),
                      /**
                       * 凭证到期提示 —— 所有渠道通用，**一直显示**。
                       *
                       * 数据来自 account.credits 的 expiresAt（后端统一解析
                       * expires_at / JWT.exp）。三种表现：
                       *   · 已过期       → 红底「凭证过期」
                       *   · 3 天内到期   → 黄底「到期 11-14」
                       *   · 还早         → 灰底「到期 11-27」
                       * 凭证里没有时间信息（lobsterai / loomy / zcode）则不显示。
                       */
                      (() => {
                        /**
                         * 把各种到期写法统一成毫秒时间戳：
                         * 秒级（<1e12）、毫秒级（>=1e12）直接数字；数字字符串；
                         * 空串 / 非法 → null。日期字符串（ISO 等）走 Date.parse。
                         */
                        const toMs = v => {
                          if (v === undefined || v === null || v === '') return null
                          const n = typeof v === 'number' ? v : Number(String(v).trim())
                          // 0 / 负数 / NaN：凭证里没有到期时间信息（如 loomy / lobsterai / zcode），
                          // 不得当“年份 0”（Date.parse("0")=2000-01-01）误判成已过期。
                          if (!Number.isFinite(n) || n <= 0) return null
                          if (n < 1e12) return n * 1000
                          return n
                        }
                        const now = Date.now()
                        const fmt = ms => new Date(ms).toLocaleString('zh-CN', { hour12: false })
                        const badges = []
                        // ── 凭证到期（红字「凭证过期」只由它触发，语义独立）──
                        const credExpiry = toMs(row?.expiresAt)
                        if (credExpiry !== null) {
                          const title = t('expiredAt').replace('{time}', fmt(credExpiry))
                          if (credExpiry <= now) {
                            badges.push(h('span', { className: 'am_badge warn', title }, t('expiredBadge')))
                          } else {
                            const soon = credExpiry - now <= 3 * 24 * 60 * 60 * 1000
                            badges.push(
                              h(
                                'span',
                                { className: soon ? 'am_badge warn' : 'am_badge', title },
                                t('expiresAtLabel').replace('{time}', formatShortDate(credExpiry)),
                              ),
                            )
                          }
                        }
                        // ── 积分包到期（单独补充，不冒充凭证过期）──
                        // 取**最早还生效**的积分包到期；已结束的包不算「过期」，
                        // 只说明那份包用完了，账号仍可用，不标红。
                        let pkgExpiry = null
                        for (const p of row?.packages ?? []) {
                          const m = toMs(p?.expiresAt)
                          if (Number.isFinite(m) && m > 0 && m > now && (pkgExpiry === null || m < pkgExpiry)) pkgExpiry = m
                        }
                        if (pkgExpiry !== null) {
                          const title = credExpiry !== null
                            ? t('bothExpiryHint')
                                .replace('{pkg}', fmt(pkgExpiry))
                                .replace('{cred}', fmt(credExpiry))
                            : t('pkgExpiryHint').replace('{time}', fmt(pkgExpiry))
                          badges.push(
                            h(
                              'span',
                              { className: 'am_badge', title },
                              t('pkgExpiresLabel').replace('{time}', formatShortDate(pkgExpiry)),
                            ),
                          )
                        }
                        return badges.length > 0 ? h('span', { className: 'am_badges' }, badges) : null
                      })(),
                      /**
                       * 这个账号为什么用不了 + 什么时候恢复 —— 跟着账号走，
                       * 不跟着渠道走。
                       *
                       * A 账号被上游限制、B 账号还好，是很常见的情况；把恢复
                       * 时间标在卡片头上，用户会以为整个渠道都不能用，点进去
                       * 发现 B 好好的，只会觉得插件在瞎报。
                       *
                       * 说清「哪一种」再报时间：每日限额到点自动好，账号受限
                       * 往往要人工处理，混成一句「恢复」会让人白等。
                       * 时刻按 offsetMin 换算成用户时区，别拿容器 UTC 顶上去。
                       */
                      (() => {
                        const until = Number(account.quotaUntil ?? 0)
                        if (!Number.isFinite(until) || until <= Date.now()) return null
                        const restricted = account.quotaReason === 'restricted'
                        const offsetMin = data?.refresh?.offsetMin
                        const at = formatRestoreAt(until, offsetMin)
                        const hours = Math.max(1, Math.round((until - Date.now()) / 3600000))
                        // 长按提示说清怎么处理；徽标本身只放短句。
                        const title = restricted ? t('quotaRestrictedHint') : t('quotaDailyHint')
                        if (at === '') {
                          // 换算失败就退回小时数，至少还能用。
                          const approx = t(restricted ? 'quotaRestrictedHours' : 'quotaDailyHours').replace(
                            '{h}',
                            String(hours),
                          )
                          return h('span', { className: 'am_badge warn', title }, approx)
                        }
                        const label = t(restricted ? 'quotaRestrictedAt' : 'quotaDailyAt').replace('{t}', at)
                        return h('span', { className: 'am_badge warn', title }, label)
                      })(),
                      // 余额这里只放**短文本**：数字，或者一个「—」。
                      // 错误原因绝不能进这一行 —— 长句子会把右边的按钮顶出屏幕，
                      // 逼出左右滚动。原因放到下面单独一行。
                      channel.features?.balance === true
                        ? h(
                            'span',
                            {
                              className: `am_money${failed ? ' err' : sum !== null ? ' ok' : ' none'}`,
                              title: failed
                                ? String(row.error)
                                : (typeof row?.note === 'string' && row.note !== '')
                                  ? row.note
                                  : sum ?? t('balanceUnsupported'),
                            },
                            failed ? '—' : sum ?? (busyRow ? t('balanceLoading') : '—'),
                          )
                        : null,
                      // 「领积分」按钮：独立能力，独立显隐。
                      channel.features?.claim === true
                        ? (() => {
                            const st = checkins[channel.id]?.[account.id] ?? null
                            const done = st?.checkedInToday === true
                            /**
                             * 三种状态，不是两种。
                             *
                             * 以前只看 checkedInToday 这个布尔值，于是：
                             *   · 已领   → 「今日已签」
                             *   · 其他   → 「领积分」
                             *
                             * 但 Qoder 系多了一种「活动还没刷新」（每日 10:00
                             * UTC+8 才放新的一轮）。那时代码返回的是
                             * `checkedInToday: false` + 一句 note，前端一律
                             * 显示「领积分」—— 点了才发现领不了，而原因
                             * （note）根本没渲染出来。
                             *
                             * 现在把「今天确实领不了」单列一档：按钮置灰、
                             * 文案换成「未到刷新时间」，note 挂在 title 上。
                             */
                            /**
                             * 四种状态：
                             *   done      —— 今天已经领了（或今天这一轮已处理完）
                             *   waiting   —— 还没到开放时刻，显示「X 小时后可领」
                             *   claimable —— 现在能领，显示「领积分」
                             *   其余      —— 上游没给状态，也按「领积分」处理
                             *
                             * waiting 的时间戳来自后端 `nextClaimAt`
                             * （Qoder 的活动按 UTC+8 每天 10:00 放新一轮）。
                             * 界面每秒重算一次剩余时长，到点自动变成可领 ——
                             * 用户挂着页面不动也能看到按钮亮起来。
                             */
                            const nextAt = Number(st?.nextClaimAt ?? 0)
                            const waiting =
                              done !== true && Number.isFinite(nextAt) && nextAt > nowTick
                            const label = done
                              ? t('checkinDone')
                              : waiting
                                ? formatCountdown(nextAt - nowTick)
                                : t('claimBtn')
                            return h(
                              'button',
                              {
                                className: 'am_btn xs',
                                disabled: busy !== '' || busyRow || done || waiting,
                                onClick: () => claimFor(channel, account),
                                title: waiting
                                  ? t('nextClaimAt').replace('{time}', formatClock(nextAt))
                                  : done && st?.streakDays > 0
                                    ? t('streak').replace('{n}', String(st.streakDays))
                                    : t('claimBtn'),
                              },
                              label,
                            )
                          })()
                        : null,
                      h(
                        'button',
                        {
                          className: 'am_btn xs',
                          disabled: busy !== '',
                          onClick: () =>
                            run(
                              () =>
                                rpc('account.toggle', {
                                  accountId: account.id,
                                  enabled: account.enabled !== true,
                                }),
                              channel.id,
                            ),
                        },
                        account.enabled ? t('disable') : t('enable'),
                      ),
                      /**
                       * 复制这个账号的凭证。
                       *
                       * 放在「移除」前面：复制是只读操作，移除是破坏性的，
                       * 破坏性的那个永远排最右，手指滑过去不容易误触。
                       */
                      h(
                        'button',
                        {
                          className: 'am_btn xs',
                          disabled: busy !== '',
                          title: t('copyCred'),
                          onClick: () => copyCredential(channel, account),
                        },
                        t('copyCred'),
                      ),
                      h(
                        'button',
                        {
                          className: 'am_btn xs',
                          disabled: busy !== '',
                          onClick: () => run(() => rpc('account.remove', { accountId: account.id }), channel.id),
                        },
                        t('drop'),
                      ),
                    ),
                    // 查失败：原因单独一行，允许换行，不参与横向排布。
                    failed === true
                      ? h(
                          'p',
                          { className: 'am_accterr' },
                          t('balanceFailed').replace('{reason}', String(row.error)),
                        )
                      : null,
                    // 查到了但有话要说（例如「积分为 0 —— 每日签到可领 100」）。
                    failed !== true && row !== null && typeof row?.note === 'string' && row.note !== ''
                      ? h('p', { className: 'am_acctnote' }, row.note)
                      : null,
                  )
                }),
              ],
            h(
              'div',
              { className: 'am_row' },
              channel.oauth !== null && channel.oauth !== undefined
                ? h(
                    'button',
                    {
                      className: 'am_btn primary',
                      disabled: busy !== '' || login?.channelId === channel.id,
                      onClick: () => startLogin(channel),
                    },
                    login?.channelId === channel.id ? t('loginWaiting') : t('loginBrowser'),
                  )
                : null,
              /**
               * 手机号登录 —— 紧挨着「浏览器登录」，样式也跟它一致。
               *
               * 这两种都只是「怎么登录」的一个入口，属于同一层级，
               * 所以并排放在同一个 am_row 里，不该单独占一行。
               * 点开是弹窗（见渲染树末尾的 am_overlay）。
               */
              channel.loginKind === 'sms'
                ? h(
                    'button',
                    {
                      className: 'am_btn primary',
                      disabled: busy !== '',
                      onClick: () => {
                        // 每次重新打开都从干净状态开始，别粘着上次的号码。
                        setSms(null)
                        clearChanError(channel.id)
                        setSmsModal(channel.id)
                      },
                    },
                    t('smsLoginBtn'),
                  )
                : null,
              h(
                'button',
                {
                  className: channel.oauth !== null && channel.oauth !== undefined ? 'am_btn' : 'am_btn primary',
                  disabled: busy !== '',
                  onClick: () => {
                    // 开插件自己的弹窗：window.prompt 改不了样式，也放不下长 JSON。
                    setPasteModal({ channelId: channel.id, text: '' })
                  },
                },
                t('paste'),
              ),
              h(
                'button',
                {
                  className: 'am_btn',
                  disabled: busy !== '',
                  onClick: () =>
                    run(async () => {
                      const value = await rpc('model.discover', { channelId: channel.id })
                      setChanNotice(
                        channel.id,
                        (value.changed === true ? t('discoveredChanged') : t('discovered')).replace(
                          '{n}',
                          String(value.models.length),
                        ),
                      )
                    }),
                },
                t('discover'),
              ),
              /**
               * 立即签到 —— 触发仓库里那个 workflow，不是本地跑签到。
               *
               * 两个条件都得满足：这个渠道参与云端同步，且已经登录云端账号。
               * 没登录时它根本无从触发，显示出来只会让人点了报错。
               */
              cloudOn && cloudChannelIds.includes(channel.id) && !cloudNoCheckinIds.includes(channel.id)
                ? h(
                    'button',
                    {
                      className: 'am_btn',
                      disabled: busy !== '' || cloudBusy !== '',
                      title: t('cloudCheckinHint'),
                      onClick: () => void cloudCheckin(channel),
                    },
                    cloudBusy === 'checkin' ? t('cloudPulling') : t('cloudCheckin'),
                  )
                : null,
              h(
                'button',
                {
                  className: 'am_btn',
                  disabled: busy !== '',
                  onClick: () => run(() => rpc('channel.remove', { id: channel.id })),
                },
                t('remove'),
              ),
            ),
            // 二维码：直接显示出来，不用切浏览器。
            login?.channelId === channel.id && (login.qrImage ?? '') !== ''
              ? h(
                  'div',
                  { className: 'am_qrbox' },
                  h('p', { className: 'am_note' }, t('qrScanTitle')),
                  h('img', {
                    className: 'am_qrimg',
                    src: login.qrImage,
                    alt: t('qrScanTitle'),
                    width: 168,
                    height: 168,
                  }),
                  h('p', { className: 'am_note' }, t('qrScanHint')),
                )
              : null,
            // 设备码流程：短码要看得见、地址要点得着（弹窗被拦时这是唯一入口）。
            login?.channelId === channel.id
              ? h(
                  'div',
                  { className: 'am_login' },
                  login.userCode !== ''
                    ? h(
                        'div',
                        { className: 'am_row' },
                        h('span', { className: 'am_note' }, t('deviceCode')),
                        h('code', { className: 'am_code' }, login.userCode),
                      )
                    : null,
                  login.loginUrl !== ''
                    ? h(
                        'div',
                        { className: 'am_row' },
                        h(
                          'a',
                          {
                            className: 'am_link',
                            href: login.loginUrl,
                            target: '_blank',
                            rel: 'noreferrer noopener',
                          },
                          t('openLoginPage'),
                        ),
                      )
                    : null,
                  h('p', { className: 'am_note' }, t('loginWaiting')),
                )
              : null,
          ),
            ),
          ),
        ),

        draft === null
          ? h(
              'div',
              { className: 'am_row' },
              h(
                'button',
                {
                  className: 'am_btn primary',
                  onClick: () => setDraft({ id: '', name: '', baseUrl: '', wire: 'openai' }),
                },
                t('addChannel'),
              ),
              templates.length > 0
                ? h(
                    'select',
                    {
                      className: 'am_input',
                      style: { width: 'auto' },
                      value: '',
                      onChange: event => {
                        const pick = templates.find(row => row.id === event.target.value)
                        if (pick) {
                          setDraft({
                            id: pick.id,
                            name: pick.name,
                            baseUrl: pick.baseUrl,
                            wire: pick.wire,
                            chatPath: pick.chatPath,
                            modelsPath: pick.modelsPath,
                            authStyle: pick.authStyle,
                            models: pick.models,
                          })
                        }
                      },
                    },
                    h('option', { value: '' }, t('fromTemplate')),
                    templates.map(row => h('option', { key: row.id, value: row.id }, row.name)),
                  )
                : null,
            )
          : h(
              'div',
              { className: 'am_card' },
              h(
                'div',
                { className: 'am_row' },
                h('input', {
                  className: 'am_input am_grow',
                  placeholder: t('idField'),
                  value: draft.id,
                  onChange: e => setDraft({ ...draft, id: e.target.value }),
                }),
                h('input', {
                  className: 'am_input am_grow',
                  placeholder: t('nameField'),
                  value: draft.name,
                  onChange: e => setDraft({ ...draft, name: e.target.value }),
                }),
              ),
              h('input', {
                className: 'am_input',
                placeholder: t('baseUrlField'),
                value: draft.baseUrl,
                onChange: e => setDraft({ ...draft, baseUrl: e.target.value }),
              }),
              h(
                'select',
                {
                  className: 'am_input',
                  value: draft.wire,
                  onChange: e => setDraft({ ...draft, wire: e.target.value }),
                },
                h('option', { value: 'openai' }, t('wireOpenai')),
                h('option', { value: 'anthropic' }, t('wireAnthropic')),
              ),
              h('p', { className: 'am_note' }, t('baseUrlHint')),
              h(
                'div',
                { className: 'am_row' },
                h(
                  'button',
                  {
                    className: 'am_btn primary',
                    disabled: busy !== '',
                    onClick: () =>
                      run(async () => {
                        await rpc('channel.save', draft)
                        setDraft(null)
                        setNotice(t('saved'))
                      }),
                  },
                  t('save'),
                ),
                h('button', { className: 'am_btn', onClick: () => setDraft(null) }, t('cancel')),
              ),
            ),

        /**
         * 「粘贴凭证」弹窗。
         *
         * 以前这里是 window.prompt —— 原生框，样式动不了，单行输入框也塞不下
         * 一整段 JSON。凭证动辄几百上千字符，用户看不清自己粘了什么，更没法
         * 检查有没有粘错。
         *
         * 现在：多行等宽输入 + 实时识别面板。边粘边告诉你「认出了 JSON，里面
         * 有令牌/uid/有效期」，粘错了当场就能看出来，不用等提交后报错。
         *
         * 交互约定：
         *   · 点遮罩或 × → 关（已输入的内容一并丢掉）
         *   · 点弹窗内部 → 不关（stopPropagation）
         *   · 提交成功 → submitPaste 里 setPasteModal(null) 自动关
         *   · 提交失败 → 留在弹窗里，改一改还能再提交
         */
        /**
         * 「登录云端账号」弹窗。
         *
         * 令牌**不预填**：云端功能是可选的，默认连到某个仓库等于替用户做主。
         * 仓库名可以留空，留空就按软件那套规则自动找/建仓库。
         */
        cloudModal !== null
          ? (() => {
              const modal = cloudModal
              const close = () => {
                if (modal.sending !== true) setCloudModal(null)
              }
              const patch = next => setCloudModal(prev => (prev === null ? prev : { ...prev, ...next }))
              return h(
                'div',
                { className: 'am_overlay', onClick: close },
                h(
                  'div',
                  { className: 'am_modal', onClick: e => e.stopPropagation() },
                  h(
                    'div',
                    { className: 'am_modalhead' },
                    h(
                      'div',
                      { className: 'am_modaltitle am_grow' },
                      h('b', {}, t('cloudLogin')),
                      h('span', { className: 'am_modalsub' }, t('cloudLoginHint')),
                    ),
                    h('button', { className: 'am_modalclose', title: t('cancel'), onClick: close }, '×'),
                  ),
                  h(
                    'div',
                    { className: 'am_field' },
                    h('label', {}, t('cloudTokenField')),
                    h('input', {
                      className: 'am_input',
                      type: 'password',
                      autoFocus: true,
                      spellCheck: false,
                      autoComplete: 'off',
                      value: modal.token,
                      placeholder: t('cloudTokenPh'),
                      onChange: e => patch({ token: e.target.value }),
                    }),
                  ),
                  h(
                    'div',
                    { className: 'am_field' },
                    h('label', {}, t('cloudRepoField')),
                    h('input', {
                      className: 'am_input',
                      spellCheck: false,
                      autoComplete: 'off',
                      value: modal.repo,
                      placeholder: 'ai-sign',
                      onChange: e => patch({ repo: e.target.value }),
                    }),
                  ),
                  h('p', { className: 'am_note' }, t('cloudRepoHint')),
                  modal.error !== ''
                    ? h('p', { className: 'am_err' }, modal.error)
                    : null,
                  h(
                    'div',
                    { className: 'am_modalfoot' },
                    h('span', { className: 'am_spacer' }),
                    h(
                      'button',
                      { className: 'am_btn sm', disabled: modal.sending === true, onClick: close },
                      t('cancel'),
                    ),
                    h(
                      'button',
                      {
                        className: 'am_btn primary sm',
                        disabled: modal.sending === true || String(modal.token ?? '').trim() === '',
                        onClick: () => void submitCloudLogin(),
                      },
                      modal.sending === true ? t('cloudLoggingIn') : t('cloudLoginBtn'),
                    ),
                  ),
                ),
              )
            })()
          : null,

        pasteModal !== null
          ? (() => {
              const target = channels.find(c => c.id === pasteModal.channelId) ?? null
              if (target === null) return null
              const text = pasteModal.text ?? ''
              const scan = scanCredential(text)
              const sending = busy !== ''
              const close = () => setPasteModal(null)
              const setText = next =>
                setPasteModal(prev => (prev === null ? prev : { ...prev, text: next }))

              // 识别面板的内容：按 kind 分三种呈现，粘空时给一句占位。
              const scanBody = (() => {
                if (scan.kind === 'empty') {
                  return h('div', { className: 'am_scan idle' },
                    h('div', { className: 'am_scanidle' }, t('pasteEmpty')),
                  )
                }
                const rows = []
                const push = (key, value) => {
                  if (value === '') return
                  rows.push(
                    h('div', { className: 'am_scanrow', key },
                      h('span', { className: 'am_scankey' }, t(key)),
                      h('span', { className: 'am_scanval', title: value }, value),
                    ),
                  )
                }
                if (scan.kind === 'json') {
                  push('pasteFieldToken', maskToken(scan.token))
                  push('pasteFieldRefresh', maskToken(scan.refresh))
                  push('pasteFieldUid', scan.uid)
                  push('pasteFieldNickname', scan.nickname)
                } else {
                  push('pasteFieldToken', maskToken(scan.token))
                }
                const expiry = formatExpiry(scan.expiry ?? 0)
                push('pasteFieldExpiry', expiry !== '' ? expiry : t('pasteNoExpiry'))

                const head = scan.kind === 'json'
                  ? t('pasteDetectJson').replace('{n}', String((scan.keys ?? []).length))
                  : scan.jwt === true
                    ? t('pasteDetectJwt')
                    : t('pasteDetectToken').replace('{n}', String(scan.length ?? 0))
                const bad = scan.suspicious === true
                return h('div', { className: bad ? 'am_scan warn' : 'am_scan ok' },
                  h('div', { className: 'am_scanhead' },
                    bad ? t('pasteDetectUnknown') : head,
                    bad ? null : h('span', { className: 'am_badge ok' }, 'OK'),
                  ),
                  rows,
                )
              })()

              // 没认出有效令牌就不让提交 —— 省一次必然失败的往返。
              const canSubmit = !sending && scan.kind !== 'empty' && scan.suspicious !== true

              return h(
                'div',
                { className: 'am_overlay', onClick: close },
                h(
                  'div',
                  {
                    className: 'am_modal',
                    onClick: e => e.stopPropagation(),
                  },
                  h(
                    'div',
                    { className: 'am_modalhead' },
                    h('div', { className: 'am_modaltitle am_grow' },
                      h('b', {}, `${target.name} · ${t('pasteTitle')}`),
                      h('span', { className: 'am_modalsub' },
                        t('pasteHint').replace('{name}', target.name)),
                    ),
                    h('button', { className: 'am_modalclose', title: t('pasteCancel'), onClick: close }, '×'),
                  ),
                  h('textarea', {
                    className: 'am_paste',
                    autoFocus: true,
                    spellCheck: false,
                    placeholder: t('pastePh'),
                    value: text,
                    onChange: e => setText(e.target.value),
                    // 粘贴是这里最自然的动作，顺手把内容也更新到识别面板。
                    onPaste: e => {
                      const pasted = e.clipboardData?.getData('text')
                      if (typeof pasted === 'string' && pasted !== '') {
                        e.preventDefault()
                        setText(pasted)
                      }
                    },
                  }),
                  scanBody,
                  h(
                    'div',
                    { className: 'am_modalfoot' },
                    h('button', {
                      className: 'am_btn sm',
                      disabled: sending,
                      onClick: async () => {
                        try {
                          const fromClip = await navigator.clipboard?.readText?.()
                          if (typeof fromClip === 'string' && fromClip.trim() !== '') setText(fromClip)
                        } catch {
                          /* 读剪贴板被拒是常态，用户手动粘就行 */
                        }
                      },
                    }, t('pastePasteBtn')),
                    h('button', {
                      className: 'am_btn sm',
                      disabled: sending || text === '',
                      onClick: () => setText(''),
                    }, t('pasteClear')),
                    h('span', { className: 'am_spacer' }),
                    h('button', { className: 'am_btn sm', disabled: sending, onClick: close },
                      t('pasteCancel')),
                    h('button', {
                      className: 'am_btn primary sm',
                      disabled: !canSubmit,
                      onClick: () => {
                        if (!canSubmit) return
                        void run(async () => {
                          await submitPaste(target, text.trim())
                        }, target.id)
                      },
                    }, sending ? t('pastePasting') : t('pasteSubmit')),
                  ),
                ),
              )
            })()
          : null,

        /**
         * 「手机号登录」弹窗。
         *
         * 放在渲染树最后、用 position:fixed 铺满视口 —— 不占卡片版面，
         * 打开/关闭也只是改 `smsModal` 一个 state。
         *
         * 交互约定：
         *   · 点遮罩或右上角 × → 关闭（验证码输入会一并清掉）
         *   · 点弹窗内部 → 不关闭（stopPropagation）
         *   · 登录成功 → verifySmsCode 里 setSmsModal(null) 自动关
         */
        smsModal !== null
          ? (() => {
              const target = channels.find(c => c.id === smsModal) ?? null
              if (target === null) return null
              // 只认属于这个渠道的输入状态，避免串号。
              const mine = sms?.channelId === smsModal ? sms : null
              const err = chanErrors[smsModal] ?? ''
              const counting = Number(mine?.countdown ?? 0)
              const close = () => {
                setSmsModal(null)
                setSms(null)
              }
              return h(
                'div',
                { className: 'am_overlay', onClick: close },
                h(
                  'div',
                  {
                    className: 'am_modal',
                    // 点弹窗本身不该关掉 —— 只有遮罩和 × 才关。
                    onClick: e => e.stopPropagation(),
                  },
                  h(
                    'div',
                    { className: 'am_modalhead' },
                    h('b', { className: 'am_grow' }, `${target.name} · ${t('smsLogin')}`),
                    h(
                      'button',
                      { className: 'am_modalclose', title: t('smsClose'), onClick: close },
                      '×',
                    ),
                  ),
                  h('p', { className: 'am_note' }, target.loginHint ?? t('smsHint')),
                  h(
                    'div',
                    { className: 'am_row' },
                    h('input', {
                      className: 'am_input am_grow',
                      type: 'tel',
                      inputMode: 'numeric',
                      autoFocus: true,
                      placeholder: t('smsPhonePh'),
                      value: mine?.phone ?? '',
                      onChange: e =>
                        setSms(prev => ({
                          ...(prev ?? {}),
                          channelId: smsModal,
                          phone: e.target.value,
                        })),
                    }),
                    h(
                      'button',
                      {
                        className: 'am_btn xs',
                        disabled: busy !== '' || counting > 0,
                        onClick: () => sendSmsCode(smsModal),
                      },
                      counting > 0 ? t('smsResend').replace('{s}', String(counting)) : t('smsSendBtn'),
                    ),
                  ),
                  // 验证码这一行等 msgid 回来才出现 —— 没发过码没得填。
                  mine?.msgid
                    ? h(
                        'div',
                        { className: 'am_row' },
                        h('input', {
                          className: 'am_input am_grow',
                          type: 'text',
                          inputMode: 'numeric',
                          placeholder: t('smsCodePh'),
                          value: mine.code ?? '',
                          onChange: e =>
                            setSms(prev => ({ ...(prev ?? {}), code: e.target.value })),
                        }),
                        h(
                          'button',
                          {
                            className: 'am_btn primary',
                            disabled: busy !== '',
                            onClick: () => verifySmsCode(smsModal),
                          },
                          busy === 'sms' ? t('smsSubmitting') : t('smsSubmit'),
                        ),
                      )
                    : null,
                  err !== '' ? h('p', { className: 'am_err' }, err) : null,
                ),
              )
            })()
          : null,
      )
    }

    function apply(ctx) {
      const t = ctx.locale.bind(NS)
      ctx.effect(() => ctx.locale.register(NS, DICT), 'account-models: dictionaries')
      ctx.effect(() => {
        const style = document.createElement('style')
        style.setAttribute('data-plugin', 'dsh-account-models')
        style.textContent = CSS
        document.head.appendChild(style)
        return () => style.remove()
      }, 'account-models: styles')

      ctx.slots.inject('settings.section', () =>
        ctx.slots.register(
          {
            name: 'settings.section',
            id: 'account-models',
            order: 36,
            label: () => t('nav'),
            locale: NS,
          },
          props => h(Section, { ...props, ctx, t }),
        ),
      )
    }

    exports.apply = apply
    exports.inject = inject
    exports.name = 'account-models'
    return module.exports
  },
})
