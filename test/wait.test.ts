import { expect, test } from "bun:test"
import { pool, Waiters } from "../src/wait.ts"

const within = (p: Promise<void>, ms = 50) => Promise.race([p.then(() => true), Bun.sleep(ms).then(() => false)])

test("登记之后、等待之前的唤醒不会丢", async () => {
  const w = new Waiters()
  const a = w.arm("s", 10_000)
  w.wake("s") // 相当于检查条件期间别人交付了任务
  expect(await within(a.woken)).toBe(true)
  expect(w.count("s")).toBe(0)
})
test("唤醒叫醒同一蜂群的所有等待者，不影响别的蜂群", async () => {
  const w = new Waiters()
  const [a, b, c] = [w.arm("s", 10_000), w.arm("s", 10_000), w.arm("other", 10_000)]
  w.wake("s")
  expect(await Promise.all([a, b, c].map((x) => within(x!.woken)))).toEqual([true, true, false])
  expect([w.count("s"), w.count("other")]).toEqual([0, 1])
  c!.cancel()
})
test("中止会立即结束等待并清理，已经中止的不会挂住", async () => {
  const w = new Waiters()
  const stop = new AbortController()
  const a = w.arm("s", 10_000, stop.signal)
  expect(await within(a.woken, 10)).toBe(false)
  stop.abort()
  expect(await within(a.woken)).toBe(true)
  expect(await within(w.arm("s", 10_000, stop.signal).woken)).toBe(true)
  expect(w.count("s")).toBe(0)
})
test("超时兜底，取消后不留等待者", async () => {
  const w = new Waiters()
  expect(await within(w.arm("s", 5).woken, 1000)).toBe(true)
  w.arm("s", 10_000).cancel()
  expect(w.count("s")).toBe(0)
})
test("pool 限制并发、保持顺序，单个失败不影响其余", async () => {
  let now = 0, peak = 0
  const out = await pool(8, Array.from({ length: 30 }, (_, i) => i), async (i) => {
    peak = Math.max(peak, ++now)
    await Bun.sleep(i % 3)
    now--
    if (i === 7) throw new Error("x")
    return i
  })
  expect(peak).toBe(8)
  expect(out.map((r) => (r.status === "fulfilled" ? r.value : -1))).toEqual(Array.from({ length: 30 }, (_, i) => (i === 7 ? -1 : i)))
})
