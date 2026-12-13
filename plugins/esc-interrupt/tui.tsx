/**
 * Esc stops the current reply with one press and keeps your message.
 *
 * The built-in Esc in a session needs two presses (the first only arms it),
 * and its interrupt puts the interrupted message back in the prompt box,
 * replacing anything typed there, so it looks as if the message was taken
 * back. The message itself stays in the history on the server.
 *
 * This plugin handles Esc first while the session has work in progress and
 * asks the server to interrupt directly. That stops the reply, leaves the
 * message in the transcript, and leaves the prompt box alone. When nothing is
 * in progress, Esc falls through to the built-in handlers, so closing dialogs
 * and menus works as before.
 */
import { Plugin } from "@opencode/plugin/tui"

export default Plugin.define({
  id: "piish.esc-interrupt",
  setup(context) {
    const inProgress = (sessionID: string) =>
      context.data.session.status(sessionID) === "running" ||
      context.data.session.pending.list(sessionID).length > 0

    context.keymap.layer(() => ({
      // Above the built-in layers (which go up to about 100), so this sees
      // Esc before the built-in interrupt does.
      priority: 1000,
      commands: [
        {
          id: "esc-interrupt.interrupt",
          title: "Interrupt and keep the message",
          group: "Session",
          bind: "escape",
          run: () => {
            const route = context.ui.router.current()
            if (route.type !== "session" || !inProgress(route.sessionID)) return false
            // resume: true matches the built-in interrupt: queued follow-ups
            // keep waiting, while steering input and compaction still run.
            context.client.session.interrupt({ sessionID: route.sessionID, resume: true }).catch((error) =>
              context.ui.toast.show({
                title: "Interrupt failed",
                message: error instanceof Error ? error.message : String(error),
                variant: "error",
              }),
            )
          },
        },
      ],
    }))
  },
})
