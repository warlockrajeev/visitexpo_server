/**
 * @file wordpressRoutes.js
 * @description WordPress integration, bulk event synchronization, claimable event directory, and WordPress widget handlers.
 */

import express from 'express';
import crypto from 'crypto';
import mongoose from 'mongoose';
import Event from '../models/Event.js';
import Exhibitor from '../models/Exhibitor.js';
import Ticket from '../models/Ticket.js';
import User from '../models/User.js';
import Organization from '../models/Organization.js';
import Subscription from '../models/Subscription.js';
import AuthService from '../services/AuthService.js';
import EventService from '../services/EventService.js';
import UserRepository from '../repositories/UserRepository.js';
import { verifyAccessToken } from '../utils/jwt.js';
import { wordpressLimiter } from '../middlewares/rateLimiter.js';
import { triggerAdminNotification } from '../services/adminNotificationService.js';
import {
  canonicalizeCategoryName,
  canonicalizeCountryName,
  getSeededTaxonomiesPayload
} from '../utils/wpTaxonomies.js';

const router = express.Router();

function isValidWpSyncKey(req) {
  const configuredKey = process.env.WORDPRESS_API_KEY || '';
  if (!configuredKey) return true;
  const incomingKey = String(req.headers['x-visitexpo-key'] || '');
  if (!incomingKey || incomingKey.length !== configuredKey.length) return false;
  return crypto.timingSafeEqual(Buffer.from(configuredKey, 'utf8'), Buffer.from(incomingKey, 'utf8'));
}

function parseFlexibleEventDate(rawVal, fallbackDate) {
  if (rawVal === undefined || rawVal === null || rawVal === '') return fallbackDate;
  if (typeof rawVal === 'number' || /^\d{9,12}$/.test(String(rawVal).trim())) {
    const secs = Number(rawVal);
    if (!Number.isNaN(secs) && secs > 0) return new Date(secs * 1000);
  }
  const d = new Date(rawVal);
  return Number.isNaN(d.getTime()) ? fallbackDate : d;
}

function mergeDraftSeoSafely(existingSeo, incomingSeo, isDraft) {
  const base = {
    metaTitle: existingSeo?.metaTitle || '',
    metaDescription: existingSeo?.metaDescription || '',
    focusKeyword: existingSeo?.focusKeyword || '',
    canonicalUrl: existingSeo?.canonicalUrl || '',
    ogTitle: existingSeo?.ogTitle || '',
    ogDescription: existingSeo?.ogDescription || '',
    ogImage: existingSeo?.ogImage || '',
    keywords: Array.isArray(existingSeo?.keywords) ? existingSeo.keywords : []
  };
  if (!incomingSeo || typeof incomingSeo !== 'object') return base;

  const fields = ['metaTitle', 'metaDescription', 'focusKeyword', 'canonicalUrl', 'ogTitle', 'ogDescription', 'ogImage'];
  for (const field of fields) {
    const incomingVal = String(incomingSeo[field] || '').trim();
    if (!incomingVal) continue;
    // Never overwrite non-empty draft SEO edited in the VisitExpo wizard
    if (isDraft && String(base[field] || '').trim() !== '') continue;
    base[field] = incomingVal;
  }
  return base;
}

let cachedWpTaxonomies = null;
let cachedWpTaxonomiesAt = 0;

function isEventConcluded(event, now = new Date()) {
  const rawEndDate = event?.endDate || event?.startDate;
  if (!rawEndDate) return false;

  let endDate = new Date(rawEndDate);
  if (Number.isNaN(endDate.getTime())) return false;

  if (endDate.getUTCHours() === 0 && endDate.getUTCMinutes() === 0) {
    endDate = new Date(endDate.getUTCFullYear(), endDate.getUTCMonth(), endDate.getUTCDate());
    endDate.setHours(23, 59, 59, 999);
  } else if (endDate.getHours() === 0 && endDate.getMinutes() === 0) {
    endDate.setHours(23, 59, 59, 999);
  }

  return endDate.getTime() < now.getTime();
}

import { syncEventToWordPress } from '../services/WordPressSyncService.js';
import WordPressDirectorySyncService from '../services/WordPressDirectorySyncService.js';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __wpFilename = fileURLToPath(import.meta.url);
const __wpDirname = path.dirname(__wpFilename);

let wpImageMapCache = null;
let wpImageEntriesCache = null;

function loadWpImageMap() {
  if (wpImageMapCache !== null) return wpImageMapCache;
  try {
    const imgPath = path.join(__wpDirname, '../data/wordpress-event-images.json');
    if (fs.existsSync(imgPath)) {
      wpImageMapCache = JSON.parse(fs.readFileSync(imgPath, 'utf8')) || {};
      wpImageEntriesCache = [];
      return wpImageMapCache;
    }
  } catch {}
  wpImageMapCache = {};
  wpImageEntriesCache = [];
  return wpImageMapCache;
}

