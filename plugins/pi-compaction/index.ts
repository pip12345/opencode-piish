/**
 * Server part of pi-compaction: writes the summary of every compaction, so
 * /compact, /handoff and automatic compaction all get the one from summary.ts.
 *
 * The hook hands the summary to OpenCode, which then skips its own summary
 * request. OpenCode still does the rest: when to compact, and keeping the
 * recent part next to the summary.
 */
import { Plugin } from "@opencode/plugin"
import { PiCompaction, type HandoffInput, type Warning } from "./rpc"
import { summaryPrompt } from "./summary"

const errorMessage = (error: unknown) =>
  error && typeof error === "object" && "message" in error ? String(error.message) : String(error)

export default Plugin.define({
  id: "piish.pi-compaction",
  async setup(ctx) {
    /** Instructions given to /handoff, by session, until its compaction starts. */
    const waiting = new Map<string, string>()

    const rpc = await ctx.rpc.register(PiCompaction, {
      handoff: async (input, call) => {
        const { sessionID, instructions } = input as HandoffInput
        waiting.set(sessionID, instructions)
        try {
          await ctx.session.compact({ sessionID })
          return {}
        } catch (error) {
          waiting.delete(sessionID)
          return call.error("failed", errorMessage(error), {})
        }
      },
    })
    const warn = (warning: Warning) => rpc.events.emit("warning", warning).catch(() => undefined)

    await ctx.session.hook("compaction", async (event) => {
      const { sessionID } = event
      const instructions = waiting.get(sessionID) ?? ""
      waiting.delete(sessionID)
      try {
        const { text } = await ctx.session.generate({ sessionID, prompt: summaryPrompt(instructions) })
        if (!text.trim()) throw new Error("the model returned an empty summary")
        // `generate` already counts the tokens, so the result leaves them out.
        event.result = { summary: text.trim() }
      } catch (error) {
        // An error thrown from a hook ends up in the chat as a stack trace.
        // Without a result, OpenCode writes the summary with its own prompt,
        // and it can shorten a conversation that is too long.
        if (instructions) {
          const text = `Follow these instructions when you write the summary: ${instructions}`
          event.messages.push({ role: "user", content: [{ type: "text", text }] })
        }
        const message = `OpenCode writes its own shorter summary, because ours failed: ${errorMessage(error)}`
        await warn({ sessionID, title: "Compaction", message })
      }
    })

    // A /handoff can end without the hook: when there is nothing to compact,
    // or when a summary was already prepared in the background. Instructions
    // left waiting would otherwise end up in the next automatic compaction.
    const stop = new AbortController()
    const watch = async () => {
      const types = ["session.compaction.failed", "session.compaction.ended"] as const
      for await (const event of ctx.event.subscribe({ types, signal: stop.signal })) {
        const { sessionID, reason } = event.data
        const instructions = reason === "manual" ? waiting.get(sessionID) : undefined
        if (instructions === undefined) continue
        waiting.delete(sessionID)
        if (event.type === "session.compaction.failed") {
          await warn({ sessionID, title: "Handoff failed", message: event.data.error.message })
        } else if (instructions) {
          const message =
            "Your instructions weren't used, because the summary was already prepared in the background. To prevent this, set compaction.background to false in opencode.jsonc."
          await warn({ sessionID, title: "Handoff", message })
        }
      }
    }
    void watch().catch(() => undefined)

    return () => stop.abort()
  },
})
