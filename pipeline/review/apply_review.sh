#!/usr/bin/env bash
# M4 回灌胶水（薄封装）：解析自身位置后交给 node，避免在任意 cwd 下调用时路径错乱。
# 用法与参数见 apply_review.js 头部注释。
set -euo pipefail

SKILL_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
exec node "${SKILL_DIR}/pipeline/review/apply_review.js" "$@"
