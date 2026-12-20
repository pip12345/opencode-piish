/**
 * /resume: every conversation, grouped by project and, within a project, by
 * group (see groups.ts). Forks are folded into their conversation (see
 * sessions.ts), and Enter opens whichever session of the conversation was
 * used last. /tree shows the forks themselves. Like pi, typing filters to
 * conversations whose title (or a fork's title) or group contains every
 * typed word. A conversation shows when one of its sessions is working or
 * finished while you were elsewhere (see activity.ts), and how many messages
 * you sent in it. Ctrl+D archives or deletes a whole conversation.
 */
import { usePlugin } from "@opencode/plugin/tui"
import type { Destination } from "@opencode/plugin/tui/context"
import type { Project } from "@opencode/client"
import { createMemo, createSignal, Match, Switch } from "solid-js"
import { oneLine, timeAgo, TreeList, type Segment, type TreeNode } from "./list"
import {
  buildFamilies,
  countMessages,
  loadProjects,
  loadSessions,
  projectForDirectory,
  projectName,
  type Family,
} from "./sessions"
import { errorMessage, renameSession } from "./actions"
import { ACTIVITY_META, ACTIVITY_STATUS, createActivity, isWorking } from "./activity"
import { autoSort, groupOf, setGroup, sortModel, unsorted, type SortModel } from "./groups"
import { isPending } from "./pending"

type Loaded = { readonly families: readonly Family[]; readonly projects: readonly Project[] }

/** Sessions loaded at once while counting messages. */
const COUNT_PARALLEL = 6

/** One auto-sort at a time per TUI, however often /resume is opened meanwhile. */
let sorting = false

const groupKey = (projectID: string, group: string) => `g:${projectID}:${group}`

