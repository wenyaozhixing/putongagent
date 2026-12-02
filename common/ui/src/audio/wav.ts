/**
 * 录音 → WAV。**不依赖任何三方库**，也不依赖 `MediaRecorder`。
 *
 * 为什么不用 `MediaRecorder`：它交给你的容器是浏览器自己挑的（Chrome 上是 webm/opus，Safari 上是
 * mp4/aac），而听写端点只认**16 位 PCM WAV 或 Ogg Opus**。想用它就得在服务端塞一个 ffmpeg 进去转码，
 * 而安装包不该为了一句语音输入多背一个几十 MB 的二进制。
 *
 * 改用 `AudioContext` 直接把采样值拿到手（见 `recorder.ts`），停止时自己拼 WAV 头：44 字节的头、
 * 16 位小端、单声道 —— 格式必定合规，120 秒也只有 3.84 MB（16 kHz × 2 字节 × 120），在 8 MiB 上限内。
 */

/** 写进 WAV 头的采样率：DeepSeek 接受 8000/16000/22050/24000/32000/44100/48000，16 kHz 是语音识别的标准落点。 */
export const TARGET_SAMPLE_RATE = 16_000;

/**
 * 把 -1..1 的浮点采样转成 16 位 PCM 并加 WAV 头。
 *
 * 钳位不是可选的：AudioWorklet 拿到的样本在极少数设备上会轻微越界（>1 或 <-1），
 * 直接 `×32767` 写进 Int16Array 会回绕成**反相的大噪声**——听起来像一声爆音，且听写结果全错。
 */
export function encodeWav(samples: Float32Array, sampleRate: number = TARGET_SAMPLE_RATE): Uint8Array {
  const frames = samples.length;
  const dataBytes = frames * 2;
  const buffer = new ArrayBuffer(44 + dataBytes);
  const view = new DataView(buffer);
  const ascii = (offset: number, text: string): void => {
    for (let index = 0; index < text.length; index += 1) view.setUint8(offset + index, text.charCodeAt(index));
  };
  ascii(0, "RIFF");
  view.setUint32(4, 36 + dataBytes, true);
  ascii(8, "WAVE");
  ascii(12, "fmt ");
  view.setUint32(16, 16, true); // fmt 块长度
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // 单声道
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true); // 每秒字节数 = 采样率 × 声道 × 位深/8
  view.setUint16(32, 2, true); // 每帧字节数
  view.setUint16(34, 16, true); // 位深
  ascii(36, "data");
  view.setUint32(40, dataBytes, true);
  for (let index = 0; index < frames; index += 1) {
    const clamped = Math.max(-1, Math.min(1, samples[index]!));
    view.setInt16(44 + index * 2, clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff, true);
  }
  return new Uint8Array(buffer);
}

/**
 * 把若干段 float 采样首尾相接。
 *
 * 录音期间每 128 帧（一个处理块）就多一段，段数上千，一次性 `concat` 比每块都重新分配整个数组省得多。
 */
export function concatSamples(chunks: Float32Array[], totalFrames?: number): Float32Array {
  const total = totalFrames ?? chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  const out = new Float32Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}
