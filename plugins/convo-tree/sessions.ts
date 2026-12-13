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

export function lastActive(session: SessionInfo): number {
  return Math.max(session.time.updated, session.time.viewed ?? 0)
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

/**
 * A session's full message history, oldest first.
 *
 * Other sources fall short: the TUI's message cache holds only recent
 * messages, `session.context` drops what compaction replaced, and the plugin
 * client has no paged message list. Export returns everything, including
 * tool output, so it is heavier but complete.
 */
export async function loadMessages(client: OpenCodeClient, sessionID: string): Promise<readonly SessionMessageInfo[]> {
  const exported = await client.experimental.session.export({ sessionID })
  return exported.messages as readonly SessionMessageInfo[]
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

/** One family member's messages, split into what it copied and what it added. */
export type MemberMessages = {
  readonly session: SessionInfo
  /** Every message in the session, copied history included, in order. */
  readonly all: readonly SessionMessageInfo[]
  /** Index in `all` of each message, for locating fork boundaries. */
  readonly position: ReadonlyMap<string, number>
  /** The session's own user messages, not the copied ones. */
  readonly users: readonly UserMessage[]
}

export function memberMessages(session: SessionInfo, all: readonly SessionMessageInfo[]): MemberMessages {
  const own = all.filter((m) => m.time.created >= session.time.created)
  const users = own.flatMap((m) =>
    m.type === "user"
      ? [{ id: m.id, text: (m as { text?: string }).text ?? "", sessionID: session.id, created: m.time.created }]
      : [],
  )
  return { session, all, position: new Map(all.map((m, i) => [m.id, i])), users }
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
  | { readonly kind: "empty"; readonly session: SessionInfo; readonly children: readonly TreeItem[] }

/**
 * A family's user messages as one tree, the way pi shows a session: each
 * message's children are what came next, so a message has several children
 * only where the conversation branched. Children are ordered oldest first.
 *
 * A session's first own message continues from where the session was forked:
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

  // Entries waiting under the message they follow; `undefined` is the top.
  type Pending =
    | { kind: "message"; owner: SessionInfo; message: UserMessage; forkStart: boolean; time: number }
    | { kind: "empty"; session: SessionInfo; time: number }
  const after = new Map<string | undefined, Pending[]>()
  const add = (at: string | undefined, entry: Pending) => after.set(at, [...(after.get(at) ?? []), entry])

  for (const member of members.values()) {
    const session = member.session
    if (member.users.length === 0) {
      if (session.fork) add(startOf(session, new Set()), { kind: "empty", session, time: session.time.created })
      continue
    }
    member.users.forEach((message, i) =>
      add(i === 0 ? startOf(session, new Set()) : member.users[i - 1].id, {
        kind: "message",
        owner: session,
        message,
        forkStart: i === 0 && Boolean(session.fork),
        time: message.created,
      }),
    )
  }

  const build = (at: string | undefined): TreeItem[] =>
    (after.get(at) ?? [])
      .sort((a, b) => a.time - b.time)
      .map((entry) =>
        entry.kind === "empty"
          ? { kind: "empty", session: entry.session, children: [] }
          : {
              kind: "message",
              owner: entry.owner,
              message: entry.message,
              forkStart: entry.forkStart,
              children: build(entry.message.id),
            },
      )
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
