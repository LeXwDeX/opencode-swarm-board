// 公告板：公告、任务、帖子、工蜂都在一个 SQLite 文件里。认领靠事务保证只有一个赢家。
import { mkdirSync } from "node:fs"
import { dirname } from "node:path"

export type Kind = "fact" | "decision" | "request" | "blocker" | "proposal" | "done"
export type TaskState = "open" | "claimed" | "done" | "failed"
export interface TaskInput { title: string; detail: string; deps?: number[]; files?: string[]; group?: string }
export interface Task { id: number; title: string; detail: string; deps: number[]; files: string[]; group: string; state: TaskState; owner: string | null; epoch: number; result: string | null; evidence: string | null; updated: number }
export interface Post { seq: number; author: string; kind: Kind; to: string | null; text: string; created: number }
export interface Worker { session: string; name: string; steps: number; cost: number }
export interface Swarm { id: string; goal: string; state: "running" | "stopped" | "finished"; maxSteps: number; maxCost: number; steps: number; cost: number; notice: string; noticeVersion: number; created: number }
export interface Claim { task?: Task; reason: "ok" | "wait" | "none"; note?: string; deps?: { id: number; title: string; result: string }[]; news?: Post[] }

type Row = Record<string, unknown>
type Slot = Pick<Task, "id" | "state" | "owner" | "updated"> & { deps: string; files: string }
interface Db { exec(sql: string): unknown; prepare(sql: string): { get(...p: unknown[]): unknown; all(...p: unknown[]): unknown[]; run(...p: unknown[]): { changes: number | bigint } } }

const LEASE = 15 * 60_000
const NOTICE_MAX = 4000

const SCHEMA = `
CREATE TABLE IF NOT EXISTS swarm (id TEXT PRIMARY KEY, goal TEXT, state TEXT, max_steps INTEGER, max_cost REAL, created INTEGER);
CREATE TABLE IF NOT EXISTS task (swarm TEXT, id INTEGER, title TEXT, detail TEXT, deps TEXT, files TEXT, state TEXT, owner TEXT, result TEXT, evidence TEXT, updated INTEGER, PRIMARY KEY (swarm, id));
CREATE TABLE IF NOT EXISTS post (seq INTEGER PRIMARY KEY AUTOINCREMENT, swarm TEXT, author TEXT, kind TEXT, target TEXT, text TEXT, created INTEGER);
CREATE INDEX IF NOT EXISTS post_swarm ON post (swarm, seq);
CREATE TABLE IF NOT EXISTS member (session TEXT PRIMARY KEY, swarm TEXT, name TEXT, steps INTEGER, seen INTEGER);
CREATE INDEX IF NOT EXISTS member_swarm ON member (swarm, name);
`

// 建表之后陆续加的列。新库和旧库都从这里补，保证两边结构一致。
// base_cost 已不用；cost_seen 为 NULL 表示还没观察过，第一次只作基线；scope 见 post()；since 是本轮开始前最后一条帖子的编号。
const COLUMNS = {
  swarm: { base_cost: "REAL NOT NULL DEFAULT 0", steps: "INTEGER NOT NULL DEFAULT 0", cost: "REAL NOT NULL DEFAULT 0", notice: "TEXT NOT NULL DEFAULT ''", notice_version: "INTEGER NOT NULL DEFAULT 0", since: "INTEGER NOT NULL DEFAULT 0" },
  task: { epoch: "INTEGER NOT NULL DEFAULT 0", grp: "TEXT NOT NULL DEFAULT ''" },
  post: { scope: "TEXT" },
  member: { cost_seen: "REAL", notice_seen: "INTEGER NOT NULL DEFAULT 0", grp: "TEXT NOT NULL DEFAULT ''" },
}

async function open(file: string): Promise<Db> {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  if ("Bun" in globalThis) {
    const name = "bun:sqlite"
    return new (await import(name)).Database(file) as Db
  }
  const { DatabaseSync } = await import("node:sqlite")
  return new DatabaseSync(file) as unknown as Db
}

