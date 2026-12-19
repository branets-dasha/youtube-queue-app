// js/api.js
//
// YouTube Data API v3 access layer. Every request is a plain fetch() to
// https://www.googleapis.com/youtube/v3 with an Authorization: Bearer header
// carrying the in-memory OAuth access token. No API key is used.
//
// Cost awareness: subscriptions.list, playlistItems.list, playlists.list,
// videos.list, channels.list, commentThreads.list and comments.list each cost 1 quota unit
// per call (videos.list and channels.list batch up to 50 ids/call, so fetching
// durations or avatars stays cheap). search.list is NEVER used.

import { API_BASE, PAGE_SIZE, COMMENT_PAGE_SIZE, REPLY_PAGE_SIZE } from './config.js';
import { ensureToken, getToken, requestToken, tokenIsFresh } from './auth.js';
import { uploadsPlaylistId, compareIso, parseAspectRatio, parseIsoDuration } from './queue.js';

/**
 * Error thrown for API-level failures, carrying a machine-usable `kind`:
 *   'auth'      -> 401 / token problem (caller should re-auth)
 *   'quota'     -> 403 quotaExceeded / rateLimitExceeded
 *   'commentsDisabled' -> 403 commentsDisabled: the video's comments are turned
 *                  off (incl. every made-for-kids video) — a property of the
 *                  video, not a failure, so comments.js shows it in place and
 *                  no page router ever sees it
 *   'forbidden' -> other 403
 *   'notfound'  -> 404 (channel/playlist gone)
 *   'network'   -> fetch failed (offline, CORS, etc.)
 *   'http'      -> other non-2xx
 * An 'auth' error additionally carries `reconsent: true` when the token that
 * was rejected was FRESH (see grantProblem below): the GRANT is bad, not the
 * token's age, so a router should arm the page's next authorization to force the
 * consent screen rather than reuse the grant.
 */
export class ApiError extends Error {
  constructor(message, kind, status) {
    super(message);
    this.name = 'ApiError';
    this.kind = kind;
    this.status = status;
    this.reconsent = false;
  }
}

/**
 * The 'auth' error for a 401 that a re-auth cannot fix. A token minted within
 * FRESH_TOKEN_MS cannot have expired, so Google rejecting it means the grant it
 * came from is bad — Google skipped consent for that grant and still minted a
 * token its APIs refuse — and a second mint from the same grant (the retry, or
 * a Sign in with prompt: '') hands back the same rejection. Seen in the field:
 * a session where Like had worked, Refresh all 401'd `authError` on a
 * seconds-old token, Sign in reproduced it, and Sign out + Sign in (a revoke,
 * then a real consent screen) was what fixed it.
 * @returns {ApiError}
 */
function grantProblem() {
  const err = new ApiError(
    'YouTube rejected this session’s token. Press Sign in — it will ask for your permission again.',
    'auth',
    401
  );
  err.reconsent = true;
  return err;
}

/**
 * Build a v3 request URL with query params.
 * @param {string} path e.g. 'subscriptions'
 * @param {Record<string,string|number>} params
 * @returns {string}
 */
function buildUrl(path, params) {
  const url = new URL(`${API_BASE}/${path}`);
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== '') {
      url.searchParams.set(k, String(v));
    }
  }
  return url.toString();
}

/**
 * Perform an authorized GET, transparently refreshing the token once on 401.
 * @param {string} path
 * @param {Record<string,string|number>} params
 * @returns {Promise<object>} parsed JSON body
 */
