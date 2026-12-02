import { useState } from "react";
import { Check, Copy } from "lucide-react";
import { useT } from "../i18n/locale";

/**
 * 每条消息旁一个复制键。复制的是**原文**（`message.text`），不是渲染后的富文本——贴到终端、
 * 工单或另一个对话里都要能用。成功时短暂显示对勾，失败静默（剪贴板权限在非安全上下文里可能被拒）。
 *
 * 抽成组件是因为消息行和运行轨迹（答案流）都要用它，而两者分别住在两个模块里。
 */
export function CopyButton({ text }: { text: string }) {
  const t = useT();
  const [copied, setCopied] = useState(false);
  const copy = (): void => {
    void navigator.clipboard.writeText(text).then(() => { setCopied(true); window.setTimeout(() => setCopied(false), 1200); }).catch(() => undefined);
  };
  return (
    <button className="copy-button" type="button" title={copied ? t("copy.copied") : t("copy.copy")} aria-label={t("copy.message")} onClick={copy}>
      {copied ? <Check size={13} /> : <Copy size={13} />}
    </button>
  );
}
