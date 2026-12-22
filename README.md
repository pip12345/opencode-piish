# opencode-piish

Pi-flavored plugins and a skill for [OpenCode](https://opencode.ai) V2. They bring a few things over from the [pi coding agent](https://pi.dev) that OpenCode doesn't do the same way: a conversation tree with branch summaries, a pi-style `/resume`, detailed compaction summaries, a context/quota footer, and an Esc key that interrupts without taking your message back.

Install the ones you want. Each works without the others.

| Plugin | Adds |
| --- | --- |
| [convo-tree](#convo-tree) | `/resume` and `/tree`: browse conversations by project and topic, see a conversation's branches as a tree, branch off with a summary of where you were, and compact everything up to a point |
| [pi-compaction](#pi-compaction) | Detailed, pi-style summaries for every compaction, and `/handoff [instructions]` to compact with instructions |
| [esc-interrupt](#esc-interrupt) | Esc stops a running reply with one press and keeps your message |
| [ctx-bar](#ctx-bar) | Context and quota bars in the prompt footer |
| [web-to-file](#web-to-file) | Large web search and fetch results go to a file, and the model gets an outline instead |
| [audio-drop](#audio-drop) | Audio files dropped into the prompt are attached, so a model that can hear audio listens to them |
| [find-session](#find-session) (skill) | Ask the agent to find a past conversation by what was said in it |

## Requirements

- OpenCode V2. Developed and tested against 2.6.6.
- For the quota part of ctx-bar: the [`@slkiser/opencode-quota`](https://www.npmjs.com/package/@slkiser/opencode-quota) plugin. Without it, ctx-bar shows only the context bar.

## Install

Clone the repo anywhere:

```sh
git clone https://github.com/pip12345/opencode-piish.git ~/opencode-piish
```

Copy the plugins and skills into your OpenCode config folder (`~/.config/opencode`, or `$XDG_CONFIG_HOME/opencode`):

```sh
cd ~/opencode-piish
scripts/install.sh                 # everything
scripts/install.sh convo-tree      # or only the ones you name
```

Run it again after pulling updates. It swaps each folder in one step, so a running OpenCode never picks up a half-copied plugin. Skills go to `skills/` in the config folder, where OpenCode finds them without any config.

Then tell OpenCode about them. Paths are relative to the config folder. Plugins that only change the terminal UI go in `~/.config/opencode/cli.json`:

```jsonc
{
  "plugins": ["./esc-interrupt", "./ctx-bar"]
}
```

convo-tree, pi-compaction, web-to-file and audio-drop run code in the OpenCode server, so they go in `~/.config/opencode/opencode.json(c)` instead. The terminal UI then loads the TUI parts of convo-tree and pi-compaction automatically, so don't list those in `cli.json` as well:

```jsonc
{
  "plugins": ["./convo-tree", "./pi-compaction", "./web-to-file", "./audio-drop"]
}
```

Keep any entries you already have in those lists. OpenCode picks up config changes on its own. If a command doesn't show up, or a plugin acts like an older version after an update, restart OpenCode.

## convo-tree

In OpenCode, every fork of a conversation is a separate session, and `/sessions` lists them all side by side with titles like `My conversation (fork #1)`. convo-tree puts them back together using the fork links OpenCode already stores.

### `/resume`

Every conversation, grouped by project, and within a project by topic groups. Your current project comes first and starts expanded. Groups start folded, except the one with the conversation you came from, which starts selected. Groups and ungrouped conversations are listed together, most recently used first. Inside a group, its subgroups come first. Forks are folded into the conversation they came from, and the fork count is shown next to it. Each conversation also shows how many messages you sent in it, over all its branches. The counts appear a moment after the list, since they need each session's history. After that they're cached until OpenCode restarts, and only conversations that changed are loaded again. Enter opens whichever session of that conversation you used last.

```
▾ pip  45
├─ ▸ OpenCode  7
├─ ▸ Linux desktop  6
├─ ▾ Gaming  8
│  ├─ ▸ Minecraft  3
│  └─ Which controller works on Linux
├─ New conversation that isn't sorted yet
└─ ▸ Cars  2
```

**Groups sort themselves.** When `/resume` opens, conversations that aren't in a group yet are sorted into groups in one short request with their titles and the existing group names. Sorting uses Claude Haiku 5.5 if you have it, or else the newest GPT Luna, or else the model selected in your prompt. The `/resume` header shows which model it is. It reuses existing groups and makes new ones when nothing fits. A conversation without a title waits until it has one. To fix a choice, put the conversation in another group with `Ctrl+G`. Sorting never moves a conversation you placed yourself, and picking "No group" keeps it out of groups for good.

**Groups can be nested.** The top level stays broad. When 3 or more conversations in a group are about the same game, project or program, sorting puts them in a subgroup. It only looks for that in groups that just got a new conversation, so the rest stay as you left them. It only moves conversations deeper inside their own group, and it nests one level deep. By hand you can go deeper: name a group `Gaming/Minecraft` in `Ctrl+G`. Renaming a group takes its subgroups along, and since you edit the whole path, that also moves it somewhere else.

**Favorites.** `Ctrl+F` makes a conversation a favorite. Favorites from every project are listed together at the top, instead of in their project and group. They keep their group, so they go back there when you remove the star. When you ask what can be deleted (see below), favorites are never suggested.

**Latest first.** `Ctrl+L` switches to one flat list of every conversation from every project, most recently used first, with its group behind the title and a `★` on favorites. Press it again to go back to groups. `/resume` opens in the view you used last, until OpenCode restarts.

**Short summaries.** Select a conversation and a few lines right below the list say what it was about, what came out of it and what is still open. They're written when `/resume` opens, for conversations that have no summary yet or got new messages since, by the same model that does the sorting. It gets excerpts, not whole conversations: the first message, a few of yours from the middle, and the last few. That's a few hundred tokens per conversation. A conversation that's still working gets its summary the next time. The first time covers up to 75 conversations, and the rest follow on later openings. This means excerpts of your conversations go to that model's provider, whichever model you had them with.

**Ask about your conversations.** Type a question and press `Tab`, and the model that also does the sorting shows the conversations that fit, each with a short reason. There are two kinds of question:

- **Finding one**, such as `where did we fix the car brakes`. The model turns that into search words, those are looked up in everything that was said, and it picks up to 5 conversations from the matching snippets. Enter opens the branch where it was found.
- **Judging them**, such as `what can I delete`, `which ones did I leave unfinished` or `my longest chats`. The model gets an overview of your 200 most recently used conversations (title, group, age, how many messages you sent, and the summary) and picks up to 20. It only suggests. Removing one is still up to you, with `Ctrl+D`.

It never reads whole conversations, so it can misjudge one. With about 60 conversations a question costs around 4,000 to 6,000 tokens. Archived conversations are left out.

| Key | Action |
| --- | --- |
| `↑` `↓` | Move |
| `←` `→` | Fold or unfold a project or group. Folding also folds the groups inside it |
| `Shift+→` | Open a project or group with everything inside it |
| `Shift+←` | Fold everything back to how the list starts |
| `Enter` | Open the conversation where you left off |
| Typing | Search, as in pi: shows conversations whose title (or a branch's title), group or summary contains every typed word. `Backspace` edits the search |
| `Tab` | Ask the model the question you typed, and show the conversations that fit |
| `Ctrl+L` | Switch between groups and one flat list, latest first |
| `Ctrl+F` | Make the conversation a favorite, or stop it being one |
| `Ctrl+G` | Put the conversation in a group: an existing one, a new one, or none |
| `Ctrl+R` | Rename the conversation, or on a group, rename the group |
| `Ctrl+D` | Remove the conversation with all its branches: archive it (can be restored) or delete it permanently. You confirm first |
| `Esc` | Clear the search, or go back |

A conversation shows `working…` when a reply is running in it, and `✓ done` or `✗ failed` when one of its branches finished while you were elsewhere and you haven't looked since (see [Moving around and branching](#moving-around-and-branching)).

To find a conversation from inside another one, ask the agent, with the [find-session](#find-session) skill installed.

### `/tree`

The current conversation and all of its branches, drawn like pi's `/tree`: a stretch of conversation without branches is one straight column, and the tree only splits where a branch was made. Rows are your messages.

```
○ how does the login flow work?
├─○ add refresh tokens
│ ○ now write tests
└─⑂ try JWT instead  use jose for signing
  ● check expiry handling
```

- Your path, from the first message to where you are, is highlighted. Other branches are dimmed.
- Each message is a `○` on the tree's lines. `⑂` marks where a branch starts, followed by its name unless the name is just its first message. A green `●` marks where you are. `▸` marks a folded split.
- A fork made outside convo-tree that has no messages of its own yet shows as `no messages yet`. `Ctrl+D` deletes it after you confirm. Nothing is lost, since all it holds are copies of what the branch it came from still has.
- `◇ compacted` marks where a session was compacted. From there on, the model only sees a summary of what came before. You can add one anywhere with `C` (see [Compacting up to a point](#compacting-up-to-a-point)).
- `[label]` shows a label you put on a message.
- On the right of a branch's last message, `working…` means a reply is still running there. `✓ done` or `✗ failed` means it finished while you were somewhere else and you haven't looked at it since. These come from the same data as the unread dot on OpenCode's tabs, so the marker clears once you've viewed that branch.

| Key | Action |
| --- | --- |
| `↑` `↓` | Move |
| `←` `→` | Fold or unfold at a branch point. `←` elsewhere jumps up to the branch point |
| `Enter` | Go to that point of the conversation |
| Typing | Search, as in pi: the tree filters to messages whose text or label contains every typed word. `Backspace` edits the search |
| `L` (Shift+L) | Label the message, or edit or remove its label |
| `C` (Shift+C) | Compact everything up to that message and its reply (see [Compacting up to a point](#compacting-up-to-a-point)) |
| `Ctrl+R` | Rename the branch |
| `Ctrl+D` | Cut the branch from that message onward (see [Cutting](#cutting)). On a `no messages yet` branch, delete that branch. On a `◇` made with `C`, remove it, or stop it while it says `compacting…` |
| `Esc` | Clear the search, or go back |

**Context size:** on a message, the line at the bottom starts with how full the context was after its reply, like `ctx 93k (9%)`. The percentage is of the model you have selected now. An interrupted reply often has no count, and then it's the last one before it. It is always what was counted back then, so it doesn't change when you compact with `C` later.

**Which branch changes:** branches share the rows from before they split. On those, `C`, `Ctrl+D` and `Ctrl+R` change the branch you're in. On a row that isn't part of your branch, they change the branch it belongs to. The line at the bottom names that branch (`In "…"`), and so do the questions before something is removed. A label is the exception: it belongs to the message, so every branch that shares the row shows it.

### Moving around and branching

Like in pi, `Enter` on any message takes you to that point: right after that message and its reply. There's no separate branch command. A branch appears once you type.

- At the end of a branch (or a session), you just go there.
- Anywhere else, you're placed at that point: the tree marks that message with `●`, and nothing new appears in it yet. Send a message and a real branch starts there, named after that message. Leave without sending anything and nothing is left behind.
- On a `◇`, you're placed right after the compaction, so the model gets the summary. On the message above a `◇` made with `C`, you're placed before it, with the full history.
- To compact at an earlier point and leave what came after it behind, go there and run `/compact`, or `/handoff <instructions>` to steer the summary. The compaction makes it a real branch, which `/tree` shows as `⑂ ◇ compacted` under that message. The first message you send there names it, even if you leave and come back first.
- Switching reuses the current tab instead of opening a new one. Only the tab of the session you leave is closed. The session itself is untouched.
- You can leave a branch while it's still working. Its reply keeps running, and its tab stays open with the new branch right after it, so you can keep working elsewhere and switch back when it's done.

When the move leaves part of your current path behind, you're asked what to do with it, as in pi (except when the branch you leave is still working, since a summary would only cover a half-finished reply):

1. **No summary**: just go there.
2. **Summarize**: the model summarizes the part you're leaving behind (goal, decisions and findings, relevant files and commands, open questions). The summary waits at the new point and reaches the model together with your next message. In the transcript it shows as one "Branch summary" line.
3. **Summarize with custom focus**: the same, plus your own instructions for what the summary should keep.

The summary is written by the session's model, and its token cost counts toward the session you leave.

### Compacting up to a point

OpenCode's `/compact` replaces the whole conversation. It keeps the last part next to the summary, but only as shortened text: tool results are cut to their first 1,250 characters, and images are left out. `C` in `/tree` compacts the older part only, and leaves the rest as it is:

```
before:  ○ one                 after C on four:  ○ one
         ○ two                                   ○ two
         ○ three                                 ○ three
         ○ four                                  ○ four
         ○ five                                  ◇ compacted
         ● six                                   ○ five
                                                 ● six
```

The model then gets the summary, followed by five and six exactly as they were. You're asked for optional instructions on what the summary should keep. The session's model writes it, and it's more detailed if [pi-compaction](#pi-compaction) is installed too.

- **You can keep typing while it works.** `◇ compacting…` shows in `/tree` until the summary is done. Messages you send in that branch meanwhile appear in the chat right away, and the model answers them once it has the summary. `Ctrl+D` on `◇ compacting…` stops it, and then they go out with the full history. The same happens if the summary fails. Closing the window doesn't stop it.
- **Nothing is deleted.** The conversation itself doesn't change, only what the model gets. `Ctrl+D` on the `◇` removes it from your branch, and the model gets the full messages there again.
- **Branches** made after a `◇` keep it. Branches made before it don't have it, so the tree splits there.
- **The context size** updates with the next reply. OpenCode goes by the last size it knows, so when the context is nearly full, keep your first message after `C` short. If that message crosses the limit, OpenCode compacts by itself first.
- **The latest compaction counts.** After `/compact`, `/handoff` or an automatic compaction, a `◇` from before it no longer matters.
- **If it can't be applied**, for example because an OpenCode update changed something, your message still goes out with the full history, and you get a warning.

It needs convo-tree's server part, which has the summary written and applies it right before each request to the model. While the plugin is off, the model gets the full history. After updating OpenCode, run `scripts/check-compaction.py` (see [Checking compaction](#checking-compaction)).

### Cutting

`Ctrl+D` on a message removes it and everything after it from the branch, after you confirm. This uses OpenCode's revert, the same mechanism as its undo, so the session stays and only the end of it goes. You choose between keeping your files as they are and also rolling back files the model edited from that message on. A branch that is still working or being compacted can't be cut. Stop that first.

Other branches are never touched. To cut another branch at a message you share with it, go there first. A branch made from a point after the cut has its own copy of the history up to that point, so it keeps those messages, and `/tree` then shows them as part of that branch. Here you're in the branch that ends in D:

```
before:  A ─ B ─ C ─ D          after cutting at B:  A
                 └─ ⑂ X                              └─ ⑂ B ─ C ─ X
```

Labels are stored in the metadata of the session that owns the message, so they show up wherever that conversation is opened.

Under the hood, OpenCode needs a session to type into, so being placed at a point creates a fork right away. It carries two marks in its session metadata. The "pending" mark means it's deleted if you leave it with nothing of its own, and convo-tree leaves it out of `/tree` and `/resume` while it's there. The "unnamed" mark means it still has the conversation's own title, and your first message there names it. OpenCode's own `/sessions` list does show a pending fork while you're there. Apart from labels, groups, favorites, summaries and compactions, these marks are the only thing convo-tree stores. If OpenCode closes while you're at such a point, the fork is cleaned up the next time `/tree` opens that conversation, unless you compacted it.

## pi-compaction

Replaces the summary OpenCode writes when it compacts with a detailed one, modeled on pi's. This covers `/compact` and automatic compaction, and adds `/handoff` for compacting with instructions:

```
/handoff next: write tests for the auth flow
```

Run `/handoff` on its own to type the instructions in a dialog. If you leave them empty, it does the same as `/compact`.

OpenCode's own summaries are kept short on purpose: single-line bullets, at most 15 files, and nothing that can be found again in the code. This one asks for everything needed to continue: goal, constraints, progress, decisions and why, next steps, findings, and the files that were changed or read. An earlier summary is carried over instead of condensed. Your instructions get extra attention and steer the next steps, and the rest of the conversation is still covered unless you say to leave something out.

- **Only the summary changes.** OpenCode still decides when to compact, and keeps the recent part next to the summary: about 15,000 tokens as text, with long tool results cut. Use [`C` in `/tree`](#compacting-up-to-a-point) to keep recent messages exactly as they are.
- **The session's own model** writes it, even if you set another model for OpenCode's `compaction` agent. It also replaces the native compaction that some providers offer.
- **If the summary fails**, for example because the conversation is already too long for the model, OpenCode writes its own shorter one. You get a warning that says why.
- **`/handoff` with background compaction.** When the context is getting full, OpenCode has the summary written ahead of time, and then uses that for the next compaction. Instructions you give to `/handoff` after that come too late, and you get a warning. To prevent it, set `"compaction": { "background": false }` in `opencode.json(c)`. Automatic compaction then pauses the session while the summary is written.

How it works: the server part has the session's model write the summary in OpenCode's compaction hook, and hands it to OpenCode, which then skips its own request. `/handoff` sends its instructions to the server part, which keeps them in memory until its compaction starts. The prompt is in `plugins/pi-compaction/summary.ts`.

## esc-interrupt

In a session, OpenCode's Esc needs two presses: the first only arms it. Its interrupt also puts your message back in the prompt box, replacing anything you had typed there, so it looks as if the message was taken back. It wasn't. The message stays in the session history.

With esc-interrupt, one press of Esc stops the reply. Your message stays in the transcript, and the prompt box is left alone. When nothing is running, Esc falls through to OpenCode's own handling, so closing dialogs and menus works as before.

## ctx-bar

Pi-style bars in the prompt footer:

```
ctx ━━━━━━━─── 184k/272k  ~$1.04   anthropic 5h ━━━━────── 42% ↻ 2h10m   7d ━─────── 7% ↻ 5d
```

- **ctx**: tokens in the current context window, out of the selected model's limit. It counts the same way as OpenCode's own footer.
- **Cost**: what the session and its subagents cost so far. OpenCode records no cost for models used through a subscription, so for Claude and OpenAI models ctx-bar works out what the same tokens would cost by API. `~` means the amount is such an estimate, and `+` means some messages used a model without a known price and aren't counted. Prices come from [models.dev](https://models.dev), downloaded once a day. Nothing about you or your sessions is sent. If the download fails, the last saved prices are used, and without any the cost is left out. The cost counts up as steps finish, and after a reply it briefly shows what that reply added, such as `Δ +$0.07`.
- **Quota**: usage windows for the provider of the current model, with time until reset. This part needs `@slkiser/opencode-quota`, which does the fetching. ctx-bar only reads its latest snapshot.

## web-to-file

OpenCode puts every `websearch` and `webfetch` result into the context in full. A result is often 10k to 30k characters, and an agent researching something can run ten or more in one turn.

web-to-file saves any such result over 8,000 characters to a file and gives the model the path and an outline instead: one line per search hit, or the page's headings, each with its line number. The model then reads the lines it needs or greps the file. Smaller results are left alone.

```
The search results for "..." (27284 characters, 733 lines) are saved to a file because they are too large to show here:
~/.local/share/opencode/piish-web-to-file/<session>/websearch-<call>.md

Results (line: heading):
1: ## [Keychron Q0 HE QMK Wireless Custom Number Pad ...](https://...)
56: ## [Keychron Q0 HE QMK Wireless Custom Number Pad ...](https://...)
...
```

Files live under `~/.local/share/opencode/piish-web-to-file/`, one folder per session, and folders unused for 7 days are deleted when the plugin loads. Calls made from a Code Mode script are left alone, since the script gets the result, not the model.

## audio-drop

Dropping a file on a terminal only pastes its path. A model that can hear audio, such as GPT-6.3 Astra, may then run Whisper or other shell tools on the file and answer without ever listening to it.

audio-drop looks for audio file paths in your message and attaches those files, so the model gets the sound itself. Your text stays as you typed it. Paths can be absolute, start with `~/`, or be `file://` URLs, and spaces can be quoted or escaped.

- The model has to support audio input. With one that doesn't, OpenCode tells the model it can't hear the file.
- `mp3`, `wav`, `m4a`, `ogg`, `oga` and `opus` files are attached. Other formats are left as a path.
- Files over 20 MiB are left as a path, because OpenCode rejects larger attachments.
- OpenAI accepts at most 20 minutes per recording. audio-drop doesn't check the length, so split longer ones first.

## find-session

A skill, so it's for the agent rather than a command. Ask something like "find the convo where we talked about SELinux volume mounts", and the agent runs the skill's search script and reports matching sessions with their titles, IDs, dates, and snippets.

The script reads every top-level session in every project through `opencode api` (read only). It searches your messages, the replies and compaction summaries, and skips tool output. A session matches when all search terms appear in it. Across about 50 sessions a search takes under 2 seconds.

Requires Python 3.

## Development

```sh
npm install
npm run typecheck
npm test
```

`npm install` only fetches type definitions and TypeScript. `npm test` needs Node 22.18 or newer. The plugins themselves have no dependencies: OpenCode provides `@opencode/plugin`, Solid, and OpenTUI at runtime.

```
scripts/install.sh copy plugins and skills into the OpenCode config folder
scripts/tui-test.py check the convo-tree views in a real TUI
scripts/check-compaction.py     check C in /tree against the installed OpenCode
scripts/check-pi-compaction.py  check pi-compaction against the installed OpenCode
tests/             tests for convo-tree's session tree and compaction
skills/
  find-session/    search session contents (SKILL.md + scripts/search.py)
plugins/
  audio-drop/      attach audio files named in a prompt
  convo-tree/      /resume and /tree (tui.tsx is the TUI part, index.ts the server part)
  ctx-bar/         footer bars
  esc-interrupt/   one-press Esc
  pi-compaction/   compaction summaries (index.ts) and /handoff (tui.tsx)
```

Each plugin folder is a small package. `package.json` maps `./tui` to the TUI entry and `.` to the server entry. OpenCode loads plugin TypeScript directly, so there is no build step. It provides `solid-js` only to `.tsx` files, so a file that imports it must be `.tsx`, even without JSX. Otherwise the plugin fails to load (the reason is in OpenCode's log).

### Testing in the TUI

`scripts/tui-test.py` runs OpenCode's TUI in a pseudo-terminal and checks the convo-tree views on screen. It needs Python 3 and [pyte](https://github.com/selectel/pyte), the installed plugins, and the session ID of a conversation to open:

```sh
python3 -m venv .venv && .venv/bin/pip install pyte
scripts/install.sh convo-tree
.venv/bin/python scripts/tui-test.py <session-id>
```

By default it only opens `/tree` and `/resume` and searches them, so any session is safe to use. `--switch TEXT` also switches to the `/tree` row matching `TEXT`, which really moves that session's tab, so use a test conversation for it. `--drive` runs your own key steps and prints the screen (see the script's help).

### Checking compaction

Two scripts check that compacting still works with the installed OpenCode. Run them after updating OpenCode. Each starts a separate OpenCode with its own home folder and a fake model, and compares what the model was sent. They don't touch your sessions or use a real model:

```sh
.venv/bin/python scripts/check-compaction.py     # C in /tree, about two minutes
.venv/bin/python scripts/check-pi-compaction.py  # pi-compaction, under a minute
```

How sessions become one tree, and what the model gets, is all in `plugins/convo-tree/chat.ts`. It makes no calls to OpenCode, and `npm test` covers it.

For `/tree` and `/resume`, the screen is in `tree.tsx` and `resume.tsx`, what the rows show in `tree-rows.ts` and `resume-rows.ts`, and what the keys do in `tree-actions.ts` and `resume-actions.ts`.

## License

[MIT](LICENSE)
