// js/queue.js
//
// PURE queue logic. This module intentionally references NO browser globals
// (no window, document, fetch, localStorage, IndexedDB) at module scope or
// inside its functions, so it can be imported directly by a Node.js test
// runner:  import { computeCutoff, computeQueue, ... } from './js/queue.js'
// Its ONLY import is config.js (constants), which must stay browser-global-free
// for the same reason.
//
// A "video record" is a plain object of the shape:
//   {
//     videoId:      string,   // unique key
//     title:        string,
//     channelId:    string,
//     channelTitle: string,
//     publishedAt:  string,   // ISO 8601 timestamp — when it went PUBLIC
//     thumbnailUrl: string,
//     durationSeconds: number, // optional; video length, backfilled via videos.list
//     aspectRatio:  number | null, // optional; width / height, backfilled (null: YouTube doesn't know)
//     embeddable:   boolean,   // optional; can be played in the on-page player
//     positionSeconds: number, // optional; last watch position, for resume
//     liked:        boolean,   // optional; locally-tracked YouTube like state
//     preferredSpeed: number,  // optional; per-video preferred speed (1 | 1.5 | 2)
//     liveBroadcastContent: 'none' | 'upcoming' | 'live', // optional; backfilled
//     scheduledStartTime: string, // optional ISO; premieres + live streams only
//     actualStartTime:    string, // optional ISO; set once it has aired
//     state:        'new' | 'skipped'   // 'skipped' is the single "handled" state
//   }

// There is a single "handled" state. Every handled check below is expressed as
// `state === STATE_NEW` (or its negation), so nothing depends on the exact
// handled value — a record is "handled" iff its state is not 'new'.
import {
  STATE_NEW,
  SHORTS_MAX_SECONDS,
  SHORTS_UNKNOWN_SHAPE_MAX_SECONDS,
  RESUME_MIN_SECONDS,
  RESUME_END_MARGIN_SECONDS,
} from './config.js';

/**
 * Compare two ISO timestamps. Returns a negative number if a < b, positive if
 * a > b, and 0 if equal. Uses Date parsing so differing ISO representations of
 * the same instant compare equal.
 * @param {string} a ISO timestamp
 * @param {string} b ISO timestamp
 * @returns {number}
 */
export function compareIso(a, b) {
  const ta = Date.parse(a);
  const tb = Date.parse(b);
  if (Number.isNaN(ta) || Number.isNaN(tb)) {
    // Fall back to lexical comparison for unparseable input so sorting is
    // still deterministic rather than throwing.
    if (a < b) return -1;
    if (a > b) return 1;
    return 0;
  }
  return ta - tb;
}

/**
 * The time a record is ORDERED by — the key of the queue sort, the FLOOR/CUTOFF
 * walk and cleanup: the LATER of `publishedAt` and the start time
 * (`actualStartTime`, else `scheduledStartTime`). A premiere or live stream thus
 * files where it airs, and an unaired one sits past everything that has.
 *
 * The later of the two, never the start time alone: a stream run privately and
 * made public months later would otherwise file below the floor and be cleaned
 * up unwatched. It also keeps sortTime >= publishedAt, which is what lets the
 * FETCH side go on judging by publishedAt alone (see reconcileChannel).
 *
 * Derived on every call, never stored, so a refreshed publishedAt or a
 * re-checked schedule can never leave a stale key behind. Pure.
 * @param {object} rec
 * @returns {string} ISO timestamp
 */
export function sortTime(rec) {
  const start = rec.actualStartTime || rec.scheduledStartTime;
  if (!start || Number.isNaN(Date.parse(start))) return rec.publishedAt;
  if (!rec.publishedAt) return start;
  return compareIso(start, rec.publishedAt) > 0 ? start : rec.publishedAt;
}

/**
 * Whether a record has NOT AIRED yet as of `nowMs`: a scheduled start in the
 * future and no actual start. Judged against the clock rather than the stored
 * `liveBroadcastContent`, so it self-heals once the time passes with no
 * re-check — which matters for the stash, which never re-checks at all. Pure:
 * the caller passes the time.
 * @param {object|null|undefined} rec
 * @param {number} nowMs epoch millis
 * @returns {boolean}
 */
export function isUnaired(rec, nowMs) {
  if (!rec || rec.actualStartTime || !rec.scheduledStartTime) return false;
  const t = Date.parse(rec.scheduledStartTime);
  return !Number.isNaN(t) && t > nowMs;
}

/**
 * The word naming WHICH time a record's sortTime is, when that is a start time
 * rather than `publishedAt` — null when the record is ordered by its
 * publishedAt (an ordinary upload, or a start at or before it).
 *
 * Unaired: 'Premieres' or 'Streams' — a premiere has an uploaded file and so a
 * duration, a scheduled live stream has none, which is the only tell the API
 * gives between the two. Once there is an actual start, 'Aired'. A schedule that
 * has passed with no actual start on record is 'Scheduled': no refresh has
 * re-checked it yet (and the stash never does), so nothing says it aired. Pure:
 * the caller passes the time.
 * @param {object|null|undefined} rec
 * @param {number} nowMs epoch millis
 * @returns {'Premieres'|'Streams'|'Aired'|'Scheduled'|null}
 */
export function sortTimeLabel(rec, nowMs) {
  if (!rec) return null;
  if (isUnaired(rec, nowMs)) return rec.durationSeconds > 0 ? 'Premieres' : 'Streams';
  if (sortTime(rec) === rec.publishedAt) return null;
  return rec.actualStartTime ? 'Aired' : 'Scheduled';
}

/**
 * Whether a record needs its videos.list details (re-)requested: a backfilled
 * field is missing, or it is still upcoming/live. The second is a RE-CHECK on
 * every refresh — a premiere can be rescheduled and its actual start exists only
 * once it airs, while the playlist fetch stops re-seeing it once its publishedAt
 * falls below the bound. `liveBroadcastContent` doubles as the "live details
 * fetched" marker, videos.list always returning it. An `aspectRatio` of null is
 * an ANSWER (YouTube does not know the shape), not a missing field: counting it
 * as missing would re-request that video on every refresh for good. Pure.
 * @param {object} rec
 * @returns {boolean}
 */
export function needsDetails(rec) {
  return (
    typeof rec.durationSeconds !== 'number' ||
    typeof rec.embeddable !== 'boolean' ||
    typeof rec.description !== 'string' ||
    rec.aspectRatio === undefined ||
    rec.liveBroadcastContent !== 'none'
  );
}

/**
 * Return a NEW array of records sorted ascending by sortTime (oldest
 * first). Does not mutate the input array. Ties are broken by videoId to keep
 * the ordering stable and deterministic across environments.
 * @param {Array<object>} records
 * @returns {Array<object>}
 */
export function sortAscending(records) {
  return records.slice().sort((r1, r2) => {
    const c = compareIso(sortTime(r1), sortTime(r2));
    if (c !== 0) return c;
    // Deterministic tie-break.
    if (r1.videoId < r2.videoId) return -1;
    if (r1.videoId > r2.videoId) return 1;
    return 0;
  });
}

/**
 * Return true if a record belongs in the active window: its sortTime strictly
 * newer than the cutoff. sortTime === cutoff is OUT (considered handled/pruned).
 * A null/empty cutoff means "no cutoff" and everything is in-window.
 * @param {object} record
 * @param {string|null|undefined} cutoff ISO timestamp
 * @returns {boolean}
 */
export function isAfterCutoff(record, cutoff) {
  if (!cutoff) return true;
  return compareIso(sortTime(record), cutoff) > 0;
}

/**
 * Compute the queue view: all records that are strictly newer than the cutoff
 * AND still in state 'new', sorted ascending by sortTime (oldest first).
 * @param {Array<object>} records
 * @param {string|null|undefined} cutoff ISO timestamp
 * @returns {Array<object>}
 */
export function computeQueue(records, cutoff) {
  const filtered = records.filter(
    (r) => r.state === STATE_NEW && isAfterCutoff(r, cutoff)
  );
  return sortAscending(filtered);
}

/**
 * Compute the RENDER list: all records strictly newer than the cutoff,
 * REGARDLESS of state (new / skipped), sorted ascending by
 * sortTime (oldest first). Unlike computeQueue this KEEPS marked videos in
 * the list (they are greyed out in the UI) until a reload advances the cutoff
 * and prunes the contiguous handled prefix. Pure; does not mutate the input.
 * @param {Array<object>} records
 * @param {string|null|undefined} cutoff ISO timestamp
 * @returns {Array<object>}
 */
export function computeVisible(records, cutoff) {
  const filtered = records.filter((r) => isAfterCutoff(r, cutoff));
  return sortAscending(filtered);
}

/**
 * The next auto-play candidate AFTER `currentVideoId` in an ascending
 * (oldest->newest) list: the first record whose state === 'new' (which skips any
 * handled 'skipped' video) AND is embeddable (embeddable !== false).
 * If `currentVideoId` is not in the list, the search starts from the beginning
 * (graceful). Returns null when nothing eligible remains. Pure.
 * @param {Array<object>} sorted visible records, ascending by sortTime
 * @param {string} currentVideoId
 * @param {number} [nowMs] epoch millis, for the unaired check (see isPlayable)
 * @returns {object|null}
 */
export function nextPlayable(sorted, currentVideoId, nowMs) {
  const list = Array.isArray(sorted) ? sorted : [];
  const idx = list.findIndex((r) => r && r.videoId === currentVideoId);
  const start = idx < 0 ? 0 : idx + 1;
  for (let k = start; k < list.length; k++) {
    if (isPlayable(list[k], nowMs)) return list[k];
  }
  return null;
}

/**
 * The single eligibility rule shared by nextPlayable and firstPlayable: a record
 * is playable when it is still 'new' (skips any handled video), embeddable
 * (embeddable !== false — undefined means "not known to be blocked") and, given
 * a `nowMs`, not unaired (isUnaired).
 * @param {object|null|undefined} r
 * @param {number} [nowMs] epoch millis; omitted skips the unaired check
 * @returns {boolean}
 */
function isPlayable(r, nowMs) {
  return (
    !!r &&
    r.state === STATE_NEW &&
    r.embeddable !== false &&
    !(typeof nowMs === 'number' && isUnaired(r, nowMs))
  );
}

