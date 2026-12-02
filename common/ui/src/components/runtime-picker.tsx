import { useEffect, useRef, useState } from "react";
import { ChevronDown } from "lucide-react";
import { runtimeCovers, runtimeLabel } from "../catalog";
import { pickerPlacement, type PickerPlacement } from "./picker-placement";
import type { RuntimeInfo } from "../types";
import { useT } from "../i18n/locale";

interface RuntimePickerProps {
  /** 当前会话绑定的运行时 id。 */
  value: string;
  runtimes: RuntimeInfo[];
  /** 目录是否已经问过一遍；未问过时只显示当前值，不宣称「不可用」。 */
  loaded: boolean;
  /** 会话绑定的运行时已不在当前运行配置里（被移除了）。 */
  detached?: boolean;
  disabled?: boolean;
  /** 选中一个可用运行时：交给上层弹「切换会重建上下文」确认。 */
  onSwitch: (runtimeId: string) => void;
  /** 接入一个「装好了但还没接入」的运行时（见 `RuntimeContractInfo`）；交给上层开会话并带用户过去。 */
  onActivate?: (runtimeId: string) => void;
  /** 正在接入哪一个（按钮转成「接入中…」，避免连点开出第二条会话）。 */
  activating?: string | null;
  /** 打开选择器时强制重拉目录（走服务端 `?fresh=1`）：设置里刚接入的运行时必须立刻出现在这里。 */
  onRefresh?: () => Promise<void>;
}

/**
 * 右键「运行时」选择器：可用项点一下切换，不可用项只显示、不可选。
 *
 * 不可用运行时默认不进目录（扫不到就不列），只有当前默认运行时跑不起来才会被保留展示——让这个故障
 * 可见。这里不提供任何安装入口（见 `docs/详细设计` 的运行时接入口径）；**「接入」不是安装**：它是
 * "这台机器上装好了，但平台还不知道该怎么调用它"（参数由接入时探测生成，见 `engine/runtime/contract.ts`），
 * 所以它有一枚动作，点了就把用户带到元智能体那条会话里。
 */
