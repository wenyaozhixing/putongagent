# API Routes

HTTP endpoints live here, one module per resource (`agents`, `sessions`, `runtime`).

- Each module exports a `create<Resource>Routes(deps)` function returning route definitions.
- Handlers validate input, call platform services in `engine/`, and throw `ApiError` for
  non-500 failures; matching and error mapping live in `server/router.ts`.
- Route order matters where a literal segment could be captured by a `:param`
  (e.g. `/api/agents/summary` before `/api/agents/:name`).
