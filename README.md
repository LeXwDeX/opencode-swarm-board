# opencode-swarm-board

带公告板的蜂群插件，面向 OpenCode v2（在 2.6.3 上开发）。

- 主 agent 用 `swarm_start` 拆任务并启动工蜂；工蜂自己认领、发帖、交付。
- 公告区写全体要遵守的约定。只有主 agent 和用户能改，工蜂只读，改动后自动送达每只工蜂。
- 未读帖子在每只工蜂的下一步之前自动送达，不需要主动查询。
- OpenCode Desktop 的侧边栏有「蜂群」面板，可以看公告、任务、工蜂和帖子，发消息，改公告，停止蜂群。

## 安装

OpenCode 会自动加载全局插件目录里的插件包，克隆进去即可，不用改 `opencode.json`，也不用装依赖：

```bash
git clone git@github.com:LeXwDeX/opencode-swarm-board.git ~/.config/opencode/plugins/opencode-swarm-board
```

重启 OpenCode Desktop。第一次加载界面部分时会询问是否启用，它只申请 `server-write` 一项能力，用来发消息、改公告和停止蜂群。

更新：在该目录里 `git pull`。卸载：删掉该目录。

## 使用

对 agent 说「用蜂群完成……」。蜂群启动后面板自动打开；也可以点输入框上方的「蜂群 n/m」，或输入 `/swarm`。

### 公告

- 主 agent 开蜂群时写公告，中途用 `swarm_notice` 整篇替换；用户在面板底部的收件人里选「写入公告」，输入内容会追加为新的一行。用户的改动主 agent 还没读到时，它的整篇替换会被拒绝，读到后合并再改。正文最多 4000 字。
- 每次改动版本加一。工蜂在下一步之前收到一次全文，会话压缩后会重新收到。
- 工蜂想定或改约定时发 `proposal`，由主 agent 决定是否写进公告。
- 新一轮用新的公告替换旧的。

### 认领编号

每次认领任务都会得到一个新的认领编号，交付时必须带上。认领超过 15 分钟没有动静会被放回公告板；之后原来的工蜂再交付会因为编号失效被拒绝，不会覆盖接手者的结果。

### 分组

任务很多、能分成几摊时，主 agent 可以给任务写 `group`。工蜂属于它最近认领的任务所在的组：

| 帖子 | 默认推给 |
| --- | --- |
| `fact` | 同组工蜂和主管；`all=true` 推给全体 |
| `blocker`、`proposal`、任务完成 | 主管 |
| `request`、任务失败、用户和系统的帖子 | 全体；点名时只给被点名的人 |

工蜂换组时会收到新组最近的几条事实。没推送的帖子仍记在公告板上。不写 `group` 时所有任务同组。

## 选项

要改默认值时，把仓库克隆到全局插件目录**以外**的位置，再在 `opencode.json` 里写明路径和选项，避免同一个插件加载两次：

```json
{ "plugins": [{ "package": "/absolute/path/to/swarm", "options": { "maxWorkers": 10, "maxSteps": 1000, "maxCost": 6 } }] }
```

| 选项 | 默认 | 含义 |
| --- | --- | --- |
| `maxWorkers` | 10 | 每个蜂群最多几只工蜂。主 agent 不指定数量时用 3 只（任务更少则按任务数） |
| `maxSteps` | 1000 | 所有工蜂的总步数上限，超过就停 |
| `maxCost` | 6 | 所有工蜂的总费用上限（美元），按模型配置里的单价算；没有单价的模型只受步数限制 |

上限按轮计算：蜂群停止或完成后，在同一会话再开就是新一轮，步数和费用重新算，没做完的旧任务会清掉，由主 agent 重新列出。

## 结构

| 文件 | 作用 |
| --- | --- |
| `src/board.ts` | SQLite 公告板：公告、认领、依赖、写入范围冲突、推送范围、步数和费用累计 |
| `src/wait.ts` | 等任务时的唤醒，限制并发 |
| `src/index.ts` | 工具、钩子、上限、给界面用的 RPC |
| `gui/init.js`、`gui/view.js` | 桌面端面板 |
| `test/*.test.ts` | 公告板规则和唤醒逻辑的测试，用 `bun test` 运行 |
| `test/bench.ts` | 压测，用 `bun run bench` 运行 |

## 开发

```bash
bun install
bun run typecheck
bun test
bun run bench
```

`bun run bench` 不调用模型：先用 100 只模拟工蜂跑完 1000 个任务（10 个组，带依赖和写入范围冲突），再用多个进程抢同一个库，检查没有重复认领、没有丢任务，并输出各操作的 p50/p99 耗时。

## 已知限制

- 写入范围靠任务声明，只用来避免同时派发，不会拦截越界写入。
- 所有工蜂在同一个工作目录里工作，没有用 worktree 隔离。
- 依赖 `experimental.step` 和 `experimental.idle` 两个实验性接口，界面插件接口也标为实验性，升级 OpenCode 后要重测。