async function apiGet(path, params, _retried = false) {
  let token = getToken();
  if (!token) {
    token = await ensureToken();
  }
  // Judged at SEND time, about the token actually sent: the 401 branch reads it
  // after a round trip during which the held token could in principle change.
  const wasFresh = tokenIsFresh();

  const url = buildUrl(path, params);
  let resp;
  try {
    resp = await fetch(url, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/json',
      },
    });
  } catch (netErr) {
    throw new ApiError(
      `Network error contacting YouTube: ${netErr.message}`,
      'network',
      0
    );
  }

  if (resp.ok) {
    return resp.json();
  }

  // Non-2xx: classify.
  let body = null;
  try {
    body = await resp.json();
  } catch {
    body = null;
  }
  const reason =
    body && body.error && body.error.errors && body.error.errors[0]
      ? body.error.errors[0].reason
      : null;
  const apiMessage =
    (body && body.error && body.error.message) || resp.statusText || 'Error';

  if (resp.status === 401) {
    // A fresh token rejected is a grant problem (see grantProblem); a retried
    // call's token is fresh by construction, so it is stated once here.
    if (wasFresh || _retried) throw grantProblem();
    // Stale token: refresh once and retry. A blocked or closed popup never
    // learned whether the grant is good, so that stays the plain expiry
    // wording, unmarked.
    try {
      await requestToken({ interactive: true });
    } catch {
      throw new ApiError('Your session expired. Please sign in again.', 'auth', 401);
    }
    return apiGet(path, params, true);
  }

  if (resp.status === 403) {
    if (reason === 'quotaExceeded' || reason === 'rateLimitExceeded' || reason === 'dailyLimitExceeded') {
      throw new ApiError(
        'YouTube daily quota reached. Try again after the quota resets (midnight Pacific time).',
        'quota',
        403
      );
    }
    if (reason === 'commentsDisabled') {
      throw new ApiError('Comments are turned off for this video.', 'commentsDisabled', 403);
    }
    throw new ApiError(apiMessage, 'forbidden', 403);
  }

  if (resp.status === 404) {
    throw new ApiError(apiMessage, 'notfound', 404);
  }

  throw new ApiError(apiMessage, 'http', resp.status);
}

/**
 * Fetch ALL of the signed-in user's subscriptions.
 * Returns an array of { channelId, channelTitle, avatarUrl }. The avatar rides
 * along in snippet.thumbnails at NO extra quota cost.
 * @param {(fetched:number)=>void} [onProgress] called with running count
 * @returns {Promise<Array<{channelId:string, channelTitle:string, avatarUrl:string}>>}
 */
export async function getSubscriptions(onProgress) {
  const results = [];
  let pageToken = '';
  do {
    const data = await apiGet('subscriptions', {
      part: 'snippet',
      mine: 'true',
      maxResults: PAGE_SIZE,
      order: 'alphabetical',
      pageToken,
    });
    for (const item of data.items || []) {
      const snip = item.snippet || {};
      const channelId =
        snip.resourceId && snip.resourceId.channelId
          ? snip.resourceId.channelId
          : null;
      if (channelId) {
        results.push({
          channelId,
          channelTitle: snip.title || '',
          avatarUrl: channelAvatar(snip.thumbnails),
        });
      }
    }
    if (typeof onProgress === 'function') onProgress(results.length);
    pageToken = data.nextPageToken || '';
  } while (pageToken);

  return results;
}

/**
 * Fetch a channel's uploaded videos NEWER than `cutoff`.
 *
 * playlistItems are returned newest-first, so we page until we hit an item
 * whose publish time is <= cutoff, then stop (everything after is older).
 * Playlist position is UPLOAD order while the stored publish time is the
 * video's own (a premiere, a scheduled upload), so the result is NOT a complete
 * window: an item filed below the stopping point is simply not returned. A
 * caller must never read "not returned" as "deleted" without asking videos.list.
 *
 * @param {string} channelId
 * @param {string|null} cutoff ISO timestamp low-water mark (exclusive)
 * @param {string} [subscriptionTitle] fallback channel title
 * @returns {Promise<Array<object>>} video records (state omitted; assigned by the queue reconcile)
 */
export async function getChannelVideosSince(channelId, cutoff, subscriptionTitle) {
  const playlistId = uploadsPlaylistId(channelId);
  if (!playlistId) {
    // Rare: channel id not starting with "UC". Resolve its uploads playlist
    // via channels.list (costs 1 unit). Then recurse with a synthetic id. No
    // playlist is an ERROR, never an empty window: the mirror reads whatever
    // an empty window did not return as a removal candidate.
    const resolved = await resolveUploadsPlaylist(channelId);
    if (!resolved) throw new ApiError('Uploads playlist not found', 'notfound', 404);
    return getChannelVideosByPlaylist(resolved, cutoff, channelId, subscriptionTitle);
  }
  return getChannelVideosByPlaylist(playlistId, cutoff, channelId, subscriptionTitle);
}

