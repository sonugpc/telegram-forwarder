"use strict";

const axios = require("axios");
const path = require("path");
const logger = require("./utils/logger");
const JsonStore = require("./db/JsonStore");
const { getRoutesForSource } = require("./config");
const { isRouteActive, handleTwitterTweet } = require("./handler");

const TWITTER_API_BASE = "https://api.twitterapis.com/twitter";
const DEFAULT_POLL_MS = 120000; // 2 minutes
const MAX_RECENT_IDS = 50;

const twitterStore = new JsonStore(path.resolve("./data/twitter_state.db.json"));

/**
 * Extracts normalized tweet objects from various TwitterAPIs response shapes.
 */
function extractTweets(payload) {
  const rawList =
    payload?.tweets ||
    payload?.data?.tweets ||
    payload?.results ||
    (Array.isArray(payload?.data) ? payload.data : null) ||
    (Array.isArray(payload) ? payload : []);

  return rawList
    .map((t) => {
      const id = String(t.id_str || t.id || t.rest_id || "").trim();
      const text = t.full_text || t.text || "";
      const mediaList =
        t.extended_entities?.media ||
        t.entities?.media ||
        t.media ||
        [];
      const firstMedia = Array.isArray(mediaList) ? mediaList[0] : null;
      const imageUrl =
        firstMedia?.media_url_https ||
        firstMedia?.url ||
        firstMedia?.media_url ||
        null;

      return {
        id,
        text,
        imageUrl,
        createdAt: t.created_at || null,
        isRetweet: Boolean(t.retweeted_status || /^RT\s+@/i.test(text)),
      };
    })
    .filter((t) => /^\d+$/.test(t.id));
}

/**
 * Collects unique Twitter usernames (`x:<username>`) from active routes.
 */
function getActiveTwitterHandles(sourceMap) {
  const handles = new Set();
  for (const [sourceKey, routes] of sourceMap.entries()) {
    const key = String(sourceKey).trim();
    if (!key.toLowerCase().startsWith("x:")) continue;
    const hasActiveRoute = routes.some((r) => isRouteActive(r.schedule));
    if (hasActiveRoute) {
      const username = key.slice(2).replace(/^@+/, "").trim().toLowerCase();
      if (username) handles.add(username);
    }
  }
  return [...handles];
}

/**
 * Polls a single Twitter username and forwards only unseen tweets (BigInt watermark).
 */
async function pollUsername(state, username, apiKey) {
  const url = `${TWITTER_API_BASE}/user/tweets`;
  const res = await axios.get(url, {
    params: { username },
    headers: { Authorization: `Bearer ${apiKey}` },
    timeout: 15000,
  });

  const tweets = extractTweets(res.data);
  if (tweets.length === 0) {
    logger.debug(`[TwitterPoller] No tweets returned for @${username}`);
    return;
  }

  const allState = twitterStore.read();
  const userState = allState[username];

  // Compute max ID across returned tweets (ignores pinned-tweet ordering)
  let maxId = BigInt(tweets[0].id);
  for (const t of tweets) {
    const tid = BigInt(t.id);
    if (tid > maxId) maxId = tid;
  }

  // First run: record watermark and skip historical tweets so channels aren't flooded
  if (!userState || !userState.lastSeenId) {
    allState[username] = {
      lastSeenId: maxId.toString(),
      recentIds: tweets.slice(0, MAX_RECENT_IDS).map((t) => t.id),
      lastPolledAt: new Date().toISOString(),
    };
    twitterStore.write(allState);
    logger.info(
      `[TwitterPoller] Initialized watermark for @${username} at ${maxId.toString()} (skipped ${tweets.length} historical tweet(s))`,
    );
    return;
  }

  const lastSeen = BigInt(userState.lastSeenId);
  const recentSet = new Set(userState.recentIds || []);

  const newTweets = tweets
    .filter((t) => BigInt(t.id) > lastSeen && !recentSet.has(t.id))
    .sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? -1 : 1)); // oldest -> newest

  // Persist updated watermark even if all new tweets are skipped/processed
  const updatedRecent = [
    ...newTweets.map((t) => t.id),
    ...(userState.recentIds || []),
  ].slice(0, MAX_RECENT_IDS);

  allState[username] = {
    lastSeenId: (maxId > lastSeen ? maxId : lastSeen).toString(),
    recentIds: [...new Set(updatedRecent)],
    lastPolledAt: new Date().toISOString(),
  };
  twitterStore.write(allState);

  if (newTweets.length === 0) {
    logger.debug(`[TwitterPoller] No new tweets for @${username}`);
    return;
  }

  logger.info(
    `[TwitterPoller] 🐦 Found ${newTweets.length} new tweet(s) from @${username}`,
  );

  for (const tweet of newTweets) {
    await handleTwitterTweet(state, username, tweet);
  }
}

function isTwitterEnabled() {
  return String(process.env.TWITTER_ENABLED ?? "true").trim().toLowerCase() === "true";
}

/**
 * Runs one poll cycle across all active `x:<username>` sources.
 */
async function pollTwitterOnce(state) {
  if (!isTwitterEnabled()) return;
  const apiKey = (process.env.TWITTERAPIS_KEY || "").trim();
  if (!apiKey) return;

  const handles = getActiveTwitterHandles(state.sourceMap);
  if (handles.length === 0) return;

  for (const username of handles) {
    try {
      await pollUsername(state, username, apiKey);
    } catch (err) {
      const detail = err.response
        ? `HTTP ${err.response.status}: ${JSON.stringify(err.response.data)}`
        : err.message;
      logger.error(`[TwitterPoller] Failed polling @${username}: ${detail}`);
    }
  }
}

/**
 * Starts the recurring Twitter poller.
 */
function startTwitterPoller(state) {
  if (!isTwitterEnabled()) {
    logger.info(
      "[TwitterPoller] Disabled via TWITTER_ENABLED=false — Twitter polling skipped",
    );
    return null;
  }

  const apiKey = (process.env.TWITTERAPIS_KEY || "").trim();
  const intervalMs = parseInt(
    process.env.TWITTER_POLL_INTERVAL_MS || String(DEFAULT_POLL_MS),
    10,
  );

  if (!apiKey) {
    logger.info(
      "[TwitterPoller] TWITTERAPIS_KEY not set — Twitter polling disabled",
    );
    return null;
  }

  logger.info(
    `[TwitterPoller] ✅ Started (interval: ${Math.round(intervalMs / 1000)}s)`,
  );

  // Initial poll after 5s startup settle, then recurring
  setTimeout(() => void pollTwitterOnce(state), 5000);
  return setInterval(() => void pollTwitterOnce(state), intervalMs);
}

module.exports = { startTwitterPoller, pollTwitterOnce, extractTweets };
