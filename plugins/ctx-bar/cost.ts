/**
 * What a session costs at API prices.
 *
 * OpenCode records a cost of 0 for models used through a subscription. It
 * does record the tokens of every message, so the cost is estimated from
 * those and the public price list of models.dev.
 */
import type { OpenCodeClient } from "@opencode/client"

const PRICES_URL = "https://models.dev/api.json"
const PRICES_TIMEOUT_MS = 30_000
/** Messages per page. The server rejects more than 200. */
const PAGE_SIZE = 100

/** OpenCode provider ID to the models.dev provider that sells the same models by API. */
const PRICE_PROVIDERS: Record<string, string> = {
  "claude-agent": "anthropic",
  anthropic: "anthropic",
  openai: "openai",
}

/** Dollars per million tokens. `over` is the prompt size above which the rate applies. */
type Rate = { over: number; input: number; output: number; cacheRead: number; cacheWrite: number }
/** Rates by models.dev provider, then by model ID. */
export type Prices = Record<string, Record<string, Rate[]>>

type Tokens = {
  input: number
  output: number
  reasoning: number
  cache: { read: number; write: number }
}
/** `model` is OpenCode's model ID in `loadUsage`, and the provider's own ID in `sumCost`. */
export type Usage = { providerID: string; model: string; tokens: Tokens; cost: number }

type ListedRate = { input?: number; output?: number; cache_read?: number; cache_write?: number }
type ListedModel = {
  release_date?: string
  cost?: ListedRate & { tiers?: Array<ListedRate & { tier?: { type?: string; size?: number } }> }
}

function toRate(listed: ListedRate, over: number): Rate {
  const input = listed.input ?? 0
  return {
    over,
    input,
    output: listed.output ?? 0,
    // Without a separate cache price, cached tokens are billed as input.
    cacheRead: listed.cache_read ?? input,
    cacheWrite: listed.cache_write ?? input,
  }
}

/** Downloads the price list. Throws when it can't be reached or has no usable prices. */
export async function fetchPrices(): Promise<Prices> {
  const response = await fetch(PRICES_URL, { signal: AbortSignal.timeout(PRICES_TIMEOUT_MS) })
  if (!response.ok) throw new Error(`models.dev answered ${response.status}`)
  const list = (await response.json()) as Record<string, { models?: Record<string, ListedModel> } | undefined>

  const prices: Prices = {}
  for (const provider of new Set(Object.values(PRICE_PROVIDERS))) {
    const models: Record<string, Rate[]> = {}
    const newest: Record<string, string> = {}
    for (const [id, model] of Object.entries(list[provider]?.models ?? {})) {
      if (!model.cost) continue
      const tiers = (model.cost.tiers ?? []).filter((tier) => tier.tier?.type === "context" && tier.tier.size)
      models[id] = [toRate(model.cost, 0), ...tiers.map((tier) => toRate(tier, tier.tier!.size!))]

      // Claude Code calls models by family ("opus"), which means the newest one.
      const family = /^claude-([a-z]+)-/.exec(id)?.[1]
      const released = model.release_date ?? ""
      if (family && released >= (newest[family] ?? "")) {
        newest[family] = released
        models[family] = models[id]
      }
    }
    if (Object.keys(models).length === 0) throw new Error(`models.dev lists no prices for ${provider}`)
    prices[provider] = models
  }
  return prices
}

/** The same calculation OpenCode does for models it has prices for. */
function estimate(usage: Usage, prices: Prices): number | undefined {
  const rates = prices[PRICE_PROVIDERS[usage.providerID] ?? ""]?.[usage.model]
  if (!rates) return undefined
  const { input, output, reasoning, cache } = usage.tokens
  const prompt = input + cache.read + cache.write
  const rate = rates.filter((r) => r.over === 0 || prompt > r.over).reduce((a, b) => (b.over > a.over ? b : a))
  return (
    (input * rate.input +
      (output + reasoning) * rate.output +
      cache.read * rate.cacheRead +
      cache.write * rate.cacheWrite) /
    1_000_000
  )
}

/** `incomplete` means some messages have no known price and are missing from the total. */
export type Cost = { total: number; estimated: boolean; incomplete: boolean }

/** The cost of all the usage together, or undefined when there is nothing to show. */
export function sumCost(usages: Iterable<Usage>, prices: Prices): Cost | undefined {
  let total = 0
  let estimated = false
  let incomplete = false
  for (const usage of usages) {
    if (usage.cost > 0) {
      total += usage.cost
      continue
    }
    const cost = estimate(usage, prices)
    if (cost === undefined) incomplete = true
    else {
      total += cost
      estimated = true
    }
  }
  if (total === 0) return undefined
  return { total, estimated, incomplete }
}

/**
 * Adds the usage of a session's messages to `known`, by message ID. Reads
 * from the newest message back to one that is already known, so only the
 * first call goes through the whole history. The TUI's own message cache is
 * no substitute, because it holds only recent messages.
 */
export async function loadUsage(
  client: OpenCodeClient,
  session: { id: string; created: number },
  known: Map<string, Usage>,
): Promise<void> {
  const found = new Map<string, Usage>()
  let cursor: string | undefined
  let reachedKnown = false
  do {
    // A cursor carries the first page's order and can't be combined with one.
    const page = await client.message.list({
      sessionID: session.id,
      limit: PAGE_SIZE,
      ...(cursor ? { cursor } : { order: "desc" }),
    })
    for (const message of page.data) {
      if (known.has(message.id)) reachedKnown = true
      if (message.type !== "assistant" && message.type !== "compaction") continue
      // A fork starts with copies of messages that were paid for in its source.
      if (message.time.created < session.created) continue
      const { tokens, model, cost } = message as { tokens?: Tokens; model?: { providerID: string; id: string }; cost?: number }
      if (!tokens || !model) continue
      found.set(message.id, {
        providerID: model.providerID,
        model: model.id,
        tokens,
        cost: cost ?? 0,
      })
    }
    cursor = page.data.length > 0 ? (page.cursor.next ?? undefined) : undefined
  } while (cursor && !reachedKnown)
  // Added only once complete: after a failure halfway, the next call would
  // otherwise stop at the newest messages and never read the older ones.
  for (const [id, usage] of found) known.set(id, usage)
}
