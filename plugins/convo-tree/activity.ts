/**
 * Whether a session is working, or finished while nobody was looking.
 *
 * This is read from times the server keeps on every session: `busy` when a
 * run started, `idle` when it ended, and `viewed`, the latest finish the user
 * has seen. The TUI sets `viewed` when the session is on screen and the
 * terminal has focus. Its tab bar marks unread tabs from the same times, so
 * /tree and the tabs agree, and the plugin stores nothing itself.
 */
import type { Context } from "@opencode/plugin/tui/context"
import type { SessionInfo } from "@opencode/client"

export type Activity = "working" | "done" | "failed"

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
export const ACTIVITY_EVENTS = [
  "session.execution.started",
  "session.execution.succeeded",
  "session.execution.failed",
  "session.execution.interrupted",
  "session.viewed",
] as const
