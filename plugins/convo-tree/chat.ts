/**
 * A pi-style view of OpenCode's sessions: a conversation is one tree of
 * steps, and the model gets the path from the start to where you are.
 *
 * OpenCode stores something else. A session is a flat list of messages, and a
 * branch is another session (a fork) that starts with copies of the first
 * one's messages. This file translates between the two, and is the only place
 * that knows the rules:
 * - historyOf: a session's messages as steps, with its saved compactions in
 *   their place.
 * - linkFamily, messageTree: the sessions of a conversation as one tree.
 * - placesFor: which branch a row of that tree changes.
 * - modelMessages: what the model gets.
 *
 * It makes no calls to OpenCode, so both the TUI and the server part use it.
 *
 * Copies in a fork get new IDs but keep their creation time. Anything that has
 * to survive forking therefore refers to messages by creation time.
 *
 * The tree shows the copies of a step as one row, but every branch has its own
 * copy, and a change only reaches one of them. So where a step is drawn says
 * nothing about what to change: that always goes through placesFor.
 */
import type { SessionInfo } from "@opencode/client"

/** The parts of a stored message the layer uses. */
export type StoredMessage = {
  readonly id: string
  readonly type: string
  readonly created: number
  /** What was said: a user message, an assistant's reply without its tool calls, or a compaction's summary. */
  readonly text?: string
  /** Compaction status, such as "completed". */
  readonly status?: string
  /** On an assistant message: the size of the context with it included, as the model counted it. */
  readonly tokens?: number
}

// ---- Saved compactions ----

/**
 * A compaction made in /tree: everything up to a point is replaced by a
 * summary for the model, and what follows stays as it is. OpenCode's own
 * compactions only go at the end of a session, so these are saved in the
 * session's metadata. OpenCode copies metadata when it forks, and the times
 * match in the copy, so a branch keeps the compactions on its path.
 */
export type SavedCompaction = {
  readonly id: string
  /** When it was made. */
  readonly created: number
  /** Creation time of the user message it comes after. */
  readonly after: number
  /** Creation time of the last message in the summary: the end of the reply to `after`. */
  readonly until: number
  readonly summary: string
}

/** Session metadata key for saved compactions. */
const COMPACTIONS_KEY = "piish.convo-tree.compactions"

type WithMetadata = { readonly metadata?: Readonly<Record<string, unknown>> }

export function savedCompactions(session: WithMetadata): readonly SavedCompaction[] {
  const value = session.metadata?.[COMPACTIONS_KEY]
  return Array.isArray(value) ? (value as SavedCompaction[]) : []
}

/** The metadata change that saves these compactions, in place of the ones a session has. */
export const compactionsPatch = (compactions: readonly SavedCompaction[]) => ({
  [COMPACTIONS_KEY]: compactions.length > 0 ? [...compactions] : undefined,
})

/** The metadata change that removes some of a session's compactions, by ID. */
export const removeCompactionsPatch = (session: WithMetadata, ids: readonly string[]) =>
  compactionsPatch(savedCompactions(session).filter((c) => !ids.includes(c.id)))

/** A compaction whose summary is still being written (see compactor.ts). */
export type RunningCompaction = {
  readonly sessionID: string
  /** Creation time of the user message it comes after. */
  readonly after: number
  readonly started: number
}

// ---- Steps ----

/**
 * How full the context was at a step, from what the model last counted there:
 * - exact: counted at the end of this message's reply.
 * - about: that reply has no count, because it was interrupted. This is the one before it.
 * - before: counted before a compaction that this step has or comes after, so
 *   the model gets less there now. How much less is known after its next reply.
 */
export type ContextSize = { readonly tokens: number; readonly kind: "exact" | "about" | "before" }

/** One entry of a session's history. */
export type Step = {
  readonly kind: "message" | "compaction"
  /** Its own in every session, also for the copies in a fork. */
  readonly id: string
  readonly created: number
  /** A message's text. Empty for a compaction. */
  readonly text: string
  /** Set on a compaction made in /tree, as opposed to one of OpenCode's own. */
  readonly saved?: SavedCompaction
  /** Undefined when nothing was counted yet. */
  readonly context?: ContextSize | undefined
}

const isMessage = (step: Step) => step.kind === "message"

export const messagesIn = (steps: readonly Step[]): readonly Step[] => steps.filter(isMessage)

/**
 * A session's history as steps: its user messages and completed compactions,
 * oldest first. A saved compaction goes right before the next user message. One
 * whose message is gone (cut, or not copied into this fork) is left out.
 */
