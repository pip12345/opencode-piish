/** What the keys in /resume do to conversations and groups. Each action shows its own errors. */
import type { Context } from "@opencode/plugin/tui/context"
import { renameSession } from "./actions"
import { isWorking } from "./activity"
import { errorMessage } from "./errors"
import { cleanPath, groupOf, isInside, setGroup } from "./groups"
import { oneLine } from "./list"
import { allGroups } from "./resume-rows"
import { isFavorite, setFavorite, type Family } from "./sessions"

const NEW = { new: true } as const
const NONE = { none: true } as const

/** `families` gives every conversation as it is now. `reload` loads the list again after a change. */
export function resumeActions(context: Context, families: () => readonly Family[], reload: () => Promise<void>) {
  const { toast, dialog } = context.ui

  /** Runs a change and loads the list again. Shows a message with `title` if it fails. */
  const change = async (title: string, work: () => Promise<unknown>) => {
    try {
      await work()
    } catch (error) {
      toast.show({ title, message: errorMessage(error), variant: "error" })
    }
    await reload()
  }

  /** Ctrl+F: makes the conversation a favorite, or stops it being one. */
  const toggleFavorite = (family: Family) =>
    change("Changing the favorite failed", () => setFavorite(context.client, family, !isFavorite(family)))

  /** Asks for a group. Returns "" for no group, and undefined when you cancel. */
  const askGroup = async (family: Family): Promise<string | undefined> => {
    const current = groupOf(family.root)
    const choice = await dialog.select<string | typeof NEW | typeof NONE>({
      title: `Group for "${oneLine(family.root.title ?? "Untitled", 40)}"`,
      placeholder: "Search groups",
      current: current || undefined,
      options: [
        ...allGroups(families()).map((name) => ({ title: name, value: name })),
        { title: "New group…", value: NEW, description: "Name a new group" },
        ...(current ? [{ title: "No group", value: NONE, description: "Keep it out of groups" }] : []),
      ],
    })
    if (choice === undefined || typeof choice === "string") return choice
    if (choice === NONE) return ""
    const name = await dialog.prompt({ title: "New group", placeholder: "e.g. Linux desktop, or Gaming/Minecraft" })
    return cleanPath(name ?? "") || undefined
  }

  /** Ctrl+G: puts the conversation in an existing group, a new one, or none. */
  const chooseGroup = async (family: Family) => {
    const group = await askGroup(family)
    if (group === undefined || group === (groupOf(family.root) ?? "")) return
    await change("Changing the group failed", () => setGroup(context, family.root.id, group, { placed: true }))
  }

  /** Ctrl+R on a group: renames it everywhere it's used. Its subgroups come along. */
  const renameGroup = async (path: string) => {
    const next = cleanPath((await dialog.prompt({ title: "Rename group", value: path })) ?? "")
    if (!next || next === path) return
    const inside = families().filter((f) => isInside(groupOf(f.root) ?? "", path))
    await change("Renaming the group failed", () =>
      Promise.all(inside.map((f) => setGroup(context, f.root.id, next + groupOf(f.root)!.slice(path.length)))),
    )
  }

  /** Ctrl+R on a conversation. */
  const rename = async (family: Family) => {
    if (await renameSession(context, family.root)) await reload()
  }

  /**
   * Ctrl+D: archives or deletes a conversation with all of its branches.
   * Archiving hides the sessions, and they can be restored. Deleting can't be
   * undone, so it's the second choice. `onRemoved` runs before the list is
   * loaded again.
   */
  const remove = async (family: Family, onRemoved: (sessionIDs: readonly string[]) => void) => {
    const ids = family.members.map((s) => s.id)
    const working = await Promise.all(ids.map((id) => isWorking(context, id)))
    if (working.some(Boolean)) {
      toast.show({ message: "This conversation is still working. Stop it first.", variant: "error" })
      return
    }
    const sessions = ids.length === 1 ? "its session" : `all ${ids.length} of its sessions (every branch)`
    const choice = await dialog.select<"archive" | "delete">({
      title: `Remove "${oneLine(family.root.title ?? "Untitled", 40)}"?`,
      options: [
        { title: "Archive", value: "archive", description: `Hides ${sessions}. Can be restored.` },
        { title: "Delete permanently", value: "delete", description: `Deletes ${sessions}. Can't be undone.` },
      ],
    })
    if (!choice) return
    const { session } = context.client
    await change("Removing failed", async () => {
      await Promise.all(
        ids.map((sessionID) =>
          choice === "archive" ? session.update({ sessionID, archived: true }) : session.remove({ sessionID }),
        ),
      )
      for (const id of ids) context.ui.tabs.close(id)
      onRemoved(ids)
    })
  }

  return { toggleFavorite, chooseGroup, renameGroup, rename, remove }
}
