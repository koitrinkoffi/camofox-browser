/**
 * Stealth plugin for camofox-browser.
 *
 * Hardens fingerprint and IP-leak vectors that the default camoufox launch
 * does not address out of the box:
 *
 *   - Disables WebRTC peer connections (kills public-IP leak via STUN
 *     srflx candidates — the most common single fingerprint signal beyond
 *     UA itself, and not fixable via HTTP proxy alone).
 *   - Overrides per-session locale, timezone, and geolocation. When no
 *     proxy is configured, core sets these to en-US / America/Los_Angeles /
 *     SF — this plugin lets you point them anywhere via env or config.
 *   - Sets HTTP Accept-Language to match the chosen locale.
 *
 * Geolocation modes (session:creating):
 *   - geoFromIp=true  → resolve latitude/longitude/timezone from the machine's
 *     real egress IP at launch (multi-provider, cached, static fallback). This
 *     auto-follows a VPN / travel / ISP change instead of a hardcoded city.
 *     Only applied when the session has NO proxy (with a proxy the browser
 *     egress differs from this process's IP, so core's proxy-derived geo wins).
 *   - geoFromIp=false → use the static geoLat/geoLon/timezone from config.
 *   NOTE: most sites (incl. LinkedIn) derive their shown "Location" from the IP,
 *   NOT from navigator.geolocation. This keeps JS geolocation *consistent* with
 *   the egress country/timezone; it does not change what IP-geo databases report.
 *
 * Hook points:
 *   - browser:launching   → mutates firefoxUserPrefs (WebRTC kill,
 *                            Accept-Language)
 *   - session:creating    → mutates contextOptions.locale,
 *                            timezoneId, geolocation (async: may await an
 *                            IP-geo lookup, coalesced + cached)
 *
 * Configuration (camofox.config.json → plugins.stealth):
 *   {
 *     "enabled": true,
 *     "locale": "fr-FR",
 *     "timezone": "Europe/Paris",     // fallback when geoFromIp off/unavailable
 *     "geoLat": 48.1173,               // fallback coords
 *     "geoLon": -1.6778,
 *     "blockWebrtc": true,
 *     "geoFromIp": true,               // derive geo/timezone from egress IP
 *     "geoTimezoneFromIp": true,       // also override timezoneId from IP
 *     "geoIpUrls": ["https://ipapi.co/json/", "http://ip-api.com/json/"],
 *     "geoTtlMs": 21600000,            // 6h cache
 *     "geoTimeoutMs": 4000
 *   }
 *
 * Environment overrides (win over config file):
 *   CAMOFOX_STEALTH_LOCALE, CAMOFOX_STEALTH_TZ,
 *   CAMOFOX_STEALTH_GEO_LAT, CAMOFOX_STEALTH_GEO_LON,
 *   CAMOFOX_STEALTH_BLOCK_WEBRTC ("0" to leave WebRTC on),
 *   CAMOFOX_STEALTH_GEO_FROM_IP ("0"/"1"), CAMOFOX_STEALTH_GEO_TZ_FROM_IP,
 *   CAMOFOX_STEALTH_GEO_IP_URL (single URL, replaces the default list).
 *
 * Limitations:
 *   The browser:launching hook fires after camoufox-js's launchOptions() has
 *   already baked the `os` choice into Playwright launch args. This plugin
 *   therefore cannot change navigator.platform, UA family, or WebGL renderer.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const DEFAULT_GEO_URLS = ['https://ipapi.co/json/', 'http://ip-api.com/json/'];
const GEO_CACHE_FILE = path.join(
  process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache'),
  'camofox-stealth-geo.json',
);

function numOr(value, fallback) {
  const n = parseFloat(value);
  return Number.isFinite(n) ? n : fallback;
}

function boolFromEnv(value, fallback) {
  if (value === undefined || value === null) return fallback;
  return value !== '0' && value !== 'false';
}

// Accepts ipapi.co ({latitude,longitude,timezone,city,country_code}) and
// ip-api.com ({lat,lon,timezone,city,countryCode,status}) response shapes.
function parseGeo(data) {
  if (!data || (data.status && data.status !== 'success')) return null;
  const lat = numOr(data.latitude, numOr(data.lat, null));
  const lon = numOr(data.longitude, numOr(data.lon, null));
  if (lat === null || lon === null) return null;
  return {
    lat,
    lon,
    timezone: data.timezone || null,
    city: data.city || null,
    country: data.country_code || data.countryCode || data.country || null,
  };
}

// ---- module-level geo cache (shared across sessions) ----
let geoCache = null; // { lat, lon, timezone, city, country, ts }
let inflight = null;

function loadDiskCache() {
  try {
    const d = JSON.parse(fs.readFileSync(GEO_CACHE_FILE, 'utf8'));
    if (typeof d.lat === 'number' && typeof d.lon === 'number' && d.ts) geoCache = d;
  } catch {
    /* no cache yet */
  }
}

function saveDiskCache() {
  try {
    fs.mkdirSync(path.dirname(GEO_CACHE_FILE), { recursive: true });
    fs.writeFileSync(GEO_CACHE_FILE, JSON.stringify(geoCache));
  } catch {
    /* best effort */
  }
}

