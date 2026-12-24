// 公告板：任务、帖子、工蜂都在一个 SQLite 文件里。认领靠事务保证只有一个赢家。
import { mkdirSync } from "node:fs"
import { dirname } from "node:path"

export type Kind = "fact" | "decision" | "request" | "blocker" | "done"
export type TaskState = "open" | "claimed" | "done" | "failed"
export interface TaskInput { title: string; detail: string; deps?: number[]; files?: string[] }
export interface Task { id: number; title: string; detail: string; deps: number[]; files: string[]; state: TaskState; owner: string | null; result: string | null; evidence: string | null; updated: number }
export interface Post { seq: number; author: string; kind: Kind; to: string | null; text: string; created: number }
export interface Worker { session: string; name: string; steps: number }
export interface Swarm { id: string; goal: string; state: "running" | "stopped" | "finished"; maxSteps: number; maxCost: number; baseCost: number; created: number }

type Row = Record<string, unknown>
interface Db { exec(sql: string): unknown; prepare(sql: string): { get(...p: unknown[]): unknown; all(...p: unknown[]): unknown[]; run(...p: unknown[]): unknown } }

const LEASE = 15 * 60_000

const SCHEMA = `
CREATE TABLE IF NOT EXISTS swarm (id TEXT PRIMARY KEY, goal TEXT, state TEXT, max_steps INTEGER, max_cost REAL, created INTEGER);
CREATE TABLE IF NOT EXISTS task (swarm TEXT, id INTEGER, title TEXT, detail TEXT, deps TEXT, files TEXT, state TEXT, owner TEXT, result TEXT, evidence TEXT, updated INTEGER, PRIMARY KEY (swarm, id));
CREATE TABLE IF NOT EXISTS post (seq INTEGER PRIMARY KEY AUTOINCREMENT, swarm TEXT, author TEXT, kind TEXT, target TEXT, text TEXT, created INTEGER);
CREATE INDEX IF NOT EXISTS post_swarm ON post (swarm, seq);
CREATE TABLE IF NOT EXISTS member (session TEXT PRIMARY KEY, swarm TEXT, name TEXT, steps INTEGER, seen INTEGER);
`

async function open(file: string): Promise<Db> {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  if ("Bun" in globalThis) {
    const name = "bun:sqlite"
    return new (await import(name)).Database(file) as Db
  }
  const { DatabaseSync } = await import("node:sqlite")
  return new DatabaseSync(file) as unknown as Db
}