/**
 * The FIRST playable record in an ascending (oldest->newest) list — same
 * eligibility rule as nextPlayable, but scanning from the head instead of from a
 * current video. This is what the player's "Start the queue" button plays: the
 * oldest still-'new', embeddable video. Returns null when nothing is eligible
 * (empty list, everything handled, or every remaining video non-embeddable).
 * Pure; does not mutate.
 * @param {Array<object>} sorted visible records, ascending by sortTime
 * @param {number} [nowMs] epoch millis, for the unaired check (see isPlayable)
 * @returns {object|null}
 */
export function firstPlayable(sorted, nowMs) {
  const list = Array.isArray(sorted) ? sorted : [];
  for (let k = 0; k < list.length; k++) {
    if (isPlayable(list[k], nowMs)) return list[k];
  }
  return null;
}

/**
 * The LAST handled ("skipped") record in an ascending (oldest->newest) list —
 * i.e. the latest one in render order. "Handled" follows the app-wide convention:
 * state !== 'new' (STATE_SKIPPED is the only handled state). Callers pass the
 * list they actually render, so any active view filter (Hide skipped) or display
 * windowing is already applied by the caller and honoured here. Returns null when
 * the list is empty or holds no handled record. Pure; does not mutate.
 * @param {Array<object>} records rendered records, ascending by sortTime
 * @returns {object|null} the last handled record, or null
 */
export function lastSkipped(records) {
  const list = Array.isArray(records) ? records : [];
  for (let k = list.length - 1; k >= 0; k--) {
    const r = list[k];
    if (r && r.state !== STATE_NEW) return r;
  }
  return null;
}

/**
 * Given the id order BEFORE a re-render and the ids that SURVIVED it, pick the
 * id that stands in for `anchorId` — the user's place in the list. The anchor
 * itself if it survived; otherwise the first survivor AFTER it, else the
 * nearest survivor BEFORE it. Forward-first, the same preference the removal
 * rescue uses when a marked card leaves under the cursor.
 *
 * Returns null when nothing survived, and also when the anchor is null or is
 * not in `orderedIds` at all: that is an honest "no opinion" rather than a
 * guess, and callers already fall back to the first card.
 *
 * `survivingIds` may be a Set or an array. Pure; mutates nothing.
 * @param {Array<string>} orderedIds ids in render order, before the re-render
 * @param {string|null|undefined} anchorId the id the user's place was at
 * @param {Set<string>|Array<string>|null|undefined} survivingIds ids still rendered
 * @returns {string|null}
 */
export function nearestSurvivor(orderedIds, anchorId, survivingIds) {
  const order = Array.isArray(orderedIds) ? orderedIds : [];
  const alive =
    survivingIds instanceof Set ? survivingIds : new Set(Array.isArray(survivingIds) ? survivingIds : []);
  if (!anchorId) return null;
  const at = order.indexOf(anchorId);
  if (at < 0) return null;
  if (alive.has(anchorId)) return anchorId;
  for (let k = at + 1; k < order.length; k++) {
    if (alive.has(order[k])) return order[k];
  }
  for (let k = at - 1; k >= 0; k--) {
    if (alive.has(order[k])) return order[k];
  }
  return null;
}

/**
 * The order in which to TRY the other panes when stepping the pane cycle in
 * `dir` (-1 = previous, +1 = next) from pane `from` of `len`. Every other pane
 * exactly once, nearest first, WRAPPING past either end — so the caller can take
 * the first one that will actually accept focus, and a pane whose controls are
 * all hidden or disabled is skipped rather than swallowing the key.
 *
 * The origin is never a candidate, which is what makes a cycle of one (and of
 * none) an empty list: there is nowhere else to go, so the caller declines the
 * key and it keeps whatever native meaning it had.
 *
 * Pure index arithmetic — it knows nothing about focus, which is the whole
 * reason it can be tested. Tolerant of a nonsense `len` (anything but a
 * positive integer reads as an empty cycle) and of a `from` outside the cycle,
 * which wraps into it.
 * @param {number} len how many panes the page has
 * @param {number} from the index the step starts at
 * @param {number} dir -1 = previous, +1 = next
 * @returns {number[]} indices to try, in order, excluding `from`
 */
export function paneCandidates(len, from, dir) {
  const n = Number.isInteger(len) && len > 0 ? len : 0;
  if (n < 2) return [];
  const step = dir < 0 ? -1 : 1;
  const start = Number.isInteger(from) ? ((from % n) + n) % n : 0;
  const out = [];
  for (let k = 1; k < n; k++) out.push((((start + step * k) % n) + n) % n);
  return out;
}

// The character keys the three keydown tables bind, and so the only characters
// `normalizeKey` may hand back from a key's PHYSICAL position. Characters only:
// Escape, the arrows, PageUp/PageDown, Home/End, Enter and Space report the same
// e.key on every layout and must fall through the fallback untouched.
const SHORTCUT_CHARS = new Set([
  'x', 't', 'p', 'l', 'n', 'm', 'f', // card and player gestures
  '1', '5', '2', // the speed presets
  '/', '[', ']', // the pane keys
  '\\', // the door into the player frame
  '-', '=', '+', // the speed cycle
]);

// Physical position -> the US-QWERTY character sitting there, for the
// PUNCTUATION the tables bind. Letters and digits are derived instead (KeyX ->
// 'x', Digit1 -> '1'), so a future letter or digit shortcut needs no entry.
const PUNCTUATION_CODES = new Map([
  ['Slash', '/'],
  ['BracketLeft', '['],
  ['BracketRight', ']'],
  ['Minus', '-'],
  ['Equal', '='],
  ['Backslash', '\\'],
]);

/**
 * The US-QWERTY character at a physical key position, or '' for a position that
 * carries no character at all (Escape, the arrows, Enter, Space, F1-F12).
 * @param {string} code a KeyboardEvent.code
 * @returns {string}
 */
function physicalChar(code) {
  if (/^Key[A-Z]$/.test(code)) return code[3].toLowerCase();
  if (/^Digit[0-9]$/.test(code)) return code[5];
  return PUNCTUATION_CODES.get(code) || '';
}

/**
 * The shortcut character a keydown MEANS, whatever keyboard layout is active:
 * the character the layout PRODUCES when that is a bound shortcut, else the one
 * at the key's PHYSICAL position when THAT is, else the produced character
 * unchanged.
 *
 * e.key alone is only ever what the layout produces, so on a Cyrillic, Greek,
 * Hebrew or Arabic layout it is never a latin letter and every letter shortcut
 * dies the moment the user switches input. e.code is the physical position,
 * named against US-QWERTY and layout-independent, which rescues exactly those —
 * one entry per shortcut, never one per language.
 *
 * PRECEDENCE IS THE DESIGN. What the layout PRINTS wins, so Dvorak, AZERTY and
 * QWERTZ users get the letters on their own keycaps; the physical fallback runs
 * only when the produced character is no shortcut at all, which is the
 * non-latin case that has no keycap to match. Reversed, the shortcuts would
 * scatter across every latin non-QWERTY layout. The accepted cost is that a
 * Dvorak user also triggers Skip from the cap printed 'b', which sits where
 * QWERTY's 'x' does.
 *
 * Pure — it reads two fields off its argument and touches no global, which is
 * what lets the whole mapping be tested without a KeyboardEvent.
 * @param {{key: string, code?: string}} e a keydown event
 * @returns {string} the lowercased character the tables switch on
 */
export function normalizeKey(e) {
  const key = String((e && e.key) || '').toLowerCase();
  if (SHORTCUT_CHARS.has(key)) return key;
  const physical = physicalChar((e && e.code) || '');
  return SHORTCUT_CHARS.has(physical) ? physical : key;
}

/**
 * Compute the live CUTOFF marker: the boundary of the contiguous handled prefix
 * among the currently-present videos — "everything up to here is handled; the
 * first UNMARKED video is just after it."
 *
 * Sort ascending (tie-safe). Walk from the oldest present video (strictly after
 * `floor`): while it is handled (state !== 'new') advance the result to
 * its sortTime; stop at the first 'new'. TIE-SAFETY: the result is always
 * STRICTLY LESS than the earliest still-'new' video's sortTime, so a handled
 * video sharing a timestamp with a 'new' one never pulls the cutoff onto (or
 * past) that 'new' video. If the oldest present video is 'new' (or there are no
 * records), returns `floor`. The result is ALWAYS >= floor.
 *
 * Unlike a forward-only advance, this recomputes from `floor` every call, so it
 * can move BACK when a video inside the handled prefix is un-marked. Pure.
 *
 * @param {Array<object>} records
 * @param {string|null|undefined} floor deletion/fetch boundary (lower bound)
 * @returns {string|null} the cutoff marker ISO (>= floor)
 */
export function computeCutoff(records, floor) {
  const base = floor == null ? null : floor;
  const sorted = sortAscending(records);

  // Earliest still-'new' record strictly after the floor — the cutoff must never
  // reach it (tie-safety).
  let firstNewTs = null;
  for (const rec of sorted) {
    if (!isAfterCutoff(rec, base)) continue;
    if (rec.state === STATE_NEW) {
      firstNewTs = sortTime(rec);
      break;
    }
  }

  // Walk the contiguous handled prefix (only records strictly after the floor).
  let result = base;
  for (const rec of sorted) {
    if (!isAfterCutoff(rec, base)) continue; // at/before floor: ignore
    if (rec.state === STATE_NEW) break; // first unmarked video: stop
    if (firstNewTs != null && compareIso(sortTime(rec), firstNewTs) >= 0) {
      // Ties (or is newer than) the earliest 'new' video: don't advance onto it.
      break;
    }
    result = sortTime(rec);
  }
  return result;
}

/**
 * The deletion set for CLEANUP: every record with sortTime <= cutoff. Pure;
 * does not mutate.
 * @param {Array<object>} records
 * @param {string|null|undefined} cutoff
 * @returns {Array<object>} records to delete
 */
export function videosToClean(records, cutoff) {
  if (cutoff == null) return [];
  return records.filter((r) => compareIso(sortTime(r), cutoff) <= 0);
}

/**
 * Derive the uploads playlist id from a channel id by replacing the leading
 * "UC" with "UU". Returns null if the channelId does not start with "UC"
 * (caller should fall back to channels.list in that rare case).
 * @param {string} channelId
 * @returns {string|null}
 */
