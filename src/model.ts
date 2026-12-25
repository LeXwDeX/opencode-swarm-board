// 工蜂用哪个模型：没设置就跟随主 agent；设置的模型或思考级别已经不可用时退回，并说明原因。
export interface Ref { providerID: string; id: string; variant?: string }
export interface Model { providerID: string; id: string; variants: readonly { id: string }[] }

const show = (m: Ref) => `${m.providerID}/${m.id}`

// 宿主把没选思考级别的会话记成 "default"，两种写法是一回事
const level = (m: Ref) => m.variant ?? "default"
export const same = (a: Ref, b: Ref) => a.providerID === b.providerID && a.id === b.id && level(a) === level(b)

// 设置里的模型是否存在、思考级别是否属于它；没问题返回 undefined
export function invalid(ref: Ref, models: readonly Model[]) {
  const found = models.find((m) => m.providerID === ref.providerID && m.id === ref.id)
  if (!found) return "model" as const
  if (ref.variant && !found.variants.some((v) => v.id === ref.variant)) return "variant" as const
}

// 会话没选过模型时实际在用的模型：宿主依次用 agent 配置的、上一步跑过的，已经不可用的跳过；都没有才用默认模型
export function current(agent: Ref | undefined, ran: Ref | undefined, models: readonly Model[]) {
  return [agent, ran].find((m) => m && invalid(m, models) !== "model")
}

// 主 agent 的模型交给工蜂时去掉 OpenAI 的 persistent：它不是思考级别，而是给会话加上“结束前再想想还能做什么”的指令，宿主派子 agent 时同样去掉
export const inherit = (m: Ref): Ref => m.providerID === "openai" && m.variant === "persistent" ? { providerID: m.providerID, id: m.id } : m

export function choose(saved: Ref | undefined, models: readonly Model[], lead: Ref | undefined): { model?: Ref; note?: string } {
  if (!saved) return { model: lead }
  const bad = invalid(saved, models)
  if (bad === "model") return { model: lead, note: `设置的工蜂模型 ${show(saved)} 现在不可用，改用主 agent 的模型` }
  if (bad === "variant") return { model: { providerID: saved.providerID, id: saved.id }, note: `${show(saved)} 没有思考级别 ${saved.variant}，改用默认级别` }
  return { model: saved }
}
