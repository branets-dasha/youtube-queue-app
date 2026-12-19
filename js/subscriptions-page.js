// js/subscriptions-page.js
//
// Orchestration / wiring: auth -> fetch -> store -> queue -> ui, plus all
// event binding and first-run onboarding. It reaches into every layer.

import {
  STATE_NEW,
  STATE_SKIPPED,
  QUEUE_DISPLAY_LIMIT,
  DEFAULT_PLAYBACK_SPEED,
  LS_SUBS_DEFAULT_SPEED,
  INCREMENTAL_REFRESH_BUFFER_MS,
  TAB_LOCK,
} from './config.js';
import { migrateLocalStorage } from './migrations.js';
import {
  getClientId,
  setClientId,
  getStartCutoff,
  setStartCutoff,
  getCutoff,
  setCutoff,
  getAllVideos,
  putVideos,
  putVideo,
  deleteVideos,
  getAllStashVideos,
  putStashVideo,
  loadChannels,
  saveChannels,
  loadChannelPrefs,
  saveChannelPrefs,
  getPlaybackSpeed,
  setPlaybackSpeed,
  getDefaultSpeed,
  setDefaultSpeed,
  getHideMarked,
  setHideMarked,
  standDownForOtherTab,
  DbBlockedError,
  DbUnavailableError,
} from './store.js';
import {
  ensureAuthorized,
  hasSession,
  clearToken,
  revoke,
} from './auth.js';
import {
  getSubscriptions,
  getChannelVideosSince,
  getVideoDetails,
  rateVideo,
  ApiError,
} from './api.js';
import {
  computeQueue,
  computeVisible,
  computeCutoff,
  videosToClean,
  lastSkipped,
  nextPlayable,
  firstPlayable,
  needsDetails,
  resumeStart,
  effectiveSpeed,
  daysAgoIso,
  incrementalSince,
  subscriptionChannelInfo,
  isChannelIgnored,
  pruneChannels,
  unmirroredVideoIds,
  reconcileChannel,
  dropUnverified,
  addToStash,
  normalizeKey,
} from './queue.js';
import {
  showStatus,
  hideStatus,
  renderQueue,
  renderStats,
  renderPlayerTitle,
  renderPlayerMeta,
  renderDescription,
  setCardState,
  setCardSpeed,
  setVisible,
} from './ui.js';
import {
  initPlayer,
  loadVideo as playerLoad,
  setSpeed as playerSetSpeed,
  capturePosition,
  togglePlay,
  seekBy,
  seekTo,
  toggleMute,
  requestFullscreen,
  getIframe as getPlayerIframe,
  stopPlayback,
} from './player.js';
import { showToast } from './toast.js';
import { initComments } from './comments.js';
import {
  requestTabLock,
  showBlockedError,
  showDbUnavailableError,
  showSupersededError,
  showDbReadError,
  reportIfFatalDb,
  describeAuthFailure,
  initCurtain,
  initQueueFocus,
  initPaneNav,
  focusFirst,
  focusByGesture,
  bindIframeFocusGuard,
  setFatalHaltHandler,
  focusIsUnringed,
  swallowSpaceRelease,
} from './page-chrome.js';

// ---------------------------------------------------------------------------
// Application state (in-memory)
// ---------------------------------------------------------------------------

const state = {
  clientId: null,
  floor: null, // deletion + fetch boundary (yqa_start_cutoff); moves forward only, on cleanup
  cutoff: null, // live handled-prefix marker (yqa_cutoff); displayed; cleanup deletes up to it
  records: [], // all stored video records
  channels: {}, // channelId -> { title, avatarUrl } for card avatars (persisted)
  visible: [], // derived: computeVisible(records, FLOOR) — render list (any state)
  queue: [], // derived: computeQueue(records, FLOOR) — still-'new' subset, for the count
  handledThisSession: 0,
  refreshing: false,
  liking: false, // a Like (possibly incl. its authorization) is in flight
  reconsent: false, // a FRESH token was rejected: the next authorization, from any control, forces the consent screen
  playing: null, // videoId currently loaded in the on-page player
  playerInited: false,
  playerCaughtUp: false, // TEXT-selector only: playback stopped because the queue ran out
  speed: 1, // player playback speed (1 / 1.5 / 2)
  defaultSpeed: null, // default-speed setting for new videos (1 / 1.5 / 2 or null = unset)
  showAll: false, // render window: false = first QUEUE_DISPLAY_LIMIT cards (in-memory only)
  hideMarked: false, // view filter: hide skipped (handled) videos (persisted)
};

// Privacy curtain controls, from page-chrome.js's initCurtain(); it owns the
// covering flag, so `state` does not mirror it. Set in bindEvents().
let curtain = null;

// Two-pane focus navigation, from page-chrome.js's initQueueFocus(); it owns
// the remembered card, so `state` does not mirror that either. The keys that
// drive it live in onGlobalKeydown below, as page-chrome binds none.
let queueFocus = null;

// Pane-to-pane focus movement ([, ] and /), from page-chrome.js's
// initPaneNav(); it owns the last-pane note, so `state` does not mirror that
// either. Same arrangement: the keys live in onGlobalKeydown below.
let paneNav = null;

// The player frame's focus guard, from page-chrome.js's bindIframeFocusGuard();
// its one method is the '\' key's deliberate entry into the frame.
let iframeGuard = null;

// The now-playing video's comments section, from comments.js's initComments();
// it owns everything inside the section. Set in bindEvents().
let comments = null;

// DOM references, populated in init().
const dom = {};

// ---------------------------------------------------------------------------
// Bootstrap
// ---------------------------------------------------------------------------

document.addEventListener('DOMContentLoaded', init);

async function init() {
  // Hand the chrome the player's stop before anything can raise a fatal screen:
  // its wall hides the player but cannot silence it on its own. Registered here
  // rather than imported over there, so page-chrome stays player-free.
  setFatalHaltHandler(stopPlayback);

  // Single-tab guard, first thing: ask for the tab lock (see the section below).
  const tabLockGranted = requestTabLock(TAB_LOCK);

  // The overlay is all a superseded tab needs, and it costs nothing: page-chrome
  // resolves #blocked-overlay (and the scaffolding it hides) by id and wires the
  // Reload button inline, never through bindEvents(). Caching the refs here
  // keeps the checkpoint below the only thing separating a live tab from a
  // superseded one.
  cacheDom();

  // Single-tab CHECKPOINT, as early as that prerequisite allows. Nothing above
  // it touches storage or binds a handler, so a tab that did not get the lock
  // paints the overlay having read no videos, written nothing, and bound no
  // shortcuts — rather than doing all of it and relying on the writes to throw.
  // standDownForOtherTab() stays as depth: nothing after this return reaches the
  // store, but if anything ever did, it must throw rather than persist.
  if (!(await tabLockGranted)) {
    standDownForOtherTab();
    showSupersededError('Subscriptions');
    return;
  }

  bindEvents();

  state.clientId = getClientId();
  state.floor = getStartCutoff(); // deletion/fetch boundary
  state.cutoff = getCutoff(); // live marker (may be absent on older installs)

  // Show the current origin in the setup instructions so the user can copy the
  // exact "Authorized JavaScript origins" value.
  if (dom.originHint) dom.originHint.textContent = window.location.origin;

  // Load persisted videos up front. getAllVideos() is the first store call, and
  // EVERY rejection from it is FATAL: an empty store is not an error (getAll()
  // resolves [] on a first run), so a rejection always means the video store is
  // unusable. Falling through with an empty state.records would show a wiped
  // queue and then write over rows that may still be sitting in the DB. So each
  // case HALTS startup with a blocking error:
  //   - DbBlockedError     — another tab holds the DB at a different version.
  //   - DbUnavailableError — IndexedDB could not be opened at all.
  //   - anything else      — the DB opened but the read failed (a plain
  //     DOMException from db.transaction() or the getAll() request: corrupt
  //     backing store, failing disk).
  try {
    state.records = await getAllVideos();
  } catch (err) {
    if (err instanceof DbBlockedError) showBlockedError();
    else if (err instanceof DbUnavailableError) showDbUnavailableError();
    else showDbReadError(err);
    return;
  }

  // Load the persisted channel avatar/title map BEFORE the first render so
  // avatars appear immediately for already-stored videos (zero API cost).
  state.channels = loadChannels();

  // Restore the persisted playback speed (validated; fall back to default 1x for
  // anything not 1/1.5/2). player.js applies it on each video load; the button
  // highlight is set by updateSpeedButtons when the app view shows.
  const storedSpeed = getPlaybackSpeed();
  state.speed = [1, 1.5, 2].includes(storedSpeed) ? storedSpeed : DEFAULT_PLAYBACK_SPEED;
  playerSetSpeed(state.speed);

  // Restore this page's DEFAULT-speed setting (validated; unset unless 1/1.5/2)
  // and reflect the toolbar button label.
  const storedDefault = getDefaultSpeed(LS_SUBS_DEFAULT_SPEED);
  state.defaultSpeed = [1, 1.5, 2].includes(storedDefault) ? storedDefault : null;
  updateDefaultSpeedButton();

  // One-shot on-load storage migrations (what they do lives in migrations.js).
  // Runs before anything reads prefs (runRefresh is the only reader).
  migrateLocalStorage();

  // Restore the persisted "hide handled" view toggle and reflect the button.
  state.hideMarked = getHideMarked();
  updateHideMarkedButton();

  // INIT is one of the three CLEANUP sites. Migrate installs that predate the
  // cutoff key (derive it from floor), then run cleanup BEFORE the first render.
  if (state.floor) {
    if (!state.cutoff) {
      state.cutoff = computeCutoff(state.records, state.floor);
      setCutoff(state.cutoff);
    }
    try {
      await cleanup();
    } catch (err) {
      // cleanup()'s only await is commitRecords()'s deleteVideos(), so a throw
      // here is a fatal DB condition (blocked/unavailable) — it must surface, not
      // be swallowed. Anything else falls through and renders whatever we have.
      // Note commitRecords() drops the records from state.records BEFORE awaiting
      // the delete, so on failure memory and IndexedDB diverge until the next
      // reload re-reads and re-prunes.
      reportIfFatalDb(err);
    }
  }

  routeFirstRun();
}

function cacheDom() {
  const byId = (id) => document.getElementById(id);
  dom.setupPanel = byId('setup-panel');
  dom.clientIdInput = byId('client-id-input');
  dom.saveClientIdBtn = byId('save-client-id-btn');
  dom.originHint = byId('origin-hint');
  dom.setupError = byId('setup-error');

  dom.cutoffPanel = byId('cutoff-panel');
  dom.cutoffInput = byId('cutoff-input');
  dom.saveCutoffBtn = byId('save-cutoff-btn');

  dom.appMain = byId('app-main');
  dom.signinBtn = byId('signin-btn');
  dom.signoutBtn = byId('signout-btn');
  dom.authStatus = byId('auth-status');
  dom.refreshBtn = byId('refresh-btn');
  dom.refreshNewBtn = byId('refresh-new-btn');
  dom.cleanupBtn = byId('cleanup-btn');
  dom.hideMarkedBtn = byId('hide-marked-btn');
  dom.scrollSkippedBtn = byId('scroll-skipped-btn');
  dom.scrollPlayingBtn = byId('scroll-playing-btn');
  dom.defaultSpeedBtn = byId('default-speed-btn');
  dom.changeCutoffBtn = byId('change-cutoff-btn');
  dom.changeClientBtn = byId('change-client-btn');

  dom.queuedCount = byId('queued-count');
  dom.handledCount = byId('handled-count');
  dom.cutoffDisplay = byId('cutoff-display');

  // Pane-cycle containers. Nothing else references them: they exist so [ and ]
  // can name a REGION rather than a control, each landing on its own first
  // focusable one.
  dom.topbarNav = document.querySelector('.topbar__nav');
  dom.toolbar = document.querySelector('.toolbar');
  dom.queueHeader = document.querySelector('.queue-header');

  // The first skip link, by its target rather than an id: it is the only
  // .skip-link pointing at the queue, and "Skip to player" needs no handler.
  dom.skipToQueue = document.querySelector('.skip-link[href="#queue-list"]');

  // The queue PANE, not the list: it is the scroll container (selected by
  // class, there's no id) AND the region arrow-key card navigation is confined
  // to in the STACKED layout — wider than the list, taking in the sticky header
  // buttons.
  dom.queuePane = document.querySelector('.workspace__queue');
  dom.queueList = byId('queue-list');
  dom.emptyState = byId('empty-state');
  dom.emptyCaughtUp = byId('empty-caught-up');
  dom.emptyAllHidden = byId('empty-all-hidden');
  dom.curtain = byId('curtain');

  // Player pane. The pane itself is the scroll container (selected by class,
  // there's no id) so a new video can reset it to the top.
  dom.playerPane = document.querySelector('.workspace__player');
  dom.playerFrame = document.querySelector('.player__frame');
  dom.playerTitle = byId('player-title');
  dom.playerMeta = byId('player-meta');
  dom.playerDescription = byId('player-description');
  dom.playerComments = byId('player-comments');
  dom.playerBar = byId('player-bar');
  dom.playerEmpty = byId('player-empty');
  dom.playerEmptyText = byId('player-empty-text');
  dom.startQueueBtn = byId('start-queue-btn');
  dom.speed1x = byId('speed-1x');
  dom.speed15x = byId('speed-15x');
  dom.speed2x = byId('speed-2x');
  dom.skipBtn = byId('skip-btn');
  dom.likeBtn = byId('like-btn');
}

