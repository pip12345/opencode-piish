/**
 * /resume: every conversation, grouped by project and, within a project, by
 * group (see groups.ts). Forks are folded into their conversation (see
 * sessions.ts), and Enter opens whichever session of the conversation was
 * used last. /tree shows the forks themselves. Like pi, typing filters to
 * conversations whose title (or a fork's title), group or summary contains
 * every typed word. A conversation shows when one of its sessions is working or
 * finished while you were elsewhere (see activity.ts), and how many messages
 * you sent in it. Ctrl+D archives or deletes a whole conversation. Tab hands
 * the typed text to a small model as a question (see ask.ts), and the
 * conversations it picks replace the list. Favorites (Ctrl+F) are listed
 * above the projects instead of in their group. Ctrl+L switches to one flat
 * list of every conversation, latest first. The selected conversation's short
 * summary (see summaries.ts) is shown right below the list, and typing searches it.
 */
import { usePlugin } from "@opencode/plugin/tui"
import type { Destination } from "@opencode/plugin/tui/context"
import type { Project } from "@opencode/client"
import { createMemo, createSignal, Match, Switch } from "solid-js"
import { oneLine, timeAgo, TreeList, withFolded, type Segment, type TreeNode } from "./list"
import {
  buildFamilies,
  countMessages,
  inParallel,
  isFavorite,
  loadProjects,
  loadSessions,
  projectForDirectory,
  projectName,
  rootOf,
  setFavorite,
  type Family,
} from "./sessions"
import { errorMessage, renameSession } from "./actions"
import { ACTIVITY_META, ACTIVITY_STATUS, createActivity, isWorking } from "./activity"
import { findConversations, type Found } from "./ask"
import { autoSort, cleanPath, groupOf, isInside, setGroup, unsorted, withParents } from "./groups"
import { smallModel, type SmallModel } from "./model"
import { isPending } from "./pending"
import { MAX_SUMMARY, summarize, summaryOf, unsummarized } from "./summaries"

type Loaded = { readonly families: readonly Family[]; readonly projects: readonly Project[] }

/** Sorting and summarizing run once at a time per TUI, however often /resume is opened meanwhile. */
let organizing = false

/** The view last chosen with Ctrl+L, so /resume opens the same way again until OpenCode restarts. */
let lastFlat = false

const FAVORITES = "favorites"

const groupKey = (projectID: string, group: string) => `g:${projectID}:${group}`