export function uploadsPlaylistId(channelId) {
  if (typeof channelId === 'string' && channelId.startsWith('UC')) {
    return 'UU' + channelId.slice(2);
  }
  return null;
}

/**
 * Default cutoff: N days ago from a reference instant, as an ISO string.
 * Pure helper (accepts the "now" value so it is deterministic in tests).
 * @param {number} days
 * @param {number} [nowMs=Date.now-like] reference epoch millis
 * @returns {string} ISO timestamp
 */
export function daysAgoIso(days, nowMs) {
  const base = typeof nowMs === 'number' ? nowMs : 0;
  return new Date(base - days * 24 * 60 * 60 * 1000).toISOString();
}

/**
 * Lower bound for an INCREMENTAL refresh: only pull uploads newer than what we
 * already have. Returns `floor` when there are no stored records (so the first
 * run behaves like a full refresh). Otherwise takes the NEWEST stored
 * publishedAt, subtracts `bufferMs` (a lag safety margin), and returns the LATER
 * of that and `floor` — the result is ALWAYS >= floor. publishedAt, NEVER
 * sortTime: this bounds a playlist fetch, which knows only publishedAt, and an
 * unaired premiere's future sortTime would push the bound past everything. Pure.
 * @param {Array<object>} records stored video records
 * @param {string|null|undefined} floor the deletion/fetch floor (lower bound)
 * @param {number} bufferMs safety buffer subtracted from the newest timestamp
 * @returns {string|null} ISO lower bound (>= floor), or floor when no records
 */
export function incrementalSince(records, floor, bufferMs) {
  let newestMs = null;
  for (const rec of records || []) {
    const t = rec && rec.publishedAt ? Date.parse(rec.publishedAt) : NaN;
    if (!Number.isNaN(t) && (newestMs === null || t > newestMs)) newestMs = t;
  }
  if (newestMs === null) return floor; // no dated records: full refresh from floor

  const buffered = new Date(newestMs - (Number(bufferMs) || 0)).toISOString();
  // Clamp to the floor: never fetch below it.
  if (floor == null) return buffered;
  return compareIso(buffered, floor) >= 0 ? buffered : floor;
}

// ---------------------------------------------------------------------------
// Duration + shape helpers (video length and Shorts badges)
// ---------------------------------------------------------------------------

/**
 * Parse an ISO-8601 duration (YouTube's contentDetails.duration, e.g. "PT1H2M3S",
 * "PT4M13S", "PT45S") into a whole number of seconds. Returns 0 for missing,
 * zero, or unparseable input. Pure.
 * @param {string} iso
 * @returns {number} seconds
 */
export function parseIsoDuration(iso) {
  if (typeof iso !== 'string') return 0;
  const m = iso.match(/^(-)?P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/);
  if (!m) return 0;
  const sign = m[1] ? -1 : 1;
  const days = parseInt(m[2] || '0', 10);
  const hours = parseInt(m[3] || '0', 10);
  const mins = parseInt(m[4] || '0', 10);
  const secs = parseInt(m[5] || '0', 10);
  return sign * (((days * 24 + hours) * 60 + mins) * 60 + secs);
}

/**
 * Format a number of seconds as "M:SS" (under an hour) or "H:MM:SS". Pure.
 * @param {number} seconds
 * @returns {string}
 */