function bindEvents() {
  dom.saveClientIdBtn.addEventListener('click', onSaveClientId);
  dom.clientIdInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') onSaveClientId();
  });

  dom.saveCutoffBtn.addEventListener('click', onSaveCutoff);

  dom.signinBtn.addEventListener('click', onSignIn);
  dom.signoutBtn.addEventListener('click', onSignOut);
  dom.refreshBtn.addEventListener('click', onRefresh);
  if (dom.refreshNewBtn) dom.refreshNewBtn.addEventListener('click', onRefreshNew);
  dom.cleanupBtn.addEventListener('click', onCleanup);
  if (dom.hideMarkedBtn) dom.hideMarkedBtn.addEventListener('click', onToggleHideMarked);
  if (dom.scrollSkippedBtn)
    dom.scrollSkippedBtn.addEventListener('click', onScrollToLastSkipped);
  if (dom.scrollPlayingBtn) dom.scrollPlayingBtn.addEventListener('click', onScrollToPlaying);
  if (dom.defaultSpeedBtn) dom.defaultSpeedBtn.addEventListener('click', onCycleDefaultSpeed);
  dom.changeCutoffBtn.addEventListener('click', openCutoffPanel);
  dom.changeClientBtn.addEventListener('click', openSetupPanel);
  if (dom.speed1x) dom.speed1x.addEventListener('click', () => onSpeed(1));
  if (dom.speed15x) dom.speed15x.addEventListener('click', () => onSpeed(1.5));
  if (dom.speed2x) dom.speed2x.addEventListener('click', () => onSpeed(2));
  if (dom.startQueueBtn) dom.startQueueBtn.addEventListener('click', onStartQueue);
  if (dom.skipBtn) dom.skipBtn.addEventListener('click', onSkipNext);
  if (dom.likeBtn) dom.likeBtn.addEventListener('click', onLike);

  comments = initComments({
    container: dom.playerComments,
    authorize: async () => {
      if (!hasSession()) showToast('Authorizing with Google…', { type: 'info' });
      await authorize();
      updateAuthUi(); // a fresh token flips the status label straight away
    },
    onError: handleError,
  });

  document.addEventListener('keydown', onGlobalKeydown);

  // The curtain binds its own wheel handler and keeps its own covering flag; Esc
  // stays here, in onGlobalKeydown, because page-chrome owns no shortcuts. The
  // defaults ('.workspace', <=1080px, cover on wheel-down) are this page's.
  curtain = initCurtain({ node: dom.curtain });

  // Arrow-key card navigation: page-chrome owns the remembered card and the
  // focus moves, this page's keydown table owns the keys. Same call on the stash
  // page, so the two tables cannot drift on it.
  queueFocus = initQueueFocus({
    queueList: dom.queueList,
    queuePane: dom.queuePane,
    playerPane: dom.playerPane,
  });

  // "Skip to queue" lands on the FIRST CARD, not on the <ul>. It is a keyboard
  // gesture, and focus arriving on an invisible container reads as nothing
  // having happened. preventDefault first: the fragment navigation scrolls its
  // target into view on its own, which nudged the queue even when it was already
  // at the top — focusCardAt(0) then lets .row's scroll-margin-top clear the
  // sticky header instead. With an EMPTY queue there is no card to land on, and
  // the <ul> is `hidden` in exactly that state — focusing it is a silent no-op —
  // so the ladder falls to #empty-state, which is what actually occupies the
  // queue region and carries the "caught up" text. focusFirst verifies each
  // candidate really took focus, so the <ul> behind it costs nothing.
  if (dom.skipToQueue) {
    dom.skipToQueue.addEventListener('click', (e) => {
      e.preventDefault();
      if (!(queueFocus && queueFocus.focusCardAt(0))) focusFirst(dom.emptyState, dom.queueList);
    });
  }

  // The pane cycle, IN DOM ORDER — the one place this page's regions are named.
  // DOM order is also VISUAL order: the player pane precedes the queue in the
  // markup, which puts it in the left column when side by side and on top when
  // stacked, so no CSS reorders anything and this array needs no width branch.
  // Only two override the default landing: the queue resumes at the remembered
  // card (letting the scroll follow, unlike every other caller of
  // focusRemembered, since arriving from another pane has no scroll to protect),
  // and the player is focused WHOLE so its description scrolls natively.
  paneNav = initPaneNav({
    panes: [
      { el: dom.topbarNav },
      { el: dom.toolbar },
      { el: dom.playerPane, role: 'player', focus: () => focusFirst(dom.playerPane) },
      { el: dom.queueHeader },
      {
        el: dom.queueList,
        role: 'queue',
        focus: () => (queueFocus ? queueFocus.focusRemembered({ preventScroll: false }) : null),
      },
    ],
  });

  // Clicking the video moves keyboard focus INTO the cross-origin player iframe,
  // which swallows keydown so the app's shortcuts (incl. the Esc curtain) stop
  // firing — page-chrome puts it back where it was on window blur, ring and all.
  // The fallback is for a pre-click element that is gone or will not take focus
  // (a re-render rebuilt the list under the click): a CARD resumes at the
  // remembered card — usually the same videoId, rebuilt — carrying the
  // :focus-visible half of its ring, the pointer mark having died with the old
  // node; anything else stays on <body>, since sending a toolbar user into the
  // queue is no rescue. closest('.row') holds on a detached card: renderQueue
  // empties the <ul>, leaving each old subtree intact. The '\' key's entry into
  // the frame is the one focus the guard leaves alone (its `focusFrame`), and
  // the frame box carries its ring for as long as it holds.
  iframeGuard = bindIframeFocusGuard(getPlayerIframe, {
    fallback: (lost, { focusVisible }) =>
      lost && lost.closest && lost.closest('.row') && queueFocus
        ? queueFocus.focusRemembered({ focusVisible })
        : null,
    frameBox: dom.playerFrame,
    frameClass: 'player__frame--focused',
  });

  // Save the current watch position on hide/unload so a reload can resume.
  window.addEventListener('pagehide', flushProgress);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') flushProgress();
  });

  // Safety net: never let an async failure vanish silently. Any unhandled
  // promise rejection is surfaced to the user via an error toast.
  window.addEventListener('unhandledrejection', (event) => {
    handleError(event.reason);
  });
}

// ---------------------------------------------------------------------------
// Single-tab guard
//
// Two queue tabs writing the same video store would clobber each other (both
// hold the whole record set in memory and write it back). So only one tab of
// index.html may run: the NEWLY-OPENED tab yields, an already-active tab is
// never interrupted. channels.html deliberately stays outside this — it never
// writes video records, so it may be open alongside the queue.
//
// The lock itself is page-chrome.js's requestTabLock(TAB_LOCK) — race-free by
// construction, held for the document's lifetime, and FAILING OPEN (no
// `navigator.locks`, or a request that throws, counts as granted). What belongs
// to this page is WHERE the answer is awaited:
//
// init() fires the request at the very top and awaits the answer right after
// cacheDom(), before it reads the store, restores any setting or binds a single
// handler. Not granted means another queue tab is live: this one puts up the
// same halt as the other fatal storage conditions and returns, having
// touched nothing. The store also stands down (every video API then throws
// DbBlockedError) — belt to the checkpoint's braces.
//
// The decision is made once, at startup: there is no path that supersedes a
// running tab later, so no mid-session halt and nothing to do about the player.
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// First-run routing
// ---------------------------------------------------------------------------

function routeFirstRun() {
  if (!state.clientId) {
    openSetupPanel();
    return;
  }
  if (!state.floor) {
    openCutoffPanel();
    return;
  }
  showMainApp();
}

function openSetupPanel() {
  setVisible(dom.setupPanel, true);
  setVisible(dom.cutoffPanel, false);
  setVisible(dom.appMain, false);
  document.body.classList.remove('app-active'); // onboarding scrolls normally
  if (state.clientId) dom.clientIdInput.value = state.clientId;
  dom.clientIdInput.focus();
}

function openCutoffPanel() {
  setVisible(dom.cutoffPanel, true);
  // This panel sets the FLOOR (start boundary). Seed with the existing floor,
  // else 7 days ago.
  const seed = state.floor || daysAgoIso(7, Date.now());
  dom.cutoffInput.value = isoToLocalInput(seed);
  // Keep the main app visible behind if we already have a floor (this is a
  // "change cutoff" re-open); otherwise hide it.
  if (!state.floor) {
    setVisible(dom.appMain, false);
    setVisible(dom.setupPanel, false);
    document.body.classList.remove('app-active');
  }
  dom.cutoffInput.focus();
}

// ---------------------------------------------------------------------------
// Setup panel handlers
// ---------------------------------------------------------------------------

function onSaveClientId() {
  const value = dom.clientIdInput.value.trim();
  if (!value) {
    showStatus(dom.setupError, 'Please paste your OAuth Client ID.', 'error');
    return;
  }
  // Light sanity check: Web-application client ids look like
  // NNN-xxxx.apps.googleusercontent.com
  if (!/\.apps\.googleusercontent\.com$/.test(value)) {
    showStatus(
      dom.setupError,
      'That does not look like a Web-application Client ID (it should end in ".apps.googleusercontent.com"). Saving anyway.',
      'error'
    );
  } else {
    hideStatus(dom.setupError);
  }
  setClientId(value);
  state.clientId = value;
  setVisible(dom.setupPanel, false);

  if (!state.floor) {
    openCutoffPanel();
  } else {
    showMainApp();
  }
}

function onSaveCutoff() {
  const raw = dom.cutoffInput.value;
  let floor;
  if (!raw) {
    // Fall back to 7 days ago if the user cleared it.
    floor = daysAgoIso(7, Date.now());
  } else {
    // datetime-local yields local wall-clock; convert to ISO (UTC).
    const d = new Date(raw);
    floor = Number.isNaN(d.getTime()) ? daysAgoIso(7, Date.now()) : d.toISOString();
  }
  state.floor = floor;
  setStartCutoff(floor);
  // Derive + persist the live cutoff marker from the present records.
  state.cutoff = computeCutoff(state.records, state.floor);
  setCutoff(state.cutoff);
  setVisible(dom.cutoffPanel, false);

  // Re-derive the render list against the (possibly) new floor and re-render.
  recompute();
  showMainApp();
}

// ---------------------------------------------------------------------------
// Main app
// ---------------------------------------------------------------------------

function showMainApp() {
  setVisible(dom.setupPanel, false);
  setVisible(dom.cutoffPanel, false);
  setVisible(dom.appMain, true);
  document.body.classList.add('app-active'); // two-pane full-height layout
  ensurePlayer();
  updateAuthUi();
  recompute();
}

function updateAuthUi() {
  // Auth state DISPLAYS here; it no longer GATES anything. The status label and
  // the sign in/out pair derive from hasSession() (an active authorized session,
  // not live-token validity: a token silently expires ~1h in while the session
  // stays alive, and the next API call refreshes it on demand). The three
  // API-backed controls — Fetch new, Refresh all and Like — are deliberately
  // NOT gated on it: clicking one authorizes on demand (ensureAuthorized) and
  // then does the work, in a single gesture, so a signed-out user never has to
  // click twice. Their own non-auth reasons to be disabled stay: an in-flight
  // refresh for the pair, and (in updateLikeButton) a video actually playing.
  const signed = hasSession();
  dom.authStatus.textContent = signed ? 'Signed in' : 'Not signed in';
  dom.authStatus.classList.toggle('is-signed-in', signed);
  // The pair SWAPS: one hides as the other appears, so whichever is going away
  // would drop focus to <body>. Note it before the swap and place it after —
  // focus() on a still-hidden element is a no-op. Self-limiting: on every other
  // call the outgoing button is already hidden and cannot be holding focus.
  const outgoing = signed ? dom.signinBtn : dom.signoutBtn;
  const incoming = signed ? dom.signoutBtn : dom.signinBtn;
  const takesFocus = document.activeElement === outgoing;
  setVisible(dom.signinBtn, !signed);
  setVisible(dom.signoutBtn, signed);
  if (takesFocus) focusFirst(incoming);
  // aria-disabled, never the `disabled` property: a refresh runs for seconds and
  // the click that started it came from one of these buttons, so disabling would
  // drop the user's focus to <body> for the duration. runRefresh's own
  // `if (state.refreshing) return` is the re-entry guard.
  dom.refreshBtn.setAttribute('aria-disabled', String(state.refreshing));
  if (dom.refreshNewBtn) dom.refreshNewBtn.setAttribute('aria-disabled', String(state.refreshing));
  updateCleanupUi();
  updateLikeButton();
}

