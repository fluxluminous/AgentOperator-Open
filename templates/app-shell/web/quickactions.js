// Home Screen quick actions on the page (template piece 3). Call once at boot, after the router
// is ready: the listener goes first, then take(), so an action that launched the app (held by the
// shell until now) and one that arrives later both reach onAction exactly once.
//   startQuickActions((a) => { location.hash = a.route || '#/'; });
// a = {type, userInfo, route?}. Returns false when the shell has no QuickActions plugin (an
// older shell or a browser): the page then simply has no quick actions.

export function startQuickActions(onAction, cap = globalThis.Capacitor) {
  const qa = cap && cap.Plugins && cap.Plugins.QuickActions;
  if (!qa || typeof qa.take !== 'function') return false;
  const go = (a) => { if (a && a.type) onAction(a); };
  try { qa.addListener('action', go); } catch (e) { /* an older shell: take() still works */ }
  Promise.resolve().then(() => qa.take()).then((r) => go(r && r.action), () => {});
  return true;
}
