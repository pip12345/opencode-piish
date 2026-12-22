/** The context size of a point in the conversation, for the line at the bottom of /tree. */
import type { Context } from "@opencode/plugin/tui/context"
import type { SessionInfo } from "@opencode/client"

function formatTokens(tokens: number): string {
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`
  if (tokens >= 1_000) return `${Math.round(tokens / 1_000)}k`
  return `${tokens}`
}

/** The context window of the model your next message goes to, as in ctx-bar. Undefined when it isn't known. */
export function contextLimit(context: Context, session: SessionInfo | undefined): number | undefined {
  const selected = context.ui.model.current()
  const model = selected ? { providerID: selected.providerID, id: selected.modelID } : session?.model
  const models = context.data.location.model.list(session?.location ?? context.data.location.default())
  return models?.find((m) => m.providerID === model?.providerID && m.id === model?.id)?.limit?.context || undefined
}

/** Such as "ctx 93k (9%)". */
export function contextText(tokens: number, limit: number | undefined): string {
  return `ctx ${formatTokens(tokens)}${limit ? ` (${Math.round((tokens / limit) * 100)}%)` : ""}`
}
