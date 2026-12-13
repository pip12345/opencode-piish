/**
 * Server part of /handoff: focused compaction.
 *
 * When a session compacts and has /handoff instructions in its metadata, the
 * instructions are added to the summary request, then removed so later
 * compactions (manual or automatic) are unaffected.
 */
import { Plugin } from "@opencode/plugin"
import { FOCUS_KEY } from "./shared"

export default Plugin.define({
  id: "piish.handoff",
  async setup(ctx) {
    await ctx.session.hook("compaction", async (event) => {
      const session = await ctx.session.get({ sessionID: event.sessionID })
      const { [FOCUS_KEY]: focus, ...rest } = session.metadata ?? {}
      if (typeof focus !== "string" || !focus.trim()) return

      // OpenCode appends its own summary prompt after hooks run. Placed in
      // the system prompt, the instructions were outweighed by that prompt,
      // so they go in as the last message, right before it.
      event.messages.push({
        role: "user",
        content: [
          {
            type: "text",
            text: [
              "<handoff-instructions>",
              "I'm compacting this conversation with /handoff. When you write the summary, follow these instructions:",
              "- Shape the whole summary around them. Keep what is needed to act on them, and cut what is irrelevant to them.",
              "- The Objective and Next Move sections must reflect them, even if that changes what the conversation was doing before.",
              "",
              focus.trim(),
              "</handoff-instructions>",
            ].join("\n"),
          },
        ],
      } as never)

      // Used once. Clearing here, where the instructions are consumed, means
      // an automatic compaction later on can't pick up stale instructions.
      await ctx.session.update({ sessionID: event.sessionID, metadata: rest as never })
    })
  },
})
