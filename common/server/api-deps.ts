import type { ApiDependencies } from "./http.js";
import type { Platform } from "./platform.js";

/**
 * Platform → ApiDependencies 的**共享子集**。
 *
 * `ApiDependencies` 在 `main.ts` 里是手工装配的（它还要补 `uiDir` / `port` / `platformInfo` /
 * `restart` 这些只在 HTTP 启动路径才有的东西）。手工装配的坑是：Platform 上明明建好了某个 store，
 * 这里漏抄一行，接口就会以「store is not configured」503——`agentUi` 就踩过一次。
 *
 * 所以把「从 Platform 抄哪些 store」收敛到这一处，并由 `PLATFORM_DEP_KEYS` + `platform-wiring.test.ts`
 * 守住：键在清单里却忘了赋值，测试就会红。
 */
export type PlatformApiDeps = Pick<
  ApiDependencies,
  | "agents"
  | "agentPasswords"
  | "agentUi"
  | "agentLocks"
  | "runtimes"
  | "runtimeProfile"
  | "sessions"
  | "modelConnections"
  | "network"
  | "defaults"
  | "startupDefaults"
  | "settings"
  | "globalSettings"
  | "appearance"
  | "runtimeCommands"
  | "legalAcceptance"
  | "scheduler"
  | "scheduleStore"
  | "scheduleState"
  | "jobWaiter"
  | "jobStore"
  | "jobState"
  | "peer"
  | "channelManager"
  | "channelStore"
  | "market"
  | "marketStore"
  | "marketAccount"
>;

/** 必须从 Platform 透传的键。新增 store 时先加这里，再加 `platformApiDeps()`。 */
export const PLATFORM_DEP_KEYS = [
  "agents",
  "agentPasswords",
  "agentUi",
  "agentLocks",
  "runtimes",
  "runtimeProfile",
  "sessions",
  "modelConnections",
  "network",
  "defaults",
  "startupDefaults",
  "settings",
  "globalSettings",
  "appearance",
  "runtimeCommands",
  "legalAcceptance",
  "scheduler",
  "scheduleStore",
  "scheduleState",
  "jobWaiter",
  "jobStore",
  "jobState",
  "peer",
  "channelManager",
  "channelStore",
  "market",
  "marketStore",
  "marketAccount",
] as const satisfies readonly (keyof PlatformApiDeps)[];

/** 把 Platform 上的共享 store 原样搬进 ApiDependencies；调用方再补 HTTP 启动期的 extras。 */
export function platformApiDeps(platform: Platform): PlatformApiDeps {
  return {
    agents: platform.agents,
    agentPasswords: platform.agentPasswords,
    agentUi: platform.agentUi,
    agentLocks: platform.agentLocks,
    runtimes: platform.runtimes,
    runtimeProfile: platform.runtimeProfile,
    sessions: platform.sessions,
    modelConnections: platform.modelConnections,
    network: platform.network,
    defaults: platform.defaults,
    startupDefaults: platform.startupDefaults,
    settings: platform.settings,
    globalSettings: platform.globalSettings,
    appearance: platform.appearance,
    runtimeCommands: platform.runtimeCommands,
    legalAcceptance: platform.legalAcceptance,
    scheduler: platform.scheduler,
    scheduleStore: platform.scheduleStore,
    scheduleState: platform.scheduleState,
    jobWaiter: platform.jobWaiter,
    jobStore: platform.jobStore,
    jobState: platform.jobState,
    peer: platform.peer,
    channelManager: platform.channelManager,
    channelStore: platform.channelStore,
    market: platform.market,
    marketStore: platform.marketStore,
    marketAccount: platform.marketAccount,
  };
}
