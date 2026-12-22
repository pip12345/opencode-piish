/**
 * What sessions cost so far (createUsage), and how that is shown: it counts up
 * after each step, and once a reply is done, what it cost shows next to it for
 * a while, as in the Pi footer (createCostDisplay). Prices and sums are in
 * cost.ts.
 */
import type { Context } from "@opencode/plugin/tui/context"
import { createEffect, createMemo, createSignal, onCleanup, untrack } from "solid-js"
import { fetchPrices, loadUsage, sumCost, type Prices, type Usage } from "./cost"

const PRICES_MAX_AGE_MS = 24 * 60 * 60_000
/** Wait after a failed price download before trying again. */
const PRICES_RETRY_MS = 60 * 60_000
const COUNT_UP_MS = 1_600
const COUNT_UP_FRAME_MS = 80
const GAIN_VISIBLE_MS = 7_000

/** Keeps the token usage of the sessions being shown, and the prices to go with it. */
export function createUsage(context: Context) {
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
  const [change, setChange] = createSignal({ step: false })
  const loading = new Set<string>()
  const reloadAfter = new Set<string>()
  let shown: readonly string[] = []

  const refresh = async (sessionID: string) => {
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
      setChange({ step })
    } catch {
      // The next tick or finished step tries again.
    } finally {
      loading.delete(sessionID)
    }
    if (reloadAfter.delete(sessionID)) void refresh(sessionID)
  }
  const loadMissing = () => {
    for (const id of shown) if (!usage.has(id)) void refresh(id)
  }
  const stop = context.data.on("session.usage.updated", (event) => {
    if (shown.includes(event.data.sessionID)) void refresh(event.data.sessionID)
  })
  void refreshPrices()

  return {
    /** The last change to any session's usage. */
    change,
    /** Sets the sessions the shown cost covers. */
    show: (sessionIDs: readonly string[]) => {
      shown = sessionIDs
      loadMissing()
    },
    /** For a timer: tries again what failed, and keeps the prices up to date. */
    tick: () => {
      void refreshPrices()
      loadMissing()
    },
    /**
     * What the sessions cost together. Undefined until all of them are read,
     * because a partial sum would look like the real cost.
     */
    cost: (sessionIDs: readonly string[]) => {
      change()
      const location = (sessionIDs[0] ? context.data.session.get(sessionIDs[0])?.location : undefined) ?? context.location
      const models = context.data.location.model.list(location)
      const sessions = sessionIDs.map((id) => usage.get(id))
      if (!models || sessions.some((session) => !session)) return undefined
      // Config can add models under its own IDs, such as "opus-1m" for
      // "opus". Prices are listed by the provider's ID.
      const modelIDs = new Map(models.map((m) => [`${m.providerID}/${m.id}`, m.modelID]))
      const usages = sessions.flatMap((session) => [...session!.values()])
      return sumCost(
        usages.map((u) => ({ ...u, model: modelIDs.get(`${u.providerID}/${u.model}`) ?? u.model })),
        saved.prices,
      )
    },
    stop,
  }
}

/** The cost of a session as shown. Call inside a component, so its timers go away with it. */
export function createCostDisplay(
  context: Context,
  usage: ReturnType<typeof createUsage>,
  sessionID: () => string | undefined,
) {
  // Like OpenCode's own cost: a session includes its subagents, and a
  // subagent's session shows only itself.
  const sessions = createMemo(() => {
    const id = sessionID()
    const session = id ? context.data.session.get(id) : undefined
    if (!id || !session) return []
    return session.parentID ? [id] : [...new Set([id, ...context.data.session.family(id)])]
  })
  createEffect(() => usage.show(sessions()))
  const cost = createMemo(() => usage.cost(sessions()))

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
    const step = usage.change().step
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

  return {
    /** Dollars. Undefined when the cost isn't known. */
    shown: shownCost,
    /** What the last reply added, while that is shown. Otherwise 0. */
    gain,
    estimated: () => costMarks()?.estimated ?? false,
    incomplete: () => costMarks()?.incomplete ?? false,
  }
}
