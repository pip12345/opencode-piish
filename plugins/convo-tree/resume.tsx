/**
 * /resume: every conversation, grouped by project and, within a project, by
 * group (see groups.ts). Forks are folded into their conversation (see
 * sessions.ts), and Enter opens whichever session of the conversation was
 * used last. /tree shows the forks themselves. Like pi, typing filters to
 * conversations whose title (or a fork's title), group or summary contains
 * every typed word. A conversation shows when one of its sessions is working or
 * finished while you were elsewhere (see activity.tsx), and how many messages
 * you sent in it. Tab hands the typed text to a small model as a question (see
 * ask.ts), and the conversations it picks replace the list. Favorites are
 * listed above the projects instead of in their group. Ctrl+L switches to one
 * flat list of every conversation, latest first. The selected conversation's
 * short summary (see summaries.ts) is shown right below the list.
 *
 * What the rows look like is in resume-rows.ts, and what the keys do to a
 * conversation in resume-actions.ts.
 */
import { usePlugin } from "@opencode/plugin/tui"
import type { Destination } from "@opencode/plugin/tui/context"
import type { Project } from "@opencode/client"
import { createMemo, createSignal, Match, Switch } from "solid-js"
import { ACTIVITY_STATUS, createActivity } from "./activity"
import { findConversations, type Found } from "./ask"
import { errorMessage } from "./errors"
import { oneLine, TreeList, withFolded, type Segment, type TreeNode } from "./list"
import { smallModel, type SmallModel } from "./model"
import { Notice } from "./notice"
import { organize, type Progress } from "./organize"
import { isPending, isScratch } from "./pending"
import { resumeActions } from "./resume-actions"
import { conversationKey, matching, resumeRows, rowsAround, startFolded, type ResumeRows } from "./resume-rows"
import {
  buildFamilies,
  countMessages,
  inParallel,
  loadProjects,
  loadSessions,
  projectForDirectory,
  rootOf,
  type Family,
} from "./sessions"
import { MAX_SUMMARY, summaryOf } from "./summaries"

type Loaded = { readonly families: readonly Family[]; readonly projects: readonly Project[] }

/** The view last chosen with Ctrl+L, so /resume opens the same way again until OpenCode restarts. */
let lastFlat = false

const conversations = (count: number) => `${count} conversation${count === 1 ? "" : "s"}`

