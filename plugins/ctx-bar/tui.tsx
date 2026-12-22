/**
 * Context and quota bars for the prompt footer, styled after the Pi footer:
 *
 *   ctx ━━━━━━━─── 184k/272k  ~$1.04   anthropic 5h  ━━━━────── 42% ↻ 2h10m   7d ━─────── 7% ↻ 5d
 *
 * Both are appended to `prompt.footer.status`, so OpenCode's own footer text
 * stays in place next to them. The quota comes from quota.tsx, and the cost of
 * the session from session-cost.tsx.
 */
import { Plugin } from "@opencode/plugin/tui"
import type { Context } from "@opencode/plugin/tui/context"
import type { SessionMessageAssistant, SessionMessageInfo } from "@opencode/client"
import { createEffect, createMemo, createSignal, For, Show } from "solid-js"
import { createQuota, formatReset, type Quota } from "./quota"
import { createCostDisplay, createUsage } from "./session-cost"

const BAR_WIDTH = 10
const BAR_FILLED = "━"
const BAR_EMPTY = "─"
const SEPARATOR = "   "
/** How often reset countdowns repaint and the quota snapshot is re-read. */
const TICK_MS = 30_000

function formatTokens(tokens: number): string {
  if (tokens >= 1_000_000) {
    const m = tokens / 1_000_000
    return m % 1 === 0 ? `${m}M` : `${m.toFixed(1).replace(/\.0$/, "")}M`
  }
  if (tokens >= 1_000) return `${Math.round(tokens / 1_000)}k`
  return `${Math.round(tokens)}`
}

function contextTokens({ input, output, reasoning, cache }: NonNullable<SessionMessageAssistant["tokens"]>): number {
  return input + output + reasoning + cache.read + cache.write
}

/**
 * The assistant step whose usage describes what is in the window now. This
 * follows the same rule as OpenCode's built-in footer, so both show the same
 * number: the newest assistant message with token usage that comes after the
 * last completed compaction and before the revert point. Steps before a
 * compaction describe a window that no longer exists.
 */
function latestStep(
  messages: readonly SessionMessageInfo[],
  revertID: string | undefined,
): SessionMessageAssistant | undefined {
  const revertIndex = revertID ? messages.findIndex((m) => m.id === revertID) : messages.length
  if (revertIndex === -1) return undefined
  const kept = messages.slice(0, revertIndex)
  const compaction = kept.findLastIndex((m) => m.type === "compaction" && m.status === "completed")
  return kept
    .slice(compaction + 1)
    .findLast((m): m is SessionMessageAssistant => m.type === "assistant" && m.tokens !== undefined)
}

/** How full the context window is that the next request goes to. */
function contextWindow(context: Context, sessionID: string | undefined) {
  const session = sessionID ? context.data.session.get(sessionID) : undefined
  const messages = sessionID ? (context.data.session.message.list(sessionID) ?? []) : []
  const step = latestStep(messages, session?.revert?.messageID)

  // The selected model wins over the model of the last step, because the next
  // request goes to that one.
  const selected = context.ui.model.current()
  const model = selected ? { providerID: selected.providerID, id: selected.modelID } : step?.model
  const location = session?.location ?? context.location ?? context.data.location.default()
  const info = context.data.location.model
    .list(location)
    ?.find((m) => m.providerID === model?.providerID && m.id === model?.id)
  const limit = info?.limit?.context ?? 0
  if (!limit) return undefined

  const used = step?.tokens ? contextTokens(step.tokens) : 0
  return { used, limit, percent: Math.min(100, (used / limit) * 100) }
}

