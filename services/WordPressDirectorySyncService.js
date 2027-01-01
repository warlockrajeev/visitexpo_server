/**
 * @file WordPressDirectorySyncService.js
 * @description Background synchronization & ingestion service to fetch WordPress events from visitexpo.in
 * and store them directly in MongoDB so all platform pages, search, and directory views load instantly.
 */

import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';

const __wpSyncFilename = fileURLToPath(import.meta.url);
const __wpSyncDirname = path.dirname(__wpSyncFilename);
import Event from '../models/Event.js';
import DeletedEvent from '../models/DeletedEvent.js';
import EventEngagement from '../models/EventEngagement.js';
import Visitor from '../models/Visitor.js';
import Organization from '../models/Organization.js';
import { parseWpLocation } from '../routes/adminRoutes.js';
import {
  BROKEN_WP_URLS,
  LEGACY_POOL_URL_SET,
  normalizeEventImageUrl,
  isValidEventImageUrl,
  isMismatchedPoolImage,
  isGenuineEventImageUrl,
  fetchLiveWpEventImage,
  fetchLiveWpEventImageWithStatus
} from '../utils/wpEventImageHelper.js';

const WORDPRESS_URL = process.env.WORDPRESS_URL || 'https://visitexpo.in';
const WORDPRESS_API_KEY = process.env.WORDPRESS_API_KEY || '';

// Precomputed category pools for high-quality fallback images (verified 200-OK)
const CATEGORY_IMAGE_POOLS = {
  'Travel & Tourism': [
    'https://visitexpo.in/wp-content/uploads/2026/08/Hotel-Data-Conference-2.jpg',
    'https://visitexpo.in/wp-content/uploads/2026/07/Empowering-Women-Expo-Culture-Entrepreneurship_re.jpg',
    'https://visitexpo.in/wp-content/uploads/2026/08/The-Wedding-Collective-Expo.jpg'
  ],
  'Automotive & EV': [
    'https://visitexpo.in/wp-content/uploads/2026/08/Rush-Administrative-Services-Inc.-Annual-Trucks-Centers-and-Skills-Rodeo-1.jpg',
    'https://visitexpo.in/wp-content/uploads/2026/07/Bharat-Mobility-Global-Expo_new.jpg'
  ],
  'Aerospace & Aviation': [
    'https://visitexpo.in/wp-content/uploads/2026/08/Refining-India-2026.jpg',
    'https://visitexpo.in/wp-content/uploads/2026/09/Scotland-Manufacturing-and-Supply-Chain-Conference-Exhibition-2026_new.jpg'
  ],
  'Logistics & Cargo': [
    'https://visitexpo.in/wp-content/uploads/2026/08/Rush-Administrative-Services-Inc.-Annual-Trucks-Centers-and-Skills-Rodeo-1.jpg',
    'https://visitexpo.in/wp-content/uploads/2026/09/Scotland-Manufacturing-and-Supply-Chain-Conference-Exhibition-2026_new.jpg'
  ],
  'Healthcare & Pharma': [
    'https://visitexpo.in/wp-content/uploads/2026/08/48th-edition-Medicall-Expo-New-Delhi-2026_new.jpg',
    'https://visitexpo.in/wp-content/uploads/2026/06/India-Med-Expo-Hyderabad-1.jpg'
  ],
  'Construction & Infra': [
    'https://visitexpo.in/wp-content/uploads/2026/07/Build-Bangladesh-Expo-31st-Edition.jpg',
    'https://visitexpo.in/wp-content/uploads/2026/07/Bangladesh-Buildcon-International-Expo.jpg',
    'https://visitexpo.in/wp-content/uploads/2026/07/Water-Environment-Expo.jpg'
  ],
  'Technology & AI': [
    'https://visitexpo.in/wp-content/uploads/2026/07/led.png',
    'https://visitexpo.in/wp-content/uploads/2026/09/ITEX-IRAQ_new.jpg'
  ],
  'Textile & Fashion': [
    'https://visitexpo.in/wp-content/uploads/2026/07/Sutraa-The-Indian-Fashion-Exhibition.jpg',
    'https://visitexpo.in/wp-content/uploads/2026/07/gte.png',
    'https://visitexpo.in/wp-content/uploads/2026/07/DyeChem-Bangladesh-Expo-53rd-Edition.jpg',
    'https://visitexpo.in/wp-content/uploads/2026/09/Interfabric-Russia_new.jpg'
  ],
  'Agri & Food Tech': [
    'https://visitexpo.in/wp-content/uploads/2026/08/Food-Connoisseurs-India-Convention-2026.jpg',
    'https://visitexpo.in/wp-content/uploads/2026/06/12.jpg',
    'https://visitexpo.in/wp-content/uploads/2026/07/icecream-social-for-pets.jpg'
  ],
  'Art & Lifestyle': [
    'https://visitexpo.in/wp-content/uploads/2026/08/Couture-India-Show-2026-New-Delhi.jpg',
    'https://visitexpo.in/wp-content/uploads/2026/08/The-Wedding-Collective-Expo.jpg'
  ],
  'Energy & Environment': [
    'https://visitexpo.in/wp-content/uploads/2026/07/Water-Environment-Expo.jpg',
    'https://visitexpo.in/wp-content/uploads/2026/08/9th-India-International-Water-Week-2026.jpg',
    'https://visitexpo.in/wp-content/uploads/2026/07/Water-Bangladesh-Intl-Expo-8th-Edition.jpg',
    'https://visitexpo.in/wp-content/uploads/2026/06/Global-Recycling-Expo-Summit-GREENS.jpg'
  ],
  'Trade & Industry': [
    'https://visitexpo.in/wp-content/uploads/2026/08/Refining-India-2026.jpg',
    'https://visitexpo.in/wp-content/uploads/2026/09/Scotland-Manufacturing-and-Supply-Chain-Conference-Exhibition-2026_new.jpg'
  ]
};

