/**
 * Quota for the provider of the current model, from the @slkiser/opencode-quota
 * server plugin over its RPC. That plugin owns fetching, credentials and
 * refresh timing. This only reads its latest snapshot, so without that plugin
 * there is no quota to show, and the rest of the footer still works.
 *
 * This file is .tsx even without JSX: OpenCode provides solid-js to a
 * plugin's .tsx files only, and loading fails if a .ts file imports it.
 */
import type { Context } from "@opencode/plugin/tui/context"
import { createSignal } from "solid-js"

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
} as const

const SNAPSHOT_VERSION = 6
const REQUEST_TIMEOUT_MS = 60_000

/** Windows shown, in order, with their Pi labels. Other windows are skipped. */
const QUOTA_WINDOWS: Array<[window: string, label: string]> = [
  ["five_hour", "5h"],
  ["week", "7d"],
]

export type QuotaWindow = { readonly label: string; readonly used: number; readonly resetsAt: string | undefined }
export type Quota = {
  readonly name: string
  readonly windows: readonly QuotaWindow[]
  /** The provider's usage could not be fetched. */
  readonly offline: boolean
}

export function formatReset(resetsAt: string | undefined, now: number): string | undefined {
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

/**
 * Only the provider serving the current model, like the Pi footer. Several
 * rows can share a window (Anthropic also has a per-model weekly row), so the
 * first one of each window is the general limit.
 */
function quotaOf(snapshot: QuotaSnapshot | undefined): Quota | undefined {
  const providerID = snapshot?.currentModelProviderIds?.[0]
  const provider = snapshot?.providers?.find((p) => p.providerId === providerID)
  if (!provider) return undefined
  const windows = QUOTA_WINDOWS.flatMap(([window, label]) => {
    const row = provider.rows?.find(
      (r) =>
        r.window === window &&
        r.type === "quota" &&
        r.prominence === "primary" &&
        typeof r.percentRemaining === "number",
    )
    if (!row) return []
    return [{ label, used: Math.min(100, Math.max(0, 100 - row.percentRemaining!)), resetsAt: row.resetsAt }]
  })
  return { name: provider.providerId.toLowerCase(), windows, offline: Boolean(provider.error) }
}

/** Keeps the quota for one session at a time, the one last given to `load`. */
export function createQuota(context: Context) {
  const [snapshot, setSnapshot] = createSignal<QuotaSnapshot>()
  const rpc = context.client.rpc(QuotaRpc)
  let current: string | undefined
  // Calls are numbered so a slow answer for an old session cannot replace a
  // newer one.
  let calls = 0

  const reload = async () => {
    const call = ++calls
    const directory = (context.location ?? context.data.location.default())?.directory
    let next: QuotaSnapshot | undefined
    try {
      const output = await rpc.snapshot(current ? { sessionID: current } : {}, {
        ...(directory ? { location: { directory } } : {}),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      })
      next = (output as { snapshot?: QuotaSnapshot }).snapshot
    } catch {
      // A missing quota plugin answers rpc.unavailable. The quota stays hidden
      // and the next reload tries again.
    }
    if (call === calls) setSnapshot(next?.version === SNAPSHOT_VERSION ? next : undefined)
  }

  // The quota plugin emits `changed` whenever its server refreshes. The
  // event's snapshot is not tied to our session, so re-read with it.
  const stop = rpc.events.on("changed", () => reload())

  return {
    quota: () => quotaOf(snapshot()),
    /** Reads the quota again. */
    reload,
    /** Reads it for this session from now on. */
    load: (sessionID: string | undefined) => {
      current = sessionID
      return reload()
    },
    stop,
  }
}
