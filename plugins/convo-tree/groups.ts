/**
 * Groups: folders for conversations inside a project in /resume.
 *
 * A conversation's group is stored in the metadata of its first session
 * under GROUP_KEY. It is a path: "Gaming/s&box" is the group "s&box" inside
 * "Gaming". A group exists as long as a conversation is in it. No value means
 * the conversation hasn't been sorted yet. An empty string means it is kept
 * out of every group.
 *
 * A small model does the sorting (see model.ts), in one request with every
 * title and group. It files unsorted conversations, and it may move one it
 * filed earlier deeper, once enough of a group is about the same thing to get
 * a subgroup. It never moves a conversation you placed yourself, which
 * PLACED_KEY marks.
 */
import type { Context } from "@opencode/plugin/tui/context"
import type { SessionInfo } from "@opencode/client"
import { askJSON, type SmallModel } from "./model"

export const GROUP_KEY = "piish.convo-tree.group"
const PLACED_KEY = "piish.convo-tree.group-placed"

/** Longest name of one group kept from the model, so a rambling answer can't make a huge folder name. */
const MAX_NAME = 30
/** How deep the model nests. You can go deeper by hand. */
const MAX_DEPTH = 2
/** Conversations about one thing before the model gives it a subgroup. */
const MIN_SUBGROUP = 3

export function groupOf(session: SessionInfo): string | undefined {
  const value = session.metadata?.[GROUP_KEY]
  return typeof value === "string" ? value : undefined
}

const segments = (path: string) =>
  path
    .split("/")
    .map((name) => name.trim())
    .filter(Boolean)

/** A typed or generated path without stray spaces or empty parts. */
export const cleanPath = (path: string) => segments(path).join("/")

/** The group itself and every group it is inside, outermost first. */
export const withParents = (path: string): string[] => {
  const names = segments(path)
  return names.map((_, i) => names.slice(0, i + 1).join("/"))
}

/** Whether `path` is `group` or somewhere inside it. */
export const isInside = (path: string, group: string) => path === group || path.startsWith(`${group}/`)

/**
 * Puts a conversation in a group, or in none with "". `placed` marks it as
 * your own choice, which sorting leaves alone. Reads the metadata fresh and
 * keeps the rest.
 */
export async function setGroup(
  context: Context,
  sessionID: string,
  group: string,
  options: { readonly placed?: boolean } = {},
): Promise<void> {
  const session = await context.client.session.get({ sessionID })
  await context.client.session.update({
    sessionID,
    metadata: {
      ...(session.metadata ?? {}),
      [GROUP_KEY]: group,
      ...(options.placed ? { [PLACED_KEY]: true } : {}),
    } as never,
  })
}

/** Unsorted conversations that auto-sorting can work with: they need a title to go on. */
export function unsorted(roots: readonly SessionInfo[]): SessionInfo[] {
  return roots.filter((s) => groupOf(s) === undefined && s.title?.trim())
}

function sortPrompt(todo: readonly SessionInfo[], filed: readonly SessionInfo[]): string {
  const byGroup = new Map<string, string[]>()
  filed.forEach((session, i) => {
    const group = groupOf(session)!
    byGroup.set(group, [...(byGroup.get(group) ?? []), `  ${todo.length + i + 1}. ${session.title ?? "Untitled"}`])
  })
  return [
    "Sort conversations into groups by topic, like folders.",
    "",
    "New conversations:",
    ...todo.map((session, i) => `${i + 1}. ${session.title}`),
    "",
    ...(byGroup.size > 0
      ? ["Conversations already in groups:", ...[...byGroup].sort().flatMap(([group, lines]) => [`${group}:`, ...lines])]
      : ["There are no groups yet."]),
    "",
    "1. Give every new conversation a group. Reuse an existing one whenever it fits. Otherwise make a new one: 1 to 3",
    '   words, broad enough to hold similar conversations later (for example "Linux desktop", not "KDE trash fix").',
    "   Aim for a handful of broad groups, not one per conversation.",
    `2. When at least ${MIN_SUBGROUP} conversations in a group, new ones included, are about the same specific game, project,`,
    '   product or program, put all of those in a subgroup named after it, written as "Group/Subgroup" (for example',
    '   "Gaming/Minecraft"). This can move conversations that are already in the group. Only do this for one clear,',
    "   specific thing they share, not for a looser theme. Leave the rest of the group where it is. Subgroups can't",
    "   have subgroups.",
    "",
    "Answer with only a JSON object from number to group. Include every new conversation, and of the others only the",
    'ones that move into a subgroup. Example: {"1": "Cars", "2": "Gaming/Minecraft", "14": "Gaming/Minecraft"}',
  ].join("\n")
}

/**
 * Sorts unsorted conversations with `model`. `roots` are the first sessions
 * of every conversation, so existing groups can be reused and subdivided.
 * Returns how many conversations were filed or moved.
 */
export async function autoSort(context: Context, model: SmallModel, roots: readonly SessionInfo[]): Promise<number> {
  const todo = unsorted(roots)
  if (todo.length === 0) return 0
  const filed = roots.filter((s) => groupOf(s))
  const answer = (await askJSON(context, model, sortPrompt(todo, filed))) as Record<string, unknown>

  const moves = new Map<SessionInfo, string>()
  ;[...todo, ...filed].forEach((session, i) => {
    const value = answer[String(i + 1)]
    if (typeof value !== "string") return
    const to = segments(value)
      .slice(0, MAX_DEPTH)
      .map((name) => name.slice(0, MAX_NAME).trim())
      .join("/")
    if (!to) return
    const from = groupOf(session)
    // A filed conversation can only go deeper inside its own group.
    if (from && (to === from || !isInside(to, from) || session.metadata?.[PLACED_KEY] === true)) return
    moves.set(session, to)
  })

  // The model can miscount, so a new subgroup that ends up too small is
  // undone: its conversations go to the group around it.
  const existing = new Set(filed.flatMap((s) => withParents(groupOf(s)!)))
  const sizes = new Map<string, number>()
  for (const to of moves.values()) sizes.set(to, (sizes.get(to) ?? 0) + 1)
  for (const [session, to] of moves) {
    if (!to.includes("/") || existing.has(to) || sizes.get(to)! >= MIN_SUBGROUP) continue
    const parent = segments(to)[0]
    if (groupOf(session) === parent) moves.delete(session)
    else moves.set(session, parent)
  }

  await Promise.all([...moves].map(([session, to]) => setGroup(context, session.id, to)))
  return moves.size
}
