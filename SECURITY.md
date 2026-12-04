# Security Policy

## Reporting a vulnerability

**Please do not open a public issue for a security problem.**

Report it privately, either way:

- GitHub's [private vulnerability reporting](https://github.com/wenyaozhixing/putongagent/security/advisories/new)
- Email `wenyaozhixing@qq.com` with `[SECURITY]` in the subject

Please include: what you found, how to reproduce it, the version or commit you tested, and what an
attacker could do with it. A proof of concept helps enormously but is not required.

**What to expect**: an acknowledgement within a few days. If the report is valid we will fix it,
credit you in the advisory unless you prefer otherwise, and coordinate disclosure timing with you.
This is a small project maintained alongside a commercial product, so please allow reasonable time
before disclosing publicly.

## Scope

PutongAgent is a **self-hosted, localhost-first** application. That shapes what counts as a
vulnerability:

**In scope**

- Authentication or authorization bypass in the local API (e.g. reaching another agent's data)
- Path traversal, arbitrary file read/write, or command injection via any API route or asset field
- Anything that lets a malicious **agent workspace or marketplace item** execute code outside its
  intended permissions once installed
- Credential leakage: model API keys, channel tokens, or agent passwords written to logs, git
  history, or files readable by other local users
- Cross-site scripting in the UI (including via agent-generated markdown or tool output)

**Out of scope**

- The platform is designed to run **local work with the privileges of the user who started it**. An
  agent that can run `bash` can do what that user can do — this is the documented design, not a
  vulnerability.
- Anyone with local shell access to the same user account
- Missing security headers on a service that binds to `127.0.0.1`
- Denial of service from prompts or models
- Issues that require a modified local copy of the platform itself
- Vulnerabilities in third-party model providers or the model APIs you configure

## Supported versions

Fixes land on `main` and in the next release. There are no maintained backport branches for older
tags; if you are running an old build, upgrading is the fix.

## What we do to keep the repository clean

- A pre-publication gate (`common/scripts/leak-gate.sh`) checks for credentials, personal data,
  machine-specific paths, and license inconsistencies. CI runs the test suite on every push.
- Credentials are never committed: the platform stores model connections and channel tokens in the
  local data directory, which is outside version control.
