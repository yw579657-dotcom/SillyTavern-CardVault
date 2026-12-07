#!/usr/bin/env bash
# =============================================================================
# Card Vault 后端一键安装
# -----------------------------------------------------------------------------
# 用法：
#   curl -fsSL https://raw.githubusercontent.com/yw579657-dotcom/SillyTavern-CardVault/main/install.sh \
#     | bash -s -- /path/to/SillyTavern
#
#   选项：
#     --port 8000              酒馆端口（自检用，默认 8000）
#     --docker 容器名            Docker 部署：把后端拷进容器再重启
#     --dry-run                 只打印将要做什么，不写任何文件
#     --no-restart              装完不重启（自己重启）
#
# 它做四件事：
#   1. 备份 config.yaml
#   2. 把 enableServerPlugins / enableUserAccounts 置为 true
#   3. 下载 backend/index.mjs 到 <ST>/plugins/card-vault/index.mjs
#   4. 重启酒馆并自检（未登录返回 401/403 = 插件已挂上；404 = 没挂）
#
# 只做这几件事，不碰角色卡、不碰聊天、不碰其他插件。
# =============================================================================
set -euo pipefail

RAW="https://raw.githubusercontent.com/yw579657-dotcom/SillyTavern-CardVault/main/backend/index.mjs"
ST_ROOT=""
PORT="8000"
DOCKER=""
DRY=0
RESTART=1

while [ $# -gt 0 ]; do
    case "$1" in
        --port)       PORT="${2:-}"; shift 2 ;;
        --docker)     DOCKER="${2:-}"; shift 2 ;;
        --dry-run)    DRY=1; shift ;;
        --no-restart) RESTART=0; shift ;;
        -h|--help)    sed -n '2,26p' "$0" 2>/dev/null || echo "见 README"; exit 0 ;;
        *)            ST_ROOT="$1"; shift ;;
    esac
done

say()  { printf '\033[36m[card-vault]\033[0m %s\n' "$*"; }
warn() { printf '\033[33m[card-vault]\033[0m %s\n' "$*" >&2; }
die()  { printf '\033[31m[card-vault]\033[0m %s\n' "$*" >&2; exit 1; }
run()  { if [ "$DRY" = 1 ]; then printf '  (dry-run) %s\n' "$*"; else eval "$@"; fi; }

# --- 1. 找酒馆根目录 ----------------------------------------------------------
if [ -z "$ST_ROOT" ]; then
    for c in "$PWD" /opt/sillytavern /root/sillytavern "$HOME/SillyTavern" /app; do
        if [ -f "$c/config.yaml" ] && [ -f "$c/public/script.js" ]; then ST_ROOT="$c"; break; fi
    done
fi
[ -n "$ST_ROOT" ] || die "找不到酒馆目录。请显式指定：bash install.sh /path/to/SillyTavern"
[ -f "$ST_ROOT/config.yaml" ] || die "$ST_ROOT 下没有 config.yaml，这不是酒馆根目录"
[ -f "$ST_ROOT/public/script.js" ] || warn "$ST_ROOT 下没有 public/script.js —— 仍继续，但请确认路径"

ST_ROOT="$(cd "$ST_ROOT" && pwd)"
say "酒馆目录：$ST_ROOT"

if [ -n "$DOCKER" ]; then
    command -v docker >/dev/null || die "你指定了 --docker 但本机没有 docker 命令"
    docker inspect "$DOCKER" >/dev/null 2>&1 || die "找不到容器：$DOCKER"
    # 容器内的酒馆目录
    IN_DOCKER="$(docker inspect "$DOCKER" --format '{{range .Mounts}}{{if eq .Destination "/home/node/app"}}{{.Source}}{{end}}{{end}}')"
    if [ -n "$IN_DOCKER" ]; then
        say "容器 $DOCKER 的挂载：$IN_DOCKER  ← 直接在这里写文件即可"
        ST_ROOT="$IN_DOCKER"
    else
        die "容器 $DOCKER 没有挂载 /home/node/app；请把酒馆目录做成挂载再运行，或用 docker cp 手动拷"
    fi
fi

# --- 2. 备份 config.yaml ------------------------------------------------------
STAMP="$(date +%Y%m%d-%H%M%S)"
run "cp -a \"$ST_ROOT/config.yaml\" \"$ST_ROOT/config.yaml.bak-cardvault-$STAMP\""
say "config.yaml 已备份为 config.yaml.bak-cardvault-$STAMP"

