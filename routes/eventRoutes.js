/**
 * @file eventRoutes.js
 * @description Event management and WordPress consumption endpoints.
 */

import express from 'express';
import EventService from '../services/EventService.js';
import Ticket from '../models/Ticket.js';
import Visitor from '../models/Visitor.js';
import Exhibitor from '../models/Exhibitor.js';
import Lead from '../models/Lead.js';
import Campaign from '../models/Campaign.js';
import Session from '../models/Session.js';
import EventEngagement from '../models/EventEngagement.js';
import mongoose from 'mongoose';
import Event from '../models/Event.js';
import DeletedEvent from '../models/DeletedEvent.js';
import DeletedOrganizer from '../models/DeletedOrganizer.js';
import User from '../models/User.js';
import Subscription from '../models/Subscription.js';
import { getAggregatedOrganizers } from './adminRoutes.js';
import { protect, authorize } from '../middlewares/auth.js';
import { wordpressLimiter } from '../middlewares/rateLimiter.js';
import { syncEventToWordPress } from '../services/WordPressSyncService.js';
import { fetchLiveWpDirectoryEvents, normalizeTitle } from '../utils/directoryEventsHelper.js';
import RecommendationService from '../services/RecommendationService.js';
import WordPressDirectorySyncService from '../services/WordPressDirectorySyncService.js';
import { createVisitorQrCode, ensureVisitorQrCode } from '../services/visitorBadgeService.js';
import { verifyAccessToken } from '../utils/jwt.js';
import LocationFeasibilityService from '../services/LocationFeasibilityService.js';
import { invalidateVenuesCache } from '../controllers/venueController.js';
import { notifyFollowersOnActivity } from '../services/followNotificationService.js';
import { triggerAdminNotification } from '../services/adminNotificationService.js';
import {
  normalizeTicketingFields,
  syncDefaultTicketTierForEvent
} from '../utils/ticketingHelper.js';

const router = express.Router();

/**
 * Strip private organiser details from public event payloads unless Admin has explicitly
 * marked `showOrganizerDetails: true`. Preserves chat status & IDs so live chat continues working.
 */
function sanitizePublicOrganizerFields(plain) {
  if (!plain || typeof plain !== 'object') return plain;
  const isPublic = Boolean(plain.showOrganizerDetails);
  plain.showOrganizerDetails = isPublic;
  if (!isPublic) {
    plain.orgName = '';
    plain.orgEmail = '';
    plain.orgPhone = '';
    plain.orgAlternateEmails = [];
    plain.orgAlternatePhones = [];
    plain.orgWebsite = '';
    plain.orgDesc = '';
    plain.orgLogo = '';
    plain.organizerName = '';
    plain.organizerEmail = '';
    plain.organizerPhone = '';
    plain.organizerAlternateEmails = [];
    plain.organizerAlternatePhones = [];
    plain.organizerWebsite = '';
    plain.organizerDesc = '';
    if (plain.organizer && typeof plain.organizer === 'object') {
      plain.organizer = {
        _id: plain.organizer._id,
        isChatEnabled: Boolean(plain.organizer.isChatEnabled),
        chatStatus: plain.organizer.chatStatus || 'offline',
        chatWelcomeMessage: plain.organizer.chatWelcomeMessage || ''
      };
    }
    if (plain.claimedBy && typeof plain.claimedBy === 'object') {
      plain.claimedBy = {
        _id: plain.claimedBy._id,
        isChatEnabled: Boolean(plain.claimedBy.isChatEnabled),
        chatStatus: plain.claimedBy.chatStatus || 'offline',
        chatWelcomeMessage: plain.claimedBy.chatWelcomeMessage || ''
      };
    }
  }
  return plain;
}

function isRequestFromAdmin(req) {
  try {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) return false;
    const decoded = verifyAccessToken(authHeader.split(' ')[1]);
    return ['super_admin', 'admin', 'sub_admin', 'subadmin'].includes(String(decoded?.role || '').toLowerCase());
  } catch {
    return false;
  }
}

/**
 * Helper to validate ticket price limits according to organizer subscription tier:
 * Free plan: 1 to 10 Rs only (token demand test)
 * Starter, Enterprise, Growth & Admins: custom prices (no upper limit)
 */
async function validateTicketPriceForPlan(userId, userRole, callerOrg, body) {
  const { ticketingMode, isFreeEvent, paidTicketPrice, freePassQuota, freePassUntil } =
    normalizeTicketingFields(body);
  if (isFreeEvent || ticketingMode === 'free') return null;
  if (ticketingMode === 'free_then_paid' && freePassQuota <= 0 && !freePassUntil) {
    return 'Please specify either a Free Trade Pass quota (e.g. first 100 visitors) or a Free Early Access cutoff date before paid tickets apply.';
  }
  if (body.paidTicketPrice === undefined && body.price === undefined && ticketingMode !== 'free_then_paid') {
    return null;
  }

  const numPrice = parseFloat(paidTicketPrice);
  if (isNaN(numPrice) || numPrice <= 0) {
    return 'Ticket price must be a valid amount greater than 0.';
  }

  // Admins are exempt
  if (['super_admin', 'admin', 'sub_admin', 'subadmin'].includes(userRole)) {
    return null;
  }

  const user = await User.findById(userId);
  const orgId = callerOrg?._id || callerOrg || user?.organization;
  const sub = await Subscription.findOne({
    $or: [
      ...(orgId ? [{ organization: orgId }] : []),
      { user: userId }
    ],
    status: 'active'
  }).sort({ createdAt: -1 });

  const rawPlan = (sub?.plan || user?.plan || 'free').toLowerCase();
  const isPlanActive = sub ? sub.status === 'active' : !!user?.isPlanActive;
  const isPaidTier = isPlanActive && ['starter', 'enterprise', 'growth'].includes(rawPlan);

  if (!isPaidTier && (numPrice < 1 || numPrice > 10)) {
    return 'Free plan organizers can set token ticket price between ₹1 and ₹10 only. Upgrade to Starter or Enterprise plan to set custom ticket prices.';
  }

  return null;
}

/**
 * Helper: Auto-create or update ticket tiers for an event
 * based on ticketingMode ('free' | 'paid' | 'free_then_paid') and pricing fields.
 */
async function syncDefaultTicketTier(eventId, body) {
  await syncDefaultTicketTierForEvent(Ticket, eventId, body);
}

// ==========================================
// PUBLIC WORDPRESS / FRONTEND CONSUMPTION APIS
// ==========================================

// Get events list with pagination, search, sorting and filtering
router.get('/', wordpressLimiter, async (req, res, next) => {
  try {
    const {
      search,
      category,
      city,
      country,
      state,
      venue,
      dateFrom,
      dateTo,
      eventType,
      freeOnly,
      page,
      limit,
      sort,
      organizerId,
      status,
      all,
      upcoming,
      slugs
    } = req.query;
    
    const filters = {
      search,
      category,
      city,
      country,
      state,
      venue,
      dateFrom,
      dateTo,
      eventType,
      freeOnly,
      organizerId,
      status,
      all,
      upcoming,
      slugs
    };
    
    // Default options (nearest upcoming date events first)
    let parsedSort = { startDate: 1 };
    if (sort) {
      if (typeof sort === 'string') {
        if (sort.startsWith('{')) {
          try { parsedSort = JSON.parse(sort); } catch (_) { parsedSort = { startDate: 1 }; }
        } else if (sort.startsWith('-')) {
          parsedSort = { [sort.slice(1)]: -1 };
        } else if (sort.includes(':')) {
          const [field, dir] = sort.split(':');
          parsedSort = { [field]: dir === 'desc' || dir === '-1' ? -1 : 1 };
        } else {
          parsedSort = { [sort]: 1 };
        }
      } else {
        parsedSort = sort;
      }
    }

    const isAdminReq = isRequestFromAdmin(req);
    const requestedLimit = parseInt(limit, 10) || 50;
    const maxAllowedLimit = isAdminReq ? 500 : 200;

    const options = {
      page: parseInt(page, 10) || 1,
      limit: Math.min(Math.max(1, requestedLimit), maxAllowedLimit),
      sort: parsedSort,
      select: isAdminReq ? '' : '-schedules -faqsList -sponsorsList -claimRequests',
      lean: true,
      populate: isAdminReq ? 'organizer' : { path: 'organizer', select: 'name logo website contact.email' }
    };

    const data = await EventService.queryEvents(filters, options);
    const keepOrgPrivateDetails = Boolean(organizerId) || isRequestFromAdmin(req);
    if (data && Array.isArray(data.docs)) {
      data.docs = data.docs.map((rawDoc) => {
        const plain = typeof rawDoc?.toObject === 'function' ? rawDoc.toObject() : { ...rawDoc };
        const resolvedBanner = WordPressDirectorySyncService.resolveEventBanner(plain);
        plain.banner = resolvedBanner;
        plain.isRealImage = Boolean(resolvedBanner);
        plain.showOrganizerDetails = Boolean(plain.showOrganizerDetails);
        return keepOrgPrivateDetails ? plain : sanitizePublicOrganizerFields(plain);
      });
    }
    res.status(200).json({ success: true, data });
  } catch (error) {
    next(error);
  }
});

