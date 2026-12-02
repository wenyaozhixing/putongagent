/**
 * 排队消息什么时候可以自动发出去。
 *
 * 抽成纯函数是被一次真事故逼出来的：用户在 A 会话里排了一句话，切到 B 会话的那一帧，
 * 「本地队列」还是 A 的（异步读回来的），「当前会话」已经是 B——两个 ready 拼在一起，
 * A 的话就当场发给了 B。判断里必须带上「这批属于谁」，且**只在归属与当前会话一致时才发**。
 */
export type QueueGate = {
  /** 队列内容所属的会话；null 表示还没读回来。 */
  owner: string | null;
  /** 当前打开的会话；null 表示没有会话。 */
  sessionId: string | null;
  /** 当前会话是否正在跑（跑着就等它说完）。 */
  running: boolean;
  /** 在跑的是不是平台自己起的一轮（后台结果的自动说明）：这种轮会给用户让位，不必等。 */
  systemTurn?: boolean;
  /** 队列里还有几条。 */
  length: number;
  /** 是否已有一条正在发送中（避免同一条发两遍）。 */
  flushing: boolean;
};

/** 能不能现在发队首那条。 */
export function canFlushQueue(gate: QueueGate): boolean {
  if (!gate.sessionId || gate.flushing || gate.length === 0) return false;
  // 平台自己起的那一轮会给用户让位（后台结果会跟着用户这句话一起说），所以不必等它说完。
  if (gate.running && !gate.systemTurn) return false;
  return gate.owner === gate.sessionId;
}
