import { useCallback, useEffect, useState } from "react";
import { Cpu } from "lucide-react";
import { api } from "../api";
import { modelShortId, modelTooltip, runtimeLabel } from "../catalog";
import { RuntimeModelForm } from "../components/runtime-model-form";
import { SettingsSection } from "../components/settings-section";
import { ErrorBanner } from "../components/shared";
import type { Agent, AgentSettingsPayload, ModelConnection, RuntimeInfo, SettingsPatch } from "../types";
import { useT } from "../i18n/locale";
import type { MsgKey } from "../i18n";

interface AgentSettingsProps {
  agent: Agent;
  runtimes: RuntimeInfo[];
  runtimesLoaded: boolean;
  connections: ModelConnection[];
  /** 保存后让上层重拉 Agent，缓存里的 runtime.yaml 才是新值。 */
  onChanged: () => void | Promise<void>;
}

const message = (value: unknown): string => (value instanceof Error ? value.message : String(value));

/** 来源的人话。作用域必须写在脸上：用户改完必须知道「生效的是哪一层」。 */
const SOURCE_TEXT: Record<"agent" | "global" | "builtin", MsgKey> = {
  agent: "agentSettings.source.agent",
  global: "agentSettings.source.global",
  builtin: "agentSettings.source.builtin",
};

/** 整页的草稿：运行时 + 模型（只有一个「保存」按钮）。 */
interface Draft { runtimeId: string; model: string }

const draftOf = (view: AgentSettingsPayload): Draft => ({
  runtimeId: view.settings.runtime.value?.provider ?? "",
  model: view.settings.runtime.value?.model ?? "",
});

/**
 * 一个智能体自己的设置。
 *
 * 只有一段是能改的（「运行时与模型」），页尾一行是帮助入口。
 *
 * 不在这两页的东西不是遗漏：
 * - **记忆上限不放开**：每轮注入多少字（`memory/MEMORY.md` 与 `INDEX.md` 各 5000 字，超出按整行截断）
 *   是平台内置值，不给界面调。用户 2026-11-09 明确要求：「这个参数还是不要放开的好」——
 *   它决定的是"上一轮的 AI 能看见多少自己写过的经验"，调小会静默丢掉记忆，属平台判断而不是配置项。
 * - **出站代理不在这一页**：`setGlobalDispatcher()` 是 undici 的进程级单例
 *   （`engine/network/network.ts`），物理上做不到 per-agent，所以只能在全平台设置里改。
 * - **重启平台不在这里**：它不改变这个智能体的任何东西，是平台级动作，不归设置页的一个条目。
 *   人类侧目前可用 `scripts/server.mjs restart`（或 `/api/desktop/quit` 后重新启动）。
 *
 * 保留的约束（都是评审定过的，不是随手加的）：
 * - 页面展示的是**生效值 + 来源**，不是“这一层有没有写”——显示空值会让「跟随全平台」
 *   看起来像“什么都没配”。
 * - **不用复选框表达“是否覆盖”**：用户在对话页换模型时 `pinAgentRuntime` 已经把那次选择写进
 *   `runtime.yaml`，他会看到一个自己没勾过的勾。所以只给「当前值 + 来源 + 一个改回跟随的动作」。
 * - **生效时机写具体时点**（下一轮对话），不写 `immediate` 这类词。
 * - 帮助必须有**带文字**入口（侧栏那枚纯问号被否决过一次，见 `components/tabbar.tsx`）。
 */
