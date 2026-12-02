import { useEffect, useMemo, useRef, useState } from "react";
import { Check, ChevronDown, Search } from "lucide-react";
import { filterProviderGroups, formatContextLength, modelsLocked, type ProviderGroup } from "../catalog";
import { pickerPlacement, type PickerPlacement } from "./picker-placement";
import { useT } from "../i18n/locale";

export interface ProviderProbe { error?: string; models: Array<{ id: string; name: string }>; }

interface ModelPickerProps {
  groups: ProviderGroup[];
  value?: string;
  currentLabel: string;
  disabled?: boolean;
  placeholder?: string;
  /** Optional diagnostic: called once per configured provider this Runtime discovered no models for. */
  probe?: (connectionId: string) => Promise<ProviderProbe>;
  onSelect: (modelId: string) => void;
}

/**
 * Model chooser grouped by provider name with a fuzzy filter. Deliberately dependency-free:
 * a plain popover over the grouped list, so what you pick is exactly the id the Runtime receives.
 */
export function ModelPicker({ groups, value, currentLabel, disabled, placeholder, probe, onSelect }: ModelPickerProps) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const [placement, setPlacement] = useState<PickerPlacement>({ dropUp: false, maxHeight: 400 });
  const [query, setQuery] = useState("");
  const [diagnostics, setDiagnostics] = useState<Record<string, string>>({});
  const rootRef = useRef<HTMLDivElement>(null);

  const filtered = useMemo(() => filterProviderGroups(groups, query), [groups, query]);
  const total = useMemo(() => groups.reduce((sum, group) => sum + group.choices.length, 0), [groups]);
  // 只有「运行时默认模型」一条时不能指定（Claude 家族）：印出它，不给下拉框——否则用户点开只会
  // 看到一个点回原样的选项，还以为自己改过什么。
  const locked = modelsLocked(groups);
  const missingKey = groups.filter((group) => group.missing && group.connectionId).map((group) => group.connectionId!).join(",");
  // 每次打开都按触发器的位置重算：同一条 DOM 可能在窗口滚动后出现在别处。
  const toggle = (): void => {
    if (open) { setOpen(false); return; }
    setPlacement(pickerPlacement(rootRef.current?.querySelector(".picker-trigger") ?? null));
    setOpen(true);
  };

  useEffect(() => {
    if (!open) return;
    const onDown = (event: MouseEvent): void => { if (!rootRef.current?.contains(event.target as Node)) setOpen(false); };
    const onKey = (event: KeyboardEvent): void => { if (event.key === "Escape") setOpen(false); };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => { document.removeEventListener("mousedown", onDown); document.removeEventListener("keydown", onKey); };
  }, [open]);

  // Open the picker and explain, in place, why a configured provider contributed no models.
  useEffect(() => {
    if (!open || !probe || !missingKey) return;
    let disposed = false;
    for (const connectionId of missingKey.split(",")) {
      if (diagnostics[connectionId] !== undefined) continue;
      void probe(connectionId).then((result) => {
        if (disposed) return;
        setDiagnostics((prev) => ({ ...prev, [connectionId]: result.error ?? (result.models.length ? t("modelPicker.unavailable", { count: result.models.length }) : t("modelPicker.noModels")) }));
      }).catch((error: unknown) => {
        if (disposed) return;
        setDiagnostics((prev) => ({ ...prev, [connectionId]: error instanceof Error ? error.message : String(error) }));
      });
    }
    return () => { disposed = true; };
  }, [open, missingKey, probe, diagnostics]);

  return (
    <div className="model-picker" ref={rootRef}>
      <button type="button" className="picker-trigger" disabled={disabled || locked} onClick={toggle} title={locked ? t("modelPicker.lockedTitle") : currentLabel}>
        <span className="picker-trigger-text">{currentLabel || placeholder || t("modelPicker.placeholder")}</span>
        <ChevronDown size={13} />
      </button>
      {open && (
        <div className={`picker-pop${placement.dropUp ? " drop-up" : ""}`} style={{ maxHeight: placement.maxHeight }}>
          <div className="picker-search">
            <Search size={13} />
            <input autoFocus value={query} placeholder={t("modelPicker.search", { total })} onChange={(event) => setQuery(event.target.value)} />
          </div>
          <div className="picker-list">
            {filtered.map((group) => (
              <div className="picker-group" key={group.provider + (group.connectionId ?? "")}>
                <div className="picker-group-head">
                  <span>{group.provider}</span>
                  {group.connectionId && <span className="picker-tag">{t("modelPicker.configured")}</span>}
                  {!group.connectionId && <span className="picker-tag builtin">{t("modelPicker.builtin")}</span>}
                </div>
                {group.incompatible ? (
                  <div className="picker-note">{group.reason ?? t("modelPicker.incompatible")}</div>
                ) : group.missing ? (
                  <div className="picker-note">
                    {group.connectionId && diagnostics[group.connectionId]
                      ? t("modelPicker.notConnected", { reason: diagnostics[group.connectionId] })
                      : t("modelPicker.notFound")}
                  </div>
                ) : group.choices.map((choice) => {
                  const context = formatContextLength(choice.contextWindow);
                  return (
                    <button type="button" key={choice.id} className={`picker-item ${choice.id === value ? "active" : ""}`} onClick={() => { onSelect(choice.id); setOpen(false); setQuery(""); }} title={choice.id}>
                      <span className="picker-item-label">{choice.label}</span>
                      {context && <span className="picker-item-context">{context}</span>}
                      {choice.id === value && <Check size={13} />}
                    </button>
                  );
                })}
              </div>
            ))}
            {!filtered.length && <div className="picker-note">{t("modelPicker.noMatch")}</div>}
          </div>
        </div>
      )}
    </div>
  );
}
