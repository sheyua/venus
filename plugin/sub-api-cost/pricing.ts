// Pure pricing logic: no UI and no network, so it can be tested on its own.

export type Rate = {
  tier?: { type: "context"; size: number }
  input: number
  output: number
  cache: { read: number; write: number }
}

export type Tokens = {
  input: number
  output: number
  reasoning: number
  cache: { read: number; write: number }
}

export type Step = {
  id: string
  sessionID: string
  providerID: string
  modelID: string
  recorded: number
  tokens: Tokens
}

export type ModelLike = { id: string; modelID: string; providerID: string; name: string; cost: readonly Rate[] }

/** "<vendor>/<model id or lower-case name>" -> rates in USD per million tokens. */
export type Catalog = Record<string, Rate[]>

export type Row = { name: string; cost: number; state: "priced" | "free" | "unknown" }
/** `billed` is true when OpenCode recorded a real cost for at least one step. */
export type Summary = { total: number; subagents: number; billed: boolean; rows: Row[] }

// Plan-based providers list no prices, so use the vendor's public API prices.
const VENDOR: Record<string, string> = { "claude-agent": "anthropic" }
const VENDORS = ["anthropic", "openai", "google"]

const key = (vendor: string, model: string) => `${vendor}/${model.replace(/\s*\(latest\)$/i, "").toLowerCase()}`

function toRate(raw: any): Rate {
  return {
    ...(raw.tier?.type === "context" ? { tier: { type: "context" as const, size: raw.tier.size } } : {}),
    input: raw.input,
    output: raw.output,
    cache: { read: raw.cache_read ?? raw.input, write: raw.cache_write ?? raw.input },
  }
}

/** Reduces the models.dev catalog to the prices this plugin needs. */
export function buildCatalog(api: any): Catalog {
  const result: Catalog = {}
  for (const vendor of VENDORS) {
    for (const [id, model] of Object.entries<any>(api?.[vendor]?.models ?? {})) {
      if (typeof model.cost?.input !== "number" || typeof model.cost?.output !== "number") continue
      const tiers = (model.cost.tiers ?? []).filter((tier: any) => tier.tier?.type === "context")
      const rates = [toRate(model.cost), ...tiers.map(toRate)]
      result[key(vendor, id)] = rates
      if (model.name) result[key(vendor, model.name)] ??= rates
    }
  }
  return result
}

export function findRates(
  step: Pick<Step, "providerID" | "modelID">,
  model: ModelLike | undefined,
  catalog: Catalog,
): Rate[] | undefined {
  // Claude Agent's listed prices depend on the current login, so earlier plan
  // usage would change price after switching. Always use Anthropic's rates.
  const listed = model && model.cost.length > 0 ? [...model.cost] : undefined
  if (listed && step.providerID !== "claude-agent") return listed
  const vendor = VENDOR[step.providerID] ?? step.providerID
  const names = [model?.name, model?.modelID, step.modelID].filter((name): name is string => !!name)
  const rates = names.map((name) => catalog[key(vendor, name)]).find((found) => found !== undefined)
  // Claude Code writes to the one-hour cache, which costs 2x the input price.
  // models.dev lists the five-minute rate (1.25x).
  if (rates && step.providerID === "claude-agent")
    return rates.map((rate) => ({ ...rate, cache: { read: rate.cache.read, write: rate.input * 2 } }))
  return rates ?? listed
}

/** Same formula as OpenCode, including the higher price tiers for large contexts. */
export function stepCost(tokens: Tokens, rates: readonly Rate[]): number {
  const context = tokens.input + tokens.cache.read + tokens.cache.write
  const rate =
    rates
      .filter((item) => item.tier !== undefined && context > item.tier.size)
      .sort((a, b) => b.tier!.size - a.tier!.size)[0] ?? rates.find((item) => item.tier === undefined)
  if (!rate) return 0
  return (
    (tokens.input * rate.input +
      (tokens.output + tokens.reasoning) * rate.output +
      tokens.cache.read * rate.cache.read +
      tokens.cache.write * rate.cache.write) /
    1_000_000
  )
}

/** Estimates only the usage OpenCode recorded no cost for; it already shows the rest as "spent". */
export function summarize(
  steps: Iterable<Step>,
  rootID: string,
  models: readonly ModelLike[],
  catalog: Catalog,
): Summary {
  const rows = new Map<string, Row>()
  let total = 0
  let subagents = 0
  let billed = false
  for (const step of steps) {
    if (step.recorded > 0) {
      billed = true
      continue
    }
    const { input, output, reasoning, cache } = step.tokens
    if (input + output + reasoning + cache.read + cache.write === 0) continue
    const model = models.find((item) => item.providerID === step.providerID && item.id === step.modelID)
    const rates = findRates(step, model, catalog)
    const cost = rates ? stepCost(step.tokens, rates) : 0
    const free = rates?.every((rate) => !rate.input && !rate.output && !rate.cache.read && !rate.cache.write)
    const state = !rates ? "unknown" : free ? "free" : "priced"
    const id = `${step.providerID}/${step.modelID}`
    const row = rows.get(id) ?? { name: model?.name ?? step.modelID, cost: 0, state }
    row.cost += cost
    if (state === "priced") row.state = "priced"
    rows.set(id, row)
    total += cost
    if (step.sessionID !== rootID) subagents += cost
  }
  return { total, subagents, billed, rows: [...rows.values()].sort((a, b) => b.cost - a.cost) }
}

/** Hidden when there is nothing to add to OpenCode's own cost display. */
export function isVisible(summary: Summary): boolean {
  return summary.rows.some((row) => !summary.billed || row.state !== "free")
}

export function formatUSD(value: number): string {
  return value > 0 && value < 0.01 ? "<$0.01" : `$${value.toFixed(2)}`
}
