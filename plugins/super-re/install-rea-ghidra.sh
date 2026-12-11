#!/usr/bin/env bash
# =============================================================================
# install-rea-ghidra.sh — 一键安装 REA + Ghidra（快速路径，免源码编译）
#
# 背景：官方 Ghidra 发布包只在 x86_64 / Windows 自带反编译器。在 arm64 Linux
# 上需要自己编译（单线程约 15-20 分钟）。本脚本优先使用预编译的 arm64 反编译
# 器包（rea-ghidra-arm64-decompiler-12.1.4.tar.gz，仅 ~2MB），几秒完成。
#
# 三种运行方式：
#   1) 从 GitHub 仓库直接跑（推荐，无需先下载任何东西）：
#        curl -fsSL https://raw.githubusercontent.com/Jack-kd/rea-quick-install/main/install-rea-ghidra.sh | sudo bash
#   2) 本地有套件目录：
#        sudo bash install-rea-ghidra.sh
#   3) 自定义参数：
#        sudo bash install-rea-ghidra.sh --ghidra-zip /path/ghidra_12.1.4_PUBLIC_*.zip   # 用本地 Ghidra 包
#        sudo bash install-rea-ghidra.sh --decompiler-tgz /path/rea-ghidra-arm64-*.tar.gz
#        sudo bash install-rea-ghidra.sh --compile          # 强制源码编译反编译器
#        sudo bash install-rea-ghidra.sh --skip-rea         # 只装 Ghidra
#        sudo bash install-rea-ghidra.sh --skip-ghidra      # 初级版本：只装 JDK+rea+JADX（纯 APK 逆向，省 543MB）
#        sudo bash install-rea-ghidra.sh --install-dir /opt/ghidra_12.1.4_PUBLIC
#        sudo bash install-rea-ghidra.sh --no-cache         # 装完不保留 zip 缓存
#
# 特性：
#   * 断点续传 + zip 缓存复用（网络中断不重来，重装秒过）
#   * **镜像优先**：加速镜像排在官方源之前，并带「慢速放弃」——某源速率持续过低会自动换下一个
#   * 预编译反编译器缺失时自动从仓库拉取
#   * 自动下载 JADX 桥接（REA_JADX_MCP_JAR），装完即可分析 APK
#   * 幂等：已装好的部分自动跳过
#
# v0.1.1 修复（重要）：
#   此前下载源把 GitHub 官方源排在第一位，且 download_resume 只判断「是否报错」不看速率，
#   于是官方源能连上但只有 ~10 KB/s 时会一直挂着慢慢下（543MB 约 13 小时），永不回退到
#   快 40 倍的镜像。现改为：① 镜像排前、官方源兜底；② 连续 DL_SPEED_TIME 秒低于
#   DL_SPEED_LIMIT 即放弃换源。实测：官方源 10 秒放弃，镜像 543MB 约 20 分钟完成。
#   可用环境变量覆盖：DL_SPEED_LIMIT（默认 51200 B/s）、DL_SPEED_TIME（默认 20 秒）。
#
# 前置条件：Linux（x86_64 / aarch64）、root、Node.js 22.19+/24.11+/26+ 与 npm。
# JDK 21 脚本会自动 apt 安装。
# =============================================================================

set -euo pipefail

# ---------- 常量 ----------
GITHUB_REPO="Jack-kd/rea-quick-install"
REPO_BRANCH="main"
RELEASE_TAG="v1.0"
GHIDRA_VERSION="12.1.4"
GHIDRA_RELEASE_TAG="Ghidra_12.1.4_build"
GHIDRA_ZIP_NAME="ghidra_12.1.4_PUBLIC_20260921.zip"
GHIDRA_SHA256="ddac49f903da9d5bac833e5cc79395098b9c33cfd3279be5f31bd00387d2d4db"
TGZ_NAME="rea-ghidra-arm64-decompiler-${GHIDRA_VERSION}.tar.gz"
JADX_VERSION="0.7.1"
JADX_JAR_NAME="jadx-headless-mcp-${JADX_VERSION}-all.jar"
JADX_SHA256="6e5eacf500b64292bfb73c49797c1958f6ee44646e43e868039ae7feb573ff75"
JADX_URL="https://github.com/1013503897/jadx-headless-mcp/releases/download/v${JADX_VERSION}/${JADX_JAR_NAME}"
JADX_INSTALL_DIR="${JADX_INSTALL_DIR:-/opt/rea-install-kit}"

# apktool 2.9.3 —— 由 rea-tools 插件从本仓库 Release asset 拉取（镜像优先），SHA256 校验
APKTOOL_VERSION="2.9.3"
APKTOOL_JAR_NAME="apktool_${APKTOOL_VERSION}.jar"
APKTOOL_SHA256="7956eb04194300ce0d0a84ad18771eebc94b89fb8d1ddcce8ea4c056818646f4"
APKTOOL_URL="https://github.com/Jack-kd/dsh-plugins/releases/download/rea-tools-v0.2.11/${APKTOOL_JAR_NAME}"