// Distinct list of categories
router.get('/categories', wordpressLimiter, async (req, res, next) => {
  try {
    const categories = await EventService.getCategories();
    res.status(200).json({ success: true, categories });
  } catch (error) {
    next(error);
  }
});

// Distinct list of cities
router.get('/cities', wordpressLimiter, async (req, res, next) => {
  try {
    const cities = await EventService.getCities();
    res.status(200).json({ success: true, cities });
  } catch (error) {
    next(error);
  }
});

// Distinct list of countries
router.get('/countries', wordpressLimiter, async (req, res, next) => {
  try {
    const countries = await EventService.getCountries();
    res.status(200).json({ success: true, countries });
  } catch (error) {
    next(error);
  }
});

// Distinct city/state/country combinations for cascading location filters
router.get('/locations', wordpressLimiter, async (req, res, next) => {
  try {
    const locations = await EventService.getLocations();
    res.status(200).json({ success: true, locations });
  } catch (error) {
    next(error);
  }
});

// Distinct list of organizers with event counts
router.get('/organizers', wordpressLimiter, async (req, res, next) => {
  try {
    const organizers = await EventService.getOrganizers();
    res.status(200).json({ success: true, organizers });
  } catch (error) {
    next(error);
  }
});

// Distinct list of venues with total and upcoming event counts
router.get('/venues', wordpressLimiter, async (req, res, next) => {
  try {
    const venues = await EventService.getVenues();
    res.status(200).json({ success: true, venues });
  } catch (error) {
    next(error);
  }
});

// ==========================================
// RECOMMENDATION ENGINE ENDPOINTS
// ==========================================

// Get personalized or criteria-based event recommendations
router.get('/recommendations', async (req, res, next) => {
  try {
    const { location, interests, lat, lng, exclude, limit, timeframe } = req.query;

    let userId = null;
    const authHeader = req.headers.authorization;
    if (authHeader && authHeader.startsWith('Bearer ')) {
      const decoded = verifyAccessToken(authHeader.split(' ')[1]);
      if (decoded?.id) userId = decoded.id;
    }

    const result = await RecommendationService.getRecommendations({
      location,
      interests,
      lat,
      lng,
      userId,
      excludeEventId: exclude,
      limit: parseInt(limit, 10) || 10,
      timeframe: timeframe || 'upcoming'
    });

    res.status(200).json(result);
  } catch (error) {
    next(error);
  }
});

// Metadata endpoint for recommendation filters (cities, categories, curated interest sectors)
router.get('/recommendations/meta', async (req, res, next) => {
  try {
    const meta = await RecommendationService.getRecommendationMeta();
    res.status(200).json(meta);
  } catch (error) {
    next(error);
  }
});

// Save user recommendation preferences (cities & interests)
router.post('/recommendations/preferences', protect, async (req, res, next) => {
  try {
    const { interests, preferredLocations } = req.body;
    const updated = await RecommendationService.saveUserPreferences(req.user._id, {
      interests,
      preferredLocations
    });
    res.status(200).json({ success: true, message: 'Recommendation preferences updated', data: updated });
  } catch (error) {
    next(error);
  }
});

// ==========================================
// LOCATION MARKET FEASIBILITY & EVENT PRESENCE INTELLIGENCE
// ==========================================

// @desc    Get comprehensive location feasibility, buyer interest, and competitor event presence report
// @route   GET /api/events/market-feasibility
router.get('/market-feasibility', async (req, res, next) => {
  try {
    const { city = 'Delhi', category = '' } = req.query;

    let user = null;
    const authHeader = req.headers.authorization;
    if (authHeader && authHeader.startsWith('Bearer ')) {
      const decoded = verifyAccessToken(authHeader.split(' ')[1]);
      if (decoded?.id) {
        user = await User.findById(decoded.id)
          .select('name email role plan planStatus isPlanActive hasUnlockedLocationResearch unlockedResearchLocations')
          .lean();
      }
    }

    const report = await LocationFeasibilityService.analyzeLocation({
      city: String(city),
      category: String(category || ''),
      user
    });

    res.status(200).json({ success: true, data: report });
  } catch (error) {
    next(error);
  }
});

// List of deleted organizers (excluded from aggregations)
router.get('/deleted-organizers', async (req, res, next) => {
  try {
    const deleted = await DeletedOrganizer.find().lean();
    res.status(200).json({
      success: true,
      data: (deleted || []).map(d => ({ name: d.name, slugId: d.slugId }))
    });
  } catch (error) {
    next(error);
  }
});

let deletedEventsCache = { ts: 0, data: null };

// List of deleted events (excluded from aggregations and frontend listings)
router.get('/deleted-events', async (req, res, next) => {
  try {
    const now = Date.now();
    if (deletedEventsCache.data && now - deletedEventsCache.ts < 60 * 1000) {
      return res.status(200).json({ success: true, data: deletedEventsCache.data });
    }
    const deleted = await DeletedEvent.find().lean();
    const mapped = (deleted || []).map(d => ({
      eventId: d.eventId,
      slug: d.slug,
      title: d.title,
      wpPostId: d.wpPostId
    }));
    deletedEventsCache = { ts: now, data: mapped };
    res.status(200).json({
      success: true,
      data: mapped
    });
  } catch (error) {
    next(error);
  }
});

// Unified exhibitions directory endpoint (aggregates all live WordPress and platform events)
router.get('/directory', async (req, res, next) => {
  try {
    const forceRefresh = req.query.refresh === 'true' || !!req.query.t;
    const data = await getAggregatedOrganizers(forceRefresh);
    res.status(200).json({
      success: true,
      data
    });
  } catch (error) {
    next(error);
  }
});

// High-speed unified events directory endpoint (served directly from indexed MongoDB)
router.get('/all-directory', async (req, res, next) => {
  try {
    const forceRefresh = req.query.refresh === 'true' || !!req.query.t;
    const allEvents = await WordPressDirectorySyncService.getFastStoredEvents({ forceRefresh });
    const parsedLimit = parseInt(req.query.limit, 10);
    const sliced =
      Number.isFinite(parsedLimit) && parsedLimit > 0 && parsedLimit < allEvents.length
        ? allEvents.slice(0, parsedLimit)
        : allEvents;
    const isSitemapFields = String(req.query.fields || '').toLowerCase() === 'sitemap';
    const events = isSitemapFields
      ? sliced.map((ev) => ({
          slug: ev.slug,
          updatedAt: ev.updatedAt,
          createdAt: ev.createdAt,
          startDate: ev.startDate,
          endDate: ev.endDate,
          status: ev.status
        }))
      : sliced;
    res.status(200).json({
      success: true,
      count: events.length,
      total: allEvents.length,
      source: 'mongodb_atlas',
      events
    });
  } catch (error) {
    next(error);
  }
});

