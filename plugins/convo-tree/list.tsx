/**
 * A full-screen, keyboard-driven tree list shared by /resume and /tree.
 *
 * The caller owns the nodes and which keys are collapsed. This component owns
 * the selection, scrolling, tree connectors and the movement keys.
 */
import { usePlugin } from "@opencode/plugin/tui"
import type { KeymapCommand } from "@opencode/plugin/tui/context"
import { createEffect, createMemo, createSignal, For, onCleanup, Show } from "solid-js"

export type Tone = "base" | "muted" | "accent"

export type TreeNode = {
  readonly key: string
  readonly label: string
  readonly meta?: string
  readonly tone?: Tone
  readonly children?: readonly TreeNode[]
}

type Row = {
  readonly node: TreeNode
  readonly prefix: string
  readonly parent: string | undefined
}

/** Lines used by the title, the blank line under it, the status and hint lines. */
const CHROME_LINES = 6

function flatten(roots: readonly TreeNode[], isCollapsed: (key: string) => boolean): Row[] {
  const rows: Row[] = []
  // Top-level nodes have no connector. Their children start a fresh set of
  // connectors, and deeper levels extend the prefix of their parent.
  const walk = (nodes: readonly TreeNode[], prefix: string, parent: string | undefined, top: boolean) => {
    nodes.forEach((node, i) => {
      const last = i === nodes.length - 1
      rows.push({ node, prefix: top ? "" : prefix + (last ? "└─ " : "├─ "), parent })
      if (node.children?.length && !isCollapsed(node.key)) {
        walk(node.children, top ? "" : prefix + (last ? "   " : "│  "), node.key, false)
      }
    })
  }
  walk(roots, "", undefined, true)
  return rows
}

