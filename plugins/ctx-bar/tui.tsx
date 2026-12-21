/**
 * Context and quota bars for the prompt footer, styled after the Pi footer:
 *
 *   ctx ━━━━━━━─── 184k/272k  ~$1.04   anthropic 5h  ━━━━────── 42% ↻ 2h10m   7d ━─────── 7% ↻ 5d
 *
 * Both are appended to `prompt.footer.status`, so OpenCode's own footer text
 * stays in place next to them.
 *
 * Quota comes from the @slkiser/opencode-quota server plugin over its RPC.
 * That plugin owns fetching, credentials and refresh timing. This file only
 * reads its latest snapshot, so without that plugin the quota part is hidden
 * and the context bar still works.
 *
 * The cost of the session comes from cost.ts.
 */
import { Plugin } from "@opencode/plugin/tui"
import { createEffect, createMemo, createSignal, For, onCleanup, Show, untrack } from "solid-js"
import { fetchPrices, loadUsage, sumCost, type Prices, type Usage } from "./cost"

const BAR_WIDTH = 10
const BAR_FILLED = "━"
const BAR_EMPTY = "─"
const SEPARATOR = "   "
/** How often reset countdowns repaint and the quota snapshot is re-read. */
const TICK_MS = 30_000
const PRICES_MAX_AGE_MS = 24 * 60 * 60_000
/** Wait after a failed price download before trying again. */
const PRICES_RETRY_MS = 60 * 60_000
/** Timing of the cost counting up and of what a reply added, as in the Pi footer. */
const COUNT_UP_MS = 1_600
const COUNT_UP_FRAME_MS = 80
const GAIN_VISIBLE_MS = 7_000

type Tokens = {
  input?: number
  output?: number
  reasoning?: number
  cache?: { read?: number; write?: number }
}
type ModelRef = { providerID?: string; id?: string }
type Message = { id?: string; type?: string; status?: string; tokens?: Tokens; model?: ModelRef }

/** The parts of opencode-quota's v6 snapshot this file reads. */
type QuotaRow = {
  type?: string
  prominence?: string
  window?: string
  percentRemaining?: number
  resetsAt?: string
}
type QuotaProvider = { providerId: string; rows?: QuotaRow[]; error?: unknown }
type QuotaSnapshot = {
  version?: number
  providers?: QuotaProvider[]
  currentModelProviderIds?: string[]
}

/**
 * A client-side copy of opencode-quota's RPC definition. Its package does
 * not export the definition, and the client only needs the ID and the
 * method and event names. The server validates the real shapes.
 */
const anyObject = { type: "object" } as const
const QuotaRpc = {
  id: "slkiser.opencode-quota",
  methods: { snapshot: { input: anyObject, output: anyObject } },
  events: { changed: { schema: anyObject } },
}

/** Windows shown, in order, with their Pi labels. Other windows are skipped. */
const QUOTA_WINDOWS: Array<[window: string, label: string]> = [
  ["five_hour", "5h"],
  ["week", "7d"],
]

function formatTokens(tokens: number): string {
  if (tokens >= 1_000_000) {
    const m = tokens / 1_000_000
    return m % 1 === 0 ? `${m}M` : `${m.toFixed(1).replace(/\.0$/, "")}M`
  }
  if (tokens >= 1_000) return `${Math.round(tokens / 1_000)}k`
  return `${Math.round(tokens)}`
}

function formatReset(resetsAt: string | undefined, now: number): string | undefined {
  if (!resetsAt) return undefined
  const ms = Date.parse(resetsAt) - now
  if (!Number.isFinite(ms)) return undefined
  if (ms <= 0) return "now"
  const minutes = Math.ceil(ms / 60_000)
  const days = Math.floor(minutes / (60 * 24))
  const hours = Math.floor((minutes - days * 60 * 24) / 60)
  const mins = minutes % 60
  if (days > 0) return `${days}d${hours ? `${hours}h` : ""}`
  if (hours > 0) return `${hours}h${mins ? `${mins}m` : ""}`
  return `${mins}m`
}

