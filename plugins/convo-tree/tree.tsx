/**
 * /tree: one conversation with all of its forks, drawn pi style as a tree of
 * user messages (see messageTree). Unbranched stretches read as a straight
 * column, and the path from the first message to the current session is
 * highlighted while other branches are muted. Each message is a node on the
 * tree's lines (○, or ⑂ where a branch starts), compactions are ◇ nodes, and
 * messages can carry labels. Like pi, typing filters the tree to
 * messages whose text or label contains every typed word. A branch that is
 * working, or finished while you were elsewhere, says so on its last message.
 * Ctrl+D cuts a branch from a message onward.
 */
import { usePlugin } from "@opencode/plugin/tui"
import type { Destination } from "@opencode/plugin/tui/context"
import type { SessionInfo } from "@opencode/client"
import { createMemo, createSignal, Match, Switch } from "solid-js"
import { ACTIVITY_META, ACTIVITY_STATUS, createActivity, isWorking, type Activity } from "./activity"
import { moveTo, renameSession, errorMessage, type Destination as MoveDestination, type MoveRequest } from "./actions"
import { oneLine, timeAgo, TreeList, type Segment, type TreeNode } from "./list"
import { branchTitle, isPending, isUnnamed, settlePending } from "./pending"
import {
  linkFamily,
  loadedMember,
  loadMessages,
  loadSessions,
  messageTree,
  pathTo,
  rootOf,
  type LoadedMember,
  type MemberMessages,
  type TreeItem,
  type UserMessage,
} from "./sessions"

/**
 * Session metadata key for message labels: a map from message ID to label,
 * kept on the session that owns the message.
 */
const LABELS_KEY = "piish.convo-tree.labels"

type Labels = Readonly<Record<string, string>>

const labelsOf = (session: SessionInfo): Labels => {
  const value = session.metadata?.[LABELS_KEY]
  return value && typeof value === "object" ? (value as Labels) : {}
}

type Loaded = { readonly root: SessionInfo; readonly members: ReadonlyMap<string, MemberMessages> }

type Target =
  | { readonly kind: "session"; readonly session: SessionInfo }
  | { readonly kind: "message"; readonly owner: SessionInfo; readonly message: UserMessage }

type Row = {
  readonly target?: Target
  /** Lowercased message text and label, for search. */
  readonly searchText?: string
  readonly compaction?: boolean
  /** Set on a branch's last message: whether that branch is working or has news. */
  readonly activity?: Activity
}