// Trigger immediate background sync of WordPress events into MongoDB
router.post('/sync-wordpress', async (req, res, next) => {
  try {
    const result = await WordPressDirectorySyncService.syncWordPressEventsToMongoDB({ force: true });
    RecommendationService.invalidateCache();
    res.status(200).json(result);
  } catch (error) {
    next(error);
  }
});

// Sync or persist a verified real WordPress event image into MongoDB + all caches
router.post('/sync-image', async (req, res, next) => {
  try {
    const { slug, wpPostId, eventId, title, imageUrl } = req.body || {};
    const cleanSlug = String(slug || '').toLowerCase().trim();
    if (!cleanSlug && !wpPostId && !eventId) {
      return res.status(400).json({ success: false, error: 'Event slug or ID is required' });
    }

    let persistedUrl = '';
    if (imageUrl && typeof imageUrl === 'string') {
      persistedUrl = await WordPressDirectorySyncService.persistResolvedEventImage({
        slug: cleanSlug,
        wpPostId,
        eventId,
        title,
        imageUrl
      });
    }
    if (!persistedUrl && cleanSlug) {
      persistedUrl = await WordPressDirectorySyncService.syncSingleEventImageFromWordPress({
        slug: cleanSlug,
        wpPostId,
        eventId,
        title
      });
    }

    if (persistedUrl) {
      RecommendationService.invalidateCache();
      return res.status(200).json({
        success: true,
        image: persistedUrl,
        banner: persistedUrl
      });
    }

    return res.status(200).json({
      success: false,
      image: '',
      message: 'No genuine WordPress featured image found for this event'
    });
  } catch (error) {
    next(error);
  }
});

// @desc    Calculate genuine real-time trending statistics from database activity
// @route   GET /api/events/trending-stats
// @access  Public
router.get('/trending-stats', async (req, res, next) => {
  try {
    // 1. Gather all events with genuine recorded activity in MongoDB
    const [leadEventIds, ticketEventIds, engagementEventIds] = await Promise.all([
      Lead.distinct('event'),
      Ticket.distinct('event'),
      EventEngagement.distinct('eventId')
    ]);

    const activeTrendingIdSet = new Set();
    leadEventIds.forEach((id) => id && activeTrendingIdSet.add(String(id)));
    ticketEventIds.forEach((id) => id && activeTrendingIdSet.add(String(id)));
    engagementEventIds.forEach((id) => id && activeTrendingIdSet.add(String(id)));

    const validObjectIds = Array.from(activeTrendingIdSet)
      .filter((id) => mongoose.isValidObjectId(id))
      .map((id) => new mongoose.Types.ObjectId(id));

    // 2. Count active, non-cancelled events in MongoDB matching genuine activity
    const [verifiedTrendingCount, totalNonCancelledCount, totalLeads, totalTickets, totalEngagements] = await Promise.all([
      Event.countDocuments({ _id: { $in: validObjectIds }, status: { $ne: 'cancelled' } }),
      Event.countDocuments({ status: { $ne: 'cancelled' } }),
      Lead.countDocuments(),
      Ticket.countDocuments(),
      EventEngagement.countDocuments()
    ]);

    const totalGenuineInteractions = totalLeads + totalTickets + totalEngagements;

    return res.status(200).json({
      success: true,
      trendingCount: verifiedTrendingCount,
      totalShows: totalNonCancelledCount,
      totalInteractions: totalGenuineInteractions,
      breakdown: {
        eventsWithLeads: leadEventIds.length,
        eventsWithTickets: ticketEventIds.length,
        eventsWithEngagements: engagementEventIds.length
      },
      updatedAt: new Date().toISOString()
    });
  } catch (error) {
    next(error);
  }
});

// Featured events
router.get('/featured-events', wordpressLimiter, async (req, res, next) => {
  try {
    const limit = parseInt(req.query.limit, 10) || 5;
    const events = await EventService.getFeaturedEvents(limit);
    res.status(200).json({ success: true, events });
  } catch (error) {
    next(error);
  }
});

// Upcoming events
router.get('/upcoming-events', wordpressLimiter, async (req, res, next) => {
  try {
    const limit = parseInt(req.query.limit, 10) || 5;
    const events = await EventService.getUpcomingEvents(limit);
    res.status(200).json({ success: true, events });
  } catch (error) {
    next(error);
  }
});

// Check if event title already exists across MongoDB and live WordPress directory
router.get('/check-duplicate', async (req, res, next) => {
  try {
    const { title, excludeId } = req.query;
    if (!title || !title.trim()) {
      return res.status(200).json({
        success: true,
        isDuplicate: false,
        existingEvent: null,
        similarEvents: []
      });
    }

    const cleanTitle = title.trim();
    const queryNorm = normalizeTitle(cleanTitle);
    const escapedTitle = cleanTitle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

    // 1. Exclude permanently deleted events (strictly by slug / eventId / wpPostId, never by title)
    let deletedSlugs = new Set();
    let deletedIds = new Set();
    try {
      const deleted = await DeletedEvent.find().select('slug eventId wpPostId').lean();
      deleted.forEach(d => {
        if (d.slug) deletedSlugs.add(d.slug.toLowerCase().trim());
        if (d.eventId) deletedIds.add(String(d.eventId).toLowerCase().trim());
        if (d.wpPostId) deletedIds.add(String(d.wpPostId).toLowerCase().trim());
      });
    } catch {}

    // Look up the event being excluded to also exclude its WordPress mirror
    let excludedEvent = null;
    if (excludeId && mongoose.isValidObjectId(excludeId)) {
      try {
        excludedEvent = await Event.findById(excludeId).select('title slug wpPostId').lean();
      } catch (err) {
        console.warn('Error fetching excluded event for duplicate check:', err);
      }
    }

    // 2. Query MongoDB Event collection
    const exactQuery = {
      title: { $regex: new RegExp(`^${escapedTitle}$`, 'i') }
    };
    if (excludeId && mongoose.isValidObjectId(excludeId)) {
      exactQuery._id = { $ne: new mongoose.Types.ObjectId(excludeId) };
    }

    let exactMatch = await Event.findOne(exactQuery)
      .populate('organizer', 'name logo website email')
      .lean();

    if (
      exactMatch &&
      (deletedSlugs.has(String(exactMatch.slug || '').toLowerCase().trim()) ||
        deletedIds.has(String(exactMatch._id || '').toLowerCase().trim()))
    ) {
      exactMatch = null;
    }

    if (exactMatch) {
      return res.status(200).json({
        success: true,
        isDuplicate: true,
        existingEvent: {
          _id: exactMatch._id,
          title: exactMatch.title,
          slug: exactMatch.slug,
          city: exactMatch.city,
          venue: exactMatch.venue,
          startDate: exactMatch.startDate,
          endDate: exactMatch.endDate,
          status: exactMatch.status,
          banner: exactMatch.banner,
          organizer: exactMatch.organizer,
          orgName: exactMatch.orgName || exactMatch.organizer?.name || 'VisitExpo Organizer',
          isClaimed: exactMatch.isClaimed,
          source: 'platform'
        },
        similarEvents: []
      });
    }

    // 3. Query Live WordPress Directory (2000+ events including Impressions Expo)
    const wpDocs = await fetchLiveWpDirectoryEvents();
    if (Array.isArray(wpDocs) && wpDocs.length > 0) {
      const wpExact = wpDocs.find(doc => {
        if (deletedSlugs.has(String(doc.slug || '').toLowerCase().trim()) || deletedIds.has(String(doc.id || '').toLowerCase().trim())) {
          return false;
        }
        if (excludeId) {
          if (
            String(doc._id || '') === String(excludeId) ||
            String(doc.id || '') === String(excludeId) ||
            doc.slug === String(excludeId)
          ) {
            return false;
          }
          if (excludedEvent) {
            if (excludedEvent.wpPostId && String(doc.id) === String(excludedEvent.wpPostId)) {
              return false;
            }
            if (excludedEvent.slug && (doc.slug || '').toLowerCase().trim() === excludedEvent.slug.toLowerCase().trim()) {
              return false;
            }
            if (excludedEvent.title && normalizeTitle(doc.title) === normalizeTitle(excludedEvent.title)) {
              return false;
            }
          }
        }
        const docNorm = normalizeTitle(doc.title);
        const docSlug = (doc.slug || '').toLowerCase().trim();
        const generatedSlug = cleanTitle.toLowerCase().trim().replace(/[^a-z0-9]+/g, '-');
        
        return docNorm === queryNorm || docSlug === generatedSlug || doc.title.toLowerCase().trim() === cleanTitle.toLowerCase();
      });

      if (wpExact) {
        return res.status(200).json({
          success: true,
          isDuplicate: true,
          existingEvent: {
            _id: String(wpExact.id || wpExact._id),
            title: wpExact.title,
            slug: wpExact.slug,
            city: wpExact.city || 'India',
            venue: wpExact.venue || 'Exhibition Center',
            startDate: wpExact.startDate,
            endDate: wpExact.endDate,
            status: 'published',
            banner: wpExact.banner || null,
            organizer: null,
            orgName: 'VisitExpo Live Directory',
            isClaimed: false,
            source: 'wordpress'
          },
          similarEvents: []
        });
      }
    }

    // 4. Find Similar Events (partial matches from MongoDB and WordPress)
    let similarEvents = [];
    if (cleanTitle.length >= 3) {
      const similarQuery = {
        title: { $regex: escapedTitle, $options: 'i' }
      };
      if (excludeId && mongoose.isValidObjectId(excludeId)) {
        similarQuery._id = { $ne: new mongoose.Types.ObjectId(excludeId) };
      }

      const matches = await Event.find(similarQuery)
        .select('title slug city venue startDate endDate status banner orgName isClaimed')
        .limit(3)
        .lean();

      similarEvents = (matches || []).filter(
        m => !deletedSlugs.has(String(m.slug || '').toLowerCase().trim()) && !deletedIds.has(String(m._id || '').toLowerCase().trim())
      );

      if (similarEvents.length < 3 && Array.isArray(wpDocs)) {
        const lowerClean = cleanTitle.toLowerCase();
        const wpMatches = wpDocs.filter(d => {
          if (deletedSlugs.has(String(d.slug || '').toLowerCase().trim()) || deletedIds.has(String(d.id || '').toLowerCase().trim())) {
            return false;
          }
          if (excludeId) {
            if (
              String(d._id || '') === String(excludeId) ||
              String(d.id || '') === String(excludeId) ||
              d.slug === String(excludeId)
            ) {
              return false;
            }
            if (excludedEvent) {
              if (excludedEvent.wpPostId && String(d.id) === String(excludedEvent.wpPostId)) {
                return false;
              }
              if (excludedEvent.slug && (d.slug || '').toLowerCase().trim() === excludedEvent.slug.toLowerCase().trim()) {
                return false;
              }
              if (excludedEvent.title && normalizeTitle(d.title) === normalizeTitle(excludedEvent.title)) {
                return false;
              }
            }
          }
          return (
            d.title.toLowerCase().includes(lowerClean) &&
            !similarEvents.some(se => normalizeTitle(se.title) === normalizeTitle(d.title))
          );
        }).slice(0, 3 - similarEvents.length);

        similarEvents = [...similarEvents, ...wpMatches];
      }
    }

    return res.status(200).json({
      success: true,
      isDuplicate: false,
      existingEvent: null,
      similarEvents
    });
  } catch (error) {
    next(error);
  }
});