async function resolveUploadsPlaylist(channelId) {
  try {
    const data = await apiGet('channels', {
      part: 'contentDetails',
      id: channelId,
      maxResults: 1,
    });
    const item = (data.items || [])[0];
    if (
      item &&
      item.contentDetails &&
      item.contentDetails.relatedPlaylists &&
      item.contentDetails.relatedPlaylists.uploads
    ) {
      return item.contentDetails.relatedPlaylists.uploads;
    }
  } catch (err) {
    if (err instanceof ApiError && err.kind === 'notfound') return null;
    throw err;
  }
  return null;
}

async function getChannelVideosByPlaylist(playlistId, cutoff, channelId, subscriptionTitle) {
  const records = [];
  let pageToken = '';
  let stop = false;

  do {
    const data = await apiGet('playlistItems', {
      part: 'snippet,contentDetails',
      playlistId,
      maxResults: PAGE_SIZE,
      pageToken,
    });

    for (const item of data.items || []) {
      const snip = item.snippet || {};
      const cd = item.contentDetails || {};
      const videoId = cd.videoId || (snip.resourceId && snip.resourceId.videoId);
      // Prefer contentDetails.videoPublishedAt for the true publish time.
      const publishedAt = cd.videoPublishedAt || snip.publishedAt;

      if (!videoId || !publishedAt) continue;

      if (cutoff && compareIso(publishedAt, cutoff) <= 0) {
        // Newest-first: everything after is older.
        stop = true;
        break;
      }

      records.push({
        videoId,
        title: snip.title || '(untitled)',
        channelId,
        channelTitle: snip.videoOwnerChannelTitle || subscriptionTitle || '',
        publishedAt,
        thumbnailUrl: bestThumbnail(snip.thumbnails),
      });
    }

    pageToken = stop ? '' : data.nextPageToken || '';
  } while (pageToken);

  return records;
}

/**
 * Pick the best available thumbnail URL from a thumbnails object.
 * Prefers the LARGEST size (maxres > standard > high > medium > default) so the
 * stored URL stays sharp on the large 16:9 cards. ui.js additionally derives a
 * high-res URL from the video id at render time, so this mainly benefits the
 * onerror fallback and any future direct use of the stored URL.
 * @param {object|undefined} thumbnails
 * @returns {string}
 */
function bestThumbnail(thumbnails) {
  if (!thumbnails) return '';
  const order = ['maxres', 'standard', 'high', 'medium', 'default'];
  for (const key of order) {
    if (thumbnails[key] && thumbnails[key].url) return thumbnails[key].url;
  }
  // Any url we can find.
  for (const key of Object.keys(thumbnails)) {
    if (thumbnails[key] && thumbnails[key].url) return thumbnails[key].url;
  }
  return '';
}

/**
 * Pick a channel avatar URL from a subscriptions snippet.thumbnails object.
 * Prefers medium (240px) then default (88px) then high — ample for a small
 * circular avatar. Returns '' if none present.
 * @param {object|undefined} thumbnails
 * @returns {string}
 */
function channelAvatar(thumbnails) {
  if (!thumbnails) return '';
  for (const key of ['medium', 'default', 'high']) {
    if (thumbnails[key] && thumbnails[key].url) return thumbnails[key].url;
  }
  for (const key of Object.keys(thumbnails)) {
    if (thumbnails[key] && thumbnails[key].url) return thumbnails[key].url;
  }
  return '';
}

/**
 * Batch-fetch video details via
 * videos.list?part=contentDetails,status,snippet,liveStreamingDetails,player, UP
 * TO 50 ids per call (1 quota unit each — extra parts cost 0 extra quota, so the
 * description, the premiere/stream times and the shape ride along free in this
 * call). Returns a Map videoId -> { liveBroadcastContent, scheduledStartTime,
 * actualStartTime, durationSeconds, aspectRatio, embeddable, description, title,
 * channelId, channelTitle, publishedAt, thumbnailUrl }. IDs the API omits
 * (deleted/private) are simply absent from the map; fields it omits are undefined
 * — except aspectRatio, null then, so a stored record can tell "asked, unknown"
 * from "never asked" (see needsDetails).
 * Widening is backward compatible — callers reading only the first three fields
 * never see the rest.
 * @param {Array<string>} videoIds
 * @returns {Promise<Map<string, {liveBroadcastContent:string, scheduledStartTime:(string|undefined), actualStartTime:(string|undefined), durationSeconds:(number|undefined), aspectRatio:(number|null), embeddable:(boolean|undefined), description:string, title:string, channelId:string, channelTitle:string, publishedAt:string, thumbnailUrl:string}>>}
 */