async function fetchGeo(urls, timeoutMs, log) {
  for (const url of urls) {
    try {
      const res = await fetch(url, {
        signal: AbortSignal.timeout(timeoutMs),
        headers: { accept: 'application/json' },
      });
      if (!res.ok) continue;
      const g = parseGeo(await res.json());
      if (g) {
        log('info', 'stealth: geo resolved from IP', {
          url, city: g.city, country: g.country, tz: g.timezone, lat: g.lat, lon: g.lon,
        });
        return g;
      }
    } catch (e) {
      log('warn', 'stealth: geo lookup failed', { url, err: String((e && e.message) || e) });
    }
  }
  return null;
}

// Returns cached geo when fresh; otherwise refreshes (coalesced). A stale
// cache is returned immediately with a background refresh, so a session never
// blocks once we have *any* value. Only a cold start (no cache) awaits a fetch.
async function resolveGeo(cfg, log) {
  const fresh = geoCache && Date.now() - geoCache.ts < cfg.geoTtlMs;
  if (fresh) return geoCache;

  if (!inflight) {
    inflight = fetchGeo(cfg.geoIpUrls, cfg.geoTimeoutMs, log)
      .then((g) => {
        if (g) {
          geoCache = { ...g, ts: Date.now() };
          saveDiskCache();
        }
        return geoCache;
      })
      .catch(() => geoCache)
      .finally(() => { inflight = null; });
  }
  const pending = inflight;
  if (geoCache) return geoCache; // stale-but-usable; refresh continues in bg
  return pending; // cold: await the bounded lookup
}

export async function register(app, ctx, pluginConfig = {}) {
  const { events, log } = ctx;

  const envUrl = process.env.CAMOFOX_STEALTH_GEO_IP_URL;
  const cfg = {
    locale: process.env.CAMOFOX_STEALTH_LOCALE || pluginConfig.locale || null,
    timezone: process.env.CAMOFOX_STEALTH_TZ || pluginConfig.timezone || null,
    geoLat: numOr(process.env.CAMOFOX_STEALTH_GEO_LAT, numOr(pluginConfig.geoLat, null)),
    geoLon: numOr(process.env.CAMOFOX_STEALTH_GEO_LON, numOr(pluginConfig.geoLon, null)),
    blockWebrtc: boolFromEnv(
      process.env.CAMOFOX_STEALTH_BLOCK_WEBRTC,
      pluginConfig.blockWebrtc !== false,
    ),
    forceIpv4: boolFromEnv(
      process.env.CAMOFOX_STEALTH_FORCE_IPV4,
      pluginConfig.forceIpv4 !== false,
    ),
    geoFromIp: boolFromEnv(
      process.env.CAMOFOX_STEALTH_GEO_FROM_IP,
      pluginConfig.geoFromIp === true,
    ),
    geoTimezoneFromIp: boolFromEnv(
      process.env.CAMOFOX_STEALTH_GEO_TZ_FROM_IP,
      pluginConfig.geoTimezoneFromIp !== false,
    ),
    geoIpUrls: envUrl
      ? [envUrl]
      : (Array.isArray(pluginConfig.geoIpUrls) && pluginConfig.geoIpUrls.length
        ? pluginConfig.geoIpUrls
        : DEFAULT_GEO_URLS),
    geoTtlMs: numOr(pluginConfig.geoTtlMs, 6 * 60 * 60 * 1000),
    geoTimeoutMs: numOr(pluginConfig.geoTimeoutMs, 4000),
  };

  log('info', 'stealth plugin registered', cfg);

  if (cfg.geoFromIp) {
    loadDiskCache();
    // Warm the cache in the background so the first session doesn't block.
    resolveGeo(cfg, log).catch(() => {});
  }

  events.on('browser:launching', ({ options }) => {
    options.firefoxUserPrefs = options.firefoxUserPrefs || {};
    if (cfg.blockWebrtc) {
      options.firefoxUserPrefs['media.peerconnection.enabled'] = false;
      options.firefoxUserPrefs['media.peerconnection.ice.no_host'] = true;
      options.firefoxUserPrefs['media.peerconnection.ice.proxy_only_if_behind_proxy'] = true;
    }
    if (cfg.locale) {
      options.firefoxUserPrefs['intl.accept_languages'] = `${cfg.locale},en`;
    }
    if (cfg.forceIpv4) {
      // Force IPv4-only egress. On a dual-stack residential line the IPv6 privacy
      // address rotates and Happy Eyeballs mixes v4/v6, so one li_at cookie is
      // seen from several IPs — LinkedIn's clearest "session on two IPs" bot
      // signal → mid-session logout. Pinning to the stable v4 removes the flap.
      options.firefoxUserPrefs['network.dns.disableIPv6'] = true;
    }
  });

  events.on('session:creating', async ({ contextOptions }) => {
    if (cfg.locale) contextOptions.locale = cfg.locale;

    // With a proxy, the browser's egress IP differs from this process's IP, so
    // leave whatever geo/timezone core derived from the proxy IP untouched.
    if (contextOptions.proxy) return;

    if (cfg.geoFromIp) {
      const g = await resolveGeo(cfg, log).catch(() => null);
      if (g) {
        contextOptions.geolocation = { latitude: g.lat, longitude: g.lon };
        contextOptions.timezoneId = (cfg.geoTimezoneFromIp && g.timezone)
          ? g.timezone
          : (cfg.timezone || contextOptions.timezoneId);
        return;
      }
      // fall through to static fallback if the lookup produced nothing
    }

    if (cfg.timezone) contextOptions.timezoneId = cfg.timezone;
    if (cfg.geoLat !== null && cfg.geoLon !== null) {
      contextOptions.geolocation = { latitude: cfg.geoLat, longitude: cfg.geoLon };
    }
  });
}

export default register;