// Generate B2B event description & SEO meta description via server-side Gemini API (keeps API key private)
router.post('/generate-description', protect, async (req, res) => {
  const title = String(req.body?.title || '').trim();
  const category = String(req.body?.category || '').trim();
  const industry = String(req.body?.industry || '').trim();
  const city = String(req.body?.city || '').trim();
  const venueName = String(req.body?.venueName || '').trim();

  if (!title) {
    return res.status(400).json({
      success: false,
      error: 'Event title is required to generate an AI description.'
    });
  }

  const buildFallback = () => {
    const safeCat = category || 'Trade & Industry';
    const safeCity = city || 'New Delhi';
    return {
      description: `${title} is the premier international B2B gathering for **${safeCat}** pioneers, industry leaders, and enterprise buyers in ${safeCity}.\n\n## Key Expo Highlights\n• **150+ Interactive Exhibitor Stalls**: Explore cutting-edge product launches and live tech demos.\n• **C-Suite Keynotes & Panels**: Gain actionable strategic insights from 40+ global keynote speakers.\n• **High-Impact Networking Lounges**: Connect with pre-qualified buyers and strategic venture partners.\n\n## Who Should Attend\nDelegates, procurement directors, technology vendors, and enterprise investors looking to accelerate commercial growth and discover new supplier networks.\n\n> "Join over 5,000+ registered delegates driving the future of global trade and industrial transformation in ${safeCity}."`,
      metaDescription: `Join ${title} in ${safeCity}. The premier B2B ${safeCat} expo featuring live demos, networking, and industry keynotes.`.slice(0, 155)
    };
  };

  try {
    const apiKey = String(process.env.GEMINI_API_KEY || '').trim();
    if (!apiKey) {
      return res.status(200).json({
        success: true,
        source: 'fallback',
        data: buildFallback()
      });
    }

    const model = String(process.env.GEMINI_MODEL || 'gemini-2.5-flash').trim();
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;

    const prompt = `You are a professional B2B copywriter for the international trade show and exhibition platform VisitExpo.
Given the following event details:
- Title: "${title}"
- Category: "${category}"
- Industry: "${industry}"
- City: "${city}"
- Venue: "${venueName}"

Generate a compelling, professional B2B description for this event.
IMPORTANT FORMATTING RULES:
1. Do NOT include the event title as a heading (# Title) at the start; the title is already displayed in the hero banner.
2. Structure the description into clear, well-spaced paragraphs with clean section headings (e.g. ## About the Expo, ## Key Expo Highlights, ## Who Should Attend, ## Venue & Networking).
3. Use bullet points (• ) for key highlights, exhibitor benefits, or conference tracks.
4. Use clean bold text (**key term**) sparingly for emphasis. Do not leave trailing or dangling asterisks or unclosed markdown symbols.
5. Provide a short SEO meta description (under 150 characters).

Return the result strictly as a JSON object with the following keys:
{
  "description": "The detailed B2B description",
  "metaDescription": "The short SEO meta description (under 150 characters)"
}
Do not return any markdown code block wrapper around the JSON object. Just return raw JSON.`;

    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [{ parts: [{ text: prompt }] }]
      }),
      signal: AbortSignal.timeout(20000)
    });

    if (!response.ok) {
      throw new Error(`Gemini API responded with status ${response.status}`);
    }

    const resData = await response.json();
    const textResponse = resData?.candidates?.[0]?.content?.parts?.[0]?.text;
    if (!textResponse) {
      throw new Error('No content returned from Gemini');
    }

    const cleaned = textResponse.replace(/```json/gi, '').replace(/```/g, '').trim();
    const aiData = JSON.parse(cleaned);

    return res.status(200).json({
      success: true,
      source: 'gemini',
      data: {
        description: String(aiData.description || '').trim() || buildFallback().description,
        metaDescription: String(aiData.metaDescription || '').trim() || buildFallback().metaDescription
      }
    });
  } catch (err) {
    console.warn('[Events] Server-side Gemini description generation fallback:', err.message);
    return res.status(200).json({
      success: true,
      source: 'fallback',
      data: buildFallback()
    });
  }
});

