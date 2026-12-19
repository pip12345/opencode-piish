/**
 * Pending branches: forks made by moving to a point in /tree.
 *
 * Pi creates a branch only once you type at an earlier point. OpenCode needs
 * a session to type into, so moving to a point creates a fork right away and
 * marks it pending in its metadata. Then:
 * - The first message sent in it makes it a real branch: the mark is removed
 *   and the branch is titled after that message (instead of "(fork #1)").
 * - Leaving it after compacting it (with /compact or /handoff) also keeps it,
 *   since the compaction is its own. That's how you compact at an earlier
 *   point: move there, then compact.
 * - Leaving it with neither deletes it, so browsing the tree doesn't leave
 *   empty forks behind.
 *
 * Only sessions carrying the mark are ever deleted, and only while they have
 * no user messages or compactions of their own.
 */
import type { Context } from "@opencode/plugin/tui/context"
import type { SessionInfo } from "@opencode/client"
import { oneLine } from "./list"

export const PENDING_KEY = "piish.convo-tree.pending"

/** How often to check whether the user has left a pending branch. */
const ROUTE_CHECK_MS = 300

/** The title a pending branch gets from its first message. */
export const branchTitle = (text: string) => oneLine(text, 60)

export const isPending = (session: SessionInfo | undefined) => session?.metadata?.[PENDING_KEY] === true

const withoutMark = (session: SessionInfo) => {
  const { [PENDING_KEY]: _mark, ...rest } = session.metadata ?? {}
  return rest
}

/**
 * Branches marked by this TUI. The TUI's session cache may not show a fresh
 * mark yet, so leaving checks this set too. settlePending re-reads the
 * session from the server before deleting anything.
 */
const markedHere = new Set<string>()

/**
 * Marks a fresh fork as pending. Until its first message it carries the
 * conversation's own title (instead of "<title> (fork #1)"), so its tab reads
 * as the same conversation.
 */
export async function markPending(context: Context, fork: SessionInfo, title: string | undefined): Promise<void> {
  markedHere.add(fork.id)
  await context.client.session.update({
    sessionID: fork.id,
    metadata: { ...(fork.metadata ?? {}), [PENDING_KEY]: true } as never,
    ...(title ? { title } : {}),
  })
}

/**
 * Whether the session has a user message or compaction of its own, done,
 * running or still queued. A failed compaction doesn't count.
 */
async function hasOwnContent(context: Context, session: SessionInfo): Promise<boolean> {
  const [exported, inbox] = await Promise.all([
    context.client.experimental.session.export({ sessionID: session.id }),
    context.client.session.inbox.list({ sessionID: session.id }),
  ])
  // Copied history keeps its original timestamps, so own messages are the
  // ones created after the fork itself (see sessions.ts).
  const done = exported.messages.some(
    (m) =>
      m.time.created >= session.time.created &&
      (m.type === "user" || (m.type === "compaction" && m.status !== "failed")),
  )
  return done || inbox.some((item) => item.type === "user" || item.type === "compaction")
}

/**
 * Deletes a pending branch that has nothing of its own, or removes the mark
 * if it does. Errors are ignored: a branch that survives by mistake is
 * cleaned up the next time /tree loads its conversation.
 */
export async function settlePending(context: Context, sessionID: string): Promise<void> {
  markedHere.delete(sessionID)
  try {
    const session = await context.client.session.get({ sessionID })
    if (!isPending(session)) return
    if (await hasOwnContent(context, session)) {
      await context.client.session.update({ sessionID, metadata: withoutMark(session) as never })
    } else {
      await context.client.session.remove({ sessionID })
    }
  } catch {
    // See above.
  }
}

/** The session the user is looking at, counting /tree as part of its session. */
function sessionInView(context: Context): string | undefined {
  const route = context.ui.router.current()
  if (route.type === "session") return route.sessionID
  if (route.type === "plugin" && route.name === "tree") return route.data?.sessionID as string | undefined
  return undefined
}

/** Starts the rules above for this TUI. Returns a cleanup function. */
export function watchPending(context: Context): () => void {
  // Leaving: the route is checked on a short timer. Reading it in a plugin's
  // own reactive effect does not re-run on navigation, and slots get
  // re-rendered on navigation, which would lose the previous route.
  let previous = sessionInView(context)
  const timer = setInterval(() => {
    const current = sessionInView(context)
    if (current === previous) return
    const left = previous
    previous = current
    if (left && (markedHere.has(left) || isPending(context.data.session.get(left)))) void settlePending(context, left)
  }, ROUTE_CHECK_MS)

  // First message: becomes a real branch, titled after the message.
  const stopEvents = context.data.on("session.inbox.enqueued", (event) => {
    const { sessionID, item } = event.data
    if (item.type !== "user") return
    void (async () => {
      const session = await context.client.session.get({ sessionID }).catch(() => undefined)
      if (!session || !isPending(session)) return
      markedHere.delete(sessionID)
      const title = branchTitle(item.payload.text)
      await context.client.session
        .update({ sessionID, metadata: withoutMark(session) as never, ...(title ? { title } : {}) })
        .catch(() => undefined)
    })()
  })

  return () => {
    clearInterval(timer)
    stopEvents()
  }
}
