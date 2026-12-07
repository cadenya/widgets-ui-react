# @cadenya/widgets-ui-react

React UI kit for embedding Cadenya widgets in your app: conversation list,
live-streaming message thread, tool approvals, and custom tool renderers.
Network layer via [`@cadenya/widgets`](https://www.npmjs.com/package/@cadenya/widgets);
styling via [Radix Themes](https://www.radix-ui.com/themes).

## Install

```sh
npm install @cadenya/widgets-ui-react @radix-ui/themes
```

## Usage

Your backend mints a widget session server-to-server (`@cadenya/cadenya` →
`widgetSessions.create`) and hands the browser the short-lived token plus the
authoritative host from `info.host`:

```tsx
import "@radix-ui/themes/styles.css";
import "@cadenya/widgets-ui-react/styles.css";
import { Theme } from "@radix-ui/themes";
import { CadenyaWidgetProvider, ConversationsPanel } from "@cadenya/widgets-ui-react";

<Theme accentColor="teal" grayColor="slate" radius="large">
  <CadenyaWidgetProvider
    host={session.host}      // info.host from the session-create response
    token={session.token}    // spec.token, returned only at mint
    getToken={remint}        // POSTs your backend's session endpoint on 401
  >
    <ConversationsPanel />
  </CadenyaWidgetProvider>
</Theme>;
```

There is no token refresh on the widget surface by design — `getToken`
re-mints at your backend, which re-validates the visitor and returns the
existing active session. The kit retries the failed request once; open
streams and mounted hooks survive the rotation.

## Theming

The surrounding `<Theme>` is the appearance API: `appearance`
(`"inherit" | "light" | "dark"`), `accentColor`, `grayColor`, `radius`,
`scaling`. The kit's own CSS references only Radix tokens. On top of that:

```tsx
<ConversationsPanel
  composer="floating" // "bar" (default) | "pill" | "floating"
  bubbleColors={{ user: "linear-gradient(135deg, #0d9488, #115e59)", userText: "white" }}
/>
```

`composer="pill"` fuses the input and send button into one rounded capsule;
`"floating"` lifts the capsule onto a shadowed card over a matte main area,
where assistant bubbles render as elevated cards. `bubbleColors` values are
full CSS backgrounds (gradients work) — equivalent to setting the
`--cdny-bubble-*` variables from CSS. For anything beyond that, the stable
`cdny-` class names (`.cdny-panel`, `.cdny-bubble-user`, `.cdny-composer`,
`.cdny-tool`, …) are the contract for custom CSS; the panel's `className`
prop handles sizing and placement.

## Custom tool renderers

Any tool id can map to a component that replaces the default activity chip
while the call is active — including bare tools the page executes itself:

```tsx
<ConversationsPanel
  toolComponents={{
    "external_id:askClarifyingQuestion": ({ toolCall, status, args, result, submit }) => (
      /* collect input, then: */ <button onClick={() => submit("the answer")}>Send</button>
    ),
  }}
/>
```

Keys are the tool's canonical `tool_…` id or your own external id (bare or as
`external_id:<value>`), or `name:<name>` for any tool, including MCP tools
whose ids change each session. The name is `tool.name` from widget events
(the display name, which may be an MCP tool's title). Lookup tries external
id, then tool id, then name. Names should be unique among tools using the
same renderer registry.
`submit` posts
`setToolCallContent` — the result reaches the conversation as a `toolResult`
event and unblocks the agent.

`args` carries the call's final arguments when an enabled matching tool set
rule (or the tool's own actions) sets `widgetArgumentExposure.enabled: true`.
An empty rule `when` matches every tool in the set. Client tool arguments
are always included. Otherwise `args` is `undefined`; validate it before
rendering.

`result` is reserved for result sharing and is currently `undefined`. There
is no per-tool result-sharing setting yet. Result events report completion
and tool identity without the result body; read results through your server
using the public API if your application needs them.

### Persistent tool cards

By default a tool's component lives in the activity bar above the composer
and retires when the agent's next message arrives. For content that should
stay — resource cards, charts, anything the visitor will scroll back to —
render tool calls inline:

```tsx
<ConversationsPanel toolPlacement="inline" toolComponents={{ display_resource: ResourceCard }} />
```

Every tool call then renders in the thread at its position (registered
component or the default chip), persists after the reply, and is restored
with its `args` and `result` when the conversation is reopened. Nothing
re-executes on reload — page tools only fire for calls still running, and
bare tools that already have a result fold to `done`.

## Requests for input (elicitation)

An MCP tool can pause while it runs and ask the visitor for input. Each
request appears in the thread as a form built from the schema the tool asked
for: a checkbox for a boolean, a text input for a string (`email`, `uri`,
`date` and `date-time` formats get the matching input type), a number input
for a `number` or `integer`, a select for a choice of constants (`enum`
labelled by `enumNames`, or `oneOf`/`anyOf` of `{const, title}`; constants
may be strings or numbers and are submitted with their own type), and a
checkbox group for an `array` whose `items` are such a choice, submitted as
an array. A schema without properties is a plain confirmation. A schema with
any other property shape (a nested object, an array of free values) cannot be
collected: the request says it can't be answered here and can only be
declined. The visitor
submits or declines; the form then gives way to a read-only view of the
answer, which stays in the thread and comes back when the conversation is
reopened. Several requests made at once render as separate forms in a stable
order, and the tool continues once each has a response.

If the API rejects the submitted content, each field violation shows on its
field and the form stays open. A request that expired or was cancelled shows
its form disabled and says why. Neither has an event, so `useConversation`
reads the conversation's elicitations after loading history, and the ones
still open when a tool call or the run ends and when one is due to expire
(checking again with a growing delay while the server still reports it
open).

`ConversationsPanel` needs no configuration for this. In a custom layout,
pass the hook's `acceptElicitation` and `declineElicitation` to
`MessageThread` (`onAcceptElicitation`, `onDeclineElicitation`); a button
without its handler is disabled. Or draw the requests yourself with
`renderElicitation={(item) => …}`.

## Sub-agents

An agent can hand work to sub-agents. When the agent's variation has
**Sub-agent events in widget conversations** set to *Requests for input* or
*All activity*, a sub-agent's events arrive on the conversation's own stream
and history. Each one carries an `origin`:

```ts
event.origin; // { conversationId, agentName, parentConversationId }
```

`origin.conversationId` is the sub-agent's own conversation. An event
without an `origin` is the conversation's own. A sub-agent's messages are
never sent.

`ConversationsPanel` needs no configuration: the activity bar groups each
sub-agent's tool calls under its name with a chip that reads "is working"
until the sub-agent stops, and a sub-agent's approval or request for input
is labelled with its name. The agent does not wait for its sub-agents, so a
sub-agent's approval request stays in the bar after the agent's next message,
for as long as that sub-agent works.

In a custom layout:

* `ToolItem` and `ElicitationItem` have an optional `origin`. There is no new
  item kind, so an exhaustive switch over `item.kind` keeps compiling.
* `useConversation` returns `subAgents`: every sub-agent whose events reach
  the conversation, nested ones included (`parentConversationId` says who
  started it), with its `agentName` and `state` (`working`, `waiting`,
  `completed`, `failed`, `cancelled`, `timedOut`). `activeSubAgents(subAgents,
  timeline, { ended })` narrows it to the ones to show as the current run;
  pass `ended` once the conversation is closed. `SubAgentActivity` draws one
  as a chip.
* Use `activeToolsWithSubAgents(timeline, subAgents)` in place of
  `activeTools(timeline)` for an activity area. It adds each working
  sub-agent's open calls wherever they sit in the timeline.
* A custom tool component receives the call's `origin`.
* Pass `subAgents` as the fourth argument of `usePageToolExecution` so a
  sub-agent's page tool call runs.
* The hook's `approveToolCall`, `denyToolCall`, `setToolCallContent`,
  `acceptElicitation` and `declineElicitation` take the same arguments as
  before and send a sub-agent's answer to the sub-agent's conversation for
  you.

If you call the API client yourself, pass `origin.conversationId` as the
conversation id when you approve, deny or set the content of a sub-agent's
tool call, and when you read or answer its request for input. Every other
call (messages, history, the stream) takes the conversation's own id; a
sub-agent's id is not found there.

At *Requests for input* only what the visitor acts on is sent: approval
requests and their decisions, requests for input and their answers, and calls
to bare tools. The results of those calls are not, so a sub-agent's call does
not reach "done" at this level; it leaves the activity area when its
sub-agent stops. One consequence:

* A sub-agent's page tool call that is still shown when the conversation is
  reopened runs again. Keep page tools that sub-agents call safe to repeat,
  or use *All activity*, where the result arrives and settles the call.

A sub-agent that is cancelled is reported at both levels, by its own
`stateChanged` event.

Upgrade this package before you set a variation to *All activity*. At that
level a sub-agent's state changes are sent too, and versions before sub-agent
support read them as the conversation's own, so a sub-agent that finishes
would show the conversation as finished.

## Widgets Tools template

Cadenya's **Widgets Tools** tool set template (Tool Sets, Create, Use a
template) creates three Bare tools the page answers itself. Everything the
page needs for them is one element, from a separate entry point so apps that
don't use the template don't bundle it:

```tsx
import { ConversationsPanel, PageToolsProvider } from "@cadenya/widgets-ui-react";
import { WidgetTools } from "@cadenya/widgets-ui-react/widget-tools";

<PageToolsProvider>
  <WidgetTools pageContext={{ page: "invoice", invoiceId: invoice.id }} />
  <ConversationsPanel toolPlacement="inline" />
</PageToolsProvider>;
```

| Tool | Handled by | What it does |
| --- | --- | --- |
| `cdy_widget_ask_user` | `AskUser` component | Asks one to four questions, each answered with `radio_buttons`, `checkboxes` (optionally with an "Other" answer) or a `plain_text_input`, and sends `{"answers": {"<id>": answer}}`. The agent waits for it. |
| `cdy_widget_display_details` | `DisplayDetails` component | Shows a card: linked title, subtitle, markdown description, image, label and value fields, link buttons. The template answers the agent immediately, so nothing is submitted. |
| `cdy_widget_get_page_context` | the `pageContext` prop | Returns the prop's current value. Without it, the tool answers that the page shares nothing, so the agent never waits on it. |

Keep `<WidgetTools>` rendered wherever the agent runs with this tool set:
without it, `cdy_widget_ask_user` and `cdy_widget_get_page_context` calls
wait for an answer that never comes. To restyle a tool, pass your own
component: `<WidgetTools components={{ askUser: MyAskUser }} />`.

The components read the call's exposed `args`, which the template's widget
argument exposure rule turns on. Model-supplied URLs render only when
they are absolute `http(s)` URLs. `AskUser`, `DisplayDetails` and
`WIDGET_TOOL_IDS` are exported too, for custom layouts.

### Registering your own tools the same way

`<WidgetTools>` is built on two hooks you can use for your own tools, under
the same `<PageToolsProvider>`: `usePageTool(key, handler)` answers a call
from the page, and `useToolComponent(key, Component)` renders one. A
`ConversationsPanel` under the provider uses registered components alongside
its `toolComponents` prop; the prop wins for the same tool.

## Client tools

A client tool is defined entirely in the page; nothing needs to be set up in
Cadenya first. `useClientTool` registers the definition and its handler, and
every conversation started under the same `<PageToolsProvider>` sends the
registered definitions, so the agent can call them in that conversation:

```tsx
useClientTool({
  name: "getCartTotal",
  description: "The visitor's current cart total in USD.",
  parameters: { type: "object", properties: {} },
  execute: () => ({ total: cart.total }),
});
```

`name` is the function name the model calls (letters, digits, `_` and `-`).
The handler gets the call's arguments and returns its result, encoded like a
page tool's. Set `requiresApproval: true` to have the visitor confirm each
call first. A client tool replaces an agent tool with the same name, and the
tools a conversation starts with stay fixed for that conversation. Cadenya
stores the definitions in a read-only tool set per agent, so client tool
calls show up in tool analytics. Render calls with
`useToolComponent("name:getCartTotal", Component)`.

## Messages while the agent responds

By default the visitor can keep typing while the agent works. Messages sent
meanwhile are queued: they show in a compact tray attached to the composer,
one line each, and can be removed until the agent picks them up before its
next reply. To make the visitor wait for the reply instead:

```tsx
<ConversationsPanel queueWhileResponding={false} />
```

In a custom layout, `useConversation` exposes the queue: `send(message,
{ enqueue: true })` queues when the agent is responding, `queuedMessages`
lists what is waiting, and `removeQueuedMessage(id)` takes one back. Render
them with `<QueuedMessages>` directly above a `<Composer attachedTop>`.

## Custom layouts

`ConversationsPanel` is the batteries-included surface. For your own layout,
compose the exported pieces: `ConversationList`, `MessageThread`, `Composer`,
`QueuedMessages`, `ToolActivity`, `ElicitationForm`, the hooks (`useConversations`, `useConversation`,
`useWidgetConfig`), the event→timeline projection (`applyEvents`,
`activeTools`, `awaitingReply`), and `createAuthFetch`. `MessageThread`
takes a `renderTool={(item) => …}` callback to draw tool items inline from
their folded state (`status`, `tool`, `args`, `content`). To build your own
elicitation form, `elicitationFields`, `initialElicitationValues`,
`elicitationContent` and `elicitationViolations` map a requested schema to
controls, a form's values to the content to submit, and a rejected
submission to per-field errors; `applyElicitations` folds elicitations read
from the API into a timeline.

## Develop

```sh
just install
just test        # vitest
just build       # tsc → dist/
just dev         # tsc --watch, for file:-linked consumers
```

### Storybook

```sh
just storybook   # http://localhost:6006
```

Every component has stories under `src/components/*.stories.tsx`, and the
full `ConversationsPanel` runs against an in-memory mock backend
(`src/__stories__/mock-client.ts`) with a scripted agent — streaming replies,
tool runs, approval requests, page tools, custom tool renderers, and error
notices are all interactive without credentials. The toolbar exposes the
Radix Theme knobs (appearance, accent, gray, radius, scaling), so a design
change can be reviewed across themes in one place. `just storybook-typecheck`
type-checks the stories; `just storybook-build` emits a static site into
`storybook-static/`.

The mock is injected through `WidgetClientProvider`, the exported escape
hatch for supplying a preconstructed (or fake) client instead of
`host`/`token` — handy for your own tests too.

## Conversation lifecycle and worker activity

`useConversation(id)` fetches the single-conversation snapshot with
`client.conversations.retrieve(id)` (`GET /v1/conversations/{id}`) alongside
history. It exposes `conversationState` (`STATE_RESPONDING`, `STATE_OPEN`, or
`STATE_CLOSED`) and, after a `stateChanged` event, the precise `objectiveState`.
Durable state transitions control the panel's responding indicator; a heartbeat
never changes lifecycle state or adds a timeline item.

`isWorkerActive` and `lastHeartbeatAt` report recent work, including work in
nested sub-agents propagated to this conversation. Liveness expires after 10
seconds without a fresh pulse. Expiry means no recent pulse was observed; it
does not mean the objective failed or finished. Waiting conversations can have
active sub-agents or compaction without becoming responding conversations.

Heartbeat payloads have `hb_` IDs and no SSE `id:` field. Reconnects use only
persisted `objevt_` IDs. This branch pins the generated widgets SDK to an exact
commit in `cadenya/widgets-sdk-staging`; Git installations build the React
package through its `prepare` script.
