/**
 * Server part of convo-tree: applies the compactions made in /tree to what the
 * model gets. The stored conversation is never changed.
 *
 * A compaction that can't be applied never blocks a message. The full history
 * goes out instead, and the TUI part shows a warning.
 */
import { Plugin } from "@opencode/plugin"
import { modelMessages, savedCompactions, summaryText, type OutgoingMessage, type StoredMessage } from "./chat"
import { ConvoTree } from "./rpc"

export default Plugin.define({
  id: "piish.convo-tree.server",
  async setup(ctx) {
    const rpc = await ctx.rpc.register(ConvoTree, { ready: async () => ({}) })

    /** Sessions already warned about, so a long tool run warns once. */
    const warned = new Set<string>()

    const apply = async (event: { readonly sessionID: string; messages: unknown[] }) => {
      const sessionID = event.sessionID as Parameters<typeof ctx.session.get>[0]["sessionID"]
      try {
        const saved = savedCompactions(await ctx.session.get({ sessionID }))
        if (saved.length === 0) return
        const stored = (await ctx.session.context({ sessionID })).map(
          (m): StoredMessage => ({ id: m.id, type: m.type, created: m.time.created }),
        )
        const result = modelMessages(event.messages as OutgoingMessage[], stored, saved)
        if (result) {
          const summary = { role: "user", content: [{ type: "text", text: summaryText(result.summary) }] }
          event.messages.splice(0, event.messages.length, summary, ...result.rest)
        }
        warned.delete(sessionID)
      } catch (error) {
        if (warned.has(sessionID)) return
        warned.add(sessionID)
        const reason = error instanceof Error ? error.message : String(error)
        await rpc.events.emit("compactionSkipped", { sessionID, reason }).catch(() => undefined)
      }
    }

    // Every request that sends the conversation: replies, OpenCode's own
    // compactions, and one-off questions about it (such as branch summaries).
    await ctx.session.hook("context", apply)
    await ctx.session.hook("compaction", apply)
    await ctx.session.hook("generate", apply)
  },
})
