/** Tests for plugins/convo-tree/chat.ts: how sessions become one tree, and what the model gets. */
import assert from "node:assert/strict"
import { describe, test } from "node:test"
import type { SessionInfo } from "@opencode/client"
import {
  compactionsPatch,
  historyOf,
  linkFamily,
  messagesIn,
  messageTree,
  modelMessages,
  placesFor,
  pointAfter,
  savedCompactions,
  summaryRequest,
  type Member,
  type OutgoingMessage,
  type RunningCompaction,
  type SavedCompaction,
  type StoredMessage,
  type TreeItem,
} from "../plugins/convo-tree/chat.ts"

/**
 * Sessions are written as words: "one" is a message at time 10 with a reply at
 * time 11, the next one is at 20, and so on. "/" is one of OpenCode's own
 * compactions. Copies in a fork get their own IDs and keep their times, as
 * OpenCode does.
 */
function messages(id: string, words: string, start = 10): StoredMessage[] {
  return words.split(" ").flatMap((word, i): StoredMessage[] => {
    const created = start + i * 10
    if (word === "/") return [{ id: `${id}:/${created}`, type: "compaction", status: "completed", created, text: "" }]
    return [
      { id: `${id}:${word}`, type: "user", created, text: word },
      { id: `${id}:${word}-reply`, type: "assistant", created: created + 1, text: `${word}-reply` },
    ]
  })
}

const compaction = (id: string, after: number): SavedCompaction => ({
  id,
  created: 1000,
  after,
  until: after + 1,
  summary: `summary ${id}`,
})

type Options = { from?: string; created?: number; saved?: readonly SavedCompaction[] }

function session(id: string, { from, created = 0, saved = [] }: Options = {}): SessionInfo {
  return {
    id,
    time: { created, updated: created },
    metadata: compactionsPatch(saved),
    ...(from ? { fork: { sessionID: from, boundary: { type: "through", messageID: "x" } } } : {}),
  } as unknown as SessionInfo
}

type Loaded = readonly [SessionInfo, readonly StoredMessage[]]

function family(...sessions: Loaded[]) {
  return linkFamily(new Map(sessions.map(([info, list]) => [info.id, { session: info, steps: historyOf(info, list) }])))
}

/** The tree as nested text: `one(two three)` is one followed by two branches. ⑂ starts a fork, … is still running. */
function draw(items: readonly TreeItem[]): string {
  return items
    .map((item) => {
      if (item.kind === "empty") return `⑂empty`
      const name =
        item.kind === "running" ? "…" : item.step.kind === "message" ? item.step.text : item.step.saved ? "◇" : "/"
      const children = draw(item.children)
      return `${item.forkStart ? "⑂" : ""}${name}${children ? `(${children})` : ""}`
    })
    .join(" ")
}

const drawFamily = (...sessions: Loaded[]) => draw(messageTree(family(...sessions)))

const running = (sessionID: string, after: number): RunningCompaction => ({ sessionID, after, started: 2000 })

