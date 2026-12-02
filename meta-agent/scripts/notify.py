#!/usr/bin/env python3
"""Best-effort failure notification."""
import sys
from datetime import datetime


def notify(subject: str, body: str) -> None:
    print(f"[{datetime.now():%Y-%m-%d %H:%M:%S}] {subject}\n{body}", flush=True)


if __name__ == "__main__":
    notify(sys.argv[1] if len(sys.argv) > 1 else "Meta-Agent", " ".join(sys.argv[2:]))
