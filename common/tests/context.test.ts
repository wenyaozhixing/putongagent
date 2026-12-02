import path from "node:path";
import { describe, expect, it } from "vitest";
import { buildContext, renderMessageText, renderMessagesText } from "../engine/session/context.js";
import type { Session, SessionMessage } from "../engine/session/types.js";

const agentRoot = "/tmp/agents/demo";
const sessionId = "3f9a2c1b";
const scope = { agentRoot, sessionId };

const docx = {
  id: "季度报告.docx",
  name: "季度报告.docx",
  mime: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  size: 12,
  direction: "in" as const,
};

function message(overrides: Partial<SessionMessage>): SessionMessage {
  return { id: "m1", role: "user", text: "", createdAt: "2026-09-19T00:00:00.000Z", ...overrides };
}

function session(messages: SessionMessage[]): Session {
  return {
    id: sessionId, agent: "demo", agentRoot, agentRevision: "abc1234", runtime: "pi-sdk",
    status: "active", executionStatus: "idle", messages,
    createdAt: "2026-09-19T00:00:00.000Z", updatedAt: "2026-09-19T00:00:00.000Z",
  };
}

const originPath = path.join(agentRoot, "sessions", "attachments", sessionId, "季度报告.docx");

describe("attachments in the projected context", () => {
  it("names a file by absolute path — never a url, never a bare name", () => {
    const text = renderMessageText(message({ text: "帮我改一下", attachments: [docx] }), scope);
    expect(text).toContain(`- ${originPath}`);
    expect(text).toContain("帮我改一下");
    // The old renderer emitted the stored url here, which no `read` tool can open.
    expect(text).not.toContain("/api/sessions");
    expect(text).not.toContain("[图片附件]");
  });

  it("offers the extracted text beside the original only when it exists", () => {
    const without = renderMessageText(message({ attachments: [docx] }), scope);
    expect(without).not.toContain(".text");

    const withText = renderMessageText(message({ attachments: [{ ...docx, hasText: true }] }), scope);
    expect(withText).toContain(path.join(agentRoot, "sessions", "attachments", sessionId, ".text", "季度报告.docx.txt"));
  });

  it("treats an image as an ordinary file — the branch belongs to the chat, not the prompt", () => {
    const image = { id: "产品图.png", name: "产品图.png", mime: "image/png", size: 3, direction: "in" as const };
    const text = renderMessageText(message({ attachments: [image] }), scope);
    expect(text).toContain(`- ${path.join(agentRoot, "sessions", "attachments", sessionId, "产品图.png")}`);
    expect(text).not.toContain("图片");
  });

  it("keeps the same absolute-path form however the transcript is projected", () => {
    // Fit and trim are the two projection modes the rebuild path can take; a file used to be a
    // path in one and a url in the other, depending only on whether the runtime session was reused.
    const one = session([message({ text: "看看这个", attachments: [docx] })]);
    const fit = buildContext(one).prompt;
    const trim = buildContext(one, { charBudget: 10 }).prompt;

    for (const prompt of [fit, trim]) {
      expect(prompt).toContain(`- ${originPath}`);
      expect(prompt).not.toContain("/api/sessions");
    }
  });

  it("renders the same attachment block as the plain transcript renderer", () => {
    const messages = [message({ text: "看看这个", attachments: [{ ...docx, hasText: true }] })];
    const rendered = renderMessagesText(messages, scope);
    expect(buildContext(session(messages)).prompt).toContain(rendered);
  });

  it("leaves messages without attachments untouched", () => {
    expect(renderMessageText(message({ text: "普通消息" }), scope)).toBe("普通消息");
  });

  it("survives the older-history digest, which truncates to 160 chars", () => {
    const messages: SessionMessage[] = [];
    for (let i = 0; i < 30; i += 1) messages.push(message({ id: `m${i}`, text: `早期消息 ${i}` }));
    messages[0] = message({ id: "m0", text: "带附件的早期消息", attachments: [docx] });
    const prompt = buildContext(session(messages), { charBudget: 4000 }).prompt;
    expect(prompt).toContain(`- ${originPath}`);
  });
});

describe("trim mode keeps the most recent turns", () => {
  // A3: the tail used to be filled oldest→newest and cut off at the budget, so the messages that
  // got dropped were the newest ones — including the user's current question. The model then saw a
  // prompt with no task and improvised an answer that looked plausible.
  const big = (id: string, role: "user" | "assistant", marker: string) =>
    message({ id, role, text: `${marker} ${"填".repeat(3000)}` });

  it("includes the newest user message when the transcript overflows", () => {
    const messages: SessionMessage[] = [];
    for (let i = 0; i < 24; i += 1) messages.push(big(`a${i}`, "assistant", `助手消息 ${i}`));
    messages.push(message({ id: "q", role: "user", text: "CURRENT QUESTION" }));

    const { prompt, mode } = buildContext(session(messages), { charBudget: 24_000 });
    expect(mode).toBe("trim");
    expect(prompt).toContain("CURRENT QUESTION");
  });

  it("keeps the surviving tail in chronological order", () => {
    const messages: SessionMessage[] = [];
    for (let i = 0; i < 24; i += 1) messages.push(big(`a${i}`, "assistant", `助手消息 ${i}`));
    messages.push(message({ id: "q", role: "user", text: "CURRENT QUESTION" }));

    const { prompt } = buildContext(session(messages), { charBudget: 24_000 });
    const tail = prompt.slice(prompt.indexOf("## 最近的对话"));
    const kept = [...tail.matchAll(/助手消息 (\d+)/g)].map((m) => Number(m[1]));
    expect(kept.length).toBeGreaterThan(0);
    expect(kept).toEqual([...kept].sort((a, b) => a - b));
    expect(kept.at(-1)).toBe(23);
  });

  it("keeps the newest message even when it alone exceeds the budget", () => {
    const messages: SessionMessage[] = [
      big("a0", "assistant", "助手消息 0"),
      message({ id: "q", role: "user", text: `HUGE ${"填".repeat(40_000)}` }),
    ];
    const { prompt, mode } = buildContext(session(messages), { charBudget: 24_000 });
    expect(mode).toBe("trim");
    expect(prompt).toContain("HUGE");
  });
});