export function ResumeView(props: { readonly back: Destination }) {
  const context = usePlugin()
  const [loaded, setLoaded] = createSignal<Loaded>()
  const [error, setError] = createSignal<string>()
  const [filter, setFilter] = createSignal("")
  const [flat, setFlat] = createSignal(lastFlat)
  const [collapsed, setCollapsed] = createSignal<Set<string>>(new Set())
  const [progress, setProgress] = createSignal<Progress>()
  // Shown in the header, so you can see which model sorts and searches.
  const [model, setModel] = createSignal<SmallModel>()
  // A question asked with Tab. It has no `found` while the model is looking.
  const [asked, setAsked] = createSignal<{ readonly question: string; readonly found?: readonly Found[] }>()
  // Messages per conversation, by first session ID. Counting needs every
  // session's history, so it runs after the list is shown and fills in.
  const [counts, setCounts] = createSignal<ReadonlyMap<string, number>>(new Map())
  // Where Esc goes. It becomes home if you remove the conversation you came from.
  const [backTo, setBackTo] = createSignal<Destination>(props.back)
  const activity = createActivity(context)
  const families = () => loaded()?.families ?? []

  // ---- Loading ----

  // A project or group seen for the first time (on opening, or made by
  // sorting while the view is open) is folded once, so unfolding it sticks.
  const seen = new Set<string>()
  // The conversation /resume was opened from, which starts selected, and the
  // rows it was last inside.
  let hereKey: string | undefined
  let hereInside = ""

  // The current project is where the view was opened from: the session's
  // project, or else the project containing the TUI's directory.
  const currentProjectID = (projects: readonly Project[]) => {
    const session = props.back.type === "session" ? context.data.session.get(props.back.sessionID) : undefined
    if (session) return session.projectID
    const directory = (context.location ?? context.data.location.default())?.directory
    return projectForDirectory(projects, directory)?.id
  }
  const foldedAtStart = ({ families, projects }: Loaded) => startFolded(families, currentProjectID(projects))

  /** Folds what is new, and unfolds the rows around the conversation you came from. */
  const updateFolds = (next: Loaded, here: Family | undefined) => {
    const folded = new Set(collapsed())
    for (const key of foldedAtStart(next)) {
      if (!seen.has(key)) folded.add(key)
      seen.add(key)
    }
    if (here) {
      hereKey = conversationKey(here)
      const inside = rowsAround(here)
      // Opened again only when it moves, such as when a new conversation gets
      // its group, so you can still fold these yourself.
      if (inside.join("\n") !== hereInside) for (const key of inside) folded.delete(key)
      hereInside = inside.join("\n")
    }
    setCollapsed(folded)
  }

  /**
   * Counts messages, most recently used conversations first, a few sessions
   * at a time. Histories are cached (see loadMessages), so after the first
   * time only conversations that changed are loaded again.
   */
  const countAll = (families: readonly Family[]) =>
    inParallel(
      [...families].sort((a, b) => b.lastActive - a.lastActive),
      async (family) => {
        try {
          const count = await countMessages(context.client, family.members)
          setCounts(new Map(counts()).set(family.root.id, count))
        } catch {
          // A conversation that can't be loaded just shows no count.
        }
      },
    )

  const load = async () => {
    try {
      const [sessions, projects] = await Promise.all([loadSessions(context.client), loadProjects(context.client)])
      // A pending branch is only a position until its first message, and a
      // scratch fork is never a place to be, so neither counts as a fork (see
      // pending.ts).
      const families = buildFamilies(sessions.filter((s) => !isPending(s) && !isScratch(s)))
      activity.track(families.flatMap((f) => f.members))
      const byID = new Map(sessions.map((s) => [s.id, s]))
      const from = props.back.type === "session" ? byID.get(props.back.sessionID) : undefined
      const rootID = from && rootOf(from, byID).id
      updateFolds({ families, projects }, families.find((f) => f.root.id === rootID))
      setError(undefined)
      setLoaded({ families, projects })
      void countAll(families)
    } catch (reason) {
      setError(errorMessage(reason))
    }
  }
  void load().then(() => {
    if (loaded()) void organize(context, families(), { onModel: setModel, onProgress: setProgress, onSaved: load })
  })

  // ---- Rows ----

  const list = createMemo((): ResumeRows => {
    const value = loaded()
    if (!value) return { roots: [], rows: new Map() }
    const build = resumeRows({
      projects: value.projects,
      currentProjectID: currentProjectID(value.projects),
      counts: counts(),
      activityAmong: activity.among,
    })
    const found = asked()?.found
    if (found) return build.picked(value.families, found)
    const shown = matching(value.families, filter())
    return flat() ? build.flat(shown) : build.grouped(shown)
  })
  const rowOf = (node: TreeNode | undefined) => (node ? list().rows.get(node.key) : undefined)
  const familyOf = (node: TreeNode | undefined) => {
    const row = rowOf(node)
    return row?.kind === "conversation" ? row.family : undefined
  }
  const matchCount = () => [...list().rows.values()].filter((row) => row.kind === "conversation").length

  // While filtering, every project and group with a match is shown expanded.
  // Folding does nothing then, so clearing the search brings back what was
  // folded before.
  const changeCollapsed = (next: Set<string>) => {
    if (!filter()) setCollapsed(next)
  }

  // ---- Searching ----

  /** Changes the search text, which drops an answer to the old one. */
  const search = (text: string) => {
    setAsked(undefined)
    setFilter(text)
  }

  /** Tab: asks the model which conversations answer the typed text. */
  const ask = async () => {
    const question = filter().trim()
    if (!loaded() || asked()) return
    if (!question) {
      context.ui.toast.show({ message: "Type a question or what you remember first, then press Tab." })
      return
    }
    const mine = { question }
    setAsked(mine)
    try {
      const finder = await smallModel(context)
      setModel(finder)
      if (!finder) throw new Error("No model is selected.")
      const found = await findConversations(context, finder, families(), question)
      // Typing or Esc meanwhile means the answer isn't wanted anymore.
      if (asked() === mine) setAsked({ question, found })
    } catch (reason) {
      if (asked() !== mine) return
      setAsked(undefined)
      context.ui.toast.show({ title: "Searching failed", message: errorMessage(reason), variant: "error" })
    }
  }

  // ---- Keys ----

  const actions = resumeActions(context, families, load)

  /** The session Enter opens: the one used last, or for a pick, the branch where the text was found. */
  const sessionToOpen = (family: Family) =>
    asked()?.found?.find((f) => f.family.root.id === family.root.id)?.session ?? family.latest

  const open = (node: TreeNode) => {
    const family = familyOf(node)
    if (family) {
      context.ui.router.navigate({ type: "session", sessionID: sessionToOpen(family).id })
      return
    }
    const fold = !collapsed().has(node.key)
    changeCollapsed(withFolded(collapsed(), node, fold, fold))
  }

  const back = () => {
    if (filter()) search("")
    else context.ui.router.navigate(backTo())
  }

  /** Ctrl+L: switches between groups and one flat list. */
  const toggleFlat = () => {
    lastFlat = !flat()
    setFlat(lastFlat)
  }

  const remove = (family: Family) =>
    actions.remove(family, (removed) => {
      const from = backTo()
      if (from.type === "session" && removed.includes(from.sessionID)) setBackTo({ type: "home" })
    })

  /** Runs `action` on the selected conversation, or says that one has to be selected to do that. */
  const onConversation = (node: TreeNode | undefined, action: (family: Family) => unknown, purpose: string) => {
    const family = familyOf(node)
    if (family) void action(family)
    else context.ui.toast.show({ message: `Select a conversation to ${purpose}.` })
  }

  const rename = (node: TreeNode | undefined) => {
    const row = rowOf(node)
    if (row?.kind === "group") void actions.renameGroup(row.path)
    else if (row?.kind === "conversation") void actions.rename(row.family)
  }

  // ---- Header and status line ----

  const title = (): Segment[] => {
    const start: Segment = { text: "Resume", tone: "accent", bold: true }
    if (filter()) {
      const question = asked()
      const result = !question
        ? conversations(matchCount())
        : question.found
          ? `picked by ${model()?.name}`
          : `${model()?.name ?? "the model"} is looking…`
      return [
        start,
        { text: "   search: ", tone: "muted" },
        { text: filter(), tone: "accent", bold: true },
        { text: `  ${result}`, tone: "muted" },
      ]
    }
    const work = progress()
    const by = model()?.name
    const doing = !work
      ? `groups and summaries by ${by}`
      : work.doing === "sorting"
        ? `sorting ${conversations(work.count)} into groups with ${by}…`
        : `summarizing ${conversations(work.count)} with ${by}…`
    return [
      start,
      ...(flat() ? [{ text: "   latest first", tone: "muted" } as const] : []),
      ...(by ? [{ text: `   ${doing}`, tone: "muted" } as const] : []),
    ]
  }

  const status = (selected: TreeNode | undefined) => {
    const question = asked()
    if (question && !question.found) return "Looking through your conversations…"
    if (!selected) {
      if (!filter()) return ""
      return question ? "Nothing seems to fit. Try other words." : `No conversations match "${filter()}"`
    }
    const row = rowOf(selected)
    if (row?.kind === "project") return row.project ? `Project in ${context.ui.format.path(row.project.canonical)}` : ""
    if (row?.kind !== "conversation") return ""
    const { family } = row
    const target = sessionToOpen(family)
    return [
      ...activity.among(family.members.map((s) => s.id)).map((a) => ACTIVITY_STATUS[a]),
      ...(target.id === family.root.id ? [] : [`Opens the branch "${oneLine(target.title ?? "Untitled", 60)}"`]),
    ].join(" · ")
  }

  return (
    <Switch fallback={<Notice text="Loading conversations…" />}>
      <Match when={error()}>
        {(message: () => string) => <Notice error text={`Could not load sessions: ${message()}`} />}
      </Match>
      <Match when={loaded()}>
        {(value: () => Loaded) => (
          <TreeList
            title={title()}
            hints={[
              ["enter", "open"],
              ["ctrl+f", "favorite"],
              ["ctrl+g", "group"],
              ["ctrl+r", "rename"],
              ["ctrl+d", "remove"],
              ...(flat() ? [] : [["←→", "fold (shift: all)"] as const]),
              ["type", "search"],
              ["tab", "ask"],
              ["ctrl+l", flat() ? "groups" : "latest first"],
              ["esc", filter() ? "clear" : "back"],
            ]}
            roots={list().roots}
            initialKey={hereKey}
            collapsed={filter() ? new Set<string>() : collapsed()}
            onCollapsedChange={changeCollapsed}
            onFoldAll={() => changeCollapsed(foldedAtStart(value()))}
            onOpen={open}
            onBack={back}
            search={{
              onType: (text) => search(filter() + text),
              onBackspace: () => search(filter().slice(0, -1)),
            }}
            detail={{
              text: (selected) => {
                const family = familyOf(selected)
                return family && summaryOf(family)
              },
              maxLength: MAX_SUMMARY,
            }}
            status={status}
            commands={(selected) => [
              { bind: "tab", run: () => void ask() },
              { bind: "ctrl+l", run: toggleFlat },
              { bind: "ctrl+f", run: () => onConversation(selected, actions.toggleFavorite, "make it a favorite") },
              { bind: "ctrl+d", run: () => onConversation(selected, remove, "remove") },
              { bind: "ctrl+g", run: () => onConversation(selected, actions.chooseGroup, "put it in a group") },
              { bind: "ctrl+r", run: () => rename(selected) },
            ]}
          />
        )}
      </Match>
    </Switch>
  )
}