export function formatDuration(seconds) {
  const total = Math.max(0, Math.floor(Number(seconds) || 0));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const ss = String(s).padStart(2, '0');
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${ss}`;
  return `${m}:${ss}`;
}

/**
 * A video's width / height from videos.list's player.embedWidth / embedHeight,
 * which arrive as STRINGS. Null when either is missing or not a positive number:
 * YouTube omits both for a video whose shape it does not know. Pure.
 * @param {string|number|undefined} width
 * @param {string|number|undefined} height
 * @returns {number|null}
 */
export function parseAspectRatio(width, height) {
  const w = Number(width);
  const h = Number(height);
  return w > 0 && h > 0 ? w / h : null;
}

/**
 * Whether a video is a YouTube Short, by YouTube's own definition: vertical or
 * square, and no longer than SHORTS_MAX_SECONDS. With no known shape — the API
 * can omit it, and a stash record is never re-fetched to learn it — length alone
 * decides, at the tighter SHORTS_UNKNOWN_SHAPE_MAX_SECONDS. An unknown duration
 * is never short. Pure.
 * @param {{durationSeconds?:number, aspectRatio?:(number|null)}} rec
 * @returns {boolean}
 */
export function isShort(rec) {
  const { durationSeconds, aspectRatio } = rec;
  if (typeof durationSeconds !== 'number' || !(durationSeconds > 0)) return false;
  if (typeof aspectRatio !== 'number') {
    return durationSeconds <= SHORTS_UNKNOWN_SHAPE_MAX_SECONDS;
  }
  return aspectRatio <= 1 && durationSeconds <= SHORTS_MAX_SECONDS;
}

/**
 * Where playback should START for resume. Returns `positionSeconds` only when it
 * is a meaningful mid-point: strictly greater than RESUME_MIN_SECONDS and — when
 * the duration is known — at least RESUME_END_MARGIN_SECONDS before the end.
 * Otherwise returns 0 (start from the beginning). Handles missing / non-finite
 * values gracefully. Pure.
 * @param {number} positionSeconds
 * @param {number} [durationSeconds]
 * @returns {number} start-at seconds (0 = from the beginning)
 */
export function resumeStart(positionSeconds, durationSeconds) {
  const pos = Number(positionSeconds);
  if (!Number.isFinite(pos) || pos <= RESUME_MIN_SECONDS) return 0;
  const dur = Number(durationSeconds);
  if (Number.isFinite(dur) && dur > 0 && pos >= dur - RESUME_END_MARGIN_SECONDS) {
    return 0; // at/near the end (or past the duration): start over
  }
  return Math.floor(pos);
}

/**
 * The playback speed to use when a video plays, in PRIORITY order:
 *   1. the video's per-video `preferredSpeed`, when it is a valid preset (1/1.5/2);
 *   2. else the user's `defaultSpeed` setting, when it is a valid preset;
 *   3. else `currentSpeed` — retain the speed carried over from the previous video.
 * "valid" means exactly one of 1 / 1.5 / 2. Pure.
 * @param {number|undefined|null} preferredSpeed per-video preference
 * @param {number|undefined|null} defaultSpeed user's default-speed setting (null = unset)
 * @param {number} currentSpeed the current/global speed (previous video's speed)
 * @returns {number}
 */
export function effectiveSpeed(preferredSpeed, defaultSpeed, currentSpeed) {
  const isPreset = (s) => s === 1 || s === 1.5 || s === 2;
  if (isPreset(preferredSpeed)) return preferredSpeed;
  if (isPreset(defaultSpeed)) return defaultSpeed;
  return currentSpeed;
}

// ---------------------------------------------------------------------------
// Channel helpers (channel list page + per-channel fetch preferences)
// ---------------------------------------------------------------------------

/**
 * Flatten a channels map (channelId -> { title, avatarUrl }) into an array of
 * { channelId, title, avatarUrl } sorted alphabetically by title
 * (case-insensitive localeCompare), tie-broken by channelId so the order is
 * deterministic. Missing fields become ''. Pure.
 * @param {Record<string,{title?:string,avatarUrl?:string}>|null|undefined} channels
 * @returns {Array<{channelId:string,title:string,avatarUrl:string}>}
 */
export function sortChannels(channels) {
  const entries = Object.entries(channels || {}).map(([channelId, ch]) => ({
    channelId,
    title: (ch && ch.title) || '',
    avatarUrl: (ch && ch.avatarUrl) || '',
  }));
  return entries.sort((a, b) => {
    const c = a.title.toLowerCase().localeCompare(b.title.toLowerCase());
    if (c !== 0) return c;
    if (a.channelId < b.channelId) return -1;
    if (a.channelId > b.channelId) return 1;
    return 0;
  });
}
/**
 * Resolve the channel display info for a SUBSCRIPTION record from the channels
 * map ALONE (yqa_channels, keyed by channelId) — an avatar carried on the record
 * itself is deliberately IGNORED here, and that is what keeps this policy
 * genuinely distinct from the stash one below. Subscription records are written
 * by the refresh path and carry no avatar of their own, while the map is
 * rewritten by every refresh, so the map is the single authority: a video stored
 * before its channel had an avatar self-heals on the next render, for free.
 * The TITLE still falls back from the record to the map, so a record stored
 * without one shows the name the map knows instead of nothing.
 * Pure — the caller supplies the map, and owns whether it is a fresh read or a
 * snapshot.
 * @param {object|null|undefined} rec video record
 * @param {Record<string,{title?:string,avatarUrl?:string}>|null|undefined} channels
 * @returns {{title:string,avatarUrl:string}} either may be '' when nothing resolves
 */
export function subscriptionChannelInfo(rec, channels) {
  const ch = channelEntry(rec, channels);
  return {
    title: (rec && rec.channelTitle) || (ch && ch.title) || '',
    avatarUrl: (ch && ch.avatarUrl) || '',
  };
}

/**
 * Resolve the channel display info for a STASH record: the avatar the record
 * carries ITSELF (`channelAvatarUrl`) wins, and the channels map is only the
 * fallback. The record-carried copy is what frees the stash from yqa_channels —
 * pruneChannels may drop the entry of a channel a stashed video still references,
 * and that card must keep its picture. The fallback is load-bearing all the same:
 * records stashed before avatars were captured, and ones whose avatar fetch
 * failed, have nothing of their own and resolve through the map. The TITLE falls
 * back from the record to the map, exactly as above. Pure.
 * @param {object|null|undefined} rec stash record (may carry `channelAvatarUrl`)
 * @param {Record<string,{title?:string,avatarUrl?:string}>|null|undefined} channels
 * @returns {{title:string,avatarUrl:string}} either may be '' when nothing resolves
 */
export function stashChannelInfo(rec, channels) {
  const ch = channelEntry(rec, channels);
  return {
    title: (rec && rec.channelTitle) || (ch && ch.title) || '',
    avatarUrl: (rec && rec.channelAvatarUrl) || (ch && ch.avatarUrl) || '',
  };
}

/**
 * The channels-map entry for a record's channel, or null — the ONE lookup both
 * resolvers above share, so "which key, and when is there no entry" is written
 * down once. Tolerant of a missing record, a missing/blank channelId, and a
 * missing or non-object (or array) map.
 * @param {object|null|undefined} rec
 * @param {*} channels
 * @returns {{title?:string,avatarUrl?:string}|null}
 */
function channelEntry(rec, channels) {
  const id = rec && rec.channelId;
  if (!id) return null;
  if (!channels || typeof channels !== 'object' || Array.isArray(channels)) return null;
  return channels[id] || null;
}

/**
 * True when a channel is marked ignored in the prefs map — its uploads are
 * skipped entirely on future fetches ("Fetch new" leaves its stored records,
 * "Refresh all" drops them). Pure.
 * @param {Record<string,{ignored?:boolean,speed?:number}>|null|undefined} prefs
 * @param {string} channelId
 * @returns {boolean}
 */
export function isChannelIgnored(prefs, channelId) {
  const p = prefs && channelId ? prefs[channelId] : null;
  return !!(p && p.ignored === true);
}

/**
 * A channel's preferred speed when it is a valid preset (1/1.5/2), else
 * undefined (no preference). Pure.
 * @param {Record<string,{ignored?:boolean,speed?:number}>|null|undefined} prefs
 * @param {string} channelId
 * @returns {number|undefined}
 */
export function channelPreferredSpeed(prefs, channelId) {
  const p = prefs && channelId ? prefs[channelId] : null;
  const s = p ? p.speed : undefined;
  return s === 1 || s === 1.5 || s === 2 ? s : undefined;
}

/**
 * Fill in each channel's preferred speed on the records that do not have one:
 * a record whose `preferredSpeed` is unset (undefined/null) and whose channel
 * has a preferred speed gets that speed. A record that already carries an
 * explicit `preferredSpeed` is NEVER overwritten or cleared, and records of
 * IGNORED channels (or of channels with no speed pref) are left exactly as they
 * are.
 *
 * `onlyVideoIds` limits which records are ELIGIBLE for the fill (a Set or array
 * of videoIds); null/undefined means every record is. "Refresh all" passes null
 * (fill the whole stored set), while "Fetch new" passes just the videoIds it
 * newly inserted, so an incremental fetch never re-speeds already-stored videos.
 *
 * Returns a NEW array; unchanged records are passed through by reference and
 * nothing is mutated. Pure.
 * @param {Array<object>} records
 * @param {Record<string,{ignored?:boolean,speed?:number}>|null|undefined} prefs
 * @param {Set<string>|Array<string>|null|undefined} [onlyVideoIds] eligible ids
 * @returns {Array<object>}
 */
export function applyChannelSpeeds(records, prefs, onlyVideoIds) {
  const list = Array.isArray(records) ? records : [];
  const only =
    onlyVideoIds == null
      ? null
      : onlyVideoIds instanceof Set
        ? onlyVideoIds
        : new Set(onlyVideoIds);
  return list.map((rec) => {
    if (!rec || rec.preferredSpeed != null) return rec;
    if (only && !only.has(rec.videoId)) return rec;
    if (isChannelIgnored(prefs, rec.channelId)) return rec;
    const speed = channelPreferredSpeed(prefs, rec.channelId);
    return speed === undefined ? rec : { ...rec, preferredSpeed: speed };
  });
}

/**
 * Return a NEW prefs map with `patch` applied to `channelId`, storing only
 * non-default values: `ignored` is kept only when exactly true, `speed` only
 * when a valid preset (1/1.5/2) — anything else REMOVES the key. A per-channel
 * object left empty is dropped from the map. Neither input is mutated. Pure.
 * @param {Record<string,{ignored?:boolean,speed?:number}>|null|undefined} prefs
 * @param {string} channelId
 * @param {{ignored?:boolean,speed?:(number|undefined)}} patch
 * @returns {Record<string,{ignored?:boolean,speed?:number}>}
 */
export function setChannelPref(prefs, channelId, patch) {
  const next = { ...(prefs || {}) };
  if (!channelId) return next;
  const p = patch || {};
  // A non-object stored value (hand-edited/foreign) is treated as empty rather
  // than spread (a string would leak its characters as index keys and the entry
  // could then never be dropped).
  const prev = next[channelId];
  const cur =
    prev && typeof prev === 'object' && !Array.isArray(prev) ? { ...prev } : {};
  if ('ignored' in p) {
    if (p.ignored === true) cur.ignored = true;
    else delete cur.ignored;
  }
  if ('speed' in p) {
    const s = p.speed;
    if (s === 1 || s === 1.5 || s === 2) cur.speed = s;
    else delete cur.speed;
  }
  if (Object.keys(cur).length === 0) delete next[channelId];
  else next[channelId] = cur;
  return next;
}

/**
 * Prune the stored channel map (and the matching per-channel prefs) of channels
 * that are gone. A channel is removed only when BOTH hold: its channelId is
 * ABSENT from the freshly-fetched subscriptions, AND no stored record still
 * belongs to it. A channel with videos still in the queue therefore KEEPS its
 * entry — its cards need the avatar/title — and drops on a later refresh once
 * those videos drain.
 *
 * The sweep covers the UNION of both maps (deduped; channel keys first, then
 * prefs-only keys), so an ORPHAN prefs entry — one with no channels entry at
 * all — is judged by those same two conditions instead of lingering forever.
 *
 * DEFENSIVE: an empty (or non-array, or all-malformed) `subs` prunes NOTHING —
 * an empty subscriptions list reads as a failed/suspect fetch, never as
 * "unsubscribed from everything".
 *
 * Neither input is mutated, and neither is normalized on the caller's behalf:
 * this helper PRUNES, nothing more. Whatever is not pruned comes back VERBATIM
 * by identity — the `channels` and `prefs` arguments themselves when nothing is
 * pruned, and either one alone when only the OTHER map lost an entry, malformed
 * or absent ones included. So the caller can compare identities to skip the
 * writes it does not need, and can never be handed a map this helper invented.
 * Pure.
 *
 * @param {Record<string,{title?:string,avatarUrl?:string}>|null|undefined} channels
 * @param {Record<string,{ignored?:boolean,speed?:number}>|null|undefined} prefs
 * @param {Array<{channelId?:string}>|null|undefined} subs freshly fetched subscriptions
 * @param {Array<object>|null|undefined} records stored video records
 * @returns {{channels:*,prefs:*,removed:Array<string>}} a pruned map is a fresh
 *   object, an unpruned one is the argument as given; removed = pruned channelIds
 */
export function pruneChannels(channels, prefs, subs, records) {
  const chanMap =
    channels && typeof channels === 'object' && !Array.isArray(channels)
      ? channels
      : {};
  const prefMap =
    prefs && typeof prefs === 'object' && !Array.isArray(prefs) ? prefs : {};
  // The RAW arguments, not the normalized maps: an untouched input is handed
  // back exactly as it came in (see the identity contract above).
  const unchanged = { channels, prefs, removed: [] };

  // A missing/empty subscriptions list means the fetch failed, not that every
  // subscription is gone: prune nothing.
  if (!Array.isArray(subs) || subs.length === 0) return unchanged;
  const subscribed = new Set();
  for (const s of subs) {
    if (s && s.channelId) subscribed.add(s.channelId);
  }
  if (subscribed.size === 0) return unchanged; // only malformed entries: same as a failed fetch

  // Channels that still own at least one stored video keep their entry.
  const withVideos = new Set();
  for (const r of records || []) {
    if (r && r.channelId) withVideos.add(r.channelId);
  }

  // Candidates are the UNION of both maps, so a prefs entry with no channels
  // entry (an orphan — hand-edited storage, or predating pruning) sweeps out on
  // the very same two conditions. Deduped, channels keys first then prefs-only
  // keys, each in insertion order: `removed` is deterministic.
  const has = (map, id) => Object.prototype.hasOwnProperty.call(map, id);
  const candidates = Object.keys(chanMap).concat(
    Object.keys(prefMap).filter((id) => !has(chanMap, id))
  );
  const removed = candidates.filter(
    (id) => !subscribed.has(id) && !withVideos.has(id)
  );
  if (removed.length === 0) return unchanged;

  const nextChannels = { ...chanMap };
  const nextPrefs = { ...prefMap };
  let channelsChanged = false;
  let prefsChanged = false;
  for (const id of removed) {
    if (has(chanMap, id)) {
      delete nextChannels[id];
      channelsChanged = true;
    }
    if (has(prefMap, id)) {
      delete nextPrefs[id];
      prefsChanged = true;
    }
  }
  return {
    channels: channelsChanged ? nextChannels : channels,
    prefs: prefsChanged ? nextPrefs : prefs,
    removed,
  };
}

/**
 * The deletion set for "Refresh all"'s sweep of the channels it does NOT mirror:
 * the videoId of every stored record whose channelId is ABSENT from the
 * freshly-fetched subscriptions OR marked ignored in `prefs` — whatever the
 * record's state. A channel you left is simply gone, and Ignore means "stop
 * fetching, and the backlog goes on the next Refresh all". A record carrying no
 * channelId is never selected: it cannot be known unmirrored. The complement of
 * pruneChannels's "still has videos" condition, so running this first is what
 * lets that prune drop an unsubscribed channel in the same pass — an ignored one
 * is still subscribed, so its entry stays, which is how it gets un-ignored.
 *
 * DEFENSIVE, on the same rule as pruneChannels: an empty (or non-array, or
 * all-malformed) `subs` selects NOTHING — an empty subscriptions list reads as a
 * failed/suspect fetch, never as "unsubscribed from everything". Pure.
 *
 * @param {Array<object>|null|undefined} records stored video records
 * @param {Array<{channelId?:string}>|null|undefined} subs freshly fetched subscriptions
 * @param {Record<string,{ignored?:boolean,speed?:number}>|null|undefined} prefs per-channel prefs
 * @returns {Array<string>} videoIds to delete, in record order
 */
export function unmirroredVideoIds(records, subs, prefs) {
  if (!Array.isArray(subs) || subs.length === 0) return [];
  const subscribed = new Set();
  for (const s of subs) {
    if (s && s.channelId) subscribed.add(s.channelId);
  }
  if (subscribed.size === 0) return []; // only malformed entries: same as a failed fetch

  const ids = [];
  for (const r of records || []) {
    if (!r || !r.channelId || !r.videoId) continue;
    if (!subscribed.has(r.channelId) || isChannelIgnored(prefs, r.channelId)) ids.push(r.videoId);
  }
  return ids;
}

// ---------------------------------------------------------------------------
// Refresh reconcile (one channel's fetch applied to the stored set)
// ---------------------------------------------------------------------------

// The fields a FETCH owns. A matched record takes these from its incoming copy
// (late edits and renames show up) and keeps everything else — state,
// positionSeconds, preferredSpeed, liked, and the backfilled durationSeconds /
// embeddable / description — which only this app writes.
const FETCHED_FIELDS = ['title', 'channelId', 'channelTitle', 'publishedAt', 'thumbnailUrl'];

/**
 * A stored record refreshed from its incoming copy: the SAME object by identity
 * when no fetched field differs, else a copy carrying the incoming values. An
 * incoming field left undefined keeps the stored value.
 * @param {object} prev stored record
 * @param {object} inc incoming record
 * @returns {object}
 */
function refreshFetchedFields(prev, inc) {
  let next = prev;
  for (const f of FETCHED_FIELDS) {
    if (inc[f] !== undefined && inc[f] !== prev[f]) {
      if (next === prev) next = { ...prev };
      next[f] = inc[f];
    }
  }
  return next;
}

/**
 * Apply ONE channel's fetch to the stored record set, as one pure step. The
 * channel's uploads were paged down to `bound` (exclusive, on publishedAt — the
 * fetch's own inclusion rule, NOT isAfterCutoff's sortTime), so
 * `received` is that channel's complete window, and the stored set is brought
 * to it:
 *   - a stored record matched by videoId — wherever it sits, whichever channel
 *     it names — is refreshed from the incoming copy: its FETCHED_FIELDS only,
 *     its state and every other locally-owned field surviving;
 *   - an unmatched incoming record is INSERTED as 'new' (an explicit incoming
 *     state is kept);
 *   - with `reportMissing`, a stored record OF THIS CHANNEL inside the window
 *     that the fetch did not return is reported in `missingIds` — a removal
 *     CANDIDATE, kept in the set. Playlist position is upload order while the
 *     window is judged on the video's own publishedAt, so a premiere filed below
 *     the page where the walk stopped reads as missing without being gone; only
 *     a videos.list lookup can confirm it (see dropUnverified). Records at or
 *     before the bound, and other channels' records, are never reported —
 *     outside the window the fetch says nothing about them. A premiere
 *     announced below the bound but airing above it sits in the RENDER window
 *     yet not in this one: judged by sortTime, "not returned" would read as
 *     "missing";
 *   - the channel's preferred speed is filled (if-absent — an explicit per-video
 *     speed is never overwritten or cleared; see applyChannelSpeeds) onto the
 *     records just inserted, or with `sweepSpeeds` onto every record of the
 *     channel.
 * "Refresh all" runs it with both flags ON — its window is the floor, so the
 * channel's whole queue is authoritative; "Fetch new" with both OFF: add and
 * update only, nothing reported.
 *
 * Returns the new record set plus exactly what the caller has to write:
 * `changed` is every record object that is not one of the input's (refreshed,
 * inserted or speed-filled); `missingIds` is not a write. Untouched records
 * come back BY IDENTITY — the user may be mutating one mid-refresh — and when
 * nothing changed at all so does the `records` array itself. Neither input is
 * mutated. Pure.
 *
 * @param {Array<object>} records stored video records
 * @param {string} channelId the channel fetched
 * @param {Array<object>} received its fetched records (state omitted)
 * @param {string|null|undefined} bound the fetch's exclusive lower bound
 * @param {{reportMissing?:boolean,sweepSpeeds?:boolean,prefs?:(object|null)}} [options]
 *   both flags default to the "Fetch new" scope
 * @returns {{records:Array<object>,changed:Array<object>,missingIds:Array<string>,insertedIds:Array<string>}}
 */
export function reconcileChannel(
  records,
  channelId,
  received,
  bound,
  { reportMissing = false, sweepSpeeds = false, prefs = null } = {}
) {
  const stored = Array.isArray(records) ? records : [];
  const incoming = new Map();
  for (const v of Array.isArray(received) ? received : []) {
    if (v && v.videoId) incoming.set(v.videoId, v);
  }

  const missingIds = [];
  const insertedIds = [];
  const next = [];
  for (const rec of stored) {
    const inc = rec ? incoming.get(rec.videoId) : undefined;
    if (inc) {
      incoming.delete(rec.videoId); // matched, so not an insert
      next.push(refreshFetchedFields(rec, inc));
      continue;
    }
    if (
      reportMissing &&
      rec &&
      rec.channelId === channelId &&
      (!bound || compareIso(rec.publishedAt, bound) > 0)
    ) {
      missingIds.push(rec.videoId);
    }
    next.push(rec);
  }
  for (const inc of incoming.values()) {
    next.push({ ...inc, state: inc.state || STATE_NEW });
    insertedIds.push(inc.videoId);
  }

  const scope = sweepSpeeds
    ? next.filter((r) => r && r.channelId === channelId).map((r) => r.videoId)
    : insertedIds;
  const filled = applyChannelSpeeds(next, prefs, scope);

  const inputs = new Set(stored);
  const changed = filled.filter((r) => !inputs.has(r));
  if (changed.length === 0) return { records, changed, missingIds, insertedIds };
  return { records: filled, changed, missingIds, insertedIds };
}

/**
 * Apply a videos.list verification of removal candidates (reconcileChannel's
 * `missingIds`): drop from `records` every candidate the lookup did NOT return
 * — deleted or private — and keep everything it did, unlisted included. Only
 * records still present are dropped, so a candidate that has since gone is a
 * no-op; `removedIds` is exactly what went. Pass the lookup's result, never a
 * stand-in for a failed one: an absent id here READS AS DELETED, so a lookup
 * that did not complete must not reach this function at all.
 *
 * Untouched records come back BY IDENTITY, and when nothing goes so does the
 * `records` array itself. Pure; neither input is mutated.
 *
 * @param {Array<object>} records stored video records
 * @param {Iterable<string>} candidateIds the ids that were looked up
 * @param {{has:function(string):boolean}} found the ids videos.list returned (a Set or Map)
 * @returns {{records:Array<object>,removedIds:Array<string>}}
 */
export function dropUnverified(records, candidateIds, found) {
  const stored = Array.isArray(records) ? records : [];
  const gone = new Set();
  for (const id of candidateIds || []) {
    if (id && !(found && found.has(id))) gone.add(id);
  }
  const removedIds = [];
  const next = stored.filter((r) => {
    if (!r || !gone.has(r.videoId)) return true;
    removedIds.push(r.videoId);
    return false;
  });
  if (removedIds.length === 0) return { records, removedIds };
  return { records: next, removedIds };
}

// ---------------------------------------------------------------------------
// Description parsing (linkify timestamps + urls for the video description)
// ---------------------------------------------------------------------------

// A timestamp (M:SS / MM:SS / H:MM:SS / HH:MM:SS) OR an http(s) url. The `\w`
// boundaries keep a timestamp from matching when glued to surrounding
// digits/word-chars (e.g. "1234:56", "192:168", "v1:23x"); seconds are always
// 00-59 and, when an hours field is present, the minutes field is too.
const DESCRIPTION_TOKEN_RE =
  /(?<!\w)\d{1,2}:[0-5]\d(?::[0-5]\d)?(?!\w)|https?:\/\/\S+/g;

// Trailing sentence punctuation that belongs to the surrounding prose, not the url.
const URL_TRAILING_PUNCT_RE = /[.,)\]}!?]+$/;

/**
 * Split a video description into an ordered array of segments whose `text`
 * fields concatenate back to the exact input string. Segment shapes:
 *   { type:'text', text }                    — a plain run (may hold spaces/newlines)
 *   { type:'timestamp', text, seconds }      — `text` is the match, `seconds` its total
 *   { type:'url', text, url }                — `text` and `url` are the matched url
 * Empty / whitespace-only input returns []. Pure.
 * @param {string} text
 * @returns {Array<object>}
 */
export function parseDescription(text) {
  if (typeof text !== 'string' || text.trim() === '') return [];

  const segments = [];
  const re = new RegExp(DESCRIPTION_TOKEN_RE.source, 'g');
  let cursor = 0;
  let m;

  while ((m = re.exec(text)) !== null) {
    const start = m.index;
    const isUrl = /^https?:\/\//i.test(m[0]);

    // Strip trailing punctuation off urls so it stays in the surrounding text.
    let matched = m[0];
    if (isUrl) matched = matched.replace(URL_TRAILING_PUNCT_RE, '');
    const end = start + matched.length;

    if (start > cursor) {
      segments.push({ type: 'text', text: text.slice(cursor, start) });
    }

    if (isUrl) {
      segments.push({ type: 'url', text: matched, url: matched });
    } else {
      const parts = matched.split(':').map((p) => parseInt(p, 10));
      const [h, mm, ss] = parts.length === 3 ? parts : [0, parts[0], parts[1]];
      segments.push({ type: 'timestamp', text: matched, seconds: h * 3600 + mm * 60 + ss });
    }

    cursor = end;
    re.lastIndex = end; // reconsider any stripped punctuation as text
  }

  if (cursor < text.length) segments.push({ type: 'text', text: text.slice(cursor) });
  return segments;
}

// ---------------------------------------------------------------------------
// Stash (hand-added videos: paste a link, play it, remove it)
// ---------------------------------------------------------------------------

// A YouTube video id is exactly 11 chars of [A-Za-z0-9_-]. The trailing
// lookahead makes a LONGER run of id chars a REJECTION rather than a silent
// truncation to its first 11 characters.
const VIDEO_ID_RE_SRC = '([A-Za-z0-9_-]{11})(?![A-Za-z0-9_-])';
// Optional protocol: 'https:', 'http:', a bare '//' prefix, or nothing at all.
const PROTOCOL_RE_SRC = '(?:(?:https?:)?//)?';
const YT_HOST_RE_SRC = '(?:www\\.|m\\.|music\\.)?(?:youtube\\.com|youtube-nocookie\\.com)';
const YT_SHORT_HOST_RE_SRC = '(?:www\\.)?youtu\\.be';

// Every pattern is anchored at ^ so a lookalike host can never match: neither a
// PREFIX one ('evil-youtube.com/watch?v=...' — the anchor rejects it) nor a
// SUFFIX one ('youtube.com.evil.tld/watch?v=...' — the host is followed by '.'
// where the pattern requires '/'). The 'i' flag matters only for the HOST; the
// captured id is a slice of the input, so it always keeps its exact case.
const VIDEO_URL_PATTERNS = [
  // /watch?v=ID — 'v' need not be the first parameter, and anything may follow.
  new RegExp(
    '^' + PROTOCOL_RE_SRC + YT_HOST_RE_SRC + '/watch\\?(?:[^#]*&)?v=' + VIDEO_ID_RE_SRC,
    'i'
  ),
  // /shorts/ID, /embed/ID, /live/ID, /v/ID
  new RegExp(
    '^' + PROTOCOL_RE_SRC + YT_HOST_RE_SRC + '/(?:shorts|embed|live|v)/' + VIDEO_ID_RE_SRC,
    'i'
  ),
  // youtu.be/ID (a '?t=' / '?si=' suffix or a trailing '/' just ends the id).
  new RegExp('^' + PROTOCOL_RE_SRC + YT_SHORT_HOST_RE_SRC + '/' + VIDEO_ID_RE_SRC, 'i'),
  // A bare id pasted on its own.
  new RegExp('^' + VIDEO_ID_RE_SRC + '$'),
];

/**
 * Extract the 11-char video id from a pasted YouTube link (or from a bare id),
 * else null.
 *
 * REGEX, not `new URL()`, deliberately: `new URL('youtu.be/ID')` THROWS on
 * protocol-less input, which is an input we must accept; `URL` signals failure
 * by throwing when the normal outcome here is simply `null`; a bare id is not a
 * URL at all; and anchoring one alternation at ^ rules out lookalike hosts more
 * directly than parsing and then checking a hostname allow-list.
 *
 * Surrounding whitespace is trimmed (pastes carry newlines). Accepts an optional
 * protocol, the www./m./music. subdomains, youtube-nocookie.com, and a trailing
 * slash after the id. Pure.
 * @param {string} input a pasted URL or bare video id
 * @returns {string|null} the 11-char id, or null when nothing matches
 */
export function parseVideoId(input) {
  if (typeof input !== 'string') return null;
  const text = input.trim();
  if (text === '') return null;
  for (const re of VIDEO_URL_PATTERNS) {
    const m = re.exec(text);
    if (m) return m[1];
  }
  return null;
}

// A 't' or 'start' parameter, anywhere in the query or the fragment. The
// leading [?&#] is what stops 'time_continue=' and 'start_radio=' being read as
// one, and the trailing lookahead is what makes a non-integer value ('1m30s',
// '1.5') a REJECTION rather than a silent truncation to its leading digits.
const START_SECONDS_RE = /[?&#](?:t|start)=(\d+)s?(?=[&#]|$)/;

/**
 * Extract a pasted link's start offset in whole seconds, else null.
 *
 * Accepts only a plain count of seconds, with or without YouTube's trailing 's'
 * ('?t=42', '&t=42s', '/embed/ID?start=90'); a composite '1m30s' and any other
 * unparseable value are null, as is a 0 offset, which is nothing to seed. Pure.
 * @param {string} input a pasted URL or bare video id
 * @returns {number|null} whole seconds > 0, or null when there is no usable one
 */
export function parseStartSeconds(input) {
  if (typeof input !== 'string') return null;
  const m = START_SECONDS_RE.exec(input.trim());
  if (!m) return null;
  const seconds = Number.parseInt(m[1], 10);
  return Number.isSafeInteger(seconds) && seconds > 0 ? seconds : null;
}

// Anchored for the same reasons as VIDEO_URL_PATTERNS. Only the /playlist page
// form: a watch link that ALSO names a list is a video add (parseVideoId runs
// first and wins). The bare form takes only the prefixes a user can copy out of
// a playlist URL, and needs 12+ chars, so it can never meet an 11-char video id.
const PLAYLIST_URL_PATTERNS = [
  new RegExp(
    '^' + PROTOCOL_RE_SRC + YT_HOST_RE_SRC + '/playlist/?\\?(?:[^#]*&)?list=([A-Za-z0-9_-]+)(?=[&#/]|$)',
    'i'
  ),
  /^((?:PL|UU|FL|OLAK5uy_)[A-Za-z0-9_-]{10,})$/,
];

/**
 * Extract the playlist id from a pasted `youtube.com/playlist?list=ID` link (or
 * a bare `PL…`-style id), else null. The stash form tries parseVideoId FIRST, so
 * a link naming both a video and a list adds the video. The id is returned as
 * given, Mixes and Watch Later included — unreadablePlaylist says which those
 * are. Regex, not `new URL()`, for parseVideoId's reasons. Pure.
 * @param {string} input
 * @returns {string|null}
 */
export function parsePlaylistId(input) {
  if (typeof input !== 'string') return null;
  const text = input.trim();
  for (const re of PLAYLIST_URL_PATTERNS) {
    const m = re.exec(text);
    if (m) return m[1];
  }
  return null;
}

/**
 * Why the Data API cannot list this playlist's videos, or null when it can:
 * 'mix' for an auto-generated Mix (an `RD…` id) and 'watchLater' for `WL`, both
 * of which playlistItems.list will not return. Checked before any request, so a
 * signed-out user is not sent through a sign-in popup to be told no. Pure.
 * @param {string|null} playlistId
 * @returns {'mix'|'watchLater'|null}
 */
export function unreadablePlaylist(playlistId) {
  if (typeof playlistId !== 'string') return null;
  if (playlistId === 'WL') return 'watchLater';
  if (playlistId.startsWith('RD')) return 'mix';
  return null;
}

/**
 * The instant a stash record was added, in epoch millis, with a MISSING or
 * UNPARSEABLE `addedAt` mapped to +Infinity so it sorts LAST. Accepts the ISO
 * string the app writes, and tolerates a raw epoch-millis number.
 * @param {object|null|undefined} rec
 * @returns {number}
 */
function addedAtMs(rec) {
  const v = rec ? rec.addedAt : undefined;
  if (typeof v === 'number') {
    return Number.isFinite(v) ? v : Number.POSITIVE_INFINITY;
  }
  const t = typeof v === 'string' ? Date.parse(v) : NaN;
  return Number.isNaN(t) ? Number.POSITIVE_INFINITY : t;
}

/**
 * A stash record's position in the stash's order: its `order` when that is a
 * finite number (the user moved it), else its `addedAt` instant. Both are epoch
 * millis — one number line — so a moved record slots in among unmoved ones with
 * no migration, and a new add (addedAt = now) still lands after everything.
 * @param {object|null|undefined} rec
 * @returns {number} +Infinity for an unmoved record with no usable addedAt
 */
function stashKey(rec) {
  const o = rec ? rec.order : undefined;
  return typeof o === 'number' && Number.isFinite(o) ? o : addedAtMs(rec);
}

/**
 * Return a NEW array of stash records in the stash's ONLY order: ascending
 * stashKey — the `order` a move wrote, else `addedAt`, so an untouched stash is
 * oldest-added first. NOT publishedAt — the stash is hand-curated, so the order
 * the user added things in IS the user's order. Ties break by videoId, exactly
 * like sortAscending, so the result is deterministic.
 *
 * An unmoved record with a missing or unparseable `addedAt` sorts LAST: every
 * record the app writes is stamped, so an unstamped one is foreign / hand-edited
 * data, and the tail is where it does the least damage (sorting it first would
 * park a mystery row right next to play).
 *
 * NOT built on compareIso: that helper falls back to a LEXICAL compare for
 * unparseable input, which would order a missing `addedAt` arbitrarily instead
 * of last. Parsed instants are compared here, so '...T12:00:00+02:00' and
 * '...T10:00:00Z' compare as the same instant rather than as two strings.
 *
 * This is deliberately the SINGLE sort site for the stash. Pure; does not mutate.
 * @param {Array<object>} records stash records
 * @returns {Array<object>}
 */
export function sortStash(records) {
  const list = Array.isArray(records) ? records : [];
  return list.slice().sort((r1, r2) => {
    const t1 = stashKey(r1);
    const t2 = stashKey(r2);
    // Compared, never subtracted: Infinity - Infinity is NaN.
    if (t1 !== t2) return t1 < t2 ? -1 : 1;
    // Deterministic tie-break.
    const id1 = (r1 && r1.videoId) || '';
    const id2 = (r2 && r2.videoId) || '';
    if (id1 < id2) return -1;
    if (id1 > id2) return 1;
    return 0;
  });
}

/**
 * `count` strictly increasing finite keys strictly between `lo` and `hi`, or
 * null when floating point has no room left there. A null bound is OPEN (the
 * end of the list), where keys step 1ms away from the other bound.
 * @param {number|null} lo
 * @param {number|null} hi
 * @param {number} count
 * @returns {number[]|null}
 */
function spreadStashKeys(lo, hi, count) {
  const keys = [];
  for (let i = 0; i < count; i++) {
    if (lo !== null && hi !== null) keys.push(lo + ((hi - lo) * (i + 1)) / (count + 1));
    else if (lo !== null) keys.push(lo + i + 1);
    else if (hi !== null) keys.push(hi - (count - i));
    else keys.push(i);
  }
  let prev = lo === null ? -Infinity : lo;
  for (const k of keys) {
    if (!Number.isFinite(k) || !(k > prev)) return null;
    prev = k;
  }
  return hi !== null && !(prev < hi) ? null : keys;
}

/**
 * Move one stash record to index `toIndex` of the sorted stash — the ONE step
 * behind the card menu, Shift+arrow/Home/End and drag-and-drop. `toIndex` is the
 * record's index AFTER the move (clamped), so 0 is "bring to top".
 *
 * It writes an `order` key, and as FEW records as it can: normally only the
 * moved one, keyed halfway between its new neighbours (or 1ms past the end one
 * at either end). That matters beyond tidiness — the stash has writers in two
 * tabs and only single-key upserts, so a move that rewrote every position would
 * be a whole-list write in all but name. Only when floating point runs out of
 * room between the neighbours (repeated moves into one gap, two records sharing
 * a key, an unmoved record with no usable addedAt) does it widen the renumbered
 * run outward, one neighbour at a time, until the run's keys fit.
 *
 * `changed` holds the COPIES to persist (empty = nothing moved), `records` the
 * new sorted list with those copies substituted. Pure; mutates neither input.
 * @param {Array<object>} records stash records (any order)
 * @param {string} videoId the record to move
 * @param {number} toIndex its index in the sorted stash after the move
 * @returns {{records:Array<object>, changed:Array<object>}}
 */
export function moveInStash(records, videoId, toIndex) {
  const sorted = sortStash(records);
  const from = sorted.findIndex((r) => r && r.videoId === videoId);
  if (from === -1) return { records: sorted, changed: [] };
  const rest = sorted.slice(0, from).concat(sorted.slice(from + 1));
  const to = Math.max(0, Math.min(rest.length, Math.trunc(Number(toIndex)) || 0));
  if (to === from) return { records: sorted, changed: [] };

  // The run [a, b) of `rest` renumbered along with the moved record; starts
  // empty, so the common case keys the moved record alone.
  let a = to;
  let b = to;
  let keys = null;
  for (let grow = 0; ; grow++) {
    const lo = a > 0 ? stashKey(rest[a - 1]) : null;
    const hiKey = b < rest.length ? stashKey(rest[b]) : null;
    // An infinite key above is as good as an open end; one BELOW is unusable
    // (nothing finite sorts after it), so the run has to take it in.
    const hi = hiKey === Infinity ? null : hiKey;
    if (lo !== Infinity) keys = spreadStashKeys(lo, hi, b - a + 1);
    if (keys) break;
    // Alternate sides, taking whichever side still has room to grow.
    if ((grow % 2 === 0 && a > 0) || b >= rest.length) a--;
    else b++;
  }

  const run = rest.slice(a, to).concat([sorted[from]], rest.slice(to, b));
  const replaced = new Map();
  run.forEach((rec, i) => {
    if (rec && stashKey(rec) !== keys[i]) replaced.set(rec.videoId, { ...rec, order: keys[i] });
  });
  const next = sorted.map((r) => (r && replaced.has(r.videoId) ? replaced.get(r.videoId) : r));
  return { records: sortStash(next), changed: Array.from(replaced.values()) };
}

/**
 * The deletion set for the stash's "Clean up": every record the user has marked
 * "Remove" — i.e. every handled record, `state !== 'new'` (stored as
 * STATE_SKIPPED). Returns RECORDS, the same shape videosToClean returns, not ids.
 *
 * CONTRAST with videosToClean(records, cutoff) — and it is the whole reason the
 * stash needs neither a floor nor a cutoff: that one is POSITION-based
 * (sortTime <= cutoff), so it can only ever delete a contiguous PREFIX of the
 * list; this one is STATE-based and takes no cutoff at all, so it deletes
 * handled records from ANYWHERE in the list, gaps included. Pure; does not
 * mutate.
 * @param {Array<object>} records stash records
 * @returns {Array<object>} records to delete
 */
export function stashToClean(records) {
  const list = Array.isArray(records) ? records : [];
  return list.filter((r) => r && r.state !== STATE_NEW);
}

/**
 * Add one video to the stash — a pasted link on stash.html, or a subscriptions
 * card's "Add to stash" — as ONE pure step, the same idea as reconcileChannel, so
 * the tests exercise the real composition instead of a mirror of it.
 *
 * A NEW videoId is APPENDED (the stash's order is arrival order), stamped
 * `state: 'new'` and `addedAt`, and given its channel's preferred speed when —
 * and only when — the incoming record carries none (undefined OR null): the
 * fill-if-absent rule, identical to the subscriptions one.
 *
 * A DUPLICATE never moves: it keeps its PLACE and its `addedAt`, and its
 * metadata is never refreshed from the incoming copy. But adding a video you
 * already have is still a gesture that means something, so exactly two fields
 * can change, and only ever in one direction:
 *
 *   - REVIVE — a duplicate marked "Remove" goes back to `state: 'new'`. Adding
 *     it again is the plainest way there is of saying you want it back, and the
 *     alternative is to silently do nothing to a record the next Clean up
 *     deletes.
 *   - RE-SPEED — an incoming `preferredSpeed` that is PRESENT (neither undefined
 *     nor null: the same test the fill-if-absent path uses) OVERRIDES the
 *     stashed one; an incoming record carrying none leaves the stashed speed
 *     exactly as it is. That is one rule serving both entrances rather than two:
 *     a card carries the speed you set on it, while the paste-a-link flow builds
 *     its record from getVideosByIds, which has no speed to carry, so there it
 *     always degrades to "keep what the stash has".
 *
 * A duplicate is deliberately NOT run through the channel-prefs fill — it went
 * through that when it was first stashed, and a channel speed set since is not a
 * statement about a video already sitting here. It takes an EXPLICIT incoming
 * speed and nothing else.
 *
 * `changed` is the flag the caller persists on: true for an add, true for a
 * duplicate one of those two rules touched, and false for a duplicate nothing
 * happened to. In that last case ONLY, the input array comes back BY IDENTITY,
 * so "there is nothing to write" is visible to the caller as an identity check.
 * `added` still separates an arrival from an update, for the wording of the
 * toast.
 *
 * The channel speed is read with the LEAF channelPreferredSpeed, never with
 * applyChannelSpeeds: that one deliberately excludes IGNORED channels, and the
 * stash ignores the Ignore flag on purpose — Ignore governs what gets FETCHED by
 * subscription, and nothing here is fetched by subscription. (Hence calling the
 * leaf, rather than adding a policy flag to applyChannelSpeeds, whose single
 * policy is documented.)
 *
 * `addedAt` is INJECTED, never read from a clock: this module has none (cf.
 * daysAgoIso). Mutates neither input — an updated duplicate comes back as a COPY
 * substituted at the same index of a new array, exactly as the add path returns
 * a new array, so a caller that has already rendered the old object is never
 * changed underneath. Pure.
 *
 * @param {Array<object>} records the current stash
 * @param {object} incoming the record to add (videoId + metadata)
 * @param {{addedAt?:string, prefs?:Record<string,{ignored?:boolean,speed?:number}>}} [options]
 * @returns {{records:Array<object>, added:boolean, changed:boolean, record:object}}
 */
export function addToStash(records, incoming, { addedAt, prefs } = {}) {
  const list = Array.isArray(records) ? records : [];
  const videoId = incoming ? incoming.videoId : undefined;
  const at = videoId ? list.findIndex((r) => r && r.videoId === videoId) : -1;
  if (at !== -1) {
    const existing = list[at];
    const speed = incoming.preferredSpeed;
    const revive = existing.state !== STATE_NEW;
    const respeed = speed != null && speed !== existing.preferredSpeed;
    // Nothing this add can still say about it: hand back the very same array so
    // the caller can skip its write.
    if (!revive && !respeed) return { records, added: false, changed: false, record: existing };
    const record = { ...existing };
    if (revive) record.state = STATE_NEW;
    if (respeed) record.preferredSpeed = speed;
    const updated = list.slice();
    updated[at] = record;
    return { records: updated, added: false, changed: true, record };
  }

  const record = { ...incoming, state: STATE_NEW, addedAt };
  if (record.preferredSpeed == null) {
    const speed = channelPreferredSpeed(prefs, record.channelId);
    // No channel preference: leave NO preferredSpeed key at all, rather than an
    // explicit undefined/null one.
    if (speed === undefined) delete record.preferredSpeed;
    else record.preferredSpeed = speed;
  }
  return { records: list.concat([record]), added: true, changed: true, record };
}

/**
 * The videoIds of a playlist that are NOT in the stash yet — deduped, in
 * playlist order. This is what a playlist add would actually ADD, known before
 * any videos.list lookup, so the page can confirm a big one and look up only
 * these. Pure.
 * @param {Array<object>} records the current stash
 * @param {Array<string>} videoIds the playlist's ids, in playlist order
 * @returns {Array<string>}
 */
export function unstashedIds(records, videoIds) {
  const have = new Set((Array.isArray(records) ? records : []).map((r) => r && r.videoId));
  const out = [];
  for (const id of Array.isArray(videoIds) ? videoIds : []) {
    if (typeof id !== 'string' || !id || have.has(id)) continue;
    have.add(id); // a video listed twice is added once
    out.push(id);
  }
  return out;
}

/**
 * Add a whole playlist to the stash: every id, in playlist order, through
 * addToStash's own rules — an already-stashed video keeps its place (revived if
 * marked Remove, as `{ videoId }` alone, exactly like a re-pasted link), a new
 * one is APPENDED with the channel speed filled. A video listed twice is taken
 * once, and an id with no record in `fetched` that is not already stashed is
 * counted `unavailable` (videos.list omits deleted and private videos).
 *
 * Each new record gets its own `addedAt`, `addedAt` + 0, 1, 2… ms: one shared
 * instant would tie, and sortStash breaks ties by videoId, scrambling the
 * playlist. `changed` is what to persist — the added and revived records, in
 * playlist order. Mutates neither input. Pure.
 * @param {Array<object>} records the current stash
 * @param {Array<string>} videoIds the playlist's ids, in playlist order
 * @param {Array<object>} fetched full records for (some of) the new ids
 * @param {{addedAt?:string, prefs?:object}} [options] addedAt: the batch's first stamp
 * @returns {{records:Array<object>, changed:Array<object>, added:number, already:number, revived:number, unavailable:number}}
 */
export function addPlaylistToStash(records, videoIds, fetched, { addedAt, prefs } = {}) {
  let list = Array.isArray(records) ? records : [];
  const have = new Set(list.map((r) => r && r.videoId));
  const byId = new Map();
  for (const rec of Array.isArray(fetched) ? fetched : []) {
    if (rec && rec.videoId && !byId.has(rec.videoId)) byId.set(rec.videoId, rec);
  }
  const base = typeof addedAt === 'string' ? Date.parse(addedAt) : NaN;
  const stamp = (i) => (Number.isNaN(base) ? addedAt : new Date(base + i).toISOString());

  const seen = new Set();
  const changed = [];
  let added = 0;
  let already = 0;
  let revived = 0;
  let unavailable = 0;
  for (const videoId of Array.isArray(videoIds) ? videoIds : []) {
    if (typeof videoId !== 'string' || !videoId || seen.has(videoId)) continue;
    seen.add(videoId);
    const present = have.has(videoId);
    const incoming = present ? { videoId } : byId.get(videoId);
    if (!incoming) {
      unavailable++;
      continue;
    }
    const result = addToStash(list, incoming, { addedAt: stamp(added), prefs });
    list = result.records;
    if (result.added) {
      added++;
    } else {
      already++;
      if (result.changed) revived++; // a `{ videoId }` carries no speed: a change IS a revive
    }
    if (result.changed) changed.push(result.record);
  }
  return { records: list, changed, added, already, revived, unavailable };
}

/**
 * Do these two copies of one stash record say the same thing? A SHALLOW compare
 * of every own key on both sides — records are flat (strings, numbers, booleans)
 * — and an absent key is not the same as a present undefined one, because
 * addToStash goes to the trouble of omitting `preferredSpeed` rather than
 * writing it undefined. A nested field would compare by reference and so read as
 * different, which costs a needless re-render and never a wrong one.
 * @param {object} a
 * @param {object} b
 * @returns {boolean}
 */
function sameStashContent(a, b) {
  const keys = Object.keys(a);
  if (keys.length !== Object.keys(b).length) return false;
  for (const key of keys) {
    if (!Object.prototype.hasOwnProperty.call(b, key)) return false;
    if (a[key] !== b[key]) return false;
  }
  return true;
}

/**
 * Merge a FRESHLY-READ stash into the one this page holds in memory, after
 * another tab announced a write (see store.js's cross-tab sync). MEMBERSHIP
 * always follows `fresh`; CONTENT follows it too, for everything except the
 * records this tab has a write in flight for:
 *
 *   - ADD    a videoId in `fresh` but not in `current` — the other tab's new
 *            stash entry arriving.
 *   - REMOVE a videoId absent from `fresh` — it was swept.
 *   - For a videoId in BOTH, take `fresh`'s content — UNLESS that videoId is in
 *     `inFlight`, in which case keep the local object untouched.
 *
 * That exception is the reason this is a merge and not a wholesale replace, and
 * in-flight is exactly the scope it needs: the stash page marks OPTIMISTICALLY —
 * it sets `rec.state` in memory and only THEN awaits the write — so for the
 * length of that write DISK IS BEHIND MEMORY for that one videoId, and adopting
 * it would resurrect the pre-mark state and un-mark the card under the user. The
 * exception cannot be widened back to "every videoId we already hold": the other
 * tab UPDATES existing stash records now (re-adding a video un-marks it — see
 * addToStash), so a record we are NOT writing has to be free to change out from
 * under us, or an un-mark done over there would never appear here.
 *
 * `changed` is what the caller re-renders on, so it covers both kinds of
 * difference: the MEMBERSHIP moving (an add, a removal, a malformed entry
 * dropped) OR a record we hold coming back from disk with DIFFERENT CONTENT.
 * Membership alone was enough only while local content always won. A record we
 * KEPT is never a change — it is in flight, or it is byte-identical to what disk
 * says — and that is what still buys the common case its silence: a signal about
 * something this page cannot see costs no re-render, and none of the scroll and
 * focus disturbance that comes with one.
 *
 * Order is NOT imposed here — the caller sorts, exactly as it does after
 * addToStash, so sortStash stays the stash's single sort site. Tolerant of
 * malformed data like every helper here: a null / videoId-less entry on either
 * side is dropped, and a duplicate id in `fresh` is taken once. Mutates neither
 * input; the records in the result are the input objects by reference, never
 * copies. Pure — `inFlight` is read, never written, and only through `.has`.
 *
 * @param {Array<object>} current the stash this page holds in memory
 * @param {Array<object>} fresh the stash just re-read from the store
 * @param {{has:(videoId:string)=>boolean}} [inFlight] the videoIds this tab has a
 *        write in flight for (a Set, or the page's refcount Map): their local
 *        objects are kept whatever `fresh` says
 * @returns {{records:Array<object>, changed:boolean}}
 */
export function reconcileStash(current, fresh, inFlight) {
  const mine = Array.isArray(current) ? current : [];
  const theirs = Array.isArray(fresh) ? fresh : [];
  const held = inFlight && typeof inFlight.has === 'function' ? inFlight : null;

  const known = new Map();
  for (const rec of mine) {
    if (rec && rec.videoId) known.set(rec.videoId, rec);
  }

  const records = [];
  const seen = new Set();
  let changed = false;
  for (const rec of theirs) {
    const videoId = rec && rec.videoId;
    if (!videoId || seen.has(videoId)) continue;
    seen.add(videoId);
    const local = known.get(videoId);
    if (local === undefined) {
      changed = true; // an arrival from the other tab
      records.push(rec);
    } else if ((held && held.has(videoId)) || sameStashContent(local, rec)) {
      // Ours is mid-write (disk is behind memory), or disk has nothing new to
      // say. Either way keep the object we already hold, by identity.
      records.push(local);
    } else {
      changed = true; // the other tab updated a record we hold
      records.push(rec);
    }
  }

  // Whatever we held that `fresh` did not account for is gone: a record swept in
  // the other tab, a duplicate, or a malformed entry with no videoId to match
  // on. Counting is enough — every id in `fresh` that we already had is in
  // `records`, so a shorter result can only mean something of ours dropped out.
  if (records.length !== mine.length) changed = true;

  return { records, changed };
}

// ---------------------------------------------------------------------------
// Comments (the now-playing video's, loaded on demand by comments.js)
// ---------------------------------------------------------------------------

/**
 * The items of a newly fetched page (comment threads) that are not already
 * shown, in page order. Nothing is rendered twice: a thread's reply panel id
 * hangs off it, and two copies would leave one disclosure controlling the
 * other's panel. Tolerant of malformed entries (no id: dropped). Mutates
 * neither input.
 * @param {Array<{id:string}>} shown items already on screen
 * @param {Array<{id:string}>} incoming the page just fetched
 * @returns {Array<{id:string}>}
 */
export function unseenById(shown, incoming) {
  const seen = new Set();
  for (const t of Array.isArray(shown) ? shown : []) {
    if (t && t.id) seen.add(t.id);
  }
  const out = [];
  for (const t of Array.isArray(incoming) ? incoming : []) {
    if (!t || !t.id || seen.has(t.id)) continue;
    seen.add(t.id);
    out.push(t);
  }
  return out;
}

/**
 * Whether a thread's free replies — the ones commentThreads.list hands back
 * with it — already are ALL of its replies, so expanding it needs no request.
 * A missing or non-numeric total counts as 0.
 * @param {{replies?:Array<object>, totalReplyCount?:number}|null} thread
 * @returns {boolean}
 */
export function repliesComplete(thread) {
  if (!thread) return true;
  const have = Array.isArray(thread.replies) ? thread.replies.length : 0;
  const total = Number.isFinite(thread.totalReplyCount) ? thread.totalReplyCount : 0;
  return have >= total;
}

// What may follow a mentioned name for the mention to END there: anything but a
// letter, digit or underscore, or one of . - · leading into one — those carry a
// handle on, so "@ann.lee" is never a mention of "@ann". A class rather than a
// handle regex: real handles hold dots, hyphens and Cyrillic.
const HANDLE_CONTINUES = /^(?:[\p{L}\p{N}_]|[.\-·][\p{L}\p{N}_])/u;
// Whitespace and invisible format marks (bidi embeddings and the like) a reply
// can open with before its mention.
const LEADING_MARKS = /^[\s\p{Cf}]+/u;

/**
 * Group one thread's replies into sub-threads by @mention — a HEURISTIC: the
 * API is two levels only (comment → replies) and says nothing about who a reply
 * answers, where YouTube's own page nests them.
 *
 * Replies are walked oldest first. One whose text OPENS with the name of an
 * author who replied EARLIER in the thread (case-insensitive, the longest known
 * name winning, the name followed by anything that does not continue a handle)
 * joins the sub-thread of that author's most recent earlier reply — its ROOT, so
 * nesting is one level deep, as on YouTube. A reply that mentions no one, mentions
 * someone mid-text, mentions an author who only replies later, or mentions the
 * TOP-LEVEL comment's author is a root of its own. Only names in @handle form
 * take part: a bare display name opening a reply is too often just a word.
 *
 * Roots are ordered by likes (ties: earlier first), each one's nested replies by
 * time. Tolerant of malformed input: null / id-less entries dropped, a repeated
 * id taken once, an unparseable publishedAt treated as the latest. Mutates
 * nothing; the replies in the result are the input objects.
 * @param {Array<{id:string, authorName:string, text:string, likeCount:number, publishedAt:string}>} replies
 * @param {string} [topAuthor] the top-level comment's authorName
 * @returns {Array<{reply:object, replies:Array<object>}>}
 */
export function nestReplies(replies, topAuthor) {
  const norm = (name) => (typeof name === 'string' ? name.trim().toLowerCase() : '');
  const time = (r) => {
    const t = Date.parse(r.publishedAt);
    return Number.isNaN(t) ? Infinity : t;
  };
  const seen = new Set();
  const chrono = [];
  for (const r of Array.isArray(replies) ? replies : []) {
    if (!r || !r.id || seen.has(r.id)) continue;
    seen.add(r.id);
    chrono.push({ r, t: time(r), at: chrono.length });
  }
  // Oldest first; equal times keep the order given (the API's own).
  chrono.sort((a, b) => (a.t === b.t ? a.at - b.at : a.t < b.t ? -1 : 1));

  const top = norm(topAuthor);
  // Mentionable names, LONGEST FIRST, and for each the root its author's most
  // recent reply sits under. The top-level author is a name too — so it can win
  // the longest match — but always resolves to "root".
  const names = top.startsWith('@') ? [top] : [];
  const rootOf = new Map();
  const roots = [];
  chrono.forEach(({ r }, at) => {
    const text = String(r.text || '').replace(LEADING_MARKS, '').toLowerCase();
    const name = names.find((n) => text.startsWith(n) && !HANDLE_CONTINUES.test(text.slice(n.length)));
    let root = name && name !== top ? rootOf.get(name) : null;
    if (root) {
      root.replies.push(r);
    } else {
      root = { reply: r, replies: [], at };
      roots.push(root);
    }
    const author = norm(r.authorName);
    if (author.startsWith('@') && author !== top) {
      if (!rootOf.has(author)) {
        names.push(author);
        names.sort((a, b) => b.length - a.length);
      }
      rootOf.set(author, root);
    }
  });

  const likes = (r) => (Number.isFinite(r.likeCount) ? r.likeCount : 0);
  return roots
    .sort((a, b) => likes(b.reply) - likes(a.reply) || a.at - b.at)
    .map(({ reply, replies: nested }) => ({ reply, replies: nested }));
}