/**
 * This page's one authorization gesture: ensureAuthorized under the reconsent
 * rule. Once handleError has flagged a rejected FRESH token, the next
 * authorization from ANY control — Sign in, either refresh, Like — is a
 * consent one (a new grant), and success clears the flag; without it every
 * on-demand control would mint prompt: '' from the bad grant and re-toast the
 * same message. Still one popup per gesture: the flag is only ever set after
 * the router clearToken()ed, so the consent request is the gesture's first.
 * Like's in-gesture retry is the one caller that bypasses this (the router has
 * not run yet there) and clears the flag itself on success.
 * @param {{forceNew?: boolean}} [opts]
 * @returns {Promise<string>} the access token
 */
async function authorize(opts = {}) {
  const token = await ensureAuthorized(state.clientId, { ...opts, consent: state.reconsent });
  state.reconsent = false;
  return token;
}

/**
 * The explicit Sign in button. It is no longer a PREREQUISITE for anything —
 * Fetch new / Refresh all / Like each authorize on demand — but it stays as the
 * way to authorize deliberately (and it is the only thing that reveals Sign
 * out). Signing in still fetches nothing: it only updates auth/UI state.
 */
async function onSignIn() {
  try {
    showProgress('Opening Google sign-in…');
    // forceNew: there is no session to reuse — go straight to GIS.
    await authorize({ forceNew: true });
  } catch (err) {
    handleError(err);
  } finally {
    // In the finally, so a cancelled/failed sign-in cannot strand the toast.
    hideProgress();
    updateAuthUi();
  }
}

async function onSignOut() {
  await revoke();
  updateAuthUi();
  showToast('Signed out.', { type: 'info' });
}

// ---------------------------------------------------------------------------
// Refresh (fetch newer)
// ---------------------------------------------------------------------------

/**
 * "Refresh all" (full): the per-channel lower bound is the FLOOR, so every
 * channel is paged down to the floor (the full back-catalog since the cutoff),
 * and the run MIRRORS the subscriptions from there — see runRefresh's `mirror`.
 */
async function onRefresh() {
  return runRefresh(state.floor, { mirror: true });
}

/**
 * "Refresh new" (incremental): the per-channel lower bound is the newest stored
 * publishedAt minus a lag buffer (clamped to the floor), so each channel is
 * usually paged just one page — only genuinely newer uploads are pulled. On the
 * first-ever run (no records) the bound is the floor, i.e. a full refresh.
 * KNOWN LIMITATION: back-catalog of channels subscribed since the last full
 * refresh (older than the bound) is NOT pulled — use "Refresh all" for that.
 */
async function onRefreshNew() {
  const bound = incrementalSince(state.records, state.floor, INCREMENTAL_REFRESH_BUFFER_MS);
  return runRefresh(bound, { mirror: false });
}

/**
 * Shared refresh pipeline. `bound` is the per-channel lower bound passed to the
 * uploads fetch, and `mode.mirror` the ONLY other thing that differs between
 * the two buttons — passed explicitly, never inferred from the bound.
 *
 * "Refresh all" MIRRORS the subscriptions from the floor onward: the videos of
 * every channel it will not fetch — unsubscribed or ignored — are deleted
 * first, then each fetched channel's stored window is brought to what came back
 * (matches refreshed, new ones inserted; see reconcileChannel) with the
 * channel's preferred speed filled across its whole set, and what did NOT come
 * back is only a removal candidate, deleted after the loop once videos.list
 * confirms it gone (dropVerifiedMissing). "Fetch new" only adds and updates —
 * never deletes — and speeds only what it inserted. Everything else — auth,
 * subscriptions + avatars, the per-channel paging, cleanup, the channel prune,
 * the details backfill, the progress toast and the summary — is identical.
 *
 * Each channel's result is APPLIED AND WRITTEN as soon as it arrives — just the
 * records it changed, never the whole set — and nothing is RENDERED until the
 * end: one place-keeping render after the details backfill, or on the way out
 * of a failed run when something was written. So a run cut short by quota,
 * auth or the network keeps every channel that completed and loses only the
 * failing channel's pages — and deletes none of the candidates, which exist
 * only in this run's memory. The user may be watching and marking
 * while it runs: every step reads state.records LIVE and hands untouched
 * records back by identity, so a mark or a position written mid-run rides into
 * the next write instead of being undone by it; a record a step deletes is a
 * silent no-op to any action that then looks for it, as with cleanup(); and
 * state.visible is re-derived per step, so auto-advance never picks one.
 *
 * Signed out is not a special case: the run AUTHORIZES ON DEMAND as its first
 * step (inside the click, so the GIS popup is not blocked) and then keeps going,
 * so one click fetches. `state.refreshing` is raised BEFORE that await — it is
 * what stops a second click (either button, or the keyboard) from stacking a
 * second token request, which auth.js rejects outright while one is in flight.
 * @param {string|null} bound ISO lower bound for the per-channel uploads fetch
 * @param {{mirror:boolean}} mode true for "Refresh all" (see above)
 */
async function runRefresh(bound, { mirror }) {
  if (state.refreshing) return;
  state.refreshing = true;
  // Kept alongside updateAuthUi's pair: nothing calls that on the way IN.
  dom.refreshBtn.setAttribute('aria-disabled', 'true');
  if (dom.refreshNewBtn) dom.refreshNewBtn.setAttribute('aria-disabled', 'true');
  hideProgress();

  // Whether any step has written the store yet — what a failed run renders on.
  let dirty = false;
  try {
    // Silent when a token is already live; falls back to the consent prompt.
    if (!hasSession()) showProgress('Authorizing with Google…');
    await authorize();
    updateAuthUi(); // a fresh token flips the status label straight away

    showProgress('Loading your subscriptions…');
    const subs = await getSubscriptions();

    if (subs.length === 0) {
      showToast('No subscriptions found on this account.', { type: 'info' });
      state.refreshing = false;
      updateAuthUi();
      return;
    }

    // Zero extra quota: subscriptions.list already returned each subscribed
    // channel's avatar in snippet.thumbnails. Capture + persist the channel map.
    updateChannelsFromSubs(subs);

    // Per-channel prefs (channels.html) are read FRESH each refresh — never
    // cached at startup — so edits made in a Channels tab apply to this fetch.
    const prefs = loadChannelPrefs();

    // Ignored count precomputed so the progress counter runs contiguously over
    // the channels actually fetched (never jumping across ignored ones).
    const ignored = subs.filter((s) => isChannelIgnored(prefs, s.channelId)).length;
    const fetchTotal = subs.length - ignored;

    // "Refresh all" only: the videos of the channels this run will NOT fetch —
    // unsubscribed or ignored — go first. `subs` is complete here
    // (getSubscriptions pages fully or throws), it costs no network, and ahead
    // of the loop no channel's failure can skip it.
    const swept = mirror ? await dropUnmirroredVideos(subs, prefs) : 0;
    if (swept > 0) dirty = true;

    // Per-channel uploads are paged only until they reach `bound` (floor for a
    // full refresh, newest-minus-buffer for an incremental one).
    let skipped = 0;
    let fetched = 0;
    let fetchedItems = 0;
    // Removal candidates across every channel, verified in ONE batch after the
    // loop rather than per channel.
    const candidates = new Set();
    for (const sub of subs) {
      // Ignored channels are skipped entirely — no uploads request at all (also
      // saves quota). "Refresh all" swept their records above; "Fetch new"
      // leaves them.
      if (isChannelIgnored(prefs, sub.channelId)) continue;
      fetched++;
      // Updates the SINGLE progress toast in place (no new toast per tick).
      showProgress(`Fetching channel ${fetched} of ${fetchTotal}: ${sub.channelTitle}`);
      let vids;
      try {
        vids = await getChannelVideosSince(sub.channelId, bound, sub.channelTitle);
      } catch (err) {
        if (err instanceof ApiError && err.kind === 'notfound') {
          // Deleted/hidden channel: skip without aborting the whole refresh. Its
          // records are untouched — an error is not an empty window.
          skipped++;
          continue;
        }
        // quota/auth/network/http: abort and report. Every channel before this
        // one is already written; only this one's pages are lost.
        throw err;
      }
      fetchedItems += vids.length;

      // ONE synchronous step from the LIVE records to the assignment — no await
      // between, nothing computed from an earlier snapshot — so a card the user
      // marked while this channel was fetching keeps its mark.
      const result = reconcileChannel(state.records, sub.channelId, vids, bound, {
        reportMissing: mirror,
        sweepSpeeds: mirror,
        prefs,
      });
      for (const id of result.missingIds) candidates.add(id);
      if (result.records === state.records) continue; // nothing to write
      dirty = true;
      await commitRecords(result.records, result);
    }

    // Ahead of cleanup, the prune (which counts stored records) and the
    // backfill (which would spend quota on a record about to go).
    const gone = await dropVerifiedMissing(candidates);
    if (gone > 0) dirty = true;

    // SYNC is a CLEANUP site: with the set brought up to date, recompute the
    // marker, delete the handled prefix, and advance the floor.
    await cleanup();

    // Silent housekeeping, run on the FINAL record set of this refresh, so a
    // channel whose last video was just deleted drops in the same pass. Only
    // reachable past the non-empty-subs early return, so `subs` always
    // describes a real subscriptions fetch.
    pruneStaleChannels(subs);

    // Duration, shape, embeddability and premiere/stream times are not in
    // playlistItems: batch videos.list (<=50 ids/call, 1 unit each; extra parts
    // are 0 extra quota) for the surviving visible videos that need them (see
    // backfillDetails). Then THE render — the
    // only one of the run — keeping the user's place: nobody asked for it, and
    // a bare render() would yank them to the top and drop focus to <body>.
    showProgress('Fetching video details…');
    await backfillDetails();
    rerenderKeepingPlace(recompute);

    const parts = [`Refreshed. ${fetchedItems} item(s) fetched.`];
    if (skipped > 0) parts.push(`${skipped} channel(s) skipped (deleted/unavailable).`);
    if (ignored > 0) parts.push(`${ignored} channel(s) ignored.`);
    if (swept > 0) {
      parts.push(`${swept} video(s) from unsubscribed or ignored channels removed.`);
    }
    if (gone > 0) parts.push(`${gone} video(s) no longer on their channel removed.`);
    showToast(parts.join(' '), { type: 'success' });
  } catch (err) {
    // The channels that completed are written: show them before reporting.
    if (dirty) rerenderKeepingPlace(recompute);
    handleError(err);
  } finally {
    // Always dismiss the progress toast when a refresh ends (success/error/early).
    hideProgress();
    state.refreshing = false;
    updateAuthUi();
  }
}

/**
 * "Refresh all"'s sweep of the channels it does not mirror: delete every stored
 * video of a channel absent from `subs` or ignored in `prefs`, whatever its
 * state. The selection is the pure `unmirroredVideoIds`, which carries the same
 * guard as `pruneChannels`: an empty or malformed `subs` deletes nothing, an
 * empty subscriptions list reading as a failed fetch. The stash is not touched:
 * nothing there is fetched by subscription.
 * @param {Array<{channelId:string}>} subs the freshly-fetched subscriptions
 * @param {Record<string,{ignored?:boolean,speed?:number}>} prefs per-channel prefs
 * @returns {Promise<number>} how many videos went, for the summary toast
 */
async function dropUnmirroredVideos(subs, prefs) {
  const ids = unmirroredVideoIds(state.records, subs, prefs);
  if (ids.length > 0) await removeVideos(ids);
  return ids.length;
}

/**
 * "Refresh all"'s deletion of what the uploads walk did not return: ONE batched
 * videos.list over every channel's candidates (reconcileChannel's missingIds),
 * then one commitRecords deleting only those the API did not return — deleted
 * or private; an unlisted video comes back and stays. The walk stops at the
 * first item at or below the bound while the window is judged on each video's
 * own publishedAt, so "not returned" alone would delete a premiere filed below
 * the stopping point, its watch position with it. The lookup is therefore a
 * precondition, not an enhancement: if it throws, nothing is deleted and the
 * error propagates to the run's error path — an absent answer is not proof of
 * deletion. The result is applied to the LIVE records after the await
 * (dropUnverified), so a mark made during the lookup rides along and a record
 * already gone is a no-op.
 * @param {Set<string>} candidates videoIds reported missing by the reconciles
 * @returns {Promise<number>} how many videos went, for the summary toast
 */
