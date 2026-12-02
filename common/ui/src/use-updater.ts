import { createContext, useContext, useEffect, useMemo, useState } from "react";
import { api } from "./api";
import { createHttpUpdater, desktop, type UpdaterBridge, type UpdaterState } from "./desktop";

/**
 * 应用自身的升级状态，**全界面只读一份**。
 *
 * 原先这份状态长在设置页的升级面板里（组件自己起桥、自己轮询）。现在顶部提示条也要用它
 * （「有新版本」要摆到那儿去），两处各起一个轮询就会各拉一份、还可能不同步，所以把它提到
 * App 顶层一次，经过 context 分给升级面板和提示条。
 */
export interface UpdaterContextValue {
  /** IPC 桥或同源 HTTP 桥；浏览器 / Linux 上两条来路都没有时为 null。 */
  bridge: UpdaterBridge | null;
  state: UpdaterState | null;
}

const UpdaterContext = createContext<UpdaterContextValue>({ bridge: null, state: null });

export const UpdaterProvider = UpdaterContext.Provider;

export function useUpdater(): UpdaterContextValue {
  return useContext(UpdaterContext);
}

/** 只在 App 顶层调用一次；其余组件用 `useUpdater()`。 */
export function useUpdaterSource(): UpdaterContextValue {
  const [bridge, setBridge] = useState(() => desktop()?.updater ?? null);
  const [state, setState] = useState<UpdaterState | null>(null);

  // 精简版没有 IPC 桥：问一句后端是不是安装态桌面版（它自己带着升级逻辑），是就换成 HTTP 桥。
  useEffect(() => {
    if (bridge) return;
    let disposed = false;
    void api.platform()
      .then((info) => { if (!disposed && info.desktopUpdate) setBridge(createHttpUpdater()); })
      .catch(() => undefined);
    return () => { disposed = true; };
  }, [bridge]);

  useEffect(() => {
    if (!bridge) return;
    let disposed = false;
    void bridge.get().then((next) => { if (!disposed) setState(next); }).catch(() => undefined);
    const off = bridge.onState((next) => setState(next));
    return () => { disposed = true; off(); };
  }, [bridge]);

  return useMemo(() => ({ bridge, state }), [bridge, state]);
}
