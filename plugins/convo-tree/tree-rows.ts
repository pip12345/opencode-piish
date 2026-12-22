/**
 * What /tree shows: the rows for a conversation's tree (see chat.ts), which
 * one is where you are, and where Enter on each of them leads.
 */
import type { SessionInfo } from "@opencode/client"
import type { Destination } from "./actions"
import { ACTIVITY_META, ACTIVITY_STATUS, type Activity } from "./activity"
import {
  messagesIn,
  messageTree,
  placesFor,
  pointAfter,
  type Member,
  type Place,
  type RunningCompaction,
  type Step,
  type TreeItem,
} from "./chat"
import { contextText } from "./context-size"
import { labelsOf } from "./labels"
import { oneLine, timeAgo, type Segment, type TreeNode } from "./list"
import { branchTitle, isPending, isUnnamed } from "./pending"

/** The conversation, and the session you are in. */
export type Tree = {
  readonly root: SessionInfo
  readonly members: ReadonlyMap<string, Member>
  /** Compactions whose summary is still being written. */
  readonly running: readonly RunningCompaction[]
  readonly currentID: string
}

/**
 * What the keys change for a row, always in `branch`: a step, a running
 * compaction, or a branch with nothing of its own yet.
 */
export type Target =
  | ({ readonly kind: "step" } & Place)
  | { readonly kind: "running"; readonly branch: SessionInfo }
  | { readonly kind: "session"; readonly branch: SessionInfo }

/** Where Enter leads, and the path kept there. */
export type Move = { readonly destination: Destination; readonly kept: readonly Step[] }

export type Row = {
  readonly target: Target
  /** Not set where Enter can't go (yet). */
  readonly move?: () => Move
  /**
   * A message's label. It says something about the message and not about one
   * branch, so all branches that share the row share its label. It is kept
   * with the copy that is drawn.
   */
  readonly label?: { readonly sessionID: string; readonly messageID: string; readonly text: string }
  /** Lowercased message text and label, for search. */
  readonly searchText?: string
  /** Set on a branch's last message: whether that branch is working or has news. */
  readonly activity?: Activity
}

export const ownMessages = (tree: Tree, sessionID: string): readonly Step[] =>
  messagesIn(tree.members.get(sessionID)?.own ?? [])

export const currentPath = (tree: Tree): readonly Step[] => tree.members.get(tree.currentID)?.path ?? []

const isRunning = (tree: Tree, sessionID: string) => tree.running.some((c) => c.sessionID === sessionID)

const stepKey = (step: Step) => `step:${step.id}`
const sessionKey = (sessionID: string) => `session:${sessionID}`
const runningKey = (sessionID: string) => `running:${sessionID}`

/**
 * The row for where you are: the current session's last message, or its
 * compaction if it has no messages of its own. In a pending branch with
 * nothing of its own, that's the point you moved to (the last step of its
 * path), and the same goes while its first compaction is running. Any other
 * such fork has its own row.
 */
export function hereKey(tree: Tree): string {
  const current = tree.members.get(tree.currentID)
  const step =
    messagesIn(current?.own ?? []).at(-1) ??
    current?.own.at(-1) ??
    (current && (isPending(current.session) || isRunning(tree, tree.currentID)) ? current.path.at(-1) : undefined)
  return step ? stepKey(step) : sessionKey(tree.currentID)
}

// The row for where you are gets a green dot as its node, so it's found by
// scanning the tree's lines.
const HERE: Segment = { text: "● ", tone: "here", bold: true }
const FORK: Segment = { text: "⑂ ", tone: "branch", bold: true }

/**
 * A branch's name, shown on its first row next to the ⑂. Left out while the
 * branch is unnamed (it still has the conversation's title, see pending.ts),
 * and when it is named after its first message, which is shown right there.
 */
function forkName(owner: SessionInfo, firstMessage: Step | undefined): Segment[] {
  if (isUnnamed(owner) || (firstMessage && owner.title === branchTitle(firstMessage.text))) return []
  return [
    { text: oneLine(owner.title ?? "Untitled", 30), tone: "branch", bold: true },
    { text: "  ", tone: "line" },
  ]
}