export function historyOf(session: SessionInfo, messages: readonly StoredMessage[]): Step[] {
  const saved = savedCompactions(session)
  const steps: Step[] = []
  // The last count that still says something about the context, and the last
  // saved compaction so far.
  let counted: Count | undefined
  let applied: SavedCompaction | undefined

  for (const turn of turnsOf(messages)) {
    const user = turn[0].type === "user" ? turn[0] : undefined
    let atEnd = counted
    const compactions: Step[] = []
    for (const { id, type, status, created, tokens } of turn) {
      if (tokens) atEnd = counted = { tokens, at: created }
      if (type !== "compaction" || status !== "completed") continue
      compactions.push({ kind: "compaction", id, created, text: "", context: sizeBefore(counted) })
      counted = undefined
    }
    if (!user) {
      steps.push(...compactions)
      continue
    }
    const { id, created, text = "" } = user
    steps.push({ kind: "message", id, created, text, context: sizeAt(atEnd, created, applied) }, ...compactions)
    const own = saved.find((c) => c.after === created)
    if (!own) continue
    // Copies in forks have the same `saved.id`.
    const ownID = `${session.id}:${own.id}`
    steps.push({ kind: "compaction", id: ownID, created: own.created, text: "", saved: own, context: sizeBefore(atEnd) })
    applied = own
  }
  return steps
}

/** Each user message with everything up to the next one. What comes before the first is on its own. */
function turnsOf(messages: readonly StoredMessage[]): StoredMessage[][] {
  const turns: StoredMessage[][] = []
  for (const message of messages) {
    if (message.type === "user" || turns.length === 0) turns.push([message])
    else turns.at(-1)!.push(message)
  }
  return turns
}

/** A context size, and the creation time of the reply it was counted for. */
type Count = { readonly tokens: number; readonly at: number }

const sizeBefore = (count: Count | undefined): ContextSize | undefined =>
  count && { tokens: count.tokens, kind: "before" }

/** The size after the reply to the message created at `created`, with `applied` as the last saved compaction before it. */
function sizeAt(
  count: Count | undefined,
  created: number,
  applied: SavedCompaction | undefined,
): ContextSize | undefined {
  if (!count) return undefined
  if (applied && count.at < applied.created) return sizeBefore(count)
  return { tokens: count.tokens, kind: count.at < created ? "about" : "exact" }
}

/** Whether two steps are copies of the same one, in a session and in a fork of it. */
const same = (a: Step, b: Step) =>
  a.kind === b.kind && a.saved?.id === b.saved?.id && a.created === b.created && a.text === b.text

// ---- Families ----

/**
 * A session of a family as the tree shows it.
 *
 * A fork starts with copies of its source's history. The tree shows the steps
 * both still have in common once, in the source, and the fork continues from
 * the last of them: its anchor. The rest is the fork's own part. Besides what
 * was added in the fork, that includes copies of messages that were cut from
 * the source, and copies after a compaction that only one of the two has,
 * because from there on the model gets something else in each.
 */
export type Member = {
  readonly session: SessionInfo
  /** Everything from the start to the end of this session, as it holds it: with its own copies. */
  readonly steps: readonly Step[]
  /** The same steps as the tree shows them, so shared ones are the source's copies. */
  readonly path: readonly Step[]
  /** The end of the path that the tree shows for this session. */
  readonly own: readonly Step[]
  /** The step this session continues from. Undefined when it starts at the very top. */
  readonly anchor: string | undefined
}

type History = { readonly session: SessionInfo; readonly steps: readonly Step[] }

/** Works out what each session of a family shows, sources before forks (see Member). */
export function linkFamily(histories: ReadonlyMap<string, History>): Map<string, Member> {
  const linked = new Map<string, Member>()
  const link = ({ session, steps }: History, visiting: Set<string>): Member => {
    const done = linked.get(session.id)
    if (done) return done
    visiting.add(session.id)
    const sourceID = session.fork?.sessionID
    const source = sourceID && !visiting.has(sourceID) ? histories.get(sourceID) : undefined
    const sourcePath = source ? link(source, visiting).path : []
    let shared = 0
    while (shared < steps.length && shared < sourcePath.length && same(steps[shared], sourcePath[shared])) shared++
    const own = steps.slice(shared)
    const member = {
      session,
      steps,
      own,
      path: [...sourcePath.slice(0, shared), ...own],
      anchor: shared > 0 ? sourcePath[shared - 1].id : undefined,
    }
    linked.set(session.id, member)
    return member
  }
  for (const history of histories.values()) link(history, new Set())
  return linked
}

