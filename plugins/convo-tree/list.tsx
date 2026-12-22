/**
 * A full-screen, keyboard-driven tree list shared by /resume and /tree.
 *
 * The caller owns the nodes and which keys are collapsed. This component owns
 * the selection, scrolling, tree connectors and the movement keys.
 */
import { usePlugin } from "@opencode/plugin/tui"
import type { KeymapCommand } from "@opencode/plugin/tui/context"
import type { ColorInput, KeyEvent } from "@opentui/core"
import { createEffect, createMemo, createSignal, For, onCleanup, Show } from "solid-js"

/**
 * Colors by role, mapped to the active theme in `toneColor`:
 * - `line`: tree connectors and separators, which should recede.
 * - `accent`: titles, keys, fold markers and the current path.
 * - `branch`: branch (fork) names.
 * - `here`: the current session.
 * - `label`: labels you put on messages.
 * - `error`: something that failed.
 */
type Tone = "base" | "muted" | "line" | "accent" | "branch" | "here" | "label" | "error"

/** A run of text in one color. Rows and titles are lists of these. */
export type Segment = { readonly text: string; readonly tone?: Tone; readonly bold?: boolean }

export type TreeNode = {
  readonly key: string
  readonly label: readonly Segment[]
  readonly meta?: readonly Segment[]
  /**
   * In linear mode, the glyph drawn where the connector line meets the row,
   * so each row reads as a node on the tree's line (`├─○`).
   */
  readonly node?: Segment
  readonly children?: readonly TreeNode[]
}

type Row = {
  readonly node: TreeNode
  readonly prefix: string
  /** The foldable node this row sits under; Left moves there. */
  readonly parent: string | undefined
}

/** Lines used by the top padding, the title, the status line and the blank lines around the rows. */
const CHROME_LINES = 5

/** Columns between two key hints. */
const HINT_GAP = 3

/** Widest a detail gets, in columns, so its lines stay easy to read on a wide screen. */
const DETAIL_WIDTH = 90

/**
 * Whether a node can be folded. In linear mode a single child is just the
 * next line of the same branch, so only nodes where the tree splits fold.
 */
function isFoldable(node: TreeNode, linear: boolean): boolean {
  return (node.children?.length ?? 0) > (linear ? 1 : 0)
}

/**
 * Turns the tree into display rows with connector prefixes.
 *
 * Normal mode indents every level. Linear mode (pi style) keeps a node's only
 * child on the same indentation, so an unbranched conversation reads as one
 * straight column and indentation appears only where the tree splits. Its
 * connectors are one column narrower and end in the row's node glyph, which
 * puts a branch's nodes directly under the connector that starts it.
 */
function flatten(roots: readonly TreeNode[], isCollapsed: (key: string) => boolean, linear: boolean): Row[] {
  const rows: Row[] = []
  const emit = (node: TreeNode, linePrefix: string, childPrefix: string, parent: string | undefined) => {
    rows.push({ node, prefix: linePrefix, parent })
    const children = node.children ?? []
    if (children.length === 0) return
    if (isFoldable(node, linear) && isCollapsed(node.key)) return
    if (linear && children.length === 1) emit(children[0], childPrefix, childPrefix, parent)
    else branches(children, childPrefix, node.key)
  }
  const [tee, elbow, pipe, gap] = linear ? ["├─", "└─", "│ ", "  "] : ["├─ ", "└─ ", "│  ", "   "]
  const branches = (nodes: readonly TreeNode[], prefix: string, parent: string | undefined) => {
    nodes.forEach((node, i) => {
      const last = i === nodes.length - 1
      emit(node, prefix + (last ? elbow : tee), prefix + (last ? gap : pipe), parent)
    })
  }
  // Top-level nodes have no connector, except that several roots of one
  // linear tree are alternatives and are drawn as branches.
  if (linear && roots.length > 1) branches(roots, "", undefined)
  else for (const root of roots) emit(root, "", "", undefined)
  return rows
}