describe("tree", () => {
  test("a session is one line, with OpenCode's compactions in place", () => {
    assert.equal(drawFamily([session("a"), messages("a", "one two / three")]), "one(two(/(three)))")
  })

  test("a failed compaction is left out", () => {
    const failed = { id: "f", type: "compaction", status: "failed", created: 15 }
    assert.equal(drawFamily([session("a"), [...messages("a", "one"), failed]]), "one")
  })

  test("a saved compaction goes after its message's reply", () => {
    const saved = [compaction("c", 20)]
    assert.equal(drawFamily([session("a", { saved }), messages("a", "one two three")]), "one(two(◇(three)))")
  })

  test("a saved compaction goes at the end when nothing follows", () => {
    const saved = [compaction("c", 20)]
    assert.equal(drawFamily([session("a", { saved }), messages("a", "one two")]), "one(two(◇))")
  })

  test("a saved compaction goes away with its message", () => {
    const saved = [compaction("c", 20)]
    assert.equal(drawFamily([session("a", { saved }), messages("a", "one")]), "one")
  })

  test("a fork shows only what it doesn't share", () => {
    const tree = drawFamily(
      [session("a"), messages("a", "one two three")],
      [session("b", { from: "a", created: 25 }), [...messages("b", "one two"), ...messages("b", "other", 30)]],
    )
    assert.equal(tree, "one(two(three ⑂other))")
  })

  test("a fork with nothing of its own is an empty entry", () => {
    const fork = [session("b", { from: "a", created: 25 }), messages("b", "one")] as const
    assert.equal(drawFamily([session("a"), messages("a", "one two")], fork), "one(two ⑂empty)")
  })

  test("a fork keeps messages that were cut from its source", () => {
    const fork = [session("b", { from: "a", created: 45 }), messages("b", "one two three")] as const
    assert.equal(drawFamily([session("a"), messages("a", "one")], fork), "one(⑂two(three))")
  })

  test("a fork made after a compaction shares it", () => {
    const saved = [compaction("c", 20)]
    const tree = drawFamily(
      [session("a", { saved }), messages("a", "one two three")],
      [session("b", { from: "a", created: 35, saved }), [...messages("b", "one two three"), ...messages("b", "x", 40)]],
    )
    assert.equal(tree, "one(two(◇(three(⑂x))))")
  })

  test("the tree splits where only one of two branches is compacted", () => {
    const saved = [compaction("c", 10)]
    const plain = messages("a", "one two")
    const fork = messages("b", "one two")
    assert.equal(drawFamily([session("a", { saved }), plain], [session("b", { from: "a" }), fork]), "one(⑂two ◇(two))")
    assert.equal(drawFamily([session("a"), plain], [session("b", { from: "a", saved }), fork]), "one(two ⑂◇(two))")
  })

  test("branches that share a compaction but split before it each show their own", () => {
    const later = compaction("c", 20)
    const tree = drawFamily(
      [session("a", { saved: [later] }), messages("a", "one two three")],
      [session("b", { from: "a", saved: [compaction("d", 10), later] }), messages("b", "one two three")],
    )
    assert.equal(tree, "one(two(◇(three)) ⑂◇(two(◇(three))))")
  })

  test("a fork whose source is gone shows its whole history", () => {
    assert.equal(drawFamily([session("b", { from: "gone" }), messages("b", "one two")]), "⑂one(two)")
  })

  test("sessions that claim to be each other's fork don't loop", () => {
    const members = family(
      [session("a", { from: "b" }), messages("a", "one")],
      [session("b", { from: "a" }), messages("b", "one")],
    )
    assert.equal(members.size, 2)
  })
})

describe("a compaction that is still running", () => {
  const show = (jobs: readonly RunningCompaction[], ...sessions: Loaded[]) =>
    draw(messageTree(family(...sessions), jobs))
  const a = [session("a"), messages("a", "one two three")] as const

  test("is shown where it will go", () => {
    assert.equal(show([running("a", 20)], a), "one(two(…(three)))")
    assert.equal(show([running("a", 30)], a), "one(two(three(…)))")
  })

  test("comes after the one it replaces, also when that is shared", () => {
    const saved = [compaction("c", 20)]
    const source = [session("a", { saved }), messages("a", "one two three")] as const
    const fork = [
      session("b", { from: "a", saved }),
      [...messages("b", "one two three"), ...messages("b", "x", 40)],
    ] as const
    assert.equal(show([running("b", 20)], source, fork), "one(two(◇(…(three(⑂x)))))")
  })

  test("starts the branch when nothing in it follows", () => {
    const fork = [session("b", { from: "a", created: 25 }), messages("b", "one two")] as const
    assert.equal(show([running("b", 20)], a, fork), "one(two(three ⑂…))")
  })

  test("starts the branch when only its own messages follow", () => {
    const fork = [session("b", { from: "a", created: 25 }), [...messages("b", "one"), ...messages("b", "x", 40)]] as const
    assert.equal(show([running("b", 10)], a, fork), "one(two(three) ⑂…(x))")
  })

  test("every branch has its own, and one for a message that is gone is left out", () => {
    const fork = [session("b", { from: "a", created: 35 }), messages("b", "one two three")] as const
    assert.equal(show([running("a", 20), running("b", 20)], a, fork), "one(two(…(…(three))))")
    assert.equal(show([running("a", 999)], a), "one(two(three))")
  })
})

