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

/** The parts of a stored message the views use. */
export type SlimMessage = {
  readonly id: string
  readonly type: string
  readonly created: number
  /** User message text. */
  readonly text?: string
  /** Compaction status, such as "completed". */
  readonly status?: string
}

function slim(message: SessionMessageInfo): SlimMessage {
  const fields = message as { text?: unknown; status?: unknown }
  return {
    id: message.id,
    type: message.type,
    created: message.time.created,
    ...(message.type === "user" && typeof fields.text === "string" ? { text: fields.text } : {}),
    ...(message.type === "compaction" && typeof fields.status === "string" ? { status: fields.status } : {}),
  }
}

/**
 * Slim message lists by session, reused while the session's `updated` time
 * is unchanged. Exports include every tool output, so refetching every
 * branch each time /tree opens gets slow for big conversations. Lives as long
 * as the plugin is loaded.
 */
const messageCache = new Map<string, { readonly updated: number; readonly messages: readonly SlimMessage[] }>()

/**
 * A session's full message history, oldest first.
 *
 * Other sources fall short: the TUI's message cache holds only recent
 * messages, `session.context` drops what compaction replaced, and the plugin
 * client has no paged message list. Export returns everything, so it is
 * heavier but complete. Only the slim fields are kept, and they are cached.
 */
