#!/usr/bin/env bash
# render.sh — 分页排版 + Playwright 截图一键脚本
#
# 用法:
#   ./render.sh                          # 默认截图到 ./my-pages/
#   ./render.sh --output=./out           # 自定义输出目录
#   ./render.sh --scale=3                # 3x 分辨率
#   ./render.sh --config='{"dropCap":false}'  # 覆盖排版配置
#
# 完整参数列表见 scripts/screenshot-pages.ts --help
# 排版配置项见 pages/paged-render.ts 中的 PagedConfig 类型

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
cd "$SCRIPT_DIR"

# 找到 bun 可执行文件
if command -v bun &>/dev/null; then
  BUN=bun
elif [ -x "$HOME/.bun/bin/bun" ]; then
  BUN="$HOME/.bun/bin/bun"
else
  echo "错误: 未找到 bun，请先安装: curl -fsSL https://bun.sh/install | bash"
  exit 1
fi

# 确保依赖已安装
if [ ! -d "node_modules" ]; then
  echo "安装依赖..."
  "$BUN" install
fi

# 确保 Playwright 浏览器已安装
if [ ! -d "$HOME/Library/Caches/ms-playwright" ] && [ ! -d "$HOME/.cache/ms-playwright" ]; then
  echo "安装 Playwright Chromium..."
  npx playwright install chromium
fi

# 默认参数
OUTPUT="./my-pages"
SCALE=2
EXTRA_ARGS=()

# 解析参数
for arg in "$@"; do
  case "$arg" in
    --output=*) OUTPUT="${arg#*=}" ;;
    --scale=*)  SCALE="${arg#*=}" ;;
    *)          EXTRA_ARGS+=("$arg") ;;
  esac
done

echo "=== 分页排版 + 截图 ==="
echo "输出目录: $OUTPUT"
echo "缩放倍率: ${SCALE}x"
echo ""

"$BUN" run scripts/screenshot-pages.ts \
  --output="$OUTPUT" \
  --scale="$SCALE" \
  "${EXTRA_ARGS[@]+"${EXTRA_ARGS[@]}"}"

echo ""
echo "完成！截图保存在: $OUTPUT"
