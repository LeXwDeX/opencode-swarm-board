import { Database } from "bun:sqlite"
import { expect, test } from "bun:test"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Board, overlaps } from "../src/board.ts"

const setup = async (tasks: { title: string; detail: string; deps?: number[]; files?: string[] }[]) => {
  const file = join(mkdtempSync(join(tmpdir(), "swarm-")), "b.db")
  const board = await Board.open(file)
  board.start({ id: "s", goal: "g", tasks, maxSteps: 10, maxCost: 1 })
  board.join("s", "s", "主管")
  for (const n of ["A", "B", "C"]) board.join("s", n, n)
  return { board, file }
}
const t = (title: string, extra = {}) => ({ title, detail: "", ...extra })

test("两个连接抢同一个任务只有一个赢家", async () => {
  const { board, file } = await setup([t("one")])
  const other = await Board.open(file)
  expect([board.claim("s", "A").reason, other.claim("s", "B").reason]).toEqual(["ok", "none"])
})
test("依赖未完成要等，完成后就绪", async () => {
  const { board } = await setup([t("one"), t("two", { deps: [1] })])
  expect(board.claim("s", "A").task?.id).toBe(1)
  expect(board.claim("s", "B").reason).toBe("wait")
  expect(board.finish("s", "B", 1, 1, "done", "r", "e")).toBe(false)
  expect(board.finish("s", "A", 1, 1, "done", "r", "e")).toBe(true)
  expect(board.claim("s", "B").task?.id).toBe(2)
})
test("依赖失败后，后续任务不会让工蜂一直等", async () => {
  const { board } = await setup([t("one"), t("two", { deps: [1] }), t("three", { deps: [2] })])
  board.claim("s", "A")
  board.finish("s", "A", 1, 1, "failed", "r", "e")
  expect(board.claim("s", "B").reason).toBe("none")
})
test("写入范围重叠的任务不并行", async () => {
  const { board } = await setup([t("one", { files: ["src/a"] }), t("two", { files: ["src/a/x.ts"] }), t("three", { files: ["src/ab.ts"] })])
  expect(board.claim("s", "A").task?.id).toBe(1)
  expect(board.claim("s", "B").task?.id).toBe(3)
  expect(board.claim("s", "C").reason).toBe("wait")
  expect(overlaps(["./src/**"], ["src/b.ts"])).toBe(true)
})
test("deps 不能指向自己或后面的任务，失败时不留下半截数据", async () => {
  const { board } = await setup([t("one")])
  expect(() => board.start({ id: "s", goal: "g", tasks: [t("two"), t("bad", { deps: [3] })], maxSteps: 1, maxCost: 1 })).toThrow()
  expect(board.tasks("s").length).toBe(1)
})
test("未读：不含自己的，点名只给本人，读过不再给", async () => {
  const { board } = await setup([t("one")])
  board.post("s", "A", "fact", "all")
  board.post("s", "A", "request", "to b", "B")
  expect(board.unread("A", 10).posts.length).toBe(0)
  expect(board.unread("C", 10).posts.map((p) => p.text)).toEqual(["all"])
  expect(board.called("B")).toBe(true)
  expect(board.unread("B", 10).posts.length).toBe(2)
  expect(board.unread("B", 10).posts.length).toBe(0)
  for (let i = 0; i < 15; i++) board.post("s", "A", "fact", `${i}`)
  expect(board.unread("B", 10)).toMatchObject({ skipped: 5 })
})

test("停止后重开是新一轮：步数和费用归零、旧的未完成任务清掉，追加任务不归零", async () => {
  const { board } = await setup([t("one"), t("two")])
  board.claim("s", "A")
  board.finish("s", "A", 1, 1, "done", "r", "e")
  expect(board.step("A", 0.5)).toEqual({ steps: 1, cost: 0.5 })
  board.setState("s", "stopped")
  const again = { id: "s", goal: "g", maxSteps: 10, maxCost: 1 }
  expect(() => board.start({ ...again, tasks: [t("bad", { deps: [2] })] })).toThrow()
  expect(board.tasks("s").length).toBe(2)
  expect(board.swarm("s")).toMatchObject({ steps: 1, cost: 0.5 })
  board.start({ ...again, tasks: [t("three", { deps: [1] })] })
  expect(board.tasks("s").map((x) => [x.title, x.state])).toEqual([["one", "done"], ["three", "open"]])
  expect(board.swarm("s")).toMatchObject({ steps: 0, cost: 0 })
  // 会话的累计费用没有归零，只有差值算进新一轮
  expect(board.step("A", 0.75)).toEqual({ steps: 1, cost: 0.25 })
  board.start({ ...again, tasks: [t("four")] })
  expect(board.step("A", 0.75)).toEqual({ steps: 2, cost: 0.25 })
  expect(board.tasks("s").length).toBe(3)
})

