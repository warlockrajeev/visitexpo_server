/**
 * @file wpEventImageHelper.js
 * @description Canonical WordPress event image validation, mismatched category-pool detection,
 * and live WordPress featured image fetching (oEmbed + HTML og:image stream fallback).
 */

const WORDPRESS_URL = process.env.WORDPRESS_URL || 'https://visitexpo.in';

export const BROKEN_WP_URLS = new Set([
  'https://visitexpo.in/wp-content/uploads/2026/09/India-International-EV-Show-2026_new.jpg',
  'https://visitexpo.in/wp-content/uploads/2026/08/Medicall-Expo-2026.jpg',
  'https://visitexpo.in/wp-content/uploads/2026/08/ET-TECH-X-2026_new.jpg',
  'https://visitexpo.in/wp-content/uploads/2026/09/FINETECH-JAPAN_new.jpg',
  'https://visitexpo.in/wp-content/uploads/2026/09/Cosmobeaute-Indonesia_new.jpg',
  'https://visitexpo.in/wp-content/uploads/2026/09/Watch-Jewellery-Middle-East-Show_new.jpg',
  'https://visitexpo.in/wp-content/uploads/2026/09/Feria-Habitat-Valencia_new.jpg'
]);

/**
 * Legacy category-pool posters that were mistakenly assigned to hundreds of unrelated events.
 * Each URL is paired with a regex matching ONLY the genuine owner exhibition(s).
 */
export const LEGACY_POOL_OWNERS = {
  'https://visitexpo.in/wp-content/uploads/2026/08/Hotel-Data-Conference-2.jpg': /hotel[\s-]+data/i,
  'https://visitexpo.in/wp-content/uploads/2026/07/Empowering-Women-Expo-Culture-Entrepreneurship_re.jpg': /empowering[\s-]+women/i,
  'https://visitexpo.in/wp-content/uploads/2026/08/The-Wedding-Collective-Expo.jpg': /wedding[\s-]+collective/i,
  'https://visitexpo.in/wp-content/uploads/2026/08/Rush-Administrative-Services-Inc.-Annual-Trucks-Centers-and-Skills-Rodeo-1.jpg': /rush[\s-]+administrative|skills[\s-]+rodeo/i,
  'https://visitexpo.in/wp-content/uploads/2026/07/Bharat-Mobility-Global-Expo_new.jpg': /bharat[\s-]+mobility/i,
  'https://visitexpo.in/wp-content/uploads/2026/09/India-International-EV-Show-2026_new.jpg': /india[\s-]+international[\s-]+ev/i,
  'https://visitexpo.in/wp-content/uploads/2026/08/Refining-India-2026.jpg': /refining[\s-]+india/i,
  'https://visitexpo.in/wp-content/uploads/2026/09/Scotland-Manufacturing-and-Supply-Chain-Conference-Exhibition-2026_new.jpg': /scotland[\s-]+manufacturing/i,
  'https://visitexpo.in/wp-content/uploads/2026/08/48th-edition-Medicall-Expo-New-Delhi-2026_new.jpg': /medicall.*delhi|48th.*medicall/i,
  'https://visitexpo.in/wp-content/uploads/2026/06/India-Med-Expo-Hyderabad-1.jpg': /india[\s-]+med[\s-]+expo|med[\s-]+expo.*hyderabad/i,
  'https://visitexpo.in/wp-content/uploads/2026/08/Medicall-Expo-2026.jpg': /\bmedicall\b/i,
  'https://visitexpo.in/wp-content/uploads/2026/07/Build-Bangladesh-Expo-31st-Edition.jpg': /build[\s-]+bangladesh/i,
  'https://visitexpo.in/wp-content/uploads/2026/07/Bangladesh-Buildcon-International-Expo.jpg': /bangladesh[\s-]+buildcon|buildcon.*bangladesh/i,
  'https://visitexpo.in/wp-content/uploads/2026/07/Water-Environment-Expo.jpg': /water[\s&-]+environment/i,
  'https://visitexpo.in/wp-content/uploads/2026/08/ET-TECH-X-2026_new.jpg': /et[\s-]+tech[\s-]*x/i,
  'https://visitexpo.in/wp-content/uploads/2026/07/led.png': /\bled\b[\s-]+expo|\bled\b[\s-]+show/i,
  'https://visitexpo.in/wp-content/uploads/2026/09/FINETECH-JAPAN_new.jpg': /finetech[\s-]+japan/i,
  'https://visitexpo.in/wp-content/uploads/2026/09/ITEX-IRAQ_new.jpg': /itex[\s-]+iraq/i,
  'https://visitexpo.in/wp-content/uploads/2026/07/Sutraa-The-Indian-Fashion-Exhibition.jpg': /\bsutraa\b/i,
  'https://visitexpo.in/wp-content/uploads/2026/07/gte.png': /\bgte\b|garment[\s-]+technology[\s-]+expo/i,
  'https://visitexpo.in/wp-content/uploads/2026/07/DyeChem-Bangladesh-Expo-53rd-Edition.jpg': /dyechem[\s-]+bangladesh/i,
  'https://visitexpo.in/wp-content/uploads/2026/09/Interfabric-Russia_new.jpg': /interfabric/i,
  'https://visitexpo.in/wp-content/uploads/2026/08/Food-Connoisseurs-India-Convention-2026.jpg': /food[\s-]+connoisseurs/i,
  'https://visitexpo.in/wp-content/uploads/2026/06/12.jpg': /^__never_match__$/i,
  'https://visitexpo.in/wp-content/uploads/2026/07/icecream-social-for-pets.jpg': /ice[\s-]*cream[\s-]+social/i,
  'https://visitexpo.in/wp-content/uploads/2026/08/Couture-India-Show-2026-New-Delhi.jpg': /couture[\s-]+india/i,
  'https://visitexpo.in/wp-content/uploads/2026/09/Cosmobeaute-Indonesia_new.jpg': /cosmobeaute[\s-]+indonesia/i,
  'https://visitexpo.in/wp-content/uploads/2026/09/Watch-Jewellery-Middle-East-Show_new.jpg': /watch[\s&-]+jewellery[\s-]+middle[\s-]+east/i,
  'https://visitexpo.in/wp-content/uploads/2026/08/9th-India-International-Water-Week-2026.jpg': /water[\s-]+week/i,
  'https://visitexpo.in/wp-content/uploads/2026/07/Water-Bangladesh-Intl-Expo-8th-Edition.jpg': /water[\s-]+bangladesh/i,
  'https://visitexpo.in/wp-content/uploads/2026/06/Global-Recycling-Expo-Summit-GREENS.jpg': /global[\s-]+recycling|greens/i,
  'https://visitexpo.in/wp-content/uploads/2026/09/Feria-Habitat-Valencia_new.jpg': /feria[\s-]+habitat|habitat[\s-]+valencia/i
};

