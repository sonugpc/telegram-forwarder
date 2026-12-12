const { Api } = require("teleproto");
const { CustomFile } = require("teleproto/client/uploads");
const logger = require("./utils/logger");
const whatsapp = require("./whatsapp");
const { postToWordPress } = require("./wordpress");

/**
 * Sends a text message to a destination channel.
 */
async function sendText(client, destination, text) {
  await client.sendMessage(destination, {
    message: text,
    parseMode: "md",
    linkPreview: false,
  });
}

/**
 * Sends a media message (photo, video, document, etc.) to a destination channel.
 * Supports both Telegram MTProto media objects and raw media Buffers (e.g. from WhatsApp webhook).
 */
async function sendMedia(client, destination, originalMessage, captionText) {
  try {
    let fileToSend = originalMessage.media;

    if (originalMessage._mediaBuffer) {
      const ext = (originalMessage._mediaMimetype || "image/jpeg").split("/")[1]?.split(";")[0] || "jpg";
      const filename = originalMessage._mediaFilename || `media.${ext}`;
      fileToSend = new CustomFile(
        filename,
        originalMessage._mediaBuffer.length,
        "",
        originalMessage._mediaBuffer,
      );
    } else if (originalMessage._mediaUrl) {
      fileToSend = originalMessage._mediaUrl;
    }

    await client.sendFile(destination, {
      file: fileToSend,
      caption: captionText || "",
      parseMode: "md",
      forceDocument: false,
    });
  } catch (err) {
    logger.warn(
      `[Forwarder] sendFile failed, falling back to text-only for dest ${destination}: ${err.message}`,
    );
    if (captionText) {
      await sendText(client, destination, captionText);
    }
  }
}

/**
 * Checks if a media type is allowed by the route filter config.
 */
function isMediaAllowed(route, mediaType) {
  if (!route.filters?.allowMedia) return false;
  const allowed = route.filters?.allowedMediaTypes;
  if (!allowed || allowed.length === 0) return true; // allow all if not specified
  return allowed.includes(mediaType);
}

/**
 * Core forwarding function.
 *
 * @param {TelegramClient} client - Authenticated GramJS client
 * @param {Object} route - Route config object
 * @param {Object} originalMessage - Original GramJS message object
 * @param {string|null} processedText - Converted text from processor (null = use original)
 * @param {string|null} mediaType - Detected media type (null = text-only message)
 */
