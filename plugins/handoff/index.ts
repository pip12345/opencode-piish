/**
 * Server part of /handoff: compaction with a summary of our own.
 *
 * The TUI part marks the session and requests a compaction. For a marked
 * session, the hook writes the summary (see ../compaction/summary.ts) and
 * hands it to OpenCode, which then skips its own summary request. OpenCode
 * still does the rest, such as keeping the recent part next to the summary.
 */
import { Plugin } from "@opencode/plugin"
import { summaryPrompt, writeSummary } from "../compaction/summary"
import { HANDOFF_KEY, type Mark } from "./shared"

export default Plugin.define({
  id: "piish.handoff",
  async setup(ctx) {
    const setMark = async (sessionID: string, mark: Mark | undefined) => {
      const { metadata } = await ctx.session.get({ sessionID })
      const { [HANDOFF_KEY]: _, ...rest } = metadata ?? {}
      await ctx.session.update({ sessionID, metadata: mark === undefined ? rest : { ...rest, [HANDOFF_KEY]: mark } })
    }

    await ctx.session.hook("compaction", async (event) => {
      const { sessionID } = event
      const instructions = (await ctx.session.get({ sessionID })).metadata?.[HANDOFF_KEY]
      if (typeof instructions !== "string") return

      // The instructions are for one compaction. They go before the summary is
      // written, so they can't reach a later one if this is interrupted.
      await setMark(sessionID, undefined)
      try {
        // `generate` already counts the tokens, so the result leaves them out.
        event.result = { summary: await writeSummary(ctx, sessionID, summaryPrompt(instructions)) }
      } catch (error) {
        // An error thrown from a hook ends up in the chat as a stack trace.
        // Without a result, OpenCode writes the summary with its own prompt,
        // retries included. The TUI part tells the user.
        await setMark(sessionID, { error: error instanceof Error ? error.message : String(error) })
        if (!instructions) return
        const text = `Follow these instructions when you write the summary: ${instructions}`
        event.messages.push({ role: "user", content: [{ type: "text", text }] })
      }
    })
  },
})
