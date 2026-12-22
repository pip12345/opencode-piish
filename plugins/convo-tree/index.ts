/**
 * Server part of convo-tree: applies the compactions made in /tree to what the
 * model gets. The stored conversation is never changed.
 *
 * A compaction that can't be applied never blocks a message. The full history
 * goes out instead, and the TUI part shows a warning.
 */
import { Plugin } from "@opencode/plugin"
import type { SessionRequest } from "@opencode/plugin/promise/session"
import { modelMessages, savedCompactions, summaryText, type StoredMessage } from "./chat"
import { errorMessage } from "./errors"
import { ConvoTree } from "./rpc"

export default Plugin.define({
  id: "piish.convo-tree.server",
  async setup(ctx) {
    const rpc = await ctx.rpc.register(ConvoTree, { ready: async () => ({}) })

    /** Sessions already warned about, so a long tool run warns once. */
    const warned = new Set<string>()

    const apply = async ({ sessionID, messages }: SessionRequest) => {
      try {
        const saved = savedCompactions(await ctx.session.get({ sessionID }))
        if (saved.length === 0) return
        const stored = (await ctx.session.context({ sessionID })).map(
          (m): StoredMessage => ({ id: m.id, type: m.type, created: m.time.created }),
        )
        const result = modelMessages(messages, stored, saved)
        if (result) {
          const summary = { role: "user", content: [{ type: "text", text: summaryText(result.summary) }] } as const
          messages.splice(0, messages.length, summary, ...result.rest)
        }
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
    await ctx.session.hook("generate", apply)
  },
})
