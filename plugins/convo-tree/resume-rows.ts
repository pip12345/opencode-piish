/**
 * What /resume shows: conversations inside groups inside projects, one flat
 * list, or the ones the model picked for a question. /resume says which.
 */
import type { Project, SessionInfo } from "@opencode/client"
import { ACTIVITY_META, type Activity } from "./activity"
import type { Found } from "./ask"
import { groupOf, withParents } from "./groups"
import { oneLine, timeAgo, type Segment, type TreeNode } from "./list"
import { isFavorite, projectName, type Family } from "./sessions"
import { summaryOf } from "./summaries"

/** What a row stands for. The rows of a project and of favorites only fold. */
export type Row =
  | { readonly kind: "conversation"; readonly family: Family }
  | { readonly kind: "group"; readonly path: string }
  | { readonly kind: "project"; readonly project: Project | undefined }
  | { readonly kind: "favorites" }

export type ResumeRows = { readonly roots: readonly TreeNode[]; readonly rows: ReadonlyMap<string, Row> }

const FAVORITES = "favorites"
const projectKey = (projectID: string) => `p:${projectID}`
const groupKey = (projectID: string, group: string) => `g:${projectID}:${group}`
export const conversationKey = ({ root }: Family) => `c:${root.id}`

/** Every group a conversation is in, outermost first. */
const groupsOf = (session: SessionInfo) => withParents(groupOf(session) ?? "")

/** The names of all groups, also ones that only hold other groups. */
export const allGroups = (families: readonly Family[]): string[] =>
  [...new Set(families.flatMap((f) => groupsOf(f.root)))].sort()

/** The rows that must be unfolded for a conversation to show. */
export function rowsAround(family: Family): string[] {
  if (isFavorite(family)) return [FAVORITES]
  const { projectID } = family.root
  return [projectKey(projectID), ...groupsOf(family.root).map((group) => groupKey(projectID, group))]
}

/** What starts folded: every group, and every project but the current one. */
export const startFolded = (families: readonly Family[], currentProjectID: string | undefined): Set<string> =>
  new Set(
    families.flatMap(({ root }) => [
      ...(root.projectID === currentProjectID ? [] : [projectKey(root.projectID)]),
      ...groupsOf(root).map((group) => groupKey(root.projectID, group)),
    ]),
  )

/** Conversations whose title (or a branch's title), group or summary contains every typed word. */
export function matching(families: readonly Family[], typed: string): readonly Family[] {
  const words = typed.toLowerCase().split(/\s+/).filter(Boolean)
  if (words.length === 0) return families
  return families.filter((family) => {
    const shared = `${groupOf(family.root) ?? ""}\n${summaryOf(family) ?? ""}`
    return family.members.some((s) => {
      const text = `${s.title ?? ""}\n${shared}`.toLowerCase()
      return words.every((word) => text.includes(word))
    })
  })
}

const latest = (families: readonly Family[]) => Math.max(...families.map((f) => f.lastActive))
const latestFirst = (families: readonly Family[]) => [...families].sort((a, b) => b.lastActive - a.lastActive)

/** The families by `keyOf`, in the order they come. Ones without a key are left out. */
function groupBy(families: readonly Family[], keyOf: (family: Family) => string | undefined): Map<string, Family[]> {
  const groups = new Map<string, Family[]>()
  for (const family of families) {
    const key = keyOf(family)
    if (key === undefined) continue
    const group = groups.get(key)
    if (group) group.push(family)
    else groups.set(key, [family])
  }
  return groups
}

export type RowsInput = {
  readonly projects: readonly Project[]
  readonly currentProjectID: string | undefined
  /** Messages per conversation, by first session ID, as far as they are counted. */
  readonly counts: ReadonlyMap<string, number>
  /** Each activity found among the sessions, once. */
  readonly activityAmong: (sessionIDs: readonly string[]) => readonly Activity[]
}

