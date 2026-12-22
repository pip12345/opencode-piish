/**
 * Compacting up to a point in /tree: everything up to a message and its reply
 * is replaced by a summary for the model, and what follows is kept as it is.
 * What a saved compaction is, and how it applies, is in chat.ts. The server
 * part (index.ts) applies it.
 */
import type { Context } from "@opencode/plugin/tui/context"
import type { SessionInfo } from "@opencode/client"
import { isWorking } from "./activity"
import { compactionsPatch, savedCompactions, type SavedCompaction, type Step, type StoredMessage } from "./chat"
import { errorMessage } from "./errors"
import { oneLine } from "./list"
import { markScratch } from "./pending"
import { ConvoTree } from "./rpc"
import { loadMessages, patchMetadata } from "./sessions"

/** Something that keeps a compaction from being made, worded for the user. */
class Refusal extends Error {}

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

type Point = {
  /** The last message that goes into the summary: the end of the reply. */
  readonly last: StoredMessage
  /** Your next message, the first one kept. Undefined at the end of the session. */
  readonly next: StoredMessage | undefined
}

/**
 * Finds where to compact in a session's messages. `message` is matched by
 * time, because it may be the original of a copy in this session.
 */
function findPoint(messages: readonly StoredMessage[], message: Step): Point {
  const at = messages.findIndex((m) => m.type === "user" && m.created === message.created)
  if (at === -1) throw new Refusal("That message is no longer in this branch.")
  const later = messages.slice(at + 1)
  if (later.some((m) => m.type === "compaction" && m.status === "completed")) {
    throw new Refusal("This branch was compacted after that message, so the model doesn't see it anymore.")
  }
  const reply = later.findIndex((m) => m.type === "user")
  return { last: messages[reply === -1 ? messages.length - 1 : at + reply], next: later[reply] }
}

function summaryPrompt(instructions: string): string {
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

/**
 * Has the session's model summarize everything before `next`. That happens in
 * a scratch fork that ends there, so nothing from after it can get in. A
 * compaction in `leaveOut` is ignored, and the messages behind it are read.
 */
async function writeSummary(
  context: Context,
  sessionID: string,
  next: StoredMessage | undefined,
  leaveOut: readonly string[],
  instructions: string,
): Promise<string> {
  const { client } = context
  const fork = await client.session.fork({ sessionID, ...(next ? { before: next.id } : {}) })
  try {
    await markScratch(context, fork, leaveOut)
    const { text } = await client.session.generate({ sessionID: fork.id, prompt: summaryPrompt(instructions) })
    if (!text.trim()) throw new Refusal("The summary came back empty. Nothing changed.")
    return text.trim()
  } finally {
    await client.session.remove({ sessionID: fork.id }).catch(() => undefined)
  }
}

/** Sessions being compacted. Kept here because the summary goes on when /tree is closed. */
const compacting = new Set<string>()

/**
 * Compacts `sessionID` up to `message` and its reply, after asking for
 * optional instructions. Replaces a compaction already made at that point.
 */
export async function compactUpTo(context: Context, sessionID: string, message: Step): Promise<void> {
  const { toast, dialog } = context.ui
  if (compacting.has(sessionID)) {
    toast.show({ message: "This branch is already being compacted." })
    return
  }
  compacting.add(sessionID)
  try {
    const session = await context.client.session.get({ sessionID })
    if (!(await serverReady(context, session))) {
      throw new Refusal(`convo-tree's server part isn't loaded. List "./convo-tree" in opencode.jsonc instead of cli.json.`)
    }
    if (await isWorking(context, sessionID)) throw new Refusal("That branch is still working. Stop it first.")
    const { last, next } = findPoint(await loadMessages(context.client, session), message)

    const instructions = await dialog.prompt({
      title: `Compact up to "${oneLine(message.text, 40)}"`,
      description: "The model gets a summary of everything up to and including its reply. Later messages stay as they are.",
      placeholder: "Optional: what should the summary keep?",
    })
    if (instructions === undefined) return
    toast.show({ message: "Writing the summary…", variant: "info", duration: 60_000 })

    const isHere = (c: SavedCompaction) => c.after === message.created
    const replaced = savedCompactions(session).filter(isHere)
    const summary = await writeSummary(context, sessionID, next, replaced.map((c) => c.id), instructions.trim())
    const created = Date.now()
    const made = { id: `compaction_${created}`, created, after: message.created, until: last.created, summary }
    await patchMetadata(context.client, sessionID, (fresh) =>
      compactionsPatch([...savedCompactions(fresh).filter((c) => !isHere(c)), made]),
    )
    // OpenCode goes by the size the model reported last, and compacts by
    // itself when that plus the new message is over the limit.
    toast.show({
      title: "Compacted",
      message: "The context size updates with the next reply. If it was nearly full, keep your next message short.",
      variant: "success",
      duration: 10_000,
    })
  } catch (error) {
    const title = error instanceof Refusal ? undefined : "Compacting failed"
    toast.show({ title, message: errorMessage(error), variant: "error" })
  } finally {
    compacting.delete(sessionID)
  }
}

/** Removes a compaction made in /tree. The model gets the full history again. */
export const removeCompaction = (context: Context, sessionID: string, id: string): Promise<void> =>
  patchMetadata(context.client, sessionID, (session) =>
    compactionsPatch(savedCompactions(session).filter((c) => c.id !== id)),
  )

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
