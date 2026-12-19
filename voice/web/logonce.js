// logonce.js: a log line once per key and reason, pure (Dec 18, 2026).
//
// The phone logged `line-reach` and `rapid-reason-dropped` several times a second for one stop (Dec 18,
// 12:36 PM on: 1980 pairs for The Examiner, 1460 for FitBot): both lines shared one map of key ->
// last reason, so each wrote its own reason over the other's and both were logged again on every tick.
// One record per log line: a key logs again only when its reason changes.
/** max: keys kept (oldest dropped first). first(key, why): true the first time key has this reason. */
export function onceLog(max = 300) {
  const seen = new Map();
  return {
    first(key, why = "") {
      if (seen.get(key) === why) return false;
      seen.delete(key);
      seen.set(key, why);
      if (seen.size > max) seen.delete(seen.keys().next().value);
      return true;
    },
    clear: () => seen.clear(),
  };
}