// Get single event by slug
router.get('/:slug', wordpressLimiter, async (req, res, next) => {
  try {
    const eventDoc = await EventService.getEventBySlug(req.params.slug);
    const event = typeof eventDoc?.toObject === 'function' ? eventDoc.toObject() : { ...eventDoc };
    const callerIsAdmin = isRequestFromAdmin(req);

    // Block unapproved / draft / cancelled events on public frontend until Admin approves & publishes them
    if (!callerIsAdmin && String(event.status || '').toLowerCase() !== 'published') {
      return res.status(404).json({
        success: false,
        unapproved: true,
        error: 'This event is awaiting admin approval and is not publicly available yet.'
      });
    }

    let resolvedBanner = WordPressDirectorySyncService.resolveEventBanner(event);
    if (!resolvedBanner && event.slug) {
      // Never block GET /api/events/:slug waiting 3.5s on external WordPress calls;
      // trigger deduplicated, cooldown-guarded background resolution instead.
      void WordPressDirectorySyncService.syncSingleEventImageFromWordPress({
        slug: event.slug,
        wpPostId: event.wpPostId,
        eventId: event._id,
        title: event.title
      })
        .then((liveSynced) => {
          if (liveSynced) RecommendationService.invalidateCache();
        })
        .catch(() => {});
    }
    event.banner = resolvedBanner;
    event.isRealImage = Boolean(resolvedBanner);
    event.showOrganizerDetails = Boolean(event.showOrganizerDetails);
    const publicEvent = callerIsAdmin ? event : sanitizePublicOrganizerFields(event);
    res.status(200).json({ success: true, event: publicEvent, data: publicEvent });
  } catch (error) {
    next(error);
  }
});

/**
 * Helper to find event by either its MongoDB _id or URL slug
 */
async function findEventBySlugOrId(identifier) {
  if (mongoose.isValidObjectId(identifier)) {
    const byId = await Event.findById(identifier);
    if (byId) return byId;
  }
  return await Event.findOne({ slug: identifier });
}

// ==========================================
// VIRTUAL & HYBRID EVENT SUPPORT APIS
// ==========================================

// 1. Get complete Virtual Hub payload for an event (livestream, sessions, booths, stats)
router.get('/:slug/virtual-hub', async (req, res, next) => {
  try {
    const { slug } = req.params;
    const event = await findEventBySlugOrId(slug);
    if (!event) {
      return res.status(404).json({ success: false, error: 'Event not found' });
    }

    // Fetch associated sessions
    let sessions = await Session.find({ event: event._id }).sort({ startTime: 1 }).lean();

    // Default mock virtual booths if none exist yet for demonstration
    let virtualBooths = (event.virtualBooths && event.virtualBooths.length > 0)
      ? event.virtualBooths
      : [
          {
            exhibitorName: 'Apex Robotics & Industrial Automation',
            boothNumber: 'VB-101',
            logo: 'https://images.unsplash.com/photo-1581092160607-ee22621dd758?w=200&q=80',
            banner: 'https://images.unsplash.com/photo-1581091226825-a6a2a5aee158?w=1200&q=80',
            tagline: 'Next-Gen Autonomous Mobile Robots & Industrial Cobots',
            description: 'Apex Robotics is a global pioneer in automated guided vehicles, collaborative robotics, and AI-driven precision manufacturing solutions.',
            videoUrl: 'https://www.youtube.com/embed/dQw4w9WgXcQ',
            website: 'https://apexrobotics.example.com',
            contactEmail: 'booth@apexrobotics.example.com',
            contactPhone: '+1 (555) 382-9901',
            liveChatEnabled: true,
            products: [
              {
                name: 'Apex-Titan 500 Autonomous Pallet Mover',
                description: 'Heavy payload AMR featuring LiDAR SLAM navigation, 500kg lifting capacity, and 12-hour continuous battery life.',
                price: '$24,500',
                category: 'AMR & Material Handling',
                image: 'https://images.unsplash.com/photo-1485827404703-89b55fcc595e?w=600&q=80',
                brochureUrl: 'https://example.com/spec-sheet-titan500.pdf'
              },
              {
                name: 'Synapse-7 Collaborative Robot Arm',
                description: '6-axis precision cobot with integrated force torque sensing, 0.02mm repeatability, and intuitive drag-to-teach programming.',
                price: '$18,900',
                category: 'Cobots',
                image: 'https://images.unsplash.com/photo-1563770660941-20978e870e26?w=600&q=80',
                brochureUrl: 'https://example.com/spec-sheet-synapse7.pdf'
              },
              {
                name: 'OmniVision 3D Vision Quality Inspector',
                description: 'High-speed AI computer vision scanner detecting microscopic surface defects down to 5 microns in real-time conveyor flow.',
                price: '$9,200',
                category: 'Quality Inspection',
                image: 'https://images.unsplash.com/photo-1518770660439-4636190af475?w=600&q=80',
                brochureUrl: 'https://example.com/spec-sheet-omnivision.pdf'
              }
            ],
            boothVisits: 142
          },
          {
            exhibitorName: 'GreenPower EV Charging Solutions',
            boothNumber: 'VB-102',
            logo: 'https://images.unsplash.com/photo-1563986768609-322da13575f3?w=200&q=80',
            banner: 'https://images.unsplash.com/photo-1558441719-8b489c63f732?w=1200&q=80',
            tagline: 'Ultra-Fast DC Fast Chargers & Smart Grid Energy Storage',
            description: 'Leading provider of turnkey commercial EV charging plazas, OCPP-compliant fleet charging management, and solar-coupled energy storage systems.',
            videoUrl: 'https://www.youtube.com/embed/ScMzIvxBSi4',
            website: 'https://greenpower.example.com',
            contactEmail: 'contact@greenpower.example.com',
            contactPhone: '+44 20 7946 0991',
            liveChatEnabled: true,
            products: [
              {
                name: 'HyperCharge 350kW Ultra-Fast DC Dispenser',
                description: 'Liquid-cooled dual-connector CCS2/CHAdeMO charging station capable of adding 300km range in under 12 minutes.',
                price: '$45,000',
                category: 'DC Fast Charging',
                image: 'https://images.unsplash.com/photo-1558441719-8b489c63f732?w=600&q=80',
                brochureUrl: 'https://example.com/hypercharge-brochure.pdf'
              },
              {
                name: 'FleetVolt Smart Energy Hub (1MWh BESS)',
                description: 'Modular containerized battery energy storage with dynamic peak shaving, grid backup, and solar integration.',
                price: '$180,000',
                category: 'Commercial Storage',
                image: 'https://images.unsplash.com/photo-1497435334941-8c899ee9e8e9?w=600&q=80',
                brochureUrl: 'https://example.com/fleetvolt-specs.pdf'
              }
            ],
            boothVisits: 98
          },
          {
            exhibitorName: 'CyberShield Cloud & Zero Trust Security',
            boothNumber: 'VB-103',
            logo: 'https://images.unsplash.com/photo-1550751827-4bd374c3f58b?w=200&q=80',
            banner: 'https://images.unsplash.com/photo-1526374965328-7f61d4dc18c5?w=1200&q=80',
            tagline: 'AI-Native SASE & Cloud Security Infrastructure',
            description: 'Protecting enterprise hybrid workforces with unified Zero Trust Network Access (ZTNA), cloud firewall, and automated incident response.',
            videoUrl: '',
            website: 'https://cybershield.example.com',
            contactEmail: 'info@cybershield.example.com',
            contactPhone: '+1 (800) 555-0199',
            liveChatEnabled: true,
            products: [
              {
                name: 'CyberShield SASE Gateway 4.0',
                description: 'All-in-one Zero Trust Cloud Gateway replacing legacy VPNs with granular contextual access and microsegmentation.',
                price: '$15 / user / mo',
                category: 'Cloud Security',
                image: 'https://images.unsplash.com/photo-1563986768494-4dee2763ff3f?w=600&q=80',
                brochureUrl: 'https://example.com/cybershield-sase.pdf'
              }
            ],
            boothVisits: 76
          }
        ];

    // Default virtual sessions if none populated yet
    if (!sessions || sessions.length === 0) {
      const baseDate = event.startDate ? new Date(event.startDate) : new Date();
      sessions = [
        {
          _id: 'session-demo-1',
          title: 'Opening Global Keynote: The Future of Hybrid Expos & AI Industry Trends',
          description: 'Visionary leadership address exploring how virtual immersion, digital twins, and AI-driven match-making are redefining global trade exhibitions.',
          speakers: [
            {
              name: 'Dr. Alistair Vance',
              designation: 'Chief Technology Strategist',
              company: 'Global Exhibition Alliance'
            },
            {
              name: 'Sunita Mehra',
              designation: 'VP of Digital Transformation',
              company: 'ExpoInnovate Worldwide'
            }
          ],
          startTime: new Date(baseDate.getTime() + 10 * 60 * 60 * 1000), // 10:00 AM
          endTime: new Date(baseDate.getTime() + 11 * 60 * 60 * 1000 + 30 * 60 * 1000), // 11:30 AM
          hallName: 'Virtual Main Stage / Hall A',
          sessionType: 'hybrid',
          streamProvider: 'zoom',
          streamUrl: 'https://zoom.us/j/82049182048',
          zoomMeetingId: '820 4918 2048',
          zoomPasscode: 'EXPO2026',
          timezone: 'Asia/Kolkata',
          isLiveNow: true,
          virtualAttendeesCount: 248
        },
        {
          _id: 'session-demo-2',
          title: 'Deep-Dive Panel: Sustainable Manufacturing, Clean Tech & Supply Chain Resilience',
          description: 'International panel discussion with industry pioneers sharing zero-carbon manufacturing blueprints and next-gen material innovations.',
          speakers: [
            {
              name: 'Elena Rostova',
              designation: 'Head of Circular Economy',
              company: 'Nordic Clean Industries'
            },
            {
              name: 'Karan Singhania',
              designation: 'Director of Green Energy Operations',
              company: 'Tata Renewables'
            }
          ],
          startTime: new Date(baseDate.getTime() + 14 * 60 * 60 * 1000), // 2:00 PM
          endTime: new Date(baseDate.getTime() + 15 * 60 * 60 * 1000 + 15 * 60 * 1000), // 3:15 PM
          hallName: 'Interactive Virtual Breakout Room B',
          sessionType: 'virtual',
          streamProvider: 'agora',
          agoraChannel: 'visitexpo-sustainability-panel',
          streamUrl: 'https://meet.jit.si/visitexpo-sustainability-panel',
          timezone: 'Asia/Kolkata',
          isLiveNow: false,
          virtualAttendeesCount: 164
        },
        {
          _id: 'session-demo-3',
          title: 'Live Product Showcase & Virtual Pitch Competition',
          description: 'Live interactive demonstrations by 6 shortlisted startups presenting breakthrough robotics, IoT hardware, and SaaS architectures.',
          speakers: [
            {
              name: 'Marcus Chen',
              designation: 'Managing Partner',
              company: 'Vanguard Hardware Ventures'
            }
          ],
          startTime: new Date(baseDate.getTime() + 16 * 60 * 60 * 1000), // 4:00 PM
          endTime: new Date(baseDate.getTime() + 17 * 60 * 60 * 1000 + 30 * 60 * 1000), // 5:30 PM
          hallName: 'Virtual Demo Amphitheatre',
          sessionType: 'virtual',
          streamProvider: 'youtube',
          streamUrl: 'https://www.youtube.com/embed/dQw4w9WgXcQ',
          timezone: 'Asia/Kolkata',
          isLiveNow: false,
          virtualAttendeesCount: 89
        }
      ];
    }

    res.status(200).json({
      success: true,
      data: {
        eventId: event._id,
        title: event.title,
        slug: event.slug,
        eventType: event.eventType || 'hybrid',
        livestream: event.livestream || {
          enabled: true,
          provider: 'youtube',
          streamUrl: 'https://www.youtube.com/embed/dQw4w9WgXcQ',
          status: 'live',
          liveViewerCount: 184
        },
        virtualAttendanceStats: event.virtualAttendanceStats || {
          totalVirtualVisitors: 312,
          liveStreamViews: 540,
          sessionAttendeesCount: 501,
          boothVisitsCount: 316
        },
        virtualBooths,
        virtualSessions: sessions,
        sessions
      }
    });
  } catch (error) {
    next(error);
  }
});

