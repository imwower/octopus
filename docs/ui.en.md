English · [简体中文](ui.md) · [日本語](ui.ja.md)

# Octopus UI Design

This document specifies UI layout, fields, interactions, copy, and states. The [design specification](design.en.md) governs rules and permissions, and the [roadmap](roadmap.en.md) tracks progress. `apps/web/` is the only frontend source (vanilla JS + CSS, with no build step), served on the daemon’s port. Update this document before changing `apps/web/*`. If the two differ, this document takes precedence.

Follow the [Octopus UI skill](../.claude/skills/octopus-ui/SKILL.md) and [`kit.css`](../apps/web/kit.css) for components and motion. `app.css` handles page layout without defining its own controls or using raw colors. The style comes from [coss ui](https://github.com/cosscom/ui) (MIT), without bringing in React or Tailwind.

- Standard controls are 34px high, small buttons are 28px, and touch targets at 760px and below are at least 44px. Use theme radii `--r-sm/md/lg`, with the safe caps `--r-box-sm/md` for multiline inputs, menus, and message cards. Use translucent frosted glass only on actual overlays and solid surfaces everywhere else.
- Dialog widths are 480/640/1080px for short confirmations, standard dialogs, and wide split panes. Use `.modal-fixed` for steps, tabs, or type switching, at a height of `min(560px, calc(100dvh - 48px))`, with a scrolling middle and persistent header and footer. Focus the first field on open and trap Tab inside. Cancel or Esc returns focus to the trigger. The scrim does not dismiss a draft, and closing a stacked dialog returns to the original draft. On success, close the dialog and select the new item. On failure, keep the form open and show the error at the relevant field.
- WebSocket updates must not recreate focused inputs, interrupt Chinese IME composition, or rebuild running iframes or overlays. Play entrance motion only when opening. Keep focus and the underlying DOM in sync during exit. Animate only newly added message nodes. Respect `prefers-reduced-motion`.

## 0. Running and validating the UI

```bash
pnpm start                         # http://127.0.0.1:3000/ (set the admin password with pnpm admin set-password)
node --test apps/web/*.test.mjs    # Frontend static, three-language, and VM smoke checks (not browser acceptance)
```

- **Direct routes.** Navigation writes to the hash. Refresh and back/forward restore it automatically. Settings routes are `#general`, `#projects`, `#config`, `#roles`, `#apps`, `#connectors`, `#credentials`, and `#tokens`. Legacy `#security` falls back to `#credentials`, `#system`/`#about`/`#account`/`#accounts`/`#agents`/`#logs` fall back to `#general`, `#models`/`#providers` map to `#config`, and `#project` maps to `#projects`. Other routes are `#channel/<id>`, `#approvals`, `#rules`, `#schedules[/<pid>]`, `#project-settings[/<pid>[/<app|role|rec>]]`, and `#browsers[/<id>]`.
- **Acceptance gate.** Before merging any rendering, styling, or interaction change, validate the real frontend in a browser with screenshots using the required `chrome-acceptance` matrix in `.claude/skills/octopus-ui/SKILL.md`. See §13 for the checklist. Put screenshots and acceptance materials in `/tmp/octopus-review/<feature>/`. Stop the preview service and acceptance container when finished.

## 1. Principles

The UI reads and writes through the shared command interface and receives new messages and runtime state over WebSocket. Do not add UI-only business APIs or tables. The timeline shows the conversation between the user and `chat`, control notices, and pending confirmations. Internal messages and actions go to Activity. Only the daemon generates authorization prompts. Ordinary questions do not grant authorization.

Use familiar language for states and errors. Do not translate names, addresses, cmds, parameters, artifact references, or versions. Organize functionality within Channels, Approvals, and Settings. Do not add a top-level Events page.

## 2. Structure

| Top-level area | Entry point | Content |
| --- | --- | --- |
| Channels | The current project’s channel list in the sidebar, the default page | Tabs for open channels, conversations, and the activity panel (§3) |
| Approvals | Sidebar, showing the total across projects when requests are pending | Confirmations and rules for all projects (§4) |
| Settings | “Settings” at the bottom of the sidebar, opens General | Eight subpages in three groups, listed below |

**Settings navigation** is split into three functional groups with understated group headings, translated in all three languages (including en and ja).
- **Base** (基础 / 基本): General (`#general`).
- **Workspace** (工作空间 / ワークスペース): Projects (`#projects`), Models (`#config`), and Roles (`#roles`).
- **Capabilities & Security** (能力与安全 / 機能とセキュリティ): Apps (`#apps`), Connectors (`#connectors`), Credentials (`#credentials`), and Tokens (`#tokens`).
- Legacy `#security` / `#settings/security` fall back smoothly to `credentials`, `#credentials` / `#settings/credentials` resolve to `credentials`, and `#tokens` / `#settings/tokens` resolve to `tokens`. Other legacy Settings routes continue to fall back to `general`.

On desktop, Settings navigation is a single vertical column (`184px`) on the left. Highlight the current item with an accent background and `aria-current="page"`. When the list is long, it scrolls independently and brings the current item into view. Below 760px, collapse it to a button at the top of the content area that shows the current subpage name (`aria-expanded`). Opening it shows the same vertical list, and choosing an item closes it. Esc closes it and returns focus to the button. Each item is at least 44px high, with no horizontal scroll. Settings, Approvals, Browser, Project Settings, Channel Settings, and Login do not show channel tabs.

**Conditional top alert bar** (`.sys-alert`, backed by `system.alerts` and `system.alerts_dismiss`). Refresh on login, WebSocket reconnection, agent status updates, or system exception `report` events, without frequent polling. When `count === 0`, render no DOM and reserve no space. Otherwise, render a compact one-line banner below the main header with a summary (for example, “1 agent paused · 2 recent errors”), a “View details” button that opens the “System errors” dialog, and a close button whenever any alert is visible (including paused-agent-only banners). The dialog lists paused agents (each with “Go to channel,” a single-item “Dismiss” action calling `system.alerts_dismiss({ key })`, plus “Stop” calling `worker.stop` for active workers or “Retry cleanup” for stopped workers with incomplete cleanup) and recent errors grouped by `(source, message)`. Show “Dismiss all” whenever any visible alert exists (recent errors or paused agents). Closing the bar or choosing “Dismiss all” calls `system.alerts_dismiss` to dismiss all currently visible alerts (persisting the error watermark and active paused-agent event keys). Dismissal only hides global alerts while keeping in-channel paused status intact; the bar reappears when new errors or new pause events occur. On dismissal failure, restore alerts and show visible error feedback.

**Desktop layout.** Use a 252px left sidebar and a central main area. The right activity panel appears only when opened. Its ordinary tabs default to 420px wide. See §3.4 for canvas tabs. Below 1180px, the panel overlays the main area. Below 760px, use the mobile layout (§8). Standard page content is at most 1680px wide and has 28px desktop padding on each side, aligned with the page header. The browser canvas can use the full available width. At 760px and below, leave 14px on either side of standard page headers and content.

**Dialogs.** Use the width tiers and `.modal-fixed` rules at the top of this document, constrained by available space. At 760px and below, use a full-width bottom sheet. Keep headings and action bars visible in wide and fixed-height dialogs, with only the content area scrolling.

**Sidebar**, from top to bottom: small logo, Octopus and host, then a “Collapse sidebar” icon button at the right. Next come the project switcher, “Approvals” (with a pending count when nonzero), “Schedules,” “Manage” (opens management for the current project), the channel list, and “Settings” at the bottom. The list shows the current project’s unarchived channels with pinned channels first. Archived channels appear neither in the sidebar nor in the octopus dock’s channel picker. Each row has a compact icon-only pin/unpin button shown on hover and always visible when pinned. Show the unread count as defined in §3.1 and an outline ring when an agent is working. Both may appear together, with the count at the far right. The + at the right of the list heading creates a channel. On mobile, navigating also closes the sidebar, Esc closes it, and tap targets are at least 44px. The bottom items stay fully visible. When the channel list is long, only the list scrolls.

**Collapsing the sidebar on desktop.** When collapsed, the main area takes up its width. The far left of every page header or channel tab bar (including loading and error states) has an “Expand sidebar” button (`aria-expanded`). After a toggle, move focus to the corresponding button. Page switches preserve the collapsed state. Mobile keeps its drawer and shows neither button.

**Creating a channel.** Only users can create channels. The + opens a centered dialog (a bottom sheet on mobile) with one required field, “Channel name,” and “Create” and “Cancel” buttons. Esc closes it, Tab stays inside the dialog, and focus returns to + on close. Trim leading and trailing spaces, lowercase the name, and replace spaces with `-`. Maximum length is 64 characters and control characters are forbidden. For an empty, too-long, or duplicate name within the project, show the error below the field without clearing it. Different projects can reuse a channel name. Change roles and services in channel settings (§3.8). The list and tabs show the channel name, not its id.

**Switching projects.** The button shows the current project name with an “Internal” tag for internal projects. Click to open the panel. Click the button again, click outside, or press Esc to close and return focus to the button. User projects appear above a divider and the internal `octopus` project below it. Mark the current project as selected. Clicking a project opens its most recently used channel (the first channel on the first visit) without closing other tabs. “New project” at the bottom opens the dialog in §2.2. On mobile, the panel expands inside the sidebar, and items are at least 44px high.

### 2.1 Login page

Sign in before entering any page using `POST /login` (design specification §4.2.1), the only entry point outside the shared command interface. The login card is titled Octopus with a 28px brand icon on the left. The form has only a username, password, “Sign in,” and a language selector.

- **Language.** It can be switched before login. The choice is saved in the browser and still applies after login.
- **Submitting.** Disable the button and show “Signing in…”. Leave the inputs unchanged.
- **Failure.** Show the error in the form, preserve both fields, and return focus to the password field. For invalid credentials, use “Incorrect username or password.” If locked out, say when to try again using `Retry-After`. For a network or service error, use “Unable to sign in right now. Try again.” If the administrator password is still the default, use “Change the administrator password before signing in.” Do not show commands, paths, or status codes.
- **Success** opens Channels. If the **session expires**, return to Login without preserving unsent input.

### 2.2 Creating a project

- Only users can create projects (`project.create`). The entries are at the bottom of the project switcher and the “New” button under Settings → Projects. Both open the same wide “New project” dialog. Close the switcher first when it is the entry point. On close, focus returns to the switcher button or the other trigger. Esc and “Cancel” close the dialog. Clicking the scrim does not close it after input. Trap Tab focus inside it. On mobile, use a bottom sheet.
- **Project name** (required) is first. Trim leading and trailing spaces, convert to lowercase, and replace spaces with `-`. Allow only lowercase letters, digits, and `-`, starting with a letter or digit, up to 64 characters. Show the error beneath the field for an empty, invalid, too-long, or duplicate name. This includes `octopus` and the reserved name `conductor`, with the message “A project with this name already exists.”
- Use a bordered split pane in the middle, following the Add Service dialog layout (§6.2). The left side has “Services” and “Roles” with live summaries (services “selected/total,” roles “custom/3,” or “—” if none). The right side shows the selected category with fixed height and internal scrolling. Default to “Services.”
  - **Services.** Use a checklist with one row per user service: checkbox, service name, credential name, and a right-aligned program tag. Nothing is selected by default. Agents in this project may only use selected services. `daemon` and `artifact` are always available and not listed. If empty, show “No services yet.”
  - **Roles.** Group chat, main, and worker separately. Each is labeled “Use system settings” (ja: システム設定を使う) or “Custom.” For chat and main, allow model selection with “Use system settings” as the first choice (see §7.2 for the option format). All three roles accept a role prompt. Save provided fields as project overrides (§2.3) and leave unset fields out. Override worker’s available models in project settings.

- Buttons are “Create” and “Cancel.” Creation always yields a user project with a `default` channel and opens it immediately. Project renaming is out of scope for this phase. See §2.3 for deletion.

### 2.2.1 Schedules

- Open Schedules from the project sidebar between “Approvals” and “Project settings.” Only show top cards if the current project has schedules awaiting confirmation. Show the action, schedule, trigger, target channel, and task description or changes. Offer only “Approve” and “Deny.” Decisions sync with Approvals, where long-term permission is still managed.
- Use a narrow list pane and a wider details pane (desktop list about 288px, stacked on narrow screens). Highlight the entire selected row. Left-align the name and metadata below it (type, channel, previous status, and next run time when present) and center the enable switch in the right column.
- The right side has a compact property grid (target channel, trigger, concurrency policy, reporting policy, and next run for non-event schedules or when a value exists), filters shown as monospace key/value tags, and a separate task description below. At the top, offer Enable/Pause, Run now, and Delete (confirm deletion).
- In each run history card, put the timestamp and status badge on the top line, with the execution summary below rendered as safe Markdown. Long summaries default to the first four lines with “Show more” / “Show less.” If no schedules exist, prompt the user to ask an agent to create one in a channel. Do not offer a create or edit form.

### 2.3 Managing a project

- Entry points are “Manage” in the sidebar and for each row in Settings → Projects. The header reads “Project name · Manage,” with “Internal” for internal projects, and “Back.” Do not show Settings navigation.
- Keep the auto-execution switch card at the top. Below it, the five tabs are always **Channels, Apps, Assets, Roles, Activity**, with Channels selected by default.
- **Channels.** Manage all channels in this project without a channel deletion option.
  - “New channel” is in the header. List active channels with pinned channels first. Support **Rename** (including the default channel, with unique names within the project), **Pin / Unpin**, and **Archive** (not shown for the default channel).
  - Show archived channels in a separate group. Support **Restore** and click to open channel history in read-only mode. The composer says the channel is read-only and accepts no new messages. Archiving the open channel automatically switches to the project’s default channel.
- **Assets.** Aggregate canvases, images, files, and links across the project’s channels (`asset.list({ project })`). Support search and a segmented type filter (All/Canvases/Images/Files/Links). Show the source channel tag. Reuse channel asset actions for previewing, opening canvases, downloading, and copying links.
- At the top, the “Auto-execution” card has a title, an adjacent ⓘ button, and a switch (`project.update`). Toggle ⓘ to show or hide the in-card description: “When enabled, agents in this project can perform ordinary actions without asking for approval. Every action is still recorded in Activity. Actions that interrupt agents (restarting or recycling a desktop) still ask if no rule applies.” (Requested on 2026-11-24.) Before enabling, confirm once with the title “Enable auto-execution?”, the text “Ordinary actions in acme-web will no longer ask for approval. They will still be recorded.” and “Enable.” Enabling also releases pending ordinary requests in this project, displayed as “Allowed by auto-execution.” `desktop.restart/recycle` still shows a card if no rule applies. Disabling does not require confirmation.
- **Apps.** The card header has “Apps” and “Add app.” Each project app row shows its name (`<code>`), credential, connector tag, enable switch, and “Remove.” Disabled rows have subdued text. Disabling and removal take effect immediately without confirmation. Pending requests that can no longer use the app in this project expire, with a reason like “App shop_dev was disabled in project acme-web” or “App shop_dev was removed from project acme-web.” When empty, show “No apps yet” and “Add app.”
  - The “Add app” dialog lists only existing apps not yet added, with a checklist like §2.2 and an “Add” button. “New app” at the bottom left goes to Settings → Apps and opens that page’s add dialog (§6.2), rather than creating an app here. If none are available, show “No apps to add” and “New app.”
  - Apps that declare project options have a “Project options” action in the row. Read the generic fields and save them to the app in that project. In single-choice fields, mark the recommended value and prefer existing settings. Do not branch by connector type on the project page.
  - The built-in `browser`, `fetch`, `artifact`, `ui`, and `daemon` apps are listed and enabled by default. The project switches can disable or reenable them.
  - Below on the same tab, the “Approved UI capabilities” card (`ui.capability_list` / `ui.capability_revoke`) shows the project’s active UI capability grants. Show a readable name, the identifier in `<code>`, a scope tag (“Allow for project” / “Allow once”), and approval time. Covers `js`, `runtime:wasm`, `asset:<origin>`, and `connect:<origin>`. Provide a one-click “Revoke” button, disabled while the request is pending. Immediately refresh after revocation, and tear down and reload open sandboxes to drop the capability. If empty, show “No approved UI capabilities.”
- **Roles** (shared with channel settings, §3.8). Group chat, main, and worker separately. For each model, reasoning effort, and role prompt field, show the effective value and source tag (Project override / System default / Built-in role). Each field can be overridden. An override can be edited or reset with “Use system default,” which removes it. Worker uses a multiple-selection model list with at least one model, plus “Save” and “Cancel.” If an overridden model becomes unavailable, retain the reference and show “This model is no longer available. Choose another model.” Change the button to “Choose again” and do not select a replacement automatically. Read/write via `role.get/update({project})`. See the [design specification §8.2](design.en.md#82-host-cli-and-turn-execution) for rules.
- Regular project settings have “Delete project” at the bottom. On confirmation, close every channel tab for the project and switch to `#default` in `octopus`. Do not show this entry point for built-in projects. Deletion in the background only triggers fallback navigation if the deleted project or channel is being viewed. Other pages keep their location. Close any dialog belonging to the deleted resource. Reset a Project Activity filter pointing to a deleted project or channel to “All channels.”
- **Activity** (ja: アクティビティ, same label as the channel activity panel). Show command executions and system events from all channels in the project, newest first. Like the activity panel (§3.4), use `history.search` for summaries and `history.get` for full content. The panel is scoped to one channel, and this tab to the entire project. Do not list conversations here.
  - Filters use a segmented control (`.seg`: “All,” “Command executions,” “System events”), a channel select defaulting to “All channels,” and a result select defaulting to “All results.” Hide the result select when “System events” is selected.
  - Match the channel activity panel’s compact one-line flow with no table heading (`.rec` / `.rec-line`). On the left, show the source (bold agent role, or plain node name, “System,” or “User”), scope (a `#name` link to open a channel when present, or a “Project” tag for project-level records, not “—”), and content. For a command execution, show `cmd`, optional `@ target`, an optional “Rule · This project” or “Rule · Global” tag, and “Details.” In reduced space truncate only the command text, allowing tags and “Details” to wrap without clipping. Render system events as full body text in the normal color with natural wrapping and no type code. On the right, right-align the result marker and time on the first-line baseline. Only command executions have a result (Done / Running / Awaiting approval / Failed / Result unknown / Denied / Expired). Do not show a placeholder for system events.
  - For failed or denied commands, show a one-line error summary (`.rec-err`) beneath the row. Rows with full source, parameters, app, rule, execution node, or token details have a “Details” button to expand a block below. Show parameters as recorded. Show app name and credential version (such as `web1 · v3`), without addresses, usernames, or credential contents.
  - Below 640px, wrap automatically. Source, scope, result, and time are on row one. Content wraps naturally from row two, followed by errors and details. Below 760px, links and filters have touch heights of at least 44px. If empty, show “No matching records.”

### 2.4 Events and other nodes

- The built-in “Node” connector provides outbound peer apps. The Account page manages inbound access and tokens. Do not add a node management page or import remote resources.
- The node app’s “Events” tab shows discovered remote projects, their apps, and events as project cards and tag lists, with custom events highlighted. Do not offer a manual “Add subscription” button. Agents subscribe and unsubscribe as needed through event schedules in channel conversations. Below, “Agent event subscriptions” shows a structured read-only list of event schedules in related projects for this node: name, status, project, event type, channel tag, and “View schedule” link. Only show a separate “Legacy manual subscriptions” group when such subscriptions exist, with “Unsubscribe” as a fallback. Wrap on narrow screens. View events in project or channel Activity.

## 3. Channel page

### 3.1 Header and tabs

- The top bar has tabs for open channels. Show only one channel at a time, with no split view. Open each channel in only one tab. Channels from different projects may be open together. For matching names, add a small, muted “Project name /” prefix. Leaving the channel page preserves tabs, drafts, reading positions, the activity panel’s open/closed state, and unread counts. Restore them when returning.
- Each tab has a name, an unread count in a neutral badge when nonzero, and a close button. Inactive tabs have no fill, gray text, and a light gray hover background. Mark the active tab with a pale accent background, accent text, and a short underline. Do not translate the name (`translate="no"`). The close button’s accessible name is “Close” plus the channel name. On mobile, the tab and close button are 44px high.
- **Open.** Clicking a channel in the sidebar opens or activates its tab. **Close.** Closing a tab closes only the view. The channel and its agents continue working and the sidebar can reopen it.
- **Unread.** Count only new messages and notices visible in the timeline, excluding the user’s own messages and internal activity records. Switching to the channel does not immediately clear the count. Mark messages read when they actually appear in the viewport (design specification §5.3).
- “Activity” (ja: アクティビティ) at the right end of the tab bar toggles the current channel’s activity panel.
- With many tabs, the tab bar scrolls horizontally and keeps the active tab visible. The page itself does not scroll horizontally. Do not add drag sorting, pinning, or grouping for tabs.

### 3.2 Timeline rendering by message type

| Source | Component | Rule |
| --- | --- | --- |
| User message | Right-side bubble, with dark text on an off-white background (the logo’s headscarf color) | Show the time above |
| chat reply | Left-side bubble with only the time above | Only chat speaks in the channel. Do not show main’s raw message, model, or address |
| Inter-agent messages, system events, and calls from other nodes | Not in the timeline | Activity panel only (§3.4). If the user needs to know, main relays it through chat |
| Artifact reference in a message | Artifact card | Show a thumbnail for images and the filename for other files, with `artifact:…` below. Read with `artifact.get/list`, read-only and scoped to this project |
| `ui` interactive block in a chat message | Declarative interactive block in the bubble (`gen-ui.js`) | Render only allowlisted blocks (`card`/`stack`/`text`/`kv`/`metrics`/`chart`/`actions`/`form`) below the message body. Never allow inline `style=` or raw colors. Charts use pure SVG geometry attributes and semantic CSS classes for light and dark themes and narrow widths (`<=390px`). Clicking a decision button or submitting a form enters the submitting state and calls `channel.ui_respond`. Once the bound action executes and is persisted, update the UI immediately. Lock the original block read-only and show an “Executed” or “Selected” summary. On action failure, show the reason and leave the card unlocked. Disable all controls on a locked block, and keep it locked across refresh, channel switches, and multiple windows |
| Authorization prompt initiated by the daemon | Confirmation card | Display in timeline order. See §3.3 |
| Control notices (pause, emergency stop) | Centered, subdued single line | The control plane writes plain text. Pause notices retain the role and concise reason. Resume is in the status bar (§3.7) |

With no messages, show “No messages yet. Send a message to get started.” With no channel open, show “No open channels” and “Choose a channel in the sidebar.”

### 3.3 Confirmation cards

- Start with a short title such as “w1 wants to run ssh.exec on web1,” alongside “Awaiting approval” and a source badge. Show the redacted command, SQL, request URL, path, or body in its original format (`translate="no"`), collapsing long content. Show the target type and specific reason for approval in the same view, with full parameters under “Details.” Add a note if external content was read. Approvals links to the source channel and triggering message. A delegated approval with no local channel shows only the node and the options to allow once or deny.
- Use a neutral border and fixed action bar with “Allow once,” “Allow long-term,” and “Deny.” Allowing once executes immediately. Denying opens an optional note in place, and Esc or “Back” cancels. Keep the result and next step after a decision, and show the specific reason when a request expires. Decisions made in the channel or Approvals sync to the other view.
- “Allow long-term” opens the scope step, defaulting to “Allow in project,” with “Always allow” as the other option. Make clear that the rule allows the command with any parameters on the specified target. List other pending requests that will also be allowed and update the list for the selected scope. Put the scope on the submit button. After saving, show the new rule, how many requests were allowed, and a link to Rules. See [Permissions and Credentials](design.en.md#7-permissions-and-credentials).
- UI capability requests use a separate card. Combine all missing capabilities for the same draft into one card, actionable in the channel or chat dock. “Allow once,” “Allow for project,” and “Deny” all require a human click. Disable the actions while submitting, then lock the card in sync across views. On failure, show the reason and leave the card unlocked.

### 3.4 Activity panel

Open the right-hand panel from “Activity.” The fixed tabs are “Status,” “Assets,” and “Records.” “+” opens a closable browser tool tab. File previews, terminals, and graphical simulators can reuse this slot. Closing it returns to the previous fixed tab. On wide screens, ordinary tabs default to 420px. Canvas tabs widen automatically and leave 360px for chat. The left edge is draggable and the two widths are remembered separately. On medium screens, the panel overlays the main area, with canvas width `min(82vw, 860px)`. On mobile, use a full-screen drawer with controls at least 44px high.

- **Status.** Show this channel’s chat, main, worker, and runtime connections. A role’s main row shows its name, a one-line ellipsized model name, incoming message count, and status. Hovering the model name reveals the full address and model. Non-stopped workers have a “Stop” button on the right that calls `worker.stop`. Command summaries, pause reasons, wake times, and desktop status wrap naturally. Fade stopped workers. Runtime connections show active shell connections in this channel (`conn.list`, with working directory, running/idle state, and a “Close” button calling `conn.close`), plus the desktop and browser status. Clicking a browser row opens its instance.
- **Assets.** Support search, type filters (All / Canvases / Images / Files / Links), preview, download, open, and copy. A canvas item shows its title, version (`vN`), format badge (`HTML` / `SVG`), and update time. Click the item to open the full canvas and keep a “Download” shortcut on the right. Do not mix canvases into Files. Ellipsize long links and filenames to one line, and limit summaries to two lines. Center “Load more” at the bottom. On mobile, both pagination buttons are at least 44px tall.
- **Records.** Show inter-agent messages, actions, approval outcomes, system events, and control operations in chronological order. Load the latest 20 by default. Expanding a message to show original content preserves scroll position. Keep the top line of schedule-related actions on one line and details collapsed by default. “Show details” expands fields, while denial and failure reasons remain directly visible. When entering or reentering Records, scroll to the bottom. Follow new records only when they are appended and the original distance from the bottom was no more than 48px. The centered “Load older records” button at the top prepends up to 20 each time without moving the first visible record. Queue clicks that occur during a live refresh. Rule releases show the “Rule · This project” or “Rule · Global” scope tag. Failed or denied results show a sanitized one-line reason. Unknown outcomes use a warning mark (`.s-uncertain`) and “Result unknown. It will not be retried automatically.” Following a record reference opens Activity → Records, scrolls to the corresponding entry, and highlights it. If not found, show the neutral “Related run record not found.” If empty, show “No run records yet.” When expanding content or details for an entry with an execution chain, fetch total turns and available input/output usage by channel and execution chain. Show a breakdown by agent when expanded. Reuse the results for the same chain until records refresh, and do not show missing usage. If fetching fails, keep the record and show “Unable to load execution statistics” with “Retry” in the expanded area.

For the source, show a local agent’s name and address, “System” for the system, the program name for a program, and “You” for the user. Use the record as-is rather than inferring from the body. For delegations from other nodes, show the node name first and omit the agent address.

Cross-node delegation status is Running, Awaiting approval, Completed, Failed, Canceled, or Result unknown. Unknown results require manual verification and must not appear as successes. Use the same node name at the beginning of a delegation record and on artifacts from that node. Open or download artifacts through a streaming reverse proxy. Show a readable message if the node is offline.

Chat bubbles display attachments. Markdown rendering filters out executable HTML and unsafe links.

### 3.5 Composer

Use “Send a message…” as the placeholder, “Send” as the button, and `channel.post` to submit. Enter sends and Shift+Enter starts a new line. Enter must not send during IME composition. Users can keep sending while an agent is working, with no queue indicator. The round plus button on the left adds attachments and fades during upload. The composer grows upward with content up to 220px, while the plus and send buttons stay aligned to the bottom. Support file selection, paste, and drag-and-drop. Keep drafts and pending attachments by channel. Attachments may be sent without text.

### 3.6 Correlation and outcomes

- One collaboration proceeds through multiple ordinary messages linked by message and reply references, without task cards or a collaboration state. Reference navigation in Records uses explicit message references, not timestamp proximity.
- Only an explicit result message counts as an outcome, relayed by chat. Claiming a message or delivering a request to another node is not completion.
- Phrase failures in familiar language, such as “You denied shell.exec” or “Target web1 was deleted.” For `uncertain`, show “Result unknown. It will not be retried automatically” (design specification §§3.1 and 4.6).

### 3.7 Channel status bar

Pending attachments sit above `.runbar`, followed in order by `.runbar`, the error message, and `.composer-box`. `.runbar` stays in the composer area at the same width as the composer and timeline content, up to 1360px, with at least 28px on either side on desktop. The bar contains only a one-line channel status and right-hand controls (screenshot and recording, then four channel controls separated by a divider). It stays visible while scrolling the timeline.

- **Status.** Keep the status dot and copy on one line. When running, show the role, current activity, and elapsed time. If multiple roles are active, show the one with the most recent activity. When sleeping, show the role and wake time. When paused, show the role and reason, use both visible values as the button’s accessible name, and open Activity → Status when clicked. When idle, show “Idle.”
- At 760px and below, status bar buttons have a touch height of at least 44px, and icon buttons are at least 44px wide.
- **Screenshots and recording.** Add two outline icons, “Screenshot” and “Record screen,” before the channel controls with a divider. For a screenshot, overlay a transparent live selection on the current page, defaulting to the full visible viewport. It does not require sharing permission and works on plain HTTP. Capture and composite viewport snapshots from visible sandbox canvases (including 3D WebGL) and the Gen Shell iframe using `postMessage`. Dim the outside of the selection with a translucent black scrim. The border supports dragging and resizing in eight directions. Offer rectangles, arrows, freehand drawing, undo, and finish. Produce a PNG and attach it only when finished. While capturing, the screenshot icon becomes Cancel. Esc also cancels. For recording, choose “Entire page” or “Selected area,” then “Start recording” to share the current browser tab (no audio, requires a browser Secure Context such as localhost or HTTPS, and is unavailable over plain HTTP on the LAN). Remove the scrim and keep a pulsing border that does not intercept clicks. Show a red pulsing dot, timer, and “Stop recording” in the status bar. If the user or browser ends sharing, attach a WebM/MP4. Stop automatically near the 10 MiB limit and notify the user. Stop all media streams and timers when recording ends.
- **Media preview.** Image thumbnails in pending attachments, messages, and the Assets panel use the same image lightbox. Click the image to toggle actual zoom, with scrolling when zoomed. Video thumbnails in pending attachments and Assets have a play overlay and open a player in that same lightbox. Keep the filename and download action. Esc or clicking the scrim closes it.
- **Right side.** Use four fixed 18px SVG icon buttons, without visible text or `title`. Keep `aria-label` values “Channel settings,” “Pause current conversation,” “Resume,” and “Emergency stop.” Enable or highlight them based on channel state. Highlight the settings sliders when an agent in the channel is paused for `no_model`, `model_unrecognized`, `auth_required`, `auth_expired`, or `quota_exceeded`. “Channel settings” opens the unified dialog without leaving chat (§3.8).
- The first-level “Pause current conversation” calls `agent.interrupt({channel, mode: 'chat'})` and pauses only the current conversation’s chat and main. Worker continues. Enable it if any agent is active, sleeping, or waiting to retry after backoff and chat/main are not both paused. The second-level “Emergency stop” uses a danger-colored icon and is available if any agent is running, sleeping, or waiting to retry after backoff. It calls `agent.interrupt({channel, mode: 'emergency'})` in one click and interrupts all running agents and in-flight commands in the channel immediately. Newly paused roles use `emergency_stop`, roles already paused keep their reason, and no confirmation dialog appears. Both levels preserve conversations and resources. “Resume” calls `agent.resume({channel})` to resume all paused agents in the channel. While an agent is in backoff (`retry_at` exists and has not arrived), show `<agent> · Waiting to retry HH:mm` on one line and refresh the status bar when due. Model configuration errors can be corrected from Channel Settings. Agents receive, send, and acknowledge mail with `inbox.read`, `outbox.send`, and `inbox.ack`. With unprocessed mail, `unhandled_turn` shows “Mail not processed. Resume, then read it and reply, forward it, or acknowledge that no reply is needed.”
- **Data.** Read `agent.list({channel})` on channel open, push reconnection, or completion of a control request. Otherwise, use `/ws` updates `agent` and `agent.activity` (design specification §5.2). Update activity by channel and address. On `clear`, remove that role’s summary. Measure elapsed time from the current turn’s `running_since`. If the status cannot be read, show “Unable to load activity status.” with an option to retry.

### 3.8 Channel settings

- The sliders icon at the right of the status bar above the composer (accessible name “Channel settings”) opens a `640px` fixed-height tabbed dialog (`.modal-md.modal-fixed`) without leaving chat. The tabs are “Roles” and “Apps,” with “Roles” the default.
- **Roles.** Edit models (a multi-select pool for `worker`), reasoning effort (low, medium, high, highest), and role prompts for `chat`, `main`, and `worker` in separate sections. Reuse project role settings for effective values, source labels (“Channel override” / “Project override” / “System default” / “Built-in role”), feedback for unavailable/disabled models, and inheritance. “Edit” opens a draft. Selecting “Default” for a model or reasoning effort or “Inherit from project” for a role prompt restores inheritance. The role prompt cannot be empty. Do not submit a custom model selection if it is empty or disabled.
- **Apps.** List the parent project’s apps without adding or deleting them here (design specification §6.2.4). Each row has the app name and enable switch. An overridden app has a “Channel setting” tag and “Use project setting” to revert to the project’s state. Without an override, the switch reflects the project state. If the project has no apps, show “This project has no apps yet” and “Manage,” which closes the dialog and goes to project management.
- Do not provide channel deletion in this dialog. Archive and restore under Manage → Channels.
- **One save action.** Edit both Roles and Apps as drafts in the dialog. Switching tabs preserves unsaved changes. The scrim cannot close the dialog while changes are unsaved. “Cancel” or Esc reverts everything without sending a request. “Save” submits only changed roles (`role.update({project, channel, role, ...})`) and/or channel app overrides (`channel.update({id, apps})`). On save, changes take effect immediately: role settings apply on the next turn, and disabling a channel app expires related pending requests. If any step fails, keep the dialog and unfinished draft, show the error, and update local state for successful changes to avoid drift. If the channel has pauses for `auth_required`, `auth_expired`, or `quota_exceeded`, add a secondary “AI provider settings” action in the footer that closes the dialog and opens `#config`. Project Settings’ Roles tab still saves field by field.

## 4. Approvals page

Cross-node confirmations belong to the target project. In the list and details, show the node name from the structured source metadata. Requests without a local channel can still be viewed and processed locally.

- The sidebar count is the total pending across all projects (`approval.list`). The page has “Awaiting approval” (with a count) and “Rules” (with a count from `rule.list`). Only show the sidebar and tab badges for counts above zero.
- The right of the page header shows the current project’s auto-execution state, “Auto-execution for acme-web is enabled / disabled,” and a “Project settings” link. It cannot be toggled here.
- **Awaiting approval.** List on the left, details on the right.
  - **Layout.** At 1200px and above, two columns fill the remaining height, with the list taking about 40%. The list and details scroll independently, and detail actions stay visible. The top right line shows “Project name · #channel” (channel is clickable), aligned with the group heading on the left. Select the first entry by default. Below 1200px, show only the list initially. Click an entry to open details with “Back” and the same heading at the top. “Back,” Esc, or completing a decision returns to the list and focuses that item.
  - **List.** Group by project, current project first, with project name and count as headings. Sort each group from longest to shortest waiting time. Each entry has an action summary (at most two lines) and “Waiting 8 min” on the first line. The second shows actor · #channel · target and adds “Read external content” when applicable. The entire row is one button. Mark selection with a pale accent background and `aria-current`. Up/down keys move selection.
  - **Details.** Use the confirmation card from §3.3 with buttons fixed to the bottom and internal scrolling if long. Opening the denial or scope step scrolls the input or selected option into view and focuses it. After processing, select the next entry in the same position. If none remain, show “No requests awaiting approval.”
  - **Browser approvals.** The card shows the named target, for example `chrome`, and “View browser” opens the channel’s browser tab, or the global overlay if no channel is associated. If an agent requests opening a browser, show “Use browser (including saved sign-in state).”
  - **Recently handled.** Below the list, show requests handled in this session, newest first, with the outcome on the right. Open one to inspect the result, with no buttons.
- **Rules.** When space permits, use a table with cmd, target (“—” when none), scope (This project · Project name / All projects), created time, source channel, last used, and revoke. At container widths of up to 720px, make each a list item with cmd and revoke in one row, target and scope in the next, and time, source, and last used at the bottom in smaller type. “Revoke” (`rule.revoke`) asks for confirmation beneath the row: “`ssh.exec @ web1` will ask for approval again.” When there are no rules, show “No rules yet” and “Choose ‘Allow long-term’ on a confirmation card to add one.” Rules cannot be created manually here.

### 4.2 Browser view

The “+” menu lists Chrome and Firefox based on enabled engines. Select one to open its instance. Status → Runtime connections and “View browser” on a channel approval can also open a named canvas. Approvals without a channel, “Open view” in service settings, and historical `#browsers[/<name>]` use the global overlay.

- The browser canvas shows the live view, centered horizontally and aligned to the top. Opening it starts the instance automatically. While loading, show a brief status in the canvas. On failure, show an error and “Retry.” If it could not start automatically, offer “Start.” Start, stop, and clearing sign-in state are managed in Settings → Apps → `browser`. Ask for confirmation before clearing.
- On desktop, undock with the tab control or drag the tab out into a floating window with no scrim. Drag the title bar and resize from every side and corner. Remember window position and size. On open or viewport resize, clamp it to the visible bounds. The title bar has a one-click action to dock on the right. When a channel window is dragged into the right docking zone, show a drop indicator and dock it to the drawer on release. At 760px or below, a channel window docks into the full-screen drawer and a global window fills the viewport. Preserve desktop window dimensions.
- Above the canvas, the drawer and floating window share the same horizontally scrollable page strip, visible when pages exist. Prefer page titles, falling back to the domain or shortened address. Click a page to bring it forward, or its “×” to close it and refresh the list. Native pop-ups in the container can also be closed with “×” in their title bar.
- The floating window’s “×,” closing the drawer, and switching channels only disconnect the view. Esc leaves non-full-screen floating windows open. Always use a full-screen drawer on mobile.

## 5. Settings · Account, providers, and credentials

The account is on the “General” page, with `admin`, “Change password,” and “Sign out.” Signing out does not require confirmation. The change-password dialog has fields for the current password, new password, and new password confirmation, masked by default and using the appropriate autofill semantics. Focus the first field with an error and keep the input. Clear it on close. A successful change preserves the session. See the [Local HTTP Contract](design.en.md#421-local-http-contract) for authentication and storage rules.

### 5.1 AI providers

- The “Models” page header has “Refresh” and a concise “Add” button on the top right. The table has six columns: Name, Connection, Model, Status, Enabled, and Action. “Refresh” at the top probes all enabled host CLIs, and “Refresh” in a row probes only that entry. Show the installed version, “Not checked,” “Not installed,” “Terminal sign-in required,” or a probe failure (timeouts show “Check timed out. Try again.”). Do not initiate official sign-in on this page. During cooldown, show the local resume time and offer “Clear cooldown.”
- The “Enabled” column provides an independent toggle switch (`input.toggle`, `role="switch"`) calling `account.update({ id, enabled })` while preserving per-model selection. When a provider is disabled, Status shows a muted “Disabled” pill without error or cooldown text, the row “Refresh” or “Test” button is disabled, and “Edit” stays enabled. The Model column continues showing the preserved per-model selection (enabled count, all-disabled tag, or the first two models with an expandable `+N` using `aria-expanded`). Hide the visual table header on narrow screens while keeping accessible column names.
- Use a 640px-wide fixed-height dialog to add or edit a third-party provider. Fields are name, API address, API key, and models. Leave the key blank on edit to retain it. Changing the address requires re-entering the key. Select “Discover models,” then choose which models to enable, with select all / deselect all and search when there are more than six. Newly discovered models are selected by default. Rediscovery keeps existing entries and does not mark models missing from the remote list. “Add model manually” remains available if discovery fails. Third-party providers can be deleted with confirmation, with a message if they are still referenced. Official CLI providers allow only changes to model switches. See [AI Providers](design.en.md#67-ai-providers) for formats, addresses, and discovery scope.
- Group role dropdown options by provider, with inheritance outside the groups. Do not offer disabled models as new choices. A selected disabled model still displays as “Model name · Disabled.” For unavailable models, prompt the user to choose again without automatically selecting a replacement. The worker model pool must contain at least one model. Use inheritance to remove an override.

### 5.2 Credentials

- The “Credentials” page filters by name and type on the left and selects the first result by default. Distinguish an empty credential list from no matches. The right side shows name, type, username when needed, secret type and version, request header names, last used time, and links to related apps. Omit the status label when normal. Block deletion while referenced, otherwise require confirmation before deletion.
- Add and edit use the same fixed-height dialog. Adding shows type, name, authentication fields, and secret in that order. Switching types preserves the name and focus. When editing, the type is fixed and a blank secret retains the existing value. Existing request header values may be left blank or their rows removed. A new or renamed header needs a value. For `key`, the user can choose or drop a private-key file. The browser reads it as text (at most 64 KB, nonempty, and with no NUL characters), shows the file name, and offers to clear it.
- Secrets are masked by default. The administrator can reveal them explicitly. Clear the plaintext when switching items, leaving the page, or closing the edit dialog. Do not write it to local storage. See [Credentials and Apps](design.en.md#6-credentials-connectors-apps-and-connections) for credential types and how changes affect approvals and rules.

### 5.3 Access tokens and “Allow other nodes to connect”

- The global switch controls inbound access only. Confirm before disabling. It neither deletes tokens nor changes outbound access. Filter the token list by label, and show project scope, approval policy, and active or revoked status. Expand for IDs and timestamps. Revoked records are read-only.
- To issue a token, enter a label, choose all or specific projects, and select “Local approval” (default), “Delegated approval,” or “Auto-execution.” Show the token plaintext only once in the success dialog, with a copy action. The scrim does not close the dialog. Editing replaces the entire scope and policy without reissuing the token. Confirm revocation in place. See the [Node Peering](design.en.md#68-octopus-node-peering-peer-only-path) protocol.

## 6. Settings · Apps and connectors

Each page uses a single list and a detail pane, with custom items before built-in or officially managed ones and no separate list tabs. Show a distinct no-results state, select the first item by default, and make mobile search fields at least 44px high. Display names as-is, without translation. In details, “Options / Functions / Events” are segmented tabs, with no badge at a count of zero. Support arrow keys and Home/End. See [Connector and App Rules](design.en.md#6-credentials-connectors-apps-and-connections).

### 6.1 Connectors

- Search the list by name or function. Show only names and necessary labels (“Built-in” or “Stopped”), with subdued status styling. Details show protocol, version, description, and last read time. Show the address only for external connectors. Link related apps, or offer “Add an app” if there are none. A stopped officially managed connector shows only its capability summary and existing apps.
- “Options” shows authentication modes and fields. “Functions” expands to show descriptions and parameters and supports search above six entries. Do not show risk enum values. “Events” shows names, descriptions, and expandable payload structures. The built-in Node connector shows built-in events and a hint about discovery for individual nodes.
- In “Add connector,” enter a discovery address and an optional one-time read credential. “Read” shows the editable name, version and protocol, and a three-tab preview. Switching tabs preserves filters, expanded items, and scroll position. Changing the address or credential requires reading again. “Install” is disabled until the connector is read.
- External connectors can be updated or uninstalled. Update reuses the fixed-height dialog with a read-only name, previews additions, removals, and description or interface changes, and offers “Changes only.” Apps missing newly required fields are marked “Configuration required.” Uninstall is disabled when related apps exist and otherwise requires confirmation. The built-in Node connector has none of these actions. Officially managed connectors instead offer “Start” and “Stop,” disabled while in progress, with errors shown in place.

### 6.2 Apps

- Search by app, credential, or function. Show only names, the built-in label, and necessary status tags. Legacy nodes are read-only and can be deleted. Built-in apps cannot be deleted. Those with editable options reuse the edit dialog.
- **Details.** The header shows the name, type, status, and actions. “Options” lists the owning connector, bound credential, configuration, related projects, and available inbound HTTP token actions (issue, reset, revoke). Show token plaintext only once. Link back to the connector and credential. “Functions” has an individual toggle for each entry, search above six entries, and expandable descriptions and parameters. New functions are off by default and marked “New.” “Events” shows business event names and descriptions, not transport terminology, or an empty state if there are none. Choose “Edit” to complete missing configuration.
- **Built-in apps.** `fetch` lets users edit domains, proxy, timeout, and response limit and toggle `fetch.get/page` under Functions. `browser` lists Chrome and Firefox with image, status, and enable switch. Installation progress syncs live and resumes on refresh. Failures can be retried. Once an engine is ready, offer “Open view,” start/stop, and clearing sign-in state with confirmation. Disabling an engine retains sign-in state.
- **Add.** Use a 640px-wide fixed-height three-step wizard (choose connector and name → authentication and options → select functions). Users can return to completed steps without losing input. Changing connectors resets later fields. Choose only existing matching credentials. Hide the authentication section if not applicable and collapse optional fields. Supported functions default to enabled, with search above six entries. Save once at the end. **Edit** uses one page with a read-only name and source. **Delete** lists affected projects and requires confirmation, retaining the credential and connector.

### 6.2.1 Node apps

Choose the built-in “Node” connector, bind an existing token credential, and enter an address list and optional local token ID. “Options” shows the target and related projects. “Events” follows §2.4. If reading fails, offer rediscovery. Do not import remote resources.

### 6.3 Connections between connectors, apps, and credentials

Details link both ways via related apps, the owning connector, and the credential. Block deletion or uninstallation of referenced credentials or connectors and list clickable related apps. Edit incomplete app configuration directly from its details.

## 7. Settings · General, workspace, and security

### 7.1 General

`#general` (ja: 一般) is the default Settings page. It combines the former Preferences, Account, and About areas into four cards, top to bottom.

- **Preferences** (ja: 個人設定). Change and save language and theme (Auto / Light / Dark) in place. Keep controls usable during load or read failures.
- **Account.** Administrator name (`admin`), “Change password” dialog, and “Sign out.”
- **About** (ja: 概要). A compact view of the logo (`assets/logo.png`, 56px), `Octopus`, daemon version, uptime, and a link to the GitHub repository (`https://github.com/imwower/octopus`, `rel="noopener"`). The former standalone Agents, Logs, and System charts pages were retired. System exceptions now go to the conditional top alert bar and internal channel reports.
- **UI versions.** In the permanent trusted host area (`[data-ui-escape]`), show the active version, draft publish/withdraw actions, and version history with “System default” permanently first. Support “Preview,” “Activate,” and “Delete.”

The logo has two PNG files in `apps/web/assets/`: `logo.png` (256×256, shown at 56px in About), and `logo-small.png` (96×96, shown at 24px to the left of the brand name in the sidebar and used as the favicon). Treat logos as decorative (`alt=""`).

### 7.1.1 Projects

- `#projects`. The heading “Projects” and “New” (ja: 新規) open the dialog in §2.2 via the button.
- Each row has project name (internal projects last with “Internal”), channel count, agent count, and “Settings.” Clicking the name opens the project’s channel and “Settings” opens project settings.

### 7.2 Roles

In `#roles` (ja: ロール), one card has one row each for chat, main, and worker. These values are system defaults. Override them in project settings (§2.3).

- Each row has two columns. The role name is on the left, with Model, Reasoning effort, and a Role prompt disclosure button on the right. If the role prompt was modified, show a “Custom” tag alongside. Below 760px, the role name goes on top.
- Save model and reasoning effort selections immediately (`role.update` without a project). “Default” clears an explicit reasoning effort level. Models come from configured providers. Use “Model · Provider” everywhere (for example, `glm-4.6 · Zhipu`, not translated) while keeping the original `<provider>/<model>` reference as the value. Apply the same format in project settings and new project dialogs.
- Worker has no model dropdown. Use an “Available models” multi-select ([design specification §8.2](design.en.md#82-host-cli-and-turn-execution)), saving immediately on check/uncheck. Show a bordered checklist with a checkbox and “Model · Provider” per row. Checked models are those main can use when delegating to worker. The last remaining option cannot be unchecked.
- Add a read-only “Network: On” (ja: ネットワーク：オン) row for worker (design specification §6.6). Omit it in project and channel settings.
- Role prompts start collapsed (`aria-expanded`). Expanded, show the text and “Edit,” plus “Restore built-in role” when modified. Editing expands the row, focuses the editor, and disables the disclosure button. “Save,” “Cancel,” or Esc returns focus to “Edit.” Do not translate custom text. Show built-in prompts in the current language (each line of the daemon’s built-in prompts has a corresponding translation in the string table). The shared rules display the daemon’s original text without translation.

### 7.3 Credentials and tokens

“Credentials” and “Tokens” are separate Settings pages. See §§5.2 and 5.3. Tokens shows only the “Node access” and “Access tokens” cards, without a redundant page heading.

### 7.5 Chat dock, multi-agent collaboration cursors, and UI version management (Gen UI scenario 1)

See [UI Capability Requests and Sandbox](design.en.md#574-ui-capability-requests-and-sandbox) for backend protocols, CSP, and permissions. Do not show terms such as “co-pilot” or “floating mode” in the UI.

- **Chat dock.** Hidden before login. After login, it defaults to a circular 52px octopus button at the bottom right. Open it from that button or “Compact chat” in the status bar. On wide screens, opening a canvas can expand it automatically, as can starting a draft preview. Keep the dock DOM persistent, with dragging, eight-direction resizing, viewport clamping, and a smooth exit. The top bar has icon-only “Reset theme,” “Full screen,” and “Minimize” buttons with accessible names. When minimized, set `inert` and restore focus. On narrow screens, keep the button clear of the native Send action. The unread badge uses the same source as the sidebar, hides zero, and shows `99+` above 99. Mark messages read only when the latest message is actually seen. Both the dock channel picker and auto-binding exclude cross-node peer collaboration channels (`source.kind === 'peer'`).
- **List and conversation.** With no channel selected, show a project filter and channel list, hiding the status and composer. Selecting a channel does not change the background route. The upper left of the conversation returns to the list. Reuse the main view's Markdown, status bar, system notices, thumbnails, and confirmation cards. Within 80px of the top, load older messages and preserve the scroll anchor. Offer retry on failure. Approvals and publishing require a human click. Do not steal input focus for an inactive conversation.
- **Collaboration cursors.** Keep one cursor per agent in a transparent layer that does not intercept pointer input. Label the role, a short action, and the region where the agent is generating content. Flip nameplates at viewport edges. Keep a faint pulsing outline when idle. Click ripples and typing indicators follow actual actions only. Update the highlight only when the target changes. Clear stage indicators when generation ends or the draft is withdrawn. Respect reduced-motion preferences.
- **Personal views, scopes, presets, and full-viewport shell.** Personal views are filtered by `scope.projects` in the sidebar and display read-only data (with `source_kind` on `channels`) and isolated widgets; `channel.top` widgets mount on standard channels only by default unless `scope.channel_kinds` explicitly includes `'peer'`. Named preset (`presets`) buttons call `ui.preset_apply` directly to switch theme/layout deterministically and reflect the active state without posting chat messages; chat actions resolve `target` strictly and surface an explicit error when unavailable instead of falling back to a peer channel. The replacement shell takes over the main viewport and removes the native UI from focus order while retaining its state and drafts. The dock still follows the theme. Data refreshes and native confirmations do not rebuild the iframe. Switch to the new view only once it is ready, keeping the old view meanwhile. If the mounted view fails to render or loses its WebGL context, fall back to the native UI and offer a retry. Native approval, deletion, credential, and token dialogs appear above the sandbox and dock.
- **Version management.** “General → UI versions” shows the system default, current version, draft or historical preview, and safe mode. Draft actions are “Save new UI version” and “Discard draft.” “System default” remains first, cannot be deleted, and can be previewed or activated. Historical versions offer “Preview” and “Activate,” with inline confirmation for deleting an inactive version. Previews are local only. The top of the dock indicates the preview and provides “Apply this version” and “Exit preview.” Deleting the version being previewed exits the preview.
- **Recovery.** “Reset theme” at the upper right of the persistent dock restores the system default. Do not add a separate top pill or banner. The Settings card is always reachable. Add `?ui=default` to the URL to bypass all customization. Login uses only previously saved safe appearance settings. The login card icon resets appearance in this browser only.
- **Capability status.** “Approved UI capabilities” is under project management → Apps. Revocation updates the list and degrades affected open views in sync, including historical previews. Show a readable name, identifier, scope, and time, without displaying CSP or raw errors.

### 7.6 Sandboxed canvas workspace (Gen UI scenario 2)

- The chat preview card shows title, version, HTML/SVG type, summary, “Open Canvas,” and “Download.” The inline preview defaults to 240px and is constrained to 180–380px. “Canvases” appears in the channel header only when canvases exist. Ellipsize long titles and do not allow the menu to scroll horizontally.
- The full canvas header offers Back (also Esc), title, type, version selection, historical version restore, pin/unpin, source/preview, and download. Pinned canvases appear in the project sidebar, with no space reserved when none are pinned. On error, show a readable message and “Ask Agent to fix.” Clear the error only after the request is sent successfully and offer retry on failure. Opening the canvas closes the mobile sidebar and medium-width floating activity panel. Wide layouts retain three columns and can automatically open the dock. On exit, close the dock only if the canvas opened it.
- Live updates keep the list, previews, and theme in sync. See [Sandboxed Canvases](design.en.md#58-conversation-generated-interactive-ui-and-sandboxed-canvases-gen-ui-scenario-2-canvas) for execution and authorization protocols.

## 8. Mobile (below 760px)

Use the same pages, not separate mobile pages.

- Collapse the sidebar into a menu accessible at the upper left that slides out from the left. The channel header has the menu, tab bar, and “Activity.” When approvals are pending, the upper-right count opens Approvals. Settings, Approvals, and Project Settings headers have only the menu button and pending count.
- Use the mobile activity panel layout in §3.4.
- Pending timeline confirmation cards show only a title and “View details.” Open the full card from the bottom for one-time permission, long-term permission, or denial. “Later,” clicking the scrim, or Esc closes it. Keep it within the viewport and wrap buttons inside the card.
- Approvals shows the list first and opens details on click. Rules appear as list items (§4).
- Settings navigation is a button and vertical list (§2). Put the list above details on Apps, Connectors, and Credentials pages.
- All dialogs open from the bottom. Put a wide dialog’s left categories above its right content. Keep buttons fixed at the bottom and let the middle scroll.
- No horizontal page scroll. All clickable targets are at least 44px high.

## 9. Languages

- Support English, Simplified Chinese, and Japanese, defaulting to English. Switch language in system settings or Login and remember it in this browser.
- Route all UI text through the string table. Fall back when a key is missing and report it in the console. `apps/web/i18n.js` uses the original Chinese strings as keys, with a regex table for dynamic strings.
- Do not translate addresses, cmd names, program names, service names, parameters, versions, artifact references, user or agent messages, or program-returned content (descriptions, schemas, and execution results).
- Use `Intl.PluralRules` for plurals and `Intl.DateTimeFormat` for dates.
- Keep `<html lang>` in sync when switching languages. Line height is slightly larger in Chinese and Japanese. Escape copy templates before insertion and never treat translated text as HTML.

## 10. Visual style

- Use a neutral gray base, white surfaces, and very light borders. Derive the accent from the logo octopus’s red, lightened to coral, and use it only for selection, primary buttons, and in-progress indications. User bubbles use the logo’s off-white headscarf color. Use separate semantic colors for success, warning, and error.
- Use Inter for Latin text, system fallbacks for Chinese and Japanese, and IBM Plex Mono for monospace.
- Support light and dark themes. Use only `kit.css` variables for colors, with Auto / Light / Dark options.
- Use borders and shadows only where objects need separation, such as bubbles, cards, panels, and dialogs.

- `.runbar` uses light/dark theme variables and keeps all action icons on narrow screens, with the left status text ellipsized on one line. Mobile controls have a touch height of at least 44px.

## 11. States

Every page handles these states.

| State | Presentation |
| --- | --- |
| Empty | Say what is missing and what to do next, e.g. “No messages yet. Send a message to get started” or “No credentials yet” and “Add credential” |
| Loading | Preserve layout and show placeholders |
| Disconnected | Show “Connection lost. Reconnecting…” at the top, then catch up on messages and runtime state after reconnection |
| Read failure | Explain what could not be loaded and offer “Retry” |

## 12. Out of scope

No separate tasks or workflows, channel split view, node management, global event subscriptions, program marketplace, or global cost reports. Do not import remote resources, automatically replay calls with unknown outcomes, or show unredacted sensitive content or fabricated fields in ordinary views.

## 13. Acceptance checklist

Validate the real frontend against §§1–12 and the required `chrome-acceptance` matrix in `.claude/skills/octopus-ui/SKILL.md` (default, interaction/error states, narrow viewport `<=640px`, light and dark themes, and Chinese, English, and Japanese). Pay particular attention to the following.

- [ ] **Credentials and sensitive information.** Passwords, API keys, credentials, and request header values are masked by default and are not included in local storage or ordinary screenshots. If the administrator explicitly reveals a secret, clear it when switching items, leaving the page, or closing the dialog. Access tokens are shown only once in the issuance dialog.
- [ ] **Navigation, dialogs, and focus.** Direct Settings routes and legacy fallbacks. Focus stays inside dialogs. Scrim clicks do not close filled forms. Closing a stacked dialog returns to the draft underneath. No horizontal scroll at a `390px` phone width.
- [ ] **Approvals, rules, and status bar.** Global Approvals and channel cards stay in sync in both directions, and the “Also allow” list updates with scope. Check both pause levels (ordinary pause/emergency stop), resume, entry point for fixing model configuration, and plain-text notices.
- [ ] **Connectors, apps, browsers, and nodes.** Connector autodetection and reference protection. Three-step app wizard, single-page edit, deletion confirmation, and `needs_config` hint. Built-in `browser` engine installation and view interaction plus `fetch` configuration. Built-in `peer` with multiple addresses, capability discovery, project subscriptions, cross-node delegated approvals, offline artifact messaging, and unknown outcomes. Legacy `kind: 'node'` is delete-only.
- [ ] **Disabling/uninstalling copy and localization.** Disabling switches, revoking tokens, and confirmations for disabling or uninstalling extensions do not promise in-flight work will continue or be canceled. Simplified Chinese, English, and Japanese are complete and not mixed.
- [ ] **UI capabilities.** A batch request produces one card, and all three decisions appear in sync. Revocation updates the list and degrades displayed sandboxes in sync, including historical previews. A custom shell does not obstruct native confirmations or recovery controls and does not reintroduce a top escape banner.
- [ ] **LAN media.** Screenshots can be captured and attached as PNG on non-localhost plain HTTP. Screen recording is available only in a Secure Context and with browser permission.