// 两个写入范围是否重叠：相同，或一个是另一个的上级目录。空范围表示不写文件。
export function overlaps(a: string[], b: string[]) {
  const norm = (p: string) => p.replace(/^\.\//, "").replace(/\/?\**$/, "").replace(/\/+$/, "")
  return a.some((x) => b.some((y) => { const p = norm(x), q = norm(y); return p === q || p === "" || q === "" || p.startsWith(q + "/") || q.startsWith(p + "/") }))
}

export class Board {
  private constructor(private db: Db) {}

  static async open(file: string) {
    const db = await open(file)
    db.exec("PRAGMA busy_timeout = 5000")
    db.exec("PRAGMA journal_mode = WAL")
    db.exec(SCHEMA)
    // 旧版本建的库没有这一列
    const columns = db.prepare("PRAGMA table_info(swarm)").all() as { name: string }[]
    if (!columns.some((c) => c.name === "base_cost")) db.exec("ALTER TABLE swarm ADD COLUMN base_cost REAL NOT NULL DEFAULT 0")
    return new Board(db)
  }

  private tx<T>(run: () => T): T {
    this.db.exec("BEGIN IMMEDIATE")
    try {
      const out = run()
      this.db.exec("COMMIT")
      return out
    } catch (error) {
      this.db.exec("ROLLBACK")
      throw error
    }
  }

  // 运行中再调用是追加任务；停止或完成后再调用是新一轮：上限重新计算，没做完的旧任务清掉。
  // spent 是工蜂到目前为止的累计费用，作为新一轮的起点。
  start(input: { id: string; goal: string; tasks: TaskInput[]; maxSteps: number; maxCost: number; spent?: number }) {
    return this.tx(() => {
      const now = Date.now()
      const old = this.swarm(input.id)
      const fresh = !!old && old.state !== "running"
      const last = this.db.prepare("SELECT COALESCE(MAX(id), 0) n FROM task WHERE swarm = ?").get(input.id) as { n: number }
      const dropped = new Set(fresh ? this.tasks(input.id).filter((t) => t.state === "open" || t.state === "claimed").map((t) => t.id) : [])
      for (const id of dropped) this.db.prepare("DELETE FROM task WHERE swarm = ? AND id = ?").run(input.id, id)
      if (fresh) this.db.prepare("UPDATE member SET steps = 0 WHERE swarm = ?").run(input.id)
      input.tasks.forEach((t, i) => {
        const id = last.n + i + 1
        const bad = (t.deps ?? []).filter((d) => !Number.isInteger(d) || d < 1 || d >= id || dropped.has(d))
        if (bad.length) throw new Error(`任务 ${id} 的 deps 只能指向编号更小、没被清掉的任务，不能是 ${bad.join(", ")}`)
        this.db.prepare("INSERT INTO task VALUES (?,?,?,?,?,?,'open',NULL,NULL,NULL,?)")
          .run(input.id, id, t.title, t.detail, JSON.stringify(t.deps ?? []), JSON.stringify(t.files ?? []), now)
      })
      this.db.prepare(`INSERT INTO swarm (id, goal, state, max_steps, max_cost, created, base_cost) VALUES (?,?,'running',?,?,?,?) ON CONFLICT(id) DO UPDATE SET goal = excluded.goal, state = 'running', max_steps = excluded.max_steps, max_cost = excluded.max_cost, base_cost = excluded.base_cost`)
        .run(input.id, input.goal, input.maxSteps, input.maxCost, now, fresh ? input.spent ?? 0 : old?.baseCost ?? 0)
    })
  }

  swarm(id: string): Swarm | undefined {
    const r = this.db.prepare("SELECT * FROM swarm WHERE id = ?").get(id) as Row | null | undefined
    return r ? { id, goal: r.goal as string, state: r.state as Swarm["state"], maxSteps: r.max_steps as number, maxCost: r.max_cost as number, baseCost: r.base_cost as number, created: r.created as number } : undefined
  }

  setState(id: string, state: Swarm["state"]) { this.db.prepare("UPDATE swarm SET state = ? WHERE id = ?").run(state, id) }

  join(swarm: string, session: string, name: string) {
    this.db.prepare("INSERT OR IGNORE INTO member VALUES (?,?,?,0,?)").run(session, swarm, name, this.lastSeq(swarm))
  }

  member(session: string) {
    return (this.db.prepare("SELECT session, swarm, name, steps, seen FROM member WHERE session = ?").get(session) ?? undefined) as { session: string; swarm: string; name: string; steps: number; seen: number } | undefined
  }

  workers(swarm: string) {
    return this.db.prepare("SELECT session, name, steps FROM member WHERE swarm = ? AND session <> swarm ORDER BY rowid").all(swarm) as Worker[]
  }

  tasks(swarm: string): Task[] {
    return (this.db.prepare("SELECT * FROM task WHERE swarm = ? ORDER BY id").all(swarm) as Row[]).map((r) => ({
      id: r.id as number, title: r.title as string, detail: r.detail as string,
      deps: JSON.parse(r.deps as string), files: JSON.parse(r.files as string), state: r.state as TaskState,
      owner: r.owner as string | null, result: r.result as string | null, evidence: r.evidence as string | null, updated: r.updated as number,
    }))
  }

  // 认领一个可做的任务：依赖已完成、写入范围不与进行中的任务重叠。过期的认领先放回。
  claim(swarm: string, name: string, want?: number): { task?: Task; reason: "ok" | "wait" | "none"; note?: string } {
    return this.tx(() => {
      const now = Date.now()
      this.db.prepare("UPDATE task SET state = 'open', owner = NULL, updated = ? WHERE swarm = ? AND state = 'claimed' AND updated < ?").run(now, swarm, now - LEASE)
      const all = this.tasks(swarm)
      const mine = all.find((t) => t.state === "claimed" && t.owner === name)
      if (mine) return { task: mine, reason: "ok", note: "你已经认领了这个任务，先完成它" }
      const done = new Set(all.filter((t) => t.state === "done").map((t) => t.id))
      const failed = new Set(all.filter((t) => t.state === "failed").map((t) => t.id))
      for (const t of all) if (t.deps.some((d) => failed.has(d))) failed.add(t.id) // 依赖失败的任务不会再就绪
      const active = all.filter((t) => t.state === "claimed")
      const open = all.filter((t) => t.state === "open" && !failed.has(t.id))
      if (!open.length) return { reason: "none" }
      const ready = open.filter((t) => t.deps.every((d) => done.has(d)) && !active.some((a) => overlaps(a.files, t.files)))
      const pick = ready.find((t) => t.id === want) ?? ready[0]
      if (!pick) return { reason: "wait" }
      this.db.prepare("UPDATE task SET state = 'claimed', owner = ?, updated = ? WHERE swarm = ? AND id = ?").run(name, now, swarm, pick.id)
      return { task: { ...pick, state: "claimed", owner: name }, reason: "ok", note: want && pick.id !== want ? `任务 ${want} 现在不能认领，改派这个` : undefined }
    })
  }

  finish(swarm: string, name: string, id: number, state: "done" | "failed", result: string, evidence: string) {
    return this.tx(() => {
      const t = this.tasks(swarm).find((x) => x.id === id)
      if (!t || t.state !== "claimed" || t.owner !== name) return false
      this.db.prepare("UPDATE task SET state = ?, result = ?, evidence = ?, updated = ? WHERE swarm = ? AND id = ?").run(state, result, evidence, Date.now(), swarm, id)
      return true
    })
  }

  // 把某只工蜂手上的任务放回公告板
  release(swarm: string, name: string) {
    this.db.prepare("UPDATE task SET state = 'open', owner = NULL, updated = ? WHERE swarm = ? AND state = 'claimed' AND owner = ?").run(Date.now(), swarm, name)
  }

  post(swarm: string, author: string, kind: Kind, text: string, to?: string) {
    this.db.prepare("INSERT INTO post (swarm, author, kind, target, text, created) VALUES (?,?,?,?,?,?)").run(swarm, author, kind, to ?? null, text, Date.now())
  }

  posts(swarm: string, limit: number): Post[] {
    return (this.db.prepare("SELECT seq, author, kind, target AS \"to\", text, created FROM post WHERE swarm = ? ORDER BY seq DESC LIMIT ?").all(swarm, limit) as Post[]).reverse()
  }

  private lastSeq(swarm: string) { return (this.db.prepare("SELECT COALESCE(MAX(seq), 0) n FROM post WHERE swarm = ?").get(swarm) as { n: number }).n }

  // 是否有点名给这只工蜂的未读消息
  called(session: string) {
    const m = this.member(session)
    return !!m && !!this.db.prepare("SELECT 1 x FROM post WHERE swarm = ? AND seq > ? AND target = ? LIMIT 1").get(m.swarm, m.seen, m.name)
  }

  // 取走未读帖子：别人发的，且是广播或点名给自己的。最多 max 条，其余只报数量。
  unread(session: string, max: number): { posts: Post[]; skipped: number } {
    return this.tx(() => {
      const m = this.member(session)
      if (!m) return { posts: [], skipped: 0 }
      const all = this.db.prepare("SELECT seq, author, kind, target AS \"to\", text, created FROM post WHERE swarm = ? AND seq > ? AND author <> ? AND (target IS NULL OR target = ?) ORDER BY seq").all(m.swarm, m.seen, m.name, m.name) as Post[]
      this.db.prepare("UPDATE member SET seen = ? WHERE session = ?").run(this.lastSeq(m.swarm), session)
      const direct = all.filter((p) => p.to)
      const rest = all.filter((p) => !p.to)
      const room = Math.max(0, max - direct.length)
      const posts = [...direct, ...(room ? rest.slice(-room) : [])].sort((a, b) => a.seq - b.seq)
      return { posts, skipped: all.length - posts.length }
    })
  }

  // 记一步并给手上的任务续租，返回整个蜂群的总步数
  step(session: string) {
    const m = this.member(session)
    if (!m) return 0
    this.db.prepare("UPDATE member SET steps = steps + 1 WHERE session = ?").run(session)
    this.db.prepare("UPDATE task SET updated = ? WHERE swarm = ? AND state = 'claimed' AND owner = ?").run(Date.now(), m.swarm, m.name)
    return this.workers(m.swarm).reduce((n, w) => n + w.steps, 0)
  }
}