// 2. Track Virtual Attendance for Event Livestream / Hub
router.post('/:slug/virtual-attend', async (req, res, next) => {
  try {
    const { slug } = req.params;
    const { email, name, phone, company, designation, country, viewerTimezone } = req.body;

    const event = await findEventBySlugOrId(slug);
    if (!event) {
      return res.status(404).json({ success: false, error: 'Event not found' });
    }

    const cleanEmail = (email || '').toLowerCase().trim();
    const cleanName = (name || '').trim() || (cleanEmail ? cleanEmail.split('@')[0] : 'Virtual Attendee');
    const userTimezone = viewerTimezone || 'UTC';

    let visitor = null;
    if (cleanEmail) {
      visitor = await Visitor.findOne({ event: event._id, email: cleanEmail });
      if (visitor) {
        visitor.attendanceType = 'virtual';
        visitor.virtualJoinStatus = 'checked_in';
        visitor.virtualJoinTime = new Date();
        visitor.viewerTimezone = userTimezone;
        await ensureVisitorQrCode(visitor);
        await visitor.save();
      } else {
        visitor = await Visitor.create({
          name: cleanName,
          email: cleanEmail,
          phone: phone || '+1-000-0000',
          company: company || 'Virtual Participant',
          designation: designation || 'Trade Visitor',
          country: country || 'International',
          qrCode: createVisitorQrCode(),
          event: event._id,
          attendanceType: 'virtual',
          registrationStatus: 'confirmed',
          checkInStatus: 'not_checked_in',
          virtualJoinStatus: 'checked_in',
          virtualJoinTime: new Date(),
          viewerTimezone: userTimezone,
          notes: `Joined virtual livestream from ${userTimezone}`
        });

        // Also create lead in CRM
        try {
          await Lead.create({
            name: cleanName,
            email: cleanEmail,
            phone: phone || '',
            company: company || '',
            designation: designation || 'Trade Visitor',
            country: country || 'International',
            leadScore: 40,
            source: 'virtual_event',
            status: 'new',
            event: event._id,
            notes: `Captured from Virtual Livestream check-in (${userTimezone}).`,
            activityTimeline: [
              {
                type: 'note',
                content: `Checked into virtual livestream in timezone ${userTimezone}.`
              }
            ]
          });
        } catch (leadErr) {
          // ignore duplicate lead error
        }
      }
    }

    // Update Event virtual attendance statistics
    if (!event.virtualAttendanceStats) {
      event.virtualAttendanceStats = {
        totalVirtualVisitors: 0,
        liveStreamViews: 0,
        sessionAttendeesCount: 0,
        boothVisitsCount: 0
      };
    }
    event.virtualAttendanceStats.totalVirtualVisitors = (event.virtualAttendanceStats.totalVirtualVisitors || 0) + 1;
    event.virtualAttendanceStats.liveStreamViews = (event.virtualAttendanceStats.liveStreamViews || 0) + 1;
    await event.save();

    res.status(200).json({
      success: true,
      message: 'Virtual attendance tracked successfully',
      data: {
        checkedIn: true,
        stats: event.virtualAttendanceStats,
        visitor: visitor ? {
          id: visitor._id,
          name: visitor.name,
          email: visitor.email,
          virtualJoinTime: visitor.virtualJoinTime,
          viewerTimezone: visitor.viewerTimezone
        } : null
      },
      stats: event.virtualAttendanceStats,
      visitor: visitor
    });
  } catch (error) {
    next(error);
  }
});

