/**
 * Loads session data for the /resume and /tree views. How sessions fit
 * together into one tree is in chat.ts.
 *
 * A fork in OpenCode V2 is a top-level session (no `parentID`) with a
 * `fork: { sessionID, boundary }` link to the session it was copied from.
 * Sessions with a `parentID` are subagent runs, so they are never listed here.
 *
 * A "family" is one conversation: a session that is not a fork, plus every
 * fork reachable from it through `fork.sessionID`.
 */
import type { JsonValue, OpenCodeClient, Project, SessionInfo, SessionMessageInfo } from "@opencode/client"
import { historyOf, linkFamily, messagesIn, type Member, type StoredMessage } from "./chat"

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

/** Whether a session is working right now, by the times the server keeps on it (see activity.tsx). */
export const isBusy = ({ time }: SessionInfo): boolean => time.busy !== undefined && time.busy > (time.idle ?? -Infinity)

/** What patchMetadata needs of a client. A server plugin's context has it too. */
type SessionClient = { readonly session: Pick<OpenCodeClient["session"], "get" | "update"> }

/** Changes to a session's metadata by key. An undefined value removes the key. */
export type MetadataPatch = Readonly<Record<string, JsonValue | undefined>>

/**
 * Changes some of a session's metadata, and optionally its title along with
 * it. OpenCode only replaces metadata as a whole, so this reads it fresh and
 * keeps the rest. A function gets the fresh session, for a change that depends
 * on what is there. All of convo-tree's metadata is saved through here.
 */
export async function patchMetadata(
  client: SessionClient,
  sessionID: string,
  patch: MetadataPatch | ((session: SessionInfo) => MetadataPatch),
  title?: string,
): Promise<void> {
  const session = await client.session.get({ sessionID })
  const changed = { ...session.metadata, ...(typeof patch === "function" ? patch(session) : patch) }
  const metadata = Object.fromEntries(
    Object.entries(changed).filter((entry): entry is [string, JsonValue] => entry[1] !== undefined),
  )
  await client.session.update({ sessionID, metadata, ...(title ? { title } : {}) })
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

/** The size of the context up to and including a reply, as ctx-bar counts it. An interrupted one often has none. */
function tokensOf(message: SessionMessageInfo): number | undefined {
  if (message.type !== "assistant" || !message.tokens) return undefined
  const { input, output, reasoning, cache } = message.tokens
  return input + output + reasoning + cache.read + cache.write || undefined
}

function slim(message: SessionMessageInfo): StoredMessage {
  const fields = message as { status?: unknown }
  const text = textOf(message)
  const tokens = tokensOf(message)
  return {
    id: message.id,
    type: message.type,
    created: message.time.created,
    ...(text !== undefined ? { text } : {}),
    ...(tokens !== undefined ? { tokens } : {}),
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
export async function fetchMessages(client: OpenCodeClient, sessionID: string): Promise<StoredMessage[]> {
  const messages: StoredMessage[] = []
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
const messageCache = new Map<string, { readonly updated: number; readonly messages: readonly StoredMessage[] }>()

/** A session's full message history, oldest first, from the cache when it is current. */
export async function loadMessages(client: OpenCodeClient, session: SessionInfo): Promise<readonly StoredMessage[]> {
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

/** The sessions of one conversation, linked into a tree (see chat.ts). */
export async function loadFamily(
  client: OpenCodeClient,
  members: readonly SessionInfo[],
): Promise<Map<string, Member>> {
  const histories = await Promise.all(
    members.map(async (session) => ({ session, steps: historyOf(session, await loadMessages(client, session)) })),
  )
  return linkFamily(new Map(histories.map((history) => [history.session.id, history])))
}

/**
 * How many messages you sent in a conversation, over all its branches. Copies
 * in forks count as the same message.
 */
export async function countMessages(client: OpenCodeClient, members: readonly SessionInfo[]): Promise<number> {
  const messages = new Set<string>()
  for (const { own } of (await loadFamily(client, members)).values()) {
    for (const { created, text } of messagesIn(own)) messages.add(`${created}\n${text}`)
  }
  return messages.size
}
