/**
 * 对话区「这一帧要不要贴底」的判据。
 *
 * 抽成纯函数是因为它埋在 useLayoutEffect 里，出过一次只有真跑起来才看得见的回归（见下），
 * 而组件本身在测试里跑不动（依赖会话快照、流式投影、DOM 尺寸）。
 */

/** 判据只读这两个字段，不必绑定 SessionMessage，测试里造一条就够。 */
export interface ScrollAnchor {
  id: string;
  role: "user" | "assistant";
}

export interface StickInput {
  /** 刚换了会话（含第一次挂载）。 */
  sessionSwitched: boolean;
  /** 用户此刻贴着底部——上一帧量出来的，用户往上翻时由 onScroll 置 false。 */
  pinned: boolean;
  /** 转录里的最后一条消息。 */
  lastMessage: ScrollAnchor | undefined;
  /** 上一帧看到的最后一条消息 id。 */
  seenLastMessageId: string | undefined;
}

export interface StickDecision {
  /** 这一帧要不要把滚动位置拉到底。 */
  stick: boolean;
  /** 下一帧该当成「已见过」的最后一条消息 id。 */
  seenLastMessageId: string | undefined;
}

/**
 * 三条贴底规则：切会话、用户贴着底、或者用户**刚发出一条新消息**（只跟这一次）。
 *
 * 第三条必须是「新出现的 user 消息」，不能写成「最后一条是 user 消息」。回复是在整轮跑完时
 * 才落进转录的（`engine/session/service.ts`：发送时只追加 user 消息，结束时才追加 assistant），
 * 所以从发出到出答案的整段时间里最后一条**始终**是那句 user 消息；按身份判断等于「思考中每个
 * 流式分片都把人拽回底部」——用户往上翻一帧就被拽回来，看起来就是页面滚不动（2026-11-08 报障）。
 *
 * 用 id 变化判定还能顺带覆盖不经过输入框的 user 消息（排队补发、渠道进来的消息）：它们同样
 * 该把视线带过去，而「贴底才跟」覆盖不了这种情况。
 */
export function decideStick(input: StickInput): StickDecision {
  const lastMessageId = input.lastMessage?.id;
  const newOutgoing = input.lastMessage?.role === "user" && lastMessageId !== input.seenLastMessageId;
  return {
    stick: input.sessionSwitched || input.pinned || newOutgoing,
    seenLastMessageId: lastMessageId,
  };
}