async function dropVerifiedMissing(candidates) {
  if (candidates.size === 0) return 0;
  showProgress('Checking videos missing from their channel…');
  const found = await getVideoDetails([...candidates]);
  const result = dropUnverified(state.records, candidates, found);
  if (result.removedIds.length > 0) await commitRecords(result.records, result);
  return result.removedIds.length;
}

/**
 * Forget channels you are no longer subscribed to, so `yqa_channels` and
 * `yqa_channel_prefs` stop growing forever. The condition is the pure
 * `pruneChannels`: gone from `subs` AND no stored record left (a channel with
 * videos still queued keeps its entry — the cards need its avatar/title — and
 * drops on a later refresh once they drain; "Refresh all" has just drained it,
 * so there the two land together). It sweeps both maps, so an orphan prefs
 * entry with no channels entry goes the same way. Prefs are re-read FRESH
 * here rather than reusing the refresh's snapshot: a Channels tab may have
 * edited them mid-run. Silent — no toast; and each map is written only if it
 * changed, since a prune can touch just one of the two.
 * @param {Array<{channelId:string}>} subs the freshly-fetched subscriptions
 */
function pruneStaleChannels(subs) {
  const channels = state.channels;
  const prefs = loadChannelPrefs();
  const pruned = pruneChannels(channels, prefs, subs, state.records);
  if (pruned.removed.length === 0) return;
  if (pruned.channels !== channels) {
    state.channels = pruned.channels;
    saveChannels(state.channels);
  }
  if (pruned.prefs !== prefs) saveChannelPrefs(pruned.prefs);
}

/**
 * Merge the channel avatar/title map from a subscriptions fetch and persist it.
 * Zero extra quota — the avatars ride along in subscriptions.list snippets.
 * @param {Array<{channelId:string,channelTitle:string,avatarUrl:string}>} subs
 */
function updateChannelsFromSubs(subs) {
  let changed = false;
  for (const s of subs) {
    if (!s.channelId) continue;
    const prev = state.channels[s.channelId];
    const title = s.channelTitle || (prev && prev.title) || '';
    const avatarUrl = s.avatarUrl || (prev && prev.avatarUrl) || '';
    if (!prev || prev.title !== title || prev.avatarUrl !== avatarUrl) {
      state.channels[s.channelId] = { title, avatarUrl };
      changed = true;
    }
  }
  if (changed) saveChannels(state.channels);
}

/**
 * Fill in the videos.list details for currently-visible videos that need them
 * (needsDetails: a field missing — newly fetched or older — or still upcoming /
 * live, which is re-checked on EVERY refresh so a reschedule or the actual start
 * lands), via a batched videos.list. These are enhancements (badges, playability,
 * the premiere sort time), so failures are swallowed — a refresh is never failed
 * over them. The one exception is a fatal DB condition, which is reported (see
 * reportIfFatalDb). A changed start time reorders the list and can move the
 * cutoff, so the marker is recomputed; the caller renders.
 */
async function backfillDetails() {
  const missing = computeVisible(state.records, state.floor)
    .filter(needsDetails)
    .map((r) => r.videoId);
  if (missing.length === 0) return;
  try {
    const details = await getVideoDetails(missing);
    if (details.size === 0) return;
    for (const r of state.records) {
      const d = details.get(r.videoId);
      if (!d) continue;
      if (typeof d.durationSeconds === 'number') r.durationSeconds = d.durationSeconds;
      if (typeof d.embeddable === 'boolean') r.embeddable = d.embeddable;
      if (typeof d.description === 'string') r.description = d.description;
      r.aspectRatio = d.aspectRatio; // null included: it marks the shape as asked for
      r.liveBroadcastContent = d.liveBroadcastContent;
      // Set or cleared outright: the API is the authority on both times.
      for (const f of ['scheduledStartTime', 'actualStartTime']) {
        if (d[f]) r[f] = d[f];
        else delete r[f];
      }
    }
    await putVideos(state.records);
    refreshMarkerAndStats();
  } catch (err) {
    // Enhancements only; never fail a refresh over them — but a fatal DB state
    // (blocked by another tab) still has to surface instead of vanishing here.
    reportIfFatalDb(err);
  }
}

// ---------------------------------------------------------------------------
// Marking actions + cutoff advancement + pruning
// ---------------------------------------------------------------------------

/**
 * Set a video's state to `nextState` as given — this NEVER toggles. Updates the
 * record + card optimistically, then persists, reverting everything on failure.
 * @param {string} videoId
 * @param {string} nextState
 * @param {{advanceFocus?: boolean}} [opts]
 */
async function setVideoState(videoId, nextState, opts = {}) {
  const rec = state.records.find((r) => r.videoId === videoId);
  if (!rec) return;

  const prevState = rec.state;
  const card = findCard(videoId);

  // Optimistic, SYNCHRONOUS UI update: set the state, grey just this one card in
  // place, refresh the header counts, and (for keyboard marks) advance focus to
  // the next card BEFORE awaiting the persist. Nothing is recomputed, reordered,
  // or pruned, so the list stays perfectly stable across rapid Skip succession.
  rec.state = nextState;
  applyHandledDelta(prevState, nextState);

  // When "hide handled" is ON and this video just became marked, REMOVE only its
  // card (lightweight — no scroll jump), carrying the walk cursor and, when the
  // card held focus, focus itself to the next (or previous) card. Only emptying
  // the window re-renders. Otherwise keep the grey-in-place behaviour: marked
  // videos stay visible/greyed until CLEANUP, and toggling off un-marks them.
  const removedCard = state.hideMarked && nextState !== STATE_NEW && !!card;
  if (removedCard) {
    const rows = Array.from(dom.queueList.querySelectorAll('.row'));
    const i = rows.indexOf(card);
    const neighbour = i >= 0 ? rows[i + 1] || rows[i - 1] || null : null;
    // WHETHER THE CARD HOLDS FOCUS, not who asked for the removal. Read BEFORE
    // remove(), which drops focus to <body> synchronously. The old gate was
    // opts.advanceFocus, which only the x/t KEYS pass — so the menu's "Add to
    // stash", a mouse click on Skip and auto-advance on ENDED each removed the
    // card the user was standing in and left them on <body>.
    const takesFocus = card.contains(document.activeElement);
    // One rendered card means the whole filtered view is about to be empty: the
    // rendered count is min(QUEUE_DISPLAY_LIMIT, viewList.length).
    const emptied = rows.length === 1;
    card.remove();
    // Unconditional, not gated on focus: after an ENDED auto-advance from
    // <body> the walk should resume beside the card that left, not at card 1.
    if (neighbour && queueFocus) queueFocus.rememberCard(neighbour.dataset.videoId);
    // The only thing that draws the empty state, disables "Jump to last skipped"
    // and re-windows the next QUEUE_DISPLAY_LIMIT records — without it, emptying
    // the window leaves a permanently blank pane with live controls over it.
    if (emptied) render();
    if (opts.advanceFocus || takesFocus) {
      if (neighbour) focusByGesture(neighbour);
      // Nothing left to stand on. #hide-marked-btn is the honest landing: a live
      // control one press from bringing the hidden cards back, and the only
      // affordance the empty pane still has. Mirrors onCleanup on the stash.
      else if (!(queueFocus && queueFocus.focusCardAt(0)) && dom.hideMarkedBtn) {
        focusByGesture(dom.hideMarkedBtn);
      }
    }
  } else if (card) {
    setCardState(card, nextState);
    if (opts.advanceFocus) {
      const next = nextRowAfter(card);
      if (next) focusByGesture(next);
    }
  }
  // This optimistic path skips render(), so re-evaluate the playback controls
  // directly: skipping the playing video with Hide-skipped ON removes its card
  // above, leaving nothing to scroll to, and marking/un-marking changes whether
  // the empty player still has anything to start.
  updatePlayingControls();
  // Recompute the live cutoff marker (persist if it moved) + refresh the header
  // counts / Cleanup button. No data re-render/deletion here.
  refreshMarkerAndStats();

  try {
    await putVideo(rec);
  } catch (err) {
    // Persistence failed: revert the optimistic changes so memory matches store.
    rec.state = prevState;
    applyHandledDelta(nextState, prevState);
    if (removedCard) {
      // The card was removed; rebuild the (windowed) view to restore it. Through
      // the anchor so the restore does not also throw the user's place away —
      // a bare render() drops focus to <body>, the same defect as the toggle.
      rerenderKeepingPlace();
    } else if (card) {
      setCardState(card, prevState);
    }
    refreshMarkerAndStats();
    handleError(err);
  }
}

/**
 * Skip button / x key. Toggle semantics: marking a card that is ALREADY handled
 * (any non-'new' state) reverts it to 'new' in one press, so a mis-skip can be
 * corrected straight from the still-usable button (or with the x key). Auto-mark
 * when a video ENDS calls setVideoState directly instead, so a just-finished
 * video is never toggled back to 'new'.
 * @param {string} videoId
 * @param {{advanceFocus?: boolean}} [opts]
 */
function toggleSkip(videoId, opts = {}) {
  const rec = state.records.find((r) => r.videoId === videoId);
  if (!rec) return;
  const next = rec.state !== STATE_NEW ? STATE_NEW : STATE_SKIPPED;
  return setVideoState(videoId, next, opts);
}

/**
 * "Add to stash" from a card's menu: copy this video into the STASH object
 * store, then mark the source card skipped so this queue moves past it.
 *
 * NO API call and no ensureAuthorized: the record we already hold is complete —
 * that lookup is only what the stash page's paste-a-link flow has to do — and
 * the avatar comes free from state.channels, the map THIS page owns. The copy
 * carries its own channelAvatarUrl for the same reason a hand-added one does:
 * the stash must not depend on a map a later prune could empty.
 *
 * ORDER matters, exactly as it does for Like: the durable stash write happens
 * BEFORE the mark, so a failed write leaves the card untouched and there is
 * nothing to revert.
 *
 * An ALREADY-STASHED video keeps its place and its addedAt over there whatever
 * happens here, but "already stashed" is no longer the same as "nothing to do":
 * addToStash un-marks a duplicate that was marked Remove, and takes this card's
 * preferredSpeed if it has one (see its contract). So the write is skipped only
 * when it reports nothing changed — and the toast says which of the two it was,
 * because "already in your stash" alone would hide a re-add that revived it.
 * Either way the source card IS still marked here: "it lives in the stash now"
 * is true in all three cases.
 * @param {string} videoId
 * @param {object} [opts]
 * @param {boolean} [opts.advanceFocus] walk the cursor to the next card, as the
 *        `t` key wants and the menu item does not (a mouse user's focus is in
 *        the menu, not on a card). Handled HERE rather than forwarded to
 *        setVideoState, so it happens before the awaits rather than after.
 */
async function addCardToStash(videoId, opts = {}) {
  const rec = state.records.find((r) => r.videoId === videoId);
  if (!rec) return;

  // FOCUS MOVES FIRST, before the two IndexedDB round trips below. Until it
  // leaves this card the next `t` resolves to the SAME card (focusedCardIndex
  // walks up from activeElement), so a fast double-press re-stashes one card
  // instead of walking the queue. The MARK still waits for the write — only the
  // cursor is early, and the catch below puts it back.
  const advancingFrom = opts.advanceFocus ? findCard(videoId) : null;
  if (advancingFrom) {
    const next = nextRowAfter(advancingFrom);
    if (next) focusByGesture(next);
  }

  try {
    // The poll writes only every 5s, so the PLAYING card's stored position can
    // be that stale — flush it before the spread below copies it. Safe in any
    // player state: player.js captures nothing from a load that has not reached
    // PLAYING, so an unready, loading or errored player cannot write a 0 here.
    flushProgress();
    const incoming = { ...rec };
    const known = state.channels[rec.channelId];
    // Omit the key entirely when we have no avatar — never an explicit
    // undefined/null, which stashChannelInfo would have to special-case.
    if (known && known.avatarUrl) incoming.channelAvatarUrl = known.avatarUrl;

    const stash = await getAllStashVideos();
    // Channel prefs read FRESH at the call site, as everywhere else, so a speed
    // set in a Channels tab applies without reloading this page.
    const { added, changed, record } = addToStash(stash, incoming, {
      addedAt: new Date().toISOString(),
      prefs: loadChannelPrefs(),
    });
    if (changed) {
      // An arrival, or a duplicate addToStash revived / re-speeded — either way
      // there is something to persist. That write posts the stash's cross-tab
      // signal from inside store.js, so an open Stash tab shows it without a
      // reload, an UPDATE included: that tab takes fresh content for every
      // record it is not itself mid-write on. This page subscribes to NOTHING in
      // return, and should not start: it holds no stash state — the list it
      // merges into is re-read fresh, above, on every single add — so a signal
      // would have nothing here to update.
      await putStashVideo(record);
      showToast(
        added
          ? `Added “${record.title}” to your stash.`
          : 'That video is already in your stash — updated it.',
        { type: 'success' }
      );
    } else {
      showToast('That video is already in your stash.', { type: 'info' });
    }
  } catch (err) {
    // Nothing has been marked yet, so there is nothing to revert — except the
    // cursor, which moved above: put it back, so "a failed write leaves the card
    // untouched" holds for the keyboard too.
    if (advancingFrom && advancingFrom.isConnected) focusByGesture(advancingFrom);
    // Route it through this page's one error router, which raises the halt
    // screen for a fatal DB state and toasts everything else.
    handleError(err);
    return;
  }

  // Both paths land here: the video is in the stash, so this queue is done with
  // it. setVideoState (never toggleSkip) — a mark, not a toggle. No advanceFocus:
  // the cursor already left, above. With Hide-skipped ON the removal arm then
  // sees a card that no longer holds focus and correctly leaves focus alone.
  await setVideoState(videoId, STATE_SKIPPED);
}

