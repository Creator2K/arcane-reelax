#!/usr/bin/env python3
"""给 web/dist 的 HTML 注入 crypto.randomUUID 兜底脚本（幂等）。

仅在纯 HTTP（非安全上下文）部署时需要；重新 npm run build 之后需要再次执行本脚本。
可通过环境变量 REELAX_WEB_DIST / REELAX_SHIM_FILE 覆盖默认路径。
"""
import os
import pathlib

SCRIPT_DIR = pathlib.Path(__file__).resolve().parent
REPO_ROOT = SCRIPT_DIR.parent

MARK_BEGIN = '<!-- reelax-insecure-context-shim: start -->'
MARK_END = '<!-- reelax-insecure-context-shim: end -->'
SHIM_PATH = pathlib.Path(os.environ.get('REELAX_SHIM_FILE', str(SCRIPT_DIR / 'insecure-context-shim.html')))
DIST_DIR = pathlib.Path(os.environ.get('REELAX_WEB_DIST', str(REPO_ROOT / 'web' / 'dist')))
ANCHOR = '<meta charset="UTF-8" />'

SHIM = SHIM_PATH.read_text(encoding='utf-8')
changed = []
for name in ('index.html', 'admin.html'):
    p = DIST_DIR / name
    if not p.exists():
        continue
    text = p.read_text(encoding='utf-8')
    if MARK_BEGIN in text and MARK_END in text:
        # 已在位，先移除旧块再插入，方便升级脚本
        start = text.index(MARK_BEGIN)
        end = text.index(MARK_END) + len(MARK_END) + 1
        text = text[:start] + text[end:]
    if ANCHOR not in text:
        print('SKIP %s: anchor not found' % name)
        continue
    text = text.replace(ANCHOR, ANCHOR + '\n' + SHIM.rstrip('\n'), 1)
    p.write_text(text, encoding='utf-8')
    changed.append(name)

print('PATCHED:', ', '.join(changed) if changed else 'none')
