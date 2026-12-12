#!/usr/bin/env python3
# -*- coding: utf-8 -*-
# TRAE 多账号每日签到。读取 trae_accounts.json，逐个账号执行签到，并把结果回写为 sign_logs.json。
import base64
import hashlib
import json
import os
import struct
import random
import sys
import time
import urllib.error
import urllib.request
import uuid

CHECKIN_HOST = "https://api.trae.cn"
AUTH_HOST = "https://api.trae.com.cn"
CLIENT_ID = "en1oxy7wnw8j9n"
CLIENT_SECRET = "-"
DEVICE_BRAND = "83DG"
DEVICE_TYPE = "windows"
OS_VERSION = "Windows 11 Pro"
# TraeAuthApi.IDE_VERSION —— 换票 UA 与登录链接共用
IDE_VERSION = "0.1.43"
# ug() 通道（额度/签到/领取）的 VSCode 伪装版本，和 IDE_VERSION 是两回事，别统一
UG_MARKET_CLIENT = "VSCode 1.107.1"
UG_APP_VERSION = "0.1.45"
UG_USER_AGENT = "VSCode 1.107.1 (TRAE SOLO CN)"
ACCOUNTS_FILE = "trae_accounts.json"
LOG_FILE = "sign_logs.json"
REMOTE_LOG_FILE = "scripts/sign_logs.json"
REMOTE_ACCOUNTS_FILE = "scripts/trae_accounts.json"
MAX_LOGS = 500
TIMEOUT = 60

ALREADY_KEYWORDS = ("已签到", "已经签到", "明日再来", "今日已完成",
                    "已领取", "already", "checked")


def _post(url, body, headers):
    data = body.encode("utf-8")
    req = urllib.request.Request(url, data=data, headers=headers, method="POST")
    try:
        with urllib.request.urlopen(req, timeout=TIMEOUT) as resp:
            raw = resp.read().decode("utf-8", "replace")
            return resp.status, _parse(raw), raw
    except urllib.error.HTTPError as e:
        raw = e.read().decode("utf-8", "replace")
        return e.code, _parse(raw), raw
    except urllib.error.URLError as e:
        return 0, None, str(e.reason)


def _parse(raw):
    try:
        return json.loads(raw)
    except Exception:
        return None


def _first(obj, *keys):
    if not isinstance(obj, dict):
        return None
    for k in keys:
        if obj.get(k) is not None:
            return obj.get(k)
    return None


def _deep_find(obj, *keys, _depth=0):
    # 递归查找任意 key 的值并转成字符串（对齐原软件 LV1/l 的嵌套解析，兼容 data 不同层级）
    if _depth > 10 or obj is None:
        return ""
    if isinstance(obj, dict):
        for k in keys:
            v = obj.get(k)
            if v is not None and not isinstance(v, (dict, list)):
                return str(v)
        for v in obj.values():
            r = _deep_find(v, *keys, _depth=_depth + 1)
            if r != "":
                return r
    elif isinstance(obj, list):
        for v in obj:
            r = _deep_find(v, *keys, _depth=_depth + 1)
            if r != "":
                return r
    return ""


def fetch_credit_remain(access_token, uid, device_id):
    # 对齐原软件 Ld2/t.b()：调 pay/ide_user_ent_usage，返回 (可用剩余, 总量) 或 None。
    # 官方 App 的"积分"即此可用额度：剩余 = total_amount - consumed_amount。
    try:
        code, obj, raw = _post(CHECKIN_HOST + "/trae/api/v2/pay/ide_user_ent_usage", "{}", _checkin_headers(access_token, uid, device_id))
        if code not in (200, 201) or obj is None:
            return None
        summary = obj.get("usage_summary") or {}
        total = summary.get("total_amount")
        consumed = summary.get("consumed_amount")
        if not isinstance(total, (int, float)) or not isinstance(consumed, (int, float)):
            return None
        return (int(total - consumed), int(total))
    except Exception:
        return None


