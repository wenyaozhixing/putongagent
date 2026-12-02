/**
 * 扫码会话登记处：把"扫哪个渠道的码"分发给对应实现，让路由层只认会话 id。
 *
 * 只有 `start()` 需要知道渠道类型（它决定去问哪家要二维码）；之后的轮询、取凭据、取消都是按 id，
 * 所以这里记一张 id → 渠道 的表就够了。
 */
import type { ChannelKind, QrBindService, QrCredentials, QrSessionView } from "./types.js";

export interface QrRegistry extends QrBindService {
  close(): void;
}

export class ChannelQrRegistry implements QrRegistry {
  private readonly owners = new Map<string, QrBindService>();

  constructor(private readonly services: Partial<Record<ChannelKind, QrBindService>>) {}

  async start(kind: ChannelKind = "qqbot"): Promise<QrSessionView> {
    const service = this.services[kind];
    if (!service) throw new Error(`这个渠道不支持扫码，请手动填写 AppID 与密钥`);
    const session = await service.start();
    this.owners.set(session.id, service);
    return session;
  }

  view(id: string): QrSessionView | undefined {
    return this.owners.get(id)?.view(id);
  }

  credentials(id: string): QrCredentials | undefined {
    return this.owners.get(id)?.credentials(id);
  }

  cancel(id: string): void {
    const service = this.owners.get(id);
    this.owners.delete(id);
    service?.cancel(id);
  }

  close(): void {
    for (const id of [...this.owners.keys()]) this.cancel(id);
  }
}
