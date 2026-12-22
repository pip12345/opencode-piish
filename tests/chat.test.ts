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
  pointAfter,
  savedCompactions,
  summaryRequest,
  type OutgoingMessage,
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

/** The tree as nested text: `one(two three)` is one followed by two branches. ⑂ starts a fork. */
function draw(items: readonly TreeItem[]): string {
  return items
    .map((item) => {
      if (item.kind === "empty") return `⑂empty`
      const name = item.step.kind === "message" ? item.step.text : item.step.saved ? "◇" : "/"
      const children = draw(item.children)
      return `${item.forkStart ? "⑂" : ""}${name}${children ? `(${children})` : ""}`
    })
    .join(" ")
}

const drawFamily = (...sessions: Loaded[]) => draw(messageTree(family(...sessions)))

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
  const running = (after: number) => ({ sessionID: "a", after, started: 2000 })
  const show = (info: SessionInfo, after: number) =>
    historyOf(info, messages("a", "one two three"), running(after)).map((step) =>
      step.running ? `running:${step.id}` : step.saved ? step.id : step.text,
    )

  test("is shown where it will go", () => {
    assert.deepEqual(show(session("a"), 20), ["one", "two", "running:running", "three"])
    assert.deepEqual(show(session("a"), 30), ["one", "two", "three", "running:running"])
  })

  test("takes the place and ID of the one it replaces, and leaves others alone", () => {
    const info = session("a", { saved: [compaction("c", 20), compaction("d", 10)] })
    assert.deepEqual(show(info, 20), ["one", "d", "two", "running:c", "three"])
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
    assert.deepEqual(texts("c"), ["three", "one two", ""])
    assert.equal(pointAfter(member, "c")!.kept.at(-1)!.id, "c")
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
