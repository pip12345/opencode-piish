/** A line of text in place of a view's list, while it loads or when it can't. */
import { usePlugin } from "@opencode/plugin/tui"

export function Notice(props: { readonly text: string; readonly error?: boolean }) {
  const { text } = usePlugin().theme
  return (
    <box paddingLeft={2} paddingTop={1}>
      <text>
        <span style={{ fg: props.error ? text.feedback.error.base : text.muted }}>{props.text}</span>
      </text>
    </box>
  )
}
