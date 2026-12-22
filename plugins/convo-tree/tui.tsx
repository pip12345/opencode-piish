/**
 * Conversation tree for OpenCode V2, loosely modeled on pi:
 *
 * - /resume lists conversations grouped by project, with forks folded into
 *   the conversation they came from.
 * - /tree shows the current conversation's forks. Enter moves to any point,
 *   branching there once you type, optionally carrying a summary of the
 *   branch you leave. C compacts everything up to a point.
 *
 * Fork relationships come from OpenCode's own session data (see chat.ts). The
 * server part (index.ts) applies compactions made in /tree.
 */
import { Plugin } from "@opencode/plugin/tui"
import type { Destination, Route } from "@opencode/plugin/tui/context"
import { watchSkipped } from "./compact"
import { watchPending } from "./pending"
import { ResumeView } from "./resume"
import { TreeView } from "./tree"

const RESUME = "resume"
const TREE = "tree"

export default Plugin.define({
  id: "piish.convo-tree",
  setup(context) {
    const router = context.ui.router

    // Esc returns to where the view was opened from. Opening one view from
    // the other keeps the original origin, so Esc never bounces between them.
    //
    // The route is copied field by field: `router.current()` returns a live
    // object that changes to the new route once we navigate, so keeping a
    // reference would make Esc "go back" to the view itself.
    const origin = (): Destination => {
      const route: Route = router.current()
      if (route.type === "session") return { type: "session", sessionID: route.sessionID }
      if (route.type === "home") return { type: "home" }
      if (route.name === RESUME || route.name === TREE) {
        return (route.data?.back as Destination | undefined) ?? { type: "home" }
      }
      return { type: "plugin", id: route.id, name: route.name, data: route.data ? { ...route.data } : undefined }
    }

    const stopResume = router.register({
      name: RESUME,
      render: ({ data }) => <ResumeView back={(data?.back as Destination | undefined) ?? { type: "home" }} />,
    })
    const stopTree = router.register({
      name: TREE,
      render: ({ data }) => (
        <TreeView
          sessionID={String(data?.sessionID)}
          back={(data?.back as Destination | undefined) ?? { type: "session", sessionID: String(data?.sessionID) }}
        />
      ),
    })

    context.keymap.layer(() => ({
      mode: "global",
      commands: [
        {
          id: "convo-tree.resume",
          title: "Resume a conversation",
          group: "Session",
          palette: true,
          slash: { name: RESUME },
          run: () => router.navigate({ type: "plugin", name: RESUME, data: { back: origin() } }),
        },
        {
          id: "convo-tree.tree",
          title: "Conversation tree",
          group: "Session",
          palette: true,
          slash: { name: TREE },
          enabled: () => router.current().type === "session",
          run: () => {
            const route = router.current()
            if (route.type !== "session") return
            router.navigate({ type: "plugin", name: TREE, data: { sessionID: route.sessionID, back: origin() } })
          },
        },
      ],
    }))

    const stopPending = watchPending(context)
    const stopSkipped = watchSkipped(context)

    return () => {
      stopPending()
      stopSkipped()
      stopResume()
      stopTree()
    }
  },
})
