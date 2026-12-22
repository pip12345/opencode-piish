/**
 * Session changes made from the views: renaming, and moving to another point
 * of a conversation, optionally carrying a summary of the branch being left.
 */
import type { Context } from "@opencode/plugin/tui/context"
import type { SessionInfo } from "@opencode/client"
import type { Step } from "./chat"
import { markPending } from "./pending"

/**
 * Switches from one branch of a conversation to another.
 *
 * Every fork is its own top-level session, so plain navigation gives each
 * branch its own tab. Switching branches should feel like moving within one
 * conversation, so the target takes the current tab's place and the current
 * tab is closed.
 *
 * A branch that is still working keeps its tab, and the target opens right
 * after it. Its session would keep running either way, but the tab shows its
 * progress and its unread dot when it's done, and takes you back to it.
 */
export function switchBranch(context: Context, fromID: string, toID: string, keepFrom: boolean): void {
  const tabs = context.ui.tabs
  const index = tabs.enabled() ? tabs.list().findIndex((tab) => tab.sessionID === fromID) : -1
  if (index === -1 || fromID === toID) {
    context.ui.router.navigate({ type: "session", sessionID: toID })
    return
  }
  tabs.focus(toID)
  if (keepFrom) {
    tabs.move(toID, index + 1)
    return
  }
  tabs.move(toID, index)
  tabs.close(fromID)
}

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

/** Where a move goes: an existing session, or a new branch at a position. */
export type Destination =
  | { readonly kind: "session"; readonly sessionID: string }
  /** A new branch of `owner` that keeps everything before message `before`, except the saved compactions in `leaveOut`. */
  | {
      readonly kind: "position"
      readonly owner: SessionInfo
      readonly before: string
      readonly leaveOut: readonly string[]
    }

export type MoveRequest = {
  /** The session the user is in. The destination replaces its tab, unless `keepFrom`. */
  readonly fromID: string
  /** Keep the tab of `fromID` open, because it is still working (see switchBranch). */
  readonly keepFrom: boolean
  readonly destination: Destination
  /** Summarize this session from `start` onward and bring it along. */
  readonly summary?: {
    readonly sessionID: string
    readonly start: Step
    readonly focus?: string
  }
}

/**
 * Moves to `destination`. A position becomes a pending branch: a fork that
 * is deleted again if the user leaves it without sending anything (see
 * pending.ts). With a summary, it is generated first, because it is the slow
 * step most likely to fail, and then queued at the destination without
 * starting the model. The model reads it with the next prompt sent there.
 */
export async function moveTo(context: Context, request: MoveRequest): Promise<void> {
  let summary: string | undefined
  if (request.summary) {
    context.ui.toast.show({ message: "Summarizing the branch you're leaving…", variant: "info", duration: 60_000 })
    try {
      const result = await context.client.session.generate({
        sessionID: request.summary.sessionID,
        prompt: summaryPrompt(request.summary.start.text, request.summary.focus),
      })
      summary = result.text.trim()
    } catch (error) {
      context.ui.toast.show({ title: "Summary failed", message: errorMessage(error), variant: "error" })
      return
    }
    if (!summary) {
      context.ui.toast.show({ message: "The summary came back empty. Nothing changed.", variant: "error" })
      return
    }
  }

  const destination = request.destination
  let sessionID: string
  let created = false
  if (destination.kind === "session") {
    sessionID = destination.sessionID
  } else {
    try {
      const fork = await context.client.session.fork({ sessionID: destination.owner.id, before: destination.before })
      sessionID = fork.id
      created = true
      await markPending(context, fork, destination.owner.title, destination.leaveOut)
    } catch (error) {
      context.ui.toast.show({ title: "Branch failed", message: errorMessage(error), variant: "error" })
      return
    }
  }

  if (summary) {
    try {
      await context.client.session.synthetic({
        sessionID,
        text: SUMMARY_PREAMBLE + summary,
        description: "Branch summary",
        resume: false,
      })
    } catch (error) {
      // Without the summary the user asked for, the branch would silently
      // lack context, so a branch made just now is removed again.
      if (created) await context.client.session.remove({ sessionID }).catch(() => undefined)
      context.ui.toast.show({ title: "Adding the summary failed", message: errorMessage(error), variant: "error" })
      return
    }
  }

  switchBranch(context, request.fromID, sessionID, request.keepFrom)
  if (summary) context.ui.toast.show({ message: "Summary added. It goes along with your next message.", variant: "success" })
}

export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message
  if (error && typeof error === "object" && "message" in error) return String(error.message)
  return String(error)
}
