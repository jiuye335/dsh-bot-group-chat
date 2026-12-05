# 收录到 awesome-dsh-plugin：现状与步骤

## 已经准备好的

| 物料 | 位置 |
| --- | --- |
| 可发布的包（`dsh.bundle` 已声明、去掉 `private`、补了 `keywords`/`repository`/`license`） | `package.json` |
| 许可证 | `LICENSE`（MIT） |
| npm 包预览（7 个文件、28.8 KB） | `npm pack` 已试跑通过 |
| 投稿用的条目文件 | `submission/data/plugins/jiuye335__dsh-bot-group-chat.yml` |
| PR 标题与正文 | `submission/PR.md` |

## 还差一步：公开仓库

`awesome-dsh-plugin` 只认 **GitHub 仓库地址**（`url: https://github.com/<owner>/<repo>`），
而现在插件只在本机目录里，没有远端仓库。所以顺序是：

1. **建仓库并推送** `jiuye335/dsh-bot-group-chat`（本机没有 git / gh，可以走 GitHub API，或你在 GitHub Desktop 里做）。
2. **加 topic `dsh-plugin`**（仓库首页 About 右侧齿轮 → Topics）。
3. **等满 1 天**：CI 会自动检查「仓库创建时间 > 24h」，当天建仓当天提 PR 必红叉。
4. **fork + 提 PR**：给 `awesome-dsh-plugin/awesome-dsh-plugin` 加一个文件
   `data/plugins/jiuye335__dsh-bot-group-chat.yml`，不要改生成的 README。
5. （可选）打个 `v0.4.4` Release，把 `npm pack` 出的 tgz 传上去 —— 只有「无法从源码安装」时才需要在条目里写 `tarball`，本插件不需要。

## 三种走法

- **给我一个 GitHub Token**（推荐）：`repo` 权限即可。我能用 API 把 1→4 全做完，包括提 PR。
  Token 只在这台机器上用，事后可在 GitHub → Settings → Developer settings 里撤销。
- **我在 DSH 浏览器里按网页流程做**：需要你先在那个浏览器里登录 GitHub，步骤多、容易点错。
- **你自己做**：文件都在 `submission/`，按 `submission/PR.md` 里的清单粘贴即可。
