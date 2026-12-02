#!/usr/bin/env python3
"""用 QQ 邮箱 SMTP 发信。凭证读 .secrets/mail.json（host/port/user/password/to）。

用法: python3 send_mail.py --subject "标题" --body-file /tmp/x.md [--to a@b.com]
      python3 send_mail.py --subject "标题" --body "正文"
"""
import argparse
import json
import smtplib
import ssl
import sys
from email.message import EmailMessage
from pathlib import Path

CFG = Path(__file__).resolve().parent.parent / '.secrets' / 'mail.json'


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--subject', required=True)
    ap.add_argument('--body')
    ap.add_argument('--body-file')
    ap.add_argument('--to')
    a = ap.parse_args()

    if not CFG.is_file():
        sys.exit(f'ERROR: 缺少凭证文件 {CFG}（需 host/port/user/password/to）')
    cfg = json.loads(CFG.read_text(encoding='utf-8'))
    for k in ('host', 'user', 'password'):
        if not cfg.get(k):
            sys.exit(f'ERROR: 凭证缺少字段 {k}（{CFG}）')

    body = a.body
    if a.body_file:
        body = Path(a.body_file).read_text(encoding='utf-8')
    if not body:
        sys.exit('ERROR: 需要 --body 或 --body-file')
    to = a.to or cfg.get('to')
    if not to:
        sys.exit('ERROR: 没有收件人（--to 或 mail.json 的 to）')

    msg = EmailMessage()
    msg['Subject'] = a.subject
    msg['From'] = cfg['user']
    msg['To'] = to
    msg.set_content(body)

    host = cfg.get('host', 'smtp.qq.com')
    port = int(cfg.get('port', 465))
    try:
        with smtplib.SMTP_SSL(host, port, context=ssl.create_default_context(), timeout=30) as s:
            s.login(cfg['user'], cfg['password'])
            s.send_message(msg)
    except Exception as e:
        sys.exit(f'ERROR: 发送失败 {type(e).__name__}: {e}')
    print(f'OK 已发送 -> {to}')


if __name__ == '__main__':
    main()
