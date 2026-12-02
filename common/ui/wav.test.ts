import { describe, expect, it } from "vitest";
import { concatSamples, encodeWav, TARGET_SAMPLE_RATE } from "./src/audio/wav";

/**
 * WAV 编码器：听写的**格式合规**全靠它，而它错的时候不会报错——只会让端点回 400，或者让识别结果变成乱码。
 * 所以这里逐个字段钉住头部，并专测最容易漏的那件事：越界采样必须钳位（不钳位会回绕成反相大噪声）。
 */

const view = (bytes: Uint8Array): DataView => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
const text = (bytes: Uint8Array, offset: number, length: number): string =>
  String.fromCharCode(...bytes.subarray(offset, offset + length));

function one(seconds = 0.001): Float32Array {
  return new Float32Array(Math.max(1, Math.round(TARGET_SAMPLE_RATE * seconds)));
}

describe("encodeWav", () => {
  it("头部就是标准 44 字节 RIFF/WAVE + 16 位单声道 PCM", () => {
    const samples = one();
    const bytes = encodeWav(samples);
    const data = view(bytes);
    expect(bytes.length).toBe(44 + samples.length * 2);
    expect(text(bytes, 0, 4)).toBe("RIFF");
    expect(text(bytes, 8, 4)).toBe("WAVE");
    expect(text(bytes, 12, 4)).toBe("fmt ");
    expect(text(bytes, 36, 4)).toBe("data");
    expect(data.getUint32(4, true)).toBe(36 + samples.length * 2); // RIFF 块长度 = 文件长 - 8
    expect(data.getUint16(16, true)).toBe(16); // fmt 长度
    expect(data.getUint16(20, true)).toBe(1); // PCM
    expect(data.getUint16(22, true)).toBe(1); // 单声道
    expect(data.getUint32(24, true)).toBe(TARGET_SAMPLE_RATE);
    expect(data.getUint32(28, true)).toBe(TARGET_SAMPLE_RATE * 2); // 每秒字节数
    expect(data.getUint16(32, true)).toBe(2); // 每帧字节数
    expect(data.getUint16(34, true)).toBe(16); // 位深
    expect(data.getUint32(40, true)).toBe(samples.length * 2); // data 长度
  });

  it("写进去的采样值和读回来的一致（小端 16 位）", () => {
    const samples = new Float32Array([0, 0.5, -0.5, 1, -1]);
    const data = view(encodeWav(samples));
    expect(data.getInt16(44, true)).toBe(0);
    expect(data.getInt16(46, true)).toBeCloseTo(16383, 0); // 0.5 × 0x7fff
    expect(data.getInt16(48, true)).toBeCloseTo(-16384, 0); // -0.5 × 0x8000
    expect(data.getInt16(50, true)).toBe(32767);
    expect(data.getInt16(52, true)).toBe(-32768);
  });

  it("越界采样被钳位，而不是回绕成反相噪声", () => {
    // 1.2 若直接 ×32767 会超出 Int16 范围，写进去就变成负数——听起来是一声爆音，识别结果全错。
    const data = view(encodeWav(new Float32Array([1.2, -1.4])));
    expect(data.getInt16(44, true)).toBe(32767);
    expect(data.getInt16(46, true)).toBe(-32768);
  });

  it("时长换算：16 kHz 单声道 16 位 = 每秒 32000 字节（120 秒 3.84 MB，在 8 MiB 上限内）", () => {
    const bytes = encodeWav(new Float32Array(TARGET_SAMPLE_RATE * 2)); // 2 秒静音
    expect(bytes.length - 44).toBe(64_000);
    expect((bytes.length - 44) * 60).toBeLessThan(8 * 1024 * 1024); // 120 秒
  });
});

describe("concatSamples", () => {
  it("按顺序首尾相接，长度等于各段之和", () => {
    const joined = concatSamples([new Float32Array([1, 2]), new Float32Array([3]), new Float32Array([4, 5])]);
    expect(Array.from(joined)).toEqual([1, 2, 3, 4, 5]);
  });

  it("给了总帧数就按它分配（少一段采样时尾部补 0，而不是越界）", () => {
    const joined = concatSamples([new Float32Array([1, 2])], 4);
    expect(joined.length).toBe(4);
    expect(Array.from(joined)).toEqual([1, 2, 0, 0]);
  });
});
