// devmode.js: Developer mode, the one switch for what is too technical for most people (the owner,
// 2026-12-08: [the owner's words, omitted]
// V-150).
//
// How to mark a technical item: give its element the attribute data-dev. Nothing else. With
// Developer mode off, styles.css hides every [data-dev] (body:not(.dev-mode) [data-dev]); on, they
// show as before. Today the Settings "Developer" box (#devSection) carries it, so every section
// devbox.js moves into the box (DEV_IDS) follows it too.
//
// Presentation only: hidden items keep running (their settings, logs, diagnostics, the audit),
// and agents' tools are unchanged. Never mark anything a person needs to use the app or to get
// unstuck: reconnect, update, restart, permission and prompt cards, plain error messages.
//
// The setting is "developerMode" (global, synced through the bridge; bridge settings.py). Off
// for a new install; an install that existed before came up on (migrate_developer_mode).

export const SETTING = "developerMode";
export const ROOT_CLASS = "dev-mode";
export const ATTR = "data-dev";

/** On or off, from the page's prefs (get(key, fallback)). Off unless it is exactly true. */
export function devModeOn(prefs) {
  return prefs?.get?.(SETTING, false) === true;
}

/** Show or hide every [data-dev] item: the root's class. Returns the value applied. */
export function applyDevMode(root, on) {
  root?.classList?.toggle(ROOT_CLASS, on === true);
  return on === true;
}
