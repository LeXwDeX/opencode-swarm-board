import { expect, test } from "bun:test"
import { choose, current, inherit, invalid, same } from "../src/model.ts"

const models = [
  { providerID: "p", id: "a", variants: [{ id: "low" }, { id: "high" }] },
  { providerID: "p", id: "org/b", variants: [] },
]
const lead = { providerID: "p", id: "a", variant: "low" }

test("没设置时跟随主 agent，包括它的思考级别", () => {
  expect(choose(undefined, models, lead)).toEqual({ model: lead })
  expect(choose(undefined, models, undefined)).toEqual({ model: undefined })
})

test("设置可用时照用", () => {
  const saved = { providerID: "p", id: "org/b" }
  expect(choose(saved, models, lead)).toEqual({ model: saved })
  expect(choose({ ...lead, variant: "high" }, models, lead).model?.variant).toBe("high")
})

test("模型下线退回主 agent，思考级别没了退回默认，都要说明", () => {
  const gone = choose({ providerID: "q", id: "a" }, models, lead)
  expect(gone.model).toEqual(lead)
  expect(gone.note).toContain("q/a")
  const level = choose({ providerID: "p", id: "a", variant: "max" }, models, lead)
  expect(level.model).toEqual({ providerID: "p", id: "a" })
  expect(level.note).toContain("max")
})

test("invalid 区分模型和思考级别", () => {
  expect(invalid({ providerID: "p", id: "x" }, models)).toBe("model")
  expect(invalid({ providerID: "p", id: "org/b", variant: "low" }, models)).toBe("variant")
  expect(invalid(lead, models)).toBeUndefined()
})

test("主 agent 没选过模型时，先用 agent 配置的，再用上一步跑过的，跳过不可用的", () => {
  const agent = { providerID: "p", id: "org/b" }
  const gone = { providerID: "q", id: "x" }
  expect(current(agent, lead, models)).toEqual(agent)
  expect(current(gone, lead, models)).toEqual(lead)
  expect(current(undefined, gone, models)).toBeUndefined()
})

test("没写思考级别和 default 视为相同", () => {
  expect(same({ providerID: "p", id: "a" }, { providerID: "p", id: "a", variant: "default" })).toBe(true)
  expect(same({ providerID: "p", id: "a" }, lead)).toBe(false)
})

test("跟随主 agent 时不带 OpenAI 的 persistent，其他思考级别照带", () => {
  expect(inherit({ providerID: "openai", id: "a", variant: "persistent" })).toEqual({ providerID: "openai", id: "a" })
  expect(inherit({ providerID: "p", id: "a", variant: "persistent" })).toEqual({ providerID: "p", id: "a", variant: "persistent" })
  expect(inherit(lead)).toEqual(lead)
})
