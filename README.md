# opencode-swarm-board

带公告板的蜂群插件，面向 OpenCode v2（在 2.6.3 上开发）。

- 主 agent 用 `swarm_start` 拆任务并启动工蜂；工蜂自己认领、发帖、交付。
- 未读帖子在每只工蜂的下一步之前自动送达，不需要主动查询。
- OpenCode Desktop 的侧边栏有「蜂群」面板，可以看任务、工蜂和帖子，发消息，停止蜂群。

## 安装

OpenCode 会自动加载全局插件目录里的插件包，克隆进去即可，不用改 `opencode.json`，也不用装依赖：

```bash
git clone git@github.com:LeXwDeX/opencode-swarm-board.git ~/.config/opencode/plugins/opencode-swarm-board
```

重启 OpenCode Desktop。第一次加载界面部分时会询问是否启用，它只申请 `server-write` 一项能力，用来发消息和停止蜂群。

更新：在该目录里 `git pull`。卸载：删掉该目录。

## 使用

对 agent 说「用蜂群完成……」。蜂群启动后面板自动打开；也可以点输入框上方的「蜂群 n/m」，或输入 `/swarm`。

## 选项

要改默认值时，把仓库克隆到全局插件目录**以外**的位置，再在 `opencode.json` 里写明路径和选项，避免同一个插件加载两次：

```json
{ "plugins": [{ "package": "/absolute/path/to/swarm", "options": { "maxWorkers": 4, "maxSteps": 1000, "maxCost": 6 } }] }
```

| 选项 | 默认 | 含义 |
| --- | --- | --- |
| `maxWorkers` | 4 | 每个蜂群最多几只工蜂 |
| `maxSteps` | 1000 | 所有工蜂的总步数上限，超过就停 |
| `maxCost` | 6 | 所有工蜂的总费用上限（美元），按模型配置里的单价算；没有单价的模型只受步数限制 |

上限按轮计算：蜂群停止或完成后，在同一会话再开就是新一轮，步数和费用重新算，没做完的旧任务会清掉，由主 agent 重新列出。

## 结构

| 文件 | 作用 |
| --- | --- |
| `src/board.ts` | SQLite 公告板：认领、依赖、写入范围冲突、未读 |
| `src/index.ts` | 工具、钩子、上限、给界面用的 RPC |
| `gui/init.js`、`gui/view.js` | 桌面端面板 |
| `test/board.test.ts` | 公告板规则的测试，用 `bun test` 运行 |

## 开发

```bash
bun install
bun run typecheck
bun test
```

## 已知限制

- 写入范围靠任务声明，只用来避免同时派发，不会拦截越界写入。
- 所有工蜂在同一个工作目录里工作，没有用 worktree 隔离。
- 依赖 `experimental.step` 和 `experimental.idle` 两个实验性接口，界面插件接口也标为实验性，升级 OpenCode 后要重测。
