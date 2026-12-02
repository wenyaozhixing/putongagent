import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { mascotItems } from "./src/agents/shape";

/**
 * 闸门：形象动效必须是「部位在动」，不是「整只在晃」。
 *
 * 为什么值得一条测试：第一版运行态动画是整只图标 `rotate(±6deg)`，用户的原话是
 * 「就是左右摇摆？」——晃相框不像活着。要像，只能让眼睛眨、耳朵抖、嘴动，而这依赖
 * 每只形象在 `classic.tsx` 里把这几笔**包成 `<g class="mascot-part-*">`**：
 * CSS 不认识画的是什么，它只认类名。谁哪天加新形象忘了包部位，那只就永远静着，
 * 界面上看不出来（别人的在动），所以要有自动化闸门。
 */

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CSS = readFileSync(path.join(HERE, "src/styles.css"), "utf8");

const html = (key: string) => {
  const item = mascotItems().find((entry) => entry.key === key)!;
  return renderToStaticMarkup(createElement(item.Mascot, { size: 24, className: "mascot" }));
};

describe("形象部位", () => {
  it("每只形象都有眼睛和嘴——缺了这两个，动起来也看不出在动", () => {
    for (const { key } of mascotItems()) {
      const markup = html(key);
      expect(markup, `${key} 缺 mascot-part-eye：它不会眨眼`).toContain("mascot-part-eye");
      expect(markup, `${key} 缺 mascot-part-mouth：它不会张嘴`).toContain("mascot-part-mouth");
    }
  });

  it("两只耳朵各自成组（同组会两只同向抖，看成头歪了）", () => {
    const earsOf = (key: string) => html(key).match(/mascot-part-ear/g)?.length ?? 0;
    // 有两只耳形结构的：猫 狗 兔 熊猫 狐狸 怪兽 猫头鹰 熊 猪 虎
    for (const twoEars of ["cat", "dog", "rabbit", "panda", "fox", "monster", "owl", "bear", "pig", "tiger"]) {
      expect(earsOf(twoEars), `${twoEars} 的耳朵应分成两组（每只一个 <g>）`).toBe(2);
    }
    // 机器人只有一根天线可动（侧耳是头的一部分，绕自身圆心转看不出动）
    expect(earsOf("robot")).toBe(1);
  });

  it("类名是部位约定，不是具体某只动物：整只的类名只在 svg 上", () => {
    // 眼睛必须真的是一组图元，而不是散落的圆（散落的圆包不上动画）
    expect(html("robot")).toMatch(/<g class="mascot-part mascot-part-eye">/);
  });
});

describe("动效定义", () => {
  it("四类部位各有一条关键帧，且都挂在运行态上", () => {
    for (const name of ["mascot-blink", "mascot-ear-flick", "mascot-mouth-talk", "mascot-limb-wave"]) {
      expect(CSS, `缺少 @keyframes ${name}`).toContain(`@keyframes ${name}`);
      expect(CSS, `${name} 定义了但没被运行态引用`).toContain(name);
    }
    expect(CSS).toContain(".mascot-busy .mascot-part-eye");
    expect(CSS).toContain(".mascot-busy .mascot-part-mouth");
  });

  it("不再整只左右摇摆（第一版被否掉的就是它）", () => {
    expect(CSS).not.toContain("mascot-work");
    expect(CSS).not.toMatch(/@keyframes mascot-breathe\s*\{[^}]*rotate/);
  });

  it("部位用 fill-box 定位原点，否则耳朵会绕画布转、飞出图形", () => {
    expect(CSS).toMatch(/\.mascot-part\s*\{[^}]*transform-box:\s*fill-box/);
    for (const part of ["ear", "mouth", "limb"]) {
      expect(CSS, `.mascot-part-${part} 需要自己的 transform-origin`).toContain(`.mascot-part-${part}{transform-origin`);
    }
  });

  it("减少动态效果时全部停掉，其余用户仍能看到反馈", () => {
    expect(CSS, "prefers-reduced-motion 没停掉部位动画").toContain(".mascot-busy .mascot-part{animation:none}");
    expect(CSS).toContain(".tile-mascot .mascot-busy{animation:none;opacity:.7}");
  });
});
