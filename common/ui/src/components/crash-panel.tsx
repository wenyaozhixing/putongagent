import { useState } from "react";
import { desktop } from "../desktop";
import { logPathOf, usePlatformInfo } from "../diagnostics";
import { usePrettyPath } from "../path-display";
import { CopyDiagnostics } from "./copy-diagnostics";
import { useT } from "../i18n/locale";
import { describeError } from "../error-text";
import "../product-pages.css";

/**
 * 崩溃面板：一个视图崩了，用户面前得有三件能自救的东西 —— **错误原文（可复制）**、
 * **日志在哪**、**重试**。
 *
 * 以前这里把整段 stack 摊在最上面：对看不懂的人是纯噪声（还会被截图发给客服，里面全是
 * 本机路径），对看得懂的人其实也不够用——他真要看的是"一键复制出去"。所以堆栈默认收起，
 * 两个复制键（错误原文 / 诊断信息）永远摆在手边。
 *
 * 开发者工具只在真有壳桥、且是开发构建时出现：正式版用户点它没有任何下一步动作。
 *
 * 隐私口径与产品一致（无崩溃上报、无遥测）：**不自动上报**，发不发、发给谁由用户决定；
 * 面板上还写明"这段内容可能含本地路径，发出前自己看一眼"。
 */
export function CrashPanel({ error, onRetry }: { error: Error; onRetry: () => void }) {
  const t = useT();
  const info = usePlatformInfo();
  const pretty = usePrettyPath();
  const [copied, setCopied] = useState(false);
  const [showTrace, setShowTrace] = useState(false);
  const trace = String(error.stack ?? error.message ?? error);
  const bridge = desktop();
  const logPath = logPathOf(info);
  const copyTrace = (): void => {
    void navigator.clipboard.writeText(trace)
      .then(() => { setCopied(true); window.setTimeout(() => setCopied(false), 1400); })
      .catch(() => undefined);
  };
  return (
    <div className="crash-panel">
      <strong>{t("crash.title")}</strong>
      {/* 堆栈本身是排障材料，不是给用户读的：默认收起，要的时候展开（复制键一直可用）。 */}
      {/* 用户面前只放一句人话（分类 + 下一步）；堆栈与原文在下面的「错误原文」与「技术详情」里。 */}
      <p className="crash-note">{describeError(error.message).body || t("crash.noDetail")}</p>
      <div className="crash-actions">
        {showTrace && <button className="secondary" type="button" onClick={() => setShowTrace(false)}>{t("crash.hideTrace")}</button>}
        <button className="secondary" type="button" onClick={copyTrace}>{copied ? t("crash.copied") : t("crash.copyError")}</button>
        <CopyDiagnostics info={info} active={null} label={t("crash.copyDiagnostics")} extra={{ title: t("crash.extraTitle"), body: trace }} />
        {!showTrace && <button className="secondary" type="button" onClick={() => setShowTrace(true)}>{t("crash.showTrace")}</button>}
        {/* 开发构建里才给这个按钮：正式版用户点开 devtools 也没有下一步动作。 */}
        {bridge?.toggleDevTools && import.meta.env.DEV
          ? <button className="secondary" type="button" onClick={() => { void bridge.toggleDevTools?.(); }}>{t("crash.openDevTools")}</button>
          : <span className="crash-note">{t("crash.devToolsHint")}</span>}
        <button className="secondary" type="button" onClick={onRetry}>{t("crash.retry")}</button>
      </div>
      {showTrace && <pre>{trace}</pre>}
      <p className="crash-note">
        {t("crash.logPath")}<code title={logPath ?? undefined}>{logPath ? pretty(logPath) : "—"}</code>
        <br />
        {t("crash.privacy")}
      </p>
    </div>
  );
}
