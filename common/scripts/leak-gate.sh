#!/usr/bin/env bash
# leak-gate —— 开源/分发前的「内容级」闸门。
#
# 为什么需要它：.gitignore 只能挡「哪些文件不提交」，挡不住「提交的文件里写了什么」。
# 一次公开仓库 push 不可撤回，所以凡是可能被导出到公开树的东西，先过这五道。
#
# 用法：
#   bash common/scripts/leak-gate.sh                # 审当前仓库（tracked 文件）
#   bash common/scripts/leak-gate.sh --dir <候选树>  # 审已经导出的候选社区树
#   bash common/scripts/leak-gate.sh --gate 3        # 只跑第 3 道
#
# 退出码：0 全过；1 有拦截项。每道自打印 PASS/FAIL 与命中行。
# 判据来源：docs 里的合规审查产物（P0 C-01/C-02/C-03/C-05/C-06），日期 2026-11-18。

set -u
DIR=""
GATE=""
while [ $# -gt 0 ]; do
  case "$1" in
    --dir) DIR="$2"; shift 2 ;;
    --gate) GATE="$2"; shift 2 ;;
    -h|--help) sed -n '2,20p' "$0"; exit 0 ;;
    *) echo "未知参数: $1" >&2; exit 2 ;;
  esac
done

if [ -n "$DIR" ]; then
  [ -d "$DIR" ] || { echo "目录不存在: $DIR" >&2; exit 2; }
  FILES=$(cd "$DIR" && find . -type f -not -path './.git/*' | sed 's#^\./##' | LC_ALL=C sort)
  grep_files() { (cd "$DIR" && printf '%s\n' "$FILES" | tr '\n' '\0' | xargs -0 grep -nIH -E "$1" 2>/dev/null) | grep -v '^common/scripts/leak-gate\.sh:'; }
  list_files() { printf '%s\n' "$FILES"; }
else
  # 必须排除闸门自身：它里面写着匹配串，不排除就会「自己撞自己」，这道闸门等于永远失败（2026-12-02 实测）。
  grep_files() { git grep -nIE "$1" 2>/dev/null | grep -v '^common/scripts/leak-gate\.sh:'; }
  list_files() { git -c core.quotepath=false ls-files; }
fi

fail=0
want() { [ -z "$GATE" ] || [ "$GATE" = "$1" ]; }

# 1) 凭据与第三方身份：微信商户号 / AppID / 支付公钥 ID / 常见密钥前缀
if want 1; then
  # 用「形状」而不是真实值：把真实商户号写进匹配串等于把凭据随仓公开，而且会让本道闸门永远 FAIL。
  hits=$(grep_files 'wx[0-9a-f]{18}|HUB_WX_MCH_ID\s*[=:]\s*[0-9]{10}|PUB_KEY_ID_[0-9A-Z]{4,}|sk-[A-Za-z0-9]{16,}|ghp_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16}|-----BEGIN [A-Z ]*PRIVATE KEY-----')
  if [ -n "$hits" ]; then echo "FAIL 1 凭据/第三方身份"; echo "$hits"; fail=1; else echo "PASS 1 凭据/第三方身份"; fi
fi

# 2) PII：手机号、身份证形态（测试里的假号豁免）
if want 2; then
  hits=$(grep_files '1[3-9][0-9]{9}|[0-9]{17}[0-9Xx]' | grep -vE '(^|/)(tests?|__tests__)/|\.test\.(ts|tsx|js|py):')
  if [ -n "$hits" ]; then echo "FAIL 2 PII"; echo "$hits"; fail=1; else echo "PASS 2 PII"; fi
fi

# 3) 本机路径与内网主机：只看真实用户名，测试夹具的占位用户名不算
if want 3; then
  # 测试里的用户名是夹具（`prettyPath("/home/ylb/x", "/home/ylb")` 这类），与第 2 道一致豁免 tests。
  hits=$(grep_files '/home/ylb|/Users/[A-Za-z0-9_]+/Desktop|root@[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+' | grep -vE '(^|/)(tests?|__tests__)/|\.test\.(ts|tsx|js|py):')
  if [ -n "$hits" ]; then echo "FAIL 3 本机路径/内网主机"; echo "$hits"; fail=1; else echo "PASS 3 本机路径/内网主机"; fi
fi

# 4) 目录白名单：这些目录出现即失败（社区树不该有它们）
if want 4; then
  hits=$(list_files | grep -E '^(hub|website|build|brand|vendor|agents|runtime|sessions)/|^docs/(发布文档|保留问题)/|/\.data/|/dsh-vendor-packages/')
  if [ -n "$hits" ]; then
    echo "FAIL 4 目录白名单（命中 $(printf '%s\n' "$hits" | wc -l) 个文件）"
    printf '%s\n' "$hits" | awk -F/ '{print $1"/"$2}' | sort | uniq -c | sort -rn | head -20
    fail=1
  else echo "PASS 4 目录白名单"; fi
fi

# 5) 许可与商业口径：公开面必须有 LICENSE，且不泄露分成/定价/®
if want 5; then
  if [ ! -f "${DIR:-.}/LICENSE" ]; then echo "FAIL 5 无 LICENSE（公开仓无许可 = 默认保留所有权利）"; fail=1; fi
  hits=$(grep_files '®' | grep -vE '^(website|hub)/' | head -20)
  if [ -n "$hits" ]; then echo "FAIL 5 商标 ®（未注册不得使用）"; echo "$hits"; fail=1; fi
  # 只看「公开面文案」，代码里的分成常量不算泄漏（那是实现细节，不是对外承诺）。
  hits=$(grep_files '分成|定价|revenue_share|REVENUE_SHARE' | grep -E '^(README|LICENSE|NOTICE|CONTRIBUTING|CHANGELOG)' | head -10)
  if [ -n "$hits" ]; then echo "FAIL 5 公开文案里的商业口径"; echo "$hits"; fail=1; fi
  if [ -f "${DIR:-.}/LICENSE" ] && [ "$fail" -eq 0 ]; then echo "PASS 5 许可/商业口径"; fi
fi

if [ "$fail" -eq 0 ]; then echo "===== 总判定: 可以公开 ====="; exit 0; else echo "===== 总判定: 拦下 ====="; exit 1; fi
