const { NewMessage } = require("teleproto/events");
const logger = require("./utils/logger");
const { getRoutesForSource } = require("./config");
const { processMessage, getMediaType } = require("./processor");
const { forwardMessage } = require("./forwarder");
const stats = require("./db/models/stats");

/**
 * Resolves the source channel ID from a GramJS message event.
 * Returns the channel ID as a string in the "-100XXXXX" Bot API format.
 */
function resolveChannelId(message) {
  // For channel posts, peerId is a PeerChannel
  const peerId = message.peerId;
  if (!peerId) return null;

  // GramJS stores raw channel IDs without the -100 prefix
  const rawId = peerId.channelId || peerId.chatId || peerId.userId;
  if (!rawId) return null;

  // Normalize to Bot API format (-100XXXXXXX)
  return `-100${String(rawId)}`;
}

/**
 * Checks if a route is currently active based on its schedule.
 */
function isRouteActive(schedule) {
  if (!schedule || !schedule.enabled) return true;

  let timeString;
  try {
    const options = { hour: "2-digit", minute: "2-digit", hourCycle: "h23" };
    if (schedule.timezone && schedule.timezone !== "Local") {
      options.timeZone = schedule.timezone;
    }
    timeString = new Intl.DateTimeFormat("en-CA", options).format(new Date());
  } catch (err) {
    logger.warn(
      `[Handler] Invalid timezone "${schedule.timezone}", using Local time`,
    );
    timeString = new Intl.DateTimeFormat("en-CA", {
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    }).format(new Date());
  }

  const currentStr = timeString;
  const startStr = schedule.startTime || "00:00";
  const endStr = schedule.endTime || "23:59";

  if (startStr <= endStr) {
    return currentStr >= startStr && currentStr <= endStr;
  } else {
    // Overnight schedule
    return currentStr >= startStr || currentStr <= endStr;
  }
}

const entityNameCache = new Map();

/**
 * Resolves a human-readable name for a Telegram peer, with in-memory caching.
 */
async function resolveSourceName(client, peerId, fallbackId) {
  if (entityNameCache.has(fallbackId)) {
    return entityNameCache.get(fallbackId);
  }
  let name = fallbackId;
  try {
    if (client && peerId) {
      const chat = await client.getEntity(peerId);
      const resolved = chat.username
        ? `@${chat.username}`
        : chat.title || chat.firstName;
      if (resolved) {
        name = resolved;
        entityNameCache.set(fallbackId, name);
      }
    }
  } catch (err) {
    // Ignore entity fetch error, keep fallbackId
  }
  return name;
}

/**
 * Processes a single incoming Telegram message through the route pipeline.
 * Exported as handleMessageWithMap for hot-reload support in index.js.
 */
async function handleMessageWithMap(client, sourceMap, event) {
  const message = event.message;
  if (!message) return;

  const channelId = resolveChannelId(message);
  if (!channelId) {
    logger.debug(
      `[Handler] Could not resolve channel ID for message ${message.id}`,
    );
    return;
  }

  const fromName = await resolveSourceName(client, message.peerId, channelId);
  const displaySource = fromName !== channelId ? `${fromName} (${channelId})` : channelId;

  let routes = getRoutesForSource(sourceMap, channelId);
  if (routes.length === 0) {
    logger.info(
      `[Handler] No enabled routes for channel ${displaySource} — ignoring`,
    );
    return;
  }

  // Apply schedule logic
  routes = routes.filter((r) => {
    if (!isRouteActive(r.schedule)) {
      logger.info(
        `[Handler] Route "${r.name || r.id}" is outside active schedule window — skipping`,
      );
      return false;
    }
    return true;
  });

  if (routes.length === 0) return;

  logger.info(
    `[Handler] 📨 Incoming message ${message.id} from ${displaySource} — matched ${routes.length} route(s)`,
  );

  const mediaType = getMediaType(message.media);
  await dispatchToRoutes(client, routes, message, mediaType);
}

/**
 * Shared route-processing & forwarding loop for both Telegram and WhatsApp sources.
 */
async function dispatchToRoutes(client, routes, message, mediaType) {
  for (const route of routes) {
    try {
      logger.info(
        `[Handler] Processing route "${route.id}" (${route.name || "unnamed"})`,
      );

      let processedText = null; // null = use original text

      if (route.processing?.enabled && route.processing?.url) {
        const result = await processMessage(route, message);

        // API requested to skip this message entirely
        if (result.skip) {
          logger.info(
            `[Handler] Route "${route.id}" — message skipped by processor`,
          );
          continue;
        }

        if (result.error) {
          // Processing failed — apply skipOnError policy
          if (route.processing.skipOnError === false) {
            logger.warn(
              `[Handler] Route "${route.id}" — processing failed and skipOnError=false, dropping message`,
            );
            continue;
          } else {
            // skipOnError=true (default) — forward original
            logger.warn(
              `[Handler] Route "${route.id}" — processing failed, forwarding original message`,
            );
            processedText = null; // use original
          }
        } else {
          processedText = result.message;
        }
      }

      const counts = await forwardMessage(
        client,
        route,
        message,
        processedText,
        mediaType,
      );
      // Persist forwarding stats
      stats.recordForward(route.id, route.name || route.id, counts);
    } catch (err) {
      logger.error(
        `[Handler] Unhandled error in route "${route.id}" for message ${message.id}: ${err.message}`,
      );
    }
  }
}