def _credits_suffix(before, after):
    # 把签到前后"可用额度"拼成日志后缀：before/after 为 (剩余, 总量) 或 None
    def fmt(q):
        if not q:
            return None
        remain, total = q
        return "%d/%d" % (remain, total)

    b = fmt(before)
    a = fmt(after)
    if b is None and a is None:
        return ""
    if b is None:
        return "（积分 剩余 " + a + "）"
    if a is None:
        return "（积分 剩余 " + b + "）"
    try:
        d = after[0] - before[0]
    except Exception:
        d = 0
    if d > 0:
        return "（积分 " + b + " → " + a + " +" + str(d) + "）"
    if d < 0:
        return "（积分 " + b + " → " + a + " " + str(d) + "）"
    return "（积分 剩余 " + a + "）"


def _is_auth_error_msg(msg):
    # TRAE 服务端对无效/过期 token 的典型提示（code 1001 + 认证类文案 = 凭证失效，不是"已签到"）
    return any(k in msg for k in ("authenticate", "unauthorized", "invalid token", "not able"))


def _is_auth_error(obj):
    # 判断响应是否为"凭证失效"：code 1001 且 checked_in 不为 true 且文案含认证失败特征
    if not isinstance(obj, dict):
        return False
    if _first(obj, "code") != 1001:
        return False
    data = obj.get("data") or obj.get("result") or obj.get("Result") or obj
    if isinstance(data, dict) and (data.get("checked_in") is True or data.get("checkedIn") is True):
        return False
    return _is_auth_error_msg(str(_first(obj, "message", "msg") or "").lower())


def _is_checked_in(obj):
    if not isinstance(obj, dict):
        return False
    data = obj.get("data") or obj.get("result") or obj.get("Result") or obj
    if isinstance(data, dict):
        for k in ("checked_in", "checkedIn"):
            if isinstance(data.get(k), bool) and data.get(k) is True:
                return True
    msg = str(_first(obj, "message", "msg", "data") or "").lower()
    if _first(obj, "code") == 1001:
        # code 1001 也可能是"凭证失效"（认证失败），不能算已签到
        return not _is_auth_error_msg(msg)
    return any(k.lower() in msg for k in ALREADY_KEYWORDS)


def _is_success(obj):
    if not isinstance(obj, dict):
        return False
    code = _first(obj, "code")
    success = _first(obj, "success")
    status = _first(obj, "status")
    if code in (0, 200):
        return True
    if isinstance(success, bool) and success is True:
        return True
    if isinstance(status, str) and status.lower() == "success":
        return True
    return False


def _pick(acc, *keys):
    """
    取账号字段，多个候选键名按顺序取第一个非空。

    trae_accounts.json 历史上是驼峰（accessToken/refreshToken/deviceId），
    现在对外统一成模型中转的 snake_case（access_token/refresh_token/
    machine_id/device_id）。两种都要能读，否则改完字段名当天签到就会全挂。
    """
    for k in keys:
        v = acc.get(k)
        if v is not None:
            v = str(v).strip()
            if v:
                return v
    return ""


def _generate_device_id():
    # 对齐原软件 d2/x.e()：15 位随机纯数字，范围 100000000000000 ~ 999999999999999
    return str(100000000000000 + random.randrange(0, 900000000000000))


def seeded_stream(uid, salt, nbytes):
    """
    TraeUpstream.seededStream 的等价实现：SHA256("<salt>:<uid>" || int32BE(counter))
    反复取字节直到够 nbytes。上游的设备指纹是**确定性**的 —— 同一个 uid 必须
    永远得到同一套 ID，随机生成会被当成新设备。
    """
    prefix = ("%s:%s" % (salt, uid)).encode("utf-8")
    out = b""
    counter = 0
    while len(out) < nbytes:
        out += hashlib.sha256(prefix + struct.pack(">I", counter)).digest()
        counter += 1
    return out[:nbytes]


def device_id_for(uid):
    """X-Device-Id：salt "devid" 取 16 字节，前 15 字节逐个 %10 → 15 位十进制。"""
    if not uid:
        return ""
    raw = seeded_stream(uid, "devid", 16)
    return "".join(str(b % 10) for b in raw[:15])


def market_user_id_for(uid):
    """X-Market-User-Id：salt "market" 取 16 字节，改成 UUID v4 形态。"""
    if not uid:
        return ""
    raw = bytearray(seeded_stream(uid, "market", 16))
    raw[6] = (raw[6] & 0x0F) | 0x40
    raw[8] = (raw[8] & 0x3F) | 0x80
    h = raw.hex()
    return "%s-%s-%s-%s-%s" % (h[0:8], h[8:12], h[12:16], h[16:20], h[20:32])