export function ResumeView(props: { readonly back: Destination }) {
  const context = usePlugin()
  const [state, setState] = createSignal<Loaded | { error: string } | undefined>()
  const [filter, setFilter] = createSignal("")
  const [collapsed, setCollapsed] = createSignal<Set<string>>(new Set())
  const [sortingCount, setSortingCount] = createSignal(0)
  // Shown in the header, so you can see which model files conversations.
  const [sorter, setSorter] = createSignal<SortModel>()
  // Messages per conversation, by first session ID. Counting needs every
  // session's history, so it runs after the list is shown and fills in.
  const [counts, setCounts] = createSignal<ReadonlyMap<string, number>>(new Map())
  // Where Esc goes. It becomes home if you remove the conversation you came from.
  const [backTo, setBackTo] = createSignal<Destination>(props.back)
  const activity = createActivity(context)
  const familyActivity = (family: Family) => activity.among(family.members.map((s) => s.id))
  // Groups start folded. A group seen for the first time (on opening, or
  // made by sorting while the view is open) is added to the folded set once,
  // so unfolding it sticks.
  const seenGroups = new Set<string>()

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
      const next = new Set(collapsed())
      if (first) {
        // Only the current project starts expanded.
        const current = currentProjectID(projects)
        const projectIDs = new Set(families.map((f) => f.root.projectID))
        for (const id of projectIDs) if (id !== current) next.add(`p:${id}`)
      }
      for (const family of families) {
        const group = groupOf(family.root)
        if (!group) continue
        const key = groupKey(family.root.projectID, group)
        if (!seenGroups.has(key)) next.add(key)
        seenGroups.add(key)
      }
      setCollapsed(next)
      setState({ families, projects })
      void countAll(families)
      if (first) void sortNew(families)
    } catch (error) {
      setState({ error: errorMessage(error) })
    }
  }
  void load(true)

  /**
   * Counts messages, most recently used conversations first, a few sessions
   * at a time. Histories are cached (see loadMessages), so after the first
   * time only conversations that changed are loaded again.
   */
  const countAll = async (families: readonly Family[]) => {
    const queue = [...families].sort((a, b) => b.lastActive - a.lastActive)
    const worker = async () => {
      for (let family = queue.shift(); family; family = queue.shift()) {
        try {
          const count = await countMessages(context.client, family.members)
          setCounts(new Map(counts()).set(family.root.id, count))
        } catch {
          // A conversation that can't be loaded just shows no count.
        }
      }
    }
    await Promise.all(Array.from({ length: COUNT_PARALLEL }, worker))
  }

  /** Files conversations that aren't in a group yet, then shows the result. */
  const sortNew = async (families: readonly Family[]) => {
    const roots = families.map((f) => f.root)
    const count = unsorted(roots).length
    if (sorting) return
    sorting = true
    try {
      const model = await sortModel(context)
      setSorter(model)
      if (!model || count === 0) return
      setSortingCount(count)
      if ((await autoSort(context, model, roots)) > 0) await load(false)
    } catch (error) {
      context.ui.toast.show({ title: "Sorting into groups failed", message: errorMessage(error), variant: "error" })
    } finally {
      sorting = false
      setSortingCount(0)
    }
  }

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

  const allGroups = createMemo(() =>
    [...new Set((loaded()?.families ?? []).map((f) => groupOf(f.root)).filter((g): g is string => !!g))].sort(),
  )

  /** The rows, and the group rows by key with each group's name. */
  const tree = createMemo(() => {
    const value = loaded()
    const groups = new Map<string, string>()
    // Project folders by node key, shown in the status line.
    const paths = new Map<string, string>()
    if (!value) return { roots: [] as TreeNode[], groups, paths }
    const tokens = filter().toLowerCase().split(/\s+/).filter(Boolean)
    const matches = (family: Family) => {
      const group = (groupOf(family.root) ?? "").toLowerCase()
      return family.members.some((s) => {
        const text = `${s.title ?? ""}\n${group}`.toLowerCase()
        return tokens.every((token) => text.includes(token))
      })
    }
    const current = currentProjectID(value.projects)
    const projects = new Map(value.projects.map((p) => [p.id, p]))

    const byProject = new Map<string, Family[]>()
    for (const family of value.families) {
      if (!matches(family)) continue
      const list = byProject.get(family.root.projectID) ?? []
      list.push(family)
      byProject.set(family.root.projectID, list)
    }
    const latest = (families: readonly Family[]) => Math.max(...families.map((f) => f.lastActive))

    const conversationNode = (family: Family): TreeNode => {
      const forks = family.members.length - 1
      const count = counts().get(family.root.id)
      return {
        key: `c:${family.root.id}`,
        label: [{ text: oneLine(family.root.title ?? "Untitled"), tone: "base" }],
        meta: [
          ...familyActivity(family).flatMap((a): Segment[] => [ACTIVITY_META[a], { text: "  " }]),
          ...(forks ? [{ text: `⑂ ${forks}`, tone: "branch", bold: true } as const, { text: "  " }] : []),
          // Padded so counts and ages line up down the list.
          ...(count !== undefined
            ? [{ text: `${String(count).padStart(4)} msg${count === 1 ? " " : "s"}  `, tone: "muted" } as const]
            : []),
          { text: timeAgo(family.lastActive).padStart(7), tone: "muted" },
        ],
      }
    }

    // Inside a project, groups and ungrouped conversations are listed
    // together, most recently used first, so new conversations stay on top.
    const projectChildren = (projectID: string, families: readonly Family[]): TreeNode[] => {
      const byGroup = new Map<string, Family[]>()
      const items: { readonly active: number; readonly node: TreeNode }[] = []
      for (const family of families) {
        const group = groupOf(family.root)
        if (group) byGroup.set(group, [...(byGroup.get(group) ?? []), family])
        else items.push({ active: family.lastActive, node: conversationNode(family) })
      }
      for (const [name, members] of byGroup) {
        const key = groupKey(projectID, name)
        groups.set(key, name)
        const news = activity.among(members.flatMap((f) => f.members.map((s) => s.id)))
        items.push({
          active: latest(members),
          node: {
            key,
            label: [
              { text: name, tone: "label", bold: true },
              { text: `  ${members.length}`, tone: "muted" },
            ],
            meta: [
              ...news.flatMap((a): Segment[] => [ACTIVITY_META[a], { text: "  " }]),
              { text: timeAgo(latest(members)).padStart(7), tone: "muted" },
            ],
            children: [...members].sort((a, b) => b.lastActive - a.lastActive).map(conversationNode),
          },
        })
      }
      return items.sort((a, b) => b.active - a.active).map((item) => item.node)
    }

    const roots = [...byProject.entries()]
      .sort(([a, fa], [b, fb]) => {
        if (a === current) return -1
        if (b === current) return 1
        return latest(fb) - latest(fa)
      })
      .map(([projectID, families]) => {
        const project = projects.get(projectID)
        const key = `p:${projectID}`
        if (project) paths.set(key, context.ui.format.path(project.canonical))
        const news = activity.among(families.flatMap((f) => f.members.map((s) => s.id)))
        return {
          key,
          label: [
            { text: projectName(project, projectID), tone: "accent", bold: true },
            { text: `  ${families.length}`, tone: "muted" },
          ],
          // Like a group: what's going on inside, and when it was last used.
          meta: [
            ...news.flatMap((a): Segment[] => [ACTIVITY_META[a], { text: "  " }]),
            { text: timeAgo(latest(families)).padStart(7), tone: "muted" },
          ],
          children: projectChildren(projectID, families),
        } satisfies TreeNode
      })
    return { roots, groups, paths }
  })
  const roots = () => tree().roots
  const groupName = (key: string | undefined) => (key ? tree().groups.get(key) : undefined)

  const matchCount = createMemo(() => {
    const count = (nodes: readonly TreeNode[]): number =>
      nodes.reduce((n, node) => n + (familiesByKey().has(node.key) ? 1 : 0) + count(node.children ?? []), 0)
    return count(roots())
  })

  // While filtering, every project and group with a match is shown expanded.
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
    else context.ui.router.navigate(backTo())
  }

  const NEW = { new: true } as const
  const NONE = { none: true } as const

  /** Ctrl+G: puts the conversation in an existing group, a new one, or none. */
  const chooseGroup = async (family: Family) => {
    const current = groupOf(family.root)
    const choice = await context.ui.dialog.select<string | typeof NEW | typeof NONE>({
      title: `Group for "${oneLine(family.root.title ?? "Untitled", 40)}"`,
      placeholder: "Search groups",
      current: current || undefined,
      options: [
        ...allGroups().map((name) => ({ title: name, value: name })),
        { title: "New group…", value: NEW, description: "Name a new group" },
        ...(current ? [{ title: "No group", value: NONE, description: "Keep it out of groups" }] : []),
      ],
    })
    if (choice === undefined) return
    let group: string
    if (choice === NONE) group = ""
    else if (choice === NEW) {
      const name = (await context.ui.dialog.prompt({ title: "New group", placeholder: "e.g. Linux desktop" }))?.trim()
      if (!name) return
      group = name
    } else group = choice as string
    if (group === (current ?? "")) return
    try {
      await setGroup(context, family.root.id, group)
      await load(false)
    } catch (error) {
      context.ui.toast.show({ title: "Changing the group failed", message: errorMessage(error), variant: "error" })
    }
  }

  /**
   * Ctrl+D: archives or deletes a conversation with all of its branches.
   * Archiving hides the sessions, and they can be restored. Deleting can't
   * be undone, so it's the second choice.
   */
  const remove = async (family: Family) => {
    const ids = family.members.map((s) => s.id)
    const working = await Promise.all(ids.map((id) => isWorking(context, id)))
    if (working.some(Boolean)) {
      context.ui.toast.show({ message: "This conversation is still working. Stop it first.", variant: "error" })
      return
    }
    const sessions = ids.length === 1 ? "its session" : `all ${ids.length} of its sessions (every branch)`
    const choice = await context.ui.dialog.select<"archive" | "delete">({
      title: `Remove "${oneLine(family.root.title ?? "Untitled", 40)}"?`,
      options: [
        { title: "Archive", value: "archive", description: `Hides ${sessions}. Can be restored.` },
        { title: "Delete permanently", value: "delete", description: `Deletes ${sessions}. Can't be undone.` },
      ],
    })
    if (!choice) return
    try {
      await Promise.all(
        ids.map((sessionID) =>
          choice === "archive"
            ? context.client.session.update({ sessionID, archived: true })
            : context.client.session.remove({ sessionID }),
        ),
      )
    } catch (error) {
      context.ui.toast.show({ title: "Removing failed", message: errorMessage(error), variant: "error" })
    }
    for (const id of ids) context.ui.tabs.close(id)
    const from = backTo()
    if (from.type === "session" && ids.includes(from.sessionID)) setBackTo({ type: "home" })
    await load(false)
  }

  /** Ctrl+R on a group: renames it everywhere it's used. */
  const renameGroup = async (name: string) => {
    const next = (await context.ui.dialog.prompt({ title: "Rename group", value: name }))?.trim()
    if (!next || next === name) return
    const members = (loaded()?.families ?? []).filter((f) => groupOf(f.root) === name)
    try {
      await Promise.all(members.map((f) => setGroup(context, f.root.id, next)))
      await load(false)
    } catch (error) {
      context.ui.toast.show({ title: "Renaming the group failed", message: errorMessage(error), variant: "error" })
    }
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
                    text: `  ${matchCount()} conversation${matchCount() === 1 ? "" : "s"}`,
                    tone: "muted",
                  } as const,
                ]
              : []),
            ...(sorter()
              ? [
                  {
                    text: sortingCount()
                      ? `   sorting ${sortingCount()} conversation${sortingCount() === 1 ? "" : "s"} into groups with ${sorter()!.name}…`
                      : `   groups sorted by ${sorter()!.name}`,
                    tone: "muted",
                  } as const,
                ]
              : []),
          ]}
          hints={[
            ["↑↓", "move"],
            ["←→", "fold"],
            ["enter", "open"],
            ["type", "search"],
            ["ctrl+g", "group"],
            ["ctrl+r", "rename"],
            ["ctrl+d", "remove"],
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
            if (!selected) return filter() ? `No conversations match "${filter()}" · esc: clear search` : ""
            if (groupName(selected.key)) return `Group · enter: fold or unfold · ctrl+r: rename the group`
            const family = familiesByKey().get(selected.key)
            if (!family) {
              const path = tree().paths.get(selected.key)
              return `Project${path ? ` in ${path}` : ""} · enter: fold or unfold`
            }
            const news = familyActivity(family).map((a) => `${ACTIVITY_STATUS[a]} · `).join("")
            const where =
              family.latest.id === family.root.id
                ? "enter: open it"
                : `enter: open where you left off, "${oneLine(family.latest.title ?? "Untitled", 40)}"`
            return `${news}${where} · ctrl+g: group · ctrl+d: remove`
          }}
          commands={(selected) => [
            {
              bind: "ctrl+d",
              run: () => {
                const family = selected ? familiesByKey().get(selected.key) : undefined
                if (family) void remove(family)
                else context.ui.toast.show({ message: "Select a conversation to remove." })
              },
            },
            {
              bind: "ctrl+g",
              run: () => {
                const family = selected ? familiesByKey().get(selected.key) : undefined
                if (family) void chooseGroup(family)
              },
            },
            {
              bind: "ctrl+r",
              run: async () => {
                const group = groupName(selected?.key)
                if (group) return void renameGroup(group)
                const family = selected ? familiesByKey().get(selected.key) : undefined
                if (family && (await renameSession(context, family.root))) void load(false)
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
