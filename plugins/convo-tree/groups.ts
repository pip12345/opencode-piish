/**
 * Groups: folders for conversations inside a project in /resume.
 *
 * A conversation's group is stored in the metadata of its first session
 * under GROUP_KEY. No value means the conversation hasn't been sorted yet. An
 * empty string means you took it out of every group, and auto-sorting leaves
 * it alone.
 *
 * Unsorted conversations are sorted by the model selected in the prompt, in
 * one request with their titles and the groups that already exist.
 */
import type { Context } from "@opencode/plugin/tui/context"
import type { SessionInfo } from "@opencode/client"

export const GROUP_KEY = "piish.convo-tree.group"

/** Longest group name kept from the model, so a rambling answer can't make a huge folder name. */
const MAX_NAME = 30

export function groupOf(session: SessionInfo): string | undefined {
  const value = session.metadata?.[GROUP_KEY]
  return typeof value === "string" ? value : undefined
}

/** Puts a conversation in a group, or in none with "". Reads the metadata fresh and keeps the rest. */
export async function setGroup(context: Context, sessionID: string, group: string): Promise<void> {
  const session = await context.client.session.get({ sessionID })
  await context.client.session.update({
    sessionID,
    metadata: { ...(session.metadata ?? {}), [GROUP_KEY]: group } as never,
  })
}

/** Unsorted conversations that auto-sorting can work with: they need a title to go on. */
export function unsorted(roots: readonly SessionInfo[]): SessionInfo[] {
  return roots.filter((s) => groupOf(s) === undefined && s.title?.trim())
}

function sortPrompt(todo: readonly SessionInfo[], roots: readonly SessionInfo[]): string {
  const examples = new Map<string, string[]>()
  for (const session of roots) {
    const group = groupOf(session)
    if (!group || !session.title) continue
    const titles = examples.get(group) ?? []
    if (titles.length < 3) titles.push(session.title)
    examples.set(group, titles)
  }
  return [
    "Sort these conversations into groups by topic, like folders.",
    "",
    examples.size > 0
      ? ["Existing groups, with example conversations:", ...[...examples].map(([g, t]) => `- ${g}: ${t.join("; ")}`)].join(
          "\n",
        )
      : "There are no groups yet.",
    "",
    "Reuse an existing group whenever it fits. Otherwise make a new one: 1 to 3 words, broad enough to hold",
    'similar conversations later (for example "Linux desktop", not "KDE trash fix"). Aim for a handful of',
    "groups, not one per conversation.",
    "",
    "Conversations:",
    ...todo.map((session, i) => `${i + 1}. ${session.title}`),
    "",
    'Answer with only a JSON object from each number to its group, like {"1": "Cars", "2": "Linux desktop"}.',
  ].join("\n")
}

/**
 * Sorts unsorted conversations with the model selected in the prompt.
 * `roots` are the first sessions of every conversation, so existing groups
 * can be reused. Returns how many were sorted. Does nothing without a model.
 */
export async function autoSort(context: Context, roots: readonly SessionInfo[]): Promise<number> {
  const model = context.ui.model.current()
  const todo = unsorted(roots)
  if (!model || todo.length === 0) return 0
  const { text } = await context.client.experimental.generate.text({
    prompt: sortPrompt(todo, roots),
    model: { id: model.modelID, providerID: model.providerID, variant: model.variant },
  })
  const json = text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1)
  const answer = JSON.parse(json) as Record<string, unknown>
  const sorted = todo.flatMap((session, i) => {
    const group = answer[String(i + 1)]
    return typeof group === "string" && group.trim() ? [{ session, group: group.trim().slice(0, MAX_NAME) }] : []
  })
  await Promise.all(sorted.map(({ session, group }) => setGroup(context, session.id, group)))
  return sorted.length
}