function clampPercent(value: number): number {
  return Math.min(100, Math.max(0, value))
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
  id: "piish.ctx-bar",
  setup(context) {
    const theme = context.theme
    const accent = () => theme.text.action.primary.base
    const muted = () => theme.text.muted

    const [now, setNow] = createSignal(Date.now())
    const [snapshot, setSnapshot] = createSignal<QuotaSnapshot | undefined>()
    /** The session the quota line describes; set by the rendered slot. */
    let quotaSessionID: string | undefined

    const directory = () => (context.location ?? context.data.location.default())?.directory

    // Calls are numbered so a slow answer for an old session cannot replace a
    // newer one.
    let calls = 0
    const loadQuota = () => {
      const call = ++calls
      const sessionID = quotaSessionID
      const dir = directory()
      let request: Promise<any>
      try {
        const rpc = (context.client as any).rpc(QuotaRpc)
        request = rpc.snapshot(sessionID ? { sessionID } : {}, {
          ...(dir ? { location: { directory: dir } } : {}),
          signal: AbortSignal.timeout(60_000),
        })
      } catch {
        return
      }
      request
        .then((output) => {
          if (call !== calls) return
          const value = output?.snapshot as QuotaSnapshot | undefined
          setSnapshot(value?.version === 6 ? value : undefined)
        })
        // A missing quota plugin answers rpc.unavailable. The quota part
        // stays hidden and the next tick tries again.
        .catch(() => {
          if (call === calls) setSnapshot(undefined)
        })
    }

    // The quota plugin emits `changed` whenever its server refreshes. The
    // event's snapshot is not tied to our session, so re-read with it.
    let stopEvents: (() => void) | undefined
    try {
      stopEvents = (context.client as any).rpc(QuotaRpc).events.on("changed", () => loadQuota())
    } catch {
      stopEvents = undefined
    }

    // Saved prices are used however old they are, so a failed download only
    // means they stay as they were. Without any, no cost is shown.
    const [saved, updateSaved] = context.storage.store<{ fetchedAt: number; prices: Prices }>("prices", {
      initial: { fetchedAt: 0, prices: {} },
    })
    let nextDownload = 0
    const refreshPrices = async () => {
      if (Date.now() < nextDownload || Date.now() - saved.fetchedAt < PRICES_MAX_AGE_MS) return
      nextDownload = Date.now() + PRICES_RETRY_MS
      try {
        const prices = await fetchPrices()
        await updateSaved((draft) => {
          draft.fetchedAt = Date.now()
          draft.prices = prices
        })
      } catch {
        // Tried again after PRICES_RETRY_MS.
      }
    }

    /** Usage per session, by message ID. A session is in here once its whole history is read. */
    const usage = new Map<string, Map<string, Usage>>()
    /** Set on every change to `usage`. `step` is false when it was history being read. */
    const [usageChange, setUsageChange] = createSignal({ step: false })
    const loading = new Set<string>()
    const reloadAfter = new Set<string>()
    /** The sessions the shown cost covers; set by the rendered slot. */
    let costSessionIDs: string[] = []

    const refreshUsage = async (sessionID: string) => {
      if (loading.has(sessionID)) {
        reloadAfter.add(sessionID)
        return
      }
      const session = context.data.session.get(sessionID)
      if (!session) return
      loading.add(sessionID)
      try {
        const step = usage.has(sessionID)
        const known = usage.get(sessionID) ?? new Map<string, Usage>()
        await loadUsage(context.client, { id: sessionID, created: session.time.created }, known)
        usage.set(sessionID, known)
        setUsageChange({ step })
      } catch {
        // The next tick or finished step tries again.
      } finally {
        loading.delete(sessionID)
      }
      if (reloadAfter.delete(sessionID)) void refreshUsage(sessionID)
    }
    const stopUsage = context.data.on("session.usage.updated", (event) => {
      if (costSessionIDs.includes(event.data.sessionID)) void refreshUsage(event.data.sessionID)
    })

    void refreshPrices()
    const timer = setInterval(() => {
      setNow(Date.now())
      loadQuota()
      void refreshPrices()
      for (const id of costSessionIDs) if (!usage.has(id)) void refreshUsage(id)
    }, TICK_MS)

    const currentSession = (input: { sessionID?: string }) => {
      if (input.sessionID) return input.sessionID
      const route = context.ui.router.current()
      return route.type === "session" ? route.sessionID : undefined
    }

    const barColor = (percent: number, warnAt: number, errorAt: number) => {
      if (percent >= errorAt) return theme.text.feedback.error.base
      if (percent >= warnAt) return theme.text.feedback.warning.base
      return accent()
    }

    const Bar = (props: { percent: number; warnAt: number; errorAt: number }) => {
      const filled = () => Math.round((clampPercent(props.percent) / 100) * BAR_WIDTH)
      return (
        <>
          <span style={{ fg: barColor(props.percent, props.warnAt, props.errorAt) }}>
            {BAR_FILLED.repeat(filled())}
          </span>
          <span style={{ fg: muted() }}>{BAR_EMPTY.repeat(BAR_WIDTH - filled())}</span>
        </>
      )
    }

    const disposeSlot = context.ui.slot({
      append: "prompt.footer.status",
      render: (input) => {
        const sessionID = createMemo(() => currentSession(input))

        // Re-read quota when the session or the selected model changes,
        // because the snapshot names the provider serving that model.
        createEffect(() => {
          quotaSessionID = sessionID()
          context.ui.model.current()
          loadQuota()
        })

        const ctx = createMemo(() => {
          const id = sessionID()
          const session = id ? (context.data.session.get(id) as any) : undefined
          const messages = id ? ((context.data.session.message.list(id) ?? []) as Message[]) : []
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
          return { used, limit, percent: clampPercent((used / limit) * 100) }
        })

        // Like OpenCode's own cost: a session includes its subagents, and a
        // subagent's session shows only itself.
        const costSessions = createMemo(() => {
          const id = sessionID()
          const session = id ? context.data.session.get(id) : undefined
          if (!id || !session) return []
          return session.parentID ? [id] : [...new Set([id, ...context.data.session.family(id)])]
        })
        createEffect(() => {
          costSessionIDs = costSessions()
          for (const id of costSessionIDs) if (!usage.has(id)) void refreshUsage(id)
        })
        const cost = createMemo(() => {
          usageChange()
          const id = sessionID()
          const location = (id ? context.data.session.get(id)?.location : undefined) ?? context.location
          const models = context.data.location.model.list(location)
          const sessions = costSessions().map((id) => usage.get(id))
          // A partial sum would look like the real cost, so wait for all.
          if (!models || sessions.some((session) => !session)) return undefined

          // Config can add models under its own IDs, such as "opus-1m" for
          // "opus". Prices are listed by the provider's ID.
          const modelIDs = new Map(models.map((m) => [`${m.providerID}/${m.id}`, m.modelID]))
          const usages = sessions.flatMap((session) => [...session!.values()])
          return sumCost(
            usages.map((u) => ({ ...u, model: modelIDs.get(`${u.providerID}/${u.model}`) ?? u.model })),
            saved.prices,
          )
        })

        // As in the Pi footer: the cost counts up after each step, and once
        // the whole reply is done, what it cost shows next to it for a while.
        // Anything else, such as opening a session, sets the cost right away.
        const [shownCost, setShownCost] = createSignal<number | undefined>()
        /** The cost when the current or last reply started. */
        const [replyStart, setReplyStart] = createSignal<number | undefined>()
        const [gainVisible, setGainVisible] = createSignal(false)
        let costOwner: string | undefined
        let target: number | undefined
        let countTimer: ReturnType<typeof setInterval> | undefined
        let gainTimer: ReturnType<typeof setTimeout> | undefined
        const hideGain = () => {
          clearTimeout(gainTimer)
          setGainVisible(false)
        }
        createEffect(() => {
          const id = sessionID()
          const total = cost()?.total
          const step = usageChange().step
          untrack(() => {
            if (id !== costOwner) {
              costOwner = id
              target = undefined
              clearInterval(countTimer)
              hideGain()
              setReplyStart(undefined)
              setShownCost(undefined)
            }
            // Also undefined for a moment when a subagent starts, until its
            // usage is read. The last cost stays up meanwhile.
            if (total === undefined || total === target) return
            const previous = target
            target = total
            clearInterval(countTimer)
            if (!step || previous === undefined || total < previous) {
              // Not something this reply added, so its gain starts from here.
              setReplyStart(total)
              setShownCost(total)
              return
            }
            const from = shownCost() ?? previous
            const startedAt = Date.now()
            countTimer = setInterval(() => {
              const progress = Math.min(1, (Date.now() - startedAt) / COUNT_UP_MS)
              setShownCost(from + (total - from) * progress)
              if (progress === 1) clearInterval(countTimer)
            }, COUNT_UP_FRAME_MS)
          })
        })
        createEffect((last: { id?: string; running: boolean } | undefined) => {
          const id = sessionID()
          const running = id !== undefined && context.data.session.status(id) === "running"
          if (last?.id === id && last?.running !== running) {
            hideGain()
            if (running) setReplyStart(target)
            else {
              setGainVisible(true)
              gainTimer = setTimeout(hideGain, GAIN_VISIBLE_MS)
            }
          }
          return { id, running }
        })
        // Worked out while showing, because the usage of the last step can
        // arrive just after the reply is done.
        const gain = createMemo(() => {
          const start = replyStart()
          const total = cost()?.total
          return gainVisible() && start !== undefined && total !== undefined ? total - start : 0
        })
        onCleanup(() => {
          clearInterval(countTimer)
          clearTimeout(gainTimer)
        })
        const costMarks = createMemo<{ estimated: boolean; incomplete: boolean } | undefined>(
          (last) => cost() ?? last,
        )

        // Only the provider serving the current model, like the Pi footer.
        // Several rows can share a window (Anthropic also has a per-model
        // weekly row), so the first one of each window is the general limit.
        const quota = createMemo(() => {
          const value = snapshot()
          const providerID = value?.currentModelProviderIds?.[0]
          const provider = value?.providers?.find((p) => p.providerId === providerID)
          if (!provider) return undefined
          const rows = provider.rows ?? []
          const windows = QUOTA_WINDOWS.flatMap(([window, label]) => {
            const row = rows.find(
              (r) =>
                r.window === window &&
                r.type === "quota" &&
                r.prominence === "primary" &&
                typeof r.percentRemaining === "number",
            )
            if (!row) return []
            return [{ label, used: clampPercent(100 - row.percentRemaining!), resetsAt: row.resetsAt }]
          })
          return { name: provider.providerId.toLowerCase(), windows, offline: Boolean(provider.error) }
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
                  <Show when={shownCost() !== undefined}>
                    <span style={{ fg: muted() }}>
                      {`  ${costMarks()?.estimated ? "~" : ""}$${shownCost()!.toFixed(2)}${costMarks()?.incomplete ? "+" : ""}`}
                    </span>
                    <Show when={gain() >= 0.005}>
                      <span style={{ fg: accent() }}>{"  Δ"}</span>
                      <span style={{ fg: muted() }}>{` +$${gain().toFixed(2)}`}</span>
                    </Show>
                  </Show>
                </text>
              )}
            </Show>
            <Show when={quota()}>
              {(value: () => NonNullable<ReturnType<typeof quota>>) => (
                <text wrapMode="none" flexShrink={1} minWidth={0}>
                  <span style={{ fg: accent() }}>{value().name}</span>
                  <Show
                    when={value().windows.length > 0}
                    fallback={
                      <Show when={value().offline}>
                        <span style={{ fg: theme.text.feedback.warning.base }}> usage offline</span>
                      </Show>
                    }
                  >
                    <For each={value().windows}>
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
                  </Show>
                </text>
              )}
            </Show>
          </box>
        )
      },
    })

    return () => {
      disposeSlot()
      stopEvents?.()
      stopUsage()
      clearInterval(timer)
    }
  },
})
