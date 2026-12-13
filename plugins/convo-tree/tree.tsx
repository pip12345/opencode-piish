/**
 * /tree: one conversation with all of its forks, drawn pi style as a tree of
 * user messages (see messageTree). Unbranched stretches read as a straight
 * column, and the path from the first message to the current session is
 * highlighted while other branches are muted.
 */
import { usePlugin } from "@opencode/plugin/tui"
import type { Destination } from "@opencode/plugin/tui/context"
import type { SessionInfo } from "@opencode/client"
import { createMemo, createSignal, Match, Switch } from "solid-js"
import { branch, renameSession, switchBranch } from "./actions"
import { oneLine, timeAgo, TreeList, type Segment, type TreeNode } from "./list"
import {
  loadMessages,
  loadSessions,
  memberMessages,
  messageTree,
  pathTo,
  rootOf,
  type MemberMessages,
  type TreeItem,
  type UserMessage,
} from "./sessions"

type Loaded = { readonly root: SessionInfo; readonly members: ReadonlyMap<string, MemberMessages> }

type Target =
  | { readonly kind: "session"; readonly session: SessionInfo }
  | { readonly kind: "message"; readonly owner: SessionInfo; readonly message: UserMessage }

export function TreeView(props: { readonly sessionID: string; readonly back: Destination }) {
  const context = usePlugin()
  const [state, setState] = createSignal<Loaded | { error: string } | undefined>()
  const [collapsed, setCollapsed] = createSignal<Set<string>>(new Set())

  const load = async () => {
    try {
      const sessions = await loadSessions(context.client)
      const byID = new Map(sessions.map((s) => [s.id, s]))
      const current = byID.get(props.sessionID)
      if (!current) throw new Error("This session is not a top-level conversation.")
      const root = rootOf(current, byID)
      const family = sessions.filter((s) => rootOf(s, byID).id === root.id)
      const members = new Map<string, MemberMessages>()
      await Promise.all(
        family.map(async (session) => {
          members.set(session.id, memberMessages(session, await loadMessages(context.client, session.id)))
        }),
      )
      setState({ root, members })
    } catch (error) {
      setState({ error: error instanceof Error ? error.message : String(error) })
    }
  }
  void load()

  const loaded = () => {
    const value = state()
    return value && "root" in value ? value : undefined
  }
  const error = () => {
    const value = state()
    return value && "error" in value ? value.error : undefined
  }

  const currentPath = createMemo(() => {
    const value = loaded()
    return value ? pathTo(props.sessionID, value.members) : []
  })

  const model = createMemo(() => {
    const value = loaded()
    const targets = new Map<string, Target>()
    if (!value) return { roots: [] as TreeNode[], targets }
    const onPath = new Set(currentPath().map((u) => u.id))
    const here = hereKey()

    // The row for where you are starts with a green dot, so it's found by
    // scanning the left edge like the rest of the tree.
    const hereDot: Segment = { text: "● ", tone: "here", bold: true }

    const toNode = (item: TreeItem): TreeNode => {
      if (item.kind === "empty") {
        const key = `s:${item.session.id}`
        targets.set(key, { kind: "session", session: item.session })
        return {
          key,
          label: [
            ...(key === here ? [hereDot] : []),
            { text: `⑂ ${oneLine(item.session.title ?? "Untitled", 40)}`, tone: "branch", bold: true },
            { text: "  no messages yet", tone: "muted" },
          ],
          meta: [{ text: timeAgo(item.session.time.created), tone: "muted" }],
        }
      }
      const key = `m:${item.owner.id}:${item.message.id}`
      targets.set(key, { kind: "message", owner: item.owner, message: item.message })
      // Your path reads bright with an accent marker. Other branches are
      // dimmed so the path stands out without a wall of accent color.
      const path = onPath.has(item.message.id)
      const isHere = key === here
      return {
        key,
        label: [
          ...(isHere ? [hereDot] : []),
          // A fork's name is shown where its branch begins.
          ...(item.forkStart
            ? [
                { text: `⑂ ${oneLine(item.owner.title ?? "Untitled", 30)}`, tone: "branch", bold: true } as const,
                { text: "  ", tone: "line" } as const,
              ]
            : []),
          // The dot replaces the › marker on the row where you are.
          ...(isHere ? [] : [{ text: "› ", tone: path ? "accent" : "line" } as const]),
          { text: oneLine(item.message.text) || "(attachment only)", tone: path ? "base" : "muted" },
        ],
        children: item.children.map(toNode),
      }
    }
    return { roots: messageTree(value.members).map(toNode), targets }
  })

  /**
   * The row for the current session: its last message, or the session itself
   * when it is a fork with no messages of its own yet.
   */
  const hereKey = () => {
    const value = loaded()
    const own = value?.members.get(props.sessionID)?.users ?? []
    const last = own.at(-1)
    return last ? `m:${props.sessionID}:${last.id}` : `s:${props.sessionID}`
  }

  const openBranchDialog = async (owner: SessionInfo, message: UserMessage) => {
    const value = loaded()
    if (!value) return
    // Branching after a message keeps that message and its whole reply. The
    // fork API copies history before a given message, so the fork is cut at
    // the owner's next user message, or copies everything when there is none.
    const users = value.members.get(owner.id)?.users ?? []
    const before = users[users.findIndex((u) => u.id === message.id) + 1]?.id

    // The summary covers the current session's path from where it stops
    // sharing history with the new branch.
    const current = currentPath()
    const kept = pathTo(owner.id, value.members, before)
    let shared = 0
    while (shared < current.length && shared < kept.length && current[shared].id === kept[shared].id) shared++
    const start = current[shared]

    type Choice = "plain" | "summary" | "focus"
    const choice = await context.ui.dialog.select<Choice>({
      title: `Branch after: ${oneLine(message.text, 50)}`,
      options: [
        {
          title: "Branch here",
          value: "plain",
          description: "New fork that keeps this message, its reply and everything before it.",
        },
        ...(start
          ? [
              {
                title: "Branch here with summary",
                value: "summary" as const,
                description: `Also carry over a summary of the current branch from "${oneLine(start.text, 40)}".`,
              },
              {
                title: "Branch with summary, custom focus",
                value: "focus" as const,
                description: "Same, and tell the summary what to focus on.",
              },
            ]
          : []),
      ],
    })
    if (!choice) return
    let focus: string | undefined
    if (choice === "focus") {
      focus = (await context.ui.dialog.prompt({ title: "Summary focus", placeholder: "What should the summary keep?" }))?.trim()
      if (focus === undefined) return
    }
    await branch(context, {
      fromID: props.sessionID,
      owner,
      before,
      summary: choice === "plain" || !start ? undefined : { sessionID: props.sessionID, start, focus: focus || undefined },
    })
  }

  const sessionOf = (target: Target) => (target.kind === "session" ? target.session : target.owner)

  // Enter always goes somewhere and never changes anything. Branching has
  // its own key, so the two can't be confused.
  const open = (node: TreeNode) => {
    const target = model().targets.get(node.key)
    if (target) switchBranch(context, props.sessionID, sessionOf(target).id)
  }

  const status = (node: TreeNode | undefined) => {
    const target = node ? model().targets.get(node.key) : undefined
    if (!target) return ""
    const session = sessionOf(target)
    const name = `"${oneLine(session.title ?? "Untitled", 40)}"`
    const here = session.id === props.sessionID
    if (target.kind === "session") {
      return `Empty branch ${name}${here ? " (you are here)" : ""} · enter: open it · r: rename it`
    }
    return `In ${name} · enter: ${here ? "stay here" : "open that session"} · b: branch after this message · r: rename the session`
  }

  return (
    <Switch>
      <Match when={error()}>
        {(message: () => string) => (
          <box paddingLeft={2} paddingTop={1}>
            <text>
              <span style={{ fg: context.theme.text.feedback.error.base }}>{`Could not load the tree: ${message()}`}</span>
            </text>
          </box>
        )}
      </Match>
      <Match when={loaded()}>
        <TreeList
          title={[
            { text: "Tree", tone: "accent", bold: true },
            { text: "  ", tone: "line" },
            { text: oneLine(loaded()?.root.title ?? "Untitled", 80), tone: "base" },
          ]}
          hints={[
            ["↑↓", "move"],
            ["←→", "fold"],
            ["enter", "go to"],
            ["b", "branch"],
            ["r", "rename"],
            ["esc", "back"],
          ]}
          roots={model().roots}
          linear
          collapsed={collapsed()}
          onCollapsedChange={setCollapsed}
          initialKey={hereKey()}
          onOpen={open}
          onBack={() => context.ui.router.navigate(props.back)}
          status={status}
          commands={(selected) => [
            {
              bind: "b",
              run: () => {
                const target = selected ? model().targets.get(selected.key) : undefined
                if (target?.kind === "message") void openBranchDialog(target.owner, target.message)
                else context.ui.toast.show({ message: "Select one of your messages (›) to branch after it." })
              },
            },
            {
              bind: "r",
              run: async () => {
                const target = selected ? model().targets.get(selected.key) : undefined
                const session = target?.kind === "session" ? target.session : target?.owner
                if (session && (await renameSession(context, session))) void load()
              },
            },
          ]}
        />
      </Match>
      <Match when={true}>
        <box paddingLeft={2} paddingTop={1}>
          <text>
            <span style={{ fg: context.theme.text.muted }}>Loading tree…</span>
          </text>
        </box>
      </Match>
    </Switch>
  )
}
