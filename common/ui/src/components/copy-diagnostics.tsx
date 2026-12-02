import { useState } from "react";
import { Check, Copy } from "lucide-react";
import { diagnosticsText } from "../diagnostics";
import { useT } from "../i18n/locale";
import type { ActiveRuntime, PlatformInfo, RuntimeInfo } from "../types";

/**
 * 一枚「复制诊断信息」按钮。设置页 / 帮助页 / 崩溃面板共用同一份格式（见 `diagnostics.ts`）。
 *
 * `extra` 用于崩溃面板：把错误本身接在诊断信息后面，用户一次粘贴就够。
 * `runtimes` 只有设置页给得起（它本来就在探测运行时）：界面上只显示可执行文件名，完整路径在这里。
 */
export function CopyDiagnostics({ info, active, label, extra, runtimes }: {
  info: PlatformInfo | null;
  active: ActiveRuntime | null;
  label?: string;
  extra?: { title: string; body: string };
  runtimes?: RuntimeInfo[] | null;
}) {
  const t = useT();
  const [copied, setCopied] = useState(false);
  const copy = (): void => {
    void navigator.clipboard.writeText(diagnosticsText(info, active, extra, { runtimes }))
      .then(() => { setCopied(true); window.setTimeout(() => setCopied(false), 1400); })
      .catch(() => undefined);
  };
  return (
    <button className="secondary" type="button" onClick={copy}>
      {copied ? <><Check size={14} /> {t("diagnostics.copied")}</> : <><Copy size={14} /> {label ?? t("crash.copyDiagnostics")}</>}
    </button>
  );
}