# --- 3. 开两个开关 -----------------------------------------------------------
set_kv() {
    local k="$1" v="$2" f="$3"
    if grep -qE "^[[:space:]]*${k}:" "$f"; then
        run "sed -i -E 's|^[[:space:]]*${k}:.*$|${k}: ${v}|' \"$f\""
        say "  $k → $v（原有键，改值）"
    else
        run "printf '\\n%s: %s\\n' '$k' '$v' >> \"$f\""
        say "  $k → $v（新增键）"
    fi
}
say "检查 config.yaml 开关："
set_kv enableServerPlugins true "$ST_ROOT/config.yaml"
set_kv enableUserAccounts true "$ST_ROOT/config.yaml"
warn "注意：enableUserAccounts=true 会要求登录才能访问。多用户是分库的前提，单用户也建议开着。"

# --- 4. 放后端 ---------------------------------------------------------------
say "下载后端 → $ST_ROOT/plugins/card-vault/index.mjs"
run "mkdir -p \"$ST_ROOT/plugins/card-vault\""
if [ "$DRY" = 1 ]; then
    run "curl -fsSL \"$RAW\" -o \"$ST_ROOT/plugins/card-vault/index.mjs\""
else
    curl -fsSL "$RAW" -o "$ST_ROOT/plugins/card-vault/index.mjs" || die "下载失败，检查网络或 GitHub 可达性"
    [ -s "$ST_ROOT/plugins/card-vault/index.mjs" ] || die "下载到的文件是空的"
    say "  已落地：$(wc -c < "$ST_ROOT/plugins/card-vault/index.mjs") B"
fi

# --- 5. 重启 ---------------------------------------------------------------
if [ "$RESTART" = 1 ]; then
    if [ -n "$DOCKER" ]; then
        run "docker restart \"$DOCKER\""
    elif systemctl list-unit-files 2>/dev/null | grep -qE '^sillytavern.*\.service'; then
        run "systemctl restart sillytavern"
    elif command -v pm2 >/dev/null && pm2 list 2>/dev/null | grep -qi sillytavern; then
        run "pm2 restart sillytavern"
    else
        warn "没识别出进程管理器 —— 请手动重启酒馆（后端 .mjs 不是热加载）。"
    fi
else
    say "--no-restart：跳过重启，记得自己重启酒馆。"
fi

# --- 6. 自检 ---------------------------------------------------------------
if [ "$DRY" = 1 ]; then
    say "dry-run 结束，没有写入任何文件。"
    exit 0
fi
if [ "$RESTART" = 0 ]; then
    say "--no-restart：跳过自检。重启酒馆后用浏览器打开面板确认即可。"
    exit 0
fi

say "等待酒馆起来并自检（最多 40 秒）…"
CODE=""
for i in $(seq 1 20); do
    sleep 2
    CODE="$(curl -s -o /dev/null -m 5 -w '%{http_code}' "http://127.0.0.1:$PORT/api/plugins/card-vault/status" || true)"
    [ -n "$CODE" ] && [ "$CODE" != "000" ] && break
done

case "$CODE" in
    200)      say "✅ 自检通过（200）" ;;
    401|403)  say "✅ 自检通过（未登录返回 $CODE，说明路由已挂上，属于正常）" ;;
    404)      die "❌ 自检失败：404 —— 插件没挂上。检查 enableServerPlugins 是否为 true、目录是否为 plugins/card-vault/index.mjs、酒馆是否真的重启了。" ;;
    000|"")   die "❌ 连不上 http://127.0.0.1:$PORT —— 酒馆还没起来，或端口不是 $PORT（用 --port 指定）。" ;;
    *)        warn "自检返回 $CODE —— 请用浏览器登录后再看面板。" ;;
esac

cat <<'EOF'

后端装好了。前端还需要在酒馆里点一次：
  「扩展程序」→「安装扩展程序」→
  https://github.com/yw579657-dotcom/SillyTavern-CardVault
然后刷新页面，角色管理面板按钮行最右会出现 🗄。

回退：
  删掉 <ST>/plugins/card-vault/ 目录；
  把 config.yaml.bak-cardvault-<时间戳> 覆盖回 config.yaml；
  重启酒馆。
EOF
