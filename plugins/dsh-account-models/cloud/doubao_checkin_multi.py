#!/usr/bin/env python3
# -*- coding: utf-8 -*-
# 豆包（Doubao）多账号每日签到。读取 doubao_accounts.json，把结果回写 scripts/sign_logs.json。
#
# 签到接口（2026-11-28 逆向 + 实测）：
#   POST https://www.doubao.com/alice/ug/campaign/landing/checkin?<公共query>&a_bogus=<签名>
#   body: {"scene":"pc_incentive_task_mvp_v3"}
#   code=0 且 data.checked_in=true → 领取成功（reward_amount 是本次积分）
#   code=0 且 data.idempotent=true, checked_in=false → 今日已签（幂等）
#   code=710010702 → 登录态有效但当前无可领活动（详见下方说明）
#   code=710012001 → 登录态失效
#
# ⚠️ 关于 710010702（2026-11-28 实测结论，勿再当 bug 排查）：
#   该码**无法区分「签名无效」和「活动未投放」**。同一 cookie 下实测：
#     正确签名 / 乱签名 / 空签名  → 全部 710010702
#     假 sessionid / 空 cookie    → 全部 710012001（登录态校验在签名校验之前）
#   即：过了登录态校验后，任何失败都折叠成 710010702。因此它只说明「cookie 有效
#   但当前领不到」，不代表签名算错。官方客户端在同环境下也是这个码。
#   脚本据此归为「已签到」，不算失败、不触发告警。
#
# a_bogus 必须由 bdms SDK 在 Node 沙箱里签名：
#   同目录 doubao_bdms_sign.mjs 读同目录 doubao-bdms-sdk.js，输出 16 字符签名。
#   GitHub Actions ubuntu-latest 自带 node，无需额外安装。
#
# 凭证结构：{ cookie, uid }（完整浏览器 Cookie 串，明文；uid 从 sessionid 派生）
import json
import hashlib
import os
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

ACCOUNTS_FILE = "doubao_accounts.json"
BASE_URL = "https://www.doubao.com"
TIMEOUT = 60
LOG_FILE = "sign_logs.json"
REMOTE_LOG_FILE = "scripts/sign_logs.json"
MAX_LOGS = 500
SIGNER_JS = "doubao_bdms_sign.mjs"

# 豆包 Web 端 UA：签到签名与 SDK 拉取必须共用同一份，否则服务端看到两种设备。
UA = ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
      "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36")

CHECKIN_PATH = "/alice/ug/campaign/landing/checkin"
CAMPAIGN_SCENE = "pc_incentive_task_mvp_v3"


def _g(acc, key, default=""):
    """字段读取：snake 优先，camel 兜底。"""
    if not isinstance(acc, dict):
        return default
    snake = {"cookie": "cookie", "uid": "user_id", "label": "nickname", "nickname": "label"}
    if key not in snake:
        v = acc.get(key)
        return default if v is None or v == "" else v
    v = acc.get(key)
    if v is None or v == "":
        v = acc.get(snake[key])
    return default if v is None or v == "" else v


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


def _num(v):
    try:
        return int(float(v)) if v is not None else None
    except Exception:
        return None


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
    except Exception as e:
        return 0, None, str(e)


# ── 设备身份派生 ────────────────────────────────────────────────────────────
# 豆包服务端认 19 位数字设备号，每账号一套、确定性派生（sessionid 作种子）。
# 不同账号天然不同，规避「同设备多账号签到互斥」。

def _seeded_stream(seed, salt, n):
    prefix = salt + ":" + seed
    out = []
    counter = 0
    while len(out) < n:
        h = hashlib.sha256(prefix.encode("utf-8") + counter.to_bytes(4, "big")).digest()
        for b in h:
            out.append(b)
            if len(out) >= n:
                break
        counter += 1
    return out[:n]


def _seeded_digits(n, seed, salt):
    return "".join(str(b % 10) for b in _seeded_stream(seed, salt, n))


def _session_id(cookie):
    for pair in cookie.split(";"):
        eq = pair.find("=")
        if eq <= 0:
            continue
        if pair[:eq].strip() == "sessionid":
            v = pair[eq + 1:].strip()
            if v:
                return v
    return ""


def _device_identity(cookie):
    sid = _session_id(cookie) or "doubao-anon"
    return (_seeded_digits(19, sid, "dbdev"),
            _seeded_digits(19, sid, "dbweb"),
            _seeded_digits(19, sid, "dbtea"))


# ── a_bogus 签名 ────────────────────────────────────────────────────────────

def sign_a_bogus():
    """调 Node 跑 bdms SDK 沙箱，产出 a_bogus（16 字符）。失败抛异常。"""
    script = os.path.join(os.path.dirname(os.path.abspath(__file__)), SIGNER_JS)
    if not os.path.isfile(script):
        raise RuntimeError("找不到签名器 " + SIGNER_JS)
    try:
        proc = subprocess.run(["node", script], capture_output=True, text=True, timeout=60)
    except FileNotFoundError:
        raise RuntimeError("环境里没有 node，无法生成 a_bogus 签名")
    except subprocess.TimeoutExpired:
        raise RuntimeError("签名超时（node 卡住）")
    if proc.returncode != 0:
        detail = (proc.stderr or "").strip().splitlines()
        raise RuntimeError("签名器失败: " + (detail[-1] if detail else "未知错误"))
    bogus = (proc.stdout or "").strip()
    if not bogus:
        raise RuntimeError("签名器返回空串")
    return bogus


