/**
 * /tree: one conversation with all of its forks, drawn pi style as a tree of
 * user messages (see messageTree). Unbranched stretches read as a straight
 * column, and the path from the first message to the current session is
 * highlighted while other branches are muted. Each message is a node on the
 * tree's lines (○, or ⑂ where a branch starts), compactions are ◇ nodes, and
 * messages can carry labels. Like pi, typing filters the tree to
 * messages whose text or label contains every typed word. A branch that is
 * working, or finished while you were elsewhere, says so on its last message.
 * Ctrl+D cuts a branch from a message onward, and C compacts up to one.
 */
import { usePlugin } from "@opencode/plugin/tui"
import type { Destination } from "@opencode/plugin/tui/context"
import type { SessionInfo } from "@opencode/client"
import { createMemo, createSignal, Match, Switch } from "solid-js"
import { ACTIVITY_META, ACTIVITY_STATUS, createActivity, isWorking, type Activity } from "./activity"
import { moveTo, renameSession, errorMessage, type Destination as MoveDestination, type MoveRequest } from "./actions"
import { messagesIn, messageTree, pointAfter, type Member, type Step, type TreeItem } from "./chat"
import { compactUpTo, removeCompaction } from "./compact"
import { oneLine, timeAgo, TreeList, type Segment, type TreeNode } from "./list"
import { branchTitle, isPending, isUnnamed, settlePending } from "./pending"
import { loadFamily, loadSessions, rootOf } from "./sessions"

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

type Loaded = { readonly root: SessionInfo; readonly members: ReadonlyMap<string, Member> }

type Target =
  | { readonly kind: "session"; readonly session: SessionInfo }
  | { readonly kind: "step"; readonly owner: SessionInfo; readonly step: Step }