function mapMimeToMediaType(mimetype = "") {
  const m = String(mimetype).toLowerCase();
  if (m.startsWith("image/")) return "photo";
  if (m.startsWith("video/")) return "video";
  if (m.startsWith("audio/")) return "audio";
  return "document";
}

/**
 * Handles an incoming WhatsApp webhook payload from whatsapp-api-bigtricks.
 * Matches routes configured with the WhatsApp channel/chat ID in `source` or `sources`.
 */
async function handleWhatsAppWebhook(state, payload) {
  const { event, data } = payload || {};
  if (!data || !data.from) {
    return { matched: 0, ignored: true, reason: "missing_data" };
  }

  if (event !== "message") {
    logger.debug(`[WhatsAppIngest] Ignoring event "${event}" from ${data.from}`);
    return { matched: 0, ignored: true, reason: `event_${event}` };
  }

  const sourceId = String(data.from);
  const waSourceName = data.channelName || data.notifyName || sourceId;
  let routes = getRoutesForSource(state.sourceMap, sourceId);
  if (routes.length === 0) {
    logger.debug(`[WhatsAppIngest] No enabled routes for ${waSourceName} — ignoring`);
    return { matched: 0, ignored: true, reason: "no_routes" };
  }

  routes = routes.filter((r) => {
    if (!isRouteActive(r.schedule)) {
      logger.info(`[WhatsAppIngest] Route "${r.name || r.id}" outside active schedule — skipping`);
      return false;
    }
    return true;
  });

  if (routes.length === 0) {
    return { matched: 0, ignored: true, reason: "outside_schedule" };
  }

  logger.info(
    `[WhatsAppIngest] 📨 Incoming WA ${data.chatType || "message"} ${data.id} from ${waSourceName} — matched ${routes.length} route(s)`,
  );

  const hasMediaBuffer = Boolean(data.hasMedia && data.media?.data);
  const mediaType = hasMediaBuffer ? mapMimeToMediaType(data.media.mimetype) : null;

  const pseudoMessage = {
    id: data.id || `wa_${Date.now()}`,
    date: data.timestamp || Math.floor(Date.now() / 1000),
    message: data.body || "",
    peerId: { channelId: sourceId },
    _sourcePlatform: "whatsapp",
    _mediaBuffer: hasMediaBuffer ? Buffer.from(data.media.data, "base64") : null,
    _mediaMimetype: data.media?.mimetype || null,
    _mediaFilename: data.media?.filename || null,
    media: hasMediaBuffer ? { _isWhatsAppMedia: true } : null,
  };

  await dispatchToRoutes(state.telegramClient, routes, pseudoMessage, mediaType);
  return { matched: routes.length, ignored: false };
}

/**
 * Handles a newly polled X / Twitter tweet from twitter.js.
 * Matches routes configured with `x:<username>` in `source` or `sources`.
 */
async function handleTwitterTweet(state, username, tweet) {
  const sourceId = `x:${String(username).toLowerCase()}`;
  let routes = getRoutesForSource(state.sourceMap, sourceId);
  if (routes.length === 0) return { matched: 0 };

  routes = routes.filter((r) => isRouteActive(r.schedule));
  if (routes.length === 0) return { matched: 0 };

  const hasImage = Boolean(tweet.imageUrl);
  const mediaType = hasImage ? "photo" : null;

  const pseudoMessage = {
    id: tweet.id,
    date: tweet.createdAt
      ? Math.floor(new Date(tweet.createdAt).getTime() / 1000)
      : Math.floor(Date.now() / 1000),
    message: tweet.text || "",
    peerId: { channelId: sourceId },
    _sourcePlatform: "twitter",
    _mediaUrl: tweet.imageUrl || null,
    media: hasImage ? { _isTwitterMedia: true } : null,
  };

  await dispatchToRoutes(state.telegramClient, routes, pseudoMessage, mediaType);
  return { matched: routes.length };
}

/**
 * Registers the NewMessage event listener on the Telegram client.
 * @param {TelegramClient} client
 * @param {Map} sourceMap - Source channel ID -> routes lookup map
 */
function registerHandler(client, sourceMap) {
  client.addEventHandler(
    (event) => handleMessageWithMap(client, sourceMap, event),
    new NewMessage({}),
  );

  logger.info(
    `[Handler] ✅ Message handler registered — listening for new messages`,
  );
}

module.exports = {
  registerHandler,
  handleMessageWithMap,
  handleWhatsAppWebhook,
  handleTwitterTweet,
  dispatchToRoutes,
  isRouteActive,
};
