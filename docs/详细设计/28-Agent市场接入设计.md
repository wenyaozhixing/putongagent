# 28 Agent 市场接入设计

> 每个功能 ≤3 句话；为什么这么定（取舍、实测数据、被否的方案）见《28-Agent市场接入设计-论证.md》。
> 契约来源：市场方 `market-api-contract-v1-2026-11-05.md`，字段冻结 2026-11-11。

## 1 浏览列表

市场页按「新上架 / 最热」分页拉商品，卡片给标题、简介、版本、体积、是否已安装。列表由平台服务端代理，浏览器不直连市场。只有「首页第一页」落离线快照，离线时明确标「离线缓存」，不冒充搜索结果。

## 2 商品详情

详情展示简介、详情 Markdown、变更日志、体积，以及「这个包会在你机器上跑哪些脚本」的具体清单。详情里的 sha256 只作展示，安装校验一律以下载令牌响应里的 sha256 为准。

## 3 安装

一次点击走完：换令牌 → 流式下载并边写边算 sha256 → 校验 → 复用 `importAgentPack` 落地 → 记安装记录。只导资产，不带会话、附件与记忆。失败按错误码说人话（校验失败、包不完整、空间不足、市场不可用），不自动重试。

## 4 撞名冲突

上游 `manifest` 是包体检摘要、没有身份名，所以下载前判不了同名：默认 `abort` 探测，撞名才返回 409 让用户选「改名安装 / 替换 / 取消」，默认推荐改名。撞名时已下好的包留在临时目录并给一个 30 分钟句柄，用户选完复用同一个包，不重下第二遍。句柄过期或平台重启后失效，接口返回 `market_pending_gone`，界面自动去掉句柄重来一次。

## 5 市场开关

设置页「市场」段有正向开关「显示市场」，关掉后首页顶栏入口与目录空态链接一起消失。关闭状态不重定向深链，`#/market` 就地显示「已关闭」并给一键开启。关闭时 `GET /api/market/config` 仍然可读，否则这个开关就是单向门。

## 6 账号登录

用邮箱一次性验证码登录，没有密码，首次验证通过即注册。token 只存本机 `runtime/market/session.json`（0600，平台代持），浏览器永远拿不到，界面只显示「已登录为 某个邮箱」与退出。遇到 401 就清掉本地登录态并提示重新登录。

## 7 提交上架

作者在市场页选一个本机智能体，填标题、简介、详情、标签，勾选权利声明后提交。平台在服务端完成导出（只导资产）→ 上传换 `uploadId` → 建档，浏览器全程不碰 token。提交后状态为 `review`，审核在 `hub.cli review` 完成，意见写回 `reviewNote` 给作者看；归属只认 `author_user_id`，别人的商品与 `uploadId` 一律按 404 回（不区分「不存在」与「不是你的」）。

## 8 我的商品

作者能看到自己的商品列表：状态、最新版本、下载量、审核意见。可以发新版本（重走导出上传）与下架。全免费期间价格固定为 0，界面不显示价格。

## 9 付费、分成与提款：单独一层，可整体剥离

「收钱」与「逛市场」拆成两层：支付层是 `engine/market/pay.ts` + `server/routes/market-pay.ts` + `ui/src/views/market-pay.tsx` + `market-pay.css` 四个文件，删掉它们市场照常能用，只是没有付费商品（2026-12-02 重构）。市场层只保留**一处**对支付层的依赖：安装那道付费门（`MarketRouteDeps.marketPay?`），没接就一律按没买算。

口径：价格与库存判断全在上游，本地不重算金额；「买过」只认上游 `GET /api/v1/me/entitlements`，本地不存标记（退款只在上游发生）；下单带 `clientRequestId` 防重复下单。分成比例 70%、每月 10 日结算、满 100 元起提，`GET /api/v1/author/summary` 的 `payoutEnabled` 全免费期间恒为 false，界面只展示口径、不画提现按钮。

剥掉付费的完整清单见 §11。

## 10 边界与隐私

访问市场会向市场域名发出 IP、UA、检索词、商品 slug 与时间，不上传本机 Agent 的内容。作者上传的包由平台导出，只含资产，不含会话、记忆与本机设置。真正的安全边界是 token + 服务端取价 + 限流；「浏览器不直连市场」只是架构选择，不当作防护承诺。

## 11 涉及代码

`common/engine/market/`（client 出站、store 本地派生数据、auth 账号与作者接口、pay 支付层）、`hub/hub/api_author.py`（作者上传/建档/发版/审核归属）、`common/server/routes/market.ts`（浏览与安装/提交流程编排）+ `market-pay.ts`（订单/已购/销量）、`common/ui/src/views/market.tsx` + `market-pay.tsx` + `settings.tsx`、`common/tests/market-*.test.ts` + `hub/tests/test_author.py`。

**剥掉付费的完整清单**（社区版，2026-12-02 定的边界）：

1. 删 `common/engine/market/pay.ts`、`common/server/routes/market-pay.ts`、`common/ui/src/views/market-pay.tsx`、`common/ui/src/views/market-pay.css`、`common/tests/market-pay.test.ts`。
2. `common/server/app.ts` 去掉 `...createMarketPayRoutes(...)` 那一段（约 8 行）。
3. `common/server/platform.ts` 去掉 `marketPay` 字段与 `new MarketPay(...)`；`api-deps.ts`、`http.ts` 去掉同名键（各一行）。
4. `common/ui/src/views/market.tsx` 把 `useMarketPay(...)` 换成 `NO_PAY`、删掉「购买」按钮与弹窗引用（`MarketBuyButton` / `MarketBuyModal` 随文件一起删）；`market-author.tsx` 去掉分成那一行（`api.marketPay.sales`）。
5. `common/ui/src/api.ts` 删 `marketPay` 整段；`market.css` 删末尾那条 `@import "./market-pay.css"`。

剩下「付费商品」的市场语义：`priceCents > 0` 的商品仍会出现在列表里，但安装一律 402 `payment_required`、界面不长购买入口——「有付费商品但本构建不收钱」是可解释的，比假装它们免费好。