function getWpImage(slug, id, wpPostId, title) {
  try {
    const data = loadWpImageMap();
    if (slug && data[slug]) return data[slug];
    if (slug) {
      const cleanSlug = String(slug).toLowerCase().trim();
      if (data[cleanSlug]) return data[cleanSlug];
    }
    if (id && data[String(id)]) return data[String(id)];
    if (wpPostId && data[String(wpPostId)]) return data[String(wpPostId)];
    if (title) {
      const titleSlug = title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '');
      if (data[titleSlug]) return data[titleSlug];
    }
  } catch {}
  return null;
}

// ==========================================
// 1. BULK / SINGLE WORDPRESS EVENT SYNC
// ==========================================
/**
 * GET /api/wordpress/taxonomies
 * Returns live hierarchical WordPress categories, locations, and tags merged with seeded fallbacks.
 */
router.get('/taxonomies', wordpressLimiter, async (req, res) => {
  const seeded = getSeededTaxonomiesPayload();
  const now = Date.now();
  if (cachedWpTaxonomies && now - cachedWpTaxonomiesAt < 10 * 60 * 1000) {
    return res.status(200).json({ success: true, ...cachedWpTaxonomies });
  }

  const wpUrl = process.env.WORDPRESS_URL || 'https://visitexpo.in';
  const wpKey = process.env.WORDPRESS_API_KEY || '';
  try {
    const headers = wpKey ? { 'X-VisitExpo-Key': wpKey } : {};
    const wpRes = await fetch(`${wpUrl}/wp-json/visitexpo/v1/taxonomies`, {
      headers,
      signal: AbortSignal.timeout(5000)
    });
    if (wpRes.ok) {
      const wpJson = await wpRes.json();
      if (wpJson && (Array.isArray(wpJson.categories) || Array.isArray(wpJson.location))) {
        const mergedPayload = {
          source: wpJson.source || 'wordpress-live',
          categories: wpJson.categories?.length ? wpJson.categories : seeded.categories,
          location: wpJson.location?.length ? wpJson.location : seeded.location,
          event_tags: wpJson.event_tags?.length ? wpJson.event_tags : seeded.event_tags
        };
        cachedWpTaxonomies = mergedPayload;
        cachedWpTaxonomiesAt = now;
        return res.status(200).json({ success: true, ...mergedPayload });
      }
    }
  } catch (_) {}

  return res.status(200).json({ success: true, ...seeded });
});

/**
 * POST /api/wordpress/sync
 * Idempotent two-way sync receiver from WordPress (keyed on wpPostId).
 */
