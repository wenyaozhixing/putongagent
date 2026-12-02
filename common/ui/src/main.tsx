// 必须排在所有其它 import 之前：lite 包用机器自带的系统 Edge，老版本缺几个新 API，
// 缺了会让每个请求都变成「无法连接平台服务」（见 compat.ts）。副作用导入，顺序即执行顺序。
import "./compat";
import { createRoot } from "react-dom/client";
import "./tokens.css";
import "./skins.css";
import "./styles.css";
import "./chat.css";
import { App, ErrorBoundary } from "./app";
import { LocaleProvider } from "./i18n/locale";
import { applySkin, cachedSkin } from "./skin";

// 首帧前先把上次的皮肤贴上去（服务端才是真相，随后 App 会再校验一次）。
applySkin(cachedSkin());

// `LocaleProvider` 包在最外面：语言是整棵树的输入（包括首启条款门），不依赖任何后端数据。
// 最外层再包一道：连外壳都没接住的那类崩溃（导航、弹窗、通知条、初始化阶段）也会落到
// 「这个视图出错了」面板上（带错误原文 / 日志路径 / 重试），而不是一扇全白的窗口。
createRoot(document.getElementById("root")!).render(<LocaleProvider><ErrorBoundary><App /></ErrorBoundary></LocaleProvider>);