export function TreeView(props: { readonly sessionID: string; readonly back: Destination }) {
  const context = usePlugin()
  const [state, setState] = createSignal<Loaded | { error: string } | undefined>()
  const [collapsed, setCollapsed] = createSignal<Set<string>>(new Set())
  const [query, setQuery] = createSignal("")
  const tokens = createMemo(() => query().toLowerCase().split(/\s+/).filter(Boolean))
  const activity = createActivity(context)

  const load = async () => {
    try {
      const sessions = await loadSessions(context.client)
      const byID = new Map(sessions.map((s) => [s.id, s]))
      const current = byID.get(props.sessionID)
      if (!current) throw new Error("This session is not a top-level conversation.")
      const root = rootOf(current, byID)
      const family = sessions.filter((s) => rootOf(s, byID).id === root.id)
      const raw = new Map<string, LoadedMember>()
      await Promise.all(
        family.map(async (session) => {
          raw.set(session.id, loadedMember(session, await loadMessages(context.client, session)))
        }),
      )
      const members = linkFamily(raw)
      // Pending branches left behind without a message (for example when the
      // TUI closed before they could be cleaned up) are removed here.
      for (const session of family) {
        if (session.id === props.sessionID || !isPending(session)) continue
        if (members.get(session.id)?.users.length) continue
        members.delete(session.id)
        void settlePending(context, session.id)
      }
      activity.track(family)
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
    const rows = new Map<string, Row>()
    if (!value) return { roots: [] as TreeNode[], rows, matches: 0 }
    const onPath = new Set(currentPath().map((u) => u.id))
    const here = hereKey()

    // The row for where you are gets a green dot as its node, so it's found
    // by scanning the tree's lines.
    const hereDot: Segment = { text: "● ", tone: "here", bold: true }
    const forkNode: Segment = { text: "⑂ ", tone: "branch", bold: true }

    /**
     * A branch's name, shown on its first row next to the ⑂. Left out while
     * the branch is unnamed (it still has the conversation's title, see
     * pending.ts), and when it is named after its first message, which is
     * shown right there.
     */
    const forkName = (owner: SessionInfo, firstMessage: UserMessage | undefined): Segment[] =>
      isUnnamed(owner) || (firstMessage && owner.title === branchTitle(firstMessage.text))
        ? []
        : [
            { text: oneLine(owner.title ?? "Untitled", 30), tone: "branch", bold: true },
            { text: "  ", tone: "line" },
          ]

    const toNode = (item: TreeItem): TreeNode => {
      if (item.kind === "empty") {
        const key = `s:${item.session.id}`
        rows.set(key, { target: { kind: "session", session: item.session } })
        return {
          key,
          node: key === here ? hereDot : undefined,
          label: [
            { text: `⑂ ${oneLine(item.session.title ?? "Untitled", 40)}`, tone: "branch", bold: true },
            { text: "  no messages yet", tone: "muted" },
          ],
          meta: [{ text: timeAgo(item.session.time.created), tone: "muted" }],
        }
      }

      if (item.kind === "compaction") {
        const key = `c:${item.owner.id}:${item.compaction.id}`
        // Going to a compaction means going to the point after the message
        // before it, so it shares that message's target. A branch that is
        // only a compaction (compacted right after moving to an earlier
        // point) has no message, so its compaction row stands for the branch.
        const owner = value.members.get(item.owner.id)
        const target = item.after
          ? ({ kind: "message", owner: item.owner, message: item.after } as const)
          : owner?.users.length === 0
            ? ({ kind: "session", session: item.owner } as const)
            : undefined
        rows.set(key, { target, compaction: true })
        // On your path when the conversation you're in continues past it.
        const nextUser = owner?.users.find((u) => u.created > item.compaction.created)
        const path =
          (!item.after || onPath.has(item.after.id)) &&
          (item.owner.id === props.sessionID || (nextUser !== undefined && onPath.has(nextUser.id)))
        const diamond: Segment = { text: "◇ ", tone: path ? "accent" : "line" }
        // The ◇ is the node unless the row needs the node for ⑂ or ●.
        const node = key === here ? hereDot : item.forkStart ? forkNode : diamond
        return {
          key,
          node,
          label: [
            ...(item.forkStart ? forkName(item.owner, owner?.users[0]) : []),
            ...(node === diamond ? [] : [diamond]),
            { text: "compacted", tone: "muted" },
          ],
          meta: [{ text: timeAgo(item.compaction.created), tone: "muted" }],
          children: item.children.map(toNode),
        }
      }

      const key = `m:${item.owner.id}:${item.message.id}`
      const label = labelsOf(item.owner)[item.message.id]
      const text = oneLine(item.message.text) || "(attachment only)"
      const isTip = value.members.get(item.owner.id)?.users.at(-1)?.id === item.message.id
      const branchActivity = isTip ? activity.of(item.owner.id) : undefined
      rows.set(key, {
        target: { kind: "message", owner: item.owner, message: item.message },
        searchText: `${item.message.text}\n${label ?? ""}`.toLowerCase(),
        activity: branchActivity,
      })
      // Your path reads bright with an accent marker. Other branches are
      // dimmed so the path stands out without a wall of accent color.
      const path = onPath.has(item.message.id)
      const isHere = key === here
      return {
        key,
        node: isHere ? hereDot : item.forkStart ? forkNode : { text: "○ ", tone: path ? "accent" : "line" },
        label: [
          ...(item.forkStart ? forkName(item.owner, item.message) : []),
          ...(label ? [{ text: `[${label}] `, tone: "label", bold: true } as const] : []),
          { text, tone: path ? "base" : "muted" },
        ],
        meta: branchActivity ? [ACTIVITY_META[branchActivity]] : undefined,
        children: item.children.map(toNode),
      }
    }
    // A pending branch with nothing of its own is a position, not a branch
    // yet, so it gets no row. If you're in one, the dot marks the message you
    // moved to instead (see hereKey).
    const shown = new Map(
      [...value.members].filter(
        ([, m]) => !(isPending(m.session) && m.users.length === 0 && m.compactions.length === 0),
      ),
    )
    const roots = messageTree(shown).map(toNode)
    if (tokens().length === 0) return { roots, rows, matches: 0 }

    // While searching, only matching messages are shown. Like pi, a match
    // inside a non-matching stretch moves up to its nearest shown ancestor.
    let matches = 0
    const matchesSearch = (key: string) => {
      const text = rows.get(key)?.searchText
      return text !== undefined && tokens().every((token) => text.includes(token))
    }
    const prune = (nodes: readonly TreeNode[]): TreeNode[] =>
      nodes.flatMap((node) => {
        const children = prune(node.children ?? [])
        if (!matchesSearch(node.key)) return children
        matches++
        return [{ ...node, children }]
      })
    return { roots: prune(roots), rows, matches }
  })

  /**
   * The row for where you are: the current session's last message. In a
   * pending branch without messages, that's the message you moved to (the
   * last one on its path). Any other fork without messages has its own row.
   */
  const hereKey = () => {
    const value = loaded()
    const current = value?.members.get(props.sessionID)
    const own = current?.users ?? []
    const last = own.at(-1)
    if (last) return `m:${props.sessionID}:${last.id}`
    const compaction = current?.compactions.at(-1)
    if (compaction) return `c:${props.sessionID}:${compaction.id}`
    if (current && isPending(current.session)) {
      const point = currentPath().at(-1)
      if (point) return `m:${point.sessionID}:${point.id}`
    }
    return `s:${props.sessionID}`
  }

  const sessionOf = (target: Target) => (target.kind === "session" ? target.session : target.owner)

  /**
   * Where Enter on a row leads, and the path of messages kept there.
   *
   * A message means the point right after it and its reply. If it is the
   * last message of its session, that point is the end of that session. If a
   * branch with no messages yet already starts there, it is reused. Otherwise
   * a new branch is made there (see moveTo). A session row is a branch with
   * no messages yet, and leads to that session.
   */
  const destinationOf = (target: Target): { destination: MoveDestination; kept: UserMessage[] } | undefined => {
    const value = loaded()
    if (!value) return undefined
    const toSession = (sessionID: string) => ({
      destination: { kind: "session" as const, sessionID },
      kept: pathTo(sessionID, value.members),
    })
    if (target.kind === "session") return toSession(target.session.id)
    const owner = value.members.get(target.owner.id)
    if (!owner) return undefined
    const next = owner.users[owner.users.findIndex((u) => u.id === target.message.id) + 1]
    if (!next) return toSession(owner.session.id)
    const empty = [...value.members.values()].find(
      (m) =>
        m.session.fork?.sessionID === owner.session.id &&
        m.users.length === 0 &&
        m.anchor === target.message.id,
    )
    if (empty) return toSession(empty.session.id)
    return {
      destination: { kind: "position", owner: owner.session, before: next.id },
      kept: pathTo(owner.session.id, value.members, next.id),
    }
  }

  const open = async (node: TreeNode) => {
    const target = model().rows.get(node.key)?.target
    const move = target && destinationOf(target)
    if (!move) return
    const { destination, kept } = move
    if (destination.kind === "session" && destination.sessionID === props.sessionID) {
      context.ui.router.navigate({ type: "session", sessionID: props.sessionID })
      return
    }

    // Like pi: when the move leaves part of the current path behind, offer
    // to bring a summary of that part along. Not while the branch you leave
    // is still working: it keeps going, so a summary would only cover a
    // half-finished reply.
    const leavingWorking = await isWorking(context, props.sessionID)
    const current = currentPath()
    let shared = 0
    while (shared < current.length && shared < kept.length && current[shared].id === kept[shared].id) shared++
    const start = current[shared]
    let summary: MoveRequest["summary"]
    if (start && !leavingWorking) {
      type Choice = "none" | "summary" | "focus"
      const choice = await context.ui.dialog.select<Choice>({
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
      if (!choice) return
      if (choice !== "none") {
        let focus: string | undefined
        if (choice === "focus") {
          focus = (
            await context.ui.dialog.prompt({ title: "Summary focus", placeholder: "What should the summary keep?" })
          )?.trim()
          if (focus === undefined) return
        }
        summary = { sessionID: props.sessionID, start, focus: focus || undefined }
      }
    }
    await moveTo(context, { fromID: props.sessionID, keepFrom: leavingWorking, destination, summary })
  }

  // ---- Cutting ----

  /**
   * Removes a message and everything after it from the session that owns
   * it, with OpenCode's revert. Other branches keep their own copies of what
   * was cut, and the tree then shows those copies as theirs (see
   * MemberMessages). Optionally also rolls back the files the model edited
   * from that message on.
   */
  const cut = async (row: Row | undefined) => {
    const target = row?.target
    if (target?.kind === "session") return deleteEmpty(target.session)
    if (target?.kind !== "message" || row?.compaction) {
      context.ui.toast.show({ message: "Select one of your messages to cut from." })
      return
    }
    const owner = target.owner
    if (await isWorking(context, owner.id)) {
      context.ui.toast.show({ message: "That branch is still working. Stop it first.", variant: "error" })
      return
    }
    const users = loaded()?.members.get(owner.id)?.users ?? []
    const count = users.length - users.findIndex((u) => u.id === target.message.id)
    const messages = `${count} message${count === 1 ? "" : "s"}`
    const choice = await context.ui.dialog.select<"cut" | "files">({
      title: `Cut from "${oneLine(target.message.text, 40)}" onward?`,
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
    try {
      await context.client.session.revert.stage({
        sessionID: owner.id,
        messageID: target.message.id,
        files: choice === "files",
      })
      await context.client.session.revert.commit({ sessionID: owner.id })
    } catch (error) {
      await context.client.session.revert.clear({ sessionID: owner.id }).catch(() => undefined)
      context.ui.toast.show({ title: "Cut failed", message: errorMessage(error), variant: "error" })
      return
    }
    await load()
  }

  /**
   * Deletes a branch that has no messages of its own, such as a fork made
   * with OpenCode's own fork. Apart from compactions, all it holds are copies
   * its source still shows.
   */
  const deleteEmpty = async (session: SessionInfo) => {
    if (session.id === props.sessionID) {
      context.ui.toast.show({ message: "You're in that branch. Move to another one first." })
      return
    }
    if (await isWorking(context, session.id)) {
      context.ui.toast.show({ message: "That branch is still working. Stop it first.", variant: "error" })
      return
    }
    const ok = await context.ui.dialog.confirm({
      title: `Delete "${oneLine(session.title ?? "Untitled", 40)}"?`,
      message: loaded()?.members.get(session.id)?.compactions.length
        ? "This branch has no messages of its own, only its compaction summary, which is deleted with it."
        : "This branch has no messages of its own. Everything in it is still in the branch it came from.",
      label: { confirm: "Delete" },
    })
    if (!ok) return
    try {
      await context.client.session.remove({ sessionID: session.id })
    } catch (error) {
      context.ui.toast.show({ title: "Delete failed", message: errorMessage(error), variant: "error" })
      return
    }
    context.ui.tabs.close(session.id)
    await load()
  }

  // ---- Labels ----

  /** Sets or clears the label of a message, stored on the session that owns it. */
  const editLabel = async (target: Target | undefined) => {
    if (target?.kind !== "message") {
      context.ui.toast.show({ message: "Labels go on messages. Select one of your messages." })
      return
    }
    const current = labelsOf(target.owner)[target.message.id] ?? ""
    const value = await context.ui.dialog.prompt({
      title: "Label",
      description: "Leave empty to remove the label.",
      placeholder: "e.g. decided on JWT",
      value: current,
    })
    if (value === undefined || value.trim() === current) return
    try {
      // Metadata is replaced as a whole, so read it fresh and keep the rest.
      const session = await context.client.session.get({ sessionID: target.owner.id })
      const { [target.message.id]: _old, ...others } = labelsOf(session)
      const labels = value.trim() ? { ...others, [target.message.id]: value.trim() } : others
      await context.client.session.update({
        sessionID: session.id,
        metadata: { ...(session.metadata ?? {}), [LABELS_KEY]: labels } as never,
      })
      await load()
    } catch (error) {
      context.ui.toast.show({ title: "Label failed", message: errorMessage(error), variant: "error" })
    }
  }

  const status = (node: TreeNode | undefined) => {
    if (tokens().length > 0 && model().matches === 0) return `No messages match "${query()}" · esc: clear search`
    const row = node ? model().rows.get(node.key) : undefined
    const target = row?.target
    const move = target && destinationOf(target)
    if (row?.compaction) {
      const note = "Compacted here: the model only sees a summary of what came before"
      return move ? `${note} · enter: go here` : note
    }
    if (!target || !move) return ""
    const news = row.activity ? `${ACTIVITY_STATUS[row.activity]} · ` : ""
    const rename = ` · ctrl+r: rename "${oneLine(sessionOf(target).title ?? "Untitled", 30)}"`
    const destination = move.destination
    if (destination.kind === "session" && destination.sessionID === props.sessionID) {
      return `${news}You are here · enter: back to the conversation${rename}`
    }
    if (destination.kind === "position") return `enter: go here (a new branch starts when you type)${rename}`
    if (target.kind === "session") return `Branch with no messages yet · enter: go there${rename}`
    return `${news}enter: go here${rename}`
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
            { text: oneLine(loaded()?.root.title ?? "Untitled", 60), tone: "base" },
            ...(query()
              ? [
                  { text: "   search: ", tone: "muted" } as const,
                  { text: query(), tone: "accent", bold: true } as const,
                  { text: `  ${model().matches} match${model().matches === 1 ? "" : "es"}`, tone: "muted" } as const,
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
            ["ctrl+d", "cut / delete"],
            ["esc", query() ? "clear search" : "back"],
          ]}
          roots={model().roots}
          linear
          // Folds are ignored while searching, so every match is visible.
          collapsed={query() ? new Set<string>() : collapsed()}
          onCollapsedChange={setCollapsed}
          initialKey={hereKey()}
          onOpen={(node) => void open(node)}
          onBack={() => (query() ? setQuery("") : context.ui.router.navigate(props.back))}
          status={status}
          search={{
            // Shift+L is the label key, as in pi, so it isn't typed.
            onType: (text) => {
              if (text !== "L") setQuery(query() + text)
            },
            onBackspace: () => setQuery(query().slice(0, -1)),
          }}
          commands={(selected) => [
            { bind: "shift+l", run: () => void editLabel(selected ? model().rows.get(selected.key)?.target : undefined) },
            { bind: "ctrl+d", run: () => void cut(selected ? model().rows.get(selected.key) : undefined) },
            {
              bind: "ctrl+r",
              run: async () => {
                const target = selected ? model().rows.get(selected.key)?.target : undefined
                const session = target && sessionOf(target)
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