/**
 * Keep the "handled this session" tally consistent across marks and toggles:
 * +1 when a 'new' video becomes handled, -1 when a handled video reverts to
 * 'new', 0 when switching between two handled states.
 */
function applyHandledDelta(fromState, toState) {
  if (fromState === STATE_NEW && toState !== STATE_NEW) {
    state.handledThisSession += 1;
  } else if (fromState !== STATE_NEW && toState === STATE_NEW) {
    state.handledThisSession = Math.max(0, state.handledThisSession - 1);
  }
}

/**
 * The page's ONE write-back of a changed record set: adopt `records` as the live
 * set, re-derive the lists, react if the PLAYING record went, then persist
 * exactly the difference — `removedIds` deleted, `changed` put. Its deleting
 * callers are removeVideos() (cleanup and the unmirrored sweep) and
 * dropVerifiedMissing — nothing else on this page deletes a video; runRefresh's
 * per-channel reconcile writes through it too, but only puts. It
 * does NOT render: callers recompute()/render afterwards.
 * @param {Array<object>} records the new live set
 * @param {{removedIds?:Array<string>,changed?:Array<object>}} diff what to persist
 */
async function commitRecords(records, { removedIds = [], changed = [] }) {
  state.records = records;
  deriveLists();
  // The deleted set can include the PLAYING record — its card goes, but
  // state.playing still names it, so the bar stays up and the video plays on
  // behind it.
  if (state.playing && !playingRecord()) showPlayerEmpty(true);
  if (removedIds.length > 0) await deleteVideos(removedIds);
  if (changed.length > 0) await putVideos(changed);
}

/**
 * Drop `ids` from memory, then from the store — through commitRecords.
 * @param {Array<string>} ids videoIds to delete; non-empty
 */
async function removeVideos(ids) {
  const idSet = new Set(ids);
  await commitRecords(
    state.records.filter((r) => !idSet.has(r.videoId)),
    { removedIds: ids }
  );
}

/**
 * CLEANUP — the ONLY place the FLOOR advances on its own. Recompute the live
 * cutoff marker, delete every present video with sortTime <= cutoff, advance
 * the floor to the cutoff, and persist both. Runs in exactly three places: page
 * load (init), sync-with-YouTube, and the Cleanup button. It does NOT render —
 * callers recompute()/render afterwards.
 */
async function cleanup() {
  const cutoff = computeCutoff(state.records, state.floor);

  const toClean = videosToClean(state.records, cutoff);
  if (toClean.length > 0) await removeVideos(toClean.map((r) => r.videoId));

  // The floor advances to the deletion boundary; persist it.
  if (cutoff && cutoff !== state.floor) {
    state.floor = cutoff;
    setStartCutoff(cutoff);
  }

  // With the handled prefix gone, recompute + persist the marker (now == floor).
  state.cutoff = computeCutoff(state.records, state.floor);
  setCutoff(state.cutoff);
}

/**
 * Cleanup button handler: run CLEANUP() then re-render. The only user-triggered
 * deletion of handled videos. Two things have to be put back by hand afterwards.
 *
 * The re-render rebuilds the <ul>, so the pane's scrollTop clamps to 0 and a
 * user reading the middle of a long queue is dumped at the top of it — measured
 * at 5693px of jump. renderKeepingAnchor puts the place back; the deleted
 * records being a contiguous PREFIX is what the delta absorbs, and the anchor
 * only needs a stand-in when the user was standing inside that prefix.
 *
 * And the button disables itself at 0, which would drop focus to <body>: it
 * goes to the card the walk resumes at — the same one the scroll was just
 * anchored on, so the two cannot disagree — else #hide-marked-btn, the same
 * honest landing setVideoState picks and the one header control never disabled.
 * The twin of stash-page.js's onCleanup.
 */
async function onCleanup() {
  if (state.refreshing) return;
  // Read BEFORE the trim: recompute() -> updateStats() -> updateCleanupUi()
  // disables this button at 0, and a disabled control drops focus to <body>.
  // Only THIS BUTTON's focus is our problem here — focus that was in the list is
  // put back by the re-render below, which is the half that used to be missed.
  const takesFocus = dom.cleanupBtn.contains(document.activeElement);
  try {
    await cleanup();
    rerenderKeepingPlace(recompute);
    showToast('Cleaned up handled videos.', { type: 'success' });
    if (takesFocus && !(queueFocus && queueFocus.focusRemembered())) {
      focusFirst(dom.hideMarkedBtn);
    }
  } catch (err) {
    handleError(err);
  }
}

// ---------------------------------------------------------------------------
// Queue DOM helpers (operate on the stable, in-place list)
// ---------------------------------------------------------------------------

/**
 * Find the rendered card (<li class="row">) for a videoId via its data attribute.
 * @param {string} videoId
 * @returns {HTMLElement|null}
 */
function findCard(videoId) {
  for (const row of dom.queueList.querySelectorAll('.row')) {
    if (row.dataset.videoId === videoId) return row;
  }
  return null;
}

/**
 * The next card after `card` in queue/DOM order, for post-mark focus advance.
 * Returns `card` itself when it is the last one (keep focus put), or null.
 * @param {HTMLElement} card
 * @returns {HTMLElement|null}
 */
function nextRowAfter(card) {
  if (!card) return null;
  const rows = Array.from(dom.queueList.querySelectorAll('.row'));
  const i = rows.indexOf(card);
  if (i === -1) return null;
  return i < rows.length - 1 ? rows[i + 1] : card;
}

// ---------------------------------------------------------------------------
// On-page player (right pane): play, auto-advance + auto-mark, speed
// ---------------------------------------------------------------------------

/** Create the YT.Player once, on first entry to the main app. */
function ensurePlayer() {
  if (state.playerInited) return;
  state.playerInited = true;
  initPlayer({
    mountId: 'player-mount',
    onEnded: onPlayerEnded,
    onReady: () => updateSpeedButtons(),
    onProgress: onPlayerProgress,
  });
  updateSpeedButtons();
}

/**
 * Play a video in the embedded right-pane player. Non-embeddable videos can't be
 * framed, so fall back to opening them on YouTube with a brief notice.
 * @param {string} videoId
 */
function playVideo(videoId) {
  const rec = state.records.find((r) => r.videoId === videoId);
  if (!rec) return;
  if (rec.embeddable === false) {
    openOnYouTube(videoId);
    showToast('That video can’t be embedded — opened it on YouTube.', { type: 'info' });
    return;
  }
  ensurePlayer();
  state.playing = videoId;
  // Apply the EFFECTIVE speed before loading — via onSpeed, so the player +
  // speed-button highlight + the persisted global speed all update and carry
  // forward. Priority: this video's preferredSpeed, else the user's default-speed
  // setting, else the current speed (retain the previous video's speed).
  onSpeed(effectiveSpeed(rec.preferredSpeed, state.defaultSpeed, state.speed));
  // Resume from the saved position when it's a meaningful mid-point, else start 0.
  const start = resumeStart(rec.positionSeconds, rec.durationSeconds);
  playerLoad(videoId, start);
  setPlayerNowPlaying(rec);
  markPlayingCard(videoId);
  updatePlayingControls(); // now playing -> enable the "scroll to playing" jump
  updateLikeButton(); // from the record's local `liked` flag (no fetch)
}

/**
 * "Start the queue" button in the empty player: play the FIRST still-'new',
 * embeddable video of the render list (oldest first) through the SAME playVideo()
 * path a card's Play button uses. The button is hidden whenever firstPlayable()
 * finds nothing, so the null branch is only a guard against a stale click (the
 * list can change between paint and click) — it just re-syncs the button.
 */
function onStartQueue() {
  const first = firstPlayable(state.visible, Date.now());
  if (!first) {
    updatePlayingControls(); // nothing to play after all: hide the stale button
    return;
  }
  // This button is HIDDEN the moment playback starts (playVideo ->
  // updatePlayingControls), so hand its focus off first. The card of the video
  // just started, matching a card's own Play button, which leaves focus in the
  // queue and keeps the arrow walk alive; the player pane when that card is not
  // rendered (outside the window, or filtered out).
  const takesFocus = dom.startQueueBtn.contains(document.activeElement);
  playVideo(first.videoId);
  if (takesFocus) focusFirst(findCard(first.videoId), dom.playerPane);
}

function openOnYouTube(videoId) {
  const url = 'https://www.youtube.com/watch?v=' + encodeURIComponent(videoId);
  window.open(url, '_blank', 'noopener');
}

/**
 * Fired when the current video ENDS: reset its saved position so a finished
 * video won't resume at its very end, then mark it and advance (markAndAdvance).
 * @param {string} endedId
 */
function onPlayerEnded(endedId) {
  if (!endedId) return;
  const rec = state.records.find((r) => r.videoId === endedId);
  if (rec) rec.positionSeconds = 0;
  markAndAdvance(endedId);
}

/**
 * Mark `videoId` 'skipped' via the EXISTING setVideoState path (set, never
 * toggle), so the cutoff marker + greying + persistence all update; then
 * auto-play the NEXT eligible video — the first one after it that is still 'new'
 * (skips any handled video) and is embeddable — or show the caught-up state when
 * none remain. Shared by ENDED and the Skip button.
 * @param {string} videoId
 */
function markAndAdvance(videoId) {
  setVideoState(videoId, STATE_SKIPPED); // persists rec (incl. position)
  const next = nextPlayable(state.visible, videoId, Date.now());
  if (next) playVideo(next.videoId);
  else showPlayerEmpty(true);
}

/**
 * This page's channel resolver, handed to ui.js wherever a channel is rendered
 * (the cards and the now-playing meta). The policy is the yqa_channels map
 * ALONE: this is the page that WRITES that map on every refresh, so
 * `state.channels` is the authority — read here at call time, never re-read
 * from storage and never snapshotted a second time.
 * @param {object} rec video record
 * @returns {{title:string,avatarUrl:string}}
 */
function resolveChannel(rec) {
  return subscriptionChannelInfo(rec, state.channels);
}

function setPlayerNowPlaying(rec) {
  // Title, as a link to the video on YouTube — the same link a card's title is
  // (see renderPlayerTitle); the frame itself is out of the tab order.
  renderPlayerTitle(dom.playerTitle, rec);
  // Channel avatar + name + posted date, like the queue cards (updated on every
  // load, incl. auto-advance).
  renderPlayerMeta(dom.playerMeta, rec, resolveChannel);
  // Description below the player: clickable in-video timestamps seek the built-in
  // player; plain URLs open in a new tab. Hidden when the record has no description.
  renderDescription(dom.playerDescription, rec, { onSeek: seekTo });
  // Back to a bare "Load comments" for a different video — nothing fetched.
  if (comments) comments.setVideo(rec.videoId);
  // A new video loaded: scroll the pane back to the top so the video shows,
  // rather than keeping the previous video's (possibly scrolled) position.
  if (dom.playerPane) dom.playerPane.scrollTop = 0;
  setVisible(dom.playerEmpty, false);
  state.playerCaughtUp = false; // playing again: the next stop re-decides the text
  if (dom.skipBtn) dom.skipBtn.disabled = false;
}

/**
 * Show the player's empty state. `caughtUp` only records HOW playback stopped
 * (the queue ran out, vs nothing has played yet); the overlay's text and button
 * are both derived in updatePlayingControls() below, which this calls — so an
 * empty player that later gains a playable video updates itself.
 */
