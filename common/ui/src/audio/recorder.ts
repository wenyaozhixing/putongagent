import { concatSamples, encodeWav, TARGET_SAMPLE_RATE } from "./wav";

/**
 * 一次录音：开麦 → 收 16 kHz PCM → 停止时给一段 WAV。
 *
 * 只有三件事会失败，各自给一个能照着做的 `code`（界面按 code 选话术，不靠错误原文猜）：
 * - `MIC_DENIED`：用户拒绝了授权；
 * - `MIC_UNSUPPORTED`：浏览器/上下文不支持（非安全上下文、老 WebView）；
 * - `MIC_BUSY`：设备被别的程序占着（`NotReadableError`）。
 */

export type RecorderFailure = "MIC_DENIED" | "MIC_UNSUPPORTED" | "MIC_BUSY";

export class RecorderError extends Error {
  constructor(readonly code: RecorderFailure, message: string) {
    super(message);
    this.name = "RecorderError";
  }
}

/** 处理块总帧数算的"已经录了多久"。UI 的计时器用它，而不是自己 `Date.now()` 相减（两者会漂）。 */
export interface RecorderHandle {
  /** 已录制的帧数（16 kHz）。 */
  frames(): number;
  /**
   * 当前说话电平（0..1，0 = 静音）：界面拿它画波形，让「有没有在收声音」看得见。
   * 由调用方按自己的节奏轮询（界面用同一个计时器），这里不主动 push。
   */
  level(): number;
  /** 停止并拿到 WAV；中途没有任何采样时返回 `null`（用户点了就开始点停止，没说话）。 */
  stop(): Promise<Blob | null>;
  /** 直接丢弃（Esc / 取消）。不关麦就会一直亮着系统录音指示灯，所以必须真的 stop。 */
  cancel(): Promise<void>;
}

/**
 * 开一个录音会话。
 *
 * `sampleRate: 16000` 是**请求**，不是保证：个别设备会给出它原生的 48 kHz。
 * `AudioContext.sampleRate` 如实反映了最后生效的值，WAV 头按它写——听写端点按头里的采样率解析，
 * 所以即使降到 48 kHz，识别也是对的（只是文件大一点）。
 */
