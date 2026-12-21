/**
 * Answers a question about your conversations with the ones that fit, for Tab
 * in /resume. The model first decides which of two kinds of question it is:
 * - Finding one by what was said ("where did we fix the car brakes?"). The
 *   model gives search words, an ordinary text search looks for those in
 *   everything that was said, and the model picks from the matching snippets.
 * - Judging the conversations themselves ("which ones can I delete?"). Words
 *   from the question would only find conversations about deleting, so the
 *   model gets an overview of every conversation instead.
 *
 * Either way it never reads whole conversations, which keeps a question cheap.
 */
import type { Context } from "@opencode/plugin/tui/context"
import type { SessionInfo } from "@opencode/client"
import { groupOf } from "./groups"
import { oneLine, timeAgo } from "./list"
import { askJSON, type SmallModel } from "./model"
import { summaryOf } from "./summaries"
import { countMessages, inParallel, isFavorite, loadMessages, type Family } from "./sessions"

/** Conversations shown to the model with snippets, and how many snippets each. */
const MAX_CANDIDATES = 20
const MAX_SNIPPETS = 3
/** Characters kept around a found word. */
const SNIPPET_CONTEXT = 80
/** Conversations without snippets the model can still pick by title. */
const MAX_TITLES = 200
const MAX_PICKS = 5
const MAX_WORDS = 10
/** For judging: conversations in the overview, the most recently used ones, and how many can be picked. */
const MAX_OVERVIEW = 200
const MAX_JUDGED = 20
/** Characters of the first and last message in the overview, for a conversation without a summary. */
const OVERVIEW_TEXT = 120

export type Found = {
  readonly family: Family
  /** The branch to open: where the most was found, or else the one used last. */
  readonly session: SessionInfo
  /** The model's few words on why it fits. */
  readonly why: string
}

const kindPrompt = (question: string) =>
  [
    "Someone typed this above the list of their past conversations with an AI assistant:",
    "",
    question,
    "",
    "Decide what they want:",
    '- "cleanup": to know which conversations can go, such as "what can I delete" or "useless chats".',
    '- "judge": to have the conversations themselves judged or compared in another way, such as which were left',
    "  unfinished, which are the longest, or what they did last week.",
    '- "find": to find a conversation about some topic, such as "where did we fix the brakes". A question about deleting',
    '  something else, such as "the chat about deleting old photos", is also this one.',
    "",
    `For "find", also list up to ${MAX_WORDS} words to find it with a plain text search. Choose words likely to be literally`,
    "in that conversation: the specific words they typed, and synonyms, product names and technical terms that go with",
    'them. Prefer short stems, since "brak" finds both "brake" and "braking". Leave out common words that would match',
    "almost any conversation.",
    "",
    'Answer with only JSON: {"kind": "cleanup"}, {"kind": "judge"} or {"kind": "find", "words": ["brak", "caliper"]}.',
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

/** The model's picks as conversations. `shown` are the ones it was given, in their numbered order. */
function readPicks(
  answer: unknown,
  shown: readonly { readonly family: Family; readonly session: SessionInfo }[],
  max: number,
): Found[] {
  const seen = new Set<number>()
  return (Array.isArray(answer) ? answer : [])
    .flatMap((pick: { n?: unknown; why?: unknown } | null): Found[] => {
      const n = Number(pick?.n)
      const match = shown[n - 1]
      if (!match || seen.has(n)) return []
      seen.add(n)
      const why = typeof pick?.why === "string" ? oneLine(pick.why, 80) : ""
      return [{ family: match.family, session: match.session, why }]
    })
    .slice(0, max)
}

async function findByText(
  context: Context,
  model: SmallModel,
  families: readonly Family[],
  question: string,
  words: readonly string[],
): Promise<Found[]> {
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

  const answer = await askJSON(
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
  return readPicks(answer, shown, MAX_PICKS)
}

async function judgeAll(
  context: Context,
  model: SmallModel,
  families: readonly Family[],
  question: string,
  cleanup: boolean,
): Promise<Found[]> {
  const shown = families
    .filter((family) => !(cleanup && isFavorite(family)))
    .sort((a, b) => b.lastActive - a.lastActive)
    .slice(0, MAX_OVERVIEW)
    .map((family) => ({ family, session: family.latest }))
  const entries = new Map<Family, string[]>()
  await inParallel(shown, async ({ family, session }) => {
    const count = await countMessages(context.client, family.members).catch(() => undefined)
    const summary = summaryOf(family)
    if (summary) {
      entries.set(family, [...(count === undefined ? [] : [`   messages they sent: ${count}`]), `   ${summary}`])
      return
    }
    const said = (await loadMessages(context.client, session).catch(() => [])).filter((m) => m.text?.trim())
    const first = said.find((m) => m.type === "user")
    const last = said.at(-1)
    entries.set(family, [
      ...(count === undefined ? [] : [`   messages they sent: ${count}`]),
      ...(first ? [`   first: ${oneLine(first.text!, OVERVIEW_TEXT)}`] : []),
      ...(last && last !== first
        ? [`   last, from ${last.type === "user" ? "them" : "the assistant"}: ${oneLine(last.text!, OVERVIEW_TEXT)}`]
        : []),
    ])
  })

  const answer = await askJSON(
    context,
    model,
    [
      "Someone asks this about their past conversations with an AI assistant:",
      "",
      question,
      "",
      "All of their conversations, with the group each is in, when it was last used, and a summary or how it starts and ends:",
      ...shown.flatMap(({ family }, i) => [`${i + 1}. ${describe(family)}`, ...entries.get(family)!]),
      "",
      `Pick the ones that answer the question, best first, at most ${MAX_JUDGED}. You only see a small part of each`,
      "conversation, so leave out ones you are unsure about. For each, say in at most 8 words why.",
      ...(cleanup
        ? [
            "Pick ones that look worthless to keep: tests, empty or abandoned ones, and quick questions that were answered",
            "and are easy to ask again. Don't pick ones with real work or decisions in them, or about something still going on.",
          ]
        : []),
      "",
      'Answer with only a JSON array, like [{"n": 3, "why": "..."}], or [] if none fit.',
    ].join("\n"),
  )
  return readPicks(answer, shown, MAX_JUDGED)
}

/** The conversations that answer the question, best first. Empty when none do. */
export async function findConversations(
  context: Context,
  model: SmallModel,
  families: readonly Family[],
  question: string,
): Promise<Found[]> {
  const answer = (await askJSON(context, model, kindPrompt(question))) as { kind?: unknown; words?: unknown }
  if (answer.kind === "cleanup" || answer.kind === "judge")
    return judgeAll(context, model, families, question, answer.kind === "cleanup")
  const words = (Array.isArray(answer.words) ? answer.words : [])
    .flatMap((word) => (typeof word === "string" ? [word.toLowerCase().trim()] : []))
    .filter((word) => word.length > 1)
    .slice(0, MAX_WORDS)
  return findByText(context, model, families, question, words)
}