async function forwardMessage(
  client,
  route,
  originalMessage,
  processedText,
  mediaType,
) {
  let textToSend =
    processedText !== null ? processedText : originalMessage.message || "";

  // Append global tagline if configured
  if (process.env.GLOBAL_TAGLINE && textToSend.trim()) {
    textToSend = `${textToSend}\n\n${process.env.GLOBAL_TAGLINE}`;
  }

  // Original raw text (before any affiliate conversion) — used for WordPress payload
  const originalText = originalMessage.message || "";

  const destinations = route.destinations || [];
  const waDestinations = route.waDestinations || [];
  const wpDestinations = route.wpDestinations || [];

  // Stats counters (returned to caller for persistence)
  let telegramSent = 0,
    whatsappSent = 0,
    wordpressSent = 0,
    failed = 0;

  if (
    destinations.length === 0 &&
    waDestinations.length === 0 &&
    wpDestinations.length === 0
  ) {
    logger.warn(
      `[Forwarder] Route "${route.id}" has no destinations configured`,
    );
    return { telegramSent, whatsappSent, wordpressSent, failed };
  }

  const hasMedia = !!originalMessage.media && mediaType !== null;
  const hasText = !!textToSend.trim();

  // 1. Forward to Telegram destinations
  if (destinations.length > 0 && !client) {
    logger.warn(`[Forwarder] Telegram client not ready — skipping ${destinations.length} Telegram destination(s)`);
    failed += destinations.length;
  } else {
    for (const destination of destinations) {
    let destName = destination;
    try {
      const destEntity = await client.getEntity(destination);
      destName = destEntity.username
        ? `@${destEntity.username}`
        : destEntity.title || destEntity.firstName || destination;
    } catch (err) {
      // Unresolved entity, keep as is
    }

    try {
      if (hasMedia && isMediaAllowed(route, mediaType)) {
        // Caption = processed/original text
        logger.info(
          `[Forwarder] → Sending ${mediaType} to ${destName} (route: ${route.id})`,
        );
        await sendMedia(client, destination, originalMessage, textToSend);
        telegramSent++;
      } else if (hasMedia && !isMediaAllowed(route, mediaType)) {
        // Media filtered out — send text caption only (if any)
        logger.info(
          `[Forwarder] Media type "${mediaType}" filtered for route "${route.id}", sending text only`,
        );
        if (hasText && route.filters?.allowText !== false) {
          await sendText(client, destination, textToSend);
          telegramSent++;
        }
      } else if (hasText && route.filters?.allowText !== false) {
        // Pure text message
        logger.info(
          `[Forwarder] → Sending text message to ${destName} (route: ${route.id})`,
        );
        await sendText(client, destination, textToSend);
        telegramSent++;
      } else {
        logger.info(
          `[Forwarder] Message filtered out for route "${route.id}" to ${destName} — no text or allowed media`,
        );
      }
    } catch (err) {
      logger.error(
        `[Forwarder] Failed to send to ${destName} (route: ${route.id}): ${err.message}`,
      );
      failed++;
    }
    }
  }

  // 2. Forward to WhatsApp destinations
  for (const waDest of waDestinations) {
    try {
      let waResult;
      if (
        hasMedia &&
        mediaType === "photo" &&
        isMediaAllowed(route, mediaType)
      ) {
        let photoUrl = originalMessage._mediaUrl || "";
        if (!photoUrl && originalMessage.media.photo) {
          photoUrl = `https://media.bigtricks.in/file/${originalMessage.media.photo.id}`;
        }
        if (photoUrl || originalMessage._mediaBuffer) {
          logger.info(
            `[Forwarder] → Sending WhatsApp image to ${waDest} (route: ${route.id})`,
          );
          waResult = await whatsapp.sendImageMessage(
            photoUrl,
            textToSend,
            waDest,
            {
              mediaBase64: originalMessage._mediaBuffer?.toString("base64"),
              mediaType: originalMessage._mediaMimetype || "image/jpeg",
              filename: originalMessage._mediaFilename || undefined,
            },
          );
        } else if (hasText && route.filters?.allowText !== false) {
          logger.info(
            `[Forwarder] → Sending WhatsApp text message to ${waDest} (route: ${route.id})`,
          );
          waResult = await whatsapp.sendTextMessage(textToSend, waDest);
        }
      } else if (hasText && route.filters?.allowText !== false) {
        logger.info(
          `[Forwarder] → Sending WhatsApp text message to ${waDest} (route: ${route.id})`,
        );
        waResult = await whatsapp.sendTextMessage(textToSend, waDest);
      }
      if (waResult?.success) whatsappSent++;
      else if (waResult) failed++;
    } catch (err) {
      logger.error(
        `[Forwarder] Failed to send to WhatsApp ${waDest} (route: ${route.id}): ${err.message}`,
      );
      failed++;
    }
  }

  // 3. Forward to WordPress destinations
  for (const wpDest of wpDestinations) {
    if (!wpDest.endpoint) continue;
    try {
      const wpResult = await postToWordPress(
        wpDest.endpoint,
        wpDest.siteurl || "",
        originalText,
      );
      if (wpResult.success) wordpressSent++;
      else failed++;
    } catch (err) {
      logger.error(
        `[Forwarder] Failed to post to WordPress ${wpDest.endpoint} (route: ${route.id}): ${err.message}`,
      );
      failed++;
    }
  }

  return { telegramSent, whatsappSent, wordpressSent, failed };
}

module.exports = { forwardMessage, isMediaAllowed };