router.post('/sync', wordpressLimiter, async (req, res, next) => {
  try {
    if (!isValidWpSyncKey(req)) {
      return res.status(401).json({
        success: false,
        error: 'Unauthorized: invalid or missing X-VisitExpo-Key'
      });
    }

    const { events } = req.body;

    if (!events || !Array.isArray(events)) {
      return res.status(400).json({
        success: false,
        error: 'An array of "events" is required'
      });
    }

    const synced = [];
    for (const item of events) {
      if (!item || !item.title) continue;

      const rawSlug = item.slug ? EventService._slugify(item.slug) : EventService._slugify(item.title);
      const wpPostId = item.wpPostId ? String(item.wpPostId).trim() : '';

      // Lookup strictly by wpPostId first for idempotency
      let event = null;
      if (wpPostId) {
        event = await Event.findOne({ wpPostId });
      }

      let resolvedSlug = rawSlug;
      if (!event && rawSlug) {
        const bySlug = await Event.findOne({ slug: rawSlug });
        if (bySlug) {
          // Only adopt slug match when wpPostId is absent or the Mongo record is unlinked & unclaimed
          if (!wpPostId || (!bySlug.wpPostId && !bySlug.isClaimed)) {
            event = bySlug;
          } else {
            // Slug collision with a different record: insert new record with disambiguated slug
            resolvedSlug = `${rawSlug}-wp-${wpPostId}`;
            const conflictSecond = await Event.findOne({ slug: resolvedSlug }).select('_id').lean();
            if (conflictSecond) {
              resolvedSlug = `${rawSlug}-wp-${wpPostId}-${Date.now().toString().slice(-4)}`;
            }
          }
        }
      }

      const rawContent = item.content || item.description || '';
      const plainDescription = rawContent
        ? String(rawContent)
        : (event?.description || `Official expo listing for ${item.title}.`);

      const locObj = item.location && typeof item.location === 'object' ? item.location : {};
      const city = String(locObj.city || item.city || event?.city || 'New Delhi').trim();
      const state = String(locObj.state || item.state || event?.state || '').trim();
      const country = canonicalizeCountryName(locObj.country || item.country || event?.country || 'INDIA');

      const rawCategories = Array.isArray(item.categories)
        ? item.categories
        : (item.categories ? [item.categories] : (event?.categories || ['Trade Shows']));
      const categories = rawCategories.map(canonicalizeCategoryName).filter(Boolean);
      const industry = canonicalizeCategoryName(item.industry || categories[0] || event?.industry || '');

      const startDate = parseFlexibleEventDate(item.startDate, event?.startDate || new Date());
      let endDate = parseFlexibleEventDate(item.endDate, event?.endDate || new Date(startDate.getTime() + 86400000 * 2));
      if (endDate.getTime() < startDate.getTime()) {
        endDate = startDate;
      }

      const normalizedStatus = ['published', 'publish'].includes(String(item.status || '').toLowerCase())
        ? 'published'
        : (String(item.status || '').toLowerCase() === 'cancelled' ? 'cancelled' : 'draft');

      const faqsSource = Array.isArray(item.faqsList)
        ? item.faqsList
        : (Array.isArray(item.faqs) ? item.faqs : null);

      const isDraft = (event?.status || normalizedStatus) === 'draft';
      const mergedSeo = mergeDraftSeoSafely(event?.seo, item.seo, isDraft);

      const eventData = {
        title: String(item.title).trim(),
        slug: event ? event.slug : resolvedSlug,
        description: plainDescription,
        excerpt: item.excerpt !== undefined ? String(item.excerpt || '') : (event?.excerpt || ''),
        venue: String(item.venue || item.address || event?.venue || 'Exhibition Center').trim(),
        address: String(item.address || item.streetAddress || event?.address || '').trim(),
        city,
        state,
        country,
        lat: typeof item.lat === 'number' && !Number.isNaN(item.lat) ? item.lat : (event?.lat ?? null),
        lng: typeof item.lng === 'number' && !Number.isNaN(item.lng) ? item.lng : (event?.lng ?? null),
        startDate,
        endDate,
        timings: item.timings || event?.timings || '09:00 AM - 06:00 PM',
        industry,
        categories: categories.length > 0 ? categories : ['Trade Shows'],
        tags: Array.isArray(item.tags) ? item.tags.map(String).filter(Boolean) : (event?.tags || []),
        wpPostId: wpPostId || event?.wpPostId || '',
        wpUrl: item.wpUrl || event?.wpUrl || '',
        wpSyncedAt: new Date(),
        syncError: '',
        status: normalizedStatus,
        seo: mergedSeo
      };

      if (item.banner) eventData.banner = item.banner;
      if (item.bannerAlt !== undefined) eventData.bannerAlt = String(item.bannerAlt || '');
      if (Array.isArray(item.gallery) && item.gallery.length > 0) eventData.gallery = item.gallery;
      if (item.brochurePdf) eventData.brochurePdf = item.brochurePdf;
      if (item.promoVideoUrl) eventData.promoVideoUrl = item.promoVideoUrl;
      if (item.orgName !== undefined) eventData.orgName = item.orgName;
      if (item.orgEmail !== undefined) eventData.orgEmail = item.orgEmail;
      if (item.orgPhone !== undefined) eventData.orgPhone = item.orgPhone;
      if (item.orgWebsite !== undefined) eventData.orgWebsite = item.orgWebsite;
      if (item.orgDesc !== undefined) eventData.orgDesc = item.orgDesc;
      if (item.orgLogo) eventData.orgLogo = item.orgLogo;
      if (Array.isArray(item.schedules)) eventData.schedules = item.schedules;
      if (faqsSource) eventData.faqsList = faqsSource;
      if (Array.isArray(item.sponsorsList)) eventData.sponsorsList = item.sponsorsList;
      if (item.contactShortcode !== undefined) eventData.contactShortcode = item.contactShortcode;

      if (event) {
        Object.assign(event, eventData);
        await event.save();
        synced.push(event);
      } else {
        event = await Event.create({
          ...eventData,
          isClaimed: false
        });

        const ticketPrice = item.ticketPrice ? parseInt(item.ticketPrice, 10) : 0;
        const existingTicket = await Ticket.findOne({ event: event._id });
        if (!existingTicket) {
          await Ticket.create({
            title: ticketPrice > 0 ? 'General Admission' : 'Visitor Pass',
            description: ticketPrice > 0
              ? `Standard paid entry ticket — ₹${ticketPrice}`
              : 'Complimentary visitor registration pass',
            type: ticketPrice > 0 ? 'paid' : 'free',
            price: ticketPrice,
            currency: 'INR',
            capacity: 1000,
            event: event._id
          });
        }

        synced.push(event);
      }
    }

    res.status(200).json({
      success: true,
      message: `Successfully synced ${synced.length} events from WordPress.`,
      count: synced.length,
      synced
    });
  } catch (error) {
    next(error);
  }
});