export const LEGACY_POOL_URL_SET = new Set([
  ...Object.keys(LEGACY_POOL_OWNERS),
  ...BROKEN_WP_URLS
]);

export function normalizeEventImageUrl(url) {
  if (!url || typeof url !== 'string') return '';
  return url
    .trim()
    .replace(/^http:\/\/visitexpo\.in/i, 'https://visitexpo.in')
    .replace(/^http:\/\/www\.visitexpo\.in/i, 'https://visitexpo.in');
}

export function isValidEventImageUrl(url) {
  if (!url || typeof url !== 'string') return false;
  const trimmed = normalizeEventImageUrl(url);
  if (!trimmed) return false;
  if (
    trimmed.includes('unsplash.com') ||
    trimmed.includes('cropped-Untitled') ||
    trimmed.includes('placeholder') ||
    BROKEN_WP_URLS.has(trimmed)
  ) {
    return false;
  }
  return (
    trimmed.includes('wp-content/uploads') ||
    trimmed.includes('res.cloudinary.com') ||
    /^https?:\/\//i.test(trimmed)
  );
}

/**
 * Returns true if `url` is one of the legacy category-pool posters AND does NOT belong
 * to the given event (by slug or title).
 */
export function isMismatchedPoolImage(url, slug = '', title = '') {
  const clean = normalizeEventImageUrl(url);
  if (!clean) return false;
  if (BROKEN_WP_URLS.has(clean)) return true;
  const ownerRegex = LEGACY_POOL_OWNERS[clean];
  if (!ownerRegex) return false;
  const identity = `${String(slug || '')} ${String(title || '')}`.trim();
  if (!identity) return true;
  return !ownerRegex.test(identity);
}

export function isGenuineEventImageUrl(url, slug = '', title = '') {
  return isValidEventImageUrl(url) && !isMismatchedPoolImage(url, slug, title);
}