test("费用按会话差值累加：结算不计步，取不到费用时下次补上，回退不倒扣", async () => {
  const { board } = await setup([t("one")])
  board.step("A", 0.25)
  board.step("B", 0.5)
  expect(board.settle("A", 0.5)).toEqual({ steps: 2, cost: 1 })
  expect(board.step("A")).toEqual({ steps: 3, cost: 1 })
  expect(board.step("A", 0.75).cost).toBe(1.25)
  expect(board.settle("A", 0.25).cost).toBe(1.25)
  expect(board.workers("s").map((w) => [w.name, w.steps, w.cost])).toEqual([["A", 3, 0.25], ["B", 1, 0.5], ["C", 0, 0]])
})

// 旧库的建表语句，取自历史版本，不要跟着新代码改
const OLD = (base: string) => `
CREATE TABLE swarm (id TEXT PRIMARY KEY, goal TEXT, state TEXT, max_steps INTEGER, max_cost REAL, created INTEGER${base});
CREATE TABLE task (swarm TEXT, id INTEGER, title TEXT, detail TEXT, deps TEXT, files TEXT, state TEXT, owner TEXT, result TEXT, evidence TEXT, updated INTEGER, PRIMARY KEY (swarm, id));
CREATE TABLE post (seq INTEGER PRIMARY KEY AUTOINCREMENT, swarm TEXT, author TEXT, kind TEXT, target TEXT, text TEXT, created INTEGER);
CREATE INDEX post_swarm ON post (swarm, seq);
CREATE TABLE member (session TEXT PRIMARY KEY, swarm TEXT, name TEXT, steps INTEGER, seen INTEGER);
INSERT INTO swarm (id, goal, state, max_steps, max_cost, created) VALUES ('s', 'g', 'running', 10, 1, 1);
INSERT INTO task VALUES ('s', 1, 'one', '', '[]', '[]', 'claimed', 'A', NULL, NULL, ${Date.now()}), ('s', 2, 'two', '', '[1]', '[]', 'open', NULL, NULL, NULL, 1);
INSERT INTO post (swarm, author, kind, target, text, created) VALUES ('s', 'A', 'decision', NULL, 'old', 1);
INSERT INTO member VALUES ('s', 's', '主管', 0, 0), ('A', 's', 'A', 4, 0), ('B', 's', 'B', 3, 0);`
test.each([["当前", ", base_cost REAL NOT NULL DEFAULT 0"], ["没有 base_cost 的更早", ""]])("能直接打开%s版本的旧库", async (_, base) => {
  const file = join(mkdtempSync(join(tmpdir(), "swarm-")), "b.db")
  const raw = new Database(file)
  raw.exec(OLD(base))
  raw.close()
  await Board.open(file)
  const board = await Board.open(file) // 再开一次不重复加列
  expect(board.swarm("s")).toMatchObject({ steps: 7, cost: 0, notice: "", noticeVersion: 0 })
  expect(board.unread("B", 10).posts).toMatchObject([{ kind: "decision", text: "old" }])
  expect(board.takeNotice("A")).toBeUndefined()
  // 旧工蜂以前花了多少未知，第一次只作基线
  expect(board.step("A", 5)).toEqual({ steps: 8, cost: 0 })
  expect(board.step("A", 5.5).cost).toBe(0.5)
  // 升级前认领的任务可以继续交
  expect(board.claim("s", "A").task).toMatchObject({ id: 1, epoch: 0 })
  expect(board.finish("s", "A", 1, 0, "done", "r", "e")).toBe(true)
  expect(board.claim("s", "B").task).toMatchObject({ id: 2, epoch: 1, group: "" })
})