function showPlayerEmpty(caughtUp) {
  // EVERYTHING focusable in the now-playing region is about to be destroyed or
  // hidden: Skip and Like (disabled, under a bar that hides), the title link, the
  // channel-badge link, the description's timestamp/URL links and the comments
  // section. One gate for the lot — the three subtrees, NOT the whole player
  // pane, so focus already on the pane itself is left where the user put it.
  const active = document.activeElement;
  const takesFocus =
    (dom.playerBar && dom.playerBar.contains(active)) ||
    (dom.playerDescription && dom.playerDescription.contains(active)) ||
    (dom.playerComments && dom.playerComments.contains(active));

  // The overlay only COVERS the frame, so a video still running here would go on
  // being heard behind it. A no-op at the sites that arrive with nothing playing.
  stopPlayback();

  state.playing = null;
  state.playerCaughtUp = !!caughtUp;
  renderPlayerTitle(dom.playerTitle, null);
  renderPlayerMeta(dom.playerMeta, null);
  renderDescription(dom.playerDescription, null, { onSeek: seekTo });
  if (comments) comments.setVideo(null);
  setVisible(dom.playerEmpty, true);
  if (dom.skipBtn) dom.skipBtn.disabled = true;
  updatePlayingControls(); // stopped -> disable the jump, show/hide "Start the queue"
  updateLikeButton(); // state.playing is null -> disabled, not liked
  markPlayingCard(null);

  // After updatePlayingControls, which is what reveals "Start the queue".
  // Else the pane, always focusable (tabindex="0") and one '/' from the queue.
  // Never <body>.
  if (takesFocus) focusFirst(dom.startQueueBtn, dom.playerPane);
}

/**
 * Reflect playback + list state onto the two controls that depend on BOTH, at the
 * same moments — hence one function, called from the spots that flip state.playing
 * (play start / stop / empty), from the optimistic marking path, AND from render()
 * (the visible set changes independently of state.playing):
 *
 *  - "Scroll to playing" jump: enabled only when a video is playing AND that card
 *    is actually present in the rendered queue (findCard). If the playing card is
 *    outside the render window or filtered out (e.g. by Hide-skipped), there is
 *    nothing to scroll to, so the button is disabled.
 *  - The empty-player overlay, text AND its "Start the queue" button, derived from
 *    ONE condition: nothing is playing and firstPlayable() finds something (over
 *    the FULL visible list — the Hide-skipped filter and the render window don't
 *    limit what can be PLAYED). So a queue that was drained to "all caught up" and
 *    then refilled by a refresh flips back to a working button on that refresh's
 *    render(), with no stale "nothing left to play" left over. The button is
 *    HIDDEN rather than disabled, so it never sits in the tab order dead.
 *    state.playerCaughtUp only picks the text for the nothing-playable case; it
 *    can never suppress the button.
 */
function updatePlayingControls() {
  if (dom.scrollPlayingBtn) {
    dom.scrollPlayingBtn.disabled = !state.playing || !findCard(state.playing);
  }
  // The whole now-playing bar (title + meta + Like / speeds / Skip) belongs to a
  // loaded video: with none, the title and meta are empty and every control is a
  // disabled stub, so hide the bar outright rather than show an empty box. This is
  // a VISIBILITY layer only — updateLikeButton / the skip + speed buttons keep
  // their own disabled/active logic untouched underneath. The frame's height comes
  // from its own aspect-ratio (not from siblings) and the pane is top-aligned, so
  // the bar appearing/disappearing below it never moves or resizes the video.
  setVisible(dom.playerBar, !!state.playing);
  const canStart = !state.playing && !!firstPlayable(state.visible, Date.now());
  setVisible(dom.startQueueBtn, canStart);
  // Exactly ONE of {button, text} — "Select a video to play" next to a button that
  // does exactly that contradicts it. The text is HIDDEN (not blanked) so it takes
  // no layout space and leaves the a11y tree with it.
  setVisible(dom.playerEmptyText, !canStart);
  if (dom.playerEmptyText) {
    dom.playerEmptyText.textContent = state.playerCaughtUp
      ? 'All caught up — nothing left to play.'
      : 'Select a video to play';
  }
}

/**
 * Centre the currently-playing video's card AND put the walk cursor on it. A
 * jump that only scrolled would leave the next arrow press resuming from
 * wherever focus still was — the user is looking at one card and the cursor sits
 * on another. Focusing the card is enough on its own: the queue list's focusin
 * writes the cursor, so there is no rememberCard call to keep in step.
 *
 * The button is disabled whenever the card isn't in the list, so the guards are
 * defensive (no-op rather than throw).
 * @returns {boolean} whether a card was actually focused — the `p` key's cue to
 *   preventDefault, so a dead jump leaves the key its native meaning.
 */
function onScrollToPlaying() {
  if (!state.playing) return false;
  const card = findCard(state.playing);
  if (!card) return false; // not in the rendered list: button is disabled anyway
  // preventScroll first, then the centering scroll — focus()'s own "nearest"
  // scroll would otherwise land and be corrected a frame later, as a visible
  // double jump. Same two-call idiom as moveCard's page branch.
  focusByGesture(card, { preventScroll: true });
  card.scrollIntoView({ block: 'center', behavior: 'smooth' });
  return true;
}

/**
 * Reflect the rendered list onto the "Jump to last skipped" button: it only needs
 * SOMETHING to scroll to (it falls back to the first card when nothing rendered is
 * skipped), so it is enabled iff at least one card is rendered. Called from
 * render(), the only place the rendered set changes.
 */
function updateSkippedControls(hasCards) {
  if (!dom.scrollSkippedBtn) return;
  dom.scrollSkippedBtn.disabled = !hasCards;
}

/**
 * Centre the LAST skipped video's card and put the walk cursor on it — the same
 * jump as "scroll to playing", target aside, and moving focus for the same
 * reason: the two jump buttons must not disagree about whether a jump relocates
 * the user. The target comes from the pure lastSkipped() over the RENDERED
 * records (Hide-skipped filter + display window already applied), so the card
 * always exists. With Hide-skipped on, nothing rendered is skipped: fall back to
 * the first rendered card.
 */
function onScrollToLastSkipped() {
  const list = windowedRecords(viewRecords());
  const target = lastSkipped(list) || list[0];
  if (!target) return; // empty list: button is disabled anyway
  const card = findCard(target.videoId);
  if (!card) return;
  focusByGesture(card, { preventScroll: true });
  card.scrollIntoView({ block: 'center', behavior: 'smooth' });
}

/** Move the .row--playing highlight to the card for `videoId` (or clear it). */
function markPlayingCard(videoId) {
  for (const row of dom.queueList.querySelectorAll('.row--playing')) {
    row.classList.remove('row--playing');
  }
  if (videoId) {
    const card = findCard(videoId);
    if (card) card.classList.add('row--playing');
  }
}

function onSpeed(speed) {
  state.speed = speed;
  playerSetSpeed(speed);
  setPlaybackSpeed(speed); // persist across reloads
  updateSpeedButtons();
}

function updateSpeedButtons() {
  const speeds = [
    [dom.speed1x, 1],
    [dom.speed15x, 1.5],
    [dom.speed2x, 2],
  ];
  for (const [btn, s] of speeds) {
    if (!btn) continue;
    btn.classList.toggle('is-active', state.speed === s);
    btn.setAttribute('aria-pressed', String(state.speed === s));
  }
}

/**
 * Set/toggle a card's per-video preferred speed. Does NOT start playback: it
 * persists `preferredSpeed` on the record and updates just that card's speed
 * buttons in place. Clicking the active speed toggles it OFF. If the card IS the
 * currently-playing video, SETTING a speed applies it live (unsetting does not).
 * @param {string} videoId
 * @param {number} speed 1 | 1.5 | 2
 */
function onCardSpeed(videoId, speed) {
  const rec = state.records.find((r) => r.videoId === videoId);
  if (!rec) return;
  const wasActive = rec.preferredSpeed === speed;
  rec.preferredSpeed = wasActive ? undefined : speed; // click active -> toggle off
  putVideo(rec).catch(reportIfFatalDb); // persist (whole-record write)
  const card = findCard(videoId);
  if (card) setCardSpeed(card, rec.preferredSpeed);
  // Live-apply only when SETTING a speed for the currently-playing video.
  if (!wasActive && state.playing === videoId) onSpeed(speed);
}

/**
 * Skip button / n: mark the CURRENT video skipped and advance, as ENDED does —
 * but KEEPING its watched position, so a mistaken skip resumes where it was left
 * once un-skipped. Captured first because with nothing left to play the advance
 * stops the player, and a stop saves nothing.
 */
function onSkipNext() {
  if (!state.playing) return;
  flushProgress();
  markAndAdvance(state.playing);
}

// --- Watch progress (track + resume) ---

/**
 * Persist the watch position reported by the player (~every 5s while playing,
 * and on pause/switch/hide). Preserved through upsert via {...prev}; used by
 * resumeStart on the next play.
 */
function onPlayerProgress(videoId, seconds) {
  const rec = state.records.find((r) => r.videoId === videoId);
  if (!rec) return;
  const pos = Math.floor(seconds || 0);
  if (rec.positionSeconds === pos) return;
  rec.positionSeconds = pos;
  putVideo(rec).catch(reportIfFatalDb); // best-effort throttled persist
}

/** Best-effort capture + persist of the current position on page hide/unload. */
function flushProgress() {
  capturePosition(); // -> onPlayerProgress -> putVideo
}

// --- Like button (player only) ---

/** The record currently loaded in the player, or null. */
function playingRecord() {
  return state.playing ? state.records.find((r) => r.videoId === state.playing) : null;
}

/**
 * Reflect the Like button from the CURRENT record's LOCAL `liked` flag (no API
 * fetch). The VISUAL filled/active state is informational and shown even when
 * signed out. Being signed in is NOT a condition for the button: a like
 * authorizes on demand (see onLike), so the only reasons it is disabled are
 * that nothing is playing, or that a like is already in flight — which is what
 * stops a second click stacking a second token request while the first one's
 * consent popup is open.
 */
function updateLikeButton() {
  if (!dom.likeBtn) return;
  const rec = playingRecord();
  const liked = !!(rec && rec.liked);
  dom.likeBtn.classList.toggle('is-active', liked);
  dom.likeBtn.setAttribute('aria-pressed', String(liked));
  dom.likeBtn.title = liked ? 'Remove like' : 'Like';
  dom.likeBtn.setAttribute(
    'aria-label',
    liked ? 'Remove like from this video' : 'Like this video'
  );
  // STRUCTURAL vs TRANSIENT. Nothing playing means the control is genuinely dead
  // (and the bar is hidden over it), so `disabled` is right and keeps it out of
  // the tab order. A like IN FLIGHT is transient — the button comes back a moment
  // later — so aria-disabled, which leaves focus where the user put it; onLike's
  // `if (state.liking) return` is what actually stops a second click.
  dom.likeBtn.disabled = !state.playing;
  dom.likeBtn.setAttribute('aria-disabled', String(state.liking));
}

/**
 * Toggle the current video's like: rateVideo(id,'like'|'none') writes to YouTube;
 * on success the local `liked` flag is set + PERSISTED (so it survives reload
 * with no fetch/quota). Optimistic; reverts the flag on error. A scope error
 * (401/403) triggers a fresh interactive consent, then retries once.
 *
 * Signed out is not a special case — the click authorizes on demand and then
 * likes, with no second click. AUTHORIZATION HAPPENS BEFORE THE OPTIMISTIC FLIP,
 * deliberately: a cancelled sign-in must leave the heart exactly as it was, and
 * there is nothing to revert if the flag was never flipped. `state.liking` is
 * raised for the whole run (button + `l` key both read it through
 * updateLikeButton) so a second click cannot stack a second token request.
 */
async function onLike() {
  const videoId = state.playing;
  if (state.liking) return;
  // .disabled now means ONLY "nothing playing" (a like in flight is aria-disabled,
  // so the button keeps focus) — which !videoId already covers. Kept as a belt.
  if (!videoId || !dom.likeBtn || dom.likeBtn.disabled) return;
  const rec = state.records.find((r) => r.videoId === videoId);
  if (!rec) return;

  const wasLiked = !!rec.liked;
  const nextLiked = !wasLiked;
  const nextRating = nextLiked ? 'like' : 'none';
  const revert = () => {
    rec.liked = wasLiked;
    updateLikeButton();
  };

  state.liking = true;
  updateLikeButton(); // disables the button for the duration (incl. the popup)
  try {
    if (!hasSession()) {
      showToast('Authorizing with Google…', { type: 'info' });
    }
    // Silent when a token is already live; falls back to the consent prompt.
    // Anything thrown here (cancelled popup, GIS missing) lands in the outer
    // catch with the like flag UNTOUCHED.
    await authorize();
    updateAuthUi(); // a fresh token flips the status label straight away

    // Optimistic (visual) update — only now that we are authorized.
    rec.liked = nextLiked;
    updateLikeButton();

    try {
      await rateVideo(videoId, nextRating); // ~50 quota units; writes to YouTube
      putVideo(rec).catch(reportIfFatalDb); // persist the local liked flag on success
    } catch (err) {
      if (err instanceof ApiError && (err.kind === 'auth' || err.kind === 'forbidden')) {
        // Write scope not granted yet. forceNew, because the token we already
        // hold IS the problem — ensureAuthorized's default silent path would
        // hand back that same scope-less token and the retry would fail
        // identically. consent when the rejected token was FRESH (api.js marks
        // that): the grant is bad and only a new one helps. This popup is
        // allowed only when authorize() above short-circuited on a HELD token
        // (no popup has spent the click's activation yet) — that is the case
        // Like self-heals; with the session already cleared, the call above
        // pops, this one is the gesture's second, and it fails as "press Sign
        // in", where the next control's authorization is the consent one.
        try {
          showToast('Requesting YouTube access to like videos…', { type: 'info' });
          await ensureAuthorized(state.clientId, { forceNew: true, consent: err.reconsent });
          await rateVideo(videoId, nextRating);
          state.reconsent = false; // the new grant took; no later consent screen owed
          putVideo(rec).catch(reportIfFatalDb); // persist on success
          return;
        } catch (e2) {
          revert();
          handleError(e2);
          return;
        }
      }
      revert();
      handleError(err);
    }
  } catch (err) {
    // Authorization itself failed (cancelled popup, GIS not loaded, no Client
    // ID). Nothing was flipped, so there is nothing to revert.
    handleError(err);
  } finally {
    state.liking = false;
    updateLikeButton();
  }
}

