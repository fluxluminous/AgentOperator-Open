// app.js: Agent Operator web client wiring (Contract C).
import { clientInfo } from "./clientinfo.js";
import { buildDeviceReport, HELLO_MS } from "./devicereport.js";
import { api, BridgeStream, isAttachable, notAttachableText } from "./api.js";
import { linkBanner } from "./reconnect.js";
import { LinkJudge } from "./linkjudge.js";
import { SpeechQueue, wavBlob } from "./audio.js";
import { SpeechOwnerClient, claimFor } from "./speechowner.js";
import { Cues, THINKING_SOUNDS } from "./cues.js";
import { PressSounds } from "./presssound.js";
import { HoldBack, holdBackSec } from "./holdback.js";
import { mountSoundList } from "./soundlist.js";
import { ReceiptTracker, stripBridgeNote } from "./receipts.js";
import { Attachments, splitAttachments, uploadUrl, isImagePath, renderAttachmentStrip } from "./attach.js";
import { installFileDrop, pasteTakesFiles } from "./filedrop.js";
import { renderMarkdown, hasMarkdown } from "./markdown.js";
import { addCopyButtons, copyText, codeText, inlineCodeAt, messageCopyButton } from "./copycode.js";
import { planFrom, ensureSentenceSpans, splitSentences, wordStartAt, locateSentence, findSpokenText } from "./replay.js";
import { markRange, unmarkAll, marksRect } from "./speakmark.js";
import { standInOnly } from "./speechnoise.js";
import { SORTS, sortSessions, hasMine, age, STATE_LABEL, stateText, settleNeed, uniqueName, rosterShows } from "./roster.js";
import { applyPins, pinMap, pinIndexOf, addPin, removePin, movePin, refreshPins, resolvePins, operatorFirstPin, pinnedAgents, dropPos, dropPin, pinNumbers } from "./pins.js";
import { SettingsSync } from "./settings.js";
import { renderSettings as renderSttSettings } from "./phonestt.js";
import { pillText, pillTextCompact, pillTitle, topWindow, pillLevel, spokenUsage, contextText, paceBlock, usageBar, contextPct, contextUsedText, rowAsOf } from "./quota.js";
import { NowPlaying } from "./mediasession.js";
import { NP_LINGER_MS, NativeNowPlaying, lingerOn, nowPlayingOn, remoteAction, replyState } from "./nowplaying-native.js";
import { loadBargeConfig, newAcc, frameFeatures, addFrame, bargeDecision } from "./bargegate.js";
import { judgeUtterance, NoiseFloor, NOISE_CONFIG as NOISE_CFG, speechLevelDb } from "./noise.js";

const bargeCfg = loadBargeConfig((k, d) => prefs.get(k, d)); // localStorage fleetvoice.vad.* overrides, see bargegate.js
const noiseFloor = new NoiseFloor(); // background level from non-speech frames (thresholds: NOISE_CONFIG in noise.js)
import { LevelMeter } from "./meter.js";
import { outbox, isNetworkError } from "./outbox.js";
import { cutAgentText, cutLabel, cutTarget, cutWords, nextCutRetryMs, cutChecksWake, cutWakeAction } from "./cutoff.js";
import { releaseDecision, newTail, tailStep, tailJoinable } from "./releasetail.js";
import { newHoldPointers, holdDown, holdMove, letGo, fingerCount } from "./holdpointers.js";
import { openButtonTalk, gestureAct, clipPlan, mustClaim, NativeTalks } from "./nativehold.js";
import { isReplacedError, friendlyError, migrateSidKeys, resolveSid, REBOUND_MESSAGE } from "./rebind.js";
import { createDrafts, landWords } from "./drafts.js";
import { HandsFreeVAD, PushToTalkRecorder, preloadVad, setEchoCancellation, PRE_ROLL_MS, segmentStats } from "./vad.js";
import { pressKind, recoveryVerdict, reloadHold, micReasonText, swipeGesture, DOUBLE_TAP_MS, TwoFingerTap, nearRect, secondaryPress, rightClickAction } from "./micstart.js";
// A Mac (ctrl-click is a right-click there). An iPad says Mac too; its fingers are never "mouse".
const IS_MAC = /Mac/.test(globalThis.navigator?.platform || globalThis.navigator?.userAgent || "");
import { AUDIO_LOCKS, nativeAlwaysOn, nativeAlwaysOnCapable, nativeAudioLockCapable, nativeStandby, onNativeStandby } from "./native-engine.js";
import { kickNativeAudio, nativeConversationLive, setNativeBgTurnWhen, makeAudio, nativeAudioAvailable, nativeCaptureStopIsCheap, nativeConversationEnd, nativeFallback, nativeKeepsCapture, nativeKeepsPageAwake, nativeMic, nativeTyping, nativeTypingCapable, setNativeKeepCaptureWhen, setNativeLog, setNativeTypingEnd, startNativeAudio } from "./native-engine.js";
import { TypingMic, typingMicSetting, typingPrior } from "./typingmic.js";
import { BgVoiceLink, afterReturn, bgArmWhileAway, bgSilentHoldOn, bgSpeakExternal, bgTurnWanted, bgVoiceOn, handoverPayload, keepOnHide, keepSpeakingOn, keptDone, keptReply, keptSilent, shellTakesCue } from "./bgvoice.js";
import { crashNote, installCrashLog, wsClosedExtra } from "./crashlog.js";
import { speaksName, nameLine, arrivalPlaysHeld } from "./blindname.js";
import { parseSwitchCommand, isExplicitSwitch, matchSessions, pickOption, matchSession, looksLikeEcho, parseVoiceCommand, matchVoice, voiceLabel, endsWithCancel, commandWakeRest, parseCommand, DEFAULT_COMMAND_WAKE } from "./commands.js";
import { runGroup } from "./replay.js";
import { spellForSpeech } from "./spoken.js";
import { trace } from "./trace.js";
import { controlErrorText, modelMenu, prettyModel } from "./models.js";
import { compactionLabel } from "./compaction.js";
import { activityText } from "./activity.js";
import { deployHold } from "./deployhold.js";
import { PREF_KEY as DICT_CARD_PREF, dictInButtonOn, cardMode, cardMaxHeight, frameOffset } from "./dictcard.js";
import { neighborSession, edgeZone, inwardPx, dragOffset, snapDecision, START_PX, MIN_DX, MAX_SLOPE } from "./edgeswipe.js";
import { pickUnheard, unheardAutoplay, prefacePlan, heldPlan, PREFACE_TEXT } from "./unheard.js";
import { DismissStore, dragAxis, dismissDecision } from "./notices.js";
import { routeWatch, clearsRouteHold } from "./routewatch.js";
import { isFleetPrompt, bgRuns, bgLabel, backgroundMode, composing as composingNow, SETTING as BG_SETTING } from "./background.js";
import { isQuiet, quietReceipt, receiptRuns, silentQuiet, routineUnheard, routineUnheardFrom, setRoutineUnheard, quietTag, quietLook, originTag, QuietGate, quietRuns, runLabel, quietCount, quietCountLabel, shortKey } from "./routine.js";
import { ReadStore, ReadDwell, replyKeys, playDecision, mostlyVisible, wordCount, splitByMarker, markerAt, toMs } from "./readstate.js";
import { WAKE_CONFIG, END_PROBE_MS, endPhraseWait, wakeGate, handsFreeWakeGate, wakeTargets, wakePhrases, stripEndPhrase, isCancelPhrase, sendOrCancel, joinParts, parsePhraseList, WakeDedupe, parseOpener, greetingFor, isLeavePhrase, stripLeavePhrase, isControlPhrase, wakePayload, DEFAULT_USER_NAME, wakeSafetyNet, didYouMean, relayDecision, relayText, relayAck, relayAsk, addressWake, quietWakeWords, RECEIVED_LINE, isOperator, wakeContext, WAKE_PAUSE, clampWakePause, wakeAnnounce, VoicedLog, wakeGateAfterEarly, wakeTraceDue, wakeTraceOnSwitch } from "./wake.js";
import { SEND_PAUSE_MS, FOLLOW_UP_MS, sendPauseMs, pauseToSend, buttonSend, buttonAction, speechRoute, armFollowUp } from "./voicemode.js";
import { EARLY_WAKE, earlyProbeDue, resolveEarly, earlyMatchUsable } from "./wakeprobe.js";
import { SYSTEM_VOICE_DEFAULT, resolveSystemVoice, voiceForLine } from "./sysvoice.js";
import { applyVoiceEvent, makeEditClock, syncVoices } from "./voicesync.js";
import { linkify, hasLink, openExternal } from "./links.js";
import { mountApprovals, isPaired, deviceAuth } from "./approvals.js";
import { mountRemoteButtons, targetSid } from "./remotebutton.js";
import { mountAgentSwitch } from "./agentswitch.js";
import { isNextForHandoff, endsByLeaving, waitForGap, openingToSay, deadAirStep, stillReadyLine, noAnswerLine, isHolderWords, NUDGE_MS, GIVE_UP_MS, PROTO as HANDOFF_PROTO, shellFollows, followItems, openingTurnId, OPENING_TAG, historyTurnIds, shouldResume } from "./livehandoff.js"; // setting "liveHandoff"
import { mountPlaces } from "./places.js";
import { AlertGate, mountPhoneAlerts } from "./phonealerts.js";
import { BlockedWatch, inGap as blockedGap, blockKey } from "./blockedvoice.js";
import { ACTIONS_BY_ID } from "./buttonactions.js";
import { mountNewAgent } from "./newagent.js";
import { mountAddMac } from "./addmac.js";
import { mountNeedsYou } from "./needsyou.js";
import { isNetErr, plainError } from "./errtext.js";
import { Deliveries, retryShown } from "./delivery.js";
import { SendSound, SEND_SCHEDULE, STILL_SENDING } from "./sendcues.js";
import { StateSound } from "./statesound.js";
import { PineWatch } from "./pinewatch.js";
import { LinkSound } from "./linkcues.js";
import { fitToKeyboard } from "./viewport.js";
import { decide, scrollTarget, isManualScroll, holdMsFrom, bandFollower, clampReturnSec, HOLD_MS, MOMENTUM_GAP_MS, WHEEL_MS } from "./viewfollow.js";
import { initPhoneStt, phoneText, phoneReady, matchText, maybeCompare, sttMode, PHONE_PARTIAL_MS, textsMatch, keepPhoneClip, keepMacText } from "./phonestt.js";
import { headTrim, macCheck, MAC_CHECK_TIMEOUT_MS } from "./sttguard.js";
import { pressTakesSeg, framesMs } from "./presstake.js";
import { initPhoneTts, phoneOrMac, clipSounded, syncPhoneVoices, offlineOver, notePhonemes, phonemesFor } from "./phonetts.js";
import { CutStore, catchUpPlan, othersMissed, backOnlineLine, outageEngaged, CUT_MARGIN_MS } from "./catchup.js";
import { formState, warningText, testVerdict, nicknamesOf, nameSourceHint, MAX_NICKNAMES, MAX_NAME, renameState, renameNote, renameWaitText, renameError, renameFailedText } from "./names.js";
import { mountLockTalk, staleNote } from "./locktalk.js";
import { mountActionButton } from "./actionbutton.js";
import { rowMove, rowPressEnd, rowTalkBlock, ROW_TALK_TEXT } from "./rowhold.js";
import { mountButtonMap, nextSession, singlePressAct, GAP_MS as PRESS_GAP_MS } from "./buttonmap.js";
import { stepSpeed, skipTarget, SKIP_BY } from "./sidekeys.js";
import { RECENT_KEY, cleanRecent, touchRecent, sameRecent, swapTarget, swapRefusal, switchCue, switchEchoWake } from "./recentagents.js";
import { mountButtonLab } from "./buttonlab.js";
import { mountBleLab } from "./blelab.js";
import { attachImages, bubbleForTurn } from "./images.js";
import { continuationText, restAfter, sealCut, userAfter } from "./turnsplit.js";
import { place, atOf, historyTimes, SentTimes } from "./order.js";
import { HistoryCache, mergeHistory, lastStamp, sameHistory, historyKey } from "./histcache.js";
import { HistoryWarmer, warmTargets } from "./histwarm.js";
import { renderUpdates } from "./updates.js";
import { transportView, playAction, prevAction, speedOptions, fmtSpeedShort } from "./transport.js";
import { dragSpeed, isDrag, isTap, keySpeed } from "./speeddrag.js";
import { SPEED_MIN, SPEED_MAX, clampSpeed, synthSpeed } from "./voicespeed.js";
import { isQuickTap, isSecondTap, textTapAction, NOT_A_TEXT_TAP, DOUBLE_TAP_MS as TEXT_DOUBLE_TAP_MS, topVisibleReply } from "./taptoggle.js";
import { showStop, stopEndsWait, stopResult } from "./stoptask.js";
import { stripNavPhrases, removedNote, drivingLockStep } from "./driving.js";
import { mountDevBox } from "./devbox.js";
import { mutedBlocks, reportTalkBack } from "./talkback.js";
import { talkRevoke, nativeTalkVerdict, talkKeepsPause, heldTalkOutcome, NATIVE_TALK_WAIT_MS, NATIVE_TALK_MAX_MS } from "./talkpause.js";
import { bindMuteHold, holdFeel, muteHint, muteOwnsSpace } from "./mutehold.js";
import { MUTED_BANNER, MUTED_PRESS_TEXT, alwaysOnLine, micStateOf, mutedRefusesPress, muteLabel, restoreTarget, muteAction, muteKeepsSentence, muteHoldAtUnmute } from "./mutemic.js";

window.__fvBooted = true; // every module linked; the watchdog in index.html stays quiet
const MOCK = new URLSearchParams(location.search).has("mock");
// Typing lets go of the mic (typingmic.js; wired below at "typing lets go of the mic"). Declared
// early: the mic guards (micWanted, micText, ...) read it.
const typingSetting = typingMicSetting();
const typingMic = new TypingMic({
  enabled: () => typingSetting !== "off" && !document.hidden && !window.matchMedia?.("(hover: hover) and (pointer: fine)").matches,
  // A capture still running or finishing (a hold, its tail, a message being said, a start):
  // the focus waits for it instead of cutting it.
  busy: () => Boolean(state.hold || state.dict || state.seg || ptt.recording || state.micStarting),
  prior: () => typingPrior(state),
  onBegin: (t) => typingSerial(() => typingMicBegin(t)),
  onEnd: (why, t) => typingSerial(() => typingMicEnd(why, t)),
});
if (MOCK) window.__fvTyping = typingMic; // dev: for headless checks
// The shell ended it: a capture it started (the Action button, a button while hidden) or Push to
// Talk is a talk press, so the keyboard goes too; its typing switch turned off only ends typing.
setNativeTypingEnd((why) => typingMic.end("native") && /capture|push to talk/i.test(String(why || "")) && fieldYieldsToTalk("native: " + why));
let typingWork = Promise.resolve();
const typingSerial = (fn) => (typingWork = typingWork.then(fn, fn).catch((err) => clog("typing-mic-failed", { err: String(err?.message || err) })));

// The bridge serves the page under /v/<hash>/ (see main.py); a new hash means a deploy.
const PAGE_VERSION = (document.baseURI.match(/\/v\/([0-9a-f]+)\//) || [])[1] || null;
const DEFAULT_VOICE = "af_heart";
const $ = (id) => document.getElementById(id);
// Delivery truth (see "delivery:" below): declared first, so any early renderStatus can ask.
const dlvBubbles = new Map(); // message id -> its bubble
const pendingVoice = new Map(); // recording id -> the user's bubble while its words are being transcribed
const keptForReplay = new Set(); // recording ids the Mac never answered for: kept, the replay sends them
const discardedUids = new Set(); // recording ids the user threw away while they waited
// A store write that failed (a transaction iOS aborted in the background) is logged, never silent.
outbox.onError = (op, err) => clog("outbox-error", { op, err: String(err?.message || err).slice(0, 120), hidden: document.hidden });
const confirmOnly = new Set(); // message ids whose reply is not spoken (markConfirmOnly)
const confirmTurns = new Set(); // their turn ids, once delivered
const awaitReply = new Map(); // sid -> Set of turn ids of the user's delivered messages, reply not ended yet
const watchers = new Map(); // sid -> {stream, turns, timer}: replies kept in sessions the user left
const PENDING_DLV = new Set(["posting", "queued", "typing"]);
// A send in progress is never spoken: a soft "ting-ting", one "needs you" bell
// when only the user can clear the wait (a menu, unsent or unsubmitted text), the reason on screen.
// Three soft repeating sounds, one at a time (statesound.js): listening (the user's voice is being
// taken: the low pad), sending (the ting-ting below), thinking (the same pad, pulsing). syncSound()
// feeds it the page state.
const stateSound = new StateSound({
  players: {
    listening: { start: () => cues.startListen(), stop: (ms) => cues.stopListen(ms) },
    sending: { start: () => {}, stop: () => {} }, // its chimes ask stateSound.playing("sending")
    thinking: { start: () => cues.startAmbient(), stop: (ms) => cues.stopAmbient(ms) },
  },
});
// A PineTime on the user's wrist (pinewatch.js): the agent's name and the same three states, plus the
// reply, each with its own vibration. The app (ButtonLink.setWatch) writes it to the watch.
const pineWatch = new PineWatch({ send: (s) => window.Capacitor?.Plugins?.ButtonLink?.setWatch?.(s) });
const sendSound = new SendSound({
  tick: () => cues.chime("sending"),
  needsYou: ({ code }) => (clog("delivery-needs-you", { code }), cues.chime("needs", { force: true })),
  onCap: ({ code }) => clog("delivery-cap", { code: code || null }),
  onChange: () => syncSound(),
  // Only while sending is the loop that plays (never into a recording, never over speech,
  // never with cues off or muted: statesound.js), and not into a speech segment just opening.
  canTick: () => (syncSound(), stateSound.playing("sending") && !state.seg),
  // The needs-you bell plays with wait sounds off too (it asks for the user), never muted or over speech.
  canNeed: () => !state.talkMuted && !state.hold && !state.seg && !queue.audible,
});
// The link to the Mac dropped: never a voice. The sounds (palette.js): lost,
// connected, could not connect. Only when they mean something to the user (linkcues.js):
// a long drop while the user is busy with the app, never a blip, never a deploy restart.
const linkSound = new LinkSound({
  pulse: () => cues.chime("link_down"),
  back: () => cues.chime("link_up"),
  failed: () => cues.chime("link_failed"),
  // Recording, a message not yet delivered, a reply the user waits for or hears.
  active: () => Boolean(state.hold || state.dict || state.utterancePipeline > 0 || state.awaitingReply || queue.isActive || deliveries.pending().length),
  // The bridge announced a restart (a deploy): its drop is not news.
  deploying: () => Boolean(state.restartingAt) && Date.now() - state.restartingAt < 180000,
  canPlay: () => !sendSound.active && cues.enabled && !state.talkMuted && !state.hold && !state.seg && !queue.audible && (document.visibilityState !== "hidden" || state.awaitingReply),
});
// Recordings kept while the Mac was out of reach, still waiting for their words (replayOutbox):
// uid -> {sid, created}. A typed message made after one of them waits for it (in order).
const voiceWaiting = new Map();
const deliveries = new Deliveries({
  post: (it) => postMessage(it),
  query: (ids) => api.delivery(ids),
  store: outbox,
  onChange: (it, prev) => onDeliveryChange(it, prev),
  holdFor: (it) => [...voiceWaiting].some(([uid, w]) => uid !== it.id && w.sid === it.sid && w.created < (it.order ?? it.created ?? 0)),
});

// ---------- persisted prefs (per browser convenience only) ----------
const prefs = {
  get(k, d) {
    try {
      const v = localStorage.getItem("fleetvoice." + k);
      return v === null ? d : JSON.parse(v);
    } catch {
      return d;
    }
  },
  set(k, v) {
    try {
      localStorage.setItem("fleetvoice." + k, JSON.stringify(v));
    } catch {}
    settingsSync.poke(k); // a setting agents can read and set: tell the bridge (settings.js)
  },
};
// Phone alerts (phonealerts.js, mounted at startup): declared here, before anything that reads them.
let phoneAlerts = null;
const phoneAlertsOn = () => prefs.get("phoneAlerts", true) !== false;
// The agents the user has been talking to, newest first (recentagents.js): a button's "Swap to the
// previous agent" (a double press by default) goes to the one before the current one. Talked
// to means: sent it a message (voice or text) or chose it (selectSession, not "restore"); a reply
// or a provisional button pick does not count. Kept in this page's storage.
let recentAgents = cleanRecent(prefs.get(RECENT_KEY, []));
function noteTalkedTo(sid, why) {
  if (!sid) return;
  const s = state.sessions.find((x) => x.session_id === sid);
  const next = touchRecent(recentAgents, sid, s ? displayName(s) : "");
  if (sameRecent(next, recentAgents)) return;
  recentAgents = next;
  prefs.set(RECENT_KEY, recentAgents);
  clog("recent-agent", { id: sid, why, count: recentAgents.length });
  buttonMap?.syncPins?.(); // the app's copy (a swap with the phone locked)
}
// Reply sentences whose audio never came because the link dropped mid-reply (catchup.js): the
// way back resumes from them. Kept per device, across a reload or a kill.
const linkCuts = new CutStore(prefs);
// Settings shared through the bridge (GET/PUT /api/settings): synced with every roster load,
// localStorage stays this page's copy (an old bridge or none changes nothing).
const settingsSync = new SettingsSync({
  storage: (() => { try { return localStorage; } catch { return { getItem: () => null, setItem() {}, removeItem() {}, key: () => null, length: 0 }; } })(),
  get: () => api.settings(),
  put: (scope, values) => api.setSettings(scope, values, (() => { try { return DEVICE_ID; } catch { return null; } })()),
  deviceId: () => { try { return DEVICE_ID; } catch { return null; } },
  onChange: (keys) => applySettings(keys),
  log: (ev, d) => clog(ev, d),
});

/** The mic has been used on this device before, so its permission was given: the app may
 * come back Waiting for Hey by itself. A first launch waits ("Tap to start"), and the permission
 * is asked on the first tap or hold, never at launch before any touch (W6, I15). */
function micUsedBefore() {
  return Boolean(prefs.get("micGranted", false) || prefs.get("standby", null) !== null || prefs.get("listening", null) !== null);
}

// The holders of the mic's hold (holdpointers.js): the fingers on the button, a Bluetooth
// button's hold ("remote"), the Space key ("key"). One talk, whoever holds it; it ends when the
// last of them lets go, and that one decides how it is sent. Null when nothing holds.
let hp = null;
/** The mic's hold (not a row's) is held by holders. */
const holdHeld = () => Boolean(hp?.pts.size) && Boolean(state.hold) && !state.hold.released && !state.hold.target;
/** ...and a finger is one of them. */
const fingerHold = () => holdHeld() && fingerCount(hp) > 0;

// ---------- state ----------
const state = {
  sessions: [],
  activeId: null,
  voices: [],
  voiceBy: {}, // session_id -> {voice, speed}
  tempSpeed: null, // the Speed button dragged: this playback's speed, the saved one untouched
  systemVoiceBridge: null, // the system voice saved on the bridge (null: not known or not set)
  bargeIn: prefs.get("bargeIn", true),
  interruptOnSpeak: prefs.get("interruptOnSpeak", false),
  micOn: false, // hands-free listening enabled
  micHealth: "ok", // "ok" (frames flowing) | "recovering" | "lost"
  lastFrameAt: 0,
  typedTurns: new Set(), // relay turns whose text reached the terminal
  extSpeak: {}, // external turn_id -> spoken here (read-all or a voice follow-up)
  held: [], // reply sentences that arrived while the user was talking: [{text, sid, meta}]
  rosterSort: prefs.get("rosterSort", "attention"), // attention | recent | name | machine
  showTest: prefs.get("showTest", false), // closed or finished scratch sessions stay hidden
  driving: prefs.get("drivingMode", false) === true, // driving mode (driving.js): short replies, nav phrases left out
  pins: resolvePins({ local: prefs.get("pins", []) }).pins, // pinned agents, in the user's order (pins.js); the bridge copy wins once loaded
  lastSpoke: prefs.get("lastSpoke", null), // the session whose reply was said last (an Action button slot)
  pinsGen: 0, // bumped on every local change, so a slower bridge read never undoes it
  turnSentences: {}, // turn_id -> sentence texts as the bridge streamed them (for replay receipts)
  replay: null, // {group} while a replay is playing
  readMode: null, // long-press "read from here" in progress
  handledUids: new Set(), // recordings already transcribed (one utterance id per recording)
  sentUids: new Set(), // recordings already sent
  inflightUids: new Set(), // recordings a pipeline is transcribing or sending right now (the outbox replay leaves them alone)
  lastVoiceSend: null,
  utterancePipeline: 0, // utterances being transcribed or sent
  disconnected: null, // set while the stream is down: {midTurn, delivered}
  rebound: {}, // old sid -> {old, nw, at}: sessions the bridge rebound after /clear
  pendingResend: null, // {id, text} refused while the bridge was draining
  talkMuted: prefs.get("talkMuted", false), // replies show as text but are not spoken
  // The mic is in one of two states, named the same everywhere (button, pill, menus, spoken
  // lines), plus Muted; see micMode(). Hands-free stays an option but is harder to reach, since
  // it caused trouble. There is no separate Mic off: mute is the one off.
  //   Waiting for Hey  standby: the mic listens only for "Hey <agent>"; nothing else is sent.
  //   Hands-free       !standby: every pause sends to the session on screen; lapses by itself.
  //   Muted            talkMuted (and voiceOff inside): mic and voice off.
  // voiceOff (the mic released) is internal: under mute, and on a first launch before the first
  // touch (W6, I15: no microphone asked before it; "Tap to start", firstLaunch). A device that
  // loads with a stored Mic off, unmuted, comes up Waiting for Hey (restoreAfterReload).
  voiceOff: prefs.get("talkMuted", false) ? prefs.get("voiceOff", false) : !micUsedBefore(),
  firstLaunch: !prefs.get("talkMuted", false) && !micUsedBefore(), // waiting for the first touch ("Tap to start"): a tap turns the mic on
  standby: true, // hands-free never survives a reload or relaunch: the app comes back Waiting for Hey
  dict: null, // the message being dictated after a wake (see "wake words")
  followUp: null, // {sid, name, prior, until}: after an addressed message is sent, speech within FOLLOW_UP_MS goes to the same agent
  convo: false, // a conversation opened by "Hey X, let's talk": hands-free with X until "standby"
  frameCount: 0, // detector frames received (locked-screen logging)
  sessionHeld: prefs.get("sessionHeld", {}), // sid -> replies of a session that is not the active one, never spoken until the user goes there
  quiet: false, // after a reload or reconnect with the user away: no speech or sounds until the app is touched
  quietHeld: [], // what would have been spoken meanwhile
  pauseSec: prefs.get("pauseSec", 2.5), // silence that ends a hands-free utterance
  seg: null, // hands-free utterance in progress: {lastSpeech, frames, token}
  utterToken: 0, // bumped by Cancel: any utterance captured before it is dropped
  partial: null, // live transcript of the utterance in progress: {source, timer, busy, el, token}
  hold: null, // an in-progress press of the mic button or Space (see micPress)
  vadSuppress: false, // drop the VAD segment that overlapped a hold, so it is not sent twice
  transcribing: 0,
  awaitingReply: false,
  currentTurn: null,
  openTurn: null, // {sid, turnId}: the turn in progress the bridge told us about on connect (turn_open)
  turnEndAt: {}, // session id -> when a turn of it last ended here (outranks an older roster "working")
  rosterAt: 0, // when the roster in state.sessions was asked for
  mutedTurns: new Set(),
  muteHold: null, // {turn, sid, more}: the reply mute paused where it was (mutemic.js muteAction)
  speechDuringPlayback: false,
  segmentNearPlayback: false, // current VAD segment began while (or just after) we were speaking
  wasSpeaking: false,
  lastPlaybackEnd: 0,
  recentSpoken: [], // [{text, t}] for echo filtering
  stream: null,
  selecting: null, // promise of the in-flight attach + WS open for the active session
  StreamClass: BridgeStream,
};
const voiceEdits = makeEditClock(); // this page's own voice saves in flight (voicesync.js)

// ---------- a talk is open on this device: no new speech starts ----------
// Even outside the app, new messages from sessions are not played while the button is held.
// One rule for every session: while
// a talk is held here (the page's own hold, or a talk the app records: a Bluetooth button with
// the phone locked or another app in front, Push to Talk), nothing new is said. What arrives
// waits and plays in order once the talk is over and its message has gone (releaseHeld).
// Speech already playing at the press keeps its own rules (barge-in, talkpause.js).
const nativeTalks = new NativeTalks(); // the app's own talks, from its "ptt" events (nativehold.js)
function talkOpen() {
  return Boolean(state.hold) || nativeTalks.open();
}
/** The app's talk just closed: what waited plays now, and a user turn in flight goes to the
 *  shell's background voice if the page is away (its arm waited for the talk's end). */
function nativeTalkClosed(why) {
  clog("native-talk-closed", { why });
  releaseHeld();
  if (document.visibilityState === "hidden" && thinking.since > 0) bgArmAway("thinking");
}

// ---------- drafts: the unsent words in the field, per session (drafts.js) ----------
const reboundMap = () => Object.fromEntries(Object.values(state.rebound).map((r) => [r.old, r.nw]));
const drafts = createDrafts({ load: () => prefs.get("drafts", {}), save: (m) => prefs.set("drafts", m), resolve: (sid) => resolveSid(reboundMap(), sid) });
const attachBy = new Map(); // files in the tray of a session the user left (this page only: files cannot be stored)
const onScreen = (sid) => (sid ? drafts.key(sid) : null) === (state.activeId || null);

/** The field's words are the open session's draft (called on every edit). */
function saveDraft() {
  const had = drafts.has(state.activeId);
  drafts.set(state.activeId, $("typeInput").value);
  if (had !== drafts.has(state.activeId)) renderRosterSoon(); // its "draft" mark
}

/** The open session changes from `old` to `nw`: the field and the attach tray go with `old`
 * and show what `nw` holds. Runs in the same tick activeId changes, so every keystroke lands in
 * the session that was open when it was typed. */
function swapDraft(old, nw) {
  const f = $("typeInput");
  drafts.set(old, f.value);
  const k = (sid) => (sid ? drafts.key(sid) : "-");
  if (attachments.items.length) attachBy.set(k(old), attachments.items);
  attachments.items = attachBy.get(k(nw)) || [];
  attachBy.delete(k(nw));
  renderAttachTray();
  const next = drafts.get(nw);
  if (f.value !== next) {
    f.value = next;
    f.setSelectionRange?.(next.length, next.length);
    fitTypeField();
  }
  $("attachMenu").hidden = true;
}

/** Words into a session's draft: the field when that session is on screen, else its stored
 * draft. Returns true when on screen. */
function addToDraft(sid, words) {
  const w = String(words || "").trim();
  if (!w) return onScreen(sid);
  if (onScreen(sid)) {
    const f = $("typeInput");
    f.value = f.value ? `${f.value} ${w}` : w;
    fitTypeField();
    saveDraft();
    return true;
  }
  drafts.append(sid, w);
  renderRosterSoon();
  return false;
}

const draftWhere = (sid) => `${nameOf(sid) || "its session"}'s text field`;

// ---------- attachments ----------
const attachments = new Attachments({
  upload: (file) => api.upload(state.activeId, file),
  onChange: () => renderAttachTray(),
  onError: (err, it) => showError(`${it.name} didn't upload.`, err, "upload"),
});

function renderAttachTray() {
  const tray = $("attachTray");
  tray.textContent = "";
  tray.hidden = attachments.count === 0;
  for (const it of attachments.items) {
    const d = document.createElement("div");
    d.className = "att-item";
    d.dataset.status = it.status;
    if (it.localUrl || (it.result?.image && it.result.url)) {
      const img = document.createElement("img");
      img.src = it.localUrl || it.result.url;
      img.alt = it.name;
      d.appendChild(img);
    } else {
      d.textContent = it.status === "uploading" ? "uploading" : it.name.slice(0, 18);
    }
    const x = document.createElement("button");
    x.type = "button";
    x.className = "att-remove";
    x.setAttribute("aria-label", `Remove ${it.name}`);
    x.textContent = "\u00d7";
    x.addEventListener("click", () => attachments.remove(it.id));
    d.appendChild(x);
    tray.appendChild(d);
  }
}

/** Thumbnails for a user message: live (just sent) or parsed from history text. */
function attachStripFor(items) {
  return renderAttachmentStrip(
    items.map((a) => ({
      image: a.image ?? isImagePath(a.path || ""),
      src: a.localUrl || a.url || uploadUrl(a.path || ""),
      href: a.url || uploadUrl(a.path || ""),
      name: (a.name || a.path || "").split("/").pop(),
    }))
  );
}

// ---------- replay: read a reply again, whole or from a chosen word ----------
const REPLAY_ICON =
  '<svg class="i-play" viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5v14l11-7z"/></svg>' +
  '<svg class="i-stop" viewBox="0 0 24 24" aria-hidden="true"><path d="M7 7h10v10H7z"/></svg>';
const LONG_PRESS_MS = 400;
const RUN_HOLD_MS = 550; // hold a play button: this reply and every reply after it (a tap: just this one)

/** A reply's play button (and its play text; none: the button alone, the play text kept). */
function decorateAssistant(el, text) {
  if (text != null) el.dataset.text = text;
  if (el.querySelector(":scope > .replay-rail")) return;
  const b = document.createElement("button");
  b.type = "button";
  b.className = "replay-btn";
  b.setAttribute("aria-label", "Read this reply aloud");
  b.innerHTML = REPLAY_ICON;
  let hold = null;
  const endHold = () => {
    clearTimeout(hold?.timer);
    b.classList.remove("holding");
    hold = null;
  };
  b.addEventListener("pointerdown", (e) => {
    if (el.classList.contains("playing") || state.hold) return; // a tap stops; nothing starts under the mic
    hold = { x: e.clientX, y: e.clientY, fired: false };
    b.classList.add("holding");
    const mine = hold;
    hold.timer = setTimeout(() => {
      if (hold !== mine) return;
      mine.fired = true;
      b.classList.remove("holding");
      if (!state.talkMuted) {
        // the hold took: a ring and a tick in the hand (muted, readFrom says so instead)
        b.classList.add("run-fired");
        setTimeout(() => b.classList.remove("run-fired"), 400);
        try {
          window.Capacitor?.Plugins?.Haptics?.impact?.({ style: "MEDIUM" });
          navigator.vibrate?.(20);
        } catch {}
      }
      playRunFrom(el);
    }, RUN_HOLD_MS);
  });
  b.addEventListener("pointermove", (e) => {
    if (hold && !hold.fired && Math.hypot(e.clientX - hold.x, e.clientY - hold.y) > 12) endHold();
  });
  for (const ev of ["pointerup", "pointercancel", "pointerleave"]) b.addEventListener(ev, () => hold && !hold.fired && endHold());
  b.addEventListener("contextmenu", (e) => e.preventDefault());
  b.addEventListener("click", (e) => {
    e.stopPropagation();
    if (hold?.fired) return void endHold(); // the hold already started the run: this release is not a tap
    if (el.classList.contains("playing")) return stopPlayback(); // play button is a stop button now
    readFrom(el, 0, { single: true });
  });
  const rail = document.createElement("span"); // the strip the button rides in (see .replay-rail in styles.css)
  rail.className = "replay-rail";
  rail.appendChild(b);
  el.prepend(rail);
}

function msgText(el) {
  if (el.dataset.text != null) return el.dataset.text;
  return bubbleTextNodes(el).map((n) => n.textContent).join(""); // includes a <mark> being spoken
}

/** el plus the later assistant messages of the same turn (until the user's next message). */
function turnGroup(el) {
  const out = [el];
  for (let n = el.nextElementSibling; n; n = n.nextElementSibling) {
    if (!n.classList.contains("msg")) continue;
    if (n.classList.contains("user")) break;
    if (n.classList.contains("assistant") && msgText(n).trim()) out.push(n);
  }
  return out;
}

/** The bubble an item is spoken from. A replay carries it; a reply spoken by turn id is the
 * bubble with that id, or, when none carries it (bubbles rebuilt from history after a reload
 * or a session switch: the unheard catch-up, held replies), the bubble whose text
 * holds the sentence, kept per turn so the rest of the reply stays on it. */
const spokenFrom = new Map(); // turn id -> history bubble found by text
function msgForItem(item) {
  const m = item?.meta || {};
  if (m.replay?.el) return m.replay.el;
  if (m.turn_id == null) return null;
  const tagged = document.querySelector(`#transcript .msg.assistant[data-turn-id="${CSS.escape(m.turn_id)}"]`);
  if (tagged || !item.text) return tagged;
  const known = spokenFrom.get(m.turn_id);
  const bubbles = [...document.querySelectorAll("#transcript .msg.assistant:not([data-turn-id])")];
  // A sentence that is only a stand-in ("link to example.com") names no words: it stays on the turn's bubble.
  if (known?.isConnected && (standInOnly(item.text) || findSpokenText([msgText(known)], item.text) === 0)) return known;
  const el = bubbles[findSpokenText(bubbles.map(msgText), item.text)] || null;
  if (el) {
    if (spokenFrom.size > 200) spokenFrom.clear();
    spokenFrom.set(m.turn_id, el);
  }
  return el;
}

/** Mark the message being spoken (its play button shows stop); null clears all. */
// ---------- read / unread (see readstate.js) ----------
// A reply is UNREAD (class "unplayed": a state flag only, no visual) until it counts
// as read: played to the end, half played then stop/next, dwelled in view long enough,
// replied to, or tapped. The state is per session, in localStorage, keyed by turn id and
// text hash so a live bubble and its reloaded twin agree.
const readStore = new ReadStore(prefs);
const readDwell = new ReadDwell();
const bubbleProg = new WeakMap(); // el -> {done:Set, total}
let rkSeq = 0;

const bubbleKeys = (el) => replyKeys(el.dataset.turnId, el.dataset.text || msgText(el));
const isRead = (el, sid = state.activeId) => readStore.isRead(sid, bubbleKeys(el), Number(el.dataset.ts) || null);
const rkOf = (el) => (el.dataset.rk ||= `${state.activeId}:${++rkSeq}`);

// UNHEARD (shown as an outline on the bubble): narrower than
// unread. A reply is heard only once it has been played to the end, spoken by itself or by its
// play button; seen on screen, tapped or replied to does not count. Same keys as the read
// store, its own persisted record, so a reload or session switch shows the same outlines.
const heardStore = new ReadStore({ get: (k, d) => prefs.get(`heard.${k}`, d), set: (k, v) => prefs.set(`heard.${k}`, v) });
// Held-reply notices the user put away (X or a sideways swipe): hidden only, never heard or read.
const noticeStore = new DismissStore(prefs);
const isHeard = (el) => heardStore.isRead(state.activeId, bubbleKeys(el), Number(el.dataset.ts) || null);
/** The outline (class "unheard", styles.css) follows the heard record; never on a live bubble. */
const syncHeard = (el) => el?.classList.toggle("unheard", !el.classList.contains("live") && !silentEl(el) && !isHeard(el));

/** Show or clear the unread look on one bubble (never lights a read one). */
function markUnplayed(el, on) {
  if (!el) return;
  if (on && (isRead(el) || silentEl(el))) on = false; // a no-op routine reply is never unread
  el.classList.toggle("unplayed", on);
  el.querySelector(":scope > .replay-rail > .replay-btn")?.setAttribute("title", on ? "Unread: tap to hear it" : "");
}

/** The user has read this reply: remember it (per session) . */
function markRead(el, reason) {
  if (!el || !state.activeId) return;
  const fresh = readStore.mark(state.activeId, bubbleKeys(el));
  delete el.dataset.missed;
  if (el.classList.contains("unplayed")) {
    el.classList.remove("unplayed");
  }
  readDwell.forget(rkOf(el));
  el.querySelector(":scope > .replay-rail > .replay-btn")?.setAttribute("title", "");
  if (fresh) clog("reply-read", { turn: el.dataset.turnId || el.dataset.ts, reason });
}

/** Sentences played of this bubble's reply; decide read now (stopped: stop/next was hit). */
function evalProgress(el, stopped = false) {
  const pr = el && bubbleProg.get(el);
  if (!pr) return;
  const reason = playDecision({ done: pr.done.size, total: pr.total || 0, ended: pr.ended !== false, stopped });
  if (reason === "played" && state.activeId) {
    heardStore.mark(state.activeId, bubbleKeys(el));
    el.classList.remove("unheard");
  }
  if (reason) markRead(el, reason);
}

function noteSentenceDone(item) {
  const m = item?.meta || {};
  const el = msgForItem(item);
  if (!el) return;
  let pr = bubbleProg.get(el);
  if (!pr) bubbleProg.set(el, (pr = { done: new Set(), total: 0, ended: true }));
  if (m.replay) {
    pr.done.add(`${m.replay.start}`);
    pr.total = m.replay.total || pr.total;
  } else if (m.turn_id != null) {
    pr.done.add(m.index);
    pr.total = (state.turnSentences[m.turn_id] || []).filter(Boolean).length;
    pr.ended = el.dataset.ended === "1";
  }
  evalProgress(el, false);
}

/** Stop or next while a reply plays: half played counts as read. */
function noteStopped() {
  const el = queue.playing ? msgForItem(queue.playing) : null;
  if (el) evalProgress(el, true);
}

/** Apply the model to every assistant bubble (after a transcript load). */
function refreshUnread(why) {
  collapseQuiet(); // first: a reply inside a collapsed run is a no-op (silentEl)
  for (const el of document.querySelectorAll("#transcript .msg.assistant")) {
    if (!msgText(el).trim() || el.classList.contains("live")) continue;
    syncHeard(el);
    const unread = !isRead(el) && !silentEl(el);
    el.classList.toggle("unplayed", unread);
    if (unread && !el.dataset.shown) {
      el.dataset.shown = "1";
      clog("reply-unread-shown", { turn: el.dataset.turnId || el.dataset.ts, why });
    }
  }
}

// ---------- caught up at the user's last message (see afterMarker in readstate.js) ----------
// The user's newest message to a session is the caught-up marker: only replies that arrived after
// it may be spoken by themselves as unheard. Every path that speaks held or unheard replies
// later (deliverUnheard, voice on, back from quiet, end of a hold, the link coming back,
// another session's held replies) goes through speakableUnheard, and speak() refuses a held
// reply from before the marker as a backstop. Skipped replies stay silent; manual play
// (force) is never held back. One exception: a reply held because the user was talking
// when it came (meta.whileTalking) is said after that message, led by "From earlier:" (markerAt).

/** The user sent a message to sid (now, or at ts from its transcript or the stream). */
function noteSent(sid, ts = Date.now()) {
  if (!readStore.noteSent(sid, ts)) return;
  clog("caught-up-marker", { sid: String(sid).slice(0, 8) });
  if (sid === state.activeId) renderQuietCount(); // the routine count is since the user's last message
  if (sid !== state.activeId && state.sessionHeld[sid]?.length) renderHeldChips(); // its chip counts only newer replies
}

/** The one rule, applied to replies about to be spoken later: returns the ones that arrived
 * after the user's last message to sid; the rest stay silent. */
function speakableUnheard(sid, items, atOf = markerAt) {
  const { speak: ok, skip } = splitByMarker(items, readStore.sentAt(sid), atOf);
  if (skip.length) clog("unheard-skipped-before-send", { n: skip.length });
  return ok;
}

function markPlaying(el) {
  document.querySelectorAll("#transcript .msg.playing, #transcript .msg.run").forEach((m) => m !== el && m.classList.remove("playing", "run"));
  if (el) el.classList.add("playing");
  // A held press playing on (a run): the playing reply's button shows it, so the hold is seen to have taken.
  el?.classList.toggle("run", Boolean(state.replay?.run));
  const label = (m) => m.querySelector(":scope > .replay-rail > .replay-btn")?.setAttribute("aria-label",
    !m.classList.contains("playing") ? "Read this reply aloud" : m.classList.contains("run") ? "Stop playing on" : "Stop reading");
  document.querySelectorAll("#transcript .msg.assistant").forEach(label);
}

/** Stop whatever is being spoken right now, like a barge-in. */
function stopPlayback() {
  trace.action("stop", { playing: Boolean(queue.isActive), replay: Boolean(state.replay) });
  state.interrupted = null; // an explicit stop: nothing to resume
  dropMuteHold("stop");
  noteStopped();
  if (state.tempSpeed != null) endTempSpeed("stop");
  if (state.replay) return stopReplay();
  if (state.currentTurn) state.mutedTurns.add(state.currentTurn);
  queue.flush();
}

function stopReplay() {
  if (!state.replay) return;
  state.replay = null;
  queue.flush();
  clearSpeaking();
}

/** Read from character `offset` of el to the end of its turn (or just el, if single). */
function playRunFrom(el) {
  const bubbles = [...document.querySelectorAll("#transcript .msg.assistant")];
  const group = runGroup(bubbles, el);
  clog("play-run", { messages: group.length, muted: Boolean(state.talkMuted) });
  readFrom(el, 0, { group, run: true });
  if (state.talkMuted || state.replay?.group !== group) return; // muted: readFrom said "Muted. Unmute to hear it."
  const after = group.length - 1;
  flash(after ? `Playing on: ${after} more` : "Nothing after this one");
}

function readFrom(el, offset = 0, { single = false, group: given = null, run = false } = {}) {
  trace.action(run ? "play-run" : "play", { offset, single });
  if (state.talkMuted) {
    // A tap, a long press, a play button, "repeat that", or Play from AirPods or the lock
    // screen: muted says nothing (talkback.js). The banner says how to hear it.
    clog("play-muted", { offset, single, run, visible: document.visibilityState === "visible" });
    if (document.visibilityState === "visible") flash("Muted. Unmute to hear it.");
    return;
  }
  state.interrupted = null; // a new replay replaces whatever was cut
  const sid = state.activeId;
  const group = given || (single ? [el] : turnGroup(el));
  const plan = planFrom(group.map(msgText), 0, offset);
  if (!plan.length) return;
  const following = speakingNow(); // a reply was being spoken (a scrub, Next, Previous): follow-along goes on
  stopReplay();
  queue.flush();
  unlockAudio();
  state.replay = { group, run };
  for (const b of group) speaking.cursor.delete(b); // read again from the top of each bubble
  if (view.manualAt) clog("view-hold-end", { why: "play" });
  view.manualAt = 0; // asked for this one: its phrase comes on screen as it plays
  glideToNext(); // and it may be far: a glide, not the follow pace
  clog("replay", { sentences: plan.length, offset });
  const totals = new Map();
  const sizes = new Map(); // bubble -> char counts of the sentences this playback reads (the speech cursor)
  for (const p of plan) {
    totals.set(p.msg, (totals.get(p.msg) || 0) + 1);
    (sizes.get(p.msg) || sizes.set(p.msg, []).get(p.msg)).push(p.text.length);
  }
  const seen = new Map();
  // A run: "From earlier:" before replies produced before the user's newest
  // message, then "To your latest:" before the first one after it; spoken in the agent's voice
  // as the start of that reply's first clip (see leadFor). No user message since: no preface.
  const leads = run ? prefacePlan(group, readStore.sentAt(sid), (b) => (b.dataset.ts ? Number(b.dataset.ts) : null)) : [];
  state.leadSeq = leads.includes("earlier") ? { sid, latest: leads.includes("latest") } : null;
  for (const p of plan) {
    const m = group[p.msg];
    const ord = seen.get(p.msg) || 0;
    seen.set(p.msg, ord + 1);
    const meta = { force: true, replay: { el: m, start: p.start, end: p.end, total: totals.get(p.msg), ord, chars: sizes.get(p.msg) } };
    const tid = m.dataset.turnId;
    if (p.start === 0 && leads[p.msg]) meta.lead = PREFACE_TEXT[leads[p.msg]];
    const sents = tid ? state.turnSentences[tid] : null;
    if (sents) {
      // Same index as the bridge used, so the receipt for that sentence is updated.
      const i = sents.findIndex((s) => s && (s.includes(p.text) || p.text.includes(s)));
      if (i >= 0) Object.assign(meta, { turn_id: tid, index: i });
    }
    speak(p.text, sid, meta);
  }
  // The flush above went idle for a moment ("speech-end"); this playback carries on the same
  // follow-along, so the gap before its first sentence is not an end (no glide to the bottom,
  // no "Jump to current").
  if (following && queue.isActive) view.reading = true;
}

// ---------- the phrase being spoken: highlighted ----------
// One path for every way a reply is spoken (live, its play button, a run, read from here,
// "repeat that", a scrub, the unheard catch-up, held replies, a resume after a
// barge-in): onPlay calls showSpeaking, which finds the bubble (msgForItem), wraps the
// sentence in a <mark> while it plays and asks the view to show it; onDone, stop, a barge-in
// and the next playback unwrap it (clearSpeaking). A <mark>, because WebKit does not paint CSS
// Custom Highlights on text that is not selectable, and replies are not selectable on touch
// screens. New stream text is appended after it, untouched. A sentence across blocks (table
// cells, list items) gets a <mark> in each (speakmark.js), never a cut through the blocks:
// mark is the first, marks all of them.
const speaking = { item: null, el: null, mark: null, marks: [], cursor: new WeakMap(), from: new WeakMap() };

// ---------- where the transcript is: the view follows the action ----------
// In nearly all cases the page displays where the action is.
// ONE arbiter (viewfollow.js decide) says where the view should be; every scroller
// asks it through viewApply: new content (viewContent), the user's voice message (viewVoice), the
// spoken sentence (placeMark), the end of speech, layout changes, image loads, the keyboard
// and the end of a hold. Nothing else scrolls the transcript. Rules, in order: while a reply
// is spoken, only its sentence moves the view, kept in a band with small smooth moves
// (page-sized jumps came from new content winning between two sentences); the user's
// words at the bottom while dictating or just sent; the bottom kept if the view sat there.
// The only exception is the user's own scroll (finger, wheel, trackpad, scrollbar, paging keys, iOS
// momentum): that place is held for the return time (Settings, 20 s) from the last one, with
// "Back to speaking" / "Jump to current" shown; then a spoken reply glides back into view.
// A selection in the transcript or an open sheet extends the hold; scrolling back ends it.
const view = {
  manualAt: 0, // the user's last manual scroll (0: no hold)
  touching: false, scrollbar: false, wheelAt: 0, touchEndAt: 0, lastManualAt: 0,
  scrubTouch: false, // this finger is scrubbing (sideways through the speech): not a user scroll
  progAt: 0, progUntil: 0, progTop: null, // our own last scroll, and its glide
  armed: false, // the user's own scroll put the view where it is (the read dwell may run)
  due: false, // the bottom was asked for (a message started or was sent, Jump to current)
  pinned: true, // the view sat at the bottom (new content and layout changes keep it there)
  newBelow: false, // content came below while the view was elsewhere (Jump to current shows)
  reading: false, // a reply is being spoken, from its first sentence until the queue is idle
  spokeAt: 0, // a sentence of a reply was lit
  timer: null, settleT: null,
};
const viewHoldMs = () => holdMsFrom(globalThis.localStorage);
/** The user's finger is down and may be scrolling the page (a scrub's finger cannot: it is not a user scroll). */
const fingerScroll = () => view.touching && !view.scrubTouch;
const reduceMotion = () => Boolean(globalThis.matchMedia?.("(prefers-reduced-motion: reduce)").matches);

function spokenEl() {
  return speaking.mark?.isConnected ? speaking.mark : null;
}

/** The visible part of the transcript: its box, cut at the keyboard (visual viewport). */
function transcriptView(t = $("transcript")) {
  const box = t.getBoundingClientRect();
  const vv = window.visualViewport;
  return { box, bottom: Math.min(box.bottom, vv ? vv.offsetTop + vv.height : box.bottom) };
}

/** Is the spoken sentence inside the visible part of the transcript? */
function spokenInView() {
  if (!spokenEl()) return true; // nothing to be out of sync with
  const r = marksRect(speaking.marks);
  if (!r) return true;
  const { box, bottom } = transcriptView();
  return r.bottom > box.top + 4 && r.top < bottom - 4;
}

// Follow-along: from a reply's first spoken sentence until the queue is idle, including the
// gaps between sentences and a sentence the page could not highlight (a 2 s window
// after the last highlight used to end it, and new content then threw the view to the bottom).
const speakingNow = () => queue.isActive && view.reading;
const dictatingNow = () => Boolean(document.getElementById("partialLine") || document.getElementById("wakeDraft") ||
  $("transcript")?.querySelector(".msg.user.transcribing"));
function selectingInTranscript() {
  const s = globalThis.getSelection?.();
  if (!s || s.isCollapsed || !s.rangeCount) return false;
  const t = $("transcript");
  return t.contains(s.anchorNode) || t.contains(s.focusNode);
}
/** Extends a hold: a selection in the transcript, a sheet or a full-screen viewer open
 * (anything with data-holds-view that is not hidden). */
const holdExtended = () => selectingInTranscript() || Boolean(document.querySelector(".sheet:not([hidden]), [data-holds-view]:not([hidden])"));
function nearBottom() {
  const t = $("transcript");
  return t.scrollHeight - t.scrollTop - t.clientHeight < 80;
}
function viewAtAction() {
  if (speakingNow()) return Boolean(spokenEl()) && spokenInView();
  return nearBottom();
}

/** Ask the arbiter, and go where it says. glide: a return from a hold ("smooth" even when
 * far, unless Reduce Motion). */
function viewApply(why = "", { glide = false } = {}) {
  const t = $("transcript");
  if (!t) return null;
  const now = performance.now();
  const mark = spokenEl();
  const gesture = fingerScroll() || view.scrollbar || (view.lastManualAt > 0 && now - view.lastManualAt < MOMENTUM_GAP_MS);
  // The end of speech: the bottom only if it is near (the reply was heard to its end).
  if (why === "speech-end" && !view.manualAt) view.pinned = t.scrollHeight - t.scrollTop - t.clientHeight < 0.4 * t.clientHeight;
  const d = decide({ now, holdMs: viewHoldMs(), manualAt: view.manualAt, gesture, extend: view.manualAt > 0 && holdExtended(),
    speaking: speakingNow(), mark: Boolean(mark), dictating: dictatingNow(), due: view.due, pinned: view.pinned });
  clearTimeout(view.timer);
  view.timer = null;
  if (d.ended) {
    view.manualAt = 0;
    glide = true;
    clog("view-return", { to: d.go, why: d.why });
  }
  if (d.held) view.timer = setTimeout(() => viewApply("hold-end"), d.left > 0 ? d.left + 20 : 500); // extended: look again shortly
  // The spoken sentence: the band loop is the only thing that moves the view (it does
  // nothing between two sentences or without a highlight).
  if (d.go === "speaking") {
    syncJump(d.held);
    if (glide) (center.ret = true), (center.retFrom = null);
    return (centerRun(), d);
  }
  centerStop();
  if (d.go === "leave") return (syncJump(d.held), d);
  view.due = false;
  view.newBelow = false;
  syncJump(d.held);
  const tgt = scrollTarget(d.go, { scrollTop: t.scrollTop, max: t.scrollHeight - t.clientHeight, glide, reduce: reduceMotion() });
  view.pinned = true;
  if (!tgt) return d;
  // That glide is already under way: let it land (a layout change mid-glide must not restart it).
  if (tgt.behavior === "smooth" && now < view.progUntil && view.progTop != null && Math.abs(view.progTop - tgt.top) < 2) return d;
  view.progAt = now;
  view.progUntil = now + (tgt.behavior === "smooth" ? 900 : 150);
  view.progTop = tgt.top;
  view.armed = false;
  view.pinned = tgt.top >= t.scrollHeight - t.clientHeight - 1;
  // "instant" also cancels a glide still in flight (WebKit keeps animating).
  t.scrollTo({ top: tgt.top, behavior: tgt.behavior });
  return d;
}

/** The spoken sentence kept in a band of the visible transcript (viewfollow.js bandFollower;
 * it moves smoothly, in very small steps). One requestAnimationFrame
 * loop, one layout read and one scrollTop write per frame. Inside the band nothing moves; out of
 * it, the smallest move back with a short ease. It stops when at rest, at once on a user touch,
 * wheel or scroll (the hold takes over), and when speech ends. Its writes are marked as ours
 * (progUntil): never the user's. ret: the next move is a user return (the end of a hold, Back to
 * speaking) or a user request (a play tap, Next, a scrub): a glide, to the first sentence lit that
 * is not retFrom (the one lit when asked). */
const center = { f: bandFollower(), raf: 0, ret: false, retFrom: null, rm: globalThis.matchMedia?.("(prefers-reduced-motion: reduce)") };
function glideToNext() {
  center.ret = true;
  center.retFrom = speaking.mark;
}
function centerRun() {
  if (!center.raf) center.raf = requestAnimationFrame(centerFrame);
}
function centerStop() {
  if (center.raf) cancelAnimationFrame(center.raf);
  center.raf = 0;
  center.f.reset();
}
function centerFrame(now) {
  center.raf = 0;
  const t = $("transcript");
  if (!t || view.manualAt || fingerScroll() || view.scrollbar || performance.now() - view.wheelAt < WHEEL_MS || !speakingNow()) return void center.f.reset();
  // Read (once).
  const mark = spokenEl();
  const mr = mark ? marksRect(speaking.marks) : null;
  const { box, bottom } = transcriptView(t);
  const max = t.scrollHeight - t.clientHeight;
  const lit = mr ? { top: mr.top, bottom: mr.bottom, height: mr.height } : null;
  // The sentence's identity: its clip, or during a scrub the sentence scrubbed to (a re-render that
  // wraps it in a new <mark> is the same sentence, kept still on screen).
  const key = speaking.item || (state.scrubbing && scrubShown) || mark;
  const r = center.f.frame({ now, scrollTop: t.scrollTop, max, top: box.top, bottom, key, mark: lit,
    reduce: Boolean(center.rm?.matches), glide: center.ret && Boolean(lit) && mark !== center.retFrom, chase: Boolean(state.scrubbing) });
  if (lit && mark !== center.retFrom) center.ret = false;
  // Write (once).
  if (r.top != null) {
    view.progAt = performance.now();
    view.progUntil = view.progAt + 150;
    view.progTop = r.top;
    view.armed = false;
    view.pinned = r.top >= max - 1;
    t.scrollTop = r.top;
  }
  if (!r.done) center.raf = requestAnimationFrame(centerFrame);
}

/** Something new at the bottom of the transcript: kept in view only if the view sat at the
 * bottom (and no reply is being spoken). Elsewhere it does not move; "Jump to current" shows. */
function viewContent() {
  if (!view.pinned && !speakingNow()) view.newBelow = true;
  viewApply("content");
}

/** The user's message starts (live words, a draft, a pending bubble) or is sent: its words at the
 * bottom, whatever user scroll came before (not under a finger still down). A scroll made
 * with the other thumb while the button is held is newer than the words: it holds as usual
 * until the message is sent. */
function viewVoice(why = "voice") {
  const scrolledInHold = why === "dictating" && state.hold && !state.hold.released && view.manualAt > state.hold.t0;
  if (!view.touching && !view.scrollbar && view.manualAt && !scrolledInHold) {
    view.manualAt = 0;
    clog("view-hold-end", { why });
  }
  view.due = true;
  viewApply(why);
}

/** The user asked to be at the action ("Jump to current", a play tap, a session opened). */
function viewEndHold(why, { glide = true } = {}) {
  if (view.manualAt) clog("view-hold-end", { why });
  view.manualAt = 0;
  if (!speakingNow()) view.due = true; // nothing spoken: the newest
  return viewApply(why, { glide });
}

/** The user's scroll came to rest (finger up and momentum over, the wheel quiet): scrolling back
 * to the action ends the hold. */
function viewSettle() {
  if (view.touching || view.scrollbar) return;
  if (view.manualAt) {
    view.pinned = nearBottom();
    if (!selectingInTranscript() && viewAtAction()) {
      view.manualAt = 0;
      clog("view-hold-end", { why: "back" });
    }
  }
  viewApply("settle");
}

/** "Jump to current" ("Back to speaking" while a reply is spoken): shown during a hold, or
 * when new content came below while the view was elsewhere; centred at the bottom of the
 * transcript, small, and it returns at once. */
function syncJump(held) {
  held = held || (view.newBelow && !view.pinned && !speakingNow());
  let b = document.getElementById("jumpNow");
  if (!b) {
    if (!held) return;
    b = document.createElement("button");
    b.type = "button";
    b.id = "jumpNow";
    b.className = "jump-now";
    b.textContent = "Jump to current";
    b.addEventListener("click", (e) => (e.stopPropagation(), trace.action?.("jump-now"), viewEndHold("jump")));
    for (const ev of ["pointerdown", "pointerup", "touchstart"]) b.addEventListener(ev, (e) => e.stopPropagation(), { passive: true }); // not a scrub, tap or long-press
    document.body.appendChild(b);
  }
  if (b.hidden === !held && !held) return;
  b.hidden = !held;
  if (!held) return;
  const label = speakingNow() ? "Back to speaking" : "Jump to current";
  if (b.textContent !== label) b.textContent = label;
  const { box, bottom } = transcriptView();
  b.style.left = `${Math.round(box.left + box.width / 2)}px`;
  b.style.top = `${Math.round(bottom - b.offsetHeight - 12)}px`;
}

function bindFollow() {
  const t = $("transcript");
  let saveT = null;
  t.addEventListener("scroll", () => {
    clearTimeout(saveT);
    saveT = setTimeout(saveScroll, 400); // kept for a reload
  }, { passive: true });
  window.addEventListener("pagehide", saveScroll);
  // User intent: a finger, the wheel or trackpad, the scrollbar, paging keys. A scroll event
  // counts as the user's only with one of these (or iOS momentum chained to a touchend): our own
  // scrollTo, content growth, layout shifts, the keyboard and image loads never count.
  const touchDone = () => {
    if (!view.touching) return;
    view.touching = false;
    // A scrub's finger never moved the page (no momentum after it): our own follow writes
    // landing after the lift must not count as a user flick.
    const scrub = view.scrubTouch;
    view.scrubTouch = false;
    view.touchEndAt = scrub ? 0 : performance.now();
    if (view.manualAt && !scrub) view.manualAt = view.touchEndAt; // the return time counts from the lift
    clearTimeout(view.settleT);
    view.settleT = setTimeout(viewSettle, MOMENTUM_GAP_MS + 20);
  };
  t.addEventListener("touchstart", (e) => {
    // A finger stops our glide (so what moves from here on is the user's).
    if (performance.now() < view.progUntil) t.scrollTo({ top: t.scrollTop, behavior: "instant" });
    centerStop();
    view.progUntil = 0;
    view.touching = true;
    view.scrubTouch = false;
    view.armed = true;
    // The end of this touch goes to the node it began on, even when that node has left the
    // page (the spoken sentence, centred under the finger, is unwrapped as it ends): listen
    // there too, or the view would think the finger is still down and never follow again.
    const tgt = e.target;
    if (tgt && tgt !== t) for (const ev of ["touchend", "touchcancel"]) tgt.addEventListener(ev, touchDone, { once: true, passive: true });
  }, { passive: true });
  for (const ev of ["touchend", "touchcancel"]) t.addEventListener(ev, touchDone, { passive: true });
  t.addEventListener("wheel", () => ((view.wheelAt = performance.now()), (view.progUntil = 0), centerStop()), { passive: true });
  document.addEventListener("keydown", (e) => {
    if (!/^(PageUp|PageDown|Home|End|ArrowUp|ArrowDown| )$/.test(e.key)) return;
    if (e.target?.closest?.("input, textarea, select, [contenteditable]")) return;
    view.wheelAt = performance.now();
  });
  t.addEventListener("pointerdown", (e) => {
    if (e.pointerType === "mouse" && e.target === t && e.offsetX >= t.clientWidth) view.scrollbar = true; // the scrollbar
  });
  window.addEventListener("pointerup", () => {
    if (!view.scrollbar) return;
    view.scrollbar = false;
    viewSettle();
  });
  t.addEventListener("scroll", () => {
    const now = performance.now();
    if (!isManualScroll({ now, touching: fingerScroll(), scrollbar: view.scrollbar, wheelAt: view.wheelAt, touchEndAt: view.touchEndAt,
      lastManualAt: view.lastManualAt, progAt: view.progAt, progUntil: view.progUntil })) return;
    view.lastManualAt = view.manualAt = now;
    view.armed = true;
    view.progUntil = 0;
    centerStop();
    syncJump(true);
    clearTimeout(view.settleT);
    view.settleT = setTimeout(viewSettle, MOMENTUM_GAP_MS + 20);
  }, { passive: true });
  // A selection begun in the transcript holds the view like a user scroll, and for as long
  // as it lasts; when it goes, the view may return.
  document.addEventListener("selectionchange", () => {
    if (selectingInTranscript()) {
      if (!view.manualAt) clog("view-hold", { why: "selection" });
      view.manualAt = performance.now();
      syncJump(true);
    } else if (view.manualAt) viewApply("selection-end");
  });
  // Every layout change asks again: a re-rendered reply, new text, an image that loaded, the
  // window or the transcript resized (a panel, the keyboard).
  let raf = 0;
  const relayout = () => {
    if (raf) return;
    raf = requestAnimationFrame(() => {
      raf = 0;
      const lost = !speaking.mark?.isConnected;
      if (state.scrubbing && scrubShown && lost) showScrubTarget(scrubShown); // re-rendered under a scrub
      else if (speaking.item && lost) placeSpeaking(); // its text was re-rendered
      viewApply("layout");
      // Placed again, maybe lower (content above it changed): the follower runs in this same
      // frame, so the sentence is held still on screen and never seen to jump.
      if (lost && speaking.mark?.isConnected && center.raf) {
        cancelAnimationFrame(center.raf);
        centerFrame(performance.now());
      }
    });
  };
  new MutationObserver(relayout).observe(t, { childList: true, subtree: true, characterData: true });
  t.addEventListener("load", relayout, true); // images (load does not bubble; capture sees it)
  window.addEventListener("resize", relayout);
  if (typeof ResizeObserver === "function") new ResizeObserver(relayout).observe(t);
}

const BUBBLE_SKIP = ".who, .src-tag, .replay-btn, .att-strip, .ts, .dlv, .navcut"; // a bubble's labels, not its text
function bubbleTextNodes(el) {
  const out = [];
  const skip = (n) => n.parentElement?.closest(BUBBLE_SKIP);
  const w = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  for (let n = w.nextNode(); n; n = w.nextNode()) if (!skip(n)) out.push(n);
  return out;
}

/** A DOM range over `sentence` inside bubble el (searching from character `from`). `exact`
 * ([start, end) in msgText(el), a replay's sentence) is used as is when the bubble shows its
 * text unchanged (no rendered markdown). */
function sentenceRange(el, sentence, from = 0, exact = null) {
  const nodes = bubbleTextNodes(el);
  const shown = nodes.map((n) => n.textContent).join("");
  const hit = exact && exact[1] > exact[0] && shown === msgText(el) ? exact : locateSentence(shown, sentence, from);
  if (!hit) return null;
  const at = (pos, isEnd) => {
    let acc = 0;
    for (const n of nodes) {
      const len = n.textContent.length;
      if (pos < acc + len || (isEnd && pos === acc + len)) return [n, pos - acc];
      acc += len;
    }
    const last = nodes[nodes.length - 1];
    return [last, last.textContent.length];
  };
  const r = document.createRange();
  r.setStart(...at(hit[0], false));
  r.setEnd(...at(hit[1], true));
  return { range: r, end: hit[1] };
}

/** The sentence that just started playing, whatever started it: mark its bubble as the one
 * being spoken, highlight the sentence and keep it on screen. Clears any earlier one. */
function showSpeaking(item) {
  clearSpeaking();
  markPlaying(msgForItem(item));
  const m = item?.meta;
  if (!m || (!m.replay && m.turn_id == null) || !item.text) return;
  speaking.item = item;
  speaking.from = new WeakMap(); // where each bubble's search started (a re-render places it again)
  if (!view.reading) view.due = false; // a send before this reply began is answered by it (one during it still counts at its end)
  view.reading = true; // follow-along until the queue is idle
  placeSpeaking();
}

function placeSpeaking() {
  const item = speaking.item;
  if (!item) return;
  const m = item.meta;
  const tagged = m.replay ? [] : [...document.querySelectorAll(`#transcript .msg.assistant[data-turn-id="${CSS.escape(m.turn_id)}"]`)];
  const els = tagged.length ? tagged : [msgForItem(item)].filter((el) => el?.isConnected);
  for (const el of els) {
    if (!speaking.from.has(el)) speaking.from.set(el, speaking.cursor.get(el) || 0);
    const hit = sentenceRange(el, item.text, speaking.from.get(el), m.replay ? [m.replay.start, m.replay.end] : null);
    if (!hit) continue;
    speaking.cursor.set(el, hit.end);
    return void placeMark(el, hit.range);
  }
}

/** Edit the transcript's text without moving it. WebKit lays out halfway through a Range edit
 * (surroundContents takes the rest of the bubble's text out for a moment) and clamps the
 * scroll to that shorter page: at each new sentence of a reply still streaming in, the view
 * jumped up about 200 px and the follower crawled back (measured in WebKit). The
 * text is the same height after the edit, so the scroll goes back where it was, marked ours. */
function keepScroll(edit) {
  const t = $("transcript");
  const top = t?.scrollTop;
  edit();
  if (t && top != null && t.scrollTop !== top) {
    view.progAt = performance.now();
    view.progUntil = view.progAt + 150;
    t.scrollTop = top;
  }
}

/** Wrap range (a sentence of bubble el) in the highlight and bring it on screen. */
function placeMark(el, range) {
  // Never range.extractContents: across table cells it cloned the cut cells, and unwrapping
  // left extra empty ones behind (seen in a scrub through a table).
  let marks = [];
  keepScroll(() => (marks = markRange(range, document, (n) => n.matches?.(BUBBLE_SKIP))));
  speaking.marks = marks;
  speaking.mark = marks[0] || null;
  speaking.el = el;
  view.spokeAt = performance.now();
  viewApply("speak");
}

/** Stop, barge-in, the end of a sentence or the next playback: unwrap the highlight. */
function clearSpeaking(item = null) {
  if (item && item !== speaking.item) return;
  clearMark();
  speaking.item = speaking.el = null;
}

function clearMark() {
  const marks = speaking.marks;
  if (marks.some((m) => m.isConnected)) keepScroll(() => unmarkAll(marks));
  speaking.marks = [];
  speaking.mark = null;
}

/** The bubble's text was re-rendered (turn_end): put the highlight back on the new text. */
function refreshSpeaking(el) {
  if (state.scrubbing && scrubShown) return void (speaking.mark?.isConnected || showScrubTarget(scrubShown)); // under a scrub: its sentence
  if (!speaking.item || (speaking.el && speaking.el !== el)) return;
  clearMark();
  speaking.from.set(el, 0);
  placeSpeaking();
}

// ---------- per-reply playback rate ----------
// A new reply starts at the configured speed (the Speed selector in the transport bar, saved
// per session); the bar slide below changes it for the moment only.
function replyKey(item) {
  const m = item?.meta || {};
  return m.turn_id ?? (m.replay?.el ? `el:${[...document.querySelectorAll("#transcript .msg")].indexOf(m.replay.el)}` : null);
}

function replyRateFor(item) {
  const key = replyKey(item);
  if (key == null || state.replyRate?.key === key) return;
  state.replyRate = { key, rate: null }; // a new reply: back to the configured speed (read live)
  applyRate();
}

// Rates are absolute speeds (1.3x means 1.3x). A clip is synthesized at synthSpeed() of the
// speed configured when it was queued (item.opts.speed; voicespeed.js: up to 2, a 4x reply is
// made at 2), so the audio element plays it at wanted / synthesized, pitch kept. The
// configured speed is read live, so a change of the Speed selector reaches a reply that is
// already queued (the clip sounding at once; the ones not fetched yet are made at the new speed).
const clampRate = (r) => Math.max(0.5, Math.min(4, Math.round(r * 100) / 100));
const configuredSpeed = () => (state.activeId ? voiceFor(state.activeId).speed : 1);
function wantedRate() {
  return state.tempSpeed ?? state.replyRate?.rate ?? configuredSpeed();
}
function applyRate(item = queue.playing) {
  if (item?.opts) state.clipSpeed = synthSpeed(item.opts.speed || 1); // between clips: the last one's
  queue.setRate(clampRate(wantedRate() / (state.clipSpeed || 1)));
}
/** The rate a clip starts at, set with its src (audio.js rateFor); onPlay's applyRate confirms it. */
const clipRate = (item) => clampRate(wantedRate() / synthSpeed(item?.opts?.speed ?? 1));

const fmtRate = (r) => `${Number.isInteger(r) ? r.toFixed(1) : r}x`;

// ---------- the transport bar: Previous, Play/Pause, Stop, Next, Speed ----------
// The stop / speed / next cluster beside the bubbles moved down beside the
// status pill, as media controls in the usual order. One bar, at the bottom, never over a
// bubble. transport.js decides (pure); this gathers the facts and acts through the one shared
// playback path (readFrom -> speak -> queue -> onPlay -> showSpeaking), so the highlight and
// the view follow Previous and Next the way they follow a play button.
// "Message" here is one reply bubble. tp remembers the bubble spoken last (Previous and Next
// work from it after a stop too) and how far into it the audio is.
const tp = { el: null, before: 0, catchup: false, built: false };

/** Reply bubbles that can be spoken, in page order (a collapsed routine run is skipped). */
function speakableBubbles() {
  return [...document.querySelectorAll("#transcript .msg.assistant")].filter((el) => el.getClientRects().length && msgText(el).trim());
}

/** The bubble being spoken now, else the one spoken last (if still on the page). */
function tpCurrent() {
  const el = queue.playing ? msgForItem(queue.playing) : null;
  if (el?.isConnected) return el;
  return tp.el?.isConnected ? tp.el : null;
}

function tpElapsedMs() {
  const a = queue.audio;
  const now = queue.started && a && Number.isFinite(a.currentTime) ? a.currentTime : 0;
  return (tp.before + now) * 1000;
}

/** A later reply already queued (live speech of another turn), skipping this one's rest. */
function queuedNext() {
  const key = replyKey(queue.playing);
  return queue.items.find((x) => x !== queue.playing && replyKey(x) != null && replyKey(x) !== key) || null;
}

/** Where Next goes: a later reply already queued, else the bubble after the current one (the
 * next unheard one while catching up on unheard replies). */
function tpNextTarget(list = speakableBubbles()) {
  if (queue.isActive) {
    const q = queuedNext();
    if (q) return { queued: q };
  }
  const cur = tpCurrent();
  if (!cur) return null;
  const later = list.slice(list.indexOf(cur) + 1);
  if (list.indexOf(cur) < 0) return null;
  const el = (tp.catchup && later.find((b) => b.classList.contains("unheard"))) || later[0];
  return el ? { el } : null;
}

function tpPrevTarget(list = speakableBubbles()) {
  const cur = tpCurrent();
  const i = cur ? list.indexOf(cur) : -1;
  return i > 0 ? list[i - 1] : null;
}

function tpFacts() {
  const list = speakableBubbles();
  const sc = computeState();
  const h = state.hold;
  return {
    active: queue.isActive,
    paused: queue.paused || sc === "audio-paused",
    routeHeld: queue.isActive && routeWatch.holding,
    holding: Boolean(h?.confirmed && !h.released),
    hasCurrent: Boolean(tpCurrent()),
    elapsedMs: tpElapsedMs(),
    hasPrev: Boolean(tpPrevTarget(list)),
    hasNext: Boolean(tpNextTarget(list)),
    hasUnheard: list.some((b) => b.classList.contains("unheard")),
    hasReplies: list.length > 0,
  };
}

const TP_ICONS = {
  prev: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6h2.2v12H6zM9.5 12 18 6v12z"/></svg>',
  play: '<svg class="tp-i-play" viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5v14l11-7z"/></svg>',
  pause: '<svg class="tp-i-pause" viewBox="0 0 24 24" aria-hidden="true"><path d="M7 5h3.6v14H7zM13.4 5H17v14h-3.6z"/></svg>',
  stop: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 7h10v10H7z"/></svg>',
  next: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M15.8 6H18v12h-2.2zM6 6l8.5 6L6 18z"/></svg>',
};

function buildTransport() {
  const bar = $("transport");
  if (!bar || tp.built) return bar;
  tp.built = true;
  const btn = (cls, icon) => `<button type="button" class="tp-btn ${cls}">${icon}</button>`;
  bar.innerHTML = btn("tp-prev", TP_ICONS.prev) + btn("tp-play", TP_ICONS.play + TP_ICONS.pause) + btn("tp-stop", TP_ICONS.stop) + btn("tp-next", TP_ICONS.next)
    + '<button type="button" class="tp-speed" role="slider"></button>';
  const on = (cls, fn) => bar.querySelector(cls).addEventListener("click", (e) => {
    e.stopPropagation();
    e.currentTarget.blur(); // Space stays the mic key
    fn();
  });
  on(".tp-prev", tpPrev);
  on(".tp-play", tpPlayPause);
  on(".tp-stop", tpStop);
  on(".tp-next", tpNext);
  wireSpeedButton(bar.querySelector(".tp-speed"));
  // Not a scrub, a long-press or a tap on the transcript; never the mic.
  for (const ev of ["pointerdown", "pointerup"]) bar.addEventListener(ev, (e) => e.stopPropagation());
  // The bar shows with something to play: look again when bubbles come and go.
  let raf = 0;
  new MutationObserver(() => raf || (raf = requestAnimationFrame(() => ((raf = 0), renderTransport())))).observe($("transcript"), { childList: true, subtree: true });
  return bar;
}

let tpLast = "";
function renderTransport() {
  const bar = buildTransport();
  if (!bar) return;
  const f = tpFacts();
  const v = transportView(f);
  const speed = configuredSpeed();
  const sig = JSON.stringify([v, speed, state.tempSpeed, Boolean(state.activeId)]);
  if (sig === tpLast) return;
  tpLast = sig;
  bar.hidden = !v.visible;
  bar.closest(".status-row")?.classList.toggle("with-transport", v.visible);
  bar.classList.toggle("dim", v.dim);
  bar.dataset.playing = String(v.playing);
  for (const [k, cls] of [["prev", ".tp-prev"], ["play", ".tp-play"], ["stop", ".tp-stop"], ["next", ".tp-next"]]) {
    const b = bar.querySelector(cls);
    b.disabled = !v[k].enabled;
    b.setAttribute("aria-label", v[k].label);
    b.title = v[k].label;
  }
  const sb = bar.querySelector(".tp-speed");
  const shown = state.tempSpeed ?? speed;
  const temp = state.tempSpeed != null;
  sb.textContent = fmtSpeedShort(shown);
  sb.value = String(Math.round(shown * 100) / 100); // what the checks read (as the old select's)
  sb.classList.toggle("temp", temp);
  sb.setAttribute("aria-valuemin", String(SPEED_MIN));
  sb.setAttribute("aria-valuemax", String(SPEED_MAX));
  sb.setAttribute("aria-valuenow", sb.value);
  sb.setAttribute("aria-valuetext", temp ? `${fmtSpeedShort(shown)} for now, saved ${fmtSpeedShort(speed)}` : fmtSpeedShort(shown));
  sb.setAttribute("aria-label", "Speed. Drag or arrow up or down to change it for now; tap or Enter for this session's speed");
  sb.disabled = !state.activeId;
}

/** A clip started: which bubble it is, and (a new bubble) where the reply starts counting. */
function tpOnPlay(item) {
  const el = msgForItem(item);
  if (!el || el === tp.el) return;
  tp.el = el;
  tp.before = 0;
  tp.catchup = el.classList.contains("unheard");
}

function tpOnDone(item, heard) {
  if (!heard || msgForItem(item) !== tp.el) return;
  const d = queue.audio?.duration;
  if (Number.isFinite(d)) tp.before += d;
}

function tpPlayPause() {
  const act = playAction(tpFacts());
  trace.action("transport-play", { act });
  clog("transport", { act });
  if (act === "pause") tpPause();
  else if (act === "resume") tpResume();
  else if (act === "play-on-phone") routeWatch.playOnPhone();
  else if (act === "play-unheard" || act === "play-last") {
    const list = speakableBubbles();
    const el = act === "play-unheard" ? list.filter((b) => b.classList.contains("unheard")).pop() : list[list.length - 1];
    if (el) tpRead(el);
  }
  renderTransport();
}

function tpPause() {
  queue.pause();
  speechOwner.report(true); // the paused item keeps the floor: nothing else starts meanwhile
  nowPlaying.setState("paused");
  renderStatus();
  npSync();
}

/** Resume where it was held: the clip goes on mid-sentence (the element kept it). The paused
 * item still holds the floor (one voice): if another voice took it meanwhile, the floor is
 * asked for again first (the user asked: the other voice stops, then this one goes on). */
function tpResume() {
  // Muted: a reply mute paused (or the user paused) stays where it is, silent; Play goes on from there
  // after unmute (mutemic.js). The clip in hand would otherwise sound: the queue's mute gate is
  // checked only as a clip starts.
  if (mutedBlocks(state.talkMuted)) {
    clog("resume-muted", { visible: document.visibilityState === "visible" });
    if (document.visibilityState === "visible") flash("Muted. Unmute to hear it.");
    return;
  }
  unlockAudio();
  const go = () => {
    if (queue.paused) queue.resume();
    else if (queue.started && queue.audio?.paused) queue.audio.play().catch(() => {}); // the system paused it
    speechOwner.report(false);
    nowPlaying.setState("playing");
    renderStatus();
    npSync();
  };
  if (speechOwner.token != null || !queue.playing) return go();
  speechOwner.claim({ ...claimFor(queue.playing.meta, state.activeId), kind: "resume" }).then((r) => {
    if (r.ok && queue.playing) go();
    else clog("speech-refused", { why: r.why, kind: "resume" });
  });
}

/** A quick tap on the transcript text (taptoggle.js): pause while speaking; while paused,
 * resume on the paused reply or play the tapped one; with nothing loaded, play the tapped reply
 * from the tapped word. tap: { el (the reply tapped, or null), offset (the tapped word in it) }. */
let tapPending = null; // a text tap waiting out a possible double tap
function textTap(tap) {
  if (state.hold || state.readMode || state.scrubbing) return;
  const f = tpFacts();
  const cur = tpCurrent();
  const el = tap.el?.isConnected && msgText(tap.el).trim() ? tap.el : null;
  const act = textTapAction({ active: f.active, paused: f.paused, routeHeld: f.routeHeld, onBubble: Boolean(el), onCurrent: Boolean(el && el === cur) });
  trace.action("text-tap", { act });
  clog("text-tap", { act });
  if (!act) return;
  if (act === "play-here") return void tpRead(el, tap.offset ?? 0);
  if (act === "pause") tpPause();
  else if (act === "resume") tpResume();
  else routeWatch.playOnPhone();
  renderTransport();
  const ack = tpCurrent(); // a brief, subtle dip on the spoken bubble (none under Reduce Motion)
  if (ack) {
    ack.classList.remove("tap-ack");
    void ack.offsetWidth; // restart the animation
    ack.classList.add("tap-ack");
    clearTimeout(ack._tapAckT);
    ack._tapAckT = setTimeout(() => ack.classList.remove("tap-ack"), 500);
  }
}

function tpStop() {
  trace.action("transport-stop");
  clog("transport", { act: "stop" });
  stopPlayback();
  tp.before = 0;
  np.lingerUntil = 0; // Stop: the card goes
  nowPlaying.setState("none");
  renderTransport();
  npSync();
}

/** Play bubble el and the rest of its turn, through the shared path (the view follows it). */
function tpRead(el, offset = 0) {
  tp.el = null; // counted afresh when its first clip sounds
  readFrom(el, offset);
}

function tpPrev() {
  const act = prevAction(tpFacts());
  clog("transport", { act: act || "prev-none" });
  trace.action("transport-prev", { act });
  if (act === "restart") return void tpRead(tpCurrent());
  if (act === "previous") {
    const el = tpPrevTarget();
    tpRead(el);
  }
}

function tpNext() {
  trace.action("transport-next");
  const next = tpNextTarget();
  clog("transport", { act: next ? "next" : "next-none" });
  if (!next) return;
  if (next.queued && mutedBlocks(state.talkMuted)) return void flash("Muted. Unmute to hear it."); // the held reply keeps its place
  glideToNext(); // the next reply was asked for: a glide to it
  noteStopped(); // half played counts as read
  if (next.queued) {
    // Drop the rest of this reply (unheard), then end the sentence playing.
    const key = replyKey(queue.playing);
    for (const x of queue.items.filter((x) => x !== queue.playing && replyKey(x) === key)) {
      const m = x.meta || {};
      if (m.turn_id != null && m.index != null) receipts.unheard(m.sid, m.turn_id, m.index);
      queue.items.splice(queue.items.indexOf(x), 1);
      x.controller?.abort();
      queuedKeys.delete(speechKey(m));
    }
    if (queue.paused) queue.resume();
    return void queue.skip();
  }
  tpRead(next.el); // an unheard one keeps tp.catchup on (tpOnPlay): Next goes on to the next unheard
}

/** A message back (dir -1) or on (1), never by sentence (a double press of
 *  Left / Right skips to the next or previous message). Back: the message before the
 *  one speaking (or last spoken), from its start (no restart rule); none before it: this one from
 *  its start. On: the play bar's Next. A double press's first press already skipped a sentence:
 *  when that took Right past the reply's last sentence into the next reply, it is there already
 *  (never two messages on). */
function messageSkip(dir, why) {
  const s = state.sentenceSkipped;
  const fresh = s && Date.now() - s.at < 1500 ? s : null;
  clog("transport", { act: "message-skip", dir, why });
  trace.action("message-skip", { dir });
  if (dir > 0) {
    if (fresh?.dir > 0 && fresh.reply != null && queue.playing && replyKey(queue.playing) !== fresh.reply) return "skipped";
    const had = tpNextTarget();
    tpNext();
    renderTransport();
    return had ? "skipped" : "";
  }
  const el = tpPrevTarget() || tpCurrent();
  if (!el) return "";
  tpRead(el);
  renderTransport();
  return "back";
}

/** The session's saved speed (the Speed dialog, the session menu), live on the audio. */
function tpSpeed(speed) {
  if (!state.activeId || !Number.isFinite(speed)) return;
  unlockAudio();
  if (state.replyRate) state.replyRate.rate = null; // the new speed, not a moment's slide
  state.tempSpeed = null; // a chosen session speed ends a temporary one
  updateVoice({ speed });
  applyRate();
  renderVoicePanel();
  clog("transport", { act: "speed", speed });
  renderTransport();
  renderSpeedDialog();
}

// ---------- the Speed button: drag for now, tap for the session ----------
// Press and drag up = faster, down = slower, for the moment; a tap opens a
// dialog for the session's speed. The moment's speed (state.tempSpeed) lasts the rest of this
// playback (the reply, a catch-up run played in one go, a scrub inside it) and goes back to
// the saved speed when playback ends or is stopped. It changes only the player's rate (pitch
// kept, live on the clip that is sounding): clips stay synthesized and cached at the saved
// speed, so nothing is fetched again.
function setTempSpeed(v, why) {
  const saved = configuredSpeed();
  const next = Math.round(v * 100) / 100 === Math.round(saved * 100) / 100 ? null : v;
  if (next === state.tempSpeed) return false;
  state.tempSpeed = next;
  unlockAudio();
  applyRate();
  renderTransport();
  renderSpeedDialog();
  clog("transport", { act: "speed-temp", speed: v, why });
  return true;
}

function endTempSpeed(why) {
  clearTimeout(tempEndTimer);
  if (state.tempSpeed == null) return;
  state.tempSpeed = null;
  applyRate();
  renderTransport();
  renderSpeedDialog();
  clog("transport", { act: "speed-temp-end", why });
}

// Playback went quiet: a replay restarting (scrub, Next) or the next sentence of a reply still
// being written comes right back, so the moment's speed ends only when nothing does.
let tempEndTimer = 0;
function maybeEndTempSpeed() {
  clearTimeout(tempEndTimer);
  tempEndTimer = setTimeout(() => {
    if (queue.isActive || (state.awaitingReply && state.currentTurn)) return;
    endTempSpeed("playback-end");
  }, 800);
}

const speedTick = () => {
  try { window.Capacitor?.Plugins?.Haptics?.selectionChanged?.(); } catch {}
};

function wireSpeedButton(b) {
  let press = null;
  let swallowClick = false;
  b.addEventListener("pointerdown", (e) => {
    if (b.disabled || (e.pointerType === "mouse" && e.button !== 0)) return;
    e.preventDefault(); // no text selection, no focus jump; touch-action: none keeps the page still
    press = { id: e.pointerId, x: e.clientX, y: e.clientY, t: performance.now(), base: state.tempSpeed ?? configuredSpeed(), drag: false };
    try { b.setPointerCapture(e.pointerId); } catch {}
  });
  b.addEventListener("pointermove", (e) => {
    if (!press || e.pointerId !== press.id) return;
    const dx = e.clientX - press.x, dy = press.y - e.clientY; // up is positive
    if (!press.drag && !isDrag(dx, dy)) return;
    if (!press.drag) b.classList.add("dragging");
    press.drag = true;
    if (setTempSpeed(dragSpeed(press.base, dy), "drag")) speedTick();
  });
  const end = (e, cancelled) => {
    if (!press || e.pointerId !== press.id) return;
    const p = press;
    press = null;
    b.classList.remove("dragging");
    const tap = !cancelled && isTap(e.clientX - p.x, p.y - e.clientY, performance.now() - p.t);
    // A tap opens the dialog from its click (opened here, the tap's own click would land on
    // the dialog's backdrop and close it); a drag or a long press swallows its click.
    swallowClick = !tap;
    if (!tap) setTimeout(() => (swallowClick = false), 400);
    if (p.drag) clog("transport", { act: "speed-drag-end", speed: state.tempSpeed ?? configuredSpeed() });
  };
  b.addEventListener("pointerup", (e) => end(e, false));
  b.addEventListener("pointercancel", (e) => end(e, true));
  // A tap, Enter, or an assistive tech's activate: the dialog.
  b.addEventListener("click", (e) => {
    e.stopPropagation();
    if (swallowClick) return void (swallowClick = false);
    openSpeedDialog();
  });
  b.addEventListener("keydown", (e) => {
    if (e.key !== "ArrowUp" && e.key !== "ArrowDown") return;
    e.preventDefault();
    e.stopPropagation();
    if (setTempSpeed(keySpeed(state.tempSpeed ?? configuredSpeed(), e.key === "ArrowUp" ? 1 : -1), "key")) speedTick();
  });
}

/** The session's speed: a small sheet above the transport, the session menu's choices. */
function openSpeedDialog() {
  if (!state.activeId) return;
  let dlg = $("speedDialog");
  if (!dlg) {
    dlg = document.createElement("div");
    dlg.id = "speedDialog";
    dlg.className = "speed-dialog";
    dlg.setAttribute("role", "dialog");
    dlg.setAttribute("aria-modal", "true");
    dlg.innerHTML = '<div class="sd-card"><div class="sd-title" id="speedDialogTitle"></div><div class="sd-opts" role="radiogroup" aria-labelledby="speedDialogTitle"></div>'
      + '<button type="button" class="sd-back"></button><button type="button" class="sd-done">Done</button></div>';
    dlg.setAttribute("aria-labelledby", "speedDialogTitle");
    document.body.appendChild(dlg);
    for (const ev of ["pointerdown", "pointerup"]) dlg.addEventListener(ev, (e) => e.stopPropagation());
    dlg.addEventListener("click", (e) => {
      e.stopPropagation();
      const o = e.target.closest(".sd-opt");
      if (o) return void tpSpeed(Number(o.dataset.speed));
      if (e.target.closest(".sd-back")) return void endTempSpeed("dialog");
      if (e.target === dlg || e.target.closest(".sd-done")) closeSpeedDialog();
    });
    dlg.addEventListener("keydown", (e) => {
      if (e.key === "Escape") (e.stopPropagation(), closeSpeedDialog());
    });
  }
  dlg.hidden = false;
  renderSpeedDialog();
  dlg.querySelector(".sd-opt.on, .sd-opt")?.focus({ preventScroll: true });
  clog("transport", { act: "speed-dialog" });
}

function closeSpeedDialog() {
  const dlg = $("speedDialog");
  if (!dlg || dlg.hidden) return;
  dlg.hidden = true;
  document.activeElement?.blur?.(); // Space stays the mic key
}

function renderSpeedDialog() {
  const dlg = $("speedDialog");
  if (!dlg || dlg.hidden) return;
  if (!state.activeId) return closeSpeedDialog();
  const saved = configuredSpeed();
  const s = state.sessions.find((x) => x.session_id === state.activeId);
  dlg.querySelector(".sd-title").textContent = `Speed for ${s ? displayName(s) : "this session"}`;
  const opts = speedOptions(saved);
  const cur = Math.round(saved * 100) / 100;
  dlg.querySelector(".sd-opts").replaceChildren(...opts.map((x) => {
    const o = Object.assign(document.createElement("button"), { type: "button", className: "sd-opt" + (x === cur ? " on" : ""), textContent: fmtSpeedShort(x) });
    o.dataset.speed = String(x);
    o.setAttribute("role", "radio");
    o.setAttribute("aria-checked", String(x === cur));
    return o;
  }));
  const back = dlg.querySelector(".sd-back");
  back.hidden = state.tempSpeed == null;
  back.textContent = `Back to ${fmtSpeedShort(saved)}`;
}

// ---------- the side keys while a reply speaks: a sentence back or on, and its speed ----------
// sidekeys.js: Left / Right skip a sentence within the reply; holding them
// steps the speed by 0.5x for the rest of that reply. Also the lock screen's own path when the
// app is away ("sentencePrev" / "faster" from the shell, NowPlaying.swift sideAct). The speed
// rides the Speed button's moment speed (setTempSpeed: the player's rate, pitch kept, live on
// the clip sounding: no sentence restarts, nothing is fetched again).

/** The reply an item belongs to: its turn's first bubble (a replay item and the live one of the
 *  same turn are one reply), else its turn id. */
function replyOf(item) {
  const el = msgForItem(item);
  if (el?.isConnected) return turnBubbles(el)[0] || el;
  return replyKey(item);
}

/** One step faster (dir 1) or slower (-1) while a reply is being said. "" with none (the thud). */
function speedStepNow(dir, why) {
  if (!queue.isActive) return "";
  const r = stepSpeed(wantedRate(), dir);
  if (r.limit) {
    speedLimitBuzz();
    clog("transport", { act: "speed-step", dir, limit: true, speed: wantedRate(), why });
    return "limit";
  }
  setTempSpeed(r.speed, "button");
  state.btnSpeed = { reply: replyOf(queue.playing), speed: state.tempSpeed };
  speedTick(); // a step clicks in (the same tick as a drag's step)
  clog("transport", { act: "speed-step", dir, speed: r.speed, why });
  return dir > 0 ? "faster" : "slower";
}

/** Two soft taps: it cannot go further. */
function speedLimitBuzz() {
  const h = window.Capacitor?.Plugins?.Haptics;
  try {
    h?.impact?.({ style: "LIGHT" });
    setTimeout(() => h?.impact?.({ style: "LIGHT" }), 110);
  } catch {}
}

/** A new reply starts: a speed a side key set for the last one ends (the normal speed). */
function stepSpeedFor(item) {
  const b = state.btnSpeed;
  if (!b || !item) return;
  if (state.tempSpeed == null || state.tempSpeed !== b.speed) return void (state.btnSpeed = null); // changed since by other means
  if (replyOf(item) === b.reply) return;
  state.btnSpeed = null;
  endTempSpeed("next-reply");
}

/** A sentence back (dir -1: the one before, however far into this one; the first one again
 *  at the start) or on (1: the next; past the last one the reply ends as if it
 *  finished), within the reply being said. Its speed stays. */
function sentenceSkip(dir, why) {
  const cur = queue.playing;
  if (!cur) return "";
  const reply = replyOf(cur);
  const a = queue.audio;
  const rate = Number(a?.playbackRate) || 1;
  const elapsedMs = queue.started && a && Number.isFinite(a.currentTime) ? (a.currentTime / rate) * 1000 : 0;
  // The sentence before this one in the reply, among those said (copies from earlier skips count
  // once): the latest with a lower place in the reply.
  const at = sentencePlace(cur);
  let prev = null;
  for (const h of queue.history) {
    if (h === cur || replyOf(h) !== reply) continue;
    const p = sentencePlace(h);
    if (placeBefore(p, at) && (!prev || placeBefore(sentencePlace(prev), p))) prev = h;
  }
  const samePrev = Boolean(prev);
  const nextSame = queue.items.find((x) => x !== cur);
  const hasNext = Boolean(nextSame && replyOf(nextSame) === reply);
  // skipTarget on a window of three: 0 the one before (if in this reply), 1 this one, 2 the next.
  const idx = samePrev ? 1 : 0;
  const to = skipTarget(dir, idx, idx + 1 + (hasNext ? 1 : 0));
  clog("transport", { act: "sentence-skip", dir, why, elapsedMs: Math.round(elapsedMs), to: to == null ? "end" : to - idx });
  state.sentenceSkipped = { dir, reply: replyKey(cur), at: Date.now() }; // a double press's message skip starts from this reply
  trace.action("sentence-skip", { dir, to: to == null ? "end" : to - idx });
  if (queue.paused) queue.resume();
  if (to == null || to > idx) {
    queue.skip(); // the next sentence, or past the last: the reply is over (the next reply, if any, goes on)
    return to == null ? "ended" : "next";
  }
  const copy = (it) => ({ text: it.text, opts: it.opts, meta: { ...it.meta }, promise: null, controller: null });
  // The one before, then this one again (and the rest as queued); or this one again from its start.
  queue.items.unshift(...(to < idx ? [copy(prev)] : []), copy(cur));
  queue.skip();
  return to < idx ? "back" : "again";
}

/** A sentence's place in its reply: [bubble, start] (a replay) or [0, index] (live). */
function sentencePlace(item) {
  const m = item?.meta || {};
  if (m.replay?.el) return [[...document.querySelectorAll("#transcript .msg")].indexOf(m.replay.el), Number(m.replay.start) || 0];
  return [0, Number(m.index) || 0];
}
const placeBefore = (a, b) => a[0] < b[0] || (a[0] === b[0] && a[1] < b[1]);

// ---------- scrub: move through a reply while it is spoken ----------
// While a reply plays, touch the transcript and drag sideways: each 40 px left goes one
// sentence back, each 40 px right one sentence ahead. Playback pauses and the highlight
// shows where it will continue; on release speech goes on from the highlighted sentence.
// More than 10 px vertical first is a scroll, as before.
const SCRUB_PX = 40;

/** The assistant bubbles of the turn that `el` belongs to, oldest first. */
function turnBubbles(el) {
  let first = el;
  for (let n = el.previousElementSibling; n; n = n.previousElementSibling) {
    if (!n.classList.contains("msg")) continue;
    if (n.classList.contains("user")) break;
    if (n.classList.contains("assistant")) first = n;
  }
  return turnGroup(first);
}

/** Where playback is now: {list: [{el, start, text}], index} or null. */
function scrubContext() {
  const item = queue.playing;
  if (!item) return null;
  const m = item.meta || {};
  const el = m.replay?.el || speaking.el || msgForItem(item);
  if (!el?.isConnected) return null;
  const list = [];
  for (const b of turnBubbles(el)) for (const s of splitSentences(msgText(b))) list.push({ el: b, start: s.start, text: s.text });
  if (!list.length) return null;
  let index = 0;
  if (m.replay) {
    index = Math.max(0, list.findIndex((s) => s.el === m.replay.el && s.start === m.replay.start));
  } else {
    const at = locateSentence(msgText(el), item.text, 0);
    const i = at ? list.findIndex((s) => s.el === el && s.start <= at[0] && at[0] < s.start + s.text.length) : -1;
    index = Math.max(0, i);
  }
  return { list, index };
}

let scrubShown = null; // the sentence a scrub shows now (placed again if a re-render drops it)
function showScrubTarget(s) {
  scrubShown = s;
  clearSpeaking();
  const hit = sentenceRange(s.el, s.text, s.start);
  if (hit) placeMark(s.el, hit.range); // clearSpeaking() unwraps it
}

function scrubBadge(text, x, y) {
  let b = document.getElementById("scrubBadge");
  if (!b) {
    b = document.createElement("div");
    b.id = "scrubBadge";
    b.className = "scrub-badge";
    document.body.appendChild(b);
  }
  b.hidden = !text;
  if (!text) return;
  b.textContent = text;
  b.style.left = `${Math.max(8, Math.min(innerWidth - 90, x - 40))}px`;
  b.style.top = `${Math.max(8, y - 64)}px`;
}

// Edge swipes: a drag from the outer 24 px (left edge moving right = previous session, right
// edge moving left = next) switches session, no speech. A press elsewhere is never ours, and
// we never preventDefault, so the mic swipes, discard, scrub and scrolling are untouched.
function bindEdgeSwipe() {
  let g = null;
  const blocked = () =>
    state.hold || state.readMode || state.scrubbing || document.body.classList.contains("roster-open") ||
    document.querySelector(".sheet:not([hidden])");
  document.addEventListener("pointerdown", (e) => {
    if (g?.dragging) return; // a second finger never restarts a drag
    g = null;
    if (swipeAnim) return; // a settle animation is running
    if (e.pointerType === "mouse" || (e.isPrimary === false) || blocked()) return;
    const zone = edgeZone(e.clientX, innerWidth);
    if (!zone) return;
    if (e.target.closest?.("#micBtn, #cancelBtn, .held-chip-wrap")) return; // a notice's own swipe puts it away
    g = { x: e.clientX, y: e.clientY, id: e.pointerId, dir: zone === "left" ? "prev" : "next", dragging: false, samples: [] };
  }, true);
  document.addEventListener("pointermove", (e) => {
    if (!g || e.pointerId !== g.id) return;
    const dx = e.clientX - g.x;
    const dy = e.clientY - g.y;
    g.x1 = e.clientX; g.y1 = e.clientY;
    if (!g.dragging) {
      if (inwardPx(dx, g.dir) < START_PX || Math.abs(dy) > Math.abs(dx) * MAX_SLOPE) return;
      if (blocked()) return void (g = null);
      swipeBegin(g);
    }
    g.samples.push({ t: e.timeStamp, d: inwardPx(dx, g.dir) });
    if (g.samples.length > 8) g.samples.shift();
    g.dx = dx;
    swipeMove(g);
  }, true);
  document.addEventListener("pointercancel", (e) => { if (g && e.pointerId === g.id) finish(e, true); }, true);
  document.addEventListener("pointerup", (e) => finish(e, false), true);
  function finish(e, cancelled) {
    if (!g || e.pointerId !== g.id) return;
    const d = g;
    g = null;
    if (!d.dragging) return;
    const last = d.samples[d.samples.length - 1];
    const first = d.samples.find((s) => last && last.t - s.t <= 100);
    const v = last && first && last.t > first.t ? (last.d - first.d) / (last.t - first.t) : 0;
    const inward = inwardPx(d.dx || 0, d.dir);
    swipeSettle(d, !cancelled && snapDecision({ inward, v, width: innerWidth }), { inward, v, cancelled });
  }
}

// Page carousel. While the drag runs the transcript follows the finger (transform only), a thin
// divider marks its edge, and the neighbor session's recent turns sit just off screen and slide in.
// The header name cross-fades in step. Release: finish (180 ms) then selectSession, or snap back.
let swipeAnim = null;
let swipeHold = null;
const SWIPE_MS = 180;
const buzz = (k) => { try { window.Capacitor?.Plugins?.Haptics?.[k]?.(); } catch {} };

function swipeBegin(d) {
  d.dragging = true;
  const target = neighborSession(visibleSorted(), state.activeId, d.dir, isAttachable);
  d.target = target;
  swipeRelease(swipeHold); // a previous cover pane still up
  const main = document.querySelector(".main");
  const t = $("transcript");
  main.classList.add("swiping");
  const mr = main.getBoundingClientRect(), tr = t.getBoundingClientRect();
  const mk = (cls) => { const el = document.createElement("div"); el.className = cls; main.appendChild(el); return el; };
  d.el = { t, main };
  if (target) {
    const pane = mk("swipe-pane transcript");
    pane.style.top = `${tr.top - mr.top}px`;
    pane.style.height = `${tr.height}px`;
    pane.setAttribute("aria-hidden", "true");
    d.el.pane = pane;
    const line = mk("swipe-line");
    line.style.top = pane.style.top;
    line.style.height = pane.style.height;
    d.el.line = line;
    swipePaneFill(pane, target);
    const name = $("activeName");
    const nr = name.getBoundingClientRect();
    const ghost = document.createElement("div");
    ghost.className = "active-name swipe-name";
    showHeaderName(target, ghost);
    Object.assign(ghost.style, { left: `${nr.left}px`, top: `${nr.top}px`, width: `${nr.width}px`, height: `${nr.height}px` });
    document.body.appendChild(ghost);
    d.el.ghost = ghost;
    d.el.name = name;
  }
  trace.action("session-swipe-drag", { direction: d.dir, target: target?.session_id || null });
  swipeApply(d, 0);
}

function swipeApply(d, off) {
  const W = innerWidth;
  const { t, pane, line, ghost, name } = d.el;
  const p = Math.min(1, Math.abs(off) / W);
  d.off = off;
  t.style.transform = `translate3d(${off}px,0,0)`;
  if (!pane) return;
  const home = d.dir === "prev" ? -W : W; // the neighbor waits one page away, on the side it comes from
  pane.style.transform = `translate3d(${home + off}px,0,0)`;
  const edge = d.dir === "prev" ? off : W + off; // x of the current page's edge
  line.style.transform = `translate3d(${edge}px,0,0)`;
  line.style.opacity = off === 0 ? "0" : "1";
  ghost.style.opacity = String(p);
  ghost.style.transform = `translate3d(${(d.dir === "prev" ? -1 : 1) * (1 - p) * 40}px,0,0)`;
  name.style.opacity = String(1 - p);
  name.style.transform = `translate3d(${off * 0.25}px,0,0)`;
}

function swipeMove(d) {
  if (d.raf) return;
  d.raf = requestAnimationFrame(() => {
    d.raf = 0;
    if (swipeAnim === d) return;
    swipeApply(d, dragOffset(d.dx || 0, d.dir, !!d.target, innerWidth));
  });
}

function swipeClean(d, keepPane = false) {
  const { t, main, pane, line, ghost, name } = d.el;
  for (const el of [t, name]) if (el) { el.style.transition = ""; el.style.transform = ""; el.style.opacity = ""; }
  line?.remove();
  ghost?.remove();
  if (!keepPane) { pane?.remove(); main.classList.remove("swiping"); }
}

function swipeSettle(d, commit, why) {
  if (d.raf) { cancelAnimationFrame(d.raf); d.raf = 0; }
  const W = innerWidth;
  const doCommit = commit && !!d.target;
  const { t, pane, line, ghost, name } = d.el;
  swipeAnim = d;
  const final = doCommit ? (d.dir === "prev" ? W : -W) : 0;
  const tr = `transform ${SWIPE_MS}ms ease-out, opacity ${SWIPE_MS}ms ease-out`;
  for (const el of [t, pane, line, ghost, name]) if (el) el.style.transition = tr;
  swipeApply(d, final);
  if (line && doCommit) line.style.opacity = "0";
  if (!d.target && inwardPx(d.dx || 0, d.dir) >= MIN_DX) buzz("impact"); // end of the list
  trace.action("session-swipe", { direction: d.dir, target: doCommit ? d.target.session_id : null, snap: doCommit ? "commit" : why.cancelled ? "cancel" : "back", inward: Math.round(why.inward), v: Math.round(why.v * 100) / 100 });
  setTimeout(() => {
    if (doCommit) {
      buzz("selectionChanged");
      swipeHold = d;
      swipeClean(d, true); // the neighbor pane stays over the page until the new transcript is in
      pane.style.transition = "";
      pane.style.transform = "none";
      selectSession(d.target.session_id, { by: "swipe" });
      setTimeout(() => swipeRelease(d), 1500); // never leave it up if the load stalls
    } else {
      swipeClean(d);
    }
    swipeAnim = null;
  }, SWIPE_MS + 20);
}

/** The new session's transcript is rendered: drop the cover pane. */
function swipeRelease(d = swipeHold) {
  if (!d || swipeHold !== d) return;
  swipeHold = null;
  d.el.pane?.remove();
  d.el.main.classList.remove("swiping");
}

const turnCache = {}; // session id -> last turns seen (history or a swipe peek)

function swipePaneFill(pane, s) {
  const render = (msgs) => {
    if (!pane.isConnected) return;
    pane.textContent = "";
    const rows = (msgs || []).filter((m) => m.text).slice(-12);
    if (!rows.length) {
      const e = document.createElement("div");
      e.className = "swipe-skel";
      e.textContent = msgs ? "No history yet." : displayName(s);
      pane.appendChild(e);
      return;
    }
    for (const m of rows) {
      const el = document.createElement("div");
      if (m.role === "compaction") { // not the user's message: a small centred note
        el.className = "msg system";
        el.textContent = compactionLabel(m);
        pane.appendChild(el);
        continue;
      }
      const user = m.role === "user";
      let text = String(m.text || "");
      if (user) text = stripBridgeNote(text);
      if (user && (SYSTEM_RE.test(text) || isFleetPrompt(text))) { el.className = "msg system"; el.textContent = text.slice(0, 120); }
      else {
        el.className = `msg ${user ? "user" : "assistant"}`;
        el.textContent = text.length > 600 ? text.slice(0, 598) + "..." : text;
      }
      pane.appendChild(el);
    }
    pane.dataset.rows = String(rows.length);
  };
  const cached = turnCache[s.session_id];
  render(cached || null);
  if (!cached) {
    api.transcript(s.session_id, 12).then((msgs) => { turnCache[s.session_id] = msgs; render(msgs); }).catch(() => {});
  }
}

function bindScrub() {
  const t = $("transcript");
  let g = null;
  t.addEventListener("pointerdown", (e) => {
    g = null;
    if (!queue.isActive || state.talkMuted || state.hold || state.readMode || e.target.closest(".replay-btn")) return; // muted: the held reply keeps its place
    if (e.clientX < 24 || e.clientX > innerWidth - 24) return; // the edges belong to the system
    // A mouse (desktop) scrubs only on the reply being read; anywhere else a drag selects text.
    const mouse = e.pointerType === "mouse";
    if (mouse && (e.button !== 0 || !scrubContext()?.list.some((s) => s.el.contains(e.target)))) return;
    g = { x: e.clientX, y: e.clientY, id: e.pointerId, active: false, steps: 0, ctx: null, mouse };
  });
  t.addEventListener("pointermove", (e) => {
    if (!g || e.pointerId !== g.id) return;
    const dx = e.clientX - g.x;
    const dy = e.clientY - g.y;
    if (!g.active) {
      if (Math.abs(dy) > 10 && Math.abs(dy) >= Math.abs(dx)) return void (g = null); // a scroll
      if (Math.abs(dx) <= 10) return;
      g.ctx = scrubContext();
      if (!g.ctx) return void (g = null);
      g.active = true;
      state.scrubbing = true;
      // Not a user scroll (the same scrolling as while speaking): the view
      // follows the scrubbed-to sentence in the band, and a user hold ends (the user is at the speech).
      if (!g.mouse) view.scrubTouch = true;
      if (view.manualAt) clog("view-hold-end", { why: "scrub" });
      view.manualAt = 0;
      queue.pause();
      try {
        t.setPointerCapture(g.id);
      } catch {}
      const n = prefs.get("scrubHints", 0);
      if (n < 3) {
        prefs.set("scrubHints", n + 1);
        window.fvToast?.("Scrubbing: left goes back, right goes ahead; let go to play from the highlight", "info");
      }
      clog("scrub-start", { at: g.ctx.index, of: g.ctx.list.length });
      showScrubTarget(g.ctx.list[g.ctx.index]);
    }
    const last = g.ctx.list.length - 1;
    const target = Math.max(0, Math.min(last, g.ctx.index + Math.round(dx / SCRUB_PX)));
    const steps = target - g.ctx.index;
    if (steps !== g.steps) {
      g.steps = steps;
      showScrubTarget(g.ctx.list[target]);
      try {
        window.Capacitor?.Plugins?.Haptics?.selectionChanged?.();
      } catch {}
    }
    scrubBadge(steps < 0 ? `back ${-steps}` : steps > 0 ? `ahead ${steps}` : "here", e.clientX, e.clientY);
  });
  const end = (e) => {
    if (!g || (e && e.pointerId !== g.id)) return;
    const done = g;
    g = null;
    if (!done.active) return;
    state.scrubbing = false;
    scrubBadge(null);
    clog("scrub-end", { from: done.ctx.index, steps: done.steps });
    const s = done.ctx.list[done.ctx.index + done.steps];
    if (!done.steps) {
      // Let go where it was: carry on, its highlight kept (it is the sentence playing).
      if (speaking.mark) speaking.item = queue.playing;
      else clearSpeaking();
      return void queue.resume();
    }
    clearSpeaking();
    const t0 = performance.now();
    readFrom(s.el, s.start); // from the highlighted sentence, normal speed
    center.ret = false; // the view is at that sentence already: the follow pace, not a glide
    const first = queue.items[0];
    state.scrubResume = first ? { t0, item: first, cached: ttsReady(first.text, first.opts) } : null;
  };
  t.addEventListener("pointerup", end);
  t.addEventListener("pointercancel", end);
  // While scrubbing, the page must not scroll under the finger; no callout while held.
  t.addEventListener("touchmove", (e) => state.scrubbing && e.preventDefault(), { passive: false });
  t.addEventListener("contextmenu", (e) => state.scrubbing && e.preventDefault());
  t.addEventListener("selectstart", (e) => g?.mouse && e.preventDefault()); // a mouse drag on the playing reply scrubs, never selects
}

/** Character offset in el's text under the point (x, y), snapped to a word start. */
function offsetAtPoint(el, x, y) {
  const text = msgText(el);
  const box = ensureSentenceSpans(el, text);
  let node = null;
  let off = 0;
  if (document.caretRangeFromPoint) {
    const r = document.caretRangeFromPoint(x, y);
    if (r) [node, off] = [r.startContainer, r.startOffset];
  } else if (document.caretPositionFromPoint) {
    const p = document.caretPositionFromPoint(x, y);
    if (p) [node, off] = [p.offsetNode, p.offset];
  }
  if (!node || !box.contains(node)) return null;
  const walker = document.createTreeWalker(box, NodeFilter.SHOW_TEXT);
  let total = 0;
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    if (n === node) return wordStartAt(text, total + off);
    total += n.textContent.length;
  }
  return null;
}

function placeCaret(el, offset) {
  let caret = document.getElementById("readCaret");
  if (!caret) {
    caret = document.createElement("div");
    caret.id = "readCaret";
    caret.className = "read-caret";
    document.body.appendChild(caret);
  }
  const box = ensureSentenceSpans(el, msgText(el));
  const walker = document.createTreeWalker(box, NodeFilter.SHOW_TEXT);
  let total = 0;
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    const len = n.textContent.length;
    if (offset <= total + len) {
      const r = document.createRange();
      r.setStart(n, Math.max(0, offset - total));
      r.collapse(true);
      const rect = r.getClientRects()[0] || r.getBoundingClientRect();
      Object.assign(caret.style, { left: `${rect.left - 1}px`, top: `${rect.top}px`, height: `${Math.max(16, rect.height)}px` });
      caret.hidden = false;
      return;
    }
    total += len;
  }
}

function hideCaret() {
  const c = document.getElementById("readCaret");
  if (c) c.hidden = true;
}

function bindReplayGestures() {
  const t = $("transcript");
  const selecting = () => Boolean(String(window.getSelection?.() || "").trim()); // the user is selecting text (desktop)
  t.addEventListener("click", (e) => {
    if (selecting()) return; // a drag that selected text is not a tap
    const el = e.target.closest(".msg.assistant");
    if (el && !e.target.closest(".replay-btn") && el.classList.contains("unplayed")) markRead(el, "tapped");
  });
  let press = null;
  let tapProbe = null; // a press that may turn out to be a text tap (play/pause) or a drag (never)
  t.addEventListener("pointerdown", (e) => {
    // A second press right after a text tap: a double tap selecting a word, so neither counts.
    if (tapPending && isSecondTap(tapPending, e.clientX, e.clientY, performance.now())) {
      clearTimeout(tapPending.timer);
      tapPending = null;
      tapProbe = null;
      return;
    }
    if (e.target.closest(".replay-btn")) return; // its own click plays or stops
    if (e.pointerType === "mouse" && e.button !== 0) return; // right-click: the context menu, nothing of ours
    if (e.target.closest?.("a.msg-link")) return; // a link: its tap opens it, its long-press is the system's link menu
    if (state.hold) return; // the other thumb while holding the mic: just scrolling
    tapProbe = { x: e.clientX, y: e.clientY, t0: performance.now(), id: e.pointerId, el: e.target.closest(".msg.assistant"),
      interactive: Boolean(e.target.closest?.(NOT_A_TEXT_TAP) || inlineCodeAt(e.target)), selected: selecting() };
    if (queue.isActive) return; // speaking or paused: a tap pauses, resumes or plays, a drag scrubs; no long-press read
    const el = e.target.closest(".msg.assistant");
    if (!el || e.target.closest(".replay-btn") || !msgText(el).trim()) return;
    // A mouse press leaves text selection alone until it proves to be a still hold; a touch
    // press blocks it at once (iOS would start its own selection and cancel the long-press).
    const mouse = e.pointerType === "mouse";
    // A quote (a drafted message for the user to send on) is text to select and copy: a touch
    // long-press there is the system's text selection, never read-from-here (otherwise it is
    // not selectable in the app). Its tap still plays or pauses.
    if (!mouse && e.target.closest?.(".md-body blockquote")) return;
    press = { el, x: e.clientX, y: e.clientY, id: e.pointerId, t0: performance.now(), onCode: !!inlineCodeAt(e.target), mouse };
    if (!mouse) t.classList.add("pressing");
    press.timer = setTimeout(() => {
      if (press.mouse && selecting()) return void (press = null); // a small drag selected text: leave it
      if (press.mouse) window.getSelection?.().removeAllRanges();
      const off = offsetAtPoint(el, press.x, press.y);
      state.readMode = { el, offset: off ?? 0 };
      t.classList.add("read-mode");
      placeCaret(el, state.readMode.offset);
      try {
        t.setPointerCapture(press.id);
      } catch {}
    }, LONG_PRESS_MS);
  });
  t.addEventListener("pointermove", (e) => {
    if (!press) return;
    if (state.readMode) {
      if (press.mouse) window.getSelection?.().removeAllRanges();
      const off = offsetAtPoint(state.readMode.el, e.clientX, e.clientY);
      if (off != null && off !== state.readMode.offset) {
        state.readMode.offset = off;
        placeCaret(state.readMode.el, off);
      }
    } else if (Math.hypot(e.clientX - press.x, e.clientY - press.y) > 10) {
      clearTimeout(press.timer); // a scroll, not a long-press
      press = null;
      t.classList.remove("pressing");
    }
  });
  const end = (read, e) => {
    const p = press;
    if (p) clearTimeout(p.timer);
    press = null;
    t.classList.remove("pressing", "read-mode");
    hideCaret();
    const m = state.readMode;
    state.readMode = null;
    if (m && read) return readFrom(m.el, m.offset);
  };
  t.addEventListener("pointerup", (e) => {
    const p = tapProbe;
    tapProbe = null;
    // A quick, still tap on the text plays, pauses or resumes (taptoggle.js). Scrolls, drags,
    // long-presses, links, buttons and images never do.
    if (p && p.id === e.pointerId && !state.readMode && isQuickTap({ interactive: p.interactive, selected: p.selected,
      hold: Boolean(state.hold), scrubbing: Boolean(state.scrubbing), dx: e.clientX - p.x, dy: e.clientY - p.y, ms: performance.now() - p.t0 })) {
      end(false, e); // no long-press: just clear the press
      // Acted on once a double tap (word selection) is ruled out.
      const tap = { el: p.el, offset: p.el ? offsetAtPoint(p.el, p.x, p.y) : null }; // the word now, before the view moves
      tapPending = { x: p.x, y: p.y, at: performance.now(), timer: setTimeout(() => ((tapPending = null), textTap(tap)), TEXT_DOUBLE_TAP_MS) };
      return;
    }
    end(true, e);
  });
  // Once the caret is up, a cancel is the system taking the touch (iOS long-press
  // recognisers), not a scroll: read from the caret anyway. Before that it was a scroll.
  t.addEventListener("pointercancel", (e) => {
    tapProbe = null; // the browser took the touch for a scroll: not a tap
    end(Boolean(state.readMode), e);
  });
  // While choosing a word: no scrolling, no iOS selection or callout menu.
  t.addEventListener("touchmove", (e) => state.readMode && e.preventDefault(), { passive: false });
  t.addEventListener("contextmenu", (e) => ((press && !press.mouse) || state.readMode) && e.preventDefault());
  t.addEventListener("selectstart", (e) => ((press && !press.mouse) || state.readMode) && e.preventDefault());
}

// ---------- copy: code blocks and quotes (their button) and inline code (a short tap) ----------
/** Copy from a tap and say so. Called synchronously from the click (the clipboard needs the gesture). */
function copyFromTap(text, el) {
  if (!text) return;
  copyText(text).then((how) => {
    const kind = el.classList.contains("quote-copy") ? "quote" : el.classList.contains("code-copy") ? "block"
      : el.classList.contains("msg-copy") ? "message" : "inline";
    clog("copy", { how: how || "failed", chars: text.length, kind }); // never the text
    if (!how) return void window.fvToast?.("Could not copy to the clipboard", "error");
    try {
      window.Capacitor?.Plugins?.Haptics?.impact?.({ style: "LIGHT" });
      navigator.vibrate?.(10);
    } catch {}
    el.classList.add("copied");
    clearTimeout(el._copiedT);
    el._copiedT = setTimeout(() => el.classList.remove("copied"), 1400);
    const r = el.getBoundingClientRect();
    document.querySelector(".copy-chip")?.remove();
    const chip = document.createElement("div");
    chip.className = "copy-chip";
    chip.textContent = "Copied";
    chip.setAttribute("role", "status");
    Object.assign(chip.style, { left: `${Math.max(40, Math.min(innerWidth - 40, r.left + r.width / 2))}px`, top: `${Math.max(8, r.top)}px` });
    document.body.appendChild(chip);
    setTimeout(() => chip.remove(), 1200);
  });
}

/** Inline code copies on a short, still tap. A tap that stops a replay, a long-press (read from
 *  here), a drag, a scroll or a text selection (desktop) stays what it was. */
function bindInlineCopy() {
  const t = $("transcript");
  let down = null;
  t.addEventListener("pointerdown", (e) => {
    const el = inlineCodeAt(e.target);
    down = el ? { el, x: e.clientX, y: e.clientY, t0: performance.now(), busy: !!(state.replay || state.hold || state.readMode) } : null;
  }, true);
  t.addEventListener("click", (e) => {
    const d = down;
    down = null;
    const el = inlineCodeAt(e.target);
    if (!d || el !== d.el || d.busy || state.readMode || state.scrubbing) return;
    if (performance.now() - d.t0 >= LONG_PRESS_MS || Math.hypot(e.clientX - d.x, e.clientY - d.y) > 10) return;
    if (String(window.getSelection?.() || "").trim()) return; // the user is selecting text (desktop): leave it
    e.stopPropagation(); // a copy, not a tap on the message (it does not mark it read)
    copyFromTap(codeText(el.textContent), el);
  }, true);
}

// ---------- links: a tap opens it outside the app, never a tap on the message ----------
/** Capture phase on the transcript, so the message's own click (mark read) never sees it.
 *  Long-press is left to the system (iOS link menu, desktop context menu). */
function bindLinks() {
  const t = $("transcript");
  let down = null;
  t.addEventListener("pointerdown", (e) => (down = { x: e.clientX, y: e.clientY }), true);
  t.addEventListener("click", (e) => {
    const a = e.target.closest?.("a.msg-link");
    if (!a || !t.contains(a)) return;
    e.stopPropagation();
    if (state.readMode || state.scrubbing) return void e.preventDefault();
    // A drag is not a tap: a mouse drag inside a link (Chrome ends it with a click) or one that selected its text.
    if (down && e.detail && Math.hypot(e.clientX - down.x, e.clientY - down.y) > 10) return void e.preventDefault();
    const sel = window.getSelection?.();
    if (sel && !sel.isCollapsed && String(sel).trim() && sel.containsNode(a, true)) return void e.preventDefault();
    const href = a.getAttribute("href");
    const copyLink = () =>
      copyText(href).then((ok) => window.fvToast?.(ok ? "Link copied: paste it in your browser" : "Could not open the link", ok ? "info" : "error"));
    const how = openExternal(href, window, () => {
      clog("link-open", { how: "native-failed" });
      copyLink(); // the Mac shell could not open it: copy instead
    });
    clog("link-open", { how: how || "refused", host: (() => { try { return new URL(href).host; } catch { return ""; } })() });
    if (how === "default") return; // the anchor's own target=_blank: a new tab, or Safari from the iOS shell
    e.preventDefault();
    if (how === "copy") copyLink();
  }, true);
}

// ---------- read-awareness: what the user heard and saw of each reply ----------
const receipts = new ReceiptTracker((id, body) => api.receipt(id, body));

function bubbleVisible(turnId, el = liveBubbles[turnId ?? "_"]) {
  if (document.visibilityState !== "visible") return false;
  const t = $("transcript");
  if (!el || !el.isConnected) return false;
  const a = el.getBoundingClientRect();
  const b = t.getBoundingClientRect();
  return a.bottom > b.top && a.top < b.bottom && a.height > 0;
}

/** The newest reply's turn id when its bubble is inside the transcript's visible area. */
function lastReplyShown() {
  const el = [...document.querySelectorAll("#transcript .msg.assistant[data-turn-id]")].pop();
  return el && bubbleVisible(null, el) ? el.dataset.turnId : null;
}

// ---------- wait cues (tick, chime, the thinking loop while waiting) ----------
const cues = new Cues({ enabled: prefs.get("cuesOn", true), levelDb: prefs.get("cuesDb", -24), sound: prefs.get("cuesSound", "tone"), createAudio: () => routeWatch.gate(makeAudio(), "cue") });
// A remote button's press and release, heard (presssound.js): Bluetooth buttons (buttonmap.js)
// and Flic presses over HTTP (remotebutton.js). Cues on the cue players, never speech.
const pressSoundsOn = () => prefs.get("pressSounds", true) !== false;
const pressSounds = new PressSounds({ play: (name) => cues.tap(name), enabled: pressSoundsOn, log: (ev, d) => clog(ev, d) });
// A remote button's talk waits a moment after release (holdback.js): Cancel takes it back, Send
// silently makes it silent, both from the talk button's taps or a side button (one code path).
const holdBack = new HoldBack({ log: (ev, d) => clog(ev, d) });
const holdBackMs = () => holdBackSec(prefs.get("buttonHoldBackSec", null)) * 1000;
/** A verdict on the held message: "cancel" (nothing sent, the falling cancel cue), "quiet" (sent
 *  silently, the "shh"), "send" (it goes now). False: nothing held any more (already posted). */
function holdBackAct(kind) {
  if (kind === "join") return holdBackJoin();
  if (!holdBack.act(kind)) return false;
  if (kind === "cancel") cancelUtterance("Taken back"); // the transcription in flight ends; nothing is posted
  return true;
}

/** A slipped finger (holdback.js "join"): the talk released a moment ago was pressed
 *  again inside its window and held past the tap line. The same message goes on: the held clip
 *  is carried into the hold now running (its release sends both as one), never posted alone.
 *  No live hold to carry it (released or cancelled meanwhile): it goes now, as before. */
function holdBackJoin() {
  const h = state.hold;
  const hb = holdBack.cur;
  if (!h || h.released || h.cancelled || h.target || !hb || hb.verdict || hb.posted || hb.token !== h.token) return holdBackAct("send");
  if (!holdBack.act("join")) return false;
  h.carry = hb.clip || Promise.resolve(null);
  h.carried = (h.carried || 0) + 1;
  clog("hold-join", { afterMs: Math.round(performance.now() - (h.t0 || performance.now())) });
  return true;
}

function unlockAudio() {
  queue.unlock();
  cues.unlock();
  if (state.micOn) vad.resumeContext();
}

// ---------- thinking sound: from the user's send until the answer starts speaking ----------
// It covers tool calls and thinking inside the turn that answers the user, and nothing else:
// it starts only on the user's own send, pauses (and comes back) while other speech plays,
// stops when the first sentence of a turn that began after that send starts playing
// (or that turn ends without prose, an error, a detach), and gives up after 3 minutes.
const THINK_CAP_MS = 3 * 60 * 1000;
cues.onFail = (err) => clog("pad-failed", { err: String(err?.name || err), thinking: thinking.since > 0 });
const thinking = { since: 0, timer: null };
const answerTurns = new Map(); // turn id of a turn aimed at the user -> when this page first saw it

function startThinking(since = Date.now(), sid = state.activeId) {
  if (sid !== state.activeId) return; // switched away while the send was in flight
  thinking.since = since;
  clearTimeout(thinking.timer);
  thinking.timer = setTimeout(() => stopThinking("cap"), THINK_CAP_MS);
  claimAudio("thinking");
  syncSound(); // the thinking sound, unless speech, a send or the user's voice has the floor (statesound.js)
  clog("thinking-start");
  // A user message went while the page is away (the Action button, the lock screen): the
  // shell's background voice takes the turn now, as at a hide with a turn in flight.
  bgArmAway("thinking");
}

function stopThinking(why) {
  if (!thinking.since) return;
  clog("thinking-stop", { why, ms: Date.now() - thinking.since });
  thinking.since = 0;
  clearTimeout(thinking.timer);
  syncSound();
}

// ---------- the three state sounds (statesound.js): listening > sending > thinking ----------
// Listening is the "you are being recorded" truth, so it needs capture live: a hold once it is
// known to be one (250 ms) and its capture runs; hands-free only from the start of an utterance
// to its end (an idle hands-free, and Waiting for Hey, are silent); a "Hey X" message (or a
// follow-up, a watch message) while it is being taken, not while it asks "send or cancel?".
// Setting fleetvoice.listenSound (default on) turns the listening loop off; the others stay.
function soundInputs() {
  const h = state.hold;
  const pressed = Boolean(h && !h.released);
  const micLive = Boolean(state.micOn && vad.running);
  const holdLive = pressed && h.confirmed && (h.viaVad || h.live);
  const tailLive = holdTailListening() && Boolean(h.viaVad || h.live); // talking went on after the lift: still listening
  const segLive = Boolean(state.seg?.cued && micLive && !standbyIdle());
  const d = state.dict;
  const dictLive = Boolean(d && !d.finishing && !d.asking && micLive);
  return {
    // A released talk waiting out its hold-back moment (taps may still decide it) is still the user's
    // turn at the mic: no loop in between (the thinking pad would blip before the send starts).
    pressed: pressed || Boolean(holdBack.windowOpen),
    listening: holdLive || tailLive || segLive || dictLive,
    sending: sendSound.due,
    thinking: thinking.since > 0 && !state.disconnected,
    speaking: queue.isActive,
    muted: state.talkMuted || Boolean(state.bgArmed), // away: the shell plays the sounds (bgvoice.js)
    cuesOn: cues.enabled,
    listenSound: prefs.get("listenSound", true) !== false,
  };
}
function syncSound() {
  try {
    const inp = soundInputs();
    stateSound.set(inp);
    pineWatch.sync({ name: npTitle(), listening: inp.listening, sending: inp.sending, thinking: inp.thinking });
  } catch {} // called from early hooks too, before everything it reads exists
}
setInterval(syncSound, 250); // a backstop: the hooks above and below call it on every change

// ---------- confirm only (hold, swipe left or right) ----------
// The message is sent as usual (markConfirmOnly on its delivery record); its reply is not
// spoken by itself: a done cue when it ends, the reply stays outlined as unheard, its play
// button works. Per-message client state tied to that send: the turn id the bridge gives the
// delivered message (its reply carries it), in confirmTurns and also kept in localStorage
// (quietTurns) so a reconnect or reload does not speak it either. Nothing is told to the
// agent and talk-back is not muted.
const QUIET_KEEP_MS = 6 * 3600 * 1000;
const quietTurns = new Map(prefs.get("quietTurns", []).filter((x) => x && Date.now() - x.t < QUIET_KEEP_MS).map((x) => [x.turn, x]));
function markQuietTurn(sid, turn) {
  if (turn == null) return;
  quietTurns.set(turn, { sid, turn, t: Date.now() });
  prefs.set("quietTurns", [...quietTurns.values()].slice(-30));
}
/** Is this the reply to a confirm-only send? */
function isQuietTurn(turn) {
  return turn != null && (confirmTurns.has(turn) || quietTurns.has(turn));
}

function noteAnswerTurn(turnId) {
  if (turnId && !answerTurns.has(turnId)) answerTurns.set(turnId, Date.now());
  if (answerTurns.size > 200) answerTurns.delete(answerTurns.keys().next().value);
}

/** Is turnId the reply to the user's latest message (a turn that began after it)? */
function answersLatest(turnId) {
  const seen = answerTurns.get(turnId);
  return seen != null && thinking.since > 0 && seen >= thinking.since;
}

function activeIsRelay() {
  return state.sessions.find((s) => s.session_id === state.activeId)?.mode === "relay";
}

// ---------- speech output ----------
const SPEAK_GAP_MS = 600; // the status pill (computeState): a gap between two sentences
let soundedAt = 0; // last time computeState saw a clip sounding
let statusPoll = null; // renderStatus looking again while anything is queued
// The one speech owner (speechowner.js; the shell's SpeechOwner.swift is the authority in the
// iPhone app): every clip asks for the floor first, a reply is said at most once per device, and
// the page stops at once when the floor goes to another voice.
const speechOwner = new SpeechOwnerClient({ plugin: window.Capacitor?.Plugins?.SpeechOwner || null, log: clog });
speechOwner.reset();
async function speechGate(item) {
  // Away (locked, another app) with the shell's background voice: it says the reply, not this
  // page (the page once took a reply behind the lock screen and nothing was heard).
  // The queue goes to the shell (bgArm flushes it), so this clip is not played here.
  if (bgArmAway("speech", item)) return false;
  const c = claimFor(item?.meta, state.activeId);
  const r = await speechOwner.claim(c);
  if (!r.ok && r.why !== "cancelled") clog("speech-refused", { why: r.why, kind: c.kind, turn: c.turn || null });
  return r.ok;
}
// The shell gave the floor to another voice (the user asked for something, a talk started, two voices
// were heard): what is being said stops for good, as on a hold (unheard, replayable). Away, when
// it took the floor because this page was not heard (by "silent", SpeechOwner rule 8), what is
// queued goes to the shell's background voice instead.
speechOwner.onRevoked((e) => {
  if (!queue.isActive) return;
  if (e?.by === "silent" && bgArmAway("silent")) return;
  // A talk the app started (VoiceBarge "ptt-..." or "action-..."): paused until it ends (talkpause.js).
  if (talkRevoke(e?.by)) return nativeTalkPause(e.by);
  bargeIn();
  settleBargeIn(true, { interrupt: false });
});
const queue = new SpeechQueue({
  // iPhone app: native playback in the foreground (native-engine.js); held while the headset
  // is taken away (routewatch.js). Its clips carry the page's grant: the shell refuses one
  // without the floor (speechowner.js).
  createAudio: () => {
    const a = makeAudio();
    a.speechGrant = () => speechOwner.grant();
    return routeWatch.gate(a, "speech");
  },
  gate: speechGate,
  // The next sentences of a reply are fetched while one plays: two always, up to four while
  // short (a small budget of words), so a dropped link finds more of the reply already here.
  prefetch: 4,
  prefetchChars: 500,
  // Checked as each clip is about to play, not when it was enqueued: only the active
  // session speaks. A reply of another session goes to its held list (chip) instead.
  shouldPlay: (item) => {
    const m = item.meta || {};
    // The last word on mute (talkback.js): whatever path queued it (a resume after a barge-in,
    // Previous, a held list), a clip about to sound while muted is dropped.
    if (mutedBlocks(state.talkMuted, m)) return (clog("play-dropped-muted", { turn: m.turn_id ?? null, replay: Boolean(m.replay) }), false);
    if (m.system || !m.sid || m.sid === state.activeId) return true;
    if (m.turn_id != null && !m.replay && !m.force) holdForSession(m.sid, item.text, m);
    clog("play-dropped-other-session", { sid: m.sid, turn: m.turn_id });
    return false;
  },
  fetchAudio: (text, opts, signal, how) => ttsCached(text, opts, signal, how),
  // A clip that does not come (audio.js CLIP_BUDGET): said in the log at each step; a clip given
  // up is the "ESLOW" error below (the sentence stays unheard, the next one plays).
  onSlow: (item, stage, ms) => {
    const m = item?.meta || {};
    clog("tts-wait", { stage, ms: Math.round(ms), chars: item?.text?.length || 0, turn: m.turn_id ?? null, index: m.index ?? null, system: Boolean(m.system) });
  },
  rateFor: (item) => clipRate(item),
  onChange: () => {
    syncActivity();
    renderTransport(); // Next lights up when a later reply is queued
    if (!queue.isActive && state.wasSpeaking) {
      state.lastPlaybackEnd = Date.now();
      clog("playback-end", { ctx: vad.contextState() });
      if (state.micOn) vad.resumeContext(); // iOS can leave it interrupted after output
    }
    state.wasSpeaking = queue.isActive;
    vad.setStrict(queue.isActive);
    syncSound(); // speech ended: a loop still due comes back (still thinking: the thinking sound)
    if (!queue.isActive) {
      speechOwner.cancelWaits(); // a clip still waiting for the floor gives up
      speechOwner.release("idle"); // nothing to say: the floor goes back
      if (state.tempSpeed != null) maybeEndTempSpeed();
      markPlaying(null); // stopped, barged in on, or finished
      restoreMarkdown();
      clearSpeaking();
      view.spokeAt = 0;
      view.reading = false;
      // The bottom, only if it is near; not when a replay took over (a scrub, Next, Previous):
      // that one is followed as it is asked (readFrom), no glide added here.
      setTimeout(() => (queue.isActive ? viewApply("replay") : viewApply("speech-end", { glide: true })), 0);
      state.replay = null;
      state.leadSeq = null; // a "To your latest:" is only for a reply that follows its "From earlier:" run
    }
    renderStatus();
  },
  onPlay: (item) => {
    if (item) clipSounded(...leadText(item.text, item.opts), item); // tts-first-audio: asked to audible, phone or Mac
    replyRateFor(item);
    stepSpeedFor(item); // a speed a side key set lasts its reply only
    applyRate(item);
    tpOnPlay(item);
    // The user's answer starts speaking: the wait is over. Anything else (a background report,
    // the tail of an older reply) only pauses the thinking sound until it is done.
    claimAudio("speech");
    if (thinking.since && answersLatest(item?.meta?.turn_id)) stopThinking("spoken");
    else syncSound(); // other speech only pauses the loop until it is done
    handoffWordsPlayed(item); // a live handoff's agent was heard: its first words, once (livehandoff.js)
    showSpeaking(item); // the one follow-along path: bubble marked playing, sentence lit and on screen
    const sr = state.scrubResume;
    if (sr?.item === item) {
      state.scrubResume = null;
      clog("scrub-resume", { ms: Math.round(performance.now() - sr.t0), cached: sr.cached });
    }
    markSpoken(speechKey(item?.meta));
    noteSpoke(item?.meta);
    npOnPlay(item);
    renderStatus(); // sounding now
  },
  onDone: (item, heard) => {
    noteMicTrigger("playback-end");
    clearSpeaking(item);
    queuedKeys.delete(speechKey(item?.meta));
    tpOnDone(item, heard);
    npOnDone(heard, item);
    // A reply sentence that never got played (flushed, failed): flag its message.
    if (!heard && item.meta?.turn_id != null && !item.meta.replay) {
      const el = msgForItem(item);
      if (el) el.dataset.missed = "1"; // stays flagged until it is replayed
      markUnplayed(el, true);
      syncHeard(el); // outlined unheard now, not only after the next transcript load
      // Its audio never came (the link dropped mid-reply): kept, so the way back resumes the
      // reply from this sentence (catchup.js). One stopped or skipped is not.
      if (item.failed && !item.meta.system && !item.meta.force) {
        linkCuts.add({ sid: item.meta.sid, turn_id: item.meta.turn_id, index: item.meta.index, text: item.text, at: item.meta.at ?? null });
        clog("speech-cut-kept", { turn: item.meta.turn_id, index: item.meta.index, down: linkDownNow() });
      }
    }
    if (heard) noteSentenceDone(item);
    const m = item.meta || {};
    if (m.greeting) {
      // The greeting is the cue that the floor is the user's: listening start tone, silence clock restarts.
      if (state.dict) state.dict.lastSpeechAt = Date.now();
      if (state.micOn || state.dict) cues.chime("listen_start");
      renderMic();
      renderStatus();
    }
    if (m.turn_id == null || m.index == null) return; // previews and confirmations
    heard ? receipts.heard(m.sid, m.turn_id, m.index) : receipts.unheard(m.sid, m.turn_id, m.index);
  },
  onStall: (item, ms) => {
    if (routeWatch.stallExempt()) return; // waiting for the headphones (routewatch.js), not stuck
    // play() is hanging. In the iPhone shell that is its interruption hold (a call,
    // Siri, another app took the audio and never gave it back while we stayed open):
    // release it, the reply plays; it is our app and the user is using it.
    clog("play-stalled", { ms, held: Boolean(window.fvNative?.interrupted) });
    if (window.fvNative?.interrupted && ms >= 5000) releaseNativeHold("play-stalled");
    // Native playback that never starts (seen back from another app, the shell's
    // audio never came back and this counted to 135 s): at 8 s ask the shell to resume its
    // audio and re-issue the clip; at 20 s play it through WebKit instead.
    if (!nativeAudioAvailable()) return;
    // Right after a return to the foreground: a fresh page (state kept) is the safety net.
    if (ms >= 8000 && audioResumeReload("play-stalled", { ms })) return;
    const key = item && typeof item === "object" ? item : stallNoItem;
    const k = stallKicks.get(key) || 0;
    if (ms >= 8000 && k === 0) {
      stallKicks.set(key, 1);
      kickNativeAudio("play-stalled").then((r) => clog("play-stall-kick", { ms, result: r }));
    } else if (ms >= 20000 && k === 1) {
      stallKicks.set(key, 2);
      nativeFallback(true, "play-stalled " + Math.round(ms / 1000) + " s");
      kickNativeAudio("play-stalled-fallback").then((r) => clog("play-stall-kick", { ms, result: r }));
    }
  },
  onError: (err, item) => {
    if (err?.code === "ENOTOWNER") {
      // The shell refused the clip: another voice has the floor (a revoke this page missed).
      speechOwner.lost();
      return clog("speech-refused", { why: "native player", kind: "clip" });
    }
    if (item?.meta?.system) return clog("system-speech-failed", { err: String(err?.message || err) });
    clog("speech-failed", { err: String(err?.message || err), name: err?.name, code: err?.code });
    // The Mac is out of reach: the banner says so, and the reply is kept to resume (catchup.js).
    if (linkDownNow()) return;
    if (err?.code === "ESLOW") {
      // Given up on that sentence (the Mac took too long): one plain line, moved to the bottom
      // when it comes back, at most once a minute.
      if (Date.now() - (state.slowLineAt || 0) < 60000) return;
      state.slowLineAt = Date.now();
      $("transcript").querySelector('.line[data-key="tts-slow"]')?.remove();
      addLine("Speech is slow on the Mac right now", "", { key: "tts-slow" });
      return;
    }
    // Once a minute at most: a reply of six sentences said it six times in a row.
    if (Date.now() - (state.speechErrAt || 0) < 60000) return;
    state.speechErrAt = Date.now();
    if (err?.name === "NotAllowedError") addLine("Audio blocked by the browser. Tap anywhere, then try again.");
    else addLine("Couldn't speak that reply; it's on screen.");
  },
});

// play-stalled kicks per queue item (WeakMap: items come and go).
const stallKicks = new WeakMap();
const stallNoItem = {};

/** The voice the app's own lines are spoken in (Settings > System voice; sysvoice.js). */
function systemVoiceId() {
  return resolveSystemVoice({ bridge: state.systemVoiceBridge, local: prefs.get("systemVoice", null), ids: state.voices.map((v) => v.id) });
}

function voiceFor(id) {
  const saved = state.voiceBy[id];
  if (saved) return saved;
  const s = state.sessions.find((x) => x.session_id === id);
  return { voice: s?.voice || DEFAULT_VOICE, speed: clampSpeed(s?.speed ?? 1) };
}

// A reply sentence is spoken at most once per device, ever (turn id + sentence index,
// kept in localStorage across reloads); replays are the only exception.
const spokenKeys = new Set((() => {
  try {
    return JSON.parse(localStorage.getItem("fleetvoice.spoken") || "[]");
  } catch {
    return [];
  }
})());
const queuedKeys = new Set();
function speechKey(meta) {
  return meta && meta.turn_id != null && meta.index != null && !meta.replay ? `${meta.turn_id}:${meta.index}` : null;
}
function markSpoken(key) {
  if (!key || spokenKeys.has(key)) return;
  spokenKeys.add(key);
  try {
    localStorage.setItem("fleetvoice.spoken", JSON.stringify([...spokenKeys].slice(-3000)));
  } catch {}
}
function turnSpokenHere(tid) {
  for (const k of spokenKeys) if (k.startsWith(`${tid}:`)) return true;
  for (const k of queuedKeys) if (k.startsWith(`${tid}:`)) return true;
  return false;
}

// ---------- background voice (bgvoice.js, BgVoice.swift): the shell speaks while the page is away ----------
// On a phone, every hide without native audio running froze the page (thinking
// sound, stream and reply stopped until the app came back). A shell with BgVoice takes the turn on
// the way to the background: thinking sound, the bridge stream, the reply. The page says
// nothing meanwhile and, back in front, marks what the shell spoke as heard.
const bgLink = BgVoiceLink.available() ? new BgVoiceLink({ plugin: window.Capacitor.Plugins.BgVoice, log: clog, gate: () => routeWatch.allows("shell") }) : null;
const bgUsable = () => Boolean(bgLink) && nativeAudioAvailable() && bgVoiceOn(undefined, location.search);
// The shell speaks real replies of other turns too (BgVoice status speakExternal, build 2611111755+).
let bgExternalOk = false;
// The shell plays a message's status cues while the page is hidden (BgVoice status statusCues).
let shellStatusCues = false;
bgLink?.plugin?.status?.().then((r) => ((bgExternalOk = r?.speakExternal === true), (shellStatusCues = r?.statusCues === true))).catch(() => {});
// "<cue>:<key>" the shell already played while the page was away (PushToTalk pending "cued"):
// not played again when the page shows the message on its return.
const nativeCued = new Set();
/** A message's one-shot status cue (delivered "received", failed "send_failed", done "typed",
 * "shh", "send_retry"), under the caller's own rules. Hidden on the phone, the shell plays it,
 * once per key across the page and the shell (bgvoice.js shellTakesCue; ActionTalk.swift
 * StatusCues): the same sound in the app, behind another app or locked. */
function statusChime(name, key, { force = false } = {}) {
  if (key != null && nativeCued.has(`${name}:${key}`)) return void clog("status-cue-skip", { name, why: "shell" });
  if (!force && !cues.enabled) return;
  if (shellTakesCue({ hidden: document.visibilityState === "hidden", shellCan: shellStatusCues, key, name })) {
    bgLink.plugin
      .statusCue({ name, key: String(key) })
      .then((r) => clog("status-cue-shell", { name, played: r?.played === true, why: r?.why || "" }))
      .catch(() => cues.chime(name, { force }));
    return;
  }
  cues.chime(name, { force });
}
/** The user's turn in flight: the reply to the latest message, or such a turn already speaking here. */
function bgTurn() {
  const t = state.currentTurn;
  if (t != null && (answersLatest(t) || turnSpokenHere(t))) return t;
  // Else a reply of any origin speaking here now (a real routine or agent reply in the session
  // on screen, routine.js): handed over, the shell finishes it (it speaks only the turn it gets).
  const m = queue.playing?.meta;
  return m?.turn_id != null && m.sid === state.activeId && !m.replay && !m.system && !m.force && state.extSpeak[m.turn_id] != null ? m.turn_id : null;
}
function bgFacts() {
  const turn = bgTurn();
  return { awaiting: thinking.since > 0 || Boolean(state.awaitingReply && turn), thinking: thinking.since > 0, playing: queue.isActive, queued: false, muted: Boolean(state.talkMuted), turn };
}
setNativeBgTurnWhen(() => bgUsable() && (Boolean(state.bgArmed) || bgTurnWanted(bgFacts())));

/** May the shell's background voice speak for the page now? Not while the headset is away and the
 * speaker has not been chosen (routewatch.js rule 6): the page's held queue keeps it. Logged once
 * per hold. */
let shellHeldLogged = 0;
function shellMaySpeak(why) {
  if (routeWatch.allows("shell")) return true;
  if (shellHeldLogged !== routeWatch.heldAt) {
    shellHeldLogged = routeWatch.heldAt;
    clog("bg-arm-held", { why });
  }
  return false;
}

/** Hand the turn to the shell. why: "hide" (going hidden), or already away (bgArmAway). True if armed. */
function bgArm(why = "hide") {
  if (!bgUsable() || state.bgArmed) return false;
  if (!shellMaySpeak(why)) return false; // the headset went away: the page holds it (routewatch.js rule 6)
  const f = bgFacts();
  if (!bgTurnWanted(f)) return false;
  const sid = state.activeId;
  const copies = queue.snapshot();
  let clip = null;
  try {
    // The clip sounding as the page goes hidden goes on from its buffer. Already away, nothing of
    // the page's was heard (the element still holds the previous clip): the shell fetches anew.
    if (why === "hide" && queue.playing && queue.audio) clip = { key: String(queue.audio.src || ""), at: Number(queue.audio.currentTime) || 0 };
  } catch {}
  const v = voiceFor(sid);
  let think = null;
  const thinkVariant = "pad";
  try {
    // The in-app thinking sound everywhere, never another version (the lifted
    // override is gone). lockThinkingGainDb (hidden, 0 by default): the same samples, only louder
    // (plain gain, peak <= -12 dBFS), a loudness test knob.
    if (f.awaiting && cues.enabled) think = cues.thinkingWavB64(Number(prefs.get("lockThinkingGainDb", 0)) || 0);
  } catch {}
  const payload = handoverPayload({
    sid,
    phonemes: (t) => phonemesFor(t)?.ph || null, // the Mac's, for the sentences it hands over
    base: new URL("./", document.baseURI).href,
    voice: v.voice,
    speed: synthSpeed(v.speed), // the shell makes each clip at this and plays it at rate
    rate: wantedRate() / synthSpeed(v.speed),
    // A side key's speed steps go on from here, and a later reply is back at the normal speed.
    speedNow: wantedRate(),
    normal: configuredSpeed(),
    speedReply: state.btnSpeed ? queue.playing?.meta?.turn_id ?? null : null,
    turn: f.turn,
    awaiting: f.awaiting,
    muted: state.talkMuted,
    quiet: [...confirmTurns, ...quietTurns.keys()],
    spokenKeys,
    queue: copies,
    clip,
    thinking: think,
    capMs: thinking.since ? THINK_CAP_MS - (Date.now() - thinking.since) : THINK_CAP_MS,
    silentHold: bgSilentHoldOn(),
    live: nativeConversationLive(),
    // A live handoff's agent: its replies to the fleet's notes are its side of the conversation.
    speakExternal: bgSpeakExternal({ shellCan: bgExternalOk, readAll: readAllOn(sid), routineOn: routineUnheard(), muted: state.talkMuted }) ||
      Boolean(bgExternalOk && !state.talkMuted && liveHandoff?.to?.session_id === sid),
    // The user's messages still on their way: the shell plays their delivered and failed sounds while away.
    pending: deliveries.pending(sid).filter((it) => it.sound !== false && !it.restored).map((it) => ({ id: it.id, quiet: Boolean(it.confirmOnly || confirmOnly.has(it.id)) })),
  });
  payload.title = npTitle(); // the agent's name on the lock screen (NowPlaying.swift)
  state.bgArmed = true;
  state.bgSid = sid; // the one session the shell listens to (a handoff moves it: bgFollow)
  state.bgKept = false; // the shell has it now
  if (copies.length) queue.flush(); // the shell says them now (from the clip's buffer and position)
  syncSound();
  clog("bg-enter", { why, live: payload.live, inflight: payload.awaiting, items: payload.items.length, thinking: Boolean(think), thinkSound: think ? `${cues.sound}/${thinkVariant}@${cues.levelDb}` : "", thinkGainDb: think ? cues.lastThinkWav?.gainDb ?? null : null, thinkPeakDb: think ? cues.lastThinkWav?.peakDb ?? null : null, turnKnown: Boolean(f.turn), external: Boolean(payload.speakExternal) });
  bgLink.arm(payload, copies).then((ok) => {
    if (ok || !state.bgArmed) return;
    state.bgArmed = false; // the shell refused: the page carries on as before
    state.bgRefused = document.visibilityState === "hidden"; // not asked again while this absence lasts
    syncSound();
    for (const it of afterReturn({ spoken: [], items: bgLink.items, held: bgLink.held })) speak(it.text, it.sid || it.meta?.sid || sid, it.meta || {});
  });
  return true;
}

/** Already hidden (behind the lock screen, another app): hand over now (bgArmWhileAway). */
function bgArmAway(why, item = null) {
  // A talk is open: the shell would say the reply over the talk; it is armed at the talk's end (nativeTalkClosed).
  if (why === "thinking" && talkOpen()) return void clog("bg-arm-waits", { why: "talk open" });
  const c = item ? claimFor(item.meta, state.activeId) : null;
  const go = bgArmWhileAway({
    hidden: document.visibilityState === "hidden",
    usable: bgUsable(),
    armed: Boolean(state.bgArmed),
    refused: Boolean(state.bgRefused),
    why,
    kind: c?.kind,
    system: Boolean(item?.meta?.system),
    keeping: keepingReply(item),
  });
  return go && bgArm(why);
}

/** The page kept the reply it was saying at the hide (keepOnHide): still on it, or this is a
 * later sentence of that same reply (it streams in). The next user turn, or another reply, is not. */
function keepingReply(item = null) {
  return keptReply({ kept: Boolean(state.bgKept), keptTurn: state.bgKeptTurn, active: queue.isActive, turn: item ? (item.meta?.turn_id ?? null) : undefined });
}

/** Going hidden: keep saying the reply here (bgvoice.js keepOnHide) instead of handing it over. */
function bgKeepAtHide() {
  if (!bgUsable()) return false; // no shell voice: the page carries on anyway, as before
  const awake = nativeKeepsPageAwake();
  const keep = keepOnHide({ active: queue.isActive, muted: Boolean(state.talkMuted), pageAwake: awake, on: keepSpeakingOn(undefined, location.search) });
  if (!keep) return false;
  state.bgKept = true;
  state.bgKeptTurn = (queue.playing || queue.items[0])?.meta?.turn_id ?? null; // between two clips: the next one's
  keptWatch.since = 0;
  clog("bg-keep-speaking", { paused: Boolean(queue.paused), items: queue.items.length, replay: Boolean(queue.playing?.meta?.replay), thinking: thinking.since > 0, live: nativeConversationLive() });
  npSync();
  return true;
}

// Kept, but not heard (no render beat for KEPT_SILENT_MS on a clip that started): hand what is
// left to the shell's background voice after all, from the sentence it was on.
const keptWatch = { since: 0 };
setInterval(() => {
  // The kept reply is over (bgvoice.js keptDone): a user turn still in flight goes to the shell.
  if (keptDone({ hidden: document.visibilityState === "hidden", kept: Boolean(state.bgKept), active: queue.isActive, keptTurn: state.bgKeptTurn, openTurn: state.currentTurn })) {
    state.bgKept = false;
    keptWatch.since = 0;
    const armed = !state.bgRefused && bgArm("kept-done");
    clog("bg-keep-done", { armed, thinking: thinking.since > 0 });
    return;
  }
  if (!state.bgKept || document.visibilityState !== "hidden" || !queue.isActive) return void (keptWatch.since = 0);
  const started = Boolean(queue.playing && queue.started === queue.playing);
  // Held for the headset (routewatch.js) is not "not heard": it waits here, never to the shell.
  const quiet = started && !queue.paused && !queue.audible && !routeWatch.stallExempt();
  keptWatch.since = quiet ? keptWatch.since || Date.now() : 0;
  const silentMs = keptWatch.since ? Date.now() - keptWatch.since : 0;
  if (!keptSilent({ hidden: true, keeping: true, started, paused: Boolean(queue.paused), audible: !quiet, silentMs })) return;
  clog("bg-keep-silent", { ms: silentMs });
  state.bgKept = false;
  bgArm("silent");
}, 500);

async function bgReturn(why = "visible") {
  if (!state.bgArmed) return;
  state.bgArmed = false;
  const armed = state.bgSid || state.activeId; // what the shell spoke was that session's
  state.bgSid = "";
  const r = await bgLink.disarm(why);
  syncSound();
  if (!r) return;
  const again = bgMarkSpoken(r, armed);
  clog("bg-return", { spoken: r.spoken.length, again: again.length, held: r.held.length, ms: r.ms, finished: r.finished, paused: r.paused || undefined, stopped: r.stopped || undefined, parked: r.parked || undefined, skipped: r.skipped.length || undefined });
  for (const it of again) speak(it.text, it.sid || it.meta?.sid || armed, it.meta || {});
  // Paused from Control Center (or a headset) while away: the rest waits, held at the start
  // of the sentence that was paused; Play (here or there) goes on. Nothing is said by itself.
  if (r.paused && queue.playing) tpPause();
  renderTransport();
  npSync();
}
/** What the shell spoke (sid's sentences) is heard here, never said again; the rest, in order. */
function bgMarkSpoken(r, sid) {
  for (const key of r.spoken) {
    const cut = key.lastIndexOf(":");
    const turn = key.slice(0, cut);
    const index = Number(key.slice(cut + 1));
    const item = { text: (state.turnSentences[turn] || [])[index] || "", meta: { turn_id: turn, index, sid } };
    markSpoken(key); // never again, here
    receipts.heard(sid, turn, index);
    const el = msgForItem(item);
    if (el) delete el.dataset.missed;
    noteSentenceDone(item);
    if (thinking.since && answersLatest(turn)) stopThinking("spoken");
  }
  return afterReturn(r);
}

/** Away, with the turn handed to the shell, a live handoff moves the user to sid (or the guard has a
 * line for the current agent): the shell follows (livehandoff.js shellFollows; once
 * it stayed on the operator, so the agent's opening and reply waited unheard). It is
 * disarmed (what it said is heard; the old session's rest waits in its chip) and armed again
 * for sid: the opening, a reply written while the switch waited, or a line first, then the
 * agent's replies, the fleet's notes' too. Nothing of the agent's yet: the thinking sound until
 * it speaks. True when the shell has it. */
async function bgFollow(sid, { opening = "", hid = "", held = [], lines = [] } = {}) {
  const say = lines.length + (opening ? 1 : 0); // something to say: the shell takes it even when it is on sid already
  if (!shellMaySpeak("follow")) return false; // held for the headset: the page queue holds it instead
  if (!bgUsable() || !shellFollows({ hidden: document.visibilityState === "hidden", armed: Boolean(state.bgArmed), armedSid: state.bgSid || "", sid, handoff: true, lines: say })) return false;
  const was = state.bgSid || "";
  state.bgArmed = false;
  state.bgSid = "";
  const r = await bgLink.disarm("handoff");
  const back = r ? followItems(bgMarkSpoken(r, was), sid) : { carry: [], chip: [], dropped: 0 };
  for (const it of back.chip) speak(it.text, it.sid || it.meta?.sid || was, it.meta || {}); // not on screen: its chip
  const items = [];
  if (opening) items.push({ text: opening, meta: { turn_id: `handoff-${hid}`, index: 0, sid, handoffOpening: true } });
  for (const x of held) items.push({ text: x.text, meta: { ...x.meta, sid } });
  for (const it of back.carry) items.push({ text: it.text, meta: { ...(it.meta || {}), sid } });
  const said = lines.map((l) => ({ text: l.text, meta: { turn_id: l.turn, index: 0, sid } }));
  const awaiting = !items.length; // nothing of the agent's to say yet: wait for it, with the thinking sound
  const v = voiceFor(sid);
  let think = null;
  try {
    if (awaiting && cues.enabled) think = cues.thinkingWavB64(Number(prefs.get("lockThinkingGainDb", 0)) || 0);
  } catch {}
  const payload = handoverPayload({
    sid,
    phonemes: (t) => phonemesFor(t)?.ph || null,
    base: new URL("./", document.baseURI).href,
    voice: v.voice,
    speed: synthSpeed(v.speed),
    rate: wantedRate() / synthSpeed(v.speed),
    speedNow: wantedRate(),
    normal: configuredSpeed(),
    turn: null,
    awaiting,
    muted: state.talkMuted,
    quiet: [...confirmTurns, ...quietTurns.keys()],
    spokenKeys,
    queue: [...said, ...items],
    clip: null,
    thinking: think,
    capMs: THINK_CAP_MS,
    silentHold: bgSilentHoldOn(),
    live: nativeConversationLive(),
    speakExternal: Boolean(bgExternalOk && !state.talkMuted), // the agent's replies to the fleet's notes are its side of the talk
  });
  payload.title = npTitle();
  state.bgArmed = true;
  state.bgSid = sid;
  state.bgKept = false;
  syncSound();
  clog("bg-follow", { from: was ? was.slice(0, 8) : "", to: sid.slice(0, 8), opening: Boolean(opening), held: held.length, carry: back.carry.length, chip: back.chip.length, dropped: back.dropped, lines: said.length, awaiting, external: payload.speakExternal || false });
  // Handed over: said again on return unless the shell spoke them (a guard line never is: stale by then).
  const ok = await bgLink.arm(payload, items);
  if (ok) return true;
  state.bgArmed = false; // the shell refused: the page says them itself
  state.bgSid = "";
  syncSound();
  for (const it of items) speak(it.text, sid, it.meta);
  return false;
}
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "hidden") return void (bgKeepAtHide() || bgArm("hide"));
  state.bgRefused = false;
  if (state.bgKept) clog("bg-keep-return", { active: queue.isActive, paused: Boolean(queue.paused) });
  state.bgKept = false;
  bgReturn();
});

// ---------- replies of other sessions: held, a chip, never spoken (except urgent) ----------
function holdForSession(sid, text, meta, { heard = false } = {}) {
  meta = { ...meta, at: meta.at ?? Date.now() };
  const list = (state.sessionHeld[sid] ||= []);
  const key = speechKey(meta);
  if (key && list.some((x) => speechKey(x.meta) === key)) return;
  list.push({ text, meta: { ...meta, sid }, heard });
  if (list.length > 60) list.shift();
  prefs.set("sessionHeld", state.sessionHeld);
  clog("held-for-session", { sid, turn: meta.turn_id, index: meta.index });
  renderHeldChips();
}

/** A reply sentence from a session that is not the active one (the bridge's feed for other
 * sessions calls this). `priority` 0 to 3 (default 1; the old `urgent` flag means 3):
 *  0 log only, no chip; 1 silent chip; 2 chime (once per turn) and chip; 3 chime, the first
 *  sentence spoken only in hands-free listening (otherwise chime and banner, never speech), then the
 *  chip. Voice off and mute are hard limits; level 3 still chimes and shows the banner. */
function otherSessionReply({ sid, turn_id, index = 0, text, priority = 1, urgent = false }) {
  if (!sid || !text) return;
  if (urgent) priority = 3;
  const rq = state.relayQuiet?.get(sid);
  if (rq && Date.now() < rq && priority === 2) priority = 1; // a relayed note's reply: no chime unless level 3
  priority = Math.max(0, Math.min(3, Number.isFinite(Number(priority)) ? Math.round(Number(priority)) : 1));
  const meta = { turn_id, index, sid };
  if (sid === state.activeId) return speak(text, sid, meta);
  if (priority === 0) return void clog("other-reply-logged", { sid, turn: turn_id, text: text.slice(0, 80) });
  const first = !(state.sessionHeld[sid] || []).some((x) => x.meta.turn_id === turn_id);
  const seen = (state.prioSeen ||= new Set());
  const s = state.sessions.find((x) => x.session_id === sid);
  if (priority >= 2 && first && !seen.has(turn_id)) {
    seen.add(turn_id);
    if (!state.talkMuted || priority === 3) cues.chime(priority === 3 ? "alert" : "typed");
    if (priority === 3) {
      showBanner(`${s ? displayName(s) : "A session"}: ${text}`, sid);
      // Spoken only in hands-free listening: never while off, standby, voice off, muted or holding.
      const handsFree = state.micOn && state.micHealth === "ok" && !talkOpen() && !state.voiceOff && !state.talkMuted && !state.quiet && !state.standby;
      if (handsFree) {
        holdForSession(sid, text, meta, { heard: true });
        speak(text, sid, { ...meta, force: true, urgent: true });
        return;
      }
    }
  }
  holdForSession(sid, text, meta);
}

function showBanner(text, sid) {
  let b = document.getElementById("alertBanner");
  if (!b) {
    b = document.createElement("button");
    b.id = "alertBanner";
    b.type = "button";
    b.className = "alert-banner";
    $("transcript").parentElement.appendChild(b);
    b.addEventListener("click", () => {
      b.hidden = true;
      const s = state.sessions.find((x) => x.session_id === b.dataset.sid);
      unlockAudio();
      if (s) switchTo(s, "banner"); // by sight: no name spoken
    });
  }
  b.dataset.sid = sid;
  b.textContent = text;
  b.hidden = false;
  clearTimeout(b._t);
  b._t = setTimeout(() => (b.hidden = true), 30000);
}

let noticeDragging = false; // a re-render waits until a notice's drag is over
let noticesAll = false; // "+N more" tapped: every notice shows
const NOTICES_SHOWN = 2;
function renderHeldChips() {
  if (noticeDragging) return void (noticeDragging = "again");
  // Above the transcript, in the flow: the transcript starts below them (never under them) and
  // the mic area does not move (the transcript gives up the height).
  let box = document.getElementById("heldChips");
  if (!box) {
    box = document.createElement("div");
    box.id = "heldChips";
    box.className = "held-chips";
    $("transcript").before(box);
  }
  box.textContent = "";
  let more = 0;
  for (const [sid, list] of Object.entries(state.sessionHeld)) {
    if (!list.length || sid === state.activeId) continue;
    const unread = readStore.unreadHeld(sid, list);
    if (!unread) continue; // all of it already read: no chip
    if (!readStore.unreadHeld(sid, noticeStore.visible(sid, list))) continue; // this notice was put away; a new reply brings it back
    const s = state.sessions.find((x) => x.session_id === sid);
    const name = s ? displayName(s) : "Another session";
    const wrap = document.createElement("div");
    wrap.className = "held-chip-wrap";
    wrap.dataset.sid = sid;
    const b = document.createElement("button");
    b.type = "button";
    b.className = "held-chip";
    b.dataset.sid = sid;
    const t1 = document.createElement("strong");
    t1.textContent = unread > 1 ? `${name} has ${unread} replies` : `${name} has something`;
    const t2 = document.createElement("span");
    t2.textContent = list[0].text;
    b.append(t1, t2);
    b.addEventListener("click", () => {
      unlockAudio();
      if (s) switchTo(s, "chip"); // by sight: no name spoken
    });
    const x = document.createElement("button");
    x.type = "button";
    x.className = "notice-x";
    x.setAttribute("aria-label", "Dismiss");
    x.title = "Dismiss";
    x.addEventListener("click", (e) => {
      e.stopPropagation();
      dismissNotice(wrap, sid, list, 0);
    });
    wrap.append(b, x);
    bindNoticeSwipe(wrap, sid, list);
    if (!noticesAll && box.childElementCount >= NOTICES_SHOWN) {
      more++;
      continue;
    }
    box.appendChild(wrap);
  }
  if (more) {
    const m = Object.assign(document.createElement("button"), { type: "button", className: "held-more", textContent: `+${more} more` });
    m.addEventListener("click", () => ((noticesAll = true), renderHeldChips()));
    box.appendChild(m);
  } else if (!box.childElementCount) noticesAll = false;
  viewContent();
}

/** Put a held-reply notice away: hidden only. The replies stay held, unread and unheard. */
function dismissNotice(wrap, sid, list, dir) {
  noticeStore.dismiss(sid, list);
  trace.action("notice-dismiss", { how: dir ? "swipe" : "x" });
  const done = () => (wrap.remove(), renderHeldChips());
  if (!dir || matchMedia("(prefers-reduced-motion: reduce)").matches) return done();
  wrap.style.transition = "transform 180ms ease-out, opacity 180ms ease-out";
  wrap.style.transform = `translate3d(${dir * (wrap.offsetWidth + 40)}px,0,0)`;
  wrap.style.opacity = "0";
  setTimeout(done, 190);
}

/** A mostly sideways drag that starts on the notice: it follows, and past a threshold it goes;
 * short of it, it springs back. A steep drag is left alone (a scroll). Touch, pen or mouse. */
function bindNoticeSwipe(wrap, sid, list) {
  let g = null;
  const reset = () => {
    const was = noticeDragging;
    noticeDragging = false;
    if (was === "again") renderHeldChips();
  };
  wrap.addEventListener("pointerdown", (e) => {
    if (e.isPrimary === false || (e.pointerType === "mouse" && e.button !== 0) || e.target.closest(".notice-x")) return;
    g = { id: e.pointerId, x: e.clientX, y: e.clientY, axis: null, samples: [] };
  });
  wrap.addEventListener("pointermove", (e) => {
    if (!g || e.pointerId !== g.id) return;
    const dx = e.clientX - g.x, dy = e.clientY - g.y;
    if (!g.axis) {
      g.axis = dragAxis(dx, dy);
      if (g.axis === "y") return void (g = null);
      if (!g.axis) return;
      noticeDragging = true;
      try { wrap.setPointerCapture(e.pointerId); } catch {}
      try { getSelection().removeAllRanges(); } catch {} // a mouse drag is a swipe, not a text selection
      wrap.style.transition = "none";
    }
    g.dx = dx;
    g.samples.push({ t: e.timeStamp, x: dx });
    if (g.samples.length > 8) g.samples.shift();
    if (!matchMedia("(prefers-reduced-motion: reduce)").matches) {
      wrap.style.transform = `translate3d(${dx}px,0,0)`;
      wrap.style.opacity = String(Math.max(0.2, 1 - Math.abs(dx) / (wrap.offsetWidth || 1)));
    }
  });
  const end = (e, cancelled) => {
    if (!g || e.pointerId !== g.id) return;
    const d = g;
    g = null;
    if (d.axis !== "x") return;
    wrap._dragged = true; // the click after a drag is not a tap
    setTimeout(() => (wrap._dragged = false), 400);
    const last = d.samples[d.samples.length - 1];
    const first = d.samples.find((s) => last && last.t - s.t <= 100);
    const v = last && first && last.t > first.t ? (last.x - first.x) / (last.t - first.t) : 0;
    const go = !cancelled && dismissDecision({ dx: d.dx || 0, v, width: wrap.offsetWidth });
    if (go) {
      noticeDragging = false;
      return dismissNotice(wrap, sid, list, (d.dx || v) < 0 ? -1 : 1);
    }
    const still = matchMedia("(prefers-reduced-motion: reduce)").matches;
    wrap.style.transition = still ? "none" : "transform 180ms ease-out, opacity 180ms ease-out";
    wrap.style.transform = "";
    wrap.style.opacity = "";
    reset();
  };
  wrap.addEventListener("pointerup", (e) => end(e, false));
  wrap.addEventListener("pointercancel", (e) => end(e, true));
  wrap.addEventListener("dragstart", (e) => e.preventDefault()); // selected text would start a native drag and cancel the swipe
  wrap.addEventListener("click", (e) => { if (wrap._dragged) (e.stopPropagation(), e.preventDefault()); }, true);
}

/** On arriving in a session: its held replies play once. */
function playSessionHeld(sid) {
  const list = state.sessionHeld[sid];
  if (!list?.length) return;
  delete state.sessionHeld[sid];
  prefs.set("sessionHeld", state.sessionHeld);
  renderHeldChips();
  if (document.getElementById("alertBanner")?.dataset.sid === sid) document.getElementById("alertBanner").hidden = true;
  const todo = list.filter((x) => !x.heard);
  // One set with the receipts' unheard replies: nothing spoken twice, nothing skipped; the
  // autoplay rule (talk-back on, visible, not away) decides between speaking and holding.
  checkUnheard("enter", { held: todo });
}

function speak(text, sessionId = state.activeId, meta = {}) {
  meta = { ...meta, sid: sessionId };
  if (meta.turn_id != null && !meta.force && !meta.system && isQuietTurn(meta.turn_id)) {
    // Confirm only: this reply is never spoken by itself (held, resumed or caught up); its
    // play button (force) still reads it.
    if (meta.index != null) receipts.unheard(sessionId, meta.turn_id, meta.index);
    return void clog("speak-skipped-quiet", { turn: meta.turn_id });
  }
  if (meta.turn_id != null && !meta.system) {
    // When the reply arrived: stamped now on first sight and kept while it waits in a held
    // list. One that waited and is older than the user's last message to the session is not
    // spoken by itself (the caught-up marker); a tap (force) still plays it.
    if (meta.at == null) meta.at = Date.now();
    else if (!meta.force && !meta.whileTalking && !meta.outage && !readStore.autoSpeakable(sessionId, meta.at)) {
      return void clog("speak-skipped-before-send", { turn: meta.turn_id, index: meta.index });
    }
  }
  if (!meta.force && !speakHere()) return; // another device is the one in use: text only here
  if (sessionId && sessionId !== state.activeId && meta.turn_id != null && !meta.system && !meta.earlier && !meta.force) {
    // Only the active session speaks: this one waits (see the chips at the top of the transcript).
    return holdForSession(sessionId, text, meta);
  }
  if (state.bgArmed && !meta.force) {
    // Away with the turn handed to the shell (bgvoice.js): it speaks; this waits for the return.
    bgLink?.held.push({ text, sid: sessionId, meta });
    // A live handoff's agent the shell listens to (bgFollow): its words are said there, so it was heard.
    if (state.bgSid === sessionId) handoffWordsPlayed({ text, meta });
    return;
  }
  if (talkOpen() && !state.holdFlush) {
    // Nothing is spoken while a talk is held (talkOpen): replies, notices and update
    // announcements all wait until the talk ends (see releaseHeld). A reply that waited is
    // still to be heard after the send (whileTalking: the caught-up marker never skips it).
    if (meta.turn_id != null && !meta.system) meta = { ...meta, whileTalking: true };
    (state.holdSpeech ||= []).push({ text, sid: sessionId, meta });
    if (state.holdSpeech.length > 80) state.holdSpeech.shift();
    clog("speak-held-for-hold", { len: text.length });
    return;
  }
  if (state.quiet && !meta.force && !meta.system) {
    // Back after a reload or reconnect while the user was away: replies are shown, not
    // spoken, until the first tap, key, send or speech.
    state.quietHeld.push({ text, sid: sessionId, meta });
    if (state.quietHeld.length > 80) state.quietHeld.shift();
    return;
  }
  const key = speechKey(meta);
  if (key && (spokenKeys.has(key) || queuedKeys.has(key))) {
    clog("speak-dup-skipped", { key });
    return;
  }
  if (mutedBlocks(state.talkMuted, meta)) {
    // Muted is silent, forced or not (talkback.js); only a Settings sound test speaks.
    if (meta.force) return void clog("speak-muted", { kind: meta.replay ? "replay" : meta.system || meta.sysVoice ? "system" : "forced" });
    receipts.muted(sessionId, meta.turn_id, meta.index); // muted: shown, not heard
    if (meta.turn_id != null) markUnplayed(msgForItem({ meta }), true);
    return;
  }
  state.recentSpoken.push({ text, t: Date.now() });
  const cutoff = Date.now() - 90_000;
  state.recentSpoken = state.recentSpoken.filter((r) => r.t > cutoff).slice(-12);
  if (key) queuedKeys.add(key);
  const opts = voiceForLine(meta, voiceFor(sessionId), systemVoiceId());
  // A preface (meta.lead) is said at the start of this clip in the same voice and speed; the
  // item's text stays the sentence, so the transcript and the highlight never show it.
  queue.enqueue(text, meta.lead && !meta.sysVoice ? { ...opts, lead: meta.lead } : opts, meta);
}

/** Every line the app itself says (not an agent's reply) goes through here: it is spoken in
 * the system voice (Settings > System voice) under the same rules as speak(). sessionId only
 * says which session the line belongs to (holds, parking), never whose voice it uses. */
function speakSystem(text, meta = {}, sessionId = state.activeId) {
  return speak(text, sessionId, { ...meta, sysVoice: true });
}

// ---------- a session blocked on a permission prompt: one line in a gap (blockedvoice.js) ----------
// A trial: the system voice says "<name> is blocked and needs you." once per
// block, never over speech, a talk, or a reply in progress. Setting "blockedVoice" (default on).
const blockedWatch = new BlockedWatch(prefs);
const blockedVoiceOn = () => prefs.get("blockedVoice", true) !== false; // blockedvoice.js SETTING
let replyStreamAt = 0; // the last reply text or sentence seen on the stream
function blockedNote() {
  const added = blockedWatch.observe(state.sessions || [], displayName, blockedVoiceOn());
  if (added.length) clog("blocked-voice-wait", { n: added.length });
  blockedTick();
}
/** What decides a gap (blockedvoice.js inGap). */
function blockedFacts() {
  return {
    speaking: queue.isActive,
    talking: talkOpen() || holdingBack(),
    waiting: Boolean(state.held.length || state.holdSpeech?.length || state.interrupted || state.pausedUnderTalk),
    away: Boolean(state.bgArmed),
    quiet: Boolean(state.quiet),
    replyAt: replyStreamAt,
    playEnd: state.lastPlaybackEnd,
  };
}
function blockedTick() {
  if (!blockedWatch.pending.size) return;
  if (!blockedVoiceOn()) return void blockedWatch.pending.clear();
  if (!blockedGap(blockedFacts())) return;
  // One session: its prompt in plain words when the card has read it ("MabelPantry needs
  // you: it wants to query a database."), else the plain line.
  const t = blockedWatch.take((sid) => needsYou?.sayOf?.(sid) || "");
  if (!t) return;
  clog("blocked-voice-say", { n: t.sids.length, hidden: document.visibilityState === "hidden" });
  speakSystem(t.line, { system: true, blocked: true });
}
setInterval(blockedTick, 1000);

/** A live reply never gets a preface, except one: a run that said "From earlier:" is still
 * playing and had no reply to the newest message yet; this first one of it says "To your latest:". */
function liveLead(turnId) {
  const q = state.leadSeq;
  if (!q || q.latest || q.sid !== state.activeId || !queue.isActive || !answersLatest(turnId)) return undefined;
  q.latest = true;
  clog("preface-latest", { turn_id: turnId });
  return PREFACE_TEXT.latest;
}

// Talking over a reply pauses it. Only an utterance that is really sent stops it for
// good (and interrupts the session, if that is on); one that comes to nothing (noise,
// empty, too short, cancelled) resumes the reply from the sentence that was cut, followed
// by whatever of that turn arrived meanwhile (talkpause.js). A hold's words moved to the
// text field keep it stopped (it.keep), as an explicit stop or mute does (they clear it).
let nativeTalkTimer = 0; // a talk the app started: how long the cut reply waits for its outcome
function bargeIn() {
  if (!queue.isActive) return;
  const prev = state.interrupted;
  const items = queue.snapshot();
  state.interrupted = {
    items: [...items, ...(prev?.items || [])],
    replay: state.replay || prev?.replay || null,
    turn: items.find((x) => x.meta?.turn_id != null)?.meta.turn_id ?? state.currentTurn ?? prev?.turn ?? null,
    running: state.awaitingReply,
    at: Date.now(),
  };
  clog("barge-pause", { sentences: state.interrupted.items.length, replay: Boolean(state.replay) });
  queue.flush(); // also ends a replay (onChange); it comes back on resume
}

/** A sentence of the cut turn while the utterance is still undecided: keep it with the
 * cut ones (true), so it resumes in order or is marked unheard with them. */
function keepForResume(ev) {
  const it = state.interrupted;
  if (!it || it.turn == null || ev.turn_id !== it.turn || it.replay) return false;
  it.items.push({ text: ev.text, opts: voiceFor(state.activeId), meta: { turn_id: ev.turn_id, index: ev.index, sid: state.activeId } });
  return true;
}

/** sent: the utterance went out, the cut reply stays stopped; otherwise resume it.
 * interrupt: false keeps the session's turn running (a hold that sent nothing only stops
 * the reply being spoken, as the stop button does). */
function settleBargeIn(sent, { interrupt = true, why = null } = {}) {
  // A talk over a reply the user had paused (holdOverPaused): the words went out, so it stops for good
  // now (as a reply cut by the talk would); otherwise it stays paused where it was.
  const pu = state.pausedUnderTalk;
  state.pausedUnderTalk = null;
  if (pu && Date.now() - pu.at < NATIVE_TALK_MAX_MS) {
    if (sent && why !== "to the text field" && queue.isActive && queue.paused && !state.interrupted) {
      clog("barge-held-stop", { why: why || "sent" });
      bargeIn();
    } else if (!sent) clog("barge-held-kept", { why: why || "nothing sent" });
  }
  const it = state.interrupted;
  if (!it) return;
  state.interrupted = null;
  clearTimeout(nativeTalkTimer);
  const sid = state.activeId;
  const sameTurn = (h) => it.turn != null && h.meta?.turn_id === it.turn;
  // Muted meanwhile (setTalkMuted clears the pause; this is the backstop): never said, as a stop.
  if (!sent && mutedBlocks(state.talkMuted)) {
    clog("barge-resume-muted", { sentences: it.items.length });
    sent = true;
    interrupt = false;
  }
  if (sent) {
    clog("barge-stop", { sentences: it.items.length, why: why || undefined });
    if (it.replay) return;
    if (it.turn) state.mutedTurns.add(it.turn);
    // The rest of its queue is over too: a later turn that was queued behind it says no more.
    for (const x of it.items) if (x.meta?.turn_id != null && (x.meta.sid ?? sid) === sid) state.mutedTurns.add(x.meta.turn_id);
    for (const x of [...it.items, ...state.held.filter(sameTurn)]) {
      if (x.meta?.turn_id != null) receipts.unheard(sid, x.meta.turn_id, x.meta.index);
    }
    state.held = state.held.filter((h) => !sameTurn(h));
    if (interrupt && state.interruptOnSpeak && it.running && state.awaitingReply && state.currentTurn === it.turn && sid) {
      api.interrupt(sid).catch((e) => showError(`Couldn't stop ${nameOf(sid)}.`, e, "interrupt"));
      flash("Interrupted");
    }
    return;
  }
  const more = state.held.filter(sameTurn); // sentences of the cut turn that came meanwhile
  state.held = state.held.filter((h) => !sameTurn(h));
  clog("barge-resume", { sentences: it.items.length + more.length, why: why || undefined, run: Boolean(it.replay?.run) || undefined });
  if (it.replay) state.replay = it.replay;
  for (const x of [...it.items, ...more]) {
    const key = speechKey(x.meta);
    if (key) queuedKeys.add(key);
    queue.enqueue(x.text, x.opts || voiceFor(sid), x.meta);
  }
}

/** The one rule (a new message that interrupts something stops it from playing on afterwards):
 * a message the user sends, by any route and to any session (this one,
 * or another agent with "tell X ..."), ends the reply that was playing or paused at that moment,
 * and the rest of its queue; it is left unheard and replayable, never resumed. Called before the
 * message goes, so the answer to it is never what is stopped. A pause or a mute without a message
 * is not this: those still resume where they stopped. interrupt: as settleBargeIn, for the reply
 * the talk cut (a reply merely playing or paused is only silenced, its turn left running). */
function messageEndsReply(why, { interrupt = false } = {}) {
  settleBargeIn(true, { interrupt, why }); // the reply the talk cut, or one paused under it
  // Still playing or paused (typed, hands-free with talk-over off, a reply paused by a tap, a
  // relay to another agent): it ends here the same way. The app's own lines (an announcement,
  // "Which one?") are not replies: left as they are.
  if (!queue.isActive || !(state.replay || queue.snapshot().some((x) => x.meta?.turn_id != null))) return;
  clog("message-ends-reply", { why, paused: Boolean(queue.paused), sentences: queue.snapshot().length });
  // A turn still running takes the message in (the bridge hands it to the same turn): what it says
  // after the message answers it, so only what was queued before it is dropped (turnsplit.js).
  const running = state.awaitingReply && state.currentTurn && !state.mutedTurns.has(state.currentTurn) ? state.currentTurn : null;
  bargeIn();
  settleBargeIn(true, { interrupt: false, why });
  if (running) state.mutedTurns.delete(running);
}

// A talk the app started itself (the Action button, Siri, the Lock Screen control, Push to
// Talk, a Bluetooth button while the app is in the background) took the floor from this page:
// the cut reply waits here (it.native) until the shell's Push to Talk events say how the
// recording ended (talkpause.js nativeTalkVerdict). No talk event soon after: stopped for good.
/** A talk in the app started over a reply the user had paused: it keeps its place (no barge); the
 * talk's outcome settles it (settleBargeIn: sent stops it, anything else leaves it paused). */
function holdOverPaused(why) {
  if (!state.pausedUnderTalk) clog("barge-held", { why, sentences: queue.snapshot().length });
  state.pausedUnderTalk = { at: Date.now(), why };
}
function nativeTalkPause(why) {
  // Paused at (or before) this press (a Bluetooth button's single tap pauses at its down, and
  // away the same down opens the always-on mic): it stays paused where it is (talkpause.js).
  if (!state.interrupted && talkKeepsPause({ by: why, active: queue.isActive, paused: queue.paused })) return heldTalkWait(why);
  if (queue.isActive) bargeIn();
  const it = state.interrupted;
  if (!it) return;
  if (!it.native) {
    it.native = { uid: null, kept: false, at: Date.now(), why };
    clog("barge-wait-app-talk", { why });
  }
  clearTimeout(nativeTalkTimer);
  nativeTalkTimer = setTimeout(() => nativeTalkEnd("stop", "no talk"), it.native.uid ? NATIVE_TALK_MAX_MS : NATIVE_TALK_WAIT_MS);
}
// The reply kept paused under a talk the app started: only a message that goes out stops it.
let heldTalk = null; // { uid, kept, at, why }
let heldTalkTimer = 0;
function heldTalkWait(why) {
  // A new press (the shell's revoke and its barge event of one press come together): a fresh
  // wait, so one whose talk events never came (a frozen page) never swallows a later one.
  if (!heldTalk || Date.now() - heldTalk.at > 1500) {
    heldTalk = { uid: null, kept: false, at: Date.now(), why };
    clog("barge-held", { why, sentences: queue.snapshot().length });
  }
  clearTimeout(heldTalkTimer);
  heldTalkTimer = setTimeout(() => (heldTalk = null), NATIVE_TALK_MAX_MS);
}
function heldTalkEvent(ev) {
  const v = nativeTalkVerdict(ev, heldTalk, Date.now());
  if (!v) return;
  const out = heldTalkOutcome(v);
  if (!out) {
    if (v.uid) heldTalk.uid = v.uid;
    if (v.kept) heldTalk.kept = true;
    return;
  }
  heldTalk = null;
  clearTimeout(heldTalkTimer);
  if (out === "stop" && queue.isActive && queue.paused) {
    bargeIn();
    settleBargeIn(true, { interrupt: false, why: `app talk over a paused reply: ${v.why}` });
  } else clog("barge-held-kept", { why: v.why });
}
function nativeTalkEvent(ev) {
  if (heldTalk) heldTalkEvent(ev);
  const it = state.interrupted;
  if (!it?.native) return;
  const v = nativeTalkVerdict(ev, it.native, Date.now());
  if (!v) return;
  if (v.act !== "wait") return void nativeTalkEnd(v.act, v.why);
  if (v.uid) it.native.uid = v.uid;
  if (v.kept) it.native.kept = true;
  clearTimeout(nativeTalkTimer);
  nativeTalkTimer = setTimeout(() => nativeTalkEnd("stop", "no outcome"), NATIVE_TALK_MAX_MS);
}
function nativeTalkEnd(act, why) {
  const it = state.interrupted;
  if (!it?.native) return;
  it.native = null;
  settleBargeIn(act !== "resume", { interrupt: false, why: `app talk: ${why}` });
  releaseHeld(); // what arrived during the talk follows the reply it paused, in order
}

// ---------- microphone ----------
const noVad = () => MOCK && window.__fvNoVad; // dev: headless checks inject utterances instead
const vad = new HandsFreeVAD({
  onSpeechStart: () => {
    if (noVad()) return;
    segmentStart();
  },
  onSpeechRealStart: () => {
    if (noVad()) return;
    if (!state.micOn && !state.hold) return;
    if (standbyIdle() || state.dict) return; // standby: no barge-in and no cues on mere speech
    if (queue.isActive) {
      if (!state.bargeIn) return void (state.speechDuringPlayback = true);
      if (state.seg) {
        state.seg.wantBarge = true; // pause only once the gate says it is a voice (maybeBarge, per frame)
        maybeBarge(state.seg);
      } else bargeIn();
    }
    // Hands-free heard an utterance begin (past the minimum speech length, so a cue,
    // being shorter, can never start one): the same soft start sound every time.
    if (state.micOn && !state.hold && state.seg && !state.seg.cued) {
      state.seg.cued = true;
      cues.chime("listen_start");
      syncSound(); // the listening loop, until the utterance ends
    }
  },
  onSpeechEnd: (pcm, stats) => {
    if (noVad()) return;
    vadSpeechEnd(pcm, stats);
  },
  onMisfire: () => {
    if (noVad()) return;
    // A clip already woken early is the message: never dropped as a misfire (its words count).
    const seg = state.seg;
    if (seg?.early?.done && state.dict?.early === seg.uid) return void vadSpeechEnd(concatPcm([...seg.early.pre, ...seg.frames]), { speechMs: Math.round(seg.early.voicedMs), meanProb: null, frames: seg.frames.length, misfire: true });
    state.speechDuringPlayback = false;
    endSegment();
    releaseHeld();
  },
  onMicEvent: (what) => onMicEvent(what),
  onFrame: (frame, probs) => onVadFrame(frame, probs),
}, {
  redemptionMs: Math.round(clampPause(state.pauseSec) * 1000),
  threshold: prefs.get("speechThreshold", 0.6),
  minSpeechMs: prefs.get("minSpeechMs", 400),
});
vad.playbackThreshold = bargeCfg.playbackThreshold;

/** The detector heard speech begin (or a dev inject): open the segment. */
function segmentStart() {
  if (!state.micOn && !state.hold) return; // warm mic, but not listening
  state.seg = { lastSpeech: performance.now(), frames: [], pre: preRing.slice(), token: state.utterToken, uid: newUtteranceId(), bg: newAcc(), startedAt: Date.now() };
  // Off: the open clip gets early wake checks (wakeprobe.js), with the audio from before the detector fired.
  if (standbyIdle()) state.seg.early = newEarlyWake(preRing.slice());
  state.lastSpeechStartAt = Date.now(); // "over" then silence: see armOverStandby
  state.seg.playing = queue.isActive;
  clog("speech-start", { playing: queue.isActive, standby: standbyIdle() || undefined });
  noteSpeechStart();
  // Standby: no live transcript (only a finished clip is checked for a wake phrase).
  if (!state.hold && !standbyIdle()) startPartial(() => concatPcm(state.seg?.frames || []));
  if (!state.hold) state.vadSuppress = false; // a fresh segment after the hold
  state.segmentNearPlayback = queue.isActive || Date.now() - state.lastPlaybackEnd < 1500;
}

/** Pause the reply for speech heard over it, only if it is voice-like (bargegate.js). Called
 * at the detector's real start and on every later speech frame until it passes. */
function maybeBarge(seg) {
  if (!seg || seg.bargeDone || !seg.wantBarge || !queue.isActive) return;
  const d = bargeDecision(seg.bg, noiseFloor.floorDb(), bargeCfg);
  if (d.reason === "wait") return;
  if (d.ok) {
    seg.bargeDone = true;
    bargeIn();
    return;
  }
  if (seg.rejWhy !== d.reason) {
    seg.rejWhy = d.reason;
    clog("barge-in-rejected", { why: d.reason, thr: vad.positiveThreshold, ...d.f }); // tune the gate from this
  }
}

function vadSpeechEnd(pcm, stats) {
  if (!state.micOn && !state.hold && !state.seg) return; // warm mic, not listening
  const token = state.seg?.token ?? state.utterToken;
  const uid = state.seg?.uid || newUtteranceId();
  const cued = Boolean(state.seg?.cued);
  const overlapped = Boolean(state.seg?.overlappedHold); // 03:16 double send: hold sent it, then the detector's segment of the same speech did too
  const earlyProbes = state.seg?.early?.probes || undefined; // early wake checks this clip had
  const earlyMatched = Boolean(state.seg?.early?.matched); // one of them heard a wake (wakeGateAfterEarly)
  const segPlaying = Boolean(state.seg?.playing); // a reply was playing when it began (wake trace)
  const byButton = state.seg?.byButton || null; // a button ended this clip: "send" | "quiet" | "text" (dictationAct)
  // Level of the speech frames against the background floor, kept with every utterance
  // (client.log and the sample sidecar) so the gate can be tuned later.
  const speechDb = speechLevelDb(state.seg?.level);
  const floorDb = noiseFloor.floorDb();
  stats = { ...stats, endedAt: Date.now(), rmsDb: rmsDb(pcm), speechDb, floorDb, marginDb: speechDb != null && floorDb != null ? Math.round((speechDb - floorDb) * 10) / 10 : null };
  clog("speech-end", { sec: +(pcm.length / 16000).toFixed(1), hold: !!state.hold, suppress: state.vadSuppress, ...stats, earlyProbes });
  endSegment();
  if (state.hold || state.vadSuppress || overlapped) return; // a hold records and sends on release instead
  if (lockTalk?.overlaps(Date.now() - (pcm.length / 16000) * 1000, Date.now())) return void clog("speech-end-locktalk", {}); // the lock screen button sends this
  if (state.speechDuringPlayback) {
    state.speechDuringPlayback = false;
    return; // barge-in off: ignore what was heard over playback
  }
  if (standbyIdle()) return void standbyUtterance(pcm, { ...stats, nearPlayback: state.segmentNearPlayback, earlyMatched, playing: segPlaying, sec: +(pcm.length / 16000).toFixed(1) }, { uid, token });
  if (cued) cues.chime("listen_stop"); // end of speech: it is on its way
  if (!state.dict) latStart("hands-free", uid, { pauseMs: vad.redemptionMs, voiceToEndMs: state.lastVoicedAt ? Math.round(performance.now() - state.lastVoicedAt) : undefined });
  const field = byButton === "text" ? placeLiveInField("") : null; // the words go into the text field, unsent
  handleUtterance(pcm, { checkEcho: state.segmentNearPlayback, token, uid, stats: { ...stats, nearPlayback: state.segmentNearPlayback },
    ...(byButton === "quiet" ? { quiet: true } : {}), ...(field ? { intoField: true, field } : {}) });
}

function onMicEvent(what) {
  clog(what, { ctx: vad.contextState() });
  // iOS mutes the capture track for a moment whenever the audio session is reapplied
  // (playback starting, a route or category change, returning to the app). That is
  // transient: keep "Listening", note it, and let the watchdog act only if it lasts.
  if (what === "track-muted") state.trackMutedAt = performance.now();
  if (what === "track-unmuted") {
    micAutoNow("track-unmuted");
    state.trackMutedAt = 0;
    vad.resumeContext();
  }
  if (state.micOn && what === "track-ended") rearmMic(what);
}

function onVadFrame(frame, probs) {
  state.frameCount++;
  state.lastRawFrameAt = performance.now();
  if (probs && probs.isSpeech >= vad.positiveThreshold) {
    state.lastVoicedAt = state.lastRawFrameAt; // any voiced frame (hold, hands-free, Off)
    voicedLog.add(Date.now(), (frame.length / 16) || 32); // did talking go on after "Hey X" (armNamePause)
  }
  meter.feed(frame);
  // Frames arriving means the mic is alive. Echo cancellation can make them exact
  // zeros for seconds while something plays (a loop of ours, a reply), so zeros alone
  // only count as dead after a long run with nothing of ours playing.
  let peak = 0;
  for (let i = 0; i < frame.length; i += 8) peak = Math.max(peak, Math.abs(frame[i]));
  const now = performance.now();
  if (peak > 1e-6 || queue.isActive || cues.loopPlaying) state.lastAudioAt = now;
  if (now - (state.lastAudioAt || now) < 10000) micFrameSeen();
  if (state.hold && state.seg) state.seg.overlappedHold = true; // this detector segment is, in part, the hold's audio
  if (state.hold?.viaVad) {
    const h = state.hold;
    h.frames.push(new Float32Array(frame));
    if (probs && probs.isSpeech >= vad.positiveThreshold) {
      // Where the speech begins (the head trim) and how much of the hold is speech (sttguard.js).
      if (h.firstVoiced == null) h.firstVoiced = h.frames.length - 1;
      h.voicedSamples = (h.voicedSamples || 0) + frame.length;
    }
  } else if (state.seg) state.seg.frames.push(new Float32Array(frame));
  if (!state.seg) {
    preRing.push(new Float32Array(frame)); // the pre-roll an early wake check needs ("Hey")
    if (preRing.length > PRE_RING_FRAMES) preRing.shift();
  }
  // The noise floor learns from frames that are not speech, with nothing of ours playing.
  if (!state.seg && !state.hold && state.micOn && !queue.isActive && !cues.loopPlaying && Date.now() - (cues.lastFxAt || 0) > 250 && Date.now() > (cues.fxEndsAt || 0) + 100 && probs.isSpeech < NOISE_CFG.speechProbMax) noiseFloor.addFrame(frame, now, (frame.length / 16) || 32);
  if (state.seg?.bg && queue.isActive && probs.isSpeech >= vad.positiveThreshold) {
    addFrame(state.seg.bg, frameFeatures(frame), (frame.length / 16) || 32);
    maybeBarge(state.seg);
  }
  if (state.seg && probs.isSpeech >= NOISE_CFG.speechProbMin) {
    let sum = 0;
    for (let i = 0; i < frame.length; i++) sum += frame[i] * frame[i];
    const lv = (state.seg.level ||= { sum: 0, n: 0 });
    lv.sum += sum / (frame.length || 1);
    lv.n++;
  }
  if (state.dict && state.seg && probs && probs.isSpeech >= vad.positiveThreshold) state.dict.lastVoiceAt = Date.now(); // the pause that sends counts from here
  if (state.seg?.early) earlyWakeFrame(state.seg, frame, probs);
  if (state.seg && probs) (state.seg.probs ||= []).push(probs.isSpeech);
  trackPause(probs);
  endPhraseFrame();
}

// ---------- early wake check (Off) ----------
// The listening sound used to wait for the end of the clip (1 s of silence after it), so
// "Hey operator, <a sentence>" heard it only after the sentence. Now the open clip's first
// seconds are wake-checked every few hundred ms; a match plays the sound, shows "Message to
// X" and opens the message at once. The clip goes on being recorded (the sound never cuts
// it) and is transcribed whole when it ends: the words after the name are the message.
const PRE_RING_FRAMES = Math.ceil(PRE_ROLL_MS / 32);
const preRing = [];

function newEarlyWake(pre) {
  return { pre, samples: pre.reduce((n, f) => n + f.length, 0), voicedMs: 0, probes: 0, lastAudioMs: 0, inflight: false, done: false, t0: performance.now() };
}

function earlyWakeFrame(seg, frame, probs) {
  const e = seg.early;
  e.samples += frame.length;
  if (probs && probs.isSpeech >= vad.positiveThreshold) e.voicedMs += frame.length / 16;
  if (!standbyIdle()) return;
  const audioMs = e.samples / 16;
  const speechDb = speechLevelDb(seg.level);
  const floorDb = noiseFloor.floorDb();
  const marginDb = speechDb != null && floorDb != null ? speechDb - floorDb : null;
  if (!earlyProbeDue({ audioMs, voicedMs: e.voicedMs, lastAudioMs: e.lastAudioMs, inflight: e.inflight, probes: e.probes, done: e.done, marginDb, minMarginDb: NOISE_CFG.minMarginDb }, EARLY_WAKE)) return;
  const targets = currentWakeTargets();
  if (!targets.length) return void (e.done = true);
  e.inflight = true;
  e.probes++;
  e.lastAudioMs = audioMs;
  const sent = (e.sentAt = performance.now());
  const voicedTo = lastVoicedDate(); // the end of what this check hears said (the name, if it matches)
  withTimeout(wakeCheck(concatPcm([...e.pre, ...seg.frames]), targets), 4000, "early wake check")
    .then((r) => {
      e.inflight = false;
      // The bridge heard a wake in this clip: the clip's own check runs even if its detector
      // mean ends low (wakeGateAfterEarly), and a match not acted on here says why (no words).
      if (r?.wake?.id) e.matched = true;
      // Ended meanwhile: the normal check of the whole clip has it (one path per clip).
      if (e.done || !earlyMatchUsable(r?.wake) || state.seg !== seg || !standbyIdle()) {
        if (r?.wake?.id) clog("wake-early-dropped", { why: e.done ? "ended" : !earlyMatchUsable(r.wake) ? `via-${r.wake.via}` : state.seg !== seg ? "clip-gone" : "not-standby", score: r.wake.score });
        return;
      }
      e.done = true;
      const now = performance.now();
      clog("wake-early", { id: r.wake.id, name: r.wake.name, audioMs: Math.round(audioMs), voicedMs: Math.round(e.voicedMs), rttMs: Math.round(now - sent), probes: e.probes, sinceStartMs: Math.round(now - e.t0) });
      return onWake(r.wake, { prior: "standby", early: seg.uid, nameEndAt: voicedTo });
    })
    .catch((err) => {
      e.inflight = false;
      clog("wake-early-failed", { err: String(err?.message || err).slice(0, 120) });
    });
}

// "Still listening" countdown: during a pause inside an utterance, show how long until
// it is sent. Mirrors vad-web: a speech frame (>= positive threshold) resets the clock.
function trackPause(probs) {
  const seg = state.seg;
  if (!seg || state.hold || !probs || state.standby || state.dict) return; // standby and dictation never send on a pause
  const now = performance.now();
  if (probs.isSpeech >= vad.positiveThreshold) seg.lastSpeech = now;
  const silent = now - seg.lastSpeech;
  const left = Math.max(0, clampPause(state.pauseSec) * 1000 - silent);
  const show = silent > 350;
  const key = show ? Math.ceil(left / 100) : -1;
  if (key === seg.shown) return;
  seg.shown = key;
  renderCountdown(show ? left : null);
}

// ---------- an end phrase ends the clip early ----------
// Hands-free and a "Hey" message: "..., send it" used to wait the detector's whole pause
// (2.5 s) before the clip ended and the phrase was seen. After END_PROBE_MS of quiet the clip
// so far is transcribed once (a best-effort partial); if it ends with an end phrase and the
// quiet lasts endPhraseWait() (wake.js), the clip ends there and goes the usual way (the
// phrase is stripped from the text). Speech before that is a new pause and a new check, so a
// phrase mid-sentence ("it's over ... there") never ends it.
const END_TAIL_FRAMES = Math.round(6000 / 32); // the probe hears the last 6 s
function endPhraseFrame() {
  const seg = state.seg;
  if (!seg || seg.ended || state.hold || !state.micOn || standbyIdle()) return;
  const voicedAt = state.lastVoicedAt || 0;
  let ep = seg.endProbe;
  if (ep && ep.voicedAt !== voicedAt) ep = seg.endProbe = null; // speech again: that was not the end
  const quiet = performance.now() - voicedAt;
  if (ep?.waitMs != null) {
    if (quiet >= ep.waitMs) endPhraseCut(seg, ep, quiet);
    return;
  }
  if (ep || quiet < END_PROBE_MS || seg.frames.length * 32 < 600) return;
  ep = seg.endProbe = { voicedAt, t0: performance.now() };
  // Only the last seconds: the phrase is at the end, and a short clip is quick to transcribe
  // (the voice service does one at a time; the final must not wait behind this).
  const pcm = concatPcm([...(seg.early?.pre || seg.pre || []), ...seg.frames.slice(-END_TAIL_FRAMES)]);
  withTimeout(partialText(pcm.subarray(Math.max(0, pcm.length - END_TAIL_FRAMES * 512))), 3000, "end phrase check")
    .then((text) => {
      if (state.seg !== seg || seg.endProbe !== ep) return;
      const wait = text ? endPhraseWait(text, { endPhrases: wakeCfg.endPhrases, leavePhrases: wakeCfg.leavePhrases }) : null;
      ep.rttMs = Math.round(performance.now() - ep.t0);
      if (wait == null) return void (ep.waitMs = Infinity); // not an end phrase: the detector's pause ends it
      ep.waitMs = wait;
      endPhraseFrame(); // already quiet that long: end it now
    })
    .catch(() => {
      if (seg.endProbe === ep) ep.waitMs = Infinity;
    });
}

/** End the open clip now, as the detector would after its pause. */
function endPhraseCut(seg, ep, quiet) {
  clog("end-phrase-early", { quietMs: Math.round(quiet), waitMs: ep.waitMs, rttMs: ep.rttMs ?? null, dict: Boolean(state.dict), savedMs: Math.max(0, Math.round(vad.redemptionMs - quiet)) });
  cutClip(seg);
}

function cutClip(seg) {
  seg.ended = true;
  const pcm = concatPcm([...(seg.early?.pre || seg.pre || []), ...seg.frames]);
  const stats = segmentStats(seg.probs || [], vad.threshold);
  vad.dropUtterance(); // the detector's own end of this clip must not come later as a second one
  vadSpeechEnd(pcm, stats);
}

function endSegment() {
  state.seg = null;
  syncSound(); // the utterance ended: its listening loop stops
  renderCountdown(null);
  if (!state.hold) stopPartial(false);
  renderCancel();
}

// ---------- live partial transcript ----------
// The voice service only has batch STT, so while the user talks we re-transcribe the
// audio so far every 2.5 s and show it in place; the final transcript replaces it.
const PARTIAL_MS = 2500;
// No partial after this much silence: the clip is about to end (a pause that sends, or the
// release of a hold), and the voice service transcribes one clip at a time, so a partial
// started now would make the final clip wait behind it (the bridge also skips partials
// while a final waits: proxy.py SttGate).
const PARTIAL_QUIET_MS = 600;

/** carry: the same utterance goes on (a hold taking over hands-free): keep the live
 * line and its text on screen and keep growing it, instead of starting blank. */
function startPartial(source, { carry = false } = {}) {
  const prev = carry && state.partial?.el?.isConnected ? state.partial : null;
  if (prev) {
    clearInterval(prev.timer);
    state.partial = null;
  } else stopPartial(true);
  const p = { source, busy: false, el: prev?.el || null, text: prev?.text, token: state.utterToken };
  p.timer = setInterval(() => partialTick(p), sttMode() === "mac" ? PARTIAL_MS : PHONE_PARTIAL_MS);
  state.partial = p;
  renderCancel();
}

async function partialTick(p) {
  if (p.busy || state.partial !== p) return;
  const now = performance.now();
  const framesFlow = now - (state.lastRawFrameAt || 0) < 1000; // the detector sees this audio (not a cold hold)
  if (framesFlow && now - (state.lastVoicedAt || 0) > PARTIAL_QUIET_MS) return; // a pause: the end is near
  const pcm = p.source();
  if (!pcm || pcm.length < 16000 * 0.8 || pcm.length === p.lastLen) return; // no new audio
  p.lastLen = pcm.length;
  p.busy = true;
  try {
    const tail = pcm.length > 16000 * 60 ? pcm.subarray(pcm.length - 16000 * 60) : pcm;
    const text = await partialText(tail);
    if (state.partial !== p || p.token !== state.utterToken || !text) return;
    if (state.dict) return void renderDictDraft(text); // the message so far plus these words
    showPartialText(p, text);
  } catch {
    // partials are best effort
  } finally {
    p.busy = false;
  }
}

/** The live words so far: the grey line in the transcript, or (dictcard.js) the button's card
 * while a hold talks, the line then kept hidden until the release. */
function showPartialText(p, text) {
  if (!p.el || !p.el.isConnected) {
    p.el = document.createElement("div");
    p.el.className = "msg user partial";
    p.el.id = "partialLine";
    placeItem(p.el);
    p.el.textContent = text;
    viewVoice("dictating"); // the words begin: at the bottom, whatever came before
  }
  p.el.textContent = text;
  p.text = text;
  renderDictCard();
  viewContent();
}

/** keepText: leave the partial line on screen (it is replaced when the final lands). */
function stopPartial(removeLine = true) {
  const p = state.partial;
  if (!p) return;
  clearInterval(p.timer);
  state.partial = null;
  if (removeLine) p.el?.remove();
  else if (p.el) state.lastPartialEl = p.el;
}

function clearPartialLine() {
  document.getElementById("partialLine")?.remove();
  state.lastPartialEl = null;
}

// ---------- transcription on the phone (phonestt.js) ----------
// Settings > Transcription in the iPhone app: in a phone mode the clip is transcribed on the
// phone and only its words go to the bridge; otherwise (and whenever the phone engine is not
// ready or fails) the audio goes to the Mac as before.

/** Live text of the clip so far: the phone engine in a phone mode, else the Mac. */
async function partialText(pcm) {
  // A phone engine that is busy gives nothing this time (the line stays); one that is not
  // ready leaves the partials to the Mac, as before.
  if (phoneReady()) return (await phoneText(pcm, { partial: true }))?.text || "";
  return api.stt(wavBlob(pcm, 16000), undefined, null, "partial");
}

/** Standby wake check (purpose "wake") of a clip: {wake, near}. */
async function wakeCheck(pcm, targets) {
  const local = await phoneText(pcm, { quiet: true });
  // Nothing heard on the phone: the Mac checks the audio (never an empty text to the bridge).
  const r = local?.text && (await matchText(local, { purpose: "wake", wake: targets }));
  return r || api.sttWake(wavBlob(pcm, 16000), { purpose: "wake", wake: targets });
}

// ---------- cancel ----------
function utteranceActive() {
  return Boolean((state.seg && !standbyIdle()) || state.hold?.confirmed || state.partial || state.transcribingUtterance || state.dict);
}

// The discard bar above the mic button (hold mode has its own swipe gestures, hinted inside
// the button): speech being captured, then the send-pause countdown, then transcribing.
function renderCancel() {
  const bar = $("cancelBtn");
  const counting = $("micBtn").dataset.counting === "true" && state.cdLeft != null;
  const on = utteranceActive() && !state.hold?.confirmed;
  // A "Hey <agent>" message open and waiting for more words is named as the mic names it
  // ("Message to AtlasBot"), in the calm colour: nothing is being heard or transcribed (W3).
  const d = state.dict;
  const waiting = Boolean(d && !state.seg && !state.transcribingUtterance && !state.partial);
  const text = counting ? `Sending in ${Math.max(1, Math.ceil(state.cdLeft / 1000))}, tap to cancel`
    : state.seg ? "Listening, tap to discard"
    : waiting ? `${d.kind === "followup" ? "Follow-up" : "Message"} to ${d.relayTo?.name || d.name}, tap to cancel`
    : "Transcribing, tap to cancel";
  if (bar.textContent !== text && on) bar.textContent = text;
  if (on) bar.dataset.kind = waiting && !counting ? "message" : "";
  bar.classList.toggle("show", on);
  bar.setAttribute("aria-hidden", String(!on));
  bar.tabIndex = on ? 0 : -1;
  syncActivity();
}

// Tell the bridge while the user is talking, so a deploy waits (heartbeat 3 s).
const CLIENT_ID = (() => {
  try {
    let id = sessionStorage.getItem("fleetvoice.client");
    if (!id) sessionStorage.setItem("fleetvoice.client", (id = Math.random().toString(36).slice(2)));
    return id;
  } catch {
    return Math.random().toString(36).slice(2);
  }
})();
let lastActivity = null;
const holdsDeploy = deployHold();
function syncActivity(force = false) {
  // Only real activity holds a deploy (deployhold.js): talking or holding, transcribing, sending,
  // a reply audibly playing, and waiting for a reply up to 2 min after the send. A paused, parked
  // or muted reply (queue.isActive with nothing sounding) holds nothing; nor does a wake check.
  const rec = holdsDeploy({
    talking: Boolean((state.seg && !standbyIdle()) || state.hold || state.dict),
    transcribing: state.transcribing > 0,
    sending: state.utterancePipeline > 0,
    audible: queue.audible,
    muted: Boolean(state.talkMuted),
    awaitingReply: Boolean(state.awaitingReply),
  });
  if (rec) state.lastVoiceActivityAt = Date.now();
  if (!force && rec === lastActivity) return;
  lastActivity = rec;
  if (!MOCK) api.activity(CLIENT_ID, rec).catch(() => {});
}
// Every 3 s: a heartbeat while it holds, and the moment a bound runs out (a wait for a reply
// past 2 min, a reply gone quiet) the bridge hears it is no longer held.
setInterval(() => syncActivity(lastActivity === true), 3000);

/** Drop whatever is being said or transcribed right now; nothing is sent. */
function cancelUtterance(why = "Cancelled", { quiet = false } = {}) {
  trace.action("discard", { why, quiet });
  // A reply (or a held press's run) this talk paused resumes once the talk is gone (releaseHeld;
  // a cancelled press gives the speech back).
  if (state.dict) cancelDictation("cancel button", { quiet: true }); // the whole message goes
  state.utterToken++;
  if (state.hold) state.hold.cancelled = true;
  if (state.seg) state.vadSuppress = true; // its end-of-speech will be ignored
  state.seg = null;
  renderCountdown(null);
  stopPartial(true);
  clearPartialLine();
  state.transcribingUtterance = false;
  cues.unlock();
  if (!quiet) {
    cues.chime("cancel");
    flash(why);
  }
  renderCancel();
  renderMic();
  renderStatus();
  setTimeout(releaseHeld, 0); // after the hold (if any) has been cleared
}

function renderCountdown(leftMs) {
  const btn = $("micBtn");
  if (leftMs === null || !state.micOn) {
    btn.style.setProperty("--cd", "0");
    if (btn.dataset.counting === "true") {
      btn.dataset.counting = "false";
      state.cdLeft = null;
      renderCancel();
      renderMic();
    }
    return;
  }
  btn.dataset.counting = "true";
  state.cdLeft = leftMs;
  renderCancel();
  renderMeter();
  btn.style.setProperty("--cd", String(leftMs / (clampPause(state.pauseSec) * 1000)));
  setMicLabel("Still listening", `Sends in ${(leftMs / 1000).toFixed(1)} s. Keep talking to add more.`);
}

function clampPause(v) {
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(5, Math.max(1, Math.round(n * 2) / 2)) : 2.5;
}

/** Settings > Reading along: how long the user's own scroll holds the view before a spoken reply's
 * words come back (viewfollow.js RETURN_KEY, "viewReturnSec", 20 s by default). */
function renderViewReturn() {
  const sec = clampReturnSec(prefs.get("viewReturnSec", HOLD_MS / 1000));
  $("viewReturnRange").value = String(sec);
  $("viewReturnOut").textContent = `${sec} s`;
}

/** Settings > Listening: the one "Send after a pause" slider. It writes
 * both stored keys, so everything that reads either keeps working: pauseSec (hands-free, this
 * device) and wakeSendPauseSec (a "Hey" message, every device). The slider keeps the hands-free
 * range (1 to 5 s); the Hey key keeps its own floor (1.5 s), so only at 1 s do the two differ. */
function setPause(sec) {
  state.pauseSec = clampPause(sec);
  prefs.set("pauseSec", state.pauseSec);
  wakeCfg.sendPauseSec = sendPauseMs(state.pauseSec) / 1000;
  prefs.set("wakeSendPauseSec", wakeCfg.sendPauseSec);
  if (state.dict && state.dict.policy.name === "pause") state.dict.policy = messagePolicy(state.dict.kind);
  syncStandbyRedemption(); // standby keeps its own short pause
  renderPause();
}

/** The slider shows the hands-free pause: the one seen first (Listening, above Wake words). */
function renderPause() {
  $("pauseRange").value = String(state.pauseSec);
  $("pauseOut").textContent = `${state.pauseSec} s`;
}

/** Once per device, when Settings first opens after the two sliders became one (synced values
 * are in by then): if the two keys differ, the Hey pause takes the hands-free one, the value
 * the visible slider shows. Logged with both values. */
function mergePausesOnce() {
  if (prefs.get("pausesMerged", false) === true) return;
  prefs.set("pausesMerged", true);
  const hey = sendPauseMs(prefs.get("wakeSendPauseSec", SEND_PAUSE_MS / 1000)) / 1000;
  const want = sendPauseMs(state.pauseSec) / 1000;
  if (hey === want) return;
  clog("pauses-merged", { handsFree: state.pauseSec, hey, kept: "handsFree" });
  wakeCfg.sendPauseSec = want;
  prefs.set("wakeSendPauseSec", want);
}

// ---------- talk-back mute ----------
/** A few seconds of the chosen thinking sound at the chosen volume. */
function previewThinking() {
  cues.unlock();
  if (thinking.since || queue.isActive || stateSound.current) return; // a state sound has the floor
  const was = cues.enabled;
  cues.enabled = true;
  cues.stopAmbient(0);
  cues.startAmbient();
  clearTimeout(previewThinking.t);
  previewThinking.t = setTimeout(() => {
    if (!thinking.since) cues.stopAmbient();
    cues.enabled = was;
  }, 3500);
}

/** Mute mutes both (mutemic.js): no speech or sounds out (the b2a3ea5 gate) AND
 *  the mic closed (wake word and hands-free off, the mic released, the orange dot out),
 *  the iPhone's always-on mic stopped and its ring dropped. Unmute brings back the mic state
 *  from before (remembered in mutedMicWas) and the always-on mic. Every way to mute comes here: the
 *  button's 1 s hold, the Mac's menu bar, a voice command, Settings, an agent (talkMuted). */
function setTalkMuted(on, why = "button") {
  const was = state.talkMuted;
  state.talkMuted = Boolean(on);
  clog("mute", { on: state.talkMuted, why, mic: micStateOf(state) });
  prefs.set("talkMuted", state.talkMuted);
  if (state.talkMuted) {
    // An agent's reply (or a replay) keeps its place: paused where it is, silent while muted, and
    // Play goes on from there after unmute (mutemic.js muteAction). Anything else stops, as before.
    const hold = muteAction(queue.playing?.meta) === "hold";
    if (hold) {
      const m = queue.playing.meta;
      if (!state.muteHold) state.muteHold = { turn: m.replay ? null : (m.turn_id ?? null), sid: m.sid || state.activeId, more: [] };
      if (!queue.paused) tpPause(); // the page's own pause first: the shell's mute then finds no clip playing to end
      clog("mute-hold", { turn: state.muteHold.turn, index: m.index ?? null, replay: Boolean(m.replay), at: Math.round((Number(queue.audio?.currentTime) || 0) * 100) / 100 });
    }
    if (state.currentTurn && state.currentTurn !== state.muteHold?.turn) state.mutedTurns.add(state.currentTurn);
    state.interrupted = null; // a reply cut by a barge-in does not come back muted
    if (!hold) {
      dropMuteHold("mute");
      state.replay = null;
      queue.flush(); // stop now and drop what was queued
    }
    if (!was || prefs.get("mutedMicWas", null) === null) prefs.set("mutedMicWas", micStateOf(state));
    if (state.hold && !state.hold.released) cancelUtterance("", { quiet: true }); // a press open now: nothing sent
    voiceOff("mute"); // the mic closes: wake word and hands-free off, the mic released
  }
  syncSound(); // muted: none of the three state sounds
  renderMute();
  renderStatus();
  shareTalkBack();
  shareAlwaysOn(why);
  if (!state.talkMuted && was) {
    const back = restoreTarget(prefs.get("mutedMicWas", null));
    prefs.set("mutedMicWas", null);
    clog("unmute-restore", { to: back, why });
    if (back === "standby") voiceOn("unmute");
    else if (back === "handsfree") enterHandsFree("unmute");
    unmuteHold();
  }
}

/** Unmuted: the reply mute paused stays paused (nothing speaks by itself); its sentences that came
 * while muted go in behind it, so Play reads on to its end (mutemic.js muteHoldAtUnmute). */
function unmuteHold() {
  const hold = state.muteHold;
  if (!hold) return;
  state.muteHold = null;
  const act = muteHoldAtUnmute(hold, { active: queue.isActive, paused: queue.paused, playingTurn: queue.playing?.meta?.turn_id ?? null });
  clog("unmute-hold", { paused: Boolean(queue.paused), active: queue.isActive, more: hold.more.length, act });
  if (act === "queue") for (const x of hold.more) speak(x.text, hold.sid, x.meta);
  else if (act === "unheard") for (const x of hold.more) receipts.unheard(hold.sid, x.meta.turn_id, x.meta.index);
  npSync();
}

/** The reply mute held is gone (stopped, another session): its late sentences are unheard. */
function dropMuteHold(why) {
  const hold = state.muteHold;
  if (!hold) return;
  state.muteHold = null;
  for (const x of hold.more) receipts.unheard(hold.sid, x.meta.turn_id, x.meta.index);
  clog("mute-hold-dropped", { why, more: hold.more.length });
}

/** A press or a mic request while muted: nothing records, said in words (no voice: muted). */
function mutedRefused(why) {
  clog("muted-refused", { why });
  flash(MUTED_PRESS_TEXT);
  try {
    window.Capacitor?.Plugins?.Haptics?.notification?.({ type: "WARNING" });
    navigator.vibrate?.([30, 60, 30, 60, 30]);
  } catch {}
  renderVoiceOff();
  renderMic();
}

/** The iPhone's always-on mic follows mute and its settings (OwnMic.swift; a no-op elsewhere). */
function shareAlwaysOn(why) {
  nativeAlwaysOn({ muted: state.talkMuted, mode: prefs.get("outsideCapture", "always"), input: prefs.get("alwaysOnMic", "phone"), lock: audioLockPref(), why })
    .then((s) => s && renderAlwaysOn(s));
}

/** Page names for the locks, in AUDIO_LOCKS order (call is the standard mode;
 *  driving mode switches to callPlain, followDrivingLock). They replace the shell's labels so older
 *  builds show them too. */
const AUDIO_LOCK_LABEL = { call: "Standard", callPlain: "No echo cancelling", callSolo: "Call mode, app audio only" };
/** Page wording that replaces the shell's detail line for a lock (the shell's is older). */
const AUDIO_LOCK_DETAIL = {
  callPlain: "Lets Maps speak directions. Driving mode uses this.",
};

/** The audio lock (iPhone build 18: one steady audio setup while the app is on; OwnMicPure.swift AudioLock).
 *  A saved music or musicSolo (no longer offered) comes up as call. */
function audioLockPref() {
  const v = prefs.get("audioLock", "call");
  return AUDIO_LOCKS.includes(v) ? v : "call";
}

function renderAlwaysOn(s = nativeStandby()) {
  const sec = $("alwaysOnSection");
  if (!sec) return;
  sec.hidden = !nativeAlwaysOnCapable();
  $("outsideCaptureSel").value = prefs.get("outsideCapture", "always") === "ptt" ? "ptt" : "always";
  $("alwaysOnMicSel").value = prefs.get("alwaysOnMic", "phone") === "headset" ? "headset" : "phone";
  // Build 18 shells: the audio lock replaces "Always-on mic uses" (the lock says which mic).
  const lockOn = nativeAudioLockCapable();
  $("audioLockRow").hidden = !lockOn;
  $("alwaysOnMicRow").hidden = lockOn;
  const sel = $("audioLockSel");
  // Only the offered locks: a shell that still knows music and musicSolo lists them too.
  // Page order and page labels, whatever order and wording the shell sends.
  const locks = Array.isArray(s?.locks)
    ? AUDIO_LOCKS.map((id) => s.locks.find((l) => l?.id === id)).filter(Boolean)
    : null;
  if (lockOn && locks?.length && sel.options.length !== locks.length) {
    sel.replaceChildren(...locks.map((l) => Object.assign(document.createElement("option"), { value: l.id, textContent: AUDIO_LOCK_LABEL[l.id] || l.label })));
  }
  sel.value = audioLockPref();
  const lk = locks ? locks.find((l) => l.id === sel.value) : null;
  $("audioLockDetail").textContent = lockOn && lk ? AUDIO_LOCK_DETAIL[lk.id] || lk.detail : "";
  $("alwaysOnState").textContent = alwaysOnLine(s);
}

/** Mute reaches every speaker that is not this page: the shell's background and Action button
 *  speakers (talkBack in its settings) and the bridge, which pushes no spoken reply to a locked
 *  phone while muted (talkback.js). Also at boot: the bridge may have restarted. */
function shareTalkBack() {
  actionButton?.rosterChanged?.();
  reportTalkBack(state.talkMuted).then((ok) => clog("talkback-shared", { muted: state.talkMuted, ok }));
}

const SPEAKER_ON = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 9v6h4l5 4V5L8 9H4zm12.5 3a4.5 4.5 0 0 0-2.5-4v8a4.5 4.5 0 0 0 2.5-4zM14 3.2v2.1a7 7 0 0 1 0 13.4v2.1a9 9 0 0 0 0-17.6z"/></svg>';
const SPEAKER_OFF = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 9v6h4l5 4V5L8 9H4z"/><path d="M16 9l5 6M21 9l-5 6" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" fill="none"/></svg>';

function renderMute() {
  const b = $("muteBtn");
  const m = state.talkMuted;
  b.setAttribute("aria-pressed", String(m));
  // Muted: no mic button, the mute button is the whole row (mutehold.js: hold to unmute, hold on to talk).
  b.closest(".mic-row")?.setAttribute("data-muted", String(m));
  $("muteLabel").innerHTML = (m ? SPEAKER_OFF : SPEAKER_ON) + `<span>${muteLabel(m)}</span>`;
  b.querySelector(".mute-sub").textContent = muteHint(m);
  b.setAttribute("aria-label", `${muteLabel(m)}. ${muteHint(m)}.`);
  $("mutedBanner").hidden = !m;
  $("mutedBanner").textContent = MUTED_BANNER;
  const a = state.sessions.find((s) => s.session_id === state.activeId);
  if (a) npSession(a);
}
const ptt = new PushToTalkRecorder();
const meter = new LevelMeter(document.getElementById("micMeter"));
ptt.onLevel = (data) => state.hold && !state.hold.viaVad && meter.feed(data);

/** Meter on while listening or holding; subtle during the send countdown. */
function renderMeter() {
  const holding = Boolean(state.hold?.confirmed && !state.hold.released);
  const counting = $("micBtn").dataset.counting === "true";
  meter.setMode(holding || (state.micOn && !counting) ? "live" : counting ? "subtle" : "off");
}

// ---------- client log (state transitions, shipped to the bridge for debugging) ----------
// Out of service the log could not be sent, and a page killed then lost it all (once
// nearly twenty minutes of it never reached the Mac). While sends fail, the newest events are kept
// (more of them), and on every hide they are written to localStorage; the next page sends them.
const CLIENT_LOG_MAX = 1500;
const CLIENT_LOG_KEEP = 800; // written on a hide while unsent (about 150 KB at most)
let clientLogBacklog = false;
const clientLogBuf = [];
function wireTrace() {
  trace.init(clog);
  // Hands-free while the mic is being brought back (a resume after another app, a retry
  // after a failure) is still hands-free; a log showed handsfree -> hold only because
  // recoverAfterSuspend sets micOn false while it restarts the mic.
  trace.watch("voiceMode", () => (state.voiceOff ? "off" : state.standby ? "listening-for-wake" : "handsfree"));
  trace.watch("micState", () => (state.micFailed ? "failed" : state.micOn ? "on" : state.micStarting || state.warmStart ? "starting" : "off"));
  trace.watch("playback", () => (state.replay ? "replay" : queue.isActive ? "playing" : "idle"));
  // What the status pill says about audio (speaking only while a clip sounds; see computeState).
  trace.watch("speakDot", () => (queue.isActive ? $("status").dataset.state : "off"));
}
let clientLogTimer = null;
function clog(ev, data = {}) {
  crashNote(ev, data);
  clientLogBuf.push({ t: Date.now(), ev, ...data });
  if (MOCK) {
    (window.__clog ||= []).push(ev); // dev: what happened, for headless checks
    (window.__clogData ||= []).push({ ev, ...data });
  }
  if (clientLogBuf.length > CLIENT_LOG_MAX) clientLogBuf.splice(0, clientLogBuf.length - CLIENT_LOG_MAX);
  clearTimeout(clientLogTimer);
  clientLogTimer = setTimeout(flushClientLog, clientLogBuf.length >= 20 ? 0 : clientLogBacklog ? 10000 : 3000);
}
function saveClientLog() {
  if (!clientLogBacklog || MOCK) return;
  try {
    localStorage.setItem("fleetvoice.logBacklog", JSON.stringify(clientLogBuf.slice(-CLIENT_LOG_KEEP)));
  } catch {}
}
try {
  const kept = JSON.parse(localStorage.getItem("fleetvoice.logBacklog") || "null");
  localStorage.removeItem("fleetvoice.logBacklog");
  if (Array.isArray(kept) && kept.length) clientLogBuf.push(...kept.slice(-CLIENT_LOG_KEEP), { t: Date.now(), ev: "log-backlog", n: kept.length });
} catch {}
function flushClientLog() {
  if (!clientLogBuf.length || MOCK) return;
  const events = clientLogBuf.splice(0, 400);
  api.clientLog({ session_id: state.activeId, version: PAGE_VERSION, events }).then(() => {
    if (clientLogBacklog) {
      clientLogBacklog = false;
      try {
        localStorage.removeItem("fleetvoice.logBacklog");
      } catch {}
    }
    if (clientLogBuf.length) setTimeout(flushClientLog, 200); // the rest of a backlog
  }, () => {
    clientLogBuf.unshift(...events); // keep them for after the gap
    if (clientLogBuf.length > CLIENT_LOG_MAX) clientLogBuf.splice(0, clientLogBuf.length - CLIENT_LOG_MAX);
    clientLogBacklog = true;
    clearTimeout(clientLogTimer);
    clientLogTimer = setTimeout(flushClientLog, 10000);
  });
}
window.addEventListener("pagehide", () => (flushClientLog(), saveClientLog()));
document.addEventListener("visibilitychange", () => document.visibilityState === "hidden" && saveClientLog());
installCrashLog({ send: clog, version: PAGE_VERSION });
// iPhone app: the mic and playback are native (native-engine.js, ios/.../AgentAudio.swift), so
// WebKit never switches the audio session under the mic. No-op in browsers and the Mac app.
setNativeLog(clog);
// iPhone app with the link on: LinkShell.swift hands its scrubbed "link:" lines here and keeps
// them until this returns true, so they reach client.log through the buffered report above.
window.__aoLinkLog = (lines) => {
  for (const l of lines || []) clog("link", { line: String(l.line || "").slice(0, 300), at: l.at });
  return true;
};
wireTrace();
// Native mic (shells with fvNative.capture.background): what keeps it running when the app
// leaves the foreground or the phone locks: hands-free listening, an utterance being heard
// (also a "Hey" message in Off), or an open message. Off with nothing being said lets go,
// as before (no mic in the background for nothing). A hold ends at the hide (the finger is
// gone; cutCapture sends it).
// A press still held (a Bluetooth button holds on after the app leaves the screen) keeps it too.
setNativeKeepCaptureWhen(() => Boolean(state.hold && !state.hold.released) || (!state.voiceOff && Boolean((state.micOn && !state.standby) || state.seg || state.dict)));
if (startNativeAudio()) clog("native-audio", { on: true });
routeWatch.start({ log: clog, held: () => queue.items.length + (queue.playing ? 1 : 0) });
// The headset went away while the shell's background voice speaks for the page: take it back
// at once (the page's queue is held; the old shell would play on the speaker after 10 min).
routeWatch.onHold(() => {
  if (!state.bgArmed) return;
  clog("bg-route-hold", { sid: (state.bgSid || "").slice(0, 8) });
  void bgReturn("route-hold");
});

// ---------- mic outages: the tracked number ----------
// "Visible mic failures per 100 sends": one mic-outage
// event per outage, logged when it ends, or when the page is hidden or unloaded while one is
// open. An outage: the mic was wanted, the page visible, and no non-zero audio arrived (or a
// start failed, or a tap was ignored). voice/scripts/mic-stall-rate.sh counts the ones of
// 3 s or more, plus every ignored tap, per 100 sends, per day and path.
// kind: no-frames | zero-frames | start-failed | start-timeout | tap-ignored.
const outage = { open: null, trigger: null, visibleAt: document.visibilityState === "visible" ? Date.now() : null };
/** When the page was last seen (became visible). A page frozen in the background runs its
 * timers before its visibilitychange event, so the first look at "visible" sets it too. */
function visibleSince() {
  if (outage.visibleAt == null && document.visibilityState === "visible") outage.visibleAt = Date.now();
  return outage.visibleAt;
}
const micPath = () => (vad.native ? "native" : "webkit");
const micInput = () => state.audioRoute?.inputs?.[0] || nativeMic.info?.input || null;
function micModeName() {
  if (state.hold) return "hold";
  if (state.standby) return "standby";
  return state.micOn || state.wantListening || state.recoverWasListening ? "handsfree" : "hold";
}
/** A lifecycle, interruption, route, reload or playback-end event: an outage starting
 * within 30 s of it names it as its trigger. */
function noteMicTrigger(ev) {
  outage.trigger = { ev, t: Date.now() };
}
function outageOpen(kind, startedAt = Date.now()) {
  if (outage.open || document.visibilityState !== "visible") return;
  // A start backdated into the background counts from when it was seen: nobody saw the mic
  // fail while the app was away (once 313 s logged, under 2 s of it in front).
  startedAt = Math.max(startedAt, visibleSince());
  const tr = outage.trigger && startedAt - outage.trigger.t <= 30000 ? outage.trigger.ev : null;
  outage.open = { t0: startedAt, kind, trigger: tr, taps: 0, mode: micModeName(), by: null };
}
/** What the page last did about the open outage (it is the recoveredBy if audio returns). */
function outageAction(by) {
  if (outage.open) outage.open.by = by;
}
function outageClose(recoveredBy = null) {
  const o = outage.open;
  if (!o) return;
  outage.open = null;
  clog("mic-outage", { ms: Date.now() - o.t0, path: micPath(), mode: o.mode, input: micInput(), kind: o.kind, trigger: o.trigger, taps: o.taps, recoveredBy: recoveredBy || o.by || "self" });
}
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") {
    visibleSince();
    noteMicTrigger("visible");
  } else {
    outage.visibleAt = null;
    outageClose("hidden");
  }
});
window.addEventListener("pagehide", () => {
  if (!outage.open) return;
  outageClose("unload");
  flushClientLog();
});
noteMicTrigger("load"); // a reload or a fresh start

/** The line under the mic button: the stored failure reason in plain words, then `tail`. */
function micReasonLine(tail) {
  return [micReasonText(state.micFailed), tail].filter(Boolean).join(" ");
}

// ---------- mic health ----------
// iOS Safari can suspend ("interrupted") the VAD's AudioContext or end/mute the mic
// track when playback starts or the audio route changes. Frames then stop, the VAD
// sits mid-utterance forever, and hands-free silently stops sending. So: watch the
// frames themselves, resume the context, re-acquire the mic, and only show
// "Listening" while audio is actually flowing.
const MIC_GAP_RECOVER_MS = 1500; // no frames this long: try resuming the context
const MIC_GAP_RESTART_MS = 5000; // still none: re-acquire the mic
let micWatchdog = null;

function micFrameSeen() {
  const now = performance.now();
  state.lastFrameAt = now;
  state.frameSeenAt = now; // only real frames (lastFrameAt is also reset by the watchdog)
  if (state.micBlocked) (state.micBlocked = false), renderMic(); // allowed again
  if (outage.open && (state.micOn || state.hold)) outageClose();
  if (state.micFailed && state.micOn) {
    state.micFailed = null;
    renderMic();
  }
  if (state.tapAt && (state.micOn || state.hold)) {
    clog("tap-latency", { ms: Math.round(now - state.tapAt), warm: state.tapWarm }); // tap to first frame
    state.tapAt = 0;
  }
  if (state.micHealth !== "ok") {
    if (state.micHealth !== "starting") clog("mic-frames-back", { after: state.micHealth });
    state.micHealth = "ok";
    state.micRestarts = 0;
    renderMic();
  }
}

function startMicWatchdog() {
  clearInterval(micWatchdog);
  state.lastFrameAt = performance.now();
  state.micHealth = "ok";
  state.micRestarts = 0;
  micWatchdog = setInterval(checkMic, 1000);
}

function stopMicWatchdog() {
  clearInterval(micWatchdog);
  micWatchdog = null;
}

// A pause in frames is expected (not a stall) while a reply plays, while iOS has the
// track muted for under 8 s, while the shell holds audio for another app, in the first
// 3 s after a route change, and while the app is hidden. None of those show "Mic paused"
// or rebuild the mic; only a pause outside them, or a mute that lasts, does.
function micPauseExpected() {
  const now = performance.now();
  const muted = state.trackMutedAt && now - state.trackMutedAt < 8000;
  const routeJustChanged = now - (state.routeChangedAt || 0) < 3000;
  return queue.isActive || muted || routeJustChanged || Boolean(window.fvNative?.interrupted) || document.visibilityState !== "visible";
}

async function checkMic() {
  if (!state.micOn || state.micBusy) return;
  // Native mic in the background: the shell refuses it there (it starts when the app is
  // open); a restart from here only piled up refused starts (two in four seconds). A resume
  // in progress owns the restart.
  if (state.recovering || (vad.native && document.visibilityState !== "visible")) return;
  const track = vad.stream?.getAudioTracks?.()[0];
  if (track && track.readyState === "ended" && state.micHealth !== "lost") return rearmMic("track-ended");
  const gap = performance.now() - (state.lastFrameAt || 0);
  if (gap < MIC_GAP_RECOVER_MS) return;
  if (micPauseExpected()) {
    if (state.micHealth === "recovering") {
      state.micHealth = "ok"; // transient: keep showing Listening
      renderMic();
    }
    state.lastFrameAt = performance.now() - MIC_GAP_RECOVER_MS + 500; // start counting when it ends
    vad.resumeContext();
    return;
  }
  if (state.micHealth === "ok") {
    state.micHealth = "recovering";
    clog("mic-stalled", { gap: Math.round(gap), ctx: vad.contextState() });
    // Frames still arriving (all zero, or not yet through the detector) or none at all.
    const rawAt = vad.native ? nativeMic.lastFrameAt : state.lastRawFrameAt;
    outageOpen(performance.now() - (rawAt || 0) < MIC_GAP_RECOVER_MS ? "zero-frames" : "no-frames", Date.now() - Math.round(gap));
    renderMic();
    await vad.resumeContext();
    return;
  }
  if (state.micHealth === "lost" || gap < MIC_GAP_RESTART_MS) return;
  await rearmMic("no-frames");
}

/** Native mic: a request the rebuild funnel declined, shown in plain words (a tap gets an
 * answer, never a silent no-op). */
function explainRebuildDecline(verdict, why) {
  if (!/tap/.test(why)) return;
  if (verdict === "starting") setMicLabel("Starting...", "The microphone is still starting. Listening begins as soon as audio arrives.");
  else if (verdict === "alive") setMicLabel("Mic paused...", "The microphone is on and sending audio; waiting for it to reach the speech detector.");
  else if (verdict === "spaced") setMicLabel("Reconnecting the microphone", "It was just restarted; waiting for audio before trying again.");
}

/** Finish a stuck utterance with what we have, then re-acquire the mic. Native mic: only
 * through the rebuild funnel, which declines while a start runs, while raw frames still
 * arrive, or right after another rebuild; a declined request is not counted as a restart. */
async function rearmMic(why) {
  if (state.micBusy) return;
  if (vad.native && vad.running) {
    const v = nativeMic.rebuildVerdict();
    if (v !== "rebuild" && v !== "join" && v !== "start") {
      outageAction("wait:" + v);
      explainRebuildDecline(v, why);
      return v;
    }
  }
  outageAction(why === "tap" || why === "resume-tap" ? "tap" : "rebuild");
  state.micBusy = true;
  try {
    if (state.seg && !state.hold) {
      const seg = state.seg;
      const pcm = concatPcm([...(seg.early?.pre || []), ...seg.frames]); // an Off clip keeps its pre-roll ("Hey")
      clog("mic-finish-stuck-utterance", { sec: +(pcm.length / 16000).toFixed(1) });
      // The mic stopped mid-utterance: what was said is kept and sent, marked, however short
      // or quiet (a 2.9 s clip cut by an app switch once went out unmarked; under 0.8 s
      // was dropped). An Off clip addressed to no one goes the old way.
      if (!cutCapture("mic-stopped")) {
        state.vadSuppress = true; // the restarted VAD must not resend this segment
        endSegment();
        if (pcm.length >= 16000 * 0.8) handleUtterance(pcm, { token: seg.token, uid: seg.uid });
      }
    }
    state.micRestarts = (state.micRestarts || 0) + 1;
    clog("mic-restart", { why, attempt: state.micRestarts, ctx: vad.contextState() });
    const verdict = await vad.restart();
    state.lastFrameAt = performance.now();
    if (["starting", "alive", "spaced", "idle"].includes(verdict)) {
      state.micRestarts--; // declined after all (a start began meanwhile): not a restart
      explainRebuildDecline(verdict, why);
    }
    if (state.micRestarts >= 3) {
      state.micHealth = "lost"; // stop thrashing; a tap restarts it
      clog("mic-lost");
    }
  } catch (err) {
    state.micHealth = "lost";
    clog("mic-restart-failed", { err: String(err?.message || err) });
  } finally {
    state.micBusy = false;
    renderMic();
  }
}

// ---------- automatic mic recovery ----------
// A lost mic ("lost" after three failed restarts, a failed start after a lock or a return
// from another app, a timed-out start) is rebuilt by itself, never waiting for a tap:
// retries after 1 s, 3 s, 10 s, then every 30 s, and at once on app-active, a route change,
// track-unmuted and a bridge reconnect. The mode comes back as it was: hands-free as
// hands-free, hold as a warm mic, Off as the warm wake listener. "Mic failed, tap to retry"
// (and the Resume listening button after a reload) shows only once 3 minutes of retries
// failed, and never in the first 90 s after a return to the foreground (disconnected
// listening resumes by itself). client.log:
// mic-auto-attempt, mic-auto-recovered (with how long it took), mic-auto-gave-up.
const MIC_BACKOFF_MS = [1000, 3000, 10000];
const MIC_BACKOFF_STEADY_MS = 30000;
const MIC_GIVEUP_MS = 180000;
const FG_QUIET_MS = 90000;
const micAuto = { t0: 0, attempt: 0, nextAt: 0, busy: false, gaveUp: false };
// When the page last came back to the foreground (the 90 s quiet window, audioResumeReload).
const fgAudio = { at: 0 };
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") fgAudio.at = Date.now();
  if (document.visibilityState === "visible" && state.micBlocked) setTimeout(() => retryBlockedMic("foreground"), 300);
});

// ---------- microphone permission off (iOS I4) ----------
// A denied microphone cannot come back by retrying: the button says so and where to allow
// it, the automatic retries stop, and it tries once more when the app comes back to the
// foreground (from Settings) or on a tap. It was "Reconnecting the microp..." and "Trying
// again by itself" forever.
const MIC_DENIED_RE = /denied|NotAllowed|permission/i;
function noteMicBlocked(msg) {
  if (!MIC_DENIED_RE.test(String(msg || ""))) return false;
  if (!state.micBlocked) clog("mic-blocked", { err: String(msg).slice(0, 160) });
  state.micBlocked = true;
  document.getElementById("resumeListening")?.remove(); // a tap there cannot help either
  micAuto.t0 = 0;
  micAuto.attempt = 0;
  return true;
}
/** Where to allow the microphone, for this kind of client. */
function micBlockedHint() {
  if (window.fvNative) return "Allow it in Settings, then Agent Operator, then Microphone.";
  if (window.__TAURI_INTERNALS__ || window.__TAURI__) return "Allow it in System Settings, then Privacy and Security, then Microphone.";
  return "Allow it in the browser's settings for this site, then tap here.";
}
async function retryBlockedMic(why) {
  if (!state.micBlocked || state.voiceOff || typingMic.active || state.micStarting || micStartInFlight()) return;
  clog("mic-blocked-retry", { why });
  state.micError = false;
  try {
    await startMicPatiently();
    state.micBlocked = false;
    state.micFailed = null;
    clog("mic-unblocked", { why });
    if (state.wantListening || prefs.get("listening", false)) await startHandsFree();
  } catch (err) {
    const msg = String(err?.message || err);
    state.micError = true;
    if (!noteMicBlocked(msg)) {
      state.micBlocked = false; // something else now: the usual retries take it
      showMicFailed(msg);
      micAutoNow("blocked-retry");
    }
  } finally {
    renderMic();
  }
}
/** Show "Mic failed, tap to retry" only after the retry schedule has run out, and not
 * right after a return to the foreground; until then the label says it is reconnecting. */
function micFailShown() {
  if (!state.micFailed) return false;
  if (fgAudio.at && Date.now() - fgAudio.at < FG_QUIET_MS) return false;
  return !(micAuto.t0 && performance.now() - micAuto.t0 < MIC_GIVEUP_MS);
}
/** Voice is on, so the mic should be on (Off listens for "Hey ...", hands-free listens). */
function micWanted() {
  if (state.voiceOff || state.hold || typingMic.active) return false;
  return Boolean(state.wantListening || prefs.get("listening", !MOCK) || state.standby);
}
function micNeedsRecovery() {
  if (state.voiceOff || state.hold || typingMic.active) return false;
  if (state.micHealth === "lost") return true;
  return Boolean(state.micError && state.micError !== "engine" && micWanted());
}
/** A start of the mic is under way (warm-up, a tap, a recovery): join it, never race it. */
function micStartInFlight() {
  return state.warmStart || vad.starting || (vad.native && nativeMic.starting) || null;
}
async function micAutoNow(why) {
  if (!micAuto.t0) await micAutoCheck(); // starts the clock if the mic really is down
  if (micAuto.t0) {
    micAuto.nextAt = 0;
    micAuto.why = why;
    micAutoCheck();
  }
}
async function micAutoCheck() {
  const now = performance.now();
  if (state.micBlocked) return; // retrying cannot help; the foreground or a tap does it
  if (!micNeedsRecovery()) {
    if (micAuto.t0) {
      // Recovered only when the mic is on and audio is arriving (it used to say
      // "recovered" as soon as the error flag was cleared for the attempt).
      const v = recoveryVerdict({
        busy: Boolean(micAuto.busy || state.micBusy || state.recovering || state.micStarting || micStartInFlight()),
        wants: micWanted(),
        micOn: state.micOn,
        frameAgoMs: now - (state.frameSeenAt || 0),
        sinceAttemptMs: now - (micAuto.lastAttemptAt || 0),
      });
      if (v.verdict === "wait") return;
      if (v.verdict === "failed") {
        clog("mic-recover-failed", { reason: v.reason, attempts: micAuto.attempt, ms: Math.round(now - micAuto.t0), micOn: state.micOn });
        outageOpen("start-failed", Date.now() - Math.round(now - micAuto.t0));
        showMicFailed(v.reason);
        if (state.micOn) state.micHealth = "lost"; // on but silent: rebuild it
        else state.micError = true; // keeps the backoff going
        renderMic();
        return;
      }
      clog(v.verdict === "recovered" ? "mic-auto-recovered" : "mic-auto-stopped", { ms: Math.round(now - micAuto.t0), attempts: micAuto.attempt });
      micAuto.t0 = 0;
      micAuto.attempt = 0;
      micAuto.gaveUp = false;
      state.micFailed = null;
      state.resumeAfterGiveUp = false;
      document.getElementById("resumeListening")?.remove();
      renderMic();
    }
    return;
  }
  if (!micAuto.t0) {
    micAuto.t0 = now;
    micAuto.attempt = 0;
    micAuto.nextAt = now + MIC_BACKOFF_MS[0];
    renderMic(); // "Reconnecting the microphone"
    return;
  }
  if (!micAuto.gaveUp && now - micAuto.t0 >= MIC_GIVEUP_MS) {
    micAuto.gaveUp = true; // retries go on every 30 s; now the user is told
    clog("mic-auto-gave-up", { attempts: micAuto.attempt, ms: Math.round(now - micAuto.t0) });
    if (!state.micFailed) showMicFailed("did not come back");
    if (state.resumeAfterGiveUp) showResumeButton();
    renderMic();
  }
  if (micAuto.busy || state.micBusy || state.recovering || state.micStarting || now < micAuto.nextAt) return;
  micAuto.busy = true;
  micAuto.attempt++;
  const wait = MIC_BACKOFF_MS[micAuto.attempt] ?? MIC_BACKOFF_STEADY_MS;
  micAuto.nextAt = now + wait;
  outageAction("auto");
  clog("mic-auto-attempt", { attempt: micAuto.attempt, why: micAuto.why || "timer", after_ms: Math.round(now - micAuto.t0), health: state.micHealth, error: state.micError || null });
  micAuto.why = null;
  try {
    if (state.micHealth === "lost") {
      state.micRestarts = 0;
      state.micHealth = "recovering";
      await rearmMic("auto");
    } else {
      // Back the way it was: hands-free only if it was on (a reload or hands-free start
      // set the pref), else the warm mic (hold) or the wake listener (Off).
      state.wantListening = Boolean(state.wantListening || prefs.get("listening", false) || state.recoverWasListening);
      state.micError = false;
      await recoverAfterSuspend("auto", 0);
    }
  } catch (err) {
    clog("mic-auto-failed", { err: String(err?.message || err) });
  } finally {
    micAuto.busy = false;
    micAuto.lastAttemptAt = performance.now();
  }
}
setInterval(micAutoCheck, 1000);

function startHandsFree() {
  // Muted means the mic is off (mutemic.js): no listening mode starts until unmuted.
  if (state.talkMuted) return (clog("handsfree-start-muted", {}), Promise.resolve());
  trace.action("handsfree-start");
  // Single-flight: a tap can arrive as pointer events and a synthetic click on iOS.
  if (!state.micStarting) state.micStarting = startHandsFreeOnce().finally(() => (state.micStarting = null));
  return state.micStarting;
}

async function startHandsFreeOnce() {
  // A tap from Off briefly opens the hold recorder; let it let go of the mic first,
  // or the detector's own mic request can stall behind it.
  for (let i = 0; i < 30 && state.hold; i++) await new Promise((r) => setTimeout(r, 100));
  if (state.micOn) return;
  if (typingMic.active) {
    // The message field has the mic let go (keyboard dictation): it comes back on blur.
    clog("handsfree-start-typing", { standby: state.standby });
    return;
  }
  unlockAudio();
  claimAudio("listening");
  releaseNativeHold("listen"); // an interruption hold mutes the mic tracks and the context
  state.vadSuppress = false;
  const track = vad.stream?.getAudioTracks?.()[0];
  let live = track?.readyState === "live" && track.enabled !== false;
  if (live && vad.running && vad.vad && vad.contextState() !== "running") {
    // The context went "interrupted" or "suspended" (a Bluetooth route dropped, a call):
    // it must be running within 500 ms, or the warm mic is rebuilt below.
    await Promise.race([vad.resumeContext(), new Promise((r) => setTimeout(r, 500))]);
    if (vad.native && vad.contextState() !== "running") {
      // Native: not capturing yet is a start in progress (a Bluetooth start takes about
      // 4.2 s), not a dead mic. Listening switches on now and shows "Starting..." until
      // frames arrive; resetting here stopped and rebuilt the engine under a slow start.
      clog("warm-mic-slow", { ctx: vad.contextState(), starting: Boolean(nativeMic.starting) });
    } else if (vad.contextState() !== "running") {
      clog("warm-mic-dead", { ctx: vad.contextState() });
      live = false;
      try {
        await vad.reset();
      } catch {}
    }
  }
  if (vad.running && vad.vad && live) {
    // Warm mic: the detector is already capturing; listening is just a switch.
    const flowing = performance.now() - (state.lastFrameAt || 0) < 300;
    state.micOn = true;
    prefs.set("listening", true); // a reload brings listening back
    prefs.set("micGranted", true);
    state.micError = false;
    vad.resumeContext();
    startMicWatchdog();
    state.micHealth = flowing ? "ok" : "starting"; // "Listening" only once frames flow
    state.micFailed = null;
    clog("handsfree-on", { warm: true, ctx: vad.contextState() });
    renderMic();
    renderStatus();
    return;
  }
  state.wantListening = true; // honoured whenever the mic comes up, even if slowly
  setMicLabel(state.recovering ? "Resuming audio..." : "Starting microphone...",
    state.recovering ? "The mic is reconnecting; listening starts by itself" : "Allow microphone access if the browser asks");
  try {
    await startMicPatiently();
    if (!state.wantListening) return; // tapped off meanwhile
    state.wantListening = false;
    await vad.resumeContext();
    state.micOn = true;
    prefs.set("listening", true); // a reload brings listening back
    prefs.set("micGranted", true); // from now on the mic is kept warm while the app is open
    startMicWatchdog();
    state.micFailed = null;
    clog("handsfree-on", { ctx: vad.contextState() });
  } catch (err) {
    state.micOn = false;
    const msg = String(err?.message || err);
    clog("handsfree-failed", { err: msg });
    outageOpen(/timed out/i.test(msg) ? "start-timeout" : "start-failed", Date.now() - Math.min(60000, Math.round(performance.now() - (state.tapAt || performance.now()))));
    if (engineBroken(err)) return showEngineRetry(err);
    state.micError = true;
    if (noteMicBlocked(msg)) return void renderMic(); // "Microphone is blocked": no retries
    showMicFailed(msg);
    if (micFailShown()) setMicLabel("Mic failed, tap to retry", micReasonLine("It also keeps trying by itself."));
    else setMicLabel("Reconnecting the microphone", micReasonLine("Trying again by itself."));
    micAutoNow("start-failed");
    return;
  }
  state.micError = false;
  renderMic();
  renderStatus();
}

/** onnxruntime remembers a failed wasm load for the life of the page; only a reload
 * gets a fresh one. */
function showMicFailed(reason) {
  state.micFailed = String(reason || "failed").slice(0, 120);
}

function engineBroken(err) {
  return /wasm|backend|initWasm/i.test(String(err?.message || err));
}

function showEngineRetry(err) {
  state.micError = "engine";
  clog("mic-engine-failed", { err: String(err?.message || err).slice(0, 200) });
  if (micWanted()) outageOpen("start-failed");
  setMicLabel("Retry mic", "The speech detector did not load (weak connection). Tap to retry.");
  scheduleEngineReload();
}

// The detector's wasm failed to load (5 times right after a deploy reload:
// "Importing a module script failed"). onnxruntime remembers that for the life of the
// page, so the page reloads itself (state kept) instead of leaving the mic dead until a tap:
// after 3 s, 15 s, 60 s, at most 3 times in 10 minutes, and never while the mic is in use.
const ENGINE_RELOAD_KEY = "fleetvoice.engineReload";
const ENGINE_RELOAD_DELAYS = [3000, 15000, 60000];
function scheduleEngineReload() {
  if (MOCK || state.engineReloadTimer) return;
  let r = {};
  try {
    r = JSON.parse(sessionStorage.getItem(ENGINE_RELOAD_KEY) || "{}") || {};
  } catch {}
  if (!r.t || Date.now() - r.t > 10 * 60000) r = { n: 0, t: Date.now() };
  if (r.n >= ENGINE_RELOAD_DELAYS.length) return void clog("mic-engine-reload-gave-up", { attempts: r.n });
  const delay = ENGINE_RELOAD_DELAYS[r.n];
  const t0 = Date.now();
  clog("mic-engine-reload-scheduled", { attempt: r.n + 1, delayMs: delay });
  setMicLabel("Retry mic", "The speech detector did not load. Loading it again by itself; tapping retries now.");
  const go = () => {
    if (state.micError !== "engine") return void (state.engineReloadTimer = null); // it came back
    const hold = reloadHoldNow(Date.now() - t0);
    if (hold) return void (state.engineReloadTimer = setTimeout(go, 2000));
    try {
      sessionStorage.setItem(ENGINE_RELOAD_KEY, JSON.stringify({ n: r.n + 1, t: r.t }));
      sessionStorage.setItem("fleetvoice.resume", JSON.stringify({ t: Date.now(), micOn: Boolean(prefs.get("listening", false) || state.wantListening), activeId: state.activeId, typed: $("typeInput").value || "", partial: "" }));
    } catch {}
    clog("mic-engine-reload", { auto: true, attempt: r.n + 1 });
    flushClientLog();
    setTimeout(() => location.reload(), 400); // let the log batch leave first
  };
  state.engineReloadTimer = setTimeout(go, delay);
}

/** Bring the detector up. iOS can take many seconds to give the mic back after a long
 * lock; a slow start is waited for (up to 30 s) rather than abandoned, and only then is
 * the pipeline rebuilt once. A start already in flight (a resume) is joined. */
async function startMicPatiently() {
  const attempt = async (label) => {
    const p = state.warmStart || vad.start();
    state.warmStart = p;
    const slow = setTimeout(() => setMicLabel("Still connecting the mic...", "Listening starts as soon as it is back"), 4000);
    try {
      await withTimeout(p, 30000, "microphone start");
    } finally {
      clearTimeout(slow); // never leave this label behind a failure
      if (state.warmStart === p) state.warmStart = null;
    }
  };
  try {
    await attempt();
  } catch (err) {
    clog("handsfree-start-retry", { err: String(err?.message || err) });
    if (/timed out/i.test(String(err?.message || err)) && audioResumeReload("mic-start-timeout", { err: String(err?.message || err) })) throw err;
    if (engineBroken(err)) throw err; // a second try cannot help; the page must reload
    setMicLabel("Resuming audio...", "Rebuilding the microphone");
    await resetAudioPipeline("start-retry");
    await attempt();
  }
}

// ---------- recovery after a long lock or suspension ----------
// A phone locked for hours freezes the page; on return the AudioContext, the mic track
// and the WebSocket may all be dead without any event. Detect the gap (timers that did
// not run, or the page becoming visible after a long time) and rebuild everything.
let lastTick = Date.now();
let hiddenSince = 0;
setInterval(() => {
  const now = Date.now();
  if (now - lastTick > 20000) recoverAfterSuspend("timer-gap", now - lastTick);
  lastTick = now;
}, 1000);
document.addEventListener("visibilitychange", () => {
  if (document.hidden) hiddenSince = Date.now();
  else {
    linkForeground("visible");
    const pending = state.micResumePending;
    state.micResumePending = null;
    if (pending || (hiddenSince && Date.now() - hiddenSince > 60000)) recoverAfterSuspend(pending ? `visible:${pending.why}` : "visible", Date.now() - hiddenSince);
  }
});
window.addEventListener("pageshow", (e) => {
  linkForeground("pageshow");
  if (e.persisted) recoverAfterSuspend("pageshow", 0);
});

/** Back in the foreground: the bridge link may have died while away with no event, or a
 * reconnect may hang in CONNECTING (seen with the phone back from another app: ws-closed
 * 1006, then no ws-open ever). BridgeStream.foreground reconnects at once (or pings an open
 * socket), retries at 5 s and reports "dead" at 15 s (reloadForDeadLink). */
function linkForeground(reason) {
  state.stream?.foreground?.(reason);
}

/** The link stayed down 15 s after a return while the bridge answers HTTP: a fresh page
 * (same restore as an update reload). Never mid-recording; never when the bridge itself is
 * down (the reload would land on an error page; the stream keeps retrying instead). */
async function reloadForDeadLink(why) {
  if (state.deadReload || MOCK) return "skip";
  state.deadReload = true;
  try {
    await api.health(3000);
  } catch {
    state.deadReload = false;
    clog("ws-dead-no-reload", { why, bridge: "down" });
    return "bridge-down";
  }
  for (let i = 0; i < 20 && (dictating() || state.hold || state.transcribing > 0); i++) await new Promise((r) => setTimeout(r, 1000));
  // An attempt still connecting through a slow relayed path gets its own timeout (12 to 15 s)
  // before a reload redoes everything over the same path.
  for (let i = 0; i < 15 && state.stream?.linkState?.() === "connecting"; i++) await new Promise((r) => setTimeout(r, 1000));
  if (state.stream?.linkState?.() === "open") {
    state.deadReload = false;
    clog("ws-dead-no-reload", { why, link: "open" });
    return "open";
  }
  clog("ws-dead-reload", { why });
  saveVoiceStateForReload();
  flushClientLog();
  setTimeout(() => location.reload(), 400); // let the log batch leave first
  return "reloading";
}
/** After a return from another app, audio that does not come back (a reply stalled 8 s, or
 * the mic start timed out) reloads the page with the voice state kept, once per return,
 * within 90 s of it (the shell's audio sometimes never resumed). Never in
 * mock mode or while recording. Returns true when the reload is on its way. */
function audioResumeReload(reason, detail = {}) {
  if (MOCK || state.audioResumeReload || !fgAudio.at) return false;
  const since = Date.now() - fgAudio.at;
  if (since > 90000 || dictating() || state.hold) return false;
  state.audioResumeReload = true;
  clog("audio-resume-reload", { reason, sinceForegroundMs: since, ...detail });
  saveVoiceStateForReload();
  flushClientLog();
  setTimeout(() => location.reload(), 400); // let the log batch leave first
  return true;
}

// The native shell's foreground probe (FleetVoiceShell.swift) reads the link and, if it is
// not open after 10 s, asks the page to reload itself so the voice state is restored.
window.__fvLink = () => (state.stream?.linkState?.() || (state.activeId ? "none" : "idle"));
window.__fvReload = (why = "native") => {
  reloadForDeadLink(why);
  return "ok";
};
// The native shell activates the audio session on every return to the foreground and
// says so; reopen the mic now so the first tap is warm.
function onAppActive(reason, detail = {}) {
  noteMicTrigger("app-active");
  setTimeout(() => micAutoNow(`app-active:${reason}`), 0);
  clog("app-active", { reason, ...detail, running: vad.running, track: vad.stream?.getAudioTracks?.()[0]?.readyState || null });
  linkForeground(`app-active:${reason}`);
  if (state.voiceOff) return; // voice off: the mic stays off
  const dead = !vad.running || vad.stream?.getAudioTracks?.()[0]?.readyState !== "live";
  if (dead && !state.recovering && (prefs.get("micGranted", false) || window.fvNative)) {
    recoverAfterSuspend(reason, Date.now() - (hiddenSince || Date.now()));
  } else {
    vad.resumeContext();
  }
}
window.addEventListener("fvnative", (e) => e.detail?.type === "appActive" && onAppActive("native-active", e.detail));
window.addEventListener("fvnative", (e) => {
  const t = e.detail?.type;
  if (t === "audioInterrupted" || t === "audioResumed" || t === "audioRouteLost") {
    clog("native-" + t, { ...e.detail, type: undefined });
    noteMicTrigger(t === "audioRouteLost" ? "route" : t === "audioInterrupted" ? "interruption" : "interruption-end");
  }
});

/** The shell holds playback while another app has the audio; a tap, a send or a stalled
 * reply in our app takes it back (the system lets the foreground app do that). */
function releaseNativeHold(why) {
  if (!window.fvNative?.interrupted) return;
  clog("native-hold-released", { why });
  try {
    window.fvNative._release();
  } catch {}
}
document.addEventListener("pointerdown", () => releaseNativeHold("tap"), true);
document.addEventListener("keydown", () => releaseNativeHold("key"), true);

// ---------- audio route (iPhone shell): one output volume with headphones ----------
// The shell reports every route change. With headphones the mic opens without echo
// cancellation (see vad.js), so talk-back keeps the same volume listening or not; the
// built-in speaker keeps it (adapting there is fine). A change reopens the mic once
// nothing is being said.
let routeRestartPending = false;
window.addEventListener("fvnative", (e) => {
  const d = e.detail || {};
  if (d.type !== "audioRoute") return;
  const { type, ...info } = d;
  clog("audio-route", info);
  noteMicTrigger("route");
  state.routeChangedAt = performance.now(); // frames may pause for a moment: expected
  setTimeout(() => micAutoNow("route-change"), 300);
  state.audioRoute = info;
  if (state.micOn || vad.running) vad.resumeContext(); // a route change can leave it "interrupted"
  // Rolled back with the native session: echo cancellation stays on
  // for every route until the headphone-volume fix is redone (it changed the capture
  // unit under a session WebKit keeps reconfiguring).
  if (setEchoCancellation(true)) {
    routeRestartPending = true;
    applyRouteToMic();
  }
});

function applyRouteToMic() {
  if (!routeRestartPending) return;
  if (!vad.running || !vad.stream) return void (routeRestartPending = false); // next open uses it
  if (state.seg || state.hold || state.micStarting) {
    clearTimeout(applyRouteToMic.t);
    applyRouteToMic.t = setTimeout(applyRouteToMic, 2000); // after this utterance
    return;
  }
  routeRestartPending = false;
  clog("mic-reopen", { why: "route", echoCancellation: !state.audioRoute?.headphones });
  vad.restart().catch((err) => clog("mic-reopen-failed", { err: String(err?.message || err) }));
}

/** In the shell: ask for the route and wait briefly for it, so the first mic open
 * already matches it (no reopen right after launch). Elsewhere resolves at once. */
function routeKnown(ms = 400) {
  if (state.audioRoute || !window.fvNative?.reportRoute) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => (window.removeEventListener("fvnative", on), clearTimeout(t), resolve());
    const on = (e) => e.detail?.type === "audioRoute" && done();
    const t = setTimeout(done, ms);
    window.addEventListener("fvnative", on);
    window.fvNative.reportRoute();
  });
}

/** The page needs audio now: the shell stops mixing with other apps (music keeps
 * playing until then). Once per page; the shell keeps it for the app's lifetime. */
let audioClaimed = false;
// ---------- the mic released (internally state.voiceOff) ----------
// This is no state of its own: only mute closes the mic
// (setTalkMuted; "mic off" said or typed, the Mac menu bar and a Bluetooth "Mute or unmute" all
// mute), and a first launch waits for its first touch (W6, I15). The mic is released completely
// (no warm mic, so no orange dot) and nothing listens. Unmute or the first tap bring it back.
async function voiceOff(why) {
  if (state.voiceOff) return;
  state.firstLaunch = false; // muted from here: unmute brings the mic back
  trace.action("voice-off", { why });
  clog("voice-off", { why });
  outageClose("stopped");
  state.voiceOff = true;
  prefs.set("voiceOff", true);
  state.micOffTapAt = why === "tap" ? performance.now() : 0; // a second tap may follow: keep the mic for it
  if (state.dict) cancelDictation("mic off", { quiet: true });
  clearFollowUp();
  if (state.hold) cancelUtterance("", { quiet: true });
  if (state.micOn) await stopHandsFree();
  setConvo(false);
  state.standby = true; // the next tap comes back Waiting for Hey
  try {
    await ptt.release();
  } catch {}
  await releaseMicWhenOff();
  if (state.voiceOff) {
    // not if a double tap already turned it back on
    nativeConversationEnd("mic off"); // VoiceCore shells: the call-like I/O ends, the mic goes off
    // muting says its own words (Mic off is no state of its own)
  }
  renderVoiceOff();
}

/** Mic off: stop every mic track (iOS drops the orange dot). On older iPhone shells a capture
 * stop while a reply plays rebuilds the engine under it, so there it waits for the reply to
 * end (nothing listens meanwhile: micOn is false). VoiceCore shells move the reply to their
 * output engine instead, so the mic goes off at once. */
function releaseMicWhenOff() {
  clearTimeout(releaseMicWhenOff.t);
  if (!state.voiceOff || state.micOn) return Promise.resolve();
  const later = (ms) => (releaseMicWhenOff.t = setTimeout(releaseMicWhenOff, ms), Promise.resolve());
  // A tap to Mic off keeps the mic for the double-tap window (a second tap means hands-free:
  // the mic is not released and asked for again), and while a press made in it is still down.
  const wait = (state.micOffTapAt || 0) + DOUBLE_TAP_MS - performance.now();
  if (wait > 0) return later(wait);
  if (state.hold) return state.micOffTapAt && vad.running ? later(300) : Promise.resolve();
  if (vad.native && queue.isActive && !nativeCaptureStopIsCheap()) return later(500);
  // One release at a time (voiceOff and the stopHandsFree inside it both ask).
  return (releaseMicWhenOff.p ||= vad.reset().catch(() => {}).finally(() => (releaseMicWhenOff.p = null)));
}

function voiceOn(why) {
  if (!state.voiceOff) return;
  if (state.talkMuted) return mutedRefused("voice on: " + why); // muted: the mic stays off
  state.firstLaunch = false;
  trace.action("voice-on", { why });
  clog("voice-on", { why });
  clearTimeout(releaseMicWhenOff.t);
  state.micOffTapAt = 0;
  state.voiceOff = false;
  prefs.set("voiceOff", false);
  unlockAudio();
  flash("Waiting for Hey");
  renderVoiceOff();
  warmUp();
  enterStandby("voice on"); // Waiting for Hey: the mic is warm and listens for "Hey ..."
}

// ---------- wake words: Off (wake listening) and dictation ----------
// "Off" (internally state.standby) is the idle state whenever voice is on, and sits next to hands-free: the detector, bandpass and noise
// floor run, but an utterance is only checked for a wake phrase (0.4 to 4 s voiced,
// speech-like, above the floor) by the bridge (purpose=wake: it keeps nothing and sends
// back only the target and the words after the name) and otherwise forgotten. Nothing is
// sent and nothing is spoken until "Hey operator" / "Hey AtlasBot" matches. A wake (also
// from hands-free) plays the wake tone, switches to that session and opens a dictation
// window. How it ends is the message policy (voicemode.js, messagePolicy below): after a
// wake, a pause of wakeCfg.sendPauseSec (2.5 s) sends it whole with a soft tick, and for
// FOLLOW_UP_MS after that tick new speech is a follow-up to the same agent. An end phrase
// ("send it", "over", "that's all", "end message") still sends at once and is never part of
// the text; a tap sends; "cancel that" / "never mind" drops it. A tap to talk keeps the
// old manual ending (no pause send). Then back to standby (or hands-free).
const wakeDedupe = new WakeDedupe();
const wakeCfg = {
  endPhrases: prefs.get("wakeEndPhrases", WAKE_CONFIG.defaultEndPhrases),
  silenceSec: prefs.get("wakeSilenceSec", WAKE_CONFIG.defaultSilenceSec),
  leavePhrases: prefs.get("wakeLeavePhrases", WAKE_CONFIG.defaultLeavePhrases),
  sendPauseSec: sendPauseMs(prefs.get("wakeSendPauseSec", SEND_PAUSE_MS / 1000)) / 1000, // silence that sends an addressed message
  namePauseSec: clampWakePause(prefs.get("wakeNamePauseSec", WAKE_PAUSE.defaultSec)), // silence after "Hey X" before X says its name
  commandWake: prefs.get("commandWake", DEFAULT_COMMAND_WAKE), // "Hey Command, ...": the only way into a command
};
/** What the app calls the user (Settings, "Your name"). */
function userName() {
  return String(prefs.get("userName", DEFAULT_USER_NAME) || "").trim() || DEFAULT_USER_NAME;
}
const wakeCount = { checks: 0, misses: 0, skipped: 0, loggedAt: 0 };
let wakeChain = Promise.resolve();
let wakeQueued = 0; // standby clips waiting for (or in) a wake check: a pause never sends ahead of them
let dictTimer = null;
let followUpTimer = null;

/** The one place that picks how a dictated message ends (voicemode.js). A future voice
 * mode ("listen until I say send it", a headphone button) is a change here only. */
function messagePolicy(kind) {
  if (kind === "watch") return buttonSend({ startedAt: Date.now() }); // button start, button end
  return pauseToSend({ pauseMs: sendPauseMs(wakeCfg.sendPauseSec), followUpMs: FOLLOW_UP_MS });
}

/** Where a message window goes back to when it ends: "off" (Mic off: the mic is released
 * again), "standby" (Waiting for Hey), "handsfree", or "hold" (a hold in hands-free). */
function priorMode(fromDetector = false) {
  if (state.voiceOff) return "off";
  if (state.standby) return "standby";
  return state.micOn ? (fromDetector ? "handsfree" : "hold") : "off";
}

function standbyIdle() {
  return Boolean(state.standby && state.micOn && !state.dict);
}

function currentWakeTargets() {
  return wakeTargets(state.sessions);
}

/** Standby is quieter: a wake phrase is checked 1 s after it ends; hands-free uses the
 * configured send pause; dictation the shorter of that and the message send pause (a
 * segment end only splits the parts of a message; the policy decides when it is sent). */
function syncStandbyRedemption() {
  let ms = Math.round(clampPause(state.pauseSec) * 1000);
  if (state.standby && !state.dict) ms = WAKE_CONFIG.standbyRedemptionMs;
  else if (state.dict?.policy?.pauseMs) ms = Math.min(ms, state.dict.policy.pauseMs);
  vad.setRedemption(ms);
}

async function enterStandby(why) {
  if (state.talkMuted) return mutedRefused("standby: " + why); // muted: no wake word listening
  trace.action("standby-enter", { why });
  if (state.voiceOff) voiceOn(why);
  clog("standby-on", { why, micOn: state.micOn });
  setConvo(false);
  state.standby = true;
  prefs.set("standby", true);
  syncStandbyRedemption();
  if (!state.micOn) await startHandsFree();
  renderMic();
  renderStatus();
  renderWakeSettings();
}

/** A tap's one meaning (the mic button, Enter on it, a Space tap): an open message is sent;
 * otherwise the Bluetooth talk key's press (micTap): one tap pauses the reply speaking, resumes
 * a paused one where it stopped, else nothing; two or more quick taps are the talk key's press
 * counts (Settings, the one map). A tap never changes the mic any more
 * (turning it off belongs to mute): the mute button turns it off. A mic that failed to start is still retried as well ("Mic
 * failed, tap to retry"). count: false acts at once as one tap (Enter on the focused mic). */
function tapAction(why = "tap", { count = true } = {}) {
  if (state.dict) return dictTap();
  if (state.voiceOff && state.firstLaunch) return void voiceOn(why); // a first launch: the first tap asks for the mic (W6, I15)
  const act = micTap(why, { count });
  if (!state.voiceOff && !state.micOn && state.micError && state.micError !== "engine") enterStandby(why);
  return act;
}

// ---------- the mic button's taps = the Bluetooth talk key's presses ----------
// One tap: buttonmap.js singlePressAct (the button's run end uses it too) with the button's own
// handlers (buttonPauseSpeech, buttonResumeSpeech, the press sounds' thud), so the two inputs
// cannot drift. Two or more taps, each within the press gap of the last release (Settings,
// "Presses count together within", 450 ms by default): the talk button's press count, through
// the button map's own code (buttonMap.micPresses -> runPress: a pinned agent, a swap, any
// press action, the name said). Timing as the button's: a pause acts at the first tap (the
// button pauses at its first down); a resume, the thud or a count acts when the gap has passed
// with no further tap (the button's run end). Double, triple and longer tap runs are custom
// actions defined in settings.
let micRun = null; // { n, speech, act, at (last release), timer }: taps counting toward a run
const micGap = () => buttonMap?.gapMs?.() || PRESS_GAP_MS;
function micTapDo(act) {
  if (act === "pause") buttonPauseSpeech();
  else if (act === "resume") buttonResumeSpeech();
  else if (!playTopVisible("mic tap")) pressSounds.nothing("single press"); // no reply on screen: heard as nothing
}

// Nothing speaking and nothing paused: a single press (the talk key, the mic) plays the topmost
// agent reply visible on screen, from its start, as its own play would (taptoggle.js
// topVisibleReply). Not the unheard logic.
function topVisibleReplyEl() {
  const tr = $("transcript");
  if (!tr) return null;
  const v = tr.getBoundingClientRect();
  const els = [...tr.querySelectorAll(".msg")];
  const items = els.map((el) => {
    const r = el.getBoundingClientRect();
    return { top: r.top, bottom: r.bottom, reply: el.classList.contains("assistant") && Boolean(msgText(el).trim()) };
  });
  const i = topVisibleReply(items, { top: v.top, bottom: v.bottom });
  return i < 0 ? null : els[i];
}
document.addEventListener("visibilitychange", () => document.hidden && recordTopReply("hidden"));
let topReplyTimer = 0;
document.addEventListener("scroll", (e) => {
  if (e.target?.id !== "transcript") return;
  clearTimeout(topReplyTimer);
  topReplyTimer = setTimeout(() => recordTopReply("settled"), 800); // the view settled
}, true);
/** A reply of the agent on screen that was set aside with its place (a switch away: the page's
 * own chip, or the app's while frozen, parkedFromApp) counts as paused: a
 * single press with nothing speaking goes on with it from the sentence where it stopped. */
function playParked(why) {
  const sid = state.activeId;
  const list = (sid && state.sessionHeld[sid]) || [];
  const todo = list.filter((x) => !x.heard && x.meta?.turn_id != null);
  if (!todo.length) return false;
  delete state.sessionHeld[sid];
  prefs.set("sessionHeld", state.sessionHeld);
  renderHeldChips();
  clog("play-parked", { why, turn: todo[0].meta.turn_id, from: todo[0].meta.index ?? 0, sentences: todo.length });
  unlockAudio();
  for (const x of todo) speak(x.text, sid, { ...x.meta, force: true });
  renderTransport();
  return true;
}
/** The app set a reply aside while the page was frozen ({sid, turn_id, index}): it waits in its
 * agent's chip from that sentence, as a switch in the app leaves it. */
function parkedFromApp(p) {
  const texts = state.turnSentences[p.turn_id] || [];
  const from = Math.max(0, Number(p.index) || 0);
  let n = 0;
  for (let i = from; i < texts.length; i++) {
    if (!texts[i]) continue;
    holdForSession(p.sid, texts[i], { turn_id: p.turn_id, index: i, sid: p.sid });
    n++;
  }
  clog("parked-from-app", { sid: p.sid, turn: p.turn_id, from, sentences: n });
}
/** The app went on with a parked reply away: the page's copy of it goes. */
function unparkedFromApp(p) {
  const list = state.sessionHeld[p.sid];
  if (!list) return;
  state.sessionHeld[p.sid] = list.filter((x) => p.turn_id != null && x.meta?.turn_id !== p.turn_id);
  if (!state.sessionHeld[p.sid].length) delete state.sessionHeld[p.sid];
  prefs.set("sessionHeld", state.sessionHeld);
  renderHeldChips();
}
/** Away there is no screen: the app plays the reply that was topmost when the page was last
 * visible (ButtonLink setMap "top": {sid, turn_id, texts, voice, speed, name}). Recorded when
 * the view settles and as the page goes to the background, then handed over (buttonMap push). */
let topReply = null;
let topReplyKey = "";
function recordTopReply(why) {
  if (document.visibilityState !== "visible" && why !== "hidden") return;
  const el = topVisibleReplyEl();
  const sid = state.activeId;
  let next = null;
  if (el && sid) {
    const texts = planFrom(turnGroup(el).map(msgText), 0, 0).map((p) => p.text).filter(Boolean).slice(0, 80);
    const v = voiceFor(sid);
    if (texts.length) next = { sid, turn_id: el.dataset.turn || null, texts, voice: v.voice || "", speed: v.speed ?? 1, name: nameOf(sid) };
  }
  const key = next ? `${next.sid}|${next.turn_id}|${next.texts[0]}` : "";
  topReply = next;
  if (key === topReplyKey) return;
  topReplyKey = key;
  clog("top-reply", { why, turn: next?.turn_id || undefined, sentences: next?.texts.length || 0 });
  buttonMap?.retarget?.(); // the app's copy follows
}
function playTopVisible(why) {
  if (mutedBlocks(state.talkMuted)) return false; // muted: nothing plays (the thud)
  if (playParked(why)) return true; // a reply set aside in this agent counts as paused: it goes on
  const el = topVisibleReplyEl();
  if (!el) return false;
  clog("play-top", { why, turn: el.dataset.turn || undefined });
  trace.action("play-top", { why });
  tpRead(el, 0);
  renderTransport();
  return true;
}
/** A press of the mic button went down: a run's end waits for what this press turns out to be. */
function micRunHold() {
  if (!micRun) return;
  clearTimeout(micRun.timer);
  micRun.timer = 0;
}
/** The press became a hold (or anything but a tap): the taps before it are dropped. A reply the
 * first tap paused stays paused (the hold's own outcome decides about it). */
function micRunDrop(why) {
  if (!micRun) return;
  clearTimeout(micRun.timer);
  clog("mic-run-dropped", { n: micRun.n, why });
  micRun = null;
}
function micRunArm() {
  const r = micRun;
  clearTimeout(r.timer);
  r.timer = setTimeout(() => micRunEnd(r), micGap());
}
function micRunEnd(r) {
  if (micRun !== r) return;
  micRun = null;
  clog("mic-run", { n: r.n, act: r.n === 1 ? r.act : undefined });
  if (r.n === 1) {
    if (r.act !== "pause") micTapDo(r.act); // the pause came with the tap
    return;
  }
  if (buttonMap?.micPresses) return buttonMap.micPresses(r.n, r.speech);
  if (r.speech === "playing") buttonResumeSpeech(); // no button map (cannot happen: it mounts with a stand-in)
  pressSounds.nothing("presses: no map");
}
// ---------- taps right after a mic hold is let go (holdback.js) ----------
// Two or more taps cancel, so mashing the button works; the press styles apply the same in the
// app, out of it and locked. A hold on the mic button
// that sends waits the hold-back moment (Settings: "Moment to cancel after you let go", 0.5 s;
// 0: at once), as a Bluetooth talk does. Taps starting inside it decide that message, the same as
// the talk key's taps after release (buttonmap.js afterEnd): one tap sends it silently (the
// reply waits, the "shh"), two or more cancel it (nothing sent, the cancel cue). A hold as the
// first press there is a slipped finger: the same message goes on in it (micAfterJoin);
// a hold after taps lets it go at once and records on. Not the tap rule, not a press count. No tap: it goes.
let micAfter = null; // { n, timer, token }: taps about the mic hold just let go
let micHoldToken = null; // the token of the last mic hold that opened the hold-back moment
function micAfterBegin() {
  if (micAfter) return true;
  if (!holdBack.windowOpen || micHoldToken == null || !holdBack.forToken(micHoldToken)) return false; // a token may be 0
  micAfter = { n: 0, timer: 0, token: micHoldToken };
  holdBack.extend();
  clog("mic-after", { act: "begin" });
  return true;
}
function micAfterTap() {
  const a = micAfter;
  a.n++;
  clearTimeout(a.timer);
  clearTimeout(armTapWatchdog.t); // a reaction: it decides the held message
  a.timer = setTimeout(() => {
    if (micAfter !== a) return;
    micAfter = null;
    const kind = a.n === 1 ? "quiet" : "cancel";
    clog("mic-after", { act: kind, taps: a.n });
    if (!holdBackAct(kind)) pressSounds.nothing("after release: already gone");
  }, micGap());
  renderMic();
}
/** The first press inside the moment, still held at HOLD_MIN_MS: a slipped finger, the same
 *  message goes on (holdBackJoin). After taps a hold still sends the held one (micAfterHold). */
function micAfterJoin(h) {
  const a = micAfter;
  if (!a || a.n || state.hold !== h || h.released) return;
  clearTimeout(a.timer);
  micAfter = null;
  clog("mic-after", { act: "join" });
  holdBackAct("join");
}
function micAfterHold() {
  const a = micAfter;
  if (!a) return;
  clearTimeout(a.timer);
  micAfter = null;
  clog("mic-after", { act: "send", why: "hold" });
  holdBackAct("send"); // the held message goes as it was; the new hold records on
}

// ---------- two-finger tap on the mic button: hands-free on, and off again ----------
// micstart.js TwoFingerTap (a two-finger tap on the on-screen button enables hands-free).
// Both fingers on the button, or one on it and one beside it;
// the press the first finger began is called off before it could be a tap, a count or a hold.
const twoFinger = new TwoFingerTap();
let twoFingerClickUntil = 0;
function twoFingerStart() {
  const h = state.hold;
  if (h && !h.released && !h.target) {
    clearTimeout(h.timer);
    clearTimeout(h.bargeTimer);
    h.released = true;
    h.cancelled = true;
    state.hold = null;
    if (h.confirmed) stopPartial(true);
    if (!h.viaVad) {
      ptt.recording = false;
      Promise.allSettled([h.ready]).then(() => ptt.release().catch(() => {}));
    }
  }
  hp = null; // the fingers belong to the gesture now: their lifts end no press
  state.mutedPress = null;
  clearTimeout(armTapWatchdog.t);
  micRunDrop("two fingers");
  clog("two-finger", { act: "start" });
  renderMic();
}
function twoFingerEnd(v) {
  twoFingerClickUntil = performance.now() + 400; // the lifts make no click under them
  clog("two-finger", { act: v });
  trace.action("mic-two-finger", { act: v });
  if (v !== "tap") return void renderMic();
  if (micMode() === "handsfree") return leaveHandsFree("two-finger tap");
  if (!state.activeId) {
    flash("Pick a session first.");
    return void renderMic();
  }
  return enterHandsFree("two-finger tap");
}

// ---------- right-click on the mic button: the mouse's two-finger tap ----------
// micstart.js rightClickAction. A mouse's second button, a trackpad's
// two-finger click or ctrl-click on a Mac; a touch long-press does nothing. Never a press
// (secondaryPress in micPointerDown), and a hold under way is left alone.
let lastPointerType = ""; // the last pointerdown's (WebKit's contextmenu carries none)
function micRightClick(e) {
  const busy = Boolean(state.hold && !state.hold.released) || twoFinger.busy;
  const act = rightClickAction({ pointerType: e.pointerType, lastPointerType, busy, mode: micMode(), activeId: state.activeId });
  if (!act) return;
  clog("right-click", { act });
  trace.action("mic-right-click", { act });
  if (act === "leave") return leaveHandsFree("right-click");
  if (act === "pick") {
    flash("Pick a session first.");
    return void renderMic();
  }
  return enterHandsFree("right-click");
}

/** keepWatchdog: a mic repair runs with this tap; its own reaction is what the watchdog waits for.
 * count: false (Enter) acts at once as one tap. */
function micTap(why, { count = true, keepWatchdog = false } = {}) {
  // The tap acted (on the reply, or as nothing): a reaction, never a stuck mic (the tap
  // watchdog only looked for a mic change, which a tap no longer makes).
  if (!keepWatchdog) clearTimeout(armTapWatchdog.t);
  const now = performance.now();
  if (count && micRun && now - micRun.at <= micGap() + 1500) {
    micRun.n++;
    micRun.at = now;
    clog("mic-tap", { why, n: micRun.n });
    micRunArm();
    renderMic();
    return "count";
  }
  micRunDrop("new run");
  const speech = queue.isActive ? (queue.paused ? "paused" : "playing") : "none"; // the button map's ctx.speech
  const act = singlePressAct(speech);
  clog("mic-tap", { why, act, n: count ? 1 : undefined });
  trace.action("mic-tap", { act });
  if (act === "pause" || !count) micTapDo(act);
  if (count) {
    micRun = { n: 1, speech, act, at: now, timer: 0 };
    micRunArm();
  }
  renderMic(); // the press drew the hold hint on the button: back to the state's own line
  return act;
}

/** Hands-free, entered only on purpose: the spoken "hands-free", "Hey X, let's talk", or
 * "Hands-free for now" in the session menu or Settings. It announces itself (a cue and one
 * short line) and lapses by itself (HANDS_FREE_LAPSE_MS). */
async function enterHandsFree(why) {
  if (state.talkMuted) return mutedRefused("hands-free: " + why); // muted: no hands-free
  if (state.voiceOff) voiceOn(why);
  unlockAudio();
  const was = !state.standby;
  await exitStandby(why, { to: "handsfree" });
  if (!was) handsFreeAnnounce(true, why);
}

/** Back from hands-free to Waiting for Hey (a tap, "standby", "stop hands-free", "over",
 * the lapse), with the closing cue and line. */
async function leaveHandsFree(why, { quiet = false } = {}) {
  if (state.standby || state.voiceOff) return;
  await enterStandby(why);
  if (quiet) {
    // A push-to-talk start has its own sound: no closing cue over it (it would be recorded).
    clog("handsfree-leave", { why });
    state.handsFreeSentAt = Date.now();
    flash("Hands-free off");
    return;
  }
  handsFreeAnnounce(false, why);
}

/** Push to talk and hands-free never run together: a talk started by any
 * push-to-talk entry (the Lock Screen control, the Action button, Siri, a Bluetooth button, a
 * hold on the mic) turns hands-free off first; it stays off (Waiting for Hey) after the talk. */
function pttEndsHandsFree(via) {
  if (state.voiceOff || state.standby || !state.micOn) return;
  clog("handsfree-off-for-ptt", { via });
  leaveHandsFree("push to talk", { quiet: true });
}

/** Hands-free starting or ending is never silent: an open mic that nobody can see must be
 * heard (a mic left open unseen can stay on for half an hour).
 * "Hands-free on." is always said (an open mic is told in words too). Its own cues
 * (palette.js handsfree_on, a strum up; handsfree_off, steps down and a shut), no
 * longer the wake tone and the cancel notes. "Hands-free off." is said only when it ends
 * by itself (the lapse, a reload), where the closing cue alone comes
 * unasked; when the user ends it (a tap, the menu, "standby", "over") the closing cue is enough
 * (status lines are sounds). */
const HANDS_FREE_OFF_SAID = new Set(["lapse", "reload"]);
function handsFreeAnnounce(on, why) {
  clog(on ? "handsfree-enter" : "handsfree-leave", { why });
  state.handsFreeSentAt = Date.now();
  cues.unlock();
  cues.chime(on ? "handsfree_on" : "handsfree_off", { force: true });
  flash(on ? "Hands-free on" : "Hands-free off");
  if (on || HANDS_FREE_OFF_SAID.has(why)) speakSystem(on ? "Hands-free on." : "Hands-free off.", { force: true, system: true });
}

// Hands-free lapses by itself after 3 minutes in which nothing was sent (a reply playing
// counts as use: the user is listening, about to answer), never in the middle of an utterance.
const HANDS_FREE_LAPSE_MS = 3 * 60 * 1000;
let handsFreeLapseMs = HANDS_FREE_LAPSE_MS; // dev hook (__fv.setHandsFreeLapse) shortens it in checks
function checkHandsFreeLapse() {
  if (state.standby || state.voiceOff || !state.micOn) return;
  const since = Math.max(state.handsFreeSentAt || 0, state.lastPlaybackEnd || 0);
  if (!since) return void (state.handsFreeSentAt = Date.now());
  if (Date.now() - since < handsFreeLapseMs || queue.isActive) return;
  if (state.seg || state.hold || state.dict || state.transcribing > 0 || state.utterancePipeline > 0) return;
  clog("handsfree-lapse", { idleMs: Date.now() - since });
  leaveHandsFree("lapse");
}
setInterval(checkHandsFreeLapse, 1000);

/** to: "handsfree" (keep listening, send on pauses) or "off". */
async function exitStandby(why, { to = "handsfree" } = {}) {
  trace.action("standby-exit", { why, to });
  const was = state.standby;
  state.standby = false;
  prefs.set("standby", false);
  setConvo(false);
  if (was) clog("standby-off", { why, to });
  if (state.dict) state.dict.prior = to === "off" ? "off" : "handsfree";
  syncStandbyRedemption();
  if (to === "off" && state.micOn) await stopHandsFree();
  else if (to === "handsfree" && !state.micOn) await startHandsFree();
  renderMic();
  renderStatus();
  renderWakeSettings();
}

/** A finished standby utterance: cheap gate, then a wake check on the bridge (in order). */
function standbyUtterance(pcm, stats, { uid }) {
  let g = wakeGateAfterEarly(stats, stats.earlyMatched, WAKE_CONFIG, NOISE_CFG.minMarginDb);
  if (g.override) {
    clog("wake-gate-override", { why: g.override, speechMs: stats.speechMs, meanProb: stats.meanProb, marginDb: stats.marginDb });
    stats = { ...stats, gateOverride: g.override };
  }
  // A long first breath ("Hey AtlasBot, <a whole paragraph>"): only its first seconds are
  // wake-checked; on a match the whole clip is checked again for the words after the name.
  const long = !g.ok && g.why === "long" && handsFreeWakeGate(stats, WAKE_CONFIG, NOISE_CFG.minMarginDb).ok;
  if (long) g = { ok: true };
  if (!g.ok) {
    wakeCount.skipped++;
    return;
  }
  const targets = currentWakeTargets();
  if (!targets.length) return;
  const head = long ? pcm.subarray(0, Math.round(16 * WAKE_CONFIG.longPrefixMs)) : pcm;
  wakeQueued++;
  wakeChain = wakeChain.then(async () => {
    // A clip queued behind a wake that matched is the start of the message, not a wake.
    if (state.dict) return handleUtterance(pcm, { uid, stats, token: state.utterToken });
    // Queued behind "Hey X, let's talk": the conversation has begun, this is a message.
    if (state.convo && state.micOn && !state.standby) return handleUtterance(pcm, { uid, stats, token: state.utterToken });
    if (!state.standby || !state.micOn) return;
    wakeCount.checks++;
    let r = null;
    try {
      r = await withTimeout(wakeCheck(head, targets), 10000, "wake check");
      if (long && r?.wake) {
        // The prefix matched: the whole clip gives every word after the name.
        const full = await withTimeout(wakeCheck(pcm, targets), 20000, "wake check").catch(() => null);
        if (full?.wake?.id === r.wake.id) r = full;
        clog("wake-long", { sec: +(pcm.length / 16000).toFixed(1), full: r === full });
      }
    } catch (err) {
      return void clog("wake-check-failed", { err: String(err?.message || err).slice(0, 120) });
    }
    if (r?.command) {
      // "Hey Command, ..." from Waiting for Hey: a command, never a wake (bridge wake.py).
      if (long) {
        const full = await withTimeout(wakeCheck(pcm, targets), 20000, "wake check").catch(() => null);
        if (full?.command) r = full;
      }
      clog("wake-check", { result: "command", checks: wakeCount.checks });
      return void runCommandText(r.command.text, r.command.relay, { uid });
    }
    clog("wake-check", { result: r?.wake ? "match" : r?.near ? "near" : "no match", checks: wakeCount.checks });
    noteWakeTrace(r, stats, long);
    let m = addressWake(r?.wake, onScreenWake()); // "Quietly, ..." with no name: the session on screen
    if (!m && r?.near) {
      // Off: a near miss with one plausible target wakes it; several get the chip (no speech);
      // a "hey ..." with no name close is only logged (nothing is ever sent from Off).
      const net = wakeSafetyNet({ near: r.near }, { reachable: reachableWakeIds() });
      if (net.action === "wake") m = fuzzyWake(r.near.text || "", r.near, net);
      else if (net.action === "ask") return void wakeMissed(r.near.text || "", r.near, net, { voice: false, send: false });
      else logNearMiss(r.near.text || "", r.near, net);
    }
    if (!m) {
      wakeCount.misses++;
      return;
    }
    // Talking stopped about one standby pause before the clip ended: the send pause counts from there.
    await onWake(m, { prior: "standby", voiceEndAt: (stats.endedAt || Date.now()) - WAKE_CONFIG.standbyRedemptionMs });
  }).catch((err) => clog("wake-error", { err: String(err?.message || err).slice(0, 120) }))
    .finally(() => { wakeQueued = Math.max(0, wakeQueued - 1); });
}

/** The bridge's wake trace of a standby check (wake.js wakeTraceDue): a "hey"-like clip is logged
 * now (its first three words, the stage, the two best agents, the detector's numbers); any other
 * miss is held in memory for a switch by hand (selectSession) and then dropped. */
let heldWakeTrace = null;
function wakeTraceEvent(trace, stats = {}, extra = {}) {
  const device = (() => { try { return DEVICE_ID; } catch { return null; } })();
  return { ...trace, device, speechMs: stats.speechMs, meanProb: stats.meanProb, marginDb: stats.marginDb, sec: stats.sec,
    playing: stats.playing || undefined, early: stats.earlyMatched || undefined, gate: stats.gateOverride, ...extra };
}
function noteWakeTrace(r, stats, long) {
  const due = wakeTraceDue(r?.trace, Boolean(r?.wake));
  if (due === "log") return void clog("wake-trace", wakeTraceEvent(r.trace, stats, { result: r.wake ? "match" : r.near ? "near" : "no match", long: long || undefined }));
  heldWakeTrace = due === "hold" ? { trace: wakeTraceEvent(r.trace, stats, { result: r.near ? "near" : "no match", long: long || undefined }), at: Date.now() } : null;
}
function wakeTraceSwitch(by) {
  const ev = wakeTraceOnSwitch(heldWakeTrace, by);
  heldWakeTrace = null;
  if (ev) clog("wake-trace", ev);
}

/** "Hey Command, ..." heard while waiting for Hey: a relay ("tell X ...") or a command. */
async function runCommandText(text, relay, { uid = null } = {}) {
  if (!text) return;
  onTouchApp(); // this device is in use
  if (relay && (await handleRelay(relay, text, { uid }))) return;
  await handleText(text);
}

/** A wake phrase matched: tone, switch, open dictation. The agent's name is said only on a
 * pause after "Hey X" (armNamePause), never while the talking goes on. A quiet wake word
 * ("Quietly AtlasBot, ..."): a soft cue instead of the tone, no greeting, the message sent
 * confirm only, and "Received." in the agent's own voice once it is delivered. */
async function onWake(m, { prior, voiceEndAt = null, early = null, nameEndAt = null }) {
  if (switchEchoWake(buttonSwitched, m.id, Date.now())) return void clog("wake-switch-echo", { id: m.id, prior, ageMs: Date.now() - buttonSwitched.at });
  if (!wakeDedupe.accept(m.id)) return void clog("wake-dup", { id: m.id });
  const s = state.sessions.find((x) => x.session_id === m.id);
  if (!s || !isAttachable(s)) return void clog("wake-target-gone", { id: m.id });
  const quiet = Boolean(m.quiet);
  clog("wake", { id: m.id, name: m.name, prior, score: m.score, rest: Boolean(m.rest), early: Boolean(early) || undefined, quiet: quiet || undefined, same: s.session_id === state.activeId || undefined });
  stopNamePause(); // a new wake decides its own name
  // The wake tone, the moment the name is recognised, the same agent included: it confirms the
  // switch whether or not the name is said after (cues.js: short, its own boost, distinct from
  // the sent tick and the cancel notes); quiet: the soft one.
  cues.chime(quiet ? "listen_start" : "wake", { force: true });
  if (queue.isActive) bargeIn(); // the reply pauses; it resumes if the message is cancelled
  onTouchApp(); // this device is in use: it speaks, and quiet mode is over
  if (state.dict) cancelDictation("new wake", { quiet: true });
  clearFollowUp(); // a new wake replaces any follow-up window
  if (early) {
    // Woken while the user is still talking (early check): open the message now; the clip, still
    // being recorded, decides the rest when it ends (resolveEarlyWake): the words after the
    // name, an opener, another name, or (after a pause) the name said.
    startDictation(s, prior, "", { early, quiet });
    const d = state.dict;
    const end = nameEndAt ?? lastVoicedDate();
    if (s.session_id !== state.activeId) await selectSession(s.session_id, { by: "wake", announce: false });
    if (state.dict?.sid !== s.session_id) return;
    // The name is said only on a pause after it (armNamePause); the clip decides the rest.
    if (!quiet && state.dict === d) armNamePause(s, { nameEndAt: end, dict: d, words: Boolean(wakePayload(m.rest || "")) });
    flash(`${quiet ? "Quietly to" : "Listening for"} ${displayName(s)}`);
    return void renderDictDraft();
  }
  const opener = parseOpener(m.rest || "");
  const payload = wakePayload(m.rest || "");
  const bare = !opener && !payload; // nothing after the name: the session's greeting, then the floor
  if (prior === "handsfree") return handsFreeWake(s, opener ? opener.after : payload, { bare, quiet, nameEndAt: voiceEndAt });
  if (opener) return startConversation(s, opener.after, prior);
  startDictation(s, prior, payload, { lastVoiceAt: voiceEndAt, quiet });
  const d = state.dict;
  const end = voiceEndAt ?? lastVoicedDate();
  if (!state.micOn) startHandsFree(); // a hold from Off: the window needs the detector; back to off after
  if (s.session_id !== state.activeId) await selectSession(s.session_id, { by: "wake", announce: false }); // the name is said after a pause, on a bare wake only
  if (state.dict?.sid !== s.session_id) return; // the message already ended ("Hey operator, ..., send it")
  // A bare wake: the name on a pause, nothing if the talking goes on (armNamePause).
  if (bare && !quiet && state.dict === d) armNamePause(s, { nameEndAt: end, dict: d });
  flash(`${quiet ? "Quietly to" : "Listening for"} ${displayName(s)}`);
  renderDictDraft();
}

/** The session on screen, for a wake word said with no name ("Quietly, check the logs"). */
function onScreenWake() {
  const s = state.sessions.find((x) => x.session_id === state.activeId);
  return { activeId: s && isAttachable(s) ? s.session_id : null, activeName: s ? displayName(s) : "" };
}

/** A quiet wake's message is delivered (the terminal has it, not merely accepted): the agent
 * says "Received." once, in its own voice (the voice its replies use). */
function sayReceived(it) {
  clog("received-said", { id: it.sid, voice: voiceFor(it.sid).voice });
  speak(RECEIVED_LINE, it.sid, { system: true, received: true });
}

/** "tell AtlasBot the build failed": handled here, never sent to the current session. The note
 * goes straight to the target (api.send, no switch, no transcript turn here); only a local chip
 * shows it. The target's reply is held behind its chip (a relay never raises it above level 1
 * unless the fleet says 3). Returns the sample outcome, or "" to let the text go on as a message. */
async function handleRelay(relay, text, { uid = null, stats = null } = {}) {
  const dec = relayDecision(relay, { activeId: state.activeId, reachable: reachableWakeIds() });
  const handsFree = Boolean(stats && state.micOn && !state.standby);
  const log = (action, extra = {}) => clog("relay-" + action, { text: String(text || "").slice(0, 120), ...extra });
  if (dec.action === "pass") return "";
  if (dec.action === "send-active") {
    log("self", { id: dec.target.id });
    // A message to this session like any other: the reply it talked over (or one paused)
    // stays stopped. Without this the hold's end settled it as "nothing sent", the paused reply
    // stayed paused, and the answer to this very message queued silently behind it, with the
    // thinking sound off as if speech had the floor.
    messageEndsReply("relay to this session", { interrupt: true });
    await handleText(dec.note, { uid });
    return "sent";
  }
  const nameOf = (id, fallback) => { const x = state.sessions.find((y) => y.session_id === id); return x ? displayName(x) : fallback; };
  if (dec.action === "ask-name") {
    // The words are a message for one of them ("Let agent operator know ...", Operator or
    // DevBot?): the reply it talked over is over, as for any message (it once
    // was settled as "nothing sent" and resumed under the question).
    messageEndsReply("relay: which agent");
    logNearMiss(text, { best: dec.options[0] }, { action: "ask", why: "relay", options: dec.options });
    wakeMissed(text, { best: dec.options[0] }, { action: "ask", options: dec.options, why: "relay" }, { uid, voice: handsFree, send: true });
    return "wake-miss";
  }
  if (dec.action === "ask-note") {
    const name = nameOf(dec.target.id, dec.target.name);
    log("ask-note", { id: dec.target.id });
    // Stay in this session: ask in its voice, open the normal dictation window, relay the note when it closes.
    const cur = state.sessions.find((y) => y.session_id === state.activeId);
    if (!cur) return "";
    cues.chime("wake", { force: true });
    if (queue.isActive) bargeIn();
    if (state.dict) cancelDictation("new relay", { quiet: true });
    if (handsFree) speakSystem(relayAsk(name), { force: true, system: true });
    const prior = priorMode(stats);
    startDictation(cur, prior, "", { kind: "relay" });
    state.dict.relayTo = { id: dec.target.id, name };
    if (!state.micOn) startHandsFree();
    flash(`Tell ${name} what?`, FLASH_ASK_MS);
    return "relay-ask";
  }
  messageEndsReply("relay to another agent"); // a message too: this session's reply is over (its turn left running)
  return sendRelay(dec.target.id, nameOf(dec.target.id, dec.target.name), dec.note, { uid, handsFree });
}

/** Send a relayed note (no switch, nothing to the current session) and show the local chip. */
async function sendRelay(id, name, note, { uid = null, handsFree = false } = {}) {
  const x = state.sessions.find((y) => y.session_id === state.activeId);
  const from = x ? displayName(x) : "";
  trace.action("relay-send", { target: name, chars: note.length, gesture: uid || null });
  (state.relayQuiet ||= new Map()).set(id, Date.now() + 30 * 60000);
  noteSent(id); // the user's message to that session: its caught-up marker
  // The outbox owns it like any message: posted until the bridge has it, followed until that
  // terminal has it (the delivered tick then), never lost to a dropped link.
  const mid = uid ? `${uid}-relay` : newUtteranceId();
  sendSound.start(mid, { who: name });
  const r = await deliveries.add({ id: mid, sid: id, text: relayText(note, from), utterance: uid ? mid : null, created: Date.now(), shown: null, sound: true, kind: "relay" });
  if (r.outcome === "refused") {
    state.relayQuiet.delete(id);
    showError(`Couldn't send to ${name}.`, r.err, "relay-send");
    return "relay-failed";
  }
  clog("relay-send", { id, target: name, chars: note.length, uid, kept: r.outcome === "pending" });
  if (clearsRouteHold({ uid, text: note, outcome: r.outcome })) routeWatch.voiceSent(); // spoken: ends a headset hold (routewatch.js 3b)
  state.handsFreeSentAt = Date.now();
  const el = document.createElement("div");
  el.className = "line relay-chip";
  const b = document.createElement("button");
  b.type = "button";
  b.className = "btn ghost small";
  b.textContent = `Sent to ${name}`;
  b.addEventListener("click", () => { unlockAudio(); selectSession(id, { by: "chip" }); });
  el.appendChild(b);
  placeItem(el);
  viewContent();
  // No "Sent to X." (sends are sounds): its ticks and the delivered tick say it.
  return "relayed";
}

/** Ids that can be woken now (the safety net offers nothing else). */
function reachableWakeIds() {
  return new Set(currentWakeTargets().map((t) => t.id));
}

/** Every near miss goes to client.log with its words, so config/wake_aliases.json can be tuned
 * (GET /api/admin/wake-misses lists them). */
function logNearMiss(text, near, net) {
  const best = near?.best || null;
  clog("wake-nearmiss", { text: String(text || "").slice(0, 120), best: best?.name || null, id: best?.id || null,
    score: best?.score ?? null, action: net.action, why: net.why || null, options: (net.options || []).map((o) => o.name) });
}

/** Exactly one plausible target for a near miss: treat it as the wake (no message after it). */
function fuzzyWake(text, near, net) {
  logNearMiss(text, near, net);
  clog("wake-fuzzy", { text: String(text || "").slice(0, 120), id: net.target.id, name: net.target.name, score: net.target.score });
  return { id: net.target.id, name: net.target.name, rest: "", score: net.target.score };
}

/** A failed wake that was not acted on: soft failure tone and a non-blocking chip ("Did you
 * mean AtlasBot or MabelBot?" with a button per target, and Send for the words as they
 * were). Hands-free also says "Which one?" and takes a spoken answer (pendingSwitch). */
function wakeMissed(text, near, net, { uid = null, voice = false, send = true } = {}) {
  logNearMiss(text, near, net);
  clog(net.action === "ask" ? "wake-ask" : "wake-drop", { text: String(text || "").slice(0, 120), options: (net.options || []).map((o) => o.name), why: net.why || null });
  cues.unlock();
  cues.chime("cancel");
  const sessions = (net.options || []).map((o) => state.sessions.find((x) => x.session_id === o.id)).filter(Boolean);
  const el = document.createElement("div");
  el.className = "line ignored wake-miss";
  el.append(sessions.length ? `${didYouMean(sessions.map((x) => ({ name: displayName(x) })))} (heard \u201c${text}\u201d) ` : `Not sent (sounded like a wake word): \u201c${text}\u201d `);
  for (const x of sessions) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "btn ghost small";
    b.textContent = displayName(x);
    b.addEventListener("click", () => {
      el.remove();
      unlockAudio();
      state.pendingSwitch = null;
      onWake({ id: x.session_id, name: displayName(x), rest: "", score: null }, { prior: priorMode(true) });
    });
    el.appendChild(b);
  }
  if (send && text) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "btn ghost small";
    b.textContent = "Send";
    b.addEventListener("click", () => {
      el.remove();
      unlockAudio();
      handleText(text, { uid });
    });
    el.appendChild(b);
  }
  placeItem(el);
  viewContent();
  if (sessions.length) {
    state.pendingSwitch = { options: sessions, t: Date.now() };
    if (voice) speakSystem("Which one?");
  }
}

/** "Hey AtlasBot, ..." while hands-free: tone, switch (no "Connected to"), stay hands-free
 * (conversation or not, as it was); the words after the name (and an opener) are the first
 * message there. Never sent to the session that was listening. */
async function handsFreeWake(s, after, { bare = false, quiet = false, nameEndAt = null } = {}) {
  clog("handsfree-wake", { id: s.session_id, first: Boolean(after), quiet: quiet || undefined });
  const end = nameEndAt ?? lastVoicedDate();
  if (s.session_id !== state.activeId) {
    await selectSession(s.session_id, { by: "wake", announce: false });
    flash(`${displayName(s)}, still hands-free`);
  }
  if (bare && !quiet && state.activeId === s.session_id) armNamePause(s, { nameEndAt: end }); // the name after a pause only
  renderMic();
  renderStatus();
  if (after) {
    settleBargeIn(true);
    await handleText(after, { uid: newUtteranceId(), quiet, ack: quiet });
  }
}

// ---------- "Hey X" and a pause: the name; "Hey X" and on talking: the tone alone ----------
// "Hey <agent>" followed by more talking: the agent does not announce itself; it does only after
// a pause. An affirmation sound is always heard: the wake tone (onWake), every time, the moment
// the name is recognised. After a wake with nothing yet after the name, the name is said only when
// the user stays silent for wakeCfg.namePauseSec after it (setting wakeNamePauseSec, wake.js WAKE_PAUSE);
// speech in that time (voiced detector frames, a clip opening, words heard) means talking goes on,
// and nothing is said. One decision per wake, on every path: Off (the clip after the name, or the
// clip still open from an early check), hands-free, a hold, a tap on a "Did you mean" chip.
const voicedLog = new VoicedLog();
let namePause = null; // { timer }: the decision being waited on (one at a time)

/** When the user last made a voiced sound (a Date time), or now. */
function lastVoicedDate() {
  return state.lastVoicedAt ? Date.now() - Math.max(0, performance.now() - state.lastVoicedAt) : Date.now();
}

function stopNamePause() {
  if (namePause) clearTimeout(namePause.timer);
  namePause = null;
}

/** dict: the message window the wake opened (null in hands-free); words: the wake already had
 * words after the name. */
function armNamePause(s, { nameEndAt, dict = null, words = false }) {
  stopNamePause();
  const np = (namePause = { timer: null });
  const sid = s.session_id;
  if (dict) dict.nameEndAt = nameEndAt;
  const tick = () => {
    if (namePause !== np) return;
    if (dict ? state.dict !== dict || dict.quietWake || dict.finishing : state.activeId !== sid) return void stopNamePause();
    const now = Date.now();
    const pauseMs = Math.round(wakeCfg.namePauseSec * 1000);
    const voicedMs = voicedLog.msSince(nameEndAt);
    const speaking = Boolean(state.seg && !state.seg.ended && (state.seg.startedAt || 0) > nameEndAt) || Boolean(state.hold);
    const r = wakeAnnounce({ now, nameEndAt, voicedMs, words: words || Boolean(dict?.parts.length), speaking, pauseMs });
    if (r === "wait") return void (np.timer = setTimeout(tick, 100));
    stopNamePause();
    clog("wake-name", { decision: r, pauseMs, afterMs: now - nameEndAt, voicedMs: Math.round(voicedMs), early: Boolean(dict?.early) || undefined });
    if (r === "talking") return;
    if (dict?.early) {
      // A pause after the name and the clip that holds it is still open (or still being
      // transcribed): end it now rather than after the message pause, and the name is said once
      // that clip confirms the wake (resolveEarlyWake), never on an early guess alone.
      dict.nameDue = true;
      if (state.seg && state.seg.uid === dict.early && !state.seg.ended) cutClip(state.seg);
      return;
    }
    greetListening(s);
  };
  tick();
}

/** A bare wake ("Hey AtlasBot" and a pause): it was addressed blind, so the session says
 * its name in its own voice (announceAgent). The listening start tone follows the name (onDone,
 * meta.greeting) and the mic is already open (hands-free, or the dictation window from Off). */
function greetListening(s) {
  // A greeting of its own (voices.json, API only) is its line; otherwise its name.
  const own = String(s?.greeting ?? "").trim() ? greetingFor(s, userName()) : null;
  announceAgent(s, "wake", { text: own, meta: { greeting: true } });
}

/** The one place an agent's name is spoken for a switch or for addressing it (blindname.js):
 * only when the user got there blind, once, in that agent's own voice, and not when its reply is
 * about to speak anyway. speak() applies every other rule (nothing while the mic is held,
 * nothing with voice off, only the active device). by: the reason (selectSession's);
 * text: a line of its own instead of the name (a session greeting); meta: extra speak() flags
 * (force for a pocket confirmation). Returns whether it was said. */
let lastNamed = { sid: null, at: 0 };
// The last agent switch made by button presses ({sid, at}; recentagents.js switchEchoWake):
// its name line, said by the page or the app, is not a wake. A real hold clears it.
let buttonSwitched = null;
const noteButtonSwitch = (sid) => (buttonSwitched = sid ? { sid, at: Date.now() } : null);
function announceAgent(s, by, { words = false, silent = false, replyComing = false, text = null, meta = {} } = {}) {
  if (!s) return false;
  const sid = s.session_id;
  const justSaid = lastNamed.sid === sid && Date.now() - lastNamed.at < 1500;
  const hidden = document.visibilityState !== "visible";
  if (!speaksName({ by, hidden, words, silent, replyComing, justSaid })) return false;
  lastNamed = { sid, at: Date.now() };
  clog("name-announce", { id: sid, by, hidden: hidden || undefined, voice: voiceFor(sid).voice });
  speak(text || nameLine(displayName(s)), sid, { system: true, agentName: true, ...meta });
  return true;
}

/** Replies of this session that will be spoken the moment the user arrives (playSessionHeld):
 * unheard, after the user's last message, and the autoplay rule says speak. */
function heldWillSpeak(sid) {
  if (state.talkMuted || state.quiet || !speakHere()) return false;
  if (unheardAutoplay({ talkback: true, visible: document.visibilityState === "visible", away: !touchedRecently() }) !== "speak") return false;
  return (state.sessionHeld[sid] || []).some((x) => !x.heard && readStore.autoSpeakable(sid, markerAt(x)));
}

function setConvo(on) {
  if (state.convo === Boolean(on)) return;
  state.convo = Boolean(on);
  prefs.set("convo", state.convo);
}

/** "Hey AtlasBot, let's talk": switch, hands-free that stays on (every pause sends) until
 * "standby" / "that's all for now"; words after the opener are the first message. */
async function startConversation(s, after, prior) {
  clog("conversation-start", { prior, first: Boolean(after) });
  const was = !state.standby && !state.voiceOff;
  if (state.voiceOff) voiceOn("conversation");
  state.standby = false;
  prefs.set("standby", false);
  setConvo(true);
  syncStandbyRedemption();
  if (!state.micOn) await startHandsFree();
  if (s.session_id !== state.activeId) await selectSession(s.session_id, { by: "wake", announce: false }); // "Hey X, let's talk": words, no name
  if (!was) handsFreeAnnounce(true, "conversation");
  renderMic();
  renderStatus();
  renderWakeSettings();
  if (after) {
    settleBargeIn(true);
    await handleText(after, { uid: newUtteranceId() });
  }
}

/** "over" ended a hands-free utterance: back to standby unless speech comes again within 2 s
 * of the end of that utterance (the end-of-speech pause already passed). */
function armOverStandby(endedAt) {
  clearTimeout(armOverStandby.t);
  const wait = Math.max(0, endedAt + 2000 - Date.now());
  clog("over-armed", { wait });
  armOverStandby.t = setTimeout(() => {
    if ((state.lastSpeechStartAt || 0) > endedAt || state.seg || state.hold || state.dict || state.standby || !state.micOn) return void clog("over-kept-listening");
    clog("over-standby");
    leaveHandsFree("over");
  }, wait);
}

/** "standby" / "that's all for now" in a conversation: back to standby listening. */
async function leaveConversation(heard) {
  clog("conversation-end", { why: "phrase" });
  await leaveHandsFree("conversation end");
}

/** kind: "wake" (Hey X), "followup" (speech in the window after a send), "relay" (Tell X
 * what?), "watch" (the watch button). The kind picks the policy that ends it (messagePolicy). */
function startDictation(s, prior, rest = "", { kind = "wake", lastVoiceAt = null, early = null, quiet = false } = {}) {
  const now = Date.now();
  state.dict = { sid: s.session_id, name: displayName(s), parts: [], seq: 0, prior, startedAt: now, kind, policy: messagePolicy(kind),
    lastSpeechAt: now, lastVoiceAt: Math.min(now, lastVoiceAt ?? now), asking: null, askTimer: null, askPoll: null, el: null, inflight: 0, finishing: null,
    early, // early: the uid of the clip still being recorded that holds the wake phrase
    quiet, quietWake: quiet }; // a quiet wake word: confirm only, and "Received." when delivered
  clog("dictation-start", { prior, rest: Boolean(rest), kind, policy: state.dict.policy.name, early: Boolean(early) || undefined });
  syncStandbyRedemption();
  syncSound(); // a message is being taken: the listening loop
  clearInterval(dictTimer);
  dictTimer = setInterval(dictTick, 250);
  if (rest) dictChunk(rest, ++state.dict.seq);
  renderDictDraft();
  renderMic();
  renderStatus();
  renderCancel();
  syncActivity();
}

/** A tap while dictating sends, with whatever is being said right now. */
function dictTap() {
  if (state.seg) {
    const seg = state.seg;
    const pcm = concatPcm(seg.frames);
    endSegment();
    if (pcm.length >= 16000 * 0.3) handleUtterance(pcm, { uid: seg.uid, token: seg.token, stats: null });
  }
  finishDictation("tap");
}

// ---------- Apple Watch: button start, button end (voice/ios/watch, PhoneWatchLink.swift) ----------
// The shell forwards each watch message as fvnative {type: "watch", op, id}. "start" opens a
// message to the session on screen (policy buttonSend: pauses never send), "stop" sends it.
// The page answers through the shell's fvaudio channel {op: "watch", id, ok, state}, so the
// wrist haptic reports what really happened. M2 (hold to talk) sends the same two messages.
function watchReply(id, ok, st, extra = {}) {
  try {
    window.webkit?.messageHandlers?.fvaudio?.postMessage({ op: "watch", id: id ?? null, ok, state: st, ...extra });
  } catch {}
}

function onWatch(d) {
  const s = state.sessions.find((x) => x.session_id === state.activeId);
  const act = buttonAction(d.op, { dict: state.dict, hasSession: Boolean(s) });
  trace.action("watch-" + d.op, { act });
  clog("watch", { op: d.op, act, micOn: state.micOn, standby: state.standby, voiceOff: state.voiceOff, lagMs: d.lagMs ?? null });
  if (act === "open" || act === "replace") {
    // From Mic off the watch is like a hold: the mic comes on for this message only.
    if (state.dict) cancelDictation("watch start", { quiet: true });
    onTouchApp();
    cues.chime("wake", { force: true });
    if (queue.isActive) bargeIn();
    clearFollowUp();
    const prior = priorMode(true);
    startDictation(s, prior, "", { kind: "watch" });
    if (!state.micOn) startHandsFree(); // back to off after the send (endDictation)
    flash(`Watch: listening for ${displayName(s)}`);
    return watchReply(d.id, true, "listening", { session: displayName(s) });
  }
  if (act === "already") return watchReply(d.id, true, "listening");
  if (act === "send") {
    dictTap();
    return watchReply(d.id, true, "sent");
  }
  if (act === "no-session") {
    addLine("Pick a session first.", "error");
    return watchReply(d.id, false, "no-session");
  }
  return watchReply(d.id, act === "idle", act);
}
window.addEventListener("fvnative", (e) => e.detail?.type === "watch" && onWatch(e.detail));

function isDictControl(text) {
  return isCancelPhrase(text) || stripEndPhrase(text, wakeCfg.endPhrases).ended || Boolean(state.dict?.asking && sendOrCancel(text));
}

/** One transcribed part of the message. */
function dictChunk(text, seq) {
  const d = state.dict;
  if (!d) return;
  // Finishing (a tap, a hold's release): finishDictation waits for the parts in flight so
  // they are part of the message; dropping them here lost the words said just before the tap.
  if (d.finishing) {
    const { body } = stripEndPhrase(text, wakeCfg.endPhrases);
    if (body && !isCancelPhrase(text)) d.parts.push({ seq, text: body });
    dictKeep(d);
    return;
  }
  d.lastSpeechAt = Date.now();
  if (d.asking) {
    const a = sendOrCancel(text);
    d.asking = null;
    clearTimeout(d.askTimer);
    clearInterval(d.askPoll);
    syncSound();
    if (a === "send") return void finishDictation("answer");
    if (a === "cancel") return void cancelDictation("answer");
    renderMic(); // anything else is more of the message
  }
  if (isCancelPhrase(text)) return void cancelDictation("phrase");
  const { body, ended } = stripEndPhrase(text, wakeCfg.endPhrases);
  if (body) d.parts.push({ seq, text: body });
  dictKeep(d);
  renderDictDraft();
  if (ended) finishDictation("phrase");
}

// A "Hey" message (or a watch, button or follow-up message) is several parts joined until the
// pause sends it; the parts heard so far lived only in memory, so an app killed mid-message lost
// them. Each part now rewrites one outbox record shaped as a cut recording (words, no audio):
// after a reload replayCuts sends it marked as cut ("words survive a cut"). The page that owns
// the message never replays its own record (liveDictKeeps); it is forgotten when the message is
// sent (after the message record is written), cancelled, parked or cut the usual way.
const liveDictKeeps = new Set();
function dictKeep(d) {
  const prefix = joinParts(d.parts);
  if (!prefix) return;
  d.keepId ||= "dict:" + newUtteranceId();
  liveDictKeeps.add(d.keepId);
  const relayFrom = d.relayTo ? displayName(state.sessions.find((x) => x.session_id === state.activeId) || {}) || "" : null;
  outbox.put({ id: d.keepId, sid: d.relayTo?.id || d.sid, cut: "closed", kind: d.kind, sec: 0, prefix, early: false, relayFrom, path: micPath(), wav: null, words: null, created: d.startedAt });
}
function dictForget(d) {
  if (!d?.keepId) return;
  outbox.del(d.keepId);
  liveDictKeeps.delete(d.keepId);
}

function renderDictDraft(partial = "") {
  const d = state.dict;
  if (!d) return;
  if (!d.el || !d.el.isConnected) {
    d.el = document.createElement("div");
    d.el.className = "msg user partial wake-draft";
    d.el.id = "wakeDraft";
    placeItem(d.el);
    d.fresh = true;
  }
  const text = [joinParts(d.parts), partial].filter(Boolean).join(" ");
  d.el.textContent = text || `${d.kind === "followup" ? "Follow-up" : d.quietWake ? "Quiet message" : "Message"} to ${d.name}...`;
  if (d.fresh) viewVoice("dictating"); // a "Hey" or "Quietly" message begins: at the bottom
  else viewContent();
  d.fresh = false;
}

function dictTick() {
  const d = state.dict;
  if (!d || d.finishing) return;
  const now = Date.now();
  // A press of the mic (from the first touch, through the tail kept after release) is
  // speech in progress: no pause sends while the finger is down.
  const speaking = Boolean(state.seg || state.hold);
  if (speaking || d.inflight) d.lastSpeechAt = now; // still talking or transcribing
  if (!d.asking) {
    const verdict = d.policy.decide({ now, lastVoiceAt: d.lastVoiceAt, speaking, pending: d.inflight + wakeQueued, hasWords: d.parts.length > 0, followUp: d.kind === "followup" });
    if (verdict === "send") return void finishDictation("pause");
    if (verdict === "drop") {
      clog(d.kind === "followup" ? "followup-empty" : "dictation-empty", { kind: d.kind });
      return void cancelDictation("followup empty", { quiet: true });
    }
  }
  if (d.policy.name === "button") return; // button start, button end: no silence timeout (policy.maxMs is the net)
  if (d.asking || now - d.lastSpeechAt < clampSilence(wakeCfg.silenceSec) * 1000) return;
  if (!d.parts.length) {
    clog("dictation-timeout-empty");
    flash("Nothing heard");
    return void cancelDictation("silence", { quiet: true });
  }
  // Long silence: ask once, then wait 5 s (from the end of the question) for "send" or "cancel".
  d.asking = Date.now();
  clog("dictation-ask", { parts: d.parts.length });
  syncSound(); // asking: the listening loop stops for the question
  speakSystem("Send it, or cancel?", { force: true, system: true }, d.sid);
  renderMic();
  const t0 = Date.now();
  d.askPoll = setInterval(() => {
    if (state.dict !== d || !d.asking) return clearInterval(d.askPoll);
    if (queue.isActive && Date.now() - t0 < 10000) return;
    clearInterval(d.askPoll);
    d.askTimer = setTimeout(() => dictNoAnswer(d), WAKE_CONFIG.confirmWaitMs);
  }, 200);
}

/** The clip that was woken early, now transcribed whole: the words after the name join the
 * message; an opener starts a conversation; nothing after the name gets the greeting (as a
 * bare wake always has); another name wins; no name at all is never sent (shown with Send). */
function resolveEarlyWake(d, text, woke, { uid, dictSeq, outcome }) {
  d.early = null;
  const r = resolveEarly(d.sid, woke);
  clog("wake-early-resolved", { action: r.action, rest: Boolean(r.rest) || undefined });
  if (r.action === "switch") {
    outcome("wake");
    cancelDictation("early wake replaced", { quiet: true });
    return void onWake(woke, { prior: d.prior });
  }
  if (r.action === "unconfirmed") {
    outcome("wake-miss");
    cancelDictation("early wake unconfirmed", { quiet: true });
    return void wakeMissed(text, null, { action: "drop", why: "early-unconfirmed", options: [] }, { uid, voice: false, send: true });
  }
  outcome("wake");
  if (woke?.quiet) d.quiet = d.quietWake = true; // "Quietly AtlasBot": the whole clip says so too
  const s = state.sessions.find((x) => x.session_id === d.sid);
  const opener = parseOpener(r.rest);
  if (opener && s) {
    cancelDictation("opener", { quiet: true });
    return void startConversation(s, opener.after, d.prior);
  }
  const payload = wakePayload(r.rest);
  if (payload) return void dictChunk(payload, dictSeq);
  // "Hey X" and a pause (armNamePause decided it while the clip was open): the name, unless
  // talking has started since. Still undecided: armNamePause decides when the pause is up.
  if (d.nameDue && !d.parts.length && s && state.dict === d && !d.quietWake) {
    d.nameDue = false;
    if (voicedLog.msSince(d.nameEndAt ?? Date.now()) >= WAKE_PAUSE.talkMs) clog("wake-name", { decision: "talking", late: true });
    else greetListening(s);
  }
}

/** Set a draft aside: its words go to the text field, unsent. */
function parkDictation(d) {
  const text = joinParts(d.parts);
  clog("dictation-parked", { chars: text.length });
  endDictation(d);
  if (!text) return;
  flash(addToDraft(d.sid, text) ? "In the text field, not sent" : `In ${draftWhere(d.sid)}, not sent`);
}

/** No answer to "Send or cancel?": nothing is sent and nothing is lost; the words wait in
 * the text field. */
function dictNoAnswer(d) {
  if (state.dict !== d || !d.asking) return;
  if (state.seg || d.inflight) {
    d.askTimer = setTimeout(() => dictNoAnswer(d), 1500); // an answer is coming right now
    return;
  }
  const text = joinParts(d.parts);
  clog("dictation-no-answer", { chars: text.length });
  endDictation(d);
  if (d.relayTo) return void releaseHeld();
  flash(addToDraft(d.sid, text) ? "In the text field, not sent" : `In ${draftWhere(d.sid)}, not sent`);
  releaseHeld();
}

async function finishDictation(why) {
  const d = state.dict;
  if (!d || d.finishing) return;
  d.finishing = why;
  syncSound();
  renderMic();
  const t0 = Date.now();
  while (d.inflight > 0 && Date.now() - t0 < 20000) await new Promise((r) => setTimeout(r, 100)); // parts still being transcribed
  if (state.dict !== d) return;
  const text = joinParts(d.parts);
  clog("dictation-end", { why, chars: text.length, parts: d.parts.length, ms: Date.now() - d.startedAt });
  if (!text) {
    endDictation(d);
    if (!d.relayTo) flash("Nothing to send");
    return void releaseHeld();
  }
  settleBargeIn(true); // a real message: the reply it paused stays stopped
  if (d.toText) {
    // A button's "Move what I said to the text field" (dictationAct): its session's field, unsent.
    endDictation(d);
    if (state.activeId !== d.sid) await selectSession(d.sid, { by: "button", announce: false }).catch(() => {});
    placeLiveInField(text);
    flash("In the text field, not sent");
    return void releaseHeld();
  }
  // An addressed message ("Hey X, ..." or its follow-up): a soft tick now, however it ended,
  // and the follow-up window opens (not in hands-free, where speech goes to X anyway).
  const addressed = !d.relayTo && (d.kind === "wake" || d.kind === "followup");
  if (addressed) {
    cues.chime("received", { force: true });
    if (d.prior === "standby" || d.prior === "off") armFollowUpWindow(d);
  }
  d.sending = true; // its kept parts stay until the message record has the words
  endDictation(d);
  try {
    if (d.relayTo) return void (await sendRelay(d.relayTo.id, d.relayTo.name, text, { uid: newUtteranceId(), handsFree: d.prior === "handsfree" }));
    if (state.activeId !== d.sid) await selectSession(d.sid, { by: "wake", announce: false }).catch(() => {}); // the message goes with it: no name
    const to = state.activeId === d.sid ? null : d.sid; // the switch failed: still to its own session, never the open one
    const uid = newUtteranceId();
    // Input latency: a pause or an end phrase counts from the last voiced frame; a hold's
    // release started its record already (d.lat).
    const lr = d.lat || latStart("message", null, { pauseMs: d.policy?.pauseMs || undefined, lastVoiceAtDate: d.lastVoiceAt || undefined });
    latRecs.set(uid, lr);
    await handleText(text, { uid, to, chimed: addressed, quiet: Boolean(d.quiet), ack: Boolean(d.quietWake) });
  } finally {
    dictForget(d);
  }
}

/** After an addressed message is sent: for policy.followUpMs, speech is a follow-up to the
 * same agent (same pause rule); then it goes back to the session on screen / Off. */
function armFollowUpWindow(d) {
  clearFollowUp();
  const fu = armFollowUp({ sid: d.sid, name: d.name, prior: d.prior }, Date.now(), d.policy.followUpMs);
  if (!fu) return;
  fu.quiet = Boolean(d.quietWake); // a follow-up to a quiet message is quiet too
  state.followUp = fu;
  clog("followup-armed", { ms: d.policy.followUpMs });
  followUpTimer = setTimeout(() => closeFollowUp("timeout"), d.policy.followUpMs + 50);
}

function clearFollowUp() {
  clearTimeout(followUpTimer);
  followUpTimer = null;
  const fu = state.followUp;
  state.followUp = null;
  return fu;
}

function closeFollowUp(why) {
  const fu = clearFollowUp();
  if (!fu) return;
  clog("followup-closed", { why });
  if (why === "timeout") cues.chime("listen_stop", { force: true }); // the 5 s window closed unused: soft, so it is heard
  // A hold from Mic off kept the detector on for the window only.
  if (fu.prior === "off" && state.voiceOff && state.micOn && !state.dict && !state.hold) stopHandsFree();
  renderMic();
}

/** Speech began (the detector, or a dev inject): the open message hears it; inside the
 * follow-up window with no message open, it opens a follow-up to the same agent. */
function noteSpeechStart() {
  const now = Date.now();
  if (!state.dict && state.followUp && !state.hold && state.micOn) {
    const r = speechRoute({ followUp: state.followUp, now, activeId: state.activeId, standby: state.standby });
    if (r.kind === "followup" && !queue.isActive) openFollowUp(r.sid); // a reply already playing: likely its echo
    else if (r.kind !== "followup") closeFollowUp("expired");
  }
  if (state.dict) {
    state.dict.lastSpeechAt = now;
    state.dict.lastVoiceAt = now;
  }
}

function openFollowUp(sid) {
  const fu = clearFollowUp();
  const s = state.sessions.find((x) => x.session_id === sid);
  if (!fu || !s || !isAttachable(s)) return;
  clog("followup-open", { id: sid });
  startDictation(s, fu.prior, "", { kind: "followup", quiet: Boolean(fu.quiet) });
}

function cancelDictation(why, { quiet = false } = {}) {
  const d = state.dict;
  if (!d) return;
  clog("dictation-cancel", { why, parts: d.parts.length });
  endDictation(d);
  if (!quiet) {
    cues.chime("cancel");
    flash("Cancelled");
  }
  releaseHeld(); // a reply paused by the wake resumes
}

function endDictation(d) {
  if (state.dict === d) state.dict = null;
  if (!d.sending) dictForget(d); // cancelled, parked, cut (the cut item has the words) or empty
  syncSound();
  if (d.kind === "watch") watchReply(null, true, "ended", { why: d.finishing || "cancelled" }); // the watch goes back to idle
  clearInterval(dictTimer);
  dictTimer = null;
  clearTimeout(d.askTimer);
  clearInterval(d.askPoll);
  d.el?.remove();
  stopPartial(true);
  if (d.prior === "off" && state.voiceOff && state.micOn && state.followUp?.sid !== d.sid) stopHandsFree(); // a follow-up window keeps it until it closes
  syncStandbyRedemption();
  renderMic();
  renderStatus();
  renderCancel();
  syncActivity();
}

function clampSilence(v) {
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(120, Math.max(2, n)) : WAKE_CONFIG.defaultSilenceSec;
}

/** Settings: standby on/off, the wake phrases (from the roster, read-only), end phrases,
 * silence before the prompt. */
function renderWakeSettings() {
  if (!$("wakePhraseList")) return;
  $("wakePhraseList").textContent = wakePhrases(currentWakeTargets()).join(", ") || "(no sessions yet)";
  if ($("quietWakeHint")) $("quietWakeHint").textContent = `Say ${quietWakeWords().map((w) => `"${w}"`).join(" or ")} instead of "Hey" for no spoken reply: the agent says "Received."`;
  if (document.activeElement !== $("endPhrases")) $("endPhrases").value = wakeCfg.endPhrases.join(", ");
  if (document.activeElement !== $("leavePhrases")) $("leavePhrases").value = wakeCfg.leavePhrases.join(", ");
  if (document.activeElement !== $("userName")) $("userName").value = userName();
  $("wakeSilence").value = String(clampSilence(wakeCfg.silenceSec));
  $("wakeSilenceOut").textContent = `${clampSilence(wakeCfg.silenceSec)} s`;
  if ($("wakeNamePause")) {
    $("wakeNamePause").value = String(wakeCfg.namePauseSec);
    $("wakeNamePauseOut").textContent = `${wakeCfg.namePauseSec} s`;
  }
}

/** Settings changed on the bridge (an agent, or another device; settings.js): follow them now. */
function applySettings(keys) {
  clog("settings-applied", { keys });
  const sort = prefs.get("rosterSort", "attention");
  state.rosterSort = SORTS[sort] ? sort : "attention";
  state.showTest = prefs.get("showTest", false) === true;
  if (keys.includes("drivingMode")) renderDriving(); // the phone's motion detector, an agent or a Shortcut switched it
  if (keys.includes("drivingAuto")) configureDrivingMotion("setting"); // the detector follows it
  if (keys.includes("phoneAlerts")) phoneAlerts?.handOver(); // the shell follows the setting
  if (keys.some((k) => k.startsWith(`${BG_SETTING}.`)) && $("bgReplies") && state.activeId) $("bgReplies").value = backgroundRepliesOf();
  state.pauseSec = clampPause(prefs.get("pauseSec", 2.5));
  wakeCfg.endPhrases = prefs.get("wakeEndPhrases", WAKE_CONFIG.defaultEndPhrases);
  wakeCfg.leavePhrases = prefs.get("wakeLeavePhrases", WAKE_CONFIG.defaultLeavePhrases);
  wakeCfg.silenceSec = clampSilence(prefs.get("wakeSilenceSec", WAKE_CONFIG.defaultSilenceSec));
  wakeCfg.sendPauseSec = sendPauseMs(prefs.get("wakeSendPauseSec", SEND_PAUSE_MS / 1000)) / 1000;
  wakeCfg.namePauseSec = clampWakePause(prefs.get("wakeNamePauseSec", WAKE_PAUSE.defaultSec));
  wakeCfg.commandWake = prefs.get("commandWake", DEFAULT_COMMAND_WAKE);
  if (state.dict && state.dict.policy.name === "pause") state.dict.policy = messagePolicy(state.dict.kind);
  syncStandbyRedemption();
  $("rosterSort").value = state.rosterSort;
  $("showTestToggle").checked = state.showTest;
  $("seenStateToggle").checked = prefs.get("shareSeenStateWithAgents", false) === true;
  $("phoneAlertsToggle").checked = phoneAlertsOn();
  renderPause();
  renderViewReturn();
  renderWakeSettings();
  renderSttSettings(); // Transcription (iPhone app); a phone engine loads when it is next needed
  if (keys.includes("buttonMap")) buttonMap?.reload?.(); // an agent changed what a Bluetooth button does
  if (keys.includes("lockTalkPath") || keys.includes("lockTalkHoldSec") || keys.includes("lockCueMode") || keys.includes("lockListenGainDb")) lockTalk?.refresh?.(); // kill flag, hold seconds, cue mode, tone gain (locktalk.js)
  if (keys.includes("pressSounds")) buttonMap?.soundsChanged?.(); // the app's copy follows (a locked press)
  if (keys.includes("doublePressNext")) buttonMap?.nextChanged?.(); // the app's copy follows (a locked double press)
  // Mute (mic and voice) set by an agent or another way through the bridge: the same one path.
  if (keys.includes("talkMuted") && prefs.get("talkMuted", false) !== state.talkMuted) setTalkMuted(prefs.get("talkMuted", false), "settings");
  if (keys.includes("outsideCapture") || keys.includes("alwaysOnMic") || keys.includes("audioLock")) shareAlwaysOn("settings");
  // Listening, sounds and the connection lost sound (formerly this device's own).
  if (keys.includes("speakHere")) ($("speakHereToggle").checked = prefs.get("speakHere", false) === true), renderSpeakPill();
  if (keys.includes("bargeIn")) $("bargeInToggle").checked = state.bargeIn = prefs.get("bargeIn", true) !== false;
  if (keys.includes("interruptOnSpeak")) $("interruptToggle").checked = state.interruptOnSpeak = prefs.get("interruptOnSpeak", false) === true;
  if (keys.includes("backOnlineSay")) $("backOnlineToggle").checked = prefs.get("backOnlineSay", true) !== false;
  if (keys.includes("cuesOn") || keys.includes("cuesDb") || keys.includes("listenSound")) {
    cues.setEnabled(prefs.get("cuesOn", true) !== false);
    cues.setLevel(Number(prefs.get("cuesDb", -24)) || -24);
    $("cuesToggle").checked = cues.enabled;
    $("listenSoundToggle").checked = prefs.get("listenSound", true) !== false;
    $("cuesRange").value = String(cues.levelDb);
    $("cuesOut").textContent = `${cues.levelDb} dB`;
    syncSound();
  }
  if (keys.includes("linkLostSec")) {
    const v = Number(prefs.get("linkLostSec", 10)) || 10;
    linkSound.setLostAfter(v * 1000);
    $("linkLost").value = String(v);
    $("linkLostOut").textContent = `${v} s`;
  }
  renderRoster();
}

// Locked screen: is the capture track still delivering frames while the page is hidden?
// The shell has background audio, and hands-free has captured speech with the phone
// locked; this logs it either way (mic-hidden-tick each minute, mic-hidden-suspended when
// frames stop for 10 s, mic-hidden-resumed when they come back, a summary on return).
const hiddenMic = { base: 0, at: 0, suspended: false, tickAt: 0 };
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) {
    if (hiddenMic.at && state.micOn) clog("mic-hidden-summary", { standby: state.standby, sec: Math.round((Date.now() - hiddenMic.at) / 1000), frames: state.frameCount - hiddenMic.base });
    hiddenMic.at = 0;
    return;
  }
  Object.assign(hiddenMic, { base: state.frameCount, at: Date.now(), suspended: false, tickAt: Date.now() });
});
setInterval(() => {
  if (!document.hidden || !state.micOn || !hiddenMic.at) return;
  const track = vad.stream?.getAudioTracks?.()[0];
  const frames = state.frameCount - hiddenMic.base;
  const info = { standby: state.standby, sec: Math.round((Date.now() - hiddenMic.at) / 1000), frames, track: track?.readyState || null, muted: track?.muted ?? null, ctx: vad.contextState() };
  const gap = performance.now() - (state.lastRawFrameAt || 0);
  if (gap > 10000 && !hiddenMic.suspended) {
    hiddenMic.suspended = true;
    clog("mic-hidden-suspended", { ...info, gapMs: Math.round(gap) });
  } else if (gap < 2000 && hiddenMic.suspended) {
    hiddenMic.suspended = false;
    clog("mic-hidden-resumed", info);
  }
  if (Date.now() - hiddenMic.tickAt >= 60000) {
    hiddenMic.tickAt = Date.now();
    clog("mic-hidden-tick", info);
  }
}, 5000);

// ---------- held replies after a reload or reconnect while the user is away ----------
// A reload restores the exact state (mute, voice off, listening, session, scroll) and
// announcements follow it. Only replies are gated: unless the user tapped, typed, sent or
// spoke in the last 10 minutes with the app in the foreground, replies that arrive after
// a reload or reconnect are shown as text and spoken at the first tap, key or send. Voice off always holds.
const AWAY_MS = 10 * 60 * 1000;
/** Is the user using the app: a tap, key, send or speech in the last 10 minutes, and the
 * app in the foreground. Only then does automatic speech play after a reload. */
function touchedRecently() {
  return Date.now() - prefs.get("lastTouchAt", 0) < AWAY_MS && document.visibilityState === "visible";
}
function goQuietIfAway(why) {
  if (state.quiet || touchedRecently()) return;
  if (MOCK && !/[?&]quiet=1/.test(location.search)) return; // dev mock: only when asked
  state.quiet = true;
  clog("quiet-until-touch", { why });
}
// ---------- which device speaks ----------
// The app can be open on the phone and on several Macs. Replies are spoken only
// on the device last used (tap, key or send); the others show the text and say who
// is speaking. The bridge keeps the answer (POST/GET /api/device/active); a device that
// touches the app claims it at once, here first and then on the bridge.
const DEVICE_ID = (() => {
  try {
    let id = localStorage.getItem("fleetvoice.deviceId");
    if (!id) localStorage.setItem("fleetvoice.deviceId", (id = `dev-${Math.random().toString(16).slice(2)}${Date.now().toString(16)}`));
    return id;
  } catch {
    return `dev-${Math.random().toString(16).slice(2)}`;
  }
})();
function deviceName() {
  return (prefs.get("deviceName", "") || "").trim() || (/iPhone|iPad/.test(navigator.userAgent) ? "iPhone" : "Mac");
}
state.activeDevice = null; // {id, name, t} from the bridge
function speakHere() {
  if (prefs.get("speakHere", false)) return true;
  const a = state.activeDevice;
  return !a?.id || a.id === DEVICE_ID;
}
// On a phone the header has no room for it beside the session's name (in a live smoke test
// the name shrank to "Ag..."): there it is a thin line under the header instead.
const narrowHeader = matchMedia("(max-width: 760px)");
function renderSpeakPill() {
  let p = document.getElementById("speakPill");
  if (!p) {
    p = document.createElement("div");
    p.id = "speakPill";
  }
  const below = narrowHeader.matches;
  p.className = below ? "speak-pill below" : "speak-pill";
  if (below && p.previousElementSibling !== document.querySelector(".topbar")) document.querySelector(".topbar").after(p);
  else if (!below && p.previousElementSibling !== $("netPill")) $("netPill").after(p);
  const here = speakHere();
  p.hidden = here;
  if (!here) p.textContent = `${below ? "Speaking" : "speaking"} on ${state.activeDevice?.name || "another device"}`;
}
narrowHeader.addEventListener?.("change", () => renderSpeakPill());
let claimAt = 0;
function claimDevice() {
  const now = Date.now();
  if (state.activeDevice?.id === DEVICE_ID && now - claimAt < 60000) return;
  if (now - claimAt < 2000) return;
  claimAt = now;
  state.activeDevice = { id: DEVICE_ID, name: deviceName(), t: now };
  renderSpeakPill();
  if (!MOCK) api.setActiveDevice(DEVICE_ID, deviceName()).catch(() => {});
}
async function pollActiveDevice() {
  if (MOCK) return;
  try {
    const a = await api.activeDevice();
    if (a?.id && Date.now() - claimAt > 3000) state.activeDevice = a; // our own fresh claim wins over a stale answer
  } catch {}
  renderSpeakPill();
}
setInterval(pollActiveDevice, 4000);
setTimeout(pollActiveDevice, 500);
// Which build this device runs, for agents on the Mac (devicereport.js, GET /api/devices/status).
function sendDeviceHello() {
  if (MOCK) return;
  let pttOn = null;
  try {
    const st = lockTalk?.status;
    if (st) pttOn = Boolean(st.enabled);
  } catch {}
  const report = buildDeviceReport({ win: window, nav: navigator, baseURI: document.baseURI, deviceId: DEVICE_ID,
    deviceName: deviceName(), latest: window.__aoNativeLatest || null, pttOn });
  api.deviceHello(report).catch(() => {});
}
setInterval(sendDeviceHello, HELLO_MS);
setTimeout(sendDeviceHello, 3000); // after native-update.js's first check and the lock screen status
document.addEventListener("visibilitychange", () => document.visibilityState === "visible" && setTimeout(sendDeviceHello, 1500));

function onTouchApp() {
  claimDevice();
  const now = Date.now();
  if (now - (onTouchApp.last || 0) > 15000) {
    onTouchApp.last = now;
    prefs.set("lastTouchAt", now);
  }
  if (!state.quiet) return;
  state.quiet = false;
  const items = state.quietHeld.splice(0).filter((x) => x.meta?.turn_id == null || speakableUnheard(x.sid, [x]).length);
  clog("quiet-over", { held: items.length });
  // No preface: the marker kept only replies after the user's last message (prefacePlan).
  if (items.length && !state.talkMuted) for (const it of items) speak(it.text, it.sid, it.meta);
  if (state.pendingUnheard) setTimeout(deliverUnheard, 400);
}
document.addEventListener("pointerdown", onTouchApp, true);
document.addEventListener("keydown", onTouchApp, true);
goQuietIfAway("load");

window.fvToggleVoiceOff = () => setTalkMuted(!state.talkMuted, "tray"); // Mac menu bar: mute is the one off (no Mic off)

function renderVoiceOff() {
  document.body.classList.toggle("voice-off", Boolean(state.voiceOff));
  renderMic();
  renderStatus();
  renderCancel();
}

function claimAudio(why) {
  if (audioClaimed || !window.fvNative?.claimAudio) return;
  audioClaimed = true;
  window.fvNative.claimAudio(why);
  clog("audio-claim", { why });
}
try {
  window.Capacitor?.Plugins?.App?.addListener?.("appStateChange", (s) => s.isActive && onAppActive("app-state"));
} catch {}

async function recoverAfterSuspend(why, gapMs) {
  if (state.recovering || state.voiceOff || typingMic.active) return; // typing: its end restores the mic
  state.recovering = true;
  const recoverT0 = Date.now();
  outageAction("resume");
  clog("resume-recover", { why, gap_s: Math.round(gapMs / 1000), micOn: state.micOn, ctx: vad.contextState(),
    track: vad.stream?.getAudioTracks?.()[0]?.readyState || null });
  const wasListening = state.micOn;
  state.recoverWasListening = wasListening;
  try {
    linkForeground(`resume:${why}`);
    loadSessions();
    if (!prefs.get("micGranted", false) && !window.fvNative && !wasListening) return;
    if (vad.native && nativeMic.keptThroughBackground()) {
      // The shell kept capturing through the background and it still runs: nothing to
      // recover, and a reset would drop the utterance the backlog is replaying.
      clog("resume-mic-kept", { why });
      return;
    }
    if (vad.native && document.visibilityState !== "visible") {
      // The shell refuses the native mic in the background; a timer gap noticed before the
      // page is visible again would only collect refusals. The return does it, once.
      state.micResumePending = { why, wasListening };
      clog("resume-mic-deferred", { why });
      return;
    }
    setMicLabel("Resuming audio...", "Reconnecting the microphone after the phone was locked");
    stopMicWatchdog();
    state.micOn = false;
    await resetAudioPipeline();
    state.wantListening = wasListening || state.wantListening;
    try {
      await startMicPatiently();
      // Native: capture must be running (a start joins one in flight; a failure is a failed
      // resume, so the automatic retries take over).
      if (vad.native && !nativeMic.running) await nativeMic.acquire("vad");
      clog("resume-mic-ok", { ctx: vad.contextState() });
      if (state.wantListening) await startHandsFree(); // warm now: just switches listening on
    } catch (err) {
      const msg = String(err?.message || err);
      clog("resume-mic-failed", { err: msg });
      outageOpen(/timed out/i.test(msg) ? "start-timeout" : "start-failed", recoverT0);
      if (engineBroken(err)) return showEngineRetry(err);
      state.micError = true;
      if (noteMicBlocked(msg)) return void renderMic();
      if (!state.micFailed) showMicFailed(msg);
      setMicLabel("Reconnecting the microphone", micReasonLine("Trying again by itself."));
      return;
    }
  } finally {
    state.recovering = false;
    if (!state.micError) {
      renderMic();
      renderStatus();
    }
  }
}

async function stopHandsFree({ keepIntent = false } = {}) {
  trace.action("handsfree-stop", { keepIntent });
  state.wantListening = false;
  state.micOn = false;
  if (state.dict) cancelDictation("listening off", { quiet: true });
  clearFollowUp();
  if (!keepIntent) {
    prefs.set("listening", false); // a reload keeps it off
    setConvo(false);
  }
  stopMicWatchdog();
  stopPartial(true);
  state.seg = null;
  outageClose("stopped");
  clog("handsfree-off");
  // The mic stays warm (capturing, not listening) so the next tap is instant; it is
  // released when the page is hidden for a while. Mic off lets go of it now (a message
  // window opened by a hold from Mic off ends here).
  releaseMicWhenOff();
  renderMic();
  renderStatus();
}

// ---------- typing lets go of the mic (typingmic.js) ----------
// The message field focused on a phone: listening pauses and the mic is released (the shell's
// call-like I/O too, where it can), so the keyboard's dictation key works. Blur, Send, a press
// or Push to Talk bring back what was on (hands-free only if it was on). Desktop: unchanged.
/** An explicit talk press while typing (the mic button, a Bluetooth or headset button, the
 * Action button, Push to Talk): the field lets go of focus so the keyboard drops and listening
 * shows (text mode never prevents starting a voice message). The draft is left exactly as it is:
 * not cleared, not sent, not joined
 * to the dictation; the caret comes back where it was on the next focus (fieldCaretBack). */
let fieldCaret = null;
function fieldYieldsToTalk(why) {
  const f = $("typeInput");
  if (document.activeElement !== f) return false;
  fieldCaret = { value: f.value, start: f.selectionStart, end: f.selectionEnd };
  f.blur();
  clog("typing-field-yield", { why, chars: f.value.length });
  return true;
}
/** Back in the field after a talk press: the caret where it was left, if the draft is unchanged.
 * Run after the browser places its own caret (a tap), once. */
function fieldCaretBack() {
  const c = fieldCaret;
  fieldCaret = null;
  if (!c) return;
  requestAnimationFrame(() => {
    const f = $("typeInput");
    if (document.activeElement !== f || f.value !== c.value || c.start == null) return;
    try {
      f.setSelectionRange(c.start, c.end ?? c.start);
    } catch {}
  });
}

/** The field already has focus (words put into it): typing starts once the capture is done. */
function typingFieldFocused() {
  if (document.activeElement === $("typeInput")) typingMic.focus();
}

async function typingMicBegin({ prior }) {
  const native = nativeTypingCapable();
  clog("typing-mic", { on: true, prior, native, micOn: state.micOn, warm: vad.running });
  trace.action("typing-mic-on", { prior });
  if (state.micOn) await stopHandsFree({ keepIntent: true }); // listening pauses; the prefs keep it
  try {
    await ptt.release(); // a recorder left from a hold from Mic off
  } catch {}
  if (!typingMic.active) return; // ended meanwhile (its restore follows)
  await vad.reset().catch(() => {}); // the page's capture lets go (native: the model is kept)
  if (!typingMic.active) return;
  if (native) nativeTyping(true, "field");
  else if (nativeCaptureStopIsCheap()) nativeConversationEnd("typing"); // a VoiceCore shell without typing: its held I/O ends
  renderMic();
  renderStatus();
}

async function typingMicEnd(why, { prior, ms }) {
  clog("typing-mic", { on: false, why, prior, ms });
  trace.action("typing-mic-off", { why, prior });
  if (why !== "native") nativeTyping(false, why); // in order before any capture start below
  if (document.hidden) await new Promise((r) => document.addEventListener("visibilitychange", function on() {
    if (document.hidden) return;
    document.removeEventListener("visibilitychange", on);
    r();
  }));
  if (!typingMic.active && !state.voiceOff && prior !== "off" && !state.micOn) {
    if (prior === "handsfree") state.handsFreeSentAt = Date.now(); // typing was use: no lapse at once
    startHandsFree(); // Waiting for Hey or hands-free, as before (hands-free only if it was on)
  }
  renderMic();
  renderStatus();
}

/** Keep the mic warm while the app is visible; let go of it after 60 s hidden. */
let warmRelease = null;
document.addEventListener("visibilitychange", () => {
  clearTimeout(warmRelease);
  if (document.hidden) {
    warmRelease = setTimeout(() => {
      if (!state.micOn && !state.hold && vad.running) vad.pause().catch(() => {});
    }, 60000);
  } else if (!vad.running && !state.voiceOff && !typingMic.active && prefs.get("micGranted", false) && state.micError !== "engine") {
    vad.start().catch((e) => engineBroken(e) && showEngineRetry(e));
  }
});

/** At load: fetch the detector, and open the mic warm if permission was granted before
 * (or always in the native app, where the shell grants the mic to this page). */
function warmUp() {
  preloadVad().catch(() => {});
  if (state.voiceOff || typingMic.active) return; // Mic off: no warm mic (no orange dot); typing: on blur
  if (micUsedBefore()) {
    // vad.start() is the one start owner: a tap during this warm-up joins it (vad.starting)
    // instead of opening a second capture and resetting the pipeline under it.
    routeKnown()
      .then(() => vad.start())
      .then(() => clog("mic-warm", { ctx: vad.contextState() }))
      .catch((e) => {
        clog("mic-warm-failed", { err: String(e?.message || e) });
        if (micWanted()) outageOpen(/timed out/i.test(String(e?.message || e)) ? "start-timeout" : "start-failed");
        if (engineBroken(e)) showEngineRetry(e);
      });
  }
}

// One mic button (and Space on desktop). A short press is a tap (tapAction): in every mic
// state, the Bluetooth talk key's press (micTap): one tap pauses the reply speaking, resumes a
// paused one, otherwise nothing; two or more are the talk key's press counts; an open message
// is sent. It never changes the mic (mute does that).
// A longer press is a hold: record the whole hold, never auto-send on pauses, send on
// release. With the mic cold (Mic off), a separate recorder runs and lets go afterwards.
// While hands-free is on, the VAD's own 16 kHz frames are collected (no second mic
// stream, which iOS Safari handles badly), auto-send is suspended for the hold, and
// hands-free carries on after release.
// Recording starts at press time, so nothing is lost while we decide tap vs hold.
const TAP_MS = 250;
// A press up to this long with no swipe is still a tap (a slow tap used to become a hold:
// it opened the hold recorder, sent nothing, and looked like no reaction).
const HOLD_MIN_MS = 500;

/** Never wait forever on the audio stack: mic requests and resumes can hang on iOS. */
function withTimeout(p, ms, what) {
  return Promise.race([p, new Promise((_, bad) => setTimeout(() => bad(new Error(`${what} timed out`)), ms))]);
}

function tapFeedback() {
  const b = $("micBtn");
  b.classList.add("pressed");
  setTimeout(() => b.classList.remove("pressed"), 160);
  try {
    window.Capacitor?.Plugins?.Haptics?.impact?.({ style: "LIGHT" });
    navigator.vibrate?.(10);
  } catch {}
}

/** target: a session's row being held (bindRowHold): the hold is for THAT session, never a
 * tap of the mic button (the row's own press rules decide tap, scroll or hold). */
function micPress(y = null, x = null, { target = null } = {}) {
  trace.action("mic-press", { voiceOff: state.voiceOff, micOn: state.micOn, standby: state.standby, row: target ? true : undefined });
  // Muted means the mic is off, full stop (mutemic.js MUTED_PRESS_RECORDS): a press (the mic
  // button, a row, a Bluetooth button through the page, Space) records nothing and says why.
  if (mutedRefusesPress(state.talkMuted)) {
    // The mic button's press still ends as a tap (the Bluetooth single press does too: refused
    // at its down, its run end then acts on the reply): micRelease runs the tap rule for it.
    if (!target && !buttonTalk) (state.mutedPress = { downAt: state.pressAt || performance.now() }), micRunHold();
    state.pressAt = 0;
    if (buttonTalk) pressSounds.nothing("muted"); // the button's nothing-happened thud
    return void mutedRefused(target ? "row press" : buttonTalk ? "button" : "mic press");
  }
  if (!target && !buttonTalk) micRunHold(); // a run of taps waits for what this press turns out to be
  if (!target && !buttonTalk && micAfterBegin()) clearTimeout(micAfter.timer); // inside the moment after a mic hold: about that message
  if (!target) tapFeedback(); // visible and felt within a frame, whatever happens next
  typingMic.end("press"); // a press (the button, a Bluetooth button) takes the mic back
  if (!target) fieldYieldsToTalk("press"); // and the keyboard goes; the draft stays in the field
  const pressAt = state.pressAt || performance.now();
  state.pressAt = 0;
  state.releaseAt = 0; // a release time left from an earlier press must not time this one
  requestAnimationFrame(() => (state.pressFbMs = Math.round(performance.now() - pressAt)));
  // Mic off is pressed like any state: the hold recorder asks for the mic on the press (the
  // slow part starts now), a hold records and sends, a tap is the tap rule (micRelease).
  if (state.micError === "engine") {
    if (target) return; // a row press never reloads the page
    // The speech engine failed to load: only a fresh page gets a fresh one.
    clog("mic-engine-reload");
    try {
      sessionStorage.setItem("fleetvoice.resume", JSON.stringify({ t: Date.now(), micOn: true, activeId: state.activeId, typed: $("typeInput").value || "", partial: "" }));
    } catch {}
    flushClientLog();
    setMicLabel("Reloading...", "Loading the speech detector again");
    setTimeout(() => location.reload(), 150);
    return;
  }
  const prev = state.hold;
  if (target && state.hold) return; // the mic (or another row) has the hold: this press is only a tap or a scroll
  if (prev?.released && !prev.target && tailJoinable(prev.tail) && !prev.cancelled && prev.token === state.utterToken) return joinHold(prev, pressAt, y, x);
  // A hold its holders still hold (a finger, the remote button, the key) is never stale: a long
  // remote hold used to be cut here by a touch on the mic ("[recording cut
  // off]" twice); a holder joins it instead (bindUi, buttonTalkBegin).
  const stale = state.hold && !holdHeld() && (state.hold.released || performance.now() - state.hold.t0 > 15000);
  if (stale) {
    // A press whose release never finished (a mic request that hung, or a release that never
    // came): do not let it swallow every tap after it. A hold never released keeps its words:
    // they are sent, marked as cut off (they used to be cleared unsent).
    clog("tap-stale-hold-cleared", { released: !!state.hold.released });
    if (!state.hold.released) cutCapture("hold-lost");
    state.hold = null;
    ptt.release().catch(() => {});
  }
  if (state.hold) return;
  if (!target) {
    clog("tap", { micOn: state.micOn, starting: !!state.micStarting, health: state.micHealth, warm: vad.running });
    if (outage.open) outage.open.taps++;
    state.tapAt = performance.now();
    state.tapWarm = vad.running;
  }
  unlockAudio();
  const h = {
    t0: performance.now(),
    downAt: pressAt, // when the finger (or key) went down: the double tap is timed on this
    confirmed: false,
    viaVad: vad.running && vad.stream?.getAudioTracks?.()[0]?.readyState === "live", // the detector's own frames (warm mic): capture starts at once
    frames: [],
    ready: null,
    error: null,
    y0: y,
    x0: x,
    gesture: null, // "cancel" (swiped up or right) | "text" (swiped down) | null
    token: state.utterToken,
    uid: newUtteranceId(),
    target, // a row's session (null: the mic button, for the session on screen)
    quietHere: Boolean(target && target === state.activeId), // the open session's own row: its reply is not spoken (confirm only)
  };
  const segTake = pressTakesSeg({ hasSeg: Boolean(state.seg), micOn: state.micOn, row: Boolean(target), standby: standbyIdle() });
  if (segTake === "continue") {
    // Pressing during a hands-free utterance (or its send countdown) continues the SAME
    // utterance: keep what was said, stop the pause timer, record through the hold.
    h.frames = [...state.seg.frames];
    h.uid = state.seg.uid;
    h.continued = true;
    h.fromSeg = true; // its first frames are the segment's: no head trim, voiced time unknown
    renderCountdown(null);
  } else if (segTake === "drop") {
    // Waiting for Hey: the open clip is whatever was being said near the phone, not the user's
    // message. The hold starts at the press; nothing said before it is ever sent (presstake.js).
    clog("press-skips-before", { ms: framesMs(state.seg.frames) });
  }
  state.hold = h;
  if (micAfter && !micAfter.n && !target && !buttonTalk) setTimeout(() => micAfterJoin(h), HOLD_MIN_MS); // a slip held again: one message
  syncSound(); // a press: the loops under it stop at once (listening waits for live capture)
  if (!target) h.timer = setTimeout(() => confirmHold(h), TAP_MS); // a row confirms its own hold (bindRowHold)
  // The capture request goes out on the press, before tap or hold is known (a tap lets it go).
  // Native: a start already in flight (the warm-up, a resume) is joined, so a hold pressed
  // while the mic comes up records from its first frame instead of failing as "reconnecting";
  // its time limit is the native start's own (a Bluetooth start takes about 4.2 s).
  if (!h.viaVad && !state.recovering && (vad.native || !micStartInFlight())) {
    h.ready = withTimeout(ptt.start(), vad.native ? 8000 : 2500, "microphone")
      .then(() => {
        h.live = true; // capture runs: a hold may now sound like listening
        syncSound();
      })
      .catch((err) => (h.error = err));
  } else if (!h.viaVad) {
    h.error = new Error("mic is reconnecting"); // a tap is queued below; a hold cannot record yet
    h.ready = Promise.resolve();
  }
  if (!target) armTapWatchdog(h);
}

/** A press while a released hold's send is held back (releasetail.js): the same message goes
 * on. One clip (the same frames, or the hold recorder still running), one bubble, one send;
 * any release of this press is a hold's (a quick tap now sends it at once). */
function joinHold(prev, pressAt, y, x) {
  prev.tailDone?.("joined");
  const h = {
    t0: prev.t0,
    downAt: pressAt,
    confirmed: false,
    viaVad: prev.viaVad,
    frames: prev.frames, // the same array: frames keep landing in it
    ready: prev.ready,
    live: prev.live,
    error: prev.error,
    y0: y,
    x0: x,
    gesture: null,
    token: prev.token,
    uid: prev.uid,
    continued: true,
    joined: (prev.joined || 0) + 1,
    fromSeg: prev.fromSeg,
    firstVoiced: prev.firstVoiced, // the same frames: the head trim and voiced time carry on
    voicedSamples: prev.voicedSamples,
    tailMs: (prev.tailMs || 0) + Math.round(performance.now() - (prev.releasedAt || performance.now())),
  };
  state.hold = h;
  clog("hold-rejoin", { joined: h.joined, afterMs: Math.round(performance.now() - (prev.releasedAt || 0)) });
  confirmHold(h); // surely a hold: "Holding" at once
}

/** The grace tail of a hold released while still talking (releasetail.js): capture
 * goes on until a pause, the send waits out the re-press window. Resolves how it ended:
 * "quiet" | "limit" | "lost" | "joined" | "cancelled" | "cut". */
const TAIL_TICK_MS = 40;
function runTail(h) {
  h.tail = newTail(h.releasedAt || performance.now());
  renderMic();
  renderStatus();
  syncSound();
  return new Promise((resolve) => {
    let timer = null;
    const finish = (why) => {
      if (h.tailDone !== finish) return;
      h.tailDone = null;
      clearInterval(timer);
      h.tail = { ...h.tail, done: true, end: why };
      if (h.tailEndFrames == null) h.tailEndFrames = h.frames.length;
      resolve(why);
    };
    h.tailDone = finish;
    timer = setInterval(() => {
      if (h.cancelled || h.token !== state.utterToken) return finish("cancelled");
      const was = h.tail.phase;
      const heardBefore = h.tail.heardAfterLift;
      const t = tailStep(h.tail, { now: performance.now(), lastVoicedAt: state.lastVoicedAt || 0, lastFrameAt: state.lastRawFrameAt || 0 });
      h.tail = t;
      if (t.phase === "window" && was === "grace") {
        h.tailEndFrames = h.frames.length; // what follows is quiet: not sent (kept on a re-press)
        if (!h.viaVad) h.tailEndSamples = ptt.peek().length;
      } else if (t.phase === "grace" && was === "window") h.tailEndFrames = h.tailEndSamples = null;
      if (t.phase !== was || t.heardAfterLift !== heardBefore) {
        renderMic();
        renderStatus();
        syncSound();
      }
      if (t.done) finish(t.why);
    }, TAIL_TICK_MS);
  });
}

/** One line per hold release, no words: how long since the last speech, whether the tail ran
 * and how long, whether a re-press continued it, the clip's length. Counts slips later. */
function logHoldRelease(h, rd, { end = null, gesture = null, pcm = null } = {}) {
  const clipSec = pcm ? pcm.length / 16000 : h.viaVad ? h.frames.reduce((n, f) => n + f.length, 0) / 16000 : null;
  clog("hold-release", {
    msSinceSpeech: rd?.msSinceSpeech ?? null,
    detector: Boolean(rd?.detector),
    tail: Boolean(rd?.grace),
    speechAfterLift: Boolean(h.tail?.heardAfterLift), // talking went on after the finger came off: a slip
    holdBackMs: Math.round(performance.now() - (h.releasedAt || performance.now())), // lift to send (or to the join or cancel)
    end: end || (gesture ? "gesture" : "sent"),
    graceEnd: h.tail?.why || null,
    joined: h.joined || 0, // this release ended a hold that continued a slipped one
    joinedTailMs: h.tailMs || 0,
    gesture: gesture || null,
    clipSec: clipSec == null ? null : Math.round(clipSec * 10) / 10,
  });
}

// If a tap leads to no change within 1 s, reset the audio pipeline and try once more.
// Native mic: the reset clears the page's own state only; the engine is rebuilt only if the
// rebuild funnel says it is dead (resetAudioPipeline), never under a start in progress.
function armTapWatchdog(h) {
  const before = { micOn: state.micOn, label: $("micLabel").textContent };
  clearTimeout(armTapWatchdog.t);
  armTapWatchdog.t = setTimeout(async () => {
    // It became a hold (still down, or released under 1 s: sent, cancelled, to text): that is
    // a reaction. All of one day's "tap-ignored" outages were such holds ended by a swipe; the
    // reset then restarted a working mic, or turned it on from Mic off.
    if (h.confirmed && h.kind !== "tap") return;
    if (state.recovering || micStartInFlight() || state.micStarting) {
      // Already coming back: say so instead of looking ignored.
      if ($("micLabel").textContent === before.label) setMicLabel("Starting...", micReasonLine("The microphone is still starting."));
      return;
    }
    const changed = state.micOn !== before.micOn || $("micLabel").textContent !== before.label;
    if (changed) return;
    clog("tap-no-reaction", { micOn: state.micOn, starting: !!state.micStarting, hold: !!state.hold, reason: state.micFailed || undefined });
    outageOpen("tap-ignored", Date.now() - 1000);
    outageAction("tap-reset");
    setMicLabel("Resuming audio...", micReasonLine("Resetting the microphone."));
    await resetAudioPipeline("tap-no-reaction");
    if (!state.voiceOff) await enterStandby("tap"); // the mic comes back Waiting for Hey; a tap never enters hands-free
  }, 1000);
}

async function resetAudioPipeline(why = "reset") {
  state.hold = null;
  state.micStarting = null;
  state.warmStart = null;
  try {
    await withTimeout(ptt.release(), 1500, "release");
  } catch {}
  if (vad.native) {
    // Native mic: never stop and restart the engine from here (a stop while anything plays is
    // a rebuild, the start another one, and both landed under starts already in progress).
    // One request to the rebuild funnel; it acts only if raw frames say the engine is dead.
    if (vad.running) await vad.restart().catch((err) => clog("mic-rebuild-failed", { why, err: String(err?.message || err) }));
  } else {
    await vad.reset(); // also invalidates a start still in flight
  }
  state.micOn = false;
}

function confirmHold(h) {
  if (state.hold !== h || h.confirmed) return;
  trace.action("mic-hold-start");
  h.confirmed = true;
  buttonSwitched = null; // the user talks now: a later "Hey X" is the user's (switchEchoWake)
  pttEndsHandsFree(h.button ? "button" : "hold");
  claimAudio("hold");
  cues.chime("listen_start"); // the mic is open (a very distinct sound marks that listening just started)
  syncSound(); // a hold: the listening loop once its capture is live
  // Talking over the reply pauses it, once the press is surely a hold (not a slow tap): the
  // hold's outcome decides (sent: stopped; nothing said or cancelled: resumed, talkpause.js).
  h.bargeTimer = setTimeout(() => {
    if (state.hold !== h || h.released) return;
    // A Bluetooth button's run paused it at the down (buttonmap.js runStart): the run's hold
    // takes it (talkOver), so a quick press there keeps the single tap's pause instead.
    if (h.button && queue.paused && state.buttonPaused) return;
    // A reply paused before this press keeps its place (it picks up where the voice
    // was last stopped): only a message that goes out stops it for good (settleBargeIn), an
    // empty or cancelled hold leaves it paused where it was. As the away path (talkKeepsPause).
    if (queue.isActive && queue.paused) return void holdOverPaused(h.button ? "button" : "hold");
    if (queue.isActive) bargeIn();
  }, h.joined || h.target ? 0 : HOLD_MIN_MS - TAP_MS); // a row confirms at HOLD_MIN_MS already
  // No live line for a row's hold: it would land in the open session's transcript.
  if (!h.target) startPartial(() => (h.viaVad ? concatPcm(h.frames) : ptt.peek()), { carry: Boolean(h.continued) });
  renderMic();
  renderStatus();
  renderCancel();
}

/** Pointer moved while holding (swipeGesture, micstart.js): down arms "to text", up arms
 * cancel, left or right arms "confirm only" (quiet). The button shows what is armed; sliding
 * back un-arms. (The slide left to voice off is gone: the tap is the off switch now.) */
const SWIPE_ACTION = { up: "cancel", down: "text", side: "quiet" };
function micMove(y, x = null) {
  const h = state.hold;
  if (!h || h.released || h.y0 == null) return;
  const dy = y - h.y0;
  const dx = x != null && h.x0 != null ? x - h.x0 : 0;
  const g = SWIPE_ACTION[swipeGesture(dx, dy)] || null;
  h.fx = x; // where the finger is now: the button's frame follows it (renderDictCard)
  h.fy = y;
  if (g && !h.confirmed) confirmHold(h); // a quick swipe still counts as a hold
  if (g === h.gesture) return void renderDictCard();
  h.gesture = g;
  renderMic();
}

async function micRelease() {
  typingMic.pressDone(); // a focus right after (the swipe into the text field) waits for this capture
  const h = state.hold;
  if (!h && state.mutedPress) {
    // A press muted refused (micPress): released quickly it is still a tap, the Bluetooth
    // single press's rule (a paused reply stays paused while muted: tpResume says so).
    const m = state.mutedPress;
    state.mutedPress = null;
    const dur = (state.releaseAt || performance.now()) - m.downAt;
    state.releaseAt = 0;
    if (dur < HOLD_MIN_MS) tapAction("muted tap");
    return;
  }
  if (!h || h.released) return; // pointerup and lostpointercapture both land here
  if (h.native) return nativeHoldRelease(h); // the app records this talk (nativehold.js): its gesture goes to the app
  h.released = true;
  const liveAtLift = Boolean(h.viaVad || h.live); // the capture ran before the release
  clearTimeout(h.timer);
  clearTimeout(h.bargeTimer);
  let gesture = h.cancelled ? "cancelled" : h.gesture;
  // Timed on the events themselves (finger down, finger up), so a busy page does not turn a
  // quick tap into a hold or stretch the gap of a double tap.
  syncSound(); // released: the listening loop stops (the next loop due follows after a gap)
  const upAt = state.releaseAt || performance.now();
  const dur = Math.max(0, upAt - h.downAt);
  // A Bluetooth button's hold (buttonmap.js) is never a tap: its own rule already decided.
  // A press that continues a slipped hold (joinHold) is never a tap.
  const tap = !h.joined && pressKind({ dur, gesture, continued: Boolean(h.continued || h.button), holdMinMs: HOLD_MIN_MS, tapMs: TAP_MS }) === "tap";
  h.kind = tap ? "tap" : "hold"; // the tap watchdog reads it (a slow tap is confirmed, still a tap)
  if (tap) state.releaseAt = 0; // a hold's release feedback reads it otherwise
  // A tap pressed soon after the last tap's release is a double tap: hands-free (micstart.js).
  if (!tap && !h.target && !h.button) micRunDrop("hold"); // taps then a hold: the taps are dropped
  if (tap && micAfter && !h.target && !h.button) {
    // A tap about the mic hold just let go: counted toward quiet (one) or cancel (two or more).
    state.hold = null;
    state.releaseAt = 0;
    if (h.viaVad) state.vadSuppress = true;
    else {
      ptt.recording = false;
      Promise.allSettled([h.ready]).then(() => ptt.release().catch(() => {}));
    }
    micAfterTap();
    return;
  }
  if (!tap && micAfter && !h.target && !h.button) micAfterHold();
  // The tap's act (tapAction, micTap: it counts toward a run of taps). repair: a mic repair runs
  // with it (the reply rule still holds; an open message is left alone, as before).
  const tapNow = (why = "tap", o = {}) => (o.repair ? (state.dict ? null : micTap(why, { keepWatchdog: true })) : tapAction(why));
  // Still talking at the lift (speech in the last 400 ms): a grace tail instead of a cut
  // (releasetail.js). Quiet at the lift, the normal case: sent at once, as before.
  const rd = tap ? null : releaseDecision({ now: performance.now(), holdStartAt: h.t0, lastVoicedAt: state.lastVoicedAt || 0,
    lastFrameAt: state.lastRawFrameAt || 0, sends: (!gesture || gesture === "quiet") && !h.error, button: Boolean(h.button) });
  trace.action("mic-release", { kind: tap ? "tap" : gesture || "hold", ms: Math.round(dur), viaVad: Boolean(h.viaVad), msSinceSpeech: rd?.msSinceSpeech ?? undefined, tail: rd?.grace || undefined });
  if (tap && h.confirmed) {
    clog("tap-slow", { ms: Math.round(dur) });
    stopPartial(true);
  }
  $("typeForm").classList.remove("drop-target");
  if (gesture === "cancel") {
    if (!h.target) cancelUtterance();
    else {
      // A row's hold: only this recording goes (never the open session's message or dictation).
      h.cancelled = true;
      cues.unlock();
      cues.chime("cancel");
      flash("Not sent");
    }
  }
  const quiet = gesture === "quiet" || h.quietHere; // swiped sideways (or the open session's row): its reply not spoken by itself (confirm only)
  const sends = !gesture || quiet;
  if (!tap) releaseFeedback(h, sends ? null : gesture); // at once, tail or not
  if (!tap && sends && !h.target && !h.button && !h.error && !rd?.grace && !state.dict) {
    // A mic hold that sends waits the hold-back moment: taps right after decide it (micAfter).
    const w = holdBack.open(h.token, holdBackMs());
    micHoldToken = w ? h.token : null;
    if (w) h.holdBackW = w;
  }
  // The audio this release sends, promised to its hold-back window: a slipped finger held again
  // inside it carries this clip into the new hold (holdBackJoin). Kept until the clip is final.
  let clipDone = null;
  if (h.holdBackW && !h.holdBackW.clip) h.holdBackW.clip = new Promise((r) => (clipDone = r));
  let tailEnd = null;
  if (rd?.grace) {
    tailEnd = await runTail(h);
    if (tailEnd === "joined") return void logHoldRelease(h, rd, { end: "joined" }); // the new press owns it now
    if (tailEnd === "cancelled") {
      gesture = "cancelled";
      logHoldRelease(h, rd, { end: "cancelled" });
      if (state.hold === h) state.hold = null;
      if (!h.viaVad && !state.hold) ptt.release().catch(() => {});
      if (h.target) rowTalkSet(null);
      renderMic();
      renderStatus();
      renderCancel();
      releaseHeld();
      return;
    }
  }
  let pcm = null;
  if (h.viaVad) {
    state.vadSuppress = true; // the segment in flight belongs to this press
    if (tap) {
      state.hold = null;
      if (vad.native && state.micOn && state.micHealth !== "ok" && nativeMic.starting && !state.recovering) {
        // Listening, the mic stalled, and the native start that brings it back is still
        // running (a Bluetooth start takes about 4.2 s): the tap gets an answer, and the
        // start is left alone (this used to rebuild the engine under it).
        clog("tap-during-start", { health: state.micHealth, ms: Math.round(performance.now() - (nativeMic.startedAt || 0)) });
        tapNow("tap", { repair: true }); // the reply rule still holds
        setMicLabel("Starting...", "The microphone is still starting. Listening begins as soon as audio arrives.");
        return;
      }
      if (state.recovering || micStartInFlight()) {
        // The mic is still coming back by itself: the tap gets an answer and changes nothing
        // in the mic (from Mic off too: a tap no longer turns the mic on).
        clog("tap-queued", { off: Boolean(state.voiceOff) });
        if (state.voiceOff) return tapNow();
        tapNow("tap", { repair: true });
        const nativeStarting = vad.native && nativeMic.starting && !state.recovering;
        setMicLabel(nativeStarting ? "Starting..." : "Resuming audio...", nativeStarting ? "The microphone is still starting. Listening begins as soon as audio arrives." : "The mic is coming back by itself");
        if (!state.recovering && !state.micOn) startHandsFree();
        return;
      }
      if (state.micOn && state.micHealth !== "ok") {
        clog("mic-tap-restart");
        tapNow("tap", { repair: true });
        state.micRestarts = 0;
        state.micHealth = "recovering";
        return rearmMic("tap");
      }
      return tapNow();
    }
    if (sends && !rd?.grace) await new Promise((r) => setTimeout(r, 300)); // keep the tail of the last word
    let frames = rd?.grace && h.tailEndFrames != null ? h.frames.slice(0, h.tailEndFrames) : h.frames;
    // What came before the speech goes (less 800 ms): a reply still sounding in the AirPods after
    // the press stopped it is transcribed as words in front of the user's (once "go ahead" came
    // out with four words in front). sttguard.js.
    // A hold that carries a slipped one starts mid-sentence: nothing in front of it to trim.
    const trim = h.fromSeg || h.carry ? { frames: 0, ms: 0 } : headTrim(frames.map((f) => f.length), h.firstVoiced);
    if (trim.frames) {
      frames = frames.slice(trim.frames);
      h.trimMs = trim.ms;
      clog("head-trim", { uid: h.uid, ms: trim.ms, clipSec: Math.round((frames.reduce((n, f) => n + f.length, 0) / 16000) * 10) / 10 });
    }
    pcm = concatPcm(frames);
  } else if (tap) {
    // A tap with the mic cold: hands-free takes the mic while the hold recorder still has
    // it, then the recorder lets go (no capture stop and restart in between).
    state.hold = null;
    ptt.recording = false;
    if (!state.voiceOff && !state.micOn && (state.recovering || state.micStarting || micStartInFlight())) {
      // Waiting for Hey is still coming up (the warm-up, a resume): the tap gets an answer and
      // the start is left alone (mic-step1: a tap never restarts a start in flight).
      clog("tap-during-start", { cold: true });
      tapNow("tap", { repair: true }); // the reply rule still holds
      setMicLabel("Starting...", "The microphone is still starting. Listening begins as soon as audio arrives.");
      Promise.allSettled([h.ready]).then(() => ptt.release().catch(() => {}));
      return;
    }
    let p;
    if (state.micOn) {
      // On but not capturing (a dead track): rebuild it rather than a no-op start.
      tapNow("tap", { repair: true });
      state.micRestarts = 0;
      state.micHealth = "recovering";
      p = rearmMic("tap");
    } else p = Promise.resolve(tapNow());
    Promise.allSettled([h.ready, p]).then(() => ptt.release().catch(() => {}));
    return p;
  } else {
    await h.ready;
    pcm = h.error ? null : await ptt.stop();
    if (pcm && h.tailEndSamples != null) pcm = pcm.subarray(0, Math.min(pcm.length, h.tailEndSamples)); // the quiet after the tail
    await ptt.release(); // back to off: let go of the microphone
  }
  if (state.hold === h) state.hold = null; // a press during the tail of the last word is its own
  logHoldRelease(h, rd, { gesture: sends ? (quiet ? "quiet" : null) : gesture, pcm, end: h.error ? "error" : null });
  // Not live at the lift: the recorder's clip is only the tail wait in ptt.stop() after a slow
  // start landed (up to 0.3 s of the room after the release), so it counts as nothing recorded.
  // A joined hold or one carried in from a segment keeps the old length rule (frames it brought).
  if (sends && !h.error && !liveAtLift && (!pcm || pcm.length < 16000 * 0.25 || !(h.fromSeg || h.joined))) {
    // Let go before the mic was up (a press right after typing rebuilds the shell's input: a
    // 2 s Bluetooth press once got 0.2 s and vanished without a sign).
    clog("hold-before-mic", { ms: Math.round(dur), clipSec: +((pcm?.length || 0) / 16000).toFixed(2), button: Boolean(h.button) || undefined });
    pressSounds.nothing("mic not ready");
    flash("The mic was still starting. Nothing was recorded, hold again.");
    pcm = null; // never transcribe the room after the release (a 0.3 s clip can come back a word)
  }
  if (h.carry) {
    // A slipped finger held again (holdBackJoin): the released clip goes in front, one message.
    // Cancelled meanwhile: both go (the whole message was cancelled).
    const pre = await withTimeout(h.carry, 4000, "carried clip").catch(() => null);
    if (pre?.length && sends && gesture !== "cancel" && gesture !== "cancelled") {
      if (h.error) h.error = null; // this part failed: the carried words still go
      pcm = pcm?.length ? concatPcm([pre, pcm]) : pre;
      clog("hold-joined", { parts: h.carried + 1, clipSec: Math.round((pcm.length / 16000) * 10) / 10, carriedSec: Math.round((pre.length / 16000) * 10) / 10 });
    }
  }
  clipDone?.(sends && gesture !== "cancel" && gesture !== "cancelled" && !h.error ? pcm : null);
  // A plain release inside a message ("Hey X, ..." or tap to talk) sends it: the hold's words
  // join it and it goes as soon as they are transcribed, with no pause after the release
  // (that pause used to run again from the release: 2.5 s more on every such send).
  const sendsMessage = state.dict && sends && !h.target ? state.dict : null; // a row's hold is its own message
  if (sendsMessage && quiet) sendsMessage.quiet = true;
  if (state.seg) state.seg.overlappedHold = true; // its speech-end must not send what the hold sends
  const live = state.partial?.text || ""; // the latest live words, for an instant drop into the field
  stopPartial(gesture === "cancel" || gesture === "cancelled");
  let field = null;
  if (gesture === "text" && !h.error) field = placeLiveInField(live);
  if (gesture === "text" && state.interrupted) state.interrupted.keep = true; // to the text field: the reply stays stopped
  renderMic();
  renderStatus();
  renderCancel();
  if (gesture === "cancel" || gesture === "cancelled" || h.error) {
    // A cancelled hold opens nothing: an open follow-up window closes too (and a hold from
    // mic off goes back to off), so what is said next is not a follow-up.
    if (!h.error && !h.target) closeFollowUp("hold cancelled");
    if (h.target) rowTalkSet(null);
    releaseHeld();
    if (h.error) {
      const msg = String(h.error?.message || h.error);
      if (noteMicBlocked(msg)) renderMic(); // the button says it, and where to allow it
      else showError(["The microphone didn't start.", micReasonText(msg)].filter(Boolean).join(" "), msg, "hold-mic");
    }
    return;
  }
  if (h.target) {
    // A row's hold: to that session, whichever is on screen; the row says how it goes.
    rowTalkSet(h.target, "sending", h.uid);
    handleUtterance(pcm, { token: h.token, uid: h.uid, to: h.target, quiet, ...holdVoiced(h) }).finally(() => rowTalkSettle(h.uid));
    return;
  }
  handleUtterance(pcm, { token: h.token, uid: h.uid, intoField: gesture === "text", field, quiet, heldBack: h.holdBackW || null, ...holdVoiced(h) });
  if (sendsMessage && state.dict === sendsMessage) finishDictation("hold"); // waits for this part (dict.inflight)
}

/** A hold's voiced time and head trim for the transcription guards (sttguard.js): only for
 * the detector's own frames from the press on (a hold that continued a hands-free segment
 * does not know its voiced time). */
function holdVoiced(h) {
  if (!h.viaVad || h.fromSeg || h.carry) return {}; // carried: the voiced time of only one part
  // No voiced frame at all: the detector missed the speech (or is not running), not "no speech".
  return { voicedSec: h.voicedSamples ? Math.round((h.voicedSamples / 16000) * 100) / 100 : null, trimMs: h.trimMs || 0 };
}

/** The Mac's words for a clip the phone's text is doubtful on (sttguard.js macCheck): its
 * answer when it has words and comes in time, else null (the phone's words go, as before).
 * Logs the added wait and whether the two agreed (no words). */
async function macGuard(uid, local, check, call) {
  const t0 = performance.now();
  try {
    const r = await withTimeout(call(), MAC_CHECK_TIMEOUT_MS, "Mac check");
    const m = textsMatch(local.text, r?.text || "");
    clog("stt-guard", { uid, why: check.why, engine: local.engine, macMs: Math.round(performance.now() - t0), same: m.same, words: m.words, common: m.common, used: r?.text ? "mac" : "phone" });
    if (r?.text) keepMacText(uid, r.text, check.why);
    return r?.text ? r : null;
  } catch (err) {
    clog("stt-guard-failed", { uid, why: check.why, ms: Math.round(performance.now() - t0), err: String(err?.message || err).slice(0, 80) });
    return null;
  }
}

/** A hold just ended: say so at once (the button lets go of "Holding", a tap on the finger,
 * and on a send the end-of-speech sound), before the tail of the last word is kept (300 ms)
 * and before anything is transcribed. It used to wait for the tail: 357 ms of a red
 * "Holding" button with a live meter after the finger was up (scripts/input-latency.sh). */
function releaseFeedback(h, gesture) {
  h.releasedAt = performance.now();
  const releaseAt = state.releaseAt || h.releasedAt;
  state.releaseAt = 0;
  if (!gesture && !h.error) {
    // A send: its latency record starts at the release (a hold inside a message: the message's).
    const lr = latStart(state.dict ? "hold-message" : "hold", state.dict ? null : h.uid, { pressFbMs: state.pressFbMs });
    if (state.dict) state.dict.lat = lr;
    requestAnimationFrame(() => (lr.releaseFbMs = Math.round(performance.now() - releaseAt)));
  }
  renderMic();
  renderStatus();
  renderCancel();
  try {
    window.Capacitor?.Plugins?.Haptics?.impact?.({ style: "LIGHT" });
    navigator.vibrate?.(10);
  } catch {}
  if (!gesture && !h.error) {
    cues.unlock();
    cues.chime("listen_stop"); // the hands-free end-of-speech sound: it is on its way
  }
}

/** Swipe down to text: the live transcript goes into the field the moment of release (the
 * final transcription replaces it when it arrives, unless it was edited meanwhile). */
function placeLiveInField(live) {
  const f = $("typeInput");
  const base = f.value;
  const field = { base, live: "", placed: "", sid: state.activeId }; // the session these words are for
  if (live) {
    field.live = live;
    field.placed = base ? `${base} ${live}` : live;
    f.value = field.placed;
    f.focus();
    f.setSelectionRange?.(f.value.length, f.value.length);
    fitTypeField();
    saveDraft();
    typingFieldFocused();
    clearPartialLine();
    clog("text-drop-live", { chars: live.length });
  }
  return field;
}

/** Loudness of a clip in dBFS (RMS). */
function rmsDb(pcm) {
  if (!pcm?.length) return -120;
  let sum = 0;
  for (let i = 0; i < pcm.length; i++) sum += pcm[i] * pcm[i];
  const rms = Math.sqrt(sum / pcm.length);
  return rms > 0 ? Math.round(20 * Math.log10(rms) * 10) / 10 : -120;
}

function concatPcm(frames) {
  const out = new Float32Array(frames.reduce((n, f) => n + f.length, 0));
  let off = 0;
  for (const f of frames) {
    out.set(f, off);
    off += f.length;
  }
  return out;
}

// ---------- input latency: one event per sent utterance ----------
// voice/scripts/input-latency.sh prints median and p90 per day, path and mode. Segments
// (scripts/input-latency.sh): press to feedback, release to feedback, end of speech to the
// send request (and its parts: to the upload, the transcription), send request to "typed" (the
// terminal has the text). Times are performance.now(); a message's last voice is Date.now().
const latRecs = new Map(); // utterance id or "turn:<id>" -> record
function eventTime(e) {
  const now = performance.now();
  return e?.timeStamp > 0 && now - e.timeStamp < 2000 && e.timeStamp <= now ? e.timeStamp : now;
}
function latStart(mode, uid, extra = {}) {
  const r = { mode, t0: performance.now(), ...extra };
  if (uid) latRecs.set(uid, r);
  setTimeout(() => !r.mid && latForget(r), 120000); // never sent (dropped, cancelled, noise): forgotten
  return r;
}
function latFor(uid) {
  return uid ? latRecs.get(uid) || null : null;
}
function latForget(r) {
  for (const [k, v] of latRecs) if (v === r) latRecs.delete(k);
}
function latSent(r, turnId) {
  r.post1 = performance.now();
  if (turnId) latRecs.set("turn:" + turnId, r);
  // No "typed" (not a relay session, or it is waiting): logged without it. A message the outbox
  // follows is logged when it is delivered or failed (dlvTelemetry), at the latest in 15 min.
  setTimeout(() => latEmit(r), r.mid ? 15 * 60000 : 15000);
}
function latTyped(turnId) {
  const r = turnId && latRecs.get("turn:" + turnId);
  if (!r) return;
  r.typed = performance.now();
  latEmit(r);
}
function latEmit(r) {
  if (r.done) return;
  r.done = true;
  latForget(r);
  const ms = (a, b) => (a != null && b != null ? Math.round(b - a) : undefined);
  clog("input-latency", {
    mode: r.mode, path: micPath(), clipSec: r.clipSec, pressFbMs: r.mode.startsWith("hold") ? r.pressFbMs : undefined, releaseFbMs: r.releaseFbMs,
    pauseMs: r.pauseMs, voiceToEndMs: r.voiceToEndMs, lastVoiceToPostMs: r.lastVoiceToPostMs,
    endToUploadMs: ms(r.t0, r.up0), sttMs: ms(r.up0, r.up1), endToPostMs: ms(r.t0, r.post0), postMs: ms(r.post0, r.post1), typedMs: ms(r.post0, r.typed),
    delivered: r.delivered, deliveredMs: r.deliveredMs, retries: r.retries, waited: r.waited, failed: r.failed, // the outbox's outcome (delivery.js)
  });
}

// ---------- the turn loop ----------
// ---------- replies that arrive while the user is talking ----------
// A reply landing mid-dictation is shown at once but not spoken over the user. It waits
// until the utterance is finished (sent, cancelled, dropped into the text field, or
// discarded), then plays in order. If the message was sent, the ones that came before it are
// led by "From earlier:" and the reply to that message by "To your latest:" (unheard.js heldPlan).
// The caught-up marker (8b61f68) used to skip such a reply for good,
// because the send moved the marker past it before it could be heard.
function dictating() {
  return Boolean(state.seg || state.hold || state.utterancePipeline > 0 || state.dict);
}

function releaseHeld() {
  if (dictating() || talkOpen()) return;
  if (state.holdSpeech?.length) {
    const items = state.holdSpeech.splice(0);
    state.holdFlush = true;
    try {
      for (const it of items) speak(it.text, it.sid, it.meta);
    } finally {
      state.holdFlush = false;
    }
  }
  // The utterance came to nothing (empty, too short, near silence, noise, cancelled): resume
  // first (if nothing is spoken, the reply continues).
  // Words moved to the text field keep it stopped (it.keep; a swipe down to text
  // stops the agent from speaking), unheard and replayable, as the stop button leaves
  // it. A talk the app started waits for the app's word on how it ended (it.native).
  if (state.interrupted && !state.interrupted.native) settleBargeIn(Boolean(state.interrupted.keep), { interrupt: false, why: state.interrupted.keep ? "kept stopped" : "nothing sent" });
  else if (state.pausedUnderTalk) settleBargeIn(false, { why: "nothing sent" }); // the reply paused before stays paused where it was
  if (!state.held.length) return;
  if (holdingBack()) return; // unsent words in the text box: still the user's turn to talk
  const held = state.held.splice(0);
  const sid = held[0].sid;
  const plan = heldPlan(held, readStore.sentAt(sid));
  const items = speakableUnheard(sid, plan.items); // all of them (whileTalking): the marker never skips these
  if (!items.length) return;
  clog("held-replies-play", { sentences: items.length, earlier: plan.earlier });
  // A reply to the user's message that starts while these play is led by "To your latest:" (liveLead).
  if (plan.earlier) state.leadSeq = { sid, latest: plan.latest };
  for (const it of items) speak(it.text, it.sid, it.meta);
}
setInterval(releaseHeld, 1000); // safety net for any path that ends an utterance

async function handleUtterance(pcm, opts = {}) {
  state.utterancePipeline = (state.utterancePipeline || 0) + 1;
  // A message is being dictated (after a wake): this clip is its next part, in the order said.
  const dict = state.dict;
  if (dict && !opts.intoField && !opts.to) {
    opts = { ...opts, dict, dictSeq: opts.dictSeq ?? ++dict.seq };
    dict.inflight++;
    if (pcm) (dict.pcm ||= new Map()).set(opts.dictSeq, pcm); // a cut message keeps a part still being transcribed
  }
  // This recording is being handled: the outbox replay must not send it a second time
  // (a late transcription and the replay once both sent one clip).
  const uid = opts.uid;
  const mine = Boolean(uid && !state.handledUids.has(uid) && !state.inflightUids.has(uid));
  if (mine) state.inflightUids.add(uid);
  try {
    return await handleUtteranceInner(pcm, opts);
  } finally {
    if (mine) state.inflightUids.delete(uid);
    if (uid && !deliveries.isPending(uid)) sendSound.stop(uid); // not a message after all (or already delivered)
    if (!keptForReplay.has(uid)) dropPendingVoice(uid); // not a message after all (a command, a wake, noise): no bubble
    opts.dict?.pcm?.delete(opts.dictSeq);
    if (opts.dict) opts.dict.inflight--;
    state.utterancePipeline--;
    releaseHeld();
    syncActivity();
  }
}

/** to: a session other than the one on screen (a row's hold, bindRowHold): plain words to
 * that session, never a wake, relay, command or the open session's message. */
async function handleUtteranceInner(pcm, { checkEcho = false, token = state.utterToken, intoField = false, field = null, uid = null, stats = null, dict = null, dictSeq = null, quiet = false, to = null, voicedSec = null, trimMs = 0, heldBack = null } = {}) {
  if (uid && state.handledUids.has(uid)) {
    clog("dup-utterance-dropped", { uid });
    return; // the watchdog and the normal end of speech raced for the same recording
  }
  if (uid) state.handledUids.add(uid);
  const heldGone = () => holdBack.forToken(token) && holdBack.posted(holdBack.forToken(token)); // nothing left to take back
  if (!pcm || pcm.length < 16000 * 0.25 || token !== state.utterToken) {
    heldGone();
    clearPartialLine();
    renderCancel();
    return; // under a quarter second, or cancelled
  }
  if (!stats && rmsDb(pcm) < NOISE_CFG.minHoldRmsDb) {
    heldGone();
    // A hold of near-silence ("Yeah." and "Okay." from -68 dBFS recordings, 03:19 and 03:21):
    // nothing was said, and the transcriber would invent a word.
    clog("silent-hold-dropped", { rmsDb: rmsDb(pcm), sec: +(pcm.length / 16000).toFixed(1) });
    // A remote button's talk, taken at release, came to nothing (it used to give
    // nothing to hear, no sign): the soft thud says so.
    if (Date.now() - (state.buttonSentAt || 0) < 4000) {
      state.buttonSentAt = 0;
      pressSounds.nothing("silent hold");
    }
    clearPartialLine();
    renderCancel();
    if (uid) outbox.del(uid);
    return;
  }
  // From release (or the end of speech) the soft sending chime runs until the terminal has it,
  // or until it turns out not to be a message; none in Off, where speech only listens for "Hey".
  const sid0 = to || state.activeId; // the session it was recorded for (a row's hold: that row's)
  const forSid = () => to || state.activeId;
  // A remote button's talk held back a moment (holdback.js): no sending chime yet, it may not go.
  const held = heldBack || holdBack.forToken(token);
  if (uid && !dict && !intoField && (!stats || !state.standby)) {
    if (!held && !quiet) sendSound.start(uid, { who: nameOf(sid0) }); // a silent send has its "shh" at the send
    // The user's bubble at once (a hold) or after a moment (hands-free, so noise that is dropped
    // never flashes one): never only the grey live line while the words are on their way.
    if (sid0) startPendingVoice(uid, sid0, { words: liveWords(), delayMs: stats ? PENDING_VOICE_DELAY_MS : 0 });
  }
  state.transcribing++;
  state.transcribingUtterance = true;
  renderStatus();
  renderCancel();
  let text = "";
  let woke = null; // the utterance began with a wake phrase (hands-free, a hold or a dictated part)
  let near = null; // no wake, but close to one ("hey table butter"): the bridge's near miss
  let relay = null; // "tell AtlasBot ...": a note for another session
  let local = null; // the phone's own transcription (Settings > Transcription), if any
  try {
    const wav = wavBlob(pcm, 16000);
    // Keep the audio until the bridge has the words: a dropped link or a reload must
    // not lose what the user said. Not a part of a dictated message: the outbox would send
    // it on its own after a reload (the message is sent whole, or not at all).
    if (uid && !dict) outbox.put({ id: uid, sid: forSid(), wav, created: Date.now(), words: pendingVoice.get(uid)?.words || null });
    const lr = latFor(uid);
    if (lr) {
      lr.clipSec = Math.round((pcm.length / 16000) * 10) / 10;
      lr.up0 = performance.now();
    }
    const meta = uid ? {
      uid, session_id: forSid(), mode: dict ? "dictation" : stats ? "hands-free" : intoField ? "hold-text" : "hold", stats,
      route: state.audioRoute ? { headphones: state.audioRoute.headphones, outputs: state.audioRoute.outputs } : null,
      playing: Boolean(state.interrupted), // talk-back was cut by this utterance
    } : null;
    // In a phone mode (Settings > Transcription) the words come from the phone and only
    // they go up; the audio stays in the outbox as the safety net (null: the Mac, as before).
    // Nothing heard on the phone: the Mac hears it too (a word Apple missed is not lost).
    local = (await phoneText(pcm, { uid })) || null;
    if (local && !local.text) clog("stt-local-empty", { uid, engine: local.engine });
    if (local?.text && uid && !dict) outbox.put({ id: uid, sid: forSid(), wav, phoneText: local.text, engine: local.engine, created: Date.now(), words: pendingVoice.get(uid)?.words || null });
    if (local?.text && uid) fillPendingVoice(uid, local.text); // the words, on the user's bubble, while the Mac is asked
    if (local?.text) maybeCompare(uid, pcm, local);
    // A short clip, or more words than the speech could hold: the Mac hears it too and its
    // words win, if it answers in time (sttguard.js). Hands-free: the detector's voiced time.
    const voiced = voicedSec ?? (stats?.speechMs != null ? stats.speechMs / 1000 : null);
    const check = local?.text ? macCheck({ text: local.text, clipSec: pcm.length / 16000, voicedSec: voiced }) : null;
    if (local?.text) keepPhoneClip(uid, wav, local, { voicedSec: voiced, trimMs, guard: check?.why || "" });
    const stop = uid ? () => discardedUids.has(uid) : null;
    if (!intoField && !to) {
      // Every spoken utterance is checked for a wake phrase ("Hey AtlasBot, ..."): a
      // recognised wake is handled here and never reaches a session.
      const targets = currentWakeTargets();
      const wake = targets.length ? targets : null;
      const guarded = check ? await macGuard(uid, local, check, () => api.sttWake(wav, { meta, wake })) : null;
      const r = guarded ||
        (local?.text && (await withNetworkRetry(() => matchText(local, { meta, wake }), "stt", () => pendingVoiceRetry(uid), stop))) ||
        (await withNetworkRetry(() => api.sttWake(wav, { meta, wake }), "stt", () => pendingVoiceRetry(uid), stop));
      text = r.text;
      woke = r.wake;
      near = r.near;
      relay = r.relay;
    } else {
      const guarded = check ? await macGuard(uid, local, check, () => api.stt(wav, undefined, meta).then((t) => ({ text: t }))) : null;
      text = guarded?.text || local?.text || (await withNetworkRetry(() => api.stt(wav, undefined, meta), "stt", to ? () => pendingVoiceRetry(uid) : null, stop));
    }
    if (stop?.()) throw Object.assign(new Error("discarded"), { discarded: true }); // the words came after it was thrown away
    if (uid && !dict && !woke) outbox.put({ id: uid, sid: forSid(), text, created: Date.now() });
    if (lr) lr.up1 = performance.now();
  } catch (err) {
    if (err?.discarded) {
      clog("kept-discarded", { state: "transcribing" });
      return; // the user threw it away: the record went with it
    }
    if (uid && !dict && isNetworkError(err)) {
      // The Mac out of reach for the whole retry window: never dropped. The recording (and the
      // phone's words) stay in the outbox; the replay sends it when the Mac is back.
      keptForReplay.add(uid);
      clog("kept-for-replay", { uid, words: Boolean(local?.text) });
      settleBargeIn(true, { interrupt: false, why: "kept for replay" }); // the words go when the Mac is back
      pendingVoiceRetry(uid, { force: true });
      return;
    }
    settleBargeIn(true, { interrupt: false, why: "transcription failed" }); // something was said: no reply over the error
    if (!failPendingVoice(uid)) showError(`${plainError("Couldn't transcribe that.", err)} Say it again or type it.`, err, "stt");
  } finally {
    state.transcribing--;
    state.transcribingUtterance = false;
    renderStatus();
    renderCancel();
  }
  clearPartialLine(); // the final transcript replaces the live one
  // "Quietly, ..." with no name: the session on screen (mid-message it is part of the message).
  if (woke && !woke.id) woke = dict && dict.early !== uid ? null : addressWake(woke, onScreenWake());
  // What became of it, for the kept sample (bridge) and the cut reply (resumes unless sent).
  const outcome = (o, detail = null) => {
    if (!uid) return;
    // Not sent: forget it here too, or a reconnect replays it from the outbox (that is
    // how two clips both dropped as noise, "Rye something" and "Is all the", were sent later).
    if (o !== "sent") outbox.del(uid);
    api.sampleOutcome(uid, o, detail).catch(() => {});
  };
  if (held) await holdBack.wait(held); // transcribed meanwhile: only what is left of the window is waited
  // A slipped finger held again (holdBackJoin): this clip goes on in that hold, sent with it.
  if (held && holdBack.outcome(held) === "join") return void outcome("joined");
  if (token !== state.utterToken) return void (heldGone(), outcome("cancelled")); // Cancel pressed while transcribing (or taken back)
  if (held) {
    if (holdBack.outcome(held) === "quiet") quiet = true;
    holdBack.posted(held); // from here nothing takes it back
    if (uid && !quiet) sendSound.start(uid, { who: nameOf(sid0) });
  }
  if (!text) return void outcome("empty");
  if (to) {
    // A row's hold: plain words to that session (never a wake, a command or a switch).
    if (endsWithCancel(text)) {
      cues.unlock();
      cues.chime("cancel");
      flash("Cancelled");
      return void outcome("cancelled");
    }
    settleBargeIn(true); // the reply it talked over stays stopped, as after any hold
    outcome("sent");
    await sendRowTalk(to, text, { uid, quiet });
    if (uid && !state.sentUids.has(uid)) outbox.del(uid);
    return;
  }
  if (intoField) {
    // Swiped down: the words go into the text field to edit; nothing is sent. They land in
    // the draft of the session on screen at the release, even after a switch since.
    const sidF = field ? field.sid : sid0;
    if (onScreen(sidF)) {
      const f = $("typeInput");
      f.value = landWords(f.value, field, text); // final replaces the live words
      f.focus();
      f.setSelectionRange?.(f.value.length, f.value.length);
      fitTypeField();
      saveDraft();
      typingFieldFocused(); // already focused: no focus event; typing waits for the capture to finish
      flash("In the text field");
    } else {
      drafts.set(sidF, landWords(drafts.get(sidF), field, text));
      renderRosterSoon();
      clog("text-drop-to-own-session", { from: sidF, open: state.activeId });
      flash(`In ${draftWhere(sidF)}`);
    }
    settleBargeIn(true, { interrupt: false, why: "to the text field" }); // it stays stopped
    return void outcome("into-field");
  }
  if (dict) {
    // Part of a dictated message: never sent on its own; joined until the policy ends it (pause, end phrase, tap).
    if (state.dict !== dict) return void outcome("cancelled"); // the message ended meanwhile
    if (dict.early && dict.early === uid) return void resolveEarlyWake(dict, text, woke, { uid, dictSeq, outcome });
    if (woke?.via === "name") woke = null; // "AtlasBot, ..." inside a message is part of it (only "hey" switches mid-message)
    if (!woke && near && !looksLikeEcho(text, state.recentSpoken.map((r) => r.text))) {
      // A failed wake mid-message is never part of the message: wake the one plausible
      // target, or ask and leave the draft as it is.
      const net = wakeSafetyNet({ near }, { reachable: reachableWakeIds() });
      if (net.action === "wake") woke = fuzzyWake(text, near, net);
      else if (net.action !== "send") {
        outcome("wake-miss");
        return void wakeMissed(text, near, net, { uid, voice: false, send: false });
      }
    }
    if (woke) {
      outcome("wake");
      if (woke.id === dict.sid) {
        // "Hey operator" again while dictating to the operator: only the words after it count.
        if (woke.quiet) dict.quiet = dict.quietWake = true;
        if (woke.rest) dictChunk(woke.rest, dictSeq);
        return;
      }
      // Another session woken mid-message: this draft waits in the text field (unsent).
      parkDictation(dict);
      return void onWake(woke, { prior: dict.prior });
    }
    if (stats && !isDictControl(text)) {
      const j = judgeUtterance(text, stats);
      if (j.noise) {
        clog("ignored-noise", { text, why: j.why, uid, dictation: true, ...stats });
        return void outcome("ignored-noise", { why: j.why });
      }
    }
    if (!isControlPhrase(text, { endPhrases: wakeCfg.endPhrases, leavePhrases: wakeCfg.leavePhrases, commandWake: wakeCfg.commandWake }) && looksLikeEcho(text, state.recentSpoken.map((r) => r.text))) {
      clog("dictation-echo-dropped", { chars: text.length });
      return void outcome("ignored-echo");
    }
    outcome("dictation");
    return void dictChunk(text, dictSeq);
  }
  // A button switch's own name line heard back (recentagents.js switchEchoWake): never a message.
  if (woke && stats && !woke.rest && switchEchoWake(buttonSwitched, woke.id, Date.now())) {
    clog("wake-switch-echo", { id: woke.id, prior: priorMode(stats), ageMs: Date.now() - buttonSwitched.at });
    return void outcome("ignored-echo");
  }
  // Hands-free: "AtlasBot. Note this down." (a name first, no "hey") is plain text to the
  // session on screen, word for word. It used to be relayed as "tell AtlasBot ..." is; now
  // a relay needs the command wake word ("Hey Command, tell AtlasBot ...").
  if (woke?.via === "name" && stats && state.micOn && !state.standby) woke = null;
  // Hands-free: the same detector evidence as standby, or the words are ordinary text.
  let gated = null; // a wake the detector gate turned down (asked about, never sent bare)
  if (woke && stats && state.micOn && !state.standby) {
    const g = handsFreeWakeGate(stats, WAKE_CONFIG, NOISE_CFG.minMarginDb);
    if (!g.ok) {
      clog("wake-gate-rejected", { why: g.why, uid });
      gated = woke;
      woke = null;
    }
  }
  if (!woke && (near || gated) && !looksLikeEcho(text, state.recentSpoken.map((r) => r.text))) {
    // Safety net: a failed wake ("hey table butter", "Hey, Robin.") never reaches the session.
    const net = wakeSafetyNet({ near, gated }, { reachable: reachableWakeIds() });
    if (net.action === "wake") woke = fuzzyWake(text, near, net);
    else if (net.action !== "send") {
      outcome("wake-miss");
      return void wakeMissed(text, near || { best: gated }, net, { uid, voice: Boolean(stats && state.micOn && !state.standby), send: true });
    }
  }
  if (woke) {
    // A recognised wake phrase is the app's, never a message (and never "ignored noise"
    // with a Send button).
    outcome("wake");
    return void onWake(woke, { prior: priorMode(stats), voiceEndAt: stats?.endedAt ? stats.endedAt - vad.redemptionMs : null });
  }
  if (relay && !looksLikeEcho(text, state.recentSpoken.map((r) => r.text))) {
    const handled = await handleRelay(relay, text, { uid, stats });
    if (handled) return void outcome(handled);
  }
  if (stats) {
    // Hands-free only (a hold is deliberate): drop what is probably noise, but show it
    // with a Send button so a quiet real remark is never lost.
    const j = judgeUtterance(text, stats);
    if (j.noise) {
      clog("ignored-noise", { text, why: j.why, uid, ...stats });
      showIgnored(text, uid);
      return void outcome("ignored-noise", { why: j.why });
    }
  }
  if (endsWithCancel(text)) {
    cues.unlock();
    cues.chime("cancel");
    flash("Cancelled");
    return void outcome("cancelled");
  }
  if (checkEcho && !isControlPhrase(text, { endPhrases: wakeCfg.endPhrases, leavePhrases: wakeCfg.leavePhrases, commandWake: wakeCfg.commandWake }) && looksLikeEcho(text, state.recentSpoken.map((r) => r.text))) {
    addLine(`Ignored echo: "${text}"`);
    return void outcome("ignored-echo");
  }
  if (stats && state.micOn && !state.standby) {
    // Hands-free: an end phrase ("send it", "over", "that's all", "end message") as the very
    // last words is never part of the text; mid-sentence it is ordinary text. "over" also ends
    // the turn: if nothing more is said for 2 s after the utterance, back to standby.
    const ov = stripEndPhrase(text, ["over"]);
    const ep = ov.ended ? ov : stripEndPhrase(text, wakeCfg.endPhrases);
    if (ov.ended) armOverStandby(stats.endedAt || Date.now());
    if (ep.ended) {
      text = ep.body;
      if (!text) {
        clog(ov.ended ? "over-heard" : "end-phrase-alone", { alone: true });
        return void outcome(ov.ended ? "over" : "end-phrase");
      }
    }
  }
  settleBargeIn(true); // a real utterance: the reply it talked over stays stopped
  outcome("sent");
  if (sid0 && state.activeId !== sid0 && !isAppCommand(text)) {
    // A switch while this was being transcribed: it goes to the session it was recorded
    // for, never the open one (vanished-message bug 2), and a chip says where.
    clog("late-transcript-to-own-session", { from: sid0, open: state.activeId });
    if ((await handleText(text, { uid, to: sid0, quiet })) === "sent") sentElsewhereChip(sid0, text);
  } else await handleText(text, { uid, quiet });
  // A voice command or a switch is handled here and never sent: nothing to replay.
  if (uid && !state.sentUids.has(uid) && state.pendingResend?.uid !== uid) outbox.del(uid);
}

/** A voice command, except "pin <name>" naming no session (then it is just a message). */
function appVoiceCommand(text, vc = parseVoiceCommand(text)) {
  return vc?.kind === "pin" && !matchSession(vc.name, state.sessions) ? null : vc;
}

/** Words the app acts on itself (never a message): voice commands, switches, leaving a
 * conversation, a lone end or cancel phrase. Used to keep them out of outbox replays. */
function isAppCommand(text) {
  if (commandWakeRest(text, wakeCfg.commandWake) !== null) return true; // "Hey Command, ..." is never a message
  if (isLeavePhrase(text, wakeCfg.leavePhrases) || isCancelPhrase(text) || endsWithCancel(text)) return true;
  const e = stripEndPhrase(text, wakeCfg.endPhrases);
  return e.ended && !e.body;
}

async function handleText(text, { uid = null, chimed = false, to = null, quiet = false, ack = false, keepNav = false, typed = false, literal = false } = {}) {
  // The files in the tray belong to the typed draft: only its Send takes them. A voice message
  // (a hold, a button, "Hey", hands-free) goes alone and leaves them waiting (a queued
  // photo once went out with a dictation that never had Send pressed).
  if (!text && typed && attachments.count) return sendWithOnlyAttachments(uid);
  // Driving mode: navigation prompts a maps app spoke at the start or end of a dictation are
  // left out, and the user's bubble says what was (driving.js). Typed text is never touched.
  let navCut = null;
  if (uid && state.driving && !keepNav && text) {
    const nav = stripNavPhrases(text);
    if (nav.removed.length) {
      clog("driving-nav-cut", { phrases: nav.removed.length, cut: text.length - nav.text.length, left: nav.text.length });
      if (!nav.text) {
        dropPendingVoice(uid);
        return showNavOnly(text, uid, { to, quiet });
      }
      navCut = nav.removed;
      text = nav.text;
    }
  }
  // Commands only after the command wake word ("Hey Command, switch to AtlasBot").
  // Anything else goes to the agent word for word: no switch, no voice command.
  // literal: the Send on a "not a command" line (the words are wanted sent as they are).
  const pc = literal ? null : parseCommand(text, wakeCfg.commandWake);
  const cmd = pc ? pc.rest : null;
  if (state.convo && state.micOn && cmd === null) {
    // Leaving the conversation: a leave phrase as the final words (before "standby" would
    // mean voice off). Spoken only: typed text must be the whole phrase.
    const lv = uid ? stripLeavePhrase(text, wakeCfg.leavePhrases) : { body: "", ended: isLeavePhrase(text, wakeCfg.leavePhrases) };
    if (lv.ended) {
      if (lv.body) await handleText(lv.body, { uid });
      return leaveConversation(text);
    }
  }
  const vc = pc?.voice ? appVoiceCommand(cmd, pc.voice) : null;
  if (vc) return handleVoiceCommand(vc, cmd);
  const pend = state.pendingSwitch;
  state.pendingSwitch = null;
  if (pend && Date.now() - pend.t < 45000) {
    // "Did you mean A or B?" was asked: this answer picks one, cancels, or is a new utterance.
    const i = pickOption(text, pend.options.map((o) => displayName(o)));
    if (i >= 0) return switchTo(pend.options[i], "voice");
    if (/^(?:cancel|never\s?mind|no|none|neither)[\s.!?,]*$/i.test(text.trim())) return void flash("Switch cancelled");
  }
  const target = pc?.switchTo || null;
  if (target && (matchSessions(target, state.sessions).length || isExplicitSwitch(cmd, target))) return handleSwitch(target, cmd);
  if (cmd !== null) return void showNotCommand(text, uid, { to, quiet });
  // Back with the agent of a handoff the user left: talking to it resumes it.
  if (handoffResumable) await resumeHandoff(to || state.activeId);
  // A live handoff: "next" or "back to the operator" as the whole utterance to the agent the user was
  // put through to brings the user back (livehandoff.js); it is not sent to the agent.
  if (isNextForHandoff(text, { active: liveHandoff, sid: to || state.activeId, literal, on: prefs.get("liveHandoff", true) !== false }))
    return handoffNext(text, { uid, to, quiet });
  // The user talks to the agent put through to: the conversation is under way (no dead-air line).
  if (handoffArrival && (to || state.activeId) === handoffArrival.sid) handoffArrival.engaged = true;

  if (!state.activeId) {
    if (uid) addLine(`Heard "${text}" but no session is selected.`, "error");
    else {
      // Typed: no speech wording, and the words wait in the field for a session (W8).
      addLine("Pick a session first.", "error");
      if (!$("typeInput").value) {
        $("typeInput").value = text;
        fitTypeField();
        saveDraft(); // the no-session slot
      }
    }
    return;
  }
  // A repeat is caught before its bubble is drawn (a blocked send left a phantom bubble,
  // vanished-message bug 3).
  if (dupSend(uid, to || state.activeId, text)) return "dup";
  const pending = typed ? attachments.items.map((it) => ({ name: it.name, image: it.image, localUrl: it.localUrl, path: "" })) : [];
  const bubble = to && to !== state.activeId ? (dropPendingVoice(uid), null) : voiceBubble(uid, text, { atts: pending.length ? pending : null });
  if (bubble && navCut) {
    const ts = bubble.querySelector(":scope > .ts");
    bubble.insertBefore(Object.assign(document.createElement("div"), { className: "navcut", textContent: removedNote(navCut) }), ts);
  }
  messageEndsReply(typed ? "typed" : "sent"); // typed, said or tapped Send: what was playing or paused is over
  return sendText(text, { uid, chimed, to, bubble, shown: text, quiet, ack, typed });
}

/** A dictation that was all navigation audio (driving mode): not sent, shown with a Send
 *  button so a real remark that only sounded like directions is never lost. */
function showNavOnly(text, uid, { to = null, quiet = false } = {}) {
  const el = document.createElement("div");
  el.className = "line ignored";
  el.append(`Not sent, it sounded like navigation: “${text}” `);
  const b = Object.assign(document.createElement("button"), { type: "button", className: "btn ghost small", textContent: "Send" });
  b.addEventListener("click", () => {
    el.remove();
    unlockAudio();
    handleText(text, { uid, to, quiet, keepNav: true });
  });
  el.appendChild(b);
  placeItem(el);
  viewContent();
}

async function sendWithOnlyAttachments(uid) {
  if (!state.activeId) return addLine("Pick a session first.", "error");
  const pending = attachments.items.map((it) => ({ name: it.name, image: it.image, localUrl: it.localUrl, path: "" }));
  const bubble = addMessage("user", "", null, pending);
  viewVoice("sent");
  messageEndsReply("typed");
  return sendText("", { uid, bubble, shown: "", typed: true });
}

/** "Hey Command, <words that are no command>": nothing is sent. The cancel note, a short
 * spoken line, and the words on a "Not sent" line with Send (sent word for word). */
function showNotCommand(text, uid, { to = null, quiet = false } = {}) {
  clog("command-unknown", { chars: String(text || "").length, uid });
  if (uid) dropPendingVoice(uid);
  cues.unlock();
  cues.chime("cancel");
  speakSystem("Didn't catch a command.");
  const el = document.createElement("div");
  el.className = "line ignored";
  el.append(`Not sent, didn\u2019t catch a command: \u201c${text}\u201d `);
  const b = Object.assign(document.createElement("button"), { type: "button", className: "btn ghost small", textContent: "Send" });
  b.addEventListener("click", () => {
    el.remove();
    unlockAudio();
    handleText(text, { uid, to, quiet, literal: true });
  });
  el.appendChild(b);
  placeItem(el);
  viewContent();
}

function showIgnored(text, uid) {
  const el = document.createElement("div");
  el.className = "line ignored";
  el.append(`ignored noise: \u201c${text}\u201d `);
  const b = document.createElement("button");
  b.type = "button";
  b.className = "btn ghost small";
  b.textContent = "Send";
  b.addEventListener("click", () => {
    el.remove();
    unlockAudio();
    handleText(text, { uid });
  });
  el.appendChild(b);
  placeItem(el);
  viewContent();
}

/** TTS for one sentence, retried with backoff so a network blip does not drop it. */
// ---------- synthesized clips, kept for reuse ----------
// The voice service synthesizes one request at a time and finishes a request even after the
// page gave up on it (measured: a short sentence took 0.6 s alone, 6.1 s behind
// three abandoned long ones). A scrub flushed the queue, aborted the prefetched clips (the
// service made them anyway) and asked again for clips it had already made, so a few drags
// piled up about 10 s of silence. Now a flush only stops waiting: the request runs on, its
// audio is kept here by text, voice and speed, and a scrub back (or forward onto a clip
// already prefetched) plays at once.
const ttsCache = new Map(); // key -> {promise, done}
// Dev mock: off unless ?ttscache=1 (follow.check.mjs), since most mock checks read what was
// spoken from the TTS requests, and a repeated line would not be requested again.
const TTS_CACHE_MAX = MOCK && !/[?&]ttscache=1/.test(location.search) ? 0 : 60;
const ttsKey = (text, opts) => `${opts?.voice}|${synthSpeed(opts?.speed ?? 1)}|${text}`;
const aborted = () => new DOMException("aborted", "AbortError");
/** The words actually voiced: a preface (opts.lead) then the sentence, one clip, one voice. */
function leadText(text, opts) {
  if (!opts?.lead) return [text, opts];
  const { lead, ...o } = opts;
  return [`${lead} ${text}`, o];
}
// The queue's time budget (audio.js CLIP_BUDGET) adds two cases: {again: true}
// asks once more for a clip still being made, alongside the first ask (whichever lands first
// is the clip, the other is aborted), and a waiter aborted with stalledReason() (the clip was
// given up) aborts the clip's requests and forgets it, so a stalled fetch never lingers.
function ttsCached(text, opts, signal, { again = false } = {}) {
  [text, opts] = leadText(text, opts);
  opts = { ...opts, speed: synthSpeed(opts?.speed ?? 1) }; // the clip's own speed; the rest is playbackRate
  const key = ttsKey(text, opts);
  let e = ttsCache.get(key);
  if (e) {
    ttsCache.delete(key); // most recently used last
    if (again) e.ask();
  } else e = newClip(key, text, opts);
  ttsCache.set(key, e);
  while (ttsCache.size > TTS_CACHE_MAX) ttsCache.delete(ttsCache.keys().next().value);
  if (!signal) return e.promise;
  if (signal.aborted) return Promise.reject(aborted());
  return new Promise((res, rej) => {
    signal.addEventListener("abort", () => {
      if (signal.reason?.stalled) e.stop();
      rej(aborted());
    }, { once: true });
    e.promise.then(res, rej);
  });
}

/** One clip being made: one or two asks (ask() adds one), settled by the first that lands. */
function newClip(key, text, opts) {
  const e = { done: false, failed: false, ctls: [], live: 0 };
  // What either engine reads: names, numbers and times in words (spoken.js), so a line the page
  // says itself (a session's name) sounds as a reply does. A reply is spelled already: unchanged.
  const said = spellForSpeech(text);
  let settle;
  e.promise = new Promise((res, rej) => (settle = { res, rej }));
  e.promise.catch(() => {});
  const t0 = performance.now();
  const fail = (err) => {
    e.failed = true;
    if (ttsCache.get(key) === e) ttsCache.delete(key);
    settle.rej(err);
  };
  e.ask = () => {
    if (e.done || e.failed) return;
    const ctl = new AbortController();
    e.ctls.push(ctl);
    e.live++;
    // Where the clip is made (phonetts.js): on the phone when Settings > Voice says so and it
    // can, else the bridge as before. Either way one Blob per (text, voice, speed), kept here.
    // Out of reach (no service mid-reply): the phone voice makes it if it is on the phone.
    phoneOrMac(said, opts, () => ttsWithRetry(said, opts, ctl.signal), { offline: linkDownNow }).then(
      (blob) => {
        if (e.done || e.failed) return;
        e.done = true;
        for (const c of e.ctls) if (c !== ctl) c.abort();
        const ms = Math.round(performance.now() - t0);
        if (ms >= 3000) clog("tts-slow-clip", { ms, mac: blob?.ttsMs ?? null, how: blob?.ttsHow ?? null, chars: text.length, asks: e.ctls.length });
        settle.res(blob);
      },
      (err) => {
        if (--e.live === 0 && !e.done) fail(err);
      },
    );
  };
  e.stop = () => {
    if (e.done || e.failed) return;
    for (const c of e.ctls) c.abort();
    clog("tts-abandoned", { ms: Math.round(performance.now() - t0), chars: text.length, asks: e.ctls.length });
    fail(aborted());
  };
  e.ask();
  return e;
}
const ttsReady = (text, opts) => Boolean(ttsCache.get(ttsKey(...leadText(text, opts)))?.done);

async function ttsWithRetry(text, opts, signal) {
  let delay = 600;
  for (let attempt = 0; ; attempt++) {
    try {
      return await api.tts(text, opts.voice, opts.speed, signal);
    } catch (err) {
      if (signal?.aborted || err?.name === "AbortError" || attempt >= 5) throw err;
      // The stream is down too (no service, not a slow Mac, not a deploy restart that is back in
      // seconds): no point waiting on the Mac. The phone voice makes it if it can (phonetts.js),
      // else the sentence is kept and the reply resumes from it on the way back.
      if (state.disconnected && !linkOutage.cur?.deploy) throw err;
      clog("tts-retry", { attempt, err: String(err?.message || err) });
      await new Promise((r) => setTimeout(r, delay));
      delay = Math.min(8000, delay * 2);
    }
  }
}

/** Retry a request through network drops (wifi to cellular, bridge restarts) with
 * backoff, for up to 30 min; a real refusal (4xx) is thrown at once. */
// stop(): the recording was discarded meanwhile; the wait ends with a {discarded} error.
async function withNetworkRetry(fn, what, onRetry = null, stop = null) {
  let delay = 500;
  const t0 = Date.now();
  for (let attempt = 0; ; attempt++) {
    if (stop?.()) throw Object.assign(new Error("discarded"), { discarded: true });
    try {
      const r = await fn();
      if (attempt) setOffline(false);
      return r;
    } catch (err) {
      if (!isNetworkError(err) || Date.now() - t0 > 30 * 60 * 1000) throw err;
      if (stop?.()) throw Object.assign(new Error("discarded"), { discarded: true });
      if (attempt === 0) clog(`${what}-retry`, { err: String(err?.message || err) });
      setOffline(true);
      try {
        onRetry?.(attempt);
      } catch {}
      await Promise.race([new Promise((r) => setTimeout(r, delay)), new Promise((r) => window.addEventListener("online", r, { once: true }))]);
      delay = Math.min(15000, delay * 2);
    }
  }
}

function newUtteranceId() {
  return (crypto.randomUUID?.() || `${Date.now()}-${Math.random().toString(16).slice(2)}`);
}

// ---------- delivery: the outbox owns every message until the terminal has it ----------
// delivery.js keeps each message (typed or spoken, any mode) in the durable outbox and posts
// it until the bridge accepts it (network errors, 5xx, "updating", reconnects and reloads all
// lead to the same post again, same id: the bridge never types an id twice), then follows it
// until the bridge says "delivered" (the terminal let go of the words). The bubble is quietly
// pending until then and gets its tick; a wait on the terminal shows its plain reason (and is
// said once, at 5 s, by sendcues.js); a permanent failure keeps the words with one tap to put
// them back in the text field. Sounds: soft "sending" ticks (sendcues.js) until delivered,
// then the delivered tick, then the thinking sound; a confirm-only send ends with the done cue.
// An old bridge (no lifecycle) is treated as before: accepted counts as delivered.
// (dlvBubbles, confirmOnly, confirmTurns, awaitReply, sendSound, deliveries: declared at the top.)

async function postMessage(it) {
  const go = (sid) => api.send(sid, it.text, it.utterance || null, it.atts || [], it.id);
  try {
    return await go(it.sid);
  } catch (err) {
    if (isReplacedError(err) && !it.rebound) {
      // The session id was replaced (/clear): send to the new one, once.
      const nid = await waitRebound(it.sid, 3000);
      if (nid && nid !== it.sid) {
        it.rebound = true;
        it.sid = nid;
        return go(nid);
      }
    }
    throw err;
  }
}

/** Never the same recording twice, and never the same spoken words twice in a few seconds
 * (two recordings of one utterance, eg a stray second detector). Checked before the bubble. */
function dupSend(uid, id, text) {
  if (uid && state.sentUids.has(uid)) {
    clog("dup-send-blocked", { uid });
    return true;
  }
  const last = state.lastVoiceSend;
  if (uid && last && last.id === id && last.text === text && Date.now() - last.t < (text.length >= 25 ? 120000 : 4000)) {
    clog("dup-text-blocked", { chars: text.length });
    return true;
  }
  return false;
}

/** For the gesture that sends "confirm only" (another agent adds it): the reply to this
 * message is shown, not spoken, and a short done cue plays when its turn ends. Call with the
 * message's id (the utterance id) before or right after sending it. */
function markConfirmOnly(id) {
  if (!id) return;
  confirmOnly.add(id);
  const it = deliveries.get(id);
  if (it) {
    it.confirmOnly = true;
    if (it.state === "delivered" && it.turnId) confirmTurns.add(it.turnId);
  }
}

/** What the bubble says while it waits (one plain sentence), or "" when there is nothing to say. */
// The words a kept message says once the Mac has been out of reach past the quiet window (a
// bridge restart is ridden through without a word). A dictated message must
// never be lost; it is kept on the phone and goes by itself.
const KEPT_TEXT = "Not sent yet: can't reach the Mac. Kept, will send by itself.";
function waitText(it) {
  const who = nameOf(it.sid);
  if (it.state === "posting") {
    if (!it.retries || !retryShown(it.failingSince ?? it.created)) return "";
    if (it.cause === "updating") return "Not sent yet: the Mac is updating. Kept, will send by itself.";
    if (it.cause === "server") return "Not sent yet: the Mac had a problem. Kept, will send by itself.";
    return KEPT_TEXT;
  }
  switch (it.code) {
    case "unsent_text": return `Waiting: ${who}'s terminal has unsent text.`;
    case "menu": return `Waiting: ${who}'s terminal is showing a menu or a question.`;
    // The user's own words in the box, Enter not taken yet: the bridge presses it again itself.
    case "not_submitted": return `Sending: typed in ${who}'s terminal, pressing Enter again.`;
    case "stuck": return `Sending: Enter has not taken yet in ${who}'s terminal. Still trying.`;
    case "behind": return "Waiting behind your earlier message.";
    case "retrying": return `Waiting: ${who}'s terminal can't be reached. Trying again.`;
    case "slow": return `Waiting: ${who}'s terminal is slow to answer. Still trying.`;
    default: return "";
  }
}

function failText(it) {
  const who = nameOf(it.sid);
  if (it.code === "stale") return `Not sent: kept on this phone since ${new Date(it.created || Date.now()).toLocaleString([], { weekday: "short", hour: "numeric", minute: "2-digit" })}.`;
  if (it.code === "expired") return `Not sent: ${who}'s terminal wasn't ready for a day.`;
  if (it.code === "gone") return `Not sent: ${who} has stopped running. Your words are kept here.`;
  if (it.code === "cleared") return `Not sent: the words were cleared from ${who}'s terminal.`;
  if (it.code === "not_seen") return `Not sent: ${who}'s terminal never showed it.`;
  if (it.code === "not_taken") return `Not sent: ${who}'s terminal did not take Enter. The words are still in its box.`;
  if (it.code === "refused" && /unknown session/i.test(String(it.reason || ""))) return `Not sent: the Mac doesn't know this ${who} session any more. Open ${who} again from Sessions.`;
  return `Not sent to ${who}.`;
}

function onDeliveryChange(it, prev) {
  paintDelivery(it);
  if (state.rowTalk?.uid === it.id) {
    // A row's held message: Sent once the terminal has it; a failure is the row's "not sent".
    if (it.state === "delivered" && state.rowTalk.phase === "sending") rowTalkSet(it.sid, "sent", it.id);
    else if (it.state === "failed") rowTalkSet(null);
  }
  if (it.sound && PENDING_DLV.has(it.state)) sendSound.update(it.id, { who: nameOf(it.sid), code: (it.state === "posting" ? (it.retries ? it.cause : null) : it.code) || null });
  // The first failed post of a message (it will be posted again): the stumble, once per message,
  // never into a recording or over speech (palette.js send_retry).
  if (it.sound && it.state === "posting" && it.retries === 1 && !it.retryCued && !it.restored) {
    it.retryCued = true;
    if (!state.talkMuted && !state.hold && !state.seg && !queue.audible) statusChime("send_retry", it.id);
  }
  if (it.state === "delivered" && prev !== "delivered") onDelivered(it);
  else if (it.state === "failed" && prev !== "failed") onFailed(it, prev);
  else if (it.state === "unknown" && prev !== "unknown") onUnknown(it, prev);
  if (prev == null || !PENDING_DLV.has(it.state)) renderRosterSoon();
  renderStatus();
}

function onDelivered(it) {
  sendSound.stop(it.id);
  const fast = Date.now() - (it.soundSince || it.created) < SEND_SCHEDULE.graceMs;
  if (!it.restored && it.sound !== false && !(it.chimed && fast)) statusChime("received", it.id); // the delivered tick
  if (it.turnId) {
    if (it.confirmOnly || confirmOnly.has(it.id)) {
      confirmTurns.add(it.turnId);
      markQuietTurn(it.sid, it.turnId); // a reload or reconnect must not speak it either
    }
    const aw = awaitReply.get(it.sid) || awaitReply.set(it.sid, new Set()).get(it.sid);
    aw.add(it.turnId);
    if (aw.size > 20) aw.delete(aw.values().next().value); // a reply whose end was never seen
    deliveries.prune();
    watchers.get(it.sid)?.turns.add(it.turnId);
    if (it.sid === state.activeId) state.typedTurns.add(it.turnId);
  }
  // The terminal has it: now it is thinking (not for a message from long before a reload).
  // Confirm only: no thinking sound (quiet was asked for); the done cue says when it ends.
  const quiet = it.confirmOnly || confirmOnly.has(it.id);
  if (!quiet && (!it.restored || Date.now() - it.created < 10 * 60 * 1000)) startThinking(it.sentAt || it.created, it.sid);
  // (A no-op on the real bridge; the mock stream answers here, after delivery, as a terminal would.)
  if (!it.legacy) (it.sid === state.activeId ? state.stream : watchers.get(it.sid)?.stream)?.notifySend?.(it.shown ?? it.text, it.turnId);
  // A quiet wake's message: the agent says "Received." (truly delivered: not an old bridge's
  // acceptance, not one delivered before a reload).
  if (it.ack && !it.legacy && !it.restored) sayReceived(it);
  dlvTelemetry(it);
}

function onFailed(it, prev) {
  sendSound.stop(it.id);
  if (prev == null && it.restored) return; // failed before the reload: shown, not said again
  if (it.sid === state.activeId) {
    stopThinking("failed");
    state.awaitingReply = false;
  }
  if (!state.talkMuted) {
    statusChime("send_failed", it.id, { force: true }); // failed for good: the low final "bwomp"
    speakSystem(`${failText(it)} Your words are kept.`, { system: true });
  }
  if (!dlvBubbles.get(it.id)?.isConnected) addLine(`${failText(it)} “${String(it.shown ?? it.text).slice(0, 120)}”`, "error");
  clog("delivery-failed", { code: it.code || null, reason: String(it.reason || "").slice(0, 200) });
  dlvTelemetry(it);
}

/** A posted message over a day old that the bridge has forgotten: never posted again (it may
 * have gone long ago). Quiet: a line under the bubble, no sound, no speech. */
function onUnknown(it, prev) {
  sendSound.stop(it.id);
  if (prev == null && it.restored) return;
  if (it.sid === state.activeId) stopThinking("unknown");
  dlvTelemetry(it);
}

/** One `delivery` event per message once it is settled, and the per-send latency record gets
 * the outcome (voice/scripts/input-latency.sh reads both). */
function dlvTelemetry(it) {
  const ms = (it.deliveredAt || Date.now()) - it.created;
  clog("delivery", {
    outcome: it.state, kind: it.kind || (it.utterance ? "voice" : "typed"), ms: Math.max(0, Math.round(ms)),
    retries: it.retries || 0, waited: it.waited || null, code: it.state === "failed" ? it.code || null : null,
    legacy: Boolean(it.legacy), restored: Boolean(it.restored), here: it.sid === state.activeId,
  });
  const lr = latRecs.get("mid:" + it.id);
  if (lr) {
    lr.delivered = it.state === "delivered" && !it.legacy ? true : it.state === "failed" ? false : undefined;
    lr.deliveredMs = it.state === "delivered" && !it.legacy ? Math.round(ms) : undefined;
    lr.retries = it.retries || 0;
    lr.waited = it.waited || undefined;
    lr.failed = it.state === "failed" ? it.code || "failed" : undefined;
    if (it.state === "delivered" && lr.typed == null) lr.typed = performance.now();
    latEmit(lr);
  }
}

/** The bubble mirrors the message: quiet while pending, its reason when it waits, a tick when
 * delivered, a plain sentence and "Put back" when it failed. */
function paintDelivery(it, { redraw = false } = {}) {
  let el = dlvBubbles.get(it.id);
  if ((!el || !el.isConnected) && it.sid === state.activeId && it.shown != null && (it.state !== "delivered" || redraw) && !it.dismissed) {
    // After a reload a message may already be in the history (delivered before the page could
    // hear it): never a second bubble for it.
    if (it.restored && it.state !== "failed" && [...document.querySelectorAll("#transcript .msg.user")].slice(-20).some((b) => normWords(msgText(b)) === normWords(it.shown))) return;
    el = addMessage("user", it.shown, it.created, null, { source: it.restored && it.state !== "unknown" ? "not sent before the reload" : null });
    dlvBubbles.set(it.id, el);
  }
  if (!el) return;
  const pending = PENDING_DLV.has(it.state);
  el.classList.toggle("pending", pending);
  el.classList.toggle("failed", it.state === "failed");
  el.dataset.delivery = it.state;
  let line = el.querySelector(":scope > .dlv");
  const text = pending ? waitText(it) : it.state === "failed" ? failText(it) : it.state === "unknown" ? "Not sure this was delivered." : "";
  if (!text) line?.remove();
  else {
    if (!line) {
      line = document.createElement("div");
      line.className = "dlv";
      el.appendChild(line);
    }
    line.textContent = text;
    // The user's own choice only: a kept message (not yet with the bridge), a failed or an unknown one
    // can go back to the text field or be thrown away; nothing else ever drops it.
    const kept = it.state === "posting" && !it.posted;
    if ((it.state === "failed" || it.state === "unknown" || kept) && !it.dismissed) {
      const take = () => {
        if (kept && !deliveries.withdraw(it.id)) {
          flash("Already on its way");
          return false;
        }
        it.dismissed = true;
        if (!kept) deliveries.dismiss(it.id);
        sendSound.stop(it.id);
        if (kept && it.sid === state.activeId && !deliveries.pending(it.sid).length) {
          state.awaitingReply = false; // nothing of the user's is on its way to this session now
          renderStatus();
        }
        return true;
      };
      const b = document.createElement("button");
      b.type = "button";
      b.className = "btn ghost small dlv-put";
      b.textContent = "Put back in the text field";
      b.addEventListener("click", () => {
        if (!take()) return;
        // Into THAT message's session's draft, never whatever session is on screen.
        const words = String(it.shown ?? it.text ?? "");
        if (addToDraft(it.sid, words)) {
          const f = $("typeInput");
          f.focus();
          f.setSelectionRange?.(f.value.length, f.value.length);
        } else flash(`Put back in ${draftWhere(it.sid)}, not this one`);
        // The words live in the text field now: the bubble goes, so sending them again
        // shows one bubble, not the old "Not sent" one plus a new one.
        el.remove();
        dlvBubbles.delete(it.id);
        clog("kept-put-back", { state: it.state });
      });
      const d = document.createElement("button");
      d.type = "button";
      d.className = "btn ghost small dlv-discard";
      d.textContent = "Discard";
      d.addEventListener("click", () => {
        if (!take()) return;
        el.remove();
        dlvBubbles.delete(it.id);
        clog("kept-discarded", { state: it.state });
      });
      line.append(" ", b, " ", d);
    }
  }
  if (it.state === "delivered" && !it.legacy && !el.querySelector(".dlv-ok")) {
    const ok = document.createElement("span");
    ok.className = "dlv-ok";
    ok.textContent = " ✓";
    ok.title = "In the terminal";
    const ts = el.querySelector(":scope > .ts");
    if (ts) ts.insertBefore(ok, ts.querySelector(":scope > .msg-copy"));
    else el.appendChild(ok);
  }
}

// ---------- the user's bubble while a recording is transcribed ----------
// From release (a hold) or a moment after the end of speech (hands-free) until the words
// come back, the message has a bubble: quiet, with the live words heard so far or "...",
// and a plain line when the upload is retrying or failed. It is keyed by the recording's id
// (the outbox record "<uid>" keeps the audio, then "msg:<uid>" the words) and filled in place
// when the words arrive, so there is never a second bubble; then the delivery states take
// over. It belongs to the session it was recorded for (redrawn after a switch) and comes back
// after a reload from the outbox record (replayOutbox). Vanished-message bug 5.
const PENDING_VOICE_DELAY_MS = 1200;
// The outbox replays a recording by itself this long (it was 30 min: a Mac out of reach longer
// than that left the recording unseen in the outbox for good). Older: offered, never dropped.
const PENDING_VOICE_KEEP_MS = 24 * 3600 * 1000;

/** The grey live line's words, if any. */
function liveWords() {
  const t = (state.partial?.text || document.getElementById("partialLine")?.textContent || "").trim();
  return t || null;
}

function startPendingVoice(uid, sid, { words = null, wordsFinal = false, delayMs = 0, created = Date.now(), restored = false } = {}) {
  if (!uid || pendingVoice.has(uid)) return;
  const pv = { uid, sid, words, wordsFinal, created, restored, line: "", el: null, timer: null };
  pendingVoice.set(uid, pv);
  if (delayMs) pv.timer = setTimeout(() => ((pv.timer = null), paintOnePendingVoice(pv)), delayMs);
  else paintOnePendingVoice(pv);
}

function paintOnePendingVoice(pv) {
  if (pendingVoice.get(pv.uid) !== pv || pv.timer || pv.sid !== state.activeId) return;
  if (!pv.el || !pv.el.isConnected) {
    const live = document.getElementById("partialLine");
    pv.el = addMessage("user", pv.words || "...", pv.created, null, { source: pv.restored ? "not sent before the reload" : null });
    pv.el.classList.add("pending", "transcribing");
    pv.el.dataset.delivery = "transcribing";
    pv.el.dataset.recording = pv.uid;
    if (live && live !== state.partial?.el) {
      live.remove(); // the bubble shows these words now
      state.lastPartialEl = null;
    }
    if (!pv.restored) viewVoice("pending"); // the recording, on its way: at the bottom
  }
  let line = pv.el.querySelector(":scope > .dlv");
  if (!pv.line) line?.remove();
  else {
    if (!line) {
      line = document.createElement("div");
      line.className = "dlv";
      pv.el.appendChild(line);
    }
    line.textContent = pv.line;
    if (pv.kept && !pv.failed) {
      // Kept while the Mac is out of reach: the user's choice only, to take the words back or drop them.
      if (pv.words && pv.wordsFinal) {
        const b = document.createElement("button");
        b.type = "button";
        b.className = "btn ghost small dlv-put";
        b.textContent = "Put back in the text field";
        b.addEventListener("click", () => {
          const words = pv.words;
          discardPendingVoice(pv.uid);
          if (addToDraft(pv.sid, words)) $("typeInput").focus();
          else flash(`Put back in ${draftWhere(pv.sid)}, not this one`);
          clog("kept-put-back", { state: "transcribing" });
        });
        line.append(" ", b);
      }
      const d = document.createElement("button");
      d.type = "button";
      d.className = "btn ghost small dlv-discard";
      d.textContent = "Discard";
      d.addEventListener("click", () => {
        discardPendingVoice(pv.uid);
        clog("kept-discarded", { state: "transcribing" });
      });
      line.append(" ", d);
    }
  }
  pv.el.classList.toggle("failed", Boolean(pv.failed));
}

/** After a switch: this session's recordings still being transcribed. */
function paintPendingVoice(sid) {
  for (const pv of pendingVoice.values()) if (pv.sid === sid) paintOnePendingVoice(pv);
}

/** The words are known on the phone (Settings > Transcription) while the Mac is still asked
 * about them: the bubble shows them, so a long wait never hides what was said. */
function fillPendingVoice(uid, words) {
  const pv = uid ? pendingVoice.get(uid) : null;
  if (!pv || !words) return;
  pv.words = words;
  pv.wordsFinal = true;
  const old = pv.el?.isConnected ? pv.el : null;
  if (!old) return;
  pv.el = null;
  paintOnePendingVoice(pv);
  if (pv.el) old.remove(); // the new bubble is in place already (same time)
}

/** The upload of the recording is being retried (no connection, the Mac restarting). Quiet
 * through a short outage (a bridge restart, QUIET_RETRY_MS); then the bubble says it is kept. */
function pendingVoiceRetry(uid, { force = false } = {}) {
  const pv = uid ? pendingVoice.get(uid) : null;
  if (!pv) return;
  clearTimeout(pv.timer);
  pv.timer = null;
  pv.failingSince ??= Date.now();
  if (!force && !retryShown(pv.failingSince)) return void paintOnePendingVoice(pv);
  pv.kept = true;
  pv.line = KEPT_TEXT;
  paintOnePendingVoice(pv);
}

/** The user threw away a recording that waits for the Mac: gone from the screen and the outbox, and
 * whatever is still asking the Mac about it stops (withNetworkRetry's stop). */
function discardPendingVoice(uid) {
  const pv = uid ? pendingVoice.get(uid) : null;
  discardedUids.add(uid);
  keptForReplay.delete(uid);
  outbox.del(uid);
  sendSound.stop(uid);
  if (!pv) return;
  clearTimeout(pv.timer);
  pendingVoice.delete(uid);
  pv.el?.remove();
}

/** Transcription failed for good: the bubble says so (and stays). True if there was one. */
function failPendingVoice(uid) {
  const pv = uid ? pendingVoice.get(uid) : null;
  if (!pv) return false;
  clearTimeout(pv.timer);
  pv.timer = null;
  pv.failed = true;
  pv.line = "Not sent: this recording couldn't be transcribed. Say it again or type it.";
  paintOnePendingVoice(pv);
  pv.el?.classList.remove("pending", "transcribing");
  if (pv.el) pv.el.dataset.delivery = "failed";
  pendingVoice.delete(uid);
  clog("pending-voice-failed", { here: pv.sid === state.activeId });
  return true;
}

/** Not a message after all (a command, a wake, noise, cancelled): no bubble. */
function dropPendingVoice(uid) {
  const pv = uid ? pendingVoice.get(uid) : null;
  if (!pv) return;
  clearTimeout(pv.timer);
  pendingVoice.delete(uid);
  pv.el?.remove();
}

/** The user's bubble for a recording's words: the pending one, filled in place, or a new one. */
function voiceBubble(uid, text, { atts = null, source = null } = {}) {
  const pv = uid ? pendingVoice.get(uid) : null;
  if (pv) {
    clearTimeout(pv.timer);
    pendingVoice.delete(uid);
  }
  const old = pv?.el?.isConnected ? pv.el : null;
  const el = addMessage("user", text, pv?.created ?? null, atts, { source });
  old?.remove(); // the sent bubble is in place already (the time it was finished being said)
  viewVoice("sent"); // a new user message: the bottom, always
  return el;
}

/** Recordings the outbox still holds whose message the bridge already has under the same id (a
 * delete that never landed: sent while the page was hidden behind the lock screen,
 * then shown and "sent" again 18 minutes later as the newest message). Forgotten here: never a
 * second bubble, never a second send. Returns the items that are really still to go. */
async function dropSentOutbox(items) {
  const cand = (items || []).filter((it) => !it.cut && !it.msg && it.id && !state.inflightUids.has(it.id) && !pendingVoiceLive(it.id));
  if (!cand.length) return items || [];
  let got;
  try {
    got = (await api.delivery(cand.map((it) => it.id)))?.items || {};
  } catch {
    return items; // an old bridge, or no link: as before (the bridge never types an id twice)
  }
  const gone = new Set(cand.filter((it) => got[it.id]).map((it) => it.id));
  for (const id of gone) {
    state.sentUids.add(id);
    outbox.del(id);
    dropPendingVoice(id);
  }
  if (gone.size) clog("outbox-already-sent", { n: gone.size });
  return items.filter((it) => !gone.has(it.id));
}
/** A recording of this page run still on its way (its bubble is live, not restored). */
function pendingVoiceLive(uid) {
  const p = pendingVoice.get(uid);
  return Boolean(p && !p.restored);
}

/** After a reload: recordings the outbox kept that were not yet sent (their audio, or words
 * not yet posted) show as pending bubbles until the replay sends them. */
function restorePendingVoice(items) {
  for (const it of items || []) {
    if (it.cut || it.msg || !it.sid || !(it.wav || it.text || it.phoneText)) continue;
    if (pendingVoice.has(it.id) || discardedUids.has(it.id)) continue;
    if (state.sentUids.has(it.id) || state.inflightUids.has(it.id)) continue;
    const final = it.text || it.phoneText || null;
    startPendingVoice(it.id, it.sid, { words: final || it.words || null, wordsFinal: Boolean(final), created: it.created, restored: true });
  }
}

/** A recording kept so long it is not sent by itself (PENDING_VOICE_KEEP_MS): its words as a
 * not-sent message with Put back and Discard. Its recording's record makes way for it. */
function offerKept({ id, sid, text, created }) {
  deliveries.keep({ id, sid, text, shown: text, utterance: id, created: created || Date.now(), kind: "voice", sound: false });
  outbox.del(id);
  clog("kept-offered", { ageMin: Math.round((Date.now() - (created || Date.now())) / 60000) });
}

/** After the history is drawn: the user's undelivered (or failed) messages for this session, under
 * it, unless the history already shows them (delivered between two looks). */
// VANISHED ON RECONNECT: the Mac stalled 51 s with a message accepted but
// not yet typed; the phone reconnected (in the background), wiped the transcript to redraw it,
// fetched a history that did not have the message yet, and the message became "delivered"
// during that fetch. A delivered message was never redrawn, so on return it was gone and had to be
// dictated again. Now a message delivered in the last minutes that the history does not show
// yet is drawn again (with its tick) until the history has it.
const DELIVERED_REDRAW_MS = 10 * 60 * 1000;
function restoreDeliveryBubbles(sid, msgs = []) {
  const said = new Set(msgs.filter((m) => m.role === "user").slice(-20).map((m) => normWords(stripBridgeNote(String(m.text || "")))));
  for (const it of deliveries.items.values()) {
    if (it.sid !== sid || it.shown == null || it.dismissed) continue;
    const el = dlvBubbles.get(it.id);
    const n = normWords(it.shown);
    // (a cut message's history line carries its marker around the words: contained counts too)
    const inHistory = it.state !== "failed" && (said.has(n) || (n.length >= 8 && [...said].some((s) => s.includes(n))));
    // A bubble kept across the history load (drawn while it loaded) that the history now shows
    // too: the history's copy stays, in its place; never the same message twice.
    if (el?.isConnected && inHistory && (it.restored || it.state === "delivered")) {
      el.remove();
      dlvBubbles.delete(it.id);
      continue;
    }
    if (el?.isConnected || inHistory) continue;
    if (it.state === "delivered" && (it.restored || Date.now() - (it.settledAt || 0) > DELIVERED_REDRAW_MS)) continue;
    dlvBubbles.delete(it.id);
    paintDelivery(it, { redraw: it.state === "delivered" });
  }
}
function normWords(t) {
  return String(t || "").toLowerCase().replace(/[^\w\s]/g, " ").split(/\s+/).filter(Boolean).join(" ");
}

/** Boot: the messages the outbox kept through a reload go on (and show) by themselves. */
async function restoreDeliveries() {
  try {
    let recs = (await outbox.all()).filter((r) => r.msg);
    // A record the bridge already delivered (its delete never landed): forgotten
    // here, never drawn again as "not sent before the reload" under the history.
    const ask = recs.filter((r) => r.posted && r.mid && r.state !== "failed" && r.state !== "unknown");
    if (ask.length) {
      try {
        const got = (await api.delivery(ask.map((r) => r.mid)))?.items || {};
        const done = new Set(ask.filter((r) => got[r.mid]?.state === "delivered").map((r) => r.id));
        for (const id of done) outbox.del(id);
        if (done.size) clog("delivery-restore-skipped", { n: done.size });
        recs = recs.filter((r) => !done.has(r.id));
      } catch {}
    }
    const back = deliveries.restore(recs);
    if (back.length) clog("delivery-restored", { n: back.length, pending: back.filter((x) => x.state !== "failed").length });
  } catch (err) {
    clog("delivery-restore-failed", { err: String(err?.message || err) });
  }
}

let rosterSoonTimer = null;
function renderRosterSoon() {
  clearTimeout(rosterSoonTimer);
  rosterSoonTimer = setTimeout(() => renderRoster(), 150);
}

/** A small word on a session's row: a user message on its way, or a reply kept for the user. */
function rowMark(sid) {
  const p = deliveries.pending(sid);
  if (p.length) return p.some((x) => x.code) ? "message waiting" : "sending";
  if (deliveries.pending().length === 0 && [...deliveries.items.values()].some((x) => x.sid === sid && x.state === "failed" && !x.dismissed)) return "not sent";
  if (sid !== state.activeId && (state.sessionHeld[sid] || []).length && readStore.unreadHeld(sid, state.sessionHeld[sid])) return "reply for you";
  return "";
}

// A reply to the user's message in a session switched away from: a quiet second stream keeps it
// (shown as "X has something", marked unheard, never spoken over the open session) until
// that reply ends; back in the session, it is offered as usual (playSessionHeld).
const WATCH_MS = 20 * 60 * 1000;
function watchAway(sid) {
  const turns = new Set(awaitReply.get(sid) || []);
  const pend = deliveries.pending(sid);
  for (const it of pend) if (it.turnId) turns.add(it.turnId);
  if ((!turns.size && !pend.length) || watchers.has(sid) || !state.StreamClass) return;
  const w = { sid, turns, stream: null, timer: null };
  w.stream = new state.StreamClass(sid, (ev) => onAwayEvent(w, ev), () => {});
  w.timer = setTimeout(() => endWatch(sid), WATCH_MS);
  watchers.set(sid, w);
  clog("watch-away", { sid, turns: turns.size, pending: pend.length });
}
function endWatch(sid) {
  const w = watchers.get(sid);
  if (!w) return;
  watchers.delete(sid);
  clearTimeout(w.timer);
  try {
    w.stream?.close();
  } catch {}
}
function onAwayEvent(w, ev) {
  if (w.sid === state.activeId) return endWatch(w.sid); // back there: the main stream has it
  if (ev.type === "delivery") return void deliveries.apply(ev);
  if (ev.external || !ev.turn_id || !w.turns.has(ev.turn_id)) return;
  if (ev.type === "sentence") {
    notePhonemes(ev.text, ev.ph); // the Mac's word-to-sound step, for the phone's clip (phonetts.js)
    holdForSession(w.sid, ev.text, { turn_id: ev.turn_id, index: ev.index });
    receipts.unheard(w.sid, ev.turn_id, ev.index);
    renderRosterSoon();
  } else if (ev.type === "turn_end") {
    w.turns.delete(ev.turn_id);
    histWarm.poke(w.sid); // its reply is written: kept history brought up to date next round
    awaitReply.get(w.sid)?.delete(ev.turn_id);
    if (confirmTurns.delete(ev.turn_id) && !state.talkMuted) statusChime("typed", `turn:${ev.turn_id}`, { force: true }); // done
    if (!w.turns.size && !deliveries.pending(w.sid).length) endWatch(w.sid);
  }
}

// ---------- press and hold a session's row: talk to THAT session (rowhold.js) ----------
// On release it sends, with no voice response after the release: the message is delivered to
// the session and its reply plays once that session is actually opened. The mic button's hold with a target: capture on the
// press, the listening sound, the release tail, the pending bubble (in THAT session), the
// outbox. Its reply is never spoken over the open session: it is held for that session
// (watchAway), unheard, and the catch-up plays it when it is opened. Not confirm only: a
// confirm-only reply is never caught up. The row says Listening, Sending, Sent, then shows the
// usual "reply for you". On the open session's own row it is a confirm-only send.
let rowPress = null; // the press in progress on a row (bindRowHold); the roster waits for it
let rosterDeferred = false;
let pinDrag = null; // a pinned row being dragged by its number (bindPinDrag); the roster waits for it

/** The row's state for a held message: phase "listening" | "cancel" | "sending" | "sent" | null. */
function rowTalkSet(sid, phase = null, uid = null) {
  const prev = state.rowTalk;
  state.rowTalk = sid && phase ? { sid, phase, uid: uid || prev?.uid || null, t: Date.now() } : null;
  if (prev?.sid && prev.sid !== sid) paintRowTalkFor(prev.sid);
  if (sid) paintRowTalkFor(sid);
}

/** The words came to nothing (empty, noise, a failed transcription): the row lets go. */
function rowTalkSettle(uid) {
  const rt = state.rowTalk;
  if (rt?.uid === uid && rt.phase === "sending" && !deliveries.get(uid)) rowTalkSet(null);
}

function paintRowTalkFor(sid) {
  const b = [...document.querySelectorAll("#sessionList button.session")].find((x) => x.dataset.sid === sid);
  if (b) paintRowTalk(b, sid);
}

function paintRowTalk(b, sid) {
  let rt = state.rowTalk?.sid === sid ? state.rowTalk : null;
  // Sent: the tick stays until the row has its usual marker for the reply (or 10 min).
  if (rt?.phase === "sent" && (rowMark(sid) === "reply for you" || Date.now() - rt.t > 600000)) {
    state.rowTalk = rt = null;
  }
  b.dataset.talk = rt?.phase || "";
  let el = b.querySelector(":scope > .s-talk");
  if (!rt) return void el?.remove();
  if (!el) {
    el = document.createElement("div");
    el.className = "s-talk";
    el.setAttribute("role", "status");
    const top = b.querySelector(":scope > .s-top");
    if (top) top.after(el);
    else b.prepend(el);
  }
  el.textContent = ROW_TALK_TEXT[rt.phase] || "";
}

/** The words of a row's hold, to that session. */
async function sendRowTalk(sid, text, { uid = null, quiet = false } = {}) {
  const here = sid === state.activeId; // its own row, or opened while it was transcribed
  const bubble = here ? voiceBubble(uid, text) : (dropPendingVoice(uid), null);
  if (!here) {
    (state.relayQuiet ||= new Map()).set(sid, Date.now() + 30 * 60000); // its reply: no chime
    noteSent(sid); // the user's message there: its caught-up marker (the reply after it is caught up)
  }
  const r = await sendText(text, { uid, to: sid, bubble, shown: text, quiet: here && quiet });
  clog("row-hold-send", { outcome: r, here });
  if (r === "sent" && !here) watchAway(sid); // its reply is held for that session, unheard
  if (r !== "sent") rowTalkSet(null);
  return r;
}

/** Rows are drawn again often: one listener on the list, by session id. A press on a row
 * starts capture at once; a tap opens the session (its click), a scroll lets go of the
 * capture, a hold (HOLD_MIN_MS, still) talks to that row's session until release. */
function bindRowHold() {
  const ul = $("sessionList");
  const end = (e, lost) => {
    const p = rowPress;
    if (!p || e.pointerId !== p.id) return;
    rowPress = null;
    clearTimeout(p.timer);
    const kind = rowPressEnd({ moved: p.moved, confirmed: p.confirmed, armed: p.armed, lost });
    if (p.hinted || p.confirmed) state.rowHoldUntil = performance.now() + 800; // the click after it does not open the row
    if (p.confirmed && p.h && state.hold === p.h) {
      p.h.gesture = kind === "cancel" ? "cancel" : null;
      state.releaseAt = eventTime(e);
      clog("row-hold", { phase: kind === "cancel" ? "cancelled" : "sent", ms: Math.round(performance.now() - p.t0) });
      if (kind === "cancel") rowTalkSet(null);
      micRelease();
    } else if (p.h) dropRowCapture(p.h);
    if (rosterDeferred) {
      rosterDeferred = false;
      renderRoster();
    }
  };
  ul.addEventListener("pointerdown", (e) => {
    if ((e.button !== undefined && e.button > 0) || rowPress) return;
    const b = e.target.closest("button.session");
    if (!b || !b.dataset.sid) return;
    const sid = b.dataset.sid;
    const s = state.sessions.find((x) => x.session_id === sid);
    const block = rowTalkBlock(s, { attachable: s ? isAttachable(s) : false, why: s ? notAttachableText(s, "It") : "" });
    const p = (rowPress = { id: e.pointerId, sid, x0: e.clientX, y0: e.clientY, t0: performance.now(), confirmed: false, moved: false, armed: null, h: null, hinted: false });
    if (block) {
      // The hold does nothing on this row; a plain hint says why (a tap still does what it did).
      p.timer = setTimeout(() => rowPress === p && ((p.hinted = true), flash(block), clog("row-hold", { phase: "blocked" })), HOLD_MIN_MS);
      return;
    }
    state.pressAt = eventTime(e);
    micPress(null, null, { target: sid }); // capture from the press: the first word is kept
    p.h = state.hold?.target === sid && !state.hold.released ? state.hold : null;
    if (!p.h) return; // the mic has a hold of its own: this press is a tap or a scroll only
    p.timer = setTimeout(() => {
      if (rowPress !== p || p.moved || state.hold !== p.h) return;
      p.confirmed = true;
      confirmHold(p.h);
      rowTalkSet(sid, "listening", p.h.uid);
      clog("row-hold", { phase: "started" });
      try {
        window.Capacitor?.Plugins?.Haptics?.impact?.({ style: "MEDIUM" });
        navigator.vibrate?.(15);
      } catch {}
    }, HOLD_MIN_MS);
  });
  window.addEventListener("pointermove", (e) => {
    const p = rowPress;
    if (!p || e.pointerId !== p.id) return;
    const m = rowMove({ dx: e.clientX - p.x0, dy: e.clientY - p.y0, confirmed: p.confirmed });
    if (m === "scroll") {
      // A scroll, not a hold: the list moves, nothing is kept, the row opens nothing.
      p.moved = true;
      clearTimeout(p.timer);
      if (p.h) dropRowCapture(p.h);
      p.h = null;
      return;
    }
    if (!p.confirmed || !m) return;
    const armed = m === "cancel" ? "cancel" : null;
    if (armed === p.armed) return;
    p.armed = armed;
    rowTalkSet(p.sid, armed ? "cancel" : "listening");
  }, true);
  window.addEventListener("pointerup", (e) => end(e, false), true);
  window.addEventListener("pointercancel", (e) => end(e, true), true);
  // Once the hold began the list does not scroll under the finger.
  ul.addEventListener("touchmove", (e) => rowPress?.confirmed && e.cancelable && e.preventDefault(), { passive: false });
  ul.addEventListener("contextmenu", (e) => e.target.closest("button.session") && e.preventDefault());
  ul.addEventListener("click", (e) => {
    if (performance.now() < (state.rowHoldUntil || 0) && e.target.closest("button.session")) {
      e.stopPropagation();
      e.preventDefault();
    }
  }, true);
}

/** A row press that was a tap or a scroll: its capture goes, nothing is sent. */
function dropRowCapture(h) {
  if (state.hold !== h) return;
  clearTimeout(h.timer);
  clearTimeout(h.bargeTimer);
  h.released = h.cancelled = true;
  state.hold = null;
  if (!h.viaVad) {
    ptt.recording = false;
    Promise.allSettled([h.ready]).then(() => (!state.hold || state.hold.viaVad) && ptt.release().catch(() => {}));
  }
  syncSound();
  renderMic();
  renderStatus();
  renderCancel();
}

/** A message that went to a session other than the open one: say where. */
function sentElsewhereChip(sid, text) {
  const el = document.createElement("div");
  el.className = "line relay-chip";
  el.append(`“${String(text).slice(0, 120)}” `);
  const b = document.createElement("button");
  b.type = "button";
  b.className = "btn ghost small";
  b.textContent = `Sent to ${nameOf(sid)}`;
  b.addEventListener("click", () => selectSession(sid, { by: "chip" }));
  el.appendChild(b);
  placeItem(el);
  viewContent();
}

/** Returns "sent" (the outbox has it: posted, or kept and posted again until it goes), "dup",
 * "refused" or "failed" (a refusal: the words are kept with the reason). to: a session other
 * than the one on screen. durable: a cut-off recording (no attachments taken). bubble: the user's
 * bubble for it (the delivery state is drawn on it). sound: the sending ticks (interactive). */
async function sendText(text, { uid = null, chimed = false, to = null, durable = false, bubble = null, shown = undefined, sound = true, quiet = false, ack = false, said = null, typed = false } = {}) {
  trace.action("send", { chars: String(text || "").length });
  const id = to || state.activeId;
  const here = id === state.activeId;
  if (id) state.lastSentTo = id; // a Bluetooth button can talk to "the session I last spoke to"
  if (id) noteTalkedTo(id, "sent"); // and swap back to it (recentagents.js)
  // Replying to the newest reply means it was read.
  const lastReply = here ? [...document.querySelectorAll("#transcript .msg.assistant")].reverse().find((b) => msgText(b).trim() && !b.classList.contains("live")) : null;
  if (lastReply) markRead(lastReply, "replied");
  if (dupSend(uid, id, text)) {
    bubble?.remove();
    return "dup";
  }
  if (uid) {
    state.sentUids.add(uid);
    state.lastVoiceSend = { id, text, t: Date.now() };
  }
  const mid = uid || newUtteranceId();
  // The words are kept on the phone before any wait below (the stream reopening, receipts, the
  // attachments): a typed message lived only in memory until deliveries.add, so a page frozen or
  // killed in that moment lost it. Written as the message record ("posting", not yet posted):
  // a reload posts it; deliveries.add below replaces it under the same key.
  const shownNow = shown === undefined ? (bubble ? text : null) : shown;
  // The message's time is the one on its bubble (when it was sent or finished being said): a
  // redraw, the history and the order all use that one value (order.js).
  const bubbleAt = bubble ? atOf(bubble) : NaN;
  const createdAt = Number.isFinite(bubbleAt) ? bubbleAt : Date.now();
  sentTimes.note(id, shownNow ?? text, createdAt);
  outbox.put(deliveries.record({ id: mid, sid: id, text, shown: shownNow, utterance: uid, created: createdAt, order: said ?? undefined, state: "posting", posted: false,
    attempts: 0, sound, chimed, confirmOnly: confirmOnly.has(mid), kind: durable ? "cut" : uid ? "voice" : "typed" }));
  if (uid) outbox.del(uid); // the recording's record: the message record has the words now
  // The files in the tray go only with a typed Send (they belong to the draft; a voice message
  // never takes them), only for the session on screen, and they are taken now, before any wait,
  // so a switch meanwhile never sends another session's.
  const attsTaken = typed && !durable && here ? attachments.take() : null;
  // Sending, then thinking: the thinking sound of an earlier turn gives way to the sending ticks; it
  // comes back when the terminal has this message (onDelivered).
  if (here && sound) stopThinking("sending");
  if (sound && !quiet) sendSound.start(mid, { who: nameOf(id) });
  if (bubble) dlvBubbles.set(mid, bubble);
  if (here) {
    state.awaitingReply = true;
    turnSeq++;
    renderStatus();
  }
  // Contract order: select -> attach -> WS open -> send, so no event of this turn is missed.
  try {
    await state.selecting;
  } catch {}
  if (here) await state.stream?.whenOpen?.(3000);
  // The newest reply on screen now, with the app in front, was shown: the bridge flags
  // a reply to the session only when it was neither heard nor shown.
  const shownReply = here ? lastReplyShown() : null;
  if (shownReply) receipts.seen(id, shownReply, true);
  try {
    await receipts.flush();
  } catch {}
  let atts = [];
  if (attsTaken) {
    try {
      atts = await attsTaken;
    } catch {}
  }
  clog("send", { chars: text.length, attachments: atts.length, path: micPath() });
  releaseNativeHold("send"); // typed or spoken, its reply must be heard
  onTouchApp(); // a send (typed or spoken) is using the app
  const sentAt = Date.now(); // the relay can announce the turn before the POST returns
  const lr = latFor(uid);
  if (lr) {
    lr.post0 = performance.now();
    lr.mid = mid;
    latRecs.set("mid:" + mid, lr);
    if (lr.lastVoiceAtDate) lr.lastVoiceToPostMs = sentAt - lr.lastVoiceAtDate;
  }
  if (quiet) {
    // Confirm only (hold, swipe sideways): its reply is shown, not spoken; a done cue when it ends.
    markConfirmOnly(mid);
    clog("send-quiet", { id: mid });
    // Every silent send sounds the same at its send: a soft "shh" (cues.js shush), in place of
    // the sending chime. The done tone when its turn ends stays as it was.
    if (sound) {
      sendSound.stop(mid);
      statusChime("shh", mid);
    }
  }
  const r = await deliveries.add({
    // order: when it was said (a recording kept while out of reach), so messages reach the
    // session in the order they were said (delivery.js).
    id: mid, sid: id, text, utterance: uid, atts: atts.map((a) => a.path), created: createdAt, sentAt, order: said ?? undefined,
    shown: shown === undefined ? (bubble ? text : null) : shown, sound, chimed, confirmOnly: confirmOnly.has(mid),
    soundSince: sendSound.keys.get(mid)?.since ?? sentAt, kind: durable ? "cut" : uid ? "voice" : "typed",
    ack: ack || undefined, // a quiet wake: "Received." when delivered (onDelivered)
  });
  if (uid) outbox.del(uid); // the recording's own record: the message record ("msg:" + id) has the words now
  if (r.outcome === "refused") {
    if (here) {
      state.awaitingReply = false;
      renderStatus();
    }
    // It did not go out: a resend of the same words must not be blocked as a repeat.
    if (uid) state.sentUids.delete(uid);
    if (uid && state.lastVoiceSend?.id === id && state.lastVoiceSend.text === text) state.lastVoiceSend = null;
    clog("send-refused", { status: r.err?.status ?? null, err: String(r.err?.message || r.err).slice(0, 200) });
    return durable ? "refused" : "failed";
  }
  if (lr && r.res) latSent(lr, r.res.turn_id);
  if (r.outcome === "pending") {
    clog("send-kept", { cause: deliveries.get(mid)?.cause || null }); // offline, updating: it goes on by itself
    if (deliveries.get(mid)?.cause === "offline") setOffline(true);
  }
  if (uid) state.lastVoiceSendAt = Date.now();
  // The headset left and speech is held: a dictated message sent ends the hold, typed text
  // never does (routewatch.js rule 3b).
  if (clearsRouteHold({ uid, typed, text, outcome: r.outcome })) routeWatch.voiceSent(said ?? createdAt);
  state.handsFreeSentAt = Date.now(); // hands-free lapses only after 3 min with nothing sent
  if (here && deliveries.get(mid)?.legacy) state.stream?.notifySend(text, deliveries.get(mid)?.turnId); // an old bridge (and the mock) answers now, with the send's turn id
  return "sent";
}

/** Resolves to the new sid once a rebound for `sid` is known (or already is), else null. */
async function waitRebound(sid, ms) {
  const t0 = Date.now();
  await loadSessions({ quiet: true });
  for (;;) {
    const n = resolveSid(Object.fromEntries(Object.values(state.rebound).map((r) => [r.old, r.nw])), sid);
    if (n !== sid) return n;
    if (Date.now() - t0 > ms) return null;
    await new Promise((r) => setTimeout(r, 100));
  }
}

let rosterTimer = null;
function refreshRosterQuiet() {
  clearTimeout(rosterTimer);
  rosterTimer = setTimeout(() => loadSessions({ quiet: true }), 300);
}

/** The bridge moved a session to a new id (/clear in its pane). Carry everything keyed
 * by the old id over, follow it if it is the open one, keep the transcript. */
function onRebound(ev, { reload = false } = {}) {
  const old = ev.old_session_id;
  const nw = ev.session_id;
  if (!old || !nw || old === nw) return;
  state.rebound[old] = { old, nw, at: Date.now() };
  readStore.rename(old, nw);
  heardStore.rename(old, nw);
  migrateSidKeys(prefs, old, nw); // drafts too
  if (attachBy.has(old) && !attachBy.has(nw)) attachBy.set(nw, attachBy.get(old));
  attachBy.delete(old);
  if (state.sessionHeld[old] || state.sessionHeld[nw]) state.sessionHeld = prefs.get("sessionHeld", {});
  if (state.voiceBy[old] && !state.voiceBy[nw]) {
    const v = state.voiceBy[old];
    state.voiceBy[nw] = v;
    api.getVoice(nw).then((r) => (r && r.voice) || api.setVoice(nw, v.voice, v.speed)).catch(() => {});
  }
  delete state.voiceBy[old];
  if (state.pendingResend?.id === old) state.pendingResend.id = nw;
  if (state.activeId === old) {
    state.activeId = nw;
    prefs.set("activeId", nw);
    state.stream?.close();
    openStream(nw);
    loadContext(nw); // the usage sheet and pill follow the new id
    if (reload) {
      loadTranscript(nw);
      loadVoiceFor(nw);
    }
    addLine(ev.message || REBOUND_MESSAGE); // a quiet line, not an error
  }
  loadSessions({ quiet: true });
  renderStatus();
}

/** Open the live stream for the active session (listening continues; the transcript stays). */
function openStream(id) {
  const stream = new state.StreamClass(id, (ev) => onStreamEvent(ev, stream), onStreamStatus);
  stream.onAlive = () => state.stream === stream && linkAlive("ws"); // any message: the Mac is reachable
  state.stream = stream;
  return stream;
}

// "speak faster", "normal speed", "use voice nova": changes this session's voice or
// speed (saved on the bridge), confirms in the new voice, sends nothing to the session.
async function handleVoiceCommand(vc, heard) {
  const id = state.activeId;
  if (vc.kind === "micoff") {
    // "mic off" / "voice off": mute, the one off (there is no separate mic off). Mute
    // turns the mic and the voice off together; the button and the banner say so.
    setTalkMuted(true, "voice command: mic off");
    flash(muteLabel(true));
    return;
  }
  if (vc.kind === "handsfree") {
    if (!state.standby && !state.voiceOff) return cues.chime("handsfree_on", { force: true }); // already: its cue again, no words
    return enterHandsFree("voice command"); // the wake cue and "Hands-free on."
  }
  if (vc.kind === "idle") {
    // "standby", "stop hands-free": Waiting for Hey, never Mic off (the app is never deaf
    // until touched).
    if (!state.standby && !state.voiceOff) return leaveHandsFree("voice command"); // the closing cue
    if (state.voiceOff) await voiceOn("voice command");
    flash("Waiting for Hey");
    return cues.chime("listen_start", { force: true }); // listening for Hey: the cue, no words
  }
  if (vc.kind === "driving") {
    // "driving mode on" / "off": the setting only, nothing is sent to any agent. A hand set: it
    // stands until the motion detector's next change (bridge driving.py).
    setDriving(vc.on, "voice command");
    const msg = vc.on ? "Driving mode on." : "Driving mode off.";
    flash(msg.replace(/\.$/, ""));
    return speakSystem(msg, { force: true }, id);
  }
  if (vc.kind === "usage") {
    const q = (await loadQuota()) || state.quota;
    flash(q ? `Usage: ${pillText(q)}` : "Usage is not available", FLASH_ASK_MS);
    return speakSystem(spokenUsage(q), { force: true }, id);
  }
  if (vc.kind === "sort") {
    setRosterSort(vc.by);
    flash(`Sorted by ${SORTS[vc.by].toLowerCase()}`);
    return speakSystem(`Sorted by ${SORTS[vc.by].toLowerCase()}.`, { force: true }, id);
  }
  if (vc.kind === "pin") {
    const hit = matchSession(vc.name, state.sessions); // found (appVoiceCommand checked)
    const name = displayName(hit.session);
    setPinned(hit.session.session_id, vc.on);
    const msg = `${name} ${vc.on ? "pinned to the top" : "unpinned"}.`;
    flash(msg.replace(/\.$/, ""));
    return speakSystem(msg, { force: true }, id);
  }
  if (vc.kind === "replay") {
    const all = [...document.querySelectorAll("#transcript .msg.assistant")].filter((e) => !e.classList.contains("live") || e.textContent.trim());
    const last = all[all.length - 1];
    if (!last) return speakSystem("Nothing to repeat.", { force: true }, id);
    if (vc.what === "sentence") {
      const t = msgText(last);
      const s = splitSentences(t);
      return readFrom(last, s.length ? s[s.length - 1].start : 0, { single: true });
    }
    let first = last; // start of the last reply: back to the message after the user's last one
    for (let p = last.previousElementSibling; p; p = p.previousElementSibling) {
      if (p.classList.contains("msg") && p.classList.contains("user")) break;
      if (p.classList.contains("msg") && p.classList.contains("assistant")) first = p;
    }
    return readFrom(first, 0);
  }
  if (!id && (vc.kind === "mute" || vc.kind === "pause")) {
    if (vc.kind === "mute") setTalkMuted(vc.on, "command");
    else setPause(vc.value ?? clampPause(state.pauseSec) + vc.delta);
    flash(vc.kind === "mute" ? muteLabel(vc.on) : `Send pause ${state.pauseSec} s`);
    return;
  }
  if (!id) {
    speakSystem("Pick a session first.");
    return;
  }
  if (vc.kind === "mute") {
    setTalkMuted(vc.on, "command");
    if (!vc.on) speakSystem("Mic and voice are on.", {}, id);
    flash(muteLabel(vc.on));
    return;
  }
  if (vc.kind === "pause") {
    const before = clampPause(state.pauseSec);
    setPause(vc.value ?? before + vc.delta);
    const edge = state.pauseSec === before && vc.delta ? (vc.delta > 0 ? " Longest." : " Shortest.") : "";
    queue.flush();
    speakSystem(`Sends after ${state.pauseSec} seconds.${edge}`, {}, id);
    flash(`Send pause ${state.pauseSec} s`);
    return;
  }
  const cur = voiceFor(id);
  queue.flush();
  if (vc.kind === "speed") {
    const speed = Math.round(clampSpeed(vc.value ?? cur.speed + vc.delta) * 100) / 100;
    updateVoice({ speed });
    renderVoicePanel();
    const edge = speed === cur.speed && vc.delta ? (vc.delta > 0 ? " That is the fastest." : " That is the slowest.") : "";
    speak(`Speed ${fmtSpeed(speed).replace("x", "")}.${edge}`, id);
    flash(`Speed ${fmtSpeed(speed)}`);
    return;
  }
  const voice = matchVoice(vc.name, state.voices.map((v) => v.id));
  if (!voice) {
    speakSystem(`No voice called ${vc.name}.`, {}, id);
    addLine(`No voice matches "${vc.name}".`, "error");
    return;
  }
  updateVoice({ voice });
  renderVoicePanel();
  speak(`This is ${voiceLabel(voice)}.`, id);
  flash(`Voice: ${voiceLabel(voice)}`);
}

// Speak a short sample in the active session's voice and speed. A new preview cancels
// the one playing (and anything queued); delayMs debounces slider drags.
let previewTimer = null;
function previewVoice(delayMs = 0, { live = false } = {}) {
  clearTimeout(previewTimer);
  previewTimer = setTimeout(() => {
    const id = state.activeId;
    if (!id) return;
    const v = voiceFor(id);
    if (live && queue.isActive) {
      // A reply is playing: no sample. The sentences still to come are fetched again in the
      // new voice and speed; the one playing, the position and the highlight stay.
      queue.refreshUpcoming({ voice: v.voice, speed: v.speed }, (it) => !it.meta?.sysVoice && (it.meta?.sid == null || it.meta.sid === id));
      clog("voice-live", { voice: v.voice, speed: v.speed });
      return;
    }
    queue.flush();
    speak(`Hi ${userName()}, this is ${voiceLabel(v.voice)}.`, id, { force: true, preview: true });
  }, delayMs);
}

function fmtSpeed(v) {
  return `${Number(v).toFixed(2).replace(/0$/, "")}x`;
}

async function handleSwitch(target, heard) {
  // The utterance that held the command is never sent to any session.
  const list = matchSessions(target, state.sessions);
  if (!list.length) {
    speakSystem(`No session called ${target}.`);
    addLine(`No session matches "${target}".`, "error");
    return;
  }
  const [top, second] = list;
  if (second && top.score < 1 && top.score - second.score < 0.08) {
    // Too close to call: offer the top two and wait for the answer (next utterance).
    const options = [top.session, second.session];
    state.pendingSwitch = { options, t: Date.now() };
    const a = displayName(options[0]);
    const b = displayName(options[1]);
    speakSystem(`${a} or ${b}?`); // pickOption takes a name or a number
    flash(`Which one? 1: ${a}, 2: ${b}`, FLASH_ASK_MS);
    return;
  }
  return switchTo(top.session, "voice");
}

/** Switch with the "Connected to" line on screen. by: "voice" (a spoken command: the name is
 * said, blindname.js), "agent" (an agent put the user on the line, agentswitch.js: the name is said,
 * its waiting replies are not played) or a sighted reason ("chip", "banner": silent). */
async function switchTo(s, by = "voice", { opening = false } = {}) {
  trace.action("session-switch", { to: s?.session_id, by });
  const name = displayName(s);
  if (!isAttachable(s)) {
    const why = notAttachableText(s, name);
    speakSystem(why);
    addLine(why, "error");
    return;
  }
  const plays = arrivalPlaysHeld(by); // not after an agent's switch: its replies keep their place
  // opening: a live handoff's prepared opening says who it is right after (no name line)
  const replyComing = opening || (plays && heldWillSpeak(s.session_id));
  await selectSession(s.session_id, { offerHeld: false, by, announce: false });
  queue.flush();
  announceAgent(s, by, { replyComing }); // blind only; in that session's own voice (voiceFor)
  if (plays) playSessionHeld(s.session_id);
  flash(`Connected to ${name}${s.machine ? ` on ${machineLabel(s)}` : ""}`);
}

// ---------- stream events ----------
function onStreamEvent(ev, stream) {
  if (stream !== state.stream) return; // stale stream
  if (ev.type === "delta" || ev.type === "sentence") replyStreamAt = Date.now(); // a reply in progress (blockedTick)
  if (ev.external) return onExternalEvent(ev);
  switch (ev.type) {
    case "user_message": {
      // The user (or a channel, a router, background work) talking to this session elsewhere.
      addMessage("user", ev.text, ev.ts, null, { source: ev.source });
      break;
    }
    case "compaction": // Claude Code compacted the context: a collapsed note, never spoken
      addCompaction(ev, compactingRow.pending());
      break;
    case "status": // relay: waiting | queued | thinking
      state.relayStatus = ev.state;
      state.awaitingReply = true;
      turnSeq++;
      // With delivery truth the bubble says why it waits (and it is said once); an old bridge only has this note.
      if (ev.state === "waiting" && !deliveries.lifecycle) flash(`Waiting for the terminal: ${ev.reason || "busy"}`); // the pill keeps "waiting for the terminal"
      break;
    case "delivery": // where one of the user's messages is (bridge delivery.py): queued, typing, delivered, failed
      deliveries.apply(ev);
      break;
    case "turn_open": // connected mid-turn: what was missed of it (web W2)
      restoreOpenTurn(ev, stream);
      break;
    case "reload_now":
      reloadNow("bridge");
      break;
    case "remote_button": // a Flic (HTTP) button press for this device (remotebutton.js)
      remoteButtons?.onEvent(ev);
      break;
    case "switch_session": // an agent put the user on the line with another session (agentswitch.js)
      agentSwitch?.onEvent(ev);
      break;
    case "handoff": // the live handoff now, or none (bridge livehandoff.py)
      noteHandoff(ev.active, ev.resumable);
      break;
    case "handoff_ready": // an agent's prepared opening: fetch its clip now (livehandoff.js)
      prefetchOpening(ev.session_id, ev.opening);
      break;
    case "places_changed": // a place was added, moved or removed: the phone re-syncs its regions (places.js)
    case "places_here": // an agent asked for one fix to save as a place
      places?.onEvent(ev);
      break;
    case "settings_changed": // an agent, a Shortcut or another device changed a setting: take it now
      settingsSync.sync();
      // The shell's own settings (link.js: the Connection switch and route) follow it too.
      window.dispatchEvent(new CustomEvent("ao-settings-changed", { detail: { keys: Array.isArray(ev.keys) ? ev.keys : [] } }));
      break;
    case "phone_alert": // a fleet alert of priority 2 or 3: a silent pop-up (phonealerts.js)
      phoneAlerts?.onEvent(ev);
      break;
    case "approval": // a fleet approval request, or its end (approvals.js)
    case "approval_resolved":
      approvals?.onEvent(ev);
      break;
    case "pane_prompt": // a terminal prompt was answered or cleared somewhere (needsyou.js)
    case "restart": // a session restart asked from the app: waiting, restarting, how it ended
      needsYou?.onEvent(ev);
      break;
    case "rebound":
      onRebound(ev);
      break;
    case "roster_changed":
      refreshRosterQuiet();
      break;
    case "voice_changed": // an agent or another device set a session's voice (voicesync.js)
      voicesTookEffect(applyVoiceEvent(state.voiceBy, ev, { editedAt: voiceEdits.at, clamp: clampSpeed }));
      refreshRosterQuiet(); // sessions in the same folder share it
      break;
    case "restarting":
      state.restartingAt = Date.now();
      setUpdating(true);
      announceUpdating("bridge restart");
      // A drain without a restart (a cancelled deploy): do not leave the pill up.
      setTimeout(() => !state.disconnected && setUpdating(false), 20000);
      break;
    case "typed": // relay: the text landed in the terminal
      latTyped(ev.turn_id);
      state.typedTurns.add(ev.turn_id);
      if (!deliveries.lifecycle) cues.chime("typed"); // with delivery truth the delivered tick already said it
      noteAnswerTurn(ev.turn_id);
      flash(ev.busy ? "Typed; runs after the current turn" : "Typed into the terminal");
      break;
    case "turn_start":
      if (state.bgArmed) bgLink?.forward(ev);
      noteAnswerTurn(ev.turn_id);
      state.relayStatus = null;
      state.currentTurn = ev.turn_id;
      state.awaitingReply = true; // no bubble yet: it comes with the first words (W25); the pill says thinking
      turnSeq++;
      break;
    case "delta":
      noteAnswerTurn(ev.turn_id);
      if (ev.turn_id) state.currentTurn = ev.turn_id;
      state.awaitingReply = true;
      noteBg(ev);
      if (ev.text) appendLive(ev.turn_id, ev.text);
      viewContent();
      break;
    case "quiet_sentence": // a quiet reply's sentence (background.js): kept for its play button, never spoken
      (state.turnSentences[ev.turn_id] ||= [])[ev.index] = ev.text;
      notePhonemes(ev.text, ev.ph);
      noteBg(ev);
      if (answersLatest(ev.turn_id)) stopThinking("quiet");
      break;
    case "sentence":
      (state.turnSentences[ev.turn_id] ||= [])[ev.index] = ev.text;
      notePhonemes(ev.text, ev.ph); // the Mac's word-to-sound step, for the phone's clip (phonetts.js)
      noteBg(ev);
      if (state.bgArmed) bgLink?.forward(ev);
      noteAnswerTurn(ev.turn_id);
      if (isQuietTurn(ev.turn_id)) { // a confirm-only send: shown, not spoken; the done cue says it
        receipts.unheard(state.activeId, ev.turn_id, ev.index);
        break;
      }
      if (state.talkMuted && answersLatest(ev.turn_id)) stopThinking("muted"); // here, not spoken
      if (muteKeepsSentence(state.muteHold, ev.turn_id, state.talkMuted)) {
        // The reply mute paused: this sentence waits with it and joins it at unmute (unmuteHold).
        state.muteHold.more.push({ text: ev.text, meta: { turn_id: ev.turn_id, index: ev.index, sid: state.activeId } });
        break;
      }
      if (state.mutedTurns.has(ev.turn_id)) receipts.unheard(state.activeId, ev.turn_id, ev.index); // barged in on this turn
      else if (!state.talkMuted && keepForResume(ev)) break;
      else if (holdingBack() && !state.talkMuted) {
        state.held.push({ text: ev.text, sid: state.activeId, meta: { turn_id: ev.turn_id, index: ev.index, at: Date.now(), whileTalking: true } });
        if (answersLatest(ev.turn_id)) stopThinking("held"); // here; it plays when the talking is done
      } else {
        speak(ev.text, state.activeId, { turn_id: ev.turn_id, index: ev.index, lead: liveLead(ev.turn_id) });
      }
      break;
    case "tool":
      noteActivity(ev.turn_id, ev.name);
      break;
    case "images": { // after turn_end: the images the turn made or showed, in its reply bubble (images.js)
      attachImages(bubbleForTurn($("transcript"), ev.turn_id), ev.images, { copy: copyFromTap });
      viewContent();
      break;
    }
    case "turn_end": {
      if (state.bgArmed) bgLink?.forward(ev);
      awaitReply.get(state.activeId)?.delete(ev.turn_id);
      const quietDone = isQuietTurn(ev.turn_id);
      if (quietDone) {
        // A confirm-only send: its reply was shown, not spoken; one short done cue.
        confirmTurns.delete(ev.turn_id);
        stopThinking("confirm");
        clog("quiet-reply-done", { turn: ev.turn_id });
        if (!state.talkMuted) statusChime("typed", `turn:${ev.turn_id}`, { force: true });
      }
      noteBg(ev);
      // The user's turn ended: with prose, its first sentence already stopped the thinking sound (or is
      // about to); without any, there is nothing more to wait for.
      if (!state.bgArmed && !ev.quiet) pineWatch.turnEnded(npTitle(), ev.text); // waiting on the user's message: the watch buzzes (away: the app's BgVoice says it)
      if (answersLatest(ev.turn_id) && !(state.turnSentences[ev.turn_id] || []).length) stopThinking("no-reply");
      endActivity(ev.turn_id);
      const rest = endLive(ev.turn_id, ev.text); // only what is not in an earlier bubble of it (turnsplit.js)
      const el = rest ? liveBubble(ev.turn_id) : liveBubbles[ev.turn_id ?? "_"];
      if (el) {
        if (rest) setBubbleText(el, rest);
        if (msgText(el).trim()) decorateAssistant(el, rest || msgText(el));
        if (rest) refreshSpeaking(el);
      }
      receipts.seen(state.activeId, ev.turn_id, bubbleVisible(ev.turn_id)); // on screen when it landed?
      if (el) {
        stampTime(el, atOf(el)); // its time (when its first words came), the one it sorts by
        el.classList.remove("live");
        if (!msgText(el).trim()) el.remove();
        else {
          absorbHistory(el);
          if (el.dataset.bg === "1") collapseQuiet(); // a quiet reply (marked [quiet]): folded, never unheard
          else if (quietDone) {
            // Confirm only: the reply waits, outlined as unheard; its play button reads it.
            markUnplayed(el, true);
            syncHeard(el);
          } else if (el.dataset.missed) syncHeard(el); // a sentence never sounded (its audio failed): outlined to replay
        }
      }
      delete liveBubbles[ev.turn_id ?? "_"];
      noteTurnEnded(ev.turn_id);
      state.awaitingReply = false;
      state.currentTurn = null;
      if (state.tempSpeed != null) maybeEndTempSpeed(); // spoken already: the reply is over
      state.relayStatus = null;
      setTimeout(() => loadContext(), 400); // the transcript has this turn's usage now
      break;
    }
    case "error":
      stopThinking("error");
      endActivity();
      pineWatch.failed(npTitle());
      if (friendlyError(ev.message, { rebound: state.rebound, sid: state.activeId }) !== String(ev.message)) {
        addLine(REBOUND_MESSAGE); // replaced, not broken: the rebound follows
      } else addLine(ev.plain ? String(ev.message) : `Session error: ${ev.message}`, "error");
      noteTurnEnded(null);
      state.awaitingReply = false;
      break;
    case "interrupted": // Escape at the Mac, or Stop on any device: that turn is over
      noteTurnEnded(ev.turn_id || null);
      break;
    case "stopped": // a Stop from another device or an agent (this page's own says it itself)
      if (!stopping.has(state.activeId)) flash(ev.by && String(ev.by).startsWith("agent:") ? `Stopped by ${String(ev.by).slice(6)}` : "Stopped");
      break;
    case "detached":
      stopThinking("detached");
      endActivity();
      flash("Session released; it reattaches on your next message", FLASH_ASK_MS);
      noteTurnEnded(null);
      state.awaitingReply = false;
      break;
  }
  renderStatus();
}

// ---------- a turn already running when the stream connects (web W2) ----------
// Back in a session whose turn is still running (a switch, a reload, a reconnect), the
// bridge opens the stream with `turn_open`: the turn id, its relay status, tools and text
// so far. The reply is shown where it stands and the pill says "thinking", not "idle".
function restoreOpenTurn(ev, stream) {
  if (!ev.turn_id) return;
  noteBg(ev); // a quiet turn (background.js): its bubble stays hidden and folds at its end
  // A turn only the transcript follower holds (an interrupted turn may never be closed
  // there) is trusted only while the roster says the session is working.
  if ((ev.external || ev.follow) && !rosterWorking()) return;
  const had = Boolean(liveBubbles[ev.turn_id]?.isConnected || activities[ev.turn_id]?.el.isConnected);
  clog("turn-open", { turn: ev.turn_id, chars: (ev.text || "").length, tools: (ev.tools || []).length, external: Boolean(ev.external), had });
  if (ev.external) {
    if (!had) onExternalEvent({ type: "turn_start", turn_id: ev.turn_id, source: ev.source, origin: ev.origin, followup: false, quiet: ev.quiet, attention: ev.attention });
  } else {
    noteAnswerTurn(ev.turn_id);
    state.openTurn = { sid: state.activeId, turnId: ev.turn_id };
    state.currentTurn = ev.turn_id;
    state.awaitingReply = true;
    state.relayStatus = ev.status === "waiting" || ev.status === "queued" ? ev.status : null;
  }
  // Tools first: the activity line sits under the reply, and the bubble is made above it.
  if (!had && !ev.external) for (const name of ev.tools || []) onStreamEvent({ type: "tool", turn_id: ev.turn_id, name }, stream);
  liveRaw[ev.turn_id] = ev.text || "";
  const text = restAfter(liveShown[ev.turn_id], ev.text || "");
  if (!text) return; // no words yet: no bubble (W25)
  const el = liveBubble(ev.turn_id);
  const now = msgText(el);
  if (text !== now) setLiveText(el, text, text.startsWith(now) ? text.slice(now.length) : null); // rendered, with its play button
  absorbHistory(el);
  viewContent();
}

/** A turn of the open session ended here: the roster's "working" from before it is stale. */
function noteTurnEnded(turnId) {
  if (state.activeId) state.turnEndAt[state.activeId] = Date.now();
  if (!turnId || state.openTurn?.turnId === turnId) state.openTurn = null;
}

// ---------- Stop task: the stop button beside the pill (stoptask.js; bridge app/stoptask.py) ----------
// One tap stops the open session's current turn (one Escape at its terminal, or the SDK's
// interrupt), no confirm and nothing over the screen; the pill then says "Stopped" or the plain
// reason it could not (a question on screen, nothing running). The session menu and a mapped
// button ("Stop the agent's task") do the same for their session.
const stopping = new Set(); // session ids with a stop on its way
let turnSeq = 0; // a new turn (or a send) on the open session: a stop then leaves its wait alone
let stopSaidUntil = 0; // the pill says how a stop went until then: the button and the playback bar step aside so the words fit
function renderStopTask(pill = computeState()) {
  const b = $("stopTaskBtn");
  if (!b) return;
  const sid = state.activeId;
  const busy = Boolean(sid && stopping.has(sid));
  const show = busy || (Date.now() >= stopSaidUntil && showStop({ pill, working: rosterWorking(), offline: state.offline, hasSession: Boolean(sid) }));
  if (b.hidden === !show && b.classList.contains("busy") === busy) return;
  b.hidden = !show;
  b.classList.toggle("busy", busy);
  b.disabled = busy;
  b.setAttribute("aria-label", busy ? "Stopping the agent's task" : "Stop the agent's task");
}

async function stopTask(sid = state.activeId, via = "pill") {
  if (!sid) return void flash("No session open");
  if (stopping.has(sid)) return;
  stopping.add(sid);
  const seq = turnSeq;
  const here = sid === state.activeId;
  if (here) flash("Stopping", 20000);
  renderStopTask();
  clog("stop-task", { via, sid });
  let r;
  try {
    r = stopResult(await api.stopTask(sid));
  } catch (err) {
    r = stopResult(null, err);
    clog("stop-task-refused", { via, status: err?.status ?? null, code: err?.body?.code || null });
  } finally {
    stopping.delete(sid);
  }
  clog("stop-task-done", { via, stopped: r.stopped, said: r.text });
  if (r.stopped) {
    if (sid === state.activeId) {
      stopThinking("stopped");
      noteTurnEnded(null); // the roster's "working" from before is stale; a queued message starts its own turn
      if (stopEndsWait(r.stopped, seq, turnSeq)) {
        // The reply it was waiting for will not come (an interrupt before its first words sends
        // no turn_end at all): no "Thinking" after "Stopped".
        state.awaitingReply = false;
        state.relayStatus = null;
      }
    }
  }
  // Here: the pill's few words (its row is shared with the playback bar and never grows), the
  // bridge's sentence as their tooltip. Another session (its menu, a button): a toast naming it.
  if (sid === state.activeId) {
    const ms = r.long ? FLASH_ASK_MS : FLASH_MS;
    stopSaidUntil = Date.now() + ms;
    const row = $("status").parentElement;
    row.classList.add("stop-said"); // the playback bar (absolute: nothing moves) steps aside for the words
    setTimeout(() => {
      if (Date.now() >= stopSaidUntil) row.classList.remove("stop-said");
      renderStopTask();
    }, ms + 50);
    flash(r.text, ms, { title: r.full });
  }
  else window.fvToast?.(`${nameOf(sid)}: ${r.full}`, r.stopped ? "info" : undefined);
  renderStatus();
}

/** The roster says the session is working on a turn, and no turn of it ended here since
 * that roster was asked for. */
function rosterWorking(id = state.activeId) {
  const s = id && state.sessions.find((x) => x.session_id === id);
  if (!s || s.state !== "working") return false;
  return !((state.turnEndAt[id] || 0) > state.rosterAt);
}

/** The history loaded while a turn was running already holds its finished blocks; the live
 * bubble holds them too. Drop those history copies (in order, back from the live bubble,
 * never past the user's message or the start of this turn's text). */
function absorbHistory(el) {
  const norm = (t) => String(t || "").replace(/\s+/g, " ").trim();
  const full = norm(msgText(el));
  let end = full.length;
  for (let p = el.previousElementSibling; p && end > 0; ) {
    const prev = p.previousElementSibling;
    if (p.classList.contains("msg")) {
      if (p.classList.contains("user")) break;
      if (p.classList.contains("assistant") && !p.classList.contains("live")) {
        if (p.dataset.turnId) break; // a reply shown live here: never history of this turn
        const t = norm(msgText(p));
        const at = t ? full.lastIndexOf(t, end - t.length) : -1;
        if (at < 0) break;
        p.remove();
        end = at;
      }
    }
    p = prev;
  }
}

// ---------- turns from other sources (remote control, terminal, channels, routing) ----------
function tagSource(el, source) {
  if (!el || !source) return;
  const t = document.createElement("span");
  t.className = "src-tag";
  t.textContent = source;
  const head = el.querySelector(":scope > .who") || el.querySelector(":scope > .replay-rail");
  if (head) head.after(t);
  else el.prepend(t);
}

// ---------- replies to turns the user did not start (routine.js) ----------
const originQuiet = new Map(); // live turn id -> origin ("agent" | "routine")
// fleetvoice.routineUnheard = "off": every quiet reply is fully quiet again (61d7bd3).
setRoutineUnheard(routineUnheardFrom((() => { try { return localStorage.getItem("fleetvoice.routineUnheard"); } catch { return null; } })()));

/** A quiet reply that is never unheard or unread: a no-op, inside a collapsed run, or any
 * quiet reply with the override off. A real one is unheard like the user's own (never spoken by itself). */
function silentEl(el) {
  if (el?.dataset?.bg === "1") return true; // a quiet background reply (background.js): never unheard or unread
  return silentQuiet(el?.dataset.origin, msgText(el), Boolean(el?.closest(".quiet-run-body")));
}

/** A no-op reply to a turn the user did not start: quiet look, a small "routine" tag, never unread. */
function markQuiet(el, origin) {
  el.dataset.origin = origin;
  el.classList.add("quiet");
  el.classList.remove("unplayed", "unheard");
  const tag = el.querySelector(":scope > .src-tag");
  if (tag) tag.textContent = quietTag(origin);
  else tagSource(el, quietTag(origin));
}

/** A real reply to a turn the user did not start: a normal bubble with a small origin tag. */
function markOrigin(el, origin) {
  el.dataset.origin = origin;
  if (!el.querySelector(":scope > .src-tag")) tagSource(el, originTag(origin));
}

/** Drawn as what it is: quiet when a no-op (or in a collapsed run), else a normal bubble. */
function drawOrigin(el, origin, text = msgText(el)) {
  if (quietLook(origin, text, Boolean(el.closest(".quiet-run-body")))) markQuiet(el, origin);
  else markOrigin(el, origin);
}

/** Consecutive identical short quiet replies become one line ("silent · 7 times · 10:35 AM")
 * that opens to show them; and the quiet count of the longer ones not yet read. Rebuilt
 * from the bubbles each time (history load, a quiet turn ending), so live and history agree. */
function collapseQuiet() {
  const t = $("transcript");
  if (!t) return;
  t.querySelector(":scope > .quiet-count")?.remove();
  const open = new Set();
  collapseQuiet.busy = true;
  for (const w of t.querySelectorAll(":scope > .quiet-run")) {
    const body = w.querySelector(".quiet-run-body");
    const inner = body ? [...body.children] : [];
    if (body && !body.hidden) for (const b of inner) open.add(b);
    w.remove();
    for (const b of inner) placeItem(b); // each back where its time puts it (order.js)
  }
  collapseQuiet.busy = false;
  const kids = [...t.children];
  const reply = (el) => el.classList.contains("msg") && el.classList.contains("assistant") && !el.classList.contains("live");
  // Quiet background replies (background.js) and the fleet prompts between them: one line each run.
  const bgItems = kids.map((el) => ({ bg: reply(el) && el.dataset.bg === "1" && Boolean(msgText(el).trim()), prompt: el.dataset.fleet === "1" }));
  const inBg = new Set();
  for (const [a, b] of bgRuns(bgItems)) {
    const run = kids.slice(a, b + 1);
    run.forEach((x) => inBg.add(x));
    foldBackground(run, open);
  }
  const items = kids.map((el) => ({
    quiet: reply(el) && !inBg.has(el) && el.dataset.bg !== "1" && isQuiet(el.dataset.origin),
    text: el.classList.contains("msg") ? msgText(el) : "",
  }));
  for (const [a, b] of quietRuns(items)) {
    const run = kids.slice(a, b + 1);
    const last = run[run.length - 1];
    const w = Object.assign(document.createElement("div"), { className: "quiet-run" });
    const head = Object.assign(document.createElement("button"), { type: "button", className: "quiet-run-head" });
    head.textContent = runLabel(msgText(last), run.length, fmtTs(atOf(last) || null));
    const body = Object.assign(document.createElement("div"), { className: "quiet-run-body" });
    body.hidden = !run.some((x) => open.has(x));
    head.setAttribute("aria-expanded", body.hidden ? "false" : "true");
    head.addEventListener("click", () => {
      body.hidden = !body.hidden;
      head.setAttribute("aria-expanded", body.hidden ? "false" : "true");
    });
    // The run sorts as its first reply (order.js): it holds a stretch of time, oldest first.
    w.dataset.at = run[0].dataset.at ?? "";
    w.dataset.seq = run[0].dataset.seq ?? "";
    run[0].before(w);
    body.append(...run);
    w.append(head, body);
    run.forEach((m) => markQuiet(m, m.dataset.origin)); // a collapsed run is a no-op
  }
  renderQuietCount();
}

/** One folded line for a run of quiet background replies (and the fleet prompts that started
 * them): "Background: 3 updates · 10:35 AM", low contrast; a tap opens it in place. Opening it
 * never moves the view; each reply in it keeps its play button. */
function foldBackground(run, open) {
  const replies = run.filter((x) => x.dataset.bg === "1");
  const last = replies[replies.length - 1];
  const w = Object.assign(document.createElement("div"), { className: "quiet-run bg-run" });
  const head = Object.assign(document.createElement("button"), { type: "button", className: "quiet-run-head bg-run-head" });
  head.textContent = bgLabel(replies.length, fmtTs(atOf(last) || null));
  const body = Object.assign(document.createElement("div"), { className: "quiet-run-body" });
  body.hidden = !run.some((x) => open.has(x));
  head.setAttribute("aria-expanded", body.hidden ? "false" : "true");
  head.addEventListener("click", () => {
    body.hidden = !body.hidden;
    head.setAttribute("aria-expanded", body.hidden ? "false" : "true");
    clog("background-fold", { open: !body.hidden, n: replies.length });
  });
  w.dataset.at = run[0].dataset.at ?? "";
  w.dataset.seq = run[0].dataset.seq ?? "";
  run[0].before(w);
  body.append(...run);
  w.append(head, body);
  for (const m of replies) {
    m.classList.remove("unplayed", "unheard");
    if (!m.querySelector(":scope > .src-tag")) tagSource(m, m.dataset.origin === "routine" ? "background \u00b7 routine" : "background");
  }
}

/** "3 routine replies": the longer quiet replies since the user's last message not yet read, in
 * place of the unheard outline. A tap shows the first and counts them read. */
function renderQuietCount() {
  const t = $("transcript");
  if (!t) return;
  t.querySelector(":scope > .quiet-count")?.remove();
  if (routineUnheard()) return; // real ones carry the unheard outline instead
  const els = [...t.querySelectorAll(".msg.assistant.quiet:not(.live)")];
  const items = els.map((el) => ({ el, quiet: true, text: msgText(el), at: Number(el.dataset.ts) || 0, read: isRead(el) }));
  const sent = readStore.sentAt(state.activeId) || 0;
  const n = quietCount(items, sent);
  if (!n) return;
  const todo = items.filter((x) => quietCount([x], sent));
  const b = Object.assign(document.createElement("button"), { type: "button", className: "line quiet-count" });
  b.textContent = quietCountLabel(n);
  b.addEventListener("click", () => {
    const first = todo[0]?.el;
    first?.closest(".quiet-run-body")?.removeAttribute("hidden");
    first?.scrollIntoView({ block: "center" });
    if (first) (view.manualAt = performance.now()), (view.pinned = false); // the user went there: held like a user scroll
    todo.forEach((x) => markRead(x.el, "quiet-count"));
    b.remove();
  });
  placeItem(b, Date.now());
  viewContent();
}

// ---------- quiet background replies (background.js; the bridge decides, quietmode.py) ----------
const bgTurns = new Set(); // live turn ids the bridge marked quiet

/** Take a stream event's quiet mark: "quiet" (the turn is quiet; its live bubble hides until it
 * folds), "lifted" ([attention] later in a quiet turn: a normal reply from here), else "". */
function noteBg(ev) {
  const id = ev?.turn_id;
  if (!id) return "";
  const bubbles = () => document.querySelectorAll(`#transcript .msg.assistant[data-turn-id="${CSS.escape(String(id))}"]`);
  if (ev.quiet) {
    if (!bgTurns.has(id)) {
      bgTurns.add(id);
      for (const el of bubbles()) el.dataset.bg = "1";
      clog("background-reply", { turn: id, origin: ev.origin || null });
    }
    return "quiet"; // kept (one id per quiet turn): a bubble made at its end is marked too
  }
  if (bgTurns.has(id) && (ev.attention || ev.type === "sentence")) {
    bgTurns.delete(id);
    for (const el of bubbles()) delete el.dataset.bg;
    return "lifted";
  }
  return "";
}

/** The session's "Background replies" setting: "quiet" or "normal" (unset: quiet for the operator). */
function backgroundRepliesOf(id = state.activeId) {
  const s = state.sessions.find((x) => x.session_id === id);
  return backgroundMode(prefs.get(`backgroundReplies.${id}`, null), isOperator(s)); // background.js SETTING
}

/** Hold a reply back instead of speaking over the user: dictating, or unsent words in the
 * text box touched lately (background.js composing). It plays on a send or a clear. */
function holdingBack() {
  if (dictating() || talkOpen()) return true;
  const box = $("typeInput");
  return Boolean(box) && composingNow({ text: box.value, focused: document.activeElement === box, lastInputAt: state.typedAt || 0 });
}

function readAllOn(id = state.activeId) {
  // Every reply in the open session is spoken unless talk-back is muted; this per-session
  // switch (on by default) can still silence replies from other sources.
  return prefs.get(`readAll.${id}`, true);
}

/** External turns show like any reply; they are spoken only with "Read aloud all replies". */
function onExternalEvent(ev) {
  switch (ev.type) {
    case "turn_start": {
      // Spoken when "Read aloud all replies" is on, or when it is a follow-up in a voice
      // conversation (a delegated job reporting back after the user asked by voice).
      // A turn the user did not start (a routine, another agent: routine.js), here in the session on
      // screen: a real reply is spoken like any other once it proves real (quietGate); a no-op
      // never is, and is drawn quiet at its end.
      // A quiet background reply (the bridge decided, background.js): never spoken, folded at its
      // end. [attention] on a turn the user did not start: spoken by the normal rules, no gate.
      noteBg(ev);
      const quiet = isQuiet(ev.origin) && !ev.attention;
      if (quiet) originQuiet.set(ev.turn_id, ev.origin);
      state.extSpeak[ev.turn_id] = !ev.quiet && (Boolean(ev.followup) || ((!quiet || routineUnheard()) && readAllOn())); // override off: 61d7bd3
      // The bridge says a handoff's opening itself (a stale page, one never heard): the bubble
      // this page drew for it (or the history's) gives way to this one, so it shows once.
      if (String(ev.turn_id || "").startsWith("handoff-"))
        document.querySelectorAll(`#transcript .msg.assistant[data-turn-id="${CSS.escape(String(ev.turn_id))}"]`).forEach((x) => x.remove());
      // The bubble comes with the first words; it is tagged with where the turn came from then.
      liveSetup[ev.turn_id ?? "_"] = (el) => {
        el.dataset.source = ev.source || "";
        if (ev.source === "live-handoff") return markOpening(el);
        if (quiet) return markOrigin(el, ev.origin);
        tagSource(el, ev.source && ev.source !== "background" ? `reply \u00b7 ${ev.source}` : "reply \u00b7 background");
      };
      break;
    }
    case "delta":
      noteBg(ev);
      if (ev.text) appendLive(ev.turn_id, ev.text);
      viewContent();
      break;
    case "quiet_sentence": // never spoken; kept for its play button
      (state.turnSentences[ev.turn_id] ||= [])[ev.index] = ev.text;
      notePhonemes(ev.text, ev.ph);
      noteBg(ev);
      break;
    case "sentence":
      (state.turnSentences[ev.turn_id] ||= [])[ev.index] = ev.text;
      notePhonemes(ev.text, ev.ph);
      if (noteBg(ev) === "lifted") {
        // [attention] later in a quiet turn: from here on it is a normal reply.
        originQuiet.delete(ev.turn_id);
        state.extSpeak[ev.turn_id] = readAllOn();
      }
      if (originQuiet.has(ev.turn_id)) quietGate.push(ev.turn_id, ev, ev.text).forEach(extSentence);
      else extSentence(ev);
      break;
    case "turn_end": {
      delete liveSetup[ev.turn_id ?? "_"];
      noteBg(ev);
      const rest = endLive(ev.turn_id, ev.text); // only what is not in an earlier bubble of it (turnsplit.js)
      const el = rest ? liveBubble(ev.turn_id) : liveBubbles[ev.turn_id ?? "_"];
      if (!el) {
        setTimeout(() => loadContext(), 400);
        break;
      }
      if (rest) setBubbleText(el, rest);
      if (rest) decorateAssistant(el, rest);
      if (rest) refreshSpeaking(el);
      stampTime(el, atOf(el));
      el.dataset.ended = "1";
      if (ev.text) {
        const pr = bubbleProg.get(el);
        if (pr) pr.ended = true;
        el.dataset.shown = "1";
        if (!isRead(el) && !silentEl(el)) el.classList.add("unplayed");
        el.classList.toggle("unheard", !silentEl(el) && !isHeard(el));
        evalProgress(el, false);
      }
      setTimeout(() => loadContext(), 400); // background turns grow the context too
      const spoken = (state.extSpeak[ev.turn_id] ?? readAllOn()) && !state.talkMuted;
      if (spoken) receipts.seen(state.activeId, ev.turn_id, bubbleVisible(ev.turn_id));
      else if (ev.text && el.dataset.bg !== "1") markUnplayed(el, true); // not read aloud: stays unheard
      el.classList.remove("live");
      if (!ev.text) el.remove();
      else if (!(isQuiet(el.dataset.origin) && shortKey(ev.text) !== null)) absorbHistory(el); // a short twin is counted, not absorbed
      delete liveBubbles[ev.turn_id];
      noteTurnEnded(ev.turn_id);
      if (isQuiet(el.dataset.origin) || el.dataset.bg === "1") collapseQuiet();
      const inRun = Boolean(el.closest(".quiet-run-body"));
      if (ev.text && isQuiet(el.dataset.origin) && el.dataset.bg !== "1") drawOrigin(el, el.dataset.origin);
      quietGate.end(ev.turn_id, ev.text && el.isConnected ? ev.text : "", inRun).forEach(extSentence); // short but real
      renderStatus();
      break;
    }
  }
}

/** One sentence of an external turn in the session on screen, by the normal rules. */
const quietGate = new QuietGate();
function extSentence(ev) {
  if (state.talkMuted && (state.extSpeak[ev.turn_id] ?? readAllOn())) return void receipts.muted(state.activeId, ev.turn_id, ev.index);
  if (!(state.extSpeak[ev.turn_id] ?? readAllOn())) {
    if (!originQuiet.has(ev.turn_id)) receipts.unheard(state.activeId, ev.turn_id, ev.index); // shown, not spoken
    return;
  }
  if (keepForResume(ev)) return;
  if (holdingBack()) state.held.push({ text: ev.text, sid: state.activeId, meta: { turn_id: ev.turn_id, index: ev.index, at: Date.now(), whileTalking: true } });
  else speak(ev.text, state.activeId, { turn_id: ev.turn_id, index: ev.index });
}

// ---------- lock screen "Now Playing" card ----------
const nowPlaying = new NowPlaying();
// Progress across the turn: seconds of clips already played in it + the current clip.
const np = { turn: null, before: 0, durations: [], lingerUntil: 0 };

function npSession(s) {
  if (!s) return;
  const title = `${displayName(s)}${s.machine ? " " + machineLabel(s) : ""}${state.talkMuted ? " (muted)" : ""}`;
  document.title = title;
  nowPlaying.setSession({ title, name: displayName(s), emoji: s.machine_emoji });
  npSync();
}

function npOnPlay(item) {
  const tid = item?.meta?.turn_id ?? item?.meta?.replay?.el?.dataset?.turnId ?? "x";
  if (tid !== np.turn) Object.assign(np, { turn: tid, before: 0 });
  nowPlaying.setSentence(npNativeOn ? "" : item?.text || ""); // with the shell's card: never the words on the lock screen
  nowPlaying.setState("playing");
  npSync();
}

// ---------- system media controls through the shell (nowplaying-native.js, NowPlaying.swift) ----------
// Control Center, the lock screen, the Dynamic Island, AirPods and CarPlay pause, play, stop
// and skip the reply through the transport bar's own functions (one state). Away, the shell's
// background voice answers them itself (bgReturn adopts the result).
// var (not const): npSync may run from any hook, even before this line has run.
var npNativeOn = NativeNowPlaying.available() && nowPlayingOn(undefined, location.search);
var npNative = NativeNowPlaying.available() ? new NativeNowPlaying(window.Capacitor.Plugins.NowPlaying, clog) : null;
npNative?.configure(npNativeOn);

/** The agent's name for the lock screen (the session on screen). */
function npTitle() {
  const a = state.sessions.find((s) => s.session_id === state.activeId);
  return a ? displayName(a) : "Agent Operator";
}

function npReplyState() {
  const awake = document.visibilityState === "visible" || nativeKeepsPageAwake();
  const linger = lingerOn({ until: np.lingerUntil, now: Date.now(), awake });
  return replyState({ active: queue.isActive, paused: queue.paused || computeState() === "audio-paused", armed: Boolean(state.bgArmed), linger });
}

/** Tell the shell what the reply is doing (deduplicated there and here; called often). */
function npSync() {
  if (!npNativeOn) return;
  const a = queue.audio;
  const f = tpFacts();
  npNative.update({ state: npReplyState(), title: npTitle(), player: a?._id || "", backend: a?._backend === "webkit" ? "webkit" : "native",
    next: f.hasNext, previous: prevAction(f) != null });
}

npNative?.onRemote((e) => {
  const act = remoteAction(e?.act);
  if (!npNativeOn || !act) return;
  trace.action("remote-command", { cmd: e.cmd, act });
  if (act === "pause") tpPause();
  else if (act === "resume" && !queue.isActive) tpPlayPause(); // the card lingers after a reply: the bar's Play
  else if (act === "resume") tpResume();
  else if (act === "stop") tpStop();
  else if (act === "next") tpNext();
  else if (act === "previous") tpPrev();
  else if (act === "sentencePrev" || act === "sentenceNext") sentenceSkip(act === "sentenceNext" ? 1 : -1, "remote");
  else if (act === "messagePrev" || act === "messageNext") messageSkip(act === "messageNext" ? 1 : -1, "remote");
  else if (act === "faster" || act === "slower") speedStepNow(act === "faster" ? 1 : -1, "remote");
  renderTransport();
  npSync();
  clog("remote-command", { cmd: e.cmd, act, handledBy: "page", state: npReplyState(), appActive: e.appActive });
});

function npOnDone(heard, item = null) {
  // A reply heard to its end: the lock screen card stays a while (NP_LINGER_MS), so Play there
  // comes here and never starts another app's music.
  if (heard && !item?.meta?.system && !queue.items.length) np.lingerUntil = Date.now() + NP_LINGER_MS; // the last one queued
  if (cues.ambientPlaying) return nowPlaying.setState("playing");
  const d = queue.audio?.duration;
  if (Number.isFinite(d)) {
    np.durations.push(d);
    if (np.durations.length > 20) np.durations.shift();
    if (heard) np.before += d;
  }
  if (!queue.isActive) nowPlaying.setState("none");
  npSync();
}

function npTick() {
  npSync(); // a system pause (call, lost headset) or anything the hooks missed
  const a = queue.audio;
  if (!a || !queue.playing || !Number.isFinite(a.duration)) return;
  const avg = np.durations.length ? np.durations.reduce((x, y) => x + y, 0) / np.durations.length : 4;
  const duration = np.before + a.duration + queue.items.length * avg;
  nowPlaying.position(duration, Math.min(duration, np.before + a.currentTime));
}

// While the thinking sound plays (also with the screen locked) the card says so and stays "playing".
cues.onState = (on) => {
  if (on) {
    nowPlaying.setSentence("Waiting for the reply...");
    nowPlaying.setState("playing");
  } else if (!queue.isActive) {
    nowPlaying.setState("none");
  }
};

nowPlaying.bind({
  play: () => tpResume(), // the same pause and resume as the transport bar
  pause: () => tpPause(),
  next: () => queue.skip(),
  previous: () => queue.replayPrevious(),
  stop: () => {
    stopPlayback();
    nowPlaying.setState("none");
  },
});
setInterval(npTick, 1000);

// ---------- settings ----------
async function openSettings() {
  $("settingsSheet").hidden = false;
  closeDrawer();
  $("handsFreeSettings").replaceChildren(handsFreeGroup(() => ($("settingsSheet").hidden = true)));
  mergePausesOnce();
  renderPause();
  renderWakeSettings();
  renderBuildInfo();
  pollHealth();
  remoteButtons?.render().catch(() => {});
  places?.refresh();
  await Promise.all([renderMachineSettings(), renderVoiceDefaults(), renderFleetUpdates()]);
}

async function renderFleetUpdates() {
  const box = $("updateList");
  if (!box.childElementCount) box.textContent = "Checking each Mac...";
  try {
    renderUpdates(box, await api.fleetUpdates());
  } catch (err) {
    clog("ui-error", { where: "updates", status: err?.status ?? null, err: String(err?.message || err).slice(0, 300) });
    box.textContent = plainError("Update status isn't available right now.", err);
  }
}

async function renderMachineSettings() {
  const box = $("machineList");
  let view;
  try {
    view = await api.machines();
  } catch (err) {
    clog("ui-error", { where: "machines", status: err?.status ?? null, err: String(err?.message || err).slice(0, 300) });
    box.textContent = plainError("Machine names aren't available right now.", err);
    return;
  }
  applyMachines(view);
  box.textContent = "";
  for (const m of view.machines) {
    const row = document.createElement("div");
    row.className = "machine-row";
    const emoji = Object.assign(document.createElement("input"), { type: "text", value: m.emoji, maxLength: 8, className: "m-emoji" });
    emoji.setAttribute("aria-label", `Emoji for ${m.machine}`);
    const name = Object.assign(document.createElement("input"), { type: "text", value: m.display, maxLength: 40, className: "m-name" });
    name.setAttribute("aria-label", `Display name for ${m.machine}`);
    const id = Object.assign(document.createElement("span"), { className: "m-id", textContent: m.machine + (m.machine === view.local ? " (this Mac)" : "") });
    const reset = Object.assign(document.createElement("button"), { type: "button", className: "btn ghost small", textContent: "Reset" });
    const save = async (body) => {
      try {
        const v = await api.setMachine({ machine: m.machine, ...body });
        applyMachines(v);
        const now = v.machines.find((x) => x.machine === m.machine);
        emoji.value = now.emoji;
        name.value = now.display;
        row.dataset.saved = "true";
        setTimeout(() => (row.dataset.saved = "false"), 900);
      } catch (err) {
        showError(`Couldn't save the name for ${m.machine}.`, err, "machine-save");
      }
    };
    emoji.addEventListener("change", () => save({ emoji: emoji.value }));
    name.addEventListener("change", () => save({ display: name.value }));
    for (const el of [emoji, name]) el.addEventListener("keydown", (e) => e.key === "Enter" && el.blur());
    reset.addEventListener("click", () => save({ reset: true }));
    row.append(emoji, name, id, reset);
    box.appendChild(row);
  }
}

/** Apply machine names and emojis to the roster and header right away. */
function applyMachines(view) {
  const by = Object.fromEntries((view?.machines || []).map((m) => [m.machine, m]));
  for (const s of state.sessions) {
    const m = by[s.machine];
    if (m) Object.assign(s, { machine_emoji: m.emoji, machine_display: m.display });
  }
  renderRoster();
  const a = state.sessions.find((s) => s.session_id === state.activeId);
  if (a) {
    showHeaderName(a);
    npSession(a);
  }
}

async function renderVoiceDefaults() {
  const sel = $("defVoice");
  try {
    const d = await api.voiceDefaults();
    sel.textContent = "";
    const g = voiceGroups(state.voices.map((v) => v.id));
    if (g.mine.length) sel.appendChild(optGroup("My voices", g.mine));
    sel.appendChild(optGroup("American", g.american));
    sel.appendChild(optGroup("British", g.british));
    for (const [lang, list] of g.other) sel.appendChild(optGroup(lang, list));
    sel.value = d.voice;
    $("defSpeed").value = String(d.speed);
    $("defSpeedOut").textContent = Number(d.speed).toFixed(2);
    state.systemVoiceBridge = d.system_voice || null;
  } catch (err) {
    showError("Couldn't load the default voice.", err, "default-voice");
  }
  renderSystemVoice();
}

/** Settings > System voice: the same voice list as the pickers, current choice selected. */
function renderSystemVoice() {
  const sel = $("sysVoice");
  const cur = systemVoiceId();
  sel.textContent = "";
  const ids = state.voices.map((v) => v.id);
  if (!ids.includes(cur)) ids.unshift(cur);
  const g = voiceGroups(ids);
  if (g.mine.length) sel.appendChild(optGroup("My voices", g.mine));
  if (g.american.length) sel.appendChild(optGroup("American", g.american));
  if (g.british.length) sel.appendChild(optGroup("British", g.british));
  for (const [lang, list] of g.other) sel.appendChild(optGroup(lang, list));
  sel.value = cur;
}

/** The system voice saved on the bridge (so every device uses it); this device's copy stays. */
async function loadSystemVoice() {
  try {
    state.systemVoiceBridge = (await api.voiceDefaults())?.system_voice || null;
  } catch {
    // keep this device's choice
  }
}

function setSystemVoice(id) {
  if (!id) return;
  prefs.set("systemVoice", id);
  state.systemVoiceBridge = id;
  clog("system-voice", { voice: id });
  api.setVoiceDefaults({ system_voice: id }).catch((err) => clog("system-voice-save-failed", { err: String(err?.message || err) }));
  previewSystemVoice();
}

/** A short sample in the system voice; a new one cancels what is playing, as the voice preview does. */
function previewSystemVoice() {
  unlockAudio();
  queue.flush();
  speakSystem(`Hi ${userName()}, this is ${voiceLabel(systemVoiceId())}, the system voice.`, { force: true, preview: true });
}

// ---------- plan usage ----------
async function loadQuota() {
  try {
    state.quota = await api.quota();
  } catch {
    state.quota = null;
  }
  try {
    state.pace = state.quota ? await api.quotaPace() : null;
  } catch {
    state.pace = null;
  }
  renderUsagePill();
  if (!$("quotaSheet").hidden) renderQuotaSheet();
  return state.quota;
}

/** The active session's context size, refreshed after every turn (and on select). */
async function loadContext(id = state.activeId) {
  if (!id) return;
  const had = state.context?.session_id === id;
  if (!had) state.ctxState = { sid: id, status: "loading" };
  if (!had && !$("quotaSheet").hidden) renderQuotaSheet();
  try {
    const c = await api.context(id);
    if (id !== state.activeId) return;
    if (c?.context_tokens != null) state.context = { ...c, session_id: id };
    else if (!had) state.context = null;
    const s = state.sessions.find((x) => x.session_id === id);
    if (s && state.context) Object.assign(s, state.context);
  } catch {
    // keep the last value
  }
  if (id !== state.activeId) return;
  state.ctxState = { sid: id, status: state.context?.session_id === id ? "ok" : "none" };
  renderUsagePill();
  if (!$("quotaSheet").hidden) renderQuotaSheet();
}

function renderUsagePill() {
  const pill = $("quotaPill");
  const narrow = window.matchMedia?.("(max-width: 600px)").matches; // phone: it has to fit the header
  const c = state.context && state.context.session_id === state.activeId ? state.context : null;
  const ctx = c ? contextText(c, { tiny: narrow }) : "";
  const q = state.quota ? (narrow ? pillTextCompact(state.quota) : pillText(state.quota)) : "usage ?";
  pill.textContent = [q, ctx].filter(Boolean).join(narrow ? "\n" : " · "); // phone: two short lines, never cut
  const plan = state.quota ? pillTitle(state.quota) : "Plan usage";
  pill.title = c ? `${plan}; this session's context: ${c.context_tokens.toLocaleString()} of ${c.context_window?.toLocaleString() || "?"} tokens${c.model ? ` (${c.model})` : ""}` : plan;
  pill.dataset.level = state.quota ? pillLevel(state.quota, state.pace) : "ok";
}

/** The usage sheet's last row: the open session's context, drawn like the plan rows (same .q-win line, same .q-bar). */
function contextRow() {
  const id = state.activeId;
  const s = id && state.sessions.find((x) => x.session_id === id);
  if (!id) return null; // no session open: nothing to show
  const c = state.context?.session_id === id ? state.context : null;
  const row = document.createElement("div");
  row.className = "q-row q-ctx-row";
  const h = document.createElement("h3");
  h.textContent = `${s ? displayName(s) : "This session"} context`;
  const line = document.createElement("div");
  line.className = "q-win q-ctx";
  const model = c?.model || s?.model;
  const right = Object.assign(document.createElement("span"), { textContent: model ? prettyModel(model) : "" });
  if (c) {
    line.append(contextUsedText(c), right);
    row.title = `${c.context_tokens.toLocaleString()} of ${c.context_window?.toLocaleString() || "?"} tokens in context`;
  } else {
    const loading = state.ctxState?.sid === id && state.ctxState.status === "loading";
    line.append(loading ? "Checking context" : "Context not available for this session", right);
    row.dataset.state = loading ? "loading" : "none";
  }
  row.append(h, line, usageBar(document, c ? contextPct(c) : null));
  return row;
}

function renderQuotaSheet() {
  const body = $("quotaBody");
  body.textContent = "";
  const q = state.quota;
  if (!q) body.append(Object.assign(document.createElement("p"), { className: "q-foot", textContent: "Usage is not available right now." }));
  const top = q?.rows?.length > 1 ? (topWindow(q, "seven_day") || topWindow(q, "five_hour"))?.row : null;
  for (const r of q?.rows || []) {
    const row = document.createElement("div");
    row.className = "q-row";
    const h = document.createElement("h3");
    h.textContent = r.scope;
    if (r === top) h.append(" ", Object.assign(document.createElement("span"), { className: "q-top", textContent: "highest, on the chip" }));
    row.appendChild(h);
    const old = rowAsOf(r, q); // older than 20 minutes: say so, never show it as current
    if (old) row.appendChild(Object.assign(document.createElement("div"), { className: "q-asof", textContent: `${old[0].toUpperCase()}${old.slice(1)}` }));
    const pace = state.pace?.rows?.find((p) => p.scope === r.scope);
    if (pace) row.appendChild(paceBlock(document, pace));
    for (const [w, label] of [[r.five_hour, "5 hour"], [r.seven_day, "7 day"]]) {
      if (!w) continue;
      const pct = Math.round(w.pct ?? 0);
      const line = document.createElement("div");
      line.className = "q-win";
      const reset = w.resets_at ? new Date(w.resets_at).toLocaleString([], { weekday: "short", hour: "numeric", minute: "2-digit", hour12: true }) : "";
      line.innerHTML = "";
      line.append(`${label}: ${pct}% used`, Object.assign(document.createElement("span"), { textContent: `resets ${w.resets_in ? "in " + w.resets_in : ""}${reset ? " (" + reset + ")" : ""}` }));
      row.append(line, usageBar(document, pct));
    }
    body.appendChild(row);
  }
  const ctxRow = contextRow();
  if (ctxRow) body.appendChild(ctxRow);
  if (!q) return;
  const foot = document.createElement("div");
  foot.className = "q-foot";
  const acct = q.account || {};
  const asOf = (r) => Date.parse(r.as_of || q.fetched_at || "");
  const newest = Math.max(...(q.rows || []).map(asOf).filter(Number.isFinite));
  foot.textContent = `Account: ${acct.email || "?"}${acct.machine ? " on " + acct.machine : ""}. Updated ${Number.isFinite(newest) ? new Date(newest).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", hour12: true }) : "?"}.`;
  body.appendChild(foot);
}

// ---------- bridge restarts (self-update) ----------
// The WS drops when the bridge restarts. Show a banner, reconnect with backoff (the
// stream does that), then re-attach the same session, reload the transcript, resend a
// message the bridge refused while draining, and tell the user if a reply was lost.
function setUpdating(on, since = 0) {
  setOffline(on, since);
}

/** The stream to the Mac is down (or back): the link banner says so; never an error toast.
 * since: when the evidence began (a silent socket is said closed only 10 s into its silence). */
function setOffline(on, since = 0) {
  if (on && !state.offline) state.offlineAt = since && since < Date.now() ? since : Date.now();
  state.offline = Boolean(on);
  if (!on) state.restartingAt = 0;
  renderLink();
  renderStatus();
}

// ---------- the link to the Mac (W7, I5, I6) ----------
// Said once, in one place (the strip under the header), in plain words, and gone by itself
// when the link is back: no unlabelled dot, no squeezed "r." chip, no "Failed to fetch" line.
// Quiet for a few seconds while it retries by itself (linkBanner in reconnect.js).
const linkState = { down: false, downAt: 0, timer: null, poll: null };
function renderLink() {
  const b = $("linkBanner");
  if (!b) return;
  $("netPill").hidden = true; // the banner says it now
  const starts = [state.offline && state.offlineAt, linkState.down && linkState.downAt].filter(Boolean);
  const { text, recheckMs } = linkBanner({ since: starts.length ? Math.min(...starts) : 0, restartingAt: state.restartingAt });
  clearTimeout(linkState.timer);
  if (recheckMs > 0) linkState.timer = setTimeout(renderLink, recheckMs);
  if (b.textContent !== text) b.textContent = text;
  b.hidden = !text;
  if (linkState.down && text) $("health").hidden = true; // the banner says it; no unlabelled dot
}

// Down only on sustained evidence (linkjudge.js): one slow or failed check on a
// stalling relayed path is not an outage. Failed checks must span 10 s with no sign of life in
// between; any answer (a health poll, any message on the stream, pongs included) clears them.
// A stall that clears first shows nothing and plays nothing: one "link-stall-ridden" line.
const linkJudge = new LinkJudge();
let linkRecheck = null;
/** A sign of life from the Mac (by: "health" | "ws"). */
function linkAlive(by) {
  const r = linkJudge.alive(by);
  if (!r) return;
  clearTimeout(linkRecheck);
  linkRecheck = null;
  if (r.event === "ridden") clog("link-stall-ridden", { ms: r.ms, fails: r.fails, srcs: r.srcs, by });
  else if (r.event === "up") setLinkDown(false, by);
}
/** A check failed on the network (src: "health" | "sessions"; startedAt: when it went out). */
function linkFailed(src, err, startedAt = Date.now()) {
  const r = linkJudge.fail(src, { startedAt, err: String(err?.message || err) });
  if (!r) return; // already down
  if (r.event === "down") return setLinkDown(true, src, { since: r.since, evidence: r.evidence });
  // In doubt: look again soon, quietly.
  if (!linkRecheck) linkRecheck = setTimeout(() => ((linkRecheck = null), pollHealth()), linkJudge.s.recheckMs);
}

/** Requests to the Mac fail (or work again). While down, look every 3 s, so the banner goes
 *  as soon as the Mac answers, and the roster comes back with it. since: when the evidence
 *  began (the banner and the sound count from there, as they did when one miss was enough). */
function setLinkDown(down, why = "", { since = 0, evidence = null } = {}) {
  if (down === linkState.down) return;
  const now = Date.now();
  const downMs = !down && linkState.downAt ? now - linkState.downAt : null;
  linkState.down = down;
  linkState.downAt = down ? (since && since < now ? since : now) : 0;
  if (down) linkJudge.markDown(linkState.downAt);
  else linkJudge.markUp();
  clog(down ? "link-down" : "link-up", down ? { why, ...(evidence || {}) } : { why, downMs });
  if (down) noteOutage(why || "health");
  clearInterval(linkState.poll);
  linkState.poll = down ? setInterval(pollHealth, 3000) : null;
  if (!down) loadSessions({ quiet: true });
  // Back while the stream stayed open (requests failed, the socket did not notice): the way
  // back runs here; with a reconnect it runs there (afterReconnect).
  if (!down && !state.disconnected && linkOutage.cur) setTimeout(() => !state.disconnected && catchUpAfterOutage("link-up"), 1500);
  renderLink();
  syncLinkSound();
}

/** The retry pulse runs while the stream is closed or requests to the Mac fail, counted from
 *  when the evidence began. */
function syncLinkSound() {
  const starts = [state.disconnected && state.disconnectedAt, linkState.down && linkState.downAt].filter(Boolean);
  linkSound.set(Boolean(state.disconnected) || linkState.down, starts.length ? Math.min(...starts) : 0);
}
document.addEventListener("visibilitychange", () => document.visibilityState === "visible" && linkSound.restart());
setInterval(() => {
  if (!linkSound.active()) return;
  linkSound.noteActive(); // "within the last 60 s" needs a history
  if (linkOutage.cur && !linkOutage.cur.activeDuring && linkDownNow()) {
    linkOutage.cur.activeDuring = true; // the user talked, sent or waited while it was down: the way back matters
    saveOutage();
  }
}, 2000);

/** The Mac cannot be reached right now: the stream is closed or requests fail. */
function linkDownNow() {
  return Boolean(state.disconnected) || linkState.down;
}

// ---------- the way back after an outage (catchup.js) ----------
// Driving through areas with no service: the drop is noted once (when it started, the user's last
// message to each session then, whether the user was in the middle of something), kept across a
// reload or a kill, and the way back (afterReconnect, or a cold start) catches up in order:
// the reply cut mid-speech, replies that came meanwhile, other sessions' as notices, one line.
const OUTAGE_KEEP_MS = 24 * 3600 * 1000;
const linkOutage = { cur: (() => {
  const o = prefs.get("outage", null);
  return o && Date.now() - (o.at || 0) < OUTAGE_KEEP_MS ? o : null;
})() };
function saveOutage() {
  prefs.set("outage", linkOutage.cur);
}
function noteOutage(why) {
  if (linkOutage.cur) return;
  const markers = {};
  for (const s of state.sessions || []) {
    const t = readStore.sentAt(s.session_id);
    if (t) markers[s.session_id] = t;
  }
  linkOutage.cur = {
    at: Date.now(), why, sid: state.activeId, markers,
    activeAtDrop: Boolean(linkSound.active() || Date.now() - linkSound.lastActive <= 60000),
    activeDuring: false,
    deploy: Boolean(state.restartingAt) && Date.now() - state.restartingAt < 180000,
    // The turns this page already had sentences of (a reply still streaming at the drop).
    seen: Object.fromEntries(Object.entries(state.turnSentences || {}).slice(-20).map(([t, a]) => [t, (a || []).length - 1])),
  };
  saveOutage();
  clog("outage-start", { why, active: linkOutage.cur.activeAtDrop, deploy: linkOutage.cur.deploy });
}
/** Was the user in the middle of something around this outage (catchup.js outageEngaged)? */
function outageIsHis(o = linkOutage.cur) {
  return Boolean(o) && outageEngaged({ activeAtDrop: o.activeAtDrop, activeDuring: o.activeDuring, live: nativeConversationLive(), sentDuring: Boolean(o.sentDuring) });
}

window.addEventListener("offline", () => {
  clog("net-offline");
  setOffline(true);
});
window.addEventListener("online", () => {
  clog("net-online");
  state.stream?.reconnectNow?.("online");
  receipts.flush();
  flushClientLog();
  replayOutbox();
  Promise.race([state.outboxReady, sleepMs(3000)]).then(() => deliveries.retryNow()); // messages kept while offline go now, in order
});

/** Messages kept from before a drop or reload: transcribe and send them now (same ids,
 * so the bridge ignores any that already arrived). */
async function replayOutbox() {
  replayCuts(); // cut-off recordings: their own retry, to their own session, never expired
  if (state.replayingOutbox) return;
  state.replayingOutbox = true;
  let registered;
  state.outboxReady = new Promise((r) => (registered = r));
  try {
    const items = await dropSentOutbox(await outbox.all());
    restorePendingVoice(items);
    // Recordings still waiting for their words hold back a later typed message of the same
    // session (deliveries holdFor): they land in the order they were said.
    for (const it of items) if (!it.cut && !it.msg && it.sid && !discardedUids.has(it.id) && !state.sentUids.has(it.id)) voiceWaiting.set(it.id, { sid: it.sid, created: it.created || 0 });
    registered();
    for (const it of items) {
      if (it.cut || it.msg) continue; // cut recordings: replayCuts; messages: the delivery outbox
      if (!it.sid || discardedUids.has(it.id)) continue;
      if (state.sentUids.has(it.id) || state.pendingResend?.uid === it.id || state.inflightUids.has(it.id)) continue;
      clog("outbox-replay", { id: it.id, has_text: Boolean(it.text) });
      let replayed = false;
      let keep = false; // the Mac never answered: kept for the next try, never dropped
      state.inflightUids.add(it.id);
      const retry = () => pendingVoiceRetry(it.id);
      const stop = () => discardedUids.has(it.id);
      try {
        let text = it.text;
        let checked = false;
        if (!text && it.phoneText) {
          // Words from the phone, not yet wake-checked: the bridge checks the text (no audio).
          const r = await withNetworkRetry(() => matchText({ text: it.phoneText, engine: it.engine }, { wake: currentWakeTargets() }), "stt", retry, stop);
          if (r) {
            checked = true;
            text = r.wake || wakeSafetyNet({ near: r.near }).action !== "send" ? "" : r.text;
          }
        }
        if (!text && !checked && it.wav) {
          const r = await withNetworkRetry(() => api.sttWake(it.wav, { wake: currentWakeTargets() }), "stt", retry, stop);
          // A wake phrase, or a near miss of one, is never replayed as a message.
          text = r.wake || wakeSafetyNet({ near: r.near }).action !== "send" ? "" : r.text;
        }
        if (text && isAppCommand(text)) {
          clog("outbox-command-dropped", { id: it.id });
          text = ""; // commands and switches are the app's; only real messages are replayed
        }
        if (stop()) throw Object.assign(new Error("discarded"), { discarded: true });
        replayed = true;
        keptForReplay.delete(it.id);
        if (text && Date.now() - (it.created || 0) > PENDING_VOICE_KEEP_MS) {
          // Too old to send by itself (a day): offered with its words, Put back or Discard.
          dropPendingVoice(it.id);
          offerKept({ id: it.id, sid: it.sid, text, created: it.created });
        } else if (text) {
          // To the session it was recorded for, whichever is open now.
          const here = it.sid === state.activeId;
          const bubble = here ? voiceBubble(it.id, text, { source: pendingVoice.has(it.id) ? null : "sent after reconnect" }) : (dropPendingVoice(it.id), null);
          voiceWaiting.delete(it.id);
          await sendText(text, { uid: it.id, to: it.sid, bubble, shown: here ? text : null, sound: false, said: it.created || null });
          if (!here) sentElsewhereChip(it.sid, text);
        }
      } catch (err) {
        keep = !err?.discarded && isNetworkError(err);
        clog(keep ? "kept-for-replay" : "outbox-replay-failed", { id: it.id, err: String(err?.message || err).slice(0, 120) });
      } finally {
        state.inflightUids.delete(it.id);
        if (keep) {
          keptForReplay.add(it.id);
          pendingVoiceRetry(it.id, { force: true });
        } else {
          outbox.del(it.id);
          if (!replayed && !discardedUids.has(it.id)) failPendingVoice(it.id); // refused for good: the bubble says so
          else dropPendingVoice(it.id);
        }
        if (voiceWaiting.delete(it.id)) deliveries.retryNow(); // a typed one behind it may go now
      }
    }
  } finally {
    registered();
    state.replayingOutbox = false;
    if (voiceWaiting.size) {
      voiceWaiting.clear(); // only for this pass: never a hold that outlives it
      deliveries.retryNow();
    }
  }
}

// ---------- cut-off recordings (cutoff.js) ----------
// A recording the user did not end (the app went to the background, the phone locked, an
// audio interruption, the mic stopped) is finished at once with what was captured, put in
// the outbox before anything else can drop it, transcribed, and sent to the session it was
// recorded for, marked "[recording cut off]". Short, quiet or stale, it is kept. A send that
// fails is tried again until it goes out; a page frozen first sends it on return, a reload
// from the outbox. client.log: cut-kept when it is kept, cut-capture once it is settled.
const cutPending = new Map(); // id -> item, also when IndexedDB is unavailable
const cutShown = new Set(); // ids whose bubble is on screen
const cutRetry = { timer: null, ms: 0 };

/** The outbox record of a cut item (only what IndexedDB can store). */
function cutRecord(it) {
  const { id, sid, cut, kind, sec, prefix, early, relayFrom, path, wav, words, created } = it;
  return { id, sid, cut, kind, sec, prefix, early, relayFrom, path, wav: wav || null, words: words ?? null, created };
}

/** Finish whatever is being recorded right now as a cut-off message. Returns the item, or
 * null when nothing was in progress (or the ordinary release took a press that is no hold). */
function cutCapture(cause, { stopped = false } = {}) {
  const d = state.dict;
  const h = state.hold;
  // A Bluetooth button still holds the press after the app leaves the screen (its release
  // still arrives): the recording goes on, and is cut only if the shell reports capture
  // stopped (stopped). The app's own leaving comes before the shell's background keep, so
  // nativeKeepsCapture cannot answer for it yet.
  const buttonHeld = Boolean(h && !h.released && h.button && hp?.pts.has("remote"));
  h?.tailDone?.("cut"); // a hold in its grace tail is sent now with what it has (micRelease)
  // The native mic stops in the background, unless the shell keeps it (nativeKeepsCapture:
  // then the clip or message goes on and nothing is cut).
  const captureStops = cause === "background" ? stopped || (!buttonHeld && Boolean(vad.native) && !nativeKeepsCapture()) : cause === "closed" ? Boolean(vad.native) : cause === "interrupted" || cause === "mic-stopped";
  const target = cutTarget({
    cause,
    hold: h ? { confirmed: h.confirmed, released: h.released, cancelled: h.cancelled, gesture: h.gesture, error: h.error, button: buttonHeld } : null,
    seg: Boolean(state.seg && !(h && state.seg.overlappedHold)), // a clip that is a press's audio goes with the press
    standbyIdle: standbyIdle(),
    dict: Boolean(d && (d.parts.length || d.inflight)),
    captureStops,
  });
  if (buttonHeld && !target) clog("cut-spared", { cause, kind: "hold", why: "button-held" }); // recording on: the button's release sends it
  // The session it was recorded for (an open message has its own target).
  const sid = d ? d.relayTo?.id || d.sid : state.activeId;
  if (target === "release" || (target === "hold" && !sid && ["background", "closed", "focus-lost"].includes(cause))) {
    micRelease(); // not a hold yet, swiped, or no session to send to: as before
    return null;
  }
  if (!target || !sid) return null;
  let pcm = new Float32Array(0);
  let uid = newUtteranceId();
  let kind = "handsfree";
  let early = false;
  if (target === "hold") {
    h.released = true;
    clearTimeout(h.timer);
    clearTimeout(h.bargeTimer);
    pcm = h.viaVad ? concatPcm(h.frames) : ptt.peek();
    uid = h.uid;
    kind = "hold";
    state.hold = null;
    if (h.viaVad) state.vadSuppress = true;
    else ptt.release().catch(() => {});
    if (state.seg) endSegment(); // the hold has this audio
    stopPartial(true);
  } else if (target === "seg") {
    const seg = state.seg;
    pcm = concatPcm([...(seg.early?.pre || []), ...seg.frames]);
    uid = seg.uid;
    early = Boolean(d && d.early === seg.uid); // the clip holds "Hey X": only the words after it count
    state.vadSuppress = true;
    endSegment();
  }
  vad.dropUtterance?.(); // the detector's half of this utterance must not come back as a new one
  let prefix = "";
  let relayFrom = null;
  if (d) {
    // An open message: the words already heard, the parts still being transcribed, then this clip.
    const inflight = [...(d.pcm?.entries() || [])].sort((a, b) => a[0] - b[0]).map((e) => e[1]);
    if (inflight.length) pcm = concatPcm([...inflight, pcm]);
    prefix = joinParts(d.parts);
    if (d.relayTo) relayFrom = displayName(state.sessions.find((x) => x.session_id === state.activeId) || {}) || "";
    kind = d.kind;
    d.finishing = "cut";
    endDictation(d); // parts still in flight are dropped there: they are in this clip
  }
  const sec = +(pcm.length / 16000).toFixed(1);
  if (!pcm.length && !prefix) {
    clog("cut-capture", { cause, kind, sec, path: micPath(), sent: false, why: "no-audio" });
    renderMic();
    renderCancel();
    return null;
  }
  state.handledUids.add(uid); // a late ordinary end of the same recording is dropped
  const it = { id: uid, sid, cut: cause, kind, sec, prefix, early, relayFrom, path: micPath(), wav: pcm.length ? wavBlob(pcm, 16000) : null, words: null, created: Date.now() };
  cutPending.set(uid, it);
  it.saved = outbox.put(cutRecord(it)); // before anything else: a freeze or a reload must not lose it
  clog("cut-kept", { cause, kind, sec, prefix: Boolean(prefix), here: sid === state.activeId });
  renderMic();
  renderStatus();
  renderCancel();
  deliverCut(it);
  return it;
}

/** Transcribe (once) and send a cut item to its own session. On a network failure it stays
 * in the outbox and is tried again; a refusal is shown with its words, never dropped silently. */
async function deliverCut(it) {
  if (state.inflightUids.has(it.id)) return "busy";
  state.inflightUids.add(it.id);
  if (!cutPending.has(it.id)) cutPending.set(it.id, it);
  it.attempts = (it.attempts || 0) + 1;
  try {
    await it.saved;
    let words = it.words;
    if (words == null) {
      let clip = "";
      if (it.wav) {
        const meta = { uid: it.id, session_id: it.sid, mode: "cut", cut: it.cut, stats: null };
        if (it.early) {
          const r = await withNetworkRetry(() => api.sttWake(it.wav, { meta, wake: currentWakeTargets() }), "stt");
          clip = r.wake?.id === it.sid ? wakePayload(r.wake.rest) || "" : r.text;
        } else if (cutChecksWake(it)) {
          // A press's own clip: "Hey <agent>" at its start is a wake, as on a release (the
          // bridge holds mode "cut" to the press rule: the very first words only).
          const targets = currentWakeTargets();
          const r = await withNetworkRetry(() => api.sttWake(it.wav, { meta, wake: targets.length ? targets : null }), "stt");
          clip = r.text;
          const w = r.wake?.id && reachableWakeIds().has(r.wake.id) ? r.wake : null; // a target gone: sent as usual
          const act = cutWakeAction(it, w, w ? wakePayload(w.rest || "") : "");
          if (act) {
            clog("cut-wake", { id: w.id, name: w.name, action: act.action, same: w.id === it.sid || undefined });
            if (it.sid === state.activeId) clearPartialLine();
            if (act.action === "wake") {
              settleCut(it, false, "wake");
              await onWake(w, { prior: priorMode() });
              return "wake";
            }
            if (act.action === "drop") return settleCut(it, false, "wake-late");
            it.sid = act.sid;
            clip = act.words;
          }
        } else {
          clip = await withNetworkRetry(() => api.stt(it.wav, undefined, meta), "stt");
        }
      }
      words = cutWords(it.prefix, clip);
      if (it.sid === state.activeId) clearPartialLine();
      if (!words) {
        addLine(`A recording was ${cutLabel(it.cut)} before any words were heard.`, "command");
        return settleCut(it, false, "empty");
      }
      it.words = words;
      it.wav = null;
      it.saved = outbox.put(cutRecord(it)); // a retry sends these words, without a second transcription
    }
    const here = it.sid === state.activeId;
    let bubble = null;
    if (here && !cutShown.has(it.id)) {
      cutShown.add(it.id);
      bubble = addMessage("user", words, null, null, { source: cutLabel(it.cut) });
    }
    const agent = cutAgentText(words);
    await it.saved; // the words are stored before the send can delete the item
    const r = await sendText(it.relayFrom != null ? relayText(agent, it.relayFrom) : agent, { uid: it.id, to: it.sid, durable: true, bubble, shown: bubble ? words : null, sound: false, said: it.created || null });
    if (r === "sent" || r === "dup") {
      if (!here && r === "sent") cutSentChip(it);
      cutRetry.ms = 0;
      return settleCut(it, true, r);
    }
    if (r === "refused") {
      addLine(`Not sent (${cutLabel(it.cut)}): "${words}"`, "error");
      return settleCut(it, false, "refused");
    }
    scheduleCutRetry(it, r);
    return "retry";
  } catch (err) {
    scheduleCutRetry(it, String(err?.message || err));
    return "retry";
  } finally {
    state.inflightUids.delete(it.id);
  }
}

/** One cut-capture event per recording, once its fate is known; the item leaves the outbox. */
function settleCut(it, sent, why) {
  cutPending.delete(it.id);
  outbox.del(it.id);
  clog("cut-capture", { cause: it.cut, kind: it.kind, sec: it.sec, path: it.path, sent, why, attempts: it.attempts, delayMs: Date.now() - it.created, chars: it.words?.length || 0 });
  return sent ? "sent" : why;
}

function scheduleCutRetry(it, why) {
  clog("cut-retry", { id: it.id, attempt: it.attempts, why: String(why).slice(0, 120) });
  if (cutRetry.timer) return;
  cutRetry.ms = nextCutRetryMs(cutRetry.ms);
  cutRetry.timer = setTimeout(() => {
    cutRetry.timer = null;
    replayCuts();
  }, cutRetry.ms);
}

/** The session on screen is another one: say where the cut message went. */
function cutSentChip(it) {
  const s = state.sessions.find((x) => x.session_id === it.sid);
  const name = s ? displayName(s) : "its session";
  const el = document.createElement("div");
  el.className = "line relay-chip";
  el.append(`${cutLabel(it.cut)}: “${it.words}” `);
  const b = document.createElement("button");
  b.type = "button";
  b.className = "btn ghost small";
  b.textContent = `Sent to ${name}`;
  b.addEventListener("click", () => selectSession(it.sid, { by: "chip" }));
  el.appendChild(b);
  placeItem(el);
  viewContent();
}

/** Every cut item not being handled right now: from the outbox, and from memory in case
 * IndexedDB could not keep it. */
async function replayCuts() {
  if (state.replayingCuts) return;
  state.replayingCuts = true;
  try {
    const items = new Map(cutPending);
    for (const it of await outbox.all()) if (it.cut && !items.has(it.id)) items.set(it.id, it);
    for (const it of items.values()) {
      if (state.inflightUids.has(it.id) || liveDictKeeps.has(it.id)) continue; // a message still being taken here
      if (state.sentUids.has(it.id)) {
        settleCut(it, true, "dup");
        continue;
      }
      await deliverCut(it);
    }
  } finally {
    state.replayingCuts = false;
  }
}
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") {
    setTimeout(replayCuts, 0); // frozen before it went out: now
    setTimeout(() => outbox.all(), 0); // deletes that did not land while hidden: again now
    setTimeout(() => deliveries.retryNow(), 0); // and any message still on its way
  }
});
window.addEventListener("pagehide", () => cutCapture("closed"));
// Capture ends while something is being said: the shell stopped it for the background, or
// an interruption (a call, Siri) took the audio.
nativeMic.onEvent((e) => {
  if (e.type === "interrupted") cutCapture("interrupted");
  else if (e.type === "captureStopped" && e.why === "background") cutCapture("background", { stopped: true });
});
window.addEventListener("fvnative", (e) => e.detail?.type === "audioInterrupted" && cutCapture("interrupted"));

function onStreamStatus(status, info) {
  clog("ws-" + status, status === "closed" ? { ...wsClosedExtra(info), ...(info?.silentMs != null ? { silentMs: info.silentMs } : {}), ...(info?.replaced ? { replaced: true } : {}) } : info && typeof info === "object" && !(info instanceof Error) ? info : {});
  if (status === "dead") reloadForDeadLink(info?.reason || "dead");
  if (status === "open") {
    const ci = clientInfo();
    clog("client-info", { shellBuild: ci.shellBuild, webVersion: ci.webVersion });
  }
  // Connected after a reload into a new build or a bridge restart: a quiet line says it is done (a
  // no-op unless "Updating the app now" came first).
  if (status === "open") setTimeout(announceComplete, 1500);
  if (status === "open" && !state.coldChecked) {
    state.coldChecked = true;
    // A cold start sees what came while the app was closed; an outage the last page did not
    // see the end of (killed or reloaded out of service) is caught up first.
    setTimeout(async () => {
      if (linkOutage.cur && !state.disconnected) await catchUpAfterOutage("boot");
      checkUnheard("load");
    }, 2500);
  }
  if (status === "closed") {
    // A socket silent past its pong limit is said closed 10 s into the silence: count from there.
    const since = info?.since && info.since < Date.now() ? info.since : 0;
    if (!state.disconnected) {
      state.disconnectedAt = since || Date.now();
      state.disconnected = {
        midTurn: state.awaitingReply,
        delivered: state.currentTurn ? state.typedTurns.has(state.currentTurn) : false,
      };
      noteOutage("stream");
    }
    setUpdating(true, since);
    syncSound(); // a dropped link is not thinking; the thinking sound resumes when the link is back
    syncLinkSound();
  } else if (status === "open" && state.disconnected) {
    const lost = state.disconnected;
    state.disconnected = null;
    syncLinkSound();
    // Away (locked, another app) is not quiet when the outage mattered to the user (driving, a
    // reply being waited for or heard): the way back speaks (catchUpAfterOutage).
    if (!outageIsHis()) goQuietIfAway("reconnect");
    syncSound();
    afterReconnect(lost);
  }
}

async function afterReconnect(lost) {
  let id = state.activeId;
  try {
    await waitForBridge(30000);
    const r = id ? await api.attach(id) : null; // relay sessions re-attach by session id
    if (r?.session_id && r.session_id !== id && id === state.activeId) {
      // Replaced while the link was down (/clear, then a bridge restart): follow the new id.
      onRebound({ old_session_id: id, session_id: r.session_id, message: REBOUND_MESSAGE });
      id = r.session_id;
    }
  } catch (err) {
    // Not back yet: the link banner says so and goes when it is. Back but the session did
    // not reopen: say that, with what to do.
    if (isNetErr(err) || /did not come back/.test(String(err?.message))) {
      clog("ui-error", { where: "reconnect", err: String(err?.message || err).slice(0, 300) });
      setLinkDown(true, "reconnect");
    } else showError(`Couldn't reopen ${nameOf(id)} after the reconnect. Pick it again in Sessions.`, err, "reconnect");
  }
  setUpdating(false);
  if (id !== state.activeId) return;
  if (state.openTurn?.sid !== id || state.openTurn.turnId !== state.currentTurn) {
    // No turn_open on this connection: nothing of ours is running any more.
    state.awaitingReply = false;
    state.currentTurn = null;
  }
  renderStatus();
  await loadTranscript(id);
  loadSessions();
  // Messages not yet delivered go again by themselves (same ids: the bridge never types one
  // twice); the user is never asked to repeat. Their bubbles came back with the transcript. Kept
  // recordings are listed first, so a typed message made after one waits for it (in order).
  replayOutbox();
  await Promise.race([state.outboxReady, sleepMs(3000)]);
  deliveries.retryNow();
  setOffline(false);
  micAutoNow("ws-reconnect"); // a dropped mic comes back with the link
  await catchUpAfterOutage("reconnect");
  checkUnheard("reconnect");
  maybeReloadForNewVersion();
}

const CATCHUP_SEND_WAIT_MS = 8000; // the user's kept messages go first: wait this long for them to be accepted
const OTHERS_MAX = 6; // other sessions asked about on the way back
const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));

/** The way back after an outage (catchup.js): the user's kept messages first (in order, by
 * themselves), then, in this order and once each: the reply cut mid-speech (from the sentence
 * that was cut, "From earlier:"), the replies of this session that came meanwhile, other
 * sessions' replies as their notices, and one short line when something happened. Spoken only
 * when the outage mattered to the user (recording, sending, waiting or listening around it,
 * or in a live conversation; or used voice in the last 45 minutes, the old rule), else shown
 * and outlined as unheard (the usual rules then). Locked or in another app with the page
 * awake, replies go to the shell's background voice as any reply does (speechGate). */
async function catchUpAfterOutage(why) {
  const o = linkOutage.cur;
  if (!o || state.catchingUp || linkDownNow()) return;
  state.catchingUp = true;
  linkOutage.cur = null;
  saveOutage();
  const backAt = Date.now();
  try {
    offlineOver(); // a phone voice loaded only for the outage goes again
    const id = state.activeId;
    // The user's kept messages first: replayed and posted in order (delivery.js), each once.
    for (const t0 = Date.now(); Date.now() - t0 < CATCHUP_SEND_WAIT_MS; await sleepMs(250)) {
      const waiting = deliveries.pending().some((x) => !x.posted && (x.order ?? x.created ?? 0) <= backAt);
      if (!waiting && !state.replayingOutbox && !state.replayingCuts && !voiceWaiting.size) break;
    }
    const sent = [...deliveries.items.values()].filter((x) => x.posted && (x.order ?? x.created ?? 0) >= o.at && (x.order ?? x.created ?? 0) <= backAt).length;
    if (sent) o.sentDuring = true;
    const his = outageIsHis(o) || Date.now() - (state.lastVoiceSendAt || 0) < 45 * 60 * 1000;
    const isSpoken = (t, i) => spokenKeys.has(`${t}:${i}`) || queuedKeys.has(`${t}:${i}`);
    // The session on screen.
    let plan = { items: [], cutTurns: [], missedTurns: [] };
    if (id) {
      let rec = [];
      try {
        rec = await api.receipts(id);
      } catch {}
      const runs = receiptRuns(rec);
      const cuts = linkCuts.forSid(id, o.at - CUT_MARGIN_MS);
      plan = catchUpPlan({
        cuts, receipts: rec, outageAt: o.at, markerAtDrop: o.markers?.[id] || 0, isSpoken,
        seen: (t) => (o.seen?.[t] ?? -1),
        skipTurn: (r) => isQuietTurn(r.turn_id) || quietReceipt(r, runs),
      });
      linkCuts.drop(cuts.map((c) => `${c.turn_id}:${c.index}`)); // planned now, or never: its bubble stays outlined
    }
    // Other sessions the user was talking to: their replies are held as their notices (never read out here).
    const talked = new Set([
      ...Object.entries(o.markers || {}).filter(([, t]) => o.at - t < 2 * 3600 * 1000).map(([s]) => s),
      ...[...deliveries.items.values()].filter((x) => (x.order ?? x.created ?? 0) >= o.at - 60000).map((x) => x.sid),
      ...awaitReply.keys(),
    ]);
    talked.delete(id);
    const sessions = [];
    await Promise.all([...talked].filter(Boolean).slice(0, OTHERS_MAX).map(async (sid) => {
      try {
        const s = state.sessions.find((x) => x.session_id === sid);
        sessions.push({ sid, name: s ? displayName(s) : "Another session", receipts: await api.receipts(sid) });
      } catch {}
    }));
    const others = othersMissed({ sessions, outageAt: o.at, isSpoken, skipTurn: (r) => isQuietTurn(r.turn_id) || quietReceipt(r, receiptRuns(sessions.find((s) => s.receipts.includes(r))?.receipts)) });
    for (const s of others) for (const t of s.turns) for (const x of t.sentences) holdForSession(s.sid, x.text, { turn_id: t.turn_id, index: x.index, at: t.at, outage: true });
    if (id !== state.activeId) return clog("catch-up", { why, moved: true });
    const sayLine = !o.deploy && !state.talkMuted && prefs.get("backOnlineSay", true) !== false;
    const line = sayLine ? backOnlineLine({ sent, replies: plan.missedTurns.length, others: others.map((s) => s.name) }) : "";
    clog("catch-up", { why, ms: backAt - o.at, cut: plan.cutTurns.length, missed: plan.missedTurns.length, items: plan.items.length, others: others.length, sent, line: Boolean(line), his, quiet: Boolean(state.quiet), hidden: document.visibilityState === "hidden" });
    const set = (state.announcedUnheard ||= new Set());
    for (const t of [...plan.cutTurns, ...plan.missedTurns]) set.add(t);
    if (!his) {
      // Not the user's concern right now: shown and outlined as unheard, said by the usual rules later.
      for (const x of plan.items) markUnplayed(msgForItem({ meta: { ...x.meta, sid: id } }), true);
      return;
    }
    if (line) speakSystem(line, { outage: true });
    for (const x of plan.items) speak(x.text, id, { ...x.meta });
  } catch (err) {
    clog("catch-up-failed", { why, err: String(err?.message || err).slice(0, 160) });
  } finally {
    state.catchingUp = false;
  }
}

// ---------- replies not yet heard ----------
// Replies that were never played (voice off, app closed, muted, cut) stay unheard until
// played or visibly read (the newest reply in view for 3 s with the page in the
// foreground; see unheard.js). On load, reconnect, reload, voice on and the first touch
// after being away, the ones after the user's last message are spoken (deliverUnheard), only
// once the user is back and voice is on: never on its own while the user is away.
setInterval(() => {
  const t = document.getElementById("transcript");
  if (!t) return;
  const box = t.getBoundingClientRect();
  const items = [];
  const byId = new Map();
  for (const el of t.querySelectorAll(".msg.assistant.unplayed:not(.live)")) {
    if (!mostlyVisible(el.getBoundingClientRect(), box)) continue;
    const id = rkOf(el);
    byId.set(id, el);
    items.push({ id, words: wordCount(msgText(el)), speaking: el.classList.contains("playing") });
  }
  const fg = document.visibilityState === "visible" && !state.quiet;
  const done = readDwell.tick(items, Date.now(), fg, view.armed);
  for (const id of done) markRead(byId.get(id), "dwelled");
}, 100);

/** The spoken catch-up, if one is waiting and the user is here: talk-back on, page visible, not
 * away. Otherwise it stays pending until the next tap or voice-on. Oldest first, with no
 * preface (all are after the user's last message; see prefacePlan). */
function deliverUnheard() {
  const p = state.pendingUnheard;
  if (!p || state.quiet || state.hold || !speakHere()) return;
  const act = unheardAutoplay({ talkback: !state.talkMuted, visible: document.visibilityState === "visible", away: !touchedRecently() });
  if (act !== "speak") return;
  state.pendingUnheard = null;
  const set = (state.announcedUnheard ||= new Set());
  // A message may have been sent since these were found: the marker decides again.
  const items = speakableUnheard(p.sid, p.items.filter((x) => !set.has(x.turn_id) && !turnSpokenHere(x.turn_id)));
  if (!items.length) return;
  items.forEach((x) => set.add(x.turn_id));
  clog("unheard-autoplay", { why: p.why, n: items.length });
  // The marker kept only replies after the user's last message, so none is "from earlier": no preface.
  items.forEach((x) => {
    x.texts.forEach((t, k) => t && speak(t, p.sid, { turn_id: x.turn_id, index: k, earlier: true, at: x.at }));
  });
}

/** When a receipt turn arrived (ms): its first sentence (t0, newer bridges), else its last
 * update. */
const receiptAt = (t) => toMs(t?.t0 ?? t?.ts);

/** After a load, reconnect or reload: replies nobody heard or read are spoken
 * (see deliverUnheard), but only those that arrived after the user's last message to the session
 * (speakableUnheard); older ones stay silent. */
async function checkUnheard(why, { held = [] } = {}) {
  const id = state.activeId;
  if (!id) return;
  let rec = [];
  try {
    rec = await api.receipts(id);
  } catch {
    if (!held.length) return;
  }
  if (id !== state.activeId) return;
  const queued = new Set([...state.quietHeld, ...state.held].map((x) => x.meta?.turn_id));
  const miss = pickUnheard(rec, {
    announced: state.announcedUnheard,
    spokenHere: (tid) => turnSpokenHere(tid) || queued.has(tid) || quietTurns.has(tid),
  }).sort((x, y) => (x.ts || 0) - (y.ts || 0));
  // Held replies of this session (a chip while the user was elsewhere) join the same set by turn.
  const heldBy = new Map();
  for (const it of held) {
    const tid = it.meta?.turn_id;
    if (tid == null || state.announcedUnheard?.has(tid)) continue;
    const e = heldBy.get(tid) || { turn_id: tid, texts: [], ts: 0, at: it.meta.at ?? null };
    e.texts[it.meta.index ?? e.texts.length] = it.text;
    heldBy.set(tid, e);
  }
  if (!miss.length && !heldBy.size) return;
  if (miss.length) clog("unheard-reply", { why, n: miss.length, turn: miss[miss.length - 1].turn_id });
  const bubbles = [...document.querySelectorAll("#transcript .msg.assistant")].filter((b) => !silentEl(b));
  const byTurn = (tid) => bubbles.find((b) => b.dataset.turnId === tid);
  const unmatched = miss.filter((t) => !byTurn(t.turn_id));
  // Same read model as the outlines: a reply already read is not spoken.
  const stillUnread = new Set(miss.filter((t) => byTurn(t.turn_id) && !isRead(byTurn(t.turn_id))).map((t) => t.turn_id));
  miss.forEach((t) => markUnplayed(byTurn(t.turn_id), true));
  // History bubbles carry no turn id: the newest ones stand for the replies not matched.
  const stand = unmatched.length ? bubbles.filter((b) => !b.dataset.turnId).slice(-unmatched.length) : [];
  stand.forEach((b) => markUnplayed(b, true));
  unmatched.forEach((t, i) => stand[i] && !isRead(stand[i]) && stillUnread.add(t.turn_id));
  unmatched.forEach((t) => !stand.length && stillUnread.add(t.turn_id));
  const found = miss.filter((t) => stillUnread.has(t.turn_id)).map((t) => ({ turn_id: t.turn_id, texts: t.texts || [], at: receiptAt(t) }));
  for (const e of heldBy.values()) {
    const have = found.find((x) => x.turn_id === e.turn_id);
    if (have) have.texts = have.texts.some(Boolean) ? have.texts : e.texts;
    else if (!(byTurn(e.turn_id) && isRead(byTurn(e.turn_id))) && !miss.some((t) => t.turn_id === e.turn_id)) found.push({ turn_id: e.turn_id, texts: e.texts, at: e.at });
  }
  // The caught-up marker: replies from before the user's last message here are not spoken.
  const items = speakableUnheard(id, found, (x) => x.at);
  if (!items.length) return;
  const prev = state.pendingUnheard;
  const merged = prev && prev.sid === id ? [...prev.items.filter((x) => !items.some((y) => y.turn_id === x.turn_id)), ...items] : items;
  state.pendingUnheard = { items: merged, sid: id, why };
  deliverUnheard();
}

async function waitForBridge(maxMs) {
  const t0 = Date.now();
  for (let delay = 300; ; delay = Math.min(2000, delay * 1.6)) {
    try {
      const h = await api.health(2000);
      if (!h.draining) return h;
    } catch {}
    if (Date.now() - t0 > maxMs) throw new Error("bridge did not come back");
    await new Promise((r) => setTimeout(r, delay));
  }
}

/** Why a reload must wait right now (micstart.js reloadHold), or null. A deploy reload
 * under the user was 12 of 77 visible mic failures: never while recording,
 * a reply is playing, or listening is on and speech was heard in the last minute. */
function reloadHoldNow(waitedMs = 0, busy = false) {
  return reloadHold({
    recording: dictating(),
    playing: queue.isActive,
    busy,
    listening: Boolean(state.micOn),
    speechAgoMs: Date.now() - (state.lastSpeechStartAt || 0),
    waitedMs,
  });
}
/** The iPhone app is in the background (another app, or locked). A reload there boots the
 * page hidden, where it can lose a live conversation's audio and be frozen by iOS for the
 * whole absence (once 5 minutes of silence after a deploy reload). Update
 * reloads wait for the return. */
function hiddenInApp() {
  return nativeAudioAvailable() && document.visibilityState === "hidden";
}
/** Log why a reload waits, once per reason. */
function noteReloadHold(why, hold, t) {
  if (!hold || t.held === hold) return;
  t.held = hold;
  clog("reload-held", { why, reason: hold });
}

// A deploy can change the web client too. Reload into it once nothing is in flight.
async function maybeReloadForNewVersion(h = null) {
  if (!PAGE_VERSION || MOCK) return;
  try {
    h = h || (await api.health(2000));
  } catch {
    return;
  }
  if (!h.web_version || h.web_version === PAGE_VERSION || state.reloadPending) return;
  // Never reload under the user: wait until nobody is talking, nothing is being sent or
  // spoken and no turn is in flight, for 2 s in a row; then save the voice state.
  state.reloadPending = true;
  clog("update-waiting-for-quiet");
  let quietSince = 0;
  const t0 = Date.now();
  const note = {};
  const timer = (state.reloadTimer = setInterval(() => {
    const busy = dictating() || state.awaitingReply || queue.isActive || state.transcribing > 0 || state.pendingResend || hiddenInApp();
    if (busy) {
      quietSince = 0;
      return;
    }
    const hold = reloadHoldNow(Date.now() - t0);
    noteReloadHold("update", hold, note);
    if (hold) {
      quietSince = 0;
      return;
    }
    // Same rule as deploys: 2 minutes without talking, sending or a reply playing. A
    // reload 2 s into a pause cut the user off mid-conversation.
    quietSince ||= Math.max(Date.now(), (state.lastVoiceActivityAt || 0));
    if (Date.now() - Math.max(quietSince, state.lastVoiceActivityAt || 0) < 120000) return;
    clearInterval(timer);
    saveVoiceStateForReload();
    announceUpdating("reload").then(() => location.reload());
  }, 250));
}

/** Reload into the new build at the next short gap (3 s without talking, sending or a reply
 * playing), not after the 2 quiet minutes of the automatic path. The bridge's `reload_now`
 * event and the Settings "Update now" button both come here. */
function reloadNow(why = "reload-now") {
  if (state.reloadNowTimer) return;
  clearInterval(state.reloadTimer); // the slow path is replaced
  state.reloadPending = true;
  clog("reload-now-waiting", { why });
  let quietSince = 0;
  const t0 = Date.now();
  const note = {};
  state.reloadNowTimer = setInterval(() => {
    const busy = dictating() || queue.isActive || state.transcribing > 0 || state.hold || state.seg || state.pendingResend || hiddenInApp();
    if (busy) return void (quietSince = 0);
    // The deploy's --reload-now still never reloads while the mic is in use: listening with
    // speech in the last minute waits too (not a manual Update now press).
    const hold = why === "button" ? null : reloadHoldNow(Date.now() - t0);
    noteReloadHold(why, hold, note);
    if (hold) return void (quietSince = 0);
    quietSince ||= Date.now();
    if (Date.now() - quietSince < 3000) return;
    clearInterval(state.reloadNowTimer);
    saveVoiceStateForReload();
    announceUpdating("reload").then(() => location.reload());
  }, 250);
}

function renderBuildInfo() {
  const info = $("buildInfo");
  if (!info) return;
  const cur = PAGE_VERSION ? PAGE_VERSION.slice(0, 7) : "dev";
  const latest = state.webVersion;
  const differs = Boolean(PAGE_VERSION && latest && latest !== PAGE_VERSION);
  info.textContent = differs ? `This page runs build ${cur}; the bridge has ${latest.slice(0, 7)}.` : `Build ${cur}, up to date.`;
  $("updateNowBtn").hidden = !differs;
}

// ---------- update announcements ----------
// A quiet line, never spoken: "Updating the app now" right before a reload into a new build
// (or when the bridge says it is restarting), "Update complete" once the new build is loaded
// and connected. Builds and reloads are the app's business, not the user's. One
// pair per update: a reload and a bridge restart in the same deploy do not show twice.
const ANN_KEY = "fleetvoice.updating";
function annGet() {
  try {
    return JSON.parse(sessionStorage.getItem(ANN_KEY) || "null") || {};
  } catch {
    return {};
  }
}
function annSet(v) {
  try {
    sessionStorage.setItem(ANN_KEY, JSON.stringify(v));
  } catch {}
}

async function announceUpdating(why) {
  const a = annGet();
  const recent = Date.now() - (a.saidAt || 0) < 90000;
  annSet({ ...a, pending: true, saidAt: recent ? a.saidAt : Date.now(), from: PAGE_VERSION, why });
  clog("update-announce", { why, shown: !recent });
  if (!recent) addLine("Updating the app now.", "command", { key: "update" });
}

async function announceComplete() {
  const a = annGet();
  if (!a.pending || Date.now() - (a.saidAt || 0) > 10 * 60 * 1000) return;
  annSet({ ...a, pending: false });
  let built = null;
  try {
    built = (await api.health(2000))?.web_built || null;
  } catch {}
  const when = built ? new Date(built).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }) : null;
  clog("update-complete", { from: a.from, to: PAGE_VERSION });
  addLine(`Update complete: build ${PAGE_VERSION ? PAGE_VERSION.slice(0, 7) : "?"}${when ? `, ${when}` : ""}.`, "command", { key: "update" }); // in place of "Updating"
}

/** What a reload must not lose: hands-free on, the session, words in the text field. */
function saveVoiceStateForReload() {
  try {
    sessionStorage.setItem("fleetvoice.resume", JSON.stringify({
      t: Date.now(), micOn: state.micOn, handsFree: Boolean(state.micOn && !state.standby), activeId: state.activeId,
      typed: $("typeInput").value || "", partial: document.getElementById("partialLine")?.textContent || "",
    }));
  } catch {}
  clog("update-reload", { micOn: state.micOn });
  flushClientLog();
}

/** After an update reload: bring hands-free back, keep any words ("Update complete" is said on connect). */
async function restoreAfterReload() {
  let saved = null;
  try {
    saved = JSON.parse(sessionStorage.getItem("fleetvoice.resume") || "null");
    sessionStorage.removeItem("fleetvoice.resume");
  } catch {}
  if (!saved || Date.now() - saved.t > 5 * 60 * 1000) {
    // Any other load: Waiting for Hey comes back unless the mic was left off (hands-free does
    // not survive a reload).
    saved = state.voiceOff ? null : { micOn: true };
    if (!saved) return;
  } else {
    setTimeout(() => checkUnheard("reload"), 1500);
    window.fvToast?.("Updated", "info");
  }
  restoreScroll(); // where the user was in the transcript
  // The typed words are already back as the session's draft; anything else goes to the draft
  // of the session they were for.
  const forSid = saved.activeId === undefined ? state.activeId : saved.activeId;
  const f = $("typeInput");
  if (saved.typed && !drafts.get(forSid).includes(saved.typed)) addToDraft(forSid, saved.typed);
  if (saved.partial) addToDraft(forSid, saved.partial);
  if (f.value) fitTypeField();
  if (!saved.micOn || state.voiceOff) return;
  if (saved.handsFree) {
    // Hands-free never survives a reload: back Waiting for Hey, and the end is announced.
    clog("handsfree-not-restored");
    setTimeout(() => handsFreeAnnounce(false, "reload"), 1500);
  }
  try {
    await startHandsFree();
  } catch {}
  // Wait for real audio; a browser that wants a tap first gets one big button.
  await new Promise((r) => setTimeout(r, 2000));
  const flowing = state.micOn && performance.now() - (state.lastFrameAt || 0) < 1500;
  clog("update-restored", { micOn: state.micOn, flowing });
  if (flowing) {
    cues.unlock();
    cues.chime("typed"); // soft "back" chime, nothing spoken
    return;
  }
  if (window.fvNative) {
    // The app needs no tap to start the mic: keep retrying; the button only if that fails.
    state.resumeAfterGiveUp = true;
    state.micError = state.micError || true;
    micAutoNow("update-restored");
    return;
  }
  showResumeButton();
}

function showResumeButton() {
  if (state.micBlocked) return; // the mic button says what to do instead (I4)
  let b = document.getElementById("resumeListening");
  if (!b) {
    b = document.createElement("button");
    b.id = "resumeListening";
    b.type = "button";
    b.className = "resume-btn";
    b.textContent = "Resume listening";
    document.body.appendChild(b);
    b.addEventListener("click", async () => {
      b.remove();
      unlockAudio();
      if (state.micOn) await rearmMic("resume-tap");
      else await startHandsFree();
      cues.chime("typed");
    });
  }
}

// ---------- sessions ----------
/** "HomeBot on kitchenmac" for the conversation header. */
function headerName(s) {
  return s.machine ? `${displayName(s)} on ${machineLabel(s)}` : displayName(s);
}

/** The header title: the agent's name on one line, its machine as a small line under it. */
function showHeaderName(s, el = $("activeName")) {
  el.textContent = displayName(s);
  el.title = headerName(s);
  if (s.machine) el.append(Object.assign(document.createElement("span"), { className: "an-machine", textContent: machineLabel(s) }));
}

function machineLabel(s) {
  const name = s.machine_display || s.machine || "";
  return s.machine_emoji ? `${s.machine_emoji} ${name}` : name;
}

function displayName(s) {
  return s.name || s.summary || cwdTail(s.cwd) || (s.session_id || "").slice(0, 8);
}
function cwdTail(cwd) {
  return (cwd || "").split("/").filter(Boolean).slice(-2).join("/");
}

async function loadSessions({ quiet = false } = {}) {
  const pins = loadPins();
  settingsSync.sync(); // settings an agent or another device changed (settings.js); never throws
  const asked = Date.now();
  try {
    state.sessions = (await api.sessions()).map(settleNeed); // a need of "none" is not blocked (W39)
    state.rosterAt = asked;
    voicesTookEffect(syncVoices(state.voiceBy, state.sessions, { askedAt: asked, editedAt: voiceEdits.at, clamp: clampSpeed }));
    clearLine("sessions-failed");
  } catch (err) {
    clog("sessions-load-failed", { err: String(err?.message || err) });
    if (isNetErr(err)) linkFailed("sessions", err, asked); // the banner says it, once, if it lasts
    else if (!quiet) addLine(plainError("Couldn't load the sessions. Retrying.", err), "error", { key: "sessions-failed" });
  }
  await pins;
  seedPins();
  learnPins();
  renderRoster();
  const a = state.sessions.find((s) => s.session_id === state.activeId);
  if (a) showHeaderName(a);
  blockedNote(); // a session newly blocked on a prompt: one spoken line in the next gap
  noteRenameFailures();
  warmHistories();
}

// A "rename when it is idle" that gave up (the bridge's rename_failed on the row) is said once
// in the status line, never silently dropped.
const renameFailsSeen = new Set();
function noteRenameFailures() {
  for (const s of state.sessions) {
    const f = s.rename_failed;
    const key = f && `${s.session_id}:${f.at}`;
    if (!f || renameFailsSeen.has(key)) continue;
    renameFailsSeen.add(key);
    const t = renameFailedText(f.name, f.reason);
    clog("rename-gave-up", { sid: s.session_id, name: f.name, reason: f.reason });
    flash(`${s.name}: ${t}`, FLASH_ASK_MS, { title: `${s.name}: ${t}` });
  }
}

/** Open a session. by: how the user got here (blindname.js: "tap" by default, "row", "chip",
 * "swipe", "create", "restore"; blind: "voice", "wake", "button", "intent"). A blind arrival
 * says the agent's name (announceAgent), unless the caller says it itself (announce: false). */
async function selectSession(id, { offerHeld = true, by = "tap", announce = true, recent = true } = {}) {
  view.armed = false; // a switch is not a read
  const s = state.sessions.find((x) => x.session_id === id);
  if (!s) return;
  if (!isAttachable(s)) {
    addLine(notAttachableText(s, displayName(s)), "error");
    return;
  }
  if (state.activeId === id && state.stream) return closeDrawer();
  if (state.rowTalk?.sid === id && state.rowTalk.phase === "sent") state.rowTalk = null; // the user is there now
  state.interrupted = null; // a reply cut in the old session is not resumed in the new one
  dropMuteHold("switch");
  state.context = null;
  for (const it of queue.items) {
    // replies of the session being left that were queued but not heard wait there;
    // a button switch also keeps the sentence it paused (a swap back goes on from there)
    const m = it.meta || {};
    const keep = it !== queue.playing || by === "button" || by === "agent";
    if (keep && m.sid && m.sid !== id && m.turn_id != null && !m.system) holdForSession(m.sid, it.text, m);
  }
  // Sentences parked for the old session (talking, hold, quiet) wait in its chip, not here.
  const park = (x) => x.sid && x.sid !== id && x.meta?.turn_id != null && !x.meta.system;
  for (const x of state.held.filter(park)) holdForSession(x.sid, x.text, x.meta);
  state.held = state.held.filter((x) => !park(x));
  for (const x of (state.holdSpeech || []).filter(park)) holdForSession(x.sid, x.text, x.meta);
  state.holdSpeech = (state.holdSpeech || []).filter((x) => !park(x));
  for (const x of state.quietHeld.filter(park)) holdForSession(x.sid, x.text, x.meta);
  state.quietHeld = state.quietHeld.filter((x) => !park(x));
  stopThinking("switch"); // the thinking sound belongs to the turn in the session being left
  if (state.activeId && state.activeId !== id) watchAway(state.activeId); // its reply to the user's message is kept
  endWatch(id); // the main stream takes over here
  queue.flush();
  state.stream?.close();
  state.stream = null;
  swapDraft(state.activeId, id); // the field and tray stay with the session left
  state.activeId = id;
  handoffLeft(id, by); // the user's own switch away from a live handoff's agent ends it (livehandoff.js)
  handoffView(id); // the bridge knows what this page shows (a late hand_back of the agent here returns the user)
  if (recent && by !== "restore") noteTalkedTo(id, by); // chosen by the user (not the app reopening onto it)
  wakeTraceSwitch(by); // a "Hey X" that missed, then X picked by hand: the held trace is logged
  state.awaitingReply = false;
  state.currentTurn = null;
  state.openTurn = null;
  state.relayStatus = null;
  state.mutedTurns.clear();
  renderStatus(); // the old session's "thinking" does not follow here (W1); its own state comes from the roster and turn_open (W2)
  prefs.set("activeId", id);
  lockTalk?.target(id);
  buttonMap?.retarget();
  actionButton?.retarget();
  loadContext(id);
  showHeaderName(s);
  npSession(s);
  renderRoster();
  renderVoicePanel();
  renderHeldChips();
  closeDrawer();
  showKeptHistory(id).catch(() => {}); // at once, while the attach goes on (whichever is first draws it once)
  state.selecting = attachAndStream(id);
  await state.selecting;
  if (state.activeId !== id) return;
  // Replies that waited here (a chip while the user was elsewhere) are offered on arrival,
  // except after "Hey X": that switch is silent and they keep their place (arrivalPlaysHeld).
  const offer = offerHeld && arrivalPlaysHeld(by);
  if (announce) announceAgent(s, by, { replyComing: offer && heldWillSpeak(id) });
  if (offer) playSessionHeld(id);
}

async function attachAndStream(id) {
  try {
    const r = await api.attach(id);
    if (r?.session_id && r.session_id !== id && id === state.activeId) {
      // attached to the successor of a dead id: the rebound fired before we had a stream
      return onRebound({ old_session_id: id, session_id: r.session_id, message: REBOUND_MESSAGE }, { reload: true });
    }
  } catch (err) {
    const f = friendlyError(err.message, { rebound: state.rebound, sid: id });
    if (f !== String(err.message)) addLine(f, "error"); // replaced by its successor: that says it
    else showError(`Couldn't open ${nameOf(id)}.`, err, "attach");
    if (err.status === 409) return loadSessions();
  }
  if (id !== state.activeId) return;
  const stream = openStream(id);
  loadTranscript(id);
  loadVoiceFor(id);
  loadSessions(); // show it as "live here"
  await stream.whenOpen?.(3000);
}

async function createSession(name) {
  try {
    // The bridge picks cwd = ~/code/AgentOperator/voice/scratch/<slug of name> and creates it.
    const created = await api.createSession(name);
    await loadSessions();
    if (!state.sessions.some((s) => s.session_id === created.session_id)) state.sessions.unshift(created);
    await selectSession(created.session_id, { by: "create" });
    flash(`Created ${name}`);
    openNicknames(created.session_id, { created: true }); // offer nicknames right away
    return true;
  } catch (err) {
    showError("Couldn't create the session.", err, "create");
    return false;
  }
}

/** An agent made in the New agent sheet (newagent.js): show it in the list, selected. A new
 *  agent on another Mac can take a few seconds to show in that Mac's list, so look again. */
async function agentCreated(made) {
  closeDrawer();
  flash(`${made.added ? "Added" : "Created"} ${made.created}`); // added: an existing session (newagent.js)
  for (let i = 0; i < 6; i++) {
    await loadSessions();
    if (state.sessions.some((s) => s.session_id === made.session_id)) return selectSession(made.session_id);
    await new Promise((r) => setTimeout(r, 2000));
  }
  flash(`${made.created} was ${made.added ? "added" : "created"} on ${made.machine}. It will show in the list shortly.`);
}

// ---------- voice settings ----------
async function loadVoices() {
  try {
    state.voices = await api.voices();
  } catch (err) {
    state.voices = [];
    showError("Couldn't load the voice list.", err, "voices");
  }
  renderVoicePanel();
}

async function loadVoiceFor(id) {
  try {
    const v = await api.getVoice(id);
    if (v && v.voice) {
      state.voiceBy[id] = { voice: v.voice, speed: clampSpeed(v.speed ?? 1) };
      if (id === state.activeId) renderVoicePanel();
      if (queue.isActive) applyRate();
      renderTransport();
    }
  } catch {
    // fall back to the session object defaults
  }
}

// Voices changed outside this page (an agent's set_session_voice, another device): take them
// at once, and re-make the sentences of a reply not fetched yet in the new voice (voicesync.js).
function voicesTookEffect(ids) {
  for (const id of ids) {
    const v = state.voiceBy[id];
    clog("voice-synced", { id, voice: v.voice, speed: v.speed });
    if (queue.isActive) {
      queue.refreshUpcoming({ voice: v.voice, speed: v.speed }, (it) => !it.meta?.sysVoice && (it.meta?.sid === id || (it.meta?.sid == null && id === state.activeId)));
      if (id === state.activeId) applyRate();
    }
    if (id === state.activeId) {
      renderVoicePanel();
      renderVoiceSpeed();
      renderTransport();
    }
  }
}

let saveTimer = null;
function updateVoice(patch) {
  const id = state.activeId;
  if (!id) return;
  const next = { ...voiceFor(id), ...patch };
  next.speed = clampSpeed(next.speed);
  state.voiceBy[id] = next;
  voiceEdits.begin(id); // a roster asked before this save lands must not undo it (voicesync.js)
  if (patch.speed != null) renderVoiceSpeed();
  if (queue.isActive && patch.speed != null) {
    // The clips not fetched yet are made at the new speed (no request is thrown away); the
    // one sounding and the ones fetched already follow by rate (applyRate) at once.
    queue.restyleUnfetched({ speed: next.speed }, (it) => !it.meta?.sysVoice && (it.meta?.sid == null || it.meta.sid === id));
    applyRate();
  }
  if (patch.speed != null) renderTransport();
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    api.setVoice(id, next.voice, next.speed)
      .catch((e) => showError("Couldn't save the voice. Try again.", e, "set-voice"))
      .finally(() => voiceEdits.settle(id));
  }, 400);
}

const LANG = { a: "US English", b: "UK English", e: "Spanish", f: "French", h: "Hindi", i: "Italian", j: "Japanese", p: "Portuguese", z: "Chinese" };

// English voices first, as American (af_, am_) and British (bf_, bm_); saved blends under
// "My voices". Everything else is "other" (behind a disclosure).
function voiceGroups(ids, saved = new Set()) {
  const g = { mine: [], american: [], british: [], other: new Map() };
  for (const id of ids) {
    const p = id.slice(0, 2);
    if (saved.has(id) || id.startsWith("my:")) g.mine.push(id);
    else if (p === "af" || p === "am") g.american.push(id);
    else if (p === "bf" || p === "bm") g.british.push(id);
    else {
      const lang = LANG[id[0]] || "Other";
      if (!g.other.has(lang)) g.other.set(lang, []);
      g.other.get(lang).push(id);
    }
  }
  return g;
}

function voiceOption(id) {
  const o = document.createElement("option");
  o.value = id;
  const gender = id.startsWith("my:") ? "" : id[1] === "f" ? "female" : id[1] === "m" ? "male" : "";
  const label = voiceLabel(id);
  const style = (state.voices || []).find((v) => v.id === id)?.style;
  o.textContent = style ? `${label} - ${style}` : gender ? `${label} (${gender})` : label;
  return o;
}

function optGroup(label, ids) {
  const og = document.createElement("optgroup");
  og.label = label;
  for (const id of ids) og.appendChild(voiceOption(id));
  return og;
}

const voiceRefetched = new Set(); // blend ids renderVoicePanel fetched the voice list again for

function renderVoicePanel() {
  const sel = $("voiceSelect");
  const other = $("voiceSelectOther");
  const cur = state.activeId ? voiceFor(state.activeId) : { voice: DEFAULT_VOICE, speed: 1 };
  sel.textContent = "";
  other.textContent = "";
  const ids = state.voices.map((v) => v.id);
  if (cur.voice && !ids.includes(cur.voice)) {
    ids.unshift(cur.voice);
    // A blend an agent saved after this page loaded the list (save_voice_blend): fetch the
    // list again, once per blend, so it shows with its parts instead of a bare name.
    if (state.voices.length && cur.voice.startsWith("my:") && !voiceRefetched.has(cur.voice)) {
      voiceRefetched.add(cur.voice);
      loadVoices();
    }
  }
  const g = voiceGroups(ids);
  if (g.mine.length) sel.appendChild(optGroup("My voices", g.mine));
  if (g.american.length) sel.appendChild(optGroup("American", g.american));
  if (g.british.length) sel.appendChild(optGroup("British", g.british));
  for (const [lang, list] of g.other) other.appendChild(optGroup(lang, list));
  const det = $("otherVoices");
  det.hidden = !g.other.size;
  det.open = prefs.get("otherVoicesOpen", false) === true;
  const inOther = [...other.options].some((o) => o.value === cur.voice);
  if (inOther) {
    // The current voice is in another language: the main list shows a placeholder.
    const ph = Object.assign(document.createElement("option"), { value: "", textContent: "Other language (see below)", disabled: true });
    sel.insertBefore(ph, sel.firstChild);
    sel.value = "";
    other.value = cur.voice;
  } else {
    sel.value = cur.voice;
    // Never an empty box when the list opens: say what it is for (W35).
    const ph = Object.assign(document.createElement("option"), { value: "", textContent: "Choose a voice", disabled: true });
    other.insertBefore(ph, other.firstChild);
    other.value = "";
  }
  other.disabled = !state.activeId;
  buildBlendSlots();
  renderBlendSaved();
  const disabled = !state.activeId;
  sel.disabled = disabled;
  $("previewBtn").disabled = disabled;
  $("readAllToggle").checked = readAllOn();
  $("readAllToggle").disabled = disabled;
  $("bgReplies").value = backgroundRepliesOf();
  $("bgReplies").disabled = disabled;
  renderVoiceSpeed();
}

/** The Speed list in the session menu: the same saved per-session speed as the transport's. */
function renderVoiceSpeed() {
  const sel = $("voiceSpeed");
  const speed = configuredSpeed();
  const opts = speedOptions(speed);
  if (sel.options.length !== opts.length || [...sel.options].some((o, i) => Number(o.value) !== opts[i])) {
    sel.replaceChildren(...opts.map((x) => Object.assign(document.createElement("option"), { value: String(x), textContent: fmtSpeedShort(x) })));
  }
  sel.value = String(Math.round(speed * 100) / 100);
  sel.disabled = !state.activeId;
}

// ---------- voice blending ----------
// Two or three voice slots with weight sliders; a debounced live preview while the box is
// open; "Save as new voice" stores it in the bridge (My voices in the picker).
const blendUi = { audio: null, timer: null, ctrl: null, built: false };

function blendParts() {
  return [...document.querySelectorAll("#blendSlots .blend-slot")]
    .map((r) => ({ voice: r.querySelector("select").value, weight: Number(r.querySelector("input").value) }))
    .filter((p) => p.voice && p.weight > 0);
}

function buildBlendSlots() {
  if (blendUi.built || !state.voices.length) return;
  blendUi.built = true;
  const host = $("blendSlots");
  host.textContent = "";
  const stock = state.voices.filter((v) => !v.custom).map((v) => v.id);
  const cur = state.activeId ? voiceFor(state.activeId).voice : DEFAULT_VOICE;
  const defaults = [stock.includes(cur) ? cur : DEFAULT_VOICE, stock.find((id) => id !== cur && id.startsWith("a")) || stock[1], ""];
  for (let i = 0; i < 3; i++) {
    const row = document.createElement("div");
    row.className = "voice-row blend-slot";
    const sel = document.createElement("select");
    sel.setAttribute("aria-label", `Blend voice ${i + 1}`);
    if (i === 2) sel.appendChild(Object.assign(document.createElement("option"), { value: "", textContent: "(none)" }));
    const g = voiceGroups(stock);
    sel.appendChild(optGroup("American", g.american));
    sel.appendChild(optGroup("British", g.british));
    for (const [lang, list] of g.other) sel.appendChild(optGroup(lang, list));
    sel.value = defaults[i] || "";
    const w = document.createElement("input");
    w.type = "range";
    w.min = "0";
    w.max = "100";
    w.step = "5";
    w.value = i === 2 ? "0" : "50";
    w.setAttribute("aria-label", `Blend weight ${i + 1}`);
    const out = document.createElement("output");
    out.textContent = w.value;
    w.addEventListener("input", () => (out.textContent = w.value));
    for (const el of [sel, w]) el.addEventListener("change", () => blendPreviewSoon(600));
    w.addEventListener("input", () => blendPreviewSoon(600));
    row.append(sel, w, out);
    host.appendChild(row);
  }
}

function blendMsg(t, err = false) {
  const m = $("blendMsg");
  m.textContent = t;
  m.classList.toggle("error", err);
}

function blendPreviewSoon(delay) {
  clearTimeout(blendUi.timer);
  if (!$("blendBox").open || queue.isActive) return; // never talk over a reply
  blendUi.timer = setTimeout(() => playBlend(), delay);
}

async function playBlend() {
  const parts = blendParts();
  if (!parts.length) return blendMsg("Pick at least one voice with a weight.", true);
  blendUi.ctrl?.abort();
  blendUi.ctrl = new AbortController();
  blendMsg("Mixing...");
  try {
    const blob = await api.blendPreview(parts, blendUi.ctrl.signal);
    blendMsg("");
    unlockAudio();
    blendUi.audio?.pause();
    const url = URL.createObjectURL(blob);
    // makeAudio: the shell plays it (one audio owner); an <audio> in browsers and the Mac app.
    const a = (blendUi.audio = routeWatch.gate(makeAudio(), "speech")); // held while the headset is away
    a.src = url;
    a.addEventListener("ended", () => URL.revokeObjectURL(url));
    await a.play().catch(() => {});
  } catch (err) {
    if (err?.name !== "AbortError") blendMsg(plainError("Couldn't preview the blend.", err), true);
  }
}

async function saveBlend() {
  const name = $("blendName").value.trim();
  if (!name) return blendMsg("Give it a name first.", true);
  const parts = blendParts();
  if (!parts.length) return blendMsg("Pick at least one voice with a weight.", true);
  try {
    const saved = await api.saveBlend(name, parts);
    await loadVoices();
    blendMsg(`Saved "${saved.name}". Pick it in the Voice list.`);
    $("blendName").value = "";
  } catch (err) {
    blendMsg(plainError("Couldn't save the blend.", err), true);
  }
}

function renderBlendSaved() {
  const host = $("blendSaved");
  host.textContent = "";
  for (const v of state.voices.filter((x) => x.custom)) {
    const row = document.createElement("div");
    row.className = "blend-saved-row";
    const t = document.createElement("span");
    t.textContent = `${v.name}: ${(v.parts || []).map(([id, w]) => `${voiceLabel(id)} ${Math.round(w * 100)}%`).join(", ")}`;
    const b = Object.assign(document.createElement("button"), { type: "button", className: "btn small", textContent: "Delete" });
    b.addEventListener("click", async () => {
      try {
        await api.deleteBlend(v.id.slice(3));
        await loadVoices();
      } catch (err) {
        blendMsg(plainError("Couldn't delete that voice.", err), true);
      }
    });
    row.append(t, b);
    host.appendChild(row);
  }
}

// ---------- transcript ----------
const liveBubbles = {};
const liveSetup = {}; // turn id -> what to do to its bubble when it is made (an external turn's tag)
const activities = {}; // turn id -> {el, steps}: the activity line of a turn at work

function transcriptEl() {
  const t = $("transcript");
  t.querySelector(".empty")?.remove();
  return t;
}

/** THE way an item goes into the conversation (order.js): where its time puts it, oldest at the
 * top; `at` (ms) is its time, else the one it carries, else now. An item that goes in above the
 * bottom keeps the reader's place (the first item in view stays where it was on screen). */
function placeItem(el, at) {
  const t = transcriptEl();
  place(t, el, { at, keep: keepReaderPlace });
  // A collapsed run of quiet replies holds a stretch of time: an item that belongs inside it
  // opens the runs up and they are rebuilt around it (collapseQuiet), never left out of order.
  const w = el.previousElementSibling;
  if (!collapseQuiet.busy && w?.classList.contains("quiet-run") && atOf(w.querySelector(".quiet-run-body")?.lastElementChild) > atOf(el)) collapseQuiet();
  return el;
}
function keepReaderPlace(move) {
  const t = $("transcript");
  let anchor = null;
  let y = 0;
  if (t.scrollTop > 0) {
    const top = t.getBoundingClientRect().top;
    for (const c of t.children) {
      const r = c.getBoundingClientRect();
      if (r.bottom > top) {
        anchor = c;
        y = r.top;
        break;
      }
    }
  }
  move();
  if (!anchor?.isConnected) return;
  const d = anchor.getBoundingClientRect().top - y;
  if (!d) return;
  view.progAt = performance.now(); // our own scroll, never the user's
  view.progUntil = view.progAt + 150;
  view.progTop = t.scrollTop + d;
  t.scrollTop += d;
}
// When each message was sent on this phone, so history shows (and orders) it at that time.
const sentTimes = new SentTimes((() => { try { return globalThis.localStorage; } catch { return null; } })());
// Each session's history, kept on the phone (histcache.js): a switch shows it at once.
const HISTORY_PAGE = 50; // messages the bridge sends for a session at most
const histCache = new HistoryCache((() => { try { return { idb: globalThis.indexedDB }; } catch { return { idb: null }; } })());
// ...and kept up to date for the sessions the user may switch to while elsewhere (histwarm.js):
// riding the roster load, only for a session that wrote something and finished, a few a round.
const histWarm = new HistoryWarmer({
  cache: histCache,
  fetch: (sid, limit, since) => api.transcript(sid, limit, since),
  canRun: () => !document.hidden && !state.offline && !dictating() && !queue.isActive && !(state.transcribing > 0) && !state.pendingResend,
  skip: (sid) => sid === state.activeId,
  synced: prefs,
  log: (ev, d) => clog(ev, d),
});
function warmHistories() {
  const pinned = pinnedAgents(visibleRows(), state.pins).map((s) => s.session_id);
  const rows = state.sessions.filter((s) => isAttachable(s));
  const targets = warmTargets({ sessions: rows, activeId: state.activeId, pinned, recent: recentAgents.map((x) => x.sid) });
  histWarm.tick(targets, state.sessions).catch(() => {});
}
/** A switch shows the kept history of the session at once, before the bridge is asked anything
 * (the attach and the history load come after, and only what is new is redrawn). */
async function showKeptHistory(id) {
  const t = $("transcript");
  if (t.dataset.sid === id) return;
  let cached = null;
  try {
    cached = await histCache.get(id);
  } catch {}
  if (!cached || id !== state.activeId || t.dataset.sid === id) return;
  const t0 = performance.now();
  for (const k of Object.keys(liveBubbles)) delete liveBubbles[k]; // the session left
  for (const k of Object.keys(activities)) delete activities[k];
  t.textContent = "";
  t.dataset.sid = id;
  drawHistory(id, cached);
  restoreScroll(id);
  clog("history-shown", { from: "cache", n: cached.length, ms: Math.round(performance.now() - t0), early: true });
}

function fmtTs(ts) {
  if (!ts) return "";
  const d = typeof ts === "number" ? new Date(ts < 1e12 ? ts * 1000 : ts) : new Date(ts);
  return isNaN(d) ? "" : d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
}

// Messaging-app layout: the user's messages on the right in the accent colour with "You"
// and where it was said; the bot's on the left with its name and machine on the first
// bubble of a turn, plus timestamp and play button; routed and background notes are
// small centred lines.
const SYSTEM_RE = /^(?:\[fleet \u00b7 from|<task-notification>|<channel |\[Subagent hand-back\])/;

function addMessage(role, text, ts, atts = null, { source = null, origin = null, at = undefined, bg = false } = {}) {
  const el = document.createElement("div");
  let paths = [];
  // Its time (order.js): the one it sorts by and the one its bubble shows. The user's: when sent
  // (or finished being said); a reply: its transcript time (`at`: clamped so it never sorts above
  // the message it answers), a live reply: when its first words came.
  const tsMs = msOf(ts);
  const when = Number.isFinite(msOf(at)) ? msOf(at) : Number.isFinite(tsMs) ? tsMs : Date.now();
  if (role === "user") {
    // What the user said, without the bridge's bookkeeping (voice note, attachment paths).
    const raw = String(text || "");
    text = stripBridgeNote(raw);
    ({ text, paths } = splitAttachments(text));
    const fleet = isFleetPrompt(text);
    if (fleet) el.dataset.fleet = "1"; // folds into a background line with the replies it started
    // A prompt the fleet typed is never the user's "You" bubble: a small system line.
    if (fleet || source === "routed" || source === "background" || SYSTEM_RE.test(text)) {
      el.className = "msg system";
      el.textContent = text.length > 280 ? text.slice(0, 278) + "..." : text;
      placeItem(el, when);
      viewContent();
      return el;
    }
  }
  el.className = `msg ${role === "user" ? "user" : "assistant"}`;
  if (role === "user") noteSent(state.activeId, when); // the user's message: the caught-up marker
  if (role !== "user") el.dataset.ts = String(Number.isFinite(tsMs) ? tsMs : when); // the reply's identity (read state)
  if (role === "user") el.dataset.said = text; // what its copy button copies (a link label is not the link)
  if (role === "user") hasLink(text) ? linkify(el, text) : (el.textContent = text);
  else fillAssistantText(el, text);
  if (role === "user") el.prepend(whoLabel(source ? `You \u00b7 ${source}` : "You"));
  const list = atts || paths.map((p) => ({ path: p }));
  if (list.length) el.appendChild(attachStripFor(list));
  if (role !== "user" && text) decorateAssistant(el, text);
  if (role !== "user" && bg) el.dataset.bg = "1"; // a quiet background reply (background.js)
  if (role !== "user" && isQuiet(origin) && !bg) drawOrigin(el, origin, text);
  else if (role !== "user" && bg && origin) el.dataset.origin = origin;
  // Every bubble carries its time: the user's at send, a reply from history at its own time, a live
  // reply when its turn ends (stampTime, with the time it sorts by). W32, I26.
  stampTime(el, role === "user" || Number.isFinite(tsMs) || at !== undefined ? when : null);
  placeItem(el, when);
  if (role !== "user" && startsTurn(el)) el.prepend(whoLabel(botLabel()));
  viewContent();
  return el;
}
/** ms from ms, seconds or an ISO string; NaN for none. */
function msOf(t) {
  if (t == null || t === "") return NaN;
  if (typeof t === "number") return t < 1e12 ? t * 1000 : t;
  const d = Date.parse(t);
  return Number.isFinite(d) ? d : NaN;
}

/** Claude Code's compaction summary: one small centred row ("Context compacted · 169k to
 *  20k tokens · 12:28 PM"), collapsed; a tap shows the summary. Not a .msg, so it is never
 *  a "You" bubble, never unread, never read aloud, and never starts or ends a bot turn. */
function addCompaction(item, replace = null) {
  const el = document.createElement("div");
  el.className = "compact-note";
  const head = Object.assign(document.createElement("button"), { type: "button", className: "compact-head" });
  head.textContent = compactionLabel(item);
  head.setAttribute("aria-expanded", "false");
  const body = Object.assign(document.createElement("div"), { className: "compact-body", hidden: true });
  body.textContent = String(item.text || "");
  head.addEventListener("click", () => {
    body.hidden = !body.hidden;
    head.setAttribute("aria-expanded", body.hidden ? "false" : "true");
  });
  el.append(head, body);
  const at = msOf(item.ts);
  if (replace?.isConnected) replace.remove(); // "Compacting context..." becomes this row
  placeItem(el, Number.isFinite(at) ? at : atOf(replace));
  viewContent();
  return el;
}

/** "Compacting context..." after it is asked for, replaced in place by the compaction row when
 *  Claude Code reports it. If no report comes, it stops claiming to be in progress. */
const COMPACT_WAIT_MS = 5 * 60 * 1000;
function compactingRow() {
  const el = addLine("Compacting context...", "command", { key: "compact" });
  clearTimeout(compactingRow.timer);
  compactingRow.timer = setTimeout(() => el.isConnected && (el.textContent = "Compact requested"), COMPACT_WAIT_MS);
}
compactingRow.pending = () => {
  const el = $("transcript").querySelector('.line[data-key="compact"]');
  if (el) clearTimeout(compactingRow.timer);
  return el;
};

/** The bubble's time, last in it (replacing any it had), with a small copy icon beside it
 *  that copies the whole message. No time: the icon alone. */
function stampTime(el, ts) {
  const when = fmtTs(ts);
  el.querySelector(":scope > .ts")?.remove();
  const s = document.createElement("span");
  s.className = "ts";
  if (when) s.append(when);
  s.append(messageCopyButton(() => copySource(el), (t, b) => copyFromTap(t, b)));
  el.appendChild(s);
}

/** A bubble's whole text as written: a reply's markdown source (not the rendered HTML, and all
 *  of it whatever is shown), the user's message as sent. */
function copySource(el) {
  return el.classList.contains("user") ? el.dataset.said ?? msgText(el) : msgText(el);
}

function whoLabel(text) {
  const s = document.createElement("span");
  s.className = "who";
  s.textContent = text;
  return s;
}

/** True if this bot bubble starts a turn (the bubble before it, in time order, is not the bot's). */
function startsTurn(el) {
  let p = el.previousElementSibling;
  while (p && !(p.classList.contains("msg") && !p.classList.contains("partial"))) p = p.previousElementSibling;
  return !p || !p.classList.contains("assistant");
}

function botLabel() {
  const s = state.sessions.find((x) => x.session_id === state.activeId);
  if (!s) return "Bot";
  return `${displayName(s)}${s.machine_emoji ? " " + s.machine_emoji : ""}`;
}

/** Replace a bubble's text but keep its header labels. */
function setBubbleText(el, text) {
  const keep = [...el.querySelectorAll(":scope > .who, :scope > .src-tag")];
  el.textContent = "";
  fillAssistantText(el, text);
  el.prepend(...keep);
}

/** Reply text into a bubble: formatted when it has markdown (speech and replay keep the plain text). */
function fillAssistantText(el, text) {
  if (el.classList.contains("assistant") && hasMarkdown(text)) el.append(renderReply(text));
  else el.append(document.createTextNode(text));
}

/** A reply's markdown, with a copy button on every fenced code block. */
const renderReply = (text) => addCopyButtons(renderMarkdown(text), (t, b) => copyFromTap(t, b));

/** After playback, bring back the formatting that the sentence highlighter replaced. */
function restoreMarkdown() {
  for (const el of document.querySelectorAll("#transcript .msg.assistant")) {
    const box = el.querySelector(":scope > .mtext");
    const text = el.dataset.text;
    if (!box || !text || !hasMarkdown(text)) continue;
    box.replaceWith(renderReply(text)); // where the text was: after the labels and play button
  }
}

/** A small muted note in the conversation, for what is worth seeing later (an update, a cleared
 *  context, something lost or not delivered, an error). A note with a `key` updates the earlier
 *  one with that key in place, so "Updating..." becomes its finished state instead of lingering.
 *  Confirmations of the user's own action are not notes: flash() shows them in the status pill. */
/** A failure in one plain sentence (what happened, and the reason when there is a plain
 *  one); the raw error ("GET api/... failed (404): ...", "Failed to fetch") goes to the
 *  client log only (I25). */
function showError(lead, err, where, opts) {
  clog("ui-error", { where, status: err?.status ?? null, err: String(err?.message || err).slice(0, 300) });
  return addLine(plainError(lead, err), "error", opts);
}
// Names seen in the roster, kept: a Mac that misses one roster poll drops its sessions from
// the list for a while, and a message to one must still say whose it is (it said "the
// session's session is gone").
const knownNames = new Map();
/** The session's name (the last one seen while its Mac answered), else "the session". */
function nameOf(sid) {
  const s = sid && state.sessions.find((x) => x.session_id === sid);
  if (s) {
    const n = displayName(s);
    knownNames.set(sid, n);
    return n;
  }
  return knownNames.get(sid) || "the session";
}

/** The note with this key goes (a failure that is over). */
function clearLine(key) {
  document.querySelector(`#transcript .line[data-key="${key}"]`)?.remove();
}

/** A sheet or the phone drawer is over the conversation, so a new line there is not seen. */
function transcriptCovered() {
  return !$("settingsSheet").hidden || !$("quotaSheet").hidden || !$("newAgentSheet").hidden || !$("addMacSheet").hidden || Boolean(document.getElementById("ctlSheet") || document.getElementById("nameSheet"))
    || (document.body.classList.contains("roster-open") && !$("scrim").hidden);
}

function addLine(text, kind = "", { key = null, at = undefined } = {}) {
  const netty = state.offline || /failed to fetch|networkerror|load failed|network down|\(50[234]\)/i.test(text);
  // An error shows once: as this line, or also as a toast only while the line is out of sight.
  if (kind === "error" && !netty && transcriptCovered()) window.fvToast?.(text);
  const old = key && $("transcript").querySelector(`.line[data-key="${key}"]`);
  if (old) {
    old.className = `line ${kind}`;
    old.textContent = text;
    return old;
  }
  const el = document.createElement("div");
  el.className = `line ${kind}`;
  if (key) el.dataset.key = key;
  el.textContent = text;
  placeItem(el, at); // a note's time: when it was written (now), unless it says otherwise
  viewContent();
  return el;
}

// A momentary confirmation of the user's own action (cancelled, voice on or off, listening, words in
// the text field): the status pill says it in place of the state word for about 2 s, then goes
// back. Never in the transcript: the conversation holds the conversation (W23).
// A question waiting for an answer stays a little longer.
const FLASH_MS = 2000;
const FLASH_ASK_MS = 5000;
let flashTimer = null;
function flash(text, ms = FLASH_MS, { title = "" } = {}) {
  const el = $("statusFlash");
  if (!el) return;
  el.textContent = text;
  el.title = title; // the whole sentence behind a few words (Stop task's reasons)
  el.hidden = false;
  $("status").classList.add("flashing");
  clearTimeout(flashTimer);
  flashTimer = setTimeout(() => {
    el.hidden = true;
    $("status").classList.remove("flashing");
  }, ms);
}

/** A turn's words as they stream in. A turn that writes on after the user sent a message (sent
 *  while it ran) goes on in a new bubble below that message, in true order (turnsplit.js). */
const liveRaw = {}; // turn id -> every word of the turn so far, as the bridge sent them
const liveShown = {}; // turn id -> the part of liveRaw already in the turn's earlier bubbles
function appendLive(turnId, text) {
  const key = turnId ?? "_";
  const old = liveBubbles[key];
  const carry = old?.isConnected && msgText(old).trim() && userAfter(old) ? sealLive(old, key) : "";
  const el = liveBubble(turnId);
  const now = msgText(el);
  const add = continuationText(now, carry + text, Boolean(liveShown[key]));
  if (add) setLiveText(el, now + add, add);
  liveRaw[key] = (liveRaw[key] || "") + text;
  return el;
}

/** A reply still being written, shown as its finished card shows it: its words are its play
 *  text (msgText), markdown rendered (bold, lists, tables), and its play button from its first
 *  words. Plain words are only appended (the sentence being spoken stays lit); with markdown
 *  the words are drawn again and the highlight put back on them. (Before this, a streaming
 *  reply showed raw ** and - lines, and no play button, until its turn ended.) */
function setLiveText(el, text, add = null) {
  el.dataset.text = text;
  const drawn = el.querySelector(":scope > .md-body, :scope > .mtext");
  if (add != null && !drawn && !hasMarkdown(text)) el.append(add);
  else {
    for (const n of [...el.childNodes]) if (n.nodeType === 3) n.remove();
    el.querySelectorAll(":scope > .md-body, :scope > .mtext").forEach((n) => n.remove());
    fillAssistantText(el, text);
    refreshSpeaking(el);
  }
  if (text.trim()) decorateAssistant(el);
}

/** The turn's bubble so far stays above the user's message, finished at its last whole sentence; the
 *  sentence still being written and the next words start a new bubble of the same turn below
 *  (the activity line moves down with it). Returns the words carried down. Not one whole
 *  sentence yet: the bubble itself moves below the user's message and stays live. */
function sealLive(el, key) {
  const text = msgText(el);
  const cut = sealCut(text);
  const act = activities[key]?.el;
  if (!cut) {
    placeItem(el, Date.now()); // its first words now come after the user's message: its time is now
    if (act?.isConnected) placeItem(act, Date.now());
    return "";
  }
  const tail = text.slice(cut);
  const raw = liveRaw[key] || text;
  liveShown[key] = tail && raw.endsWith(tail) ? raw.slice(0, raw.length - tail.length) : raw;
  const kept = tail && raw.endsWith(tail) ? text.slice(0, cut).trimEnd() : text;
  setBubbleText(el, kept);
  decorateAssistant(el, kept);
  refreshSpeaking(el);
  stampTime(el, atOf(el)); // the time it sorts by: when its first words came
  el.classList.remove("live");
  delete liveBubbles[key];
  if (act?.isConnected) placeItem(act, Date.now());
  return kept === text ? "" : tail.replace(/^\s+/, "");
}

/** At turn_end: the part of the turn's text its newest bubble shows; forgets the turn. */
function endLive(turnId, text) {
  const key = turnId ?? "_";
  const rest = restAfter(liveShown[key], text || "");
  delete liveShown[key];
  delete liveRaw[key];
  return rest;
}

/** The reply bubble of a turn, made when its first words arrive (never an empty bubble), above
 *  the turn's activity line. */
function liveBubble(turnId) {
  const key = turnId ?? "_";
  let el = liveBubbles[key];
  if (!el || !el.isConnected) {
    el = addMessage("assistant", "");
    el.classList.add("live");
    if (turnId) el.dataset.turnId = turnId;
    if (turnId && bgTurns.has(turnId)) el.dataset.bg = "1"; // a quiet turn: hidden while it streams, folded at its end
    liveBubbles[key] = el;
    liveSetup[key]?.(el);
    delete liveSetup[key];
    const act = activities[key]?.el;
    if (act?.isConnected) placeItem(act, Date.now()); // the activity line stays under the reply
  }
  return el;
}

// What the agent is doing while it works (W24): one muted line under the pending reply, updated
// in place to the latest tool in plain words with a step count, gone when the turn ends. The
// tool's own name is its tooltip. History never shows tools, so neither does a finished turn.
function noteActivity(turnId, name) {
  const key = turnId ?? "_";
  let a = activities[key];
  if (!a || !a.el.isConnected) {
    const el = document.createElement("div");
    el.className = "line activity";
    a = activities[key] = { el, steps: 0 };
    placeItem(el, Date.now());
    viewContent();
  }
  else if (userAfter(a.el)) placeItem(a.el, Date.now()); // a message was sent meanwhile: under it (it is the turn's now)
  a.steps++;
  a.el.textContent = activityText(name, a.steps);
  a.el.title = String(name || "");
}

/** The turn's activity line goes (every turn's, with no id). */
function endActivity(turnId) {
  for (const key of turnId === undefined ? Object.keys(activities) : [turnId ?? "_"]) {
    activities[key]?.el.remove();
    delete activities[key];
  }
}

async function loadTranscript(id) {
  view.armed = false;
  const t = $("transcript");
  // A reload of the same session mid-turn (a reconnect) keeps the reply being written and
  // its tool lines; it goes back after the history.
  const cur = id === state.activeId && state.currentTurn ? liveBubbles[state.currentTurn] : null;
  const keep = [];
  if (cur?.isConnected && cur.parentNode === t) {
    keep.push(cur);
    const act = activities[state.currentTurn]?.el;
    if (act?.isConnected) keep.push(act);
  }
  // A reload of the conversation on screen (a reconnect, a retry) never blanks it: what is there
  // now is replaced only when the fresh history is drawn. A switch shows the kept history of
  // the new session at once (histcache.js), then only what is new is asked for.
  const shown = t.dataset.sid === id;
  const stale = new Set([...t.children].filter((el) => !keep.includes(el)));
  for (const k of Object.keys(liveBubbles)) if (liveBubbles[k] !== cur || !keep.length) delete liveBubbles[k];
  for (const k of Object.keys(activities)) if (k !== state.currentTurn || !keep.length) delete activities[k];
  const t0 = performance.now();
  if (!shown) {
    t.textContent = ""; // another session's conversation
    t.append(...keep);
    stale.clear();
    t.dataset.sid = id;
  }
  let cached = null;
  try {
    cached = await histCache.get(id);
  } catch {}
  if (id !== state.activeId) return;
  if (!shown) {
    if (cached) {
      drawHistory(id, cached);
      restoreScroll(id);
      clog("history-shown", { from: "cache", n: cached.length, ms: Math.round(performance.now() - t0) });
    }
  }
  try {
    let msgs;
    // Only what is new once it keeps a full page of it; less (a first short read on a slow link,
    // the bridge reads the older part after): all of it again, from the bridge's own cache.
    const since = cached?.length >= HISTORY_PAGE ? lastStamp(cached) : null;
    if (since) {
      const m = mergeHistory(cached, await api.transcript(id, HISTORY_PAGE, since));
      msgs = m.ok ? m.items : await api.transcript(id, HISTORY_PAGE); // it no longer ends as kept: all of it
    } else msgs = await api.transcript(id, HISTORY_PAGE);
    if (id !== state.activeId) return;
    const changed = !cached || !sameHistory(cached, msgs);
    if (changed || shown || !cached) {
      if (changed || !cached) histCache.put(id, msgs).catch(() => {});
      if (changed || !cached) {
        const anchor = cached || shown ? readerAnchor() : null;
        drawHistory(id, msgs, stale);
        if (anchor) holdReaderAnchor(anchor);
        else restoreScroll(id);
      } else {
        restoreDeliveryBubbles(id, msgs);
        paintPendingVoice(id);
      }
    }
    if (!cached) clog("history-shown", { from: "bridge", n: msgs.length, ms: Math.round(performance.now() - t0) });
    clearLine("history");
    historyRetry.n = 0;
  } catch (err) {
    // The session's Mac did not answer (a network drop, a Mac just back from a reboot): say so
    // once and look again by itself, never "No history yet.". What is on
    // screen (the kept history) stays.
    if (cached || shown) addLine(`${nameOf(id)}'s history may be behind: its Mac didn't answer. Trying again.`, "", { key: "history" });
    else {
      showError(`Couldn't load ${nameOf(id)}'s history. Trying again.`, err, "transcript", { key: "history" });
      restoreScroll(id);
    }
    retryHistory(id);
  }
  swipeRelease();
}

/** The history of a session, drawn: its items (each placed by its time, order.js), with what is
 * on screen that is not history (user bubbles on their way, a live reply, notes) kept in its
 * place among them; `stale` items go. */
function drawHistory(id, msgs, stale = new Set()) {
  const t = $("transcript");
  // Collapsed quiet runs and the quiet count are rebuilt from the bubbles (refreshUnread): open
  // them first so each bubble in them is judged by itself (history goes, the rest stays).
  for (const w of t.querySelectorAll(":scope > .quiet-run")) {
    const inner = [...(w.querySelector(".quiet-run-body")?.children || [])];
    if (stale.has(w)) inner.forEach((b) => stale.add(b));
    w.replaceWith(...inner);
  }
  t.querySelector(":scope > .quiet-count")?.remove();
  // A bubble drawn here that the history now holds itself (a live handoff's opening, by its
  // turn id: livehandoff.js openingTurnId) goes: drawn once.
  const tids = historyTurnIds(msgs);
  const live = [...t.children].filter((el) => !el.dataset.hk && !stale.has(el) && !(el.dataset.turnId && tids.has(el.dataset.turnId)));
  t.textContent = "";
  const times = historyTimes(msgs, sentTimes.matcher(id));
  msgs.forEach((m, i) => {
    let el = null;
    if (m.role === "compaction") el = addCompaction({ ...m, ts: Number.isFinite(times[i]) ? times[i] : m.ts });
    else if (m.text) {
      el = addMessage(m.role, m.text, m.ts, null, { origin: m.origin, at: times[i], bg: m.role === "assistant" && m.quiet === true });
      if (m.turn_id) el.dataset.turnId = m.turn_id; // a live handoff's opening (bridge livehandoff.py opening_item)
      if (m.handoff_opening) markOpening(el);
      if (m.images?.length) attachImages(el, m.images, { copy: copyFromTap }); // images the turn made or showed (images.js)
    }
    if (el) el.dataset.hk = historyKey(m);
  });
  if (!msgs.length) addLine("No history yet.", "", { at: 0 }).dataset.hk = "none";
  for (const el of live) placeItem(el);
  restoreDeliveryBubbles(id, msgs);
  paintPendingVoice(id);
  for (const el of live) if (el.classList.contains("live")) absorbHistory(el);
  refreshUnread("load");
  turnCache[id] = msgs.slice(-12);
}

/** The item at the top of what is being read and where it is on screen; null at the bottom. */
function readerAnchor() {
  const t = $("transcript");
  if (nearBottom()) return null;
  const top = t.getBoundingClientRect().top;
  for (const c of t.children) {
    const r = c.getBoundingClientRect();
    if (r.bottom > top) return { el: c, hk: c.dataset.hk || null, y: r.top };
  }
  return null;
}
/** After a redraw: the same item (or its redrawn copy) back where it was on screen. */
function holdReaderAnchor(a) {
  const t = $("transcript");
  const el = a.el.isConnected ? a.el : a.hk ? [...t.children].find((c) => c.dataset.hk === a.hk) : null;
  if (!el) return void restoreScroll(state.activeId);
  const d = el.getBoundingClientRect().top - a.y;
  if (!d) return;
  view.progAt = performance.now(); // our own scroll, never the user's
  view.progUntil = view.progAt + 150;
  t.scrollTop += d;
}
const historyRetry = { n: 0, timer: null };
function retryHistory(id) {
  clearTimeout(historyRetry.timer);
  if (historyRetry.id !== id) Object.assign(historyRetry, { id, n: 0 });
  if (historyRetry.n >= 6) return;
  const ms = Math.min(30000, 2000 * 2 ** historyRetry.n++);
  historyRetry.timer = setTimeout(() => id === state.activeId && loadTranscript(id), ms);
}

/** Where the user was in each session's transcript, kept across a switch and a reload: "bottom"
 * (the action), or the user's place while a user hold still runs ({top, until}: wall clock), so
 * coming back within the hold finds the same place and it returns to the action when it ends. */
function saveScroll() {
  const t = $("transcript");
  if (!state.activeId || !t) return;
  const map = prefs.get("scrollBy", {});
  const left = view.manualAt ? viewHoldMs() - (performance.now() - view.manualAt) : 0;
  map[state.activeId] = left > 0 && !nearBottom() ? { top: Math.round(t.scrollTop), until: Date.now() + Math.round(left) } : "bottom";
  prefs.set("scrollBy", map);
}
function restoreScroll(id = state.activeId) {
  const v = prefs.get("scrollBy", {})[id];
  const t = $("transcript");
  view.due = false;
  view.progAt = performance.now(); // not user momentum
  if (v && typeof v === "object" && v.until > Date.now()) {
    t.scrollTop = v.top;
    view.manualAt = performance.now() - Math.max(0, viewHoldMs() - (v.until - Date.now()));
    view.pinned = false;
    return void viewApply("restore");
  }
  view.manualAt = 0;
  view.pinned = true;
  t.scrollTop = t.scrollHeight;
  viewApply("restore");
}

// ---------- rendering ----------
// "speaking" (the purple pulsing dot) is derived from the player alone: a clip is sounding
// (queue.audible), or one sounded under SPEAK_GAP_MS ago and the queue still has more (the
// gap between two sentences). Busy but silent (fetching or retrying the audio, play() not
// through yet, paused, an engine that is down) is a steady hollow dot that says so.
// The dot once flashed "talking" when no one was talking: it was queue.isActive, true from
// the first fetch on.
function computeState() {
  if (queue.audible) soundedAt = Date.now();
  else if (!queue.isActive) soundedAt = 0; // the gap rule bridges sentences of one run only
  if (queue.isActive && queue.paused && !routeWatch.holding) return "audio-paused"; // held by the user: say so at once, not after the gap
  if (queue.isActive && Date.now() - soundedAt < SPEAK_GAP_MS) return "speaking";
  if (queue.isActive && routeWatch.holding) return "audio-held"; // headphones switched away
  if (queue.isActive && queue.paused) return "audio-paused"; // held by the transport, the lock screen or a scrub
  if (queue.isActive) return queue.started ? "audio-paused" : queue.slow ? "audio-slow" : "audio-wait";
  if (state.transcribing > 0) return "transcribing";
  const dlv = deliveries.pending(state.activeId);
  if (dlv.length) {
    // The user's message is not in the terminal yet: say so, not "thinking".
    if (state.offline || dlv[0].state === "posting") return "reconnecting";
    return dlv.some((x) => x.code && !STILL_SENDING.has(x.code)) ? "waiting" : "sending";
  }
  if (state.awaitingReply && state.offline) return "reconnecting"; // no link: nothing can be thinking for us
  if (state.awaitingReply) {
    // Relay sessions report whether the text is still waiting for the terminal.
    if (state.relayStatus === "waiting") return "waiting";
    if (state.relayStatus === "queued") return "queued";
    return "thinking";
  }
  if (rosterWorking()) return state.offline ? "reconnecting" : "thinking"; // working on a turn we did not see start (W2)
  if (state.hold?.confirmed && !state.hold.released) return "recording";
  if (holdTailListening()) return "listening"; // released mid-word: the pill says "Still listening..."
  if (state.hold?.confirmed && !state.hold.gesture && !state.hold.cancelled) return "transcribing"; // released: the tail, then the upload
  if (state.dict) return "dictating";
  if (state.micOn && state.standby) return "standby";
  if (state.micOn) return "listening";
  return "idle"; // Mic off, or a mic on its way (the pill then says what the button says)
}

function renderStatus() {
  const s = computeState();
  // Sounding can stop or start with no event we hear (the system pauses the element, the
  // native engine goes down, play() goes through): look again while anything is queued.
  if (queue.isActive && !statusPoll) statusPoll = setInterval(renderStatus, 200);
  else if (!queue.isActive && statusPoll) statusPoll = (clearInterval(statusPoll), null);
  // The button owns the mic state; the pill says what the agent is doing, and only when there
  // is nothing about the agent does it show the mic state, in the button's own words (I18).
  const text = MIC_PILL_STATES.has(s) ? micPill(s) : STATUS_LABELS[s] || s;
  const el = $("status");
  renderTransport();
  renderStopTask(s);
  if (el.dataset.state === s && $("statusText").textContent === text) return;
  el.dataset.state = s;
  $("statusText").textContent = text;
}
// Agent states in the words the rest of the app uses (W28), in sentence case like the mic
// states: for a relay message "Waiting for the terminal" (the note it posts) and "Queued for
// next turn" (the typed note says it runs after the current turn).
const STATUS_LABELS = {
  sending: "Sending", speaking: "Speaking", "audio-wait": "Getting audio", "audio-slow": "Speech is slow", "audio-paused": "Audio paused", "audio-held": "Speech paused", transcribing: "Transcribing",
  reconnecting: "Reconnecting", waiting: "Waiting for the terminal", queued: "Queued for next turn", thinking: "Thinking",
};
const MIC_PILL_STATES = new Set(["recording", "dictating", "standby", "listening", "idle"]);
function micPill(s) {
  if (s === "recording") return "Holding";
  return micText()[0];
}

function setMicLabel(main, sub) {
  $("micLabel").textContent = main;
  $("micSub").textContent = sub;
}

/** Which of the three states the mic is in: "off" (Mic off), "hey" (Waiting for Hey),
 * "handsfree" (Hands-free). */
function micMode() {
  return state.voiceOff ? "off" : state.standby ? "hey" : "handsfree";
}

/** "(or Space)" only where there is a keyboard to press it: a fine pointer, or Space seen. */
function holdToTalk() {
  const keys = state.sawSpace || Boolean(window.matchMedia?.("(any-pointer: fine)").matches);
  return keys ? "Hold (or Space) to talk." : "Hold to talk.";
}

const HOLD_HINT = "Release: send. Down: text. Up: cancel. Sideways: confirm only.";
// A Bluetooth button (or Space) holds the talk: a finger on the button here takes it over.
const REMOTE_HOLD_HINT = "Button held. Touch here to take over: down: text, up: cancel, sideways: confirm only.";
// A finger and the button both hold it: a slide acts at the lift; a plain lift leaves it to the button.
const SHARED_HOLD_HINT = "Down: text. Up: cancel. Sideways: confirm only. Lift: the button keeps it.";

/** A hold released mid-talk, with talking going on after the lift (a slip):
 * the grace tail is listening (releasetail.js). The short tail of a normal release is silent. */
function holdTailListening() {
  const t = state.hold?.released ? state.hold.tail : null;
  return Boolean(t && !t.done && t.phase === "grace" && t.heardAfterLift);
}

/** The button's two lines for the state right now: [label, help line]. One name per state,
 * the same words as the pill (micPill), Settings, the menus and the spoken lines. */
function micText() {
  const h = state.hold;
  const holding = Boolean(h?.confirmed && !h.released); // a released hold looks released at once
  const sending = Boolean(h?.confirmed && h.released && (!h.gesture || h.gesture === "quiet") && !h.cancelled && !h.error);
  if (holding && h.gesture === "cancel") return ["Release to cancel", "Nothing will be sent. Slide back to keep it."];
  if (holding && h.gesture === "text") return ["Release for text", "The words go into the text field. Slide back to send."];
  if (holding && h.gesture === "quiet") return ["Release: confirm only", "No reply aloud, a tone when it is done. Slide back to undo."];
  if (holdTailListening()) return ["Still listening...", "You let go mid-word. It sends when you pause. Hold again to add more."];
  if (sending) return ["Sending...", "Got it. Transcribing what you said."];
  if (holding && hp && holdHeld() && hp.pts.size > fingerCount(hp)) {
    // The remote button (or the key) holds it: the screen's button is the same talk.
    if (!fingerCount(hp)) return ["Holding", REMOTE_HOLD_HINT];
    return ["Holding", SHARED_HOLD_HINT];
  }
  if (holding) return ["Holding", HOLD_HINT];
  if (typingMic.active) {
    const back = { handsfree: "Hands-free comes back", standby: "Hey listening comes back", off: "The mic stays off" }[typingMic.active.prior];
    return ["Typing: mic released", `Keyboard dictation can use it. ${back} when you leave the field. ${holdToTalk()}`];
  }
  if (!state.voiceOff) {
    if (state.micBlocked && !state.micOn) return ["Microphone is blocked", micBlockedHint()];
    if (micFailShown() && state.micError !== "engine") return ["Mic failed, tap to retry", micReasonLine("It also keeps trying by itself.")];
    if (state.micFailed && state.micError !== "engine") return ["Reconnecting the microphone", micReasonLine("Trying again by itself.")];
    if (state.micOn && state.micHealth === "lost") return ["Reconnecting the microphone", "Trying again by itself. Tapping retries right now."];
    if (state.micOn && state.micHealth === "recovering") return ["Mic paused...", "Reconnecting the microphone"];
    if (state.micOn && state.micHealth === "starting") return ["Starting...", "Waiting for audio from the microphone"];
  }
  if (state.micOn && state.dict) {
    const end = wakeCfg.endPhrases[0] || "send it";
    const d = state.dict;
    const to = `${d.kind === "followup" ? "Follow-up" : "Message"} to ${d.relayTo?.name || d.name}`;
    if (d.finishing) return [`Sending to ${d.relayTo?.name || d.name}...`, "Finishing the last words"];
    if (d.asking) return ["Send or cancel?", 'Say "send" or "cancel". Tap to send.'];
    if (d.policy?.name === "pause") return [to, `Pause to send, or say "${end}". "Cancel that" drops it.`];
    return [to, `Say "${end}" or tap to send. "Cancel that" drops it.`];
  }
  if (state.micOn && state.followUp) return [`Follow-up to ${state.followUp.name}?`, `Keep talking to add to it, or wait ${Math.round(FOLLOW_UP_MS / 1000)} s.`];
  if (state.voiceOff && state.talkMuted) return ["Muted", "Hold the mute button to unmute."];
  if (state.voiceOff) return ["Tap to start", `The microphone starts on your first tap. ${holdToTalk()}`]; // a first launch (W6, I15)
  if (state.micOn && state.standby) return ["Waiting for Hey", `Say "Hey" and a name. Tap: pause or resume. Two\u00a0fingers:\u00a0hands-free. ${holdToTalk()}`];
  if (state.micOn) return ["Hands-free", "Sends when you pause. Two-finger tap to stop."];
  if (state.micError === "engine") return ["Retry mic", "The speech detector did not load. Tap to retry."];
  if (state.micError && micAuto.t0) return ["Reconnecting the microphone", "Trying again by itself. Tapping retries right now."];
  if (state.micError) return ["Tap to reconnect", "The microphone did not start"];
  return ["Starting...", "Waiting for the microphone"]; // Waiting for Hey (or hands-free) on its way
}

function renderMic() {
  renderMeter();
  try {
    buttonMap?.noteListening?.(); // a press away from the page only cancels a message being taken
  } catch {} // before the button map is set up (its let not reached yet)
  const btn = $("micBtn");
  btn.dataset.voiceOff = String(Boolean(state.voiceOff));
  btn.dataset.mode = micMode();
  const holding = Boolean(state.hold?.confirmed && !state.hold.released); // a released hold looks released at once
  btn.dataset.on = String(state.micOn && !holding && state.micHealth === "ok");
  btn.dataset.starting = String(state.micOn && state.micHealth === "starting");
  btn.dataset.lost = String(state.micOn && state.micHealth === "lost");
  btn.dataset.held = String(holding);
  btn.dataset.tail = String(holdTailListening());
  btn.dataset.standby = String(Boolean(standbyIdle() && !holding));
  btn.dataset.dictating = String(Boolean(state.dict && state.micOn && !holding));
  btn.dataset.gesture = state.hold?.gesture || "";
  $("typeForm").classList.toggle("drop-target", state.hold?.gesture === "text");
  setMicLabel(...micText());
  if (MIC_PILL_STATES.has($("status").dataset.state)) renderStatus(); // the pill uses the same words
  renderDictCard();
}

// ---------- dictation in the button (dictcard.js) ----------
// While a hold talks, the live words sit in a card that grows up out of the talk button (one
// frame: the same border and fill), above the thumb; the frame follows the finger for the hold's
// gestures, which are unchanged. Setting "Show dictation in the button" (on by default); off,
// the grey line in the transcript as before. A "Hey" message's hold keeps its own draft.
const dictInButton = () => dictInButtonOn(prefs.get(DICT_CARD_PREF, true));
function dictCardMode() {
  if (state.dict) return null;
  return cardMode({ on: dictInButton(), hold: state.hold, fingers: hp && holdHeld() ? fingerCount(hp) : 0 });
}
function renderDictCard() {
  const card = document.getElementById("micCard");
  const mic = document.getElementById("micBtn");
  if (!card || !mic) return;
  // The card is sized from the button, so no card while the button is not laid out (the keyboard
  // hides its row: kb-open); measured at 0 px it stayed a narrow strip after the keyboard went
  // down. The button's ResizeObserver (bindUi) redraws it once the row is back.
  const mode = mic.offsetWidth ? dictCardMode() : null;
  const live = document.getElementById("partialLine");
  if (!mode) {
    if (!card.dataset.mode && mic.dataset.carded !== "true") return;
    card.dataset.mode = "";
    card.classList.remove("show", "clipped");
    card.style.translate = mic.style.translate = "";
    mic.dataset.carded = "false";
    mic.classList.remove("pressed"); // a press flash still running would scale the button while the card fades: no seam
    if (live?.classList.contains("in-button")) {
      live.classList.remove("in-button"); // released: the words go on as the grey line until the final
      viewContent();
    }
    return;
  }
  const first = card.dataset.mode !== mode;
  card.dataset.mode = mode;
  mic.dataset.carded = "true";
  live?.classList.add("in-button");
  const text = card.firstElementChild;
  const words = (state.partial?.text || "").trim();
  if (text.dataset.words !== words || first) {
    text.dataset.words = words;
    text.firstElementChild.textContent = words || "Listening...";
    card.dataset.empty = String(!words);
  }
  // One frame: the card spans the button and takes its border and fill (the gesture colours too).
  const cs = getComputedStyle(mic);
  card.style.left = `${mic.offsetLeft}px`;
  card.style.width = `${mic.offsetWidth}px`;
  card.style.borderColor = cs.borderLeftColor;
  card.style.backgroundColor = cs.backgroundColor;
  text.style.maxHeight = `${cardMaxHeight(parseFloat(getComputedStyle(text).lineHeight) || 23, innerHeight)}px`;
  card.classList.toggle("clipped", text.firstElementChild.offsetHeight > text.clientHeight + 1);
  card.classList.add("show");
  // The finger's drag moves the whole frame (button and card); a Bluetooth button's hold has no finger.
  const h = state.hold;
  let off = { x: 0, y: 0 };
  if (mode === "finger" && h.y0 != null && h.fy != null) {
    // Down stops where the button's bottom meets the text field's bottom: over the field, never off screen.
    const room = $("typeForm").getBoundingClientRect().bottom - (mic.offsetTop + mic.offsetHeight + mic.offsetParent.getBoundingClientRect().top);
    off = frameOffset(h.fx != null && h.x0 != null ? h.fx - h.x0 : 0, h.fy - h.y0, { maxDown: Math.max(0, room) });
  }
  const t = off.x || off.y ? `${off.x}px ${off.y}px` : "";
  if (mic.style.translate !== t) card.style.translate = mic.style.translate = t;
}

function setRosterSort(by) {
  if (!SORTS[by]) return;
  state.rosterSort = by;
  prefs.set("rosterSort", by);
  $("rosterSort").value = by;
  renderRoster();
}

// ---------- per-session controls: compact, clear, model, effort ----------
// Typed into the session's terminal by the bridge (relay sessions only). Model and effort
// go through Claude Code's /model picker with "this session only", so the default in
// ~/.claude/settings.json is never changed. The model list comes from the bridge
// (GET /api/models, discovered from Anthropic's model list), so a new release shows up
// without a client change: newest of each family on top, the rest under "More models".
const CTL_PERMS = [["default", "Default"], ["acceptEdits", "Accept edits"], ["plan", "Plan"], ["auto", "Auto"], ["bypassPermissions", "Bypass"]];
const PERM_SHORT = { default: "default", acceptEdits: "accept edits", plan: "plan", auto: "auto", bypassPermissions: "bypass" };
const CTL_EFFORTS = ["low", "medium", "high", "xhigh", "max"];
const EFFORT_LABEL = { low: "Low", medium: "Medium", high: "High", xhigh: "Extra high", max: "Max" }; // one capitalisation (I19)
const MODELS_MAX_AGE_MS = 30 * 1000; // per session: a restart changes what its /model offers
// Per session id: {data, at, pending}. The bridge marks models that session cannot switch
// to (a process older than the model, or a picker that lacked it) with `unavailable`.
const modelLists = new Map();
let modelsLast = null; // the most recent list from any session, shown while one loads

/** The bridge's model list for a session, fetched at most every 30 s (or now with refresh). */
function loadModels(sid, refresh = false) {
  const e = modelLists.get(sid) || { data: null, at: 0, pending: null };
  modelLists.set(sid, e);
  if (!refresh && e.data && Date.now() - e.at < MODELS_MAX_AGE_MS) return Promise.resolve(e.data);
  if (e.pending && !refresh) return e.pending;
  e.pending = api.models(refresh, sid)
    .then((d) => {
      if (d && Array.isArray(d.top) && d.top.length) Object.assign(e, { data: d, at: Date.now() }), (modelsLast = d);
      return e.data;
    })
    .catch((err) => {
      clog("models-load-failed", { error: String(err?.message || err) });
      return e.data;
    })
    .finally(() => (e.pending = null));
  return e.pending;
}

/** What to draw right now: this session's list, else the last one seen (without per-session marks). */
function modelsFor(sid) {
  const d = modelLists.get(sid)?.data;
  if (d) return d;
  if (!modelsLast) return null;
  const strip = (m) => { const { unavailable, ...rest } = m; return rest; };
  return { ...modelsLast, top: modelsLast.top.map(strip), more: (modelsLast.more || []).map(strip) };
}

/** The Model group of the controls sheet: one row per family with a check on the current
 *  model, then "More models" opening the older and secondary versions. */
function renderModelGroup(box, sid, s) {
  const menu = modelMenu(modelsFor(sid), s?.model);
  const name = s ? displayName(s) : "This session";
  box.replaceChildren();
  const label = Object.assign(document.createElement("div"), { className: "ctl-label", textContent: "Model" });
  const list = Object.assign(document.createElement("div"), { className: "ctl-list", role: "menu" });
  const item = (m, sub = false) => {
    const b = document.createElement("button");
    b.type = "button";
    const off = m.off && !m.on;
    b.className = `ctl-item${m.on ? " on" : ""}${sub ? " sub" : ""}${off ? " off" : ""}`;
    b.dataset.model = m.id;
    b.setAttribute("role", "menuitemradio");
    b.setAttribute("aria-checked", m.on ? "true" : "false");
    const text = Object.assign(document.createElement("span"), { className: "ctl-item-text", textContent: m.label });
    if (off) {
      b.setAttribute("aria-disabled", "true");
      text.append(Object.assign(document.createElement("span"), { className: "ctl-note-inline", textContent: m.off.note }));
    }
    b.append(text, Object.assign(document.createElement("span"), { className: "ctl-check", textContent: m.on ? "✓" : "" }));
    b.addEventListener("click", () => {
      if (m.on) return closeControls();
      if (off) {
        const why = m.off.code === "restart" ? `${name} can't switch to ${m.label} until it restarts.` : `${name}'s Claude Code does not offer ${m.label}.`;
        return window.fvToast?.(why, "info");
      }
      runControl(sid, "model", m.id);
    });
    return b;
  };
  list.append(...menu.top.map((m) => item(m)));
  if (menu.more.length) {
    const moreBtn = document.createElement("button");
    moreBtn.type = "button";
    moreBtn.className = "ctl-item ctl-more";
    moreBtn.setAttribute("aria-expanded", menu.moreOpen ? "true" : "false");
    moreBtn.append(Object.assign(document.createElement("span"), { textContent: menu.moreLabel }),
      Object.assign(document.createElement("span"), { className: "ctl-chev", textContent: "›" }));
    const sub = Object.assign(document.createElement("div"), { className: "ctl-sub", hidden: !menu.moreOpen });
    sub.id = "ctlMoreModels";
    sub.append(...menu.more.map((m) => item(m, true)));
    const refresh = Object.assign(document.createElement("button"), {
      type: "button", className: "ctl-refresh", textContent: "Refresh model list",
    });
    refresh.addEventListener("click", async () => {
      refresh.disabled = true;
      await loadModels(sid, true);
      if (box.isConnected) renderModelGroup(box, sid, state.sessions.find((x) => x.session_id === sid) || s);
    });
    sub.append(refresh);
    moreBtn.addEventListener("click", () => {
      sub.hidden = !sub.hidden;
      moreBtn.setAttribute("aria-expanded", sub.hidden ? "false" : "true");
    });
    list.append(moreBtn, sub);
  }
  box.append(label, list);
  if (needsYou && [...menu.top, ...menu.more].some((m) => m.off && !m.on && m.off.code === "restart")) {
    // "Restart this session to use it" now has the button that does it.
    const r = Object.assign(document.createElement("div"), { className: "ctl-row ctl-model-restart" });
    const b = Object.assign(document.createElement("button"), { type: "button", className: "ctl-btn", textContent: `Restart ${name}` });
    b.dataset.act = "model-restart";
    b.addEventListener("click", () => (closeControls(), needsYou.openRestart(sid)));
    r.append(Object.assign(document.createElement("span"), { className: "ctl-note", textContent: "Newer models need a restart of this session." }), b);
    box.append(r);
  }
}

function closeControls() {
  const vp = $("voicePanel");
  if (vp.parentElement !== $("voicePark")) $("voicePark").append(vp); // park it for the next menu
  document.getElementById("ctlSheet")?.remove();
  document.getElementById("ctlScrim")?.remove();
}

/** "Hands-free for now" (or "Stop hands-free"): the deliberate way in, in the session menu and
 * Settings, with one line on what it does. */
function handsFreeGroup(after = () => {}) {
  const g = Object.assign(document.createElement("div"), { className: "ctl-group ctl-handsfree" });
  const on = !state.standby && !state.voiceOff;
  const noSession = !on && !state.activeId; // hands-free sends to the open session: none yet
  const b = Object.assign(document.createElement("button"), { type: "button", className: `ctl-btn${on ? " on" : ""}`, textContent: on ? "Stop hands-free" : "Hands-free for now", disabled: noSession });
  b.addEventListener("click", () => {
    after();
    if (!state.standby && !state.voiceOff) leaveHandsFree("menu");
    else enterHandsFree("menu");
  });
  const t = Object.assign(document.createElement("div"), { className: "ctl-label", textContent: "Microphone" });
  const note = Object.assign(document.createElement("div"), { className: "ctl-note", textContent: noSession ? "Pick a session first." : "Hands-free sends every pause to this session. It turns itself off after 3 minutes with nothing sent. A two-finger tap on the mic button turns it on or off, or right-click it with a mouse." });
  const row = Object.assign(document.createElement("div"), { className: "ctl-row" });
  row.append(b);
  g.append(t, row, note);
  return g;
}

// ---------- driving mode (driving.js) ----------
// One global setting on the bridge (drivingMode): while on, the bridge asks every agent for two
// spoken sentences at most, and spoken messages lose navigation prompts at their start or end.
// Switching sends nothing to any agent; only new messages carry it.
// No switch in the app (it turns on automatically once driving is detected with confidence):
// the iPhone shell's motion detector (Driving.swift) tells
// the bridge, which applies it while drivingAuto is on (the default; bridge driving.py). Agents
// can still set drivingMode or drivingAuto, and the user can say "driving mode on" or "off" (a hand set,
// it stands until the detector's next change). A page outside the shell only follows the setting.

/** Read the setting and show it: the header pill. */
function renderDriving() {
  state.driving = prefs.get("drivingMode", false) === true;
  const pill = $("drivingPill");
  if (pill) pill.hidden = !state.driving;
  followDrivingLock();
}

/** The shell's motion detector follows drivingAuto (it asks for motion access once, with the app
 *  in front, only while that is on). No shell, or an older one: nothing. */
function configureDrivingMotion(why) {
  const plugin = window.Capacitor?.Plugins?.DrivingMotion;
  if (!plugin?.configure) return;
  const auto = prefs.get("drivingAuto", true) !== false;
  plugin.configure({ auto, device: DEVICE_ID }).then((s) => clog("driving-motion-config", { why, auto, ...(s || {}) }), () => {});
}

/** Driving mode switches this phone's audio mode to callPlain (Maps can speak) and back to the
 *  one before when it turns off (drivingLockStep, driving.js). Whoever switched it: the phone's
 *  motion detector, a voice command, an agent or a Shortcut all land in renderDriving. The mode before is kept in
 *  this page's own storage (audioLockBeforeDriving, not synced). iPhone build 18 shells only. */
function followDrivingLock() {
  if (!nativeAudioLockCapable()) return;
  const step = drivingLockStep({ driving: state.driving, lock: audioLockPref(), before: prefs.get("audioLockBeforeDriving", null) });
  if (step.before !== prefs.get("audioLockBeforeDriving", null)) prefs.set("audioLockBeforeDriving", step.before);
  if (!step.changed) return;
  prefs.set("audioLock", AUDIO_LOCKS.includes(step.lock) ? step.lock : "call");
  clog("audio-lock-driving", { driving: state.driving, lock: step.lock });
  shareAlwaysOn("driving mode");
}

/** The spoken "driving mode on" / "off" (the only switch left in the app). */
function setDriving(on, by) {
  prefs.set("drivingMode", Boolean(on)); // synced to the bridge (settings.js)
  renderDriving();
  clog("driving-mode", { on: Boolean(on), by });
}

// ---------- names and nicknames (names.js) ----------
// The name is the session's real name as Claude Code has it when a human set it there, else
// the fleet persona name, else the app's default (the bridge decides and says which in
// name_source). Rename changes the name in Claude itself (bridge rename.py: a closed session
// through the SDK, a running one by /rename typed into its idle, empty terminal; when it
// cannot take it now, the bridge says why and "Rename when it is idle" queues it). Nicknames
// are optional extra spoken addresses for "Hey", "Quietly" or "Silently", up to 5, saved on
// the bridge for every device and every Mac. Warnings never block.

/** The Name group at the top of the session sheet: the real name, its nicknames, Nicknames. */
function nameGroup(s) {
  const g = Object.assign(document.createElement("div"), { className: "ctl-group", id: "ctlName" });
  const nicks = nicknamesOf(s);
  const also = nicks.length ? ` (also ${nicks.join(", ")})` : "";
  const rn = Object.assign(document.createElement("button"), { type: "button", className: "ctl-btn", id: "ctlRename", textContent: "Rename" });
  rn.addEventListener("click", () => (closeControls(), openRename(s.session_id)));
  const b = Object.assign(document.createElement("button"), { type: "button", className: "ctl-btn", id: "ctlNicknames", textContent: "Nicknames" });
  b.addEventListener("click", () => (closeControls(), openNicknames(s.session_id)));
  const row = Object.assign(document.createElement("div"), { className: "ctl-row" });
  row.append(rn, b);
  g.append(Object.assign(document.createElement("div"), { className: "ctl-label", textContent: "Name" }),
    Object.assign(document.createElement("div"), { className: "ctl-note name-now", textContent: `Hey ${s.name}${also}` }));
  if (s.rename_pending) g.append(Object.assign(document.createElement("div"), { className: "ctl-note", id: "ctlRenameWait", textContent: renameWaitText(s.rename_pending) }));
  if (s.remote_control_note) g.append(Object.assign(document.createElement("div"), { className: "ctl-note", id: "ctlClaudeApp", textContent: s.remote_control_note })); // the fleet's "Not in the Claude app: ..." (bridge claudeapp.py)
  g.append(row);
  return g;
}

function closeRename() {
  document.getElementById("renameSheet")?.remove();
  document.getElementById("renameScrim")?.remove();
}

/** The rename sheet: one field, Save. The bridge renames the session in Claude; when a
 *  running session cannot take it now it says why in plain words and offers "Rename when it
 *  is idle" (shown here and in the menu until it is applied or gives up). */
function openRename(sid) {
  closeRename();
  const row = () => state.sessions.find((x) => x.session_id === sid);
  const s0 = row();
  if (!s0) return false;
  const el = (tag, props = {}) => Object.assign(document.createElement(tag), props);
  const scrim = el("div", { id: "renameScrim", className: "ctl-scrim" });
  scrim.addEventListener("click", closeRename);
  const sheet = el("div", { id: "renameSheet", className: "ctl-sheet name-sheet" });
  const head = el("div", { className: "sheet-head" });
  // Done keeps what was typed (a new name typed then Done used to be thrown away). A name that can be saved is saved; anything else just closes.
  const done = () => (!saving && renameState(input.value, row() || s0).canSave ? go(false) : closeRename());
  head.append(el("h2", { className: "ctl-title", textContent: `Rename ${s0.name}` }),
    el("button", { type: "button", className: "btn ghost small ctl-close", textContent: "Done", onclick: () => done() }));
  const input = el("input", { id: "renameInput", type: "text", className: "name-input", value: s0.name || "", maxLength: MAX_NAME, autocomplete: "off" });
  input.setAttribute("aria-label", "New name");
  input.setAttribute("autocapitalize", "words");
  const note = el("div", { id: "renameNote", className: "ctl-note", textContent: renameNote(s0) });
  const msgs = el("ul", { id: "renameMsgs", className: "name-msgs" });
  const save = el("button", { type: "button", className: "ctl-btn on", id: "renameSave", textContent: "Save" });
  const later = el("button", { type: "button", className: "ctl-btn", id: "renameLater", textContent: "Rename when it is idle", hidden: true });
  const cancel = el("button", { type: "button", className: "ctl-btn", id: "renameCancel", textContent: "Cancel the waiting rename", hidden: true });
  const line = (text, cls) => msgs.append(el("li", { className: cls, textContent: text }));
  let saving = false;
  const render = () => {
    const s = row() || s0;
    const f = renameState(input.value, s);
    msgs.replaceChildren();
    if (f.error) line(f.error, "name-err");
    if (s.rename_pending) line(renameWaitText(s.rename_pending), "name-hint");
    save.disabled = saving || !f.canSave;
    save.textContent = saving ? "Saving" : "Save";
    cancel.hidden = !s.rename_pending;
    later.hidden = true;
    return f;
  };
  const go = async (whenIdle) => {
    const s = row() || s0;
    const f = render();
    if (!f.canSave || saving) return false;
    saving = true;
    render();
    later.disabled = true;
    try {
      const out = await api.renameSession(sid, f.name, DEVICE_ID, whenIdle);
      saving = false;
      clog("rename", { sid, old: s.name, name: f.name, route: out.route, queued: Boolean(out.queued), warnings: (out.warnings || []).length });
      if (out.queued) {
        s.rename_pending = { name: out.name, reason: out.reason, until: out.until };
        render();
        flash(`Will rename ${s.name} to ${out.name} when it is idle`);
      } else {
        const old = s.name;
        Object.assign(s, { name: out.name, name_source: "claude", rename_pending: null });
        if (old && old !== out.name) s.aliases = [...new Set([...(s.aliases || []), old])]; // "Hey <old name>" until the next list
        renderRoster();
        if (state.activeId === sid) showHeaderName(s);
        closeRename();
        const warn = (out.warnings || []).map(warningText)[0]; // a close call with another name: said once
        flash(warn ? `Renamed to ${out.name}. ${warn}` : `Renamed to ${out.name}`, warn ? FLASH_ASK_MS : undefined);
      }
      loadSessions({ quiet: true });
      return true;
    } catch (err) {
      saving = false;
      const e = renameError(err);
      const shown = sheet.isConnected;
      clog("rename-failed", { sid, status: err?.status, code: err?.body?.code, detail: err?.detail, shown });
      if (!shown) {
        // The sheet was closed while it was saving (the refusal once landed in a closed
        // sheet and nothing was seen). The status line says it.
        const t = renameFailedText(f.name, e.text);
        flash(t, FLASH_ASK_MS, { title: t });
        return false;
      }
      render();
      msgs.prepend(el("li", { className: "name-err", id: "renameWhy", textContent: e.text }));
      later.hidden = !e.canWait;
      return false;
    } finally {
      saving = false;
      later.disabled = false;
    }
  };
  save.addEventListener("click", () => go(false));
  later.addEventListener("click", () => go(true));
  cancel.addEventListener("click", async () => {
    try {
      await api.cancelRename(sid);
      const s = row();
      if (s) s.rename_pending = null;
      flash("The waiting rename is cancelled");
    } catch (err) {
      clog("rename-cancel-failed", { sid, status: err?.status });
    }
    render();
    loadSessions({ quiet: true });
  });
  input.addEventListener("input", render);
  input.addEventListener("keydown", (e) => e.key === "Enter" && (e.preventDefault(), go(false)));
  const rowEl = el("div", { className: "ctl-row" });
  rowEl.append(save, later, cancel);
  sheet.append(head, el("div", { className: "ctl-label", textContent: "Name" }), input, note, msgs, rowEl);
  document.body.append(scrim, sheet);
  render();
  input.focus?.({ preventScroll: true });
  input.select?.();
  return true;
}

function closeNicknames() {
  document.getElementById("nameSheet")?.remove();
  document.getElementById("nameScrim")?.remove();
}

/** The nicknames sheet: the real name (read-only), up to 5 nicknames, live warnings, Save
 *  (says the name and nicknames back in the session's voice), and "Test it" (hold, say "Hey"
 *  and the name or a nickname, see what was heard). */
function openNicknames(sid, { created = false } = {}) {
  closeNicknames();
  const row = () => state.sessions.find((x) => x.session_id === sid);
  const s0 = row();
  if (!s0) return false;
  const el = (tag, props = {}) => Object.assign(document.createElement(tag), props);
  const scrim = el("div", { id: "nameScrim", className: "ctl-scrim" });
  scrim.addEventListener("click", closeNicknames);
  const sheet = el("div", { id: "nameSheet", className: "ctl-sheet name-sheet" });
  const head = el("div", { className: "sheet-head" });
  const title = el("h2", { className: "ctl-title", textContent: `Nicknames for ${s0.name}` });
  head.append(title, el("button", { type: "button", className: "btn ghost small ctl-close", textContent: "Done", onclick: closeNicknames }));
  const realName = el("div", { id: "nameReal", className: "ctl-note name-now", textContent: s0.name || "" });
  const note = el("div", { id: "nameHint", className: "ctl-note", textContent: nameSourceHint(s0.name_source) });
  const nickIns = Array.from({ length: MAX_NICKNAMES }, (_, i) => {
    const a = el("input", { id: `nameNick${i}`, type: "text", className: "name-input name-alt", value: nicknamesOf(s0)[i] || "", maxLength: 40, autocomplete: "off", placeholder: i ? "" : "Optional: another name, or how it might be heard" });
    a.setAttribute("aria-label", `Nickname ${i + 1}`);
    a.setAttribute("autocapitalize", "words");
    return a;
  });
  const msgs = el("ul", { id: "nameMsgs", className: "name-msgs" });
  const save = el("button", { type: "button", className: "ctl-btn on", id: "nameSave", textContent: "Save" });
  const reset = el("button", { type: "button", className: "ctl-btn", id: "nameReset", textContent: "Remove all nicknames" });
  const testBtn = el("button", { type: "button", className: "ctl-btn name-test", id: "nameTest" });
  const testOut = el("div", { id: "nameTestOut", className: "ctl-note name-test-out", ariaLive: "polite" });
  const addAlt = el("button", { type: "button", className: "ctl-btn", id: "nameAddAlt", hidden: true });
  const typed = () => nickIns.map((a) => a.value);
  const render = () => {
    const s = row() || s0;
    const f = formState(s, typed(), state.sessions);
    realName.textContent = s.name || "";
    msgs.replaceChildren();
    const line = (text, cls) => msgs.append(el("li", { className: cls, textContent: text }));
    if (f.tooShort) line("A nickname needs at least 3 letters or digits.", "name-err");
    for (const c of f.conflicts) line(`${c.session} already answers to "${c.word}". Pick another.`, "name-err");
    const seen = new Set();
    for (const w of f.warnings) {
      const t = warningText(w);
      if (!seen.has(t)) seen.add(t), line(t, "name-warn");
    }
    if (f.warnings.length) line("You can keep it: if it gets mixed up, add what it hears as a nickname.", "name-hint");
    save.disabled = !f.canSave;
    reset.hidden = !nicknamesOf(s).length;
    testBtn.textContent = f.nicknames.length ? `Hold and say "Hey ${f.name}" or a nickname` : `Hold and say "Hey ${f.name}"`;
    return f;
  };
  const doSave = async (why = "save") => {
    const s = row() || s0;
    const f = render();
    if (!f.canSave && why !== "reset") return false;
    save.disabled = true;
    const want = why === "reset" ? [] : f.nicknames;
    try {
      const out = await api.setNicknames(sid, want, DEVICE_ID);
      const nicks = out.nicknames || out.alternates || [];
      clog("nicknames", { sid, name: s.name, old: nicknamesOf(s), nicknames: nicks, warnings: (out.warnings || []).length });
      Object.assign(s, { nicknames: nicks, alternates: nicks });
      s.aliases = [...new Set([...(s.aliases || []), ...nicks])];
      nickIns.forEach((x, i) => (x.value = nicks[i] || ""));
      renderRoster();
      render();
      for (const w of out.warnings || []) {
        const t = warningText(w);
        if (![...msgs.children].some((li) => li.textContent === t)) msgs.append(el("li", { className: "name-warn", textContent: t }));
      }
      const said = nicks.length ? `I'm ${s.name}. Also ${nicks.join(", ")}.` : `I'm ${s.name}.`;
      speak(said, sid, { system: true, force: true, nameCheck: true }); // in its own voice
      flash(nicks.length ? `Saved: Hey ${s.name}, or ${nicks.join(", ")}` : `Saved: Hey ${s.name}, no nicknames`);
      loadSessions({ quiet: true });
      return true;
    } catch (err) {
      clog("rename-failed", { sid, status: err?.status, detail: err?.detail });
      const msg = err?.status === 404 && !/unknown session/i.test(err?.detail || "") ? "This bridge can't save nicknames yet. It needs an update." : err?.detail || "Couldn't save the nicknames.";
      msgs.prepend(el("li", { className: "name-err", textContent: msg }));
      save.disabled = false;
      return false;
    }
  };
  save.addEventListener("click", () => doSave());
  reset.addEventListener("click", () => doSave("reset"));
  for (const i of nickIns) {
    i.addEventListener("input", render);
    i.addEventListener("keydown", (e) => e.key === "Enter" && (e.preventDefault(), doSave()));
  }
  // Test it: hold, say "Hey <name>", let go. Through the normal recognition (the phone's
  // transcriber in a phone mode, else the Mac) and the normal wake matcher; nothing is sent.
  let rec = null;
  const showVerdict = (r) => {
    const s = row() || s0;
    const v = testVerdict(r, s);
    const what = v.heard ? `Heard "${v.heard.replace(/[.!?,;:]+$/, "")}". ` : "Heard nothing. ";
    testOut.textContent = what + (v.matched ? `That wakes ${s.name}.` : v.other ? `That wakes ${v.other}, not ${s.name}.` : `That does not wake ${s.name}.`);
    testOut.dataset.result = v.matched ? "match" : v.close ? "near" : "miss";
    const room = nickIns.some((a) => !a.value.trim());
    addAlt.hidden = !v.suggest;
    addAlt.disabled = !room;
    addAlt.textContent = room ? `Add "${v.suggest}" as a nickname` : "Nicknames are full: clear one to add this";
    addAlt.onclick = async () => {
      const slot = nickIns.find((a) => !a.value.trim());
      if (!slot) return;
      slot.value = v.suggest;
      addAlt.hidden = true;
      await doSave("add-heard");
    };
    clog("name-test", { sid, matched: v.matched, other: Boolean(v.other), near: v.close });
    return v;
  };
  sheet.nameTest = async (pcm) => {
    testOut.textContent = "Checking...";
    testOut.dataset.result = "busy";
    try {
      const s = row() || s0;
      const targets = currentWakeTargets();
      if (!targets.some((t) => t.id === sid)) {
        // Not wakeable right now (not live, or a scratch session): test against its names anyway.
        targets.push({ id: sid, names: [s.name, ...nicknamesOf(s), ...(s.aliases || [])].filter(Boolean), label: s.name, machine: s.machine || null });
      }
      const local = await phoneText(pcm, { quiet: true });
      const r = (local?.text && (await matchText(local, { wake: targets }))) || (await api.sttWake(wavBlob(pcm, 16000), { wake: targets }));
      return showVerdict(r);
    } catch (err) {
      testOut.textContent = plainError("Couldn't check that.", err);
      testOut.dataset.result = "error";
      return null;
    }
  };
  testBtn.addEventListener("pointerdown", async (e) => {
    e.preventDefault();
    if (rec || state.hold) return;
    rec = { t0: performance.now(), ready: withTimeout(ptt.start(), vad.native ? 8000 : 2500, "microphone").catch((err) => (rec && (rec.error = err))) };
    testBtn.classList.add("rec");
    testOut.textContent = "Listening...";
  });
  const stopTest = async () => {
    const r = rec;
    if (!r) return;
    rec = null;
    testBtn.classList.remove("rec");
    await r.ready;
    const pcm = r.error ? null : await ptt.stop().catch(() => null);
    await ptt.release().catch(() => {});
    if (r.error) return void (testOut.textContent = plainError("The microphone didn't start.", r.error));
    if (!pcm || pcm.length < 16000 * 0.4) return void (testOut.textContent = `Hold the button while you say "Hey ${(row() || s0).name}" or a nickname.`);
    await sheet.nameTest(pcm);
  };
  for (const ev of ["pointerup", "pointercancel", "pointerleave"]) testBtn.addEventListener(ev, stopTest);
  const rowEl = (...kids) => {
    const r = el("div", { className: "ctl-row" });
    r.append(...kids);
    return r;
  };
  sheet.append(head,
    el("div", { className: "ctl-label", textContent: "Name" }), realName, note,
    el("div", { className: "ctl-label", textContent: `Nicknames (optional, up to ${MAX_NICKNAMES}): extra names it answers to after Hey, Quietly or Silently` }), ...nickIns,
    msgs, rowEl(save, reset),
    el("div", { className: "ctl-label", textContent: "Test it" }), rowEl(testBtn), testOut, rowEl(addAlt));
  document.body.append(scrim, sheet);
  render();
  if (!created) nickIns[0].focus?.({ preventScroll: true });
  return true;
}

function openControls(sid) {
  closeControls();
  const s = state.sessions.find((x) => x.session_id === sid);
  const relay = s?.mode === "relay";
  const scrim = document.createElement("div");
  scrim.id = "ctlScrim";
  scrim.className = "ctl-scrim";
  scrim.addEventListener("click", closeControls);
  const sheet = document.createElement("div");
  sheet.id = "ctlSheet";
  sheet.className = "ctl-sheet";
  // The same head as every sheet: the title and one Done button, sticky at the top.
  const head = document.createElement("div");
  head.className = "sheet-head";
  const h = document.createElement("h2");
  h.className = "ctl-title";
  h.textContent = `${s ? displayName(s) : "Session"}${s?.model ? `: ${prettyModel(s.model)}${s.effort ? `, ${EFFORT_LABEL[s.effort] || s.effort} effort` : ""}` : ""}`;
  head.append(h, Object.assign(document.createElement("button"), { type: "button", className: "btn ghost small ctl-close", textContent: "Done", onclick: closeControls }));
  sheet.appendChild(head);
  const need = s && ["blocked", "needs_attention", "done"].includes(s.state) ? s.need || s.need_hint || "" : "";
  if (need) {
    // The row's need line in full (it used to open on a long-press of the row, now talk to it).
    const g = Object.assign(document.createElement("div"), { className: "ctl-group", id: "ctlNeed" });
    g.append(Object.assign(document.createElement("div"), { className: "ctl-label", textContent: s.state === "done" ? "What it finished" : "What it needs" }),
      Object.assign(document.createElement("div"), { className: "ctl-note ctl-need", textContent: need }));
    sheet.appendChild(g);
  }
  if (s?.state === "working" || (sid === state.activeId && showStop({ pill: computeState(), working: rosterWorking() }))) {
    // Working: stop its current task (one tap, no confirm; the result shows in the pill or a toast).
    const g = Object.assign(document.createElement("div"), { className: "ctl-group", id: "ctlStopTask" });
    const b = Object.assign(document.createElement("button"), { type: "button", className: "ctl-btn", id: "ctlStopTaskBtn", textContent: "Stop its task" });
    b.addEventListener("click", () => (closeControls(), stopTask(sid, "menu")));
    const w = Object.assign(document.createElement("div"), { className: "ctl-row" });
    w.append(b);
    g.append(Object.assign(document.createElement("div"), { className: "ctl-label", textContent: "Working" }), w);
    sheet.appendChild(g);
  }
  if (relay && needsYou) {
    // Its terminal may be asking something (a permission prompt, a question): see it and answer here.
    const g = Object.assign(document.createElement("div"), { className: "ctl-group", id: "ctlScreen" });
    const b = Object.assign(document.createElement("button"), { type: "button", className: "ctl-btn", textContent: "See what its terminal asks" });
    b.addEventListener("click", () => (closeControls(), needsYou.open(sid)));
    const w = Object.assign(document.createElement("div"), { className: "ctl-row" });
    w.append(b);
    g.append(w);
    sheet.appendChild(g);
  }
  if (s) sheet.appendChild(nameGroup(s));
  const pinBox = Object.assign(document.createElement("div"), { className: "ctl-group", id: "ctlPins" });
  sheet.appendChild(pinBox);
  renderPinGroup(pinBox, sid);
  sheet.appendChild(handsFreeGroup(() => closeControls()));
  // Voice and speed act on the open session (as the old main-screen line did).
  if (sid === state.activeId) {
    renderVoicePanel();
    sheet.appendChild($("voicePanel"));
  } else {
    const g = Object.assign(document.createElement("div"), { className: "ctl-group", id: "ctlVoiceElsewhere" });
    g.append(Object.assign(document.createElement("div"), { className: "ctl-label", textContent: "Voice and speed" }),
      Object.assign(document.createElement("div"), { className: "ctl-note", textContent: "Open this session to change its voice and speed." }));
    sheet.appendChild(g);
  }
  if (!relay) {
    const n = document.createElement("div");
    n.className = "ctl-note";
    n.textContent = "Context, model and effort controls work on sessions running in a terminal (the relay badge).";
    sheet.appendChild(n);
  } else {
    const btn = (label, fn, cls = "") => {
      const b = document.createElement("button");
      b.type = "button";
      b.className = `ctl-btn ${cls}`;
      b.textContent = label;
      if (cls === "on") {
        // The current choice: a check and aria-current, like the model list (I19).
        b.setAttribute("aria-current", "true");
        b.prepend(Object.assign(document.createElement("span"), { className: "ctl-check", textContent: "\u2713 ", ariaHidden: "true" }));
      }
      b.addEventListener("click", fn);
      return b;
    };
    const row = (title, buttons) => {
      const r = document.createElement("div");
      r.className = "ctl-group";
      const t = document.createElement("div");
      t.className = "ctl-label";
      t.textContent = title;
      const w = document.createElement("div");
      w.className = "ctl-row";
      w.append(...buttons);
      r.append(t, w);
      sheet.appendChild(r);
    };
    const confirmBox = document.createElement("div");
    confirmBox.className = "ctl-confirm";
    confirmBox.hidden = true;
    confirmBox.append(
      Object.assign(document.createElement("span"), { textContent: "Clear all context for this session?" }),
      btn("Cancel", () => (confirmBox.hidden = true)),
      btn("Clear context", () => runControl(sid, "clear"), "danger")
    );
    row("Context", [
      btn("Compact context", () => runControl(sid, "compact")),
      btn("Clear context", () => (confirmBox.hidden = false)),
    ]);
    sheet.appendChild(confirmBox);
    const models = Object.assign(document.createElement("div"), { className: "ctl-group", id: "ctlModels" });
    sheet.appendChild(models);
    renderModelGroup(models, sid, s);
    const e = modelLists.get(sid);
    const fresh = e?.data && Date.now() - e.at < MODELS_MAX_AGE_MS;
    if (!fresh) loadModels(sid).then(() => models.isConnected && renderModelGroup(models, sid, s));
    row("Effort", CTL_EFFORTS.map((e) => btn(EFFORT_LABEL[e] || e, () => runControl(sid, "effort", e), s?.effort === e ? "on" : "")));
    const permConfirm = document.createElement("div");
    permConfirm.className = "ctl-confirm";
    permConfirm.hidden = true;
    permConfirm.append(
      Object.assign(document.createElement("span"), { textContent: "Bypass permissions: the session runs every tool without asking." }),
      btn("Cancel", () => (permConfirm.hidden = true)),
      btn("Bypass permissions", () => runControl(sid, "permission", "bypassPermissions"), "danger")
    );
    row("Permissions", CTL_PERMS.map(([k, label]) => btn(label, () => (k === "bypassPermissions" ? (permConfirm.hidden = false) : runControl(sid, "permission", k)), s?.permission_mode === k ? "on" : "")));
    sheet.appendChild(permConfirm);
  }
  if (needsYou && (relay || s?.stopped)) sheet.appendChild(needsYou.restartGroup(sid, s, closeControls));
  // Settings from the main screen too, not only the gear in the Sessions drawer (I20).
  const app = Object.assign(document.createElement("div"), { className: "ctl-group ctl-app" });
  const list = Object.assign(document.createElement("div"), { className: "ctl-list" });
  const set = Object.assign(document.createElement("button"), { type: "button", className: "ctl-item", id: "ctlSettings" });
  set.append(Object.assign(document.createElement("span"), { textContent: "Settings" }),
    Object.assign(document.createElement("span"), { className: "ctl-chev", textContent: "\u203A", ariaHidden: "true" }));
  set.addEventListener("click", () => (closeControls(), openSettings()));
  list.append(set);
  app.append(list);
  sheet.appendChild(app);
  document.body.append(scrim, sheet);
}

/** What a control is doing, in a few words, on the sheet while it runs ("Switching to Opus 5.5..."). */
function controlDoing(sid, action, value) {
  if (action === "model") {
    const d = modelsFor(sid);
    const m = d && [...(d.top || []), ...(d.more || [])].find((x) => x.id === value);
    return `Switching to ${m?.label || prettyModel(value)}...`;
  }
  return { compact: "Compacting...", clear: "Clearing context...", effort: `Setting ${EFFORT_LABEL[value] || value} effort...`,
    permission: "Changing permissions..." }[action] || "Working...";
}

/** The sheet's one status line, under its title (sticky with it): progress, or why it failed. */
function ctlStatus(sheet, text, err = false) {
  const head = sheet?.querySelector(".sheet-head");
  if (!head) return;
  let s = head.querySelector(".ctl-status");
  if (!s) head.append((s = Object.assign(document.createElement("p"), { className: "ctl-status", role: "status" })));
  s.textContent = text || "";
  s.classList.toggle("err", err);
}

async function runControl(sid, action, value = null) {
  const sheet = document.getElementById("ctlSheet");
  if (sheet?.classList.contains("busy")) return; // one change at a time
  sheet?.classList.add("busy");
  ctlStatus(sheet, controlDoing(sid, action, value));
  try {
    const r = await api.control(sid, action, value);
    if (sheet && document.getElementById("ctlSheet") === sheet) closeControls();
    const msg = {
      compact: "Compacting context...",
      clear: "Context cleared.",
      model: `Model set to ${r.detail} (this session only).`,
      effort: `Effort set: ${r.detail} (this session only).`,
      permission: `Permissions: ${r.detail}`,
    }[action];
    clog("session-control", { action, value, detail: r.detail });
    if (sid !== state.activeId) window.fvToast?.(msg, "info");
    else if (action === "compact") compactingRow();
    else if (action === "clear") addLine(msg, "command"); // part of the session's history
    else flash(msg.replace(/\.$/, "")); // the user's own setting, confirmed
    setTimeout(async () => {
      await loadSessions();
      if (sid === state.activeId) loadContext(sid);
    }, action === "compact" || action === "clear" ? 2500 : 2000);
  } catch (err) {
    sheet?.classList.remove("busy");
    const s = state.sessions.find((x) => x.session_id === sid);
    clog("session-control-failed", { action, value, status: err?.status, detail: err?.detail || String(err?.message || err) });
    const why = controlErrorText(err, s ? displayName(s) : "", action);
    if (sheet && document.getElementById("ctlSheet") === sheet) ctlStatus(sheet, why, true); // stays where the user looked
    else window.fvToast?.(why);
    if (action === "model") modelLists.delete(sid); // the bridge may now know this session lacks it
  }
}

// ---------- pinned agents (pins.js) ----------
// Pinned rows sit on top of the list in the order the user set; pins name the agent (persona,
// else machine + folder), so a /clear or restart keeps them. Saved on the bridge (every
// device) and on this device (used while the bridge is unreachable or has none yet).

/** The bridge's pins, unless they were changed here while the request was out. */
async function loadPins() {
  const gen = state.pinsGen;
  let bridge = null;
  try {
    bridge = await api.pins();
  } catch {
    return; // keep what we have (this device's copy)
  }
  if (gen !== state.pinsGen) return;
  state.pinsBridge = bridge; // first run (never set) pins the operator once it is listed (seedPins)
  const r = resolvePins({ bridge, local: state.pins });
  state.pins = r.pins;
  prefs.set("pins", r.pins);
  if (r.push) api.setPins(r.pins).catch((err) => clog("pins-save-failed", { err: String(err?.message || err) }));
}

function savePins(list, why) {
  state.pins = list;
  state.pinsGen++;
  prefs.set("pins", list);
  clog("pins", { why, pins: list.map((e) => e.persona || e.dir) });
  api.setPins(list).catch((err) => clog("pins-save-failed", { err: String(err?.message || err) }));
  renderRoster();
}

/** First run for this account: pins never set (not "all removed"), so the operator is
 *  pinned first, once. Saving records the change on the bridge, so it never happens again. */
function seedPins() {
  const list = operatorFirstPin({ bridge: state.pinsBridge, pins: state.pins, rows: state.sessions, name: displayName });
  if (!list) return;
  state.pinsBridge = null;
  savePins(list, "first-run");
}

/** Identity learned since pinning (a persona appeared, an agent moved Macs) is saved. */
function learnPins() {
  if (!state.pins.length || !state.sessions.length) return;
  const r = refreshPins(state.pins, visibleRows());
  if (r.changed) savePins(r.pins, "learned");
}

function pinState(sid) {
  const rows = visibleRows();
  const s = rows.find((x) => x.session_id === sid) || state.sessions.find((x) => x.session_id === sid);
  if (!s) return null;
  const all = rows.includes(s) ? rows : [...rows, s];
  const m = pinMap(all, state.pins);
  const index = pinIndexOf(s, all, state.pins);
  const shown = [...new Set(m.values())].sort((a, b) => a - b);
  return { s, rows: all, index, shown: new Set(shown), first: index === shown[0], last: index === shown[shown.length - 1] };
}

function setPinned(sid, on) {
  const p = pinState(sid);
  if (!p) return false;
  if (on && p.index < 0) savePins(addPin(state.pins, p.s, p.rows, displayName(p.s)), "pin");
  else if (!on && p.index >= 0) savePins(removePin(state.pins, p.index), "unpin");
  return true;
}

function movePinned(sid, delta) {
  const p = pinState(sid);
  if (p && p.index >= 0) savePins(movePin(state.pins, p.index, delta, p.shown), delta < 0 ? "up" : "down");
}

/** The List group of the session sheet: Pin to top / Unpin, and Move up / Move down for a
 *  pinned row (the list also reorders by dragging a pinned row's number, bindPinDrag). The
 *  sheet stays open to repeat. */
function renderPinGroup(box, sid) {
  const p = pinState(sid);
  box.replaceChildren();
  if (!p) return;
  const b = (label, fn, extra = {}) =>
    Object.assign(document.createElement("button"), { type: "button", className: "ctl-btn", textContent: label, onclick: () => (fn(), renderPinGroup(box, sid)), ...extra });
  const w = Object.assign(document.createElement("div"), { className: "ctl-row" });
  if (p.index < 0) w.append(b("Pin to top", () => setPinned(sid, true), { id: "ctlPin" }));
  else {
    w.append(
      b("Unpin", () => setPinned(sid, false), { id: "ctlPin" }),
      b("Move up", () => movePinned(sid, -1), { id: "ctlPinUp", disabled: p.first }),
      b("Move down", () => movePinned(sid, +1), { id: "ctlPinDown", disabled: p.last })
    );
  }
  box.append(Object.assign(document.createElement("div"), { className: "ctl-label", textContent: "Order in the list" }), w);
}

/** Drag to reorder pinned agents: the
 *  pinned row's number on its right is the handle, so the row's own tap, hold to talk and the
 *  list's scroll are untouched. The handle follows the finger (or mouse) at once, the other
 *  pinned rows make room as it passes them, and the drop saves the order like Move up/down
 *  (this device, the bridge, the button's pin list). A light tap on pickup and on drop. */
function bindPinDrag() {
  const ul = $("sessionList");
  const tick = () => {
    try {
      window.Capacitor?.Plugins?.Haptics?.impact?.({ style: "LIGHT" });
    } catch {}
  };
  const groups = () => {
    // pin index -> its li elements, in display order
    const m = new Map();
    for (const li of ul.querySelectorAll("li.pin-li")) {
      const i = Number(li.dataset.pin);
      if (!m.has(i)) m.set(i, []);
      m.get(i).push(li);
    }
    return m;
  };
  const shift = (lis, y) => lis.forEach((li) => (li.style.transform = y ? `translateY(${y}px)` : ""));
  const topOf = (lis) => lis[0].getBoundingClientRect().top;
  ul.addEventListener("pointerdown", (e) => {
    const g = e.target.closest?.(".s-grip");
    if (!g || pinDrag || (e.button !== undefined && e.button > 0)) return;
    const li = g.closest("li.pin-li");
    const from = Number(li.dataset.pin);
    const gs = groups();
    const lis = gs.get(from);
    if (!lis || gs.size < 2) return; // one pinned agent: nothing to reorder
    e.preventDefault();
    try {
      g.setPointerCapture(e.pointerId);
    } catch {}
    pinDrag = { id: e.pointerId, from, lis, y0: e.clientY, top0: topOf(lis), dy: 0, pos: [...gs.keys()].indexOf(from), shown: [...gs.keys()] };
    lis.forEach((x) => x.classList.add("pin-dragging"));
    document.body.classList.add("pin-drag");
    tick();
  });
  ul.addEventListener("pointermove", (e) => {
    const d = pinDrag;
    if (!d || e.pointerId !== d.id) return;
    e.preventDefault();
    d.dy = e.clientY - d.y0;
    shift(d.lis, 0);
    const top = topOf(d.lis);
    const h = d.lis[d.lis.length - 1].getBoundingClientRect().bottom - top;
    const center = d.top0 + d.dy + h / 2;
    const others = [...groups()].filter(([i]) => i !== d.from);
    const mids = others.map(([, l]) => {
      const a = l[0].getBoundingClientRect();
      const b = l[l.length - 1].getBoundingClientRect();
      return (a.top + b.bottom) / 2;
    });
    const pos = dropPos(mids, center);
    if (pos !== d.pos) {
      // make room: the dragged rows go before the pin now at that slot (or after the last one)
      const ref = pos < others.length ? others[pos][1][0] : others[others.length - 1][1].at(-1).nextSibling;
      for (const x of d.lis) ul.insertBefore(x, ref);
      d.pos = pos;
      try {
        window.Capacitor?.Plugins?.Haptics?.selectionChanged?.();
      } catch {}
    }
    shift(d.lis, d.top0 + d.dy - topOf(d.lis));
  });
  const end = (e) => {
    const d = pinDrag;
    if (!d || e.pointerId !== d.id) return;
    pinDrag = null;
    shift(d.lis, 0);
    d.lis.forEach((x) => x.classList.remove("pin-dragging"));
    document.body.classList.remove("pin-drag");
    tick();
    const next = dropPin(state.pins, d.from, d.pos, d.shown);
    const moved = next.some((x, i) => x !== state.pins[i]);
    clog("pin-drag", { from: d.from, to: d.pos, moved });
    rosterDeferred = false;
    if (moved) savePins(next, "drag"); // redraws the list
    else renderRoster();
  };
  ul.addEventListener("pointerup", end);
  ul.addEventListener("pointercancel", end);
}

/** The sessions the roster could show (filtered, not sorted). */
function visibleRows() {
  return state.sessions.filter((s) => rosterShows(s, { showTest: state.showTest, activeId: state.activeId }));
}

/** The sessions the roster shows, pinned first, then in its sort order (also the order edge swipes follow). */
function visibleSorted() {
  const local = state.sessions[0]?.machine || null; // the bridge lists its own Mac first
  return applyPins(sortSessions(visibleRows(), state.rosterSort, local), state.pins);
}

function renderRoster() {
  if (pinDrag) {
    rosterDeferred = true; // drawn again on the drop
    return;
  }
  if (rowPress) {
    // A finger is on a row: drawn again once it lifts (a new row under the finger would lose the press).
    rosterDeferred = true;
    if (state.rowTalk) paintRowTalkFor(state.rowTalk.sid);
    return;
  }
  buttonMap?.syncPins?.(); // the button's multi-press counts the pinned agents (buttonmap.js)
  actionButton?.rosterChanged?.(); // the Action button's slots name pinned agents and sessions (actionbutton.js)
  // The header's session controls do nothing with no session: say so (W9).
  $("activeCtl").disabled = !state.activeId;
  renderStopTask(); // the roster's "working" shows the stop button
  const ul = $("sessionList");
  ul.textContent = "";
  if (!state.sessions.length) {
    const li = document.createElement("li");
    li.className = "line";
    li.textContent = "No sessions found.";
    ul.appendChild(li);
    return;
  }
  let lastMachine = null;
  const machines = new Set(state.sessions.map((x) => x.machine).filter(Boolean));
  const mineOpt = $("rosterSort").querySelector('option[value="mine"]');
  if (mineOpt) mineOpt.hidden = !hasMine(state.sessions); // an older bridge: not offered (it sorts as Recent)
  const by = state.rosterSort;
  const list = visibleSorted();
  const pinned = pinMap(list, state.pins);
  const numbers = pinNumbers(list, state.pins); // the number the user's button reaches each pinned agent with
  const heads = by === "machine" && machines.size > 1;
  if (heads && pinned.size) {
    const h = document.createElement("li");
    h.className = "machine-head";
    h.textContent = "Pinned";
    ul.appendChild(h);
  }
  for (const s of list) {
    const isPinned = pinned.has(s.session_id);
    if (heads && !isPinned && s.machine && s.machine !== lastMachine) {
      lastMachine = s.machine;
      const h = document.createElement("li");
      h.className = "machine-head";
      h.textContent = machineLabel(s);
      ul.appendChild(h);
    }
    const li = document.createElement("li");
    const b = document.createElement("button");
    b.type = "button";
    const ok = isAttachable(s);
    b.className = `session${s.session_id === state.activeId ? " active" : ""}${ok ? "" : " disabled"}${isPinned ? " pinned" : ""}`;
    b.setAttribute("aria-disabled", String(!ok));
    b.dataset.sid = s.session_id;
    const talkBlock = rowTalkBlock(s, { attachable: ok, why: notAttachableText(s, "It") });
    b.setAttribute("aria-description", talkBlock ? `Press and hold does nothing here: ${talkBlock}` : "Press and hold to talk to this session; release to send. Slide sideways to cancel.");
    const top = document.createElement("div");
    top.className = "s-top";
    const name = document.createElement("span");
    name.className = "s-name";
    name.textContent = displayName(s);
    if (isPinned) {
      const pin = document.createElement("span");
      pin.className = "s-pin";
      pin.title = "Pinned";
      pin.setAttribute("aria-label", "Pinned");
      top.appendChild(pin);
    }
    top.appendChild(name);
    if (drafts.has(s.session_id)) {
      // Words typed (or dictated) for it and not sent.
      const dr = document.createElement("span");
      dr.className = "s-draft";
      dr.textContent = "draft";
      dr.title = "Unsent words in its text field";
      top.appendChild(dr);
    }
    // Machine tag and chip travel together: beside the name, or on their own line under it.
    const tags = document.createElement("span");
    tags.className = "s-tags";
    if (s.machine) {
      const mt = document.createElement("span");
      mt.className = "machine-tag";
      mt.textContent = machineLabel(s);
      tags.appendChild(mt);
    }
    if (s.not_answering) {
      // Its Mac missed the last check: shown as last seen (a message to it waits and goes when the Mac answers).
      const aw = document.createElement("span");
      aw.className = "s-away";
      aw.textContent = "not answering";
      aw.title = `${machineLabel(s)} is not answering right now. Shown as last seen; a message to it waits and goes when it answers.`;
      tags.appendChild(aw);
    }
    const dot = document.createElement("span");
    dot.className = "state-dot";
    dot.dataset.state = s.state || "idle";
    dot.title = STATE_LABEL[s.state] || s.state || "";
    top.prepend(dot);
    const badge = document.createElement("span");
    if (s.mode === "relay") {
      // Owned by a tmux terminal; the bridge types into its pane and reads its transcript.
      badge.className = "badge relay";
      badge.textContent = "relay";
      badge.title = `Runs in a terminal${s.pane ? ` (tmux ${s.pane})` : ""}; messages are typed into it`;
    } else if (s.live) {
      badge.className = `badge ${s.owner || ""}`;
      badge.textContent = s.owner === "bridge" ? "live here" : s.owner === "terminal" ? "terminal" : "live";
    }
    // The chip says who owns the session (relay, live here, terminal), never its state: the
    // state is the dot and the meta line, from s.state alone, so they cannot disagree (an
    // "idle" chip sat beside "working 37s").
    if (badge.textContent) tags.appendChild(badge);
    if (tags.childNodes.length) top.appendChild(tags);
    const mark = rowMark(s.session_id); // a user message on its way, or a reply kept for the user
    if (mark) {
      const m = document.createElement("span");
      m.className = "s-mark";
      m.textContent = mark;
      top.appendChild(m);
    }
    b.appendChild(top);
    // What it needs from the user (blocked, needs attention), or what it finished (done,
    // dimmer): the fleet triage's line, else its last prompt. The "..." sheet shows it all
    // (a long-press is talk to it now, bindRowHold).
    const needText = ["blocked", "needs_attention", "done"].includes(s.state) ? s.need || s.need_hint || "" : "";
    if (needText) {
      const nd = document.createElement("div");
      nd.className = `s-need${s.state === "done" ? " done" : ""}`;
      nd.textContent = needText.length <= 80 ? needText : `${needText.slice(0, 79).trimEnd()}\u2026`;
      nd.title = needText;
      if (s.state === "needs_attention" && s.mode === "relay" && needsYou) {
        // The need line opens what its terminal asks, without leaving the open session.
        nd.classList.add("s-answer");
        nd.setAttribute("role", "button");
        nd.addEventListener("click", (e) => (e.stopPropagation(), needsYou.open(s.session_id)));
      }
      b.appendChild(nd);
      b.dataset.hasNeed = "1";
    }
    const cwd = document.createElement("div");
    cwd.className = "s-cwd";
    cwd.textContent = cwdTail(s.cwd);
    cwd.title = s.cwd || "";
    b.appendChild(cwd);
    const meta = document.createElement("div");
    meta.className = "s-meta";
    const st = document.createElement("span");
    [st.textContent, st.title] = stateText(s); // "resting": hosted, no process now, resumes when opened
    const ag = document.createElement("span");
    ag.textContent = age(s.last_active);
    ag.title = s.last_active ? new Date(s.last_active).toLocaleString() : "";
    meta.append(st, ag);
    if (s.model || s.permission_mode) {
      const me = document.createElement("span");
      me.className = "s-model";
      me.textContent = [s.model ? prettyModel(s.model) : "", s.effort, PERM_SHORT[s.permission_mode]].filter(Boolean).join(" \u00B7 ");
      meta.append(me);
    }
    const ctx = contextText(s, { short: true });
    if (ctx) {
      const cx = document.createElement("span");
      cx.className = "s-ctx";
      cx.textContent = ctx;
      cx.title = `${s.context_tokens?.toLocaleString()} tokens in context${s.context_window ? ` of ${s.context_window.toLocaleString()}` : ""}${s.model ? ` (${s.model})` : ""}`;
      meta.append(cx);
    }
    b.appendChild(meta);
    if (!ok) {
      const r = document.createElement("div");
      r.className = "s-reason";
      r.textContent = notAttachableText(s, "It");
      b.appendChild(r);
    }
    paintRowTalk(b, s.session_id); // a held message on its way to it: Listening, Sending, Sent
    b.addEventListener("click", () => selectSession(s.session_id, { by: "row" })); // a hold's click is stopped by bindRowHold
    li.appendChild(b);
    const more = document.createElement("button");
    more.type = "button";
    more.className = "s-more";
    more.setAttribute("aria-label", "Session controls");
    more.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="5" cy="12" r="2"/><circle cx="12" cy="12" r="2"/><circle cx="19" cy="12" r="2"/></svg>'; // an icon: the iOS font has no U+22EF
    more.addEventListener("click", (e) => (e.stopPropagation(), openControls(s.session_id)));
    li.appendChild(more);
    if (isPinned) {
      // Its number (2 presses: 1) is the handle: drag it up or down to reorder (bindPinDrag).
      const n = numbers.get(pinned.get(s.session_id));
      li.dataset.pin = String(pinned.get(s.session_id));
      li.classList.add("pin-li");
      const g = document.createElement("button");
      g.type = "button";
      g.className = "s-grip";
      g.setAttribute("aria-label", `Pinned ${n || ""}. Drag to reorder`);
      g.title = "Drag to reorder";
      g.innerHTML = `<span class="s-num">${n || ""}</span><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="9" cy="6" r="1.6"/><circle cx="15" cy="6" r="1.6"/><circle cx="9" cy="12" r="1.6"/><circle cx="15" cy="12" r="1.6"/><circle cx="9" cy="18" r="1.6"/><circle cx="15" cy="18" r="1.6"/></svg>`;
      g.addEventListener("click", (e) => e.stopPropagation()); // a tap on the handle does nothing
      li.appendChild(g);
    }
    ul.appendChild(li);
  }
}

async function pollHealth() {
  const el = $("health");
  const t0 = Date.now();
  try {
    const h = await api.health(linkJudge.s.healthTimeoutMs);
    const ok = h?.voice_service === true;
    state.webVersion = h?.web_version || state.webVersion;
    renderBuildInfo();
    maybeReloadForNewVersion(h);
    el.dataset.ok = String(ok);
    el.textContent = ok ? "" : "\u25CF"; // nothing when healthy, a red dot when the voice service is down
    el.hidden = ok;
    el.title = `bridge: ${h?.bridge ?? "?"}, voice service: ${ok ? "up" : "down"}`;
    linkAlive("health");
    setLinkDown(false, "health"); // also ends a drop said by other evidence
  } catch (err) {
    clog("health-failed", { err: String(err?.message || err), ms: Date.now() - t0, down: linkState.down });
    linkFailed("health", err, t0);
  }
}

// ---------- drawer (phone width) ----------
function openDrawer() {
  document.body.classList.add("roster-open");
  $("scrim").hidden = false;
  $("rosterToggle").setAttribute("aria-expanded", "true");
}
function closeDrawer() {
  document.body.classList.remove("roster-open");
  $("scrim").hidden = true;
  $("rosterToggle").setAttribute("aria-expanded", "false");
}

// ---------- events ----------
/** If the page got zoomed anyway (older shells, odd gestures), snap back to 1x. */
function resetZoomIfNeeded() {
  const vv = window.visualViewport;
  if (!vv || Math.abs(vv.scale - 1) < 0.01) return;
  const meta = document.querySelector('meta[name="viewport"]');
  if (!meta) return;
  const base = meta.getAttribute("content");
  clog("zoom-reset", { scale: +vv.scale.toFixed(2) });
  meta.setAttribute("content", base.replace("maximum-scale=1,", "maximum-scale=1.01,"));
  requestAnimationFrame(() => meta.setAttribute("content", base));
}

/** Size the message field to its text: one line up to four, then it scrolls inside. */
function fitTypeField() {
  const f = $("typeInput");
  f.style.height = "auto";
  const max = parseFloat(getComputedStyle(f).maxHeight) || 140;
  const want = f.scrollHeight + 2; // borders
  f.style.height = `${Math.min(want, max)}px`;
  f.style.overflowY = want > max ? "auto" : "hidden";
}

function isTyping(e) {
  const t = e.target;
  return t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT" || t.isContentEditable);
}

function bindUi() {
  $("rosterToggle").addEventListener("click", () =>
    document.body.classList.contains("roster-open") ? closeDrawer() : openDrawer()
  );
  $("scrim").addEventListener("click", closeDrawer);
  $("refreshRoster").addEventListener("click", loadSessions);
  $("activeCtl").addEventListener("click", () => state.activeId && openControls(state.activeId));
  $("stopTaskBtn")?.addEventListener("click", () => stopTask(state.activeId, "pill"));
  $("settingsBtn").addEventListener("click", openSettings);
  $("updateNowBtn").addEventListener("click", () => (unlockAudio(), reloadNow("button")));
  $("settingsClose").addEventListener("click", () => ($("settingsSheet").hidden = true));
  mountDevBox(document.querySelector("#settingsSheet .sheet-card"), $("devSection")); // tuning and test tools, one closed box at the bottom (devbox.js)
  $("settingsSheet").addEventListener("click", (e) => e.target.id === "settingsSheet" && ($("settingsSheet").hidden = true));
  $("defVoice").addEventListener("change", (e) => api.setVoiceDefaults({ voice: e.target.value }).then(loadSessions));
  $("defSpeed").addEventListener("input", (e) => ($("defSpeedOut").textContent = Number(e.target.value).toFixed(2)));
  $("sysVoice").addEventListener("change", (e) => setSystemVoice(e.target.value));
  $("sysVoicePreview").addEventListener("click", previewSystemVoice);
  $("defSpeed").addEventListener("change", (e) => api.setVoiceDefaults({ speed: Number(e.target.value) }).then(loadSessions));
  $("quotaPill").addEventListener("click", () => {
    $("quotaSheet").hidden = false;
    renderQuotaSheet();
    loadQuota();
    loadContext(); // fresh numbers each time it opens
  });
  $("quotaClose").addEventListener("click", () => ($("quotaSheet").hidden = true));
  $("quotaSheet").addEventListener("click", (e) => e.target.id === "quotaSheet" && ($("quotaSheet").hidden = true));
  $("rosterSort").value = state.rosterSort;
  renderDriving();
  configureDrivingMotion("load");
  // Whether the bridge tells agents what the user saw or heard (shareSeenStateWithAgents, off by
  // default; receipts.py). The app keeps using that state for itself either way.
  $("seenStateToggle").checked = prefs.get("shareSeenStateWithAgents", false) === true;
  $("seenStateToggle").addEventListener("change", (e) => prefs.set("shareSeenStateWithAgents", e.target.checked));
  $("phoneAlertsToggle").checked = phoneAlertsOn();
  $("phoneAlertsToggle").addEventListener("change", (e) => {
    prefs.set("phoneAlerts", e.target.checked); // synced per device (settings.js)
    phoneAlerts?.handOver();
  });
  $("showTestToggle").checked = state.showTest;
  $("showTestToggle").addEventListener("change", (e) => {
    state.showTest = e.target.checked;
    prefs.set("showTest", state.showTest);
    renderRoster();
  });
  $("rosterSort").addEventListener("change", (e) => setRosterSort(e.target.value));
  // A new session needs a typed name (W10): the button waits for one, and a name in use
  // gets a number ("notes 2"), so two rows never read the same.
  const newName = $("newSessionName");
  const newBtn = $("newSessionForm").querySelector("button[type=submit]");
  const syncNewBtn = () => (newBtn.disabled = !newName.value.trim() || state.creating === true);
  newName.addEventListener("input", syncNewBtn);
  syncNewBtn();
  $("newSessionForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    if (!newName.value.trim() || state.creating) return void newName.focus();
    const name = uniqueName(newName.value, state.sessions.map(displayName));
    state.creating = true;
    syncNewBtn();
    try {
      if (await createSession(name)) {
        newName.value = "";
        $("newAgentSheet").hidden = true; // the scratch form lives in the New agent sheet
      }
    } finally {
      state.creating = false;
      syncNewBtn();
    }
  });

  $("speakHereToggle").checked = prefs.get("speakHere", false);
  $("speakHereToggle").addEventListener("change", (e) => (prefs.set("speakHere", e.target.checked), renderSpeakPill()));
  $("deviceName").value = prefs.get("deviceName", "");
  $("deviceName").addEventListener("change", (e) => (prefs.set("deviceName", e.target.value.trim()), claimAt = 0));
  $("bargeInToggle").checked = state.bargeIn;
  $("bargeInToggle").addEventListener("change", (e) => prefs.set("bargeIn", (state.bargeIn = e.target.checked)));
  $("dictInButtonToggle").checked = dictInButton();
  $("dictInButtonToggle").addEventListener("change", (e) => {
    prefs.set(DICT_CARD_PREF, e.target.checked);
    renderDictCard();
  });
  $("interruptToggle").checked = state.interruptOnSpeak;
  $("interruptToggle").addEventListener("change", (e) =>
    prefs.set("interruptOnSpeak", (state.interruptOnSpeak = e.target.checked))
  );

  // The hold belongs to the fingers on the button (holdpointers.js): another finger landing
  // on it joins the hold (no new press, no tap), and the hold ends only when the last of them
  // lifts, so it can be handed from one finger to another. A finger elsewhere never presses,
  // moves the gesture or ends the hold, and the transcript scrolls under another thumb while
  // the button is held. So no non-passive touch handlers here: on iPhone, a cancelled
  // touchstart blocks native scrolling for every finger until all are lifted. The callout,
  // magnifier and text selection are off by CSS (.mic: touch-callout, user-select, touch-action).
  // The remote button's hold and the Space key's are holders of the same set (hp, at the top):
  // a finger on the button while the remote holds takes the talk over (pressing the screen button
  // during a remote hold, then releasing the remote, acts like a two-finger transfer in the app).
  const mic = $("micBtn");
  const card = $("micCard"); // the dictation card: grabbable as the button while no finger holds (CSS)
  const cardGrabs = () => card.classList.contains("show") && card.dataset.mode === "button";
  // The card spans the button (renderDictCard): redraw it when the button's size changes during a
  // hold (the keyboard going down shows the row again, rotation, a narrower screen).
  if (typeof ResizeObserver === "function") new ResizeObserver(() => { if (state.hold) renderDictCard(); }).observe(mic);
  if (MOCK) window.__fvHoldPointers = () => hp; // dev: for headless checks
  // Fingers down anywhere: while more than one is down the hold finger's movement is
  // not a swipe (it is the hand shifting for the other thumb), so it cannot cancel.
  const down = new Set();
  if (MOCK) window.__fvDown = down; // dev: for headless checks
  document.addEventListener("pointerdown", (e) => e.pointerType === "touch" && down.add(e.pointerId), true);
  for (const ev of ["pointerup", "pointercancel"]) {
    document.addEventListener(ev, (e) => down.delete(e.pointerId), true);
  }
  // iOS can drop a finger's pointerup and pointercancel (seen on a press in the
  // text field after a swipe to text). That finger stayed in `down` for good, every later
  // hold counted as two fingers, and swipes to cancel or to text were ignored. The touch
  // events' own list is what is really on the glass: it counts the fingers, and with no
  // finger left nothing can still be down.
  let onGlass = -1; // fingers on the screen per the last touch event; -1 before any
  const syncGlass = (e) => {
    if (!e.touches) return; // a synthetic event
    onGlass = e.touches.length;
    if (!onGlass && down.size) down.clear();
  };
  for (const ev of ["touchstart", "touchmove", "touchend", "touchcancel"]) document.addEventListener(ev, syncGlass, { passive: true, capture: true });
  const fingers = () => (onGlass >= 0 ? onGlass : down.size);
  // Safety net: if the system takes the hold finger without a pointer event (a zoom or
  // edge gesture), end the hold once no touch is left on the button.
  const releaseIfLost = (e) => {
    if (!state.hold || state.hold.released || !hp || !fingerCount(hp)) return;
    // A hold that began as an unmute (mutehold.js) is held on the mute button.
    if ([...e.touches].some((t) => mic.contains(t.target) || card.contains(t.target) || $("muteBtn").contains(t.target))) return;
    clog("hold-lost-finger", { type: e.type });
    down.clear();
    let res = { r: "none", ends: null };
    for (const [id, p] of [...hp.pts]) if (p.x != null) res = letGo(hp, id, state.hold.gesture); // the fingers are gone; the remote may still hold it
    fingerUp(res, performance.now(), e.type);
  };
  /** A finger's lift, as holdUp answered. The last holder's release ends the talk (sent at
   *  once, or as the slide armed). The last finger off while the remote button (or Space)
   *  still holds: a slide it armed acts now and the button's release does nothing more (an
   *  action taken on the screen button wins, and the physical release is then a no-op); a plain lift leaves
   *  the talk to the button. */
  function fingerUp({ r, ends }, at, why) {
    if (r === "handoff") clog("hold-handoff", { why });
    const h = state.hold;
    if (ends === "act" && h && !h.released) {
      clog("hold-finger-acts", { gesture: h.gesture, holders: hp.pts.size });
      if (buttonTalk && buttonTalk.h === h) buttonTalk = null; // its release finds nothing to end: the plain release sound
    } else if (r === "unfingered") {
      clog("hold-finger-left", { holders: hp.pts.size });
      return void renderMic();
    }
    if (!ends) return; // another holder still holds it
    hp = null;
    state.releaseAt = at; // input latency: release to feedback
    micRelease();
  }
  document.addEventListener("touchend", releaseIfLost, { passive: true, capture: true });
  document.addEventListener("touchcancel", releaseIfLost, { passive: true, capture: true });
  // No zoom: the viewport says so; this catches WebKit's own pinch gesture events and
  // puts the scale back if something zoomed anyway.
  for (const ev of ["gesturestart", "gesturechange"]) document.addEventListener(ev, (e) => e.preventDefault(), { passive: false });
  document.addEventListener("touchend", () => setTimeout(resetZoomIfNeeded, 50), { passive: true });
  // The keyboard shrinks the page instead of sliding it away (I10, viewport.js).
  fitToKeyboard({ transcript: $("transcript"), onFit: () => viewApply("keyboard") }); // never a user scroll
  // Two fingers (touch only): seen at the document first, so a finger beside the button counts
  // and the gesture's fingers reach no press, no tap and nothing under them.
  const whereOnMic = (e) => (mic.contains(e.target) || (cardGrabs() && card.contains(e.target)) ? "on" : nearRect(mic.getBoundingClientRect(), e.clientX, e.clientY));
  document.addEventListener("pointerdown", (e) => {
    lastPointerType = e.pointerType || ""; // a right-click's contextmenu asks (micRightClick)
    if (e.pointerType !== "touch") return;
    const r = twoFinger.down(e.pointerId, e.timeStamp, whereOnMic(e));
    if (r !== "two" && r !== "more") return;
    e.preventDefault();
    e.stopPropagation();
    if (r === "two") twoFingerStart();
  }, true);
  const twoFingerLift = (e, cancel) => {
    if (e.pointerType !== "touch") return;
    const was = twoFinger.busy;
    const v = cancel ? twoFinger.cancel(e.pointerId) : twoFinger.up(e.pointerId, e.timeStamp);
    if (!was && !v) return;
    e.stopPropagation();
    if (v) twoFingerEnd(v);
  };
  document.addEventListener("pointerup", (e) => twoFingerLift(e, false), true);
  document.addEventListener("pointercancel", (e) => twoFingerLift(e, true), true);
  document.addEventListener("click", (e) => {
    if (performance.now() > twoFingerClickUntil && !twoFinger.busy) return;
    e.preventDefault();
    e.stopPropagation();
  }, true);
  function micPointerDown(e) {
    // Left button, touch or pen only: a right-click (ctrl-click on a Mac too) is micRightClick's.
    if (secondaryPress({ pointerType: e.pointerType, button: e.button, ctrlKey: e.ctrlKey, mac: IS_MAC })) return;
    e.preventDefault(); // no compatibility mouse events (does not affect scrolling)
    if (holdHeld()) {
      // Another finger on the button joins the hold: no press, no tap, nothing to hear.
      const r = holdDown(hp, e.pointerId, e.clientX, e.clientY);
      if (r === "join") clog("hold-finger-join", { fingers: fingerCount(hp) });
      else if (r === "take") {
        // The remote button (or Space) holds it and no finger did: this finger takes the
        // gestures over, measured from where it landed; the remote button still holds it too.
        const h = state.hold;
        h.y0 = e.clientY;
        h.x0 = e.clientX;
        h.gesture = null; // nothing armed until it slides (a button's own silent send comes back at its release)
        clog("hold-finger-take", { holders: hp.pts.size });
        tapFeedback();
        renderMic();
      }
      try { mic.setPointerCapture?.(e.pointerId); } catch {}
      return;
    }
    hp = newHoldPointers();
    holdDown(hp, e.pointerId, e.clientX, e.clientY);
    mic.setPointerCapture?.(e.pointerId);
    state.lastPointerDown = performance.now();
    state.pressAt = eventTime(e); // input latency: press to feedback
    micPress(e.clientY, e.clientX);
  }
  mic.addEventListener("pointerdown", micPointerDown);
  // The dictation card (dictcard.js) is the button grown taller: on a Bluetooth button's (or
  // Space's) hold, a finger anywhere on it takes the gestures exactly as on the button, captured
  // to the button so the moves and the lift land in its handlers below (the whole
  // expanded card is grabbable, not just the button). Under
  // a finger's own hold the card stays touch-through (CSS), so the other thumb still scrolls the
  // transcript beneath it.
  card.addEventListener("pointerdown", (e) => {
    if (cardGrabs() && holdHeld()) micPointerDown(e);
  });
  const micPointerMove = (e) => {
    const p = hp && holdMove(hp, e.pointerId, e.clientX, e.clientY, Math.max(0, fingers() - fingerCount(hp)));
    if (p) micMove(p.y, p.x);
  };
  const micPointerUp = (e) => {
    if (!hp) return;
    fingerUp(letGo(hp, e.pointerId, state.hold?.gesture), eventTime(e), e.type);
  };
  mic.addEventListener("pointermove", micPointerMove);
  $("cancelBtn").addEventListener("click", () => cancelUtterance());
  for (const ev of ["pointerup", "pointercancel", "lostpointercapture"]) mic.addEventListener(ev, micPointerUp);
  // Should the capture to the button not take, a finger that grabbed the card stays the card's:
  // its moves and its lift go to the same handlers (not the card's lostpointercapture, which
  // fires when the button does take it).
  card.addEventListener("pointermove", (e) => hp?.pts.has(e.pointerId) && micPointerMove(e));
  for (const ev of ["pointerup", "pointercancel"]) card.addEventListener(ev, (e) => hp?.pts.has(e.pointerId) && micPointerUp(e));
  // While the button is held the other thumb only scrolls: a tap on the transcript (a play
  // button, a bubble, a link) does nothing, also when it lifts after the hold has ended.
  const tr = $("transcript");
  let tapInHold = false;
  tr.addEventListener("pointerdown", () => (tapInHold = fingerHold()), true);
  document.addEventListener("click", (e) => {
    if (!(tapInHold || fingerHold()) || !tr.contains(e.target)) return;
    tapInHold = false;
    e.preventDefault();
    e.stopPropagation();
  }, true);
  // ...and that thumb scrolls. A finger on the button (touch-action: none, its swipes are
  // ours) makes the browser refuse to pan for every finger on the screen (Chrome: verified;
  // WebKit: scrolling must still work), so while the button is
  // held a finger on the transcript scrolls it here, with a short glide after a flick. If the
  // browser pans by itself after all, it cancels that finger (pointercancel) and this stops.
  let pan = null;
  let glide = 0;
  const stopGlide = () => cancelAnimationFrame(glide);
  tr.addEventListener("pointerdown", (e) => {
    stopGlide();
    if (e.pointerType !== "touch" || !fingerHold()) return;
    pan = { id: e.pointerId, y: e.clientY, t: e.timeStamp, v: 0, moved: false };
  });
  tr.addEventListener("pointermove", (e) => {
    if (!pan || e.pointerId !== pan.id) return;
    const dy = e.clientY - pan.y;
    if (!pan.moved && Math.abs(dy) < 8) return; // a tap stays a tap (ignored above)
    if (pan.moved) {
      tr.scrollTop -= dy;
      pan.v = 0.7 * (-dy / Math.max(1, e.timeStamp - pan.t)) + 0.3 * pan.v; // px per ms
    }
    pan.moved = true;
    pan.y = e.clientY;
    pan.t = e.timeStamp;
  });
  tr.addEventListener("pointercancel", (e) => pan?.id === e.pointerId && (pan = null));
  tr.addEventListener("pointerup", (e) => {
    if (pan?.id !== e.pointerId) return;
    let v = e.timeStamp - pan.t < 80 ? pan.v : 0;
    pan = null;
    let at = performance.now();
    const step = (now) => {
      const dt = Math.max(0, now - at);
      const before = tr.scrollTop;
      tr.scrollTop += v * dt;
      v *= Math.pow(0.996, dt); // slows to a stop in about half a second
      at = now;
      if (Math.abs(v) > 0.03 && tr.scrollTop !== before) glide = requestAnimationFrame(step);
    };
    if (Math.abs(v) > 0.1) glide = requestAnimationFrame(step);
  });
  mic.addEventListener("contextmenu", (e) => {
    e.preventDefault(); // never the browser's menu (a long-press stays nothing)
    micRightClick(e);
  });
  // With a mouse, the tooltip says so (a phone has no hover to show it).
  if (window.matchMedia?.("(pointer: fine)").matches) mic.title = "Right-click: hands-free on or off.";
  mic.addEventListener("selectstart", (e) => e.preventDefault());
  // Keyboard activation (Enter on the focused button) counts as a tap.
  mic.addEventListener("click", (e) => {
    // Keyboard activation only: iOS can fire a click (detail 0) after a touch tap too.
    if (e.detail !== 0 || state.hold || performance.now() - (state.lastPointerDown || 0) < 1500) return;
    tapAction("key", { count: false }); // the same rule as one tap, at once (Enter is not counted)
  });

  document.addEventListener("keydown", (e) => {
    if (e.code !== "Space" || isTyping(e) || muteOwnsSpace(e)) return; // the talk-back button's own hold
    e.preventDefault();
    if (!state.sawSpace) (state.sawSpace = true), renderMic(); // a keyboard: the help line can mention Space
    if (e.repeat) return;
    if (holdHeld()) {
      // A finger or the remote button holds it: Space joins the same talk (never a tap).
      if (holdDown(hp, "key") === "join") clog("hold-key-join", { holders: hp.pts.size });
      return;
    }
    hp = newHoldPointers();
    holdDown(hp, "key");
    state.pressAt = eventTime(e);
    micPress();
  });
  document.addEventListener("keyup", (e) => {
    if (e.code !== "Space" || isTyping(e) || (muteOwnsSpace(e) && !hp?.pts.has("key"))) return;
    e.preventDefault();
    if (hp?.pts.has("key")) {
      if (!letGo(hp, "key").ends) return void renderMic(); // another holder still holds it
      hp = null;
    } else if (holdHeld()) return; // a finger's or the remote's hold, not the key's
    state.releaseAt = eventTime(e);
    micRelease();
  });
  // The window lost focus mid-press (on the iPhone: the app resigned): the press can never be
  // released, so it is finished as a cut-off message (an unconfirmed press releases as before).
  window.addEventListener("blur", () => state.hold && cutCapture(window.fvNative ? "background" : "focus-lost"));
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && utteranceActive()) cancelUtterance();
  });
  document.addEventListener("visibilitychange", () => {
    clog("visibility", { state: document.visibilityState, ctx: vad.contextState() });
    if (document.hidden) {
      // A press, or (native mic, which stops in the background) a clip or message being said:
      // finished now with what was captured, kept in the outbox and sent, marked as cut off.
      cutCapture("background");
      flushClientLog();
    } else if (state.micOn) {
      vad.resumeContext();
      state.lastFrameAt = performance.now(); // give it a moment before the watchdog acts
    }
  });

  // The message field grows to 4 lines, then scrolls. Desktop: Enter sends, Shift+Enter is
  // a new line. Phone: return is a new line and the Send button sends.
  const field = $("typeInput");
  field.addEventListener("input", () => {
    state.typedAt = Date.now(); // words on their way: a reply waits for them (holdingBack)
    fitTypeField();
    saveDraft(); // to the session open when it was typed
  });
  field.addEventListener("focus", () => (fieldCaretBack(), typingMic.focus()));
  field.addEventListener("blur", () => typingMic.blur());
  field.addEventListener("keydown", (e) => {
    if (e.key !== "Enter" || e.shiftKey || e.isComposing || e.keyCode === 229) return;
    if (!window.matchMedia?.("(hover: hover) and (pointer: fine)").matches) return; // phone: newline
    e.preventDefault();
    $("typeForm").requestSubmit();
  });
  $("typeForm").addEventListener("submit", (e) => {
    e.preventDefault();
    const text = $("typeInput").value.trim();
    if (!text && !attachments.count) return;
    $("attachMenu").hidden = true;
    $("typeInput").value = "";
    saveDraft(); // sent: this session's draft only
    fitTypeField(); // back to one line
    typingMic.end("send"); // sent: the mic comes back (the keyboard may stay)
    unlockAudio();
    handleText(text, { typed: true });
  });

  const menu = $("attachMenu");
  $("attachBtn").addEventListener("click", () => {
    menu.hidden = !menu.hidden;
    $("attachBtn").setAttribute("aria-expanded", String(!menu.hidden));
  });
  const pickers = { camera: "pickCamera", library: "pickLibrary", files: "pickFiles" };
  menu.addEventListener("click", (e) => {
    const which = e.target.closest("[data-pick]")?.dataset.pick;
    if (!which) return;
    menu.hidden = true;
    $(pickers[which]).click(); // opens the iOS camera / photo / files sheet
  });
  for (const id of Object.values(pickers)) {
    $(id).addEventListener("change", (e) => {
      attachments.add([...e.target.files]);
      e.target.value = "";
    });
  }
  document.addEventListener("click", (e) => {
    if (!menu.hidden && !e.target.closest("#attachMenu, #attachBtn")) menu.hidden = true;
  });
  // Cmd-V of an image, in the text field or anywhere but another text box: into the tray.
  document.addEventListener("paste", (e) => {
    const files = pasteTakesFiles(e, $("typeInput"));
    if (!files) return;
    e.preventDefault();
    attachments.add(files);
  });
  // Files dragged onto the conversation (thread, controls or text field): into the tray too.
  installFileDrop({ zone: document.querySelector("main.main"), onFiles: (files) => attachments.add(files) });

  for (const id of ["voiceSelect", "voiceSelectOther"]) {
    $(id).addEventListener("change", (e) => {
      if (!e.target.value) return;
      unlockAudio();
      updateVoice({ voice: e.target.value });
      renderVoicePanel();
      previewVoice(0, { live: true }); // hear the new voice right away (live if a reply plays)
    });
  }
  $("blendPreview").addEventListener("click", () => playBlend());
  $("blendSave").addEventListener("click", saveBlend);
  $("otherVoices").addEventListener("toggle", (e) => prefs.set("otherVoicesOpen", e.target.open));
  $("voiceSpeed").addEventListener("change", (e) => tpSpeed(Number(e.target.value)));
  // Talk-back button: a 1 s hold mutes or unmutes, a tap only hints (mutehold.js). Muted it is the
  // whole row (no mic button), and an unmute held on past MUTE_TALK_GRACE_MS talks: the mic's own
  // hold, this press one of its holders (a finger: slides arm as on the mic; Enter: not a finger),
  // the release sends. The press began at the mute hold, so it is never a tap.
  const muteBtn = $("muteBtn");
  muteBtn.addEventListener("contextmenu", (e) => e.preventDefault());
  let muteTalkWait = null; // the talk waits for a mic start in flight (unmute's own warm-up, browser path)
  const muteTalkStart = ({ via, id, x, y, downAt }) => {
    if (state.talkMuted || holdHeld() || (state.hold && !state.hold.released)) return false;
    const finger = via === "pointer";
    const hid = `mute:${id}`;
    hp = newHoldPointers();
    holdDown(hp, hid, finger ? x : null, finger ? y : null);
    if (finger) state.lastPointerDown = performance.now();
    state.pressAt = performance.now(); // input latency: from here, where the talk starts
    micPress(finger ? y : null, finger ? x : null);
    const h = state.hold;
    if (!h || h.released) {
      hp = null;
      return false;
    }
    h.downAt = downAt; // pressed at the mute hold: never a tap
    h.fromMute = true;
    clog("mute-talk", { via });
    confirmHold(h); // surely a hold: the listening sound now
    return true;
  };
  const muteTalk = {
    begin(p) {
      const inflight = !vad.native && micStartInFlight();
      if (!inflight) return muteTalkStart(p);
      // The browser's mic is still coming up from the unmute: started as soon as it is (a press
      // now would fail as "reconnecting"); let go before that and it only unmuted.
      const w = (muteTalkWait = { ...p });
      Promise.race([Promise.resolve(inflight).catch(() => {}), new Promise((r) => setTimeout(r, 3000))]).then(() => {
        if (muteTalkWait !== w) return;
        muteTalkWait = null;
        w.started = muteTalkStart(w);
      });
      return true;
    },
    move({ id, x, y }) {
      if (muteTalkWait) return void Object.assign(muteTalkWait, { x, y });
      const p = hp && holdMove(hp, `mute:${id}`, x, y, Math.max(0, fingers() - fingerCount(hp)));
      if (p) micMove(p.y, p.x);
    },
    end({ why, event }) {
      if (muteTalkWait) return void (muteTalkWait = null); // let go before the mic came up: only unmuted
      const hid = [...(hp?.pts.keys() || [])].find((k) => typeof k === "string" && k.startsWith("mute:"));
      if (!hid) return;
      fingerUp(letGo(hp, hid, state.hold?.gesture), event ? eventTime(event) : performance.now(), why);
    },
  };
  bindMuteHold(muteBtn, {
    talk: muteTalk,
    isMuted: () => state.talkMuted,
    setMuted: setTalkMuted,
    activate: unlockAudio,
    // Felt while held (mutehold.js holdFeel): the iPhone app's haptics, else the browser's vibrate.
    feel: holdFeel({
      haptics: window.Capacitor?.Plugins?.Haptics || null,
      vibrate: typeof navigator.vibrate === "function" ? (p) => navigator.vibrate(p) : null,
    }),
    log: clog,
  });
  // Settings: the Bluetooth button outside the app (iPhone app: the always-on mic, OwnMic.swift).
  $("outsideCaptureSel").addEventListener("change", (e) => {
    prefs.set("outsideCapture", e.target.value === "ptt" ? "ptt" : "always");
    shareAlwaysOn("settings sheet");
  });
  $("alwaysOnMicSel").addEventListener("change", (e) => {
    prefs.set("alwaysOnMic", e.target.value === "headset" ? "headset" : "phone");
    shareAlwaysOn("settings sheet");
  });
  $("audioLockSel").addEventListener("change", (e) => {
    prefs.set("audioLock", AUDIO_LOCKS.includes(e.target.value) ? e.target.value : "call");
    clog("audio-lock-picked", { lock: e.target.value });
    shareAlwaysOn("settings sheet");
  });
  // Settings: reading along
  renderViewReturn();
  $("viewReturnRange").addEventListener("input", (e) => {
    prefs.set("viewReturnSec", clampReturnSec(e.target.value));
    renderViewReturn();
  });
  // Settings: wake words
  $("endPhrases").addEventListener("change", (e) => {
    const list = parsePhraseList(e.target.value);
    wakeCfg.endPhrases = list.length ? list : [...WAKE_CONFIG.defaultEndPhrases];
    prefs.set("wakeEndPhrases", wakeCfg.endPhrases);
    renderWakeSettings();
  });
  $("leavePhrases").addEventListener("change", (e) => {
    const list = parsePhraseList(e.target.value);
    wakeCfg.leavePhrases = list.length ? list : [...WAKE_CONFIG.defaultLeavePhrases];
    prefs.set("wakeLeavePhrases", wakeCfg.leavePhrases);
    renderWakeSettings();
  });
  $("userName").addEventListener("change", (e) => {
    prefs.set("userName", e.target.value.trim() || DEFAULT_USER_NAME);
    renderWakeSettings();
  });
  $("wakeSilence").addEventListener("input", (e) => {
    wakeCfg.silenceSec = clampSilence(e.target.value);
    prefs.set("wakeSilenceSec", wakeCfg.silenceSec);
    $("wakeSilenceOut").textContent = `${wakeCfg.silenceSec} s`;
  });
  $("wakeNamePause").addEventListener("input", (e) => {
    wakeCfg.namePauseSec = clampWakePause(e.target.value);
    prefs.set("wakeNamePauseSec", wakeCfg.namePauseSec);
    $("wakeNamePauseOut").textContent = `${wakeCfg.namePauseSec} s`;
  });
  $("pauseRange").addEventListener("input", (e) => setPause(Number(e.target.value)));
  const sens = $("sensRange");
  const minSp = $("minSpeechRange");
  sens.value = String(prefs.get("speechThreshold", 0.6));
  minSp.value = String(prefs.get("minSpeechMs", 400));
  const showSens = () => {
    $("sensOut").textContent = Number(sens.value).toFixed(2);
    $("minSpeechOut").textContent = `${minSp.value} ms`;
  };
  showSens();
  sens.addEventListener("input", () => {
    prefs.set("speechThreshold", Number(sens.value));
    vad.setSensitivity(Number(sens.value), null);
    showSens();
  });
  minSp.addEventListener("input", () => {
    prefs.set("minSpeechMs", Number(minSp.value));
    vad.setSensitivity(null, Number(minSp.value));
    showSens();
  });
  renderPause(); // shown only: a load never writes the Hey pause (it is every device's)
  syncStandbyRedemption();
  $("readAllToggle").addEventListener("change", (e) => {
    if (state.activeId) prefs.set(`readAll.${state.activeId}`, e.target.checked);
  });
  // Background replies (background.js): the bridge decides each reply, so the history is asked
  // for again once the bridge has the new setting.
  $("bgReplies").addEventListener("change", async (e) => {
    const id = state.activeId;
    if (!id) return;
    prefs.set(`${BG_SETTING}.${id}`, e.target.value);
    clog("background-setting", { sid: id, value: e.target.value });
    await settingsSync.sync();
    if (id === state.activeId) loadTranscript(id);
  });
  const pick = $("cuesSound");
  for (const [id, label] of Object.entries(THINKING_SOUNDS)) pick.appendChild(Object.assign(document.createElement("option"), { value: id, textContent: label }));
  pick.value = cues.sound;
  pick.addEventListener("change", async () => {
    prefs.set("cuesSound", pick.value);
    await cues.setSound(pick.value);
    previewThinking();
  });
  $("cuesPreview").addEventListener("click", previewThinking);
  $("cuesToggle").checked = cues.enabled;
  $("cuesToggle").addEventListener("change", (e) => {
    cues.setEnabled(e.target.checked);
    prefs.set("cuesOn", cues.enabled);
    syncSound();
  });
  $("listenSoundToggle").checked = prefs.get("listenSound", true) !== false;
  $("listenSoundToggle").addEventListener("change", (e) => {
    prefs.set("listenSound", e.target.checked);
    syncSound();
  });
  $("cuesRange").value = String(cues.levelDb);
  $("cuesOut").textContent = `${cues.levelDb} dB`;
  $("cuesRange").addEventListener("input", (e) => {
    cues.setLevel(Number(e.target.value));
    $("cuesOut").textContent = `${cues.levelDb} dB`;
    prefs.set("cuesDb", cues.levelDb);
  });
  $("cuesRange").addEventListener("change", () => previewThinking()); // hear the new level
  const lostSec = Number(prefs.get("linkLostSec", 10)) || 10;
  linkSound.setLostAfter(lostSec * 1000);
  $("linkLost").value = String(lostSec);
  $("linkLostOut").textContent = `${lostSec} s`;
  $("linkLost").addEventListener("input", (e) => {
    const v = Number(e.target.value);
    linkSound.setLostAfter(v * 1000);
    $("linkLostOut").textContent = `${v} s`;
    prefs.set("linkLostSec", v);
  });
  // The way back after an outage (catchUpAfterOutage): its one spoken line, default on.
  $("backOnlineToggle").checked = prefs.get("backOnlineSay", true) !== false;
  $("backOnlineToggle").addEventListener("change", (e) => prefs.set("backOnlineSay", e.target.checked));
  // Settings > Sounds: every short cue, played at the volume above (with wait sounds off too).
  mountSoundList($("soundList"), {
    play: (name) => {
      cues.unlock();
      clog("sound-audition", { name });
      cues.chime(name, { force: true });
    },
  });
  $("previewBtn").addEventListener("click", () => {
    unlockAudio();
    previewVoice(0);
  });
}

// ---------- boot ----------
let approvals = null;
let needsYou = null;
async function boot() {
  approvals = mountApprovals({ mock: MOCK, deviceName, activeHere: speakHere, chime: () => cues.chime("typed"),
    say: (t) => !state.talkMuted && speakSystem(t, { system: true }) });
  mountNewAgent({ machines: () => api.machines(), models: () => api.models(), names: () => state.sessions.map(displayName),
    openPairing: () => approvals.openPairing(), onCreated: agentCreated });
  mountAddMac({ openPairing: () => approvals.openPairing(), onAdded: () => loadSessions() }); // join another Mac (addmac.js)
  // Connect an iPhone by code, shown only to the owner at this Mac (linkpair.js). Loaded late so
  // a missing file can never stop the app from starting.
  import("./linkpair.js").then((m) => m.mountLinkPair($("linkPairSection"))).catch(() => {});
  // What a terminal asks, answered here; text stuck in its box; restart a session (needsyou.js).
  // It is also the pop-up for a prompt in another session, wherever the user is (setting phoneAlerts).
  needsYou = mountNeedsYou({ mock: MOCK, activeId: () => state.activeId,
    row: (sid) => { const s = state.sessions.find((x) => x.session_id === sid); return s ? { ...s, name: displayName(s) } : null; },
    rows: () => state.sessions || [], popups: phoneAlertsOn,
    codes: (sid) => deliveries.pending(sid).map((it) => it.code).filter(Boolean),
    pair: () => approvals?.openPairing(), toast: (t) => window.fvToast?.(t, "info"), refresh: () => loadSessions() });
  if (MOCK) {
    $("mockBadge").hidden = false;
    const mod = await import("./dev/mock_stream.js");
    state.StreamClass = mod.MockStream;
    window.__fv = { nativeTalks, talkOpen, blockedWatch, blockedTick, blockedFacts, onStreamStatus, outbox, stopTask, renderStopTask, bgLink, reloadNow, hiddenInApp, tp, renderTransport, tpFacts, routeWatch, deliveries, sendSound, stateSound, syncSound, startThinking, stopThinking, thinking, markConfirmOnly, flash, runControl, checkUnheard, noteSent, loadSessions, onRebound, sendText, handleText, speakSystem, addMessage, addCompaction, markRead, refreshUnread, readStore, readDwell, state, queue, selectSession, vad, ptt, cues, otherSessionReply, renderHeldChips, renderCancel, renderCountdown, renderSpeakPill, startHandsFree, rearmMic, handleUtterance, enterStandby, exitStandby, enterHandsFree, leaveHandsFree, voiceOff, voiceOn, tapAction, micMode, setHandsFreeLapse: (ms) => (handsFreeLapseMs = ms || HANDS_FREE_LAPSE_MS), wakeCfg, currentWakeTargets, openNicknames, openRename, nameTest: (pcm) => document.getElementById("nameSheet")?.nameTest(pcm), speak, playRunFrom, bargeIn, settleBargeIn, renderStatus, view, viewHoldMs, viewApply, drafts, attachments, placeLiveInField, renderRoster, renderDictCard, dictCardMode,
      // dev: live words of the hold in progress, as a partial transcription would show them
      livePartial: (text) => Boolean(state.partial && (showPartialText(state.partial, text), true)),
      // dev: an utterance as if the detector had just heard it (sec of noise, detector stats)
      inject: (sec, stats) => {
        const pcm = new Float32Array(Math.round(16000 * sec)).map(() => (Math.random() - 0.5) * 0.2);
        state.seg = { lastSpeech: performance.now(), frames: [], token: state.utterToken, uid: newUtteranceId(), startedAt: Date.now() };
        state.vadSuppress = false; // as onSpeechStart does for a fresh segment
        state.lastSpeechStartAt = Date.now() - 1;
        noteSpeechStart();
        vadSpeechEnd(pcm, { speechMs: Math.round(sec * 800), meanProb: 0.95, frames: Math.round(sec * 31), ...stats });
      },
      // dev: a clip fed frame by frame, so the early wake check sees it while it is still open
      openSeg: () => (segmentStart(), Boolean(state.seg)),
      segFrames: (ms, isSpeech = 0.95) => {
        for (let i = 0; i < Math.round(ms / 32); i++) onVadFrame(new Float32Array(512).map(() => (Math.random() - 0.5) * 0.2), { isSpeech });
        return Boolean(state.seg);
      },
      closeSeg: (stats = {}) => {
        const seg = state.seg;
        if (!seg) return false;
        const pcm = concatPcm([...(seg.early?.pre || []), ...seg.frames]);
        vadSpeechEnd(pcm, { speechMs: Math.round((pcm.length / 16) * 0.8), meanProb: 0.95, frames: seg.frames.length, ...stats });
        return true;
      } }; // dev-only handle for headless checks
    Object.assign(window.__fv, { linkSound, onStreamStatus }); // linksound.check.mjs
    Object.assign(window.__fv, { loadTranscript, placeItem, addLine, sentTimes, histCache, histWarm, warmHistories }); // order.check.mjs, histcache.check.mjs, preload.check.mjs
    Object.assign(window.__fv, { stopPlayback, nativeTalkPause, nativeTalkEvent, buttonTalkBegin, buttonTalkEnd, buttonPauseSpeech, buttonResumeSpeech, buttonTalkOver, parkedFromApp }); // emptypress.check.mjs, micbutton.check.mjs
    Object.assign(window.__fv, { linkCuts, linkOutage, catchUpAfterOutage, setLinkDown, linkDownNow, spokenKeys, replayOutbox, voiceWaiting, onStreamEvent }); // outage.check.mjs
    Object.assign(window.__fv, { deviceId: DEVICE_ID, liveHandoffNow: () => liveHandoff, voiceFor, handoffGuard: () => handoffGuardMs, handoffArrivalNow: () => handoffArrival }); // livehandoff.check.mjs
  }
  bindUi();
  syncStandbyRedemption();
  renderVoiceOff();
  warmUp();
  bindReplayGestures();
  bindInlineCopy();
  bindLinks();
  bindScrub();
  bindEdgeSwipe();
  bindRowHold();
  bindPinDrag();
  bindFollow();
  renderMute();
  // Muted at load (mute mutes both, mutemic.js): the mic stays off; what it was is kept for unmute.
  if (state.talkMuted && !state.voiceOff) {
    if (prefs.get("mutedMicWas", null) === null) prefs.set("mutedMicWas", micStateOf(state));
    voiceOff("mute (load)");
  }
  onNativeStandby((s) => renderAlwaysOn(s)); // the always-on mic's state line (Settings)
  shareAlwaysOn("load");
  renderAlwaysOn();
  renderMic();
  renderStatus();
  renderVoicePanel();
  // iPhone app with on-phone transcription: Settings > Transcription, and the chosen engine loads.
  initPhoneStt({ log: clog, flash, names: () => wakeContext(currentWakeTargets()) });
  // iPhone app with on-phone speech: Settings > Voice (phonetts.js); the engine loads if chosen.
  initPhoneTts({ log: clog, flash, voices: () => [...state.sessions.map((s) => voiceFor(s.session_id).voice), systemVoiceId()] });
  $("typeInput").value = drafts.get(null); // words typed with no session open (its own slot)
  fitTypeField();
  await Promise.all([loadSessions(), loadVoices(), pollHealth(), loadSystemVoice()]);
  syncPhoneVoices();
  setInterval(pollHealth, 15000);
  loadQuota();
  setInterval(loadQuota, 10 * 60 * 1000);
  setInterval(loadSessions, 20000);
  window.addEventListener("focus", loadSessions);
  const last = prefs.get("activeId", null);
  if (last && state.sessions.some((s) => s.session_id === last && isAttachable(s))) await selectSession(last, { offerHeld: false, by: "restore" });
  await restoreDeliveries(); // messages not yet delivered before the reload: their bubbles, and they go on
  try {
    restorePendingVoice(await dropSentOutbox(await outbox.all())); // recordings not yet transcribed: their bubbles now, sent by the replay
  } catch (err) {
    clog("restore-pending-error", { err: String(err?.message || err).slice(0, 200) });
  }
  restoreAfterReload();
  setTimeout(replayOutbox, 2500);
  mountLockTalkHere();
  mountButtonMapHere();
  mountBleLabHere();
  mountActionButtonHere();
  mountRemoteButtonsHere();
  mountAgentSwitchHere();
  mountPlacesHere();
  mountPhoneAlertsHere();
  setTimeout(shareTalkBack, 3000); // the bridge (and the shell) learn this phone's mute after a restart or update
  if (!window.isSecureContext) addLine("Microphone needs HTTPS or localhost. Typing still works.", "error");
}

// ---------- lock screen talk button (iPhone app, Apple's Push to Talk; locktalk.js) ----------
let lockTalk = null;
function mountLockTalkHere() {
  lockTalk = mountLockTalk({
    activeId: () => state.activeId,
    pathOn: () => prefs.get("lockTalkPath", true) !== false, // internal kill flag (synced, not in the UI)
    holdSec: () => prefs.get("lockTalkHoldSec", 600), // the agent stays the channel's speaker this long (0 off)
    cueMode: () => prefs.get("lockCueMode", "standard"), // how a locked press's engine plays the listening cue (PTTCueMode)
    toneGainDb: () => prefs.get("lockListenGainDb", 0), // plain gain on the listening tone in a transmission (0: the in-app level)
    nameOf,
    clog,
    flash,
    settingsCard: () => document.querySelector("#settingsSheet .sheet-card"),
    wasSent: (uid) => state.sentUids.has(uid),
    talkBegins: () => pttEndsHandsFree("lock screen"), // Apple's Push to Talk started a talk
    talkEvent: (ev) => {
      if (nativeTalks.event(ev)) nativeTalkClosed(ev?.type || "event"); // talkOpen: no new speech meanwhile
      else if (ev?.type === "begin") clog("native-talk-open", { source: ev.source || "", hidden: document.visibilityState === "hidden" });
      nativeTalkEvent(ev); // a reply that talk paused: resumed if nothing was said
      if (ev?.type === "begin" && ev.source === "ble" && document.visibilityState === "visible") setTimeout(() => lockTalk?.check(), 0); // a button talk the app records: shown (nativeItems)
    },
    // A recording from the lock screen button, taken while the page runs: a hold, sent as usual.
    // A button talk shown on screen (nativehold.js): as its gesture decided.
    handleUtterance: (pcm, uid, o = {}) => nativeClip(pcm, uid, o),
    items: (items) => {
      if (nativeTalks.items(items)) nativeTalkClosed("list");
      nativeItems(items);
    },
    mustClaim: (uid) => mustClaim(nativeFate.get(uid)?.fate),
    // Sent by the app while the page was frozen: the user's bubble, then delivery as usual (the bridge
    // already has this id, so the post only returns its state).
    showSent: ({ uid, sid, text, quiet = false, cued = [] }) => {
      if (!text || !sid || state.sentUids.has(uid)) return;
      for (const c of cued) nativeCued.add(`${c}:${uid}`); // played by the shell while away: not again
      if (quiet) markConfirmOnly(uid); // a Bluetooth button's silent send: its reply is not spoken
      const here = sid === state.activeId;
      const bubble = here ? voiceBubble(uid, text, { source: "lock screen" }) : null;
      sendText(text, { uid, to: sid, bubble, shown: here ? text : null, sound: here, quiet });
      if (!here) sentElsewhereChip(sid, text);
    },
    // A recording the app ended for being left open (no button held), or found after the app
    // stopped mid-recording: never sent (once 13 min merged into one message). A note;
    // Put back puts its words in the text field (nothing is sent), Delete forgets it.
    showStale: ({ ms, why, words, forget }) => {
      const el = document.createElement("div");
      el.className = "line relay-chip stale-recording";
      el.append(`${staleNote({ ms, why })} `);
      const put = document.createElement("button");
      put.type = "button";
      put.className = "btn ghost small";
      put.textContent = "Put back";
      const del = document.createElement("button");
      del.type = "button";
      del.className = "btn ghost small";
      del.textContent = "Delete";
      put.addEventListener("click", async () => {
        put.disabled = del.disabled = true;
        put.textContent = "Getting the words...";
        try {
          const text = String(await words()).trim();
          const f = $("typeInput");
          f.value = f.value ? `${f.value} ${text}` : text;
          fitTypeField();
          saveDraft();
          clog("ptt-stale-putback", { chars: text.length });
          await forget();
          el.remove();
        } catch (e) {
          put.disabled = del.disabled = false;
          put.textContent = "Put back";
          flash(`Could not get the words: ${String(e?.message || e).slice(0, 80)}`);
        }
      });
      del.addEventListener("click", async () => {
        clog("ptt-stale-deleted", {});
        await forget();
        el.remove();
      });
      el.append(put, " ", del);
      transcriptEl().appendChild(el);
      viewContent();
    },
  });
}

// ---------- Bluetooth push-to-talk buttons (iPhone app, native ButtonLink; buttonmap.js) ----------
// The page side while it runs: a button's hold is the mic button's hold (same recording, send,
// ticks and spoken reply); its other actions are the page's own. Locked, the app acts itself.
let buttonMap = null;
let buttonTalk = null; // { h, ended } while a button holds to talk
async function buttonTalkBegin({ quiet = false, to = null, undo = false } = {}) {
  if (buttonTalk) return;
  if (state.hold?.native && !state.hold.released) return void clog("button-talk-skipped", { why: "app records a talk" }); // the app's own talk is on: its button ends it
  if (state.hold && !state.hold.released) {
    // A finger (or Space) holds the mic: the button joins that same talk as one more holder
    // (holdpointers.js). One recording, one message; the last holder to let go ends it.
    if (!holdHeld() || hp.pts.has("remote")) return;
    const h = state.hold;
    holdDown(hp, "remote");
    h.button = true; // never a tap now
    if (!h.confirmed) confirmHold(h);
    buttonTalk = { h, ended: null, undo, quiet, joined: true };
    clog("hold-remote-join", { fingers: fingerCount(hp) });
    return void renderMic();
  }
  const bt = (buttonTalk = { h: null, ended: null, undo, quiet });
  if (to && to !== state.activeId && state.sessions.some((s) => s.session_id === to)) {
    await selectSession(to, { by: "button", announce: false }).catch(() => {}); // a hold to talk: the words go with it, no name
    if (buttonTalk !== bt) return;
  }
  state.pressAt = performance.now();
  micPress();
  const h = state.hold;
  if (!h || h.released) return void (buttonTalk = null);
  h.button = true;
  hp = newHoldPointers(); // the button is this talk's first holder: a finger on the screen's button joins it
  holdDown(hp, "remote");
  confirmHold(h);
  if (quiet) (h.gesture = "quiet"), renderMic(); // confirm only, as the sideways swipe
  bt.h = h;
  if (bt.ended) buttonTalkFinish(bt.ended);
}
function buttonTalkEnd(kind) {
  if (!buttonTalk) return false;
  if (buttonTalk.toggle && kind === "drop") return false; // a quick press of a talk button never drops a tap-to-start dictation
  if (buttonTalk.h) buttonTalkFinish(kind);
  else buttonTalk.ended = kind; // still switching to its session: finished as soon as it starts
  return true;
}
function buttonTalkFinish(kind) {
  const bt = buttonTalk;
  buttonTalk = null;
  if (!bt?.h || state.hold !== bt.h || bt.h.released) return;
  if (hp?.pts.has("remote") && holdHeld()) {
    // A finger (or Space) still holds the same talk: the button lets go and the talk goes on
    // under it (also after a quick press of the button: never a drop of the finger's talk).
    if (!letGo(hp, "remote").ends && kind !== "cancel") {
      clog("hold-remote-left", { kind, holders: hp.pts.size });
      return void renderMic();
    }
    hp = null; // the button was the last holder: it ends the talk under its own rules
  }
  if (kind === "send" && bt.quiet && !bt.h.gesture) bt.h.gesture = "quiet"; // a finger took it over and armed nothing: the button's silent send stands
  if (kind === "drop" && holdBack.reachable) {
    // A tap about the message held back (one: silent, two: cancel; buttonmap.js afterEnd): only
    // this tap's own capture goes. cancelUtterance would bump the token and silently drop the
    // held message too (one tap, "send silently", and 142 chars once never went).
    bt.h.cancelled = true;
    clog("button-tap-drop", { held: true });
  } else if (kind === "drop") cancelUtterance("", { quiet: true }); // a quick press, not a message
  else if (kind === "send") {
    state.buttonSentAt = Date.now(); // a silent recording dropped later is heard as nothing
    if (bt.undo) bt.h.holdBackW = holdBack.open(bt.h.token, holdBackMs()) || null; // a moment to cancel or make it silent
  }
  else if (kind === "cancel") cancelUtterance(); // Cancel pressed mid-talk: the cue says so
  state.releaseAt = performance.now();
  micRelease();
}
/** A button's talk so far, for the silent stuck hold guard (buttonmap.js silentCheck,
 *  stuckguard.js): the detector's voiced time since its down (voicedMs: this hold's own voiced
 *  frames, the speech measure sttguard.js uses; a hold joined to a slipped one counts that one's
 *  too), or, recording without the detector, the clip's level so far (rmsDb against
 *  minHoldRmsDb, the silent-hold-dropped measure). null: nothing to judge (no button talk, a
 *  finger holds it too, or it continues a hands-free utterance whose voiced time is unknown). */
function buttonHoldSilence() {
  const h = buttonTalk?.h;
  if (!h || state.hold !== h || h.released || h.cancelled) return null;
  if (hp && fingerCount(hp) > 0) return null; // a finger holds it too: someone is there
  if (h.fromSeg) return null;
  if (h.viaVad) return { via: "vad", voicedMs: Math.round((h.voicedSamples || 0) / 16) };
  if (!h.live) return null; // the recorder never started: nothing to measure
  return { via: "level", rmsDb: Math.round(rmsDb(ptt.peek()) * 10) / 10, minRmsDb: NOISE_CFG.minHoldRmsDb };
}
/** The guard ended a button's talk as stuck: a cancelled hold (nothing sent, a reply it paused
 *  resumes, talkpause.js), never the message it may sit in (state.dict stays). A hold joined to
 *  a slipped one ends as a release would (its earlier words are never lost). */
function buttonTalkStuck() {
  const bt = buttonTalk;
  if (!bt?.h || state.hold !== bt.h || bt.h.released) return false;
  buttonTalk = null;
  hp = null;
  if (bt.h.joined) {
    state.releaseAt = performance.now();
    micRelease();
    return "released";
  }
  bt.h.cancelled = true;
  state.releaseAt = performance.now();
  micRelease();
  return "cancelled";
}
// ---------- a button talk the app records, on screen (nativehold.js) ----------
// A hold begun locked or in another app is the app's own recording (OwnMic.swift, Push to Talk).
// Opened with the button still down, the page shows it as a button hold (the same look and
// grabbable card): a finger takes the same slides as on any hold. The app is told at the lift
// (ButtonLink.dictation), and the clip, if it comes to the page, follows the same decision.
const nativeFate = new Map(); // app recording uid -> { fate: "cancel"|"text"|"quiet"|"pending"|null, at, wait }
let nativePoll = null;
function nativeItems(items) {
  const uid = openButtonTalk(items);
  const h = state.hold;
  if (h?.native) {
    if (!h.released && h.native !== uid) nativeHoldEnded(h); // the button let go (or the app ended it)
    return;
  }
  if (!uid || nativeFate.has(uid) || document.visibilityState !== "visible") return;
  if (state.hold && !state.hold.released) return; // the page's own hold
  nativeHoldBegin(uid);
}
function nativeHoldBegin(uid) {
  const now = performance.now();
  const h = { t0: now, downAt: now, confirmed: true, native: uid, button: true, viaVad: false, live: false, frames: [],
    ready: Promise.resolve(), error: null, y0: null, x0: null, gesture: null, token: state.utterToken, uid: newUtteranceId(), target: null };
  state.hold = h;
  hp = newHoldPointers(); // the button holds it: a finger on the screen's button takes it (micPointerDown)
  holdDown(hp, "remote");
  clog("native-hold-shown", {});
  renderMic();
  renderStatus();
  renderCancel();
  clearInterval(nativePoll);
  nativePoll = setInterval(() => {
    if (state.hold !== h || h.released) return void clearInterval(nativePoll);
    lockTalk?.check(); // its end comes back through nativeItems
  }, 400);
}
/** The app's recording ended (the button let go). A finger still on it decides the clip at its lift. */
function nativeHoldEnded(h) {
  if (hp && fingerCount(hp) > 0) {
    h.nativeEnded = true;
    if (hp.pts.has("remote")) letGo(hp, "remote");
    if (!nativeFate.has(h.native)) nativeFate.set(h.native, { fate: "pending", at: Date.now() });
    clog("native-hold-ended", { finger: true });
    return void renderMic();
  }
  clog("native-hold-ended", { finger: false });
  nativeHoldClear(h);
}
function nativeHoldClear(h) {
  h.released = true;
  clearInterval(nativePoll);
  if (state.hold === h) state.hold = null;
  hp = null;
  renderMic();
  renderStatus();
  renderCancel();
}
/** The shown talk is decided (gesture, or another button's action): the clip's fate is kept. */
function nativeHoldDone(h, gesture) {
  const { fate } = gestureAct(gesture);
  const was = nativeFate.get(h.native);
  nativeFate.set(h.native, { fate, at: Date.now() });
  was?.wait?.(fate);
  nativeHoldClear(h);
  setTimeout(() => nativeFate.delete(h.native), 10 * 60 * 1000);
  return fate;
}
/** A finger's lift with a slide armed (fingerUp "act", or the last holder): the same outcome as a
 *  hold the page records. Nothing armed: the button's release sends it, as before. */
async function nativeHoldRelease(h) {
  const g = h.cancelled ? "cancel" : h.gesture || null;
  state.releaseAt = 0;
  if (!g && !h.nativeEnded) {
    // No slide: the button still holds it (a lone finger lift does not end a button's talk).
    clog("native-hold-lift", { gesture: null });
    if (!hp) (hp = newHoldPointers()), holdDown(hp, "remote");
    return void renderMic();
  }
  const ended = Boolean(h.nativeEnded);
  nativeHoldDone(h, g);
  const { act } = gestureAct(g);
  clog("native-hold-lift", { gesture: g, ended });
  if (g === "cancel") cancelUtterance(); // the falling two-note cue and "Cancelled", as a swipe up
  else {
    try {
      window.Capacitor?.Plugins?.Haptics?.impact?.({ style: "LIGHT" });
      navigator.vibrate?.(10);
    } catch {}
  }
  // Still recording: the app ends it now (cancel: discarded; quiet: sent silently; text: sent to
  // the page, which puts it in the field). Ended already: cancel and quiet still reach it in the
  // app's hold-back; the clip that reaches the page follows the fate (nativeClip).
  if (!act || (ended && act === "send")) return;
  try {
    const r = await window.Capacitor?.Plugins?.ButtonLink?.dictation?.({ do: act });
    clog("native-hold-act", { act, acted: r?.acted || "none" });
  } catch {}
  lockTalk?.check();
}
/** A clip the page took from the app (locktalk.js take): as its talk was decided on screen. */
async function nativeClip(pcm, uid, o = {}) {
  let f = nativeFate.get(uid);
  if (f?.fate === "pending") {
    // A finger still holds the talk the button let go: its lift decides (at most a minute).
    const fate = await new Promise((r) => {
      f.wait = r;
      setTimeout(() => r(null), 60000);
    });
    f = { fate };
  }
  const plan = clipPlan(f?.fate ?? null, { quiet: Boolean(o.quiet), here: !o.sid || o.sid === state.activeId });
  if (f) clog("native-clip", { plan });
  if (plan === "release") return "release"; // the app sends it: its "sent" ends the talk (nativeTalks)
  // The page has the clip now: its own pipeline holds speech until the message is handled.
  const done = plan === "drop" ? "dropped" : plan === "text" ? handleUtterance(pcm, { uid, intoField: true }) : handleUtterance(pcm, { uid, quiet: plan === "quiet" });
  if (nativeTalks.taken(uid)) nativeTalkClosed("taken");
  return done;
}

/**
 * A button acts on the dictation in progress, whoever started it: the on-screen mic or a row
 * (a hold), another button (its hold, or a tap to start), a "Hey" message, a hands-free
 * utterance, or the app's own recording (a Push to Talk transmission, the Action button, Siri,
 * the Lock Screen control). So one button can talk while another cancels or sends silently.
 * kind: "send" (the reply spoken), "quiet" (sent, the reply waits unspoken, as a sideways
 * swipe), "cancel" (nothing sent, the falling two-note cue, as a swipe up), "text" (the words
 * go into the text field unsent, as a swipe down). fromApp: the app already acted on its own
 * recording (only the page's part runs, no second ask). Returns what it acted on:
 * "hold" | "message" | "utterance" | "app" | "" (nothing to act on: said on screen).
 */
async function dictationAct(kind, { fromApp = false } = {}) {
  if (state.hold?.native && !state.hold.released) {
    // The app's recording shown on screen: decided here, the app acts on it below. The app has no
    // text field: to text, it sends the clip to the page, which puts the words there (nativeClip).
    nativeHoldDone(state.hold, kind === "send" ? null : kind);
    if (kind === "text" && !fromApp) {
      try {
        await window.Capacitor?.Plugins?.ButtonLink?.dictation?.({ do: "send" });
      } catch {}
      clog("dictation-act", { kind, on: "app", what: "shown" });
      return "app";
    }
  }
  const h = state.hold;
  if (h && !h.released) {
    if (buttonTalk && (buttonTalk.h === h || !buttonTalk.h)) buttonTalk = null; // its own button's release finds nothing to end
    if (!h.target) hp = null; // decided: its holders' lifts find nothing to end either
    if (kind === "cancel") cancelUtterance();
    else {
      if (!h.confirmed) confirmHold(h);
      h.button = true; // decided by a button: never a tap
      h.gesture = kind === "send" ? null : kind;
      renderMic();
    }
    clog("dictation-act", { kind, on: "hold", row: Boolean(h.target) || undefined });
    state.releaseAt = performance.now();
    micRelease();
    return "hold";
  }
  if (state.dict) {
    const d = state.dict;
    clog("dictation-act", { kind, on: "message" });
    if (kind === "cancel") {
      cancelUtterance();
      return "message";
    }
    if (kind === "quiet") d.quiet = true;
    if (kind === "text") d.toText = true;
    const seg = state.seg;
    if (seg && !seg.ended) endSegmentNow(seg, kind); // the words being said join the message first
    finishDictation(`button-${kind}`);
    return "message";
  }
  if (state.seg && !state.seg.ended && !standbyIdle()) {
    clog("dictation-act", { kind, on: "utterance" });
    if (kind === "cancel") {
      cancelUtterance();
      return "utterance";
    }
    endSegmentNow(state.seg, kind);
    return "utterance";
  }
  // The message held back a moment after a remote button's release (holdback.js): Cancel takes
  // it back, Send silently makes it silent, Send lets it go now (until the words are posted).
  if (["cancel", "quiet", "send"].includes(kind) && holdBack.reachable && holdBackAct(kind)) {
    clog("dictation-act", { kind, on: "held" });
    return "held";
  }
  if (!fromApp) {
    // The app's own recording (Push to Talk, the Action button): the app ends it.
    let r = null;
    try {
      r = await window.Capacitor?.Plugins?.ButtonLink?.dictation?.({ do: kind });
    } catch {}
    if (r?.acted && r.acted !== "nothing") {
      clog("dictation-act", { kind, on: "app", what: r.acted });
      if (r.acted === "cannot") {
        // The Action button's or the lock screen's recording: the app has no text field to put it in.
        flash("That recording is the app's own: it cannot go to the text field. Send or cancel it.");
        return "";
      }
      if (kind === "cancel") {
        cues.unlock();
        if (r.acted !== "action") cues.chime("cancel"); // the Action button's recording plays its own cancel sound
        flash("Cancelled");
      }
      return "app";
    }
  }
  if (fromApp) return "";
  clog("dictation-act", { kind, on: "nothing" });
  flash(kind === "cancel" ? "Nothing to cancel" : "Nothing is being dictated");
  return "";
}

/** End a hands-free clip (or the clip inside a message) now, as its pause would; a button said how. */
function endSegmentNow(seg, kind) {
  seg.ended = true;
  seg.byButton = kind;
  const pcm = concatPcm([...(seg.early?.pre || seg.pre || []), ...seg.frames]);
  const stats = segmentStats(seg.probs || [], vad.threshold);
  vad.dropUtterance(); // the detector's own end of this clip must not come later as a second one
  vadSpeechEnd(pcm, stats);
}

/** "Tap to start, tap to send": a tap with something being dictated sends it; else it starts,
 *  to the button's talk target (to). */
function buttonToggle({ to = null } = {}) {
  if ((state.hold && !state.hold.released) || state.dict || (state.seg && !standbyIdle())) return dictationAct("send");
  return (async () => {
    let r = null;
    try {
      r = await window.Capacitor?.Plugins?.ButtonLink?.dictation?.({ do: "send" }); // the app's own recording, if one is open
    } catch {}
    if (r?.acted && r.acted !== "nothing") return "app";
    await buttonTalkBegin({ to });
    if (buttonTalk) buttonTalk.toggle = true;
    return "started";
  })();
}

/** A button's agent choice with the page awake: on screen, its name in its own voice. */
async function buttonPick(sid) {
  const s = state.sessions.find((x) => x.session_id === sid);
  if (!s) return false;
  state.buttonPaused = false; // the run's pause is the switch's now (its reply waits in its chip)
  noteButtonSwitch(sid);
  if (sid !== state.activeId) await selectSession(sid, { by: "button", announce: false, offerHeld: false });
  else noteTalkedTo(sid, "button");
  noteButtonSwitch(sid); // timed from the name line
  announceSwitch(s);
  playSessionHeld(sid); // after the name: its replies that waited, by the usual autoplay rule
  return true;
}

/** A button switched the user to this agent: its name in its own voice (announceAgent: the same
 *  voice path as replies, the speech owner, the pronunciations). Muted (talkback.js): nothing is
 *  said, a haptic instead (recentagents.js switchCue). */
function announceSwitch(s) {
  if (!s) return;
  const cue = switchCue({ muted: state.talkMuted, name: displayName(s) });
  if (cue.haptic) {
    clog("name-announce-muted", { id: s.session_id });
    try {
      window.Capacitor?.Plugins?.Haptics?.impact?.({ style: "MEDIUM" });
    } catch {}
    navigator.vibrate?.(20);
    return;
  }
  announceAgent(s, "button", { meta: { force: true } });
}

/** An agent-picking button action with nobody to go to: nothing changes, and the reason is said in a
 *  few words. quiet (a reply was speaking, it goes on) or muted: shown, with a haptic. */
function buttonRefuse(words, { quiet = false } = {}) {
  clog("button-refuse", { words, quiet: quiet || undefined, muted: state.talkMuted || undefined });
  flash(String(words).replace(/\.$/, ""));
  if (quiet || state.talkMuted) {
    try {
      window.Capacitor?.Plugins?.Haptics?.impact?.({ style: "LIGHT" });
    } catch {}
    navigator.vibrate?.(10);
    return;
  }
  speakSystem(words, { force: true });
}

/** A session the user can talk to now (listed and attachable). */
function canTalkTo(sid) {
  const s = state.sessions.find((x) => x.session_id === sid);
  return Boolean(s && isAttachable(s));
}

/** "Swap to the previous agent": the one talked to before the current one (recentagents.js). */
function buttonSwap() {
  const cur = buttonMap?.currentTarget?.() || state.activeId;
  const t = swapTarget(recentAgents, cur, canTalkTo);
  if (!t || t.gone) return (buttonRefuse(swapRefusal(t)), "");
  return buttonPick(t.sid);
}

/** Next or previous pinned agent from the one on screen (wraps; not pinned: the first or last). */
function buttonStepPin(delta) {
  const pins = pinnedAgents(visibleRows(), state.pins).filter((s) => isAttachable(s));
  if (!pins.length) return (flash("No pinned agents yet"), ""); // nothing to act on: the release thud
  const i = pins.findIndex((s) => s.session_id === state.activeId);
  const j = i < 0 ? (delta > 0 ? 0 : pins.length - 1) : (i + delta + pins.length) % pins.length;
  return buttonPick(pins[j].session_id);
}

/** "operator" or "lastSpoke": the session, for a press now and for the app's locked copy. */
function buttonRoleSid(role) {
  if (role === "operator") return state.sessions.find((s) => isOperator(s))?.session_id || null;
  const sid = state.lastSpoke;
  return sid && state.sessions.some((s) => s.session_id === sid) ? sid : null;
}

/** The catalogue's actions (buttonactions.js) with the page awake, one each: a Bluetooth
 *  button's press and hold (buttonmap.js) and a Flic press over HTTP (remotebutton.js). */
const BUTTON_ACTIONS = {
  talkBegin: (o) => buttonTalkBegin(o),
  talkEnd: () => buttonTalkEnd("send"),
  talkCancel: () => buttonTalkEnd("drop"),
  send: (o) => dictationAct("send", o),
  sendQuiet: (o) => dictationAct("quiet", o),
  cancel: (o) => dictationAct("cancel", o),
  text: (o) => dictationAct("text", o),
  toggle: (o) => buttonToggle(o),
  stop: () => {
    const was = Boolean(queue.isActive || state.replay);
    stopPlayback();
    return was ? "stopped" : ""; // nothing was speaking: the release thud
  },
  stopTask: (o) => stopTask(o?.to || state.activeId, "button"),
  repeat: () => handleVoiceCommand({ kind: "replay", what: "reply" }, ""),
  // The play bar's and the lock screen's back and skip (one speech owner, the same functions).
  playPrev: () => {
    if (SKIP_BY === "sentence" && queue.isActive) return sentenceSkip(-1, "button"); // a reply speaking: a sentence back
    const had = prevAction(tpFacts());
    tpPrev();
    renderTransport();
    return had ? "back" : ""; // nothing to go back to: the release thud
  },
  playNext: () => {
    if (SKIP_BY === "sentence" && queue.isActive) return sentenceSkip(1, "button"); // a reply speaking: the next sentence
    const had = tpNextTarget();
    tpNext();
    renderTransport();
    return had ? "skipped" : "";
  },
  msgPrev: () => messageSkip(-1, "button"),
  msgNext: () => messageSkip(1, "button"),
  speedUp: () => speedStepNow(1, "button"),
  speedDown: () => speedStepNow(-1, "button"),
  handsfree: () => (micMode() === "handsfree" ? leaveHandsFree("button") : enterHandsFree("button")),
  micoff: () => setTalkMuted(!state.talkMuted, "button"), // "Mute or unmute" (the id stays: maps keep it)
  next: () => buttonStepPin(1),
  prev: () => buttonStepPin(-1),
  swap: () => buttonSwap(),
  operator: () => {
    const sid = buttonRoleSid("operator");
    return sid ? buttonPick(sid) : (flash("No operator session now"), "");
  },
  lastSpoke: () => {
    const sid = buttonRoleSid("lastSpoke");
    return sid ? buttonPick(sid) : (flash("No agent has spoken yet"), "");
  },
};

// The single tap on a talk button: the transport's own pause and resume (tap on text, the lock
// screen's play/pause): one speech owner, resumed from where it was held.
function buttonPauseSpeech() {
  state.buttonPaused = true; // the run's first down paused it: its hold takes it (buttonTalkOver)
  tpPause();
  renderTransport();
}
function buttonResumeSpeech() {
  state.buttonPaused = false;
  tpResume();
  renderTransport();
}
/** The run became a hold (talking starts; speech: the reply at the run's first down). It was
 *  playing: paused for the talk, whose outcome decides (resumed if nothing was said,
 *  talkpause.js). Paused by the user before the press: it stops, as before. */
function buttonTalkOver(speech) {
  state.buttonPaused = false;
  if (speech === "paused" && queue.isActive && queue.paused) return (holdOverPaused("button"), "kept"); // its place kept: only a send stops it
  if (speech !== "playing") return BUTTON_ACTIONS.stop();
  if (queue.isActive) bargeIn();
  return "paused";
}

// Without the ButtonLink plugin (a browser, the Mac) the map still runs, for the mic button's
// taps (micPresses): a stand-in that has no buttons (Settings shows no Bluetooth section).
const NO_BUTTONLINK = { status: async () => ({ supported: false, devices: [] }), addListener: () => {} };
function mountButtonMapHere() {
  const P = window.Capacitor?.Plugins?.ButtonLink;
  buttonMap = mountButtonMap({
    activeId: () => state.activeId,
    topReply: () => topReply, // a single press away, nothing speaking: the app plays this (recordTopReply)
    parked: (p) => parkedFromApp(p), // a reply the app set aside away (a switch): its agent's chip
    unparked: (p) => unparkedFromApp(p),
    sessions: () => state.sessions,
    lastSentTo: () => state.lastSentTo || null,
    isOperator,
    nameOf,
    clog,
    flash,
    buttonPressed: (why) => lockTalk?.pressed?.(why), // a press rejoins lock screen talk left earlier (locktalk.js)
    settingsCard: () => document.querySelector("#settingsSheet .sheet-card"),
    saved: () => settingsSync.poke("buttonMap"), // agents read and set it (fleet app_buttons, set_button_action)
    sounds: pressSounds,
    pressSounds: pressSoundsOn,
    dictating: () => Boolean((state.hold && !state.hold.released) || state.dict || (state.seg && !state.seg.ended && !standbyIdle()) || holdBack.reachable),
    // Words being taken now ("Hey X" or a tap-started message, a hands-free utterance, a held
    // talk): a single press of the talk button cancels it and does nothing else (no play).
    listening: () => Boolean((state.hold && !state.hold.released) || state.dict || (state.seg && !state.seg.ended && !standbyIdle())),
    holdSilence: buttonHoldSilence, // a button's talk so far, for the silent stuck hold guard (stuckguard.js)
    holdBack: { windowOpen: () => holdBack.windowOpen, extend: () => holdBack.extend(), act: (k) => holdBackAct(k) },
    holdBackSec: () => holdBackSec(prefs.get("buttonHoldBackSec", null)),
    setHoldBackSec: (v) => prefs.set("buttonHoldBackSec", holdBackSec(v)), // synced: agents set it (set_app_setting)
    // The single tap on a talk button: the transport's own pause and resume (tap on text, the
    // lock screen's play/pause): one speech owner, resumed from where it was held. The page's own
    // pause flag, not the element's: an older shell pauses the player itself at every down.
    speech: () => (queue.isActive ? (queue.paused ? "paused" : "playing") : "none"),
    setPressSounds: (on) => prefs.set("pressSounds", Boolean(on)), // synced: agents switch it (set_app_setting)
    // While a reply plays, a double press is the next message (talkPressAction); synced, on by default.
    doublePressNext: () => prefs.get("doublePressNext", true) !== false,
    setDoublePressNext: (on) => prefs.set("doublePressNext", Boolean(on)),
    roleAgent: (role) => {
      const sid = buttonRoleSid(role);
      return sid ? { sid, name: nameOf(sid), ...voiceFor(sid) } : null;
    },
    actions: { ...BUTTON_ACTIONS,
      pauseSpeech: buttonPauseSpeech,
      resumeSpeech: buttonResumeSpeech,
      playTop: () => playTopVisible("button"), // nothing speaking: the topmost reply on screen
      talkOver: buttonTalkOver,
      talkStuck: buttonTalkStuck,
      // Multi-press or "Pinned agent K": this session is the button's target and the one on
      // screen; say: its name, in its own voice (the pocket confirmation; muted: a haptic).
      // provisional: presses on their way to a hold; not yet a choice (recentagents.js).
      select: async ({ sid, say, provisional = false }) => {
        if (say) state.buttonPaused = false; // the run's pause is the switch's now (its reply waits in its chip)
        if (!provisional) noteButtonSwitch(sid); // not say: the app is saying the name itself, now
        if (sid !== state.activeId && state.sessions.some((s) => s.session_id === sid)) await selectSession(sid, { by: "button", announce: false, recent: false, offerHeld: !say });
        if (!provisional) noteTalkedTo(sid, "button");
        if (say) noteButtonSwitch(sid); // timed from the page's own name line
        const s = state.sessions.find((x) => x.session_id === sid);
        if (say) {
          announceSwitch(s);
          if (s) playSessionHeld(sid); // after the name: its replies that waited, by the usual autoplay rule
        }
      },
      refuse: (words, o) => buttonRefuse(words, o),
    },
    pinnedAgents: () => pinnedAgents(visibleRows(), state.pins).map((s) => ({ sid: s.session_id, name: displayName(s), ...voiceFor(s.session_id) })),
    // Swap to the previous agent and "One agent" press counts (buttonmap.js resolvePick).
    recent: () => recentAgents,
    isHere: canTalkTo,
    agentInfo: (sid) => {
      const s = state.sessions.find((x) => x.session_id === sid);
      return s && isAttachable(s) ? { sid, name: displayName(s), ...voiceFor(sid) } : null;
    },
    agentChoices: () => state.sessions.filter((s) => isAttachable(s)).map((s) => ({ sid: s.session_id, name: displayName(s) }))
      .sort((a, b) => a.name.localeCompare(b.name)),
  }, P && typeof P.status === "function" ? P : NO_BUTTONLINK);
}

// ---------- Flic buttons over HTTP (bridge remotebutton.py; remotebutton.js) ----------
let remoteButtons = null;
/** One press from the bridge: the catalogue's action here; "toggle" may name its agent (to). */
async function runRemoteButton(action, { to = null } = {}) {
  const pins = pinnedAgents(visibleRows(), state.pins).filter((s) => isAttachable(s)).map((s) => s.session_id);
  const pin = ACTIONS_BY_ID[action]?.n;
  if (pin) {
    const sid = pins[pin - 1];
    if (!sid) {
      flash(`No pinned agent ${pin}`);
      return "none";
    }
    await buttonPick(sid);
    return "picked";
  }
  if (action === "toggle" && to) {
    const sid = targetSid(to, { pins, operator: buttonRoleSid("operator"), lastSpoke: buttonRoleSid("lastSpoke") });
    if (!sid) {
      flash("That agent is not here now");
      return "none";
    }
    return buttonToggle({ to: sid });
  }
  const fn = BUTTON_ACTIONS[action];
  if (!fn) return "unsupported";
  const r = await fn({});
  return typeof r === "string" && r ? r : "done";
}
// ---------- Agent switches: an agent puts the user on the line with another session (bridge appswitch.py; agentswitch.js) ----------
let agentSwitch = null;
/** Switch as the user would by voice, with by "agent": the name is said, waiting replies stay. */
async function applyAgentSwitch(ev) {
  let s = state.sessions.find((x) => x.session_id === ev.session_id);
  if (!s) {
    await loadSessions(); // a session that started a moment ago
    s = state.sessions.find((x) => x.session_id === ev.session_id);
  }
  if (!s) {
    flash(`${ev.name || "That agent"} is not in the list here`);
    return "unknown";
  }
  const mine = Boolean(ev.handoff && liveHandoff?.id === ev.handoff && liveHandoff.to?.session_id === s.session_id);
  const opening = mine ? openingToSay(liveHandoff, s.session_id, handoffOpeningSaid) : "";
  const fresh = mine && !opening ? handoffHeldSince(s.session_id, liveHandoff.started) : [];
  await switchTo(s, "agent", { opening: Boolean(opening || fresh.length) });
  if (mine) handoffArrive(liveHandoff, s);
  // Away (the app in the background), the turn with the shell for another session: the shell
  // follows the user here and says the opening. Lines the guard left: said first.
  if (ev.handoff && (await bgFollow(s.session_id, { opening, hid: mine ? liveHandoff.id : "", held: fresh, lines: handoffShellLines.splice(0) }))) {
    if (fresh.length) dropHandoffHeld(s.session_id, fresh);
    if (opening) showHandoffOpening(liveHandoff, opening); // the shell says it: the page shows it
    if (opening || fresh.length) handoffWordsPlayed({ meta: { sid: s.session_id, handoffOpening: Boolean(opening), turn_id: opening ? `handoff-${liveHandoff.id}` : fresh[0].meta?.turn_id } });
    else if (mine) loadHandoff(); // an opening this page missed: the next handoff event brings it
    return "switched";
  }
  // Put through by a live handoff: its prepared opening plays at once in its voice; a reply it
  // already wrote while the switch waited plays now; with neither, the thinking sound fills the
  // gap until its first sentence plays (and the dead-air guard watches).
  if (opening) sayHandoffOpening(liveHandoff);
  else if (fresh.length) playHandoffHeld(s.session_id, fresh);
  else if (mine) {
    startThinking(Date.now(), s.session_id);
    loadHandoff(); // an opening this page missed (a frozen page, a dropped event) is said now
  }
  return "switched";
}
// ---------- Live handoff (trial): an agent passes the user to another session and back (livehandoff.js) ----------
let liveHandoff = null; // the bridge's live handoff ({id, to, ret, topic, ...}) or null
let handoffNoGap = ""; // the handoff the user's own "next" ended: its switch back goes at once
const postJson = (path, body) => fetch(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
let handoffOpeningSaid = ""; // the handoff whose prepared opening was said (once)
let handoffResumable = null; // a handoff the user left that resumes on talking to its agent (bridge resumable)
function noteHandoff(active, resumable) {
  const was = liveHandoff?.id || "";
  liveHandoff = active && active.id ? active : null;
  if (resumable !== undefined) handoffResumable = resumable && resumable.id ? resumable : null;
  if (liveHandoff) handoffResumable = null;
  if ((liveHandoff?.id || "") !== was) clog("live-handoff", { id: liveHandoff?.id || was, to: liveHandoff?.to?.session_id, live: Boolean(liveHandoff) });
  if (liveHandoff?.opening) prefetchOpening(liveHandoff.to?.session_id, liveHandoff.opening);
  // An opening that came after the user arrived (the agent was still preparing): said now.
  if (openingToSay(liveHandoff, state.activeId, handoffOpeningSaid)) sayHandoffOpening(liveHandoff);
}
/** The clip of a prepared opening, made now in the agent's voice: it plays the instant the user
 *  arrives (the bridge made it too; this page's own cache makes it immediate). */
function prefetchOpening(sid, text) {
  if (!sid || !text) return;
  ttsCached(String(text).trim(), voiceForLine({}, voiceFor(sid), systemVoiceId())).catch(() => {});
}
/** An opening's bubble: the small "live handoff" tag on a normal reply. */
function markOpening(el) {
  el.dataset.handoffOpening = "1";
  if (!el.querySelector(":scope > .src-tag")) tagSource(el, OPENING_TAG);
}
/** What is heard is what is seen: the opening, as the agent's newest
 *  bubble, the moment it plays. The bridge's history carries it under the same turn id. */
function showHandoffOpening(h, text) {
  const sid = h?.to?.session_id;
  if (!sid || !text || sid !== state.activeId) return null;
  const tid = openingTurnId(h.id);
  const had = $("transcript")?.querySelector(`.msg.assistant[data-turn-id="${CSS.escape(tid)}"]`);
  if (had) return had;
  const el = addMessage("assistant", text, Date.now());
  el.dataset.turnId = tid;
  el.dataset.ended = "1"; // whole already: played to its end it counts heard
  state.turnSentences[tid] = [text]; // one sentence (speak meta index 0)
  markOpening(el);
  clog("live-handoff-opening-shown", { id: h.id });
  return el;
}
/** A live handoff's prepared opening, said in the agent's own voice as its line. */
function sayHandoffOpening(h) {
  const sid = h?.to?.session_id;
  const text = openingToSay(h, state.activeId, handoffOpeningSaid);
  if (!text || sid !== state.activeId) return;
  handoffOpeningSaid = h.id;
  stopThinking("opening");
  clog("live-handoff-opening", { id: h.id, chars: text.length });
  showHandoffOpening(h, text); // drawn before it plays: the play marks this bubble heard
  if (state.bgArmed && document.visibilityState === "hidden") {
    // Away: the shell says it (a late opening while it waits for the agent here, bgFollow).
    const meta = { sid, handoffOpening: true, turn_id: `handoff-${h.id}` };
    void bgFollow(sid, { opening: text, hid: h.id }).then((ok) => (ok ? handoffWordsPlayed({ meta }) : speak(text, sid, { handoffOpening: true, turn_id: openingTurnId(h.id), index: 0 })));
    return;
  }
  speak(text, sid, { handoffOpening: true, turn_id: openingTurnId(h.id), index: 0 });
}
// ---------- Live handoff: the first words from the agent, and the dead-air guard (livehandoff.js) ----------
const handoffGuardMs = { nudge: NUDGE_MS, giveUp: GIVE_UP_MS }; // the headless check shortens them
let handoffArrival = null; // {id, sid, name, ret, at, heard, nudged, engaged}: the handoff the user arrived in
let handoffGuardTimer = null;
/** The user arrived in a live handoff's agent: watch for its first words. */
function handoffArrive(h, s) {
  handoffArrival = { id: h.id, sid: s.session_id, name: displayName(s), ret: h.ret || null, at: Date.now(), heard: false, nudged: false, engaged: false };
  clearInterval(handoffGuardTimer);
  handoffGuardTimer = setInterval(handoffGuardTick, 500);
}
function handoffGuardStop() {
  clearInterval(handoffGuardTimer);
  handoffGuardTimer = null;
  handoffArrival = null;
}
/** A queue item started playing: the agent's own first words (opening or reply) end the guard,
 *  and whichever came first is the one: a late opening is not said after a reply. */
function handoffWordsPlayed(item) {
  const a = handoffArrival;
  if (!a || a.heard || !isHolderWords(item?.meta, a.sid)) return;
  a.heard = true;
  handoffOpeningSaid = a.id;
  const what = item.meta.handoffOpening ? "opening" : "reply";
  clog("live-handoff-heard", { id: a.id, what, ms: Date.now() - a.at });
  postJson("api/handoff/heard", { id: a.id, what }).catch(() => {});
  handoffGuardStop();
}
/** Replies of this session held while the switch waited (after the handoff began). */
function handoffHeldSince(sid, startedS) {
  const since = (Number(startedS) || 0) * 1000;
  if (!since) return [];
  return (state.sessionHeld[sid] || []).filter((x) => !x.heard && x.meta?.turn_id != null && (x.meta.at || 0) >= since);
}
function dropHandoffHeld(sid, items) {
  state.sessionHeld[sid] = (state.sessionHeld[sid] || []).filter((x) => !items.includes(x));
  if (!state.sessionHeld[sid].length) delete state.sessionHeld[sid];
  prefs.set("sessionHeld", state.sessionHeld);
  renderHeldChips();
  clog("live-handoff-held", { n: items.length });
}
function playHandoffHeld(sid, items) {
  dropHandoffHeld(sid, items);
  for (const x of items) speak(x.text, sid, { ...x.meta });
}
function handoffGuardTick() {
  const a = handoffArrival;
  if (!a) return handoffGuardStop();
  if (liveHandoff?.id !== a.id || state.activeId !== a.sid) return handoffGuardStop(); // over, or the user left
  // Nothing is spoken here at all (talk-back muted, another device has the floor): no guard.
  const silentHere = state.talkMuted || !speakHere();
  const step = deadAirStep({
    arrivedAt: a.at,
    heard: a.heard || silentHere,
    nudged: a.nudged,
    engaged: a.engaged,
    busy: queue.isActive || talkOpen(),
    nudgeMs: handoffGuardMs.nudge,
    giveUpMs: handoffGuardMs.giveUp,
  });
  if (step === "done") return handoffGuardStop();
  // Its terminal shows a permission prompt or a menu (the roster row, blockedvoice.js): it cannot
  // answer until the user does, and the line says so.
  const blocked = blockKey((state.sessions || []).find((x) => x.session_id === a.sid)) != null;
  if (step === "nudge") {
    a.nudged = true;
    clog("live-handoff-nudge", { id: a.id, ms: Date.now() - a.at, blocked, shell: state.bgSid === a.sid || undefined });
    const line = stillReadyLine(a.name, blocked);
    // Away with the shell on this agent (bgFollow): the shell says it, the page would only hold it.
    if (state.bgArmed && state.bgSid === a.sid) void bgFollow(a.sid, { lines: [{ turn: `handoff-nudge-${a.id}`, text: line }] });
    else speakSystem(line, {}, a.sid);
  } else if (step === "give_up") {
    handoffGuardStop();
    handoffNoAnswer(a, blocked);
  }
}
let handoffShellLines = []; // a line for the shell to say first when it follows the user back (bgFollow)
/** Nothing from the agent in time: say so, and the bridge brings the user back (logged no_answer). */
async function handoffNoAnswer(a, blocked = false) {
  clog("live-handoff-no-answer", { id: a.id, ms: Date.now() - a.at, blocked });
  stopThinking("no-answer");
  // Away with the shell on this agent: the shell says it as it follows the user back (the switch back).
  if (state.bgArmed && state.bgSid === a.sid) handoffShellLines = [{ turn: `handoff-noanswer-${a.id}`, text: noAnswerLine(a.name, blocked) }];
  else speakSystem(noAnswerLine(a.name, blocked), {}, a.sid);
  let ok = false;
  try {
    ok = Boolean((await (await postJson("api/handoff/noanswer", { id: a.id, session_id: a.sid, device: DEVICE_ID })).json())?.ok);
  } catch {}
  if (ok && liveHandoff?.id === a.id) noteHandoff(null); // the bridge's switch back follows the line
}
async function loadHandoff() {
  try {
    // The protocol this page speaks: a page that never said it is not handed openings (bridge livehandoff.py PROTO).
    const j = await (await fetch(`api/handoff?device=${encodeURIComponent(DEVICE_ID)}&proto=${HANDOFF_PROTO}`)).json();
    if (j && "active" in j) noteHandoff(j.active, j.resumable ?? null);
  } catch {} // an older bridge: no handoffs
  if (state.activeId) handoffView(state.activeId);
}
/** The session this page shows (each switch, and on coming to the front): a late hand_back of an
 *  agent the user is back with is then a real return (bridge livehandoff.py back). */
function handoffView(sid) {
  if (!sid) return;
  postJson("api/handoff/view", { device: DEVICE_ID, session_id: sid }).catch(() => {});
}
/** The user talks to the agent of a handoff left earlier: it is live again (bridge resume), so
 *  its replies are spoken and "next" works. At most 1.5 s; on no answer the words go anyway. */
async function resumeHandoff(sid) {
  const r = handoffResumable;
  if (!shouldResume({ resumable: r, active: liveHandoff, sid, on: prefs.get("liveHandoff", true) !== false })) return false;
  handoffResumable = null;
  let j = null;
  try {
    j = await Promise.race([
      postJson("api/handoff/resume", { session_id: sid, id: r.id }).then((x) => x.json()),
      new Promise((ok) => setTimeout(() => ok(null), 1500)),
    ]);
  } catch {}
  clog("live-handoff-resume", { id: r.id, ok: Boolean(j?.ok) });
  if (j?.ok && j.handoff) noteHandoff(j.handoff, null);
  return Boolean(j?.ok);
}
/** "next" to the agent put through to: the bridge brings the user back. No handoff there
 *  after all (it ended a moment ago): the words go to the agent as a message. */
async function handoffNext(text, { uid = null, to = null, quiet = false } = {}) {
  const h = liveHandoff;
  handoffNoGap = h?.id || "";
  if (uid) dropPendingVoice(uid);
  messageEndsReply("sent"); // what the agent was saying is over: the user moved on
  clog("live-handoff-next", { id: h?.id });
  let ok = false;
  try {
    ok = Boolean((await (await postJson("api/handoff/next", { session_id: to || state.activeId, device: DEVICE_ID, text })).json())?.ok);
  } catch {}
  if (ok) {
    noteHandoff(null);
    flash(`Back to ${h?.ret?.name || "the operator"}`);
    return "handoff-next";
  }
  handoffNoGap = "";
  return handleText(text, { uid, to, quiet, literal: true });
}
function handoffLeft(sid, by) {
  if (!endsByLeaving(liveHandoff, sid, by)) return;
  clog("live-handoff-left", { id: liveHandoff.id, by });
  noteHandoff(null);
  postJson("api/handoff/left", { session_id: sid, device: DEVICE_ID, by }).catch(() => {});
}
/** A live handoff's switch waits for a gap in speech, so the handing agent's last line is said. */
function handoffGapWait(ev, waited) {
  if (!ev?.handoff || ev.handoff === handoffNoGap) return false;
  return waitForGap({ waited, speaking: queue.isActive, replyAt: replyStreamAt });
}
function mountAgentSwitchHere() {
  const post = postJson;
  loadHandoff();
  document.addEventListener("visibilitychange", () => document.visibilityState === "visible" && loadHandoff());
  agentSwitch = mountAgentSwitch({
    deviceId: DEVICE_ID,
    // a dictation or a talk hold in progress (the same test the typing mic waits on); a live
    // handoff's switch also waits for a gap in speech
    busy: (ev, waited) => Boolean(state.hold || state.dict || state.seg || ptt.recording || state.micStarting) || handoffGapWait(ev, waited),
    claim: async (id) => Boolean((await (await post(`api/switch/claim/${encodeURIComponent(id)}`, { device: DEVICE_ID })).json())?.ok),
    pending: async () => (await (await fetch(`api/switch/pending?device=${encodeURIComponent(DEVICE_ID)}`)).json())?.command || null,
    apply: applyAgentSwitch,
    clog,
  });
  // A page frozen in the background missed the event: a fresh command still applies.
  document.addEventListener("visibilitychange", () => document.visibilityState === "visible" && agentSwitch.check());
  setTimeout(() => agentSwitch.check(), 2000); // opened cold (after the sessions list loads)
}
// ---------- Phone alerts: the fleet's priority 2 and 3 alerts as a silent pop-up (phonealerts.js) ----------
function mountPhoneAlertsHere() {
  const sessionOf = (sid) => (state.sessions || []).find((x) => x.session_id === sid);
  // A tapped notification's session (by sight: no name spoken). Opened cold, the sessions list
  // may not be loaded yet: look again for a few seconds.
  const openAlertSession = (sid, tries = 20) => {
    const s = sessionOf(sid);
    if (s) return void switchTo(s, "banner");
    if (tries > 0) setTimeout(() => openAlertSession(sid, tries - 1), 500);
  };
  phoneAlerts = mountPhoneAlerts({
    gate: new AlertGate(prefs),
    enabled: phoneAlertsOn,
    visible: () => document.visibilityState === "visible",
    // The app's alert banner: one tap opens the session. Not when the needs-you card already
    // shows that session's prompt (one pop-up for one thing).
    show: (text, sid) => {
      if (sid && needsYou?.current?.sid === sid && !needsYou.card.hidden) return;
      showBanner(text, sid);
    },
    open: (sid) => openAlertSession(sid),
    plugin: window.Capacitor?.Plugins?.PhoneAlerts || null,
    nameOf: (sid) => {
      const s = sessionOf(sid);
      return s ? displayName(s) : "";
    },
    log: clog,
  });
  window.__phoneAlerts = phoneAlerts; // tests and screenshots
  phoneAlerts.front("load");
  document.addEventListener("visibilitychange", () =>
    document.visibilityState === "visible" ? phoneAlerts.front("front") : phoneAlerts.handOver());
}
// ---------- Places: arrive / leave alerts for named places (native Places.swift; places.js) ----------
let places = null;
function mountPlacesHere() {
  places = mountPlaces({
    plugin: window.Capacitor?.Plugins?.Places || null,
    deviceId: DEVICE_ID,
    log: clog,
    flash,
    section: () => $("placesSection"),
    auth: () => (isPaired() ? deviceAuth() : null), // the bridge answers Places only to a paired device or an allowed agent
    agents: () => state.sessions || [], // Settings > Places: which agents may know the user's location
  });
  places.sync("load");
  document.addEventListener("visibilitychange", () => document.visibilityState === "visible" && places.sync("front"));
}
function mountRemoteButtonsHere() {
  remoteButtons = mountRemoteButtons({
    deviceId: DEVICE_ID,
    sounds: pressSounds,
    visible: () => document.visibilityState === "visible",
    run: runRemoteButton,
    ack: (id, body) => fetch(`api/button/ack/${encodeURIComponent(id)}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
    clog,
    flash,
    settingsCard: () => document.querySelector("#settingsSheet .sheet-card"),
    deviceAuth: () => (isPaired() ? deviceAuth() : null),
    origin: location.origin,
    iphone: /iPhone|iPad/.test(navigator.userAgent),
  });
}

// ---------- the iPhone's Action button and Siri (native ActionTalk.swift; actionbutton.js) ----------
let actionButton = null;
/** A reply is being said: its session is "the last agent that spoke to me" (an Action button slot). */
function noteSpoke(meta) {
  if (!meta?.sid || !meta.turn_id || meta.system || meta.sid === state.lastSpoke) return;
  state.lastSpoke = meta.sid;
  prefs.set("lastSpoke", meta.sid);
  actionButton?.rosterChanged?.();
}
function mountActionButtonHere() {
  actionButton = mountActionButton({
    activeId: () => state.activeId,
    sessions: () => state.sessions,
    lastSentTo: () => state.lastSentTo || null,
    isOperator,
    nameOf,
    clog,
    flash,
    settingsCard: () => document.querySelector("#settingsSheet .sheet-card"),
    // The press cycle's slots (actionslots.js): pinned agents, any listed agent, who spoke last.
    rows: () => visibleRows(),
    pinnedAgents: () => pinnedAgents(visibleRows(), state.pins).map((s) => ({ sid: s.session_id, name: displayName(s), ...voiceFor(s.session_id) })),
    lastSpoke: () => state.lastSpoke || null,
    voiceFor,
    turnSentences: () => state.turnSentences,
    // The state sounds while away follow the page's switches and level.
    sounds: () => ({ listenSound: prefs.get("listenSound", true) !== false, waitSounds: cues.enabled, talkBack: !state.talkMuted, cueLevelDb: cues.levelDb }),
    // A recording started outside the page: the reply being said pauses until it ends (resumed
    // if nothing was said, talkpause.js); the Action button's Stop slot stops it for good.
    barge: (why) => {
      if (talkRevoke(why)) nativeTalkPause(why);
      else {
        bargeIn();
        settleBargeIn(true, { interrupt: false });
      }
      pttEndsHandsFree("action"); // the Action button, Siri or the Lock Screen control started a talk
    },
    // A reply the app said aloud while away: heard here, never said again.
    markHeard: (sid, turn, index) => {
      markSpoken(`${turn}:${index}`);
      receipts.heard(sid, turn, index);
    },
  });
  if (window.__fv) Object.assign(window.__fv, { actionButton }); // mock mode: ios/scripts/simtest-actionbutton.js
}

// ---------- Bluetooth lab (iPhone app, agents drive Bluetooth through the bridge; blelab.js) ----------
let bleLab = null;
let buttonLab = null; // "Talk buttons" in the lab: use, find, learn, forget (buttonlab.js)
function mountBleLabHere() {
  buttonLab = mountButtonLab({
    settingsCard: () => document.querySelector("#settingsSheet .sheet-card"),
    flash,
    clog,
    openMapping: async () => {
      await buttonMap?.refresh();
      document.querySelector("#buttonsSection")?.scrollIntoView?.({ behavior: "smooth", block: "start" });
    },
  });
  bleLab = mountBleLab({
    scanRowExtra: (d) => buttonLab?.rowButton(d) || null,
    scanSort: (list) => buttonLab?.sortRows(list) || list,
    scanLabel: (d) => buttonLab?.rowLabel(d) || "",
    afterRender: () => buttonLab?.ensure(),
    deviceId: () => DEVICE_ID,
    deviceName,
    settingsCard: () => document.querySelector("#settingsSheet .sheet-card"),
    header: () => document.querySelector(".topbar"),
    flash,
    clog,
  });
  if (window.__fv) Object.assign(window.__fv, { bleLab, buttonLab, buttonMap }); // mock mode: ios/scripts/simtest-blelab.js, simtest-buttonlink.js
}

boot().catch((err) => {
  clog("ui-error", { where: "boot", err: String(err?.message || err).slice(0, 300) });
  addLine("The app didn't start. Reload to try again.", "error");
});