describe("which branch a row changes", () => {
  const members = family(
    [session("a"), messages("a", "one two three")],
    [session("b", { from: "a", created: 25 }), [...messages("b", "one two"), ...messages("b", "x", 40)]],
  )
  const from = (currentID: string, owner: string, at: number) => {
    const member = members.get(owner)!
    const { branch, step } = placesFor(members, currentID)(member.session, member.path[at])
    return `${branch.id} ${step.id}`
  }

  test("is the one you're in when it's on your path", () => {
    assert.equal(from("b", "a", 1), "b b:two")
    assert.equal(from("a", "a", 1), "a a:two")
    assert.equal(from("b", "b", 2), "b b:x")
  })
  test("is the row's own when it isn't", () => {
    assert.equal(from("b", "a", 2), "a a:three")
    assert.equal(from("a", "b", 2), "b b:x")
  })
})

describe("context size", () => {
  /** "one:5" is a message whose reply made the context 5 tokens, "one" one whose reply has no count. */
  const sizes = (words: string, saved: readonly SavedCompaction[] = []) => {
    const list = messages("a", words.replace(/:\d+/g, ""))
    for (const [i, word] of words.split(" ").entries()) {
      const at = list.findIndex((m) => m.type === "assistant" && m.created === 11 + i * 10)
      const tokens = Number(word.split(":")[1])
      if (at !== -1 && tokens) list[at] = { ...list[at], tokens }
    }
    return historyOf(session("a", { saved }), list)
      .map(({ context }) => (context ? `${context.kind} ${context.tokens}` : "none"))
      .join(", ")
  }

  test("is what the reply counted", () => assert.equal(sizes("one:5 two:9"), "exact 5, exact 9"))
  test("is the last known one after an interrupted reply", () => {
    assert.equal(sizes("one two:9 three"), "none, exact 9, about 9")
  })
  test("starts again after one of OpenCode's compactions", () => {
    assert.equal(sizes("one:5 / two three:3"), "exact 5, before 5, none, exact 3")
  })
  test("is from before a compaction for the messages it kept", () => {
    assert.equal(sizes("one:5 two:9 three", [compaction("c", 10)]), "exact 5, before 5, before 9, before 9")
  })
  test("is exact again after the first reply with the summary", () => {
    const made = { ...compaction("c", 10), created: 25 }
    assert.equal(sizes("one:5 two:9 three:4 four", [made]), "exact 5, before 5, before 9, exact 4, about 4")
  })
  test("counts the last step of a reply with several", () => {
    const list = messages("a", "one").map((m) => (m.type === "assistant" ? { ...m, tokens: 5 } : m))
    const steps = historyOf(session("a"), [...list, { id: "more", type: "assistant", created: 12, tokens: 8 }])
    assert.deepEqual(steps[0].context, { tokens: 8, kind: "exact" })
  })
})

/**
 * Makes conversations the way the plugin does, with random messages, branches,
 * compactions and cuts, and checks every row from every branch.
 */
