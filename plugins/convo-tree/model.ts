/**
 * The small model /resume uses, for sorting conversations into groups
 * (groups.ts) and for finding one by a question (ask.ts).
 */
import type { Context } from "@opencode/plugin/tui/context"
import type { ModelInfo } from "@opencode/client"

export type SmallModel = {
  readonly providerID: string
  readonly id: string
  readonly variant?: string
  readonly name: string
}

/**
 * Picks the model. The work is only reading titles and snippets and writing a
 * few words, so a small, fast model is used when one is set up: Claude Haiku
 * 5.5 first, then the newest GPT Luna (not its "Fast" kind, which is the same
 * model at a pricier tier). Without either, the model selected in the prompt
 * is used. Models are found by name, so this works whichever provider offers
 * them.
 */
export async function smallModel(context: Context): Promise<SmallModel | undefined> {
  let models = context.data.location.model.list()
  if (!models) {
    await context.data.location.model.sync().catch(() => undefined)
    models = context.data.location.model.list() ?? []
  }
  const usable = models.filter((m) => m.enabled && m.status !== "deprecated")
  const pick = (m: ModelInfo): SmallModel => ({ providerID: m.providerID, id: m.id, name: m.name })

  const haiku = usable.find((m) => m.name === "Claude Haiku 5.5")
  if (haiku) return pick(haiku)

  const lunaVersion = (m: ModelInfo) => Number(/^GPT-(\d+(?:\.\d+)?) Luna$/.exec(m.name)?.[1] ?? NaN)
  const luna = usable
    .filter((m) => !Number.isNaN(lunaVersion(m)))
    .sort((a, b) => lunaVersion(b) - lunaVersion(a))[0]
  if (luna) return pick(luna)

  const current = context.ui.model.current()
  if (!current) return undefined
  const info = models.find((m) => m.providerID === current.providerID && m.id === current.modelID)
  return { providerID: current.providerID, id: current.modelID, variant: current.variant, name: info?.name ?? current.modelID }
}

/** How long to keep retrying a model the server doesn't know yet, and how often. */
const LOADING_MS = 15_000
const RETRY_MS = 1_000

const isModelNotFound = (error: unknown) =>
  typeof error === "object" && error !== null && "_tag" in error && error._tag === "ModelNotFoundError"

/**
 * Asks the model for JSON and returns it parsed.
 *
 * A server that just started answers "model not found" for a few seconds,
 * until the plugin that provides the model has loaded. That error is retried
 * quietly for a while. Every other error is passed on right away.
 */
export async function askJSON(context: Context, model: SmallModel, prompt: string): Promise<unknown> {
  const giveUp = Date.now() + LOADING_MS
  for (;;) {
    try {
      const { text } = await context.client.experimental.generate.text({
        prompt,
        model: { id: model.id, providerID: model.providerID, variant: model.variant },
      })
      // Models sometimes wrap the JSON in a sentence or a code block.
      const json = /[[{][\s\S]*[\]}]/.exec(text)?.[0]
      if (!json) throw new Error(`${model.name} gave an answer that couldn't be read.`)
      return JSON.parse(json)
    } catch (error) {
      if (!isModelNotFound(error) || Date.now() >= giveUp) throw error
      await new Promise((resolve) => setTimeout(resolve, RETRY_MS))
    }
  }
}