// ---------------------------------------------------------------------------
// Derivation + rendering
// ---------------------------------------------------------------------------

/**
 * The two derived lists, from the live records and floor — no render. The
 * render list is FLOOR-based and includes ALL in-window videos (any state) — so
 * a marked video with sortTime > floor stays visible (greyed) and does NOT
 * disappear on marking. The queue is the still-'new' subset for the count.
 * Also run by commitRecords, so auto-advance and "Start the queue" never pick a
 * record a refresh step has just deleted while the list waits for its render.
 */
function deriveLists() {
  state.visible = computeVisible(state.records, state.floor);
  state.queue = computeQueue(state.records, state.floor);
}

function recompute() {
  deriveLists();
  render();
}

/**
 * PURE view filter: "hide handled" shows only still-'new' videos. Applied to
 * state.visible BEFORE the window/Show-all slice; floor/cutoff/cleanup/data and
 * auto-advance (nextPlayable) are untouched (state.visible itself is unchanged).
 * @returns {Array<object>} the filtered view list, ascending
 */
function viewRecords() {
  return state.hideMarked
    ? state.visible.filter((r) => r.state === STATE_NEW)
    : state.visible;
}

/**
 * PURE display windowing: the first QUEUE_DISPLAY_LIMIT records of the (filtered)
 * view, or all of them under "Show all". The result is exactly the set rendered as
 * cards, so DOM lookups against it always resolve.
 * @param {Array<object>} viewList output of viewRecords()
 * @returns {Array<object>}
 */
function windowedRecords(viewList) {
  return state.showAll ? viewList : viewList.slice(0, QUEUE_DISPLAY_LIMIT);
}

function render() {
  updateStats();

  const viewList = viewRecords();
  const total = viewList.length;
  const hasItems = total > 0;
  setVisible(dom.queueList, hasItems);
  // Records ARE queued, they are just filtered out of view: the way back is the
  // toggle, not Refresh, so the caught-up wording would be a lie. Exactly one of
  // the two messages shows.
  const allHidden = !hasItems && state.hideMarked && state.visible.length > 0;
  // UNGATED. render() is unreachable until showMainApp() reveals #app-main, so
  // there is no first run to stay quiet for — the onboarding panels hide the
  // whole app, not just the queue. An empty pane must always say why it is
  // empty; the old hasSession() gate left a signed-out user a blank one, and
  // "hit Refresh" is exactly the right advice to them.
  setVisible(dom.emptyState, !hasItems);
  setVisible(dom.emptyCaughtUp, !allHidden);
  setVisible(dom.emptyAllHidden, allHidden);

  // Render only the windowed cards; the "Show all (N)" count reflects the filtered
  // total. state.visible and auto-advance are untouched — only rendered CARDS are
  // limited. All re-render paths (cleanup, refresh, toggle) run through here.
  const windowed = windowedRecords(viewList);
  const more =
    !state.showAll && total > QUEUE_DISPLAY_LIMIT ? { total, onShowAll } : null;

  // Button clicks are mouse-driven, so they don't advance focus; the keyboard x
  // (in onGlobalKeydown) passes advanceFocus for rapid down-the-list skipping.
  renderQueue(
    dom.queueList,
    windowed,
    {
      onSkip: (id) => toggleSkip(id),
      onPlay: (id) => playVideo(id),
      onCardSpeed: (id, speed) => onCardSpeed(id, speed),
      // This page's menu model for a card — one command today. Returning a
      // non-empty array is what renders the card menu at all (see
      // buildQueueRow). It runs per card during render: cheap, no effects.
      cardMenu: (rec) => [
        { label: 'Add to stash', onSelect: () => addCardToStash(rec.videoId) },
      ],
    },
    resolveChannel,
    more
  );

  // Re-apply the now-playing highlight after the list is rebuilt.
  if (state.playing) markPlayingCard(state.playing);

  // The "scroll to playing" button is only usable when the playing card is
  // actually in the rendered list, and that can change here (window limit,
  // Hide-skipped filter, prune), so re-evaluate its disabled state every render.
  updatePlayingControls();
  updateSkippedControls(windowed.length > 0);
}

/**
 * Re-render keeping the user's place across it — THE ROUTE EVERY RE-RENDER THIS
 * PAGE MAKES ON ITS OWN TAKES. A bare render() leaves the pane scrolled to a
 * different card, the arrow walk back at card 1, and focus on <body> if it was
 * in the list; renderKeepingAnchor puts back all three, moving focus only when
 * the rebuild is what destroyed it.
 *
 * `rerender` is recompute() where the record SET changed (a refresh, a trim) and
 * the default render() where only the view did (the Hide-skipped filter).
 * Falls back to a plain call before initQueueFocus has run.
 * @param {() => void} [rerender]
 */
function rerenderKeepingPlace(rerender = render) {
  if (queueFocus) queueFocus.renderKeepingAnchor(rerender);
  else rerender();
}

/**
 * "Hide skipped" toggle: flip the view filter, persist it (unlike the render
 * window, this one survives a reload) and re-render through the normal path.
 * The re-render keeps the user's place: this is the one gesture that changes
 * the rendered set wholesale, and the anchor card itself may be one of the ones
 * going into hiding.
 */
function onToggleHideMarked() {
  state.hideMarked = !state.hideMarked;
  setHideMarked(state.hideMarked); // persist across reloads
  updateHideMarkedButton(); // relabels the button; does not move focus off it
  rerenderKeepingPlace(); // normal windowed re-render, applying/removing the filter
}

/** Reflect the hide-handled toggle's label + aria-pressed from state.hideMarked. */
function updateHideMarkedButton() {
  if (!dom.hideMarkedBtn) return;
  dom.hideMarkedBtn.textContent = state.hideMarked ? 'Show skipped' : 'Hide skipped';
  dom.hideMarkedBtn.setAttribute('aria-pressed', String(state.hideMarked));
}

/**
 * Cycle the DEFAULT-speed setting on click: unset -> 1× -> 1.5× -> 2× -> unset.
 * Persists the choice and updates the toolbar label. Does not touch the current
 * playback speed — it only changes the fallback applied to future plays of videos
 * that have no per-video preferred speed (via effectiveSpeed).
 */
function onCycleDefaultSpeed() {
  const cycle = [null, 1, 1.5, 2];
  const i = cycle.indexOf(state.defaultSpeed);
  const next = cycle[(Math.max(0, i) + 1) % cycle.length];
  state.defaultSpeed = next;
  setDefaultSpeed(LS_SUBS_DEFAULT_SPEED, next); // null removes the key
  updateDefaultSpeedButton();
}

/** Reflect the default-speed setting on the toolbar button ("off" when unset). */
function updateDefaultSpeedButton() {
  if (!dom.defaultSpeedBtn) return;
  const ds = state.defaultSpeed;
  const label = [1, 1.5, 2].includes(ds) ? `${ds}×` : 'off';
  dom.defaultSpeedBtn.textContent = `Default speed: ${label}`;
}

/**
 * "Show all (N)": reveal the full queue for THIS session (in-memory only — a
 * reload reverts to the first QUEUE_DISPLAY_LIMIT).
 *
 * FOCUS MUST BE PLACED BY HAND, because activating this button destroys it:
 * render() -> renderQueue() -> clear() takes the whole `li.queue-more` away, and
 * with `more` now null nothing replaces it, so focus would fall to <body> — a
 * dead end for a keyboard user who has just arrowed down onto it. The honest
 * landing is the FIRST NEWLY-REVEALED card, which is simply the card at the
 * pre-expansion count: the window only ever grew, and the cards before it are
 * the ones already read past.
 */
function onShowAll() {
  // Counted BEFORE the re-render: afterwards the list is the expanded one and
  // the boundary is gone.
  const revealedAt = queueFocus ? queueFocus.cardCount() : 0;
  state.showAll = true;
  render();
  if (queueFocus) queueFocus.focusCardAt(revealedAt);
}

/**
 * Recompute the live cutoff marker from the present records + floor; persist it
 * if it moved. Then refresh the header stats and the Cleanup button. Called on
 * every mark/unmark so the DISPLAYED cutoff updates LIVE — no list re-render.
 */
function refreshMarkerAndStats() {
  const next = computeCutoff(state.records, state.floor);
  if (next !== state.cutoff) {
    state.cutoff = next;
    setCutoff(next);
  }
  updateStats();
}

/**
 * Refresh the header stats (counts + displayed cutoff marker) and the Cleanup
 * button without touching the list, so marking a card never re-renders the queue.
 * The queued count and render list are FLOOR-based; the displayed "Cutoff" shows
 * the live marker.
 */
function updateStats() {
  state.queue = computeQueue(state.records, state.floor);
  renderStats(
    {
      queuedCountEl: dom.queuedCount,
      handledCountEl: dom.handledCount,
      cutoffEl: dom.cutoffDisplay,
    },
    {
      queued: state.queue.length,
      handled: state.handledThisSession,
      cutoff: state.cutoff,
    }
  );
  updateCleanupUi();
}

/**
 * Update the Cleanup button's label + disabled state. Count = present videos
 * with sortTime <= cutoff (the set CLEANUP would delete); disabled at 0 or
 * while a refresh is running.
 */
function updateCleanupUi() {
  if (!dom.cleanupBtn) return;
  const n = videosToClean(state.records, state.cutoff).length;
  dom.cleanupBtn.textContent = `Trim front (${n})`;
  dom.cleanupBtn.disabled = n === 0 || state.refreshing;
}

// ---------------------------------------------------------------------------
// Notifications (top-right toasts)
// ---------------------------------------------------------------------------

let progressToast = null;
/** Show or UPDATE the single progress toast in place (sticky until hidden). */
function showProgress(message) {
  if (progressToast) progressToast.update(message);
  else progressToast = showToast(message, { type: 'progress' });
}
/** Dismiss the progress toast if one is showing. */
function hideProgress() {
  if (progressToast) {
    progressToast.dismiss();
    progressToast = null;
  }
}

/**
 * Step the playback speed up/down through the [1, 1.5, 2] presets (clamped, no
 * wrap) via onSpeed (which sets, persists, and updates the buttons).
 * @param {number} dir -1 (slower) or +1 (faster)
 */
function cyclePlaybackSpeed(dir) {
  const speeds = [1, 1.5, 2];
  let i = speeds.indexOf(state.speed);
  if (i === -1) i = 0;
  const next = speeds[Math.min(speeds.length - 1, Math.max(0, i + dir))];
  if (next !== state.speed) onSpeed(next);
}

// ---------------------------------------------------------------------------
// Keyboard shortcuts. QUEUE: ↑/↓ move, PgUp/PgDn scroll (carrying focus with
// them), Home/End jump to either end, x skip, t add to stash, Enter
// play focused card, 1/5/2 preferred speed. PLAYER: Space play/pause, ←/→
// seek, -/+ speed, n next, l like, m mute, f fullscreen. BOTH: '/' throws focus
// between the two panes. Ignored while typing in an input/textarea, during
// onboarding, and for Ctrl/Cmd/Alt combos (Shift stays allowed for '+', and for
// '/' on the layouts that shift it).
// ---------------------------------------------------------------------------

// Digit -> preferred speed for the FOCUSED card. 1 and 2 are literal; '5' is the
// "point-five" mnemonic for 1.5× — hence an explicit table rather than
// Number(key), which would read '5' as the (invalid) speed 5. A Map, so stray
// key names can never resolve to an inherited Object property.
const CARD_SPEED_KEYS = new Map([
  ['1', 1],
  ['5', 1.5],
  ['2', 2],
]);