export async function startRecording(): Promise<RecorderHandle> {
  if (typeof navigator === "undefined" || !navigator.mediaDevices?.getUserMedia || typeof AudioContext === "undefined") {
    throw new RecorderError("MIC_UNSUPPORTED", "this browser cannot record audio");
  }
  let stream: MediaStream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    });
  } catch (error) {
    const name = error instanceof Error ? error.name : "";
    if (name === "NotAllowedError" || name === "SecurityError") throw new RecorderError("MIC_DENIED", "microphone permission was denied");
    if (name === "NotFoundError" || name === "OverconstrainedError") throw new RecorderError("MIC_BUSY", "no microphone is available");
    if (name === "NotReadableError" || name === "AbortError") throw new RecorderError("MIC_BUSY", "the microphone is in use by another program");
    throw new RecorderError("MIC_UNSUPPORTED", error instanceof Error ? error.message : String(error));
  }

  const context = new AudioContext({ sampleRate: TARGET_SAMPLE_RATE, latencyHint: "interactive" });
  /**
   * worklet 脚本的地址：`public/audio/pcm-worklet.js`（构建后是同源的 `/audio/pcm-worklet.js`）。
   *
   * 不能用 `blob:`：页面 CSP 是 `script-src 'self'`，浏览器执行 `addModule` 里的 blob 脚本会被拦，
   * 报的是 "Executing inline script violates script-src"——**看起来像"这个浏览器不能录音"**，
   * 实际只是脚本没加载起来。同源静态文件不需要为它放开任何 CSP。
   */
  const moduleUrl = "/audio/pcm-worklet.js";
  const chunks: Float32Array[] = [];
  let total = 0;
  let node: AudioWorkletNode | undefined;
  let source: MediaStreamAudioSourceNode | undefined;
  /** 只喂界面的电平表：并联在输入上，与送给 worklet 的那条路互不影响。 */
  let analyser: AnalyserNode | undefined;
  // 显式写 `ArrayBuffer`：`getFloatTimeDomainData` 只收这一种，默认的 `ArrayBufferLike` 会报类型不兼容。
  let meterBuffer: Float32Array<ArrayBuffer> | undefined;
  let meter = 0;
  try {
    await context.audioWorklet.addModule(moduleUrl);
    source = context.createMediaStreamSource(stream);
    node = new AudioWorkletNode(context, "proto-agent-pcm", { numberOfInputs: 1, numberOfOutputs: 1, channelCount: 1, channelCountMode: "explicit" });
    node.port.onmessage = (event: MessageEvent<Float32Array>) => {
      const data = event.data;
      if (!data?.length) return;
      chunks.push(data);
      total += data.length;
    };
    source.connect(node);
    analyser = context.createAnalyser();
    analyser.fftSize = 1024;
    analyser.smoothingTimeConstant = 0.6;
    source.connect(analyser);
    meterBuffer = new Float32Array(analyser.fftSize);
    // 工作节点必须连着输出端才会被驱动；接一个静音增益，免得把自己的采样放出来变成啸叫。
    const mute = context.createGain();
    mute.gain.value = 0;
    node.connect(mute);
    mute.connect(context.destination);
  } catch (error) {
    await shutdown();
    throw new RecorderError("MIC_UNSUPPORTED", error instanceof Error ? error.message : String(error));
  } finally { /* 没有需要回收的资源：脚本由浏览器按 URL 缓存 */ }

  let closed = false;

  /** 取一次 RMS 并做平滑。说话时 RMS 常在 0.02–0.15，直接用它画波形几乎不动，所以按 dB 拉伸。 */
  const readLevel = (): number => {
    if (!analyser || !meterBuffer) return 0;
    analyser.getFloatTimeDomainData(meterBuffer);
    let sum = 0;
    for (let i = 0; i < meterBuffer.length; i += 1) sum += meterBuffer[i]! * meterBuffer[i]!;
    const rms = Math.sqrt(sum / meterBuffer.length);
    const db = 20 * Math.log10(Math.max(rms, 1e-5));
    // 映射到 0..1：-40 dB（很轻的声音）→ 0，0 dB（满量程）→ 1。
    // 量程选宽一点：正常说话大约 -20 ~ -10 dB，落在 0.5~0.75，柱子高低才有区别；
    // 之前的映射太陡，一开口就顶满，波形看起来是条直线。
    const normalized = Math.min(1, Math.max(0, (db + 40) / 40));
    // 上升快、回落稍慢：像真的电平表（响亮的部分留住一点余韵），又不至于一帧一跳。
    meter = normalized > meter ? normalized : meter * 0.4 + normalized * 0.6;
    return meter;
  };
  /** 关掉一切：音轨、上下文、节点。多调几次也安全（取消之后紧接着停止就是这种情况）。 */
  async function shutdown(): Promise<void> {
    if (closed) return;
    closed = true;
    if (node) { try { node.port.onmessage = null; node.disconnect(); } catch { /* 已断开 */ } }
    try { analyser?.disconnect(); } catch { /* 已断开 */ }
    try { source?.disconnect(); } catch { /* 已断开 */ }
    for (const track of stream.getTracks()) track.stop();
    await context.close().catch(() => undefined);
  }

  return {
    frames: () => total,
    level: readLevel,
    async stop() {
      await shutdown();
      if (!total) return null;
      const samples = concatSamples(chunks, total);
      // 传底层的 ArrayBuffer 而不是 Uint8Array：TS 把 Uint8Array 的 buffer 类型放宽成 ArrayBufferLike，
      // 不能直接当 BlobPart。这里的 buffer 是我们自己 new 出来、长度恰好等于数据的，转交不会带上多余字节。
      return new Blob([encodeWav(samples, context.sampleRate).buffer as ArrayBuffer], { type: "audio/wav" });
    },
    async cancel() { await shutdown(); },
  };
}