def session_id_for(uid):
    """Vscode-Sessionid：salt "sess" 取 32 字节 → 64 位小写 hex。"""
    if not uid:
        return ""
    return seeded_stream(uid, "sess", 32).hex()


def _is_valid_device_id(value):
    """
    device_id 是否可用。

    只要求非空。原来照抄原软件的「14~20 位纯数字」规则，但实测
    /trae/api/v2/ug/checkin_credits/status 对 32 位 hex、15 位数字、
    甚至空字符串都返回 200 —— 上游根本不校验格式。本地这条规则唯一
    的效果，是把模型中转（machine_id + device_id 均为 32 位 hex）的
    凭证判成非法、重新生成并回写覆盖掉，导致两边的设备指纹对不上。
    """
    return bool(value)


def exchange_token(refresh_token):
    body = json.dumps({
        "ClientID": CLIENT_ID, "RefreshToken": refresh_token,
        "ClientSecret": CLIENT_SECRET, "UserID": "",
    })
    headers = {"Content-Type": "application/json", "Accept": "application/json",
                "User-Agent": "Trae/" + IDE_VERSION}
    code, obj, raw = _post(AUTH_HOST + "/cloudide/api/v3/trae/oauth/ExchangeToken", body, headers)
    if obj is None:
        raise SystemExit("[错误] ExchangeToken 响应无法解析: " + raw[:200])
    result = obj.get("Result") or obj.get("result") or obj
    token = (result.get("Token") or "").strip()
    if not token:
        raise SystemExit("[错误] refreshToken 可能已失效，需重新登录获取")
    new_refresh = (result.get("RefreshToken") or "").strip() or refresh_token
    return token, new_refresh


def _decrypt_token(token):
    # AES-256-GCM 解密云端凭证（App 用 SIGN_KEY 加密上传）；无 v1: 前缀视为明文（兼容旧数据）
    try:
        if not token or not str(token).startswith("v1:"):
            return token
        key = os.environ.get("SIGN_KEY", "")
        if not key:
            raise SystemExit("[错误] 未配置 SIGN_KEY 加密密钥（请在 GitHub Actions Secrets 配置），无法解密凭证")
        import base64 as _b64
        from cryptography.hazmat.primitives.ciphers.aead import AESGCM
        raw = _b64.b64decode(str(token)[3:])
        if len(raw) < 28:
            return token
        iv = raw[:12]
        data = raw[12:]  # 密文 + GCM tag
        return AESGCM(_b64.b64decode(key)).decrypt(iv, data, None).decode("utf-8")
    except SystemExit:
        raise
    except Exception:
        return token


def _encrypt_token(token):
    # 回写凭证时用 SIGN_KEY 加密（与 App 端一致：v1:base64(iv+ciphertext_with_tag)）
    try:
        if not token:
            return token
        key = os.environ.get("SIGN_KEY", "")
        if not key:
            return token
        import base64 as _b64
        from cryptography.hazmat.primitives.ciphers.aead import AESGCM
        iv = os.urandom(12)
        ct = AESGCM(_b64.b64decode(key)).encrypt(iv, token.encode("utf-8"), None)
        return "v1:" + _b64.b64encode(iv + ct).decode("ascii")
    except Exception:
        return token


def fetch_screen_name(access_token):
    # 对齐原软件 LC1/b.u() 的 GetUserInfo：获取真实用户名（ScreenName）
    # 返回用户名；失败返回空字符串
    try:
        body = json.dumps({"ReqSource": "IDE", "IDEVersion": IDE_VERSION})
        headers = {
            "Content-Type": "application/json", "Accept": "application/json",
            "User-Agent": "Trae/" + IDE_VERSION,
            "X-Cloudide-Token": access_token,
        }
        code, obj, raw = _post(AUTH_HOST + "/cloudide/api/v3/trae/GetUserInfo", body, headers)
        if obj is None:
            return ""
        result = obj.get("Result") or obj.get("result") or obj
        name = str(result.get("ScreenName") or result.get("screenName") or "").strip()
        # 简单清理：去掉 %XX 形式的 URL 编码
        if "%" in name:
            try:
                from urllib.parse import unquote
                name = unquote(name)
            except Exception:
                pass
        return name
    except Exception:
        return ""


