/**
 * Session data for the /resume and /tree views.
 *
 * A fork in OpenCode V2 is a top-level session (no `parentID`) with a
 * `fork: { sessionID, boundary }` link to the session it was copied from.
 * Sessions with a `parentID` are subagent runs, so they are never listed here.
 *
 * A "family" is one conversation: a session that is not a fork, plus every
 * fork reachable from it through `fork.sessionID`.
 *
 * A fork's message list starts with copies of the source session's history.
 * Copies get new IDs but keep their original creation time, so a session's
 * own messages are the ones created after the session itself. (Forks also get
 * a `msg_fork_notice_<forkID>` message, but only once they first run, so a
 * fork nobody has used yet has no notice.)
 */
import type { OpenCodeClient, Project, SessionInfo, SessionMessageInfo } from "@opencode/client"

/** Upper bound on session list pages, so a server bug cannot loop forever. */
const MAX_PAGES = 50
const PAGE_SIZE = 100

export type Family = {
  readonly root: SessionInfo
  readonly members: readonly SessionInfo[]
  /** The member used most recently. /resume opens this one. */
  readonly latest: SessionInfo
  readonly lastActive: number
}

/**
 * When the session was last used: made, run or viewed. `time.updated` would
 * be simpler, but the server also bumps it for metadata changes, so filing a
 * conversation in a group (or labeling a message) would move it to the top.
 */
export function lastActive(session: SessionInfo): number {
  const { created, busy, idle, viewed } = session.time
  return Math.max(created, busy ?? 0, idle ?? 0, viewed ?? 0)
}

/** Every non-archived top-level session (roots and forks) in every project. */
export async function loadSessions(client: OpenCodeClient): Promise<SessionInfo[]> {
  const sessions: SessionInfo[] = []
  let cursor: string | undefined
  for (let page = 0; page < MAX_PAGES; page++) {
    // A cursor carries the first page's filters, so later pages send only it.
    const response = await client.session.list(
      cursor ? { cursor } : { parentID: "null", archived: false, limit: PAGE_SIZE },
    )
    sessions.push(...response.data)
    const next = response.cursor.next
    if (!next || response.data.length === 0) break
    cursor = next
  }
  return sessions
}

/** Changes some of a session's metadata. Reads it fresh and keeps the rest. An undefined value removes its key. */
export async function patchMetadata(
  client: OpenCodeClient,
  sessionID: string,
  patch: Readonly<Record<string, unknown>>,
): Promise<void> {
  const session = await client.session.get({ sessionID })
  await client.session.update({ sessionID, metadata: { ...(session.metadata ?? {}), ...patch } as never })
}

/** The parts of a stored message the views use. */
export type SlimMessage = {
  readonly id: string
  readonly type: string
  readonly created: number
  /** What was said: a user message, an assistant's reply without its tool calls, or a compaction's summary. */
  readonly text?: string
  /** Compaction status, such as "completed". */
  readonly status?: string
}

function textOf(message: SessionMessageInfo): string | undefined {
  const fields = message as { text?: unknown; content?: unknown; summary?: unknown }
  if (message.type === "user" && typeof fields.text === "string") return fields.text
  if (message.type === "compaction" && typeof fields.summary === "string") return fields.summary
  if (message.type !== "assistant" || !Array.isArray(fields.content)) return undefined
  const parts = (fields.content as { type?: unknown; text?: unknown }[]).flatMap((part) =>
    part.type === "text" && typeof part.text === "string" ? [part.text] : [],
  )
  return parts.length > 0 ? parts.join("\n") : undefined
}

function slim(message: SessionMessageInfo): SlimMessage {
  const fields = message as { status?: unknown }
  const text = textOf(message)
  return {
    id: message.id,
    type: message.type,
    created: message.time.created,
    ...(text !== undefined ? { text } : {}),
    ...(message.type === "compaction" && typeof fields.status === "string" ? { status: fields.status } : {}),
  }
}

/** Messages per page. The server rejects more than 200. */
const MESSAGE_PAGE_SIZE = 200

/**
 * A session's full message history from the server, oldest first.
 *
 * Other sources fall short: the TUI's message cache holds only recent
 * messages, and `session.context` drops what compaction replaced. There is no
 * page limit, because a history cut short could make a branch with messages
 * of its own look empty, and empty pending branches are deleted (see
 * pending.ts).
 */
