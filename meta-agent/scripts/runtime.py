#!/usr/bin/env python3
"""Meta-Agent shared runtime: locking, logging and Agent CLI invocation."""
import fcntl
import json
import os
import subprocess
from pathlib import Path

AGENT_DIR = Path(__file__).resolve().parent.parent
LOCK_FILE = os.environ.get("AGENT_LOCK_FILE", "/tmp/meta-agent.lock")
DEFAULT_MODEL = os.environ.get("AGENT_MODEL", "mimo-v2.5")
DEFAULT_TIMEOUT = int(os.environ.get("AGENT_TIMEOUT", "3600"))
AGENT_CLI_TEMPLATE = os.environ.get("AGENT_CLI_TEMPLATE", "claude -p {prompt} --model {model} --dangerously-skip-permissions --max-turns 100")
RESUME_FLAG = os.environ.get("AGENT_RESUME_FLAG", "--resume")


def acquire_lock():
    fd = os.open(LOCK_FILE, os.O_CREAT | os.O_RDWR)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        os.close(fd)
        return None
    return fd


def release_lock(fd):
    fcntl.flock(fd, fcntl.LOCK_UN)
    os.close(fd)


def call_agent(prompt, *, model=DEFAULT_MODEL, timeout=DEFAULT_TIMEOUT, session_id=None, dry_run=False):
    if dry_run:
        return "[dry-run]"
    cmd = AGENT_CLI_TEMPLATE.format(prompt=json.dumps(prompt), model=model)
    if session_id and RESUME_FLAG:
        cmd += f" {RESUME_FLAG} {session_id}"
    try:
        result = subprocess.run(cmd, shell=True, capture_output=True, text=True, timeout=timeout, cwd=AGENT_DIR)
    except subprocess.TimeoutExpired:
        return None
    output = (result.stdout or "").strip()
    return output or None


def has_substance(raw):
    return bool(raw and raw.strip() and not raw.startswith("[dry-run]"))
