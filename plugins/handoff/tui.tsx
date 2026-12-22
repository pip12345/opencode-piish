/**
 * TUI part of /handoff: `/handoff [instructions]` compacts the current
 * session. The server part (index.ts) writes the summary, following the
 * instructions.
 */
import { Plugin } from "@opencode/plugin/tui"
import { HANDOFF_KEY, type Mark } from "./shared"

export default Plugin.define({
  id: "piish.handoff.tui",
  setup(context) {
    const errorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error))

    const handoff = async (sessionID: string, input: string | undefined) => {
      const instructions =
        input?.trim() ||
        (await context.ui.dialog.prompt({
          title: "Handoff",
          description: "Compact this session. The model continues from a detailed summary.",
          placeholder: "Optional: what comes next, or what should the summary keep?",
        }))
      if (instructions === undefined) return
      try {
        // Metadata is replaced as a whole, so keep whatever else is in it.
        // It is read from the server, because the TUI's cached copy can be
        // out of date, and writing that back would undo newer changes.
        const { metadata = {} } = await context.client.session.get({ sessionID })
        await context.client.session.update({ sessionID, metadata: { ...metadata, [HANDOFF_KEY]: instructions.trim() } })
        const request = await context.client.session.compact({ sessionID })
        watchOutcome(sessionID, request.id)
        context.ui.toast.show({ title: "Handoff", message: "Writing the summary.", variant: "info" })
      } catch (error) {
        await clearMark(sessionID)
        context.ui.toast.show({ title: "Handoff failed", message: errorMessage(error), variant: "error" })
      }
    }

    /**
     * Reports how the compaction went, and clears what is left of the mark. The
     * instructions are still there when the compaction fails early (for
     * example "Nothing to compact yet"), or when OpenCode uses a summary it had
     * already written in the background. They would then linger and change the
     * next automatic compaction.
     */
    const watchOutcome = (sessionID: string, requestID: string) => {
      const mine = (event: { data: { sessionID: string; inputID?: string } }) =>
        event.data.sessionID === sessionID && (event.data.inputID === undefined || event.data.inputID === requestID)
      const stop = () => {
        stopFailed()
        stopEnded()
      }
      const stopFailed = context.data.on("session.compaction.failed", (event) => {
        if (!mine(event)) return
        stop()
        void clearMark(sessionID)
        context.ui.toast.show({ title: "Handoff failed", message: event.data.error.message, variant: "error" })
      })
      const stopEnded = context.data.on("session.compaction.ended", (event) => {
        if (event.data.sessionID !== sessionID || event.data.reason !== "manual") return
        stop()
        void clearMark(sessionID).then((mark) => {
          if (mark === undefined) return
          const reason =
            typeof mark === "string"
              ? "it had already prepared one. To prevent this, set compaction.background to false in opencode.jsonc."
              : `ours failed: ${mark.error}`
          context.ui.toast.show({
            title: "Handoff",
            message: `Compacted with OpenCode's own shorter summary, because ${reason}`,
            variant: "warning",
            duration: 15_000,
          })
        })
      })
    }

    /** Removes the mark, and returns what it was. */
    const clearMark = async (sessionID: string): Promise<Mark | undefined> => {
      const session = await context.client.session.get({ sessionID }).catch(() => undefined)
      const { [HANDOFF_KEY]: mark, ...rest } = session?.metadata ?? {}
      if (mark === undefined) return undefined
      await context.client.session.update({ sessionID, metadata: rest }).catch(() => undefined)
      return mark as Mark
    }

    context.keymap.layer(() => ({
      mode: "global",
      commands: [
        {
          id: "handoff.run",
          title: "Handoff (compact with a detailed summary)",
          group: "Session",
          palette: true,
          slash: { name: "handoff", arguments: true },
          enabled: () => context.ui.router.current().type === "session",
          run: async (input) => {
            const route = context.ui.router.current()
            if (route.type === "session") await handoff(route.sessionID, input)
          },
        },
      ],
    }))
  },
})