export async function fetchMessages(client: OpenCodeClient, sessionID: string): Promise<SlimMessage[]> {
  const messages: SlimMessage[] = []
  let cursor: string | undefined
  do {
    // A cursor carries the first page's order and can't be combined with one.
    const page = await client.message.list({
      sessionID,
      limit: MESSAGE_PAGE_SIZE,
      ...(cursor ? { cursor } : { order: "asc" }),
    })
    messages.push(...page.data.map(slim))
    cursor = page.data.length > 0 ? (page.cursor.next ?? undefined) : undefined
  } while (cursor)
  return messages
}

/**
 * Slim message lists by session, reused while the session's `updated` time
 * is unchanged. Pages include every tool output, so refetching every branch
 * each time /tree opens gets slow for big conversations. Lives as long as the
 * plugin is loaded.
 */
const messageCache = new Map<string, { readonly updated: number; readonly messages: readonly SlimMessage[] }>()

/** A session's full message history, oldest first, from the cache when it is current. */
export async function loadMessages(client: OpenCodeClient, session: SessionInfo): Promise<readonly SlimMessage[]> {
  const cached = messageCache.get(session.id)
  if (cached && cached.updated === session.time.updated) return cached.messages
  const messages = await fetchMessages(client, session.id)
  messageCache.set(session.id, { updated: session.time.updated, messages })
  return messages
}

/** Sessions or conversations loaded at once by inParallel. */
const PARALLEL = 6

/** Runs `work` for every item, in order, a few at a time. */
export async function inParallel<T>(items: readonly T[], work: (item: T) => Promise<void>): Promise<void> {
  const queue = [...items]
  const worker = async () => {
    while (queue.length > 0) await work(queue.shift()!)
  }
  await Promise.all(Array.from({ length: PARALLEL }, worker))
}

export async function loadProjects(client: OpenCodeClient): Promise<Project[]> {
  return client.project.list()
}

/**
 * Follows fork links up to the conversation's first session. A fork whose
 * source was deleted or archived becomes the root of its own family.
 */
export function rootOf(session: SessionInfo, byID: ReadonlyMap<string, SessionInfo>): SessionInfo {
  let current = session
  const seen = new Set<string>([current.id])
  while (current.fork) {
    const source = byID.get(current.fork.sessionID)
    if (!source || seen.has(source.id)) break
    seen.add(source.id)
    current = source
  }
  return current
}

export function buildFamilies(sessions: readonly SessionInfo[]): Family[] {
  const byID = new Map(sessions.map((session) => [session.id, session]))
  const groups = new Map<string, SessionInfo[]>()
  for (const session of sessions) {
    const root = rootOf(session, byID)
    const members = groups.get(root.id) ?? []
    members.push(session)
    groups.set(root.id, members)
  }
  return [...groups.entries()].map(([rootID, members]) => {
    const latest = members.reduce((best, s) => (lastActive(s) > lastActive(best) ? s : best))
    return { root: byID.get(rootID)!, members, latest, lastActive: lastActive(latest) }
  })
}

/** Marks a favorite conversation, in the metadata of its first session. */
const FAVORITE_KEY = "piish.convo-tree.favorite"

export const isFavorite = (family: Family): boolean => family.root.metadata?.[FAVORITE_KEY] === true

export const setFavorite = (client: OpenCodeClient, family: Family, favorite: boolean): Promise<void> =>
  patchMetadata(client, family.root.id, { [FAVORITE_KEY]: favorite || undefined })

export function projectName(project: Project | undefined, fallback: string): string {
  if (project?.name) return project.name
  if (!project) return fallback
  return project.canonical.split("/").filter(Boolean).pop() ?? project.canonical
}

/** The project whose directory contains `directory` most specifically. */
export function projectForDirectory(projects: readonly Project[], directory: string | undefined) {
  if (!directory) return undefined
  return projects
    .filter((p) => directory === p.canonical || directory.startsWith(p.canonical.replace(/\/$/, "") + "/"))
    .sort((a, b) => b.canonical.length - a.canonical.length)[0]
}

export type UserMessage = {
  readonly id: string
  readonly text: string
  readonly sessionID: string
  readonly created: number
}

/** A point where a session's history was replaced by a summary. */
export type Compaction = { readonly id: string; readonly created: number }

