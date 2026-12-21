/**
 * Finds a conversation from a question such as "where did we fix the car
 * brakes?", for Tab in /resume.
 *
 * The model never reads whole conversations. It turns the question into
 * search words, an ordinary text search looks for those in everything that
 * was said, and the model then picks from the matching snippets.
 */
import type { Context } from "@opencode/plugin/tui/context"
import type { SessionInfo } from "@opencode/client"
import { groupOf } from "./groups"
import { oneLine, timeAgo } from "./list"
import { askJSON, type SmallModel } from "./model"
import { inParallel, loadMessages, type Family } from "./sessions"

/** Conversations shown to the model with snippets, and how many snippets each. */
const MAX_CANDIDATES = 20
const MAX_SNIPPETS = 3
/** Characters kept around a found word. */
const SNIPPET_CONTEXT = 80
/** Conversations without snippets the model can still pick by title. */
const MAX_TITLES = 200
const MAX_PICKS = 5
const MAX_WORDS = 10

export type Found = {
  readonly family: Family
  /** The branch where the most was found. */
  readonly session: SessionInfo
  /** The model's few words on why it fits. */
  readonly why: string
}

const wordsPrompt = (question: string) =>
  [
    "Someone is looking for an old conversation they had with an AI assistant. This is what they typed to find it:",
    "",
    question,
    "",
    `List up to ${MAX_WORDS} words to find it with a plain text search. Choose words likely to be literally in that`,
    "conversation: the specific words they typed, and synonyms, product names and technical terms that go with them.",
    'Prefer short stems, since "brak" finds both "brake" and "braking". Leave out common words that would match',
    "almost any conversation.",
    "",
    'Answer with only a JSON array of lowercase words, like ["brak", "caliper", "disc"].',
  ].join("\n")

type Searched = {
  readonly family: Family
  readonly session: SessionInfo
  /** Search words found, in the title or in what was said. */
  readonly words: ReadonlySet<string>
  readonly texts: readonly string[]
}

/** The conversation's branch with the most search words in it, the most recently used one if several tie. */
async function searchFamily(context: Context, family: Family, words: readonly string[]): Promise<Searched> {
  const members = await Promise.all(
    family.members.map(async (session) => {
      const messages = await loadMessages(context.client, session).catch(() => [])
      const texts = messages.flatMap((m) => (m.text ? [m.text] : []))
      const all = [session.title ?? "", ...texts].join("\n").toLowerCase()
      return { family, session, texts, words: new Set(words.filter((word) => all.includes(word))) }
    }),
  )
  return members.reduce((best, member) =>
    member.words.size > best.words.size ||
    (member.words.size === best.words.size && member.session.id === family.latest.id)
      ? member
      : best,
  )
}

/** Short pieces of text around the search words, from the messages with the most of them. */
function snippets(texts: readonly string[], words: readonly string[]): string[] {
  return texts
    .map((text) => {
      const lower = text.toLowerCase()
      return { text, lower, found: words.filter((word) => lower.includes(word)) }
    })
    .filter((message) => message.found.length > 0)
    .sort((a, b) => b.found.length - a.found.length)
    .slice(0, MAX_SNIPPETS)
    .map(({ text, lower, found }) => {
      const at = lower.indexOf(found[0])
      return oneLine(text.slice(Math.max(0, at - SNIPPET_CONTEXT), at + SNIPPET_CONTEXT))
    })
}

const describe = (family: Family) => {
  const group = groupOf(family.root)
  return `${oneLine(family.root.title ?? "Untitled", 80)} (${group ? `${group}, ` : ""}${timeAgo(family.lastActive)})`
}

/** The conversations that fit the question, best first. Empty when none do. */
export async function findConversations(
  context: Context,
  model: SmallModel,
  families: readonly Family[],
  question: string,
): Promise<Found[]> {
  const answer = await askJSON(context, model, wordsPrompt(question))
  const words = (Array.isArray(answer) ? answer : [])
    .flatMap((word) => (typeof word === "string" ? [word.toLowerCase().trim()] : []))
    .filter((word) => word.length > 1)
    .slice(0, MAX_WORDS)

  const searched: Searched[] = []
  await inParallel(families, async (family) => {
    searched.push(await searchFamily(context, family, words))
  })

  // A word found in few conversations says more than one found in most.
  const weight = new Map(
    words.map((word) => [word, Math.log((1 + searched.length) / (1 + searched.filter((s) => s.words.has(word)).length))]),
  )
  const score = (s: Searched) => [...s.words].reduce((sum, word) => sum + weight.get(word)!, 0)
  const ranked = searched.sort((a, b) => score(b) - score(a) || b.family.lastActive - a.family.lastActive)
  const byWeight = [...words].sort((a, b) => weight.get(b)! - weight.get(a)!)
  const shown = ranked.slice(0, MAX_CANDIDATES + MAX_TITLES)

  const picks = await askJSON(
    context,
    model,
    [
      "Someone is looking for an old conversation they had with an AI assistant. This is what they typed to find it:",
      "",
      question,
      "",
      "Conversations, with pieces of text found in them:",
      ...shown
        .slice(0, MAX_CANDIDATES)
        .flatMap((s, i) => [`${i + 1}. ${describe(s.family)}`, ...snippets(s.texts, byWeight).map((text) => `   - ${text}`)]),
      ...(shown.length > MAX_CANDIDATES
        ? [
            "",
            "Other conversations, by title only:",
            ...shown.slice(MAX_CANDIDATES).map((s, i) => `${MAX_CANDIDATES + i + 1}. ${describe(s.family)}`),
          ]
        : []),
      "",
      `Pick the ones they could mean, best first, at most ${MAX_PICKS}. Only one is fine when it clearly fits. Leave out`,
      "ones that only mention the topic in passing. For each, say in at most 8 words what in it fits.",
      "",
      'Answer with only a JSON array, like [{"n": 3, "why": "picked brake pads for the Civic"}], or [] if none fit.',
    ].join("\n"),
  )
  const seen = new Set<Searched>()
  return (Array.isArray(picks) ? picks : [])
    .flatMap((pick: { n?: unknown; why?: unknown } | null): Found[] => {
      const match = shown[Number(pick?.n) - 1]
      if (!match || seen.has(match)) return []
      seen.add(match)
      const why = typeof pick?.why === "string" ? oneLine(pick.why, 80) : ""
      return [{ family: match.family, session: match.session, why }]
    })
    .slice(0, MAX_PICKS)
}
