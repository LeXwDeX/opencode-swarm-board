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
  expect(board.finish("s", "B", 1, "done", "r", "e")).toBe(false)
  expect(board.finish("s", "A", 1, "done", "r", "e")).toBe(true)
  expect(board.claim("s", "B").task?.id).toBe(2)
})
test("依赖失败后，后续任务不会让工蜂一直等", async () => {
  const { board } = await setup([t("one"), t("two", { deps: [1] }), t("three", { deps: [2] })])
  board.claim("s", "A")
  board.finish("s", "A", 1, "failed", "r", "e")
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

test("停止后重开是新一轮：步数归零、旧的未完成任务清掉、费用从新起点算", async () => {
  const { board } = await setup([t("one"), t("two")])
  board.claim("s", "A")
  board.finish("s", "A", 1, "done", "r", "e")
  board.step("A")
  board.setState("s", "stopped")
  const again = { id: "s", goal: "g", maxSteps: 10, maxCost: 1, spent: 0.5 }
  expect(() => board.start({ ...again, tasks: [t("bad", { deps: [2] })] })).toThrow()
  expect(board.tasks("s").length).toBe(2)
  board.start({ ...again, tasks: [t("three", { deps: [1] })] })
  expect(board.tasks("s").map((x) => [x.title, x.state])).toEqual([["one", "done"], ["three", "open"]])
  expect([board.swarm("s")?.baseCost, board.step("A")]).toEqual([0.5, 1])
  board.start({ ...again, spent: 0.9, tasks: [t("four")] })
  expect([board.swarm("s")?.baseCost, board.tasks("s").length, board.step("A")]).toEqual([0.5, 3, 2])
})