describe("in any conversation", () => {
  type Stored = { info: SessionInfo; list: StoredMessage[] }

  /** Repeatable random numbers below `n`. */
  function numbers(seed: number) {
    let state = seed
    return (n: number) => {
      state = (Math.imul(state, 1103515245) + 12345) & 0x7fffffff
      return (state >> 8) % n
    }
  }

  function grow(seed: number) {
    const below = numbers(seed)
    const pick = <T,>(list: readonly T[]): T => list[below(list.length)]
    const sessions: Stored[] = [{ info: session("s0"), list: messages("s0", "m0") }]
    const usersOf = ({ list }: Stored) => list.filter((m) => m.type === "user")
    const link = () => family(...sessions.map(({ info, list }) => [info, list] as const))
    const compact = (target: Stored, after: number, id: string) => {
      const others = savedCompactions(target.info).filter((c) => c.after !== after)
      target.info = { ...target.info, metadata: compactionsPatch([...others, compaction(id, after)]) } as SessionInfo
    }
    for (let time = 100; time < 100 + 30 * 100; time += 100) {
      const target = pick(sessions)
      const users = usersOf(target)
      const action = below(10)
      if (action < 4 || users.length === 0) target.list.push(...messages(target.info.id, `m${time}`, time))
      else if (action < 5) target.list.push(...messages(target.info.id, "/", time))
      else if (action < 7) compact(target, pick(users).created, `c${time}`)
      else if (action < 8) target.list = target.list.slice(0, target.list.indexOf(pick(users)))
      else {
        // Enter on a row that isn't the end of its session.
        const member = link().get(target.info.id)!
        const point = member.path.length > 0 ? pointAfter(member, pick(member.path).id) : undefined
        if (!point) continue
        const id = `s${sessions.length}`
        const saved = savedCompactions(target.info).filter((c) => !point.leaveOut.includes(c.id))
        const list = target.list
          .slice(0, target.list.findIndex((m) => m.created === point.next.created))
          .map((m) => ({ ...m, id: `${id}:${m.id.split(":").at(-1)}` }))
        sessions.push({ info: session(id, { from: target.info.id, created: time, saved }), list })
        const forked = link().get(id)!
        assert.deepEqual(forked.path.map((s) => s.id), point.kept.map((s) => s.id), "a new branch has the path kept")
      }
    }
    const jobs = sessions
      .filter((s) => usersOf(s).length > 0 && below(3) === 0)
      .map((s) => running(s.info.id, pick(usersOf(s)).created))
    return { members: link(), jobs }
  }

  const same = (a: { created: number; text: string }, b: { created: number; text: string }) =>
    a.created === b.created && a.text === b.text

  function check({ members, jobs }: { members: Map<string, Member>; jobs: readonly RunningCompaction[] }) {
    const drawn = new Map<string, readonly string[]>()
    const rows: Extract<TreeItem, { kind: "step" }>[] = []
    const runningRows: string[] = []
    const walk = (items: readonly TreeItem[], path: readonly string[]) => {
      for (const item of items) {
        if (item.kind === "empty") continue
        if (item.kind === "running") {
          runningRows.push(item.session.id)
          walk(item.children, path)
          continue
        }
        assert.ok(!drawn.has(item.step.id), "a step is drawn once")
        const here = [...path, item.step.id]
        drawn.set(item.step.id, here)
        rows.push(item)
        walk(item.children, here)
      }
    }
    walk(messageTree(members, jobs), [])

    assert.deepEqual(runningRows.sort(), jobs.map((j) => j.sessionID).sort(), "every running compaction is drawn once")
    for (const { path, steps } of members.values()) {
      const ids = path.map((s) => s.id)
      assert.deepEqual(ids.length > 0 ? drawn.get(ids.at(-1)!) : [], ids, "the tree shows a branch's whole path")
      assert.ok(steps.length === path.length && steps.every((s, i) => same(s, path[i])), "and that is what it holds")
    }

    for (const [currentID, current] of members) {
      const placeOf = placesFor(members, currentID)
      for (const { owner, step } of rows) {
        const place = placeOf(owner, step)
        const mine = current.path.includes(step)
        assert.equal(place.branch.id, mine ? currentID : owner.id, "your branch when it's on your path")
        assert.ok(members.get(place.branch.id)!.steps.includes(place.step), "the step is in the branch that changes")
        assert.ok(same(place.step, step) && place.step.saved?.id === step.saved?.id, "and it is the one you selected")
      }
    }
    return rows.length
  }

  test("every row is drawn once and changes the right branch", () => {
    let rows = 0
    for (let seed = 1; seed <= 300; seed++) {
      try {
        rows += check(grow(seed))
      } catch (error) {
        throw new Error(`seed ${seed}: ${(error as Error).message}`, { cause: error })
      }
    }
    assert.ok(rows > 3000, `enough to go by (${rows} rows)`)
  })
})

describe("pointAfter", () => {
  const saved = [compaction("c", 20)]
  const member = family([session("a", { saved }), messages("a", "one two three four")]).get("a")!
  const texts = (id: string) => {
    const point = pointAfter(member, id)
    return point && [point.next.text, messagesIn(point.kept).map((step) => step.text).join(" "), point.leaveOut.join()]
  }

  test("is before the next message", () => assert.deepEqual(texts("a:three"), ["four", "one two three", ""]))
  test("on a message leaves out the compaction after it", () => {
    assert.deepEqual(texts("a:two"), ["three", "one two", "c"])
    assert.equal(pointAfter(member, "a:two")!.kept.at(-1)!.id, "a:two")
  })
  test("on a compaction keeps it", () => {
    assert.deepEqual(texts("a:c"), ["three", "one two", ""])
    assert.equal(pointAfter(member, "a:c")!.kept.at(-1)!.id, "a:c")
  })
  test("doesn't exist at the end, or for something not on the path", () => {
    assert.equal(texts("a:four"), undefined)
    assert.equal(texts("nowhere"), undefined)
  })
})