export async function loadMessages(client: OpenCodeClient, session: SessionInfo): Promise<readonly SlimMessage[]> {
  const cached = messageCache.get(session.id)
  if (cached && cached.updated === session.time.updated) return cached.messages
  const exported = await client.experimental.session.export({ sessionID: session.id })
  const messages = (exported.messages as readonly SessionMessageInfo[]).map(slim)
  messageCache.set(session.id, { updated: session.time.updated, messages })
  return messages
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

/** One family member's messages, split into what it copied and what it added. */
export type MemberMessages = {
  readonly session: SessionInfo
  /** Index of each message in the session, copied history included, for locating fork boundaries. */
  readonly position: ReadonlyMap<string, number>
  /** The session's own user messages, not the copied ones. */
  readonly users: readonly UserMessage[]
  /** The session's own completed compactions. */
  readonly compactions: readonly Compaction[]
}

export function memberMessages(session: SessionInfo, all: readonly SlimMessage[]): MemberMessages {
  const own = all.filter((m) => m.created >= session.time.created)
  const users = own.flatMap((m) =>
    m.type === "user" ? [{ id: m.id, text: m.text ?? "", sessionID: session.id, created: m.created }] : [],
  )
  const compactions = own.flatMap((m) =>
    m.type === "compaction" && m.status === "completed" ? [{ id: m.id, created: m.created }] : [],
  )
  return { session, position: new Map(all.map((m, i) => [m.id, i])), users, compactions }
}

/**
 * Where a fork leaves its source: the source's last own user message whose
 * turn the fork keeps. `undefined` means the fork keeps none of the source's
 * own user messages, for example when it was forked inside history the source
 * itself had copied.
 */
export function forkAnchor(source: MemberMessages, fork: SessionInfo): string | undefined {
  const boundary = fork.fork?.boundary
  if (!boundary) return undefined
  const index = source.position.get(boundary.messageID)
  if (index === undefined) return undefined
  const cutoff = boundary.type === "before" ? index : index + 1
  let anchor: string | undefined
  for (const user of source.users) {
    if ((source.position.get(user.id) ?? Infinity) < cutoff) anchor = user.id
  }
  return anchor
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
      /** First message of a fork, where that branch begins. */
      readonly forkStart: boolean
      readonly children: readonly TreeItem[]
    }
  | {
      readonly kind: "compaction"
      readonly owner: SessionInfo
      readonly compaction: Compaction
      /** The owner's last user message before the compaction, if any. */
      readonly after: UserMessage | undefined
      readonly children: readonly TreeItem[]
    }
  | { readonly kind: "empty"; readonly session: SessionInfo; readonly children: readonly TreeItem[] }

/**
 * A family's user messages as one tree, the way pi shows a session: each
 * entry's children are what came next, so an entry has several children only
 * where the conversation branched. Children are ordered oldest first.
 * Compactions sit in the line between the messages they came between.
 *
 * A session's first own entry continues from where the session was forked:
 * its fork anchor in the source session. A fork that keeps none of its
 * source's own messages continues from wherever the source itself began.
 */
export function messageTree(members: ReadonlyMap<string, MemberMessages>): TreeItem[] {
  const startOf = (session: SessionInfo, seen: Set<string>): string | undefined => {
    if (!session.fork || seen.has(session.id)) return undefined
    seen.add(session.id)
    const source = members.get(session.fork.sessionID)
    if (!source) return undefined
    return forkAnchor(source, session) ?? startOf(source.session, seen)
  }

  // Entries waiting under the entry they follow (by ID); `undefined` is the top.
  type Entry = (
    | { kind: "message"; owner: SessionInfo; message: UserMessage; forkStart: boolean }
    | { kind: "compaction"; owner: SessionInfo; compaction: Compaction; after: UserMessage | undefined }
    | { kind: "empty"; session: SessionInfo }
  ) & { id: string; time: number }
  const after = new Map<string | undefined, Entry[]>()
  const add = (at: string | undefined, entry: Entry) => after.set(at, [...(after.get(at) ?? []), entry])

  for (const member of members.values()) {
    const session = member.session
    if (member.users.length === 0 && member.compactions.length === 0) {
      if (session.fork) {
        add(startOf(session, new Set()), { kind: "empty", session, id: session.id, time: session.time.created })
      }
      continue
    }
    const line = [
      ...member.users.map((message) => ({ created: message.created, message })),
      ...member.compactions.map((compaction) => ({ created: compaction.created, compaction })),
    ].sort((a, b) => a.created - b.created)
    let previous = startOf(session, new Set())
    let lastUser: UserMessage | undefined
    let firstMessage = true
    for (const step of line) {
      if ("message" in step) {
        add(previous, {
          kind: "message",
          owner: session,
          message: step.message,
          forkStart: firstMessage && Boolean(session.fork),
          id: step.message.id,
          time: step.created,
        })
        previous = step.message.id
        lastUser = step.message
        firstMessage = false
      } else {
        add(previous, {
          kind: "compaction",
          owner: session,
          compaction: step.compaction,
          after: lastUser,
          id: step.compaction.id,
          time: step.created,
        })
        previous = step.compaction.id
      }
    }
  }

  const build = (at: string | undefined): TreeItem[] =>
    (after.get(at) ?? [])
      .sort((a, b) => a.time - b.time)
      .map((entry): TreeItem => {
        const children = entry.kind === "empty" ? [] : build(entry.id)
        if (entry.kind === "empty") return { kind: "empty", session: entry.session, children }
        if (entry.kind === "compaction") {
          return { kind: "compaction", owner: entry.owner, compaction: entry.compaction, after: entry.after, children }
        }
        return { kind: "message", owner: entry.owner, message: entry.message, forkStart: entry.forkStart, children }
      })
  return build(undefined)
}

/**
 * The user messages a session's conversation consists of, oldest first:
 * the kept part of each ancestor, then the session's own messages. With
 * `before`, the session's own part stops before that message.
 */
export function pathTo(
  sessionID: string,
  members: ReadonlyMap<string, MemberMessages>,
  before?: string,
): UserMessage[] {
  const chain: MemberMessages[] = []
  const seen = new Set<string>()
  let current = members.get(sessionID)
  while (current && !seen.has(current.session.id)) {
    seen.add(current.session.id)
    chain.unshift(current)
    const source = current.session.fork?.sessionID
    current = source ? members.get(source) : undefined
  }
  const path: UserMessage[] = []
  chain.forEach((member, i) => {
    const next = chain[i + 1]
    let users = member.users
    if (next) {
      const anchor = forkAnchor(member, next.session)
      const end = anchor === undefined ? 0 : users.findIndex((u) => u.id === anchor) + 1
      users = users.slice(0, end)
    } else if (before !== undefined) {
      const end = users.findIndex((u) => u.id === before)
      users = end === -1 ? users : users.slice(0, end)
    }
    path.push(...users)
  })
  return path
}
