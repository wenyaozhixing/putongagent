import { useEffect, useRef, useState } from "react";
import { Copy, ImagePlus, Send, Trash2 } from "lucide-react";
import { usePlatformInfo } from "../diagnostics";
import { submitFeedback, newClientRequestId, FeedbackError } from "../feedback";
import { SITE_PATHS, feedbackMailto } from "../product-meta";
import { useT } from "../i18n/locale";
import type { MsgKey } from "../i18n";
import { openExternal } from "../external";

/**
 * 反馈面板（帮助页内嵌）。文字 + 最多 6 张图片，远程优先、本地兜底（见 `feedback.ts` 文件头）。
 *
 * 三个刻意的取舍：
 * - **不给"假进度条"**：`fetch` 没有上传进度事件，转一个假的圆圈只会让用户在 20MB 上传时以为卡住。
 *   发送中就说"发送中"，并允许他关掉页面——落本机那条路径不依赖页面存活。
 * - **编号必须能复制**：这是用户与我们对账的唯一凭据（远程/本地各一套编号空间，界面只说"反馈编号"）。
 * - **隐私文案写死在这里**：产品方明确要求面板里只写"提交即发送到我们的服务器，见《隐私政策》"，
 *   不要在客户端自己解释数据去向。
 */

const MAX_FILES = 6;
const MAX_FILE_BYTES = 5 * 1024 * 1024;

const TYPES: Array<{ id: string; labelKey: MsgKey }> = [
  { id: "defect", labelKey: "feedback.type.defect" },
  { id: "suggestion", labelKey: "feedback.type.suggestion" },
  { id: "business", labelKey: "feedback.type.business" },
  { id: "legal", labelKey: "feedback.type.legal" },
  { id: "security", labelKey: "feedback.type.security" },
];