const norm = (p: string) => p.replace(/^\.\//, "").replace(/\/?\**$/, "").replace(/\/+$/, "")
const hit = (p: string, q: string) => p === q || p === "" || q === "" || p.startsWith(q + "/") || q.startsWith(p + "/")

// 两个写入范围是否重叠：相同，或一个是另一个的上级目录。空范围表示不写文件。
export function overlaps(a: string[], b: string[]) {
  const right = b.map(norm)
  return a.map(norm).some((p) => right.some((q) => hit(p, q)))
}

export class Board {
  private constructor(private db: Db) {}

  static async open(file: string) {
    const db = await open(file)
    db.exec("PRAGMA busy_timeout = 5000")
    db.exec("PRAGMA journal_mode = WAL")
    db.exec(SCHEMA)
    const board = new Board(db)
    // 事务里再查一次，免得两个进程同时升级时重复加列
    if (board.missing().length) board.tx(() => {
      const list = board.missing()
      for (const [table, name, type] of list) db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`)
      if (list.some(([table, name]) => table === "swarm" && name === "steps"))
        db.exec("UPDATE swarm SET steps = (SELECT COALESCE(SUM(m.steps), 0) FROM member m WHERE m.swarm = swarm.id AND m.session <> swarm.id)")
    })
    return board
  }

  private missing() {
    return Object.entries(COLUMNS).flatMap(([table, columns]) => {
      const have = new Set((this.db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name))
      return Object.entries(columns).filter(([name]) => !have.has(name)).map(([name, type]) => [table, name, type] as const)
    })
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

  // 运行中再调用是追加任务；停止或完成后再调用是新一轮：步数和费用归零，没做完的旧任务清掉。
  // notice 为空串时，追加任务不改公告，新一轮则清空公告。
  start(input: { id: string; goal: string; notice?: string; tasks: TaskInput[]; maxSteps: number; maxCost: number }) {
    return this.tx(() => {
      const now = Date.now()
      const old = this.swarm(input.id)
      const fresh = !!old && old.state !== "running"
      const last = this.db.prepare("SELECT COALESCE(MAX(id), 0) n FROM task WHERE swarm = ?").get(input.id) as { n: number }
      const dropped = new Set(fresh ? this.tasks(input.id).filter((t) => t.state === "open" || t.state === "claimed").map((t) => t.id) : [])
      for (const id of dropped) this.db.prepare("DELETE FROM task WHERE swarm = ? AND id = ?").run(input.id, id)
      if (fresh) {
        const since = this.lastSeq(input.id)
        this.db.prepare("UPDATE swarm SET steps = 0, cost = 0, since = ? WHERE id = ?").run(since, input.id)
        // 工蜂不再补收上一轮的帖子，尤其是“蜂群已停止”，免得它在新一轮里误以为要停；主管照常收
        this.db.prepare("UPDATE member SET steps = 0, seen = CASE WHEN session = swarm THEN seen ELSE ? END WHERE swarm = ?").run(since, input.id)
      }
      const insert = this.db.prepare("INSERT INTO task (swarm, id, title, detail, deps, files, grp, state, updated) VALUES (?,?,?,?,?,?,?,'open',?)")
      input.tasks.forEach((t, i) => {
        const id = last.n + i + 1
        const bad = (t.deps ?? []).filter((d) => !Number.isInteger(d) || d < 1 || d >= id || dropped.has(d))
        if (bad.length) throw new Error(`任务 ${id} 的 deps 只能指向编号更小、没被清掉的任务，不能是 ${bad.join(", ")}`)
        insert.run(input.id, id, t.title, t.detail, JSON.stringify(t.deps ?? []), JSON.stringify(t.files ?? []), t.group?.trim() ?? "", now)
      })
      this.db.prepare(`INSERT INTO swarm (id, goal, state, max_steps, max_cost, created) VALUES (?,?,'running',?,?,?) ON CONFLICT(id) DO UPDATE SET goal = excluded.goal, state = 'running', max_steps = excluded.max_steps, max_cost = excluded.max_cost`)
        .run(input.id, input.goal, input.maxSteps, input.maxCost, now)
      if (input.notice || fresh) this.setNotice(input.id, input.notice ?? "")
    })
  }

  swarm(id: string): Swarm | undefined {
    const r = this.db.prepare("SELECT * FROM swarm WHERE id = ?").get(id) as Row | null | undefined
    return r ? { id, goal: r.goal as string, state: r.state as Swarm["state"], maxSteps: r.max_steps as number, maxCost: r.max_cost as number, steps: r.steps as number, cost: r.cost as number, notice: r.notice as string, noticeVersion: r.notice_version as number, created: r.created as number } : undefined
  }

  setState(id: string, state: Swarm["state"]) { this.db.prepare("UPDATE swarm SET state = ? WHERE id = ?").run(state, id) }

  // 全文替换公告；内容没变就不升版本，免得工蜂重读
  setNotice(id: string, text: string) {
    if (text.length > NOTICE_MAX) throw new Error(`公告有 ${text.length} 字，上限 ${NOTICE_MAX}。长内容写进文件，公告里给路径`)
    this.db.prepare("UPDATE swarm SET notice = ?, notice_version = notice_version + 1 WHERE id = ? AND notice <> ?").run(text, id, text)
  }

  // 在公告末尾加一行，返回新全文。读和写在同一个事务里，不会盖掉别人刚写的内容
  appendNotice(id: string, line: string) {
    return this.tx(() => {
      const old = this.swarm(id)?.notice
      const text = old ? `${old}\n${line}` : line
      this.setNotice(id, text)
      return text
    })
  }

  // 取走这只工蜂还没看过的公告；看过当前版本就没有
  takeNotice(session: string): { version: number; text: string } | undefined {
    const r = this.db.prepare("SELECT s.notice text, s.notice_version version, m.notice_seen seen FROM member m JOIN swarm s ON s.id = m.swarm WHERE m.session = ?").get(session) as { text: string; version: number; seen: number } | null | undefined
    if (!r || r.version <= r.seen) return
    this.db.prepare("UPDATE member SET notice_seen = ? WHERE session = ?").run(r.version, session)
    // 空公告只对看过旧公告的有意义
    return r.text || r.seen ? { version: r.version, text: r.text } : undefined
  }

  // 记成 -1 而不是 0：看过公告的工蜂，压缩后公告又被清空时仍要知道它作废了
  forgetNotice(session: string) { this.db.prepare("UPDATE member SET notice_seen = -1 WHERE session = ? AND notice_seen > 0").run(session) }

  join(swarm: string, session: string, name: string) {
    this.db.prepare("INSERT OR IGNORE INTO member (session, swarm, name, steps, seen, cost_seen) VALUES (?,?,?,0,?,0)").run(session, swarm, name, this.lastSeq(swarm))
  }

  member(session: string) {
    return (this.db.prepare("SELECT session, swarm, name, steps, seen, grp AS \"group\", cost_seen AS cost FROM member WHERE session = ?").get(session) ?? undefined) as { session: string; swarm: string; name: string; steps: number; seen: number; group: string; cost: number | null } | undefined
  }

  workers(swarm: string) {
    return this.db.prepare("SELECT session, name, steps, COALESCE(cost_seen, 0) cost FROM member WHERE swarm = ? AND session <> swarm ORDER BY rowid").all(swarm) as Worker[]
  }

  private toTask(r: Row): Task {
    return {
      id: r.id as number, title: r.title as string, detail: r.detail as string,
      deps: JSON.parse(r.deps as string), files: JSON.parse(r.files as string), group: r.grp as string, state: r.state as TaskState,
      owner: r.owner as string | null, epoch: r.epoch as number, result: r.result as string | null, evidence: r.evidence as string | null, updated: r.updated as number,
    }
  }

  tasks(swarm: string): Task[] {
    return (this.db.prepare("SELECT * FROM task WHERE swarm = ? ORDER BY id").all(swarm) as Row[]).map((r) => this.toTask(r))
  }

  // 还没结束的任务数
  left(swarm: string) { return (this.db.prepare("SELECT COUNT(*) n FROM task WHERE swarm = ? AND state IN ('open', 'claimed')").get(swarm) as { n: number }).n }

  // 某只工蜂手上的任务
  holding(swarm: string, name: string) {
    return (this.db.prepare("SELECT id FROM task WHERE swarm = ? AND state = 'claimed' AND owner = ?").get(swarm, name) as { id: number } | null | undefined)?.id
  }

  // 只读地选一个可做的任务。不读正文，找到第一个就绪的就停，任务多时也够快。
  private choose(swarm: string, name: string, want: number | undefined, now: number): { id?: number; mine?: boolean; stale: boolean; reason: Claim["reason"] } {
    const all = this.db.prepare("SELECT id, state, owner, updated, deps, files FROM task WHERE swarm = ? ORDER BY id").all(swarm) as Slot[]
    const active = all.filter((t) => t.state === "claimed")
    const stale = active.some((t) => t.updated < now - LEASE)
    const mine = active.find((t) => t.owner === name)
    if (mine) return { id: mine.id, mine: true, stale, reason: "ok" }
    const done = new Set(all.filter((t) => t.state === "done").map((t) => t.id))
    const dead = new Set(all.filter((t) => t.state === "failed").map((t) => t.id))
    const open: { id: number; deps: number[]; files: string }[] = []
    for (const t of all) {
      if (t.state !== "open") continue
      const deps = JSON.parse(t.deps) as number[]
      if (deps.some((d) => dead.has(d))) dead.add(t.id) // 依赖失败的任务不会再就绪
      else open.push({ id: t.id, deps, files: t.files })
    }
    if (!open.length) return { stale, reason: "none" }
    const locked = [...new Set(active.flatMap((t) => (JSON.parse(t.files) as string[]).map(norm)))]
    const ready = (t: (typeof open)[number]) => t.deps.every((d) => done.has(d)) && !(JSON.parse(t.files) as string[]).map(norm).some((p) => locked.some((q) => hit(p, q)))
    const first = open.find((t) => t.id === want)
    const pick = first && ready(first) ? first : open.find((t) => t !== first && ready(t))
    return pick ? { id: pick.id, stale, reason: "ok" } : { stale, reason: "wait" }
  }

  // 认领一个可做的任务：依赖已完成、写入范围不与进行中的任务重叠。过期的认领先放回。
  // 每次认领 epoch 加一，交付时凭它确认这次认领还有效。
  claim(swarm: string, name: string, want?: number): Claim {
    // 等任务的工蜂很多时，绝大多数检查都领不到，先只读看一眼，不占写锁
    const look = this.choose(swarm, name, want, Date.now())
    if (!look.stale && look.reason !== "ok") return { reason: look.reason }
    if (!look.stale && look.mine) return this.handed(swarm, look.id!, { note: "你已经认领了这个任务，先完成它" })
    return this.tx(() => {
      const now = Date.now()
      this.db.prepare("UPDATE task SET state = 'open', owner = NULL, updated = ? WHERE swarm = ? AND state = 'claimed' AND updated < ?").run(now, swarm, now - LEASE)
      const got = this.choose(swarm, name, want, now)
      if (!got.id) return { reason: got.reason }
      if (got.mine) return this.handed(swarm, got.id, { note: "你已经认领了这个任务，先完成它" })
      const { group } = this.db.prepare("UPDATE task SET state = 'claimed', owner = ?, epoch = epoch + 1, updated = ? WHERE swarm = ? AND id = ? RETURNING grp AS \"group\"").get(name, now, swarm, got.id) as { group: string }
      return this.handed(swarm, got.id, { note: want && got.id !== want ? `任务 ${want} 现在不能认领，改派这个` : undefined, news: this.regroup(swarm, name, group) })
    })
  }

  private handed(swarm: string, id: number, extra: Pick<Claim, "note" | "news">): Claim {
    const task = this.toTask(this.db.prepare("SELECT * FROM task WHERE swarm = ? AND id = ?").get(swarm, id) as Row)
    const dep = this.db.prepare("SELECT id, title, result FROM task WHERE swarm = ? AND id = ?")
    return { task, reason: "ok", deps: task.deps.map((d) => dep.get(swarm, d)).filter(Boolean) as Claim["deps"], ...extra }
  }

  // 工蜂换到新组时补上该组本轮最近的事实，上一轮的可能已经过时。它还没读到的帖子会在下一步推送，这里只补推送已经略过的。
  private regroup(swarm: string, name: string, group: string): Post[] {
    const m = this.db.prepare("SELECT session, seen, grp FROM member WHERE swarm = ? AND name = ?").get(swarm, name) as { session: string; seen: number; grp: string } | null | undefined
    if (!m || m.grp === group) return []
    this.db.prepare("UPDATE member SET grp = ? WHERE session = ?").run(group, m.session)
    return (this.db.prepare("SELECT seq, author, kind, target AS \"to\", text, created FROM post WHERE swarm = ? AND seq > (SELECT since FROM swarm WHERE id = ?) AND seq <= ? AND kind = 'fact' AND target IS NULL AND scope = ? AND author <> ? ORDER BY seq DESC LIMIT 5").all(swarm, swarm, m.seen, `g:${group}`, name) as Post[]).reverse()
  }

  // epoch 对不上说明这次认领已经过期、放回或被别人接手
  finish(swarm: string, name: string, id: number, epoch: number, state: "done" | "failed", result: string, evidence: string) {
    return Number(this.db.prepare("UPDATE task SET state = ?, result = ?, evidence = ?, updated = ? WHERE swarm = ? AND id = ? AND state = 'claimed' AND owner = ? AND epoch = ?").run(state, result, evidence, Date.now(), swarm, id, name, epoch).changes) > 0
  }

  // 把某只工蜂手上的任务放回公告板
  release(swarm: string, name: string) {
    this.db.prepare("UPDATE task SET state = 'open', owner = NULL, updated = ? WHERE swarm = ? AND state = 'claimed' AND owner = ?").run(Date.now(), swarm, name)
  }

  // 没点名的帖子推给谁：all 全体，group 作者当前的组和主管，lead 只给主管。
  // 存成 scope 列：NULL、'g:组名'、'lead'。
  post(swarm: string, author: string, kind: Kind, text: string, to?: string, audience: "all" | "group" | "lead" = "all") {
    const m = audience === "group" ? this.db.prepare("SELECT grp FROM member WHERE swarm = ? AND name = ?").get(swarm, author) as { grp: string } | null | undefined : undefined
    const scope = audience === "lead" ? "lead" : m ? `g:${m.grp}` : null
    this.db.prepare("INSERT INTO post (swarm, author, kind, target, text, created, scope) VALUES (?,?,?,?,?,?,?)").run(swarm, author, kind, to ?? null, text, Date.now(), scope)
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

  // author 点名给这个会话的“决定”还没读到：用来发现用户刚改过公告
  undecided(session: string, author: string) {
    const m = this.member(session)
    return !!m && !!this.db.prepare("SELECT 1 x FROM post WHERE swarm = ? AND seq > ? AND target = ? AND author = ? AND kind = 'decision' LIMIT 1").get(m.swarm, m.seen, m.name, author)
  }

  // 取走未读帖子：别人发的，且点名给自己或推送范围包含自己（主管收所有没点名的）。最多 max 条，其余只报数量。
  unread(session: string, max: number): { posts: Post[]; skipped: number } {
    const before = this.member(session)
    if (!before || this.lastSeq(before.swarm) <= before.seen) return { posts: [], skipped: 0 }
    return this.tx(() => {
      const m = this.member(session)!
      const all = this.db.prepare("SELECT seq, author, kind, target AS \"to\", text, created FROM post WHERE swarm = ? AND seq > ? AND author <> ? AND (target = ? OR (target IS NULL AND (? OR scope IS NULL OR scope = ?))) ORDER BY seq").all(m.swarm, m.seen, m.name, m.name, m.session === m.swarm ? 1 : 0, `g:${m.group}`) as Post[]
      this.db.prepare("UPDATE member SET seen = ? WHERE session = ?").run(this.lastSeq(m.swarm), session)
      const direct = all.filter((p) => p.to)
      const rest = all.filter((p) => !p.to)
      const room = Math.max(0, max - direct.length)
      const posts = [...direct, ...(room ? rest.slice(-room) : [])].sort((a, b) => a.seq - b.seq)
      return { posts, skipped: all.length - posts.length }
    })
  }

  // 记一步、给手上的任务续租、结算费用，返回本轮累计
  step(session: string, cost?: number) { return this.account(session, cost, 1) }

  // 只结算费用。cost 是该会话自己的累计费用，按与上次的差值计入本轮。
  settle(session: string, cost?: number) { return this.account(session, cost, 0) }

  private account(session: string, cost: number | undefined, steps: 0 | 1) {
    return this.tx(() => {
      const m = this.member(session)
      if (!m) return { steps: 0, cost: 0 }
      const delta = cost === undefined || m.cost === null ? 0 : Math.max(0, cost - m.cost)
      this.db.prepare("UPDATE member SET steps = steps + ?, cost_seen = ? WHERE session = ?").run(steps, cost ?? m.cost, session)
      if (steps) this.db.prepare("UPDATE task SET updated = ? WHERE swarm = ? AND state = 'claimed' AND owner = ?").run(Date.now(), m.swarm, m.name)
      return this.db.prepare("UPDATE swarm SET steps = steps + ?, cost = cost + ? WHERE id = ? RETURNING steps, cost").get(steps, delta, m.swarm) as { steps: number; cost: number }
    })
  }
}