export async function getVideoDetails(videoIds) {
  const out = new Map();
  const ids = Array.from(new Set((videoIds || []).filter(Boolean)));
  for (let i = 0; i < ids.length; i += 50) {
    const batch = ids.slice(i, i + 50);
    const data = await apiGet('videos', {
      part: 'contentDetails,status,snippet,liveStreamingDetails,player',
      // part=player carries the embed size ONLY when a max dimension is given.
      // Just the ratio is used, so the value itself is arbitrary.
      maxHeight: 720,
      id: batch.join(','),
    });
    for (const item of data.items || []) {
      if (!item.id) continue;
      const cd = item.contentDetails || {};
      const st = item.status || {};
      const snip = item.snippet || {};
      // Present only on premieres and live streams; absent means an ordinary upload.
      const live = item.liveStreamingDetails || {};
      const player = item.player || {};
      out.set(item.id, {
        liveBroadcastContent: snip.liveBroadcastContent || 'none',
        scheduledStartTime: live.scheduledStartTime || undefined,
        actualStartTime: live.actualStartTime || undefined,
        durationSeconds: cd.duration ? parseIsoDuration(cd.duration) : undefined,
        aspectRatio: parseAspectRatio(player.embedWidth, player.embedHeight),
        embeddable: typeof st.embeddable === 'boolean' ? st.embeddable : undefined,
        description: snip.description || '',
        // Identity fields at ZERO extra quota: part=snippet was ALWAYS requested
        // above, so these were being fetched and thrown away. Note videos.list
        // hands back channelId/channelTitle DIRECTLY — none of the
        // snippet.resourceId indirection subscriptions.list needs.
        title: snip.title || '',
        channelId: snip.channelId || '',
        channelTitle: snip.channelTitle || '',
        publishedAt: snip.publishedAt || '',
        thumbnailUrl: bestThumbnail(snip.thumbnails),
      });
    }
  }
  return out;
}

/**
 * Look up FULL video records by id — the same record shape the playlist path
 * builds, assembled HERE so record assembly stays in api.js next to its sibling
 * producer instead of migrating into a page module.
 *
 * Adds NO new request path: it dedupes (dropping falsy ids) and delegates to
 * getVideoDetails, so it is the same videos.list request, the same parts, the
 * same UP TO 50 ids per call and the same 1 quota unit per call.
 *
 * Ids the API omits — deleted, private, or a typo — are simply ABSENT from the
 * result; an empty array therefore means "YouTube does not know this video".
 * `state`, `addedAt` and `preferredSpeed` are left to the caller, exactly as
 * getChannelVideosSince leaves `state` to the queue upsert.
 *
 * @param {Array<string>} videoIds
 * @returns {Promise<Array<{videoId:string, title:string, channelId:string, channelTitle:string, publishedAt:string, thumbnailUrl:string, durationSeconds:(number|undefined), aspectRatio:(number|null), embeddable:(boolean|undefined), description:string, liveBroadcastContent:string, scheduledStartTime?:string, actualStartTime?:string}>>} records in the order given
 */
export async function getVideosByIds(videoIds) {
  const ids = Array.from(new Set((videoIds || []).filter(Boolean)));
  if (!ids.length) return [];

  const details = await getVideoDetails(ids);

  const records = [];
  for (const id of ids) {
    const d = details.get(id);
    if (!d) continue; // Unknown to YouTube: deleted, private, or a bad id.
    records.push({
      videoId: id,
      // Same '(untitled)' fallback the playlist path uses.
      title: d.title || '(untitled)',
      channelId: d.channelId,
      channelTitle: d.channelTitle,
      publishedAt: d.publishedAt,
      thumbnailUrl: d.thumbnailUrl,
      durationSeconds: d.durationSeconds,
      aspectRatio: d.aspectRatio,
      embeddable: d.embeddable,
      description: d.description,
      liveBroadcastContent: d.liveBroadcastContent,
      // Keys omitted rather than undefined when absent: an ordinary upload.
      ...(d.scheduledStartTime ? { scheduledStartTime: d.scheduledStartTime } : {}),
      ...(d.actualStartTime ? { actualStartTime: d.actualStartTime } : {}),
    });
  }
  return records;
}

