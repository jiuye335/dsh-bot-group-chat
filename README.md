# dsh-bot-group-chat

把 **已有的 Bot**（`@zifeng1023/dsh-bot` 里那些）拉进一个聊天群，在群里派活。

## 安装

前提：先装 Bot 面板本体 **`@zifeng1023/dsh-bot`**（群成员就是从它那儿读的，插件自己不建 Bot）。

本包在 `package.json` 里声明了 `dsh.bundle`（`./cordis.patch.yml`），DSH 能把它当成一个可安装的
bundle 插件：在「设置 → 插件」里安装本目录，或在插件市场里装；装完**重启 DSH**，
侧边栏会出现「群聊」图标。开发时可以直接把仓库目录 link 进 profile。

删掉插件不会删群数据（`~/.dsh/bot-group-chat/`），重装即恢复。

## 它解决什么

Bot 面板是「一个 Bot 一个工作台」。真实的工作往往是几个人接力：先提纲再写文再查错。
这个插件给你一个**群**：把 Bot 当成群成员拉进来，在群里写一句话并 @ 谁，
被 @ 的成员就真的跑一次任务，跑完把运行报告当发言贴回群里 —— 上下文留在同一屏。

## 怎么用

1. 侧边栏点「群聊」图标 → 「＋ 新建」→ 起个群名，勾选要拉进来的 Bot → 保存。
2. 底部输入框写下要派发的事，点成员名字选中：**选中的变成实线边 + ✓**（不填色，看着不刺眼），
   旁边还会回显「派发给 2/3 位」，再点一下取消。「全选 / 清空选择」一键切换。
3. 点「派发（2）」。按钮上带着人数，点下去会先出现一行绿色确认条：
   「✓ 已派发给 @作家、@AI成分去除」；选中却派不出去的（Bot 被删了之类）也会在这里点名说明。
   成员头像旁出现「正在执行…」，跑完自动换成回答正文。
4. 勾上「演习」再派发 = 只跑 dry-run，不产生真实副作用。
5. 懒得打字就点输入框左边的 **🎤**：等同替你按一次 `dsh-voice-scribe` 的语音快捷键（默认 Alt），
   说完再点一下（按钮变成 `● 录音中`）→ 转出来的文字自动接进输入框。

## 语音输入：直接用宿主那一套

群聊面板**不自己录音、也不自己调 ASR** —— 麦克风按钮只是替你按一次 **`dsh-voice-scribe`**
设置好的快捷键。录音、本地 SenseVoice / 云端 ASR 怎么选、麦克风设备、语言、云端 Key，
全是它自己的设置（设置 → 语音输入），这个插件一行语音代码都没重写。

| 环节 | 做法 |
| --- | --- |
| 为什么不能把那个按钮搬过来 | 它注册在宿主的 `conversation.input.right` 槽位上；DSH 没有「把别的插件的槽位 UI 渲染进我这个面板」的接口 |
| 让转写落进群聊输入框 | 群聊的输入卡片带上 `data-composer-card`（宿主输入框的标记）；插件写回文字时按这个标记找输入框，面板开着时找到的就是群聊这一格 |
| 让按钮等于快捷键 | 读插件的设置（`localStorage` 的 `dsh-voice-input:hotkey` / `:mode`），在 `window` 上补发一次 `keydown`（hold 模式再补 `keyup`），插件自己的捕获监听器会接住 |
| 按钮显示状态 | 插件把 `window.__voiceScribeRecording` / `window.__voiceScribeBusy` 挂在 window 上，面板每 400 ms 读一次 → `● 录音中` / `识别中…` |
| 为什么输入框是非受控的 | 插件写回是直接改 `textarea.value` 再派发 `input` 事件；如果这里用受控的 `value={draft}`，React 每次重渲染（轮询、录音状态变化）都会把 state 里的旧值写回 DOM，语音刚写进来的字就被覆盖。所以 DOM 是唯一真相，`draft` 只做镜像 |

插件被停用时按钮就是没反应 —— 去「设置 → 插件」确认 `dsh-voice-scribe` 是启用状态。

## 关键设计

| 问题 | 做法 | 为什么 |
| --- | --- | --- |
| 群成员是谁 | 只读 `~/.dsh/bot/bots/*/identity.json` | 不复制 Bot、不改第三方包；Bot 面板里改名/改角色，群里跟着变 |
| 怎么执行 | 调 `@zifeng1023/dsh-bot` 注册的 `bot_run` 工具 | 预算闸门、dry-run 拦截、快照、记忆、目标全在 `RoutineRunner` 里，只有这条路的行为和面板一致 |
| 群记录存哪 | `~/.dsh/bot-group-chat/groups/<群id>.json`（可用插件配置 `dataDir` 换目录） | 不写进 Bot 家目录，插件升级/卸载互不影响 |
| 宿主重启时还有任务在跑 | 任务带 `bootId`，重启后标成「运行中断」 | 否则群里会永远挂着一个「正在执行…」 |
| 谁能调这些接口 | 只接受 Host 为 localhost 的请求 | 这些路由会花真钱 |
| 群里为什么能看到 Bot 的回答 | `bot_run` 只回执行报告；回答正文在 `~/.dsh/bot/runs/<年>/<月>/<runId>.json` 的 `steps[].result.output`，插件按 runId 补读回来当气泡正文，报告收进「运行详情」 | 直接用报告当正文会变成「一堆耗时和花费」，看不到 Bot 到底说了什么 |
| 宿主不给调工具时 | 降级打 Bot 面板自己的 `POST /_dsh-bot/run` | 同一个 `RoutineRunner.runTask`，只是没有 dry-run 选项；演习必须走工具，不退 |

## 接口

前缀 `/_dsh-bot-group-chat`（全部要求 `Host` 是本机）：

- `GET /health` — 自检：Bot 目录、群数量、能否派发
- `GET /bots` — 可拉进群的 Bot
- `GET /groups`、`GET /state?id=` — 群列表 / 单个群的完整状态
- `POST /group/create|update|delete|clear`
- `POST /dispatch` — `{ groupId, text, targetIds?, dryRun? }`，立刻返回 `{ taskIds, targets, skipped }`
  （`targets` = 真正被派到的成员，`skipped` = 点了名却没派出去的成员和原因），执行在后台

## 开发

```bash
node --check index.js && node --check client.js   # 语法
node test/smoke.mjs                               # 桩 ctx 冒烟（不碰真宿主）
node test/live.mjs 49792                           # 真机联调（需宿主已加载本插件）
```

`smoke.mjs` 用假 ctx 把 9 条路由和 client 注册都跑一遍；`live.mjs` 会真建一个群、
真派发一次演习、轮询到回填完，然后默认把验证群删掉（加 `--keep` 保留）。

## 边界

- 一个成员一次派发 = 一次真实的 `bot_run`，会花该 Bot 的预算；不加 @ 不会触发任何运行。
- 不在派发这一步截断正文：一次最多 2 万字（正常一章 3000–10000 字够用）；带进任务上下文的
  群消息每条保留 2000 字、最近 8 条 —— 小说交接靠这个，不然下一棒的 Bot 只看得到上一章的开头。
- 群里没有「自由聊天」：不派发就没有模型调用。这是刻意选择 —— 聊天式交流要额外烧一轮钱，
  而派发台已经能表达「讨论→分派」。
- 并发派发不做串行限制，同一个 Bot 如果在别处已经在跑，`bot_run` 会按原插件的行为报错并显示在群里。
