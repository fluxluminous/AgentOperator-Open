# Working with agents

## The idea in three sentences

You give each project or area of your life its own helper, called an agent. Each agent
lives in its own folder, with its own instructions and its own memory, so it remembers
that project between conversations. You talk to one of them, the operator, and the
operator keeps the others moving.

## The operator

The operator is the first agent you get. It is the one you talk to, and it shows up as
**OPERATOR** in the app. It knows which agent does what, passes your requests to the right
one, and tells you when an agent needs you.

It also does things. Ask it to install something, fix something or change a setting, and
it does it, without handing you a Terminal command. A job that will take a while, or that
belongs to a project with its own agent, it hands to that agent or to a helper, starts the
helper itself, and stays free to talk. You never need to open another chat for it. It asks
you first before anything that costs money, sends a message to other people, or deletes
something that cannot be brought back.

Its goal is "inbox zero" for the whole fleet (the fleet is all your agents together).
Every agent keeps a list of things it is waiting on, called open loops. The operator
reads those lists and chases each item until nothing is left open: it asks you once,
passes your answer on, or nudges the agent that is slow.

Talk to the operator first, because you do not need to remember which agent does what.
Say what you want. The operator finds the right agent, or offers to make one.

## OP HELPER, the system agent

Besides the operator, everyone gets one more agent: **OP HELPER**. Its job is the system
itself: installing, updating and fixing Agent Operator, your Mac and the tools your agents
use. The operator hands it any system job that takes more than a few minutes and tells
you the result, so you rarely talk to OP HELPER directly (you can: say "Hey OP HELPER").

It lives in its own folder (`~/.agentoperator/system-agent`) and works on the Agent
Operator folder. It keeps its fixes so that an update never loses them or gets stuck on
them, and it asks you the same things the operator does before spending money, sending
messages or deleting anything.

## When to make a new agent (and when not to)

Make a new agent when a topic keeps coming back. Good signs:

- You come back to it every week or month (taxes, a website, a garden).
- It has its own files, accounts or people.
- You want it to remember decisions and history.

Do not make an agent for a one-off question ("What is a good pasta recipe?"). Ask the
operator, or open a normal Claude chat. If the one-off question turns into a real
project later, make the agent then.

## How to make one without Terminal

**Ask the operator.** For example: "Make me an agent for my taxes."

The operator then:

1. Suggests a name ("taxes") and a folder for it (for example `~/code/Taxes`).
2. Makes the folder and writes the agent's instructions file, `CLAUDE.md`, from the
   starter template: what the agent is for and what is not its job. Claude may ask you
   to allow writing that one file, since it is outside the operator's own folder.
3. Starts the agent. You get one approval request, on your Mac's screen and in the Agent
   Operator app. Tap Allow.
4. Adds the agent to its list of agents (`ROSTER.md`), so later requests about taxes go
   there.

The new agent appears in the Agent Operator app within a minute, and in the Claude apps
too when this Mac's Claude sign-in allows Remote Control.

**Or use the app.** In the Agent Operator app, tap **New agent**, give it a name, choose
or make a folder (**New folder**), and tap **Create agent**. On a paired phone, tapping
Create agent is the approval.

> **For the curious.** Underneath, the operator calls the fleet MCP tool
> `create_persona(name, cwd, prompt)` (an MCP tool is a function an agent can call).
> It asks you for approval, starts `claude` in the folder inside a hidden terminal
> (tmux, session `so-<name>`), registers it in `personas.json` so other agents can wake
> it, adds the fleet's standard rules (handoff, open loops, files for you) to its
> `CLAUDE.md`, and turns on Remote Control so it shows up in the Claude apps. The folder
> must exist first. The Terminal way is `fleet.py create <name> <folder> "<first message>"`
> (see [`ONBOARDING.md`](ONBOARDING.md) section 6). Agents on your Macs may message each
> other by default; only if you switched messaging to grants does a new agent need one
> (section 8).

## Chat channels

An agent can also talk to you over Telegram, Discord or iMessage through Claude Code's
channel plugins. Set up the plugin once in Claude (see Claude's channels docs). Then
make the agent with `fleet.py create ... --channels plugin:telegram@claude-plugins-official`,
or add `"channels": ["plugin:telegram@claude-plugins-official"]` to an existing agent's
entry in `personas.json`. Every revive and restart starts it with that channel again.

## Good habits

- **One folder per agent.** One project, one folder, one agent. Do not share a folder.
- **Agents stay in their own folder.** An agent changes files only inside its own folder,
  unless you tell it otherwise for that one case. Reading other folders is fine.
- **Let the operator keep the list of what is waiting on you.** Every agent writes its
  open items in `OPEN_LOOPS.md` in its folder. You do not need to track them. Ask the
  operator "What is waiting on me?"
- **Clear an agent when it gets slow.** A long conversation makes an agent slow and
  costly. The fleet tells the agent when its conversation is long; the agent writes a
  short handoff note (`HANDOFF.md`) and asks you whether to clear it. Say yes. After
  the clear it reads the note and its memory and picks up where it was.
- **Put your own rules in writing once.** Rules for all agents go in
  `~/.claude/CLAUDE.md`; rules for one agent go in that agent's `CLAUDE.md`. See
  [`templates/session-rules.md`](../templates/session-rules.md) for a recommended set.

## A starter set

- **Taxes**: keeps receipts, deadlines and last year's numbers, and drafts questions for
  your accountant.
- **My shop's website**: knows the site's files and hosting, makes changes, and asks
  before anything goes live.
- **Trip planning**: keeps dates, bookings and ideas for each trip in one place.