def _checkin_headers(access_token, uid, device_id):
    """
    额度 / 签到 / 领取共用头，逐条对齐 TraeUpstream.ug()。

    ug() 用的是 VSCode 伪装（VSCode 1.107.1 (TRAE SOLO CN) + X-Market-* +
    X-Lscbd-* + App-Version 0.1.45），跟聊天通道那套 Trae/IDE 头完全是两个世界。
    三个 ID 都从 uid 派生，缺失就用派生值补上。
    """
    device = device_id or device_id_for(uid)
    h = {
        "Authorization": "Cloud-IDE-JWT " + access_token,
        "Accept": "*/*",
        "Content-Type": "application/json",
        "User-Agent": UG_USER_AGENT,
        "X-Market-Client-Id": UG_MARKET_CLIENT,
        "X-Market-User-Id": market_user_id_for(uid),
        "X-Device-Id": device,
        "Vscode-Sessionid": session_id_for(uid),
        "X-Lgw-Req-Sdk-Type": "3",
        "Package-Type": "stable_cn",
        "X-Lscbd-Aid": "787976",
        "X-Lscbd-Platform": "windows",
        "App-Version": UG_APP_VERSION,
        "X-Tt-Trace-Id": "00-" + uuid.uuid4().hex[:16] + "-01",
        "X-Request-Id": str(uuid.uuid4()),
        "Sec-Fetch-Dest": "empty",
        "Sec-Fetch-Mode": "no-cors",
        "Sec-Fetch-Site": "none",
        "X-User-Region": "CN",
    }
    return h


def checkin_status(access_token, uid, device_id):
    _, obj, _ = _post(CHECKIN_HOST + "/trae/api/v2/ug/checkin_credits/status", "{}", _checkin_headers(access_token, uid, device_id))
    return obj


def checkin_claim(access_token, uid, device_id):
    return _post(CHECKIN_HOST + "/trae/api/v2/ug/checkin_credits/claim", "{}", _checkin_headers(access_token, uid, device_id))


def _attempt_checkin(access_token, uid, device_id):
    # 返回 (status, desc, credits_before)：status 为 success / already / auth_fail / fail
    # credits_before 为签到前 status 响应里的积分（可能为空字符串）
    status_obj = checkin_status(access_token, uid, device_id)
    credits_before = _deep_find(status_obj, "credits")
    if _is_auth_error(status_obj):
        # 凭证失效（token 过期）：交由 sign_one 换新 token 重试，不要误判为已签到
        return "auth_fail", "凭证已失效", credits_before
    if _is_checked_in(status_obj):
        return "already", "今日已签到", credits_before

    code, obj, raw = checkin_claim(access_token, uid, device_id)
    # 9074 = 服务端限流（"当前参与用户太多，请稍后再试"）。
    # 已按需求移除退避重试：限流就直接记为 rate_limited，不再等待重试。
    # （重试会换 token 再打 claim，只会加重限流，且把 Action 拖长 70 秒以上。）
    if _is_success(obj):
        return "success", "签到成功", credits_before
    if _is_auth_error(obj):
        return "auth_fail", "凭证已失效", credits_before
    if _is_checked_in(obj):
        return "already", "今日已签到", credits_before
    if _first(obj, "code") == 9074:
        return "rate_limited", "服务端限流(code=9074)：当前参与用户太多，稍后再试", credits_before
    return "fail", "失败(HTTP " + str(code) + "): " + raw[:200], credits_before


