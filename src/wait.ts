// 进程内的等待与唤醒，以及限制并发的小工具。不碰数据库和宿主接口，方便单独测试。

export class Waiters {
  private sets = new Map<string, Set<() => void>>()

  // 先 arm 再检查条件，条件不满足才 await woken：检查期间发生的唤醒就不会丢。用完必须 cancel。
  // 被唤醒、超时、中止都会让 woken 完成，由调用方重新检查是哪一种。
  arm(key: string, ms: number, signal?: AbortSignal) {
    const set = this.sets.get(key) ?? new Set()
    this.sets.set(key, set)
    let done = () => {}
    const woken = new Promise<void>((resolve) => { done = resolve })
    const cancel = () => {
      clearTimeout(timer)
      signal?.removeEventListener("abort", cancel)
      set.delete(cancel)
      if (!set.size && this.sets.get(key) === set) this.sets.delete(key)
      done()
    }
    const timer = setTimeout(cancel, ms)
    set.add(cancel)
    signal?.addEventListener("abort", cancel)
    if (signal?.aborted) cancel()
    return { woken, cancel }
  }

  wake(key: string) { for (const cancel of [...(this.sets.get(key) ?? [])]) cancel() }

  count(key: string) { return this.sets.get(key)?.size ?? 0 }
}

// 最多同时跑 limit 个，结果按输入顺序返回；单个失败不影响其余
export async function pool<T, R>(limit: number, items: T[], run: (item: T) => Promise<R>): Promise<PromiseSettledResult<R>[]> {
  const out: PromiseSettledResult<R>[] = []
  let next = 0
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++
      out[i] = (await Promise.allSettled([run(items[i]!)]))[0]!
    }
  }))
  return out
}