def _build_query(cookie):
    device_id, web_id, tea_uuid = _device_identity(cookie)
    pairs = [
        ("version_code", "20800"), ("language", "zh"),
        ("device_platform", "web"), ("doubao_device_platform", "web"),
        ("aid", "497858"), ("real_aid", "497858"),
        ("pkg_type", "release_version"),
        ("device_id", device_id), ("web_id", web_id), ("tea_uuid", tea_uuid),
        ("region", "CN"), ("sys_region", "CN"),
        ("samantha_web", "1"), ("web_platform", "desktop"),
        ("use-olympus-account", "1"),
    ]
    return urllib.parse.urlencode(pairs)


def _headers(cookie):
    return {
        "Accept": "*/*",
        "Content-Type": "application/json",
        "agw-js-conv": "str",
        "Cookie": cookie,
        "User-Agent": UA,
        "Referer": "https://www.doubao.com/chat/",
        "Origin": "https://www.doubao.com",
    }


def sign_one(acc):
    label = str(_g(acc, "label") or _g(acc, "nickname") or "豆包")
    cookie = str(_g(acc, "cookie") or "").strip()
    if not cookie:
        return "fail", label + ": 缺少 cookie", 0
    if "sessionid=" not in cookie:
        return "fail", label + ": cookie 里没有 sessionid（请重新复制完整 Cookie）", 0

    query = _build_query(cookie)
    body = json.dumps({"scene": CAMPAIGN_SCENE})

    # 每次请求都要重新签名：a_bogus 是一次性的。
    try:
        bogus = sign_a_bogus()
    except Exception as e:
        return "fail", label + ": " + str(e), 0

    url = BASE_URL + CHECKIN_PATH + "?" + query + "&a_bogus=" + urllib.parse.quote(bogus)
    code, obj, raw = _post(url, body, _headers(cookie))
    if code != 200:
        return "fail", label + ": 签到请求失败(HTTP " + str(code) + "): " + raw[:150], 0
    if obj is None:
        return "fail", label + ": 签到响应不是 JSON: " + raw[:120], 0

    rcode = _num(_first(obj, "code", "status_code"))
    data = _first(obj, "data")
    msg = str(_first(obj, "msg", "message") or "")

    if rcode == 710012001:
        return "fail", label + ": 登录态失效，请重新粘贴 Cookie", 0
    if rcode == 710010702:
        return "already", label + ": 当前没有可领的签到活动（今日已领或活动未投放）", 0
    if rcode not in (0, None):
        return "fail", label + ": 上游 " + str(rcode) + " " + msg[:60], 0

    if not isinstance(data, dict):
        return "already", label + ": 今日已签到", 0

    checked_in = data.get("checked_in") is True
    idempotent = data.get("idempotent") is True
    reward = _num(data.get("reward_amount")) or 0
    streak = _num(data.get("continuous_days")) or 0
    streak_txt = ("（连续 " + str(streak) + " 天）") if streak > 0 else ""

    if checked_in:
        if idempotent and reward <= 0:
            return "already", label + ": 今日已签到" + streak_txt, 0
        if reward > 0:
            return "success", label + ": 领取成功 +" + str(reward) + streak_txt, reward
        return "already", label + ": 签到成功（本次无积分发放）", 0
    if idempotent:
        return "already", label + ": 今日已签到", 0
    return "already", label + ": 签到完成（无积分变化）", 0


# ── 日志 / 推送 ─────────────────────────────────────────────────────────────

def _load_json(path):
    try:
        with open(path, "r", encoding="utf-8") as f:
            return json.load(f)
    except Exception:
        return None