def sign_one(acc):
    # 返回 (状态, 描述)：status 为 success / already / fail
    # 描述会附带积分变化（签到前/后 status 响应里的 credits 字段）
    label = _pick(acc, "label", "nickname") or "账号"
    access_token = _decrypt_token(_pick(acc, "access_token", "accessToken"))
    refresh_token = _decrypt_token(_pick(acc, "refresh_token", "refreshToken"))
    uid = _pick(acc, "uid", "user_id")
    device_id = _pick(acc, "device_id", "deviceId", "machine_id")

    if not access_token and not refresh_token:
        return "fail", label + ": 缺少 access/refresh token"

    # device_id 完全缺失时才生成一个（上游不校验格式，有值就原样用，绝不覆盖）
    if not _is_valid_device_id(device_id):
        device_id = _generate_device_id()
        acc["deviceId"] = device_id
        acc["device_id"] = device_id

    try:
        # accessToken 缺失：先换新 token 再签到
        if not access_token:
            access_token, refresh_token = exchange_token(refresh_token)
            acc["accessToken"] = access_token
            acc["access_token"] = access_token
            acc["refreshToken"] = refresh_token
            acc["refresh_token"] = refresh_token

        # 账号名优化：label 还是自动生成的"账号X"时，用 GetUserInfo 的真实用户名替换
        # （更新会随 push_accounts 回写本地与 GitHub，下次运行起日志直接显示用户名）
        if label.startswith("账号"):
            try:
                sn = fetch_screen_name(access_token)
                if sn:
                    acc["label"] = sn
                    label = sn
            except Exception:
                pass

        # 签到前查可用额度（官方 App 的"积分"）
        credits_before = fetch_credit_remain(access_token, uid, device_id)

        status, desc, checkin_credits = _attempt_checkin(access_token, uid, device_id)

        # 首签失败或凭证失效且还有 refreshToken：很可能 accessToken 已过期，换新后重试一次
        # 注意：rate_limited（服务端限流 9074）不在这个分支里 —— 换 token 解决不了限流，
        # 反而会多打 ExchangeToken + claim 两次请求，继续加重限流。限流交给主循环延后补签。
        if status in ("fail", "auth_fail") and refresh_token:
            try:
                access_token, refresh_token = exchange_token(refresh_token)
                acc["accessToken"] = access_token
                acc["access_token"] = access_token
                acc["refreshToken"] = refresh_token
                acc["refresh_token"] = refresh_token
                status, desc, checkin_credits = _attempt_checkin(access_token, uid, device_id)
            except SystemExit:
                pass  # 换 token 失败，保留首次结果

        # 换 token 后仍认证失败：可能是内存凭证已过期（App 可能已经用新凭证更新过仓库）。
        # 从仓库重读一份该账号的最新凭证（token + device_id）再判定一次，避免旧凭证误报失效。
        if status == "auth_fail":
            try:
                latest = fetch_latest_accounts()
                if latest:
                    for la in latest:
                        if str(_pick(la, "uid", "user_id")) != str(uid):
                            continue
                        l_at = _decrypt_token(_pick(la, "access_token", "accessToken"))
                        l_rt = _decrypt_token(_pick(la, "refresh_token", "refreshToken"))
                        l_dev = _pick(la, "device_id", "deviceId") or _pick(la, "machine_id")
                        if l_at and l_at != access_token:
                            print("[日志] 检测到内存凭证可能过期，改用仓库最新凭证复核 "
                                  + str(label) + "（device_id 变化: "
                                  + str(l_dev)[:10] + "...）")
                            status, desc, checkin_credits = _attempt_checkin(
                                l_at, uid, l_dev or device_id)
                            # 最新凭证有效：同步回内存对象，随 push_accounts 写回保持一致
                            if status in ("success", "already"):
                                access_token = l_at
                                acc["accessToken"] = l_at
                                acc["access_token"] = l_at
                                if l_rt:
                                    acc["refreshToken"] = l_rt
                                    acc["refresh_token"] = l_rt
                                if l_dev:
                                    acc["deviceId"] = l_dev
                                    acc["device_id"] = l_dev
                        break
            except Exception as e:
                print("[日志] 重读最新凭证复核失败: " + str(e))

        # 凭证失效（换 token + 重读最新凭证后仍认证失败）：明确提示重新登录，App 会显示登录态失效横幅。
        # 注意：sign_one 末尾会统一拼接 label，这里不要再加 label，避免"M: M:"重复
        if status == "auth_fail":
            status = "fail"
            desc = "凭证已失效，需重新登录"

        # 签到成功：显示本次领取的签到积分（status 响应的 credits，每日固定）
        credits_after = None
        earned = 0
        if status == "success":
            try:
                c = str(checkin_credits or "")
                if c.isdigit() and int(c) > 0:
                    earned = int(c)
                    desc = "签到成功，领取 +%s 积分" % c
            except Exception:
                pass
            # 重查一次可用额度，得出本次变化
            try:
                credits_after = fetch_credit_remain(access_token, uid, device_id)
            except Exception:
                credits_after = None

        return status, label + ": " + desc + _credits_suffix(credits_before, credits_after), earned
    except SystemExit as e:
        return "fail", label + ": " + str(e)
    except Exception as e:
        return "fail", label + ": 异常 " + str(e)


