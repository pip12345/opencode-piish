/**
 * TUI part of /handoff: `/handoff <instructions>` compacts the current
 * session with the summary focused on the instructions. The server part
 * (index.ts) applies them during compaction.
 */
import { Plugin } from "@opencode/plugin/tui"
import { FOCUS_KEY } from "./shared"

export default Plugin.define({
  id: "piish.handoff.tui",
  setup(context) {
    const errorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error))

    const handoff = async (sessionID: string, input: string | undefined) => {
      let focus = input?.trim()
      if (!focus) {
        focus = (
          await context.ui.dialog.prompt({
            title: "Handoff",
            description: "Compact this session, focusing the summary on what comes next.",
            placeholder: "e.g. next: write tests for the auth flow",
          })
        )?.trim()
      }
      if (!focus) return
      try {
        // Metadata is replaced as a whole, so keep whatever else is in it.
        // It is read from the server, because the TUI's cached copy can be
        // out of date, and writing that back would undo newer changes.
        const { metadata = {} } = await context.client.session.get({ sessionID })
        await context.client.session.update({ sessionID, metadata: { ...metadata, [FOCUS_KEY]: focus } as never })
        const request = await context.client.session.compact({ sessionID })
        watchOutcome(sessionID, request.id)
        context.ui.toast.show({ title: "Handoff", message: `Compacting with focus: ${focus}`, variant: "info" })
      } catch (error) {
        await clearFocus(sessionID)
        context.ui.toast.show({ title: "Handoff failed", message: errorMessage(error), variant: "error" })
      }
    }

    /**
     * The server part clears the instructions when it uses them. If the
     * compaction fails before that (for example "Nothing to compact yet"),
     * they would otherwise linger and shape the next automatic compaction.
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
        void clearFocus(sessionID)
        context.ui.toast.show({ title: "Handoff failed", message: event.data.error.message, variant: "error" })
      })
      const stopEnded = context.data.on("session.compaction.ended", (event) => {
        if (event.data.sessionID === sessionID) stop()
      })
    }

    const clearFocus = async (sessionID: string) => {
      const session = await context.client.session.get({ sessionID }).catch(() => undefined)
      const { [FOCUS_KEY]: focus, ...rest } = session?.metadata ?? {}
      if (focus === undefined) return
      await context.client.session.update({ sessionID, metadata: rest as never }).catch(() => undefined)
    }

    context.keymap.layer(() => ({
      mode: "global",
      commands: [
        {
          id: "handoff.run",
          title: "Handoff (focused compaction)",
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
