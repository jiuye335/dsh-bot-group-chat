# PR: add dsh-bot-group-chat

仓库：https://github.com/jiuye335/dsh-bot-group-chat

## 标题

```
Add jiuye335/dsh-bot-group-chat
```

## 正文（直接粘贴到 PR 描述）

```markdown
Adds `jiuye335/dsh-bot-group-chat`.

**What it does.** It puts the bots you already have in dsh-bot into one chat group
in the sidebar. You write the task, pick which members should receive it, and each
picked member runs one real `bot_run` task; the answers stream back into the group
as messages, and each answer keeps its run report (run id, duration, cost, steps)
behind a fold-out.

**Installable via `dsh plugin add`.** `package.json` declares
`dsh.bundle: { "patch": "./cordis.patch.yml" }` and ships `cordis.patch.yml` in the
repo root; `dsh.client` is declared as well because the panel is browser-side.

**Category.** `workflow` — the plugin does not create bots or talk to a model
itself; it dispatches the user's existing bot tasks and collects the results.

Pointers, if useful:

- `index.js` — host half: 9 local-only routes under `/_dsh-bot-group-chat`
  (`/health`, `/bots`, `/groups`, `/group/create`, `/group/update`, `/group/delete`,
  `/group/clear`, `/state`, `/dispatch`), group data under
  `~/.dsh/bot-group-chat/groups/*.json`, dispatch via `ctx.tools.call('bot_run', …)`
  with a fallback to the `/_dsh-bot/run` route.
- `client.js` — sidebar entry + main panel (group list, @-member chips, dispatch,
  run-detail fold-out). The composer is marked `data-composer-card` and its
  textarea is uncontrolled so that dsh-voice-scribe's hotkey write-back is not
  overwritten by React re-renders; no second ASR stack is bundled.
- `test/smoke.mjs` — 19 checks against a temporary data directory, including a real
  dry-run dispatch through a fake `bot_run` tool.

I did not add `icon` (the bundled mark is an SVG and the field only takes a GitHub
raw raster image).
```

## 提交前核对（勾掉即可）

- [x] `package.json` 声明 `dsh.bundle`（`{"bundle":{"patch":"./cordis.patch.yml"}}`）
- [x] 仓库根有 `cordis.patch.yml`
- [x] 真实可用代码（host 9 条路由 + client 面板 + 19 项冒烟测试）
- [x] `keywords` 含 `dsh-plugin`；仓库需另加 GitHub topic `dsh-plugin`
- [ ] 仓库创建满 1 天（CI 自动检查，**当天建仓当天提 PR 会红叉**）
- [ ] `README.md` 顶部有安装命令与截图（截图可选，不强制）
