/** What the keys in /tree do. Each action works on the selected row and shows its own errors. */
import type { Context } from "@opencode/plugin/tui/context"
import type { SessionInfo } from "@opencode/client"
import { moveTo, renameSession, type MoveRequest } from "./actions"
import { isWorking } from "./activity"
import { messagesIn, type Place, type Step } from "./chat"
import { compactUpTo, isAnyBusy, removeCompaction, stopCompaction } from "./compact"
import { errorMessage } from "./errors"
import { setLabel } from "./labels"
import { oneLine } from "./list"
import { currentPath, ownMessages, type Row, type Tree } from "./tree-rows"

type Selected = Row | undefined

const nameOf = (branch: SessionInfo) => oneLine(branch.title ?? "Untitled", 30)

/** `tree` gives the tree as it is now. `reload` loads it again after a change. */
export function treeActions(context: Context, tree: () => Tree | undefined, reload: () => Promise<void>) {
  const { toast, dialog } = context.ui

  /** Runs a change and loads the tree again. Shows a message with `failed` as its title if that fails. */
  const change = async (failed: string, work: () => Promise<unknown>): Promise<void> => {
    try {
      await work()
    } catch (error) {
      toast.show({ title: failed, message: errorMessage(error), variant: "error" })
      return
    }
    await reload()
  }

  /** Whether a branch is busy, in which case it can't be changed. Says so. */
  const refuseBusy = async (branch: SessionInfo): Promise<boolean> => {
    if (!(await isAnyBusy(context, [branch]))) return false
    toast.show({ message: `"${nameOf(branch)}" is still working. Stop it first.`, variant: "error" })
    return true
  }

  /**
   * Every change that takes something away from a branch goes through here. It
   * asks first, and checks again after that whether the branch is busy,
   * because the question can stay open for a while.
   */
  const changeBranch = async <T,>(
    branch: SessionInfo,
    { failed, ask, work }: {
      readonly failed: string
      readonly ask: () => Promise<T | undefined>
      readonly work: (answer: T) => Promise<unknown>
    },
  ): Promise<void> => {
    if (await refuseBusy(branch)) return
    const answer = await ask()
    if (!answer || (await refuseBusy(branch))) return
    await change(failed, () => work(answer))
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
  const open = async (row: Selected) => {
    const now = tree()
    if (row?.target.kind === "running") {
      toast.show({ message: "The summary is still being written. You can go here once it's done." })
      return
    }
    const move = row?.move?.()
    if (!now || !move) return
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
   * Cuts a message and everything after it from a branch, with OpenCode's
   * revert. Other branches keep their own copies of what was cut, and the tree
   * then shows those copies as theirs (see Member in chat.ts). Optionally also
   * rolls back the files the model edited from that message on.
   */
  const cutMessages = (now: Tree, { branch, step }: Place) => {
    const steps = now.members.get(branch.id)!.steps
    const count = messagesIn(steps.slice(steps.indexOf(step))).length
    const messages = `${count} message${count === 1 ? "" : "s"}`
    const { revert } = context.client.session
    const sessionID = branch.id
    return changeBranch(branch, {
      failed: "Cut failed",
      ask: () =>
        dialog.select<"cut" | "files">({
          title: `Cut "${nameOf(branch)}" from "${oneLine(step.text, 30)}" onward?`,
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
        }),
      work: async (choice) => {
        try {
          await revert.stage({ sessionID, messageID: step.id, files: choice === "files" })
          await revert.commit({ sessionID })
        } catch (error) {
          await revert.clear({ sessionID }).catch(() => undefined)
          throw error
        }
      },
    })
  }

  /**
   * Deletes a branch that has no messages of its own, such as a fork made with
   * OpenCode's own fork. Apart from compactions, all it holds are copies its
   * source still shows.
   */
  const deleteEmpty = async (now: Tree, branch: SessionInfo) => {
    if (branch.id === now.currentID) {
      toast.show({ message: "You're in that branch. Move to another one first." })
      return
    }
    await changeBranch(branch, {
      failed: "Delete failed",
      ask: () =>
        dialog.confirm({
          title: `Delete "${nameOf(branch)}"?`,
          message: now.members.get(branch.id)?.own.length
            ? "This branch has no messages of its own, only its compaction summary, which is deleted with it."
            : "This branch has no messages of its own. Everything in it is still in the branch it came from.",
          label: { confirm: "Delete" },
        }),
      work: async () => {
        await context.client.session.remove({ sessionID: branch.id })
        context.ui.tabs.close(branch.id)
      },
    })
  }

  const uncompact = (place: Place) =>
    changeBranch(place.branch, {
      failed: "Removing failed",
      ask: () =>
        dialog.confirm({
          title: `Remove this compaction from "${nameOf(place.branch)}"?`,
          message: "The model gets the full messages there again instead of the summary, so the context grows back.",
          label: { confirm: "Remove" },
        }),
      work: () => removeCompaction(context, place),
    })

  /** Ctrl+D: removes what the row stands for. */
  const cut = async (row: Selected) => {
    const now = tree()
    if (!now || !row) return
    const { target } = row
    const { branch } = target
    if (target.kind === "session") return deleteEmpty(now, branch)
    if (target.kind === "running") return stopCompaction(context, branch)
    const { step } = target
    if (step.kind === "message") return cutMessages(now, target)
    if (step.saved) return uncompact(target)
    // One of OpenCode's own compactions can't be removed, but a branch that is
    // nothing else can.
    const isOwn = now.members.get(branch.id)?.own.includes(step)
    if (branch.fork && isOwn && ownMessages(now, branch.id).length === 0) return deleteEmpty(now, branch)
    toast.show({ message: "Select one of your messages to cut from." })
  }

  /** C: compacts the branch up to the selected message. */
  const compact = async (row: Selected) => {
    if (row?.target.kind !== "step" || row.target.step.kind !== "message") {
      toast.show({ message: "Select the last message that should go into the summary." })
      return
    }
    await compactUpTo(context, row.target)
  }

  /** Shift+L: sets or removes the label of a message. */
  const editLabel = async (row: Selected) => {
    if (!row?.label) {
      toast.show({ message: "Labels go on messages. Select one of your messages." })
      return
    }
    const { sessionID, messageID, text } = row.label
    const value = await dialog.prompt({
      title: "Label",
      description: "Leave empty to remove the label.",
      placeholder: "e.g. decided on JWT",
      value: text,
    })
    if (value === undefined || value.trim() === text) return
    await change("Label failed", () => setLabel(context, sessionID, messageID, value.trim()))
  }

  /** Ctrl+R: renames the branch. */
  const rename = async (row: Selected) => {
    if (row && (await renameSession(context, row.target.branch))) await reload()
  }

  return { open, cut, compact, editLabel, rename }
}
