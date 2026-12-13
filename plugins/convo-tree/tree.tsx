/**
 * /tree: one conversation with all of its forks. Each session lists its own
 * user messages, and each fork hangs under the message it branched after.
 * Messages on the current session's path are shown normally, others muted.
 */
import { usePlugin } from "@opencode/plugin/tui"
import type { Destination } from "@opencode/plugin/tui/context"
import type { SessionInfo } from "@opencode/client"
import { createMemo, createSignal, Match, Switch } from "solid-js"
import { branch, renameSession } from "./actions"
import { oneLine, timeAgo, TreeList, type TreeNode } from "./list"
import {
  forkAnchor,
  loadSessions,
  memberMessages,
  pathTo,
  rootOf,
  type MemberMessages,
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
          await context.data.session.message.sync(session.id)
          members.set(session.id, memberMessages(session, context.data.session.message.list(session.id)))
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

    // Forks of each session, keyed by the user message they branch after.
    // The `undefined` key holds forks that keep none of the session's own
    // messages; they are listed right under the session.
    const forksOf = new Map<string, Map<string | undefined, SessionInfo[]>>()
    for (const member of value.members.values()) {
      const sourceID = member.session.fork?.sessionID
      const source = sourceID ? value.members.get(sourceID) : undefined
      if (!source) continue
      const anchors = forksOf.get(source.session.id) ?? new Map<string | undefined, SessionInfo[]>()
      const anchor = forkAnchor(source, member.session)
      anchors.set(anchor, [...(anchors.get(anchor) ?? []), member.session])
      forksOf.set(source.session.id, anchors)
    }

    const sessionNode = (session: SessionInfo): TreeNode => {
      const member = value.members.get(session.id)!
      const anchors = forksOf.get(session.id)
      const forksAt = (anchor: string | undefined) =>
        (anchors?.get(anchor) ?? []).sort((a, b) => a.time.created - b.time.created).map(sessionNode)
      const key = `s:${session.id}`
      targets.set(key, { kind: "session", session })
      const here = session.id === props.sessionID
      return {
        key,
        label: `${session.fork ? "⑂ " : ""}${oneLine(session.title ?? "Untitled")}`,
        meta: `${here ? "● here · " : ""}${timeAgo(Math.max(session.time.updated, session.time.viewed ?? 0))}`,
        tone: here ? "accent" : "base",
        children: [
          ...forksAt(undefined),
          ...member.users.map((message): TreeNode => {
            const messageKey = `m:${session.id}:${message.id}`
            targets.set(messageKey, { kind: "message", owner: session, message })
            return {
              key: messageKey,
              label: `› ${oneLine(message.text) || "(attachment only)"}`,
              tone: onPath.has(message.id) ? "base" : "muted",
              children: forksAt(message.id),
            }
          }),
        ],
      }
    }
    return { roots: [sessionNode(value.root)], targets }
  })

  const initialKey = () => {
    const last = currentPath().at(-1)
    return last ? `m:${last.sessionID}:${last.id}` : `s:${props.sessionID}`
  }

  const openBranchDialog = async (owner: SessionInfo, message: UserMessage) => {
    const value = loaded()
    if (!value) return
    // The summary covers the current session's path from where it stops
    // sharing history with the new branch.
    const current = currentPath()
    const kept = pathTo(owner.id, value.members, message.id)
    let shared = 0
    while (shared < current.length && shared < kept.length && current[shared].id === kept[shared].id) shared++
    const start = current[shared]

    type Choice = "plain" | "summary" | "focus"
    const choice = await context.ui.dialog.select<Choice>({
      title: `Branch before: ${oneLine(message.text, 50)}`,
      options: [
        { title: "Branch here", value: "plain", description: "New fork that keeps everything before this message." },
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
      owner,
      message,
      summary: choice === "plain" || !start ? undefined : { sessionID: props.sessionID, start, focus: focus || undefined },
    })
  }

  const open = (node: TreeNode) => {
    const target = model().targets.get(node.key)
    if (!target) return
    if (target.kind === "session") context.ui.router.navigate({ type: "session", sessionID: target.session.id })
    else void openBranchDialog(target.owner, target.message)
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
          title={`Tree · ${oneLine(loaded()?.root.title ?? "Untitled", 80)}`}
          hints="↑↓/jk move · ←→/hl fold · enter open session / branch from message · r rename · esc back"
          roots={model().roots}
          collapsed={collapsed()}
          onCollapsedChange={setCollapsed}
          initialKey={initialKey()}
          onOpen={open}
          onBack={() => context.ui.router.navigate(props.back)}
          commands={(selected) => [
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