/** Every row of the tree, and what each one stands for by its key. */
export function treeRows(
  tree: Tree,
  activityOf: (sessionID: string) => Activity | undefined,
): { readonly roots: TreeNode[]; readonly rows: ReadonlyMap<string, Row> } {
  const rows = new Map<string, Row>()
  const onPath = new Set(currentPath(tree).map((step) => step.id))
  const here = hereKey(tree)
  const placeOf = placesFor(tree.members, tree.currentID)

  const emptyBranch = (session: SessionInfo): TreeNode => {
    const key = sessionKey(session.id)
    const member = tree.members.get(session.id)!
    rows.set(key, { target: { kind: "session", branch: session }, move: () => toSession(member) })
    return {
      key,
      node: key === here ? HERE : undefined,
      label: [
        { text: `⑂ ${oneLine(session.title ?? "Untitled", 40)}`, tone: "branch", bold: true },
        { text: "  no messages yet", tone: "muted" },
      ],
      meta: [{ text: timeAgo(session.time.created), tone: "muted" }],
    }
  }

  const runningCompaction = (item: Extract<TreeItem, { kind: "running" }>): TreeNode => {
    const { session, started, forkStart, children } = item
    const key = runningKey(session.id)
    rows.set(key, { target: { kind: "running", branch: session } })
    const diamond: Segment = { text: "◇ ", tone: session.id === tree.currentID ? "accent" : "line" }
    return {
      key,
      node: forkStart ? FORK : diamond,
      label: [
        ...(forkStart ? [...forkName(session, ownMessages(tree, session.id)[0]), diamond] : []),
        { text: "compacting…", tone: "accent" },
      ],
      meta: [{ text: timeAgo(started), tone: "muted" }],
      children: children.map(toNode),
    }
  }

  const toNode = (item: TreeItem): TreeNode => {
    if (item.kind === "empty") return emptyBranch(item.session)
    if (item.kind === "running") return runningCompaction(item)
    const { owner, step, forkStart } = item
    const key = stepKey(step)
    const target = { kind: "step", ...placeOf(owner, step) } as const
    const move = () => moveTo(tree, owner, step)
    const children = item.children.map(toNode)
    // Your path reads bright with an accent marker. Other branches are dimmed
    // so the path stands out without a wall of accent color.
    const path = onPath.has(step.id)
    const own = ownMessages(tree, owner.id)
    const name = forkStart ? forkName(owner, own[0]) : []
    const special = key === here ? HERE : forkStart ? FORK : undefined

    if (step.kind === "compaction") {
      rows.set(key, { target, move })
      const diamond: Segment = { text: "◇ ", tone: path ? "accent" : "line" }
      return {
        key,
        // The ◇ is the node unless the row needs the node for ⑂ or ●.
        node: special ?? diamond,
        label: [...name, ...(special ? [diamond] : []), { text: "compacted", tone: "muted" }],
        meta: [{ text: timeAgo(step.created), tone: "muted" }],
        children,
      }
    }

    const label = labelsOf(owner)[step.id] ?? ""
    const activity = own.at(-1)?.id === step.id ? activityOf(owner.id) : undefined
    rows.set(key, {
      target,
      move,
      label: { sessionID: owner.id, messageID: step.id, text: label },
      searchText: `${step.text}\n${label}`.toLowerCase(),
      activity,
    })
    return {
      key,
      node: special ?? { text: "○ ", tone: path ? "accent" : "line" },
      label: [
        ...name,
        ...(label ? [{ text: `[${label}] `, tone: "label", bold: true } as const] : []),
        { text: oneLine(step.text) || "(attachment only)", tone: path ? "base" : "muted" },
      ],
      meta: activity ? [ACTIVITY_META[activity]] : undefined,
      children,
    }
  }

  // A pending branch with nothing of its own is a position, not a branch yet,
  // so it gets no row. If you're in one, the dot marks the message you moved
  // to instead (see hereKey).
  const isPosition = ({ session, own }: Member) =>
    isPending(session) && own.length === 0 && !isRunning(tree, session.id)
  const shown = new Map([...tree.members].filter(([, member]) => !isPosition(member)))
  return { roots: messageTree(shown, tree.running).map(toNode), rows }
}