/** The functions that build each kind of list, all from the same input. */
export function resumeRows({ projects, currentProjectID, counts, activityAmong }: RowsInput) {
  const projectByID = new Map(projects.map((p) => [p.id, p]))
  const rows = new Map<string, Row>()

  const news = (families: readonly Family[]): Segment[] =>
    activityAmong(families.flatMap((f) => f.members.map((s) => s.id))).flatMap((a) => [ACTIVITY_META[a], { text: "  " }])
  const age = (time: number): Segment => ({ text: timeAgo(time).padStart(7), tone: "muted" })

  /** `note` is shown after the title. `star` marks a favorite, for lists that mix them with others. */
  const conversation = (family: Family, options: { note?: string; star?: boolean } = {}): TreeNode => {
    const key = conversationKey(family)
    rows.set(key, { kind: "conversation", family })
    const forks = family.members.length - 1
    const count = counts.get(family.root.id)
    return {
      key,
      label: [
        ...(options.star && isFavorite(family) ? [{ text: "★ ", tone: "label" } as const] : []),
        { text: oneLine(family.root.title ?? "Untitled"), tone: "base" },
        ...(options.note ? [{ text: `  ${options.note}`, tone: "muted" } as const] : []),
      ],
      meta: [
        ...news([family]),
        ...(forks ? [{ text: `⑂ ${forks}`, tone: "branch", bold: true } as const, { text: "  " }] : []),
        // Padded so counts and ages line up down the list.
        ...(count !== undefined
          ? [{ text: `${String(count).padStart(4)} msg${count === 1 ? " " : "s"}  `, tone: "muted" } as const]
          : []),
        age(family.lastActive),
      ],
    }
  }

  /** A project or group: what's going on inside, and when it was last used. */
  const folder = (key: string, name: Segment, families: readonly Family[], children: TreeNode[]): TreeNode => ({
    key,
    label: [name, { text: `  ${families.length}`, tone: "muted" }],
    meta: [...news(families), age(latest(families))],
    children,
  })

  /**
   * One level of a project, `depth` groups deep. Every level is sorted by most
   * recently used. Inside a group, its subgroups come before its
   * conversations, so they are easy to spot. Directly in a project the two are
   * mixed: there are many groups there, and a new conversation that isn't
   * sorted yet would end up below them all.
   */
  const level = (projectID: string, families: readonly Family[], depth: number): TreeNode[] => {
    const groupAt = (family: Family) => groupsOf(family.root)[depth]
    const groups = [...groupBy(families, groupAt)].map(([path, members]) => {
      const key = groupKey(projectID, path)
      rows.set(key, { kind: "group", path })
      const name = { text: path.slice(path.lastIndexOf("/") + 1), tone: "label", bold: true } as const
      return {
        active: latest(members),
        isGroup: true,
        node: folder(key, name, members, level(projectID, members, depth + 1)),
      }
    })
    const conversations = families
      .filter((family) => groupAt(family) === undefined)
      .map((family) => ({ active: family.lastActive, isGroup: false, node: conversation(family) }))
    const groupsFirst = depth > 0
    return [...conversations, ...groups]
      .sort((a, b) => (groupsFirst ? Number(b.isGroup) - Number(a.isGroup) : 0) || b.active - a.active)
      .map((item) => item.node)
  }

  return {
    /** Favorites, then every project with its groups, the current project first. */
    grouped: (families: readonly Family[]): ResumeRows => {
      const roots: TreeNode[] = []
      const favorites = latestFirst(families.filter(isFavorite))
      if (favorites.length > 0) {
        rows.set(FAVORITES, { kind: "favorites" })
        roots.push({
          key: FAVORITES,
          label: [
            { text: "★ Favorites", tone: "label", bold: true },
            { text: `  ${favorites.length}`, tone: "muted" },
          ],
          children: favorites.map((family) => conversation(family)),
        })
      }
      const byProject = [...groupBy(families, (f) => (isFavorite(f) ? undefined : f.root.projectID))].sort(
        ([a, inA], [b, inB]) =>
          Number(b === currentProjectID) - Number(a === currentProjectID) || latest(inB) - latest(inA),
      )
      for (const [projectID, members] of byProject) {
        const project = projectByID.get(projectID)
        const key = projectKey(projectID)
        rows.set(key, { kind: "project", project })
        const name = { text: projectName(project, projectID), tone: "accent", bold: true } as const
        roots.push(folder(key, name, members, level(projectID, members, 0)))
      }
      return { roots, rows }
    },

    /** One list, latest first. Says where each one is filed, since the rows around it don't. */
    flat: (families: readonly Family[]): ResumeRows => {
      const place = ({ root }: Family) =>
        [
          root.projectID === currentProjectID ? "" : projectName(projectByID.get(root.projectID), root.projectID),
          groupOf(root),
        ]
          .filter(Boolean)
          .join(" · ")
      const roots = latestFirst(families).map((family) => conversation(family, { note: place(family), star: true }))
      return { roots, rows }
    },

    /** The model's picks, best first. Looked up again by ID, so a pick you removed disappears. */
    picked: (families: readonly Family[], found: readonly Found[]): ResumeRows => {
      const byID = new Map(families.map((f) => [f.root.id, f]))
      const roots = found.flatMap(({ family, why }) => {
        const now = byID.get(family.root.id)
        return now ? [conversation(now, { note: why, star: true })] : []
      })
      return { roots, rows }
    },
  }
}