test("认领编号过期后交付被拒，重复认领拿到同一编号", async () => {
  const { board, file } = await setup([t("one")])
  expect(board.claim("s", "A").task?.epoch).toBe(1)
  expect(board.claim("s", "A")).toMatchObject({ task: { id: 1, epoch: 1 }, reason: "ok" })
  board.release("s", "A")
  expect(board.finish("s", "A", 1, 1, "done", "r", "e")).toBe(false)
  expect(board.claim("s", "A").task?.epoch).toBe(2) // 同一只工蜂重新认领，旧编号也不能用
  expect(board.finish("s", "A", 1, 1, "done", "r", "e")).toBe(false)
  // 租约过期后被别人接手
  new Database(file).exec("UPDATE task SET updated = 1")
  expect(board.claim("s", "B").task).toMatchObject({ owner: "B", epoch: 3 })
  expect(board.finish("s", "A", 1, 2, "done", "旧", "e")).toBe(false)
  expect(board.finish("s", "B", 1, 3, "done", "新", "e")).toBe(true)
  expect(board.tasks("s")[0]).toMatchObject({ state: "done", result: "新", owner: "B" })
})

test("每一步都给手上的任务续租", async () => {
  const { board, file } = await setup([t("one")])
  board.claim("s", "A")
  new Database(file).exec("UPDATE task SET updated = 1")
  board.step("A")
  expect(board.claim("s", "B").reason).toBe("none")
})

test("没有可领的任务时不碰写锁", async () => {
  const { board, file } = await setup([t("one"), t("two", { deps: [1] })])
  board.claim("s", "A")
  const other = new Database(file)
  other.exec("BEGIN IMMEDIATE")
  expect(board.claim("s", "B").reason).toBe("wait") // 要写锁的话会等满 5 秒再报错
  expect(board.unread("B", 10).posts).toEqual([])
  other.exec("ROLLBACK")
})

test("认领时附上前置任务的结果；指定的任务领不到时改派", async () => {
  const { board } = await setup([t("one"), t("two", { deps: [1] }), t("three")])
  expect(board.claim("s", "A", 2)).toMatchObject({ task: { id: 1 }, note: expect.stringContaining("任务 2") })
  expect(board.claim("s", "B", 3).task?.id).toBe(3)
  board.finish("s", "A", 1, 1, "done", "接口在 a.ts", "e")
  expect(board.claim("s", "A").deps).toEqual([{ id: 1, title: "one", result: "接口在 a.ts" }])
})

test("公告每个版本只推一次，压缩后重推", async () => {
  const { board } = await setup([t("one")])
  expect(board.takeNotice("A")).toBeUndefined()
  board.setNotice("s", "用 tab")
  expect(board.takeNotice("A")).toEqual({ version: 1, text: "用 tab" })
  expect(board.takeNotice("A")).toBeUndefined()
  board.setNotice("s", "用 tab") // 内容没变
  expect(board.takeNotice("A")).toBeUndefined()
  board.setNotice("s", "用空格")
  expect([board.takeNotice("A"), board.takeNotice("B")]).toEqual([{ version: 2, text: "用空格" }, { version: 2, text: "用空格" }])
  board.forgetNotice("A")
  expect([board.takeNotice("A")?.version, board.takeNotice("A"), board.takeNotice("B")]).toEqual([2, undefined, undefined])
  board.setNotice("s", "字".repeat(4000))
  expect(() => board.setNotice("s", "字".repeat(4001))).toThrow("4000")
  expect(board.swarm("s")).toMatchObject({ noticeVersion: 3 })
})

test("压缩后公告被清空，看过的工蜂仍会知道它作废", async () => {
  const { board } = await setup([t("one")])
  board.setNotice("s", "用 tab")
  board.takeNotice("A")
  board.forgetNotice("A")
  board.forgetNotice("B") // 从没看过公告的不受影响
  board.setNotice("s", "")
  expect([board.takeNotice("A"), board.takeNotice("A"), board.takeNotice("B")]).toEqual([{ version: 2, text: "" }, undefined, undefined])
})

test("追加公告接在最新全文后面，超长时不改原文", async () => {
  const { board, file } = await setup([t("one")])
  const other = await Board.open(file)
  expect(board.appendNotice("s", "甲")).toBe("甲")
  other.setNotice("s", "乙")
  expect(board.appendNotice("s", "丙")).toBe("乙\n丙")
  expect(() => board.appendNotice("s", "字".repeat(4000))).toThrow("4000")
  expect(board.swarm("s")).toMatchObject({ notice: "乙\n丙", noticeVersion: 3 })
})

test("追加任务时空公告不改原文，新一轮用新的替换，空串即清空", async () => {
  const { board } = await setup([t("one")])
  const start = (notice: string) => board.start({ id: "s", goal: "g", notice, tasks: [t("x")], maxSteps: 10, maxCost: 1 })
  const now = () => [board.swarm("s")?.notice, board.swarm("s")?.noticeVersion]
  start("甲")
  start("")
  expect(now()).toEqual(["甲", 1])
  start("乙")
  expect(now()).toEqual(["乙", 2])
  board.takeNotice("A")
  board.setState("s", "finished")
  start("")
  expect(now()).toEqual(["", 3])
  // 看过旧公告的要知道它作废了，没看过的不用打扰
  expect([board.takeNotice("A"), board.takeNotice("B")]).toEqual([{ version: 3, text: "" }, undefined])
  expect(() => start("字".repeat(4001))).toThrow()
  expect(board.tasks("s").length).toBe(1) // 公告超长时任务也不落库
})

