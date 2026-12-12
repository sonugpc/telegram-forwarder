const express = require("express");
const fs = require("fs");
const path = require("path");
const { loadConfig, normalizeSources } = require("./config");
const logger = require("./utils/logger");
const logStore = require("./utils/logStore");
const whatsapp = require("./whatsapp");
const statsModel = require("./db/models/stats");
const { handleWhatsAppWebhook } = require("./handler");

// ─────────────────────────────────────────────────────────────────────────────
//  Helpers
// ─────────────────────────────────────────────────────────────────────────────

function saveRoutesConfig(routes) {
  const configPath = path.resolve(
    process.env.ROUTES_CONFIG_PATH || "./config/routes.json",
  );
  const dir = path.dirname(configPath);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(configPath, JSON.stringify({ routes }, null, 2));
}

function generateId() {
  return `route_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
}

function sanitizeWhatsAppWebhookPayload(value, key = "", parentKey = "") {
  const normalizedKey = key.toLowerCase();
  if (["body", "text", "caption", "message"].includes(normalizedKey)) {
    const length = typeof value === "string" ? value.length : 0;
    return `[redacted; ${length} characters]`;
  }
  if (/token|secret|api.?key|authorization/.test(normalizedKey)) {
    return "[redacted]";
  }
  if (parentKey === "media" && normalizedKey === "data") {
    const length = typeof value === "string" ? value.length : 0;
    return `[redacted media data; ${length} characters]`;
  }
  if (Array.isArray(value)) {
    return value.map((item) =>
      sanitizeWhatsAppWebhookPayload(item, key, parentKey),
    );
  }
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([childKey, childValue]) => [
        childKey,
        sanitizeWhatsAppWebhookPayload(childValue, childKey, key.toLowerCase()),
      ]),
    );
  }
  return value;
}

/**
 * Fetches all channel/group dialogs from the Telegram client.
 * Returns array of { id, name, type, username }
 */
async function fetchChannels(telegramClient) {
  if (!telegramClient) return [];
  try {
    const dialogs = await telegramClient.getDialogs({ limit: 200 });
    return dialogs
      .filter((d) => d.isChannel || d.isGroup)
      .map((d) => {
        const entity = d.entity;
        // Build Bot-API style ID
        const rawId = entity.id?.value ?? entity.id;
        const id = d.isChannel ? `-100${rawId}` : `-${rawId}`;
        return {
          id: String(id),
          name: d.title || entity.title || entity.firstName || "Unknown",
          type: d.isChannel ? "channel" : "group",
          username: entity.username || null,
        };
      });
  } catch (err) {
    logger.error(`[Server] Failed to fetch channels: ${err.message}`);
    return [];
  }
}

// ─────────────────────────────────────────────────────────────────────────────
//  Express App Factory
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Creates and configures the Express app.
 * @param {object} state - Shared mutable state: { sourceMap, routes, startedAt, telegramClient }
 */
function createServer(state) {
  const app = express();
  app.use(express.json({ limit: "20mb" }));

  // ─── Outbound Webhook Receivers (authenticated via x-webhook-secret) ────────
  const handleWaIngest = (req, res) => {
    const expectedSecret = process.env.WHATSAPP_WEBHOOK_SECRET;
    if (expectedSecret && req.headers["x-webhook-secret"] !== expectedSecret) {
      return res.status(401).json({ success: false, error: "Invalid webhook secret" });
    }
    logger.info(
      `[WhatsAppIngest] Received webhook payload: ${JSON.stringify(
        sanitizeWhatsAppWebhookPayload(req.body),
      )}`,
    );
    res.json({ success: true, accepted: true });
    handleWhatsAppWebhook(state, req.body).catch((err) => {
      logger.error(`[WhatsAppIngest] Error processing webhook: ${err.message}`);
    });
  };
  app.post("/ingest/whatsapp", handleWaIngest);
  app.post("/api/webhook/whatsapp", handleWaIngest);

  // Basic API Authentication (if ADMIN_PASSWORD is set)
  app.use((req, res, next) => {
    if (!process.env.ADMIN_PASSWORD) return next();

    const b64auth = (req.headers.authorization || "").split(" ")[1] || "";
    const [login, password] = Buffer.from(b64auth, "base64")
      .toString()
      .split(":");

    if (login === "admin" && password === process.env.ADMIN_PASSWORD) {
      return next();
    }
    res.set("WWW-Authenticate", 'Basic realm="401"');
    res.status(401).send("Authentication required.");
  });

  // Authentication middleware for all API endpoints
  function requireAuth(req, res, next) {
    if (!process.env.ADMIN_PASSWORD) return next();

    const b64auth = (req.headers.authorization || "").split(" ")[1] || "";
    const [login, password] = Buffer.from(b64auth, "base64")
      .toString()
      .split(":");

    if (login === "admin" && password === process.env.ADMIN_PASSWORD) {
      return next();
    }
    res.status(401).json({ success: false, error: "Authentication required" });
  }

  // Serve admin UI static files
  app.use(express.static(path.join(__dirname, "..", "public")));

  // ─── Probes ────────────────────────────────────────────────────────────────

  app.get("/health", (req, res) => {
    res.json({ status: "ok", uptime: process.uptime() });
  });

  app.get("/status", requireAuth, (req, res) => {
    const routeSummary = (state.routes || []).map((r) => {
      const sources = normalizeSources(r);
      return {
        id: r.id,
        name: r.name || "",
        enabled: r.enabled !== false,
        source: sources[0] || r.source || "",
        sources,
        destinations: r.destinations || [],
        waDestinations: r.waDestinations || [],
        wpDestinations: r.wpDestinations || [],
        processing: {
          enabled: r.processing?.enabled || false,
          url: r.processing?.url || "",
          skipOnError: r.processing?.skipOnError !== false,
          timeoutMs: r.processing?.timeoutMs || 5000,
        },
        filters: r.filters || {},
        schedule: r.schedule || {
          enabled: false,
          startTime: "00:00",
          endTime: "23:59",
          timezone: "Local",
        },
      };
    });

    res.json({
      status: "running",
      uptime: process.uptime(),
      startedAt: state.startedAt,
      needsAuth: !!state.needsAuth,
      authType: state.needsAuth || null,
      totalRoutes: routeSummary.length,
      enabledRoutes: routeSummary.filter((r) => r.enabled).length,
      routes: routeSummary,
    });
  });

  // ─── Auth API ──────────────────────────────────────────────────────────────

  app.post("/api/auth/:type", requireAuth, (req, res) => {
    const { type } = req.params; // 'phone', 'code', 'password'
    const { value } = req.body;

    if (state.authResolvers && state.authResolvers[type]) {
      state.authResolvers[type](value);
      res.json({ success: true });
    } else {
      res.status(400).json({
        success: false,
        error: `No active auth request of type ${type}`,
      });
    }
  });

  // ─── Channels API ──────────────────────────────────────────────────────────

  /**
   * GET /api/channels
   * Returns all Telegram channels/groups the user is a member of.
   */
  app.get("/api/channels", requireAuth, async (req, res) => {
    try {
      const channels = await fetchChannels(state.telegramClient);
      res.json({ success: true, channels });
    } catch (err) {
      res.status(500).json({ success: false, error: err.message });
    }
  });

  /**
   * GET /api/whatsapp/contacts
   * Proxies request to WAHA API to fetch all WhatsApp chats and channels
   */
  app.get("/api/whatsapp/contacts", requireAuth, async (req, res) => {
    try {
      const [chatsRes, channelsRes] = await Promise.all([
        whatsapp.getChats(),
        whatsapp.getChannels(),
      ]);

      res.json({
        success: true,
        chats: chatsRes.success ? chatsRes.data : [],
        channels: channelsRes.success ? channelsRes.data : [],
        errors: {
          chats: chatsRes.success ? null : "Failed to fetch chats",
          channels: channelsRes.success ? null : "Failed to fetch channels",
        },
      });
    } catch (err) {
      res.status(500).json({ success: false, error: err.message });
    }
  });

  // ─── Routes API ────────────────────────────────────────────────────────────

  /**
   * GET /api/routes
   * Returns all routes.
   */
  app.get("/api/routes", requireAuth, (req, res) => {
    res.json({ success: true, routes: state.routes || [] });
  });

  /**
   * POST /api/routes
   * Creates a new route and persists to routes.json.
   */
  app.post("/api/routes", requireAuth, (req, res) => {
    try {
      const body = req.body;
      const sources = normalizeSources(body);
      const destinations = Array.isArray(body.destinations)
        ? body.destinations.map(String).filter(Boolean)
        : [];
      const waDestinations = Array.isArray(body.waDestinations)
        ? body.waDestinations.map(String).filter(Boolean)
        : [];
      const wpDestinations = Array.isArray(body.wpDestinations)
        ? body.wpDestinations
            .map((d) => ({
              endpoint: String(d.endpoint || ""),
              siteurl: String(d.siteurl || ""),
            }))
            .filter((d) => d.endpoint)
        : [];

      if (
        sources.length === 0 ||
        (destinations.length === 0 &&
          waDestinations.length === 0 &&
          wpDestinations.length === 0)
      ) {
        return res.status(400).json({
          success: false,
          error:
            "At least one source and one destination (Telegram, WhatsApp, or WordPress) are required",
        });
      }

      const newRoute = {
        id: body.id || generateId(),
        name: body.name || "",
        enabled: body.enabled !== false,
        source: sources[0],
        sources,
        destinations,
        waDestinations,
        wpDestinations,
        processing: {
          enabled: body.processing?.enabled || false,
          url: body.processing?.url || "",
          timeoutMs: body.processing?.timeoutMs || 5000,
          skipOnError: body.processing?.skipOnError !== false,
        },
        filters: {
          allowText: body.filters?.allowText !== false,
          allowMedia: body.filters?.allowMedia !== false,
          allowedMediaTypes: body.filters?.allowedMediaTypes || [
            "photo",
            "video",
            "document",
            "audio",
            "voice",
            "sticker",
            "animation",
          ],
        },
        schedule: {
          enabled: body.schedule?.enabled || false,
          startTime: body.schedule?.startTime || "00:00",
          endTime: body.schedule?.endTime || "23:59",
          timezone: body.schedule?.timezone || "Local",
        },
      };

      const updatedRoutes = [...(state.routes || []), newRoute];
      saveRoutesConfig(updatedRoutes);

      // Reload into live state
      const configPath =
        process.env.ROUTES_CONFIG_PATH || "./config/routes.json";
      const { routes, sourceMap } = loadConfig(configPath);
      state.routes = routes;
      state.sourceMap = sourceMap;

      logger.info(`[Server] Route "${newRoute.id}" created`);
      res.status(201).json({ success: true, route: newRoute });
    } catch (err) {
      logger.error(`[Server] Create route failed: ${err.message}`);
      res.status(500).json({ success: false, error: err.message });
    }
  });

  /**
   * PUT /api/routes/:id
   * Updates an existing route by ID and persists.
   */
  app.put("/api/routes/:id", requireAuth, (req, res) => {
    try {
      const { id } = req.params;
      const routes = state.routes || [];
      const idx = routes.findIndex((r) => r.id === id);

      if (idx === -1) {
        return res
          .status(404)
          .json({ success: false, error: `Route "${id}" not found` });
      }

      const body = req.body;
      const incomingSources =
        body.sources !== undefined || body.source !== undefined
          ? normalizeSources(body)
          : normalizeSources(routes[idx]);
      const updated = {
        ...routes[idx],
        name: body.name ?? routes[idx].name,
        enabled:
          body.enabled !== undefined ? body.enabled : routes[idx].enabled,
        source: incomingSources[0] || routes[idx].source,
        sources: incomingSources,
        destinations: body.destinations
          ? body.destinations.map(String)
          : routes[idx].destinations || [],
        waDestinations: body.waDestinations
          ? body.waDestinations.map(String)
          : routes[idx].waDestinations || [],
        wpDestinations: body.wpDestinations
          ? body.wpDestinations
              .map((d) => ({
                endpoint: String(d.endpoint || ""),
                siteurl: String(d.siteurl || ""),
              }))
              .filter((d) => d.endpoint)
          : routes[idx].wpDestinations || [],
        processing: {
          ...routes[idx].processing,
          ...body.processing,
        },
        filters: {
          ...routes[idx].filters,
          ...body.filters,
        },
        schedule: {
          ...routes[idx].schedule,
          ...body.schedule,
        },
      };

      const updatedRoutes = [...routes];
      updatedRoutes[idx] = updated;
      saveRoutesConfig(updatedRoutes);

      const configPath =
        process.env.ROUTES_CONFIG_PATH || "./config/routes.json";
      const { routes: r2, sourceMap } = loadConfig(configPath);
      state.routes = r2;
      state.sourceMap = sourceMap;

      logger.info(`[Server] Route "${id}" updated`);
      res.json({ success: true, route: updated });
    } catch (err) {
      logger.error(`[Server] Update route failed: ${err.message}`);
      res.status(500).json({ success: false, error: err.message });
    }
  });

  /**
   * DELETE /api/routes/:id
   * Deletes a route by ID and persists.
   */
  app.delete("/api/routes/:id", requireAuth, (req, res) => {
    try {
      const { id } = req.params;
      const routes = state.routes || [];
      const idx = routes.findIndex((r) => r.id === id);

      if (idx === -1) {
        return res
          .status(404)
          .json({ success: false, error: `Route "${id}" not found` });
      }

      const updatedRoutes = routes.filter((r) => r.id !== id);
      saveRoutesConfig(updatedRoutes);

      const configPath =
        process.env.ROUTES_CONFIG_PATH || "./config/routes.json";
      const { routes: r2, sourceMap } = loadConfig(configPath);
      state.routes = r2;
      state.sourceMap = sourceMap;

      logger.info(`[Server] Route "${id}" deleted`);
      res.json({ success: true });
    } catch (err) {
      logger.error(`[Server] Delete route failed: ${err.message}`);
      res.status(500).json({ success: false, error: err.message });
    }
  });

  /**
   * POST /routes/reload  (legacy — keep for backward compat)
   * Hot-reloads routes.json without restart.
   */
  app.post("/routes/reload", requireAuth, (req, res) => {
    try {
      const configPath =
        process.env.ROUTES_CONFIG_PATH || "./config/routes.json";
      const { routes, sourceMap } = loadConfig(configPath);
      state.routes = routes;
      state.sourceMap = sourceMap;
      logger.info(`[Server] Routes reloaded: ${routes.length} routes`);
      res.json({ success: true, message: `Reloaded ${routes.length} routes` });
    } catch (err) {
      logger.error(`[Server] Routes reload failed: ${err.message}`);
      res.status(500).json({ success: false, error: err.message });
    }
  });

  // ─── Logs API ──────────────────────────────────────────────────────────────

  // ─── Stats API ─────────────────────────────────────────────────────────────

  /**
   * GET /api/stats
   * Returns aggregated forwarding statistics from the local JSON store.
   */
  app.get("/api/stats", requireAuth, (req, res) => {
    try {
      res.json({ success: true, ...statsModel.getStats() });
    } catch (err) {
      res.status(500).json({ success: false, error: err.message });
    }
  });

  /**
   * DELETE /api/stats
   * Resets all forwarding statistics.
   */
  app.delete("/api/stats", requireAuth, (req, res) => {
    try {
      statsModel.reset();
      logger.info("[Server] Forwarding stats reset");
      res.json({ success: true });
    } catch (err) {
      res.status(500).json({ success: false, error: err.message });
    }
  });

  // ─── Logs API ──────────────────────────────────────────────────────────────

  /**
   * GET /api/logs?limit=200&level=info
   * Returns buffered log entries.
   */
  app.get("/api/logs", requireAuth, (req, res) => {
    const limit = parseInt(req.query.limit || "200", 10);
    const level = req.query.level || null;
    res.json({ success: true, logs: logStore.getEntries(limit, level) });
  });

  /**
   * DELETE /api/logs
   * Clears the log buffer.
   */
  app.delete("/api/logs", requireAuth, (req, res) => {
    logStore.clear();
    res.json({ success: true });
  });

  /**
   * GET /api/logs/stream
   * Server-Sent Events stream — pushes new log lines to connected clients.
   */
  app.get("/api/logs/stream", requireAuth, (req, res) => {
    logStore.registerSseClient(res);
  });

  return app;
}

/**
 * Starts the Express HTTP server on the configured port.
 */
function startServer(state) {
  const app = createServer(state);
  const port = parseInt(process.env.PORT || "3000", 10);

  const server = app.listen(port, () => {
    logger.info(
      `[Server] ✅ Express server listening on http://localhost:${port}`,
    );
    logger.info(`[Server]    → Admin UI:            http://localhost:${port}`);
    logger.info(`[Server]    → GET  /health`);
    logger.info(`[Server]    → GET  /status`);
    logger.info(`[Server]    → GET  /api/channels`);
    logger.info(`[Server]    → GET/POST /api/routes`);
    logger.info(`[Server]    → PUT/DELETE /api/routes/:id`);
    logger.info(`[Server]    → GET  /api/logs`);
    logger.info(`[Server]    → GET  /api/logs/stream  (SSE)`);
  });

  server.on("error", (err) => {
    if (err.code === "EADDRINUSE") {
      logger.error(
        `[Server] Port ${port} is already in use. Set a different PORT in .env`,
      );
    } else {
      logger.error(`[Server] HTTP server error: ${err.message}`);
    }
    process.exit(1);
  });

  return app;
}

module.exports = { startServer };