export function FeedbackPanel({ runtime = null, page = "#/help" }: { runtime?: string | null; page?: string }) {
  const t = useT();
  const info = usePlatformInfo();
  const [type, setType] = useState("defect");
  const [message, setMessage] = useState("");
  const [contact, setContact] = useState("");
  const [shareOk, setShareOk] = useState(false);
  const [files, setFiles] = useState<File[]>([]);
  const [previews, setPreviews] = useState<string[]>([]);
  const [sending, setSending] = useState(false);
  const [receipt, setReceipt] = useState<{ id: string | null; remote: boolean } | null>(null);
  const [error, setError] = useState("");
  const [copied, setCopied] = useState(false);
  const requestId = useRef(newClientRequestId());
  const openedAt = useRef(Date.now());

  useEffect(() => {
    const urls = files.map((file) => URL.createObjectURL(file));
    setPreviews(urls);
    return () => urls.forEach((url) => URL.revokeObjectURL(url));
  }, [files]);

  const addFiles = (incoming: FileList | null): void => {
    if (!incoming) return;
    const next = [...files];
    for (const file of Array.from(incoming)) {
      if (next.length >= MAX_FILES) { setError(t("feedback.err.tooMany", { max: MAX_FILES })); break; }
      if (file.size > MAX_FILE_BYTES) { setError(t("feedback.err.tooLarge", { name: file.name })); continue; }
      next.push(file);
    }
    setFiles(next);
  };

  const send = async (): Promise<void> => {
    if (!message.trim()) { setError(t("feedback.err.empty")); return; }
    setSending(true);
    setError("");
    const form = new FormData();
    form.set("message", message.trim());
    form.set("type", type);
    form.set("contact", contact.trim());
    form.set("page", page);
    form.set("lang", "zh");
    form.set("source", "app");
    form.set("shareOk", shareOk ? "true" : "false");
    form.set("clientRequestId", requestId.current);
    form.set("elapsedMs", String(Date.now() - openedAt.current));
    if (info?.version) form.set("appVersion", info.version);
    if (info?.os) form.set("platform", info.os);
    if (runtime) form.set("runtime", runtime);
    for (const file of files) form.append("images", file, file.name);

    try {
      setReceipt(await submitFeedback(form));
      setMessage("");
      setContact("");
      setFiles([]);
      setShareOk(false);
      // 下一次提交是新的反馈，必须换键，否则会被当成重试而拿到上一条的编号。
      requestId.current = newClientRequestId();
      openedAt.current = Date.now();
    } catch (failure) {
      setError(failure instanceof FeedbackError ? failure.message : t("feedback.err.failed"));
    } finally {
      setSending(false);
    }
  };

  const copyReceipt = async (): Promise<void> => {
    if (!receipt?.id) return;
    try { await navigator.clipboard.writeText(receipt.id); setCopied(true); setTimeout(() => setCopied(false), 1500); } catch { /* 剪贴板不可用时用户可手抄 */ }
  };

  return (
    <div className="feedback">
      {receipt ? (
        <div className="feedback-done">
          <p>
            {/* 远程 200 无 id = 接收端静默丢弃（蜜罐/过快，契约冻结不允许改），不能报「已收到」。 */}
            {receipt.remote
              ? t(receipt.id ? "feedback.done.remote" : "feedback.done.unconfirmed")
              : t("feedback.done.local")}
            {receipt.id ? <> {t("feedback.receiptId")} <code>{receipt.id}</code> <button className="link" type="button" onClick={() => void copyReceipt()}><Copy size={12} /> {copied ? t("feedback.copied") : t("feedback.copy")}</button></> : null}
          </p>
          {!receipt.remote && <p className="mute">{t("feedback.offline")}</p>}
          <button className="secondary" type="button" onClick={() => { setReceipt(null); }}>{t("feedback.again")}</button>
        </div>
      ) : (
        <>
          <div className="feedback-row">
            <label>
              {t("feedback.field.type")}
              <select value={type} onChange={(event) => setType(event.target.value)} disabled={sending}>
                {TYPES.map((item) => <option key={item.id} value={item.id}>{t(item.labelKey)}</option>)}
              </select>
            </label>
          </div>
          <textarea
            className="feedback-text"
            value={message}
            onChange={(event) => setMessage(event.target.value)}
            maxLength={4000}
            rows={5}
            placeholder={t("feedback.placeholder.message")}
            disabled={sending}
          />
          <div className="feedback-row">
            <label className="feedback-file">
              <ImagePlus size={13} /> {t("feedback.addImage", { max: MAX_FILES })}
              <input type="file" accept="image/png,image/jpeg,image/webp,image/gif" multiple hidden onChange={(event) => { addFiles(event.target.files); event.target.value = ""; }} disabled={sending} />
            </label>
            <label className="feedback-file">
              {t("feedback.field.contact")}
              <input type="text" value={contact} onChange={(event) => setContact(event.target.value)} maxLength={200} placeholder={t("feedback.placeholder.contact")} disabled={sending} />
            </label>
          </div>
          {previews.length > 0 && (
            <div className="feedback-shots">
              {previews.map((url, index) => (
                <figure key={url}>
                  <img src={url} alt={t("feedback.screenshotAlt", { n: index + 1 })} />
                  <button type="button" title={t("feedback.remove")} onClick={() => setFiles(files.filter((_, at) => at !== index))} disabled={sending}><Trash2 size={12} /></button>
                </figure>
              ))}
            </div>
          )}
          <label className="feedback-check">
            <input type="checkbox" checked={shareOk} onChange={(event) => setShareOk(event.target.checked)} disabled={sending} />
            {t("feedback.consent")}
          </label>
          {error && <p className="feedback-error">{error}</p>}
          <div className="feedback-actions">
            <button type="button" onClick={() => void send()} disabled={sending}>
              <Send size={13} /> {sending ? t("feedback.sending") : t("feedback.submit")}
            </button>
            <button className="link" type="button" onClick={() => openExternal(feedbackMailto())} disabled={sending}>
              {t("feedback.useEmail")}
            </button>
          </div>
          <p className="feedback-note">
            {t("feedback.privacyNote")}<a href={SITE_PATHS.privacy}>{t("feedback.privacyLink")}</a>{t("feedback.privacyNoteTail")}
          </p>
        </>
      )}
    </div>
  );
}