export default Plugin.define({
  id: "piish.ctx-bar",
  setup(context) {
    const theme = context.theme
    const accent = () => theme.text.action.primary.base
    const muted = () => theme.text.muted

    const [now, setNow] = createSignal(Date.now())
    const quotas = createQuota(context)
    const usage = createUsage(context)
    const timer = setInterval(() => {
      setNow(Date.now())
      void quotas.reload()
      usage.tick()
    }, TICK_MS)

    const Bar = (props: { percent: number; warnAt: number; errorAt: number }) => {
      const filled = () => Math.round((props.percent / 100) * BAR_WIDTH)
      const color = () => {
        if (props.percent >= props.errorAt) return theme.text.feedback.error.base
        if (props.percent >= props.warnAt) return theme.text.feedback.warning.base
        return accent()
      }
      return (
        <>
          <span style={{ fg: color() }}>{BAR_FILLED.repeat(filled())}</span>
          <span style={{ fg: muted() }}>{BAR_EMPTY.repeat(BAR_WIDTH - filled())}</span>
        </>
      )
    }

    const QuotaBars = (props: { quota: Quota }) => (
      <text wrapMode="none" flexShrink={1} minWidth={0}>
        <span style={{ fg: accent() }}>{props.quota.name}</span>
        <Show when={props.quota.windows.length === 0 && props.quota.offline}>
          <span style={{ fg: theme.text.feedback.warning.base }}> usage offline</span>
        </Show>
        <For each={props.quota.windows}>
          {(window, index) => {
            const reset = () => formatReset(window.resetsAt, now())
            return (
              <>
                <span>{index() === 0 ? " " : SEPARATOR}</span>
                <span style={{ fg: muted() }}>{`${window.label} `}</span>
                <Bar percent={window.used} warnAt={85} errorAt={92} />
                <span style={{ fg: muted() }}>
                  {` ${Math.round(window.used)}%${reset() ? ` ↻ ${reset()}` : ""}`}
                </span>
              </>
            )
          }}
        </For>
      </text>
    )

    const disposeSlot = context.ui.slot({
      append: "prompt.footer.status",
      render: (input) => {
        const sessionID = createMemo(() => {
          if (input.sessionID) return input.sessionID
          const route = context.ui.router.current()
          return route.type === "session" ? route.sessionID : undefined
        })
        const ctx = createMemo(() => contextWindow(context, sessionID()))
        const cost = createCostDisplay(context, usage, sessionID)

        // Re-read quota when the session or the selected model changes,
        // because the snapshot names the provider serving that model.
        createEffect(() => {
          context.ui.model.current()
          void quotas.load(sessionID())
        })

        // The footer row is a flex row, and OpenCode's own status box beside
        // this one also grows. A much larger grow factor gives this group
        // nearly all the free space, so ctx sits at the left and quota at the
        // right. Grow only shares free space, so the host box keeps the width
        // of its own content (such as the working indicator).
        return (
          <box flexDirection="row" flexGrow={1000} flexShrink={1} minWidth={0} justifyContent="space-between" gap={2}>
            <Show when={ctx()}>
              {(value: () => NonNullable<ReturnType<typeof ctx>>) => (
                <text wrapMode="none" flexShrink={0}>
                  <span style={{ fg: muted() }}>ctx </span>
                  <Bar percent={value().percent} warnAt={70} errorAt={90} />
                  <span style={{ fg: accent() }}>
                    {` ${formatTokens(value().used)}/${formatTokens(value().limit)}`}
                  </span>
                  <Show when={cost.shown() !== undefined}>
                    <span style={{ fg: muted() }}>
                      {`  ${cost.estimated() ? "~" : ""}$${cost.shown()!.toFixed(2)}${cost.incomplete() ? "+" : ""}`}
                    </span>
                    <Show when={cost.gain() >= 0.005}>
                      <span style={{ fg: accent() }}>{"  Δ"}</span>
                      <span style={{ fg: muted() }}>{` +$${cost.gain().toFixed(2)}`}</span>
                    </Show>
                  </Show>
                </text>
              )}
            </Show>
            <Show when={quotas.quota()}>{(value: () => Quota) => <QuotaBars quota={value()} />}</Show>
          </box>
        )
      },
    })

    return () => {
      disposeSlot()
      quotas.stop()
      usage.stop()
      clearInterval(timer)
    }
  },
})