test("事实只推给同组和主管，all 和用户的帖子给全体，完成只给主管", async () => {
  const { board } = await setup([t("a1", { group: "前端" }), t("a2", { group: "前端" }), t("b1", { group: "后端" })])
  for (const n of ["A", "B", "C"]) board.claim("s", n)
  const read = (n: string) => board.unread(n, 10).posts.map((p) => p.text)
  board.post("s", "A", "fact", "同组", undefined, "group")
  board.post("s", "A", "fact", "全体", undefined, "all")
  board.post("s", "A", "done", "完成", undefined, "lead")
  board.post("s", "用户", "request", "用户说")
  board.post("s", "A", "request", "点名", "C")
  expect(read("B")).toEqual(["同组", "全体", "用户说"])
  expect(read("C")).toEqual(["全体", "用户说", "点名"])
  expect(read("s")).toEqual(["同组", "全体", "完成", "用户说"])
  expect(board.posts("s", 100).length).toBe(5) // 没推送的也留在公告板上
})

test("新一轮不补上一轮的事实", async () => {
  const { board } = await setup([t("a", { group: "甲" })])
  const again = () => board.start({ id: "s", goal: "g", tasks: [t("x", { group: "甲" }), t("y", { group: "甲" })], maxSteps: 10, maxCost: 1 })
  board.claim("s", "A")
  board.post("s", "A", "fact", "旧", undefined, "group")
  board.unread("B", 10)
  board.unread("C", 10)
  board.setState("s", "stopped")
  again()
  expect(board.claim("s", "B").news).toEqual([])
  board.post("s", "B", "fact", "新", undefined, "group")
  board.unread("C", 10)
  expect(board.claim("s", "C").news?.map((p) => p.text)).toEqual(["新"])
})

test("新一轮的工蜂不再收到上一轮的停止消息，主管照常收到", async () => {
  const { board } = await setup([t("one")])
  board.setState("s", "stopped")
  board.post("s", "系统", "decision", "用户停止了蜂群")
  board.start({ id: "s", goal: "g", tasks: [t("x")], maxSteps: 10, maxCost: 1 })
  expect(board.unread("A", 10).posts).toEqual([])
  expect(board.unread("s", 10).posts.map((p) => p.text)).toEqual(["用户停止了蜂群"])
  board.post("s", "用户", "request", "新消息")
  expect(board.unread("A", 10).posts.map((p) => p.text)).toEqual(["新消息"])
})

test("用户改过公告而主管还没读到时能发现，读过就不再算", async () => {
  const { board } = await setup([t("one")])
  board.post("s", "用户", "request", "普通消息", "主管")
  expect(board.undecided("s", "用户")).toBe(false)
  board.post("s", "用户", "decision", "我改了公告", "主管")
  expect([board.undecided("s", "用户"), board.undecided("A", "用户")]).toEqual([true, false])
  board.unread("s", 10)
  expect(board.undecided("s", "用户")).toBe(false)
})

test("换组认领时补上新组最近 5 条事实，不含自己的、还会推送的", async () => {
  const { board } = await setup([t("a", { group: "甲" }), t("b", { group: "乙" }), t("a2", { group: "甲" }), t("a3", { group: "甲" })])
  board.claim("s", "A", 1)
  board.claim("s", "B", 2)
  for (let i = 0; i < 7; i++) board.post("s", "A", "fact", `甲${i}`, undefined, "group")
  board.post("s", "B", "fact", "乙的", undefined, "group")
  board.unread("B", 10)
  board.post("s", "A", "fact", "刚发的", undefined, "group")
  board.finish("s", "B", 2, 1, "done", "r", "e")
  expect(board.claim("s", "B", 3).news?.map((p) => p.text)).toEqual(["甲2", "甲3", "甲4", "甲5", "甲6"])
  expect(board.unread("B", 10).posts.map((p) => p.text)).toEqual(["刚发的"])
  board.finish("s", "B", 3, 1, "done", "r", "e")
  expect(board.claim("s", "B").news).toEqual([]) // 没换组
})