describe("what the model gets", () => {
  type Out = OutgoingMessage & { readonly text?: string }
  const send = (stored: readonly StoredMessage[]): Out[] =>
    stored.map((m) => ({ role: m.type === "user" ? "user" : "assistant", id: m.id }))
  const ids = (list: readonly Out[]) => list.map((m) => m.id ?? m.role).join(" ")
  const stored = messages("a", "one two three")

  test("nothing changes without a compaction", () => {
    assert.equal(modelMessages(send(stored), stored, []), undefined)
  })

  test("everything up to the end of the reply becomes the summary", () => {
    const result = modelMessages(send(stored), stored, [compaction("c", 20)])!
    assert.equal(result.summary, "summary c")
    assert.equal(ids(result.rest), "a:three a:three-reply")
  })

  test("the last of several compactions counts", () => {
    const result = modelMessages(send(stored), stored, [compaction("late", 20), compaction("early", 10)])!
    assert.equal(result.summary, "summary late")
  })

  test("a tool result goes with its call, on both sides", () => {
    const tool = { role: "tool" }
    const [one, oneReply, two, twoReply] = send(stored)
    const result = modelMessages([one, oneReply, tool, tool, two, twoReply, tool], stored, [compaction("c", 10)])!
    assert.equal(ids(result.rest), "a:two a:two-reply tool")
  })

  test("changed instructions from the compacted part are kept", () => {
    const [one, ...rest] = send(stored)
    const result = modelMessages([one, { role: "system" }, ...rest], stored, [compaction("c", 20)])!
    assert.equal(ids(result.rest), "system a:three a:three-reply")
  })

  test("kept messages are the same objects", () => {
    const outgoing = send(stored)
    const result = modelMessages(outgoing, stored, [compaction("c", 20)])!
    assert.equal(result.rest[0], outgoing[4])
  })

  test("something added after the reply without a message of yours is kept", () => {
    const notice: StoredMessage = { id: "notice", type: "synthetic", created: 500 }
    const list = [...stored, notice]
    const result = modelMessages(send(list), list, [compaction("c", 30)])!
    assert.equal(ids(result.rest), "notice")
  })

  test("works in a fork, where IDs differ", () => {
    const copy = messages("b", "one two three")
    assert.equal(ids(modelMessages(send(copy), copy, [compaction("c", 20)])!.rest), "b:three b:three-reply")
  })

  test("one from before OpenCode's own compaction doesn't matter", () => {
    const since = messages("a", "/ four", 100)
    assert.equal(modelMessages(send(since), since, [compaction("c", 20)]), undefined)
  })

  test("the request for a summary ends at the point, followed by the prompt", () => {
    const prompt = { role: "user", text: "summarize" }
    const ask = (saved: readonly SavedCompaction[], after: number) => {
      const { summary, rest } = summaryRequest([...send(stored), { role: "tool" }, prompt], stored, saved, { after, until: after + 1 })
      assert.equal(rest.at(-1), prompt)
      return [summary, ids(rest.slice(0, -1))]
    }
    assert.deepEqual(ask([], 20), [undefined, "a:one a:one-reply a:two a:two-reply"])
    assert.deepEqual(ask([], 30), [undefined, "a:one a:one-reply a:two a:two-reply a:three a:three-reply tool"])
    // An earlier compaction applies. One at the same point is being replaced, and a later one is out of reach.
    assert.deepEqual(ask([compaction("c", 10)], 20), ["summary c", "a:two a:two-reply"])
    assert.deepEqual(ask([compaction("c", 20)], 20), [undefined, "a:one a:one-reply a:two a:two-reply"])
    assert.deepEqual(ask([compaction("c", 30)], 20), [undefined, "a:one a:one-reply a:two a:two-reply"])
    assert.throws(() => summaryRequest([...send(stored), prompt], stored, [], { after: 20, until: 999 }), /end of the part/)
  })

  test("it throws when the messages can't be matched", () => {
    const wrongEnd = { ...compaction("c", 20), until: 999 }
    assert.throws(() => modelMessages(send(stored), stored, [wrongEnd]), /end of the compacted part/)
    const withoutIDs = send(stored).map(({ role }) => ({ role }))
    assert.throws(() => modelMessages(withoutIDs, stored, [compaction("c", 20)]), /none of the compacted messages/)
  })
})

test("saved compactions survive a round trip, and saving none removes the key", () => {
  const list = [compaction("c", 10)]
  assert.deepEqual(savedCompactions({ metadata: compactionsPatch(list) }), list)
  assert.deepEqual(Object.values(compactionsPatch([])), [undefined])
  assert.deepEqual(savedCompactions({}), [])
})
