/**
 * Server part of convo-tree: makes the compactions of /tree (see
 * compactor.ts) and applies them to what the model gets. The stored
 * conversation is never changed.
 *
 * While a summary is being written, requests of that session wait for it. If
 * it fails, is stopped, or can't be applied, the full history goes out
 * instead, so a compaction never keeps a message from being answered. The TUI
 * part says so.
 */
import { Plugin } from "@opencode/plugin"
import type { SessionRequest, SessionRequestMessage } from "@opencode/plugin/promise/session"
import {
  modelMessages,
  savedCompactions,
  summaryRequest,
  summaryText,
  type StoredMessage,
  type Trimmed,
} from "./chat"
import { createCompactor, Refusal } from "./compactor"
import { errorMessage } from "./errors"
import { ConvoTree, type CompactInput } from "./rpc"

export default Plugin.define({
  id: "piish.convo-tree.server",
  async setup(ctx) {
    const compactor = createCompactor(ctx, () => {
      void rpc.events.emit("runningChanged", {}).catch(() => undefined)
    })
    const rpc = await ctx.rpc.register(ConvoTree, {
      check: async (input, call) => {
        const { sessionID, after } = input as CompactInput
        try {
          await compactor.check(sessionID, after)
          return {}
        } catch (error) {
          if (error instanceof Refusal) return call.error("refused", error.message, {})
          throw error
        }
      },
      compact: async (input, call) => {
        try {
          return { done: await compactor.compact(input as CompactInput) }
        } catch (error) {
          if (error instanceof Refusal) return call.error("refused", error.message, {})
          throw error
        }
      },
      stop: async (input) => {
        compactor.stop((input as { sessionID: string }).sessionID)
        return {}
      },
      running: async () => ({ running: compactor.running() }),
    })

    /** Sessions already warned about, so a long tool run warns once. */
    const warned = new Set<string>()

    type SessionID = SessionRequest["sessionID"]
    const savedIn = async (sessionID: SessionID) => savedCompactions(await ctx.session.get({ sessionID }))
    const storedIn = async (sessionID: SessionID) =>
      (await ctx.session.context({ sessionID })).map(
        (m): StoredMessage => ({ id: m.id, type: m.type, created: m.time.created }),
      )

    const replace = (messages: SessionRequestMessage[], { summary, rest }: Trimmed<SessionRequestMessage>) => {
      messages.splice(0, messages.length, ...rest)
      if (summary !== undefined) messages.unshift({ role: "user", content: [{ type: "text", text: summaryText(summary) }] })
    }

    const apply = async ({ sessionID, messages }: SessionRequest) => {
      await compactor.settled(sessionID)
      try {
        const saved = await savedIn(sessionID)
        // Most chats have none, and loading a long history takes a while.
        if (saved.length === 0) return
        const result = modelMessages(messages, await storedIn(sessionID), saved)
        if (result) replace(messages, result)
        warned.delete(sessionID)
      } catch (error) {
        if (warned.has(sessionID)) return
        warned.add(sessionID)
        await rpc.events.emit("compactionSkipped", { sessionID, reason: errorMessage(error) }).catch(() => undefined)
      }
    }

    // Every request that sends the conversation: replies, OpenCode's own
    // compactions, and one-off questions about it (such as branch summaries).
    await ctx.session.hook("context", apply)
    await ctx.session.hook("compaction", apply)
    await ctx.session.hook("generate", async (event) => {
      const own = compactor.ownRequest(event.sessionID, event.messages)
      if (!own) return apply(event)
      const [saved, stored] = await Promise.all([savedIn(event.sessionID), storedIn(event.sessionID)])
      replace(event.messages, summaryRequest(event.messages, stored, saved, own.point))
      own.trimmed = true
    })
  },
})
