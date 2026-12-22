/**
 * TUI part of pi-compaction: `/handoff [instructions]`, which is /compact with
 * instructions for the summary, and the server part's warnings. The server
 * part (index.ts) does the work.
 */
import { Plugin } from "@opencode/plugin/tui"
import { PiCompaction, type Warning } from "./rpc"

export default Plugin.define({
  id: "piish.pi-compaction.tui",
  setup(context) {
    const { toast, dialog, router } = context.ui
    const rpc = context.client.rpc(PiCompaction)

    const openSession = () => {
      const route = router.current()
      return route.type === "session" ? route.sessionID : undefined
    }

    const handoff = async (sessionID: string, input: string | undefined) => {
      const instructions =
        input?.trim() ||
        (await dialog.prompt({
          title: "Handoff",
          description: "Compact this session. The model continues from a detailed summary.",
          placeholder: "Optional: what comes next, or what should the summary keep?",
        }))
      if (instructions === undefined) return
      try {
        // The server part runs once per folder, and compacts the sessions of its own.
        const { location } = await context.client.session.get({ sessionID })
        await rpc.handoff({ sessionID, instructions: instructions.trim() }, { location })
        toast.show({ title: "Handoff", message: "Writing the summary.", variant: "info" })
      } catch (error) {
        const message = error && typeof error === "object" && "message" in error ? String(error.message) : String(error)
        toast.show({ title: "Handoff failed", message, variant: "error" })
      }
    }

    const stopWarnings = rpc.events.on("warning", (event) => {
      const { sessionID, title, message } = event.data as Warning
      if (sessionID === openSession()) toast.show({ title, message, variant: "warning", duration: 15_000 })
    })

    context.keymap.layer(() => ({
      mode: "global",
      commands: [
        {
          id: "handoff.run",
          title: "Handoff (compact with instructions)",
          group: "Session",
          palette: true,
          slash: { name: "handoff", arguments: true },
          enabled: () => openSession() !== undefined,
          run: async (input) => {
            const sessionID = openSession()
            if (sessionID) await handoff(sessionID, input)
          },
        },
      ],
    }))

    return stopWarnings
  },
})