// ==========================================
// 2. GET CLAIMABLE WORDPRESS EVENTS
// ==========================================
/**
 * GET /api/wordpress/claimable-events
 * Fetch available events, optionally excluding events with active exhibitor registrations.
 */
const CLAIMABLE_TITLE_EXCLUDE_RE = /cart|checkout|my account|password|profile|registration|refund|terms|privacy|login|thank|faqs|sample|contact|about us|blog|home/i;
const CLAIMABLE_SLUG_EXCLUDE_RE = /cart|checkout|my-account|password|profile|registration|refund|terms|privacy|login|thank|faqs|sample|contact|about-us|blog|home/i;

router.get('/claimable-events', wordpressLimiter, async (req, res, next) => {
  try {
    const { search, city, limit = 2500, page = 1 } = req.query;
    const forExhibitor = req.query.forExhibitor === 'true';

    const pgLimit = limit === 'all' ? 2500 : (parseInt(limit, 10) || 2500);
    const pgNum = parseInt(page, 10) || 1;
    const skip = (pgNum - 1) * pgLimit;

    const searchRegex = search && search.trim()
      ? new RegExp(search.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i')
      : null;
    const cityRegex = city && city.trim()
      ? new RegExp(city.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i')
      : null;

    const [fastEvents, claimedIds, occupiedEventIds] = await Promise.all([
      WordPressDirectorySyncService.getFastStoredEvents(),
      Event.distinct('_id', { isClaimed: true }),
      forExhibitor
        ? Exhibitor.distinct('event', { status: { $ne: 'rejected' } })
        : Promise.resolve([])
    ]);

    const claimedIdSet = new Set((claimedIds || []).map((id) => String(id)));
    const occupiedIdSet = new Set((occupiedEventIds || []).map((id) => String(id)));

    const filtered = (fastEvents || []).filter((e) => {
      if (!e || e.isClaimed === true) return false;
      const idStr = String(e._id || '');
      if (claimedIdSet.has(idStr)) return false;
      if (forExhibitor && occupiedIdSet.has(idStr)) return false;
      if (e.title && CLAIMABLE_TITLE_EXCLUDE_RE.test(e.title)) return false;
      if (e.slug && CLAIMABLE_SLUG_EXCLUDE_RE.test(e.slug)) return false;

      if (cityRegex && (!e.city || !cityRegex.test(e.city))) return false;
      if (searchRegex) {
        const matchesCat = Array.isArray(e.categories) && e.categories.some((c) => searchRegex.test(c));
        const matchesField =
          (e.title && searchRegex.test(e.title)) ||
          (e.venue && searchRegex.test(e.venue)) ||
          (e.city && searchRegex.test(e.city));
        if (!matchesCat && !matchesField) return false;
      }
      return true;
    });

    filtered.sort((a, b) => {
      const aTime = a.startDate ? new Date(a.startDate).getTime() : 0;
      const bTime = b.startDate ? new Date(b.startDate).getTime() : 0;
      const safeA = Number.isNaN(aTime) ? 0 : aTime;
      const safeB = Number.isNaN(bTime) ? 0 : bTime;
      if (safeB !== safeA) return safeB - safeA;
      return String(a.title || '').localeCompare(String(b.title || ''));
    });

    const total = filtered.length;
    const rawDocs = filtered.slice(skip, skip + pgLimit);

    const docs = rawDocs.map((e) => {
      const resolvedBanner = e.banner || getWpImage(e.slug, e._id, e.wpPostId, e.title) || null;
      return {
        _id: String(e._id),
        id: String(e.wpPostId || e._id),
        wpPostId: e.wpPostId || String(e._id),
        title: e.title,
        slug: e.slug,
        description: e.description || '',
        image: resolvedBanner,
        banner: resolvedBanner,
        startDate: e.startDate ? new Date(e.startDate).toISOString() : null,
        endDate: e.endDate ? new Date(e.endDate).toISOString() : null,
        venue: e.venue || 'Exhibition Center',
        city: e.city || 'India',
        country: e.country || 'India',
        isClaimed: !!e.isClaimed,
        orgName: e.orgName || 'Verified Organizer',
        orgEmail: e.orgEmail || '',
        orgPhone: e.orgPhone || '',
        orgWebsite: e.orgWebsite || '',
        orgDesc: e.orgDesc || '',
        orgLogo: e.orgLogo || ''
      };
    });

    return res.status(200).json({
      success: true,
      data: {
        docs,
        total,
        page: pgNum,
        count: docs.length
      }
    });
  } catch (error) {
    next(error);
  }
});

// ==========================================
// 2.5 CLAIM QUOTA ENDPOINT & HELPER
// ==========================================
/**
 * Helper to calculate daily event claim quota for an organizer.
 * Free plan: max 3 claims per calendar day.
 * Starter / Enterprise / Growth plans & Super Admin / Admin: unlimited claims.
 */
async function getOrganizerClaimQuota(userId) {
  if (!userId) {
    return {
      plan: 'free',
      isUnlimited: false,
      dailyLimit: 3,
      claimsToday: 0,
      claimsRemaining: 3,
      canClaim: true
    };
  }

  const user = await User.findById(userId);
  if (!user) {
    return {
      plan: 'free',
      isUnlimited: false,
      dailyLimit: 3,
      claimsToday: 0,
      claimsRemaining: 3,
      canClaim: true
    };
  }

  // Super admins and platform admins bypass daily limits
  const isAdmin = ['super_admin', 'admin', 'sub_admin', 'subadmin'].includes(user.role);

  let sub = await Subscription.findOne({
    $or: [
      ...(user.organization ? [{ organization: user.organization }] : []),
      { user: user._id }
    ],
    status: 'active'
  }).sort({ createdAt: -1 });

  const rawPlan = (sub?.plan || user.plan || 'free').toLowerCase();
  const isPlanActive = sub ? sub.status === 'active' : !!user.isPlanActive;
  const isPaidTier = isPlanActive && ['starter', 'enterprise', 'growth'].includes(rawPlan);
  const isUnlimited = isAdmin || isPaidTier;

  // Calendar day window: from today's midnight 00:00:00
  const startOfDay = new Date();
  startOfDay.setHours(0, 0, 0, 0);

  const claimsToday = await Event.countDocuments({
    claimedBy: user._id,
    isClaimed: true,
    $or: [
      { claimedAt: { $gte: startOfDay } },
      { claimedAt: null, updatedAt: { $gte: startOfDay } },
      { claimedAt: null, createdAt: { $gte: startOfDay } }
    ]
  });

  const dailyLimit = isUnlimited ? null : 3;
  const claimsRemaining = isUnlimited ? null : Math.max(0, 3 - claimsToday);
  const canClaim = isUnlimited || claimsToday < 3;

  return {
    plan: isUnlimited ? (isAdmin ? 'admin' : rawPlan) : 'free',
    isUnlimited,
    dailyLimit,
    claimsToday,
    claimsRemaining,
    canClaim
  };
}

/**
 * GET /api/wordpress/claim-quota
 * Returns current organizer's daily event claim quota, used count, and plan limit.
 */
router.get('/claim-quota', async (req, res, next) => {
  try {
    let token = null;
    if (req.headers.authorization && req.headers.authorization.startsWith('Bearer ')) {
      token = req.headers.authorization.split(' ')[1];
    } else if (req.cookies && req.cookies.token) {
      token = req.cookies.token;
    }

    if (!token) {
      return res.status(200).json({
        success: true,
        authenticated: false,
        quota: {
          plan: 'free',
          isUnlimited: false,
          dailyLimit: 3,
          claimsToday: 0,
          claimsRemaining: 3,
          canClaim: true
        }
      });
    }

    const decoded = verifyAccessToken(token);
    if (!decoded?.id) {
      return res.status(200).json({
        success: true,
        authenticated: false,
        quota: {
          plan: 'free',
          isUnlimited: false,
          dailyLimit: 3,
          claimsToday: 0,
          claimsRemaining: 3,
          canClaim: true
        }
      });
    }

    const quota = await getOrganizerClaimQuota(decoded.id);

    res.status(200).json({
      success: true,
      authenticated: true,
      quota
    });
  } catch (error) {
    next(error);
  }
});

/**
 * GET /api/wordpress/claim-history
 * Returns the authenticated organizer's event claim requests and their review status.
 */
router.get('/claim-history', async (req, res, next) => {
  try {
    const token = req.headers.authorization?.startsWith('Bearer ')
      ? req.headers.authorization.split(' ')[1]
      : req.cookies?.token;
    if (!token) {
      return res.status(401).json({ success: false, error: 'Authentication is required to view claim history.' });
    }

    const decoded = verifyAccessToken(token);
    if (!decoded?.id) {
      return res.status(401).json({ success: false, error: 'A valid login is required to view claim history.' });
    }

    const claims = await Event.find({
      $or: [
        { 'claimRequests.user': decoded.id },
        { claimedBy: decoded.id, isClaimed: true }
      ]
    })
      .select('title slug venue city startDate endDate status claimedAt claimedBy isClaimed claimRequests')
      .sort({ claimedAt: -1, updatedAt: -1 })
      .lean();

    const history = claims.flatMap((event) => {
      const requests = (event.claimRequests || [])
        .filter((request) => String(request.user) === String(decoded.id))
        .map((request) => ({
          id: String(request._id),
          title: event.title,
          slug: event.slug,
          venue: event.venue,
          city: event.city,
          startDate: event.startDate,
          endDate: event.endDate,
          status: request.status || (event.status === 'published' ? 'approved' : 'pending'),
          claimedAt: request.submittedAt || event.claimedAt
        }));

      if (requests.length || String(event.claimedBy) !== String(decoded.id) || !event.isClaimed) {
        return requests;
      }

      return [{
        id: String(event._id),
        title: event.title,
        slug: event.slug,
        venue: event.venue,
        city: event.city,
        startDate: event.startDate,
        endDate: event.endDate,
        status: event.status === 'published' ? 'approved' : 'pending',
        claimedAt: event.claimedAt
      }];
    }).sort((a, b) => new Date(b.claimedAt || 0) - new Date(a.claimedAt || 0));

    return res.status(200).json({
      success: true,
      data: history
    });
  } catch (error) {
    next(error);
  }
});

// ==========================================
// 3. ORGANIZER ONBOARDING ENDPOINT
// ==========================================
/**
 * POST /api/wordpress/onboard-organizer
 * Registers organizer, sets up organization, attaches or claims WordPress event, and issues JWT tokens.
 */
router.post('/onboard-organizer', async (req, res, next) => {
  try {
    const {
      name,
      email,
      officialEmail,
      password,
      organizationName,
      website,
      phone,
      claimType,
      eventId,
      newEventData,
      proofFileName,
      additionalNotes,
      city
    } = req.body;

    // --- Strict Field Validation ---
    const targetEmail = (officialEmail || email || '').toLowerCase().trim();
    const emailRegex = /^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/;
    if (!targetEmail || !emailRegex.test(targetEmail)) {
      return res.status(400).json({
        success: false,
        error: 'A valid official corporate email is required (e.g. organizer@company.com).'
      });
    }

    if (!website || !website.trim()) {
      return res.status(400).json({
        success: false,
        error: 'Official website URL is required.'
      });
    }
    const urlRegex = /^(https?:\/\/)?([a-zA-Z0-9-]+\.)+[a-zA-Z]{2,}(\/[^\s]*)?$/i;
    if (!urlRegex.test(website.trim())) {
      return res.status(400).json({
        success: false,
        error: 'Please enter a valid website URL (e.g. https://eventdomain.com).'
      });
    }

    if (!phone || !phone.trim()) {
      return res.status(400).json({
        success: false,
        error: 'Contact phone hotline is required.'
      });
    }
    const cleanDigits = phone.replace(/\D/g, '');
    const hasLetters = /[a-zA-Z]/.test(phone);
    if (hasLetters || cleanDigits.length < 10 || cleanDigits.length > 15) {
      return res.status(400).json({
        success: false,
        error: 'Please enter a valid phone number (10 to 15 digits, numbers only, no letters).'
      });
    }

    if (additionalNotes && additionalNotes.length > 1000) {
      return res.status(400).json({
        success: false,
        error: 'Notes to moderation team cannot exceed 1000 characters.'
      });
    }

    let userId = null;
    let orgId = null;
    let userObj = null;

    // 1. Authenticate user from Bearer token or cookies if available
    let token = null;
    if (req.headers.authorization && req.headers.authorization.startsWith('Bearer ')) {
      token = req.headers.authorization.split(' ')[1];
    } else if (req.cookies && req.cookies.token) {
      token = req.cookies.token;
    }

    if (token) {
      const decoded = verifyAccessToken(token);
      if (decoded?.id) {
        const authUser = await User.findById(decoded.id);
        if (authUser) {
          if (!authUser.isVerified) {
            authUser.isVerified = true;
            await authUser.save();
          }
          userId = authUser._id;
          orgId = authUser.organization;
          userObj = authUser.toObject();
        }
      }
    }

    // 2. If not authenticated via token, check if user exists by email
    const effectiveEmail = (officialEmail || email || '').toLowerCase().trim();
    if (!userId && effectiveEmail) {
      const existingUser = await User.findOne({ email: effectiveEmail });
      if (existingUser) {
        if (!existingUser.isVerified) {
          existingUser.isVerified = true;
          await existingUser.save();
        }
        userId = existingUser._id;
        orgId = existingUser.organization;
        userObj = existingUser.toObject();
      }
    }

    // 3. If user still does not exist, safely register new organizer account without OTP/city blockage
    if (!userId) {
      if (!effectiveEmail) {
        return res.status(400).json({
          success: false,
          error: 'Email address is required for organizer verification.'
        });
      }

      const userCity = city || (newEventData && newEventData.city) || 'India';
      const cleanPhone = phone ? String(phone).replace(/[^0-9]/g, '') : '';
      const newUser = await UserRepository.create({
        name: (name || 'Organizer User').trim(),
        email: effectiveEmail,
        password: password || 'Password123!',
        role: 'organizer',
        phone: cleanPhone,
        city: userCity,
        isVerified: true,
        isPhoneVerified: false,
        authProvider: 'local',
        hasCustomPassword: !!password
      });

      userId = newUser._id;
      userObj = newUser.toObject();
    }

    // 4. Ensure Organization is associated
    const effectiveOrgName = organizationName || userObj?.company || userObj?.name || 'Organizer Organization';
    if (!orgId) {
      const org = await Organization.create({
        name: effectiveOrgName,
        website: website || '',
        contact: {
          email: effectiveEmail || userObj?.email || '',
          phone: phone || userObj?.phone || ''
        },
        address: { city: city || userObj?.city || 'India' },
        teamMembers: [{ user: userId, role: 'organizer' }]
      });
      orgId = org._id;
      await User.findByIdAndUpdate(userId, { organization: orgId });
    } else {
      const updateData = {};
      if (website) updateData.website = website;
      if (phone) updateData['contact.phone'] = phone;
      if (effectiveEmail) updateData['contact.email'] = effectiveEmail;
      if (Object.keys(updateData).length > 0) {
        await Organization.findByIdAndUpdate(orgId, updateData);
      }
    }

    let targetEvent = null;

    // 5. Handle Event claiming or creation
    if (claimType === 'claim_existing' && (eventId || req.body.eventData)) {
      let event = null;
      const cleanEventId = String(eventId || '');
      const eventSlug = req.body.eventSlug || req.body.eventData?.slug;
      const eventWpPostId = req.body.wpPostId || req.body.eventData?.wpPostId || (cleanEventId.startsWith('wp-') ? '' : cleanEventId);

      if (mongoose.Types.ObjectId.isValid(cleanEventId)) {
        event = await Event.findById(cleanEventId);
      }
      if (!event) {
        const queryOr = [];
        if (eventWpPostId) queryOr.push({ wpPostId: String(eventWpPostId) });
        if (eventSlug) queryOr.push({ slug: String(eventSlug) });
        if (cleanEventId) {
          queryOr.push({ wpPostId: cleanEventId });
          queryOr.push({ slug: cleanEventId });
        }
        if (req.body.eventData?.title) {
          queryOr.push({ title: new RegExp(`^${req.body.eventData.title.trim()}$`, 'i') });
        }
        if (queryOr.length > 0) {
          event = await Event.findOne({ $or: queryOr });
        }
      }

      // If event is not yet synced to MongoDB, create it on-the-fly from eventData so the claim can be processed
      if (!event && req.body.eventData) {
        const d = req.body.eventData;
        const cleanTitle = d.title || 'Exhibition Event';
        const cleanSlug = d.slug || cleanTitle.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '');
        const cleanCity = (d.city || 'India').replace(/\d+/g, '').trim() || 'India';
        const rawWpId = d.wpPostId ? String(d.wpPostId) : (cleanEventId.startsWith('wp-') ? '' : cleanEventId);

        event = new Event({
          title: cleanTitle,
          slug: cleanSlug,
          description: d.description || `Official expo listing for ${cleanTitle}.`,
          venue: d.venue || 'Exhibition Center',
          city: cleanCity,
          country: d.country || 'India',
          startDate: d.startDate ? new Date(d.startDate) : new Date(),
          endDate: d.endDate ? new Date(d.endDate) : new Date(Date.now() + 86400000 * 2),
          timings: d.timings || '10:00 AM - 6:00 PM',
          categories: Array.isArray(d.categories) && d.categories.length > 0 ? d.categories : ['Exhibition'],
          image: d.image || '',
          banner: d.banner || '',
          wpPostId: rawWpId,
          wpUrl: d.wpUrl || '',
          organizer: orgId,
          isClaimed: true,
          claimedBy: userId,
          claimedAt: new Date(),
          status: 'draft'
        });
      }

      if (event) {
        if (isEventConcluded(event)) {
          return res.status(400).json({
            success: false,
            error: 'This show has concluded and is no longer available to claim.',
            eventConcluded: true
          });
        }

        // Prevent claiming an event that is already claimed by another organizer
        if (event.isClaimed && event.claimedBy && String(event.claimedBy) !== String(userId)) {
          return res.status(400).json({
            success: false,
            error: 'This event listing has already been claimed by another organizer.'
          });
        }

        // Enforce Plan Claim Quota: Free plan limit is 3 claims per day; Starter/Enterprise are unlimited
        const isExistingClaimUpdate = event.isClaimed && String(event.claimedBy) === String(userId);
        if (!isExistingClaimUpdate) {
          const quota = await getOrganizerClaimQuota(userId);
          if (!quota.canClaim) {
            return res.status(403).json({
              success: false,
              error: `Daily event claim limit reached. Free organizers can claim up to 3 events per day (${quota.claimsToday}/3 used). Upgrade to Starter or Enterprise plan to claim unlimited events.`,
              dailyLimitReached: true,
              claimsToday: quota.claimsToday,
              maxDailyClaims: 3,
              plan: 'free'
            });
          }
        }

        event.organizer = orgId;
        event.isClaimed = true;
        event.claimedBy = userId;
        event.claimedAt = new Date();
        event.status = 'draft'; // Pending admin review
        event.claimRequests.push({
          user: userId,
          submittedAt: event.claimedAt,
          status: 'pending'
        });

        if (officialEmail || effectiveEmail) {
          event.orgEmail = officialEmail || effectiveEmail;
        }
        if (phone) {
          event.orgPhone = phone;
        }
        if (website) {
          event.orgWebsite = website;
        }
        if (effectiveOrgName) {
          event.orgName = effectiveOrgName;
        }
        if (additionalNotes) {
          event.orgDesc = additionalNotes;
          event.claimNotes = additionalNotes;
        }
        if (proofFileName) {
          event.claimProof = proofFileName;
        }

        await event.save();
        targetEvent = event;
      } else {
        return res.status(404).json({
          success: false,
          error: 'Event not found in directory. Please select an event to claim.'
        });
      }
    } else if (claimType === 'create_new' && newEventData && newEventData.title) {
      targetEvent = await EventService.createEvent({
        ...newEventData,
        status: 'draft'
      }, orgId);
    }

    if (targetEvent) {
      try {
        await syncEventToWordPress(targetEvent);
      } catch (syncErr) {
        console.warn('[WP-Claim] WordPress sync warning:', syncErr.message);
      }
    }

    const updatedQuota = await getOrganizerClaimQuota(userId);

    if (targetEvent) {
      triggerAdminNotification({
        title: claimType === 'create_new'
          ? `New Event Submitted: ${targetEvent.title}`
          : `New Event Claim Request: ${targetEvent.title}`,
        message: `${effectiveOrgName || userObj?.name || effectiveEmail || 'An organiser'} submitted ${claimType === 'create_new' ? 'a new event' : 'an ownership claim'} awaiting Admin approval.`,
        category: 'approval',
        subType: claimType === 'create_new' ? 'event_submission' : 'event_claim',
        priority: 'high',
        url: '/moderation',
        permission: 'moderation.view',
        metadata: {
          eventId: String(targetEvent._id),
          eventTitle: targetEvent.title,
          requesterName: effectiveOrgName || userObj?.name || '',
          requesterEmail: effectiveEmail || userObj?.email || ''
        }
      });
    }

    res.status(201).json({
      success: true,
      message: 'Organizer claim request submitted successfully! Your ownership verification is pending admin review.',
      pendingApproval: true,
      user: userObj,
      event: targetEvent,
      quota: updatedQuota
    });
  } catch (error) {
    next(error);
  }
});

// ==========================================
// 4. WORDPRESS EMBED WIDGET JS HELPER
// ==========================================
/**
 * GET /api/wordpress/widget.js
 * Serves a lightweight JavaScript loader snippet for WordPress.
 */
router.get('/widget.js', (req, res) => {
  const dashboardUrl = process.env.CLIENT_URL || 'http://localhost:3000';
  
  const jsContent = `
(function() {
  const DASHBOARD_URL = "${dashboardUrl}";
  
  function initVisitExpoWidgets() {
    const exhibitorBtns = document.querySelectorAll('.visitexpo-exhibitor-btn');
    exhibitorBtns.forEach(btn => {
      const eventId = btn.getAttribute('data-event-id') || '';
      const wpSlug = btn.getAttribute('data-wp-slug') || '';
      btn.addEventListener('click', function(e) {
        e.preventDefault();
        window.open(DASHBOARD_URL + '/onboarding/exhibitor?eventId=' + encodeURIComponent(eventId) + '&wp_slug=' + encodeURIComponent(wpSlug), '_blank');
      });
    });

    const claimBtns = document.querySelectorAll('.visitexpo-claim-btn');
    claimBtns.forEach(btn => {
      const wpSlug = btn.getAttribute('data-wp-slug') || '';
      btn.addEventListener('click', function(e) {
        e.preventDefault();
        window.open(DASHBOARD_URL + '/onboarding/organizer?claim_slug=' + encodeURIComponent(wpSlug), '_blank');
      });
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initVisitExpoWidgets);
  } else {
    initVisitExpoWidgets();
  }
})();
  `;

  res.setHeader('Content-Type', 'application/javascript');
  res.status(200).send(jsContent);
});

export default router;
