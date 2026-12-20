/**
 * Groups: folders for conversations inside a project in /resume.
 *
 * A conversation's group is stored in the metadata of its first session
 * under GROUP_KEY. No value means the conversation hasn't been sorted yet. An
 * empty string means you took it out of every group, and auto-sorting leaves
 * it alone.
 *
 * Unsorted conversations are sorted by a small, fast model (see sortModel),
 * in one request with their titles and the groups that already exist.
 */
import type { Context } from "@opencode/plugin/tui/context"
import type { ModelInfo, SessionInfo } from "@opencode/client"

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

export type SortModel = {
  readonly providerID: string
  readonly id: string
  readonly variant?: string
  readonly name: string
}

/**
 * The model that sorts conversations. Sorting only needs titles read and
 * short names written, so a small, fast model is used when one is set up:
 * Claude Haiku 5.5 first, then the newest GPT Luna (not its "Fast" kind,
 * which is the same model at a pricier tier). Without either, the model
 * selected in the prompt is used. Models are found by name, so this works
 * whichever provider offers them.
 */
export async function sortModel(context: Context): Promise<SortModel | undefined> {
  let models = context.data.location.model.list()
  if (!models) {
    await context.data.location.model.sync().catch(() => undefined)
    models = context.data.location.model.list() ?? []
  }
  const usable = models.filter((m) => m.enabled && m.status !== "deprecated")
  const pick = (m: ModelInfo): SortModel => ({ providerID: m.providerID, id: m.id, name: m.name })

  const haiku = usable.find((m) => m.name === "Claude Haiku 5.5")
  if (haiku) return pick(haiku)

  const lunaVersion = (m: ModelInfo) => Number(/^GPT-(\d+(?:\.\d+)?) Luna$/.exec(m.name)?.[1] ?? NaN)
  const luna = usable
    .filter((m) => !Number.isNaN(lunaVersion(m)))
    .sort((a, b) => lunaVersion(b) - lunaVersion(a))[0]
  if (luna) return pick(luna)

  const current = context.ui.model.current()
  if (!current) return undefined
  const info = models.find((m) => m.providerID === current.providerID && m.id === current.modelID)
  return { providerID: current.providerID, id: current.modelID, variant: current.variant, name: info?.name ?? current.modelID }
}

/**
 * Sorts unsorted conversations with `model`. `roots` are the first sessions
 * of every conversation, so existing groups can be reused. Returns how many
 * were sorted.
 */
export async function autoSort(context: Context, model: SortModel, roots: readonly SessionInfo[]): Promise<number> {
  const todo = unsorted(roots)
  if (todo.length === 0) return 0
  const { text } = await context.client.experimental.generate.text({
    prompt: sortPrompt(todo, roots),
    model: { id: model.id, providerID: model.providerID, variant: model.variant },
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