export function AgentSettings({ agent, runtimes, runtimesLoaded, connections, onChanged }: AgentSettingsProps) {
  const t = useT();
  const [data, setData] = useState<AgentSettingsPayload | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  /** 读一次服务端的视图，同时把草稿对齐到它——保存/立即动作之后都走这里，不本地推断结果。 */
  const apply = useCallback((view: AgentSettingsPayload) => {
    setData(view);
    setDraft(draftOf(view));
  }, []);

  const load = useCallback(async () => {
    try {
      apply(await api.settings.agent(agent.name));
      setError(null);
    } catch (value) {
      setError(message(value));
    }
  }, [agent.name, apply]);

  useEffect(() => {
    void load();
  }, [load]);

  /**
   * 一次写入（保存按钮与两个「改回跟随全平台」共用）。服务端已经算好三层，界面直接换成它给的
   * 视图，不做本地推断——否则界面显示的和下一轮注入的会分家。
   */
  const patch = async (body: SettingsPatch, savedText?: string): Promise<void> => {
    setBusy(true);
    try {
      apply(await api.settings.patchAgent(agent.name, body));
      await onChanged();
      setError(null);
      setStatus(savedText ?? null);
    } catch (value) {
      // 越界/非法值由服务端裁决（`normalizeMemoryLimit` 抛人话），这里只负责原样摆出来。
      setError(message(value));
      setStatus(null);
    } finally {
      setBusy(false);
    }
  };

  const runtime = data?.settings.runtime;
  /**
   * 「现在生效的是什么」要说人话：`runtime.yaml` 里存的是 `pi-sdk` + `connection:<连接id>:<模型>`，
   * 直接印出来是 `connection:26177106-…:deepseek%2Fdeepseek-v4.1-flash` 这种折成两行的管线 id
   * （实测在页顶占了整整两行，用户也认不出）。所以走选择器同一套标签：`Pi SDK · deepseek-v4.1-flash`，
   * 完整 id 留在 `title` 里给需要核对的人。
   */
  const runtimeText = runtime?.value
    ? `${runtimeLabel(runtime.value.provider)} · ${runtime.value.model ? modelShortId(runtime.value.model) : t("agentSettings.autoModel")}`
    : t("agentSettings.notConfigured");
  const runtimeDetail = runtime?.value
    ? modelTooltip(runtime.value.model, { runtime: runtimeLabel(runtime.value.provider) })
    : undefined;
  const server = data ? draftOf(data) : null;
  const dirty = Boolean(draft && server && (draft.runtimeId !== server.runtimeId || draft.model !== server.model));
  /** 运行时这一组被改过：只有「跟随全平台 → 存一次」这一下会真的把这个智能体钉住，所以那句话只在这时出现。 */
  const runtimeDirty = Boolean(draft && server && (draft.runtimeId !== server.runtimeId || draft.model !== server.model));

  /** 保存：只提交真正改过的那几项（没动运行时就不写 `runtime.yaml`）。 */
  const save = (): void => {
    if (!draft || !server) return;
    if (!draft.runtimeId) { setError(t("agentSettings.err.noRuntime")); return; }
    const body: SettingsPatch = {};
    if (draft.runtimeId !== server.runtimeId || draft.model !== server.model) {
      body.runtime = { provider: draft.runtimeId, ...(draft.model ? { model: draft.model } : {}) };
    }
    if (!Object.keys(body).length) { setStatus(t("agentSettings.status.unchanged")); return; }
    void patch(body, t("agentSettings.status.saved"));
  };

  return (
    <section className="settings-page">
      {/* 不再用 PageTitle：顶部面包屑已经是「智能体设置」、旁边已经是智能体名，再叠一个 40px 大标题
          就是同一句话说三遍（截图里最明显的“丑”来自这里）。留一行作用域说明就够。 */}
      <p className="settings-lead">{t("agentSettings.lead")}</p>
      {error && <ErrorBanner text={error} />}

      <div className="settings-body">
        <SettingsSection
          id="agent-runtime"
          icon={<Cpu size={15} />}
          title={t("agentSettings.runtime.title")}
          desc={runtime ? <>
            {t("agentSettings.runtime.now")}<strong className="settings-now" title={runtimeDetail}>{runtimeText}</strong>
            <span className="setting-chip">{t(SOURCE_TEXT[runtime.source])}</span>
            {/* 保存这一下会发生什么，在真会发生时才说：没覆盖过 + 改了运行时 = 从此钉住这个智能体。 */}
            {runtimeDirty && runtime.source !== "agent" && <span className="settings-warn">{t("agentSettings.runtime.pinWarning")}</span>}
          </> : <>{t("agentSettings.reading")}</>}
        >
          <div className="settings-card">
            {/* 覆盖状态 + 唯一的三态动作（立即生效，不等保存按钮）。用 `.link-button` 而不是 `.secondary`：
                橙色的 `.primary` 全页只留给那一个「保存」。 */}
            {runtime?.source === "agent" && (
              <div className="setting-row">
                <span>{t("agentSettings.runtime.followHint")}</span>
                <button className="link-button" type="button" disabled={busy} onClick={() => void patch({ runtime: null })}>
                   {t("agentSettings.runtime.reset")}
                </button>
              </div>
            )}
            {/* 表单显示的是**生效值**（与上面那行「现在：」一致），不是"这一层有没有写"——显示空值会让
                「跟随全平台」看起来像"什么都没配"。代价是保存一次会把当前值固定成本智能体的覆盖，
                所以那句话写在这一段的 `desc` 里、而且**只在真会发生时**出现（见上面的 `runtimeDirty`）。
                精简包（lite）下没有运行时可选，`RuntimeModelForm` 会替用户选上唯一那个；初值取自解析
                结果，所以「改回跟随全平台」之后表单会跟着回到全平台那组值，不会被自动填的值顶回去。
                lite 仍有一处本质限制：运行时与模型是同一个设置项（`runtime`），只能整组覆盖。 */}
            <RuntimeModelForm
              runtimeId={runtime?.value?.provider ?? ""}
              model={runtime?.value?.model ?? ""}
              runtimes={runtimes}
              runtimesLoaded={runtimesLoaded}
              connections={connections}
              savedText={t("agentSettings.status.saved")}
              onSave={async (runtimeId, model) => {
                await patch({ runtime: { provider: runtimeId, ...(model ? { model } : {}) } });
              }}
              /* 受控模式**一直开着**：草稿还没到（首屏读取中）时给空值 + busy。让 `mode` 在加载期
                 变回 undefined 会让组件退回"自己存"的老路，页面上会短暂出现两个「保存」按钮。 */
              mode={{
                draft: { runtimeId: draft?.runtimeId ?? "", model: draft?.model ?? "" },
                busy: busy || !draft,
                onChange: (next) => setDraft((current) => (current ? { ...current, ...next } : current)),
              }}
            />
          </div>
        </SettingsSection>

        {/* 一个保存按钮（评审说的"两个按钮、一份语义"）。做成**贴底动作条**：不再占一张独立卡片，
            也不会因为上面内容长短而在页面上“漂”——改完任何一个数字，按钮永远在右下角那一点。 */}
        <div className="settings-savebar">
          <span className={status ? "setting-saved" : "setting-hint"}>
            {status ?? (dirty ? t("agentSettings.status.dirty") : t("agentSettings.status.hint"))}
          </span>
          <button className="primary" type="button" disabled={busy || !dirty} onClick={save}>{busy ? t("agentSettings.saving") : t("agentSettings.save")}</button>
        </div>

        {/* 帮助的**带文字**入口（侧栏那枚纯问号被否决过一次，见 `components/tabbar.tsx`）。它是脚注而不是
            一张卡：它不配置任何东西，占一整张卡会把“两个设置 + 一个动作”读成“三个设置”。
            代理与「重启平台」不在这页：代理是进程级 dispatcher（只能全平台改），重启是平台级动作。 */}
        <p className="settings-note" id="agent-other">
          {t("agentSettings.help.prefix")}{" "}
          <button className="link-button" type="button" onClick={() => { window.location.hash = "#/help"; }}>{t("agentSettings.help.link")}</button>
        </p>
      </div>
    </section>
  );
}