function inferCategory(title = '', desc = '') {
  const cleanTitle = String(title || '').toLowerCase().replace(/state-of-the-art|state of the art/g, ' ');
  const cleanDesc = String(desc || '').toLowerCase().replace(/state-of-the-art|state of the art/g, ' ');

  const matchRules = [
    { label: 'Healthcare & Pharma', regex: /\b(health|healthcare|medicall|medical|pharma\w*|cancer|doctor|hospital|surgical|dental|biotech\w*|clinical|nurse|diagnostic\w*|ayurved\w*|medtech|cphi)\b/i },
    { label: 'Automotive & EV', regex: /\b(automotive|automobile|automechanika|auto\s+expo|motor\s+show|electric\s+vehicle|ev\s+expo|ev\s+india|e-mobility|bharat\s+mobility|tyre|tire|two-wheeler|busworld)\b/i },
    { label: 'Construction & Infra', regex: /\b(build|building|buildcon|construction|conmach|cement|concrete|infrastructure|municipal|architecture|foaid|real\s+estate|property|housing|flooring|roofing|glasspex|glasspro|ceramics|elevator|hvac|bauma)\b/i },
    { label: 'Manufacturing & Machinery', regex: /\b(manufacturing|machinery|machine\s+tools?|imtex|engimach|engiexpo|automation|robotics|welding|foundry|packaging|pack\s+expo|plastindia|plasto|plastics|recycling|chemical|printpack|wire\s+and\s+cable|cable\s*&\s*wire)\b/i },
    { label: 'Textile & Fashion', regex: /\b(textile\w*|garment\w*|fabric\w*|yarn|fashion|apparel|denim|clothing|leather|sewing|knit\w*|hometextile|handloom|footwear)\b/i },
    { label: 'Agri & Food Tech', regex: /\b(rice|food\w*|agriculture|agricultural|bakery|crop|biofuel|grain|beverage\w*|confectionery|agritech|dairy|ice\s+cream|seafood|agro\w*|farming|spice\w*|organic|sugar|aahar|horeca|hospitality|horti\w*)\b/i },
    { label: 'Energy & Environment', regex: /\b(renewable\s+energy|solar|powergen|power\s+generation|elecrama|water\s+expo|clean\s+energy|battery\s+show|oil\s+and\s+gas|wind\s+energy|refining|petrochemical\w*|hydrogen)\b/i },
    { label: 'Finance & FinTech', regex: /\b(finance|financial|fintech|money\s+expo|banking|ibex|insurance|investment|wealth|crypto|bfsi)\b/i },
    { label: 'Aerospace & Aviation', regex: /\b(airport|aviation|rotorcraft|airlines?|airways?|aerospace|drone|aircraft)\b/i },
    { label: 'Logistics & Cargo', regex: /\b(cargo|logistics|freight|supply\s+chain|warehousing|innotrans|shipping|maritime|cold\s+chain)\b/i },
    { label: 'Travel & Tourism', regex: /\b(travel|tourism|tourist|destination|resort|leisure|cruise|mice|iftm|ttf|satte|otm)\b/i },
    { label: 'Technology & AI', regex: /\b(technology|artificial\s+intelligence|gitex|software|cyber\w*|iot\b|cloud\s+computing|broadcast\w*|electronics|semiconductor\w*|semicon|telecom\w*|infocomm|et\s+tech|tech\s+expo|tech\s+summit)\b/i },
    { label: 'Art & Lifestyle', regex: /\b(jewel\w*|jewelry|handicraft|madridjoya|wedding|bridal|marriage|gifts?\s+fair|luxury|pet\s+trade|interzoo|anido|iiptf|cosmetics|beauty|salon)\b/i }
  ];

  for (const rule of matchRules) {
    if (rule.regex.test(cleanTitle)) return rule.label;
  }
  for (const rule of matchRules) {
    if (rule.regex.test(cleanDesc)) return rule.label;
  }
  return 'Trade & Industry';
}

const CATEGORY_POOL_URL_SET = LEGACY_POOL_URL_SET;

function getCategoryFallback(category, title = '') {
  const pool = CATEGORY_IMAGE_POOLS[category] || CATEGORY_IMAGE_POOLS['Trade & Industry'];
  const hash = (title || '').split('').reduce((acc, c) => acc + c.charCodeAt(0), 0);
  return pool[Math.abs(hash) % pool.length];
}

// Persistent disk snapshot inside server/data (survives CloudLinux /tmp wipes across lsnode restarts!)
const CACHE_TTL_MS = 30 * 60 * 1000;
const DISK_CACHE_PATH = path.join(__wpSyncDirname, '../data/visitexpo-directory-cache.json');

let memoryCache = {
  events: null,
  timestamp: 0,
  ttl: CACHE_TTL_MS
};

let inFlightEventsPromise = null;
let isBackgroundRefreshing = false;

class WordPressDirectorySyncService {
  constructor() {
    this.imageLookupMap = new Map();
    this.lastImageMapCheckAt = 0;
    this.lastDiskCacheSaveAt = 0;
    this.pendingDiskCacheTimer = null;
    this.loadImageMap();
    this.loadDiskCache();
    this.isSyncing = false;
  }

  loadDiskCache() {
    try {
      if (!fs.existsSync(DISK_CACHE_PATH)) return;
      const raw = JSON.parse(fs.readFileSync(DISK_CACHE_PATH, 'utf8'));
      if (Array.isArray(raw) && raw.length > 0) {
        memoryCache = {
          events: raw,
          // Mark loaded disk snapshot warm on boot so lsnode respawns don't immediately re-download 3.5 MB from Atlas
          timestamp: Date.now(),
          ttl: CACHE_TTL_MS
        };
        console.log(`[WP-Sync] Loaded ${raw.length} cached directory events from disk snapshot.`);
      }
    } catch (err) {
      console.warn('[WP-Sync] Could not load disk cache:', err.message);
    }
  }

  async saveDiskCache(events, { immediate = false } = {}) {
    try {
      if (!Array.isArray(events) || events.length === 0) return;
      const now = Date.now();
      const MIN_DISK_WRITE_INTERVAL_MS = 60 * 1000;
      if (!immediate && now - this.lastDiskCacheSaveAt < MIN_DISK_WRITE_INTERVAL_MS) {
        if (!this.pendingDiskCacheTimer) {
          this.pendingDiskCacheTimer = setTimeout(() => {
            this.pendingDiskCacheTimer = null;
            if (Array.isArray(memoryCache.events) && memoryCache.events.length > 0) {
              void this.saveDiskCache(memoryCache.events, { immediate: true });
            }
          }, MIN_DISK_WRITE_INTERVAL_MS);
        }
        return;
      }
      this.lastDiskCacheSaveAt = now;
      await fs.promises.writeFile(DISK_CACHE_PATH, JSON.stringify(events), 'utf8');
    } catch (err) {
      console.warn('[WP-Sync] Could not write disk cache:', err.message);
    }
  }

