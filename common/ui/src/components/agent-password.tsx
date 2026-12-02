import { useState } from "react";
import { api, rememberAgentToken, forgetAgentToken } from "../api";
import { agentTitle } from "../catalog";
import { useT } from "../i18n/locale";

/**
 * Ask for an Agent's password. Shown before any Agent-scoped view/operation while the Agent is
 * locked and this browser has not unlocked it yet. On success the token is remembered by `api`,
 * so every later request carries it without further prompting.
 */
export function UnlockDialog({ agentName, displayName, onClose, onUnlocked }: { agentName: string; /** 显示名（`manifest.display_name`）：没设就是 `null`，回退身份名/展示特例由 `agentTitle` 决定。 */ displayName?: string | null; onClose: () => void; onUnlocked: () => void; }) {
  const t = useT();
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const submit = async () => {
    if (!password || busy) return;
    try {
      setBusy(true); setError(null);
      const grant = await api.agents.unlock(agentName, password);
      if (grant.token) rememberAgentToken(agentName, grant.token);
      onUnlocked();
    } catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    finally { setBusy(false); }
  };
  return (
    <div className="modal-overlay" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>
      <div className="modal confirm-modal">
        <div className="modal-title"><strong>{t("password.unlock.title", { name: agentTitle(agentName, displayName) })}</strong><span>{t("password.unlock.hint")}</span></div>
        <label className="modal-field">{t("password.field.password")}
          <input autoFocus type="password" value={password} onChange={(event) => setPassword(event.target.value)} onKeyDown={(event) => { if (event.key === "Enter") void submit(); }} placeholder={t("password.placeholder.password")} />
        </label>
        {error && <div className="modal-error">{error}</div>}
        <div className="modal-actions">
          <button className="secondary" type="button" disabled={busy} onClick={onClose}>{t("password.cancel")}</button>
          <button className="primary" type="button" disabled={busy || !password} onClick={() => void submit()}>{busy ? t("password.verifying") : t("password.unlock")}</button>
        </div>
      </div>
    </div>
  );
}

/**
 * Set, change or remove an Agent's password. Changing/removing a set password requires the Agent to
 * be unlocked already — the caller ensures that before opening this dialog.
 */
export function PasswordDialog({ agentName, displayName, locked, onClose, onChanged }: { agentName: string; displayName?: string | null; locked: boolean; onClose: () => void; onChanged: () => void; }) {
  const t = useT();
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const mismatch = confirm.length > 0 && password !== confirm;
  const canSave = password.length > 0 && password === confirm && !busy;

  const run = async (action: () => Promise<unknown>) => {
    try { setBusy(true); setError(null); await action(); onChanged(); onClose(); }
    catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    finally { setBusy(false); }
  };
  const save = () => { if (canSave) void run(() => api.agents.setPassword(agentName, password)); };
  const clear = () => void run(async () => { await api.agents.setPassword(agentName, null); forgetAgentToken(agentName); });

  return (
    <div className="modal-overlay" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>
      <div className="modal confirm-modal">
        <div className="modal-title">
          <strong>{locked ? t("password.change") : t("password.set")} · {agentTitle(agentName, displayName)}</strong>
          <span>{t("password.dialog.hint")}</span>
        </div>
        <label className="modal-field">{t("password.field.new")}
          <input autoFocus type="password" value={password} onChange={(event) => setPassword(event.target.value)} placeholder={t("password.placeholder.new")} />
        </label>
        <label className="modal-field">{t("password.field.confirm")}
          <input type="password" value={confirm} onChange={(event) => setConfirm(event.target.value)} onKeyDown={(event) => { if (event.key === "Enter") save(); }} placeholder={t("password.placeholder.confirm")} />
        </label>
        {mismatch && <div className="modal-error">{t("password.mismatch")}</div>}
        {error && <div className="modal-error">{error}</div>}
        <div className="modal-actions">
          {locked && <button className="secondary" type="button" disabled={busy} onClick={clear}>{t("password.remove")}</button>}
          <button className="secondary" type="button" disabled={busy} onClick={onClose}>{t("password.cancel")}</button>
          <button className="primary" type="button" disabled={!canSave} onClick={save}>{busy ? t("password.saving") : t("password.save")}</button>
        </div>
      </div>
    </div>
  );
}