/**
 * Only the rows whose text contains every search word. Like pi, a match inside
 * a non-matching stretch moves up to its nearest shown ancestor.
 */
export function searchRows(
  roots: readonly TreeNode[],
  rows: ReadonlyMap<string, Row>,
  words: readonly string[],
): { readonly roots: TreeNode[]; readonly matches: number } {
  let matches = 0
  const prune = (nodes: readonly TreeNode[]): TreeNode[] =>
    nodes.flatMap((node) => {
      const children = prune(node.children ?? [])
      const text = rows.get(node.key)?.searchText
      if (text === undefined || !words.every((word) => text.includes(word))) return children
      matches++
      return [{ ...node, children }]
    })
  return { roots: prune(roots), matches }
}

const toSession = ({ session, path }: Member): Move => ({
  destination: { kind: "session", sessionID: session.id },
  kept: path,
})

/**
 * Where Enter on a step leads, given the branch whose copy is drawn. Going
 * somewhere changes nothing, so here that one is as good as any other copy.
 *
 * A message means the point right after it and its reply, a compaction the
 * point right after that. At the end of a session, that point is the session
 * itself. If a branch with nothing of its own already starts there, it is
 * reused. Otherwise a new branch is made there (see moveTo in actions.ts).
 */
function moveTo(tree: Tree, owner: SessionInfo, step: Step): Move {
  const member = tree.members.get(owner.id)!
  const point = pointAfter(member, step.id)
  if (!point) return toSession(member)
  const { next, kept, leaveOut } = point
  const empty = [...tree.members.values()].find(
    ({ session, own, anchor }) =>
      session.fork?.sessionID === owner.id &&
      own.length === 0 &&
      anchor === kept.at(-1)?.id &&
      !isRunning(tree, session.id),
  )
  if (empty) return toSession(empty)
  return { destination: { kind: "position", owner, before: next.id, leaveOut }, kept }
}

/**
 * The line about the selected row at the bottom: how full the context was
 * there, out of `limit`, and what the row is. It names the branch that the
 * keys change.
 */
export function statusOf(tree: Tree, row: Row, limit: number | undefined): string {
  const context = row.target.kind === "step" ? row.target.step.context : undefined
  return [...(context ? [contextText(context, limit)] : []), aboutRow(tree, row)].filter(Boolean).join(" · ")
}

function aboutRow(tree: Tree, { target, move, activity }: Row): string {
  const name = (session: SessionInfo) => `"${oneLine(session.title ?? "Untitled", 40)}"`
  const branch = `In ${name(target.branch)}`
  if (target.kind === "running") {
    return `Writing the summary. Messages you send in this branch wait for it · Ctrl+D stops it · ${branch}`
  }
  if (target.kind === "step" && target.step.kind === "compaction") {
    return target.step.saved
      ? `Compacted with C: a summary replaces what came before · Ctrl+D removes it · ${branch}`
      : "Compacted here: a summary replaces what came before"
  }
  const destination = move?.().destination
  if (!destination) return ""
  if (destination.kind === "position") return `Going here starts a new branch when you type · ${branch}`
  if (destination.sessionID === tree.currentID) return `You are here · ${branch}`
  if (target.kind === "session") return `Branch with no messages yet · ${branch}`
  // The end of another branch, on a message that yours has as well.
  const other = tree.members.get(destination.sessionID)
  const leads = other && destination.sessionID !== target.branch.id ? [`Enter goes to ${name(other.session)}`] : []
  return [...(activity ? [ACTIVITY_STATUS[activity]] : []), ...leads, branch].join(" · ")
}
