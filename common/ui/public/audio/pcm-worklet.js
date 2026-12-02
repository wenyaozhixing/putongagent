/**
 * AudioWorklet 处理器：把麦克风的输入原样转出去。
 *
 * 为什么是 public/ 下的静态文件而不是打包出来的模块：这个文件由 `audioWorklet.addModule(url)` 加载，
 * 那是**浏览器自己去取的一段脚本**，不是本页的模块依赖——它受页面 CSP 的 `script-src 'self'` 管。
 * 从 `blob:` 加载会被 CSP 拦下（实测：无头 Chrome 报 "Executing inline script violates script-src"），
 * 而在 `public/` 下它就是一个同源 URL（`/audio/pcm-worklet.js`），不需要为它放开任何 CSP。
 *
 * 为什么走 worklet 而不是 `ScriptProcessorNode`（老写法）：后者在主线程采样，界面卡一下采样就丢。
 * 这里只做"转发"，不做降采样：`AudioContext({ sampleRate: 16000 })` 让浏览器在采集端就按 16 kHz 跑。
 */
registerProcessor(
  "proto-agent-pcm",
  class extends AudioWorkletProcessor {
    process(inputs) {
      const channel = inputs[0]?.[0];
      // 每块复制一份再转出去：`input` 的底层缓冲区下一帧就被复用，直接 postMessage 会拿到被覆盖后的数据。
      if (channel && channel.length) this.port.postMessage(new Float32Array(channel));
      return true;
    }
  },
);