# arm64 反编译器预编译包（v0.2.6 修复）：
# 旧版从 Jack-kd/rea-quick-install 仓库 raw 拉取，但该仓库的这个文件匿名 raw 访问返回 404
# （带 token 才能下、且仅 ~10KB/s、182 秒），导致装环境时反编译器永远下不下来。
# 现改放本仓库 Release asset（与 apktool 同处 rea-tools-v0.2.11）——匿名可达、走镜像 3 秒下完。
# TGZ_SHA256 用于下载后校验（实测 a232eba2...，与包内 checksums.txt 的 decompile/sleigh 一致）。
TGZ_URL="https://github.com/Jack-kd/dsh-plugins/releases/download/rea-tools-v0.2.11/${TGZ_NAME}"
TGZ_SHA256="a232eba2ee437d230b4d0704bcd06776d4534aee3041bae0c9843dcb2b6ed073"

OFFICIAL_URL="https://github.com/NationalSecurityAgency/ghidra/releases/download/${GHIDRA_RELEASE_TAG}/${GHIDRA_ZIP_NAME}"
REPO_RELEASE_URL="https://github.com/${GITHUB_REPO}/releases/download/${RELEASE_TAG}/${GHIDRA_ZIP_NAME}"
REPO_RAW_BASE="https://raw.githubusercontent.com/${GITHUB_REPO}/${REPO_BRANCH}"
# 下载候选（按顺序尝试；可用 GHIDRA_MIRRORS_EXTRA 环境变量在前面追加）
#
# v0.1.1 关键修复：镜像排在官方源**之前**。
# 官方源（github.com / raw.githubusercontent.com）在国内通常极慢（实测 ~10 KB/s，
# 甚至完全超时），镜像可达数百 KB/s 以上。旧顺序把官方源放第一，
# 配合 download_resume 的"能连上就不回退"行为，会把安装拖到十几小时。
# 官方源仍保留在末尾兜底：万一镜像全部失效、而本机恰好能直连 GitHub，仍可装上。
# ── 镜像列表（2026-11 实测重建）─────────────────────────────────────────
# 这些是**回退用**的镜像（真正首选是 installer/accel-download.mjs 的并发竞速选路）。
# 已剔除的差镜像：
#   · ghproxy.net —— HTTP 000 已死链，旧版每次安装都白等一次超时
#   · ghfast.top  —— **对 Ghidra 543MB 直接返回 403**，而旧版把它放在列表第一位，
#                    导致每次装 Ghidra 都先撞 403 再切换（白等）；小文件虽能下
#                    (124~136KB/s)，但三资产通吃才是基本要求，故整体剔除
# 保留的镜像实测（单连接采样，越小越好）：
#   gh.acmsz.top   Ghidra 93KB/s | jadx 206 | apktool 206
#   gh-proxy.com   Ghidra 87KB/s | jadx 88KB/s | apktool 140KB/s
#   ghgo.de5.net   Ghidra 63KB/s | jadx 206 | apktool 206
# 说明：顺序仅作启发，多线程 + 竞速选路会自动选当前最快的。
GHIDRA_MIRRORS=(
  "https://gh.acmsz.top/${OFFICIAL_URL}"                    # 实测 Ghidra 93KB/s（当前最快）
  "https://gh-proxy.com/${OFFICIAL_URL}"                    # 实测 Ghidra 87KB/s
  "https://ghgo.de5.net/${OFFICIAL_URL}"                    # 实测 Ghidra 63KB/s
  "https://gh.jjj.gv.uy/${OFFICIAL_URL}"                    # TTFB 最快 5.63s
  "https://github.chenc.dev/${OFFICIAL_URL}"                # TTFB 5.82s
  "${REPO_RELEASE_URL}"                                     # 本仓库 Release（若日后上传了该包会自动命中）
  "${OFFICIAL_URL}"                                         # GitHub 官方源（兜底）
)
JADX_MIRRORS=(
  "https://gh.acmsz.top/${JADX_URL}"
  "https://gh-proxy.com/${JADX_URL}"
  "https://ghgo.de5.net/${JADX_URL}"
  "https://gh.jjj.gv.uy/${JADX_URL}"
  "https://github.chenc.dev/${JADX_URL}"
  "https://cfgh.ikgy.top/${JADX_URL}"
  "https://ghproxy.icu/${JADX_URL}"
  "${JADX_URL}"                                             # GitHub 官方源（兜底）
)
APKTOOL_MIRRORS=(
  "https://gh.acmsz.top/${APKTOOL_URL}"
  "https://gh-proxy.com/${APKTOOL_URL}"
  "https://ghgo.de5.net/${APKTOOL_URL}"
  "https://gh.jjj.gv.uy/${APKTOOL_URL}"
  "https://github.chenc.dev/${APKTOOL_URL}"
  "https://cfgh.ikgy.top/${APKTOOL_URL}"
  "https://ghproxy.icu/${APKTOOL_URL}"
  "${APKTOOL_URL}"                                          # GitHub 官方源（兜底）
)
if [[ -n "${GHIDRA_MIRRORS_EXTRA:-}" ]]; then
  read -r -a GHIDRA_MIRRORS_EXTRA_ARR <<< "${GHIDRA_MIRRORS_EXTRA}"
  GHIDRA_MIRRORS=("${GHIDRA_MIRRORS_EXTRA_ARR[@]}" "${GHIDRA_MIRRORS[@]}")
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" 2>/dev/null && pwd 2>/dev/null || echo '')"
if [[ "${SCRIPT_DIR}" == "" || "${SCRIPT_DIR}" == "/dev"* || "${SCRIPT_DIR}" == "-" ]]; then
  SCRIPT_DIR="/tmp/rea-install-run"
  mkdir -p "${SCRIPT_DIR}"