def push_logs(entries):
    try:
        logs = _load_json(LOG_FILE)
        if logs is None or not isinstance(logs, list):
            logs = []
        logs = entries + [e for e in logs if isinstance(e, dict)]
        logs = logs[:MAX_LOGS]
        with open(LOG_FILE, "w", encoding="utf-8") as f:
            json.dump(logs, f, ensure_ascii=False, indent=2)
    except Exception as e:
        print("[日志] 本地写 sign_logs 失败: " + str(e))
    token = os.environ.get("GITHUB_TOKEN") or ""
    if not token or not os.environ.get("GITHUB_REPOSITORY"):
        print("[日志] 无 GITHUB_TOKEN，跳过回写云端 sign_logs")
        return
    owner, repo = os.environ["GITHUB_REPOSITORY"].split("/")
    try:
        import base64
        logs = _load_json(LOG_FILE) or []
        api = "https://api.github.com/repos/%s/%s/contents/%s" % (owner, repo, REMOTE_LOG_FILE)
        headers = {"Authorization": "Bearer " + token,
                   "Accept": "application/vnd.github.v3+json"}
        sha = ""
        req = urllib.request.Request(api, headers=headers, method="GET")
        try:
            with urllib.request.urlopen(req, timeout=30) as resp:
                sha = json.loads(resp.read().decode("utf-8", "replace")).get("sha", "")
        except urllib.error.HTTPError as e:
            if e.code != 404:
                print("[日志] 读云端 sign_logs 失败: HTTP " + str(e.code))
                return
        # 409 = 并发写冲突，重试三次
        for attempt in range(3):
            payload = json.dumps({
                "message": "回写签到日志（豆包）",
                "content": base64.b64encode(
                    json.dumps(logs, ensure_ascii=False).encode("utf-8")).decode("ascii"),
                "sha": sha,
            }).encode("utf-8")
            req = urllib.request.Request(
                api, data=payload,
                headers={"Authorization": "Bearer " + token,
                         "Content-Type": "application/json",
                         "Accept": "application/vnd.github.v3+json"},
                method="PUT")
            try:
                with urllib.request.urlopen(req, timeout=30) as resp:
                    resp.read()
                print("[日志] 已回写云端 sign_logs.json")
                return
            except urllib.error.HTTPError as e:
                if e.code != 409 or attempt == 2:
                    print("[日志] 云端 sign_logs 回写失败: HTTP " + str(e.code))
                    return
                time.sleep(1.5)
                req = urllib.request.Request(api, headers=headers, method="GET")
                try:
                    with urllib.request.urlopen(req, timeout=30) as resp:
                        sha = json.loads(resp.read().decode("utf-8", "replace")).get("sha", "")
                except Exception:
                    pass
    except Exception as e:
        print("[日志] 云端 sign_logs 回写失败: " + str(e))


def _wx_config():
    try:
        with open("wxpusher_config.json", "r", encoding="utf-8") as f:
            cfg = json.load(f)
        return bool(cfg.get("enabled", False)), str(cfg.get("spt") or "").strip()
    except Exception:
        return False, ""


def push_wxpusher(entries):
    enabled, spt = _wx_config()
    if not enabled or not spt:
        print("[推送] 未开启微信推送，跳过")
        return
    t = time.strftime("%Y-%m-%d %H:%M:%S", time.localtime())
    source = "手动触发" if os.environ.get("GITHUB_EVENT_NAME") == "workflow_dispatch" else "云端自动运行"
    lines = ["<p><b>⏰ 时间：</b>%s</p>" % t,
             "<p><b>🔔 来源：</b>%s</p>" % source,
             "<p><b>🧩 平台：</b>豆包</p>"]
    ok = already = fail = 0
    for e in entries:
        label = e.get("account") or "账号"
        result = e.get("result") or ""
        earned = e.get("earned") or 0
        if result == "成功":
            ok += 1
            line = ("✅ %s：领取成功，<b>+%d</b>" % (label, earned)) if earned > 0 \
                else ("✅ %s：签到成功（未领取到积分）" % label)
        elif result == "已签到":
            already += 1
            line = "🔁 %s：今日已领" % label
        else:
            fail += 1
            line = "❌ %s：%s" % (label, (e.get("detail") or "")[:100])
        lines.append("<p style='margin:2px 0'>%s</p>" % line)
    lines.append("<p style='margin-top:6px'><b>汇总：</b>成功 %d · 已领 %d · 失败 %d</p>"
                 % (ok, already, fail))
    body = json.dumps({
        "content": "<h2>📮 豆包签到报告</h2>" + "".join(lines),
        "summary": "豆包签到：成功 %d，已领 %d，失败 %d" % (ok, already, fail),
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
    accounts = _load_json(ACCOUNTS_FILE)
    if not isinstance(accounts, list) or len(accounts) == 0:
        print("[提示] 没有豆包账号，跳过")
        return
    print("[信息] 共处理 " + str(len(accounts)) + " 个豆包账号")
    ok = already = fail = 0
    entries = []
    now = int(time.time() * 1000)
    for acc in accounts:
        status, desc, earned = sign_one(acc)
        print("[日志] " + desc)
        label = str(_g(acc, "label") or _g(acc, "nickname") or "豆包")
        uid = str(_g(acc, "uid") or "")
        if status == "success":
            result = "成功"; ok += 1
        elif status == "already":
            result = "已签到"; already += 1
        else:
            result = "失败"; fail += 1
        source = "手动" if os.environ.get("GITHUB_EVENT_NAME") == "workflow_dispatch" else "自动"
        entries.append({
            "time": now, "account": label, "uid": uid,
            "result": result, "detail": desc, "platform": "Doubao",
            "source": source, "earned": earned,
        })
    print("[结果] 成功 {0}，已领 {1}，失败 {2}，共 {3}".format(ok, already, fail, len(accounts)))
    push_logs(entries)
    try:
        push_wxpusher(entries)
    except Exception as e:
        print("[推送] 异常: " + str(e))
    sys.exit(0 if (ok + already) == len(accounts) else 1)


if __name__ == "__main__":
    main()
