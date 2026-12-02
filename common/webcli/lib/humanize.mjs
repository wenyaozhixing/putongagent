/**
 * Human-shaped interaction: move the mouse, click, then type character by
 * character with jitter. Search boxes notice burst-insert typing and instant
 * clicks far more than they notice the CDP channel itself, so this layer is
 * what makes a bridge-driven browser look like a person at the keyboard.
 */

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export const jitter = (min, max) => min + Math.round(Math.random() * (max - min));

/** Geometric centre of the first element matching `selector`, or null. */
export const boxOf = (selector) => `
(() => {
  const el = document.querySelector(${JSON.stringify(selector)});
  if (!el) return null;
  el.scrollIntoView({ block: "center", inline: "center" });
  const r = el.getBoundingClientRect();
  if (r.width < 2 || r.height < 2) return null;
  return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), w: Math.round(r.width), h: Math.round(r.height) };
})()`;

/**
 * Put the caret in `selector` the way a person would end up there.
 *
 * Mouse events are the one CDP call the bridge handles badly: a background
 * window makes `Input.dispatchMouseEvent` stall for minutes, so the click is
 * best-effort with a short deadline and the focus fallback always runs.
 */
export async function warmFocus({ evalJson, cdp }, selector, { click = false, timeoutMs = 6000 } = {}) {
  const focus = `
(() => {
  const el = document.querySelector(${JSON.stringify(selector)});
  if (!el) return null;
  el.scrollIntoView({ block: "center", inline: "center" });
  el.focus();
  const r = el.getBoundingClientRect();
  return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), focused: document.activeElement === el };
})()`;
  let box = null;
  for (let i = 0; i < 20; i++) {
    box = await evalJson(focus);
    if (box) break;
    await sleep(250);
  }
  if (!box) return { focused: false, clicked: false };
  let clicked = false;
  if (click) {
    clicked = await withDeadline(
      (async () => {
        await cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: box.x, y: box.y, button: "none", buttons: 0 });
        await sleep(jitter(60, 180));
        await cdp("Input.dispatchMouseEvent", { type: "mousePressed", x: box.x, y: box.y, button: "left", buttons: 1, clickCount: 1 });
        await cdp("Input.dispatchMouseEvent", { type: "mouseReleased", x: box.x, y: box.y, button: "left", buttons: 0, clickCount: 1 });
        return true;
      })(),
      timeoutMs,
      false,
    );
    if (!clicked) await evalJson(focus);
  }
  return { focused: true, clicked };
}

/** Resolve `promise` or fall back to `fallback` after `ms` — never rejects. */
export function withDeadline(promise, ms, fallback) {
  return Promise.race([
    promise.catch(() => fallback),
    new Promise((resolve) => setTimeout(() => resolve(fallback), ms).unref?.() ?? setTimeout(() => resolve(fallback), ms)),
  ]);
}

const ENTER = { key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 };

/**
 * Type text one key at a time, with per-key jitter and occasional pauses.
 *
 * One `dispatchKeyEvent` per character: the keydown carries the text, which is
 * what fills the field and what any input listener observes. A keyUp adds a
 * second round trip per character and nothing a search box can see.
 */
export async function humanType(cdp, text, { minDelay = 18, maxDelay = 55, log } = {}) {
  const chars = [...text];
  const hurry = chars.length > 30 ? 0.5 : 1;
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i];
    await cdp("Input.dispatchKeyEvent", { type: "keyDown", text: ch, unmodifiedText: ch, key: ch });
    let delay = Math.round(jitter(minDelay, maxDelay) * hurry);
    // Occasional hesitation, like a person thinking mid-query.
    if (Math.random() < 0.06) delay += jitter(80, 200);
    log?.(`typed ${i + 1}/${chars.length}`);
    await sleep(delay);
  }
}

export async function pressEnter(cdp) {
  await sleep(jitter(40, 120));
  await cdp("Input.dispatchKeyEvent", { type: "keyDown", text: "\r", ...ENTER });
  await cdp("Input.dispatchKeyEvent", { type: "keyUp", ...ENTER });
}

/**
 * Small scroll so the results are on-screen before we read them.
 * Uses the page's own scroller: `Input.dispatchMouseEvent` stalls on windows the
 * bridge created in the background, and a scroll is not worth a 6s deadline.
 */
export async function humanScroll(evalJson) {
  await evalJson(`(() => { window.scrollBy({ top: ${jitter(200, 400)}, behavior: "smooth" }); return true; })()`);
  await sleep(jitter(150, 350));
}
