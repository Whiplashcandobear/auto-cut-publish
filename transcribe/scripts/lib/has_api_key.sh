# 检测是否有可用的 VOLCENGINE_API_KEY（非致命，不退出）。
# 查找顺序与 load_api_key.sh 一致，但只判断有没有，不取用、不报错退出。
# 调用方先设置 SCRIPT_DIR=脚本所在目录；source 本文件后 $HAS_API_KEY=1/0。

_skill_dir="$(dirname "$SCRIPT_DIR")"
HAS_API_KEY=0
API_KEY="${VOLCENGINE_API_KEY:-}"

if [ -z "$API_KEY" ]; then
  for _ef in "${VOLCENGINE_ENV_FILE:-}" "$_skill_dir/.env" "$(dirname "$_skill_dir")/.env"; do
    [ -n "$_ef" ] && [ -f "$_ef" ] || continue
    API_KEY=$(grep '^VOLCENGINE_API_KEY=' "$_ef" | head -1 | cut -d'=' -f2- | tr -d '\r\n ')
    [ -n "$API_KEY" ] && break
  done
fi

[ -n "$API_KEY" ] && HAS_API_KEY=1