/**
 * A playlist's title via playlists.list?part=snippet (1 quota unit), or null
 * when YouTube returns no such playlist to this user — a private or missing one
 * answers with an empty list, not an error, so playlistItems.list is what then
 * reports the failure.
 * @param {string} playlistId
 * @returns {Promise<string|null>}
 */
export async function getPlaylistTitle(playlistId) {
  const data = await apiGet('playlists', { part: 'snippet', id: playlistId, maxResults: 1 });
  const item = (data.items || [])[0];
  return (item && item.snippet && item.snippet.title) || null;
}

/**
 * EVERY video id in a playlist, in playlist order: playlistItems.list
 * ?part=contentDetails, paged to the end at PAGE_SIZE per call (1 quota unit
 * each). Deleted and private entries keep their ids here; videos.list is what
 * leaves them out. A missing or private playlist throws ApiError 'notfound'
 * (playlistNotFound) or 'forbidden' (playlistItemsNotAccessible).
 * @param {string} playlistId
 * @param {(fetched:number)=>void} [onProgress] called with the running count
 * @returns {Promise<Array<string>>}
 */
export async function getPlaylistVideoIds(playlistId, onProgress) {
  const ids = [];
  let pageToken = '';
  do {
    const data = await apiGet('playlistItems', {
      part: 'contentDetails',
      playlistId,
      maxResults: PAGE_SIZE,
      pageToken,
    });
    for (const item of data.items || []) {
      const videoId = item.contentDetails && item.contentDetails.videoId;
      if (videoId) ids.push(videoId);
    }
    if (typeof onProgress === 'function') onProgress(ids.length);
    pageToken = data.nextPageToken || '';
  } while (pageToken);
  return ids;
}

/**
 * Batch-fetch channel avatars via channels.list?part=snippet, UP TO 50 ids per
 * call (1 quota unit each), in the same loop style getVideoDetails uses.
 * channels.list exposes the very same snippet.thumbnails shape
 * subscriptions.list does, so channelAvatar() applies unchanged.
 *
 * The caller only invokes this for a channel that is NOT already in
 * yqa_channels, so stashing a video from an already-subscribed channel costs
 * nothing extra.
 *
 * Channels the API omits are simply absent from the Map — the caller falls back
 * to a letter placeholder.
 *
 * @param {Array<string>} channelIds
 * @returns {Promise<Map<string, string>>} channelId -> avatar URL
 */
export async function getChannelAvatars(channelIds) {
  const out = new Map();
  const ids = Array.from(new Set((channelIds || []).filter(Boolean)));
  for (let i = 0; i < ids.length; i += 50) {
    const batch = ids.slice(i, i + 50);
    const data = await apiGet('channels', {
      part: 'snippet',
      id: batch.join(','),
      maxResults: 50,
    });
    for (const item of data.items || []) {
      if (!item.id) continue;
      out.set(item.id, channelAvatar((item.snippet || {}).thumbnails));
    }
  }
  return out;
}

/**
 * One comment resource (a top-level comment or a reply) as a plain object.
 * `text` is snippet.textDisplay, which is PLAIN TEXT only because every request
 * here passes textFormat=plainText — the default is HTML. Not textOriginal: the
 * API guarantees that one only to the comment's own author.
 * @param {object} c a comment resource
 * @returns {{id:string, authorName:string, authorAvatarUrl:string, text:string, likeCount:number, publishedAt:string, edited:boolean}|null}
 */
function shapeComment(c) {
  if (!c || !c.id) return null;
  const s = c.snippet || {};
  return {
    id: c.id,
    authorName: s.authorDisplayName || '',
    authorAvatarUrl: s.authorProfileImageUrl || '',
    text: s.textDisplay || '',
    likeCount: Number.isFinite(s.likeCount) ? s.likeCount : 0,
    publishedAt: s.publishedAt || '',
    edited: !!(s.updatedAt && s.publishedAt && s.updatedAt !== s.publishedAt),
  };
}

/**
 * One page of a video's top-level comments, in YouTube's "Top comments" order:
 * commentThreads.list?part=snippet,replies (1 quota unit). Each thread carries
 * the replies that ride along free — a SUBSET whenever it holds fewer than
 * `totalReplyCount` (getCommentReplies fetches the whole set).
 * Comments turned off is the ApiError kind 'commentsDisabled'.
 * @param {string} videoId
 * @param {string} [pageToken] a previous page's nextPageToken
 * @returns {Promise<{threads:Array<{id:string, comment:object, totalReplyCount:number, replies:Array<object>}>, nextPageToken:(string|null)}>}
 */
