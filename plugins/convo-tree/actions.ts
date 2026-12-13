/**
 * Session changes made from the views: renaming, and branching from an
 * earlier message with an optional summary of the branch being left.
 */
import type { Context } from "@opencode/plugin/tui/context"
import type { SessionInfo } from "@opencode/client"
import { oneLine } from "./list"
import type { UserMessage } from "./sessions"

/** Asks for a new title. Returns true when the session was renamed. */
export async function renameSession(context: Context, session: SessionInfo): Promise<boolean> {
  const title = await context.ui.dialog.prompt({
    title: "Rename",
    placeholder: "Label for this session",
    value: session.title ?? "",
  })
  const trimmed = title?.trim()
  if (!trimmed || trimmed === session.title) return false
  try {
    await context.client.session.update({ sessionID: session.id, title: trimmed })
    return true
  } catch (error) {
    context.ui.toast.show({ title: "Rename failed", message: errorMessage(error), variant: "error" })
    return false
  }
}

const SUMMARY_PREAMBLE =
  "The user explored a different branch of this conversation, then came back to this point. " +
  "Summary of that branch, for context:\n\n"

function summaryPrompt(start: string, focus: string | undefined): string {
  return [
    "Summarize the part of this conversation that starts at the user message quoted below and runs to the end.",
    "The user is going back to an earlier point and wants to keep what was learned in this part.",
    "",
    "The part starts with this user message:",
    '"""',
    start,
    '"""',
    "",
    "Use these sections, and leave out any that would be empty:",
    "## Goal",
    "## Decisions and findings",
    "## Relevant files, commands and values",
    "## Open questions",
    "",
    "Be concise. Do not continue the conversation. Output only the summary.",
    ...(focus ? ["", `Pay particular attention to: ${focus}`] : []),
  ].join("\n")
}

export type BranchRequest = {
  /** The session the branch is made from; the picked message belongs to it. */
  readonly owner: SessionInfo
  /** The fork keeps everything before this message. */
  readonly message: UserMessage
  /** Summarize the current session from this message onward, if set. */
  readonly summary?: {
    readonly sessionID: string
    readonly start: UserMessage
    readonly focus?: string
  }
}

/**
 * Forks `owner` right before `message`. With a summary, the summary is
 * generated first, because it is the slow step most likely to fail, and is
 * then queued in the fork without starting it. The model reads it with the
 * next prompt sent in the fork. Returns the fork's ID.
 */
export async function branch(context: Context, request: BranchRequest): Promise<string | undefined> {
  let summary: string | undefined
  if (request.summary) {
    context.ui.toast.show({ message: "Summarizing the current branch…", variant: "info", duration: 60_000 })
    try {
      const result = await context.client.session.generate({
        sessionID: request.summary.sessionID,
        prompt: summaryPrompt(request.summary.start.text, request.summary.focus),
      })
      summary = result.text.trim()
    } catch (error) {
      context.ui.toast.show({ title: "Summary failed", message: errorMessage(error), variant: "error" })
      return undefined
    }
    if (!summary) {
      context.ui.toast.show({ message: "The summary came back empty. Nothing was branched.", variant: "error" })
      return undefined
    }
  }

  let forkID: string
  try {
    const fork = await context.client.session.fork({ sessionID: request.owner.id, before: request.message.id })
    forkID = fork.id
  } catch (error) {
    context.ui.toast.show({ title: "Branch failed", message: errorMessage(error), variant: "error" })
    return undefined
  }

  if (summary) {
    try {
      await context.client.session.synthetic({
        sessionID: forkID,
        text: SUMMARY_PREAMBLE + summary,
        description: "Branch summary",
        resume: false,
      })
    } catch (error) {
      // A fork without the summary the user asked for would silently lose
      // the branch's context, so remove it rather than leave it behind.
      await context.client.session.remove({ sessionID: forkID }).catch(() => undefined)
      context.ui.toast.show({ title: "Adding the summary failed", message: errorMessage(error), variant: "error" })
      return undefined
    }
  }

  // Every fork is titled "<source title> (fork #n)" by default, which says
  // nothing about what the branch is for, so offer to name it right away.
  const name = (
    await context.ui.dialog.prompt({
      title: "Name this branch",
      description: "Leave empty to keep the default title.",
      placeholder: "e.g. try JWT instead",
    })
  )?.trim()
  if (name) {
    await context.client.session.update({ sessionID: forkID, title: name }).catch((error) =>
      context.ui.toast.show({ title: "Naming failed", message: errorMessage(error), variant: "error" }),
    )
  }

  context.ui.router.navigate({ type: "session", sessionID: forkID })
  // Plugins cannot fill the prompt box, so the picked message goes to the
  // clipboard to make editing and resending it easy.
  const copied = context.renderer.copyToClipboardOSC52(request.message.text)
  context.ui.toast.show({
    message: copied
      ? `Branched${summary ? " with summary" : ""}. Original message copied: "${oneLine(request.message.text, 60)}"`
      : `Branched${summary ? " with summary" : ""}.`,
    variant: "success",
  })
  return forkID
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message
  if (error && typeof error === "object" && "message" in error) return String(error.message)
  return String(error)
}