type Row = {
  readonly target?: Target
  /** Lowercased message text and label, for search. */
  readonly searchText?: string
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
    return value?.members.get(props.sessionID)?.path ?? []
  })

  const model = createMemo(() => {
    const value = loaded()
    const rows = new Map<string, Row>()
    if (!value) return { roots: [] as TreeNode[], rows, matches: 0 }
    const onPath = new Set(currentPath().map((step) => step.id))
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
    const forkName = (owner: SessionInfo, firstMessage: Step | undefined): Segment[] =>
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

      const { owner, step } = item
      const own = value.members.get(owner.id)?.own ?? []
      const key = keyOf(step)
      const target = { kind: "step", owner, step } as const
      // Your path reads bright with an accent marker. Other branches are
      // dimmed so the path stands out without a wall of accent color.
      const path = onPath.has(step.id)

      if (step.kind === "compaction") {
        rows.set(key, { target })
        const diamond: Segment = { text: "◇ ", tone: path ? "accent" : "line" }
        // The ◇ is the node unless the row needs the node for ⑂ or ●.
        const node = key === here ? hereDot : item.forkStart ? forkNode : diamond
        return {
          key,
          node,
          label: [
            ...(item.forkStart ? forkName(owner, messagesIn(own)[0]) : []),
            ...(node === diamond ? [] : [diamond]),
            { text: "compacted", tone: "muted" },
          ],
          meta: [{ text: timeAgo(step.created), tone: "muted" }],
          children: item.children.map(toNode),
        }
      }

      const label = labelsOf(owner)[step.id]
      const text = oneLine(step.text) || "(attachment only)"
      const isTip = messagesIn(own).at(-1)?.id === step.id
      const branchActivity = isTip ? activity.of(owner.id) : undefined
      rows.set(key, { target, searchText: `${step.text}\n${label ?? ""}`.toLowerCase(), activity: branchActivity })
      return {
        key,
        node: key === here ? hereDot : item.forkStart ? forkNode : { text: "○ ", tone: path ? "accent" : "line" },
        label: [
          ...(item.forkStart ? forkName(owner, step) : []),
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
    const shown = new Map([...value.members].filter(([, m]) => !(isPending(m.session) && m.own.length === 0)))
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

  const keyOf = (step: Step) => `${step.kind}:${step.sessionID}:${step.id}`

  /**
   * The row for where you are: the current session's last message, or its
   * compaction if it has no messages of its own. In a pending branch with
   * nothing of its own, that's the point you moved to (the last step of its
   * path). Any other such fork has its own row.
   */
  const hereKey = () => {
    const current = loaded()?.members.get(props.sessionID)
    const step =
      messagesIn(current?.own ?? []).at(-1) ??
      current?.own.at(-1) ??
      (current && isPending(current.session) ? current.path.at(-1) : undefined)
    return step ? keyOf(step) : `s:${props.sessionID}`
  }

  const sessionOf = (target: Target) => (target.kind === "session" ? target.session : target.owner)

  /**
   * Where Enter on a row leads, and the path kept there.
   *
   * A message means the point right after it and its reply, a compaction the
   * point right after that. At the end of a session, that point is the session
   * itself. If a branch with nothing of its own already starts there, it is
   * reused. Otherwise a new branch is made there (see moveTo). A session row is
   * a branch with nothing of its own yet, and leads to that session.
   */
  const destinationOf = (
    target: Target,
  ): { destination: MoveDestination; kept: readonly Step[] } | undefined => {
    const value = loaded()
    if (!value) return undefined
    const toSession = (member: Member) => ({
      destination: { kind: "session" as const, sessionID: member.session.id },
      kept: member.path,
    })
    const owner = value.members.get(sessionOf(target).id)
    if (!owner) return undefined
    const point = target.kind === "step" ? pointAfter(owner, target.step.id) : undefined
    if (!point) return toSession(owner)
    const { next, kept, leaveOut } = point
    const empty = [...value.members.values()].find(
      (m) => m.session.fork?.sessionID === owner.session.id && m.own.length === 0 && m.anchor === kept.at(-1)?.id,
    )
    if (empty) return toSession(empty)
    return { destination: { kind: "position", owner: owner.session, before: next.id, leaveOut }, kept }
  }

  const open = async (node: TreeNode) => {
    const target = model().rows.get(node.key)?.target
    const move = target && destinationOf(target)
    if (!move) return
    const { destination } = move
    if (destination.kind === "session" && destination.sessionID === props.sessionID) {
      context.ui.router.navigate({ type: "session", sessionID: props.sessionID })
      return
    }

    // Like pi: when the move leaves part of the current path behind, offer
    // to bring a summary of that part along. Not while the branch you leave
    // is still working: it keeps going, so a summary would only cover a
    // half-finished reply.
    const leavingWorking = await isWorking(context, props.sessionID)
    const current = messagesIn(currentPath())
    const kept = messagesIn(move.kept)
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
   * Member in chat.ts). Optionally also rolls back the files the model edited
   * from that message on.
   */
  const cut = async (target: Target | undefined) => {
    if (target?.kind === "session") return deleteEmpty(target.session)
    if (target?.step.saved) return uncompact(target.owner, target.step)
    if (target?.step.kind === "compaction" && target.owner.fork) {
      const own = loaded()?.members.get(target.owner.id)?.own ?? []
      if (messagesIn(own).length === 0) return deleteEmpty(target.owner)
    }
    if (target?.step.kind !== "message") {
      context.ui.toast.show({ message: "Select one of your messages to cut from." })
      return
    }
    const owner = target.owner
    if (await isWorking(context, owner.id)) {
      context.ui.toast.show({ message: "That branch is still working. Stop it first.", variant: "error" })
      return
    }
    const own = messagesIn(loaded()?.members.get(owner.id)?.own ?? [])
    const count = own.length - own.findIndex((step) => step.id === target.step.id)
    const messages = `${count} message${count === 1 ? "" : "s"}`
    const choice = await context.ui.dialog.select<"cut" | "files">({
      title: `Cut from "${oneLine(target.step.text, 40)}" onward?`,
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
        messageID: target.step.id,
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
      message: loaded()?.members.get(session.id)?.own.length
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

  // ---- Compacting ----

  let compacting = false

  /**
   * Compacts up to the selected message. On your path, that happens in the
   * branch you're in, also when the message is shared with another branch.
   */
  const compact = async (target: Target | undefined) => {
    if (target?.kind !== "step" || target.step.kind !== "message") {
      context.ui.toast.show({ message: "Select the last message that should go into the summary." })
      return
    }
    if (compacting) return
    compacting = true
    const { owner, step } = target
    const sessionID = currentPath().some((s) => s.id === step.id) ? props.sessionID : owner.id
    const made = await compactUpTo(context, sessionID, step)
    compacting = false
    if (made) await load()
  }

  const uncompact = async (owner: SessionInfo, step: Step) => {
    if (await isWorking(context, owner.id)) {
      context.ui.toast.show({ message: "That branch is still working. Stop it first.", variant: "error" })
      return
    }
    const ok = await context.ui.dialog.confirm({
      title: "Remove this compaction?",
      message: "The model gets the full messages again instead of the summary, so the context grows back.",
      label: { confirm: "Remove" },
    })
    if (!ok) return
    try {
      await removeCompaction(context, owner.id, step.id)
    } catch (error) {
      context.ui.toast.show({ title: "Removing failed", message: errorMessage(error), variant: "error" })
      return
    }
    await load()
  }

  // ---- Labels ----

  /** Sets or clears the label of a message, stored on the session that owns it. */
  const editLabel = async (target: Target | undefined) => {
    if (target?.kind !== "step" || target.step.kind !== "message") {
      context.ui.toast.show({ message: "Labels go on messages. Select one of your messages." })
      return
    }
    const current = labelsOf(target.owner)[target.step.id] ?? ""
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
      const { [target.step.id]: _old, ...others } = labelsOf(session)
      const labels = value.trim() ? { ...others, [target.step.id]: value.trim() } : others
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
    if (tokens().length > 0 && model().matches === 0) return `No messages match "${query()}"`
    const row = node ? model().rows.get(node.key) : undefined
    const target = row?.target
    const move = target && destinationOf(target)
    if (target?.kind === "step" && target.step.kind === "compaction") {
      return target.step.saved
        ? "Compacted in /tree: the model gets a summary of what came before · Ctrl+D removes it"
        : "Compacted here: the model only sees a summary of what came before"
    }
    if (!target || !move) return ""
    // The branch is named because Ctrl+R renames it.
    const branch = `In "${oneLine(sessionOf(target).title ?? "Untitled", 40)}"`
    const news = row.activity ? [ACTIVITY_STATUS[row.activity]] : []
    const destination = move.destination
    if (destination.kind === "session" && destination.sessionID === props.sessionID) {
      return [...news, "You are here", branch].join(" · ")
    }
    if (destination.kind === "position") return `Going here starts a new branch when you type · ${branch}`
    if (target.kind === "session") return `Branch with no messages yet · ${branch}`
    return [...news, branch].join(" · ")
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
            ["C", "compact up to here"],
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
            // Shift+L and Shift+C are commands, as in pi, so they aren't typed.
            onType: (text) => {
              if (text !== "L" && text !== "C") setQuery(query() + text)
            },
            onBackspace: () => setQuery(query().slice(0, -1)),
          }}
          commands={(selected) => [
            { bind: "shift+l", run: () => void editLabel(selected ? model().rows.get(selected.key)?.target : undefined) },
            { bind: "shift+c", run: () => void compact(selected ? model().rows.get(selected.key)?.target : undefined) },
            { bind: "ctrl+d", run: () => void cut(selected ? model().rows.get(selected.key)?.target : undefined) },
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
