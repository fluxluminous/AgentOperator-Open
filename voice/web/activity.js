// activity.js: what the agent is doing while it works, in plain words, for the one activity
// line under the pending reply ("Working: running a command · 6 steps"). Pure, so node tests run it.

const TOOL_WORDS = {
  Bash: "running a command",
  BashOutput: "running a command",
  KillShell: "running a command",
  Read: "reading files",
  LS: "reading files",
  Grep: "searching files",
  Glob: "searching files",
  Edit: "editing files",
  MultiEdit: "editing files",
  NotebookEdit: "editing files",
  Write: "writing files",
  WebFetch: "reading the web",
  WebSearch: "searching the web",
  Agent: "asking a helper",
  Task: "asking a helper",
  TodoWrite: "planning",
};

/** Plain words for a tool name, or "" when there are none (the line then says only "Working"). */
export function toolWords(name) {
  return TOOL_WORDS[String(name || "")] || "";
}

/** "Working: running a command · 6 steps" (the count from the second step on). */
export function activityText(name, steps = 1) {
  const what = toolWords(name);
  return `Working${what ? `: ${what}` : ""}${steps > 1 ? ` · ${steps} steps` : ""}`;
}