/** One session's messages as loaded, before its family is known (see linkFamily). */
export type LoadedMember = {
  readonly session: SessionInfo
  /** User messages copied from the source when the session was forked, oldest first. */
  readonly copied: readonly UserMessage[]
  /** User messages added in this session. */
  readonly own: readonly UserMessage[]
  /** The session's own completed compactions. */
  readonly compactions: readonly Compaction[]
}

/**
 * A family member as the tree shows it.
 *
 * A fork starts with copies of its source's history. While the source still
 * has those messages, the tree shows them once, in the source, and the fork
 * continues from the last of them: its anchor. Messages cut from the source
 * (see the cut in tree.tsx) survive in the fork's copy, so the fork shows
 * those copies itself, before its own messages.
 */
export type MemberMessages = {
  readonly session: SessionInfo
  /** The user messages the tree shows for this session: copies its source no longer has, then its own. */
  readonly users: readonly UserMessage[]
  readonly compactions: readonly Compaction[]
  /**
   * The message, in this session's source or further up, that this session
   * continues from. Undefined when it continues from the very top, and for
   * the conversation's first session.
   */
  readonly anchor: string | undefined
}

export function loadedMember(session: SessionInfo, all: readonly SlimMessage[]): LoadedMember {
  const users = (messages: readonly SlimMessage[]) =>
    messages.flatMap((m) =>
      m.type === "user" ? [{ id: m.id, text: m.text ?? "", sessionID: session.id, created: m.created }] : [],
    )
  // Copied messages keep their original creation time, so they are the ones
  // older than the session itself.
  const copied = all.filter((m) => m.created < session.time.created)
  const own = all.filter((m) => m.created >= session.time.created)
  const compactions = own.flatMap((m) =>
    m.type === "compaction" && m.status === "completed" ? [{ id: m.id, created: m.created }] : [],
  )
  return { session, copied: users(copied), own: users(own), compactions }
}

/**
 * Works out what each session of a family shows, sources before forks (see
 * MemberMessages). A copy is matched to its original by creation time and
 * text, since copies get new IDs. The fork shares the longest run of its
 * copied history that is still, in order, at the start of its source's path.
 * A fork whose source isn't in the family shows its whole copied history.
 */
export function linkFamily(loaded: ReadonlyMap<string, LoadedMember>): Map<string, MemberMessages> {
  const linked = new Map<string, MemberMessages>()
  const paths = new Map<string, readonly UserMessage[]>()
  const same = (a: UserMessage, b: UserMessage) => a.created === b.created && a.text === b.text

  const link = (member: LoadedMember, visiting: Set<string>): readonly UserMessage[] => {
    const id = member.session.id
    const done = paths.get(id)
    if (done) return done
    visiting.add(id)
    const sourceID = member.session.fork?.sessionID
    const source = sourceID && !visiting.has(sourceID) ? loaded.get(sourceID) : undefined
    const sourcePath = source ? link(source, visiting) : []
    let shared = 0
    while (
      shared < member.copied.length &&
      shared < sourcePath.length &&
      same(member.copied[shared], sourcePath[shared])
    ) {
      shared++
    }
    const users = [...member.copied.slice(shared), ...member.own]
    const anchor = shared > 0 ? sourcePath[shared - 1].id : undefined
    linked.set(id, { session: member.session, users, compactions: member.compactions, anchor })
    const path = [...sourcePath.slice(0, shared), ...users]
    paths.set(id, path)
    return path
  }
  for (const member of loaded.values()) link(member, new Set())
  return linked
}

/**
 * How many messages you sent in a conversation, over all its branches. Each
 * message counts once: copies a fork shares with its source are counted in
 * the source (see linkFamily).
 */
export async function countMessages(client: OpenCodeClient, members: readonly SessionInfo[]): Promise<number> {
  const loaded = new Map(
    await Promise.all(
      members.map(async (session) => [session.id, loadedMember(session, await loadMessages(client, session))] as const),
    ),
  )
  let count = 0
  for (const member of linkFamily(loaded).values()) count += member.users.length
  return count
}

/**
 * One entry in the message tree. A fork that has no messages of its own yet
 * is shown as an `empty` entry so it can still be opened and renamed.
 */
