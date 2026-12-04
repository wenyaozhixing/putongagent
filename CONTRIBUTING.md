# Contributing to PutongAgent

Thanks for taking the time to contribute. This document is short on ceremony and long on the two
things that actually matter here: **how to get a working dev loop** and **what a change has to prove
before it can land**.

## Before you start

- **Bugs and small fixes** — open an issue or send a pull request directly. No prior discussion needed.
- **New features or behaviour changes** — open an issue first and describe the problem you hit.
  PutongAgent is deliberately small; a feature that can live in an agent's own `skills/` should live
  there, not in the platform.
- **Security issues** — do **not** open a public issue. See [SECURITY.md](SECURITY.md).

## Development loop

Requires **Node.js ≥ 22.19**. On Windows you also need [Git for Windows](https://git-scm.com/download/win).

```bash
git clone https://github.com/wenyaozhixing/putongagent.git
cd putongagent

# The root and common/ui are two separate packages — both must be installed.
bash common/scripts/install.sh     # or: npm install --include=dev && npm --prefix common/ui install --include=dev

npm run typecheck                  # must pass
npm test                           # must pass (2790 tests)
npm run build                      # must succeed
npm run serve                      # then open http://127.0.0.1:8091
```

While working on the UI, `bash common/scripts/server.sh start` runs a Vite dev server on `:8092` with
hot reload and proxies `/api` to `:8091`.

`npm run typecheck`, `npm test` and `npm run build` are the three commands CI runs. If they pass
locally, the pull request is in good shape.

## What a change has to include

1. **A test that would have caught it.** Bug fix → a test that fails before and passes after.
   New behaviour → tests for the new behaviour. If something genuinely cannot be tested, say so in
   the pull request and explain why.
2. **No regressions.** Run the full suite, not just the file you touched.
3. **A commit message that explains the why.** The diff already shows the what.

## Style

- **Comments explain reasoning, not mechanics.** Write down the constraint, the failure that was
  actually observed, or the alternative that was rejected. Do not narrate what the next line does.
  When a decision came from a real incident, put the date in the comment — that is what stops the
  next person from undoing it.
- **Match the surrounding code.** Naming, error handling, and file layout in this repository are
  consistent on purpose.
- **TypeScript, no `any` escape hatches.** If a cast is genuinely needed, comment why.
- **The user-facing UI is bilingual (Chinese / English).** New strings go into
  `common/ui/src/i18n/dict.zh.ts` **and** `dict.en.ts`; the type system enforces that both have the
  same keys.

## Architecture rules that are not negotiable

These exist because breaking them caused real problems:

- **OS-specific code belongs in `platforms/`.** Nothing under `common/` should branch on
  `process.platform`.
- **The filesystem is the source of truth, Git is the version layer.** There is no database; a
  feature that wants one is probably wrong for this project.
- **Do not put commercial-only code here.** This repository is the community edition; the payment
  layer is deliberately absent (see the end of the README).
- **No telemetry, no outbound calls you did not ask for.** The platform binds to localhost and
  talks to the model providers you configure — nothing else.

## Pull request checklist

- [ ] `npm run typecheck` passes
- [ ] `npm test` passes (full suite)
- [ ] `npm run build` succeeds
- [ ] New behaviour has tests; a bug fix has a test that reproduces the bug
- [ ] UI strings added to both `dict.zh.ts` and `dict.en.ts`
- [ ] No secrets, no machine-specific absolute paths, no internal hostnames

## License

By contributing you agree that your contribution is licensed under the [MIT License](LICENSE), the
same terms as the rest of the project.