export function ResumeView(props: { readonly back: Destination }) {
  const context = usePlugin()
  const [state, setState] = createSignal<Loaded | { error: string } | undefined>()
  const [filter, setFilter] = createSignal("")
  const [flat, setFlat] = createSignal(lastFlat)
  const [collapsed, setCollapsed] = createSignal<Set<string>>(new Set())
  const [sortingCount, setSortingCount] = createSignal(0)
  const [summarizingCount, setSummarizingCount] = createSignal(0)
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
  const familyActivity = (family: Family) => activity.among(family.members.map((s) => s.id))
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
    const back = props.back
    if (back.type === "session") {
      const session = context.data.session.get(back.sessionID)
      if (session) return session.projectID
    }
    const directory = (context.location ?? context.data.location.default())?.directory
    return projectForDirectory(projects, directory)?.id
  }

  /** What starts folded: every group, and every project but the current one. */
  const startFolded = ({ families, projects }: Loaded): Set<string> => {
    const current = currentProjectID(projects)
    return new Set(
      families.flatMap(({ root }) => [
        ...(root.projectID === current ? [] : [`p:${root.projectID}`]),
        ...withParents(groupOf(root) ?? "").map((group) => groupKey(root.projectID, group)),
      ]),
    )
  }

  /** The rows that must be unfolded for a conversation to show. */
  const rowsAround = (family: Family): string[] => {
    if (isFavorite(family)) return [FAVORITES]
    const { projectID } = family.root
    return [`p:${projectID}`, ...withParents(groupOf(family.root) ?? "").map((group) => groupKey(projectID, group))]
  }

  const load = async (first: boolean) => {
    try {
      const [sessions, projects] = await Promise.all([loadSessions(context.client), loadProjects(context.client)])
      // A pending branch is only a position until its first message, so it
      // doesn't count as a fork (see pending.ts).
      const families = buildFamilies(sessions.filter((s) => !isPending(s)))
      activity.track(families.flatMap((f) => f.members))
      const next = new Set(collapsed())
      for (const key of startFolded({ families, projects })) {
        if (!seen.has(key)) next.add(key)
        seen.add(key)
      }
      const byID = new Map(sessions.map((s) => [s.id, s]))
      const from = props.back.type === "session" ? byID.get(props.back.sessionID) : undefined
      const rootID = from && rootOf(from, byID).id
      const here = families.find((f) => f.root.id === rootID)
      if (here) {
        hereKey = `c:${here.root.id}`
        const inside = rowsAround(here)
        // Opened again only when it moves, such as when a new conversation
        // gets its group, so you can still fold these yourself.
        if (inside.join("\n") !== hereInside) for (const key of inside) next.delete(key)
        hereInside = inside.join("\n")
      }
      setCollapsed(next)
      setState({ families, projects })
      void countAll(families)
      if (first) void organize(families)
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

  /**
   * Files conversations that aren't in a group yet, then summarizes the ones
   * that need it, showing each result. One after the other, because both write
   * to a session's metadata, and writing at once could lose one of the two.
   */
  const organize = async (families: readonly Family[]) => {
    const roots = families.map((f) => f.root)
    const count = unsorted(roots).length
    if (organizing) return
    organizing = true
    let title = "Sorting into groups failed"
    try {
      const sorter = await smallModel(context)
      setModel(sorter)
      if (!sorter) return
      if (count > 0) {
        setSortingCount(count)
        if ((await autoSort(context, sorter, roots)) > 0) await load(false)
        setSortingCount(0)
      }
      title = "Summarizing failed"
      // One that is still working gets its summary once it's done.
      const working = new Set<Family>()
      await Promise.all(families.map(async (f) => (await isWorking(context, f.latest.id)) && working.add(f)))
      const todo = await unsummarized(context, families.filter((f) => !working.has(f)))
      setSummarizingCount(todo.length)
      await summarize(context, sorter, todo, () => load(false))
    } catch (error) {
      context.ui.toast.show({ title, message: errorMessage(error), variant: "error" })
    } finally {
      organizing = false
      setSortingCount(0)
      setSummarizingCount(0)
    }
  }

  /** Tab: asks the model which conversations answer the typed text. */
  const ask = async () => {
    const question = filter().trim()
    const families = loaded()?.families
    if (!families || asked()) return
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
      const found = await findConversations(context, finder, families, question)
      // Typing or Esc meanwhile means the answer isn't wanted anymore.
      if (asked() === mine) setAsked({ question, found })
    } catch (error) {
      if (asked() !== mine) return
      setAsked(undefined)
      context.ui.toast.show({ title: "Searching failed", message: errorMessage(error), variant: "error" })
    }
  }
  /** Changes the search text, which drops an answer to the old one. */
  const search = (text: string) => {
    setAsked(undefined)
    setFilter(text)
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
    [...new Set((loaded()?.families ?? []).flatMap((f) => withParents(groupOf(f.root) ?? "")))].sort(),
  )

  /** The rows, and the group rows by key with each group's path. */
  const tree = createMemo(() => {
    const value = loaded()
    const groups = new Map<string, string>()
    // Project folders by node key, shown in the status line.
    const paths = new Map<string, string>()
    if (!value) return { roots: [] as TreeNode[], groups, paths }
    const tokens = filter().toLowerCase().split(/\s+/).filter(Boolean)
    const matches = (family: Family) => {
      const shared = `${groupOf(family.root) ?? ""}\n${summaryOf(family) ?? ""}`
      return family.members.some((s) => {
        const text = `${s.title ?? ""}\n${shared}`.toLowerCase()
        return tokens.every((token) => text.includes(token))
      })
    }
    const current = currentProjectID(value.projects)
    const projects = new Map(value.projects.map((p) => [p.id, p]))

    const matching = value.families.filter(matches)
    const byProject = new Map<string, Family[]>()
    for (const family of matching) {
      if (isFavorite(family)) continue
      const list = byProject.get(family.root.projectID) ?? []
      list.push(family)
      byProject.set(family.root.projectID, list)
    }
    const latest = (families: readonly Family[]) => Math.max(...families.map((f) => f.lastActive))

    const latestFirst = (families: readonly Family[]) => [...families].sort((a, b) => b.lastActive - a.lastActive)

    /** `note` is shown after the title. `star` marks a favorite, for lists that mix them with others. */
    const conversationNode = (family: Family, options: { note?: string; star?: boolean } = {}): TreeNode => {
      const forks = family.members.length - 1
      const count = counts().get(family.root.id)
      return {
        key: `c:${family.root.id}`,
        label: [
          ...(options.star && isFavorite(family) ? [{ text: "★ ", tone: "label" } as const] : []),
          { text: oneLine(family.root.title ?? "Untitled"), tone: "base" },
          ...(options.note ? [{ text: `  ${options.note}`, tone: "muted" } as const] : []),
        ],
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

    // The model's picks replace the tree, best first.
    const found = asked()?.found
    if (found) {
      // Looked up again by ID, so a pick you removed disappears.
      const roots = found.flatMap(({ family, why }) => {
        const now = familiesByKey().get(`c:${family.root.id}`)
        return now ? [conversationNode(now, { note: why, star: true })] : []
      })
      return { roots, groups, paths }
    }

    if (flat()) {
      // Says where each one is filed, since the rows around it no longer do.
      const place = ({ root }: Family) =>
        [root.projectID === current ? "" : projectName(projects.get(root.projectID), root.projectID), groupOf(root)]
          .filter(Boolean)
          .join(" · ")
      return {
        roots: latestFirst(matching).map((family) => conversationNode(family, { note: place(family), star: true })),
        groups,
        paths,
      }
    }

    // Every level is sorted by most recently used. Inside a group, its
    // subgroups come before its conversations, so they are easy to spot.
    // Directly in a project the two are mixed: there are many groups there,
    // and a new conversation that isn't sorted yet would end up below them
    // all. `depth` is how many groups deep this level is.
    const childNodes = (projectID: string, families: readonly Family[], depth: number): TreeNode[] => {
      const byGroup = new Map<string, Family[]>()
      const items: { readonly active: number; readonly isGroup: boolean; readonly node: TreeNode }[] = []
      for (const family of families) {
        const group = withParents(groupOf(family.root) ?? "")[depth]
        if (group) byGroup.set(group, [...(byGroup.get(group) ?? []), family])
        else items.push({ active: family.lastActive, isGroup: false, node: conversationNode(family) })
      }
      for (const [path, members] of byGroup) {
        const key = groupKey(projectID, path)
        groups.set(key, path)
        const news = activity.among(members.flatMap((f) => f.members.map((s) => s.id)))
        items.push({
          active: latest(members),
          isGroup: true,
          node: {
            key,
            label: [
              { text: path.slice(path.lastIndexOf("/") + 1), tone: "label", bold: true },
              { text: `  ${members.length}`, tone: "muted" },
            ],
            meta: [
              ...news.flatMap((a): Segment[] => [ACTIVITY_META[a], { text: "  " }]),
              { text: timeAgo(latest(members)).padStart(7), tone: "muted" },
            ],
            children: childNodes(projectID, members, depth + 1),
          },
        })
      }
      const groupsFirst = depth > 0
      return items
        .sort((a, b) => (groupsFirst ? Number(b.isGroup) - Number(a.isGroup) : 0) || b.active - a.active)
        .map((item) => item.node)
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
          children: childNodes(projectID, families, 0),
        } satisfies TreeNode
      })
    const favorites = latestFirst(matching.filter(isFavorite))
    const favoritesNode: TreeNode = {
      key: FAVORITES,
      label: [
        { text: "★ Favorites", tone: "label", bold: true },
        { text: `  ${favorites.length}`, tone: "muted" },
      ],
      children: favorites.map((family) => conversationNode(family)),
    }
    return { roots: favorites.length > 0 ? [favoritesNode, ...roots] : roots, groups, paths }
  })
  const roots = () => tree().roots
  const groupPath = (key: string | undefined) => (key ? tree().groups.get(key) : undefined)

  const matchCount = createMemo(() => {
    const count = (nodes: readonly TreeNode[]): number =>
      nodes.reduce((n, node) => n + (familiesByKey().has(node.key) ? 1 : 0) + count(node.children ?? []), 0)
    return count(roots())
  })

  // While filtering, every project and group with a match is shown expanded.
  // Folding does nothing then, so clearing the search brings back what was
  // folded before.
  const effectiveCollapsed = createMemo(() => (filter() ? new Set<string>() : collapsed()))
  const changeCollapsed = (next: Set<string>) => {
    if (!filter()) setCollapsed(next)
  }

  /** The session Enter opens: the one used last, or for a pick, the branch where the text was found. */
  const sessionToOpen = (family: Family) =>
    asked()?.found?.find((f) => f.family.root.id === family.root.id)?.session ?? family.latest

  const open = (node: TreeNode) => {
    const family = familiesByKey().get(node.key)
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

  /** Ctrl+F: makes the conversation a favorite, or stops it being one. */
  const toggleFavorite = async (family: Family) => {
    try {
      await setFavorite(context.client, family, !isFavorite(family))
      await load(false)
    } catch (error) {
      context.ui.toast.show({ title: "Changing the favorite failed", message: errorMessage(error), variant: "error" })
    }
  }

  /** Ctrl+L: switches between groups and one flat list. */
  const toggleFlat = () => {
    lastFlat = !flat()
    setFlat(lastFlat)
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
      const name = cleanPath(
        (await context.ui.dialog.prompt({ title: "New group", placeholder: "e.g. Linux desktop, or Gaming/Minecraft" })) ?? "",
      )
      if (!name) return
      group = name
    } else group = choice as string
    if (group === (current ?? "")) return
    try {
      await setGroup(context, family.root.id, group, { placed: true })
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

  /** Ctrl+R on a group: renames it everywhere it's used. Its subgroups come along. */
  const renameGroup = async (path: string) => {
    const next = cleanPath((await context.ui.dialog.prompt({ title: "Rename group", value: path })) ?? "")
    if (!next || next === path) return
    const members = (loaded()?.families ?? []).filter((f) => isInside(groupOf(f.root) ?? "", path))
    try {
      await Promise.all(
        members.map((f) => setGroup(context, f.root.id, next + groupOf(f.root)!.slice(path.length))),
      )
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
            ...(flat() && !filter() ? [{ text: "   latest first", tone: "muted" } as const] : []),
            ...(filter()
              ? [
                  { text: "   search: ", tone: "muted" } as const,
                  { text: filter(), tone: "accent", bold: true } as const,
                  {
                    text: !asked()
                      ? `  ${matchCount()} conversation${matchCount() === 1 ? "" : "s"}`
                      : asked()!.found
                        ? `  picked by ${model()?.name}`
                        : `  ${model()?.name ?? "the model"} is looking…`,
                    tone: "muted",
                  } as const,
                ]
              : []),
            ...(model() && !filter()
              ? [
                  {
                    text: sortingCount()
                      ? `   sorting ${sortingCount()} conversation${sortingCount() === 1 ? "" : "s"} into groups with ${model()!.name}…`
                      : summarizingCount()
                        ? `   summarizing ${summarizingCount()} conversation${summarizingCount() === 1 ? "" : "s"} with ${model()!.name}…`
                      : `   groups and summaries by ${model()!.name}`,
                    tone: "muted",
                  } as const,
                ]
              : []),
          ]}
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
          roots={roots()}
          initialKey={hereKey}
          collapsed={effectiveCollapsed()}
          onCollapsedChange={changeCollapsed}
          onFoldAll={() => changeCollapsed(startFolded(loaded()!))}
          onOpen={open}
          onBack={back}
          search={{
            onType: (text) => search(filter() + text),
            onBackspace: () => search(filter().slice(0, -1)),
          }}
          detail={{
            text: (selected) => {
              const family = familiesByKey().get(selected.key)
              return family && summaryOf(family)
            },
            maxLength: MAX_SUMMARY,
          }}
          status={(selected) => {
            if (asked() && !asked()!.found) return "Looking through your conversations…"
            if (!selected) {
              if (!filter()) return ""
              return asked()
                ? "Nothing seems to fit. Try other words."
                : `No conversations match "${filter()}"`
            }
            const path = tree().paths.get(selected.key)
            if (path) return `Project in ${path}`
            const family = familiesByKey().get(selected.key)
            if (!family) return ""
            const target = sessionToOpen(family)
            return [
              ...familyActivity(family).map((a) => ACTIVITY_STATUS[a]),
              ...(target.id === family.root.id ? [] : [`Opens the branch "${oneLine(target.title ?? "Untitled", 60)}"`]),
            ].join(" · ")
          }}
          commands={(selected) => [
            { bind: "tab", run: () => void ask() },
            { bind: "ctrl+l", run: toggleFlat },
            {
              bind: "ctrl+f",
              run: () => {
                const family = selected ? familiesByKey().get(selected.key) : undefined
                if (family) void toggleFavorite(family)
                else context.ui.toast.show({ message: "Select a conversation to make it a favorite." })
              },
            },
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
                else context.ui.toast.show({ message: "Select a conversation to put it in a group." })
              },
            },
            {
              bind: "ctrl+r",
              run: async () => {
                const group = groupPath(selected?.key)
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