/**
 * Index of the card that CONTAINS focus, or -1 when focus is outside this
 * list altogether. Resolving by closest('.row') rather than by an exact match
 * is what keeps the card shortcuts alive while focus sits on a control INSIDE
 * a card — the card menu's trigger, its open item, ▶ Play, Skip, a speed
 * button — every one of which used to make them inert. Scoping is free: `rows`
 * holds only this list's cards, so a .row from anywhere else answers -1.
 *
 * Containment ALONE, deliberately: whether that card is visibly selected is
 * isCardSelected's question, asked separately so Enter can keep using this one.
 *
 * NOT for Enter/Space, which must match the .row exactly — see that branch.
 * @param {HTMLElement[]} rows the queue list's .row elements, in order
 * @param {Element|null} active document.activeElement
 * @returns {number}
 */
function focusedCardIndex(rows, active) {
  const card = active && active.closest ? active.closest('.row') : null;
  return card ? rows.indexOf(card) : -1;
}

function onGlobalKeydown(e) {
  // PANIC KEY: Esc toggles the curtain, handled BEFORE any guard so it works in
  // every layout and even during onboarding. Ignore modifier combos.
  if (e.key === 'Escape' && !e.ctrlKey && !e.metaKey && !e.altKey) {
    e.preventDefault();
    curtain.toggle();
    return;
  }

  const tag = (e.target && e.target.tagName) || '';
  if (tag === 'INPUT' || tag === 'TEXTAREA' || e.target.isContentEditable) return;
  if (dom.appMain.hidden) return;
  // Never hijack browser/OS shortcuts (Ctrl+U, Cmd+K, Alt+…). Shift stays allowed
  // so '+' and other shifted keys still reach us.
  if (e.ctrlKey || e.metaKey || e.altKey) return;

  // The character this key MEANS, not the one the active layout produces — a
  // Cyrillic/Greek/Hebrew layout produces no latin letter, so queue.js's
  // normalizeKey falls back to the key's physical position. See its contract for
  // why what the keycap PRINTS wins over where the key sits.
  const key = normalizeKey(e);
  // Nothing may UNCOVER the screen; page-chrome names the escaping keys so the
  // two tables cannot drift. Silently — nothing visible could explain it here.
  if (curtain && curtain.suppressesKey(key)) return;
  const rows = Array.from(dom.queueList.querySelectorAll('.row'));
  const active = document.activeElement;
  const idx = focusedCardIndex(rows, active);
  // The card x / t / 1,5,2 may act on: focus alone is not enough, the ring the
  // user can SEE is what names their target. Enter keeps `idx` — it matches the
  // .row exactly and activates what is focused, so it answers a different
  // question. The navigation keys take neither: they create the selection.
  const selIdx = queueFocus && queueFocus.isCardSelected() ? idx : -1;

  if (key === 'arrowup' || key === 'arrowdown') {
    // ↑ = previous/older card (upward in the oldest->newest list), ↓ = next.
    // The whole rule lives in page-chrome's moveCard — what they walk (the
    // cards, then the "Show all (N)" footer button when one is rendered), where
    // the keys apply (a layout question, not a focus one), the remembered card
    // they ENTER the list at, and the clamp at both ends — and it reports
    // whether it TOOK the key.
    // preventDefault ONLY on true, so everything it declines keeps its native
    // scrolling: the player pane, the stacked layout's document, and a clamp at
    // either end of the list (which still places focus on the .row, so the card
    // menu keeps its arrow exit, but lets the pane scroll on).
    if (queueFocus && queueFocus.moveCard(key === 'arrowup' ? -1 : 1)) e.preventDefault();
  } else if (key === 'pageup' || key === 'pagedown') {
    // The SAME move as ↑/↓, only further: moveCard steps QUEUE_PAGE_STEP walk
    // items instead of one. The step size is the only difference — the scroll is
    // the browser's own either way, so a destination already on screen is
    // focused where it sits.
    // Same took-the-key contract, so a clamp at either end reports false and
    // native scrolling finishes the job, exactly as it does for the arrows.
    if (queueFocus && queueFocus.moveCard(key === 'pageup' ? -1 : 1, { page: true })) {
      e.preventDefault();
    }
  } else if (key === 'home' || key === 'end') {
    // ABSOLUTE keys: "the beginning" / "the end" of the LIST, so they name their
    // target rather than step from wherever focus is, and the focus scroll
    // follows. Prevented only when page-chrome took the key — an empty list
    // declines and Home/End keep their native meaning.
    if (queueFocus && queueFocus.focusEdge(key === 'home' ? -1 : 1)) e.preventDefault();
  } else if (key === '/') {
    // '/' is the absolute jump between the two BIG panes, with the queue as
    // home: from the queue into the player, from anywhere else — the player, any
    // of the small panes, <body> — back to the remembered card. ALWAYS prevented
    // — Firefox opens Quick Find on '/' otherwise. A layout that puts '/' behind
    // Shift still reaches us (Shift is allowed), and one with no '/' at all
    // reaches us through normalizeKey's physical Slash fallback.
    e.preventDefault();
    if (paneNav) paneNav.togglePane();
  } else if (key === '\\') {
    // '\' puts focus INSIDE the player frame — '/' reaches the pane, '\' the
    // frame — for the controls YouTube keeps to itself: captions and their
    // language, audio tracks, quality. From anywhere, like the other absolute
    // jumps. One-way by construction: the frame swallows every key, this one
    // and Esc included, so the way back is Shift+Tab (or a click), not a
    // second press. Gated on playing like m and the seeks — an empty frame has
    // nothing to reach — and prevented only when the focus took, so with the
    // frame not yet created '\' keeps its native meaning.
    if (state.playing && iframeGuard && iframeGuard.focusFrame()) e.preventDefault();
  } else if (key === '[' || key === ']') {
    // [ / ] step the pane CYCLE — nav, toolbar, queue actions, queue, player —
    // wrapping at both ends, where '/' jumps straight between the two big ones.
    // The skip past a pane that cannot take focus and the fallback to the last
    // pane focus was in both live in page-chrome's movePane, which reports
    // whether it took the key on moveCard's contract. Neither bracket has a
    // native action to preserve, so prevented only on true costs nothing.
    if (paneNav && paneNav.movePane(key === '[' ? -1 : 1)) e.preventDefault();
  } else if (key === 'p') {
    // p = jump to the now-playing card, the third of the absolute jumps and the
    // only one with a target that can be absent. Deliberately NOT gated on the
    // button's disabled property — the handler already reports whether it found
    // a card, and a DOM property read would be a second answer to the same
    // question, free to drift from the first. Nothing playing, or its card not
    // rendered: no move, no preventDefault, and 'p' keeps its native meaning.
    // Works from anywhere on the page, the player pane included — watching a
    // video and wanting its card back is the whole point.
    if (onScrollToPlaying()) e.preventDefault();
  } else if (key === 'x') {
    // x = Skip: toggle the SELECTED card between new and skipped.
    if (selIdx >= 0) {
      e.preventDefault();
      toggleSkip(rows[selIdx].dataset.videoId, { advanceFocus: true });
    }
  } else if (CARD_SPEED_KEYS.has(key)) {
    // Set the SELECTED card's preferred speed (1 = 1×, 5 = 1.5×, 2 = 2× — see
    // CARD_SPEED_KEYS). Reuses the card speed-button behavior: toggles off if
    // already set, no playback, applies live only if the focused card is the one
    // currently playing. No-op on a non-embeddable card: it has no in-app
    // playback (its speed group renders inert), so there is nothing to set —
    // consistent with its footer.
    if (selIdx >= 0) {
      e.preventDefault();
      const videoId = rows[selIdx].dataset.videoId;
      const rec = state.records.find((r) => r.videoId === videoId);
      if (!rec || rec.embeddable !== false) onCardSpeed(videoId, CARD_SPEED_KEYS.get(key));
    }
  } else if (key === 't') {
    // t = add the SELECTED card to the stash, through the same addCardToStash the
    // card menu item calls — so a keyboard user never has to open that menu.
    // Advances focus like x, so a run of t's walks the queue rather than firing
    // twice on one card (the second add finds the video already stashed and,
    // with nothing new to say about it, writes nothing — but it would still
    // re-mark the same card).
    if (selIdx >= 0) {
      e.preventDefault();
      addCardToStash(rows[selIdx].dataset.videoId, { advanceFocus: true });
    }
  } else if (key === 'enter') {
    // Play the FOCUSED card — the ONE card shortcut that matches the .row
    // EXACTLY instead of going through focusedCardIndex. Enter already activates
    // a focused button or link natively, so acting on the card that CONTAINS
    // that button would fire twice over. The inconsistency with x/t/1-5-2 is the
    // point; do not tidy it away. (Space, below, also yields to a focused
    // control for the same reason — but only to one the user can see.)
    if (rows[idx] === active) {
      e.preventDefault();
      playVideo(active.dataset.videoId);
    }
  } else if (key === ' ') {
    // Space must NEVER scroll the page — but yield to a focused field, and to a
    // focused button or link (a11y) unless it holds focus UNRINGED: like x/t/
    // 1-5-2, an invisible focus names no target, so a clicked button is not
    // pressed again. Otherwise block it, and toggle play/pause only when
    // something is playing.
    const t = active && active.tagName;
    const field = t === 'INPUT' || t === 'SELECT' || t === 'TEXTAREA';
    const control = (t === 'BUTTON' || t === 'A') && !focusIsUnringed();
    if (!field && !control) {
      e.preventDefault();
      swallowSpaceRelease();
      if (state.playing) togglePlay();
    }
  } else if (key === 'arrowleft') {
    if (state.playing) {
      e.preventDefault(); // otherwise the arrow scrolls the queue
      seekBy(-5);
    }
  } else if (key === 'arrowright') {
    if (state.playing) {
      e.preventDefault();
      seekBy(5);
    }
  } else if (key === '-') {
    cyclePlaybackSpeed(-1);
  } else if (key === '=' || key === '+') {
    cyclePlaybackSpeed(1);
  } else if (key === 'n') {
    onSkipNext();
  } else if (key === 'l') {
    onLike();
  } else if (key === 'm') {
    if (state.playing) toggleMute();
  } else if (key === 'f') {
    requestFullscreen();
  }
}

// ---------------------------------------------------------------------------
// Error handling
//
// The halt screens themselves live in page-chrome.js (they are the same on
// both queue pages); this is the page-specific router — auth failures
// end the session and repaint this page's auth UI.
//
// NOTE the plain-Error tail: auth.js throws bare Errors (no `kind`) for GIS not
// loaded yet, a token request already in flight, a missing Client ID, and a
// cancelled/blocked popup. They fall straight through the ApiError branch, so
// they are worded here rather than reaching the user as raw internal text.
// ---------------------------------------------------------------------------

function handleError(err) {
  if (err instanceof DbBlockedError) {
    // A store write hit the blocked state after init (rare — startup normally
    // halts first). Surface the same blocking screen rather than fail silently.
    showBlockedError();
    return;
  }
  if (err instanceof DbUnavailableError) {
    // Same idea for a store call that finds IndexedDB unusable after init (e.g.
    // the very first store call happens post-init): halt visibly, never silently.
    showDbUnavailableError();
    return;
  }
  if (err instanceof ApiError) {
    if (err.kind === 'auth') {
      // An API call failed auth even after the built-in refresh/retry, so the
      // token is dead: end the session (clearToken) BEFORE updateAuthUi() so
      // the status label AND the Like button both flip to signed-out together,
      // agreeing with this toast. A MARKED error (a fresh token was rejected —
      // api.js's grantProblem) also arms Sign in to force the consent screen,
      // since a Sign in that reuses the grant would only mint the same
      // rejection; the plain case leaves the flag alone.
      clearToken();
      if (err.reconsent) {
        state.reconsent = true;
        showToast(
          'YouTube rejected this session’s token. Press Sign in — it will ask for your permission again.',
          { type: 'error' }
        );
      } else {
        showToast('Your session expired. Please sign in again.', { type: 'error' });
      }
      updateAuthUi();
      return;
    }
    if (err.kind === 'quota') {
      showToast(err.message, { type: 'error' });
      return;
    }
    if (err.kind === 'network') {
      showToast('Network error. Check your connection and try again.', { type: 'error' });
      return;
    }
    showToast(`Error: ${err.message}`, { type: 'error' });
    return;
  }
  showToast(describeAuthFailure(err), { type: 'error' });
}

// ---------------------------------------------------------------------------
// datetime-local <-> ISO helpers
// ---------------------------------------------------------------------------

/**
 * Convert an ISO instant to a value usable by <input type="datetime-local">,
 * expressed in the browser's LOCAL time (the control has no timezone).
 * @param {string} iso
 * @returns {string} 'YYYY-MM-DDTHH:mm'
 */
function isoToLocalInput(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const pad = (n) => String(n).padStart(2, '0');
  return (
    `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}` +
    `T${pad(d.getHours())}:${pad(d.getMinutes())}`
  );
}