export function TreeList(props: {
  readonly title: string
  readonly hints: string
  readonly roots: readonly TreeNode[]
  readonly collapsed: ReadonlySet<string>
  readonly onCollapsedChange: (next: Set<string>) => void
  readonly initialKey?: string
  readonly onOpen: (node: TreeNode) => void
  readonly onBack: () => void
  /** Explains the selected row and what the keys do with it. */
  readonly status?: (selected: TreeNode | undefined) => string
  /** Extra commands; each receives the selected node. */
  readonly commands?: (selected: TreeNode | undefined) => KeymapCommand[]
}) {
  const context = usePlugin()
  const theme = context.theme

  const [height, setHeight] = createSignal(context.renderer.height)
  const onResize = (_width: number, next: number) => setHeight(next)
  context.renderer.on("resize", onResize)
  onCleanup(() => context.renderer.off("resize", onResize))
  const viewport = () => Math.max(1, height() - CHROME_LINES)

  const rows = createMemo(() => flatten(props.roots, (key) => props.collapsed.has(key)))
  const [selectedKey, setSelectedKey] = createSignal(props.initialKey)
  const index = createMemo(() => {
    const i = rows().findIndex((row) => row.node.key === selectedKey())
    return i === -1 ? 0 : i
  })
  const selected = () => rows()[index()]

  const [offset, setOffset] = createSignal(0)
  createEffect(() => {
    const i = index()
    const top = offset()
    if (i < top) setOffset(i)
    else if (i >= top + viewport()) setOffset(i - viewport() + 1)
  })
  const visible = createMemo(() => rows().slice(offset(), offset() + viewport()))

  const selectIndex = (i: number) => {
    const list = rows()
    if (list.length === 0) return
    setSelectedKey(list[Math.max(0, Math.min(list.length - 1, i))].node.key)
  }
  const setCollapsed = (key: string, collapsed: boolean) => {
    const next = new Set(props.collapsed)
    if (collapsed) next.add(key)
    else next.delete(key)
    props.onCollapsedChange(next)
  }
  const hasChildren = (row: Row | undefined) => Boolean(row?.node.children?.length)

  const collapseOrParent = () => {
    const row = selected()
    if (!row) return
    if (hasChildren(row) && !props.collapsed.has(row.node.key)) setCollapsed(row.node.key, true)
    else if (row.parent) setSelectedKey(row.parent)
  }
  const expandOrChild = () => {
    const row = selected()
    if (!row || !hasChildren(row)) return
    if (props.collapsed.has(row.node.key)) setCollapsed(row.node.key, false)
    else selectIndex(index() + 1)
  }
  const toggle = () => {
    const row = selected()
    if (row && hasChildren(row)) setCollapsed(row.node.key, !props.collapsed.has(row.node.key))
  }

  context.keymap.layer(() => ({
    // Built-in layers use priorities up to about 100, and one of them binds
    // Esc to interrupting the session. This view must win so Esc goes back.
    priority: 1000,
    commands: [
      { bind: "up,k", run: () => selectIndex(index() - 1) },
      { bind: "down,j", run: () => selectIndex(index() + 1) },
      { bind: "pageup,ctrl+u", run: () => selectIndex(index() - viewport()) },
      { bind: "pagedown,ctrl+d", run: () => selectIndex(index() + viewport()) },
      { bind: "home", run: () => selectIndex(0) },
      { bind: "end", run: () => selectIndex(rows().length - 1) },
      { bind: "left,h", run: collapseOrParent },
      { bind: "right,l", run: expandOrChild },
      { bind: "space", run: toggle },
      {
        bind: "return",
        run: () => {
          const row = selected()
          if (row) props.onOpen(row.node)
        },
      },
      { bind: "escape,q", run: () => props.onBack() },
      ...(props.commands?.(selected()?.node) ?? []),
    ],
  }))

  const toneColor = (tone: Tone | undefined) =>
    tone === "muted" ? theme.text.muted : tone === "accent" ? theme.text.action.primary.base : theme.text.base

  return (
    <box flexDirection="column" width="100%" height="100%" paddingLeft={2} paddingRight={2} paddingTop={1}>
      <text wrapMode="none">
        <span style={{ fg: theme.text.base }}>{props.title}</span>
      </text>
      <box height={1} />
      <box flexDirection="column" flexGrow={1} minHeight={0}>
        <Show
          when={rows().length > 0}
          fallback={
            <text>
              <span style={{ fg: theme.text.muted }}>Nothing here.</span>
            </text>
          }
        >
          <For each={visible()}>
            {(row) => {
              const isSelected = () => selected()?.node.key === row.node.key
              const marker = () =>
                hasChildren(row) ? (props.collapsed.has(row.node.key) ? "▸ " : "▾ ") : ""
              return (
                <box
                  flexDirection="row"
                  flexShrink={0}
                  gap={2}
                  backgroundColor={isSelected() ? theme.background.action.primary.focused : undefined}
                >
                  <text wrapMode="none" flexGrow={1} flexShrink={1} minWidth={0}>
                    <span style={{ fg: theme.text.muted }}>{row.prefix}</span>
                    <span
                      style={{
                        fg: isSelected() ? theme.text.action.primary.focused : toneColor(row.node.tone),
                      }}
                    >
                      {marker() + row.node.label}
                    </span>
                  </text>
                  <Show when={row.node.meta}>
                    <text wrapMode="none" flexShrink={0}>
                      <span
                        style={{ fg: isSelected() ? theme.text.action.primary.focused : theme.text.muted }}
                      >
                        {row.node.meta}
                      </span>
                    </text>
                  </Show>
                </box>
              )
            }}
          </For>
        </Show>
      </box>
      <box height={1} />
      <text wrapMode="none">
        <span style={{ fg: theme.text.base }}>{props.status?.(selected()?.node) ?? ""}</span>
      </text>
      <text wrapMode="none">
        <span style={{ fg: theme.text.muted }}>{props.hints}</span>
      </text>
    </box>
  )
}

export function timeAgo(ms: number, now = Date.now()): string {
  const minutes = Math.floor((now - ms) / 60_000)
  if (minutes < 1) return "now"
  if (minutes < 60) return `${minutes}m ago`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours}h ago`
  const days = Math.floor(hours / 24)
  if (days < 30) return `${days}d ago`
  return new Date(ms).toISOString().slice(0, 10)
}

/** One line of display text from a message or title. */
export function oneLine(text: string, max = 200): string {
  const flat = text.replace(/\s+/g, " ").trim()
  return flat.length > max ? flat.slice(0, max - 1) + "…" : flat
}
