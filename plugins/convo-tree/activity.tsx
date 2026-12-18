/**
 * Whether a session is working, or finished while nobody was looking.
 *
 * This is read from times the server keeps on every session: `busy` when a
 * run started, `idle` when it ended, and `viewed`, the latest finish the user
 * has seen. The TUI sets `viewed` when the session is on screen and the
 * terminal has focus. Its tab bar marks unread tabs from the same times, so
 * /tree and the tabs agree, and the plugin stores nothing itself. *
 * This file is .tsx even without JSX: OpenCode provides solid-js to a
 * plugin's .tsx files only, and loading fails if a .ts file imports it.
 */
import type { Context } from "@opencode/plugin/tui/context"
import type { SessionInfo } from "@opencode/client"
import { createSignal, onCleanup } from "solid-js"
import type { Segment } from "./list"

export type Activity = "working" | "done" | "failed"

/** Display order when several sessions of a conversation differ. */
const ORDER: readonly Activity[] = ["working", "done", "failed"]

export const ACTIVITY_META: Record<Activity, Segment> = {
  working: { text: "working…", tone: "accent" },
  done: { text: "✓ done", tone: "here", bold: true },
  failed: { text: "✗ failed", tone: "error", bold: true },
}

export const ACTIVITY_STATUS: Record<Activity, string> = {
  working: "Still working",
  done: "Finished while you were away",
  failed: "Failed while you were away",
}

export function activityOf(session: SessionInfo): Activity | undefined {
  const { busy, idle, viewed } = session.time
  if (busy !== undefined && busy > (idle ?? -Infinity)) return "working"
  if (idle === undefined || idle <= (viewed ?? -Infinity)) return undefined
  return session.outcome === "failed" ? "failed" : "done"
}

/** Fetches the session fresh and checks whether it is working right now. */
export async function isWorking(context: Context, sessionID: string): Promise<boolean> {
  try {
    return activityOf(await context.client.session.get({ sessionID })) === "working"
  } catch {
    return false
  }
}

/** Events after which a session's activity may have changed. */
const ACTIVITY_EVENTS = [
  "session.execution.started",
  "session.execution.succeeded",
  "session.execution.failed",
  "session.execution.interrupted",
  "session.viewed",
] as const

/**
 * Live activity for the sessions a view shows. `track` sets the sessions as
 * the view loaded them. After that, a session is fetched again whenever a run
 * starts or ends in it or it gets viewed, instead of reloading the view. Call
 * inside a component, so the listeners go away with it.
 */
export function createActivity(context: Context) {
  const [live, setLive] = createSignal<ReadonlyMap<string, SessionInfo>>(new Map())
  const refresh = (sessionID: string) => {
    if (!live().has(sessionID)) return
    context.client.session
      .get({ sessionID })
      .then((session) => setLive(new Map(live()).set(session.id, session)))
      .catch(() => undefined)
  }
  const stops = ACTIVITY_EVENTS.map((type) => context.data.on(type, (event) => refresh(event.data.sessionID)))
  onCleanup(() => stops.forEach((stop) => stop()))

  const of = (sessionID: string): Activity | undefined => {
    const session = live().get(sessionID)
    return session && activityOf(session)
  }
  return {
    track: (sessions: readonly SessionInfo[]) => setLive(new Map(sessions.map((s) => [s.id, s]))),
    of,
    /** Each activity found among the sessions, once, in display order. */
    among: (sessionIDs: readonly string[]): Activity[] => {
      const found = new Set(sessionIDs.map(of))
      return ORDER.filter((activity) => found.has(activity))
    },
  }
}
