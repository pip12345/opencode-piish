/**
 * /tree: one conversation with all of its forks, drawn pi style as a tree of
 * user messages. Unbranched stretches read as a straight column, and the path
 * from the first message to the current session is highlighted while other
 * branches are muted. Each message is a node on the tree's lines (○, or ⑂
 * where a branch starts), compactions are ◇ nodes, and messages can carry
 * labels. Like pi, typing filters the tree to messages whose text or label
 * contains every typed word. A branch that is working, or finished while you
 * were elsewhere, says so on its last message.
 *
 * How sessions become a tree is in chat.ts, what each row shows in
 * tree-rows.ts, and what the keys do in tree-actions.ts.
 */
import { usePlugin } from "@opencode/plugin/tui"
import type { Destination } from "@opencode/plugin/tui/context"
import { createMemo, createSignal, Match, onCleanup, Switch } from "solid-js"
import { createActivity } from "./activity"
import { messagesIn } from "./chat"
import { errorMessage } from "./errors"
import { oneLine, TreeList, type TreeNode } from "./list"
import { Notice } from "./notice"
import { isPending, isScratch, removeOldScratch, settlePending } from "./pending"
import { loadFamily, loadSessions, rootOf } from "./sessions"
import { treeActions } from "./tree-actions"
import { hereKey, searchRows, statusOf, treeRows, type Tree } from "./tree-rows"

/** Letters that are commands, as in pi, so they aren't typed into the search. */
const COMMAND_LETTERS = ["L", "C"]

export function TreeView(props: { readonly sessionID: string; readonly back: Destination }) {
  const context = usePlugin()
  const [tree, setTree] = createSignal<Tree>()
  const [error, setError] = createSignal<string>()
  const [collapsed, setCollapsed] = createSignal<Set<string>>(new Set())
  const [query, setQuery] = createSignal("")
  const words = createMemo(() => query().toLowerCase().split(/\s+/).filter(Boolean))
  const activity = createActivity(context)

  const load = async () => {
    try {
      const sessions = await loadSessions(context.client)
      const byID = new Map(sessions.map((s) => [s.id, s]))
      const current = byID.get(props.sessionID)
      if (!current) throw new Error("This session is not a top-level conversation.")
      const root = rootOf(current, byID)
      const all = sessions.filter((s) => rootOf(s, byID).id === root.id)
      for (const session of all) if (isScratch(session)) void removeOldScratch(context, session)
      const family = all.filter((s) => !isScratch(s))
      const members = await loadFamily(context.client, family)
      // Pending branches left behind without a message (for example when the
      // TUI closed before they could be cleaned up) are removed here.
      for (const session of family) {
        if (session.id === props.sessionID || !isPending(session)) continue
        if (messagesIn(members.get(session.id)?.own ?? []).length > 0) continue
        members.delete(session.id)
        void settlePending(context, session.id)
      }
      activity.track(family)
      setError(undefined)
      setTree({ root, members, currentID: props.sessionID })
    } catch (reason) {
      setError(errorMessage(reason))
    }
  }
  void load()

  // A compaction can finish long after its key was pressed, also when /tree
  // was closed and opened again meanwhile. It is saved in a session's metadata.
  onCleanup(
    context.data.on("session.metadata.updated", (event) => {
      if (tree()?.members.has(event.data.sessionID)) void load()
    }),
  )

  const all = createMemo(() => {
    const value = tree()
    return value ? treeRows(value, activity.of) : { roots: [], rows: new Map() as ReturnType<typeof treeRows>["rows"] }
  })
  const shown = createMemo(() =>
    words().length > 0 ? searchRows(all().roots, all().rows, words()) : { roots: all().roots, matches: 0 },
  )
  const rowOf = (node: TreeNode | undefined) => (node ? all().rows.get(node.key) : undefined)
  const targetOf = (node: TreeNode | undefined) => rowOf(node)?.target
  const actions = treeActions(context, tree, load)

  const status = (node: TreeNode | undefined) => {
    if (words().length > 0 && shown().matches === 0) return `No messages match "${query()}"`
    const value = tree()
    const row = rowOf(node)
    return value && row ? statusOf(value, row) : ""
  }

  return (
    <Switch fallback={<Notice text="Loading tree…" />}>
      <Match when={error()}>
        {(message: () => string) => <Notice error text={`Could not load the tree: ${message()}`} />}
      </Match>
      <Match when={tree()}>
        {(value: () => Tree) => (
          <TreeList
            title={[
              { text: "Tree", tone: "accent", bold: true },
              { text: "  ", tone: "line" },
              { text: oneLine(value().root.title ?? "Untitled", 60), tone: "base" },
              ...(query()
                ? [
                    { text: "   search: ", tone: "muted" } as const,
                    { text: query(), tone: "accent", bold: true } as const,
                    { text: `  ${shown().matches} match${shown().matches === 1 ? "" : "es"}`, tone: "muted" } as const,
                  ]
                : []),
            ]}
            hints={[
              ["↑↓", "move"],
              ["←→", "fold"],
              ["enter", "go here"],
              ["type", "search"],
              ["L", "label"],
              ["ctrl+r", "rename"],
              ["C", "compact up to here"],
              ["ctrl+d", "cut / delete"],
              ["esc", query() ? "clear search" : "back"],
            ]}
            roots={shown().roots}
            linear
            // Folds are ignored while searching, so every match is visible.
            collapsed={query() ? new Set<string>() : collapsed()}
            onCollapsedChange={setCollapsed}
            initialKey={hereKey(value())}
            onOpen={(node) => void actions.open(targetOf(node))}
            onBack={() => (query() ? setQuery("") : context.ui.router.navigate(props.back))}
            status={status}
            search={{
              onType: (text) => {
                if (!COMMAND_LETTERS.includes(text)) setQuery(query() + text)
              },
              onBackspace: () => setQuery(query().slice(0, -1)),
            }}
            commands={(selected) => [
              { bind: "shift+l", run: () => void actions.editLabel(targetOf(selected)) },
              { bind: "shift+c", run: () => void actions.compact(targetOf(selected)) },
              { bind: "ctrl+d", run: () => void actions.cut(targetOf(selected)) },
              { bind: "ctrl+r", run: () => void actions.rename(targetOf(selected)) },
            ]}
          />
        )}
      </Match>
    </Switch>
  )
}
