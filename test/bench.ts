// 压测：不调用模型，只验证公告板在 100 只工蜂、1000 个任务下的正确性和耗时。用 bun run bench 运行。
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Board, overlaps, type TaskInput } from "../src/board.ts"
import { Waiters } from "../src/wait.ts"

const WORKERS = 100, TASKS = 1000, GROUPS = 10, STEPS = 3, PROCESSES = 8
const names = Array.from({ length: WORKERS }, (_, i) => `工蜂${i + 1}`)

// 每 5 个任务有一个依赖更早的同组任务，每 4 个有一个和同组其他任务抢同一个目录
const tasks: TaskInput[] = Array.from({ length: TASKS }, (_, i) => ({
  title: `任务 ${i + 1}`, detail: "说明".repeat(200), group: `组${i % GROUPS}`,
  deps: i % 5 === 4 && i >= 50 ? [i + 1 - 50, i + 1 - 10] : [],
  files: i % 4 === 3 ? [`src/${i % GROUPS}/shared`] : [`src/${i % GROUPS}/${i}.ts`, `test/${i}.test.ts`],
}))

const assert = (ok: unknown, what: string) => { if (!ok) throw new Error(`断言失败：${what}`) }
const times = new Map<string, number[]>()
const time = <T>(name: string, run: () => T): T => {
  const from = performance.now()
  const out = run()
  const list = times.get(name) ?? []
  times.set(name, list)
  list.push(performance.now() - from)
  return out
}

async function create(file: string) {
  const board = await Board.open(file)
  board.start({ id: "s", goal: "压测", notice: "约定", tasks, maxSteps: 1e9, maxCost: 1e9 })
  board.join("s", "s", "主管")
  for (const n of names) board.join("s", n, n)
  return board
}

// 一只工蜂的完整流程，和插件里的顺序一致。idle 在没有就绪任务时调用。
async function work(board: Board, name: string, idle: () => Promise<unknown>, on: { claim?: (id: number) => void; finish?: (id: number, epoch: number) => void }) {
  let cost = 0
  while (true) {
    const got = time("claim", () => board.claim("s", name))
    if (got.reason === "none") return
    if (!got.task) { await idle(); continue }
    const t = got.task
    on.claim?.(t.id)
    for (let i = 0; i < STEPS; i++) {
      cost += 0.001
      time("step", () => board.step(name, cost))
      time("notice", () => board.takeNotice(name))
      time("unread", () => board.unread(name, 10))
      await Bun.sleep(0)
    }
    time("post", () => board.post("s", name, "fact", `任务 ${t.id} 的发现`, undefined, "group"))
    assert(time("finish", () => board.finish("s", name, t.id, t.epoch, "done", "结果", "证据")), `${name} 交付任务 ${t.id} 被拒`)
    board.post("s", name, "done", `任务 ${t.id} 完成`, undefined, "lead")
    on.finish?.(t.id, t.epoch)
    await Bun.sleep(0)
  }
}

function report(title: string, ms: number) {
  console.log(`\n${title}：${(ms / 1000).toFixed(2)} 秒`)
  for (const [name, list] of times) {
    list.sort((a, b) => a - b)
    const at = (p: number) => list[Math.min(list.length - 1, Math.floor(list.length * p))]!.toFixed(3).padStart(8)
    console.log(`  ${name.padEnd(8)} ${String(list.length).padStart(6)} 次  p50 ${at(0.5)} ms  p99 ${at(0.99)} ms  最大 ${at(1)} ms`)
  }
  times.clear()
}

function verify(board: Board, finished: [number, number][]) {
  assert(finished.length === TASKS && new Set(finished.map(([id]) => id)).size === TASKS, `应各完成一次，共 ${TASKS} 个，实际 ${finished.length} 次`)
  assert(finished.every(([, epoch]) => epoch === 1), "有任务被认领了不止一次")
  assert(board.tasks("s").every((t) => t.state === "done" && t.epoch === 1), "有任务没完成")
  const s = board.swarm("s")!
  assert(s.steps === TASKS * STEPS, `步数应为 ${TASKS * STEPS}，实际 ${s.steps}`)
  assert(Math.abs(s.cost - TASKS * STEPS * 0.001) < 1e-6, `费用累计不对：${s.cost}`)
}

async function single(file: string) {
  const board = await create(file)
  const waiters = new Waiters()
  const active = new Map<number, string[]>()
  const done = new Set<number>()
  const finished: [number, number][] = []
  const from = performance.now()
  await Promise.all(names.map((name) => work(board, name, async () => {
    // 检查和登记之间没有 await，不会丢唤醒；超时说明唤醒逻辑或调度有问题
    const wait = waiters.arm("s", 10_000)
    const at = performance.now()
    await wait.woken
    assert(performance.now() - at < 9_000, `${name} 等到超时也没被唤醒`)
  }, {
    claim: (id) => {
      const t = tasks[id - 1]!
      assert(!active.has(id), `任务 ${id} 重复认领`)
      assert(t.deps!.every((d) => done.has(d)), `任务 ${id} 的依赖没完成`)
      for (const [other, files] of active) assert(!overlaps(files, t.files!), `任务 ${id} 和 ${other} 写入范围重叠`)
      active.set(id, t.files!)
    },
    finish: (id, epoch) => { active.delete(id); done.add(id); finished.push([id, epoch]); waiters.wake("s") },
  })))
  const ms = performance.now() - from
  verify(board, finished)
  time("快照", () => [board.swarm("s"), board.workers("s"), board.tasks("s"), board.posts("s", 100)])
  report(`单进程，${WORKERS} 只工蜂、${TASKS} 个任务、${GROUPS} 组`, ms)
}

async function many(file: string) {
  const board = await create(file)
  const from = performance.now()
  const children = Array.from({ length: PROCESSES }, (_, i) => Bun.spawn([process.execPath, import.meta.path, "child", file, String(i)], { stdout: "pipe", stderr: "inherit" }))
  const outs = await Promise.all(children.map(async (c) => {
    const text = await new Response(c.stdout).text()
    assert((await c.exited) === 0, "子进程出错")
    return JSON.parse(text) as { finished: [number, number][]; times: [string, number[]][] }
  }))
  const ms = performance.now() - from
  verify(board, outs.flatMap((o) => o.finished))
  for (const o of outs) for (const [name, list] of o.times) times.set(name, [...(times.get(name) ?? []), ...list])
  report(`${PROCESSES} 个进程抢同一个库（各进程完成 ${outs.map((o) => o.finished.length).join("、")} 个）`, ms)
}

async function child(file: string, index: number) {
  const board = await Board.open(file)
  const finished: [number, number][] = []
  await Promise.all(names.filter((_, i) => i % PROCESSES === index).map((name) => work(board, name, () => Bun.sleep(20), { finish: (id, epoch) => finished.push([id, epoch]) })))
  console.log(JSON.stringify({ finished, times: [...times] }))
}

if (process.argv[2] === "child") await child(process.argv[3]!, Number(process.argv[4]))
else {
  const dir = mkdtempSync(join(tmpdir(), "swarm-bench-"))
  try {
    await single(join(dir, "single.db"))
    await many(join(dir, "many.db"))
    console.log("\n断言全部通过：没有重复认领，没有丢任务，步数和费用累计正确")
  } finally { rmSync(dir, { recursive: true, force: true }) }
}