  loadImageMap() {
    try {
      const jsonPath = path.join(__wpSyncDirname, '../data/wordpress-event-images.json');
      if (fs.existsSync(jsonPath)) {
        const stat = fs.statSync(jsonPath);
        this.lastImageMapMtimeMs = stat.mtimeMs;
        const raw = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
        for (const [k, url] of Object.entries(raw)) {
          if (isValidEventImageUrl(url)) {
            const cleanUrl = normalizeEventImageUrl(url);
            this.imageLookupMap.set(k, cleanUrl);
            this.imageLookupMap.set(k.toLowerCase(), cleanUrl);
            const norm = k.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '');
            if (norm) this.imageLookupMap.set(norm, cleanUrl);
          }
        }
      }
    } catch (err) {
      console.warn('[WP-Sync] Could not load image map:', err.message);
    }
  }

  refreshImageMapIfNeeded() {
    try {
      const now = Date.now();
      if (this.lastImageMapCheckAt && now - this.lastImageMapCheckAt < 60 * 1000) {
        return;
      }
      this.lastImageMapCheckAt = now;
      const jsonPath = path.join(__wpSyncDirname, '../data/wordpress-event-images.json');
      if (!fs.existsSync(jsonPath)) return;
      const stat = fs.statSync(jsonPath);
      if (!this.lastImageMapMtimeMs || stat.mtimeMs > this.lastImageMapMtimeMs) {
        this.loadImageMap();
      }
    } catch {}
  }

  findImage(slug, id, wpPostId, title) {
    this.refreshImageMapIfNeeded();
    const candidates = [];
    if (slug && this.imageLookupMap.has(slug)) candidates.push(this.imageLookupMap.get(slug));
    if (slug) {
      const cleanSlug = String(slug).toLowerCase().trim();
      if (this.imageLookupMap.has(cleanSlug)) candidates.push(this.imageLookupMap.get(cleanSlug));
      const norm = cleanSlug.replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '');
      if (norm && this.imageLookupMap.has(norm)) candidates.push(this.imageLookupMap.get(norm));
    }
    if (id && this.imageLookupMap.has(String(id))) candidates.push(this.imageLookupMap.get(String(id)));
    if (wpPostId && this.imageLookupMap.has(String(wpPostId))) candidates.push(this.imageLookupMap.get(String(wpPostId)));
    if (title) {
      const titleSlug = title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '');
      if (titleSlug && this.imageLookupMap.has(titleSlug)) candidates.push(this.imageLookupMap.get(titleSlug));
    }
    for (const url of candidates) {
      if (isGenuineEventImageUrl(url, slug, title)) {
        return normalizeEventImageUrl(url);
      }
    }
    return '';
  }

  /**
   * Canonical banner resolver for any Event document (plain or Mongoose).
   * Returns only a genuine event-specific image URL (never a mismatched legacy category-pool poster).
   */
  resolveEventBanner(doc) {
    if (!doc || typeof doc !== 'object') return '';
    const slug = String(doc.slug || '').toLowerCase().trim();
    const id = doc._id ? String(doc._id) : (doc.id ? String(doc.id) : '');
    const wpPostId = doc.wpPostId ? String(doc.wpPostId) : '';
    const title = String(doc.title || '').trim();

    const dbBanner = normalizeEventImageUrl(doc.banner || doc.bannerImage || doc.image || '');
    if (dbBanner && isGenuineEventImageUrl(dbBanner, slug, title)) {
      return dbBanner;
    }

    const mapped = this.findImage(slug, id, wpPostId, title);
    if (mapped) {
      return mapped;
    }

    return '';
  }

  /**
   * Persist a newly discovered real WordPress image to MongoDB, memory cache, disk cache, and JSON maps.
   */
  async persistResolvedEventImage({ slug, wpPostId, eventId, title, imageUrl }) {
    const cleanUrl = normalizeEventImageUrl(imageUrl);
    if (!isGenuineEventImageUrl(cleanUrl, slug, title)) {
      return '';
    }

    const cleanSlug = String(slug || '').toLowerCase().trim();
    const cleanWpId = wpPostId ? String(wpPostId).trim() : '';
    const cleanEventId = eventId ? String(eventId).trim() : '';

    // 1. Update in-memory lookup map
    if (cleanSlug) {
      this.imageLookupMap.set(cleanSlug, cleanUrl);
      const norm = cleanSlug.replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '');
      if (norm) this.imageLookupMap.set(norm, cleanUrl);
    }
    if (cleanWpId) this.imageLookupMap.set(cleanWpId, cleanUrl);
    if (title) {
      const titleSlug = String(title).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '');
      if (titleSlug) this.imageLookupMap.set(titleSlug, cleanUrl);
    }

    // 2. Persist to MongoDB Event.banner so ALL users and endpoints see the real image
    try {
      const orClauses = [];
      if (cleanSlug) orClauses.push({ slug: cleanSlug });
      if (cleanWpId) orClauses.push({ wpPostId: cleanWpId });
      if (cleanEventId && /^[a-fA-F0-9]{24}$/.test(cleanEventId)) {
        orClauses.push({ _id: cleanEventId });
      }
      if (orClauses.length > 0) {
        await Event.updateMany({ $or: orClauses }, { $set: { banner: cleanUrl } });
      }
    } catch (dbErr) {
      console.warn('[WP-Sync] Could not persist synced banner to MongoDB:', dbErr.message);
    }

    // 3. Patch warm memory cache + disk cache immediately
    if (Array.isArray(memoryCache.events)) {
      let patched = false;
      memoryCache.events = memoryCache.events.map((ev) => {
        if (!ev) return ev;
        const matchSlug = cleanSlug && String(ev.slug || '').toLowerCase().trim() === cleanSlug;
        const matchWp = cleanWpId && String(ev.wpPostId || '').trim() === cleanWpId;
        const matchId = cleanEventId && String(ev._id || ev.id || '').trim() === cleanEventId;
        if (matchSlug || matchWp || matchId) {
          patched = true;
          return { ...ev, banner: cleanUrl, image: cleanUrl };
        }
        return ev;
      });
      if (patched) {
        void this.saveDiskCache(memoryCache.events);
      }
    }

    // 4. Persist to local JSON image maps only in development (in production MongoDB + RAM cache are authoritative, avoiding heavy disk I/O & git pull conflicts)
    if (process.env.NODE_ENV !== 'production') {
      try {
        const serverJsonPath = path.join(__wpSyncDirname, '../data/wordpress-event-images.json');
        const clientJsonPath = path.resolve(__wpSyncDirname, '../../client-dashboard/src/data/wordpress-event-images.json');
        for (const targetPath of [serverJsonPath, clientJsonPath]) {
          if (!fs.existsSync(targetPath)) continue;
          const map = JSON.parse(fs.readFileSync(targetPath, 'utf8')) || {};
          let changed = false;
          if (cleanSlug && map[cleanSlug] !== cleanUrl) {
            map[cleanSlug] = cleanUrl;
            changed = true;
          }
          if (cleanWpId && map[cleanWpId] !== cleanUrl) {
            map[cleanWpId] = cleanUrl;
            changed = true;
          }
          if (title) {
            const tSlug = String(title).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '');
            if (tSlug && map[tSlug] !== cleanUrl) {
              map[tSlug] = cleanUrl;
              changed = true;
            }
          }
          if (changed) {
            fs.writeFileSync(targetPath, JSON.stringify(map, null, 2), 'utf8');
          }
        }
      } catch {}
    }

    return cleanUrl;
  }

  /**
   * Fetch the live featured image from visitexpo.in for a single event and persist it across MongoDB + caches.
   */
  async syncSingleEventImageFromWordPress({ slug, wpPostId, eventId, title }) {
    const cleanSlug = String(slug || '').toLowerCase().trim();
    if (!cleanSlug) return '';
    const liveUrl = await fetchLiveWpEventImage(cleanSlug, title);
    if (!liveUrl) return '';
    return await this.persistResolvedEventImage({
      slug: cleanSlug,
      wpPostId,
      eventId,
      title,
      imageUrl: liveUrl
    });
  }

  /**
   * Gentle, rate-limit-safe background harvester for WordPress events missing a genuine banner in MongoDB.
   * Aborts cleanly on HTTP 403/429 so visitexpo.in's LiteSpeed WAF is never triggered.
   */
  async backfillMissingEventImages(candidates = []) {
    if (this.isBackfillingImages || !Array.isArray(candidates) || candidates.length === 0) return;
    this.isBackfillingImages = true;
    const BATCH_SIZE = 2;
    const MAX_PER_CYCLE = 40;
    const slice = candidates.slice(0, MAX_PER_CYCLE);
    let recovered = 0;

    try {
      console.log(`[WP-Sync] Gently harvesting real WordPress images for up to ${slice.length} (of ${candidates.length}) events...`);
      for (let i = 0; i < slice.length; i += BATCH_SIZE) {
        const chunk = slice.slice(i, i + BATCH_SIZE);
        let hitRateLimit = false;
        await Promise.all(
          chunk.map(async (item) => {
            try {
              const { url: liveUrl, rateLimited } = await fetchLiveWpEventImageWithStatus(item.slug, item.title);
              if (rateLimited) {
                hitRateLimit = true;
                return;
              }
              if (liveUrl) {
                await this.persistResolvedEventImage({
                  slug: item.slug,
                  wpPostId: item.wpPostId,
                  title: item.title,
                  imageUrl: liveUrl
                });
                recovered++;
              }
            } catch {}
          })
        );
        if (hitRateLimit) {
          console.warn('[WP-Sync] Pausing background image harvest due to WordPress rate-limit (403/429).');
          break;
        }
        if (i + BATCH_SIZE < slice.length) {
          await new Promise((r) => setTimeout(r, 1200));
        }
      }
      if (recovered > 0) {
        console.log(`[WP-Sync] Auto-harvested and persisted ${recovered} real WordPress event images to MongoDB.`);
        memoryCache.timestamp = 0;
        this.refreshCacheInBackground();
      }
    } finally {
      this.isBackfillingImages = false;
    }
  }

  async fetchWpOembedImage(slug, title = '') {
    return await fetchLiveWpEventImage(slug, title);
  }

  parsePhpSerializedArray(str) {
    if (!str || typeof str !== 'string') return [];
    const results = [];
    const regex = /s:\d+:"((?:\\.|[^"\\])*)";/g;
    let match;
    while ((match = regex.exec(str)) !== null) {
      results.push(match[1].replace(/\\"/g, '"').replace(/\\\\/g, '\\'));
    }
    return results;
  }

  parsePhpSchedule(str) {
    if (!str || typeof str !== 'string') return [];
    const items = [];
    const parts = str.split(/i:\d+;a:\d+:\{/);
    for (const part of parts) {
      if (!part.trim()) continue;
      const nameMatch = part.match(/s:4:"name";s:\d+:"([^"]*)";/);
      const dateMatch = part.match(/s:4:"date";s:\d+:"([^"]*)";/);
      if (nameMatch || dateMatch) {
        items.push({
          name: nameMatch ? nameMatch[1] : 'Event Session',
          date: dateMatch ? dateMatch[1].trim() : ''
        });
      }
    }
    return items;
  }

  parsePhpSponsors(str) {
    if (!str || typeof str !== 'string') return [];
    const items = [];
    const regex = /s:4:"link";s:\d+:"([^"]*)";s:4:"logo";s:\d+:"([^"]*)";/g;
    let match;
    while ((match = regex.exec(str)) !== null) {
      const link = match[1];
      let name = '';
      if (link) {
        try {
          const u = new URL(link.startsWith('http') ? link : `https://${link}`);
          const host = u.hostname.replace(/^www\./, '').split('.')[0];
          if (host) {
            name = host.replace(/[-_]/g, ' ').replace(/\b\w/g, c => c.toUpperCase());
          }
        } catch (_) {}
      }
      items.push({
        name: name || 'Corporate Sponsor Partner',
        link: match[1],
        logo: match[2] ? `https://visitexpo.in/wp-content/uploads/${match[2]}` : ''
      });
    }
    return items;
  }

  decodeHtml(str) {
    if (!str || typeof str !== 'string') return '';
    return str
      .replace(/&#038;/g, '&')
      .replace(/&amp;/g, '&')
      .replace(/&#8217;/g, "'")
      .replace(/&#8216;/g, "'")
      .replace(/&#8220;/g, '"')
      .replace(/&#8221;/g, '"')
      .replace(/&#8211;/g, '–')
      .replace(/&#8212;/g, '—')
      .replace(/&quot;/g, '"')
      .replace(/&#039;/g, "'")
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>');
  }

  /**
   * Main synchronization routine:
   * 1. Fetches all events from WordPress REST API (visitexpo.in)
   * 2. Parses and enriches each record
   * 3. Upserts all records into MongoDB in high-performance batches
   * 4. Updates in-memory cache for instant responses
   */
  async syncWordPressEventsToMongoDB({ force = false } = {}) {
    if (this.isSyncing) {
      console.log('[WP-Sync] Sync already in progress, skipping concurrent call.');
      return { success: true, message: 'Sync already running' };
    }

    this.isSyncing = true;
    const startTime = Date.now();

    try {
      const apiKey = process.env.WORDPRESS_API_KEY || WORDPRESS_API_KEY;
      if (!apiKey) {
        console.warn('[WP-Sync] WORDPRESS_API_KEY is not configured; skipping inspect-event-meta sync.');
        this.isSyncing = false;
        return { success: false, message: 'WORDPRESS_API_KEY not configured' };
      }

      console.log(`[WP-Sync] Starting paginated WordPress sync from ${WORDPRESS_URL}...`);

      const docs = [];
      let page = 1;
      let totalPages = 1;
      const perPage = 200;

      do {
        const wpRes = await fetch(`${WORDPRESS_URL}/wp-json/visitexpo/v1/inspect-event-meta?page=${page}&per_page=${perPage}`, {
          headers: { 'X-VisitExpo-Key': apiKey },
          signal: AbortSignal.timeout(30000)
        });

        if (!wpRes.ok) {
          throw new Error(`WordPress API returned status ${wpRes.status}`);
        }

        const wpData = await wpRes.json();
        const pageDocs = wpData.data?.docs || [];
        docs.push(...pageDocs);
        totalPages = Number(wpData.data?.totalPages || 1);
        if (pageDocs.length === 0) break;
        page++;
      } while (page <= totalPages);

      if (!Array.isArray(docs) || docs.length === 0) {
        console.warn('[WP-Sync] No docs returned from WordPress API.');
        this.isSyncing = false;
        return { success: false, message: 'No documents returned from WordPress' };
      }

      console.log(`[WP-Sync] Successfully fetched ${docs.length} events from WordPress in ${Date.now() - startTime}ms. Ingesting into MongoDB...`);

      // Load deleted events to avoid resurrecting deleted records (strictly by slug / wpPostId, never title)
      const deletedEvents = await DeletedEvent.find().select('slug wpPostId').lean();
      const deletedSlugs = new Set((deletedEvents || []).map(d => String(d.slug || '').trim().toLowerCase()).filter(Boolean));
      const deletedPostIds = new Set((deletedEvents || []).map(d => String(d.wpPostId || '').trim().toLowerCase()).filter(Boolean));

      // Find existing events so we preserve ownership, rich descriptions, gallery, promoVideoUrl,
      // and moderation status on platform/organizer-created or claimed records, and skip unchanged writes.
      const existingAllEvents = await Event.find({})
        .select('slug wpPostId wpUrl title venue city country startDate endDate isClaimed claimedBy organizer createdBy status banner isPostponed dateTBA')
        .lean();
      const platformOwnedMap = new Map();
      const existingBannerMap = new Map();
      const existingEventMap = new Map();
      existingAllEvents.forEach(e => {
        const isPlatformManaged = Boolean(
          e.isClaimed ||
          e.claimedBy ||
          e.createdBy ||
          e.organizer ||
          e.isPostponed ||
          e.dateTBA ||
          e.status === 'draft' ||
          e.status === 'cancelled'
        );
        if (e.slug) {
          const s = e.slug.toLowerCase();
          existingBannerMap.set(s, e.banner || '');
          existingEventMap.set(s, e);
          if (isPlatformManaged) platformOwnedMap.set(s, e);
        }
        if (e.wpPostId) {
          const wp = String(e.wpPostId);
          existingBannerMap.set(wp, e.banner || '');
          existingEventMap.set(wp, e);
          if (isPlatformManaged) platformOwnedMap.set(wp, e);
        }
      });

      const bulkOps = [];
      const missingImageCandidates = [];
      let skippedCount = 0;
      let unchangedCount = 0;

      for (let i = 0; i < docs.length; i++) {
        const d = docs[i];
        const rawSlug = (d.slug || '').toLowerCase().trim();
        const rawTitle = (d.title || '').trim();
        const normTitle = rawTitle.toLowerCase().replace(/[^a-z0-9]/g, '');
        const postId = String(d.id || '');

        // Never import WordPress drafts/pending/trash as published directory events
        if (d.status && String(d.status).toLowerCase() !== 'publish') {
          skippedCount++;
          continue;
        }

        // Check if admin explicitly deleted this exact event record (by slug or wpPostId)
        if (
          (rawSlug && deletedSlugs.has(rawSlug)) ||
          (postId && deletedPostIds.has(postId))
        ) {
          skippedCount++;
          continue;
        }

        const m = d.meta || {};
        const startTs = m.ovaem_date_start_time?.[0];
        const endTs = m.ovaem_date_end_time?.[0];
        const rawVenue = m.ovaem_address_event?.[0] || m.ovaem_event_map_address?.[0] || m.ovaem_event_map_name?.[0] || m.ovaem_address?.[0] || m.ovaem_venue?.[0] || 'Exhibition Center';
        const loc = parseWpLocation(rawVenue, m.ovaem_city?.[0]);

        const startDate = startTs && parseInt(startTs) > 0 ? new Date(parseInt(startTs) * 1000) : new Date();
        const endDate = endTs && parseInt(endTs) > 0 ? new Date(parseInt(endTs) * 1000) : new Date(startDate.getTime() + 86400000 * 2);

        const rawDesc = m.content?.[0] || m._yoast_wpseo_metadesc?.[0] || m.yoast_wpseo_metadesc?.[0] || m.ovaem_desc_event?.[0] || m.ovaem_org_desc?.[0] || '';
        const cleanDesc = this.decodeHtml(
          rawDesc
            .replace(/<[^>]*>/g, '')
            .replace(/&hellip;/g, '...')
            .trim()
        ) || `${rawTitle} — Leading exhibition and business tradeshow hosted at ${loc.venue || loc.city}.`;

        const category = inferCategory(rawTitle, cleanDesc);
        const slug = rawSlug || (rawTitle ? rawTitle.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '') : `event-${postId}`);
        const wpDirectFeatured = d.featured_image || d.banner || '';
        let banner =
          (wpDirectFeatured && isGenuineEventImageUrl(wpDirectFeatured, slug, rawTitle)
            ? normalizeEventImageUrl(wpDirectFeatured)
            : '') ||
          this.findImage(slug, d.id, postId, rawTitle);
        const yoastOg = m['_yoast_wpseo_opengraph-image']?.[0];
        if (!banner && yoastOg && isGenuineEventImageUrl(yoastOg, slug, rawTitle)) {
          banner = normalizeEventImageUrl(yoastOg);
        }
        if (!banner && d._embedded?.['wp:featuredmedia']?.[0]?.source_url && isGenuineEventImageUrl(d._embedded['wp:featuredmedia'][0].source_url, slug, rawTitle)) {
          banner = normalizeEventImageUrl(d._embedded['wp:featuredmedia'][0].source_url);
        }
        const existingDbBanner = existingBannerMap.get(slug) || existingBannerMap.get(postId) || '';
        const hasValidExistingDbBanner = isGenuineEventImageUrl(existingDbBanner, slug, rawTitle);
        const hasMismatchedExistingDbBanner = Boolean(existingDbBanner) && !hasValidExistingDbBanner;
        if (!banner && !hasValidExistingDbBanner) {
          missingImageCandidates.push({ slug, wpPostId: postId, title: rawTitle });
        }

        // Parse FAQs
        const rawFaqTitles = m.ovaem_faq_title?.[0];
        const rawFaqDescs = m.ovaem_faq_desc?.[0];
        const faqTitles = this.parsePhpSerializedArray(rawFaqTitles);
        const faqDescs = this.parsePhpSerializedArray(rawFaqDescs);
        const faqsList = faqTitles.map((q, idx) => ({
          question: this.decodeHtml(q),
          answer: this.decodeHtml(faqDescs[idx] || '')
        })).filter(f => f.question && f.answer);

        // Parse schedules & sponsors
        const schedules = this.parsePhpSchedule(m.ovaem_schedule_date?.[0]);
        const sponsorsList = this.parsePhpSponsors(m.ovaem_sponsor_info?.[0]);

        // Organizer fields
        const orgName = (m.ovaem_org_name?.[0] || '').trim();
        const orgEmail = (m.ovaem_org_email?.[0] || '').trim();
        const orgPhone = (m.ovaem_org_phone?.[0] || '').trim();
        const orgWebsite = (m.ovaem_org_website?.[0] || '').trim();
        const orgDesc = (m.ovaem_org_desc?.[0] || '').trim();
        const orgLogo = (m.ovaem_org_logo?.[0] || '').trim();

        const platformManagedMatch = platformOwnedMap.get(slug) || platformOwnedMap.get(postId);
        const existingDoc = existingEventMap.get(slug) || existingEventMap.get(postId) || null;
        const expectedWpUrl = `${WORDPRESS_URL}/event/${slug}/`;

        // Yield to Node event loop every 200 parsed items so live HTTP requests never stall
        if (i > 0 && i % 200 === 0) {
          await new Promise((r) => setImmediate(r));
        }

        // Upsert operation
        if (platformManagedMatch) {
          // Platform/organizer-created or claimed event: NEVER overwrite status (draft/moderation),
          // rich description, gallery, promoVideoUrl, or organizer profile from WordPress meta.
          // Only backfill wpPostId / wpUrl linkage if actually missing or different.
          const linkFields = {};
          if (!platformManagedMatch.wpPostId && postId) linkFields.wpPostId = postId;
          if (slug && platformManagedMatch.wpUrl !== expectedWpUrl) linkFields.wpUrl = expectedWpUrl;
          if (Object.keys(linkFields).length > 0) {
            bulkOps.push({
              updateOne: {
                filter: { _id: platformManagedMatch._id },
                update: { $set: linkFields }
              }
            });
          } else {
            unchangedCount++;
          }
        } else {
          // Preserve existing dates if WordPress meta lacks timestamps (avoid rewriting new Date() every sync!)
          const resolvedStartDate =
            startTs && parseInt(startTs) > 0
              ? startDate
              : existingDoc?.startDate
                ? new Date(existingDoc.startDate)
                : startDate;
          const resolvedEndDate =
            endTs && parseInt(endTs) > 0
              ? endDate
              : existingDoc?.endDate
                ? new Date(existingDoc.endDate)
                : new Date(resolvedStartDate.getTime() + 86400000 * 2);

          // Unclaimed or new event: complete upsert (never overwrite an existing valid banner with empty string)
          const setFields = {
            title: rawTitle || 'Exhibition Event',
            slug,
            description: cleanDesc,
            venue: loc.venue,
            city: loc.city,
            country: loc.country || 'India',
            startDate: resolvedStartDate,
            endDate: resolvedEndDate,
            categories: [category],
            wpPostId: postId,
            wpUrl: expectedWpUrl,
            isClaimed: false,
            orgName:
              (orgName && !/^(verified organizer|visitexpo verified organizer|visitexpo organizer)$/i.test(orgName.trim())
                ? orgName
                : '') || 'Organizer',
            orgEmail: orgEmail || '',
            orgPhone: orgPhone || '',
            orgWebsite: orgWebsite || '',
            orgDesc: orgDesc || '',
            orgLogo: orgLogo || '',
            faqsList,
            schedules,
            sponsorsList,
            status: 'published'
          };
          if (banner) {
            setFields.banner = banner;
          } else if (hasMismatchedExistingDbBanner) {
            // Clear mismatched legacy category-pool poster so auto-harvest fills the true WP featured image
            setFields.banner = '';
          }

          // Skip MongoDB write if existing document already matches core fields (prevents 2,786 redundant Atlas M0 writes!)
          if (!force && existingDoc) {
            const sameTitle = (existingDoc.title || '') === setFields.title;
            const sameVenue = (existingDoc.venue || '') === (setFields.venue || '');
            const sameCity = (existingDoc.city || '') === (setFields.city || '');
            const sameStatus = existingDoc.status === 'published';
            const sameWpId = String(existingDoc.wpPostId || '') === postId;
            const sameStart =
              existingDoc.startDate &&
              Math.abs(new Date(existingDoc.startDate).getTime() - resolvedStartDate.getTime()) < 60000;
            const sameEnd =
              existingDoc.endDate &&
              Math.abs(new Date(existingDoc.endDate).getTime() - resolvedEndDate.getTime()) < 60000;
            const sameBanner =
              !Object.prototype.hasOwnProperty.call(setFields, 'banner') ||
              (existingDoc.banner || '') === setFields.banner;

            if (sameTitle && sameVenue && sameCity && sameStatus && sameWpId && sameStart && sameEnd && sameBanner) {
              unchangedCount++;
              continue;
            }
          }

          const setOnInsertFields = {
            isFreeEvent: true,
            paidTicketPrice: 0,
            currency: 'INR'
          };
          if (!Object.prototype.hasOwnProperty.call(setFields, 'banner')) {
            setOnInsertFields.banner = '';
          }
          bulkOps.push({
            updateOne: {
              filter: { slug },
              update: {
                $set: setFields,
                $setOnInsert: setOnInsertFields
              },
              upsert: true
            }
          });
        }
      }

      console.log(`[WP-Sync] Executing ${bulkOps.length} changed/new bulk write operations in MongoDB (${unchangedCount} unchanged skipped)...`);

      // Execute bulkWrite in batches of 400 for optimal throughput & memory safety
      const BATCH_SIZE = 400;
      let totalUpserted = 0;
      let totalModified = 0;

      for (let b = 0; b < bulkOps.length; b += BATCH_SIZE) {
        const chunk = bulkOps.slice(b, b + BATCH_SIZE);
        const result = await Event.bulkWrite(chunk, { ordered: false });
        totalUpserted += (result.upsertedCount || 0);
        totalModified += (result.modifiedCount || 0);
      }

      const totalTimeMs = Date.now() - startTime;
      console.log(`[WP-Sync] Done! Processed ${bulkOps.length} events (Upserted: ${totalUpserted}, Modified: ${totalModified}, Skipped deleted: ${skippedCount}) in ${totalTimeMs}ms.`);

      // Only refresh in-memory cache if DB records actually changed or cache is empty
      if (totalUpserted > 0 || totalModified > 0 || !memoryCache.events || memoryCache.events.length === 0) {
        memoryCache.timestamp = 0;
        this.refreshCacheInBackground();
      }

      // Only scrape WordPress pages for missing images on explicit manual force-sync (avoids 40 scrapes every cycle)
      if (force && missingImageCandidates.length > 0) {
        void this.backfillMissingEventImages(missingImageCandidates);
      }

      this.isSyncing = false;
      return {
        success: true,
        count: bulkOps.length,
        upserted: totalUpserted,
        modified: totalModified,
        skipped: skippedCount,
        durationMs: totalTimeMs,
        syncedAt: new Date()
      };
    } catch (err) {
      console.error('[WP-Sync] Sync failed:', err);
      this.isSyncing = false;
      return { success: false, error: err.message };
    }
  }

  /**
   * Non-blocking background cache refresh so callers receive warm data immediately
   */
  refreshCacheInBackground() {
    if (isBackgroundRefreshing || inFlightEventsPromise) return;
    isBackgroundRefreshing = true;
    this._fetchAndCacheEvents()
      .catch((err) => {
        console.warn('[WP-Sync] Background directory refresh failed:', err.message);
      })
      .finally(() => {
        isBackgroundRefreshing = false;
      });
  }

  /**
   * Pre-warms in-memory directory cache on server startup
   */
  async warmCache() {
    try {
      const now = Date.now();
      if (memoryCache.events && (now - memoryCache.timestamp < memoryCache.ttl)) {
        return memoryCache.events;
      }
      return await this._fetchAndCacheEvents();
    } catch (err) {
      console.warn('[WP-Sync] Startup warmCache failed:', err.message);
      return memoryCache.events || [];
    }
  }

  async _fetchAndCacheEvents() {
    if (inFlightEventsPromise) {
      return inFlightEventsPromise;
    }

    inFlightEventsPromise = (async () => {
      // Query directly from indexed MongoDB with truncated descriptions (~3x faster & smaller payload)
      const [rawEvents, engagementAgg, visitorAgg, deletedDocs] = await Promise.all([
        Event.aggregate([
          { $match: { status: 'published' } },
          {
            $addFields: {
              _tbaSortRank: {
                $cond: [
                  {
                    $or: [
                      { $eq: ['$dateTBA', true] },
                      { $eq: ['$startDate', null] },
                      { $not: ['$startDate'] }
                    ]
                  },
                  1,
                  0
                ]
              }
            }
          },
          { $sort: { _tbaSortRank: 1, startDate: 1 } },
          {
            $project: {
              title: 1,
              slug: 1,
              description: { $substrCP: [{ $ifNull: ['$description', ''] }, 0, 140] },
              banner: 1,
              venue: 1,
              address: 1,
              city: 1,
              country: 1,
              startDate: 1,
              endDate: 1,
              isPostponed: 1,
              dateTBA: 1,
              postponedReason: 1,
              originalStartDate: 1,
              originalEndDate: 1,
              timings: 1,
              categories: 1,
              organizer: 1,
              orgName: 1,
              showOrganizerDetails: 1,
              wpPostId: 1,
              wpUrl: 1,
              isClaimed: 1,
              status: 1,
              isFreeEvent: 1,
              ticketingMode: 1,
              freePassQuota: 1,
              freePassUntil: 1,
              freePassClaimedCount: 1,
              paidTicketPrice: 1,
              currency: 1,
              createdAt: 1
            }
          }
        ]),
        EventEngagement.aggregate([
          {
            $match: {
              status: 'active',
              $or: [
                { isInterested: true },
                { type: { $in: ['interested', 'both'] } }
              ]
            }
          },
          {
            $group: {
              _id: '$eventSlug',
              count: { $sum: 1 },
              eventIds: { $addToSet: '$eventId' }
            }
          }
        ]).catch(() => []),
        Visitor.aggregate([
          {
            $match: {
              registrationStatus: { $ne: 'cancelled' }
            }
          },
          {
            $group: {
              _id: '$event',
              count: { $sum: 1 }
            }
          }
        ]).catch(() => []),
        DeletedEvent.find().select('eventId slug wpPostId').lean().catch(() => [])
      ]);

      const delIds = new Set((deletedDocs || []).map((d) => String(d.eventId || '').trim().toLowerCase()).filter(Boolean));
      const delSlugs = new Set((deletedDocs || []).map((d) => String(d.slug || '').trim().toLowerCase()).filter(Boolean));
      const delWpIds = new Set((deletedDocs || []).map((d) => String(d.wpPostId || '').trim().toLowerCase()).filter(Boolean));
      const activeRawEvents = (rawEvents || []).filter((doc) => {
        const dId = String(doc._id || '').trim().toLowerCase();
        const dSlug = String(doc.slug || '').trim().toLowerCase();
        const dWpId = String(doc.wpPostId || '').trim().toLowerCase();
        if (dId && (delIds.has(dId) || delSlugs.has(dId) || delWpIds.has(dId))) return false;
        if (dSlug && (delSlugs.has(dSlug) || delIds.has(dSlug))) return false;
        if (dWpId && (delWpIds.has(dWpId) || delIds.has(dWpId))) return false;
        return true;
      });

      // Resolve distinct linked Organization names in one tiny batch query
      const orgIds = [...new Set(
        (rawEvents || [])
          .map((d) => (d.organizer && typeof d.organizer !== 'object' ? String(d.organizer) : d.organizer?._id ? String(d.organizer._id) : null))
          .filter(Boolean)
      )];
      const orgNameMap = new Map();
      if (orgIds.length > 0) {
        const orgDocs = await Organization.find({ _id: { $in: orgIds } }).select('name').lean().catch(() => []);
        (orgDocs || []).forEach((o) => {
          if (o?._id && o?.name) orgNameMap.set(String(o._id), o.name);
        });
      }

      // Build engagement map by slug and by eventId
      const engagementMap = new Map();
      (engagementAgg || []).forEach((e) => {
        const slugKey = (e._id || '').toLowerCase().trim();
        if (slugKey) {
          engagementMap.set(slugKey, (engagementMap.get(slugKey) || 0) + e.count);
        }
        if (Array.isArray(e.eventIds)) {
          e.eventIds.forEach((id) => {
            const idKey = String(id || '').trim();
            if (idKey) {
              engagementMap.set(idKey, (engagementMap.get(idKey) || 0) + e.count);
            }
          });
        }
      });

      // Build visitor map by event ObjectId string
      const visitorMap = new Map();
      (visitorAgg || []).forEach((v) => {
        const vKey = String(v._id || '').trim();
        if (vKey) {
          visitorMap.set(vKey, v.count);
        }
      });

      const events = activeRawEvents.map((doc) => {
        const populatedOrgName =
          (doc.organizer && typeof doc.organizer === 'object' ? doc.organizer.name : '') ||
          (doc.organizer ? orgNameMap.get(String(doc.organizer)) : '') ||
          '';
        const rawOrgName = (doc.orgName || '').trim();
        const isHostnameOrId =
          /^[0-9a-fA-F]{24}$/.test(rawOrgName) ||
          /\b(onrender\.com|vercel\.app|localhost|http:\/\/|https:\/\/)\b/i.test(rawOrgName) ||
          /^(verified organizer|visitexpo verified organizer|visitexpo organizer)$/i.test(rawOrgName);
        const cleanOrganizer =
          populatedOrgName ||
          (!isHostnameOrId && rawOrgName ? rawOrgName : '') ||
          'Organizer';

        const resolvedCategory = inferCategory(doc.title, doc.description);

        const slugKey = (doc.slug || '').toLowerCase().trim();
        const idKey = String(doc._id || '').trim();
        const wpKey = String(doc.wpPostId || '').trim();

        const engCount =
          (slugKey && engagementMap.get(slugKey)) ||
          (idKey && engagementMap.get(idKey)) ||
          (wpKey && engagementMap.get(wpKey)) ||
          0;
        const visCount =
          (idKey && visitorMap.get(idKey)) ||
          (wpKey && visitorMap.get(wpKey)) ||
          0;

        const dynamicInterestedCount = engCount + visCount;
        const resolvedBanner = this.resolveEventBanner(doc);

        return {
          ...doc,
          banner: resolvedBanner,
          isRealImage: Boolean(resolvedBanner),
          organizer: cleanOrganizer,
          organizerName: cleanOrganizer,
          orgName: cleanOrganizer,
          showOrganizerDetails: Boolean(doc.showOrganizerDetails),
          category: resolvedCategory,
          categories: [resolvedCategory],
          interestedCount: dynamicInterestedCount,
          attendeesCount: dynamicInterestedCount,
          passRequestsCount: visCount,
          passRequestedCount: visCount
        };
      });

      if (events && events.length > 0) {
        memoryCache = {
          events,
          timestamp: Date.now(),
          ttl: CACHE_TTL_MS
        };
        void this.saveDiskCache(events);
      }

      return events;
    })().finally(() => {
      inFlightEventsPromise = null;
    });

    return inFlightEventsPromise;
  }

  /**
   * Fast event fetcher from MongoDB with stale-while-revalidate and coalesced inflight requests
   */
  async getFastStoredEvents({ forceRefresh = false } = {}) {
    const now = Date.now();
    if (!forceRefresh && memoryCache.events) {
      if (now - memoryCache.timestamp >= memoryCache.ttl) {
        this.refreshCacheInBackground();
      }
      return memoryCache.events;
    }

    if (forceRefresh && memoryCache.events) {
      if (now - memoryCache.timestamp < 60 * 1000) {
        return memoryCache.events;
      }
      const refreshPromise = this._fetchAndCacheEvents();
      const freshWithinBudget = await Promise.race([
        refreshPromise,
        new Promise((resolve) => setTimeout(() => resolve(null), 8000))
      ]);
      if (Array.isArray(freshWithinBudget) && freshWithinBudget.length > 0) {
        return freshWithinBudget;
      }
      refreshPromise.catch((err) => {
        console.warn('[WP-Sync] Timed-out forceRefresh completing in background:', err.message);
      });
      return memoryCache.events;
    }

    return await this._fetchAndCacheEvents();
  }

  /**
   * Immediately update specific event's participation count in warm memory cache
   */
  updateEventInterestedCount(slugOrId, delta = 0, explicitCount = null) {
    if (!memoryCache.events || !Array.isArray(memoryCache.events)) return;
    const cleanKey = String(slugOrId || '').toLowerCase().trim();
    if (!cleanKey) return;
    const event = memoryCache.events.find(
      (e) =>
        (e.slug || '').toLowerCase().trim() === cleanKey ||
        String(e._id || '').toLowerCase().trim() === cleanKey ||
        String(e.wpPostId || '').toLowerCase().trim() === cleanKey
    );
    if (event) {
      if (typeof explicitCount === 'number') {
        event.interestedCount = Math.max(0, explicitCount);
        event.attendeesCount = Math.max(0, explicitCount);
      } else {
        event.interestedCount = Math.max(0, (event.interestedCount || 0) + delta);
        event.attendeesCount = event.interestedCount;
      }
    }
  }

  /**
   * Immediately update specific event's requested pass count in warm memory cache
   */
  updateEventPassRequestCount(slugOrId, delta = 1) {
    if (!memoryCache.events || !Array.isArray(memoryCache.events)) return;
    const cleanKey = String(slugOrId || '').toLowerCase().trim();
    if (!cleanKey) return;
    const event = memoryCache.events.find(
      (e) =>
        (e.slug || '').toLowerCase().trim() === cleanKey ||
        String(e._id || '').toLowerCase().trim() === cleanKey ||
        String(e.wpPostId || '').toLowerCase().trim() === cleanKey
    );
    if (event) {
      const nextCount = Math.max(0, Number(event.passRequestsCount ?? event.passRequestedCount ?? 0) + delta);
      event.passRequestsCount = nextCount;
      event.passRequestedCount = nextCount;
    }
  }

  /**
   * Immediately remove a deleted event from memory and disk directory caches
   */
  removeDeletedEventFromCache({ eventId, slug, wpPostId } = {}) {
    const idKey = String(eventId || '').trim().toLowerCase();
    const slugKey = String(slug || '').trim().toLowerCase();
    const wpKey = String(wpPostId || '').trim().toLowerCase();

    if (Array.isArray(memoryCache.events)) {
      memoryCache.events = memoryCache.events.filter((ev) => {
        if (!ev) return false;
        const evId = String(ev._id || ev.id || '').trim().toLowerCase();
        const evSlug = String(ev.slug || '').trim().toLowerCase();
        const evWp = String(ev.wpPostId || '').trim().toLowerCase();
        if (idKey && (evId === idKey || evSlug === idKey || evWp === idKey)) return false;
        if (slugKey && (evSlug === slugKey || evId === slugKey)) return false;
        if (wpKey && (evWp === wpKey || evId === wpKey)) return false;
        return true;
      });
      memoryCache.timestamp = 0; // Also refresh cleanly on next cycle
      void this.saveDiskCache(memoryCache.events);
    } else {
      try {
        if (fs.existsSync(DISK_CACHE_PATH)) fs.unlinkSync(DISK_CACHE_PATH);
      } catch {}
    }
  }

  /**
   * Best-effort non-blocking invalidation of Next.js client directory & single-event caches after delete/update
   */
  notifyFrontendCacheRefresh(slug = '') {
    const targets = new Set(
      [
        process.env.CLIENT_URL,
        process.env.FRONTEND_URL,
        process.env.NEXT_PUBLIC_CLIENT_URL,
        process.env.NODE_ENV === 'production' ? 'https://client.visitexpo.in' : null,
        'http://localhost:3000'
      ]
        .filter(Boolean)
        .map((u) => String(u).replace(/\/+$/, ''))
    );
    const slugQuery = slug ? `&slug=${encodeURIComponent(String(slug).trim().toLowerCase())}` : '';
    for (const base of targets) {
      fetch(`${base}/api/wordpress-events?refresh=true${slugQuery}`, {
        signal: AbortSignal.timeout(4000)
      }).catch(() => {});
    }
  }

  /**
   * Immediately clear memory cache and disk snapshot so changes are reflected immediately
   */
  clearCache() {
    try {
      if (fs.existsSync(DISK_CACHE_PATH)) fs.unlinkSync(DISK_CACHE_PATH);
    } catch {}
    if (memoryCache.events) {
      memoryCache.timestamp = 0; // Mark stale and trigger immediate background refresh
      this.refreshCacheInBackground();
    } else {
      memoryCache = {
        events: null,
        timestamp: 0,
        ttl: CACHE_TTL_MS
      };
    }
  }
}

const syncService = new WordPressDirectorySyncService();
export default syncService;
