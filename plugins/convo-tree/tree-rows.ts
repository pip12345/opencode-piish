/**
 * What /tree shows: the rows for a conversation's tree (see chat.ts), which
 * one is where you are, and where Enter on each of them leads.
 */
import type { SessionInfo } from "@opencode/client"
import type { Destination } from "./actions"
import { ACTIVITY_META, ACTIVITY_STATUS, type Activity } from "./activity"
import { messagesIn, messageTree, pointAfter, type Member, type Step, type TreeItem } from "./chat"
import { labelsOf } from "./labels"
import { oneLine, timeAgo, type Segment, type TreeNode } from "./list"
import { branchTitle, isPending, isUnnamed } from "./pending"

/** The conversation, and the session you are in. */
export type Tree = {
  readonly root: SessionInfo
  readonly members: ReadonlyMap<string, Member>
  readonly currentID: string
}

/** What a row stands for: a step of a branch, or a branch with nothing of its own yet. */
export type Target =
  | { readonly kind: "session"; readonly owner: SessionInfo }
  | { readonly kind: "step"; readonly owner: SessionInfo; readonly step: Step }

export type Row = {
  readonly target: Target
  /** Lowercased message text and label, for search. */
  readonly searchText?: string
  /** Set on a branch's last message: whether that branch is working or has news. */
  readonly activity?: Activity
}

export const ownMessages = (tree: Tree, sessionID: string): readonly Step[] =>
  messagesIn(tree.members.get(sessionID)?.own ?? [])

export const currentPath = (tree: Tree): readonly Step[] => tree.members.get(tree.currentID)?.path ?? []

const stepKey = (step: Step) => `${step.kind}:${step.sessionID}:${step.id}`
const sessionKey = (sessionID: string) => `s:${sessionID}`

/**
 * The row for where you are: the current session's last message, or its
 * compaction if it has no messages of its own. In a pending branch with
 * nothing of its own, that's the point you moved to (the last step of its
 * path). Any other such fork has its own row.
 */
export function hereKey(tree: Tree): string {
  const current = tree.members.get(tree.currentID)
  const step =
    messagesIn(current?.own ?? []).at(-1) ??
    current?.own.at(-1) ??
    (current && isPending(current.session) ? current.path.at(-1) : undefined)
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

  const emptyBranch = (session: SessionInfo): TreeNode => {
    const key = sessionKey(session.id)
    rows.set(key, { target: { kind: "session", owner: session } })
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

  const toNode = (item: TreeItem): TreeNode => {
    if (item.kind === "empty") return emptyBranch(item.session)
    const { owner, step, forkStart } = item
    const key = stepKey(step)
    const target = { kind: "step", owner, step } as const
    const children = item.children.map(toNode)
    // Your path reads bright with an accent marker. Other branches are dimmed
    // so the path stands out without a wall of accent color.
    const path = onPath.has(step.id)
    const own = ownMessages(tree, owner.id)
    const name = forkStart ? forkName(owner, own[0]) : []
    const special = key === here ? HERE : forkStart ? FORK : undefined

    if (step.kind === "compaction") {
      rows.set(key, { target })
      const diamond: Segment = { text: "◇ ", tone: path ? "accent" : "line" }
      return {
        key,
        // The ◇ is the node unless the row needs the node for ⑂ or ●.
        node: special ?? diamond,
        label: [
          ...name,
          ...(special ? [diamond] : []),
          step.running ? { text: "compacting…", tone: "accent" } : { text: "compacted", tone: "muted" },
        ],
        meta: [{ text: timeAgo(step.created), tone: "muted" }],
        children,
      }
    }

    const label = labelsOf(owner)[step.id]
    const activity = own.at(-1)?.id === step.id ? activityOf(owner.id) : undefined
    rows.set(key, { target, searchText: `${step.text}\n${label ?? ""}`.toLowerCase(), activity })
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
  const shown = new Map([...tree.members].filter(([, m]) => !(isPending(m.session) && m.own.length === 0)))
  return { roots: messageTree(shown).map(toNode), rows }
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

/**
 * Where Enter on a row leads, and the path kept there.
 *
 * A message means the point right after it and its reply, a compaction the
 * point right after that. At the end of a session, that point is the session
 * itself. If a branch with nothing of its own already starts there, it is
 * reused. Otherwise a new branch is made there (see moveTo). The row of a
 * branch with nothing of its own yet leads to that branch.
 */
export function destinationOf(
  tree: Tree,
  target: Target,
): { readonly destination: Destination; readonly kept: readonly Step[] } | undefined {
  const toSession = (member: Member) => ({
    destination: { kind: "session" as const, sessionID: member.session.id },
    kept: member.path,
  })
  const owner = tree.members.get(target.owner.id)
  if (!owner) return undefined
  const point = target.kind === "step" ? pointAfter(owner, target.step.id) : undefined
  if (!point) return toSession(owner)
  const { next, kept, leaveOut } = point
  const empty = [...tree.members.values()].find(
    (m) => m.session.fork?.sessionID === owner.session.id && m.own.length === 0 && m.anchor === kept.at(-1)?.id,
  )
  if (empty) return toSession(empty)
  return { destination: { kind: "position", owner: owner.session, before: next.id, leaveOut }, kept }
}

/** The line about the selected row at the bottom. */
export function statusOf(tree: Tree, { target, activity }: Row): string {
  if (target.kind === "step" && target.step.kind === "compaction") {
    if (target.step.running) return "Writing the summary. Messages you send in this branch wait for it · Ctrl+D stops it"
    return target.step.saved
      ? "Compacted in /tree: the model gets a summary of what came before · Ctrl+D removes it"
      : "Compacted here: the model only sees a summary of what came before"
  }
  const destination = destinationOf(tree, target)?.destination
  if (!destination) return ""
  // The branch is named because Ctrl+R renames it.
  const branch = `In "${oneLine(target.owner.title ?? "Untitled", 40)}"`
  const news = activity ? [ACTIVITY_STATUS[activity]] : []
  if (destination.kind === "position") return `Going here starts a new branch when you type · ${branch}`
  if (destination.sessionID === tree.currentID) return [...news, "You are here", branch].join(" · ")
  if (target.kind === "session") return `Branch with no messages yet · ${branch}`
  return [...news, branch].join(" · ")
}