def fetch_latest_accounts():
    """从仓库重新拉取 trae_accounts.json 的最新凭证（用 GITHUB_TOKEN）。

    场景：脚本在某个签到时刻用的是内存里的账号对象，若此前 App 已在仓库里更新过
    该账号的凭证（换新 token / 改 device_id），内存里这份可能是过期的。认证失败时
    先重读一份最新凭证再判定，能避免把「旧凭证已失效」误判成「账号凭证失效」。
    返回 (accounts_list, 是否成功)；失败返回 None。
    """
    try:
        repo = os.environ.get("GITHUB_REPOSITORY", "")
        token = os.environ.get("GITHUB_TOKEN", "")
        if not repo or "/" not in repo or not token:
            return None
        owner, reponame = repo.split("/", 1)
        url = "https://api.github.com/repos/" + owner + "/" + reponame + "/contents/" + REMOTE_ACCOUNTS_FILE
        req = urllib.request.Request(url, headers={"Authorization": "Bearer " + token,
                                                    "Accept": "application/vnd.github+json"})
        with urllib.request.urlopen(req, timeout=30) as resp:
            obj = json.loads(resp.read().decode("utf-8", "replace"))
        content = base64.b64decode(obj["content"]).decode("utf-8", "replace")
        accs = json.loads(content)
        return accs if isinstance(accs, list) else None
    except Exception as e:
        print("[日志] 重读云端最新账号失败: " + str(e))
        return None


def push_logs(entries):
    # 把本次签到结果回写到仓库 sign_logs.json（用 GITHUB_TOKEN）。
    # 注意：TRAE/WorkBuddy 同时触发会并发写同一日志文件，409 冲突重试时
    # 必须重新读取最新内容再合并（不能沿用旧内容，否则会覆盖对方刚写入的日志）。
    try:
        repo = os.environ.get("GITHUB_REPOSITORY", "")
        token = os.environ.get("GITHUB_TOKEN", "")
        if not repo or "/" not in repo or not token:
            print("[日志] 未配置 GITHUB_TOKEN，跳过日志回写")
            return
        owner, reponame = repo.split("/", 1)
        url = "https://api.github.com/repos/" + owner + "/" + reponame + "/contents/" + REMOTE_LOG_FILE

        for attempt in range(3):
            # 读取最新内容与 sha（每次重试都重新读，避免覆盖并发写入的日志）
            latest, sha = [], None
            try:
                req = urllib.request.Request(url, headers={"Authorization": "Bearer " + token, "Accept": "application/vnd.github+json"})
                with urllib.request.urlopen(req, timeout=30) as resp:
                    obj = json.loads(resp.read().decode("utf-8", "replace"))
                    sha = obj.get("sha")
                    latest = json.loads(base64.b64decode(obj.get("content", "")).decode("utf-8", "replace")) if obj.get("content") else []
                if not isinstance(latest, list):
                    latest = []
            except Exception:
                latest, sha = [], None

            logs = entries + latest
            logs = logs[:MAX_LOGS]
            b64 = base64.b64encode(json.dumps(logs, ensure_ascii=False).encode("utf-8")).decode("ascii")
            data = {"message": "update sign logs", "content": b64}
            if sha:
                data["sha"] = sha
            req = urllib.request.Request(
                url,
                data=json.dumps(data).encode("utf-8"),
                headers={"Authorization": "Bearer " + token, "Content-Type": "application/json"},
                method="PUT")
            try:
                with urllib.request.urlopen(req, timeout=30) as resp:
                    print("[Log] 已回写 " + str(len(entries)) + " 条签到日志到 GitHub")
                    return
            except urllib.error.HTTPError as e:
                if e.code == 409 and attempt < 2:
                    time.sleep(2 * (attempt + 1))  # 冲突：等对方写完，重新读最新内容再合并
                    continue
                raise
    except Exception as e:
        print("[Log] 回写失败: " + str(e))