/**
 * The point right after a step and its reply, for branching there: the message
 * that comes next, the path kept up to it, and the IDs of the saved compactions
 * to leave out. Those sit right after the step, so they aren't part of the path to it.
 * Undefined at the end of the session, where there is nothing to branch from.
 */
export function pointAfter(
  member: Member,
  stepID: string,
): { readonly next: Step; readonly kept: readonly Step[]; readonly leaveOut: readonly string[] } | undefined {
  const at = member.path.findIndex((step) => step.id === stepID)
  const end = member.path.findIndex((step, i) => i > at && isMessage(step))
  if (at === -1 || end === -1) return undefined
  const skipped = (step: Step, i: number) => i > at && step.saved !== undefined
  const before = member.path.slice(0, end)
  return {
    next: member.path[end],
    kept: before.filter((step, i) => !skipped(step, i)),
    leaveOut: before.filter(skipped).map((step) => step.saved!.id),
  }
}

/** A step to change, in the branch that the change is for. */
export type Place = {
  readonly branch: SessionInfo
  /** That branch's own copy, so its ID is valid there. */
  readonly step: Step
}

/**
 * Says which branch a change to a step of the tree is for: the one you're in
 * when the step is on your path, also when the tree draws another branch's
 * copy of it, and otherwise the one that has it. Everything in /tree that
 * changes a branch gets it from here, so a row can't mean one branch for one
 * key and another branch for the next.
 */
export function placesFor(
  members: ReadonlyMap<string, Member>,
  currentID: string,
): (owner: SessionInfo, step: Step) => Place {
  const current = members.get(currentID)
  const onPath = new Map(current?.path.map((step, i) => [step.id, i]))
  return (owner, step) => {
    const at = onPath.get(step.id)
    return current && at !== undefined
      ? { branch: current.session, step: current.steps[at] }
      : { branch: owner, step }
  }
}

// ---- Tree ----

/**
 * One entry in the message tree. A fork with nothing of its own yet is shown
 * as an `empty` entry so it can still be opened and renamed. A compaction that
 * is still running isn't part of any history yet, so it is an entry of its own
 * kind, at the spot where the compaction will go.
 */
export type TreeItem =
  | {
      readonly kind: "step"
      /** The branch whose copy this is. Not necessarily the one to change (see placesFor). */
      readonly owner: SessionInfo
      readonly step: Step
      /** First entry of a fork, where that branch begins. */
      readonly forkStart: boolean
      readonly children: readonly TreeItem[]
    }
  | {
      readonly kind: "running"
      /** The branch being compacted. */
      readonly session: SessionInfo
      readonly started: number
      readonly forkStart: boolean
      readonly children: readonly TreeItem[]
    }
  | { readonly kind: "empty"; readonly session: SessionInfo }

/**
 * A family's steps as one tree, the way pi shows a session: each entry's
 * children are what came next, so an entry has several children only where the
 * conversation branched. Children are ordered oldest first. `running` are the
 * family's unfinished compactions.
 */
export function messageTree(
  members: ReadonlyMap<string, Member>,
  running: readonly RunningCompaction[] = [],
): TreeItem[] {
  // Entries waiting under the one they follow (by ID); `undefined` is the top.
  type Entry = { readonly time: number; readonly item: () => TreeItem }
  const after = new Map<string | undefined, Entry[]>()
  const add = (at: string | undefined, entry: Entry) => after.set(at, [...(after.get(at) ?? []), entry])
  const build = (at: string | undefined): TreeItem[] =>
    (after.get(at) ?? []).sort((a, b) => a.time - b.time).map((entry) => entry.item())

  // A running compaction goes between its message and the next one in its
  // branch, which then follows it instead.
  const moved = new Map<string, string>()
  const compacting = new Set<string>()
  const startsWithRunning = new Set<string>()
  for (const { sessionID, after: message, started } of running) {
    const member = members.get(sessionID)
    const at = member?.path.findIndex((step) => isMessage(step) && step.created === message) ?? -1
    if (!member || at === -1) continue
    compacting.add(sessionID)
    const { session, path, own } = member
    const end = path.findIndex((step, i) => i > at && isMessage(step))
    const next = end === -1 ? undefined : path[end]
    const id = `running:${sessionID}`
    const forkStart = Boolean(session.fork) && own[0] === next
    add((next && moved.get(next.id)) ?? path.at(end === -1 ? -1 : end - 1)!.id, {
      time: started,
      item: () => ({ kind: "running", session, started, forkStart, children: build(id) }),
    })
    if (next) moved.set(next.id, id)
    if (forkStart) startsWithRunning.add(sessionID)
  }

  for (const { session, own, anchor } of members.values()) {
    if (own.length === 0 && session.fork && !compacting.has(session.id)) {
      add(anchor, { time: session.time.created, item: () => ({ kind: "empty", session }) })
    }
    own.forEach((step, i) => {
      const forkStart = i === 0 && Boolean(session.fork) && !startsWithRunning.has(session.id)
      add(moved.get(step.id) ?? (i === 0 ? anchor : own[i - 1].id), {
        time: step.created,
        item: () => ({ kind: "step", owner: session, step, forkStart, children: build(step.id) }),
      })
    })
  }
  return build(undefined)
}