fi
DEFAULT_TGZ="${SCRIPT_DIR}/${TGZ_NAME}"

# ---------- 参数 ----------
INSTALL_DIR="${GHIDRA_INSTALL_DIR:-/opt/ghidra_${GHIDRA_VERSION}_PUBLIC}"
GHIDRA_ZIP=""
DECOMPILER_TGZ="${DEFAULT_TGZ}"
ZIP_CACHE_DIR="${ZIP_CACHE_DIR:-/var/cache/rea-install}"
FORCE_COMPILE=0
SKIP_REA=0
SKIP_GHIDRA=0
KEEP_ZIP=1

while [[ $# -gt 0 ]]; do
  case "$1" in
    --install-dir) INSTALL_DIR="$2"; shift 2 ;;
    --ghidra-zip)  GHIDRA_ZIP="$2";  shift 2 ;;
    --decompiler-tgz) DECOMPILER_TGZ="$2"; shift 2 ;;
    --compile)     FORCE_COMPILE=1; shift ;;
    --skip-rea)    SKIP_REA=1; shift ;;
    --skip-ghidra) SKIP_GHIDRA=1; shift ;;
    --no-cache)    KEEP_ZIP=0; shift ;;
    --version)     echo "Ghidra ${GHIDRA_VERSION}"; exit 0 ;;
    -h|--help)     sed -n '2,70p' "${BASH_SOURCE[0]}"; exit 0 ;;
    *) echo "未知参数: $1 (--help 查看用法)"; exit 1 ;;
  esac
done

log()  { printf '\033[1;34m[REA安装]\033[0m %s\n' "$*"; }
warn() { printf '\033[1;33m[警告]\033[0m %s\n' "$*"; }
die()  { printf '\033[1;31m[失败]\033[0m %s\n' "$*" >&2; exit 1; }

has_cmd() { command -v "$1" >/dev/null 2>&1; }

# 快速读取全局 rea-agents 版本（不调用慢速的 npm ls）
rea_version() {
  local pfx="$(dirname "$(dirname "$(command -v node)")")"
  local pkg="${pfx}/lib/node_modules/rea-agents/package.json"
  if [[ -f "${pkg}" ]]; then
    node -p "require('${pkg}').version" 2>/dev/null || true
  fi
}



