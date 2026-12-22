/**
 * Compacting up to a point in /tree: everything up to a message and its reply
 * is replaced by a summary for the model, and what follows is kept as it is.
 * What a saved compaction is, and how it applies, is in chat.ts. The server
 * part (index.ts) applies it.
 */
import type { Context } from "@opencode/plugin/tui/context"
import type { SessionInfo } from "@opencode/client"
import { isWorking } from "./activity"
import { errorMessage } from "./actions"
import { COMPACTIONS_KEY, savedCompactions, type SavedCompaction, type Step } from "./chat"
import { oneLine } from "./list"
import { markPending } from "./pending"
import { ConvoTree } from "./rpc"
import { loadMessages, patchMetadata } from "./sessions"

function summaryPrompt(instructions: string | undefined): string {
  return [
    "Summarize this conversation up to here. The summary replaces it: the assistant continues from the summary, plus the messages that came after this point, which you don't see.",
    "",
    "Use these sections, and leave out any that would be empty:",
    "## Goal",
    "## Requirements and preferences",
    "## Decisions and findings",
    "## State of the work",
    "## Relevant files, commands and values",
    "## Open questions",
    "",
    "Keep exact names, paths, commands, numbers and error messages that are still needed. If the conversation starts with an earlier summary, carry over what still matters from it.",
    "Do not continue the conversation. Output only the summary.",
    ...(instructions ? ["", `Follow these instructions from the user for what to keep: ${instructions}`] : []),
  ].join("\n")
}

/** How long to wait for the server part, and how often to ask. */
const READY_MS = 5_000
const RETRY_MS = 250

/**
 * Whether the server part runs for this session. OpenCode loads plugins per
 * folder, when something first happens there, so one that isn't there yet gets
 * a moment to load.
 */
async function serverReady(context: Context, session: SessionInfo): Promise<boolean> {
  const { directory } = session.location
  const end = Date.now() + READY_MS
  while (true) {
    try {
      await context.client.rpc(ConvoTree).ready({}, { location: { directory } })
      return true
    } catch {
      if (Date.now() > end) return false
      await new Promise((resolve) => setTimeout(resolve, RETRY_MS))
    }
  }
}

/** Replaces the saved compactions of a session, reading them fresh first. */
async function changeSaved(
  context: Context,
  sessionID: string,
  change: (saved: readonly SavedCompaction[]) => readonly SavedCompaction[],
): Promise<void> {
  const saved = change(savedCompactions(await context.client.session.get({ sessionID })))
  await patchMetadata(context.client, sessionID, { [COMPACTIONS_KEY]: saved.length > 0 ? saved : undefined })
}

/** Removes a compaction made in /tree. The model gets the full history again. */
export const removeCompaction = (context: Context, sessionID: string, id: string) =>
  changeSaved(context, sessionID, (saved) => saved.filter((c) => c.id !== id))

/**
 * Compacts `sessionID` up to `message` and its reply, after asking for
 * optional instructions. Replaces a compaction already made at that point.
 * Returns true when it was made.
 */
export async function compactUpTo(context: Context, sessionID: string, message: Step): Promise<boolean> {
  const refuse = (text: string) => {
    context.ui.toast.show({ message: text, variant: "error" })
    return false
  }
  let fork: SessionInfo | undefined
  try {
    const session = await context.client.session.get({ sessionID })
    if (!(await serverReady(context, session))) {
      return refuse('convo-tree\'s server part isn\'t loaded. List "./convo-tree" in opencode.jsonc instead of cli.json.')
    }
    if (await isWorking(context, sessionID)) return refuse("That branch is still working. Stop it first.")
    const messages = await loadMessages(context.client, session)
    // Matched by time, because the row may be the original of a copy in this session.
    const at = messages.findIndex((m) => m.type === "user" && m.created === message.created)
    if (at === -1) return refuse("That message is no longer in this branch.")
    if (messages.some((m, i) => i > at && m.type === "compaction" && m.status === "completed")) {
      return refuse("This branch was compacted after that message, so the model doesn't see it anymore.")
    }
    const next = messages.findIndex((m, i) => i > at && m.type === "user")
    const until = messages[next === -1 ? messages.length - 1 : next - 1].created

    const instructions = await context.ui.dialog.prompt({
      title: `Compact up to "${oneLine(message.text, 40)}"`,
      description: "The model gets a summary of everything up to and including its reply. Later messages stay as they are.",
      placeholder: "Optional: what should the summary keep?",
    })
    if (instructions === undefined) return false
    context.ui.toast.show({ message: "Writing the summary…", variant: "info", duration: 60_000 })

    // The summary is written in a temporary fork that ends at this point, so
    // it can't include anything from after it. Marked as pending, the fork is
    // cleaned up by /tree if OpenCode closes before it is removed below.
    fork = await context.client.session.fork({ sessionID, ...(next === -1 ? {} : { before: messages[next].id }) })
    const replaced = savedCompactions(session).filter((c) => c.after === message.created)
    await markPending(context, fork, session.title, replaced.map((c) => c.id))
    const result = await context.client.session.generate({
      sessionID: fork.id,
      prompt: summaryPrompt(instructions.trim() || undefined),
    })
    const summary = result.text.trim()
    if (!summary) return refuse("The summary came back empty. Nothing changed.")

    const created = Date.now()
    const compaction: SavedCompaction = {
      id: `compaction_${created}`,
      created,
      after: message.created,
      until,
      summary,
    }
    await changeSaved(context, sessionID, (saved) => [...saved.filter((c) => c.after !== message.created), compaction])
  } catch (error) {
    context.ui.toast.show({ title: "Compacting failed", message: errorMessage(error), variant: "error" })
    return false
  } finally {
    if (fork) await context.client.session.remove({ sessionID: fork.id }).catch(() => undefined)
  }
  // OpenCode goes by the size the model reported last, and compacts by itself
  // when that plus the new message is over the limit.
  context.ui.toast.show({
    title: "Compacted",
    message: "The context size updates with the next reply. If it was nearly full, keep your next message short.",
    variant: "success",
    duration: 10_000,
  })
  return true
}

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
