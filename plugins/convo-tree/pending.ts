/**
 * Branches made by moving to a point in /tree.
 *
 * Pi creates a branch only once you type at an earlier point. OpenCode needs
 * a session to type into, so moving to a point creates a fork right away.
 * Two marks in its metadata carry the two rules that follow from that, and
 * each rule only looks at its own mark:
 * - Pending: leaving the branch while it has nothing of its own deletes it,
 *   so browsing the tree doesn't leave empty forks behind. A message or a
 *   compaction (/compact, /handoff or in /tree) counts as its own, so moving to a
 *   point and compacting there keeps the branch. Leaving a branch that has
 *   something of its own removes this mark.
 * - Unnamed: the first message sent in it names the branch after that
 *   message (instead of "(fork #1)"), however long after it was made, and
 *   removes both marks. Until then it carries the conversation's own title,
 *   so its tab reads as the same conversation.
 *
 * A pending branch is only ever deleted while it has no user messages or
 * compactions of its own.
 *
 * Scratch forks are something else: copies that convo-tree works in for a
 * moment (see compact.ts), never a place to be. They are left out everywhere,
 * and whoever makes one removes it. One that is still there much later was
 * left behind when OpenCode closed, and /tree removes it.
 */
import type { Context } from "@opencode/plugin/tui/context"
import type { SessionInfo } from "@opencode/client"
import { compactionsPatch, savedCompactions } from "./chat"
import { oneLine } from "./list"
import { fetchMessages, patchMetadata } from "./sessions"

const PENDING_KEY = "piish.convo-tree.pending"
const UNNAMED_KEY = "piish.convo-tree.unnamed"
const SCRATCH_KEY = "piish.convo-tree.scratch"

/** Age after which a scratch fork was left behind. Writing a summary takes far less. */
const SCRATCH_MAX_AGE_MS = 60 * 60_000

/** How often to check whether the user has left a pending branch. */
const ROUTE_CHECK_MS = 300

/** The title a pending branch gets from its first message. */
export const branchTitle = (text: string) => oneLine(text, 60)

export const isPending = (session: SessionInfo | undefined) => session?.metadata?.[PENDING_KEY] === true
export const isUnnamed = (session: SessionInfo) => session.metadata?.[UNNAMED_KEY] === true
export const isScratch = (session: SessionInfo) => session.metadata?.[SCRATCH_KEY] === true

/**
 * Branches marked by this TUI. The TUI's session cache may not show a fresh
 * mark yet, so leaving checks this set too. settlePending re-reads the
 * session from the server before deleting anything.
 */
const markedHere = new Set<string>()

/** A fork gets all of its source's saved compactions. This keeps the ones not in `leaveOut`. */
const keepCompactions = (fork: SessionInfo, leaveOut: readonly string[]) =>
  compactionsPatch(savedCompactions(fork).filter((c) => !leaveOut.includes(c.id)))

/** Marks a fresh fork as pending and unnamed, and gives it the conversation's own title. */
export async function markPending(
  context: Context,
  fork: SessionInfo,
  title: string | undefined,
  leaveOut: readonly string[],
): Promise<void> {
  markedHere.add(fork.id)
  const marks = { [PENDING_KEY]: true, [UNNAMED_KEY]: true }
  await patchMetadata(context.client, fork.id, { ...keepCompactions(fork, leaveOut), ...marks }, title)
}

/** Marks a fresh fork as a scratch copy. */
export const markScratch = (context: Context, fork: SessionInfo, leaveOut: readonly string[]): Promise<void> =>
  patchMetadata(context.client, fork.id, { ...keepCompactions(fork, leaveOut), [SCRATCH_KEY]: true })

/** Removes a scratch fork that was left behind. A recent one may still be in use, also by another OpenCode window. */
export async function removeOldScratch(context: Context, session: SessionInfo): Promise<void> {
  if (Date.now() - session.time.created < SCRATCH_MAX_AGE_MS) return
  await context.client.session.remove({ sessionID: session.id }).catch(() => undefined)
}

/**
 * Whether the session has a user message or compaction of its own, done,
 * running or still queued. A failed compaction doesn't count.
 */
async function hasOwnContent(context: Context, session: SessionInfo): Promise<boolean> {
  const [messages, inbox] = await Promise.all([
    fetchMessages(context.client, session.id),
    context.client.session.inbox.list({ sessionID: session.id }),
  ])
  // Copied history keeps its original timestamps, so own messages are the
  // ones created after the fork itself (see chat.ts).
  const done = messages.some(
    (m) =>
      m.created >= session.time.created &&
      (m.type === "user" || (m.type === "compaction" && m.status !== "failed")),
  )
  const compacted = savedCompactions(session).some((c) => c.created >= session.time.created)
  return done || compacted || inbox.some((item) => item.type === "user" || item.type === "compaction")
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
      await patchMetadata(context.client, sessionID, { [PENDING_KEY]: undefined })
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

  // First message: the branch is named after it.
  const stopEvents = context.data.on("session.inbox.enqueued", (event) => {
    const { sessionID, item } = event.data
    if (item.type !== "user") return
    void (async () => {
      const session = await context.client.session.get({ sessionID }).catch(() => undefined)
      if (!session || !(isUnnamed(session) || isPending(session))) return
      markedHere.delete(sessionID)
      const title = branchTitle(item.payload.text)
      const named = { [PENDING_KEY]: undefined, [UNNAMED_KEY]: undefined }
      await patchMetadata(context.client, sessionID, named, title).catch(() => undefined)
    })()
  })

  return () => {
    clearInterval(timer)
    stopEvents()
  }
}