// 3. Track Virtual Attendance for a Specific Session
router.post('/:slug/sessions/:sessionId/attend', async (req, res, next) => {
  try {
    const { slug, sessionId } = req.params;
    const { email, name, viewerTimezone } = req.body;

    const event = await findEventBySlugOrId(slug);
    if (!event) {
      return res.status(404).json({ success: false, error: 'Event not found' });
    }

    let session = null;
    if (mongoose.isValidObjectId(sessionId)) {
      session = await Session.findById(sessionId);
    }

    const cleanEmail = (email || '').toLowerCase().trim();
    const cleanName = (name || '').trim() || (cleanEmail ? cleanEmail.split('@')[0] : 'Session Attendee');
    const userTimezone = viewerTimezone || 'UTC';

    if (session) {
      session.virtualAttendeesCount = (session.virtualAttendeesCount || 0) + 1;
      session.virtualAttendees.push({
        name: cleanName,
        email: cleanEmail,
        joinedAt: new Date(),
        viewerTimezone: userTimezone
      });
      await session.save();
    }

    // If visitor exists or clean email provided, link to visitor record
    if (cleanEmail) {
      let visitor = await Visitor.findOne({ event: event._id, email: cleanEmail });
      if (!visitor) {
        visitor = await Visitor.create({
          name: cleanName,
          email: cleanEmail,
          phone: '+1-000-0000',
          company: 'Virtual Participant',
          designation: 'Session Attendee',
          country: 'International',
          qrCode: createVisitorQrCode(),
          event: event._id,
          attendanceType: 'virtual',
          virtualJoinStatus: 'checked_in',
          virtualJoinTime: new Date(),
          viewerTimezone: userTimezone
        });
      }
      visitor.virtualSessionsAttended.push({
        sessionId: session ? session._id : null,
        sessionTitle: session ? session.title : (req.body.sessionTitle || 'Virtual Session'),
        joinedAt: new Date(),
        viewerTimezone: userTimezone
      });
      await ensureVisitorQrCode(visitor);
      await visitor.save();
    }

    // Update event virtual attendance stats
    if (!event.virtualAttendanceStats) {
      event.virtualAttendanceStats = {
        totalVirtualVisitors: 0,
        liveStreamViews: 0,
        sessionAttendeesCount: 0,
        boothVisitsCount: 0
      };
    }
    event.virtualAttendanceStats.sessionAttendeesCount = (event.virtualAttendanceStats.sessionAttendeesCount || 0) + 1;
    await event.save();

    res.status(200).json({
      success: true,
      message: 'Session attendance tracked successfully',
      virtualAttendeesCount: session ? session.virtualAttendeesCount : 1
    });
  } catch (error) {
    next(error);
  }
});

// 4. Track Virtual Booth Visit
router.post('/:slug/booths/:boothIndex/visit', async (req, res, next) => {
  try {
    const { slug, boothIndex } = req.params;
    const { email, boothNumber, boothName } = req.body;

    const event = await findEventBySlugOrId(slug);
    if (!event) {
      return res.status(404).json({ success: false, error: 'Event not found' });
    }

    const idx = parseInt(boothIndex, 10);
    if (event.virtualBooths && event.virtualBooths[idx]) {
      event.virtualBooths[idx].boothVisits = (event.virtualBooths[idx].boothVisits || 0) + 1;
    }

    if (!event.virtualAttendanceStats) {
      event.virtualAttendanceStats = {
        totalVirtualVisitors: 0,
        liveStreamViews: 0,
        sessionAttendeesCount: 0,
        boothVisitsCount: 0
      };
    }
    event.virtualAttendanceStats.boothVisitsCount = (event.virtualAttendanceStats.boothVisitsCount || 0) + 1;
    await event.save();

    if (email) {
      const visitor = await Visitor.findOne({ event: event._id, email: email.toLowerCase().trim() });
      if (visitor) {
        visitor.boothsVisited.push({
          boothNumber: boothNumber || `B-${idx + 1}`,
          boothName: boothName || event.virtualBooths?.[idx]?.exhibitorName || 'Virtual Booth',
          visitedAt: new Date()
        });
        await visitor.save();
      }
    }

    res.status(200).json({
      success: true,
      boothVisits: event.virtualBooths?.[idx]?.boothVisits || 1,
      totalBoothVisits: event.virtualAttendanceStats.boothVisitsCount
    });
  } catch (error) {
    next(error);
  }
});

// 5. Send Direct Message / Inquiry to a Virtual Booth Exhibitor
router.post('/:slug/virtual-booth-message', async (req, res, next) => {
  try {
    const { slug } = req.params;
    const { boothNumber, senderName, senderEmail, senderPhone, senderCompany, message } = req.body;

    const event = await findEventBySlugOrId(slug);
    if (!event) {
      return res.status(404).json({ success: false, error: 'Event not found' });
    }

    if (!message || !message.trim()) {
      return res.status(400).json({ success: false, error: 'Message cannot be empty' });
    }

    // Capture as lead
    try {
      await Lead.create({
        name: senderName || 'Virtual Booth Inquirer',
        email: senderEmail || 'visitor@visitexpo.in',
        phone: senderPhone || '+1-000-0000',
        company: senderCompany || '',
        source: 'virtual_booth_chat',
        status: 'new',
        event: event._id,
        notes: `Booth: ${boothNumber || 'General'}. Inquiry: ${message.trim()}`
      });
    } catch (err) {
      // ignore duplicate or non-critical error
    }

    res.status(200).json({
      success: true,
      message: 'Message delivered to booth representative successfully'
    });
  } catch (error) {
    next(error);
  }
});

// 6. Check Chat Status for Event Organizer
router.get('/:slug/chat/status', async (req, res, next) => {
  try {
    const { slug } = req.params;
    const event = await findEventBySlugOrId(slug);
    if (!event) {
      return res.status(404).json({ success: false, error: 'Event not found' });
    }

    const chatEnabled = event.chatEnabled !== false && event.chatSettings?.enabled !== false;

    res.status(200).json({
      success: true,
      chatEnabled,
      organizer: event.claimedBy || event.organizer || null,
      message: chatEnabled ? 'Chat is enabled' : 'Chat is disabled by organizer'
    });
  } catch (error) {
    next(error);
  }
});

// ==========================================
// ORGANIZER PRIVATE MANAGEMENT APIS
// ==========================================

// Create a new event
router.post('/', protect, authorize('super_admin', 'sub_admin', 'admin', 'organizer', 'event_manager'), async (req, res, next) => {
  try {
    const isAdminActor = ['super_admin', 'sub_admin', 'subadmin', 'admin'].includes(String(req.user.role || '').toLowerCase());
    if (!isAdminActor && !req.user.organization) {
      return res.status(400).json({ success: false, error: 'User does not belong to any organization' });
    }

    const priceError = await validateTicketPriceForPlan(req.user.id, req.user.role, req.user.organization, req.body);
    if (priceError) {
      return res.status(400).json({ success: false, error: priceError });
    }

    const normalizedPayload =
      req.body.ticketingMode !== undefined ||
      req.body.isFreeEvent !== undefined ||
      req.body.paidTicketPrice !== undefined
        ? { ...req.body, ...normalizeTicketingFields(req.body) }
        : { ...req.body };

    // Non-admin organizer submissions ALWAYS enter as 'draft' for Admin Moderation approval
    if (!isAdminActor) {
      normalizedPayload.status = 'draft';
    } else if (!normalizedPayload.status) {
      normalizedPayload.status = 'published';
    }

    const event = await EventService.createEvent(normalizedPayload, req.user.organization, req.user.id);

    // Auto-create default ticket tier if ticketing data is provided
    await syncDefaultTicketTier(event._id, normalizedPayload);

    // Only sync to WordPress and notify public followers when the event is actually published (admin-approved)
    let createdEvent = event;
    if (event.status === 'draft') {
      triggerAdminNotification({
        title: `New Event Awaiting Approval: ${event.title}`,
        message: `${event.orgName || req.user.name || req.user.email || 'An organiser'} submitted "${event.title}"${event.city ? ` (${event.city})` : ''} for Admin review.`,
        category: 'approval',
        subType: 'event_submission',
        priority: 'high',
        url: '/moderation',
        permission: 'moderation.view',
        metadata: {
          eventId: String(event._id),
          eventTitle: event.title,
          requesterEmail: req.user.email || ''
        }
      });
    }
    if (event.status === 'published') {
      await syncEventToWordPress(event._id);
      createdEvent = (await Event.findById(event._id)) || event;

      try { invalidateVenuesCache(); } catch (_) {}
      WordPressDirectorySyncService.clearCache();
      WordPressDirectorySyncService.notifyFrontendCacheRefresh();

      // Notify followers of the creator when a new event is published
      try {
        const actor = await User.findById(req.user.id).select('name email').lean();
        const actorName = actor?.name || event.orgName || req.user.email || 'An organizer you follow';
        notifyFollowersOnActivity({
          actorUserId: req.user.id,
          actorEmail: actor?.email || req.user.email,
          actorName,
          eventId: event._id,
          eventSlug: createdEvent.slug,
          eventTitle: event.title,
          activityType: 'event_created',
          title: `New Event by ${actorName}`,
          message: `${actorName} created a new event: "${event.title}"${event.city ? ` in ${event.city}` : ''}.`,
          url: `/expo/${createdEvent.slug}`
        });
      } catch (_) {}
    }

    res.status(201).json({
      success: true,
      message:
        createdEvent.status === 'draft'
          ? 'Event submitted for admin approval! It will go live once approved.'
          : 'Event created successfully',
      event: createdEvent
    });
  } catch (error) {
    if (error.statusCode === 409) {
      return res.status(409).json({
        success: false,
        error: error.message,
        existingEvent: error.existingEvent
      });
    }
    next(error);
  }
});