export async function getCommentThreads(videoId, pageToken) {
  const data = await apiGet('commentThreads', {
    part: 'snippet,replies',
    videoId,
    order: 'relevance',
    textFormat: 'plainText',
    maxResults: COMMENT_PAGE_SIZE,
    pageToken,
  });
  const threads = [];
  for (const item of data.items || []) {
    const snip = item.snippet || {};
    const comment = shapeComment(snip.topLevelComment);
    if (!item.id || !comment) continue;
    const free = (item.replies && item.replies.comments) || [];
    threads.push({
      id: item.id,
      comment,
      totalReplyCount: Number.isFinite(snip.totalReplyCount) ? snip.totalReplyCount : 0,
      replies: free.map(shapeComment).filter(Boolean),
    });
  }
  return { threads, nextPageToken: data.nextPageToken || null };
}

/**
 * EVERY reply to one top-level comment: comments.list?parentId=…, paged to the
 * end at REPLY_PAGE_SIZE per call (1 quota unit each), in the API's order
 * (oldest first; it takes no order parameter). All or nothing: a page that
 * fails throws, and the pages before it go with it.
 * @param {string} parentId the top-level comment's id (a thread's comment.id)
 * @returns {Promise<Array<object>>} shaped as getCommentThreads' comments
 */
export async function getCommentReplies(parentId) {
  const replies = [];
  let pageToken = '';
  do {
    const data = await apiGet('comments', {
      part: 'snippet',
      parentId,
      textFormat: 'plainText',
      maxResults: REPLY_PAGE_SIZE,
      pageToken,
    });
    for (const item of data.items || []) {
      const reply = shapeComment(item);
      if (reply) replies.push(reply);
    }
    pageToken = data.nextPageToken || '';
  } while (pageToken);
  return replies;
}

/**
 * Classify a non-2xx response and throw an ApiError (no token retry). Shared by
 * the rating write call.
 * @param {Response} resp
 * @param {boolean} wasFresh the token that was sent was minted within
 *        FRESH_TOKEN_MS — a 401 against it is a grant problem (see grantProblem)
 */
async function throwApiError(resp, wasFresh) {
  let body = null;
  try {
    body = await resp.json();
  } catch {
    body = null;
  }
  const reason =
    body && body.error && body.error.errors && body.error.errors[0]
      ? body.error.errors[0].reason
      : null;
  const apiMessage =
    (body && body.error && body.error.message) || resp.statusText || 'Error';

  if (resp.status === 401) {
    if (wasFresh) throw grantProblem();
    throw new ApiError(
      'Your session expired or is missing a required permission.',
      'auth',
      401
    );
  }
  if (resp.status === 403) {
    if (reason === 'quotaExceeded' || reason === 'rateLimitExceeded' || reason === 'dailyLimitExceeded') {
      throw new ApiError(
        'YouTube daily quota reached. Try again after the quota resets (midnight Pacific time).',
        'quota',
        403
      );
    }
    throw new ApiError(apiMessage, 'forbidden', 403);
  }
  if (resp.status === 404) throw new ApiError(apiMessage, 'notfound', 404);
  throw new ApiError(apiMessage, 'http', resp.status);
}

/**
 * Rate a video: POST videos/rate?id=<id>&rating=<like|none> (no body; 204 on
 * success). Quota ~50 units. Throws ApiError on failure — a 401/403 means the
 * write scope was not granted, so the caller should re-consent.
 * @param {string} videoId
 * @param {'like'|'none'} rating
 * @returns {Promise<void>}
 */
export async function rateVideo(videoId, rating) {
  let token = getToken();
  if (!token) token = await ensureToken();
  const wasFresh = tokenIsFresh(); // at send time, as apiGet judges it
  const url = buildUrl('videos/rate', { id: videoId, rating });
  let resp;
  try {
    resp = await fetch(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
    });
  } catch (netErr) {
    throw new ApiError(`Network error contacting YouTube: ${netErr.message}`, 'network', 0);
  }
  if (resp.ok) return; // 204 No Content
  await throwApiError(resp, wasFresh);
}
