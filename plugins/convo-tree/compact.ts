/**
 * Compacting up to a point, from /tree: everything up to a message and its
 * reply is replaced by a summary for the model, and what follows is kept as it
 * is. This is the TUI's side of it, which asks and reports. The server part
 * does the work (see compactor.ts) and applies the result (see index.ts).
 */
import type { Context } from "@opencode/plugin/tui/context"
import type { SessionInfo } from "@opencode/client"
import { isWorking } from "./activity"
import { removeCompactionsPatch, type Place, type RunningCompaction } from "./chat"
import { errorMessage } from "./errors"
import { oneLine } from "./list"
import { ConvoTree } from "./rpc"
import { patchMetadata } from "./sessions"

/** How long to wait for the server part, and how often to ask. */
const READY_MS = 5_000
const RETRY_MS = 250

const NOT_LOADED = `convo-tree's server part isn't loaded. List "./convo-tree" in opencode.jsonc instead of cli.json.`

const isRpcError = (error: unknown, type: string) =>
  typeof error === "object" && error !== null && "type" in error && error.type === type

/** Plugins run per folder, so calls have to say which one a session is in. */
const inFolderOf = (session: SessionInfo) => ({ location: { directory: session.location.directory } })

/**
 * Runs a call to the server part. OpenCode loads plugins in a folder when
 * something first happens there, so one that isn't there yet gets a moment.
 */
async function whenLoaded<T>(call: () => Promise<T>): Promise<T> {
  const end = Date.now() + READY_MS
  while (true) {
    try {
      return await call()
    } catch (error) {
      if (!isRpcError(error, "rpc.unavailable")) throw error
      if (Date.now() > end) throw new Error(NOT_LOADED)
      await new Promise((resolve) => setTimeout(resolve, RETRY_MS))
    }
  }
}

/** Compacts a branch up to a message and its reply, after asking for optional instructions. */
export async function compactUpTo(context: Context, { branch, step: message }: Place): Promise<void> {
  const { toast, dialog } = context.ui
  const rpc = context.client.rpc(ConvoTree)
  const folder = inFolderOf(branch)
  const point = { sessionID: branch.id, after: message.created }
  try {
    await whenLoaded(() => rpc.check(point, folder))
    const instructions = await dialog.prompt({
      title: `Compact up to "${oneLine(message.text, 40)}"`,
      description: "The model gets a summary of everything up to and including its reply. Later messages stay as they are.",
      placeholder: "Optional: what should the summary keep?",
    })
    if (instructions === undefined) return
    toast.show({ message: "Writing the summary. You can keep typing: what you send now waits for it.", duration: 8_000 })
    const { done } = (await rpc.compact({ ...point, instructions: instructions.trim() }, folder)) as { done: boolean }
    // OpenCode goes by the size the model reported last, and compacts by
    // itself when that plus the new message is over the limit.
    if (done) {
      toast.show({
        title: "Compacted",
        message: "The context size updates with the next reply. If it was nearly full, keep your next message short.",
        variant: "success",
        duration: 10_000,
      })
    } else toast.show({ message: "Stopped compacting. Nothing changed." })
  } catch (error) {
    const title = isRpcError(error, "refused") ? undefined : "Compacting failed"
    toast.show({ title, message: errorMessage(error), variant: "error" })
  }
}

/** Stops a compaction that is still running. Messages waiting for it go out with the full history. */
export async function stopCompaction(context: Context, session: SessionInfo): Promise<void> {
  try {
    await context.client.rpc(ConvoTree).stop({ sessionID: session.id }, inFolderOf(session))
  } catch (error) {
    context.ui.toast.show({ title: "Stopping failed", message: errorMessage(error), variant: "error" })
  }
}

/** The compactions still running in these sessions. None when the server part isn't there. */
export async function runningCompactions(
  context: Context,
  sessions: readonly SessionInfo[],
): Promise<RunningCompaction[]> {
  const perFolder = new Map(sessions.map((s) => [s.location.directory, inFolderOf(s)]))
  const found = await Promise.all(
    [...perFolder.values()].map(async (folder) => {
      const answer = await context.client.rpc(ConvoTree).running({}, folder).catch(() => ({ running: [] }))
      return (answer as { running: RunningCompaction[] }).running
    }),
  )
  return found.flat()
}

/**
 * Whether any of these sessions is writing a reply or the summary of a
 * compaction. Either one goes by the messages it started with, so a session
 * must not be cut, compacted or deleted meanwhile.
 */
export async function isAnyBusy(context: Context, sessions: readonly SessionInfo[]): Promise<boolean> {
  const [working, compacting] = await Promise.all([
    Promise.all(sessions.map((s) => isWorking(context, s.id))),
    runningCompactions(context, sessions),
  ])
  return working.some(Boolean) || compacting.some((c) => sessions.some((s) => s.id === c.sessionID))
}

/** Runs `onChange` when a compaction starts or ends. Returns a cleanup function. */
export const watchRunning = (context: Context, onChange: () => void): (() => void) =>
  context.client.rpc(ConvoTree).events.on("runningChanged", onChange)

/** Removes a compaction made in /tree from a branch. The model gets the full history there again. */
export const removeCompaction = (context: Context, { branch, step }: Place): Promise<void> =>
  patchMetadata(context.client, branch.id, (session) => removeCompactionsPatch(session, step.saved ? [step.saved.id] : []))

/** Shows a warning when a compaction could not be applied. Returns a cleanup function. */
export function watchSkipped(context: Context): () => void {
  return context.client.rpc(ConvoTree).events.on("compactionSkipped", (event) => {
    const { sessionID, reason } = event.data as { sessionID: string; reason: string }
    const title = context.data.session.get(sessionID)?.title ?? "Untitled"
    context.ui.toast.show({
      title: "Compaction not applied",
      message: `The model got the full history of "${oneLine(title, 40)}": ${reason}`,
      variant: "warning",
      duration: 15_000,
    })
  })
}