/** The folded keys after folding or unfolding a node, and with `deep` everything inside it too. */
export function withFolded(folded: ReadonlySet<string>, node: TreeNode, fold: boolean, deep: boolean): Set<string> {
  const next = new Set(folded)
  const visit = (n: TreeNode) => {
    if (fold) next.add(n.key)
    else next.delete(n.key)
    if (deep) for (const child of n.children ?? []) if (child.children) visit(child)
  }
  visit(node)
  return next
}

export function TreeList(props: {
  readonly title: readonly Segment[]
  /** Every key and what it does, shown at the bottom, over more lines when the terminal is narrow. */
  readonly hints: readonly (readonly [key: string, action: string])[]
  readonly roots: readonly TreeNode[]
  /** Pi-style layout: an only child continues its parent's line. See flatten. */
  readonly linear?: boolean
  readonly collapsed: ReadonlySet<string>
  readonly onCollapsedChange: (next: Set<string>) => void
  /**
   * For lists of folders inside folders. Folding a row also folds everything
   * inside it, so it opens tidy the next time. Shift+Right opens a row with
   * everything inside it, and Shift+Left calls this to fold the whole list
   * back to how it starts.
   */
  readonly onFoldAll?: () => void
  readonly initialKey?: string
  /**
   * Pi-style type-to-search: printable keys go to `onType` and Backspace to
   * `onBackspace` instead of acting as shortcuts, so movement and folding use
   * only the arrow keys. Without it, j/k/h/l, Space and q work as shortcuts.
   */
  readonly search?: {
    readonly onType: (text: string) => void
    readonly onBackspace: () => void
  }
  readonly onOpen: (node: TreeNode) => void
  readonly onBack: () => void
  /**
   * More about the selected row, up to `maxLength` characters, shown right
   * below the last row. Room for the longest one is always kept free, so the
   * rows never move when the selection does.
   */
  readonly detail?: { readonly text: (selected: TreeNode) => string | undefined; readonly maxLength: number }
  /** Anything worth knowing about the selected row. Keys belong in `hints`. */
  readonly status?: (selected: TreeNode | undefined) => string
  /** Extra commands; each receives the selected node. */
  readonly commands?: (selected: TreeNode | undefined) => KeymapCommand[]
}) {
  const context = usePlugin()
  const theme = context.theme

  const [width, setWidth] = createSignal(context.renderer.width)
  const [height, setHeight] = createSignal(context.renderer.height)
  const onResize = (nextWidth: number, nextHeight: number) => {
    setWidth(nextWidth)
    setHeight(nextHeight)
  }
  context.renderer.on("resize", onResize)
  onCleanup(() => context.renderer.off("resize", onResize))
  // 4 is the view's side padding.
  const detailWidth = () => Math.max(20, Math.min(width() - 4, DETAIL_WIDTH))
  // Breaking lines between words leaves some of each line unused.
  const detailLines = () => (props.detail ? Math.ceil(props.detail.maxLength / (detailWidth() * 0.85)) : 0)
  // One more line keeps the detail apart from the rows.
  const hintLines = createMemo(() => {
    const lines: (typeof props.hints)[number][][] = [[]]
    let used = 0
    for (const hint of props.hints) {
      const size = textWidth(`${hint[0]} ${hint[1]}`)
      if (used > 0 && used + HINT_GAP + size > width() - 4) {
        lines.push([])
        used = 0
      }
      lines.at(-1)!.push(hint)
      used += (used > 0 ? HINT_GAP : 0) + size
    }
    return lines
  })
  const viewport = () =>
    Math.max(1, height() - CHROME_LINES - hintLines().length - (props.detail ? detailLines() + 1 : 0))

  // In linear mode an open split is visible from its connectors, so only a
  // folded one gets a marker.
  const rowSegments = (row: Row): Segment[] => {
    const marker: Segment[] = []
    if (foldable(row)) {
      const folded = props.collapsed.has(row.node.key)
      if (!props.linear || folded) marker.push({ text: folded ? "▸ " : "▾ ", tone: "accent" })
    }
    return [{ text: row.prefix, tone: "line" }, ...(row.node.node ? [row.node.node] : []), ...marker, ...row.node.label]
  }

  const rows = createMemo(() =>
    flatten(props.roots, (key) => props.collapsed.has(key), props.linear ?? false),
  )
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
  const setCollapsed = (node: TreeNode, collapsed: boolean, deep = props.onFoldAll !== undefined && collapsed) =>
    props.onCollapsedChange(withFolded(props.collapsed, node, collapsed, deep))
  const foldable = (row: Row | undefined) => (row ? isFoldable(row.node, props.linear ?? false) : false)

  // The right-hand details follow the widest unfolded row instead of
  // sitting at the screen's edge, so a short title stays close to its
  // details on a wide screen. Rows scrolled out of view count too, so the
  // column doesn't move while scrolling. A narrower screen shrinks the labels
  // instead. The details are right-aligned in a column as wide as the
  // widest, so their last parts (such as ages) line up.
  const widthOf = (segments: readonly Segment[] | undefined) => textWidth((segments ?? []).map((s) => s.text).join(""))
  const labelWidth = createMemo(() => Math.max(1, ...rows().map((row) => widthOf(rowSegments(row)))))
  const metaWidth = createMemo(() => Math.max(0, ...rows().map((row) => widthOf(row.node.meta))))

  const collapseOrParent = () => {
    const row = selected()
    if (!row) return
    if (foldable(row) && !props.collapsed.has(row.node.key)) setCollapsed(row.node, true)
    else if (row.parent) setSelectedKey(row.parent)
  }
  const expandOrChild = () => {
    const row = selected()
    if (!row || !foldable(row)) return
    if (props.collapsed.has(row.node.key)) setCollapsed(row.node, false)
    else selectIndex(index() + 1)
  }
  const expandAll = () => {
    const row = selected()
    if (row && foldable(row)) setCollapsed(row.node, false, true)
  }
  const foldAll = () => {
    // The selected row may get folded away. The selection then moves to the
    // innermost folder around it that is still shown.
    const byKey = new Map(rows().map((row) => [row.node.key, row]))
    const around: string[] = []
    for (let row = selected(); row; row = byKey.get(row.parent ?? "")!) around.push(row.node.key)
    props.onFoldAll?.()
    const shown = new Set(rows().map((row) => row.node.key))
    setSelectedKey(around.find((key) => shown.has(key)))
  }
  const toggle = () => {
    const row = selected()
    if (row && foldable(row)) setCollapsed(row.node, !props.collapsed.has(row.node.key))
  }

  // Letter shortcuts only exist without type-to-search, where letters are free.
  const letters = (keys: string, letterKeys: string) => (props.search ? keys : `${keys},${letterKeys}`)

  context.keymap.layer(() => ({
    // Above the built-in layers (which go up to about 100), so these keys act
    // on the list while it is shown.
    priority: 1000,
    commands: [
      { bind: letters("up", "k"), run: () => selectIndex(index() - 1) },
      { bind: letters("down", "j"), run: () => selectIndex(index() + 1) },
      { bind: "pageup", run: () => selectIndex(index() - viewport()) },
      { bind: "pagedown", run: () => selectIndex(index() + viewport()) },
      { bind: "home", run: () => selectIndex(0) },
      { bind: "end", run: () => selectIndex(rows().length - 1) },
      { bind: letters("left", "h"), run: collapseOrParent },
      { bind: letters("right", "l"), run: expandOrChild },
      ...(props.onFoldAll
        ? [
            { bind: "shift+right", run: expandAll },
            { bind: "shift+left", run: foldAll },
          ]
        : []),
      ...(props.search ? [] : [{ bind: "space", run: toggle }]),
      {
        bind: "return",
        run: () => {
          const row = selected()
          if (row) props.onOpen(row.node)
        },
      },
      { bind: letters("escape", "q"), run: () => props.onBack() },
      ...(props.commands?.(selected()?.node) ?? []),
    ],
  }))

  // Type-to-search reads raw keypresses: the keymap has no "any printable key"
  // binding. Keys are ignored while a dialog is open (the keymap leaves its
  // base mode then), so typing in a dialog doesn't also search.
  const onKeypress = (event: KeyEvent) => {
    const search = props.search
    if (!search || context.keymap.mode.current() !== "base") return
    if (event.name === "backspace") {
      search.onBackspace()
      return
    }
    if (event.ctrl || event.meta || event.option) return
    const text = event.sequence
    if (text.length !== 1 || text < " " || text === "\x7f") return
    search.onType(text)
  }
  context.renderer.keyInput.on("keypress", onKeypress)
  onCleanup(() => context.renderer.keyInput.off("keypress", onKeypress))

  // Many themes keep text colors neutral (the default theme's primary action
  // text is plain white), so the colored roles use the feedback and
  // categorical palettes, which every theme defines.
  const toneColor = (tone: Tone | undefined) => {
    switch (tone) {
      case "muted":
        return theme.text.muted
      case "line":
        return theme.border.base
      case "accent":
        return theme.text.feedback.info.base
      case "branch":
        return theme.categorical[1][400]
      case "here":
        return theme.text.feedback.success.base
      case "label":
        return theme.text.feedback.warning.base
      case "error":
        return theme.text.feedback.error.base
      default:
        return theme.text.base
    }
  }

  /** Segments in their own colors, or all in `override` (used on the selected row). */
  const Segments = (p: { readonly segments: readonly Segment[]; readonly override?: () => ColorInput | undefined }) => (
    <For each={p.segments}>
      {(segment) => {
        const fg = () => p.override?.() ?? toneColor(segment.tone)
        return segment.bold ? (
          <b style={{ fg: fg() }}>{segment.text}</b>
        ) : (
          <span style={{ fg: fg() }}>{segment.text}</span>
        )
      }}
    </For>
  )

  return (
    <box flexDirection="column" width="100%" height="100%" paddingLeft={2} paddingRight={2} paddingTop={1}>
      <text wrapMode="none">
        <Segments segments={props.title} />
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
              // On the selected row everything uses the highlight's text color
              // so it stays readable on the highlight background.
              const override = () => (isSelected() ? theme.text.action.primary.focused : undefined)
              return (
                <box
                  flexDirection="row"
                  flexShrink={0}
                  gap={2}
                  backgroundColor={isSelected() ? theme.background.action.primary.focused : undefined}
                >
                  <text wrapMode="none" width={labelWidth()} flexShrink={1} minWidth={0}>
                    <Segments segments={rowSegments(row)} override={override} />
                  </text>
                  <Show when={row.node.meta}>
                    {(meta: () => readonly Segment[]) => (
                      <text wrapMode="none" flexShrink={0}>
                        <Segments
                          segments={[{ text: " ".repeat(Math.max(0, metaWidth() - widthOf(meta()))) }, ...meta()]}
                          override={override}
                        />
                      </text>
                    )}
                  </Show>
                </box>
              )
            }}
          </For>
          <Show when={props.detail}>
            <box marginTop={1} width={detailWidth()} height={detailLines()} flexShrink={0} overflow="hidden">
              <text wrapMode="word">
                <span style={{ fg: theme.text.muted }}>{props.detail?.text(selected()!.node) ?? ""}</span>
              </text>
            </box>
          </Show>
        </Show>
      </box>
      <box height={1} />
      <text wrapMode="none" flexShrink={0}>
        <span style={{ fg: theme.text.muted }}>{props.status?.(selected()?.node) ?? ""}</span>
      </text>
      <For each={hintLines()}>
        {(line) => (
          <text wrapMode="none" flexShrink={0}>
            <Segments
              segments={line.flatMap(([key, action], i): Segment[] => [
                ...(i > 0 ? [{ text: " ".repeat(HINT_GAP) }] : []),
                { text: key, tone: "accent" },
                { text: ` ${action}`, tone: "muted" },
              ])}
            />
          </text>
        )}
      </For>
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

/** Terminal columns a string takes. OpenCode runs on Bun, which measures wide characters. */
function textWidth(text: string): number {
  const bun = (globalThis as { Bun?: { stringWidth(text: string): number } }).Bun
  return bun ? bun.stringWidth(text) : [...text].length
}

/** One line of display text from a message or title. */
export function oneLine(text: string, max = 200): string {
  const flat = text.replace(/\s+/g, " ").trim()
  return flat.length > max ? flat.slice(0, max - 1) + "…" : flat
}
