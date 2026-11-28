const fs = require('fs');
const path = require('path');
const logger = require('./utils/logger');

/**
 * Normalizes route sources to a deduplicated array of string IDs.
 * Backward compatible with legacy single `route.source` and new `route.sources` array.
 */
function normalizeSources(route) {
    const list = [];
    if (Array.isArray(route.sources)) {
        for (const s of route.sources) {
            const id = typeof s === 'object' && s !== null ? s.id : s;
            if (id !== undefined && id !== null && String(id).trim() !== '') {
                list.push(String(id).trim());
            }
        }
    }
    if (route.source !== undefined && route.source !== null && String(route.source).trim() !== '') {
        list.push(String(route.source).trim());
    }
    return [...new Set(list)];
}

/**
 * Validates a single route object for required fields.
 */
function validateRoute(route, index) {
    const errors = [];
    if (!route.id) errors.push(`routes[${index}] missing "id"`);
    const sources = normalizeSources(route);
    if (sources.length === 0) errors.push(`routes[${index}] missing "source" or "sources"`);

    const hasTgDest = Array.isArray(route.destinations) && route.destinations.length > 0;
    const hasWaDest = Array.isArray(route.waDestinations) && route.waDestinations.length > 0;
    const hasWpDest = Array.isArray(route.wpDestinations) && route.wpDestinations.length > 0;
    if (!hasTgDest && !hasWaDest && !hasWpDest) {
        errors.push(`routes[${index}] must have at least one destination (Telegram, WhatsApp, or WordPress)`);
    }

    if (route.processing?.enabled && !route.processing?.url)
        errors.push(`routes[${index}] has processing.enabled=true but no processing.url`);
    return errors;
}

/**
 * Loads and parses the routes config file.
 * Returns { routes, sourceMap } where sourceMap maps source channel id -> [routes]
 */
function loadConfig(configPath) {
    const absPath = path.resolve(configPath);

    if (!fs.existsSync(absPath)) {
        logger.info(`[Config] Routes config not found at: ${absPath}. Creating default empty config.`);
        const dir = path.dirname(absPath);
        if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(absPath, JSON.stringify({ routes: [] }, null, 2));
    }

    const raw = fs.readFileSync(absPath, 'utf-8');
    let parsed;
    try {
        parsed = JSON.parse(raw);
    } catch (err) {
        throw new Error(`Invalid JSON in routes config: ${err.message}`);
    }

    if (!Array.isArray(parsed.routes)) {
        throw new Error(`Routes config must have a top-level "routes" array`);
    }

    // Validate all routes
    const allErrors = [];
    parsed.routes.forEach((route, i) => {
        const errs = validateRoute(route, i);
        allErrors.push(...errs);
    });

    if (allErrors.length > 0) {
        throw new Error(`Routes config validation failed:\n  - ${allErrors.join('\n  - ')}`);
    }

    // Normalize routes in-place (backward compatible) and build source -> routes lookup map
    const sourceMap = new Map();
    const normalizedRoutes = parsed.routes.map((route) => {
        const sources = normalizeSources(route);
        const normalized = {
            ...route,
            sources,
            source: sources[0] || route.source || '',
            destinations: Array.isArray(route.destinations) ? route.destinations.map(String) : [],
            waDestinations: Array.isArray(route.waDestinations) ? route.waDestinations.map(String) : [],
            wpDestinations: Array.isArray(route.wpDestinations) ? route.wpDestinations : [],
        };

        const enabled = normalized.enabled !== false; // default true if not set
        if (!enabled) {
            logger.info(`[Config] Route "${normalized.id}" (${normalized.name || 'unnamed'}) is DISABLED — skipping`);
            return normalized;
        }

        for (const key of sources) {
            if (!sourceMap.has(key)) {
                sourceMap.set(key, []);
            }
            sourceMap.get(key).push(normalized);
        }

        return normalized;
    });

    const enabledCount = normalizedRoutes.filter((r) => r.enabled !== false).length;
    const totalSources = sourceMap.size;

    logger.info(
        `[Config] Loaded ${normalizedRoutes.length} routes (${enabledCount} enabled) across ${totalSources} unique source channel(s)`
    );

    return { routes: normalizedRoutes, sourceMap };
}

/**
 * Returns all enabled routes for a given source channel ID.
 * Returns empty array if no routes configured for that source.
 */
function getRoutesForSource(sourceMap, channelId) {
    return sourceMap.get(String(channelId)) || [];
}

module.exports = { loadConfig, getRoutesForSource, normalizeSources };