# 断点续传下载：curl -C - / wget -c；成功返回 0
#
# v0.1.1 关键修复：加入「慢速放弃」（slow-abort）。
# 背景：GitHub 官方源在国内常能连上、但只有 ~10 KB/s。旧实现只判断「是否报错」，
# 于是会一直挂在官方源上慢慢下（543MB 约需 13 小时），永不回退到快 40 倍的镜像。
# 现在：若连续 SPEED_TIME 秒平均速率低于 SPEED_LIMIT，则主动放弃并返回非 0，
# 由调用方换下一个源。已下载的部分保留（-C -），可继续断点续传。
DL_SPEED_LIMIT="${DL_SPEED_LIMIT:-51200}"   # 50 KB/s
DL_SPEED_TIME="${DL_SPEED_TIME:-20}"        # 持续 20 秒低于阈值即放弃
# ── 内置加速（v0.2.0 新增）────────────────────────────────────────────
# 目标：**不依赖 gh-accel 插件**，super-re 自己也能多线程加速下载。
# 做法：内置 installer/accel-download.mjs（提取自 gh-accel v2.10.7，经 6 轮 62MB
# 实测验证），提供「并发竞速选路 + 多线程分片 + 断点续传 + 停滞看门狗」。
# 三层兜底，保证**永远不会比没有加速更差**：
#   ① Node 模块（多线程 + 动态测速选路）
#   ② curl -C -（现有单连接逻辑，含低速放弃）
#   ③ wget -c
ACCEL_JS="$(dirname "$(readlink -f "$0" 2>/dev/null || echo "$0")")/installer/accel-download.mjs"
# 加速下载：仅用于 GitHub 直链；非 GitHub 源或 node 不可用时返回非 0 让上层回退
accel_download() {
  local url="$1" out="$2"
  # 只在满足条件时启用：node 存在 + 模块存在 + 是 GitHub 链接
  command -v node >/dev/null 2>&1 || return 1
  [[ -f "${ACCEL_JS}" ]] || return 1
  [[ "${url}" == *github.com/* || "${url}" == *githubusercontent.com/* || "${url}" == *codeload.github.com/* ]] || return 1
  # 允许用户禁用（排查问题时用 SUPER_RE_NO_ACCEL=1）
  [[ "${SUPER_RE_NO_ACCEL:-0}" == "1" ]] && return 1
  log "  加速下载（多线程+动态选路）：$(basename "${out}")"
  # 选路状态文件：加速核心选路完成后写入真实命中路线（mirror=true/false + host）。
  # install-manager 轮询此文件，仅在确为镜像时向 UI 显示「正在用镜像下载」。
  # 每次下载开始先删除旧状态：若本次加速失败回落 curl，就不会残留上一阶段的镜像提示
  # （curl 回落时不提示——无法确认其最终路线，宁可不报也不误报）。
  local pick_file="${REA_PICK_STATE:-/var/cache/rea-install/.accel-pick.json}"
  mkdir -p "$(dirname "${pick_file}")" 2>/dev/null || true
  rm -f "${pick_file}" 2>/dev/null || true
  node "${ACCEL_JS}" --url "${url}" --out "${out}" --threads "${ACCEL_THREADS:-8}" --prefer mirror --pick-file "${pick_file}"
}

download_resume() {
  local url="$1" out="$2"
  # ── 第 ① 层：内置加速模块 ──
  # 注意：accel_download 内部已含「分片失败换路线/续传」，失败即代表所有镜像都不行，
  # 此时回落到 curl 再试一次官方源，作为最后兜底。
  if accel_download "${url}" "${out}"; then
    if [[ -s "${out}" ]]; then return 0; fi
  fi
  [[ "${SUPER_RE_NO_ACCEL:-0}" == "1" ]] || warn "加速模块未成功，回落到 curl 单连接"
  # ── 第 ② 层：curl 断点续传（原有逻辑）──
  # v0.2.5 修复：不再 `2>/dev/null` 丢弃 curl 的 stderr。
  # 旧写法把**错误信息**（404 / 超时 / TLS 失败）也一起丢了，失败时日志一片空白，
  # 无从判断是「网络问题」还是「源没有这个文件」。
  # 现在用 --no-progress-meter 关掉进度条噪音（进度改由 install-manager 轮询
  # 输出文件大小计算，比解析 curl 的 \r 进度行可靠得多），但保留真正的错误输出。
  if has_cmd curl; then
    # 注：曾试过用 --resolve 预绑 IP 来跳过系统 DNS（本机 8.8.8.8 不可达，
    # 系统解析要等 5.1s），但实测**反而更慢甚至失败**（31.7s 失败 vs 12s 成功）：
    # GitHub 有多个入口 IP，getent 拿到的那个未必可达/最优，而 curl 自己的
    # 连接逻辑会重试多个 IP。所以这里保持原样，不传 --resolve。
    curl -fL -C - --retry 3 --connect-timeout 15 --retry-delay 2 \
      --speed-limit "${DL_SPEED_LIMIT}" --speed-time "${DL_SPEED_TIME}" \
      --no-progress-meter \
      -o "${out}" "${url}"
  elif has_cmd wget; then
    # ── 第 ③ 层：wget（无等价低速判定，用 --timeout 兜住完全卡死）──
    wget -c -q --tries 3 --timeout 15 -O "${out}" "${url}"
  else
    return 1
  fi
}

# ---------- 0. 磁盘空间预检（v0.2.5）----------
# 完整安装约需 800MB（Ghidra 543 + JDK 148 + JADX 41 + 解压余量）。
# 旧版没有预检：空间不足时下到一半才失败，还留下坏缓存、下次续传又失败。
# 这里在**任何下载开始前**检查目标目录可用空间，不足直接给出明确提示。
check_disk_space() {
  local need_mb="$1" target_dir="$2" label="$3"
  local probe_dir="${target_dir}"
  # 目标目录可能还不存在 → 向上找到第一个存在的父目录再量
  while [[ ! -d "${probe_dir}" && "${probe_dir}" != "/" ]]; do probe_dir="$(dirname "${probe_dir}")"; done
  local avail_mb
  avail_mb="$(df -Pm "${probe_dir}" 2>/dev/null | awk 'NR==2 {print $4}')"
  if [[ -z "${avail_mb}" ]]; then
    warn "无法读取 ${label} 所在磁盘可用空间，跳过预检"
    return 0
  fi
  if [[ "${avail_mb}" -lt "${need_mb}" ]]; then
    die "${label} 空间不足：${probe_dir} 仅剩 ${avail_mb} MB，需要至少 ${need_mb} MB。请清理磁盘后重试。"
  fi
  log "空间预检通过：${label} 可用 ${avail_mb} MB（需要 ${need_mb} MB）"
}
# 下载缓存（/var/cache）与安装目录（/opt）通常同一分区，但分开检查更稳妥
check_disk_space 900 "${ZIP_CACHE_DIR}" "Ghidra 下载缓存"
check_disk_space 500 "${INSTALL_DIR}" "安装目录"

# ---------- 1. 平台检测 ----------
ARCH="$(uname -m)"
case "${ARCH}" in
  x86_64|amd64)  GHIDRA_OSDIR="linux_x86_64" ;;
  aarch64|arm64) GHIDRA_OSDIR="linux_arm_64" ;;
  *) die "不支持的架构: ${ARCH}（仅支持 x86_64 / aarch64 Linux）" ;;
esac
log "架构: ${ARCH} → Ghidra 平台目录 os/${GHIDRA_OSDIR}"

# ---------- 2. JDK 21+ ----------
if java -version 2>&1 | grep -qE 'version "([2-9][0-9]|[3-9][0-9]|2[1-9])\.'; then
  JAVA_MAJOR="$(java -version 2>&1 | sed -nE 's/.*version "([0-9]+).*/\1/p')"
  log "检测到 Java ${JAVA_MAJOR}，跳过 JDK 安装"
else
  log "未找到 JDK 21+，尝试通过 apt 安装 openjdk-21-jdk-headless ..."
  if has_cmd apt-get; then
    apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y openjdk-21-jdk-headless
  else
    die "无 apt 且未安装 JDK 21+，请先安装 JDK 21 或更高版本"
  fi
fi
JAVA_HOME_DEFAULT="$(dirname "$(dirname "$(readlink -f "$(command -v java)")")")"
log "JAVA_HOME 建议: ${JAVA_HOME_DEFAULT}"

# ---------- 3. Node.js + rea-agents ----------
if [[ "${SKIP_REA}" -eq 0 ]]; then
  if ! has_cmd node || ! has_cmd npm; then
    die "未找到 node/npm。请先安装 Node.js 22.x(>=22.19)/24.x(>=24.11)/26+ 再运行"
  fi
  NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
  if [[ "${NODE_MAJOR}" -lt 22 ]]; then
    die "Node.js 版本过低 (v$(node -v))，REA 需要 22.19+/24.11+/26+"
  fi
  if [[ -z "$(rea_version)" ]]; then
    log "安装 rea-agents（npm，走镜像）..."
    npm install --global rea-agents || npm install --global rea-agents --registry=https://registry.npmmirror.com
  else
    log "检测到已安装 rea-agents: $(rea_version)"
  fi
fi

# ---------- 4. Ghidra 发布包（断点续传 + zip 缓存）----------
# v0.2.0：--skip-ghidra 时整段跳过（初级版本：只装 JDK + rea-agents + JADX，
# 用于纯 APK 逆向。Ghidra 是可选增强，APK 分析完全不依赖它）。
if [[ "${SKIP_GHIDRA}" -eq 1 ]]; then
  log "跳过 Ghidra（--skip-ghidra：初级版本，仅 APK 逆向）"
elif [[ -z "${GHIDRA_ZIP}" && -d "${INSTALL_DIR}" ]]; then
  log "检测到已存在的 Ghidra 安装: ${INSTALL_DIR}，跳过下载"
else
  if [[ -n "${GHIDRA_ZIP}" ]]; then
    [[ -f "${GHIDRA_ZIP}" ]] || die "本地 Ghidra zip 不存在: ${GHIDRA_ZIP}"
    log "使用本地 Ghidra 包: ${GHIDRA_ZIP}"
  else
    mkdir -p "${ZIP_CACHE_DIR}"
    ZIP_CACHE="${ZIP_CACHE_DIR}/${GHIDRA_ZIP_NAME}"
    if [[ -f "${ZIP_CACHE}" ]]; then
      log "发现 zip 缓存: ${ZIP_CACHE}"
      if has_cmd sha256sum; then
        if [[ "$(sha256sum "${ZIP_CACHE}" | awk '{print $1}')" == "${GHIDRA_SHA256}" ]]; then
          log "缓存校验通过，直接复用（无需重新下载）"
        else
          warn "缓存校验失败，删除后重新下载"
          rm -f "${ZIP_CACHE}"
        fi
      fi
    fi
    if [[ ! -f "${ZIP_CACHE}" ]]; then
      log "下载 Ghidra ${GHIDRA_VERSION} (${GHIDRA_ZIP_NAME}, ~543MB，断点续传) ..."
      ok=0
      for url in "${GHIDRA_MIRRORS[@]}"; do
        log "  尝试: ${url}"
        if download_resume "${url}" "${ZIP_CACHE}"; then
          if has_cmd sha256sum && [[ "$(sha256sum "${ZIP_CACHE}" | awk '{print $1}')" == "${GHIDRA_SHA256}" ]]; then
            ok=1; break
          else
            warn "下载完成但校验失败，清理后换下一个源"
            rm -f "${ZIP_CACHE}"
          fi
        fi
      done
      [[ "${ok}" -eq 1 ]] || die "所有下载源都失败了（残留文件已保留在 ${ZIP_CACHE}，可断点重跑本脚本继续）"
    fi
    GHIDRA_ZIP="${ZIP_CACHE}"
  fi
  log "校验 SHA-256 ..."
  if has_cmd sha256sum && [[ -n "${GHIDRA_SHA256}" ]]; then
    echo "${GHIDRA_SHA256}  ${GHIDRA_ZIP}" | sha256sum -c - || die "Ghidra zip SHA-256 校验失败"
  fi
  log "解压到 ${INSTALL_DIR} ..."
  # 无论 unzip 还是 jar，都展开到一个「临时根目录」，再统一把内容放到 INSTALL_DIR。
  # 旧版 jar 分支会在 INSTALL_DIR *内部* `jar xf`，而 Ghidra zip 的顶层目录就是
  # ghidra_12.1.4_PUBLIC，于是解压出 INSTALL_DIR/ghidra_12.1.4_PUBLIC/ 的嵌套目录，
  # 导致 application.properties 探测不到、UI 误判成「未装 Ghidra」。统一走临时根目录可根治。
  PARENT="$(dirname "${INSTALL_DIR}")"
  mkdir -p "${PARENT}"
  STAGE_ROOT="${INSTALL_DIR}.unpacking.$$"
  rm -rf "${STAGE_ROOT}" && mkdir -p "${STAGE_ROOT}"
  if has_cmd unzip; then
    unzip -q "${GHIDRA_ZIP}" -d "${STAGE_ROOT}"
  elif has_cmd jar; then
    (cd "${STAGE_ROOT}" && jar xf "${GHIDRA_ZIP}")
  else
    rm -rf "${STAGE_ROOT}"
    die "无 unzip/jar，无法解压"
  fi
  # zip 顶层若带单个根目录（Ghidra zip 的顶层就是 ghidra_12.1.4_PUBLIC），把该根目录
  # 的内容整体搬到 INSTALL_DIR；否则直接把展开内容搬过去。双重保险防嵌套。
  rm -rf "${INSTALL_DIR}"
  if [[ -d "${STAGE_ROOT}/$(basename "${INSTALL_DIR}")" && \
        ! -f "${STAGE_ROOT}/$(basename "${INSTALL_DIR}")/Ghidra/application.properties" && \
        -f "${STAGE_ROOT}/$(basename "${INSTALL_DIR}")/$(basename "${INSTALL_DIR}")/Ghidra/application.properties" ]]; then
    # 罕见双嵌套（展开根目录内又套同名目录）：把内层那个同名目录的内容搬到 INSTALL_DIR
    mv "${STAGE_ROOT}/$(basename "${INSTALL_DIR}")/$(basename "${INSTALL_DIR}")" "${INSTALL_DIR}"
  else
    mv "${STAGE_ROOT}/$(basename "${INSTALL_DIR}")" "${INSTALL_DIR}"
  fi
  rm -rf "${STAGE_ROOT}"
  [[ -f "${INSTALL_DIR}/Ghidra/application.properties" ]] || die "解压后未找到 Ghidra 主目录（application.properties 缺失）: ${INSTALL_DIR}"
  if [[ "${KEEP_ZIP}" -eq 0 ]]; then
    rm -f "${ZIP_CACHE}"
    log "已按要求删除 zip 缓存"
  fi
fi

# ---------- 4.5 JADX 桥接（REA APK 分析依赖 REA_JADX_MCP_JAR）----------
JADX_JAR_PATH="${JADX_INSTALL_DIR}/${JADX_JAR_NAME}"
if [[ "${SKIP_REA}" -eq 1 ]]; then
  log "跳过 JADX（--skip-rea）"
elif [[ -f "${JADX_JAR_PATH}" ]] && echo "${JADX_SHA256}  ${JADX_JAR_PATH}" | sha256sum -c - >/dev/null 2>&1; then
  log "JADX 桥接已存在且校验通过: ${JADX_JAR_PATH}"
else
  log "下载 JADX 桥接（REA APK 分析用，40MB，断点续传）..."
  mkdir -p "${JADX_INSTALL_DIR}"
  ok=0
  for url in "${JADX_MIRRORS[@]}"; do
    log "  尝试: ${url}"
    if download_resume "${url}" "${JADX_JAR_PATH}"; then
      if echo "${JADX_SHA256}  ${JADX_JAR_PATH}" | sha256sum -c - >/dev/null 2>&1; then
        ok=1; break
      else
        warn "JADX 下载完成但校验失败，清理后换下一个源"
        rm -f "${JADX_JAR_PATH}"
      fi
    fi
  done
  [[ "${ok}" -eq 1 ]] || die "JADX 桥接下载失败（残留文件在 ${JADX_JAR_PATH}，可断点重跑）"
  log "JADX 桥接就绪: ${JADX_JAR_PATH}"
fi

# ---------- 4.6 apktool（REA 配合资源的解包/回编，与小包共用 JADX 桥接组件目录）----------
# apktool 是独立于 JADX 的配套工具：JADX 反编译 dex→Java，apktool 用于解包/改资源/回编，
# 两者配合使用（分析用 REA/JADX，改包用 apktool）。安装脚本在此一并备好，避免新用户
# 用到时再去单独下载。与 JADX 同一套「镜像优先 + 断点续传 + SHA256 校验」管线。
APKTOOL_JAR_PATH="${JADX_INSTALL_DIR}/${APKTOOL_JAR_NAME}"
if [[ "${SKIP_REA}" -eq 1 ]]; then
  log "跳过 apktool（--skip-rea）"
elif [[ -f "${APKTOOL_JAR_PATH}" ]] && echo "${APKTOOL_SHA256}  ${APKTOOL_JAR_PATH}" | sha256sum -c - >/dev/null 2>&1; then
  log "apktool 已存在且校验通过: ${APKTOOL_JAR_PATH}"
else
  log "下载 apktool（配合 REA 解包/回编，23MB，断点续传）..."
  mkdir -p "${JADX_INSTALL_DIR}"
  ok=0
  for url in "${APKTOOL_MIRRORS[@]}"; do
    log "  尝试: ${url}"
    if download_resume "${url}" "${APKTOOL_JAR_PATH}"; then
      if echo "${APKTOOL_SHA256}  ${APKTOOL_JAR_PATH}" | sha256sum -c - >/dev/null 2>&1; then
        ok=1; break
      else
        warn "apktool 下载完成但校验失败，清理后换下一个源"
        rm -f "${APKTOOL_JAR_PATH}"
      fi
    fi
  done
  [[ "${ok}" -eq 1 ]] || die "apktool 下载失败（残留文件在 ${APKTOOL_JAR_PATH}，可断点重跑）"
  log "apktool 就绪: ${APKTOOL_JAR_PATH}"
fi

# ---------- 5. 反编译器（decompile + sleigh）----------
DECOMPILER_DIR="${INSTALL_DIR}/Ghidra/Features/Decompiler/os/${GHIDRA_OSDIR}"

build_decompiler_from_source() {
  local cpp="${INSTALL_DIR}/Ghidra/Features/Decompiler/src/decompile/cpp"
  [[ -d "${cpp}" ]] || die "未找到反编译器源码目录: ${cpp}"
  has_cmd g++ || die "需要 g++ 编译器（apt-get install -y g++ make zlib1g-dev bison flex）"
  cd "${cpp}"
  mkdir -p "${DECOMPILER_DIR}"
  log "编译 decompile（并行 make -j$(nproc)）..."
  make ghidra_opt OSDIR="${GHIDRA_OSDIR}" ARCH_TYPE= -j"$(nproc)"
  cp ghidra_opt "${DECOMPILER_DIR}/decompile"
  log "编译 sleigh（并行 make -j$(nproc)）..."
  make sleigh_opt OSDIR="${GHIDRA_OSDIR}" ARCH_TYPE= -j"$(nproc)"
  cp sleigh_opt "${DECOMPILER_DIR}/sleigh"
  chmod +x "${DECOMPILER_DIR}/decompile" "${DECOMPILER_DIR}/sleigh"
  log "反编译器编译完成"
}

if [[ "${SKIP_GHIDRA}" -eq 1 ]]; then
  log "跳过反编译器（--skip-ghidra）"
elif [[ "${FORCE_COMPILE}" -eq 1 ]]; then
  build_decompiler_from_source
elif [[ "${GHIDRA_OSDIR}" == "linux_x86_64" ]]; then
  log "x86_64 发布包自带反编译器，无需处理"
elif [[ -x "${DECOMPILER_DIR}/decompile" && -x "${DECOMPILER_DIR}/sleigh" ]]; then
  log "反编译器已存在且可执行，跳过"
else
  # 预编译包：本地目录 → 本仓库 Release asset（v0.2.6 修复，见顶部 TGZ_URL 注释）
  if [[ ! -f "${DECOMPILER_TGZ}" ]]; then
    log "未在本目录找到 ${TGZ_NAME}，尝试从仓库 Release 拉取..."
    TGZ_TMP="$(mktemp -d)"
    # 直接传原始 GitHub release URL：download_resume → accel_download 会自动套镜像竞速选路
    # （不要再手动拼镜像前缀，否则会被加速核心二次拼接成双重前缀——见 v0.2.4 修复）。
    ok=0
    if download_resume "${TGZ_URL}" "${TGZ_TMP}/${TGZ_NAME}"; then
      # 校验整包 sha256，防止镜像返回错误内容
      if [[ -z "${TGZ_SHA256}" ]] || ! has_cmd sha256sum \
         || [[ "$(sha256sum "${TGZ_TMP}/${TGZ_NAME}" | awk '{print $1}')" == "${TGZ_SHA256}" ]]; then
        ok=1
      else
        warn "反编译器包 sha256 校验失败，清理后重试"
        rm -f "${TGZ_TMP}/${TGZ_NAME}"
      fi
    fi
    [[ "${ok}" -eq 1 ]] || die "预编译反编译器下载失败，可改用 --compile 从源码编译"
    DECOMPILER_TGZ="${TGZ_TMP}/${TGZ_NAME}"
  fi
  if [[ -f "${DECOMPILER_TGZ}" ]]; then
    log "使用预编译反编译器包: ${DECOMPILER_TGZ}"
    mkdir -p "${DECOMPILER_DIR}"
    tar xzf "${DECOMPILER_TGZ}" -C "${DECOMPILER_DIR}" --strip-components=1
    chmod +x "${DECOMPILER_DIR}/decompile" "${DECOMPILER_DIR}/sleigh" 2>/dev/null || true
    if [[ -f "${DECOMPILER_DIR}/checksums.txt" ]]; then
      (cd "${DECOMPILER_DIR}" && sha256sum -c checksums.txt) || warn "预编译包校验失败，建议改用 --compile"
    fi
  fi
fi

# ---------- 6. rea 包装脚本（固化环境变量）----------
# DSH/容器 shell 不加载 .bashrc，普通环境变量无法持久化，用包装脚本解决
if [[ "${SKIP_REA}" -eq 0 ]]; then
  REA_BIN="$(command -v rea || true)"
  if [[ -n "${REA_BIN}" ]]; then
    # 判断 REA_BIN 是否已是本脚本生成的包装脚本（而非原始的 .mjs 软链）
    IS_WRAPPER=0
    grep -q "REA wrapper: guarantees Ghidra + JADX env" "${REA_BIN}" 2>/dev/null && IS_WRAPPER=1

    if [[ "${IS_WRAPPER}" -eq 0 ]]; then
      # 首次安装：rea 指向 .mjs（软链或普通文件），取出真实脚本路径
      REA_SCRIPT="$(readlink -f "${REA_BIN}" 2>/dev/null || true)"
      if [[ -z "${REA_SCRIPT}" || ! -f "${REA_SCRIPT}" ]]; then
        REA_SCRIPT="${REA_BIN}"
      fi
    else
      # 已存在包装脚本：从里面取回它 exec 的 .mjs 路径，避免自我嵌套
      REA_SCRIPT="$(sed -n 's/^exec \/usr\/bin\/env node "\(.*\)" "\$@"$/\1/p' "${REA_BIN}" | head -1)"
      [[ -n "${REA_SCRIPT}" && -f "${REA_SCRIPT}" ]] || REA_SCRIPT=""
    fi

    # v0.2.0 修复：只要目标是包装脚本就重写一次（而非仅在首次安装时写）。
    # 否则「初级版本 → 升级到升级版本」时，旧包装脚本不含 GHIDRA_INSTALL_DIR 且永不刷新，
    # 导致 shell 里直接跑 `rea analyze` 找不到 Ghidra。
    if [[ -n "${REA_SCRIPT}" && "${REA_SCRIPT}" == *.mjs ]]; then
      rm -f "${REA_BIN}"
      # --skip-ghidra 时不导出 GHIDRA_INSTALL_DIR，避免把 rea 指向不存在的安装目录
      if [[ "${SKIP_GHIDRA}" -eq 1 ]]; then
        GHIDRA_EXPORT_LINE="# 初级版本：未安装 Ghidra，不设置 GHIDRA_INSTALL_DIR"
      else
        GHIDRA_EXPORT_LINE="export GHIDRA_INSTALL_DIR=\"\${GHIDRA_INSTALL_DIR:-${INSTALL_DIR}}\""
      fi
      cat > "${REA_BIN}" <<WRAPPER
#!/usr/bin/env bash
# REA wrapper: guarantees Ghidra + JADX env for analysis in DSH shells.
${GHIDRA_EXPORT_LINE}
export JAVA_HOME="\${JAVA_HOME:-${JAVA_HOME_DEFAULT}}"
export REA_JADX_MCP_JAR="\${REA_JADX_MCP_JAR:-${JADX_JAR_PATH}}"
export REA_APKTOOL_JAR="\${REA_APKTOOL_JAR:-${APKTOOL_JAR_PATH}}"
exec /usr/bin/env node "${REA_SCRIPT}" "\$@"
WRAPPER
      chmod +x "${REA_BIN}"
      if [[ "${SKIP_GHIDRA}" -eq 1 ]]; then
        log "已为 rea 创建环境变量包装脚本（初级版本：GHIDRA_INSTALL_DIR 未设置，REA_JADX_MCP_JAR=${JADX_JAR_PATH}）"
      else
        log "已为 rea 创建环境变量包装脚本（GHIDRA_INSTALL_DIR=${INSTALL_DIR}，REA_JADX_MCP_JAR=${JADX_JAR_PATH}）"
      fi
    fi
  fi
fi

# ---------- 7. 验证 ----------
log "运行 rea doctor 验证..."
rea doctor 2>&1 | grep -E "healthy:|  - name: (ghidra|ghidra-native_decompiler|ghidra-version)|ok: (true|false)" | head -16 || true

log "===================================================="
if [[ "${SKIP_GHIDRA}" -eq 1 ]]; then
  log " 安装完成！（初级版本：仅 APK 逆向）"
  log "   apktool:   ${APKTOOL_JAR_PATH}"
  log "   JADX 桥接:  ${JADX_JAR_PATH}"
  log "   rea:       $(rea_version || echo '(未安装 rea)')"
  log "   注意:      未安装 Ghidra，原生二进制分析（rea_analyze / rea_function）不可用"
  log "              如需升级，可在「设置 → 通用 → REA 逆向环境」中安装升级版本"
  log " 快速上手:"
  log "   APK:    rea inspect-android-package <apk>; rea inspect-android-class <apk> <类名>"
else
  log " 安装完成！（升级版本：APK + 原生二进制）"
  log "   apktool:    ${APKTOOL_JAR_PATH}"
  log "   Ghidra:     ${INSTALL_DIR}"
  log "   反编译器:  ${DECOMPILER_DIR}/decompile"
  log "   JADX 桥接:  ${JADX_JAR_PATH}"
  log "   rea:       $(rea_version || echo '(未安装 rea)')"
  log " 快速上手:"
  log "   原生:   rea analyze <二进制路径>; rea function <路径> --procedure <函数名>"
  log "   APK:    rea inspect-android-package <apk>; rea inspect-android-class <apk> <类名>"
fi
log "===================================================="
