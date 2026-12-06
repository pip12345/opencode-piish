/**
 * Context bar for the prompt footer, styled after the Pi footer's ctx line:
 *
 *   ctx ━━━━━━━─── 184k/272k
 *
 * It is appended to `prompt.footer.status`, so OpenCode's own footer text
 * stays in place next to it.
 */
import { Plugin } from "@opencode/plugin/tui"
import { createMemo, Show } from "solid-js"

const BAR_WIDTH = 10
const BAR_FILLED = "━"
const BAR_EMPTY = "─"

type Tokens = {
  input?: number
  output?: number
  reasoning?: number
  cache?: { read?: number; write?: number }
}
type ModelRef = { providerID?: string; id?: string }
type Message = { id?: string; type?: string; status?: string; tokens?: Tokens; model?: ModelRef }

function formatTokens(tokens: number): string {
  if (tokens >= 1_000_000) {
    const m = tokens / 1_000_000
    return m % 1 === 0 ? `${m}M` : `${m.toFixed(1).replace(/\.0$/, "")}M`
  }
  if (tokens >= 1_000) return `${Math.round(tokens / 1_000)}k`
  return `${Math.round(tokens)}`
}

function contextTokens(tokens: Tokens): number {
  return (
    (tokens.input ?? 0) +
    (tokens.output ?? 0) +
    (tokens.reasoning ?? 0) +
    (tokens.cache?.read ?? 0) +
    (tokens.cache?.write ?? 0)
  )
}

/**
 * The assistant step whose usage describes what is in the window now. This
 * follows the same rule as OpenCode's built-in footer, so both show the same
 * number: the newest assistant message with token usage that comes after the
 * last completed compaction and before the revert point. Steps before a
 * compaction describe a window that no longer exists.
 */
function latestStep(messages: Message[], revertID: string | undefined): Message | undefined {
  const revertIndex = revertID ? messages.findIndex((m) => m.id === revertID) : -1
  if (revertID && revertIndex === -1) return undefined
  const end = revertIndex === -1 ? messages.length : revertIndex
  const compaction = messages.findLastIndex(
    (m, i) => m.type === "compaction" && m.status === "completed" && i < end,
  )
  return messages.findLast(
    (m, i) => m.type === "assistant" && m.tokens !== undefined && i > compaction && i < end,
  )
}

export default Plugin.define({
  id: "pip.ctx-bar",
  setup(context) {
    const theme = context.theme

    const currentSession = (input: { sessionID?: string }) => {
      if (input.sessionID) return input.sessionID
      const route = context.ui.router.current()
      return route.type === "session" ? route.sessionID : undefined
    }

    return context.ui.slot({
      append: "prompt.footer.status",
      render: (input) => {
        const info = createMemo(() => {
          const sessionID = currentSession(input)
          const session = sessionID ? (context.data.session.get(sessionID) as any) : undefined
          const messages = sessionID ? ((context.data.session.message.list(sessionID) ?? []) as Message[]) : []
          const step = latestStep(messages, session?.revert?.messageID)

          // The window that matters is the one the next request goes to, so
          // the selected model wins over the model of the last step.
          const selected = context.ui.model.current()
          const model: ModelRef | undefined = selected
            ? { providerID: selected.providerID, id: selected.modelID }
            : step?.model
          const location = session?.location ?? context.location ?? context.data.location.default()
          const entry = (context.data.location.model.list(location) ?? []).find(
            (m: any) => m.providerID === model?.providerID && m.id === model?.id,
          ) as { limit?: { context?: number } } | undefined
          const limit = entry?.limit?.context ?? 0
          if (!limit) return undefined

          const used = step?.tokens ? contextTokens(step.tokens) : 0
          return { used, limit, percent: Math.min(100, Math.max(0, (used / limit) * 100)) }
        })

        const barColor = () => {
          const percent = info()?.percent ?? 0
          if (percent >= 90) return theme.text.feedback.error.base
          if (percent >= 70) return theme.text.feedback.warning.base
          return theme.text.action.primary.base
        }
        const filled = () => Math.round(((info()?.percent ?? 0) / 100) * BAR_WIDTH)

        return (
          <Show when={info()}>
            {(value) => (
              <text wrapMode="none" flexShrink={0}>
                <span style={{ fg: theme.text.muted }}>ctx </span>
                <span style={{ fg: barColor() }}>{BAR_FILLED.repeat(filled())}</span>
                <span style={{ fg: theme.text.muted }}>{BAR_EMPTY.repeat(BAR_WIDTH - filled())}</span>
                <span style={{ fg: theme.text.action.primary.base }}>
                  {` ${formatTokens(value().used)}/${formatTokens(value().limit)}`}
                </span>
              </text>
            )}
          </Show>
        )
      },
    })
  },
})
