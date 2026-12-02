import type { IncomingMessage, ServerResponse } from "node:http";
import { ApiError, send } from "./http.js";
import { ConflictError, InvalidInputError, NotFoundError } from "../engine/errors.js";

export interface RouteContext {
  request: IncomingMessage;
  url: URL;
  /** Path parameters captured from ":name" segments, e.g. "/api/agents/:name" -> { name: "demo" }. */
  params: Record<string, string>;
}

export interface Route {
  method: "GET" | "POST" | "PUT" | "DELETE" | "PATCH";
  /** Path pattern with ":param" segments. Routes match in registration order. */
  path: string;
  /** Success status (default 200). */
  status?: number;
  /** When true the handler writes the response itself (e.g. SSE); no JSON send wrapping. */
  raw?: boolean;
  handler: (context: RouteContext, response?: ServerResponse) => Promise<unknown> | unknown;
}

export function createRouter(routes: Route[]) {
  return async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    const encoding = request.headers["accept-encoding"];
    try {
      if (request.method === "OPTIONS") return send(response, 204, null, encoding);
      const url = new URL(request.url ?? "/", "http://localhost");
      const segments = url.pathname.split("/").filter(Boolean).map((segment) => {
        try { return decodeURIComponent(segment); } catch { return segment; }
      });
      for (const route of routes) {
        const params = matchRoute(route, request.method ?? "", segments);
        if (!params) continue;
        const result = await route.handler({ request, url, params }, response);
        if (route.raw) return; // handler owns the response lifecycle
        return send(response, route.status ?? 200, result, encoding);
      }
      send(response, 404, { error: "Not found" }, encoding);
    } catch (error) {
      // 400 有两类：请求体不是 JSON（SyntaxError）与参数本身不合法（InvalidInputError，如 `/api/agents/%20`）。
      const status = error instanceof ApiError ? error.status
        : error instanceof InvalidInputError ? 400
        : error instanceof NotFoundError ? 404
        : error instanceof ConflictError ? 409
        : error instanceof SyntaxError ? 400
        : 500;
      send(response, status, {
        error: error instanceof Error ? error.message : String(error),
        // `code` 与 `extra` 只在 ApiError 带得出来时出现：旧调用方不受影响，界面按需读。
        ...(error instanceof ApiError && error.code ? { code: error.code } : {}),
        ...(error instanceof ApiError && error.extra ? error.extra : {}),
      }, request.headers["accept-encoding"]);
    }
  };
}

function matchRoute(route: Route, method: string, segments: string[]): Record<string, string> | null {
  if (route.method !== method) return null;
  const pattern = route.path.split("/").filter(Boolean);
  if (pattern.length !== segments.length) return null;
  const params: Record<string, string> = {};
  for (let i = 0; i < pattern.length; i++) {
    const part = pattern[i]!;
    if (part.startsWith(":")) params[part.slice(1)] = segments[i]!;
    else if (part !== segments[i]) return null;
  }
  return params;
}
