/**
 * 顶部提示条上的一条提示。
 *
 * 这里收的是「该告诉你、但不该打断你」的消息：机器上没有 git、需要你出面处理的环境问题……
 * 「提示类都放这里」是刻意的——提示散在各自页面上，用户看不到就等于没有；集中成一条栈之后，
 * 位置固定、样子一致，而且**每条都带 ✗**：关不掉的常驻提示最后只会被当成背景噪音无视。
 *
 * 边界：**升级只在提示条报一句**。自动检查查到新版本（或已经下好）时往这里放一条带「查看」的提示，
 * 点「查看」跳到「设置 → 升级」去——下载、安装、重启那些动作全在面板里，提示条上不放任何有副作用的
 * 按钮，也不在退出时偷偷装（那套「重启并安装」已删，见 `components/updater-panel.tsx` 与 `docs/详细设计/23`）。
 */

import { currentLocale, translate, type Locale, type MsgKey } from "./i18n";

export interface Notice {
  /** 稳定标识：既当 React key，也用来记住「这条已经被关过」。 */
  id: string;
  tone: "warn" | "info";
  title: string;
  text: string;
  /**
   * 可选动作（例如「查看」「下载 Git」），由界面渲染成按钮。
   *
   * 二选一：`run()` 走壳内动作，`href` 直接开一个外链（新标签页）。
   */
  action?: { label: string; run?: () => void | Promise<void>; href?: string };
  /**
   * 能不能点 ✗ 关掉，默认能。
   *
   * 只有「关掉就等于让用户再也看不见它」的提示才置 false——典型是平台断连：它描述的是**此刻**的
   * 客观状态，不是一条可以「知道了」的通知。关掉后还写进 localStorage，平台明明已经连回来，
   * 下次断连时用户也会以为没提示。
   */
  dismissible?: boolean;
}

/** 提示条一行的高度，与 styles.css 的 `.notice` 保持一致（外壳据此减掉提示占的高度）。 */
export const NOTICE_HEIGHT = 38;

const STORE_KEY = "proto-agent.dismissed-notices";
/** 关过的提示记在这个上限之内；老版本号的 update 提示会被自然挤掉。 */
const MAX_DISMISSED = 50;

function storage(): Storage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    // 隐私模式/被禁用时访问 localStorage 会抛异常：当成「没有记忆」，提示照常出现。
    return null;
  }
}

/** 已被用户关掉的提示 id。读不到记忆（无浏览器、被禁用）时当作没关过。 */
export function readDismissed(): Set<string> {
  const raw = storage()?.getItem(STORE_KEY);
  if (!raw) return new Set();
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return new Set();
    return new Set(parsed.filter((id): id is string => typeof id === "string"));
  } catch {
    return new Set();
  }
}

/** 记住「这条提示用户已经关掉了」——不然 ✗ 只在本次会话有效，下次启动又冒出来，等于没有。 */
export function dismissNotice(id: string): void {
  const next = readDismissed();
  next.add(id);
  try {
    storage()?.setItem(STORE_KEY, JSON.stringify([...next].slice(-MAX_DISMISSED)));
  } catch {
    // 存不下就只关这一次；不值得为「记不住」打扰用户。
  }
}

/**
 * 把当前状态翻成要显示的提示（**不考虑**用户关过哪些，过滤由调用方做）。
 *
 * 只有「用户看得见、且现在确实有话说」的状态才出提示：有更高版本可下/已下好、机器上没有 git。
 * 检查中、已是最新、被跳过、检查失败都不出——那些要么转瞬即逝，要么该留在设置页里说清楚。
 */
export function buildNotices(input: {
  gitMissing: boolean;
  /** 平台 os（`types.ts` 的 `PlatformInfo.os`）：提示要**指名道姓**，Windows 上要装的是 Git for Windows。 */
  os?: string | null;
  /**
   * 有更高版本时的信号：`ready` 表示包已经下好、只差用户点安装。
   * **只用来决定要不要说一句**；提示上唯一的动作是「查看」（跳设置页）。
   */
  update?: { version: string; ready: boolean } | null;
  /** 「查看」按钮：跳到「设置 → 升级」。不给就不摆按钮。 */
  onViewUpdate?: () => void | Promise<void>;
  /**
   * 平台连接是否正常（见 `connection.ts`）。false 时置顶一条**关不掉**的提示。
   *
   * 为什么必须占住提示条：断连时界面里所有轮询都失败，但每个调用点都按「保持上一份数据」处理
   * （这是对的，否则重启窗口会满屏报错）。代价是：后台已经死了，聊天里那一轮的「思考 Ns」还在走，
   * 用户看不出它是停了还是慢。界面上必须有一处**只描述连接本身**的地方说实话。
   */
  online?: boolean;
  /** 这次离线是不是平台自己宣布的重启（`connection.markRestarting`）：文案要说「正在重启」而不是「已断开」。 */
  restarting?: boolean;
  /** 提示语言；默认跟随当前界面语言（测试里显式传入，免得依赖全局状态）。 */
  locale?: Locale;
}): Notice[] {
  const locale = input.locale ?? currentLocale();
  const tr = (key: MsgKey, vars?: Record<string, string | number>): string => translate(locale, key, vars);
  const notices: Notice[] = [];

  if (input.online === false) {
    // 同样是离线，两种说法的后果完全不同：平台自己说要重启，几秒就回来（anticipate）；
    // 探活超时说明没人应答，用户可能真要动手。混成一句「已断开」只会制造恐慌。
    const restarting = input.restarting === true;
    notices.push({
      id: "connection-offline",
      tone: restarting ? "info" : "warn",
      title: tr(restarting ? "connection.restarting.title" : "connection.offline.title"),
      text: tr(restarting ? "connection.restarting.text" : "connection.offline.text"),
      dismissible: false,
    });
  }

  if (input.gitMissing) {
    const windows = input.os === "win32";
    notices.push({
      id: "git-missing",
      tone: "warn",
      title: tr(windows ? "notice.git.title.windows" : "notice.git.title.posix"),
      text: tr(windows ? "notice.git.text.windows" : "notice.git.text.posix"),
      // 说清楚「缺什么」之外，直接给一条去装的路——不然用户只知道坏了，不知道该干什么。
      action: {
        label: tr(windows ? "notice.git.action.windows" : "notice.git.action.posix"),
        href: windows ? "https://git-scm.com/download/win" : "https://git-scm.com/downloads",
      },
    });
  }

  if (input.update) {
    const { version, ready } = input.update;
    // 一条就够：没下好还是已下好只影响正文一句话，标题只报版本。
    notices.push({
      id: `update:${version}`,
      tone: "info",
      title: tr("notice.update.title", { version }),
      text: tr(ready ? "notice.update.text.ready" : "notice.update.text"),
      ...(input.onViewUpdate ? { action: { label: tr("notice.update.view"), run: input.onViewUpdate } } : {}),
    });
  }

  return notices;
}
