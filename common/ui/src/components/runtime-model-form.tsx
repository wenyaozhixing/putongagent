import { useEffect, useState } from "react";
import { api } from "../api";
import { buildProviderGroups, effectiveModelId, modelLabel, runtimeCovers } from "../catalog";
import { useLite } from "../lite";
import { ModelPicker } from "./model-picker";
import { RuntimePicker } from "./runtime-picker";
import { ErrorBanner } from "./shared";
import { useT } from "../i18n/locale";
import type { ModelConnection, RuntimeInfo } from "../types";

/** 一组运行时 + 模型的选择。受控模式下由上层持有（整页一个保存按钮时用）。 */
export interface RuntimeModelDraft { runtimeId: string; model: string }

interface RuntimeModelFormProps {
  /** 当前选中的运行时 / 模型（各调用方取自己的那份：Agent 的 `runtime.yaml` 或全平台默认）。 */
  runtimeId: string;
  model: string;
  runtimes: RuntimeInfo[];
  runtimesLoaded: boolean;
  connections: ModelConnection[];
  /** 保存成功后的提示语——两处落盘位置不同，文案也就不同。 */
  savedText: string;
  /** 未保存时的说明（写在按钮左边）。受控模式下不画按钮行，也就不需要它。 */
  hint?: string;
  /** 实际落盘由调用方决定：写 Agent 的 `runtime.yaml`，或写全平台默认。抛错即显示在卡片里。 */
  onSave: (runtimeId: string, model: string) => Promise<void>;
  /**
   * **受控模式**：草稿与保存按钮都交给上层（智能体设置页是整页一个「保存」）。
   * 不给这个属性时行为完全不变（自己存、自己画保存行），全平台设置页走的还是那条路。
   */
  mode?: { draft: RuntimeModelDraft; onChange: (next: RuntimeModelDraft) => void; busy?: boolean };
}

const message = (value: unknown): string => (value instanceof Error ? value.message : String(value));

/**
 * 「运行时 + 模型」这一对选择器（Agent 默认运行配置 / 全平台默认运行配置共用一套）。
 * 两处的差别只有"存到哪"和文案，所以只抽这一层，不再各写一份选择器与保存逻辑。
 */
export function RuntimeModelForm({ runtimeId: initialRuntime, model: initialModel, runtimes, runtimesLoaded, connections, savedText, hint, onSave, mode }: RuntimeModelFormProps) {
  const t = useT();
  const [innerRuntime, setInnerRuntime] = useState(initialRuntime);
  const [innerModel, setInnerModel] = useState(initialModel);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  // 受控模式下值全部来自上层草稿，本组件不再自带状态——否则会出现两份"当前值"。
  const runtimeId = mode ? mode.draft.runtimeId : innerRuntime;
  const model = mode ? mode.draft.model : innerModel;
  const disabled = busy || Boolean(mode?.busy);
  const setRuntimeId = (id: string): void => {
    if (mode) { mode.onChange({ runtimeId: id, model: "" }); return; }
    setInnerRuntime(id); setInnerModel(""); setStatus(null);
  };
  const setModel = (id: string): void => {
    if (mode) { mode.onChange({ runtimeId, model: id }); return; }
    setInnerModel(id); setStatus(null);
  };

  // 上层重拉（换页、别的组件改过）之后跟回服务端的值；本地未保存的选择会被覆盖，这是刻意的——
  // 这里展示的始终是"服务端现在是什么"，而不是一份可能过期的草稿。受控模式由上层负责这件事。
  useEffect(() => {
    if (mode) return;
    setInnerRuntime(initialRuntime);
    setInnerModel(initialModel);
  }, [initialRuntime, initialModel, mode]);

  const groups = buildProviderGroups(runtimeId || undefined, runtimes, connections);
  // 精简包里没有「运行时」可选：它只有一个，替用户选上，让这一行从界面上消失（见 lite.tsx）。
  const lite = useLite();
  useEffect(() => {
    if (!lite || runtimeId) return;
    const only = runtimes.find((item) => item.healthy)?.runtime ?? runtimes[0]?.runtime;
    if (only) setRuntimeId(only);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- setRuntimeId 每次渲染都是新函数，进依赖会自激
  }, [lite, runtimes, runtimeId]);
  // 引擎对 Claude runtime 不发连接里的第三方模型名（等价于默认模型），显示要跟它一致，
  // 否则会把一个没生效的 id 印成当前模型。
  const shownModel = effectiveModelId(runtimeId || undefined, model) ?? "";
  const chosen = groups.flatMap((group) => group.choices).find((choice) => choice.id === shownModel);
  const currentLabel = chosen ? `${chosen.provider} · ${chosen.label}` : shownModel ? modelLabel(shownModel) : t("runtimeForm.autoPick");
  // 目录按 family 合并（`claude` 与 `claude-acp` 一行），所以「在不在目录里」要按覆盖关系认。
  const detached = Boolean(runtimeId) && runtimesLoaded && !runtimes.some((item) => runtimeCovers(item, runtimeId));

  const save = async (): Promise<void> => {
    if (!runtimeId) { setError(t("runtimeForm.noRuntime")); return; }
    try {
      setBusy(true); setError(null); setStatus(null);
      await onSave(runtimeId, model);
      setStatus(savedText);
    } catch (value) {
      setError(message(value));
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      {!lite && <div className="setting-row stacked">
        <span>{t("runtimeForm.label.runtime")}</span>
        <RuntimePicker
          value={runtimeId}
          runtimes={runtimes}
          loaded={runtimesLoaded}
          detached={detached}
          disabled={disabled}
          onSwitch={(id) => setRuntimeId(id)}
        />
      </div>}
      {/* 精简包里这一段只剩模型，标题已经说了「默认模型」，行内再来一个「模型」标签就是重复。 */}
      <div className="setting-row stacked">
        {!lite && <span>{t("runtimeForm.label.model")}</span>}
        {runtimeId
          ? <ModelPicker groups={groups} value={shownModel} currentLabel={currentLabel} disabled={disabled} probe={(connectionId) => api.modelConnections.models(connectionId)} onSelect={(id) => setModel(id)} />
          : <div className="setting-hint">{t("runtimeForm.pickRuntimeFirst")}</div>}
      </div>
      {/* 受控模式下保存行由上层画（整页只有一个保存按钮）。 */}
      {!mode && (
        <div className="setting-row">
          <span className={status ? "setting-saved" : undefined}>{status ?? hint ?? ""}</span>
          <button className="primary" type="button" disabled={busy || !runtimeId} onClick={() => void save()}>{busy ? t("runtimeForm.saving") : t("runtimeForm.save")}</button>
        </div>
      )}
      {error && <ErrorBanner text={error} />}
    </>
  );
}
