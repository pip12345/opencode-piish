/**
 * /resume: every conversation, grouped by project. Forks are folded into
 * their conversation (see sessions.ts), and Enter opens whichever session of
 * the conversation was used last. /tree shows the forks themselves. Like
 * pi, typing filters to conversations whose title (or a fork's title)
 * contains every typed word. A conversation shows when one of its sessions is
 * working or finished while you were elsewhere (see activity.ts).
 */
import { usePlugin } from "@opencode/plugin/tui"
import type { Destination } from "@opencode/plugin/tui/context"
import type { Project } from "@opencode/client"
import { createMemo, createSignal, Match, Switch } from "solid-js"
import { oneLine, timeAgo, TreeList, type TreeNode } from "./list"
import {
  buildFamilies,
  loadProjects,
  loadSessions,
  projectForDirectory,
  projectName,
  type Family,
} from "./sessions"
import { renameSession } from "./actions"
import { ACTIVITY_META, ACTIVITY_STATUS, createActivity } from "./activity"
import { isPending } from "./pending"

type Loaded = { readonly families: readonly Family[]; readonly projects: readonly Project[] }

export function ResumeView(props: { readonly back: Destination }) {
  const context = usePlugin()
  const [state, setState] = createSignal<Loaded | { error: string } | undefined>()
  const [filter, setFilter] = createSignal("")
  const [collapsed, setCollapsed] = createSignal<Set<string>>(new Set())
  const activity = createActivity(context)
  const familyActivity = (family: Family) => activity.among(family.members.map((s) => s.id))

  // The current project is where the view was opened from: the session's
  // project, or else the project containing the TUI's directory.
  const currentProjectID = (projects: readonly Project[]) => {
    const back = props.back
    if (back.type === "session") {
      const session = context.data.session.get(back.sessionID)
      if (session) return session.projectID
    }
    const directory = (context.location ?? context.data.location.default())?.directory
    return projectForDirectory(projects, directory)?.id
  }

  const load = async (first: boolean) => {
    try {
      const [sessions, projects] = await Promise.all([loadSessions(context.client), loadProjects(context.client)])
      // A pending branch is only a position until its first message, so it
      // doesn't count as a fork (see pending.ts).
      const families = buildFamilies(sessions.filter((s) => !isPending(s)))
      activity.track(families.flatMap((f) => f.members))
      if (first) {
        // Only the current project starts expanded.
        const current = currentProjectID(projects)
        const projectIDs = new Set(families.map((f) => f.root.projectID))
        setCollapsed(new Set([...projectIDs].filter((id) => id !== current).map((id) => `p:${id}`)))
      }
      setState({ families, projects })
    } catch (error) {
      setState({ error: error instanceof Error ? error.message : String(error) })
    }
  }
  void load(true)

  const loaded = () => {
    const value = state()
    return value && "families" in value ? value : undefined
  }
  const error = () => {
    const value = state()
    return value && "error" in value ? value.error : undefined
  }

  const familiesByKey = createMemo(() => {
    const map = new Map<string, Family>()
    for (const f of loaded()?.families ?? []) map.set(`c:${f.root.id}`, f)
    return map
  })

  const roots = createMemo((): TreeNode[] => {
    const value = loaded()
    if (!value) return []
    const tokens = filter().toLowerCase().split(/\s+/).filter(Boolean)
    const matches = (family: Family) =>
      family.members.some((s) => {
        const title = (s.title ?? "").toLowerCase()
        return tokens.every((token) => title.includes(token))
      })
    const current = currentProjectID(value.projects)
    const projects = new Map(value.projects.map((p) => [p.id, p]))

    const groups = new Map<string, Family[]>()
    for (const family of value.families) {
      if (!matches(family)) continue
      const list = groups.get(family.root.projectID) ?? []
      list.push(family)
      groups.set(family.root.projectID, list)
    }
    const latest = (families: Family[]) => Math.max(...families.map((f) => f.lastActive))
    return [...groups.entries()]
      .sort(([a, fa], [b, fb]) => {
        if (a === current) return -1
        if (b === current) return 1
        return latest(fb) - latest(fa)
      })
      .map(([projectID, families]) => {
        const project = projects.get(projectID)
        return {
          key: `p:${projectID}`,
          label: [
            { text: projectName(project, projectID), tone: "accent", bold: true },
            { text: `  ${families.length}`, tone: "muted" },
          ],
          meta: project ? [{ text: context.ui.format.path(project.canonical), tone: "muted" }] : undefined,
          children: families
            .sort((a, b) => b.lastActive - a.lastActive)
            .map((family): TreeNode => {
              const forks = family.members.length - 1
              return {
                key: `c:${family.root.id}`,
                label: [{ text: oneLine(family.root.title ?? "Untitled"), tone: "base" }],
                meta: [
                  ...familyActivity(family).flatMap((a) => [ACTIVITY_META[a], { text: "  " }]),
                  ...(forks ? [{ text: `⑂ ${forks}`, tone: "branch", bold: true } as const, { text: "  " }] : []),
                  { text: timeAgo(family.lastActive), tone: "muted" },
                ],
              }
            }),
        }
      })
  })

  const familyCount = createMemo(() => roots().reduce((n, project) => n + (project.children?.length ?? 0), 0))

  // While filtering, every project with a match is shown expanded.
  const effectiveCollapsed = createMemo(() => (filter() ? new Set<string>() : collapsed()))

  const open = (node: TreeNode) => {
    const family = familiesByKey().get(node.key)
    if (family) {
      context.ui.router.navigate({ type: "session", sessionID: family.latest.id })
      return
    }
    const next = new Set(collapsed())
    if (next.has(node.key)) next.delete(node.key)
    else next.add(node.key)
    setCollapsed(next)
  }

  const back = () => {
    if (filter()) setFilter("")
    else context.ui.router.navigate(props.back)
  }

  return (
    <Switch>
      <Match when={error()}>
        {(message: () => string) => (
          <box paddingLeft={2} paddingTop={1}>
            <text>
              <span style={{ fg: context.theme.text.feedback.error.base }}>{`Could not load sessions: ${message()}`}</span>
            </text>
          </box>
        )}
      </Match>
      <Match when={loaded()}>
        <TreeList
          title={[
            { text: "Resume", tone: "accent", bold: true },
            ...(filter()
              ? [
                  { text: "   search: ", tone: "muted" } as const,
                  { text: filter(), tone: "accent", bold: true } as const,
                  {
                    text: `  ${familyCount()} conversation${familyCount() === 1 ? "" : "s"}`,
                    tone: "muted",
                  } as const,
                ]
              : []),
          ]}
          hints={[
            ["↑↓", "move"],
            ["←→", "fold"],
            ["enter", "open"],
            ["type", "search titles"],
            ["ctrl+r", "rename"],
            ["esc", filter() ? "clear search" : "back"],
          ]}
          roots={roots()}
          collapsed={effectiveCollapsed()}
          onCollapsedChange={setCollapsed}
          onOpen={open}
          onBack={back}
          search={{
            onType: (text) => setFilter(filter() + text),
            onBackspace: () => setFilter(filter().slice(0, -1)),
          }}
          status={(selected) => {
            if (!selected) return filter() ? `No titles match "${filter()}" · esc: clear search` : ""
            const family = familiesByKey().get(selected.key)
            if (!family) return "Project · enter: fold or unfold"
            const news = familyActivity(family).map((a) => `${ACTIVITY_STATUS[a]} · `).join("")
            if (family.latest.id === family.root.id) return `${news}Conversation · enter: open it`
            return `${news}Conversation · enter: open where you left off, "${oneLine(family.latest.title ?? "Untitled", 50)}"`
          }}
          commands={(selected) => [
            {
              bind: "ctrl+r",
              run: async () => {
                const family = selected ? familiesByKey().get(selected.key) : undefined
                if (!family) return
                if (await renameSession(context, family.root)) void load(false)
              },
            },
          ]}
        />
      </Match>
      <Match when={true}>
        <box paddingLeft={2} paddingTop={1}>
          <text>
            <span style={{ fg: context.theme.text.muted }}>Loading conversations…</span>
          </text>
        </box>
      </Match>
    </Switch>
  )
}
