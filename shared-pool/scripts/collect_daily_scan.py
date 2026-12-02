#!/usr/bin/env python3
"""收集最近 N 小时所有 agent 的会话/任务素材，压成一份精简素材文件，供 LLM 提炼改进点。

用法: python3 collect_daily_scan.py [输出路径] [小时数]
默认输出 /tmp/proto-daily-scan.md，窗口 24h。
"""
import json
import re
import sys
import time
from datetime import datetime
from pathlib import Path

AGENTS = Path('/home/ylb/.local/share/proto-agent/agents')
OUT = Path(sys.argv[1] if len(sys.argv) > 1 else '/tmp/proto-daily-scan.md')
HOURS = int(sys.argv[2]) if len(sys.argv) > 2 else 24
CUTOFF = time.time() - HOURS * 3600
MAX_BYTES = 150_000          # 素材总上限，保证可被一次读入
PER_SESSION_USER = 2         # 每会话最多取几条用户消息
SIGNAL = re.compile(r'失败|报错|错误|不对|错了|重来|超时|无法|不能|纠正|不应该|应该|漏|忘了|bug|failed|error|timeout', re.I)


def cut(s, n):
    s = re.sub(r'\s+', ' ', (s or '')).strip()
    return s[:n] + ('…' if len(s) > n else '')


def parse(path):
    try:
        d = json.loads(path.read_text(encoding='utf-8', errors='ignore'))
    except Exception:
        return None
    msgs = d.get('messages') or []
    users, signals = [], []
    for m in msgs:
        role, text = m.get('role'), m.get('text') or ''
        if not text:
            continue
        if role == 'user':
            if len(users) < PER_SESSION_USER:
                users.append(cut(text, 220))
            elif SIGNAL.search(text):
                signals.append(cut(text, 200))
        elif SIGNAL.search(text):
            signals.append(cut(text, 200))
    last_asst = ''
    for m in reversed(msgs):
        if m.get('role') == 'assistant' and (m.get('text') or '').strip():
            last_asst = cut(m['text'], 320)
            break
    return {
        'id': d.get('id', path.stem)[:8],
        'agent': d.get('agent') or path.parent.parent.name,
        'status': d.get('status') or d.get('executionStatus') or '?',
        'ts': d.get('updatedAt') or d.get('createdAt') or '',
        'msgs': len(msgs),
        'users': users,
        'asst': last_asst,
        'signals': signals[:3],
    }


def main():
    lines = [f'# 扫描窗口：最近 {HOURS}h（截至 {datetime.now():%Y-%m-%d %H:%M}）', '']
    size = 0
    total_sessions, total_tasks = 0, 0
    if not AGENTS.is_dir():
        lines.append(f'!! agent 目录不存在: {AGENTS}')
    for adir in sorted(AGENTS.iterdir()):
        if not adir.is_dir():
            continue
        sdir = adir / 'sessions'
        rows = []
        if sdir.is_dir():
            for f in sdir.glob('*.json'):
                try:
                    if f.stat().st_mtime < CUTOFF:
                        continue
                except OSError:
                    continue
                r = parse(f)
                if r:
                    rows.append(r)
        rows.sort(key=lambda r: r['ts'])
        tasks = []
        tdir = adir / 'tasks'
        if tdir.is_dir():
            for f in tdir.glob('*.md'):
                try:
                    if f.stat().st_mtime >= CUTOFF:
                        tasks.append(f.name)
                except OSError:
                    pass
        if not rows and not tasks:
            continue
        total_sessions += len(rows)
        total_tasks += len(tasks)
        lines.append(f'## {adir.name} — 会话 {len(rows)} · 任务 {len(tasks)}')
        if tasks:
            lines.append(f'  任务文件变更: {", ".join(tasks[:6])}')
        for r in rows:
            lines.append(f'- [{r["id"]}] {r["ts"][:16]} · {r["status"]} · {r["msgs"]}条')
            for u in r['users']:
                lines.append(f'  U: {u}')
            if r['asst']:
                lines.append(f'  A: {r["asst"]}')
            for s in r['signals']:
                lines.append(f'  ! {s}')
        lines.append('')
        size = len('\n'.join(lines))
        if size > MAX_BYTES:
            lines.append('（素材达到上限，后续 agent 省略）')
            break
    head = f'会话 {total_sessions} 个 · 任务变更 {total_tasks} 个'
    lines.insert(1, head)
    OUT.parent.mkdir(parents=True, exist_ok=True)
    OUT.write_text('\n'.join(lines), encoding='utf-8')
    print(f'OK {OUT} {OUT.stat().st_size}B | {head}')


if __name__ == '__main__':
    main()