// Cooldown & in-flight deduplication so missing-image slugs never hammer WordPress or loop
const wpImageLookupCache = new Map();
const wpImageInFlight = new Map();
const WP_IMAGE_NEGATIVE_TTL_MS = 30 * 60 * 1000; // 30 minutes before retrying a slug with no WP image
const WP_IMAGE_POSITIVE_TTL_MS = 60 * 60 * 1000; // 60 minutes cache for resolved URL

/**
 * Fetch the real featured image URL for an event directly from visitexpo.in WordPress JSON APIs.
 * IMPORTANT: Never fetch /event/<slug>/ HTML because visitexpo.in redirects /event/<slug>/ ->
 * https://client.visitexpo.in/expo/<slug>/ which caused a recursive self-DDoS loop back into api.visitexpo.in.
 * Always use `redirect: 'manual'` on WordPress JSON endpoints so redirects back to client.visitexpo.in are impossible.
 */
export async function fetchLiveWpEventImageWithStatus(slug, title = '', timeoutMs = 5000) {
  const cleanSlug = String(slug || '').trim().replace(/^\/+|\/+$/g, '').toLowerCase();
  if (!cleanSlug) return { url: '', rateLimited: false };

  const now = Date.now();
  const cached = wpImageLookupCache.get(cleanSlug);
  if (cached && now < cached.expiresAt) {
    return { url: cached.url, rateLimited: false };
  }

  if (wpImageInFlight.has(cleanSlug)) {
    return wpImageInFlight.get(cleanSlug);
  }

  const runPromise = (async () => {
    const reqTimeout = Math.min(timeoutMs, 4500);

    // 1. WordPress oEmbed API (lightweight JSON, never follows redirects to client.visitexpo.in)
    try {
      const oembedUrl = `${WORDPRESS_URL}/wp-json/oembed/1.0/embed?url=${encodeURIComponent(`${WORDPRESS_URL}/event/${cleanSlug}/`)}`;
      const res = await fetch(oembedUrl, {
        headers: { Accept: 'application/json' },
        redirect: 'manual',
        signal: AbortSignal.timeout(reqTimeout)
      });
      if (res.status === 403 || res.status === 429) {
        return { url: '', rateLimited: true };
      }
      if (res.ok) {
        const data = await res.json();
        const thumb = normalizeEventImageUrl(data?.thumbnail_url || '');
        if (isValidEventImageUrl(thumb) && !isMismatchedPoolImage(thumb, cleanSlug, title)) {
          wpImageLookupCache.set(cleanSlug, { url: thumb, expiresAt: Date.now() + WP_IMAGE_POSITIVE_TTL_MS });
          return { url: thumb, rateLimited: false };
        }
      }
    } catch {}

    // 2. WordPress REST API /wp-json/wp/v2/event?slug=...&_embed=1 (pure JSON, never follows redirects)
    try {
      const wpRestUrl = `${WORDPRESS_URL}/wp-json/wp/v2/event?slug=${encodeURIComponent(cleanSlug)}&_embed=1`;
      const res = await fetch(wpRestUrl, {
        headers: { Accept: 'application/json' },
        redirect: 'manual',
        signal: AbortSignal.timeout(reqTimeout)
      });
      if (res.status === 403 || res.status === 429) {
        return { url: '', rateLimited: true };
      }
      if (res.ok) {
        const arr = await res.json();
        const post = Array.isArray(arr) ? arr[0] : null;
        const candidate = normalizeEventImageUrl(
          post?._embedded?.['wp:featuredmedia']?.[0]?.source_url ||
          post?.yoast_head_json?.og_image?.[0]?.url ||
          ''
        );
        if (isValidEventImageUrl(candidate) && !isMismatchedPoolImage(candidate, cleanSlug, title)) {
          wpImageLookupCache.set(cleanSlug, { url: candidate, expiresAt: Date.now() + WP_IMAGE_POSITIVE_TTL_MS });
          return { url: candidate, rateLimited: false };
        }
      }
    } catch {}

    // Negative cache so we don't keep retrying events that have no WordPress image
    wpImageLookupCache.set(cleanSlug, { url: '', expiresAt: Date.now() + WP_IMAGE_NEGATIVE_TTL_MS });
    return { url: '', rateLimited: false };
  })().finally(() => {
    wpImageInFlight.delete(cleanSlug);
  });

  wpImageInFlight.set(cleanSlug, runPromise);
  return runPromise;
}

export async function fetchLiveWpEventImage(slug, title = '', timeoutMs = 7000) {
  const { url } = await fetchLiveWpEventImageWithStatus(slug, title, timeoutMs);
  return url;
}
