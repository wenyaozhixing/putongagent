import { useEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import { Loader2, Mic, Square } from "lucide-react";
import { api } from "../api";
import { RecorderError, startRecording, type RecorderHandle } from "../audio/recorder";
import { useT } from "../i18n/locale";
import { productErrorMessage } from "../error-text";

/** 到点自动停：端点上限 120 秒，留 2 秒余量给停止与上传的时间。 */
const AUTO_STOP_SECONDS = 118;
/**
 * 最短有效录音：不到 0.3 秒多半是误点，直接丢掉不发。
 * 发出去也是一次计费 + 一次必失败（对方对空音频回 400）。
 */
const MIN_SECONDS = 0.3;
/** 输入框中央那条波形的柱子数：奇数，正中一根永远最高，看起来左右对称。 */
const BARS = 9;
/**
 * 报错条的存活时间：它是「这一下没成」的即时回执，不是需要读的文件——
 * 贴在输入框下方时几乎没人看得到（离视线和手都有段距离），所以改成盖在输入框正中 2 秒后自动收起。
 * 与 `chat.css` 里 `.composer-note` 的动画总时长（1740ms + 260ms）对齐。
 */
const NOTICE_MS = 2000;
/** 波形包络（0.45..1）：正中最高、两端最矮，让一串同电平的柱子读起来是一条波，而不是一个方块。 */
function envelope(index: number): number {
  const center = (BARS - 1) / 2;
  return 0.45 + 0.55 * (1 - Math.abs(index - center) / center);
}

type Phase = "idle" | "starting" | "recording" | "transcribing";

/**
 * 输入框右侧的麦克风：点一下开始录，再点一下停止并转成文字。
 *
 * 录音期间**不再把按钮染红**（红点会让人以为出错），改成输入框正中浮出一条波形：
 * 电平来自 `recorder.level()`，柱子高度跟着说话起伏——"到底有没有收到声音"一眼可见。
 * 波形只覆盖文字区上半部且 `pointer-events: none`，正在打字的文字仍然看得见、点得动。
 *
 * 状态机只有四态（idle → starting → recording → transcribing → idle），失败一律回 idle 并显示一句
 * 能照着做的话：**按钮自己不说话，用户就只能猜"为什么点了没反应"**——麦克风权限、端点没配、
 * 浏览器不是本机地址，这三件事的修法完全不同。
 *
 * 文案全部走字典（`chat.asr.*`）：本文件出现中文就过不了 `i18n-guard`。
 */
export function MicButton({ sessionId, disabled, onText, anchor }: {
  sessionId?: string;
  disabled?: boolean;
  /** 转写结果交给输入框；调用方负责插到光标处，不在这里直接发出去。 */
  onText: (text: string) => void;
  /**
   * 输入框那一块（`.composer`）。波形**挂到它上面**而不是排进 flex 布局：
   * 排进布局会挤窄文字区、改变输入框高度；绝对定位挂在按钮自己身上又会被旁边那排按钮裁掉
   * （实测：贴在 `00:02` 的位置而不是正中，因为 `.attach.mic` 本身只有 34px 宽）。
   */
  anchor?: RefObject<HTMLElement | null>;
}) {
  const t = useT();
  const [phase, setPhase] = useState<Phase>("idle");
  /** 报错条带上时间戳：同一句话连报两次时对象是新的，计时器才会重新计时。 */
  const [notice, setNoticeState] = useState<{ text: string; at: number } | null>(null);
  const setNotice = (text: string | null): void => { setNoticeState(text ? { text, at: Date.now() } : null); };
  /** 未配置的提示可以被关掉：修不修是用户的事，别让一条提示长期占着输入框下方。 */
  const [hintDismissed, setHintDismissed] = useState(false);
  const [seconds, setSeconds] = useState(0);
  /** 波形高度（0..1），录音时每 100ms 刷一次；停止后清空。 */
  const [wave, setWave] = useState<number[]>(() => new Array(BARS).fill(0));
  /** 端点是否可用：`null` = 还在问；false 时按钮置灰，理由放 title（hover 就能看到怎么修）。 */
  const [available, setAvailable] = useState<{ ok: boolean; reason?: string } | null>(null);
  const handleRef = useRef<RecorderHandle | null>(null);
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    let disposed = false;
    void api.asr.availability(sessionId)
      .then((result) => { if (!disposed) setAvailable(result.available ? { ok: true } : { ok: false, reason: result.reason }); })
      .catch(() => { if (!disposed) setAvailable({ ok: true }); });
    return () => { disposed = true; };
  }, [sessionId]);

  // 报错条自动收起：用户不需要点 ×，也不需要它长期占着输入框。
  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNoticeState(null), NOTICE_MS);
    return () => window.clearTimeout(timer);
  }, [notice]);

  // 卸载（切会话 / 关页面）时一定把麦关掉，否则系统那个"正在录音"的指示灯会一直亮着。
  useEffect(() => () => { void handleRef.current?.cancel(); }, []);

  const clearTimer = (): void => {
    if (timerRef.current !== null) { window.clearInterval(timerRef.current); timerRef.current = null; }
  };

  /** 停下 → 转写 → 交给输入框。`discard` 是取消：不转写、不花一次钱。 */
  const finish = async (discard: boolean): Promise<void> => {
    clearTimer();
    setWave((prev) => prev.map(() => 0));
    const handle = handleRef.current;
    handleRef.current = null;
    if (!handle) { setPhase("idle"); return; }
    if (discard) { await handle.cancel(); setPhase("idle"); setSeconds(0); return; }
    setPhase("transcribing");
    try {
      const blob = await handle.stop();
      const length = handle.frames() / 16_000;
      if (!blob || length < MIN_SECONDS) { setNotice(t("chat.asr.empty")); return; }
      const result = await api.asr.transcribe(blob, sessionId);
      const text = result.text.trim();
      if (!text) { setNotice(t("chat.asr.empty")); return; }
      setNotice(null);
      onText(text);
    } catch (error) {
      if (error instanceof RecorderError) setNotice(t(error.code === "MIC_DENIED" ? "chat.asr.denied" : error.code === "MIC_BUSY" ? "chat.asr.busy" : "chat.asr.unsupported"));
      else setNotice(t("chat.asr.failed", { message: productErrorMessage(error instanceof Error ? error.message : String(error)) }));
    } finally {
      setSeconds(0);
      setPhase("idle");
    }
  };

  const begin = async (): Promise<void> => {
    setNotice(null);
    setPhase("starting");
    try {
      const handle = await startRecording();
      handleRef.current = handle;
      setPhase("recording");
      setSeconds(0);
      timerRef.current = window.setInterval(() => {
        const live = handleRef.current;
        if (!live) return;
        const elapsed = live.frames() / 16_000;
        setSeconds(Math.floor(elapsed));
        // 新值接在末尾、丢掉最老的一根：波形从左往右走，读起来像时间轴。
        const level = live.level();
        setWave((prev) => [...prev.slice(1), level]);
        if (elapsed >= AUTO_STOP_SECONDS) void finish(false);
      }, 100);
    } catch (error) {
      setPhase("idle");
      setNotice(error instanceof RecorderError && error.code === "MIC_DENIED"
        ? t("chat.asr.denied")
        : error instanceof RecorderError && error.code === "MIC_BUSY"
          ? t("chat.asr.busy")
          : t("chat.asr.unsupported"));
    }
  };

  const unknown = available === null;
  const unavailable = available?.ok === false;
  /**
   * 去填端点的入口。跳到平台设置后再滚到「模型提供商」那段——设置页是长页面，
   * 只跳页不定位，用户还是得自己在八段里找一遍。目标元素要等路由渲染完才存在，故轮询几帧。
   */
  const openConnections = (): void => {
    window.location.hash = "#/settings";
    let tries = 0;
    const scroll = (): void => {
      const section = document.getElementById("providers");
      if (section) { section.scrollIntoView({ behavior: "smooth", block: "start" }); return; }
      if (tries++ < 20) window.setTimeout(scroll, 50);
    };
    window.setTimeout(scroll, 50);
  };
  /**
   * 语音相关的所有提示（转写中 / 没听清 / 失败 / 没配端点）**一律浮在输入框正中**，不占文档流。
   *
   * 曾经把状态条挂在 `.composer` 的父节点上——那是"输入框下方多一行"，看着干净，但只要它出现/消失
   * 就把整块输入区顶高一格再落回去：用户看到的是界面往上弹一下再掉下来（布局抖动）。
   * 浮层 `position: absolute` + `pointer-events: none`：不改变任何尺寸，下面正在打的字照样看得见、点得动。
   * 需要点的那一处（没配端点时的 "去配置" 与 ×）在 CSS 里单独打开指针事件。
   * 没有 anchor（单元测试直挂）时退回就地渲染。
   */
  const overlay = (node: ReactNode, extraClass = ""): ReactNode => {
    const host = anchor?.current;
    const body = <div className={`composer-note${extraClass}`} role="status">{node}</div>;
    return host ? createPortal(body, host) : body;
  };

  const busy = phase === "starting" || phase === "transcribing";
  const label = phase === "recording"
    ? t("chat.asr.stop")
    : unavailable ? t("chat.asr.unavailable") : available?.reason ?? t("chat.asr.start");
  const clock = `${String(Math.floor(seconds / 60)).padStart(2, "0")}:${String(seconds % 60).padStart(2, "0")}`;

  return (
    <>
      <button
        type="button"
        className={`attach mic${phase === "recording" ? " is-recording" : ""}`}
        title={label}
        aria-label={label}
        aria-pressed={phase === "recording"}
        disabled={disabled || busy || unknown || unavailable}
        onClick={() => { if (phase === "recording") void finish(false); else void begin(); }}
        // 键盘用户不一定要点到波形条上那个 ×：焦点留在按钮上按 Esc 就取消（不转写、不花钱）。
        onKeyDown={(event) => { if (event.key === "Escape" && phase === "recording") { event.preventDefault(); void finish(true); } }}
      >
        {phase === "transcribing" || phase === "starting" ? <Loader2 size={18} className="run-spinner" /> : <Mic size={18} />}
      </button>

      {/* 录音中：悬浮在输入框正中的波形（portal 到 `.composer` 上，不进文档流，输入框高度与宽度都不变）。 */}
      {phase === "recording" && anchor?.current && createPortal(
        <div className="composer-voice" role="status">
          <div className="composer-voice-wave" aria-hidden="true">
            {wave.map((value, index) => (
              <span
                key={index}
                className="composer-voice-bar"
                // 3px（几乎静音）→ 18px（满量程），再乘上一条"中间高两边低"的包络：
                // 单靠电平时，连续说话每根柱子几乎一样高，看起来是个方块；有包络才像一条波形。
                style={{ height: `${3 + Math.round(value * envelope(index) * 15)}px` }}
              />
            ))}
          </div>
          <span className="composer-voice-time">{clock}</span>
          <button type="button" className="composer-voice-stop" title={t("chat.asr.stop")} aria-label={t("chat.asr.stop")} onClick={() => void finish(false)}>
            <Square size={11} fill="currentColor" />
          </button>
          <button type="button" className="composer-voice-cancel" title={t("chat.asr.cancel")} aria-label={t("chat.asr.cancel")} onClick={() => void finish(true)}>×</button>
        </div>,
        anchor.current,
      )}
      {/* 没配端点：不是"按钮坏了"，而是"少一步配置"——直接把入口给出来，别让人去猜菜单在哪。
          这也是浮层（不顶高输入框），但要能点，故 is-action 单独打开指针事件。 */}
      {phase === "idle" && unavailable && !hintDismissed && overlay(
        <span className="composer-asr-pill is-hint">
          {t("chat.asr.notConfigured")}
          <button type="button" className="composer-asr-link" onClick={openConnections}>{t("chat.asr.configure")}</button>
          <button type="button" className="composer-asr-cancel" title={t("chat.asr.cancel")} aria-label={t("chat.asr.cancel")} onClick={() => setHintDismissed(true)}>×</button>
        </span>,
        " is-action",
      )}
      {notice && phase === "idle" && !unavailable && overlay(
        <span className="composer-asr-pill is-error" role="alert">{notice.text}</span>,
      )}
    </>
  );
}