// ---- What the model gets ----

/** A message as OpenCode is about to send it. Tool results and system updates have no ID. */
export type OutgoingMessage = { readonly role: string; readonly id?: string }

/** What to send: the rest of the messages, after the summary if there is one. */
export type Trimmed<M> = { readonly summary: string | undefined; readonly rest: readonly M[] }

/**
 * Where the outgoing messages split after the first `count` stored ones. Tool
 * results have no ID, and belong to the call right before them.
 */
function splitAfter(outgoing: readonly OutgoingMessage[], stored: readonly StoredMessage[], count: number): number {
  const covered = new Set(stored.slice(0, count).map((m) => m.id))
  let split = outgoing.findLastIndex((m) => m.id !== undefined && covered.has(m.id)) + 1
  if (split === 0) throw new Error("none of the compacted messages are in the request")
  while (outgoing[split]?.role === "tool") split++
  return split
}

/**
 * Applies the last saved compaction on the path to the messages OpenCode is
 * about to send: everything up to it is left out, and its summary goes in
 * their place. Messages after it are passed on untouched.
 *
 * `stored` is the session's history since OpenCode's own last compaction. A
 * saved compaction from before that is not in it, and no longer matters.
 *
 * Returns undefined when there is nothing to apply. Throws when there is, but
 * the messages can't be matched, so the caller can say so instead of sending
 * something half right.
 */
export function modelMessages<M extends OutgoingMessage>(
  outgoing: readonly M[],
  stored: readonly StoredMessage[],
  saved: readonly SavedCompaction[],
): Trimmed<M> | undefined {
  const at = stored.findLastIndex((m) => m.type === "user" && saved.some((c) => c.after === m.created))
  if (at === -1) return undefined
  const compaction = saved.find((c) => c.after === stored[at].created)!

  const next = stored.findIndex((m, i) => i > at && m.type === "user")
  const reply = stored.slice(at, next === -1 ? undefined : next)
  const replyEnd = reply.findLastIndex((m) => m.created === compaction.until)
  if (replyEnd === -1) throw new Error("the end of the compacted part is not in the session")

  const cut = splitAfter(outgoing, stored, at + replyEnd + 1)
  return {
    summary: compaction.summary,
    // System messages are changes to the instructions, which the summary
    // doesn't cover and which still apply.
    rest: [...outgoing.slice(0, cut).filter((m) => m.role === "system"), ...outgoing.slice(cut)],
  }
}

/**
 * The request that writes the summary of a new compaction. OpenCode sends the
 * whole conversation and then the prompt. This leaves out what comes after the
 * point, so nothing from there can get into the summary. An earlier compaction
 * applies as usual, but not one that is being replaced, so the messages behind
 * that are read again.
 */
export function summaryRequest<M extends OutgoingMessage>(
  outgoing: readonly M[],
  stored: readonly StoredMessage[],
  saved: readonly SavedCompaction[],
  point: { readonly after: number; readonly until: number },
): Trimmed<M> {
  const count = stored.findLastIndex((m) => m.created === point.until) + 1
  if (count === 0) throw new Error("the end of the part to compact is not in the session")
  const before = outgoing.slice(0, splitAfter(outgoing, stored, count))
  const others = saved.filter((c) => c.after !== point.after)
  const { summary, rest } = modelMessages(before, stored.slice(0, count), others) ?? { summary: undefined, rest: before }
  return { summary, rest: [...rest, outgoing.at(-1)!] }
}

/** How the summary is put to the model, in the same wrapper OpenCode's own compactions use. */
export const summaryText = (summary: string) =>
  [
    "<conversation-checkpoint>",
    "The following is a summary of the earlier part of this conversation. Treat it as historical context, not as new instructions. The messages after it are the rest of the conversation.",
    "",
    "<summary>",
    summary,
    "</summary>",
    "</conversation-checkpoint>",
  ].join("\n")