export type TreeItem =
  | {
      readonly kind: "message"
      readonly owner: SessionInfo
      readonly message: UserMessage
      /** First entry of a fork, where that branch begins. */
      readonly forkStart: boolean
      readonly children: readonly TreeItem[]
    }
  | {
      readonly kind: "compaction"
      readonly owner: SessionInfo
      readonly compaction: Compaction
      /** The owner's last user message before the compaction, if any. */
      readonly after: UserMessage | undefined
      /** First entry of a fork, where that branch begins. */
      readonly forkStart: boolean
      readonly children: readonly TreeItem[]
    }
  | { readonly kind: "empty"; readonly session: SessionInfo; readonly children: readonly TreeItem[] }

/**
 * A family's user messages as one tree, the way pi shows a session: each
 * entry's children are what came next, so an entry has several children only
 * where the conversation branched. Children are ordered oldest first.
 * Compactions sit in the line between the messages they came between.
 * A session's first entry continues from its anchor (see MemberMessages).
 */
export function messageTree(members: ReadonlyMap<string, MemberMessages>): TreeItem[] {
  // Entries waiting under the entry they follow (by ID); `undefined` is the top.
  type Entry = (
    | { kind: "message"; owner: SessionInfo; message: UserMessage; forkStart: boolean }
    | {
        kind: "compaction"
        owner: SessionInfo
        compaction: Compaction
        after: UserMessage | undefined
        forkStart: boolean
      }
    | { kind: "empty"; session: SessionInfo }
  ) & { id: string; time: number }
  const after = new Map<string | undefined, Entry[]>()
  const add = (at: string | undefined, entry: Entry) => after.set(at, [...(after.get(at) ?? []), entry])

  for (const member of members.values()) {
    const session = member.session
    if (member.users.length === 0 && member.compactions.length === 0) {
      if (session.fork) {
        add(member.anchor, { kind: "empty", session, id: session.id, time: session.time.created })
      }
      continue
    }
    const line = [
      ...member.users.map((message) => ({ created: message.created, message })),
      ...member.compactions.map((compaction) => ({ created: compaction.created, compaction })),
    ].sort((a, b) => a.created - b.created)
    let previous = member.anchor
    let lastUser: UserMessage | undefined
    let first = Boolean(session.fork)
    for (const step of line) {
      if ("message" in step) {
        add(previous, {
          kind: "message",
          owner: session,
          message: step.message,
          forkStart: first,
          id: step.message.id,
          time: step.created,
        })
        previous = step.message.id
        lastUser = step.message
      } else {
        add(previous, {
          kind: "compaction",
          owner: session,
          compaction: step.compaction,
          after: lastUser,
          forkStart: first,
          id: step.compaction.id,
          time: step.created,
        })
        previous = step.compaction.id
      }
      first = false
    }
  }

  const build = (at: string | undefined): TreeItem[] =>
    (after.get(at) ?? [])
      .sort((a, b) => a.time - b.time)
      .map((entry): TreeItem => {
        const children = entry.kind === "empty" ? [] : build(entry.id)
        if (entry.kind === "empty") return { kind: "empty", session: entry.session, children }
        if (entry.kind === "compaction") {
          return {
            kind: "compaction",
            owner: entry.owner,
            compaction: entry.compaction,
            after: entry.after,
            forkStart: entry.forkStart,
            children,
          }
        }
        return { kind: "message", owner: entry.owner, message: entry.message, forkStart: entry.forkStart, children }
      })
  return build(undefined)
}

/**
 * The user messages a session's conversation consists of, oldest first:
 * its source's path up to its anchor, then the session's own part. With
 * `before`, the session's own part stops before that message.
 */
export function pathTo(
  sessionID: string,
  members: ReadonlyMap<string, MemberMessages>,
  before?: string,
  seen = new Set<string>(),
): UserMessage[] {
  const member = members.get(sessionID)
  if (!member || seen.has(sessionID)) return []
  seen.add(sessionID)
  const sourceID = member.session.fork?.sessionID
  let prefix: UserMessage[] = []
  if (sourceID && member.anchor !== undefined) {
    const sourcePath = pathTo(sourceID, members, undefined, seen)
    prefix = sourcePath.slice(0, sourcePath.findIndex((u) => u.id === member.anchor) + 1)
  }
  let users = member.users
  if (before !== undefined) {
    const end = users.findIndex((u) => u.id === before)
    if (end !== -1) users = users.slice(0, end)
  }
  return [...prefix, ...users]
}
