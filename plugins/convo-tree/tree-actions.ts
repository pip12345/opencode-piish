/** What the keys in /tree do. Each action works on the selected row and shows its own errors. */
import type { Context } from "@opencode/plugin/tui/context"
import type { SessionInfo } from "@opencode/client"
import { moveTo, renameSession, type MoveRequest } from "./actions"
import { isWorking } from "./activity"
import { messagesIn, type Step } from "./chat"
import { compactUpTo, removeCompaction, stopCompaction } from "./compact"
import { errorMessage } from "./errors"
import { labelsOf, setLabel } from "./labels"
import { oneLine } from "./list"
import { currentPath, destinationOf, ownMessages, type Target, type Tree } from "./tree-rows"

type Selected = Target | undefined

/** `tree` gives the tree as it is now. `reload` loads it again after a change. */
export function treeActions(context: Context, tree: () => Tree | undefined, reload: () => Promise<void>) {
  const { toast, dialog } = context.ui

  /** Runs a change and loads the tree again. Shows a message with `title` if it fails. */
  const change = async (title: string, work: () => Promise<unknown>): Promise<boolean> => {
    try {
      await work()
    } catch (error) {
      toast.show({ title, message: errorMessage(error), variant: "error" })
      return false
    }
    await reload()
    return true
  }

  /** Whether a session is working, in which case it can't be changed. Says so. */
  const busy = async (sessionID: string): Promise<boolean> => {
    if (!(await isWorking(context, sessionID))) return false
    toast.show({ message: "That branch is still working. Stop it first.", variant: "error" })
    return true
  }

  /**
   * Like pi: when a move leaves part of the current path behind, offers to
   * bring a summary of that part along. Returns undefined when you cancel.
   */
  const askSummary = async (
    { currentID }: Tree,
    start: Step,
  ): Promise<{ readonly summary?: MoveRequest["summary"] } | undefined> => {
    const choice = await dialog.select<"none" | "summary" | "focus">({
      title: `Leaving behind: ${oneLine(start.text, 50)}`,
      options: [
        { title: "No summary", value: "none", description: "Just go there." },
        { title: "Summarize", value: "summary", description: "Bring a summary of what you leave behind." },
        {
          title: "Summarize with custom focus",
          value: "focus",
          description: "Same, and say what the summary should keep.",
        },
      ],
    })
    if (!choice) return undefined
    if (choice === "none") return {}
    if (choice === "summary") return { summary: { sessionID: currentID, start } }
    const focus = await dialog.prompt({ title: "Summary focus", placeholder: "What should the summary keep?" })
    if (focus === undefined) return undefined
    return { summary: { sessionID: currentID, start, focus: focus.trim() || undefined } }
  }

  /** Enter: goes to the point after the row. */
  const open = async (target: Selected) => {
    const now = tree()
    if (target?.kind === "step" && target.step.running) {
      toast.show({ message: "The summary is still being written. You can go here once it's done." })
      return
    }
    const move = now && target && destinationOf(now, target)
    if (!move) return
    const { destination } = move
    if (destination.kind === "session" && destination.sessionID === now.currentID) {
      context.ui.router.navigate({ type: "session", sessionID: now.currentID })
      return
    }
    // A branch that is still working keeps going, so a summary would only
    // cover a half-finished reply.
    const keepFrom = await isWorking(context, now.currentID)
    const current = messagesIn(currentPath(now))
    const kept = messagesIn(move.kept)
    const leftBehind = current.find((step, i) => step.id !== kept[i]?.id)
    const answer = leftBehind && !keepFrom ? await askSummary(now, leftBehind) : {}
    if (answer) await moveTo(context, { fromID: now.currentID, keepFrom, destination, summary: answer.summary })
  }

  /**
   * Removes a message and everything after it from the session that owns it,
   * with OpenCode's revert. Other branches keep their own copies of what was
   * cut, and the tree then shows those copies as theirs (see Member in
   * chat.ts). Optionally also rolls back the files the model edited from that
   * message on.
   */
  const cutMessages = async (now: Tree, { id: sessionID }: SessionInfo, step: Step) => {
    if (await busy(sessionID)) return
    const own = ownMessages(now, sessionID)
    const count = own.length - own.findIndex((s) => s.id === step.id)
    const messages = `${count} message${count === 1 ? "" : "s"}`
    const choice = await dialog.select<"cut" | "files">({
      title: `Cut from "${oneLine(step.text, 40)}" onward?`,
      options: [
        {
          title: `Cut ${messages}`,
          value: "cut",
          description: "With their replies. Other branches keep their own copies.",
        },
        {
          title: `Cut ${messages} and undo file changes`,
          value: "files",
          description: "Also roll back files the model edited from here on.",
        },
      ],
    })
    if (!choice) return
    const { revert } = context.client.session
    await change("Cut failed", async () => {
      try {
        await revert.stage({ sessionID, messageID: step.id, files: choice === "files" })
        await revert.commit({ sessionID })
      } catch (error) {
        await revert.clear({ sessionID }).catch(() => undefined)
        throw error
      }
    })
  }

  /**
   * Deletes a branch that has no messages of its own, such as a fork made with
   * OpenCode's own fork. Apart from compactions, all it holds are copies its
   * source still shows.
   */
  const deleteEmpty = async (now: Tree, session: SessionInfo) => {
    if (session.id === now.currentID) {
      toast.show({ message: "You're in that branch. Move to another one first." })
      return
    }
    if (await busy(session.id)) return
    const ok = await dialog.confirm({
      title: `Delete "${oneLine(session.title ?? "Untitled", 40)}"?`,
      message: now.members.get(session.id)?.own.length
        ? "This branch has no messages of its own, only its compaction summary, which is deleted with it."
        : "This branch has no messages of its own. Everything in it is still in the branch it came from.",
      label: { confirm: "Delete" },
    })
    if (!ok) return
    await change("Delete failed", async () => {
      await context.client.session.remove({ sessionID: session.id })
      context.ui.tabs.close(session.id)
    })
  }

  const uncompact = async (owner: SessionInfo, step: Step) => {
    if (await busy(owner.id)) return
    const ok = await dialog.confirm({
      title: "Remove this compaction?",
      message: "The model gets the full messages again instead of the summary, so the context grows back.",
      label: { confirm: "Remove" },
    })
    if (ok) await change("Removing failed", () => removeCompaction(context, owner.id, step.id))
  }

  /** Ctrl+D: removes what the row stands for. */
  const cut = async (target: Selected) => {
    const now = tree()
    if (!now || !target) return
    const { owner } = target
    if (target.kind === "session") return deleteEmpty(now, owner)
    const { step } = target
    if (step.kind === "message") return cutMessages(now, owner, step)
    if (step.running) return stopCompaction(context, owner)
    if (step.saved) return uncompact(owner, step)
    // One of OpenCode's own compactions can't be removed, but a branch that is
    // nothing else can.
    if (owner.fork && ownMessages(now, owner.id).length === 0) return deleteEmpty(now, owner)
    toast.show({ message: "Select one of your messages to cut from." })
  }

  /**
   * C: compacts up to the selected message. On your path, that happens in the
   * branch you're in, also when the message is shared with another branch.
   */
  const compact = async (target: Selected) => {
    const now = tree()
    if (!now) return
    if (target?.kind !== "step" || target.step.kind !== "message") {
      toast.show({ message: "Select the last message that should go into the summary." })
      return
    }
    const { owner, step } = target
    const onPath = currentPath(now).some((s) => s.id === step.id)
    await compactUpTo(context, onPath ? now.members.get(now.currentID)!.session : owner, step)
  }

  /** Shift+L: sets or removes the label of a message. */
  const editLabel = async (target: Selected) => {
    if (target?.kind !== "step" || target.step.kind !== "message") {
      toast.show({ message: "Labels go on messages. Select one of your messages." })
      return
    }
    const { owner, step } = target
    const current = labelsOf(owner)[step.id] ?? ""
    const value = await dialog.prompt({
      title: "Label",
      description: "Leave empty to remove the label.",
      placeholder: "e.g. decided on JWT",
      value: current,
    })
    if (value === undefined || value.trim() === current) return
    await change("Label failed", () => setLabel(context, owner.id, step.id, value.trim()))
  }

  /** Ctrl+R: renames the session the row belongs to. */
  const rename = async (target: Selected) => {
    if (target && (await renameSession(context, target.owner))) await reload()
  }

  return { open, cut, compact, editLabel, rename }
}
