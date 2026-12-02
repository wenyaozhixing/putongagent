import type { ModelConnectionStore } from "../../engine/model-connections/store.js";
import { discoverOpenAICompatibleModels } from "../../engine/runtime/model-catalog.js";
import type { Route } from "../router.js";
import { readJson } from "../http.js";

export function createModelConnectionRoutes(store: ModelConnectionStore, onChanged: () => void = () => undefined): Route[] {
  return [
    { method: "GET", path: "/api/model-connections", handler: () => store.list() },
    {
      method: "POST",
      path: "/api/model-connections",
      handler: async ({ request }) => {
        const saved = await store.upsert(await readJson(request) as never);
        onChanged();
        return saved;
      },
    },
    {
      method: "DELETE",
      path: "/api/model-connections/:id",
      handler: async ({ params }) => { await store.remove(params.id!); onChanged(); return { ok: true }; },
    },
    {
      // Diagnostic probe: reports why a configured provider shows no models instead of failing silently.
      method: "GET",
      path: "/api/model-connections/:id/models",
      handler: async ({ params }) => {
        // 连接不存在是"资源不存在"，交给 router 回 404；只有"连接在、但探测失败"才用
        // 200 + `error` 这份诊断形状——调用方要能把两者分开。
        const connection = await store.resolve(params.id!);
        try {
          // 只有 OpenAI 兼容端点才探得到：`discoverOpenAICompatibleModels` 看到空 `baseUrl` 直接返回，
          // 以前把这份「没探过」说成「对方返回了空列表」——只配了 Anthropic 地址的合法连接被冤枉。
          if (!connection.baseUrl) {
            return { models: [], error: "这条连接只配了 Anthropic 地址：平台不探测这类端点，请在上面的模型列表里手写模型名（或用运行时自带的默认模型）" };
          }
          const models = await discoverOpenAICompatibleModels(connection, { allowStale: false });
          return { models: models.map((model) => ({ id: model.id, name: model.name ?? model.id })), error: models.length ? undefined : "该提供商的 /models 返回了空列表" };
        } catch (error) {
          return { models: [], error: error instanceof Error ? error.message : String(error) };
        }
      },
    },
  ];
}