export function RuntimePicker({ value, runtimes, loaded, detached, disabled, onSwitch, onActivate, activating, onRefresh }: RuntimePickerProps) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const [placement, setPlacement] = useState<PickerPlacement>({ dropUp: false, maxHeight: 400 });
  const rootRef = useRef<HTMLDivElement>(null);

  // 每次打开都按触发器的位置重算：同一条 DOM 可能在窗口滚动后出现在别处。
  // 同时**强制**重拉一次目录：应用启动时只拉过一次，之后用户在设置里接入/安装了运行时，
  // 聊天头部的这份 state 不会自己更新（0.1.45 在 Windows 上的实际表现：设置里已经接入 Claude，
  // 下拉里还只有旧的两项，必须整页刷新）。选择器打开是用户明确要看"现在有什么"，这时候值得等几秒。
  //
  // 重拉是**静默**的：不在列表上方插「正在检查」那一行。插进去再撤掉，列表会整体下移再弹回，
  // 用户看到的就是「下拉闪一下」（Windows 上探测更慢，这行停留更久，跳得更明显）。
  // 旧列表留在原地，等新目录回来直接就地替换。
  const toggle = (): void => {
    if (open) { setOpen(false); return; }
    setPlacement(pickerPlacement(rootRef.current?.querySelector(".picker-trigger") ?? null));
    setOpen(true);
    if (onRefresh) void onRefresh().catch(() => undefined);
  };

  useEffect(() => {
    if (!open) return;
    const onDown = (event: MouseEvent): void => { if (!rootRef.current?.contains(event.target as Node)) setOpen(false); };
    const onKey = (event: KeyboardEvent): void => { if (event.key === "Escape") setOpen(false); };
    // 延到下一拍再挂：万一点开它的那一下（触摸/笔或高负载下的迟到事件）在挂载后才到，
    // 弹层会当场把自己收起——同样表现为「闪一下」，还得再点一次。
    const timer = window.setTimeout(() => {
      document.addEventListener("mousedown", onDown);
      document.addEventListener("keydown", onKey);
    }, 0);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  // 目录按 family 合并（`claude` / `claude-acp` 一行），所以「当前」要按覆盖关系认，不能比字符串。
  const currentEntry = runtimes.find((item) => runtimeCovers(item, value));
  /** 同一家人的兄弟通道：默认通道不能用时的唯一活路（旁路按钮）。 */
  const siblingOf = (item: RuntimeInfo): Array<{ runtime: string; healthy: boolean }> => (item.channels ?? []).filter((channel) => channel.runtime !== item.runtime && channel.healthy);
  const channelName = (runtimeId: string): string => (runtimeId.endsWith("-acp") ? "ACP" : "CLI");
  // 需要接入的运行时（有 contract 这一项）在契约就绪之前**不能用**：它装好了，但平台不知道该拿什么
  // 参数调它。这与「扫不到」是两件事，所以措辞也不同——一个说「未接入」，一个说「不可用」。
  const notActivated = (item: RuntimeInfo): boolean => Boolean(item.contract && item.contract.state !== "ready");
  // 「不可用」只说已知的事实：没问过不判、在目录里看健康位、不在目录里就是被移除了。
  const currentNote = detached ? t("runtimePicker.note.detached") : loaded && currentEntry && !currentEntry.healthy ? (currentEntry.install ? t("runtimePicker.note.notActivated") : t("runtimePicker.note.unavailable")) : loaded && currentEntry && notActivated(currentEntry) ? t("runtimePicker.note.notActivated") : "";
  // 只要有任何一个不可用的运行时，触发器就给个提示点，免得用户非点开才知道。
  const hasDown = loaded && runtimes.some((item) => !item.healthy || notActivated(item));

  return (
    <div className="runtime-picker" ref={rootRef}>
      <button
        type="button"
        className="picker-trigger"
        disabled={disabled}
        onClick={toggle}
        title={loaded ? t("runtimePicker.trigger.title") : t("runtimePicker.trigger.checking")}
      >
        <span className="header-model-label">{t("runtimePicker.label")}</span>
        <span className="picker-trigger-text">{runtimeLabel(value)}{currentNote}</span>
        {hasDown && <span className="runtime-trigger-dot" aria-hidden />}
        <ChevronDown size={13} />
      </button>
      {open && (
        <div className={`picker-pop${placement.dropUp ? " drop-up" : ""}`} style={{ maxHeight: placement.maxHeight }}>
          <div className="picker-list">
            {!loaded && <div className="picker-note neutral">{t("runtimePicker.note.checking")}</div>}
            {loaded && detached && (
              <div className="picker-note neutral">{t("runtimePicker.detached", { runtime: runtimeLabel(value) })}</div>
            )}
            {loaded && currentEntry && notActivated(currentEntry) && (
              <div className="picker-note neutral">{t("runtimePicker.notActivatedBody", { runtime: runtimeLabel(value) })}</div>
            )}
            {loaded && runtimes.map((item) => {
              const blocked = notActivated(item);
              const current = runtimeCovers(item, value);
              const siblings = item.healthy ? [] : siblingOf(item);
              return (
                <div className="runtime-row" key={item.runtime}>
                  <button
                    type="button"
                    className={`picker-item ${current ? "active" : ""}`}
                    disabled={(!item.healthy && siblings.length === 0) || blocked}
                    title={!item.healthy ? (item.install ? (item.install.state === "blocked" ? t("runtimePicker.blocked", { runtime: runtimeLabel(item.runtime), reason: item.install.blockedBy?.message ?? t("runtimePicker.blockedFallback") }) : t("runtimePicker.notConnectedHint", { runtime: runtimeLabel(item.runtime) })) : t("runtimePicker.notInstalled", { runtime: runtimeLabel(item.runtime) })) : blocked ? t("runtimePicker.unavailableShort", { runtime: runtimeLabel(item.runtime) }) : undefined}
                    onClick={() => { if (!current) onSwitch(item.runtime); setOpen(false); }}
                  >
                    <span className={`runtime-picker-dot ${item.healthy ? "" : "off"}`} />
                    <span className="picker-item-label">{runtimeLabel(item.runtime)}</span>
                    {blocked && <span className="picker-item-context">{t("runtimePicker.badge.notActivated")}</span>}
                    {/* 不标注「ACP / CLI」：通道是平台内部实现（见 families.ts），用户选的是名字，不是协议。 */}
                    {current && <span className="picker-item-context">{t("runtimePicker.badge.current")}</span>}
                  </button>
                  {siblings.map((channel) => (
                    <button
                      key={channel.runtime}
                      type="button"
                      className="picker-activate"
                      title={t("runtimePicker.sibling.title", { runtime: runtimeLabel(channel.runtime), channel: channelName(channel.runtime) })}
                      onClick={() => { onSwitch(channel.runtime); setOpen(false); }}
                    >
                      {t("runtimePicker.sibling.use", { channel: channelName(channel.runtime) })}
                    </button>
                  ))}
                  {blocked && item.healthy && onActivate && (
                    <button type="button" className="picker-activate" disabled={Boolean(activating)} onClick={() => onActivate(item.runtime)}>
                      {activating === item.runtime ? t("runtimePicker.connecting") : item.contract?.state === "missing" ? t("runtimePicker.connect") : t("runtimePicker.reconnect")}
                    </button>
                  )}
                </div>
              );
            })}
            {loaded && runtimes.length === 0 && <div className="picker-note">{t("runtimePicker.empty")}</div>}
          </div>
        </div>
      )}
    </div>
  );
}