def push_accounts(accounts):
    # 纠正 deviceId / 刷新 token 后，把最新账号凭证回写到仓库 trae_accounts.json（用 GITHUB_TOKEN）。
    try:
        repo = os.environ.get("GITHUB_REPOSITORY", "")
        token = os.environ.get("GITHUB_TOKEN", "")
        if not repo or "/" not in repo or not token:
            print("[日志] 未配置 GITHUB_TOKEN，跳过账号回写")
            return
        owner, reponame = repo.split("/", 1)

        out = []
        for a in accounts:
            b = dict(a)
            # 双写：snake_case 是新的标准字段名（与模型中转一致），
            # 驼峰保留一份，让还没更新的旧版 App 仍能正常读取。
            at = _pick(b, "access_token", "accessToken")
            rt = _pick(b, "refresh_token", "refreshToken")
            b["access_token"] = _encrypt_token(at)
            b["refresh_token"] = _encrypt_token(rt)
            b["accessToken"] = b["access_token"]
            b["refreshToken"] = b["refresh_token"]
            dev = _pick(b, "device_id", "deviceId")
            if dev:
                b["device_id"] = dev
                b["deviceId"] = dev
            mid = _pick(b, "machine_id", "machineId")
            if mid:
                b["machine_id"] = mid
            out.append(b)
        content = json.dumps(out, ensure_ascii=False, indent=2)
        b64 = base64.b64encode(content.encode("utf-8")).decode("ascii")
        url = "https://api.github.com/repos/" + owner + "/" + reponame + "/contents/" + REMOTE_ACCOUNTS_FILE

        sha = None
        try:
            req = urllib.request.Request(url, headers={"Authorization": "Bearer " + token, "Accept": "application/vnd.github+json"})
            with urllib.request.urlopen(req, timeout=30) as resp:
                obj = json.loads(resp.read().decode("utf-8", "replace"))
                sha = obj.get("sha")
        except Exception:
            sha = None

        data = {"message": "refresh trae tokens", "content": b64}
        if sha:
            data["sha"] = sha
        req = urllib.request.Request(
            url,
            data=json.dumps(data).encode("utf-8"),
            headers={"Authorization": "Bearer " + token, "Content-Type": "application/json"},
            method="PUT")
        with urllib.request.urlopen(req, timeout=30) as resp:
            print("[日志] 已回写最新账号凭证到 GitHub")
    except Exception as e:
        print("[日志] 账号回写失败: " + str(e))


def _wx_config():
    # 微信 ClawBot 推送配置：开关 + SPT 由 App 同步到 scripts/wxpusher_config.json
    try:
        with open("wxpusher_config.json", "r", encoding="utf-8") as f:
            cfg = json.load(f)
        return bool(cfg.get("enabled", False)), str(cfg.get("spt") or "").strip()
    except Exception:
        return False, ""