// Update event
router.put('/:id', protect, authorize('super_admin', 'sub_admin', 'admin', 'organizer', 'event_manager'), async (req, res, next) => {
  try {
    const priceError = await validateTicketPriceForPlan(req.user.id, req.user.role, req.user.organization, req.body);
    if (priceError) {
      return res.status(400).json({ success: false, error: priceError });
    }

    const isAdminActor = ['super_admin', 'sub_admin', 'subadmin', 'admin'].includes(String(req.user.role || '').toLowerCase());

    const normalizedPayload =
      req.body.ticketingMode !== undefined ||
      req.body.isFreeEvent !== undefined ||
      req.body.paidTicketPrice !== undefined ||
      req.body.freePassQuota !== undefined ||
      req.body.freePassUntil !== undefined
        ? { ...req.body, ...normalizeTicketingFields(req.body) }
        : { ...req.body };

    // Prevent non-admin organizers from self-publishing an unapproved draft/cancelled event
    if (!isAdminActor && normalizedPayload.status === 'published') {
      const existingBeforeUpdate = await Event.findById(req.params.id).select('status').lean();
      if (existingBeforeUpdate && existingBeforeUpdate.status !== 'published') {
        normalizedPayload.status = existingBeforeUpdate.status || 'draft';
      }
    }

    const event = await EventService.updateEvent(req.params.id, normalizedPayload, {
      userId: req.user.id,
      organizationId: req.user.organization,
      role: req.user.role
    });

    // Sync default ticket tier if ticketing data changed
    await syncDefaultTicketTier(event._id, normalizedPayload);

    // Only sync to WordPress and refresh public caches when the event is published
    let updatedEvent = event;
    if (event.status === 'published') {
      await syncEventToWordPress(event._id);
      updatedEvent = (await Event.findById(event._id)) || event;

      try { invalidateVenuesCache(); } catch (_) {}
      WordPressDirectorySyncService.clearCache();
      WordPressDirectorySyncService.notifyFrontendCacheRefresh();

      // Notify followers of the actor or event when published event details are updated
      try {
        const actor = await User.findById(req.user.id).select('name email').lean();
        const actorName = actor?.name || event.orgName || req.user.email || 'An organizer';
        notifyFollowersOnActivity({
          actorUserId: req.user.id,
          actorEmail: actor?.email || req.user.email,
          actorName,
          eventId: event._id,
          eventSlug: updatedEvent.slug,
          eventTitle: event.title,
          activityType: 'event_updated',
          title: `Event Update: ${event.title}`,
          message: `${actorName} posted updates for "${event.title}"${event.city ? ` (${event.city})` : ''}.`,
          url: `/expo/${updatedEvent.slug}`
        });
      } catch (_) {}
    }

    res.status(200).json({ success: true, message: 'Event updated successfully', event: updatedEvent });
  } catch (error) {
    next(error);
  }
});

// Delete event
router.delete('/:id', protect, authorize('super_admin', 'sub_admin', 'admin', 'organizer', 'event_manager'), async (req, res, next) => {
  try {
    const targetId = req.params.id;
    const isAdminCaller = ['super_admin', 'sub_admin', 'subadmin', 'admin'].includes(String(req.user.role || '').toLowerCase());
    const callerOrg = req.user.organization?._id || req.user.organization;
    const callerId = req.user.id;

    let event = null;
    try {
      event = await Event.findOne({
        $or: [
          { _id: mongoose.isValidObjectId(targetId) ? targetId : null },
          { slug: targetId },
          { slug: req.body?.slug || null },
          { wpPostId: targetId }
        ].filter(Boolean)
      });
    } catch (e) {
      // ignore
    }

    if (event) {
      const userEmail = (req.user.email || '').toLowerCase().trim();
      const eventOrgEmail = (event.organizerEmail || event.orgEmail || '').toLowerCase().trim();

      const isOwner =
        isAdminCaller ||
        (event.organizer && callerOrg && String(event.organizer) === String(callerOrg)) ||
        (event.organizer && callerId && String(event.organizer) === String(callerId)) ||
        (event.claimedBy && callerId && String(event.claimedBy) === String(callerId)) ||
        (event.claimedBy && callerOrg && String(event.claimedBy) === String(callerOrg)) ||
        (userEmail && eventOrgEmail && userEmail === eventOrgEmail);

      if (!isOwner) {
        return res.status(403).json({ success: false, error: 'Unauthorized to delete this event' });
      }

      const isClaimedEvent = Boolean(
        event.isClaimed ||
        event.claimedBy ||
        event.claimedAt ||
        (Array.isArray(event.claimRequests) && event.claimRequests.some((r) => r?.status === 'approved'))
      );

      if (isClaimedEvent && !isAdminCaller) {
        return res.status(403).json({
          success: false,
          error: 'Claimed events cannot be deleted by organizers. Please contact VisitExpo Admin for assistance.'
        });
      }

      const eventIdentifiers = [String(event._id), event.wpPostId].filter(Boolean);
      const eventSlugs = [event.slug].filter(Boolean);

      await Promise.all([
        Ticket.deleteMany({ event: event._id }),
        Visitor.deleteMany({ event: event._id }),
        Exhibitor.deleteMany({ event: event._id }),
        Lead.deleteMany({ event: event._id }),
        Campaign.deleteMany({ event: event._id }),
        Session.deleteMany({ event: event._id }),
        EventEngagement.deleteMany({
          $or: [
            { eventId: { $in: eventIdentifiers } },
            { eventSlug: { $in: eventSlugs } }
          ]
        }),
        Event.findByIdAndDelete(event._id)
      ]);
    } else if (!isAdminCaller) {
      return res.status(404).json({ success: false, error: 'Event not found' });
    }

    // Record in DeletedEvent for permanent exclusion across WordPress and aggregated directory
    await DeletedEvent.findOneAndUpdate(
      {
        $or: [
          { eventId: String(targetId) },
          { slug: String(req.body?.slug || event?.slug || targetId) },
          { wpPostId: String(req.body?.wpPostId || event?.wpPostId || targetId) }
        ]
      },
      {
        eventId: String(targetId),
        slug: String(req.body?.slug || event?.slug || targetId),
        title: req.body?.title || event?.title || 'Exhibition Event',
        wpPostId: String(req.body?.wpPostId || event?.wpPostId || targetId),
        deletedAt: new Date(),
        deletedBy: req.user.id || null,
        reason: req.body?.reason || (isAdminCaller ? 'Deleted by Super Admin' : 'Deleted by Organizer')
      },
      { upsert: true, new: true, setDefaultsOnInsert: true }
    );

    try { invalidateVenuesCache(); } catch (_) {}
    WordPressDirectorySyncService.removeDeletedEventFromCache({
      eventId: event?._id || targetId,
      slug: req.body?.slug || event?.slug || targetId,
      wpPostId: req.body?.wpPostId || event?.wpPostId || targetId,
      title: req.body?.title || event?.title
    });
    WordPressDirectorySyncService.notifyFrontendCacheRefresh();

    res.status(200).json({ success: true, message: 'Event deleted successfully' });
  } catch (error) {
    next(error);
  }
});

export default router;