def push_wxpusher(entries):
    # 可选功能：把本次签到结果推送到微信 ClawBot / WxPusher 客户端（极简推送 SPT）。
    # 开关与 SPT 都来自 scripts/wxpusher_config.json（App「设置-签到信息推送」里开启保存，
    # SPT 随仓库同步，换设备登录后自动显示）。
    enabled, spt = _wx_config()
    if not enabled or not spt:
        print("[推送] 未开启微信推送（App「设置-签到信息推送」开启并填写 SPT 后生效），跳过")
        return
    t = time.strftime("%Y-%m-%d %H:%M:%S", time.localtime())
    source = "手动触发" if os.environ.get("GITHUB_EVENT_NAME") == "workflow_dispatch" else "云端自动运行"
    lines = [
        "<p><b>⏰ 时间：</b>%s</p>" % t,
        "<p><b>🔔 来源：</b>%s</p>" % source,
        "<p><b>🧩 平台：</b>TRAE</p>",
        "<h3 style='margin:8px 0 4px'>账号明细</h3>",
    ]
    ok = already = fail = 0
    for e in entries:
        label = e.get("account") or "账号"
        result = e.get("result") or ""
        earned = e.get("earned") or 0
        if result == "成功":
            ok += 1
            if earned > 0:
                line = "✅ %s：签到成功，领取 <b>+%d</b> 积分" % (label, earned)
            else:
                line = "✅ %s：签到成功（未领取到积分）" % label
        elif result == "已签到":
            already += 1
            line = "🔁 %s：今日已签到，未领到积分" % label
        else:
            fail += 1
            detail = (e.get("detail") or "").strip()
            line = "❌ %s：签到失败%s" % (label, ("（" + detail[:100] + "）") if detail else "")
        lines.append("<p style='margin:2px 0'>%s</p>" % line)
    lines.append("<p style='margin-top:6px'><b>汇总：</b>成功 %d · 已签到 %d · 失败 %d</p>" % (ok, already, fail))
    html = "<h2>📮 TRAE 签到报告</h2>" + "".join(lines)
    summary = "TRAE 签到：成功 %d，已签到 %d，失败 %d" % (ok, already, fail)
    body = json.dumps({
        "content": html, "summary": summary[:100],
        "contentType": 2, "spt": spt,
    }).encode("utf-8")
    req = urllib.request.Request(
        "https://wxpusher.zjiecode.com/api/send/message/simple-push",
        data=body, headers={"Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=30) as resp:
            obj = json.loads(resp.read().decode("utf-8", "replace"))
        print("[推送] WxPusher code=%s msg=%s" % (obj.get("code"), obj.get("msg")))
    except Exception as e:
        print("[推送] WxPusher 调用失败: " + str(e))


def main():
    try:
        with open(ACCOUNTS_FILE, "r", encoding="utf-8") as f:
            accounts = json.load(f)
    except Exception as e:
        print("[错误] 读取 " + ACCOUNTS_FILE + " 失败: " + str(e))
        sys.exit(1)

    if not isinstance(accounts, list) or len(accounts) == 0:
        print("[提示] 没有账号，跳过")
        return

    print("[信息] 共处理 " + str(len(accounts)) + " 个账号")
    original_content = json.dumps(accounts, ensure_ascii=False, sort_keys=True)
    entries = []
    entry_index = {}
    rate_limited_keys = set()
    source = "手动" if os.environ.get("GITHUB_EVENT_NAME") == "workflow_dispatch" else "自动"

    def record(acc, status, desc, earned):
        """写入（或覆盖）该账号的日志条目，返回 result 文案。补签时会覆盖第一轮的记录。"""
        label = acc.get("label", "账号")
        if status == "already":
            result = "已签到"
        elif status == "success":
            result = "成功"
        elif status == "rate_limited":
            result = "限流"
        else:
            result = "失败"
        key = (label, str(acc.get("uid", "")))
        entry = {"time": int(time.time() * 1000), "account": label, "uid": acc.get("uid", ""),
                 "result": result, "detail": desc, "platform": "TRAE",
                 "source": source, "earned": earned}
        if key in entry_index:
            entries[entry_index[key]] = entry
        else:
            entry_index[key] = len(entries)
            entries.append(entry)
        return result

    for acc in accounts:
        # 已按需求移除账号间的随机间隔（原为 12~20 秒，目的是躲开 9074 限流）。
        # 既然限流不再重试，等待也失去意义，直接连续处理，Action 更快结束。
        status, desc, earned = sign_one(acc)
        print("[日志] " + desc)
        if record(acc, status, desc, earned) == "限流":
            rate_limited_keys.add((acc.get("label", "账号"), str(acc.get("uid", ""))))

    # 已按需求移除「被限流账号等 75 秒补签一轮」的逻辑：
    # 限流即记为该账号当天未领到，不再重试，也不影响其它账号。
    if rate_limited_keys:
        print("[日志] " + str(len(rate_limited_keys)) + " 个账号被服务端限流，本次不重试")

    # 统一统计
    ok = sum(1 for e in entries if e.get("result") == "成功")
    already = sum(1 for e in entries if e.get("result") == "已签到")
    fail = len(entries) - ok - already

    # 若纠正了 deviceId 或刷新了 token，把最新账号写回本地与 GitHub，供下次运行使用
    if json.dumps(accounts, ensure_ascii=False, sort_keys=True) != original_content:
        try:
            with open(ACCOUNTS_FILE, "w", encoding="utf-8") as f:
                json.dump(accounts, f, ensure_ascii=False, indent=2)
        except Exception as e:
            print("[日志] 本地写回账号失败: " + str(e))
        push_accounts(accounts)

    print("[结果] 成功 {0}，已签到 {1}，失败 {2}，共 {3}".format(ok, already, fail, len(accounts)))
    push_logs(entries)
    # 微信 ClawBot 推送（可选，默认关闭；失败不影响签到结果）
    try:
        push_wxpusher(entries)
    except Exception as e:
        print("[推送] 异常: " + str(e))
    sys.exit(0 if (ok + already) == len(accounts) else 1)


if __name__ == "__main__":
    main()
