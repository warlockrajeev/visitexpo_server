/**
 * @file adminRoutes.js
 * @description Super Admin management metrics, platform health and operational CRUD dashboards.
 */

import express from 'express';
import User from '../models/User.js';
import Organization from '../models/Organization.js';
import Event from '../models/Event.js';
import Exhibitor from '../models/Exhibitor.js';
import Order from '../models/Order.js';
import Subscription from '../models/Subscription.js';
import Invoice from '../models/Invoice.js';
import ContactMessage from '../models/ContactMessage.js';
import Sponsor from '../models/Sponsor.js';
import Visitor from '../models/Visitor.js';
import EventEngagement from '../models/EventEngagement.js';
import DeletedOrganizer from '../models/DeletedOrganizer.js';
import DeletedEvent from '../models/DeletedEvent.js';
import Category from '../models/Category.js';
import Ticket from '../models/Ticket.js';
import {
  normalizeTicketingFields,
  syncDefaultTicketTierForEvent
} from '../utils/ticketingHelper.js';
import FeaturedOrganizer from '../models/FeaturedOrganizer.js';
import Campaign from '../models/Campaign.js';
import Lead from '../models/Lead.js';
import Review from '../models/Review.js';
import BoothRequest from '../models/BoothRequest.js';
import EventRequest from '../models/EventRequest.js';
import EventReport from '../models/EventReport.js';
import VenueReport from '../models/VenueReport.js';
import UserActivity from '../models/UserActivity.js';
import { syncHistoricalActivitiesToMonitor } from '../utils/activityLogger.js';
import { verifyPromotionSMTP } from '../services/promotionEmailService.js';
import mongoose from 'mongoose';
import { protect, authorize, requirePermission } from '../middlewares/auth.js';
import { deleteUserAndAllPlatformData } from '../services/userDeletionService.js';
import {
  sendEmail,
  sendOrganizerApprovalNotification,
  sendExhibitorApprovalNotification
} from '../services/emailService.js';
import { syncEventToWordPress } from '../services/WordPressSyncService.js';
import WordPressDirectorySyncService from '../services/WordPressDirectorySyncService.js';
import { verifyAccessToken } from '../utils/jwt.js';
import { WP_CATEGORY_TREE, WP_CATEGORY_SLUG_MAP } from '../utils/wpTaxonomies.js';
import { isCorporateEmail } from '../utils/emailValidator.js';
import jwt from 'jsonwebtoken';

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __adminFilename = fileURLToPath(import.meta.url);
const __adminDirname = path.dirname(__adminFilename);

// Helper to look up real WordPress event image from local dataset (exact key/slug match only — never fuzzy substring match across shows)
let adminWpImageCache = null;
function loadAdminWpImageMap() {
  if (adminWpImageCache) return adminWpImageCache;
  try {
    const imgPath = path.join(__adminDirname, '../data/wordpress-event-images.json');
    if (fs.existsSync(imgPath)) {
      adminWpImageCache = JSON.parse(fs.readFileSync(imgPath, 'utf8')) || {};
      return adminWpImageCache;
    }
  } catch {}
  adminWpImageCache = {};
  return adminWpImageCache;
}

function getWpImage(slug, id, wpPostId, title) {
  try {
    const data = loadAdminWpImageMap();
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

// Cache for categories aggregation to keep dashboard fast
let categoriesCache = {
  data: null,
  timestamp: 0,
  ttl: 5 * 60 * 1000 // 5 minutes
};
let categoriesInFlight = null;

// Short-lived cache for admin dashboard analytics so rapid reloads are instant
let dashboardCache = {
  data: null,
  timestamp: 0,
  ttl: 45 * 1000 // 45 seconds
};
let dashboardInFlight = null;

// Lean projection for moderation queues and event history tables (excludes heavy detail blobs so lists load in <0.5s)
const EVENT_MODERATION_SELECT = [
  'title',
  'slug',
  'venue',
  'city',
  'country',
  'startDate',
  'endDate',
  'timings',
  'banner',
  'orgName',
  'orgLogo',
  'orgEmail',
  'orgPhone',
  'orgAlternateEmails',
  'orgAlternatePhones',
  'orgWebsite',
  'category',
  'categories',
  'organizer',
  'createdBy',
  'isClaimed',
  'claimedBy',
  'claimedAt',
  'wpPostId',
  'wpUrl',
  'rejectionReason',
  'moderationArchived',
  'moderationArchivedAt',
  'status',
  'contactShortcode',
  'updatedAt',
  'createdAt'
].join(' ');

const CATEGORIES_META = [
  {
    name: 'Technology & AI',
    slug: 'technology-ai',
    description: 'Artificial intelligence, enterprise SaaS, cloud infrastructure, IoT, and cybersecurity conventions.',
    icon: 'Cpu',
    color: '#3b82f6',
    bg: 'bg-blue-500/10'
  },
  {
    name: 'Healthcare & Pharma',
    slug: 'healthcare-pharma',
    description: 'Medical devices, pharmaceuticals, hospital infrastructure, biotech research, and surgical symposiums.',
    icon: 'Activity',
    color: '#ef4444',
    bg: 'bg-red-500/10'
  },
  {
    name: 'Automotive & EV',
    slug: 'automotive-ev',
    description: 'Electric mobility, auto components, commercial fleets, battery technology, and international motor shows.',
    icon: 'Car',
    color: '#f97316',
    bg: 'bg-orange-500/10'
  },
  {
    name: 'Construction & Infra',
    slug: 'construction-infra',
    description: 'Heavy infrastructure machinery, smart urban planning, cement, concrete, and architectural expos.',
    icon: 'HardHat',
    color: '#eab308',
    bg: 'bg-yellow-500/10'
  },
  {
    name: 'Travel & Tourism',
    slug: 'travel-tourism',
    description: 'Destination promotion, hospitality chains, airline networks, travel trade marts, and MICE summits.',
    icon: 'Compass',
    color: '#06b6d4',
    bg: 'bg-cyan-500/10'
  },
  {
    name: 'Agri & Food Tech',
    slug: 'agri-food-tech',
    description: 'Precision agriculture, food processing equipment, grain & dairy tech, and international culinary expos.',
    icon: 'Sprout',
    color: '#22c55e',
    bg: 'bg-emerald-500/10'
  },
  {
    name: 'Textile & Fashion',
    slug: 'textile-fashion',
    description: 'Garment manufacturing machinery, luxury fabrics, yarns, synthetic fibers, and apparel trade shows.',
    icon: 'Shirt',
    color: '#ec4899',
    bg: 'bg-pink-500/10'
  },
  {
    name: 'Aerospace & Aviation',
    slug: 'aerospace-aviation',
    description: 'Commercial aviation, defense aerospace, rotorcraft technologies, avionics, and air show expos.',
    icon: 'Plane',
    color: '#6366f1',
    bg: 'bg-indigo-500/10'
  },
  {
    name: 'Logistics & Cargo',
    slug: 'logistics-cargo',
    description: 'Supply chain management, maritime freight, warehousing robotics, and cold-chain logistics.',
    icon: 'Truck',
    color: '#8b5cf6',
    bg: 'bg-purple-500/10'
  },
  {
    name: 'Art & Lifestyle',
    slug: 'art-lifestyle',
    description: 'Contemporary art fairs, jewelry & gems, interior decor styling, and luxury lifestyle showcases.',
    icon: 'Palette',
    color: '#d946ef',
    bg: 'bg-fuchsia-500/10'
  },
  {
    name: 'Trade & Industry',
    slug: 'trade-industry',
    description: 'Cross-industry B2B commercial expos, multi-sector trade fairs, and manufacturing conventions.',
    icon: 'Briefcase',
    color: '#64748b',
    bg: 'bg-slate-500/10'
  }
];

function inferCategory(title = '', desc = '') {
  const text = `${title} ${desc}`.toLowerCase();
  if (/\b(travel|tourism|tourist|destination|hospitality|hotel|resort|leisure|flight|airline|cruise|mice|resa|iftm)\b/i.test(text)) return 'Travel & Tourism';
  if (/\b(auto|automobile|automotive|vehicles?|motor|motors|ev|evs|electric vehicle|mobility|tyre|tire)\b/i.test(text)) return 'Automotive & EV';
  if (/\b(airport|aviation|rotorcraft|air|aerospace)\b/i.test(text)) return 'Aerospace & Aviation';
  if (/\b(cargo|logistics|freight|transport|supply chain|warehousing|innotrans)\b/i.test(text)) return 'Logistics & Cargo';
  if (/\b(health|med|medical|pharma|cancer|doctor|hospital|surgical|pharmaexpo|iranpharma)\b/i.test(text)) return 'Healthcare & Pharma';
  if (/\b(build|building|construction|cement|concrete|infrastructure|municipal|architecture|foaid)\b/i.test(text)) return 'Construction & Infra';
  if (/\b(tech|technology|ai|software|cyber|iot|cloud|digital|broadcast|bes)\b/i.test(text)) return 'Technology & AI';
  if (/\b(textile|garment|fabric|yarn|fashion|apparel|dye|bisutex|clothing)\b/i.test(text)) return 'Textile & Fashion';
  if (/\b(rice|food|agriculture|bakery|crop|biofuel|grain|beverage|confectionery|agritech)\b/i.test(text)) return 'Agri & Food Tech';
  if (/\b(art|jewel|jewellery|jewelry|lifestyle|photo|handicraft|madridjoya)\b/i.test(text)) return 'Art & Lifestyle';
  return 'Trade & Industry';
}

const INITIAL_SPONSORS = [
  {
    name: 'Tata Motors EV',
    logo: 'https://images.unsplash.com/photo-1593941707882-a5bba14938c7?q=80&w=200&auto=format&fit=crop',
    website: 'https://ev.tatamotors.com',
    tier: 'platinum',
    isExhibitor: true,
    boothDetails: { boothNumber: 'Hall 4 - P01', size: '120 sqm', location: 'Bharat Mandapam, New Delhi' },
    contactPerson: { name: 'Rajesh Sen', email: 'rajesh.sen@tatamotors.com', phone: '+91 98200 12345' },
    eventTitle: 'Bharat Mobility Global Expo 2027',
    eventId: '21395'
  },
  {
    name: 'Siemens Healthineers',
    logo: 'https://images.unsplash.com/photo-1579684385127-1ef15d508118?q=80&w=200&auto=format&fit=crop',
    website: 'https://siemens-healthineers.com',
    tier: 'platinum',
    isExhibitor: true,
    boothDetails: { boothNumber: 'Hall 2 - A12', size: '90 sqm', location: 'Jio World Convention Centre, Mumbai' },
    contactPerson: { name: 'Dr. Ananya Roy', email: 'ananya.roy@siemens.com', phone: '+91 98110 54321' },
    eventTitle: 'India MedTech Expo & Summit',
    eventId: '21363'
  },
  {
    name: 'Google Cloud India',
    logo: 'https://images.unsplash.com/photo-1511578314322-379afb476865?q=80&w=200&auto=format&fit=crop',
    website: 'https://cloud.google.com',
    tier: 'platinum',
    isExhibitor: false,
    boothDetails: { boothNumber: 'Keynote Pavillion', size: '200 sqm', location: 'Yashobhoomi, IICC New Delhi' },
    contactPerson: { name: 'Kavita Iyer', email: 'kavita@google.com', phone: '+91 98700 98700' },
    eventTitle: 'Global AI & Technology Convention',
    eventId: '21355'
  },
  {
    name: 'Larsen & Toubro (L&T)',
    logo: 'https://images.unsplash.com/photo-1541888946425-d0fbb186156a?q=80&w=200&auto=format&fit=crop',
    website: 'https://larsentoubro.com',
    tier: 'gold',
    isExhibitor: true,
    boothDetails: { boothNumber: 'Outdoor Zone OD-04', size: '150 sqm', location: 'India Expo Centre, Greater Noida' },
    contactPerson: { name: 'Sunil Nair', email: 's.nair@larsentoubro.com', phone: '+91 99300 45678' },
    eventTitle: 'BAUMA CONEXPO INDIA 2026',
    eventId: '20793'
  },
  {
    name: 'Emirates Holidays',
    logo: 'https://images.unsplash.com/photo-1488646953014-85cb44e25828?q=80&w=200&auto=format&fit=crop',
    website: 'https://emiratesholidays.com',
    tier: 'gold',
    isExhibitor: true,
    boothDetails: { boothNumber: 'Hall 9 - G18', size: '60 sqm', location: 'Pragati Maidan, New Delhi' },
    contactPerson: { name: 'Tariq Mansoor', email: 'tariq@emirates.com', phone: '+971 4 299 1234' },
    eventTitle: 'SATTE South Asia Travel Expo',
    eventId: '21390'
  },
  {
    name: 'Amul Dairy Federation',
    logo: 'https://images.unsplash.com/photo-1500937386664-56d1dfef3854?q=80&w=200&auto=format&fit=crop',
    website: 'https://amul.com',
    tier: 'silver',
    isExhibitor: true,
    boothDetails: { boothNumber: 'Hall 5 - S02', size: '48 sqm', location: 'Pragati Maidan, New Delhi' },
    contactPerson: { name: 'Pradeep Patel', email: 'p.patel@amul.coop', phone: '+91 98250 11223' },
    eventTitle: 'AAHAR International Food Fair',
    eventId: '20922'
  },
  {
    name: 'Bosch Mobility Solutions',
    logo: 'https://images.unsplash.com/photo-1593941707882-a5bba14938c7?q=80&w=200&auto=format&fit=crop',
    website: 'https://bosch.in',
    tier: 'gold',
    isExhibitor: true,
    boothDetails: { boothNumber: 'Hall 11 - B08', size: '80 sqm', location: 'BIEC Bengaluru' },
    contactPerson: { name: 'Rohan Deshmukh', email: 'rohan.deshmukh@bosch.com', phone: '+91 98450 67890' },
    eventTitle: 'Auto Expo Components & Clean Energy',
    eventId: '21395'
  },
  {
    name: 'Schneider Electric India',
    logo: 'https://images.unsplash.com/photo-1517976487588-468a356cb0b7?q=80&w=200&auto=format&fit=crop',
    website: 'https://se.com/in',
    tier: 'silver',
    isExhibitor: true,
    boothDetails: { boothNumber: 'Hall 3 - E15', size: '40 sqm', location: 'Bombay Exhibition Centre, Mumbai' },
    contactPerson: { name: 'Megha Varma', email: 'megha.varma@se.com', phone: '+91 97690 12345' },
    eventTitle: 'ELECRAMA Global Electrical Expo',
    eventId: '21350'
  }
];

async function _computeAggregatedCategories() {
  // Reuse WordPressDirectorySyncService warm memory/disk cache so admin endpoints never stall on 25s WP scrapes or unprojected 15MB Event scans
  const { default: wpDirectorySync } = await import('../services/WordPressDirectorySyncService.js');

  const [mongoEvents, deletedEvents, customCategories] = await Promise.all([
    wpDirectorySync.getFastStoredEvents().catch(async (err) => {
      console.warn('[Admin] getFastStoredEvents fallback to projected Event query:', err.message);
      return Event.find(
        { status: { $ne: 'cancelled' } },
        '_id title slug wpPostId categories category venue city banner coverImage thumbnail image startDate endDate organizerName orgName status wpUrl'
      )
        .limit(3500)
        .lean();
    }),
    DeletedEvent.find().select('eventId slug wpPostId title').lean(),
    Category.find().lean()
  ]);

  const deletedEventIds = new Set((deletedEvents || []).map(d => String(d.eventId || '').trim().toLowerCase()).filter(Boolean));
  const deletedEventSlugs = new Set((deletedEvents || []).map(d => String(d.slug || '').trim().toLowerCase()).filter(Boolean));
  const deletedEventPostIds = new Set((deletedEvents || []).map(d => String(d.wpPostId || '').trim().toLowerCase()).filter(Boolean));

  const isEventDeleted = (id, slug, _title, wpPostId) => {
    const sId = String(id || '').trim().toLowerCase();
    const sSlug = String(slug || '').trim().toLowerCase();
    const sPostId = String(wpPostId || '').trim().toLowerCase();

    if (sId && (deletedEventIds.has(sId) || deletedEventSlugs.has(sId) || deletedEventPostIds.has(sId))) return true;
    if (sSlug && (deletedEventSlugs.has(sSlug) || deletedEventIds.has(sSlug))) return true;
    if (sPostId && deletedEventPostIds.has(sPostId)) return true;
    return false;
  };

  const catMap = {};
  const seenKeysByCat = {};
  const coreBySlug = new Map();
  const catKeyToName = new Map();

  const registerCatKey = (catName, catSlug) => {
    if (catName) catKeyToName.set(String(catName).trim().toLowerCase(), catName);
    if (catSlug) catKeyToName.set(String(catSlug).trim().toLowerCase(), catName);
  };

  CATEGORIES_META.forEach(c => {
    coreBySlug.set(String(c.slug || '').toLowerCase(), c.name);
    catMap[c.name] = {
      ...c,
      isCustom: false,
      events: []
    };
    seenKeysByCat[c.name] = new Set();
    registerCatKey(c.name, c.slug);
  });

  (customCategories || []).forEach(c => {
    const matchedCoreName =
      (c.slug && coreBySlug.get(String(c.slug).toLowerCase())) ||
      (catMap[c.name] ? c.name : null);

    if (matchedCoreName && catMap[matchedCoreName]) {
      const existingCore = catMap[matchedCoreName];
      const nextKey = c.name || matchedCoreName;
      if (nextKey !== matchedCoreName) {
        delete catMap[matchedCoreName];
        delete seenKeysByCat[matchedCoreName];
      }
      catMap[nextKey] = {
        ...existingCore,
        _id: String(c._id),
        name: nextKey,
        slug: c.slug || existingCore.slug,
        description: c.description || existingCore.description || existingCore.scope,
        scope: c.scope || c.description || existingCore.scope,
        subSectors: Array.isArray(c.subSectors) && c.subSectors.length ? c.subSectors : existingCore.subSectors,
        topHubs: Array.isArray(c.topHubs) && c.topHubs.length ? c.topHubs : existingCore.topHubs,
        icon: c.icon || existingCore.icon || 'Tag',
        color: c.color || existingCore.color || '#f59e0b',
        isCustom: false,
        events: existingCore.events || []
      };
      seenKeysByCat[nextKey] = new Set();
      registerCatKey(nextKey, catMap[nextKey].slug);
      return;
    }

    catMap[c.name] = {
      _id: String(c._id),
      name: c.name,
      slug: c.slug,
      description: c.description || `Expos and conventions focused on ${c.name}.`,
      scope: c.scope || c.description || `Events and exhibitions specializing in ${c.name}.`,
      subSectors: c.subSectors || [],
      topHubs: Array.isArray(c.topHubs) && c.topHubs.length ? c.topHubs : ['New Delhi', 'Mumbai', 'Bengaluru'],
      icon: c.icon || 'Tag',
      color: c.color || '#f59e0b',
      bg: 'bg-amber-500/10',
      isCustom: c.isCustom !== false,
      events: []
    };
    seenKeysByCat[c.name] = new Set();
    registerCatKey(c.name, c.slug);
  });

  // Ensure all canonical WordPress taxonomy parent & sub-categories (e.g. Wedding, Laundry, Hospitality, etc.)
  // appear in the Admin Categories directory just like in the Event Edit / Wizard category dropdown.
  const ensureTaxonomyCategory = (rawName, parentName = null, children = []) => {
    const cleanName = String(rawName || '').trim();
    if (!cleanName) return;
    const catSlug =
      WP_CATEGORY_SLUG_MAP[cleanName] ||
      cleanName.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
    if (catKeyToName.has(cleanName.toLowerCase()) || (catSlug && catKeyToName.has(catSlug.toLowerCase()))) {
      return;
    }
    catMap[cleanName] = {
      name: cleanName,
      slug: catSlug,
      description: parentName
        ? `Expos and conventions specializing in ${cleanName} (${parentName}).`
        : `Expos and conventions focused on ${cleanName}.`,
      scope: parentName
        ? `Events and exhibitions specializing in ${cleanName} under ${parentName}.`
        : `Events and exhibitions specializing in ${cleanName}.`,
      subSectors: Array.isArray(children) && children.length > 0 ? children : [parentName || `General ${cleanName}`],
      topHubs: ['New Delhi', 'Mumbai', 'Bengaluru'],
      icon: 'Tag',
      color: '#f59e0b',
      bg: 'bg-amber-500/10',
      isCustom: false,
      events: []
    };
    seenKeysByCat[cleanName] = new Set();
    registerCatKey(cleanName, catSlug);
  };

  Object.entries(WP_CATEGORY_TREE || {}).forEach(([parentName, subCats]) => {
    ensureTaxonomyCategory(parentName, null, Array.isArray(subCats) ? subCats : []);
    if (Array.isArray(subCats)) {
      subCats.forEach((childName) => ensureTaxonomyCategory(childName, parentName, []));
    }
  });

  const uniqueEventKeys = new Set();

  (mongoEvents || []).forEach(me => {
    if (isEventDeleted(me._id, me.slug, me.title, me.wpPostId)) return;
    const rawCatNames = [];
    if (Array.isArray(me.categories) && me.categories.length > 0) {
      me.categories.forEach((c) => {
        const s = String(c || '').trim();
        if (s) rawCatNames.push(s);
      });
    }
    if (me.category && String(me.category).trim()) {
      const s = String(me.category).trim();
      if (!rawCatNames.some((x) => x.toLowerCase() === s.toLowerCase())) {
        rawCatNames.push(s);
      }
    }
    if (rawCatNames.length === 0) {
      rawCatNames.push('Trade & Industry');
    }

    const dedupeKey = me.slug || String(me._id);
    uniqueEventKeys.add(dedupeKey);
    const realMongoImg = me.banner || me.coverImage || me.thumbnail || me.image || getWpImage(me.slug, me._id, me.wpPostId, me.title);

    rawCatNames.forEach((rawCatName) => {
      const catSlug = rawCatName.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
      let matchedCat = catKeyToName.get(rawCatName.toLowerCase()) || catKeyToName.get(catSlug);

      if (!matchedCat) {
        catMap[rawCatName] = {
          name: rawCatName,
          slug: catSlug,
          description: `Expos and conventions focused on ${rawCatName}.`,
          scope: `Events and exhibitions specializing in ${rawCatName}.`,
          subSectors: ['General ' + rawCatName],
          icon: 'Tag',
          color: '#f59e0b',
          bg: 'bg-amber-500/10',
          isCustom: true,
          events: []
        };
        seenKeysByCat[rawCatName] = new Set();
        registerCatKey(rawCatName, catSlug);
        matchedCat = rawCatName;
      }

      const seenSet = seenKeysByCat[matchedCat];
      if (catMap[matchedCat] && seenSet && !seenSet.has(dedupeKey)) {
        seenSet.add(dedupeKey);
        catMap[matchedCat].events.push({
          id: String(me._id),
          title: me.title,
          slug: me.slug,
          category: matchedCat,
          venue: me.venue || 'Convention Center',
          city: me.city || 'India',
          image: realMongoImg,
          banner: realMongoImg,
          startDate: me.startDate,
          endDate: me.endDate,
          dates: me.startDate ? new Date(me.startDate).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }) : 'Upcoming',
          organizer: me.organizerName || me.orgName || 'Platform Tenant',
          status: me.status || 'published',
          wpUrl: me.wpUrl || '',
          isWordPress: Boolean(me.wpPostId)
        });
      }
    });
  });

  const categories = Object.values(catMap).map(c => ({
    _id: c._id,
    name: c.name,
    slug: c.slug,
    description: c.description,
    scope: c.scope,
    subSectors: c.subSectors,
    topHubs: c.topHubs || ['New Delhi', 'Mumbai', 'Bengaluru'],
    notableExpos: c.notableExpos || [],
    icon: c.icon,
    color: c.color,
    bg: c.bg,
    isCustom: !!c.isCustom,
    count: c.events.length,
    events: c.events
  }));

  const totalEvents = uniqueEventKeys.size || categories.reduce((sum, c) => sum + c.count, 0);

  const result = {
    totalCategories: categories.length,
    totalEvents: totalEvents,
    categories: categories
  };

  categoriesCache = {
    data: result,
    timestamp: Date.now(),
    ttl: 5 * 60 * 1000
  };

  return result;
}

async function getAggregatedCategories({ forceRefresh = false } = {}) {
  const now = Date.now();
  const ttl = categoriesCache.ttl || 5 * 60 * 1000;
  const isFresh = Boolean(categoriesCache.data) && (now - categoriesCache.timestamp < ttl);

  if (!forceRefresh && isFresh) {
    return categoriesCache.data;
  }

  if (!forceRefresh && categoriesCache.data) {
    if (!categoriesInFlight) {
      categoriesInFlight = _computeAggregatedCategories()
        .catch((err) => {
          console.warn('[Admin] Background categories refresh failed:', err.message);
          return categoriesCache.data;
        })
        .finally(() => {
          categoriesInFlight = null;
        });
    }
    return categoriesCache.data;
  }

  if (categoriesInFlight) {
    return categoriesInFlight;
  }

  categoriesInFlight = _computeAggregatedCategories().finally(() => {
    categoriesInFlight = null;
  });

  return categoriesInFlight;
}

const ORGANIZERS_KNOWN_METADATA = [
  {
    id: 'informa-markets',
    name: 'Informa Markets',
    shortName: 'Informa Markets',
    aliases: [/informa/i],
    brandColor: '#002D62',
    accentColor: '#00A3E0',
    website: 'https://www.informamarkets.com',
    badge: 'Global Leader',
    type: 'international',
    scope: 'World’s leading B2B exhibitions, trade fairs, and market-making platforms.'
  },

  {
    id: 'ies-india',
    name: 'Indian Exhibition Services (IES)',
    shortName: 'IES India',
    aliases: [/indian exhibition services|ies\b/i],
    brandColor: '#1E40AF',
    accentColor: '#3B82F6',
    website: 'https://ies-india.com',
    badge: 'National Trade Expos',
    type: 'national',
    scope: 'Premier industrial trade exhibitions, manufacturing expos, and DRR conventions.'
  },
  {
    id: 'messe-frankfurt',
    name: 'Messe Frankfurt',
    shortName: 'Messe Frankfurt',
    aliases: [/messe frankfurt/i],
    brandColor: '#DC2626',
    accentColor: '#F59E0B',
    website: 'https://www.messefrankfurt.com',
    badge: 'German Fairs',
    type: 'international',
    scope: 'World’s largest trade fair, congress and event organiser with own grounds.'
  },
  {
    id: 'rx-global',
    name: 'RX Global (Reed Exhibitions)',
    shortName: 'RX Global',
    aliases: [/rx india|reed exhibitions|rx japan|rx global/i],
    brandColor: '#1E3A8A',
    accentColor: '#0284C7',
    website: 'https://rxglobal.com',
    badge: 'Global Powerhouse',
    type: 'international',
    scope: 'Global events powerhouse driving targeted market access, technology showcases, and matchmaking.'
  },
  {
    id: 'nurnbergmesse',
    name: 'NürnbergMesse India',
    shortName: 'NürnbergMesse',
    aliases: [/n[uü]rnbergmesse/i],
    brandColor: '#0284C7',
    accentColor: '#0EA5E9',
    website: 'https://www.nm-india.com',
    badge: 'German Excellence',
    type: 'international',
    scope: 'Premier specialty exhibitions for architecture, building tech, and hardware.'
  },
  {
    id: 'messe-dusseldorf',
    name: 'Messe Düsseldorf',
    shortName: 'Messe Düsseldorf',
    aliases: [/messe d[uü]sseldorf/i],
    brandColor: '#B91C1C',
    accentColor: '#EF4444',
    website: 'https://www.md-india.com',
    badge: 'Medical & Industrial',
    type: 'international',
    scope: 'Medical Fair India, metallurgy conventions, and global industrial forums.'
  },
  {
    id: 'cems-global',
    name: 'CEMS-Global USA',
    shortName: 'CEMS-Global',
    aliases: [/cems/i],
    brandColor: '#047857',
    accentColor: '#10B981',
    website: 'https://cems.global',
    badge: 'Multinational',
    type: 'international',
    scope: 'Multinational exhibition organizer spanning South & Southeast Asia and South America.'
  },
  {
    id: 'guangdong-grandeur',
    name: 'Guangdong Grandeur Intl Exhibition Group',
    shortName: 'Grandeur Group',
    aliases: [/grandeur/i],
    brandColor: '#B45309',
    accentColor: '#F59E0B',
    website: 'https://www.gzhw.com',
    badge: 'Asia Pacific',
    type: 'international',
    scope: 'Major organizer of landscape, gardening, entertainment, and commercial trade fairs.'
  },
  {
    id: 'mex-exhibitions',
    name: 'MEX Exhibitions Pvt. Ltd.',
    shortName: 'MEX Exhibitions',
    aliases: [/mex exhibitions/i],
    brandColor: '#4338CA',
    accentColor: '#6366F1',
    website: 'https://cewexpo.com',
    badge: 'Consumer & Sign',
    type: 'national',
    scope: 'Consumer Electronics World Expo, Gifts World Expo, and Sign India showcases.'
  },
  {
    id: 'cii',
    name: 'Confederation of Indian Industry (CII)',
    shortName: 'CII',
    aliases: [/cii\b|confederation of indian/i],
    brandColor: '#15803D',
    accentColor: '#22C55E',
    website: 'https://www.cii.in',
    badge: 'Apex Industry Body',
    type: 'national',
    scope: 'India’s premier business association driving industrial growth, urban mass transit, and engineering.'
  },
  {
    id: 'koelnmesse',
    name: 'Koelnmesse GmbH',
    shortName: 'Koelnmesse',
    aliases: [/koelnmesse/i],
    brandColor: '#C026D3',
    accentColor: '#E879F9',
    website: 'https://www.koelnmesse.com',
    badge: 'Trade Fair Leader',
    type: 'international',
    scope: 'Global leader in food, interior design, and packaging exhibitions.'
  },
  {
    id: 'worldex',
    name: 'Worldex India Exhibition & Promotion',
    shortName: 'Worldex India',
    aliases: [/worldex/i],
    brandColor: '#2563EB',
    accentColor: '#60A5FA',
    website: 'https://www.worldexindia.com',
    badge: 'B2B Trade Marts',
    type: 'national',
    scope: 'WOFX World Furniture Expo, Intex South Asia, and export trade development.'
  },
  {
    id: 'bridal-asia',
    name: 'Bridal Asia',
    shortName: 'Bridal Asia',
    aliases: [/bridal asia/i],
    brandColor: '#BE185D',
    accentColor: '#F472B6',
    website: 'https://www.bridalasia.com',
    badge: 'Luxury Lifestyle',
    type: 'national',
    scope: 'Asia’s most prestigious luxury wedding apparel, jewelry, and lifestyle showcase.'
  },
  {
    id: 'ifema-madrid',
    name: 'IFEMA MADRID (Feria de Madrid)',
    shortName: 'IFEMA Madrid',
    aliases: [/ifema/i],
    brandColor: '#7C3AED',
    accentColor: '#A78BFA',
    website: 'https://www.ifema.es',
    badge: 'Feria de Madrid',
    type: 'international',
    scope: 'Official consortium of Madrid organizing premier European fashion and tourism fairs.'
  },
  {
    id: 'radeecal',
    name: 'Radeecal Communications',
    shortName: 'Radeecal',
    aliases: [/radeecal/i],
    brandColor: '#059669',
    accentColor: '#34D399',
    website: 'https://radeecal.in',
    badge: 'Agri & Industrial',
    type: 'national',
    scope: 'Agritech Bharat, Dairy Tech India, and specialized agrochemical expos.'
  },
  {
    id: 'itpo',
    name: 'India Trade Promotion Organisation (ITPO)',
    shortName: 'ITPO',
    aliases: [/itpo|india trade promotion/i],
    brandColor: '#D97706',
    accentColor: '#FBBF24',
    website: 'https://www.itpo.gov.in',
    badge: 'Govt of India',
    type: 'national',
    scope: 'Nodal trade promotion agency of the Ministry of Commerce & Industry, Govt of India.'
  },
  {
    id: 'dmg-events',
    name: 'dmg events',
    shortName: 'dmg events',
    aliases: [/dmg events/i],
    brandColor: '#0D9488',
    accentColor: '#2DD4BF',
    website: 'https://www.dmgevents.com',
    badge: 'Energy & Food',
    type: 'international',
    scope: 'International portfolio of exhibitions in energy, construction, and hospitality.'
  },
  {
    id: 'montgomery-group',
    name: 'Montgomery Group',
    shortName: 'Montgomery',
    aliases: [/montgomery/i],
    brandColor: '#475569',
    accentColor: '#94A3B8',
    website: 'https://www.montgomerygroup.com',
    badge: 'Global Hospitality',
    type: 'international',
    scope: 'Independent events company organizing global exhibitions across 15 countries.'
  },
  {
    id: 'scci-sharjah',
    name: 'Expo Centre Sharjah (SCCI)',
    shortName: 'Expo Centre Sharjah',
    aliases: [/sharjah/i],
    brandColor: '#9333EA',
    accentColor: '#C084FC',
    website: 'https://www.sharjah.gov.ae',
    badge: 'UAE Premier Expo',
    type: 'international',
    scope: 'Watch & Jewellery Middle East Show and leading Arabian Gulf trade fairs.'
  },
  {
    id: 'ficci',
    name: 'Federation of Indian Chambers of Commerce & Industry (FICCI)',
    shortName: 'FICCI',
    aliases: [/ficci/i],
    brandColor: '#B91C1C',
    accentColor: '#F87171',
    website: 'https://www.ficci.in',
    badge: 'Apex Chamber',
    type: 'national',
    scope: 'Apex business chamber championing global investment summits and commercial expos.'
  },
  {
    id: 'cfa',
    name: "The Cat Fanciers' Association (CFA)",
    shortName: 'CFA',
    aliases: [/cat fanciers/i],
    brandColor: '#0891B2',
    accentColor: '#06B6D4',
    website: 'https://cfa.org',
    badge: 'International Registry',
    type: 'international',
    scope: 'World’s largest registry of pedigreed cats and international specialty showcases.'
  }
];

let organizersCache = {
  data: null,
  timestamp: 0,
  ttl: 5 * 60 * 1000
};
let organizersInFlight = null;

// Short-lived cache for unfiltered admin expo reports
let expoReportsCache = {
  data: null,
  timestamp: 0,
  ttl: 60 * 1000 // 60 seconds
};
let expoReportsInFlight = null;

// Generate deterministic brand palette for dynamic organizers
function getDynamicBrandColors(name) {
  const PALETTES = [
    { brand: '#2563EB', accent: '#60A5FA' },
    { brand: '#7C3AED', accent: '#A78BFA' },
    { brand: '#059669', accent: '#34D399' },
    { brand: '#D97706', accent: '#FBBF24' },
    { brand: '#DC2626', accent: '#F87171' },
    { brand: '#0891B2', accent: '#22D3EE' },
    { brand: '#4F46E5', accent: '#818CF8' },
    { brand: '#C026D3', accent: '#E879F9' },
    { brand: '#475569', accent: '#94A3B8' },
    { brand: '#0D9488', accent: '#2DD4BF' }
  ];
  let hash = 0;
  for (let i = 0; i < name.length; i++) {
    hash = (hash << 5) - hash + name.charCodeAt(i);
    hash |= 0;
  }
  const idx = Math.abs(hash) % PALETTES.length;
  return PALETTES[idx];
}

// Known venue slugs mapping to full names and verified addresses
const KNOWN_VENUE_SLUGS = {
  'jio-world-convention-centre': { name: 'Jio World Convention Centre', city: 'Mumbai', country: 'India', address: 'Bandra Kurla Complex (BKC), Bandra East, Mumbai, Maharashtra 400051' },
  'bharat-mandapam-pragati-maidan-new-delhi': { name: 'Bharat Mandapam (IECC)', city: 'New Delhi', country: 'India', address: 'Pragati Maidan, Mathura Road, New Delhi 110001' },
  'yashobhoomi-iicc-dwarka': { name: 'Yashobhoomi (IICC)', city: 'New Delhi', country: 'India', address: 'Sector 25, Dwarka, New Delhi 110077' },
  'india-expo-centre-greater-noida': { name: 'India Expo Centre & Mart', city: 'Greater Noida', country: 'India', address: 'Plot No. 23-25, Knowledge Park II, Greater Noida, UP 201306' },
  'bombay-exhibition-centre-nesco-mumbai': { name: 'Bombay Exhibition Centre (NESCO)', city: 'Mumbai', country: 'India', address: 'Western Express Hwy, Goregaon East, Mumbai 400063' },
  'hitex-exhibition-centre-hyderabad': { name: 'HITEX Exhibition Centre', city: 'Hyderabad', country: 'India', address: 'Izzat Nagar, Madhapur, Hyderabad, Telangana 500084' },
  'bangalore-international-exhibition-centre-biec': { name: 'Bangalore International Exhibition Centre (BIEC)', city: 'Bengaluru', country: 'India', address: '10th Mile, Tumkur Road, Madavara Post, Bengaluru 562123' },
  'chennai-trade-centre': { name: 'Chennai Trade Centre', city: 'Chennai', country: 'India', address: 'Nandambakkam, Chennai, Tamil Nadu 600089' },
  'biswa-bangla-mela-prangan-kolkata': { name: 'Biswa Bangla Mela Prangan', city: 'Kolkata', country: 'India', address: 'JBS Haldane Ave, Kolkata, West Bengal 700046' },
  'codissia-trade-fair-complex-coimbatore': { name: 'CODISSIA Trade Fair Complex', city: 'Coimbatore', country: 'India', address: 'G.V. Fair Grounds, Coimbatore, Tamil Nadu 641014' },
  'helipad-exhibition-centre-gandhinagar': { name: 'Helipad Exhibition Centre (HEC)', city: 'Ahmedabad', country: 'India', address: 'Sector 17, Gandhinagar, Gujarat 382016' }
};

export function parseWpLocation(rawLocation = '', rawCity = '') {
  const rawLoc = (rawLocation || '').trim();
  
  if (KNOWN_VENUE_SLUGS[rawLoc]) {
    const v = KNOWN_VENUE_SLUGS[rawLoc];
    return {
      venue: v.name,
      address: `${v.name}, ${v.address}`,
      location: `${v.name}, ${v.address}`,
      city: v.city,
      country: v.country,
      state: v.city === 'New Delhi' || v.city === 'Greater Noida' ? 'Delhi NCR' : v.city
    };
  }

  if (!rawLoc && !rawCity) {
    return {
      venue: 'Exhibition Center',
      address: 'Exhibition Center, India',
      location: 'Exhibition Center, India',
      city: 'India',
      country: 'India',
      state: 'India'
    };
  }

  const parts = rawLoc.split(',').map(p => p.trim()).filter(Boolean);
  
  // 1. Determine City
  let city = '';
  const cityList = [
    'New Delhi', 'Delhi', 'Greater Noida', 'Noida', 'Mumbai', 'Bengaluru', 'Bangalore',
    'Chennai', 'Hyderabad', 'Kolkata', 'Pune', 'Ahmedabad', 'Gandhinagar', 'Jaipur',
    'Kochi', 'Goa', 'Indore', 'Coimbatore', 'Surat', 'Lucknow', 'Chandigarh',
    'Patna', 'Bhopal', 'Ranchi', 'Raipur', 'Dehradun', 'Bhubaneswar', 'Guwahati',
    'Vadodara', 'Rajkot', 'Nashik', 'Agra', 'Varanasi', 'Kanpur', 'Amritsar',
    'Jalandhar', 'Ludhiana', 'Visakhapatnam', 'Vijayawada', 'Madurai', 'Mangalore', 'Mysore',
    'Santa Barbara', 'New York', 'Chicago', 'Las Vegas', 'Los Angeles', 'San Francisco', 'Orlando',
    'Copenhagen', 'Toronto', 'Glasgow', 'London', 'Birmingham', 'Frankfurt', 'Munich', 'Berlin',
    'Cologne', 'Dusseldorf', 'Paris', 'Madrid', 'Barcelona', 'Valencia', 'Milan', 'Bologna', 'Dubai',
    'Sharjah', 'Abu Dhabi', 'Riyadh', 'Jeddah', 'Singapore', 'Bangkok', 'Dhaka', 'Colombo',
    'Tangerang', 'Jakarta', 'Tokyo', 'Chiba', 'Baghdad', 'Kuala Lumpur', 'Tehran', 'Lagos', 'Dushanbe', 'Phnom Penh', 'Doha'
  ];

  for (const c of cityList) {
    if (new RegExp('\\b' + c + '\\b', 'i').test(rawLoc) || (rawCity && new RegExp('\\b' + c + '\\b', 'i').test(rawCity))) {
      city = c === 'Bangalore' ? 'Bengaluru' : (c === 'Delhi' ? 'New Delhi' : (c === 'Noida' ? 'Greater Noida' : c));
      break;
    }
  }

  if (!city && parts.length >= 3) {
    city = parts[parts.length - 2].replace(/[0-9\-\s]+/g, ' ').trim();
  }
  if (!city && parts.length >= 2) {
    city = parts[1].replace(/[0-9\-\s]+/g, ' ').trim();
  }
  if (!city) city = rawCity && rawCity !== 'India' ? rawCity : 'India';

  // 2. Determine State
  let state = '';
  const stateMap = {
    'Maharashtra': /maharashtra/i,
    'Karnataka': /karnataka/i,
    'Tamil Nadu': /tamil nadu/i,
    'Gujarat': /gujarat/i,
    'Telangana': /telangana/i,
    'West Bengal': /west bengal/i,
    'Rajasthan': /rajasthan/i,
    'Uttar Pradesh': /uttar pradesh/i,
    'Haryana': /haryana/i,
    'Kerala': /kerala/i,
    'Madhya Pradesh': /madhya pradesh/i,
    'Punjab': /punjab/i,
    'Goa': /goa/i,
    'Bihar': /bihar/i,
    'Odisha': /odisha|orissa/i,
    'Assam': /assam/i,
    'Uttarakhand': /uttarakhand|uttaranchal/i,
    'Jharkhand': /jharkhand/i,
    'Chhattisgarh': /chhattisgarh/i,
    'Andhra Pradesh': /andhra pradesh/i,
    'Delhi NCR': /delhi|noida|gurgaon|gurugram/i,
    'California': /california|ca\b/i,
    'Florida': /florida|fl\b/i,
    'Illinois': /illinois|il\b/i,
    'Nevada': /nevada|nv\b/i,
    'Texas': /texas|tx\b/i,
    'New York': /new york|ny\b/i,
    'Scotland': /scotland/i,
    'Greater London': /london/i,
    'Dhaka Division': /dhaka/i,
    'Western Province': /colombo/i
  };

  for (const [stName, stRegex] of Object.entries(stateMap)) {
    if (stRegex.test(rawLoc)) {
      state = stName;
      break;
    }
  }

  if (!state) {
    if (city === 'Mumbai' || city === 'Pune' || city === 'Nashik') state = 'Maharashtra';
    else if (city === 'Bengaluru' || city === 'Mangalore' || city === 'Mysore') state = 'Karnataka';
    else if (city === 'Chennai' || city === 'Coimbatore' || city === 'Madurai') state = 'Tamil Nadu';
    else if (city === 'Hyderabad') state = 'Telangana';
    else if (city === 'Ahmedabad' || city === 'Gandhinagar' || city === 'Surat' || city === 'Vadodara' || city === 'Rajkot') state = 'Gujarat';
    else if (city === 'Kolkata') state = 'West Bengal';
    else if (city === 'New Delhi' || city === 'Greater Noida') state = 'Delhi NCR';
    else if (city === 'Jaipur') state = 'Rajasthan';
    else if (city === 'Lucknow' || city === 'Agra' || city === 'Varanasi' || city === 'Kanpur') state = 'Uttar Pradesh';
    else if (city === 'Indore' || city === 'Bhopal') state = 'Madhya Pradesh';
    else if (city === 'Kochi') state = 'Kerala';
    else if (city === 'Patna') state = 'Bihar';
    else if (city === 'Bhubaneswar') state = 'Odisha';
    else if (city === 'Guwahati') state = 'Assam';
    else if (city === 'Dehradun') state = 'Uttarakhand';
    else if (city === 'Ranchi') state = 'Jharkhand';
    else if (city === 'Raipur') state = 'Chhattisgarh';
    else if (city === 'Visakhapatnam' || city === 'Vijayawada') state = 'Andhra Pradesh';
    else if (city === 'Amritsar' || city === 'Jalandhar' || city === 'Ludhiana') state = 'Punjab';
    else if (city === 'Santa Barbara') state = 'California';
    else if (city === 'Chicago') state = 'Illinois';
    else if (city === 'Orlando') state = 'Florida';
    else if (city === 'Las Vegas') state = 'Nevada';
    else if (city === 'Glasgow') state = 'Scotland';
    else if (city === 'Dhaka') state = 'Dhaka Division';
    else if (city === 'Colombo') state = 'Western Province';
    else state = city;
  }

  // 3. Determine Country
  let country = parts.length > 1 ? parts[parts.length - 1] : (rawCity || 'India');
  country = country.replace(/[0-9\-\s]+/g, ' ').trim() || 'India';

  const indianHubs = /delhi|mumbai|bengaluru|bangalore|chennai|hyderabad|pune|ahmedabad|gandhinagar|kolkata|jaipur|lucknow|indore|coimbatore|surat|kochi|goa|chandigarh|maharashtra|gujarat|karnataka/i;
  const usHubs = /santa barbara|new york|chicago|las vegas|los angeles|san francisco|orlando|texas|california|san antonio/i;
  const ukHubs = /london|glasgow|birmingham|manchester|scotland/i;
  const germanyHubs = /frankfurt|munich|berlin|cologne|dusseldorf/i;
  const uaeHubs = /dubai|abu dhabi|sharjah/i;

  if (indianHubs.test(rawLoc) || indianHubs.test(rawCity) || indianHubs.test(city)) country = 'India';
  else if (usHubs.test(rawLoc) || usHubs.test(rawCity) || usHubs.test(city)) country = 'United States';
  else if (ukHubs.test(rawLoc) || ukHubs.test(rawCity) || ukHubs.test(city)) country = 'United Kingdom';
  else if (germanyHubs.test(rawLoc) || germanyHubs.test(rawCity) || germanyHubs.test(city)) country = 'Germany';
  else if (uaeHubs.test(rawLoc) || uaeHubs.test(rawCity) || uaeHubs.test(city)) country = 'United Arab Emirates';
  else if (/usa|united states|america/i.test(country) || /united states/i.test(rawLoc)) country = 'United States';
  else if (/uk|united kingdom|england|scotland|wales/i.test(country) || /united kingdom/i.test(rawLoc)) country = 'United Kingdom';
  else if (/denmark/i.test(country) || /denmark/i.test(rawLoc)) country = 'Denmark';
  else if (/canada/i.test(country) || /canada/i.test(rawLoc)) country = 'Canada';
  else if (/indonesia/i.test(country) || /indonesia/i.test(rawLoc)) country = 'Indonesia';
  else if (/japan/i.test(country) || /japan/i.test(rawLoc)) country = 'Japan';
  else if (/malaysia/i.test(country) || /malaysia/i.test(rawLoc)) country = 'Malaysia';
  else if (/iraq/i.test(country) || /iraq/i.test(rawLoc)) country = 'Iraq';
  else if (/spain/i.test(country) || /spain/i.test(rawLoc)) country = 'Spain';
  else if (/france/i.test(country) || /france/i.test(rawLoc)) country = 'France';
  else if (/germany/i.test(country) || /germany/i.test(rawLoc)) country = 'Germany';
  else if (/italy/i.test(country) || /italy/i.test(rawLoc)) country = 'Italy';
  else if (/russia/i.test(country) || /russia/i.test(rawLoc)) country = 'Russia';
  else if (/saudi arabia/i.test(country) || /saudi arabia/i.test(rawLoc)) country = 'Saudi Arabia';
  else if (/singapore/i.test(country) || /singapore/i.test(rawLoc)) country = 'Singapore';
  else if (/thailand/i.test(country) || /thailand/i.test(rawLoc)) country = 'Thailand';
  else if (/bangladesh/i.test(country) || /bangladesh/i.test(rawLoc)) country = 'Bangladesh';
  else if (/sri lanka/i.test(country) || /sri lanka/i.test(rawLoc)) country = 'Sri Lanka';
  else if (/nigeria/i.test(country) || /nigeria/i.test(rawLoc)) country = 'Nigeria';
  else if (/cambodia/i.test(country) || /cambodia/i.test(rawLoc)) country = 'Cambodia';
  else if (/qatar/i.test(country) || /qatar/i.test(rawLoc)) country = 'Qatar';
  else if (/tajikistan/i.test(country) || /tajikistan/i.test(rawLoc)) country = 'Tajikistan';
  if (country === city) country = 'India';

  // 4. Distinguish specific venue facility from city/state-level address
  const firstPart = (parts[0] || '').trim();
  const isCityOnly = parts.length <= 3 && (
    firstPart.toLowerCase() === city.toLowerCase() ||
    firstPart.toLowerCase() === (state || '').toLowerCase() ||
    firstPart.toLowerCase() === (country || '').toLowerCase() ||
    cityList.some(cl => cl.toLowerCase() === firstPart.toLowerCase()) ||
    firstPart.toLowerCase() === 'exhibition center'
  );

  const venueName = isCityOnly ? '' : firstPart;
  const fullAddress = rawLoc || (venueName ? `${venueName}, ${city}, ${country}` : `${city}, ${state ? `${state}, ` : ''}${country}`);

  return {
    venue: venueName,
    address: fullAddress,
    location: fullAddress,
    city: city,
    country: country,
    state: state,
    mapUrl: `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(fullAddress)}`
  };
}

async function _computeAggregatedOrganizers(forceRefresh = false) {
  const { default: wpDirectorySync } = await import('../services/WordPressDirectorySyncService.js');

  const [mongoEvents, mongoOrgs, deletedOrgs, deletedEvents, organizerUsersWithWorkEmail] = await Promise.all([
    wpDirectorySync.getFastStoredEvents({ forceRefresh }).catch(async (err) => {
      console.warn('[Admin] getFastStoredEvents fallback for organizers:', err.message);
      return Event.find(
        { status: { $ne: 'cancelled' } },
        'title slug venue city country startDate endDate timings banner wpPostId wpUrl isClaimed claimedBy organizer orgName orgEmail orgPhone orgAlternateEmails orgAlternatePhones orgWebsite orgDesc orgLogo categories status'
      )
        .limit(3500)
        .lean();
    }),
    Organization.find().select('name logo website description contact').lean(),
    DeletedOrganizer.find().select('name slugId').lean(),
    DeletedEvent.find().select('eventId slug wpPostId title').lean(),
    User.find({ role: 'organizer', workEmail: { $exists: true, $ne: '' } })
      .select('organization workEmail email')
      .lean()
  ]);

  const workEmailByOrgId = new Map();
  (organizerUsersWithWorkEmail || []).forEach((u) => {
    if (u.organization && u.workEmail) {
      workEmailByOrgId.set(String(u.organization), u.workEmail);
    }
  });

  const deletedNames = new Set((deletedOrgs || []).map(d => (d.name || '').toLowerCase().trim()));
  const deletedSlugIds = new Set((deletedOrgs || []).map(d => (d.slugId || '').toLowerCase().trim()));

  const deletedEventIds = new Set((deletedEvents || []).map(d => String(d.eventId || '').trim().toLowerCase()).filter(Boolean));
  const deletedEventSlugs = new Set((deletedEvents || []).map(d => String(d.slug || '').trim().toLowerCase()).filter(Boolean));
  const deletedEventPostIds = new Set((deletedEvents || []).map(d => String(d.wpPostId || '').trim().toLowerCase()).filter(Boolean));

  const isEventDeleted = (id, slug, _title, wpPostId) => {
    const sId = String(id || '').trim().toLowerCase();
    const sSlug = String(slug || '').trim().toLowerCase();
    const sPostId = String(wpPostId || '').trim().toLowerCase();

    if (sId && (deletedEventIds.has(sId) || deletedEventSlugs.has(sId) || deletedEventPostIds.has(sId))) return true;
    if (sSlug && (deletedEventSlugs.has(sSlug) || deletedEventIds.has(sSlug))) return true;
    if (sPostId && deletedEventPostIds.has(sPostId)) return true;
    return false;
  };

  const getOrgKey = (name) => (name || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '');
  const orgMap = {};

  // Initialize known organizers
  ORGANIZERS_KNOWN_METADATA.forEach(ko => {
    const kKey = ko.id || getOrgKey(ko.name);
    orgMap[kKey] = {
      id: ko.id || kKey,
      name: ko.name,
      shortName: ko.shortName,
      brandColor: ko.brandColor,
      accentColor: ko.accentColor,
      website: ko.website,
      logoUrl: ko.logoUrl || null,
      badge: ko.badge,
      type: ko.type,
      scope: ko.scope,
      email: '',
      phone: '',
      isRegisteredTenant: false,
      events: []
    };
  });

  // Merge registered MongoDB Organizations & index by ID for O(1) lookup
  const mongoOrgsById = new Map();
  mongoOrgs.forEach(mo => {
    mongoOrgsById.set(String(mo._id), mo);
    const moKey = getOrgKey(mo.name);
    const matchedKnown = orgMap[moKey] || Object.values(orgMap).find(o =>
      o.name.toLowerCase() === mo.name.toLowerCase() ||
      (mo.name.toLowerCase().includes('global tech') && o.name.toLowerCase().includes('global tech'))
    );
    const tenantWorkEmail = workEmailByOrgId.get(String(mo._id)) || '';
    if (matchedKnown) {
      matchedKnown.logoUrl = mo.logo || matchedKnown.logoUrl;
      matchedKnown.website = mo.website || matchedKnown.website;
      matchedKnown.email = mo.contact?.email || matchedKnown.email;
      if (tenantWorkEmail) matchedKnown.workEmail = tenantWorkEmail;
      matchedKnown.phone = mo.contact?.phone || matchedKnown.phone;
      matchedKnown.isRegisteredTenant = true;
      matchedKnown.tenantId = String(mo._id);
    } else {
      const colors = getDynamicBrandColors(mo.name);
      orgMap[moKey] = {
        id: moKey,
        name: mo.name,
        shortName: mo.name,
        brandColor: colors.brand,
        accentColor: colors.accent,
        website: mo.website || '',
        logoUrl: mo.logo || null,
        badge: 'Registered Tenant',
        type: 'independent',
        scope: mo.description || 'Registered platform tenant organizer hosting enterprise expos.',
        email: mo.contact?.email || '',
        workEmail: tenantWorkEmail,
        phone: mo.contact?.phone || '',
        isRegisteredTenant: true,
        tenantId: String(mo._id),
        events: []
      };
    }
  });

  function resolveOrganizer(rawName) {
    const clean = (rawName || '').trim();
    if (!clean || clean === 'Verified Organizer') {
      return 'VisitExpo Verified Partner Expos';
    }
    for (const ko of ORGANIZERS_KNOWN_METADATA) {
      if (ko.aliases.some(rgx => rgx.test(clean))) {
        return ko.name;
      }
    }
    return clean;
  }

  // Process Events with slug deduplication
  const processedSlugs = new Set();

  (mongoEvents || []).forEach(me => {
    if (isEventDeleted(me._id, me.slug, me.title, me.wpPostId)) return;

    if (me.slug && processedSlugs.has(me.slug)) return;
    if (me.slug) processedSlugs.add(me.slug);

    let orgName = me.orgName || me.organizerName;
    const orgRefId = me.organizer && typeof me.organizer === 'object' ? me.organizer._id : me.organizer || me.organization;
    if (orgRefId) {
      const parentOrg = mongoOrgsById.get(String(orgRefId));
      if (parentOrg && parentOrg.name) {
        orgName = parentOrg.name;
      }
    }

    if (!orgName || orgName === 'Platform Tenant' || orgName === 'Verified Organizer' || orgName === 'VisitExpo Verified Organizer') {
      orgName = 'VisitExpo Verified Partner Expos';
    }

    const resolvedName = resolveOrganizer(orgName);
    const orgKey = getOrgKey(resolvedName);

    if (!orgMap[orgKey]) {
      const colors = getDynamicBrandColors(resolvedName);
      orgMap[orgKey] = {
        id: orgKey,
        name: resolvedName,
        shortName: resolvedName,
        brandColor: colors.brand,
        accentColor: colors.accent,
        website: me.orgWebsite || '',
        logoUrl: me.orgLogo || null,
        badge: resolvedName === 'VisitExpo Verified Partner Expos' ? 'Partner Fairs' : 'Platform Tenant',
        type: resolvedName === 'VisitExpo Verified Partner Expos' ? 'national' : 'independent',
        scope: me.orgDesc || 'Platform registered organizer hosting verified conventions.',
        email: me.orgEmail || '',
        phone: me.orgPhone || '',
        alternateEmails: Array.isArray(me.orgAlternateEmails) ? me.orgAlternateEmails.filter(Boolean) : [],
        alternatePhones: Array.isArray(me.orgAlternatePhones) ? me.orgAlternatePhones.filter(Boolean) : [],
        isRegisteredTenant: true,
        events: []
      };
    } else {
      if (!orgMap[orgKey].website && me.orgWebsite) orgMap[orgKey].website = me.orgWebsite;
      if (!orgMap[orgKey].email && me.orgEmail) orgMap[orgKey].email = me.orgEmail;
      if (!orgMap[orgKey].phone && me.orgPhone) orgMap[orgKey].phone = me.orgPhone;
      if (Array.isArray(me.orgAlternateEmails) && me.orgAlternateEmails.length > 0) {
        orgMap[orgKey].alternateEmails = Array.from(
          new Set([...(orgMap[orgKey].alternateEmails || []), ...me.orgAlternateEmails.filter(Boolean)])
        );
      }
      if (Array.isArray(me.orgAlternatePhones) && me.orgAlternatePhones.length > 0) {
        orgMap[orgKey].alternatePhones = Array.from(
          new Set([...(orgMap[orgKey].alternatePhones || []), ...me.orgAlternatePhones.filter(Boolean)])
        );
      }
      if ((!orgMap[orgKey].scope || orgMap[orgKey].scope.length < 30) && me.orgDesc) {
        orgMap[orgKey].scope = me.orgDesc;
      }
    }

    const realMongoImg = me.banner || me.coverImage || me.thumbnail || me.image || getWpImage(me.slug, me._id, me.wpPostId, me.title);
    const formattedDates = me.startDate
      ? me.endDate && new Date(me.endDate).toDateString() !== new Date(me.startDate).toDateString()
        ? `${new Date(me.startDate).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })} – ${new Date(me.endDate).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })}`
        : new Date(me.startDate).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })
      : 'Upcoming';

    orgMap[orgKey].events.push({
      id: String(me._id),
      title: me.title,
      slug: me.slug,
      category: Array.isArray(me.categories) && me.categories[0] ? me.categories[0] : (me.category || me.categories || 'Trade & Industry'),
      venue: me.venue || 'Convention Center',
      city: me.city || 'India',
      country: me.country || 'India',
      timings: me.timings || '09:00 AM - 06:00 PM',
      image: realMongoImg,
      banner: realMongoImg,
      startDate: me.startDate,
      endDate: me.endDate,
      dates: formattedDates,
      organizer: resolvedName,
      orgName: (me.orgName && me.orgName !== 'Verified Organizer') ? me.orgName : resolvedName,
      orgEmail: me.orgEmail || orgMap[orgKey].email || '',
      orgPhone: me.orgPhone || orgMap[orgKey].phone || '',
      orgAlternateEmails: Array.isArray(me.orgAlternateEmails) ? me.orgAlternateEmails.filter(Boolean) : [],
      orgAlternatePhones: Array.isArray(me.orgAlternatePhones) ? me.orgAlternatePhones.filter(Boolean) : [],
      claimedBy: me.claimedBy ? String(me.claimedBy) : null,
      organizerId: me.claimedBy ? String(me.claimedBy) : (orgRefId ? String(orgRefId) : (orgMap[orgKey].tenantId || orgKey)),
      status: me.status || 'published',
      wpUrl: me.wpUrl || '',
      isWordPress: Boolean(me.wpPostId)
    });
  });

  const normalize = (s) => (s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  const deletedNormList = Array.from(new Set([
    ...Array.from(deletedNames).map(normalize),
    ...Array.from(deletedSlugIds).map(normalize)
  ])).filter(Boolean);

  const organizers = Object.values(orgMap)
    .filter(o => {
      const oName = (o.name || '').toLowerCase().trim();
      const oId = (o.id || '').toLowerCase().trim();
      const oShortName = (o.shortName || '').toLowerCase().trim();
      if (
        deletedNames.has(oName) ||
        deletedNames.has(oShortName) ||
        deletedSlugIds.has(oId) ||
        deletedSlugIds.has(oName) ||
        oId === 'global-tech-events'
      ) {
        return false;
      }
      const normName = normalize(oName);
      const normId = normalize(oId);
      const normShort = normalize(oShortName);
      for (const d of deletedNormList) {
        if (normName === d || normId === d || normShort === d) return false;
        if (normName.startsWith(d) || d.startsWith(normName) || normId.startsWith(d) || d.startsWith(normId)) return false;
      }
      if (normId.includes('globaltech') || normName.includes('globaltech')) return false;
      return true;
    })
    .map(o => ({
      ...o,
      count: o.events.length,
      events: [...o.events].sort((a, b) => {
        const tA = a.startDate ? new Date(a.startDate).getTime() : 0;
        const tB = b.startDate ? new Date(b.startDate).getTime() : 0;
        return tB - tA;
      })
    }))
    .sort((a, b) => b.count - a.count);

  const totalEvents = organizers.reduce((sum, o) => sum + o.count, 0);

  const result = {
    totalOrganizers: organizers.length,
    totalEvents: totalEvents,
    internationalCount: organizers.filter(o => o.type === 'international').length,
    nationalCount: organizers.filter(o => o.type === 'national').length,
    organizers: organizers
  };

  organizersCache = {
    data: result,
    timestamp: Date.now(),
    ttl: 5 * 60 * 1000
  };

  return result;
}

export async function getAggregatedOrganizers(forceRefresh = false) {
  const now = Date.now();
  const ttl = organizersCache.ttl || 5 * 60 * 1000;
  const isFresh = Boolean(organizersCache.data) && (now - organizersCache.timestamp < ttl);

  if (!forceRefresh && isFresh) {
    return organizersCache.data;
  }

  if (!forceRefresh && organizersCache.data) {
    if (!organizersInFlight) {
      organizersInFlight = _computeAggregatedOrganizers(false)
        .catch((err) => {
          console.warn('[Admin] Background organizers refresh failed:', err.message);
          return organizersCache.data;
        })
        .finally(() => {
          organizersInFlight = null;
        });
    }
    return organizersCache.data;
  }

  if (organizersInFlight) {
    return organizersInFlight;
  }

  organizersInFlight = _computeAggregatedOrganizers(forceRefresh).finally(() => {
    organizersInFlight = null;
  });

  return organizersInFlight;
}

const router = express.Router();

// Wrap all admin routes in protect and authorize platform administrators and subadmins
router.use(protect);
router.use(authorize('super_admin', 'sub_admin', 'admin'));

// @desc    Get admin dashboard summary KPIs
// @route   GET /api/admin/dashboard
async function _computeDashboardAnalytics() {
  const [
    totalUsers,
    totalOrganizations,
    totalEvents,
    activeSubscriptions,
    completedOrders,
    pendingOrganizers,
    pendingExhibitors,
    pendingClaims,
    pendingEvents,
    newContactInquiries,
    totalEngagements,
    totalVisitors,
    subscriptions,
    recentInquiries,
    rawTotalSponsors,
    rawRecentSponsors,
    dbOrgs,
    orgUsers,
    categoriesSummary
  ] = await Promise.all([
    User.countDocuments(),
    Organization.countDocuments(),
    Event.countDocuments(),
    Subscription.countDocuments({ status: 'active' }),
    Order.find({ status: 'completed' }).select('totalAmount createdAt').sort({ createdAt: 1 }).lean(),
    Promise.resolve(0),
    Exhibitor.countDocuments({ status: 'pending' }),
    Event.countDocuments({ isClaimed: true, status: 'draft' }),
    Event.countDocuments({ status: 'draft', isClaimed: { $ne: true } }),
    ContactMessage.countDocuments({ status: 'new' }),
    EventEngagement.countDocuments(),
    Visitor.countDocuments(),
    Subscription.find({ status: 'active' }).select('plan').lean(),
    ContactMessage.find().sort({ createdAt: -1 }).limit(6).lean(),
    Sponsor.countDocuments(),
    Sponsor.find().sort({ createdAt: -1 }).limit(6).lean(),
    Organization.find()
      .select('name contact address subscription teamMembers createdAt')
      .populate('teamMembers.user', 'name email phone')
      .populate('subscription', 'plan status')
      .sort({ createdAt: -1 })
      .limit(100)
      .lean(),
    User.find({ role: 'organizer' })
      .select('name email organization isSuspended createdAt')
      .sort({ createdAt: -1 })
      .limit(100)
      .lean(),
    Promise.race([
      getAggregatedCategories(),
      new Promise((resolve) =>
        setTimeout(() => resolve({ totalCategories: 11, totalEvents: 0, categories: [] }), 2500)
      )
    ]).catch((catErr) => {
      console.warn('Dashboard categories fetch warning:', catErr.message);
      return { totalCategories: 11, totalEvents: 0, categories: [] };
    })
  ]);

  // Sum revenue from real completed orders
  const totalRevenue = completedOrders.reduce((sum, order) => sum + (order.totalAmount || 0), 0);

  // Group real monthly revenue
  const monthsOrderMap = {};
  completedOrders.forEach((o) => {
    if (o.createdAt) {
      const d = new Date(o.createdAt);
      const key = d.toLocaleString('en-US', { month: 'short' });
      monthsOrderMap[key] = (monthsOrderMap[key] || 0) + (o.totalAmount || 0);
    }
  });

  const now = new Date();
  const monthlyRevenue = [];
  for (let i = 5; i >= 0; i--) {
    const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
    const mName = d.toLocaleString('en-US', { month: 'short' });
    monthlyRevenue.push({
      month: mName,
      revenue: monthsOrderMap[mName] || 0
    });
  }
  // If all rolling months have 0 but orders exist in another month, include all active order months
  if (monthlyRevenue.every(m => m.revenue === 0) && Object.keys(monthsOrderMap).length > 0) {
    monthlyRevenue.length = 0;
    Object.keys(monthsOrderMap).forEach(mName => {
      monthlyRevenue.push({ month: mName, revenue: monthsOrderMap[mName] });
    });
  }

  // Get active subscription packages breakdown
  const packagesCount = {
    free: 0,
    growth: 0,
    enterprise: 0
  };

  subscriptions.forEach((sub) => {
    if (packagesCount[sub.plan] !== undefined) {
      packagesCount[sub.plan]++;
    }
  });

  // Real platform tenants on Free tier: all organizations not currently on paid growth/enterprise plan
  const paidCount = packagesCount.growth + packagesCount.enterprise;
  packagesCount.free = Math.max(totalOrganizations - paidCount, 0) + packagesCount.free;

  const totalSponsors = rawTotalSponsors === 0 ? INITIAL_SPONSORS.length : rawTotalSponsors;
  const recentSponsors = (!rawRecentSponsors || rawRecentSponsors.length === 0)
    ? INITIAL_SPONSORS.slice(0, 6)
    : rawRecentSponsors;

  const recentTenants = [];
  const seenOrgNames = new Set();

  dbOrgs.forEach((org) => {
    const ownerUser = org.teamMembers?.[0]?.user;
    const ownerName = ownerUser?.name || org.contact?.email?.split('@')[0] || 'Organization Admin';
    const ownerContact = ownerUser?.email || org.contact?.email || 'N/A';
    seenOrgNames.add(org.name.toLowerCase().trim());

    recentTenants.push({
      id: String(org._id),
      name: org.name,
      owner: `${ownerName} (${ownerContact})`,
      org: org.address?.city ? `${org.address.city}, India` : 'Registered Tenant',
      plan: org.subscription?.plan || 'free',
      status: org.subscription?.status || 'active',
      signed: org.createdAt ? new Date(org.createdAt).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }) : 'Recent'
    });
  });

  orgUsers.forEach((u) => {
    const derivedOrgName = u.organization?.name || (u.email?.includes('@indiandjexpo.com') ? 'Indian DJ Expo' : u.email?.includes('@techhubexpo.com') ? 'TechHub Expo' : `${u.name}'s Events`);
    if (!seenOrgNames.has(derivedOrgName.toLowerCase().trim())) {
      seenOrgNames.add(derivedOrgName.toLowerCase().trim());
      recentTenants.push({
        id: String(u._id),
        name: derivedOrgName,
        owner: `${u.name} (${u.email})`,
        org: 'Organizer Account',
        plan: 'free',
        status: u.isSuspended ? 'suspended' : 'active',
        signed: u.createdAt ? new Date(u.createdAt).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }) : 'Recent'
      });
    }
  });

  const totalAttendees = totalEngagements + totalVisitors;

  const analytics = {
    kpis: {
      totalUsers,
      totalOrganizations,
      totalEvents: categoriesSummary.totalEvents || totalEvents,
      activeSubscriptions,
      totalRevenue,
      pendingOrganizers,
      pendingExhibitors,
      pendingClaims,
      pendingEvents,
      newContactInquiries,
      totalCategories: categoriesSummary.totalCategories || 11,
      totalSponsors,
      totalAttendees
    },
    packagesBreakdown: packagesCount,
    categoryBreakdown: (categoriesSummary.categories || []).map(c => ({
      name: c.name,
      slug: c.slug,
      count: c.count,
      color: c.color,
      bg: c.bg,
      icon: c.icon
    })),
    monthlyRevenue,
    recentTenants,
    recentSponsors: recentSponsors.map(sp => ({
      _id: sp._id,
      name: sp.name,
      tier: sp.tier,
      expo: sp.eventTitle || sp.expo || 'Partner Trade Expo',
      logo: sp.logo,
      website: sp.website,
      color: sp.tier === 'platinum' ? 'text-purple-500 bg-purple-500/10' : sp.tier === 'gold' ? 'text-amber-500 bg-amber-500/10' : 'text-slate-500 bg-slate-500/10'
    })),
    recentInquiries
  };

  dashboardCache = {
    data: analytics,
    timestamp: Date.now(),
    ttl: 60 * 1000
  };

  return analytics;
}

export async function warmDashboardCache() {
  try {
    if (dashboardCache.data) return dashboardCache.data;
    if (!dashboardInFlight) {
      dashboardInFlight = _computeDashboardAnalytics().finally(() => {
        dashboardInFlight = null;
      });
    }
    return await dashboardInFlight;
  } catch (err) {
    console.warn('[Admin] Dashboard pre-warm warning:', err.message);
    return null;
  }
}

router.get('/dashboard', async (req, res, next) => {
  try {
    const now = Date.now();
    const forceRefresh = req.query.refresh === 'true';

    if (!forceRefresh && dashboardCache.data && (now - dashboardCache.timestamp < dashboardCache.ttl)) {
      return res.status(200).json({ success: true, analytics: dashboardCache.data });
    }

    if (!forceRefresh && dashboardCache.data) {
      if (!dashboardInFlight) {
        dashboardInFlight = _computeDashboardAnalytics()
          .catch((err) => {
            console.warn('[Admin] Background dashboard refresh failed:', err.message);
            return dashboardCache.data;
          })
          .finally(() => {
            dashboardInFlight = null;
          });
      }
      return res.status(200).json({ success: true, analytics: dashboardCache.data });
    }

    if (!dashboardInFlight) {
      dashboardInFlight = _computeDashboardAnalytics().finally(() => {
        dashboardInFlight = null;
      });
    }

    const analytics = await dashboardInFlight;
    res.status(200).json({
      success: true,
      analytics
    });
  } catch (error) {
    next(error);
  }
});

// @desc    Get all event categories and their grouped events
// @route   GET /api/admin/categories
router.get('/categories', async (req, res, next) => {
  try {
    const forceRefresh = req.query.refresh === 'true' || !!req.query.t;
    const data = await getAggregatedCategories({ forceRefresh });
    res.status(200).json({
      success: true,
      data
    });
  } catch (error) {
    next(error);
  }
});

// @desc    Update/edit a category (name, scope, description, subSectors, topHubs, color) & cascade rename to events
// @route   PUT /api/admin/categories/:identifier
router.put('/categories/:identifier', async (req, res) => {
  try {
    const rawIdentifier = decodeURIComponent(String(req.params.identifier || '')).trim();
    if (!rawIdentifier) {
      return res.status(400).json({ success: false, error: 'Category identifier is required.' });
    }

    const { name, description, scope, subSectors, topHubs, color, icon, originalName } = req.body || {};
    const escapedId = rawIdentifier.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

    let category = null;
    if (/^[0-9a-fA-F]{24}$/.test(rawIdentifier)) {
      category = await Category.findById(rawIdentifier);
    }
    if (!category) {
      category = await Category.findOne({
        $or: [
          { slug: rawIdentifier.toLowerCase() },
          { name: { $regex: new RegExp(`^${escapedId}$`, 'i') } }
        ]
      });
    }

    const coreMatch = CATEGORIES_META.find(
      (c) =>
        c.slug.toLowerCase() === rawIdentifier.toLowerCase() ||
        c.name.toLowerCase() === rawIdentifier.toLowerCase() ||
        (originalName && c.name.toLowerCase() === String(originalName).trim().toLowerCase())
    );

    const previousName = category?.name || coreMatch?.name || String(originalName || rawIdentifier).trim();
    const nextName = (name !== undefined ? String(name) : previousName).trim();
    if (!nextName) {
      return res.status(400).json({ success: false, error: 'Category name cannot be empty.' });
    }

    const slugifyCat = (text) =>
      String(text || '')
        .toLowerCase()
        .trim()
        .replace(/[^\w\s-]/g, '')
        .replace(/[\s_-]+/g, '-')
        .replace(/^-+|-+$/g, '');

    const nextSlug = slugifyCat(nextName) || category?.slug || coreMatch?.slug || `cat-${Date.now()}`;
    const escapedNextName = nextName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const duplicate = await Category.findOne({
      ...(category ? { _id: { $ne: category._id } } : {}),
      $or: [
        { name: { $regex: new RegExp(`^${escapedNextName}$`, 'i') } },
        { slug: nextSlug }
      ]
    });
    if (duplicate) {
      return res.status(409).json({
        success: false,
        error: `Another category named "${duplicate.name}" already exists.`
      });
    }

    const normalizedSubSectors = Array.isArray(subSectors)
      ? subSectors.map((s) => String(s).trim()).filter(Boolean)
      : typeof subSectors === 'string'
        ? subSectors.split(',').map((s) => s.trim()).filter(Boolean)
        : undefined;

    const normalizedTopHubs = Array.isArray(topHubs)
      ? topHubs.map((h) => String(h).trim()).filter(Boolean)
      : typeof topHubs === 'string'
        ? topHubs.split(',').map((h) => h.trim()).filter(Boolean)
        : undefined;

    if (category) {
      category.name = nextName;
      category.slug = coreMatch ? category.slug || coreMatch.slug : nextSlug;
      if (description !== undefined) category.description = String(description).trim();
      if (scope !== undefined) category.scope = String(scope).trim();
      if (normalizedSubSectors !== undefined) category.subSectors = normalizedSubSectors;
      if (normalizedTopHubs !== undefined) category.topHubs = normalizedTopHubs;
      if (color !== undefined && String(color).trim()) category.color = String(color).trim();
      if (icon !== undefined && String(icon).trim()) category.icon = String(icon).trim();
      await category.save();
    } else {
      category = await Category.create({
        name: nextName,
        slug: coreMatch ? coreMatch.slug : nextSlug,
        isCustom: !coreMatch,
        description:
          description !== undefined
            ? String(description).trim()
            : coreMatch?.scope || `Exhibitions and expos specialized in ${nextName}.`,
        scope:
          scope !== undefined
            ? String(scope).trim()
            : coreMatch?.scope || `Trade shows and exhibitions in ${nextName}.`,
        subSectors:
          normalizedSubSectors !== undefined
            ? normalizedSubSectors
            : coreMatch?.subSectors || ['General ' + nextName],
        topHubs:
          normalizedTopHubs !== undefined
            ? normalizedTopHubs
            : coreMatch?.topHubs || ['New Delhi', 'Mumbai', 'Bengaluru'],
        icon: icon || coreMatch?.icon || 'Tag',
        color: color || coreMatch?.color || '#f59e0b'
      });
    }

    // Cascade category rename across all MongoDB events referencing previousName
    let updatedEventsCount = 0;
    if (previousName && previousName !== nextName) {
      const escapedPrev = previousName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const prevRegex = new RegExp(`^${escapedPrev}$`, 'i');
      const matchedEvents = await Event.find({
        $or: [{ category: prevRegex }, { categories: prevRegex }]
      }).select('_id category categories');

      const bulkOps = matchedEvents.map((ev) => {
        const nextCats = Array.from(
          new Set(
            (Array.isArray(ev.categories) ? ev.categories : [])
              .map((c) => (prevRegex.test(String(c || '').trim()) ? nextName : c))
              .filter(Boolean)
          )
        );
        if (!nextCats.includes(nextName)) nextCats.unshift(nextName);
        return {
          updateOne: {
            filter: { _id: ev._id },
            update: {
              $set: {
                category: prevRegex.test(String(ev.category || '').trim()) ? nextName : ev.category || nextName,
                categories: nextCats
              }
            }
          }
        };
      });

      if (bulkOps.length > 0) {
        const bulkRes = await Event.bulkWrite(bulkOps, { ordered: false });
        updatedEventsCount = bulkRes.modifiedCount || bulkOps.length;
      }
    }

    categoriesCache = { data: null, timestamp: 0, ttl: 0 };

    return res.status(200).json({
      success: true,
      message: `Category "${nextName}" updated successfully${updatedEventsCount > 0 ? ` (${updatedEventsCount} events updated)` : ''}.`,
      updatedEventsCount,
      data: category
    });
  } catch (err) {
    console.error('Update category error:', err);
    return res.status(500).json({ success: false, error: err.message });
  }
});

// @desc    Delete a custom category
// @route   DELETE /api/admin/categories/:identifier
router.delete('/categories/:identifier', async (req, res) => {
  try {
    const { identifier } = req.params;
    let category = null;
    if (identifier.match(/^[0-9a-fA-F]{24}$/)) {
      category = await Category.findById(identifier);
    }
    if (!category) {
      category = await Category.findOne({
        $or: [
          { slug: identifier.toLowerCase() },
          { name: { $regex: new RegExp(`^${identifier}$`, 'i') } }
        ]
      });
    }

    const catName = category ? category.name : identifier;
    const isDefault = CATEGORIES_META.some(
      c => c.name.toLowerCase() === catName.toLowerCase() || c.slug === identifier.toLowerCase()
    );
    if (isDefault) {
      return res.status(400).json({
        success: false,
        error: `Cannot delete standard core category "${catName}". Only custom categories can be deleted.`
      });
    }

    if (category) {
      await Category.findByIdAndDelete(category._id);
    }

    // Reassign any MongoDB events in this deleted custom category to fallback 'Trade & Industry'
    await Event.updateMany(
      {
        $or: [
          { category: catName },
          { categories: catName }
        ]
      },
      {
        $pull: { categories: catName },
        $set: { category: 'Trade & Industry' }
      }
    );
    await Event.updateMany(
      {
        category: 'Trade & Industry',
        categories: { $nin: ['Trade & Industry'] }
      },
      {
        $push: { categories: 'Trade & Industry' }
      }
    );

    categoriesCache = { data: null, timestamp: 0, ttl: 0 };

    return res.json({
      success: true,
      message: `Custom category "${catName}" was deleted and its events were reassigned to Trade & Industry.`
    });
  } catch (err) {
    console.error('Delete custom category error:', err);
    return res.status(500).json({ success: false, error: err.message });
  }
});

// @desc    Get all organizers and their grouped events directory
// @route   GET /api/admin/organizers-directory
router.get('/organizers-directory', async (req, res, next) => {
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

// @desc    Delete an organizer permanently
// @route   DELETE /api/admin/organizers/:id
router.delete('/organizers/:id', async (req, res, next) => {
  try {
    const orgParam = req.params.id; // slugId or Mongo ID
    const { name, deleteEvents } = req.body || {};
    const callerId = req.user?.id && mongoose.isValidObjectId(req.user.id) ? req.user.id : null;

    // Resolve target organizer name
    const resolvedName = (name || orgParam.replace(/-/g, ' ')).trim();
    const cleanSlug = (orgParam || '').toLowerCase().trim();

    // 1. Record in DeletedOrganizer to permanently exclude from aggregations
    await DeletedOrganizer.findOneAndUpdate(
      {
        $or: [
          { slugId: cleanSlug },
          { name: { $regex: `^${resolvedName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, $options: 'i' } }
        ]
      },
      {
        name: resolvedName,
        slugId: cleanSlug,
        deletedAt: new Date(),
        deletedBy: callerId,
        reason: 'Deleted by Super Admin'
      },
      { upsert: true, new: true, setDefaultsOnInsert: true }
    );

    // 2. Check if a matching registered Organization document exists in MongoDB
    const orgDoc = await Organization.findOne({
      $or: [
        { _id: mongoose.isValidObjectId(orgParam) ? orgParam : null },
        { name: { $regex: `^${resolvedName}$`, $options: 'i' } }
      ]
    });

    if (orgDoc) {
      const orgId = orgDoc._id;
      // Disassociate users linked to this organization
      await User.updateMany(
        { organization: orgId },
        { $set: { organization: null } }
      );

      // Disassociate exhibitors linked to this organization
      await Exhibitor.updateMany(
        { organization: orgId },
        { $set: { organization: null } }
      );

      // Handle events
      if (deleteEvents) {
        await Event.deleteMany({ organizer: orgId });
      } else {
        await Event.updateMany(
          { organizer: orgId },
          { $set: { organizer: null, orgName: 'VisitExpo Verified Partner Expos' } }
        );
      }

      await Organization.findByIdAndDelete(orgId);
    } else {
      // If no registered Organization doc, handle Mongo events matching this organizer name
      if (deleteEvents) {
        await Event.deleteMany({
          $or: [
            { orgName: { $regex: `^${resolvedName}$`, $options: 'i' } },
            { organizerName: { $regex: `^${resolvedName}$`, $options: 'i' } }
          ]
        });
      } else {
        await Event.updateMany(
          {
            $or: [
              { orgName: { $regex: `^${resolvedName}$`, $options: 'i' } },
              { organizerName: { $regex: `^${resolvedName}$`, $options: 'i' } }
            ]
          },
          { $set: { orgName: 'VisitExpo Verified Partner Expos', organizerName: 'VisitExpo Verified Partner Expos' } }
        );
      }
    }

    // 3. Invalidate organizers cache
    organizersCache = {
      data: null,
      timestamp: 0,
      ttl: 5 * 60 * 1000
    };

    res.status(200).json({
      success: true,
      message: `Organizer "${resolvedName}" has been permanently deleted.`,
      deletedId: orgParam
    });
  } catch (error) {
    next(error);
  }
});

// @desc    Get all sponsors with tier breakdown and sponsored event
// @route   GET /api/admin/sponsors
router.get('/sponsors', async (req, res, next) => {
  try {
    let sponsors = await Sponsor.find()
      .populate('event', 'title slug venue city startDate endDate')
      .sort({ createdAt: -1 });

    if (!sponsors || sponsors.length === 0) {
      try {
        await Sponsor.insertMany(INITIAL_SPONSORS);
        sponsors = await Sponsor.find()
          .populate('event', 'title slug venue city startDate endDate')
          .sort({ createdAt: -1 });
      } catch (seedErr) {
        console.warn('Sponsor auto-seed note:', seedErr.message);
        return res.status(200).json({
          success: true,
          count: INITIAL_SPONSORS.length,
          data: INITIAL_SPONSORS
        });
      }
    }

    res.status(200).json({
      success: true,
      count: sponsors.length,
      data: sponsors
    });
  } catch (error) {
    next(error);
  }
});

// @desc    Create a new sponsor
// @route   POST /api/admin/sponsors
router.post('/sponsors', async (req, res, next) => {
  try {
    const { name, logo, website, tier, isExhibitor, boothDetails, contactPerson, eventTitle, eventId } = req.body;

    if (!name) {
      return res.status(400).json({ success: false, error: 'Sponsor company name is required' });
    }

    const sponsor = await Sponsor.create({
      name,
      logo: logo || 'https://images.unsplash.com/photo-1540575467063-178a50c2df87?q=80&w=200&auto=format&fit=crop',
      website: website || '',
      tier: tier || 'silver',
      isExhibitor: Boolean(isExhibitor),
      boothDetails: boothDetails || {},
      contactPerson: contactPerson || {},
      eventTitle: eventTitle || '',
      eventId: eventId || ''
    });

    res.status(201).json({
      success: true,
      message: 'Sponsor partner registered successfully',
      data: sponsor
    });
  } catch (error) {
    next(error);
  }
});

// @desc    Update an existing sponsor
// @route   PUT /api/admin/sponsors/:id
router.put('/sponsors/:id', async (req, res, next) => {
  try {
    const { name, logo, website, tier, isExhibitor, boothDetails, contactPerson, eventTitle, eventId } = req.body;
    const sponsor = await Sponsor.findById(req.params.id);
    if (!sponsor) {
      return res.status(404).json({ success: false, error: 'Sponsor record not found' });
    }

    if (name !== undefined && String(name).trim()) sponsor.name = String(name).trim();
    if (logo !== undefined) sponsor.logo = String(logo).trim() || sponsor.logo;
    if (website !== undefined) sponsor.website = String(website).trim();
    if (tier !== undefined) sponsor.tier = tier;
    if (isExhibitor !== undefined) sponsor.isExhibitor = Boolean(isExhibitor);
    if (boothDetails !== undefined) sponsor.boothDetails = boothDetails;
    if (contactPerson !== undefined) sponsor.contactPerson = contactPerson;
    if (eventTitle !== undefined) sponsor.eventTitle = String(eventTitle).trim();
    if (eventId !== undefined) sponsor.eventId = String(eventId).trim();

    await sponsor.save();

    res.status(200).json({
      success: true,
      message: 'Sponsor partner updated successfully',
      data: sponsor
    });
  } catch (error) {
    next(error);
  }
});

// @desc    Delete a sponsor
// @route   DELETE /api/admin/sponsors/:id
router.delete('/sponsors/:id', async (req, res, next) => {
  try {
    const sponsor = await Sponsor.findByIdAndDelete(req.params.id);
    if (!sponsor) {
      return res.status(404).json({ success: false, error: 'Sponsor record not found' });
    }
    res.status(200).json({
      success: true,
      message: 'Sponsor record removed successfully'
    });
  } catch (error) {
    next(error);
  }
});

// Helper to safely extract caller user ID from Authorization header
function getCallerId(req) {
  try {
    const authHeader = req.headers.authorization;
    if (authHeader && authHeader.startsWith('Bearer ')) {
      const token = authHeader.split(' ')[1];
      const decoded = verifyAccessToken(token);
      return decoded?.id || null;
    }
  } catch (e) {
    // Ignore invalid/expired token in helper
  }
  return null;
}

// @desc    Get all users (paginated + search + role, status, verification & dateRange filters)
// @route   GET /api/admin/users
router.get('/users', async (req, res, next) => {
  try {
    const { search, role, status, verification, dateRange, page, limit } = req.query;
    const query = {};

    const now = new Date();
    const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const diffToMonday = (now.getDay() + 6) % 7;
    const startOfWeek = new Date(now.getFullYear(), now.getMonth(), now.getDate() - diffToMonday);
    const startOfMonth = new Date(now.getFullYear(), now.getMonth(), 1);

    if (dateRange && dateRange !== 'all') {
      if (dateRange === 'today') {
        query.createdAt = { $gte: startOfToday };
      } else if (dateRange === 'week') {
        query.createdAt = { $gte: startOfWeek };
      } else if (dateRange === 'month') {
        query.createdAt = { $gte: startOfMonth };
      }
    }

    if (role && role !== 'all') {
      query.role = role;
    }

    if (status && status !== 'all') {
      if (status === 'suspended') {
        query.$or = [{ isSuspended: true }, { status: 'suspended' }];
      } else if (status === 'active') {
        query.$and = [{ isSuspended: { $ne: true } }, { status: { $ne: 'suspended' } }];
      }
    }

    // Ensure all registered users (Email OTP & Google Auth) have isEmailVerified set to true
    await User.updateMany(
      { isEmailVerified: { $ne: true }, email: { $exists: true, $nin: [null, ''] } },
      { $set: { isEmailVerified: true } }
    ).catch(() => {});

    if (verification === 'email_verified') {
      query.$and = query.$and || [];
      query.$and.push({
        $or: [
          { isEmailVerified: true },
          { isVerified: true },
          { authProvider: 'google' }
        ]
      });
    } else if (verification === 'email_unverified') {
      query.isEmailVerified = false;
      query.isVerified = false;
      query.authProvider = { $ne: 'google' };
    } else if (verification === 'phone_verified') {
      query.isPhoneVerified = true;
    } else if (verification === 'phone_unverified') {
      query.isPhoneVerified = { $ne: true };
      query.phone = { $exists: true, $nin: [null, ''] };
    }

    if (search) {
      const searchRegex = { $regex: search, $options: 'i' };
      const searchOr = [
        { name: searchRegex },
        { email: searchRegex },
        { workEmail: searchRegex },
        { phone: searchRegex },
        { company: searchRegex }
      ];
      if (query.$or) {
        query.$and = [
          { $or: query.$or },
          { $or: searchOr }
        ];
        delete query.$or;
      } else {
        query.$or = searchOr;
      }
    }

    const pgNum = parseInt(page, 10) || 1;
    const pgLimit = parseInt(limit, 10) || 100;
    const skip = (pgNum - 1) * pgLimit;

    const [
      docs,
      total,
      totalUsers,
      totalActive,
      totalSuspended,
      registeredToday,
      registeredThisWeek,
      registeredThisMonth
    ] = await Promise.all([
      User.find(query)
        .populate('organization', 'name logo website address contact gst description')
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(pgLimit),
      User.countDocuments(query),
      User.countDocuments({}),
      User.countDocuments({ isSuspended: { $ne: true }, status: { $ne: 'suspended' } }),
      User.countDocuments({ $or: [{ isSuspended: true }, { status: 'suspended' }] }),
      User.countDocuments({ createdAt: { $gte: startOfToday } }),
      User.countDocuments({ createdAt: { $gte: startOfWeek } }),
      User.countDocuments({ createdAt: { $gte: startOfMonth } })
    ]);

    res.status(200).json({
      success: true,
      data: {
        docs,
        total,
        totalUsers,
        registeredToday,
        registeredThisWeek,
        registeredThisMonth,
        totalActive,
        totalSuspended,
        page: pgNum,
        pages: Math.ceil(total / pgLimit)
      }
    });
  } catch (error) {
    next(error);
  }
});

// @desc    Get complete details of a specific user including related events, passes, registrations, orders
// @route   GET /api/admin/users/:id
router.get('/users/:id', async (req, res, next) => {
  try {
    const user = await User.findById(req.params.id)
      .populate('organization', 'name logo website address contact gst description social');

    if (!user) {
      return res.status(404).json({ success: false, error: 'User not found' });
    }

    const email = (user.email || '').toLowerCase();

    // Parallel fetch of user-related activities
    const [events, eventsCount, visitorPasses, visitorPassesCount, exhibitorStalls, exhibitorStallsCount, orders, ordersCount] = await Promise.all([
      // Events hosted by this user or their organization
      Event.find({
        $or: [
          { organizer: user._id },
          ...(user.organization ? [{ organization: user.organization._id || user.organization }] : [])
        ]
      })
        .select('title slug startDate endDate city venue status isFeatured banner')
        .sort({ createdAt: -1 })
        .limit(10),
      Event.countDocuments({
        $or: [
          { organizer: user._id },
          ...(user.organization ? [{ organization: user.organization._id || user.organization }] : [])
        ]
      }),
      // Visitor passes registered
      email ? Visitor.find({ email })
        .populate('event', 'title slug startDate endDate venue city banner')
        .sort({ createdAt: -1 })
        .limit(10) : Promise.resolve([]),
      email ? Visitor.countDocuments({ email }) : Promise.resolve(0),
      // Exhibitor stalls
      email ? Exhibitor.find({ contactEmail: email })
        .populate('event', 'title slug startDate endDate venue city banner')
        .sort({ createdAt: -1 })
        .limit(10) : Promise.resolve([]),
      email ? Exhibitor.countDocuments({ contactEmail: email }) : Promise.resolve(0),
      // Ticket orders
      email ? Order.find({ 'buyer.email': email })
        .populate('event', 'title slug startDate endDate venue city')
        .sort({ createdAt: -1 })
        .limit(10) : Promise.resolve([]),
      email ? Order.countDocuments({ 'buyer.email': email }) : Promise.resolve(0)
    ]);

    res.status(200).json({
      success: true,
      data: {
        user,
        stats: {
          eventsCount,
          visitorPassesCount,
          exhibitorStallsCount,
          ordersCount,
          activeTokensCount: Array.isArray(user.refreshTokens) ? user.refreshTokens.length : 0
        },
        activity: {
          events,
          visitorPasses,
          exhibitorStalls,
          orders
        }
      }
    });
  } catch (error) {
    next(error);
  }
});

// @desc    Update user details or role / verification / suspension status
// @route   PUT /api/admin/users/:id
router.put('/users/:id', async (req, res, next) => {
  try {
    const {
      name,
      email,
      workEmail,
      workEmailVerified,
      role,
      isVerified,
      isPhoneVerified,
      isSuspended,
      status,
      suspendReason,
      phone,
      city,
      company,
      designation
    } = req.body;
    const user = await User.findById(req.params.id);

    if (!user) {
      return res.status(404).json({ success: false, error: 'User not found' });
    }

    if (name) user.name = name;
    if (email) user.email = email.toLowerCase().trim();
    if (workEmail !== undefined) {
      const normalizedWorkEmail = typeof workEmail === 'string' ? workEmail.toLowerCase().trim() : '';
      if (normalizedWorkEmail) {
        if (normalizedWorkEmail.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(normalizedWorkEmail)) {
          return res.status(400).json({
            success: false,
            error: 'Please enter a valid work email address (e.g. name@company.com).'
          });
        }
        user.workEmail = normalizedWorkEmail;
        user.workEmailVerified =
          workEmailVerified !== undefined ? Boolean(workEmailVerified) : isCorporateEmail(normalizedWorkEmail);
        user.workEmailVerificationRequired = false;
        if (isCorporateEmail(normalizedWorkEmail) || isCorporateEmail(user.email)) {
          user.emailType = 'corporate';
        }
      } else {
        user.workEmail = '';
        user.workEmailVerified = false;
        user.emailType = isCorporateEmail(user.email) ? 'corporate' : 'general';
        user.workEmailVerificationRequired = user.role === 'organizer' && !isCorporateEmail(user.email);
      }
    } else if (workEmailVerified !== undefined) {
      user.workEmailVerified = Boolean(workEmailVerified);
    }
    if (role) user.role = role;
    if (isVerified !== undefined) user.isVerified = Boolean(isVerified);
    if (isPhoneVerified !== undefined) user.isPhoneVerified = Boolean(isPhoneVerified);
    if (phone !== undefined) user.phone = phone;
    if (city !== undefined) user.city = city;
    if (company !== undefined) user.company = company;
    if (designation !== undefined) user.designation = designation;

    if (isSuspended !== undefined) {
      user.isSuspended = Boolean(isSuspended);
      user.status = isSuspended ? 'suspended' : 'active';
      if (isSuspended) {
        user.suspendedAt = new Date();
        user.suspendReason = suspendReason || 'Suspended by administrator';
        user.refreshTokens = [];
      } else {
        user.suspendedAt = null;
        user.suspendReason = '';
      }
    } else if (status !== undefined) {
      user.status = status;
      user.isSuspended = status === 'suspended';
      if (status === 'suspended') {
        user.suspendedAt = new Date();
        user.suspendReason = suspendReason || 'Suspended by administrator';
        user.refreshTokens = [];
      } else {
        user.suspendedAt = null;
        user.suspendReason = '';
      }
    }

    await user.save();
    organizersCache.data = null;

    const updatedUser = await User.findById(user._id)
      .select('-password')
      .populate('organization', 'name logo website address contact gst description');

    res.status(200).json({
      success: true,
      message: 'User updated successfully',
      user: updatedUser || user
    });
  } catch (error) {
    next(error);
  }
});

// @desc    Toggle user suspension (suspend / unsuspend)
// @route   PUT /api/admin/users/:id/suspend
router.put('/users/:id/suspend', async (req, res, next) => {
  try {
    const { reason, suspend } = req.body;
    const targetUserId = req.params.id;

    const user = await User.findById(targetUserId);
    if (!user) {
      return res.status(404).json({ success: false, error: 'User not found' });
    }

    // Safety checks: Prevent self-suspension
    const callerId = req.user?.id || getCallerId(req);
    if (callerId && callerId.toString() === targetUserId.toString()) {
      return res.status(400).json({
        success: false,
        error: 'You cannot suspend your own super admin account.'
      });
    }

    // Safety check: Prevent root admin account suspension
    if (user.email === 'admin@visitexpo.in') {
      return res.status(400).json({
        success: false,
        error: 'The root super admin account cannot be suspended.'
      });
    }

    // Determine target suspension state
    const shouldSuspend = suspend !== undefined ? Boolean(suspend) : !user.isSuspended;

    user.isSuspended = shouldSuspend;
    user.status = shouldSuspend ? 'suspended' : 'active';

    if (shouldSuspend) {
      user.suspendedAt = new Date();
      user.suspendReason = reason || 'Suspended by super administrator';
      user.refreshTokens = []; // Revoke active sessions immediately
    } else {
      user.suspendedAt = null;
      user.suspendReason = '';
    }

    await user.save();

    res.status(200).json({
      success: true,
      message: shouldSuspend
        ? `Account for ${user.name} (${user.email}) has been suspended.`
        : `Account for ${user.name} (${user.email}) has been reactivated.`,
      user
    });
  } catch (error) {
    next(error);
  }
});

// @desc    Bulk delete multiple users permanently and cascade all associated platform data
// @route   POST /api/admin/users/bulk-delete
router.post('/users/bulk-delete', async (req, res, next) => {
  try {
    const { userIds } = req.body || {};
    if (!Array.isArray(userIds) || userIds.length === 0) {
      return res.status(400).json({
        success: false,
        error: 'Please select at least one user account to delete.'
      });
    }

    const callerId = req.user?.id || getCallerId(req);
    const uniqueIds = Array.from(
      new Set(
        userIds
          .map(id => String(id || '').trim())
          .filter(id => id && mongoose.isValidObjectId(id))
      )
    );

    if (uniqueIds.length === 0) {
      return res.status(400).json({
        success: false,
        error: 'No valid user IDs provided for bulk deletion.'
      });
    }

    const deletedIds = [];
    const skipped = [];

    for (const targetUserId of uniqueIds) {
      try {
        await deleteUserAndAllPlatformData(targetUserId, callerId);
        deletedIds.push(targetUserId);
      } catch (err) {
        skipped.push({
          userId: targetUserId,
          reason: err.message || 'Could not delete user'
        });
      }
    }

    if (deletedIds.length === 0 && skipped.length > 0) {
      return res.status(400).json({
        success: false,
        error: skipped[0].reason || 'None of the selected users could be deleted.',
        skipped
      });
    }

    res.status(200).json({
      success: true,
      message:
        skipped.length > 0
          ? `Permanently deleted ${deletedIds.length} user account(s). (${skipped.length} protected/skipped)`
          : `Permanently deleted ${deletedIds.length} user account(s) and all associated platform data.`,
      deletedIds,
      deletedCount: deletedIds.length,
      skipped
    });
  } catch (error) {
    next(error);
  }
});

// @desc    Delete user permanently and cascade all associated platform data
// @route   DELETE /api/admin/users/:id
router.delete('/users/:id', async (req, res, next) => {
  try {
    const targetUserId = req.params.id;
    const callerId = req.user?.id || getCallerId(req);

    const result = await deleteUserAndAllPlatformData(targetUserId, callerId);

    res.status(200).json({
      success: true,
      message: result.message,
      deletedUserId: targetUserId,
      stats: result.stats
    });
  } catch (error) {
    if (error.statusCode) {
      return res.status(error.statusCode).json({ success: false, error: error.message });
    }
    next(error);
  }
});

// ============================================================================
// RAPID DUMMY USER CREATION & DASHBOARD IMPERSONATION
// ============================================================================

const RANDOM_FIRST_NAMES = [
  'Aarav', 'Vivaan', 'Aditya', 'Vihaan', 'Arjun', 'Sai', 'Reyansh', 'Ayaan', 'Krishna', 'Ishaan',
  'Shaurya', 'Ananya', 'Diya', 'Saanvi', 'Aadhya', 'Pari', 'Anika', 'Navya', 'Myra', 'Ira',
  'Rohit', 'Vikram', 'Pooja', 'Neha', 'Sunil', 'Kavita', 'Sanjay', 'Deepak', 'Meera', 'Ritu',
  'Amit', 'Rahul', 'Rohan', 'Sneha', 'Tanvi', 'Karan', 'Manish', 'Alok', 'Preeti', 'Swati'
];

const RANDOM_LAST_NAMES = [
  'Sharma', 'Verma', 'Patel', 'Mehta', 'Reddy', 'Nair', 'Iyer', 'Singhania', 'Gupta', 'Malhotra',
  'Chopra', 'Joshi', 'Bose', 'Deshmukh', 'Kulkarni', 'Agarwal', 'Bhatia', 'Kapoor', 'Rao', 'Das',
  'Sen', 'Mishra', 'Pandey', 'Saxena', 'Choudhary', 'Ghosh', 'Chatterjee', 'Banerjee', 'Pillai', 'Menon'
];

const RANDOM_CITIES = [
  'New Delhi', 'Mumbai', 'Bengaluru', 'Hyderabad', 'Chennai', 'Ahmedabad', 'Pune', 'Kolkata', 'Jaipur', 'Noida', 'Gurugram'
];

const RANDOM_ORGANIZER_COMPANIES = [
  'Apex Global Expos Pvt Ltd', 'Prime Trade Exhibitions Ltd', 'Horizon World Conventions',
  'Vanguard Expo Networks', 'Pinnacle Trade Fairs India', 'Zenith Trade Fairs & Media',
  'Spectrum Expo International', 'Nexus Global Summits Pvt Ltd', 'Quantum Trade Platforms', 'Imperial Exhibition Group',
  'Starlight Conventions India', 'Matrix Trade Fair Organizers'
];

const RANDOM_EXHIBITOR_COMPANIES = [
  'Tata Advanced Technologies', 'Godrej Precision Systems', 'Bharat Clean Energy Corp',
  'Infosys Digital Solutions', 'Reliance Industrial Automation', 'L&T Smart Infrastructure',
  'Mahindra Heavy Power', 'Sun Pharma Biosystems', 'Havells Electric Dynamics', 'Titan Engineering Solutions',
  'Wipro Enterprise Networks', 'Blue Star Precision Cooling'
];

const RANDOM_DESIGNATIONS = [
  'Managing Director', 'Chief Executive Officer', 'Vice President - Business Development',
  'Chief Technology Officer', 'Head of Procurement', 'Global Exhibition Manager',
  'Lead Architect', 'Senior Marketing Director', 'Operations Lead', 'Chief Strategy Officer'
];

const RANDOM_INDUSTRIES = [
  'Information Technology & Software', 'Industrial & Manufacturing', 'Automotive, EV & Clean Energy',
  'Healthcare, Pharma & Biotech', 'Building, Architecture & Real Estate', 'Food, Beverage & Hospitality',
  'Consumer Electronics & Retail', 'Textile, Apparel & Fashion'
];

const generateDummyUserObj = (role, customFields = {}) => {
  const randFirst = RANDOM_FIRST_NAMES[Math.floor(Math.random() * RANDOM_FIRST_NAMES.length)];
  const randLast = RANDOM_LAST_NAMES[Math.floor(Math.random() * RANDOM_LAST_NAMES.length)];
  const randCity = RANDOM_CITIES[Math.floor(Math.random() * RANDOM_CITIES.length)];
  const randSuffix = Math.floor(1000 + Math.random() * 9000);
  const cleanFirst = randFirst.toLowerCase().replace(/[^a-z0-9]/g, '');
  const cleanLast = randLast.toLowerCase().replace(/[^a-z0-9]/g, '');

  const name = customFields.name?.trim() || `${randFirst} ${randLast}`;
  const email = customFields.email?.trim()?.toLowerCase() || `${cleanFirst}.${cleanLast}.${randSuffix}@testexpo.in`;
  const password = customFields.password || 'Test@1234';
  const phone = customFields.phone?.trim() || `9${Math.floor(100000000 + Math.random() * 900000000)}`;
  const city = customFields.city?.trim() || randCity;
  const designation = customFields.designation?.trim() || RANDOM_DESIGNATIONS[Math.floor(Math.random() * RANDOM_DESIGNATIONS.length)];
  const industry = customFields.industry?.trim() || RANDOM_INDUSTRIES[Math.floor(Math.random() * RANDOM_INDUSTRIES.length)];

  let company = customFields.company?.trim();
  if (!company) {
    if (role === 'organizer') {
      company = RANDOM_ORGANIZER_COMPANIES[Math.floor(Math.random() * RANDOM_ORGANIZER_COMPANIES.length)];
    } else if (role === 'exhibitor') {
      company = RANDOM_EXHIBITOR_COMPANIES[Math.floor(Math.random() * RANDOM_EXHIBITOR_COMPANIES.length)];
    } else {
      company = `${randLast} Enterprises Ltd`;
    }
  }

  return {
    name,
    email,
    password,
    phone,
    city,
    company,
    designation,
    industry,
    role
  };
};

// @desc    Rapid dummy user creation for organizers, exhibitors, and visitors
// @route   POST /api/admin/rapid-create
router.post('/rapid-create', async (req, res, next) => {
  try {
    const { role = 'organizer', count = 1, ...customFields } = req.body;
    const assignedRole = ['organizer', 'exhibitor', 'visitor'].includes(role) ? role : 'organizer';
    const numToCreate = Math.min(Math.max(parseInt(count, 10) || 1, 1), 25);

    const createdUsers = [];

    for (let i = 0; i < numToCreate; i++) {
      const data = numToCreate === 1 ? generateDummyUserObj(assignedRole, customFields) : generateDummyUserObj(assignedRole);

      // Ensure unique email
      let finalEmail = data.email;
      let existingUser = await User.findOne({ email: finalEmail });
      while (existingUser) {
        const extraRand = Math.floor(1000 + Math.random() * 9000);
        finalEmail = `${finalEmail.split('@')[0]}_${extraRand}@testexpo.in`;
        existingUser = await User.findOne({ email: finalEmail });
      }

      // 1. Create User (password hashed via Mongoose pre-save hook)
      const user = await User.create({
        name: data.name,
        email: finalEmail,
        password: data.password,
        role: assignedRole,
        phone: data.phone,
        company: data.company,
        designation: data.designation,
        city: data.city,
        ...(assignedRole === 'organizer'
          ? {
              workEmail: finalEmail,
              workEmailVerified: true,
              workEmailVerificationRequired: false,
              emailType: 'corporate',
              plan: 'free',
              planStatus: 'active',
              isPlanActive: true
            }
          : {}),
        isVerified: true,
        isPhoneVerified: true,
        status: 'active',
        authProvider: 'local',
        hasCustomPassword: true,
        isDummy: true,
        dummySource: 'rapid_creation'
      });

      // 2. Role-specific organization & exhibitor records
      if (assignedRole === 'organizer' || assignedRole === 'exhibitor') {
        const org = await Organization.create({
          name: data.company,
          contact: { email: finalEmail, phone: data.phone },
          address: { city: data.city, street: 'Business & Expo Pavillion' },
          description: assignedRole === 'exhibitor'
            ? `Industry Sector: ${data.industry}`
            : 'Premier exhibition organizers managing international expos and conventions.',
          teamMembers: [{ user: user._id, role: assignedRole }],
          isVerified: true
        });

        user.organization = org._id;
        await user.save();

        if (assignedRole === 'exhibitor') {
          await Exhibitor.create({
            user: user._id,
            name: user.name,
            company: data.company,
            email: user.email,
            phone: user.phone,
            city: data.city,
            designation: data.designation,
            status: 'approved',
            isApproved: true,
            approvedAt: new Date()
          }).catch(() => null);
        }
      }

      const populatedUser = await User.findById(user._id).select('-password').populate('organization');

      createdUsers.push({
        ...populatedUser.toObject(),
        plainPassword: data.password
      });
    }

    res.status(201).json({
      success: true,
      message: `Successfully created ${createdUsers.length} dummy ${assignedRole}${createdUsers.length > 1 ? 's' : ''}!`,
      count: createdUsers.length,
      users: createdUsers
    });
  } catch (error) {
    next(error);
  }
});

// @desc    Get dummy and recent users for Rapid Creation table
// @route   GET /api/admin/rapid-users
router.get('/rapid-users', async (req, res, next) => {
  try {
    const { role, page, limit, search } = req.query;
    const nonAdminRoles = ['organizer', 'exhibitor', 'visitor'];
    const query = {};
    const filterConditions = [];

    if (role === 'dummy') {
      query.role = { $in: nonAdminRoles };
      filterConditions.push({
        $or: [
          { isDummy: true, dummySource: 'rapid_creation' },
          { email: { $regex: '@testexpo\\.in$', $options: 'i' } }
        ]
      });
    } else if (role && role !== 'all') {
      query.role = role;
    } else {
      query.role = { $in: nonAdminRoles };
    }

    if (search && String(search).trim()) {
      const escaped = String(search).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const regex = new RegExp(escaped, 'i');
      const matchingOrgs = await Organization.find({ name: regex }).select('_id').lean();
      const orgIds = matchingOrgs.map((o) => o._id);
      filterConditions.push({ $or: [
        { name: regex },
        { email: regex },
        { workEmail: regex },
        { phone: regex },
        { company: regex },
        { city: regex },
        ...(orgIds.length > 0 ? [{ organization: { $in: orgIds } }] : [])
      ] });
    }
    if (filterConditions.length > 0) query.$and = filterConditions;

    let userQuery = User.find(query)
      .select('name email workEmail phone company city role designation industry isVerified isActive isPhoneVerified createdAt organization authProvider isDummy dummySource')
      .populate('organization', 'name logo address contact gst description')
      .sort({ createdAt: -1 });

    const parsedLimit = parseInt(limit, 10);
    const parsedPage = Math.max(1, parseInt(page, 10) || 1);
    if (Number.isFinite(parsedLimit) && parsedLimit > 0) {
      userQuery = userQuery.skip((parsedPage - 1) * parsedLimit).limit(Math.min(parsedLimit, 500));
    } else {
      userQuery = userQuery.limit(1000);
    }

    const [users, matchingTotal, roleStats] = await Promise.all([
      userQuery.lean(),
      User.countDocuments(query),
      User.aggregate([
        { $match: { role: { $in: nonAdminRoles } } },
        {
          $group: {
            _id: null,
            organizers: { $sum: { $cond: [{ $eq: ['$role', 'organizer'] }, 1, 0] } },
            exhibitors: { $sum: { $cond: [{ $eq: ['$role', 'exhibitor'] }, 1, 0] } },
            visitors: { $sum: { $cond: [{ $eq: ['$role', 'visitor'] }, 1, 0] } },
            dummyUsers: {
              $sum: {
                $cond: [
                  {
                    $or: [
                      {
                        $and: [
                          { $eq: ['$isDummy', true] },
                          { $eq: ['$dummySource', 'rapid_creation'] }
                        ]
                      },
                      { $regexMatch: { input: { $ifNull: ['$email', ''] }, regex: /@testexpo\.in$/i } }
                    ]
                  },
                  1,
                  0
                ]
              }
            }
          }
        }
      ])
    ]);

    const statsRow = roleStats?.[0] || {};
    const orgCount = statsRow.organizers || 0;
    const exhCount = statsRow.exhibitors || 0;
    const visCount = statsRow.visitors || 0;
    const dummyCount = statsRow.dummyUsers || 0;

    res.status(200).json({
      success: true,
      users,
      total: matchingTotal,
      page: parsedPage,
      pages: Number.isFinite(parsedLimit) && parsedLimit > 0 ? Math.max(1, Math.ceil(matchingTotal / parsedLimit)) : 1,
      counts: {
        total: orgCount + exhCount + visCount,
        organizers: orgCount,
        exhibitors: exhCount,
        visitors: visCount,
        dummyUsers: dummyCount
      }
    });
  } catch (error) {
    next(error);
  }
});

// ============================================================================
// RAPID DUMMY FOLLOWERS & INTERESTED USERS GENERATOR
// ============================================================================

const DUMMY_ATTENDEE_FIRST_NAMES = [
  ...RANDOM_FIRST_NAMES,
  'Raghav', 'Siddharth', 'Pranav', 'Nikhil', 'Gaurav', 'Harsh', 'Vivek', 'Tarun', 'Abhishek', 'Kunal',
  'Shreya', 'Riya', 'Priya', 'Aditi', 'Nisha', 'Divya', 'Shruti', 'Pallavi', 'Megha', 'Sakshi',
  'Akash', 'Varun', 'Mohit', 'Yash', 'Dev', 'Mayank', 'Prashant', 'Rajesh', 'Suresh', 'Mahesh'
];

const DUMMY_ATTENDEE_LAST_NAMES = [
  ...RANDOM_LAST_NAMES,
  'Sinha', 'Tiwari', 'Dubey', 'Shukla', 'Rastogi', 'Srivastava', 'Chauhan', 'Thakur', 'Nambiar', 'Shetty',
  'Mittal', 'Garg', 'Bansal', 'Goel', 'Khanna', 'Sethi', 'Arora', 'Soni', 'Khandelwal', 'Trivedi'
];

// @desc    Generate dummy followers & interested users for an event
// @route   POST /api/admin/rapid-engagements
router.post('/rapid-engagements', async (req, res, next) => {
  try {
    const {
      eventId,
      eventSlug,
      engagementType = 'interested', // 'interested' | 'follower' | 'both'
      count = 5,
      customNames = ''
    } = req.body || {};

    if (!eventId && !eventSlug) {
      return res.status(400).json({ success: false, error: 'Please select a target event.' });
    }

    const normalizedType = ['interested', 'follower', 'both'].includes(String(engagementType).toLowerCase())
      ? String(engagementType).toLowerCase()
      : 'interested';

    // Resolve target event in MongoDB
    let targetEvent = null;
    if (eventId && mongoose.isValidObjectId(eventId)) {
      targetEvent = await Event.findById(eventId).populate('organizer', 'name').lean();
    }
    if (!targetEvent && eventSlug) {
      const cleanSlug = String(eventSlug).toLowerCase().trim();
      targetEvent = await Event.findOne({
        $or: [
          { slug: cleanSlug },
          { wpPostId: cleanSlug },
          ...(mongoose.isValidObjectId(cleanSlug) ? [{ _id: cleanSlug }] : [])
        ]
      })
        .populate('organizer', 'name')
        .lean();
    }
    if (!targetEvent && eventId) {
      const rawId = String(eventId).trim();
      targetEvent = await Event.findOne({
        $or: [{ slug: rawId.toLowerCase() }, { wpPostId: rawId }]
      })
        .populate('organizer', 'name')
        .lean();
    }

    if (!targetEvent) {
      return res.status(404).json({ success: false, error: 'Target event not found in database.' });
    }

    const cleanSlug = String(targetEvent.slug || targetEvent._id).toLowerCase().trim();
    const resolvedDates = targetEvent.startDate
      ? `${new Date(targetEvent.startDate).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })}${
          targetEvent.endDate
            ? ` – ${new Date(targetEvent.endDate).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })}`
            : ''
        }`
      : 'Upcoming 2026';
    const resolvedCategory =
      (Array.isArray(targetEvent.categories) && targetEvent.categories[0]) ||
      targetEvent.category ||
      'Trade Show';
    const resolvedOrgId = targetEvent.organizer?._id
      ? String(targetEvent.organizer._id)
      : targetEvent.organizer
      ? String(targetEvent.organizer)
      : '';
    const resolvedOrgName =
      targetEvent.organizer?.name ||
      targetEvent.orgName ||
      targetEvent.organizerName ||
      '';

    // Parse optional custom names (newline or comma separated)
    const parsedCustomNames = Array.isArray(customNames)
      ? customNames.map((n) => String(n || '').trim()).filter(Boolean)
      : String(customNames || '')
          .split(/[\r\n,]+/)
          .map((n) => n.trim())
          .filter(Boolean);

    const numToCreate =
      parsedCustomNames.length > 0
        ? Math.min(parsedCustomNames.length, 100)
        : Math.min(Math.max(parseInt(count, 10) || 1, 1), 100);

    const isInterested = normalizedType === 'interested' || normalizedType === 'both';
    const isFollowed = normalizedType === 'follower' || normalizedType === 'both';

    const usedNames = new Set();
    const engagementDocs = [];
    const leadDocs = [];
    const nowMs = Date.now();

    for (let i = 0; i < numToCreate; i++) {
      let fullName = parsedCustomNames[i] || '';
      if (!fullName) {
        for (let attempt = 0; attempt < 8; attempt++) {
          const fn = DUMMY_ATTENDEE_FIRST_NAMES[Math.floor(Math.random() * DUMMY_ATTENDEE_FIRST_NAMES.length)];
          const ln = DUMMY_ATTENDEE_LAST_NAMES[Math.floor(Math.random() * DUMMY_ATTENDEE_LAST_NAMES.length)];
          const candidate = `${fn} ${ln}`;
          if (!usedNames.has(candidate.toLowerCase())) {
            fullName = candidate;
            break;
          }
        }
        if (!fullName) {
          const fn = DUMMY_ATTENDEE_FIRST_NAMES[Math.floor(Math.random() * DUMMY_ATTENDEE_FIRST_NAMES.length)];
          const ln = DUMMY_ATTENDEE_LAST_NAMES[Math.floor(Math.random() * DUMMY_ATTENDEE_LAST_NAMES.length)];
          fullName = `${fn} ${ln}`;
        }
      }
      usedNames.add(fullName.toLowerCase());

      const uniqueToken = `${nowMs.toString(36)}_${i}_${Math.floor(1000 + Math.random() * 9000)}`;
      const cleanNameSlug = fullName.toLowerCase().replace(/[^a-z0-9]+/g, '.').replace(/^\.+|\.+$/g, '') || 'member';
      const internalDummyEmail = `dummy.${cleanNameSlug}.${uniqueToken}@dummy.visitexpo.internal`;
      const city = RANDOM_CITIES[Math.floor(Math.random() * RANDOM_CITIES.length)];

      engagementDocs.push({
        user: null,
        userId: `dummy_${uniqueToken}`,
        userName: fullName,
        userEmail: internalDummyEmail,
        userPhone: '',
        userAvatar: '',
        userCompany: '',
        userDesignation: '',
        userCity: city,
        userCountry: targetEvent.country || 'India',
        userRole: 'visitor',
        eventSlug: cleanSlug,
        eventId: String(targetEvent._id),
        eventTitle: targetEvent.title,
        eventCity: targetEvent.city || '',
        eventCountry: targetEvent.country || 'India',
        eventVenue: targetEvent.venue || '',
        eventDates: resolvedDates,
        eventCategory: resolvedCategory,
        eventImage: targetEvent.banner || '',
        organizerId: resolvedOrgId,
        organizerName: resolvedOrgName,
        type: normalizedType,
        isBookmarked: false,
        isInterested,
        isFollowed,
        status: 'active',
        passType: 'Standard Trade Visitor',
        objective: 'Event discovery and networking.',
        isVerifiedUser: false,
        isDummy: true
      });

      leadDocs.push({
        name: fullName,
        email: internalDummyEmail,
        phone: '',
        company: '',
        designation: '',
        country: '',
        leadScore: isInterested ? 70 : 55,
        source: isInterested ? 'interested' : 'follower',
        status: 'new',
        event: targetEvent._id,
        notes: '',
        isDummy: true,
        activityTimeline: []
      });
    }

    const createdEngagements = await EventEngagement.insertMany(engagementDocs, { ordered: false });
    await Lead.insertMany(leadDocs, { ordered: false }).catch((leadErr) => {
      console.warn('[RapidEngagements] Partial lead insert note:', leadErr.message);
    });

    // Recompute live counts and refresh WordPress directory cache
    const [interestedCount, followersCount] = await Promise.all([
      EventEngagement.countDocuments({
        eventSlug: cleanSlug,
        status: 'active',
        $or: [{ isInterested: true }, { type: { $in: ['interested', 'both'] } }]
      }),
      EventEngagement.countDocuments({
        eventSlug: cleanSlug,
        status: 'active',
        $or: [{ isFollowed: true }, { type: { $in: ['follower', 'both'] } }]
      })
    ]);

    try {
      WordPressDirectorySyncService.updateEventInterestedCount(cleanSlug, 0, interestedCount);
      WordPressDirectorySyncService.updateEventInterestedCount(String(targetEvent._id), 0, interestedCount);
      WordPressDirectorySyncService.clearCache();
    } catch (_) {}

    res.status(201).json({
      success: true,
      message: `Added ${createdEngagements.length} dummy ${
        normalizedType === 'both'
          ? 'followers & interested users'
          : normalizedType === 'follower'
          ? 'followers'
          : 'interested users'
      } to "${targetEvent.title}".`,
      createdCount: createdEngagements.length,
      engagements: createdEngagements,
      event: {
        _id: targetEvent._id,
        title: targetEvent.title,
        slug: cleanSlug,
        city: targetEvent.city || ''
      },
      counts: {
        interested: interestedCount,
        followers: followersCount
      }
    });
  } catch (error) {
    next(error);
  }
});

// @desc    List all dummy followers & interested engagements for Admin Rapid Creation console
// @route   GET /api/admin/rapid-engagements
router.get('/rapid-engagements', async (req, res, next) => {
  try {
    const { type = 'all', eventSlug = '', search = '', page = 1, limit = 20 } = req.query;
    const query = { isDummy: true };

    if (eventSlug && eventSlug !== 'all') {
      query.eventSlug = String(eventSlug).toLowerCase().trim();
    }
    if (type === 'interested') {
      query.$or = [{ isInterested: true }, { type: { $in: ['interested', 'both'] } }];
    } else if (type === 'follower') {
      query.$or = [{ isFollowed: true }, { type: { $in: ['follower', 'both'] } }];
    } else if (type === 'both') {
      query.type = 'both';
    }
    if (search && String(search).trim()) {
      const regex = new RegExp(String(search).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
      const searchOr = [{ userName: regex }, { eventTitle: regex }, { eventSlug: regex }, { eventCity: regex }];
      if (query.$or) {
        query.$and = [{ $or: query.$or }, { $or: searchOr }];
        delete query.$or;
      } else {
        query.$or = searchOr;
      }
    }

    const parsedPage = Math.max(1, parseInt(page, 10) || 1);
    const parsedLimit = Math.min(100, Math.max(1, parseInt(limit, 10) || 20));
    const skip = (parsedPage - 1) * parsedLimit;

    const [engagements, total, totalDummy, dummyInterested, dummyFollowers, distinctSlugs] = await Promise.all([
      EventEngagement.find(query).sort({ createdAt: -1 }).skip(skip).limit(parsedLimit).lean(),
      EventEngagement.countDocuments(query),
      EventEngagement.countDocuments({ isDummy: true, status: 'active' }),
      EventEngagement.countDocuments({
        isDummy: true,
        status: 'active',
        $or: [{ isInterested: true }, { type: { $in: ['interested', 'both'] } }]
      }),
      EventEngagement.countDocuments({
        isDummy: true,
        status: 'active',
        $or: [{ isFollowed: true }, { type: { $in: ['follower', 'both'] } }]
      }),
      EventEngagement.distinct('eventSlug', { isDummy: true, status: 'active' })
    ]);

    res.status(200).json({
      success: true,
      engagements,
      total,
      page: parsedPage,
      pages: Math.max(1, Math.ceil(total / parsedLimit)),
      counts: {
        totalDummy,
        dummyInterested,
        dummyFollowers,
        affectedEvents: distinctSlugs.length
      }
    });
  } catch (error) {
    next(error);
  }
});

// @desc    Bulk delete dummy followers/interested engagements (for a specific event or all)
// @route   DELETE /api/admin/rapid-engagements/bulk
router.delete('/rapid-engagements/bulk', async (req, res, next) => {
  try {
    const eventSlug = String(req.query.eventSlug || req.body?.eventSlug || '').toLowerCase().trim();
    const engFilter = { isDummy: true, ...(eventSlug && eventSlug !== 'all' ? { eventSlug } : {}) };

    const matchingEngs = await EventEngagement.find(engFilter).select('userEmail eventId eventSlug').lean();
    const emails = matchingEngs.map((e) => e.userEmail).filter(Boolean);

    const engRes = await EventEngagement.deleteMany(engFilter);
    if (emails.length > 0) {
      await Lead.deleteMany({ isDummy: true, email: { $in: emails } });
    }

    try {
      WordPressDirectorySyncService.clearCache();
    } catch (_) {}

    res.status(200).json({
      success: true,
      deletedCount: engRes.deletedCount || 0,
      message: `Removed ${engRes.deletedCount || 0} dummy engagement${(engRes.deletedCount || 0) === 1 ? '' : 's'}.`
    });
  } catch (error) {
    next(error);
  }
});

// @desc    Delete a single dummy follower/interested engagement (and its matching dummy lead)
// @route   DELETE /api/admin/rapid-engagements/:id
router.delete('/rapid-engagements/:id', async (req, res, next) => {
  try {
    const { id } = req.params;
    if (!mongoose.isValidObjectId(id)) {
      return res.status(400).json({ success: false, error: 'Invalid engagement ID.' });
    }

    const eng = await EventEngagement.findByIdAndDelete(id).lean();
    if (!eng) {
      return res.status(404).json({ success: false, error: 'Dummy engagement not found.' });
    }

    if (eng.userEmail) {
      await Lead.deleteMany({ isDummy: true, email: eng.userEmail });
    }

    try {
      WordPressDirectorySyncService.clearCache();
    } catch (_) {}

    res.status(200).json({
      success: true,
      message: `Removed dummy engagement for "${eng.userName}".`
    });
  } catch (error) {
    next(error);
  }
});

// @desc    Generate impersonation exchange token to log in as user directly on client dashboard
// @route   POST /api/admin/impersonate
router.post('/impersonate', async (req, res, next) => {
  try {
    const { userId } = req.body;
    if (!userId) {
      return res.status(400).json({ success: false, error: 'User ID is required' });
    }

    const user = await User.findById(userId).populate('organization');
    if (!user) {
      return res.status(404).json({ success: false, error: 'User not found' });
    }

    const secret = process.env.JWT_SECRET || 'visitexpo_access_key_super_secret_change_me_in_production';
    const exchangeToken = jwt.sign(
      {
        userId: user._id,
        role: user.role,
        type: 'impersonate_exchange',
        adminId: req.user?.id
      },
      secret,
      { expiresIn: '5m' }
    );

    const origin = req.get('origin') || '';
    const isLocal = origin.includes('localhost') || origin.includes('127.0.0.1');
    const clientUrl = isLocal ? 'http://localhost:3000' : (process.env.CLIENT_URL || 'https://client.visitexpo.in');

    res.status(200).json({
      success: true,
      message: `Impersonation link generated for ${user.name}`,
      exchangeToken,
      clientUrl,
      redirectUrl: `${clientUrl}/auth/impersonate?token=${exchangeToken}`,
      user: {
        id: user._id,
        name: user.name,
        email: user.email,
        role: user.role
      }
    });
  } catch (error) {
    next(error);
  }
});

// @desc    Get all organizations / tenants
// @route   GET /api/admin/organizations
router.get('/organizations', async (req, res, next) => {
  try {
    const { search, page, limit } = req.query;
    const query = {};

    if (search) {
      query.$or = [
        { name: { $regex: search, $options: 'i' } },
        { 'contact.email': { $regex: search, $options: 'i' } }
      ];
    }

    const pgNum = parseInt(page, 10) || 1;
    const pgLimit = parseInt(limit, 10) || 10;
    const skip = (pgNum - 1) * pgLimit;

    const [docs, total] = await Promise.all([
      Organization.find(query)
        .populate('teamMembers.user', 'name email')
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(pgLimit),
      Organization.countDocuments(query)
    ]);

    res.status(200).json({
      success: true,
      data: {
        docs,
        total,
        page: pgNum,
        pages: Math.ceil(total / pgLimit)
      }
    });
  } catch (error) {
    next(error);
  }
});

// @desc    Update organization settings or status
// @route   PUT /api/admin/organizations/:id
router.put('/organizations/:id', async (req, res, next) => {
  try {
    const { name, email, phone, address, plan } = req.body;
    const organization = await Organization.findById(req.params.id);

    if (!organization) {
      return res.status(404).json({ success: false, error: 'Organization not found' });
    }

    if (name) organization.name = name;
    if (email || phone || address) {
      if (!organization.contact) organization.contact = {};
      if (email) organization.contact.email = email;
      if (phone) organization.contact.phone = phone;
      if (address) organization.contact.address = address;
    }
    if (plan) {
      if (!organization.subscription) organization.subscription = {};
      organization.subscription.plan = plan;
    }

    await organization.save();

    res.status(200).json({
      success: true,
      message: 'Organization details updated successfully',
      organization
    });
  } catch (error) {
    next(error);
  }
});

// @desc    Delete organization permanently
// @route   DELETE /api/admin/organizations/:id
router.delete('/organizations/:id', async (req, res, next) => {
  try {
    const orgId = req.params.id;
    const organization = await Organization.findById(orgId);

    if (!organization) {
      return res.status(404).json({ success: false, error: 'Organization not found' });
    }

    // 1. Disassociate users linked to this organization
    await User.updateMany(
      { organization: orgId },
      { $set: { organization: null } }
    );

    // 2. Disassociate events linked to this organization
    await Event.updateMany(
      { organizer: orgId },
      { $set: { organizer: null } }
    );

    // 3. Disassociate exhibitors linked to this organization
    await Exhibitor.updateMany(
      { organization: orgId },
      { $set: { organization: null } }
    );

    // 4. Delete the organization document
    await Organization.findByIdAndDelete(orgId);

    res.status(200).json({
      success: true,
      message: `Organization "${organization.name}" has been permanently deleted.`,
      deletedId: orgId
    });
  } catch (error) {
    next(error);
  }
});

// @desc    Get subscriptions records
// @route   GET /api/admin/subscriptions
router.get('/subscriptions', async (req, res, next) => {
  try {
    const subs = await Subscription.find()
      .populate('organization', 'name')
      .sort({ createdAt: -1 });

    res.status(200).json({
      success: true,
      data: subs
    });
  } catch (error) {
    next(error);
  }
});

// @desc    Get global billing invoices / transaction log
// @route   GET /api/admin/invoices
router.get('/invoices', async (req, res, next) => {
  try {
    const invoices = await Invoice.find()
      .populate('organization', 'name')
      .sort({ createdAt: -1 });

    // Fallback to Order collection if Invoice collection is empty
    if (invoices.length === 0) {
      const orders = await Order.find()
        .populate('organizer', 'name')
        .sort({ createdAt: -1 });
      
      const parsedInvoices = orders.map(ord => ({
        _id: ord._id,
        invoiceNumber: `INV-${ord.orderNumber.split('-')[1] || 'MOCK'}`,
        organization: ord.organizer,
        amount: ord.totalAmount,
        currency: 'INR',
        status: ord.status === 'completed' ? 'paid' : 'unpaid',
        createdAt: ord.createdAt
      }));

      return res.status(200).json({
        success: true,
        data: parsedInvoices
      });
    }

    res.status(200).json({
      success: true,
      data: invoices
    });
  } catch (error) {
    next(error);
  }
});

// @desc    Get summary count of all pending moderation items (Super Admin)
let pendingSummaryCache = { data: null, ts: 0 };

// @route   GET /api/admin/pending-summary
router.get('/pending-summary', async (req, res, next) => {
  try {
    const nowMs = Date.now();
    if (req.query.refresh !== 'true' && pendingSummaryCache.data && nowMs - pendingSummaryCache.ts < 15000) {
      return res.status(200).json({ success: true, data: pendingSummaryCache.data });
    }

    const [
      pendingOrganizers,
      pendingExhibitorsCount,
      pendingClaims,
      pendingEvents,
      pendingFeatured,
      pendingBoothRequests,
      pendingEventRequests,
      pendingPassRequests,
      postponedEvents,
      pendingEventReports,
      pendingVenueReports
    ] = await Promise.all([
      Promise.resolve(0),
      Exhibitor.countDocuments({ status: 'pending', moderationArchived: { $ne: true } }),
      Event.countDocuments({ isClaimed: true, status: 'draft', moderationArchived: { $ne: true } }),
      Event.countDocuments({ status: 'draft', isClaimed: { $ne: true }, moderationArchived: { $ne: true } }),
      FeaturedOrganizer.countDocuments({ status: 'pending' }),
      BoothRequest.countDocuments({ status: 'new' }),
      EventRequest.countDocuments({ status: 'new' }),
      Visitor.countDocuments({ registrationStatus: 'pending' }),
      Event.countDocuments({ $or: [{ isPostponed: true }, { dateTBA: true }] }),
      EventReport.countDocuments({ status: { $in: ['pending', 'reviewing'] } }),
      VenueReport.countDocuments({ status: { $in: ['pending', 'reviewing'] } })
    ]);

    const pendingExhibitors = pendingExhibitorsCount;
    // Approval System (/moderation) only manages Exhibitors, Event Claims, and Event Submissions
    // (Featured Organisers and Visitor Pass Requests have their own dedicated sidebar badges)
    const totalPending =
      pendingOrganizers + pendingExhibitors + pendingClaims + pendingEvents;

    const summaryData = {
      pendingOrganizers,
      pendingExhibitors,
      pendingClaims,
      pendingEvents,
      pendingFeatured,
      pendingBoothRequests,
      pendingEventRequests,
      pendingPassRequests,
      postponedEvents,
      pendingEventReports,
      pendingVenueReports,
      totalPending
    };
    pendingSummaryCache = { data: summaryData, ts: Date.now() };

    res.status(200).json({
      success: true,
      data: summaryData
    });
  } catch (error) {
    next(error);
  }
});

// @desc    Get all archived moderation requests (Exhibitors, Event Claims, and Event Submissions)
// @route   GET /api/admin/moderation/archived
router.get('/moderation/archived', async (req, res, next) => {
  try {
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 200, 1), 500);

    const [archivedExhibitors, archivedClaims, archivedEvents] = await Promise.all([
      Exhibitor.find({ moderationArchived: true })
        .populate('event', 'title city startDate venue')
        .sort({ moderationArchivedAt: -1, updatedAt: -1 })
        .limit(limit)
        .lean(),
      Event.find({ isClaimed: true, moderationArchived: true })
        .select(EVENT_MODERATION_SELECT)
        .populate('createdBy', 'name email')
        .populate('claimedBy', 'name email')
        .populate('organizer', 'name contact')
        .sort({ moderationArchivedAt: -1, updatedAt: -1 })
        .limit(limit)
        .lean(),
      Event.find({ isClaimed: { $ne: true }, moderationArchived: true })
        .select(EVENT_MODERATION_SELECT)
        .populate('createdBy', 'name email')
        .populate('organizer', 'name contact')
        .sort({ moderationArchivedAt: -1, updatedAt: -1 })
        .limit(limit)
        .lean()
    ]);

    res.status(200).json({
      success: true,
      data: {
        exhibitors: archivedExhibitors,
        claims: archivedClaims,
        events: archivedEvents,
        totalArchived:
          archivedExhibitors.length + archivedClaims.length + archivedEvents.length
      }
    });
  } catch (error) {
    next(error);
  }
});

// @desc    Archive or restore a moderation request (Exhibitor, Event Claim, or Event Submission)
// @route   PUT /api/admin/moderation/:type/:id/archive
router.put('/moderation/:type/:id/archive', async (req, res, next) => {
  try {
    const { type, id } = req.params;
    const archived = req.body?.archived !== false;
    const updatePayload = {
      moderationArchived: archived,
      moderationArchivedAt: archived ? new Date() : null
    };

    if (type === 'exhibitors') {
      const exhibitor = await Exhibitor.findByIdAndUpdate(
        id,
        { $set: updatePayload },
        { new: true }
      ).populate('event', 'title city startDate venue');

      if (!exhibitor) {
        return res.status(404).json({ success: false, error: 'Exhibitor request not found' });
      }

      return res.status(200).json({
        success: true,
        message: archived
          ? 'Exhibitor request archived successfully.'
          : 'Exhibitor request restored from archive.',
        data: exhibitor
      });
    }

    if (type === 'claims' || type === 'events') {
      const event = await Event.findByIdAndUpdate(
        id,
        { $set: updatePayload },
        { new: true }
      )
        .select(EVENT_MODERATION_SELECT)
        .populate('createdBy', 'name email')
        .populate('claimedBy', 'name email')
        .populate('organizer', 'name contact');

      if (!event) {
        return res.status(404).json({ success: false, error: 'Event moderation request not found' });
      }

      return res.status(200).json({
        success: true,
        message: archived
          ? `${type === 'claims' ? 'Event claim' : 'Event request'} archived successfully.`
          : `${type === 'claims' ? 'Event claim' : 'Event request'} restored from archive.`,
        data: event
      });
    }

    return res.status(400).json({ success: false, error: `Unsupported moderation type: ${type}` });
  } catch (error) {
    next(error);
  }
});

// @desc    Get complete detail dossier for a moderation item (Super Admin)
// @route   GET /api/admin/moderation/:type/:id
router.get('/moderation/:type/:id', async (req, res, next) => {
  try {
    const { type, id } = req.params;

    if (type === 'exhibitors') {
      let exhibitor = await Exhibitor.findById(id)
        .populate('event', 'title city startDate endDate venue slug banner logo description organizer');

      if (!exhibitor) {
        return res.status(404).json({ success: false, error: 'Exhibitor application not found' });
      }

      // Find associated user login account
      const emailEscaped = (exhibitor.contactEmail || '').trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const associatedUser = await User.findOne({
        email: { $regex: new RegExp(`^${emailEscaped}$`, 'i') }
      }).select('name email role isVerified createdAt');

      return res.status(200).json({
        success: true,
        type: 'exhibitor',
        data: {
          ...exhibitor.toObject(),
          associatedUser
        }
      });
    }

    if (type === 'organizers') {
      const user = await User.findById(id).populate('organization');
      if (!user) {
        return res.status(404).json({ success: false, error: 'Organizer user account not found' });
      }

      // Find any events associated with this organizer / organization
      const orgId = user.organization?._id || user.organization;
      const events = await Event.find({
        $or: [
          { organizer: orgId },
          { claimedBy: user._id }
        ]
      }).select('title city startDate venue status slug');

      return res.status(200).json({
        success: true,
        type: 'organizer',
        data: {
          ...user.toObject(),
          events
        }
      });
    }

    if (type === 'events' || type === 'claims') {
      const event = await Event.findById(id)
        .populate('organizer', 'name email contact address')
        .populate('claimedBy', 'name email role isVerified');

      if (!event) {
        return res.status(404).json({ success: false, error: 'Event record not found' });
      }

      return res.status(200).json({
        success: true,
        type: type === 'claims' ? 'claim' : 'event',
        data: event
      });
    }

    return res.status(400).json({ success: false, error: `Unsupported moderation type: ${type}` });
  } catch (error) {
    next(error);
  }
});

// @desc    Get pending organizer account registrations (disabled: accounts auto-approve on signup)
// @route   GET /api/admin/pending-organizers
router.get('/pending-organizers', async (req, res, next) => {
  try {
    await User.updateMany({ isVerified: false }, { $set: { isVerified: true } });

    res.status(200).json({
      success: true,
      data: []
    });
  } catch (error) {
    next(error);
  }
});

// @desc    Approve or Reject Organizer registration
// @route   PUT /api/admin/organizers/:id/status
router.put('/organizers/:id/status', async (req, res, next) => {
  try {
    const { action } = req.body; // 'approve' or 'reject'
    const user = await User.findById(req.params.id);

    if (!user) {
      return res.status(404).json({ success: false, error: 'User account not found' });
    }

    if (action === 'approve') {
      user.isVerified = true;
      await user.save();

      // Trigger automatic account creation notification email to organizer
      const org = await Organization.findById(user.organization);
      sendOrganizerApprovalNotification({
        name: user.name,
        email: user.email,
        orgName: org?.name || ''
      }).catch(err => console.error('[AdminRoutes] Email notification error:', err.message));
    } else if (action === 'reject') {
      // Delete or mark inactive
      await User.findByIdAndDelete(req.params.id);
    }

    res.status(200).json({
      success: true,
      message: `Organizer account request set to ${action}d successfully`
    });
  } catch (error) {
    next(error);
  }
});

// @desc    Get verified/approved organizers history
// @route   GET /api/admin/organizer-history
router.get('/organizer-history', async (req, res, next) => {
  try {
    const verifiedUsers = await User.find({ role: 'organizer', isVerified: true })
      .populate('organization')
      .sort({ updatedAt: -1 });

    res.status(200).json({
      success: true,
      data: verifiedUsers
    });
  } catch (error) {
    next(error);
  }
});

// @desc    Get pending exhibitor booth applications across all events
// @route   GET /api/admin/pending-exhibitors
router.get('/pending-exhibitors', async (req, res, next) => {
  try {
    const pendingExhibitors = await Exhibitor.find({ status: 'pending', moderationArchived: { $ne: true } })
      .populate('event', 'title city startDate venue')
      .sort({ createdAt: -1 });

    res.status(200).json({
      success: true,
      data: pendingExhibitors
    });
  } catch (error) {
    next(error);
  }
});

// @desc    Approve or Reject Exhibitor registration (Super Admin)
// @route   PUT /api/admin/exhibitors/:id/status
router.put('/exhibitors/:id/status', async (req, res, next) => {
  try {
    const { status } = req.body; // 'approved' or 'rejected'

    if (!status || !['approved', 'rejected', 'pending'].includes(status)) {
      return res.status(400).json({ success: false, error: 'Valid status is required' });
    }

    let exhibitor = await Exhibitor.findById(req.params.id);
    if (!exhibitor) {
      return res.status(404).json({ success: false, error: 'Exhibitor request not found' });
    }

    exhibitor.status = status;
    await exhibitor.save();

    // Sync to event if approved
    if (status === 'approved') {
      const event = await Event.findById(exhibitor.event);
      if (event) {
        const exists = event.exhibitors.some(e => e.name === exhibitor.name);
        if (!exists) {
          event.exhibitors.push({
            name: exhibitor.name,
            logo: exhibitor.logo,
            boothNumber: exhibitor.boothNumber,
            website: exhibitor.website,
            description: exhibitor.description
          });
          await event.save();
        }
      }

      // Trigger automatic approval email notification to exhibitor
      sendExhibitorApprovalNotification({
        companyName: exhibitor.name,
        contactEmail: exhibitor.contactEmail,
        eventName: event?.title || '',
        boothNumber: exhibitor.boothNumber
      }).catch(err => console.error('[AdminRoutes] Exhibitor email error:', err.message));
    }

    res.status(200).json({
      success: true,
      message: `Exhibitor onboarding request set to ${status} successfully`,
      exhibitor
    });
  } catch (error) {
    next(error);
  }
});

// @desc    Send manual email notification to organizer or exhibitor
// @route   POST /api/admin/send-notification
router.post('/send-notification', async (req, res, next) => {
  try {
    const { to, subject, message, recipientName } = req.body;
    if (!to || !message) {
      return res.status(400).json({ success: false, error: 'Recipient email and message content are required' });
    }

    const emailSubject = subject || `🎉 Account Onboarding Successful — Welcome to VisitExpo!`;
    const htmlContent = `
      <!DOCTYPE html>
      <html>
      <head>
        <meta charset="utf-8">
        <meta name="viewport" content="width=device-width, initial-scale=1.0">
        <title>Account Onboarding Successful</title>
        <style>
          body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; background-color: #f8fafc; margin: 0; padding: 0; color: #1e293b; }
          .wrapper { width: 100%; table-layout: fixed; background-color: #f8fafc; padding: 40px 0; }
          .main-card { max-width: 600px; margin: 0 auto; background: #ffffff; border-radius: 20px; overflow: hidden; box-shadow: 0 10px 30px rgba(0,0,0,0.06); border: 1px solid #e2e8f0; }
          .header { background: linear-gradient(135deg, #4f46e5 0%, #7c3aed 100%); padding: 40px 32px; text-align: center; color: #ffffff; }
          .brand-badge { display: inline-block; background: rgba(255,255,255,0.2); backdrop-filter: blur(10px); padding: 6px 16px; border-radius: 50px; font-size: 11px; font-weight: 800; letter-spacing: 1px; text-transform: uppercase; margin-bottom: 12px; }
          .header h1 { margin: 0; font-size: 26px; font-weight: 800; letter-spacing: -0.5px; line-height: 1.2; }
          .content { padding: 36px 32px; }
          .greeting { font-size: 20px; font-weight: 800; color: #0f172a; margin-bottom: 12px; }
          .status-box { background: #f0fdf4; border: 1px solid #bbf7d0; border-radius: 16px; padding: 20px; margin: 20px 0; text-align: center; }
          .status-badge { display: inline-block; background: #22c55e; color: #ffffff; font-weight: 800; padding: 6px 16px; border-radius: 50px; font-size: 13px; margin-bottom: 8px; }
          .status-text { font-size: 14px; color: #166534; font-weight: 700; margin: 0; }
          .msg-body { font-size: 15px; color: #334155; line-height: 1.6; margin: 20px 0; white-space: pre-wrap; background: #f8fafc; border-left: 4px solid #4f46e5; padding: 20px; border-radius: 8px; }
          .btn-container { text-align: center; margin: 32px 0 16px 0; }
          .btn { display: inline-block; background: linear-gradient(135deg, #4f46e5 0%, #6366f1 100%); color: #ffffff !important; font-weight: 800; text-decoration: none; padding: 16px 36px; border-radius: 14px; font-size: 15px; box-shadow: 0 6px 20px rgba(79,70,229,0.35); }
          .footer { background: #f8fafc; border-top: 1px solid #e2e8f0; padding: 24px; text-align: center; font-size: 12px; color: #94a3b8; line-height: 1.5; }
          .footer a { color: #6366f1; text-decoration: none; font-weight: 700; }
        </style>
      </head>
      <body>
        <div class="wrapper">
          <div class="main-card">
            <div class="header">
              <div class="brand-badge">VisitExpo Engine</div>
              <h1>Account Onboarding Successful 🎉</h1>
            </div>
            <div class="content">
              <div class="greeting">Hello ${recipientName || 'Valued Partner'},</div>
              
              <div class="status-box">
                <span class="status-badge">✓ Onboarding Complete</span>
                <p class="status-text">Your VisitExpo account has been created and verified successfully!</p>
              </div>

              <div class="msg-body">${message}</div>

              <div class="btn-container">
                <a href="https://visitexpo-client.vercel.app/login" class="btn" target="_blank">Access Your Dashboard &rarr;</a>
              </div>
            </div>
            <div class="footer">
              VisitExpo Inc. &bull; Official Event & Expo Synchronization Engine<br>
              Questions? Reach us at <a href="mailto:support@visitexpo.in">support@visitexpo.in</a> &bull; <a href="https://visitexpo.in">visitexpo.in</a>
            </div>
          </div>
        </div>
      </body>
      </html>
    `;

    const result = await sendEmail({ to, subject: emailSubject, html: htmlContent });
    if (!result.success) {
      return res.status(400).json({
        success: false,
        error: `SMTP Login Failed: Please ensure the 'support@visitexpo.in' email account is fully created in cPanel by clicking the blue 'Create' button. (${result.error})`
      });
    }

    res.status(200).json({
      success: true,
      message: `Notification email successfully sent to ${to}`
    });
  } catch (error) {
    next(error);
  }
});

// @desc    Get processed exhibitors history (approved or rejected)
// @route   GET /api/admin/exhibitor-history
router.get('/exhibitor-history', async (req, res, next) => {
  try {
    const processedExhibitors = await Exhibitor.find({
      status: { $in: ['approved', 'rejected'] },
      moderationArchived: { $ne: true }
    })
      .populate('event', 'title city startDate venue')
      .sort({ updatedAt: -1 });

    res.status(200).json({
      success: true,
      data: processedExhibitors
    });
  } catch (error) {
    next(error);
  }
});

// @desc    Get pending event ownership claims
// @route   GET /api/admin/pending-claims
router.get('/pending-claims', async (req, res, next) => {
  try {
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 200, 1), 500);
    const pendingClaims = await Event.find({ isClaimed: true, status: 'draft', moderationArchived: { $ne: true } })
      .select(EVENT_MODERATION_SELECT)
      .populate('createdBy', 'name email')
      .populate('claimedBy', 'name email')
      .populate('organizer', 'name contact')
      .sort({ updatedAt: -1 })
      .limit(limit)
      .lean();

    res.status(200).json({
      success: true,
      data: pendingClaims
    });
  } catch (error) {
    next(error);
  }
});

// @desc    Get approved event ownership claims history
// @route   GET /api/admin/claim-history
router.get('/claim-history', async (req, res, next) => {
  try {
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 150, 1), 500);
    const claimHistory = await Event.find({ isClaimed: true, status: 'published', moderationArchived: { $ne: true } })
      .select(EVENT_MODERATION_SELECT)
      .populate('createdBy', 'name email')
      .populate('claimedBy', 'name email')
      .populate('organizer', 'name contact')
      .sort({ updatedAt: -1 })
      .limit(limit)
      .lean();

    res.status(200).json({
      success: true,
      data: claimHistory
    });
  } catch (error) {
    next(error);
  }
});

// @desc    Approve or Reject Event Ownership Claim
// @route   PUT /api/admin/claims/:id/status
router.put('/claims/:id/status', async (req, res, next) => {
  try {
    const { action } = req.body; // 'approve' or 'reject'
    const event = await Event.findById(req.params.id);

    if (!event) {
      return res.status(404).json({ success: false, error: 'Claimed event record not found' });
    }
    event.claimRequests = event.claimRequests || [];

    if (action === 'approve') {
      event.status = 'published';
      const matchingRequest = [...event.claimRequests]
        .reverse()
        .find((request) => String(request.user) === String(event.claimedBy));
      if (matchingRequest) {
        matchingRequest.status = 'approved';
      } else if (event.claimedBy) {
        event.claimRequests.push({
          user: event.claimedBy,
          submittedAt: event.claimedAt || new Date(),
          status: 'approved'
        });
      }
      await event.save();
      // Also verify claiming user if exists
      if (event.claimedBy) {
        await User.findByIdAndUpdate(event.claimedBy, { isVerified: true });
      }
    } else if (action === 'reject') {
      if (event.claimedBy) {
        const matchingRequest = [...event.claimRequests]
          .reverse()
          .find((request) => String(request.user) === String(event.claimedBy));
        if (matchingRequest) {
          matchingRequest.status = 'rejected';
        } else {
          event.claimRequests.push({
            user: event.claimedBy,
            submittedAt: event.claimedAt || new Date(),
            status: 'rejected'
          });
        }
      }
      event.isClaimed = false;
      event.claimedBy = null;
      event.claimedAt = null;
      event.status = 'draft';
      await event.save();
    }

    categoriesCache = { data: null, timestamp: 0, ttl: 0 };
    organizersCache = { data: null, timestamp: 0, ttl: 0 };
    WordPressDirectorySyncService.clearCache();
    WordPressDirectorySyncService.notifyFrontendCacheRefresh(event.slug);

    res.status(200).json({
      success: true,
      message: `Event claim request set to ${action}d successfully`
    });
  } catch (error) {
    next(error);
  }
});

// ========================================================
// ORGANIZER EVENTS MANAGEMENT & WORDPRESS TWO-WAY SYNC
// ========================================================

// Short-lived cache for admin event filter facets (categories, years, venues, cities, countries)
let adminEventFacetsCache = { data: null, timestamp: 0, ttl: 2 * 60 * 1000 };

// @desc    Get all distinct filter facets (all categories, years, venues, cities, countries) for Events Management
// @route   GET /api/admin/events/facets
router.get('/events/facets', async (req, res, next) => {
  try {
    const force = req.query.refresh === 'true';
    const now = Date.now();
    if (!force && adminEventFacetsCache.data && now - adminEventFacetsCache.timestamp < adminEventFacetsCache.ttl) {
      return res.status(200).json({ success: true, data: adminEventFacetsCache.data });
    }

    const [
      eventCatsArr,
      eventCatSingle,
      dbCategories,
      rawVenues,
      rawCities,
      rawCountries,
      yearAgg
    ] = await Promise.all([
      Event.distinct('categories'),
      Event.distinct('category'),
      Category.find().select('name').lean(),
      Event.distinct('venue'),
      Event.distinct('city'),
      Event.distinct('country'),
      Event.aggregate([
        { $match: { startDate: { $type: 'date' } } },
        { $project: { year: { $year: '$startDate' } } },
        { $group: { _id: '$year', count: { $sum: 1 } } },
        { $sort: { _id: -1 } }
      ])
    ]);

    // Merge all categories (DB events + Category collection + WP taxonomy tree + core presets)
    const catMap = new Map();
    const addCat = (val) => {
      const clean = String(val || '').trim();
      if (!clean) return;
      const key = clean.toLowerCase();
      if (!catMap.has(key)) catMap.set(key, clean);
    };

    CATEGORIES_META.forEach((c) => addCat(c.name));
    Object.entries(WP_CATEGORY_TREE || {}).forEach(([parent, children]) => {
      addCat(parent);
      if (Array.isArray(children)) children.forEach(addCat);
    });
    (dbCategories || []).forEach((c) => addCat(c?.name));
    (eventCatsArr || []).forEach(addCat);
    (eventCatSingle || []).forEach(addCat);

    const categories = Array.from(catMap.values()).sort((a, b) => a.localeCompare(b));

    const cleanUniqueList = (arr) => {
      const m = new Map();
      (arr || []).forEach((v) => {
        const s = String(v || '').trim();
        if (!s || s.length < 2) return;
        const k = s.toLowerCase();
        if (!m.has(k)) m.set(k, s);
      });
      return Array.from(m.values()).sort((a, b) => a.localeCompare(b));
    };

    const venues = cleanUniqueList(rawVenues);
    const cities = cleanUniqueList(rawCities);
    const countries = cleanUniqueList(rawCountries);
    const years = (yearAgg || [])
      .map((y) => ({ year: Number(y._id), count: Number(y.count || 0) }))
      .filter((y) => Number.isFinite(y.year) && y.year >= 2000 && y.year <= 2100);

    const data = { categories, years, venues, cities, countries };
    adminEventFacetsCache = { data, timestamp: now, ttl: 2 * 60 * 1000 };

    res.status(200).json({ success: true, data });
  } catch (error) {
    next(error);
  }
});

// @desc    Get all events created by organizers with filtering, sorting & stats
// @route   GET /api/admin/events
router.get('/events', async (req, res, next) => {
  try {
    const {
      status,
      category,
      search,
      year,
      month,
      venue,
      city,
      country,
      wpSync,
      sort = 'updated_desc',
      page = 1,
      limit = 50
    } = req.query;
    const pageNum = Math.max(1, parseInt(page, 10) || 1);
    const limitNum = Math.min(100, Math.max(1, parseInt(limit, 10) || 50));
    const skip = (pageNum - 1) * limitNum;

    const conditions = [];

    // Status filter
    if (status && status !== 'all') {
      conditions.push({ status });
    }

    // Category filter (supports exact match & case-insensitive match across category & categories[])
    if (category && category !== 'all') {
      const catClean = String(category).trim();
      const escapedExact = catClean.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const exactRegex = new RegExp(`^${escapedExact}$`, 'i');
      const partialRegex = new RegExp(escapedExact, 'i');
      conditions.push({
        $or: [
          { categories: exactRegex },
          { category: exactRegex },
          { categories: partialRegex },
          { category: partialRegex }
        ]
      });
    }

    // Year / Timeline filter
    if (year && year !== 'all') {
      const yearStr = String(year).trim().toLowerCase();
      const todayStart = new Date();
      todayStart.setHours(0, 0, 0, 0);

      if (yearStr === 'tba') {
        conditions.push({
          $or: [{ startDate: null }, { startDate: { $exists: false } }]
        });
      } else if (yearStr === 'upcoming') {
        conditions.push({
          $or: [
            { endDate: { $gte: todayStart } },
            { startDate: { $gte: todayStart } }
          ]
        });
      } else if (yearStr === 'past') {
        conditions.push({
          startDate: { $lt: todayStart },
          $or: [{ endDate: { $lt: todayStart } }, { endDate: null }, { endDate: { $exists: false } }]
        });
      } else {
        const yNum = parseInt(yearStr, 10);
        if (Number.isFinite(yNum) && yNum >= 2000 && yNum <= 2100) {
          const mNum = parseInt(String(month || ''), 10);
          if (Number.isFinite(mNum) && mNum >= 1 && mNum <= 12) {
            const rangeStart = new Date(Date.UTC(yNum, mNum - 1, 1, 0, 0, 0));
            const rangeEnd = new Date(Date.UTC(yNum, mNum, 1, 0, 0, 0));
            conditions.push({ startDate: { $gte: rangeStart, $lt: rangeEnd } });
          } else {
            const rangeStart = new Date(Date.UTC(yNum, 0, 1, 0, 0, 0));
            const rangeEnd = new Date(Date.UTC(yNum + 1, 0, 1, 0, 0, 0));
            conditions.push({ startDate: { $gte: rangeStart, $lt: rangeEnd } });
          }
        }
      }
    } else if (month && month !== 'all') {
      const mNum = parseInt(String(month), 10);
      if (Number.isFinite(mNum) && mNum >= 1 && mNum <= 12) {
        conditions.push({
          startDate: { $type: 'date' },
          $expr: { $eq: [{ $month: '$startDate' }, mNum] }
        });
      }
    }

    // Venue filter
    if (venue && venue !== 'all') {
      const escapedVenue = String(venue).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      conditions.push({ venue: new RegExp(escapedVenue, 'i') });
    }

    // City filter
    if (city && city !== 'all') {
      const escapedCity = String(city).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      conditions.push({ city: new RegExp(escapedCity, 'i') });
    }

    // Country filter
    if (country && country !== 'all') {
      const escapedCountry = String(country).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      conditions.push({ country: new RegExp(escapedCountry, 'i') });
    }

    // WordPress Sync status filter
    if (wpSync === 'synced') {
      conditions.push({ wpPostId: { $exists: true, $nin: [null, ''] } });
    } else if (wpSync === 'unsynced') {
      conditions.push({ $or: [{ wpPostId: { $exists: false } }, { wpPostId: null }, { wpPostId: '' }] });
    }

    // Search query across title, venue, city, country, orgName, slug, wpPostId, categories
    if (search && search.trim()) {
      const searchClean = search.trim();
      const searchRegex = new RegExp(searchClean.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
      conditions.push({
        $or: [
          { title: searchRegex },
          { venue: searchRegex },
          { city: searchRegex },
          { country: searchRegex },
          { orgName: searchRegex },
          { slug: searchRegex },
          { wpPostId: searchRegex },
          { category: searchRegex },
          { categories: searchRegex }
        ]
      });
    }

    // Exclude permanently deleted events if any
    try {
      const deletedDocs = await DeletedEvent.find().select('slug title eventId').lean();
      if (deletedDocs && deletedDocs.length > 0) {
        const delSlugs = deletedDocs.map(d => d.slug).filter(Boolean);
        const delIds = deletedDocs.map(d => d.eventId).filter(id => mongoose.isValidObjectId(id));
        if (delIds.length > 0) {
          conditions.push({ _id: { $nin: delIds } });
        }
        if (delSlugs.length > 0) {
          conditions.push({ slug: { $nin: delSlugs } });
        }
      }
    } catch {}

    const query = conditions.length > 0 ? { $and: conditions } : {};

    // Dynamic sort mapping
    const sortMap = {
      updated_desc: { updatedAt: -1 },
      created_desc: { createdAt: -1 },
      date_asc: { startDate: 1, title: 1 },
      date_desc: { startDate: -1, title: 1 },
      title_asc: { title: 1 },
      title_desc: { title: -1 },
      city_asc: { city: 1, title: 1 },
      venue_asc: { venue: 1, title: 1 }
    };
    const sortSpec = sortMap[String(sort || 'updated_desc')] || { updatedAt: -1 };

    const [events, totalEvents, publishedCount, draftCount, cancelledCount, wpSyncedCount, filteredTotal] = await Promise.all([
      Event.find(query)
        .select('title slug venue city country startDate endDate timings banner orgName orgLogo orgEmail orgPhone orgAlternateEmails orgAlternatePhones orgWebsite category categories organizer isClaimed wpPostId wpUrl status isFreeEvent ticketingMode freePassQuota freePassUntil paidTicketPrice currency updatedAt createdAt')
        .populate('organizer', 'name logo website email contact')
        .sort(sortSpec)
        .skip(skip)
        .limit(limitNum)
        .lean(),
      Event.countDocuments(),
      Event.countDocuments({ status: 'published' }),
      Event.countDocuments({ status: 'draft' }),
      Event.countDocuments({ status: 'cancelled' }),
      Event.countDocuments({ wpPostId: { $exists: true, $ne: '' } }),
      Event.countDocuments(query)
    ]);

    // Enhance events with local images if missing
    const enhancedEvents = events.map(e => ({
      ...e,
      banner: e.banner || getWpImage(e.slug, e._id, e.wpPostId, e.title) || null
    }));

    res.status(200).json({
      success: true,
      data: {
        events: enhancedEvents,
        stats: {
          totalEvents,
          publishedCount,
          draftCount,
          cancelledCount,
          wpSyncedCount
        },
        pagination: {
          page: pageNum,
          limit: limitNum,
          total: filteredTotal,
          pages: Math.ceil(filteredTotal / limitNum) || 1
        }
      }
    });
  } catch (error) {
    next(error);
  }
});

// @desc    Get single event by ID for admin inspection/editing
// @route   GET /api/admin/events/:id
router.get('/events/:id', async (req, res, next) => {
  try {
    const { id } = req.params;
    let event = null;
    if (mongoose.isValidObjectId(id)) {
      event = await Event.findById(id)
        .populate('organizer', 'name logo website email contact')
        .populate('createdBy', 'name email')
        .lean();
    }
    if (!event) {
      event = await Event.findOne({ slug: id })
        .populate('organizer', 'name logo website email contact')
        .populate('createdBy', 'name email')
        .lean();
    }

    if (!event) {
      return res.status(404).json({ success: false, error: 'Event not found' });
    }

    // Fallback banner image if missing
    event.banner = event.banner || getWpImage(event.slug, event._id, event.wpPostId, event.title) || null;
    event.showOrganizerDetails = Boolean(event.showOrganizerDetails);

    // Fetch live Interested, Followers, Booth Requests & Visitor Pass counts + recent records
    const cleanSlug = String(event.slug || '').toLowerCase().trim();
    const eventIdStr = String(event._id);
    const engMatchOr = [{ eventId: eventIdStr }];
    if (cleanSlug) engMatchOr.push({ eventSlug: cleanSlug });

    const boothMatchOr = [{ event: event._id }];
    if (cleanSlug) boothMatchOr.push({ eventSlug: cleanSlug });

    const [
      interestedCount,
      followersCount,
      liveEngagements,
      boothRequestsCount,
      liveBoothRequests,
      visitorDocsCount,
      visitorPassBoothReqCount
    ] = await Promise.all([
      EventEngagement.countDocuments({
        $and: [
          { $or: engMatchOr },
          { status: 'active' },
          { $or: [{ isInterested: true }, { type: { $in: ['interested', 'both'] } }] }
        ]
      }).catch(() => 0),
      EventEngagement.countDocuments({
        $and: [
          { $or: engMatchOr },
          { status: 'active' },
          { $or: [{ isFollowed: true }, { type: { $in: ['follower', 'both'] } }] }
        ]
      }).catch(() => 0),
      EventEngagement.find({
        $and: [
          { $or: engMatchOr },
          { status: 'active' },
          { $or: [{ isInterested: true }, { isFollowed: true }, { type: { $in: ['interested', 'follower', 'both'] } }] }
        ]
      })
        .select('userName userEmail userPhone userCompany userDesignation userRole type isInterested isFollowed isDummy createdAt')
        .sort({ createdAt: -1 })
        .limit(100)
        .lean()
        .catch(() => []),
      BoothRequest.countDocuments({
        $or: boothMatchOr,
        requestCategory: { $ne: 'visitor_pass' },
        isArchived: { $ne: true }
      }).catch(() => 0),
      BoothRequest.find({
        $or: boothMatchOr,
        requestCategory: { $ne: 'visitor_pass' },
        isArchived: { $ne: true }
      })
        .select('name email phone company designation stallType stallSize inquiryType message status createdAt')
        .sort({ createdAt: -1 })
        .limit(50)
        .lean()
        .catch(() => []),
      Visitor.countDocuments({
        event: event._id,
        registrationStatus: { $ne: 'cancelled' }
      }).catch(() => 0),
      BoothRequest.countDocuments({
        $or: boothMatchOr,
        requestCategory: 'visitor_pass',
        isArchived: { $ne: true }
      }).catch(() => 0)
    ]);

    const visitorPassRequestsCount = Math.max(
      visitorDocsCount || 0,
      visitorPassBoothReqCount || 0,
      Number(event.freePassClaimedCount || 0)
    );

    event.liveStats = {
      interestedCount: interestedCount || 0,
      followersCount: followersCount || 0,
      totalEngagedCount: liveEngagements.length,
      boothRequestsCount: boothRequestsCount || 0,
      visitorPassRequestsCount
    };
    event.liveEngagements = liveEngagements.map((e) => ({
      ...e,
      isDummy: Boolean(e.isDummy) || String(e.userEmail || '').toLowerCase().endsWith('@dummy.visitexpo.internal')
    }));
    event.liveBoothRequests = liveBoothRequests;

    res.status(200).json({
      success: true,
      data: event
    });
  } catch (error) {
    next(error);
  }
});

// @desc    Admin edit event & real-time sync changes to WordPress
// @route   PUT /api/admin/events/:id
router.put('/events/:id', requirePermission('events.write', 'moderation.write'), async (req, res, next) => {
  try {
    const { id } = req.params;
    const updates = req.body || {};

    let event = null;
    if (mongoose.isValidObjectId(id)) {
      event = await Event.findById(id);
    }
    if (!event) {
      event = await Event.findOne({ slug: id });
    }

    if (!event) {
      return res.status(404).json({ success: false, error: 'Event record not found' });
    }

    // Editable fields
    const allowedFields = [
      'title', 'slug', 'description', 'excerpt', 'banner', 'bannerAlt', 'bannerTitle', 'bannerCaption', 'bannerDescription', 'bannerWidth', 'bannerHeight', 'gallery', 'galleryMeta',
      'brochurePdf', 'promoVideoUrl', 'socials',
      'venue', 'address', 'city', 'state', 'country', 'lat', 'lng', 'startDate', 'endDate', 'timings',
      'industry', 'categories', 'tags', 'status', 'orgName', 'orgEmail', 'orgPhone',
      'orgAlternateEmails', 'orgAlternatePhones',
      'orgWebsite', 'orgDesc', 'orgLogo', 'showOrganizerDetails', 'ticketingMode', 'isFreeEvent',
      'freePassQuota', 'freePassUntil', 'paidTicketPrice', 'currency',
      'schedules', 'faqsList', 'sponsorsList', 'contactShortcode', 'seo',
      'eventType', 'livestream', 'virtualSettings'
    ];

    allowedFields.forEach(field => {
      if (updates[field] !== undefined) {
        if (field === 'orgAlternateEmails' || field === 'orgAlternatePhones') {
          const rawList = Array.isArray(updates[field])
            ? updates[field]
            : typeof updates[field] === 'string'
              ? updates[field].split(',')
              : [];
          event[field] = Array.from(
            new Set(
              rawList
                .map((item) => String(item || '').trim())
                .filter((item) => item && !/^\+\d{1,4}$/.test(item))
            )
          );
        } else {
          event[field] = updates[field];
        }
      }
    });

    if (
      updates.ticketingMode !== undefined ||
      updates.isFreeEvent !== undefined ||
      updates.paidTicketPrice !== undefined ||
      updates.freePassQuota !== undefined ||
      updates.freePassUntil !== undefined
    ) {
      const normalized = normalizeTicketingFields({
        ticketingMode: updates.ticketingMode ?? event.ticketingMode,
        isFreeEvent: updates.isFreeEvent ?? event.isFreeEvent,
        paidTicketPrice: updates.paidTicketPrice ?? event.paidTicketPrice,
        currency: updates.currency ?? event.currency,
        freePassQuota: updates.freePassQuota ?? event.freePassQuota,
        freePassUntil: updates.freePassUntil !== undefined ? updates.freePassUntil : event.freePassUntil
      });
      Object.assign(event, normalized);
    }

    await event.save();

    // Sync default/early-access ticket tiers if ticketing fields were updated
    if (
      updates.ticketingMode !== undefined ||
      updates.isFreeEvent !== undefined ||
      updates.paidTicketPrice !== undefined ||
      updates.freePassQuota !== undefined ||
      updates.freePassUntil !== undefined ||
      updates.currency !== undefined
    ) {
      try {
        await syncDefaultTicketTierForEvent(Ticket, event._id, event);
      } catch (tierErr) {
        console.warn('Failed to sync ticket tier during admin update:', tierErr);
      }
    }

    // Real-time synchronization to WordPress!
    let wpSyncSuccess = false;
    let wpData = null;
    try {
      wpData = await syncEventToWordPress(event);
      if (wpData) {
        wpSyncSuccess = true;
      }
    } catch (wpErr) {
      console.warn('[Admin] Automatic WordPress sync encountered warning:', wpErr.message);
    }

    // Invalidate backend & frontend directory caches immediately so edits/status changes appear in search
    categoriesCache = { data: null, timestamp: 0, ttl: 0 };
    organizersCache = { data: null, timestamp: 0, ttl: 0 };
    WordPressDirectorySyncService.clearCache();
    WordPressDirectorySyncService.notifyFrontendCacheRefresh(event.slug);

    // Re-fetch populated
    const populated = await Event.findById(event._id)
      .populate('organizer', 'name logo website email contact')
      .populate('createdBy', 'name email')
      .lean();

    res.status(200).json({
      success: true,
      message: wpSyncSuccess 
        ? 'Event updated successfully and synced to WordPress!'
        : 'Event updated in database. WordPress sync queued.',
      event: populated,
      wpSynced: wpSyncSuccess || !!event.wpPostId,
      wpPostId: event.wpPostId,
      wpUrl: event.wpUrl
    });
  } catch (error) {
    next(error);
  }
});

// @desc    Toggle public visibility of organiser details on user-facing event pages (hidden by default)
// @route   PUT /api/admin/events/:id/organizer-visibility
router.put('/events/:id/organizer-visibility', requirePermission('events.write', 'moderation.write'), async (req, res, next) => {
  try {
    const { id } = req.params;
    let event = null;
    if (mongoose.isValidObjectId(id)) {
      event = await Event.findById(id);
    }
    if (!event) {
      event = await Event.findOne({ slug: id });
    }
    if (!event) {
      return res.status(404).json({ success: false, error: 'Event record not found' });
    }

    const nextVisible =
      typeof req.body?.showOrganizerDetails === 'boolean'
        ? req.body.showOrganizerDetails
        : !Boolean(event.showOrganizerDetails);

    event.showOrganizerDetails = nextVisible;
    await event.save();

    categoriesCache = { data: null, timestamp: 0, ttl: 0 };
    organizersCache = { data: null, timestamp: 0, ttl: 0 };
    WordPressDirectorySyncService.clearCache();
    WordPressDirectorySyncService.notifyFrontendCacheRefresh(event.slug);

    res.status(200).json({
      success: true,
      showOrganizerDetails: nextVisible,
      message: nextVisible
        ? 'Organiser details are now public on the event page.'
        : 'Organiser details are now hidden from the public event page.',
      event: {
        _id: event._id,
        slug: event.slug,
        title: event.title,
        showOrganizerDetails: nextVisible
      }
    });
  } catch (error) {
    next(error);
  }
});

// @desc    Manually force-sync single event to WordPress
// @route   POST /api/admin/events/:id/sync-wp
router.post('/events/:id/sync-wp', requirePermission('events.write', 'moderation.write'), async (req, res, next) => {
  try {
    const { id } = req.params;
    let event = null;
    if (mongoose.isValidObjectId(id)) {
      event = await Event.findById(id);
    }
    if (!event) {
      event = await Event.findOne({ slug: id });
    }

    if (!event) {
      return res.status(404).json({ success: false, error: 'Event not found' });
    }

    const wpResult = await syncEventToWordPress(event);
    if (!wpResult) {
      return res.status(502).json({
        success: false,
        error: 'Failed to sync event to WordPress. Please check WordPress API credentials in environment configuration.'
      });
    }

    res.status(200).json({
      success: true,
      message: `Event successfully synchronized to WordPress (Post ID #${event.wpPostId || wpResult.id})`,
      wpPostId: event.wpPostId || wpResult.id,
      wpUrl: event.wpUrl || wpResult.link
    });
  } catch (error) {
    next(error);
  }
});

// @desc    Get pending event onboarding submissions
// @route   GET /api/admin/pending-events
router.get('/pending-events', async (req, res, next) => {
  try {
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 200, 1), 500);
    const pendingEvents = await Event.find({ status: 'draft', isClaimed: { $ne: true }, moderationArchived: { $ne: true } })
      .select(EVENT_MODERATION_SELECT)
      .populate('createdBy', 'name email')
      .populate('organizer', 'name contact')
      .sort({ updatedAt: -1 })
      .limit(limit)
      .lean();

    res.status(200).json({
      success: true,
      data: pendingEvents
    });
  } catch (error) {
    next(error);
  }
});

// @desc    Get approved/moderated new events history
// @route   GET /api/admin/event-history
router.get('/event-history', async (req, res, next) => {
  try {
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 60, 1), 500);
    const eventHistory = await Event.find({
      status: { $in: ['published', 'cancelled'] },
      isClaimed: { $ne: true },
      moderationArchived: { $ne: true }
    })
      .select(EVENT_MODERATION_SELECT)
      .populate('createdBy', 'name email')
      .populate('organizer', 'name contact')
      .sort({ updatedAt: -1 })
      .limit(limit)
      .lean();

    res.status(200).json({
      success: true,
      data: eventHistory
    });
  } catch (error) {
    next(error);
  }
});

// @desc    Approve or Reject Event Onboarding Submission
// @route   PUT /api/admin/events/:id/status
router.put('/events/:id/status', requirePermission('moderation.write', 'events.write'), async (req, res, next) => {
  try {
    const { action, rejectionReason } = req.body; // 'approve' or 'reject'
    if (action === 'reject' && (typeof rejectionReason !== 'string' || !rejectionReason.trim())) {
      return res.status(400).json({ success: false, error: 'A rejection reason is required' });
    }

    const event = await Event.findById(req.params.id);

    if (!event) {
      return res.status(404).json({ success: false, error: 'Event record not found' });
    }

    if (action === 'approve') {
      event.status = 'published';
      event.rejectionReason = '';
      await event.save();

      // Real-time Sync to WordPress with status=published
      await syncEventToWordPress(event);
      categoriesCache = { data: null, timestamp: 0, ttl: 0 };
      organizersCache = { data: null, timestamp: 0, ttl: 0 };
      WordPressDirectorySyncService.clearCache();
      WordPressDirectorySyncService.notifyFrontendCacheRefresh(event.slug);
    } else if (action === 'reject') {
      event.status = 'cancelled';
      event.rejectionReason = rejectionReason.trim();
      await event.save();
      categoriesCache = { data: null, timestamp: 0, ttl: 0 };
      organizersCache = { data: null, timestamp: 0, ttl: 0 };
      WordPressDirectorySyncService.clearCache();
      WordPressDirectorySyncService.notifyFrontendCacheRefresh(event.slug);
    }

    res.status(200).json({
      success: true,
      message: `Event onboarding request set to ${action}d successfully`,
      event
    });
  } catch (error) {
    next(error);
  }
});

// @desc    Bulk Approve or Reject Event Onboarding Submissions
// @route   POST /api/admin/events/bulk-status
router.post('/events/bulk-status', requirePermission('moderation.write', 'events.write'), async (req, res, next) => {
  try {
    const { eventIds, action, rejectionReason } = req.body; // 'approve' or 'reject'
    if (!Array.isArray(eventIds) || eventIds.length === 0) {
      return res.status(400).json({ success: false, error: 'eventIds array is required' });
    }

    if (!['approve', 'reject'].includes(action)) {
      return res.status(400).json({ success: false, error: 'action must be approve or reject' });
    }
    if (action === 'reject' && (typeof rejectionReason !== 'string' || !rejectionReason.trim())) {
      return res.status(400).json({ success: false, error: 'A rejection reason is required' });
    }

    const events = await Event.find({ _id: { $in: eventIds } });
    if (!events || events.length === 0) {
      return res.status(404).json({ success: false, error: 'No matching events found' });
    }

    let processedCount = 0;
    let failedCount = 0;

    for (const event of events) {
      try {
        if (action === 'approve') {
          event.status = 'published';
          event.rejectionReason = '';
          await event.save();
          // Real-time sync to WordPress Pages in background
          syncEventToWordPress(event).catch(wpErr => {
            console.warn(`[Bulk Sync] WP Sync note for event ${event._id}:`, wpErr.message);
          });
        } else if (action === 'reject') {
          event.status = 'cancelled';
          event.rejectionReason = rejectionReason.trim();
          await event.save();
        }
        processedCount++;
      } catch (err) {
        console.error(`[Bulk Event Status] Failed to process event ${event._id}:`, err);
        failedCount++;
      }
    }

    if (processedCount > 0) {
      categoriesCache = { data: null, timestamp: 0, ttl: 0 };
      organizersCache = { data: null, timestamp: 0, ttl: 0 };
      WordPressDirectorySyncService.clearCache();
      WordPressDirectorySyncService.notifyFrontendCacheRefresh();
    }

    res.status(200).json({
      success: true,
      message: `Successfully ${action}d ${processedCount} event${processedCount !== 1 ? 's' : ''}${failedCount > 0 ? ` (${failedCount} failed)` : ''}!`,
      data: {
        processedCount,
        failedCount,
        action
      }
    });
  } catch (error) {
    next(error);
  }
});

// @desc    Bulk Archive or Restore Event Onboarding Submissions
// @route   POST /api/admin/events/bulk-archive
router.post('/events/bulk-archive', requirePermission('moderation.write', 'events.write'), async (req, res, next) => {
  try {
    const { eventIds, archived = true } = req.body;
    if (!Array.isArray(eventIds) || eventIds.length === 0) {
      return res.status(400).json({ success: false, error: 'eventIds array is required' });
    }

    const result = await Event.updateMany(
      { _id: { $in: eventIds } },
      {
        $set: {
          moderationArchived: Boolean(archived),
          moderationArchivedAt: archived ? new Date() : null
        }
      }
    );

    const processedCount = result.modifiedCount ?? result.matchedCount ?? 0;
    res.status(200).json({
      success: true,
      message: archived
        ? `Archived ${processedCount} event request${processedCount !== 1 ? 's' : ''} successfully.`
        : `Restored ${processedCount} event request${processedCount !== 1 ? 's' : ''} from archive.`,
      data: { processedCount, archived: Boolean(archived) }
    });
  } catch (error) {
    next(error);
  }
});

// @desc    Permanently delete an event across MongoDB, WordPress directory, and Category breakdowns
// @route   DELETE /api/admin/events/:id
router.delete('/events/:id', requirePermission('events.delete', 'moderation.delete'), async (req, res, next) => {
  try {
    const targetId = req.params.id;
    const { slug, title, wpPostId, reason } = req.body || {};
    const callerId = req.user?.id || getCallerId(req);

    // 1. Delete from MongoDB Event collection if exists
    let deletedDoc = null;
    try {
      deletedDoc = await Event.findOneAndDelete({
        $or: [
          { _id: mongoose.isValidObjectId(targetId) ? targetId : null },
          { slug: targetId },
          { slug: slug || null },
          { wpPostId: targetId },
          { wpPostId: wpPostId || null }
        ].filter(Boolean)
      });
    } catch (dbErr) {
      console.warn('[Admin] MongoDB delete event query warning:', dbErr.message);
    }

    const eventTitle = title || deletedDoc?.title || 'Exhibition Event';
    const eventSlug = slug || deletedDoc?.slug || targetId;
    const eventWpId = wpPostId || deletedDoc?.wpPostId || targetId;

    // 2. Record in DeletedEvent for permanent exclusion across WordPress and aggregated directory
    await DeletedEvent.findOneAndUpdate(
      {
        $or: [
          { eventId: String(targetId) },
          { slug: String(eventSlug) },
          { wpPostId: String(eventWpId) }
        ]
      },
      {
        eventId: String(targetId),
        slug: String(eventSlug),
        title: eventTitle,
        wpPostId: String(eventWpId),
        deletedAt: new Date(),
        deletedBy: callerId && mongoose.isValidObjectId(callerId) ? callerId : null,
        reason: reason || 'Deleted by Super Admin'
      },
      { upsert: true, new: true, setDefaultsOnInsert: true }
    );

    // 3. Clean up any related tickets or exhibitor associations
    if (deletedDoc?._id) {
      try {
        await Exhibitor.updateMany(
          { event: deletedDoc._id },
          { $set: { event: null } }
        );
      } catch (exErr) {
        console.warn('[Admin] Exhibitor disassociation warning:', exErr.message);
      }
    }

    // 4. Invalidate in-memory & directory caches immediately (backend + frontend)
    categoriesCache = { data: null, timestamp: 0, ttl: 0 };
    organizersCache = { data: null, timestamp: 0, ttl: 0 };
    WordPressDirectorySyncService.removeDeletedEventFromCache({
      eventId: deletedDoc?._id || targetId,
      slug: eventSlug,
      wpPostId: eventWpId,
      title: eventTitle
    });
    WordPressDirectorySyncService.notifyFrontendCacheRefresh();

    res.status(200).json({
      success: true,
      message: `Event "${eventTitle}" permanently deleted successfully.`
    });
  } catch (error) {
    next(error);
  }
});

// @desc    Get detailed applicant dossier for approval inspection
// @route   GET /api/admin/moderation/:type/:id
router.get('/moderation/:type/:id', async (req, res, next) => {
  try {
    const { type, id } = req.params;

    if (!mongoose.isValidObjectId(id)) {
      return res.status(400).json({ success: false, error: 'Invalid applicant ID format' });
    }

    if (type === 'exhibitors') {
      let exhibitor = await Exhibitor.findById(id)
        .populate('event', 'title city startDate endDate venue slug banner logo description organizer')
        .lean();

      if (!exhibitor) {
        return res.status(404).json({ success: false, error: 'Exhibitor application record not found' });
      }

      // Find associated login user account if exists
      const emailEscaped = (exhibitor.contactEmail || '').trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const associatedUser = await User.findOne({
        email: { $regex: new RegExp(`^${emailEscaped}$`, 'i') }
      }).select('name email role isVerified createdAt').lean();

      return res.status(200).json({
        success: true,
        data: {
          ...exhibitor,
          associatedUser: associatedUser || null
        }
      });
    }

    if (type === 'organizers') {
      const user = await User.findById(id)
        .populate('organization')
        .select('-password')
        .lean();

      if (!user) {
        return res.status(404).json({ success: false, error: 'Organizer account record not found' });
      }

      // Find events linked to this organizer
      const events = await Event.find({ organizer: user._id })
        .select('title city startDate endDate venue status banner slug')
        .sort({ createdAt: -1 })
        .lean();

      return res.status(200).json({
        success: true,
        data: {
          ...user,
          events: events || []
        }
      });
    }

    if (type === 'events') {
      const event = await Event.findById(id)
        .populate('organizer', 'name contact email website phone')
        .lean();

      if (!event) {
        return res.status(404).json({ success: false, error: 'Event onboarding record not found' });
      }

      return res.status(200).json({
        success: true,
        data: event
      });
    }

    if (type === 'claims') {
      const event = await Event.findById(id)
        .populate(
          'claimedBy',
          'name email workEmail phone company city role plan isPlanActive isVerified isPhoneVerified authProvider createdAt'
        )
        .populate('organizer', 'name logo website description contact address createdAt')
        .populate('claimRequests.user', 'name email workEmail phone company role isVerified')
        .lean();

      if (!event) {
        return res.status(404).json({ success: false, error: 'Event claim record not found' });
      }

      // Compute claimant activity stats for admin verification context
      let claimantStats = { totalClaimedEvents: 0, approvedClaims: 0, pendingClaims: 0 };
      const claimantId = event.claimedBy?._id || event.claimedBy;
      if (claimantId && mongoose.isValidObjectId(claimantId)) {
        const [totalClaimed, approvedClaims, pendingClaims] = await Promise.all([
          Event.countDocuments({ claimedBy: claimantId, isClaimed: true }),
          Event.countDocuments({ claimedBy: claimantId, isClaimed: true, status: 'published' }),
          Event.countDocuments({ claimedBy: claimantId, isClaimed: true, status: 'draft' })
        ]);
        claimantStats = { totalClaimedEvents: totalClaimed, approvedClaims, pendingClaims };
      }

      return res.status(200).json({
        success: true,
        data: {
          ...event,
          banner: event.banner || getWpImage(event.slug, event._id, event.wpPostId, event.title) || null,
          claimantStats
        }
      });
    }

    return res.status(400).json({ success: false, error: `Unsupported moderation category: ${type}` });
  } catch (error) {
    next(error);
  }
});

// ============================================================================
// SUBADMIN & RBAC PERMISSION MANAGEMENT
// ============================================================================

export const ADMIN_PERMISSION_MODULES = [
  {
    category: 'Core & Moderation',
    icon: 'ShieldCheck',
    permissions: [
      { id: 'dashboard.view', label: 'Overview (Dashboard & Metrics)', description: 'View high-level platform health, revenue metrics, and KPIs', sections: ['Overview'] },
      { id: 'moderation.view', label: 'Approval System (Moderation)', description: 'Inspect pending events, claims, organiser and exhibitor onboarding applications', sections: ['Approval System'] },
      { id: 'moderation.manage', label: 'Approval System (Moderation)', description: 'Approve, reject, edit pending submissions, or assign booth numbers', sections: ['Approval System'] },
    ]
  },
  {
    category: 'Events & Content',
    icon: 'Calendar',
    permissions: [
      { id: 'events.view', label: 'Events Management', description: 'View events, postponed dates, expo reports, and banner spotlight requests', sections: ['Events Management', 'Postponed & Dates', 'Expo Reports', 'Banner Spotlight'] },
      { id: 'events.manage', label: 'Events Management', description: 'Create, edit, delete events, postpone dates, manage banners, and sync to WordPress', sections: ['Events Management', 'Postponed & Dates', 'Expo Reports', 'Banner Spotlight'] },
      { id: 'event_reports.manage', label: 'Event Reports', description: 'Review visitor/exhibitor event issue reports, reply to reporters, and mark issues fixed', sections: ['Event Reports'] },
      { id: 'categories.view', label: 'Event Categories', description: 'Inspect category taxonomies and subsectors', sections: ['Event Categories'] },
      { id: 'categories.manage', label: 'Event Categories', description: 'Create, edit, and delete event categories and groupings', sections: ['Event Categories'] },
      { id: 'sponsors.manage', label: 'Our Sponsors', description: 'Add, edit, and delete partner sponsors and tier showcases', sections: ['Our Sponsors'] },
      { id: 'faqs.manage', label: 'FAQ Management', description: 'Create, edit, publish/hide, and delete public FAQs', sections: ['FAQ Management'] },
      { id: 'reviews.manage', label: 'Reviews Moderation', description: 'Approve, feature, reject, or delete public visitor & exhibitor reviews', sections: ['Reviews Moderation'] },
    ]
  },
  {
    category: 'Directory & User Entities',
    icon: 'Users',
    permissions: [
      { id: 'organizers.view', label: 'Organisers & Featured', description: 'Browse registered expo organisers and homepage featured organisers', sections: ['Organisers', 'Featured Organisers'] },
      { id: 'organizers.manage', label: 'Organisers & Featured', description: 'Approve/edit featured organisers and delete organiser profiles', sections: ['Organisers', 'Featured Organisers'] },
      { id: 'organizations.view', label: 'Organizations', description: 'Browse platform organizations and their subscriptions', sections: ['Organizations'] },
      { id: 'organizations.manage', label: 'Organizations', description: 'Edit and delete business tenant organizations', sections: ['Organizations'] },
      { id: 'chat_organizers.view', label: 'Organiser Chat & Support', description: 'Inspect live chat organisers and organiser support chat threads', sections: ['Live Chat Organisers', 'Organiser Support Chat'] },
      { id: 'chat_organizers.manage', label: 'Organiser Chat & Support', description: 'Toggle live chat status, configure greetings, and reply in organiser support chat', sections: ['Live Chat Organisers', 'Organiser Support Chat'] },
      { id: 'exhibitors.view', label: 'Exhibitors', description: 'Browse exhibitors, booths, and stalls', sections: ['Exhibitors'] },
      { id: 'exhibitors.manage', label: 'Exhibitors', description: 'Approve/reject exhibitors, edit booth allocations, and remove exhibitors', sections: ['Exhibitors'] },
      { id: 'venues.manage', label: 'Venues & Venue Reports', description: 'Manage venue profiles, landing explore venues, and visitor venue reports', sections: ['Venues Directory', 'Venue Reports'] },
      { id: 'visitors.view', label: 'Visitors & Pass Requests', description: 'View, approve/check-in, or remove visitor pass registrations', sections: ['Visitors & Pass Requests'] },
      { id: 'attendees.view', label: 'Attendees & Followers', description: 'Browse interested attendees, followers, broadcast alerts, or remove records', sections: ['Attendees & Followers'] },
      { id: 'users.view', label: 'User Management', description: 'Search and inspect user dossiers across all roles', sections: ['User Management'] },
      { id: 'users.manage', label: 'User Management', description: 'Edit user metadata, suspend/reactivate, and delete user accounts', sections: ['User Management'] },
      { id: 'activity.view', label: 'Activity Monitor', description: 'Inspect live user page visits, clicks, sync history, or remove entries', sections: ['Activity Monitor'] },
      { id: 'rapid_creation.access', label: 'Rapid Creation', description: 'Generate dummy users/followers, impersonate accounts, or clear dummy data', sections: ['Rapid Creation'] },
    ]
  },
  {
    category: 'Finance, Billing & Communications',
    icon: 'CreditCard',
    permissions: [
      { id: 'plans.manage', label: 'Plans Management', description: 'Configure organiser pricing tiers, assign plans, or revert subscriptions', sections: ['Plans Management'] },
      { id: 'subscriptions.view', label: 'Subscriptions & Email Promotions', description: 'Inspect active SaaS subscriptions and organiser email promotion campaigns', sections: ['Subscriptions', 'Email Promotions'] },
      { id: 'subscriptions.manage', label: 'Subscriptions & Email Promotions', description: 'Manage SaaS subscription tiers and email promotion reports', sections: ['Subscriptions', 'Email Promotions'] },
      { id: 'invoices.view', label: 'Invoices & Sales', description: 'Inspect GST tax invoices and payment receipts', sections: ['Invoices & Sales'] },
      { id: 'tickets.manage', label: 'Support Tickets', description: 'Respond to, update priority/status, and resolve support tickets', sections: ['Support Tickets'] },
      { id: 'contacts.manage', label: 'Inquiries & Requests', description: 'Manage contact inquiries, booth requests, and speaker/VIP travel requests', sections: ['Contact Inquiries', 'Booth Requests', 'Speaker & VIP Requests'] },
    ]
  },
  {
    category: 'Administration & Security',
    icon: 'Lock',
    permissions: [
      { id: 'subadmins.manage', label: 'Subadmins & Roles', description: 'Provision subadmins, assign permissions, suspend, and revoke access', sections: ['Subadmins & Roles'] },
      { id: 'settings.manage', label: 'CMS & Settings', description: 'Configure platform CMS parameters and maintenance mode', sections: ['CMS & Settings'] },
    ]
  }
];

export const ADMIN_ROLE_PRESETS = [
  {
    id: 'operations_manager',
    name: 'Event Operations Manager',
    badge: 'Operations',
    badgeColor: 'bg-blue-500/10 text-blue-600 dark:text-blue-400 border-blue-500/30',
    description: 'Full control over events, organizers, exhibitors, categories, and sponsors',
    permissions: [
      'dashboard.view',
      'events.view',
      'events.manage',
      'event_reports.manage',
      'categories.view',
      'categories.manage',
      'organizers.view',
      'organizers.manage',
      'chat_organizers.view',
      'chat_organizers.manage',
      'exhibitors.view',
      'exhibitors.manage',
      'visitors.view',
      'attendees.view',
      'sponsors.manage',
      'plans.manage'
    ]
  },
  {
    id: 'content_moderator',
    name: 'Content & Moderation Officer',
    badge: 'Moderation',
    badgeColor: 'bg-amber-500/10 text-amber-600 dark:text-amber-400 border-amber-500/30',
    description: 'Reviews and approves pending applications, reviews, FAQs, and contact inquiries',
    permissions: [
      'dashboard.view',
      'moderation.view',
      'moderation.manage',
      'event_reports.manage',
      'reviews.manage',
      'faqs.manage',
      'contacts.manage'
    ]
  },
  {
    id: 'finance_admin',
    name: 'Billing & Financial Controller',
    badge: 'Finance',
    badgeColor: 'bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 border-emerald-500/30',
    description: 'Inspects and manages invoices, subscriptions, orders, and commercial data',
    permissions: [
      'dashboard.view',
      'subscriptions.view',
      'subscriptions.manage',
      'invoices.view',
      'tickets.manage',
      'plans.manage'
    ]
  },
  {
    id: 'full_admin',
    name: 'Executive Administrator',
    badge: 'Full Access',
    badgeColor: 'bg-purple-500/10 text-purple-600 dark:text-purple-400 border-purple-500/30',
    description: 'All permissions across the entire platform except subadmin provisioning',
    permissions: [
      'dashboard.view',
      'moderation.view',
      'moderation.manage',
      'events.view',
      'events.manage',
      'event_reports.manage',
      'categories.view',
      'categories.manage',
      'organizers.view',
      'organizers.manage',
      'organizations.view',
      'organizations.manage',
      'chat_organizers.view',
      'chat_organizers.manage',
      'exhibitors.view',
      'exhibitors.manage',
      'visitors.view',
      'attendees.view',
      'sponsors.manage',
      'faqs.manage',
      'reviews.manage',
      'users.view',
      'users.manage',
      'activity.view',
      'rapid_creation.access',
      'subscriptions.view',
      'subscriptions.manage',
      'plans.manage',
      'invoices.view',
      'tickets.manage',
      'contacts.manage',
      'settings.manage'
    ]
  }
];

// @desc    Get permissions registry and preset role templates
// @route   GET /api/admin/subadmins/permissions-schema
router.get('/subadmins/permissions-schema', async (req, res) => {
  res.status(200).json({
    success: true,
    modules: ADMIN_PERMISSION_MODULES,
    presets: ADMIN_ROLE_PRESETS
  });
});

// @desc    Get all subadmins and super admins
// @route   GET /api/admin/subadmins
router.get('/subadmins', async (req, res, next) => {
  try {
    const subadmins = await User.find({
      role: { $in: ['sub_admin', 'super_admin'] }
    })
      .select('-password')
      .sort({ role: -1, createdAt: -1 })
      .lean();

    const totalSubadmins = subadmins.filter(u => u.role === 'sub_admin').length;
    const activeSubadmins = subadmins.filter(u => u.role === 'sub_admin' && u.status === 'active' && !u.isSuspended).length;
    const suspendedSubadmins = subadmins.filter(u => u.role === 'sub_admin' && (u.status === 'suspended' || u.isSuspended)).length;
    const superAdmins = subadmins.filter(u => u.role === 'super_admin').length;

    res.status(200).json({
      success: true,
      subadmins,
      counts: {
        total: totalSubadmins,
        active: activeSubadmins,
        suspended: suspendedSubadmins,
        superAdmins
      }
    });
  } catch (error) {
    next(error);
  }
});

// @desc    Create a new subadmin account
// @route   POST /api/admin/subadmins
router.post('/subadmins', async (req, res, next) => {
  try {
    const { name, email, password, adminRole, permissions, phone, status } = req.body;

    if (!name || !name.trim()) {
      return res.status(400).json({ success: false, error: 'Subadmin full name is required' });
    }
    if (!email || !email.trim()) {
      return res.status(400).json({ success: false, error: 'Subadmin email address is required' });
    }
    if (!password || password.length < 6) {
      return res.status(400).json({ success: false, error: 'Password must be at least 6 characters' });
    }

    const normalizedEmail = email.toLowerCase().trim();
    const existing = await User.findOne({ email: normalizedEmail });
    if (existing) {
      return res.status(409).json({ success: false, error: `A user with email "${normalizedEmail}" already exists (Role: ${existing.role}).` });
    }

    const assignedPermissions = Array.isArray(permissions) ? permissions : [];
    const assignedRoleTitle = (adminRole || 'Sub Administrator').trim();

    const subadmin = await User.create({
      name: name.trim(),
      email: normalizedEmail,
      password: password,
      role: 'sub_admin',
      adminRole: assignedRoleTitle,
      permissions: assignedPermissions,
      phone: phone || '',
      isVerified: true,
      isPhoneVerified: true,
      status: status === 'suspended' ? 'suspended' : 'active',
      isSuspended: status === 'suspended',
      authProvider: 'local',
      hasCustomPassword: true
    });

    const responseUser = await User.findById(subadmin._id).select('-password').lean();

    res.status(201).json({
      success: true,
      message: `Subadmin "${name}" created successfully with ${assignedPermissions.length} permissions!`,
      subadmin: responseUser
    });
  } catch (error) {
    next(error);
  }
});

// @desc    Update a subadmin's permissions, role, status, or credentials
// @route   PUT /api/admin/subadmins/:id
router.put('/subadmins/:id', async (req, res, next) => {
  try {
    const { id } = req.params;
    const { name, adminRole, permissions, status, phone, password } = req.body;

    const subadmin = await User.findById(id);
    if (!subadmin) {
      return res.status(404).json({ success: false, error: 'Subadmin account not found' });
    }

    if (name && name.trim()) subadmin.name = name.trim();
    if (adminRole !== undefined) subadmin.adminRole = adminRole.trim();
    if (Array.isArray(permissions)) subadmin.permissions = permissions;
    if (phone !== undefined) subadmin.phone = phone.trim();

    if (status !== undefined) {
      subadmin.status = status;
      subadmin.isSuspended = status === 'suspended';
      if (status === 'suspended') {
        subadmin.suspendedAt = new Date();
      } else {
        subadmin.suspendedAt = null;
      }
    }

    if (password && password.trim().length >= 6) {
      subadmin.password = password.trim();
    }

    await subadmin.save();

    const updatedUser = await User.findById(subadmin._id).select('-password').lean();

    res.status(200).json({
      success: true,
      message: `Subadmin "${subadmin.name}" updated successfully!`,
      subadmin: updatedUser
    });
  } catch (error) {
    next(error);
  }
});

// @desc    Delete or revoke a subadmin account
// @route   DELETE /api/admin/subadmins/:id
router.delete('/subadmins/:id', async (req, res, next) => {
  try {
    const { id } = req.params;

    const targetUser = await User.findById(id);
    if (!targetUser) {
      return res.status(404).json({ success: false, error: 'Subadmin account not found' });
    }

    // Protect Super Admin from deletion through this route
    if (targetUser.role === 'super_admin') {
      return res.status(403).json({ success: false, error: 'Cannot delete a Super Admin account.' });
    }

    // Prevent user deleting themselves
    if (req.user && req.user.id && req.user.id.toString() === id.toString()) {
      return res.status(400).json({ success: false, error: 'You cannot delete your own administrative account.' });
    }

    await User.findByIdAndDelete(id);

    res.status(200).json({
      success: true,
      message: `Subadmin account "${targetUser.name}" (${targetUser.email}) has been permanently deleted.`
    });
  } catch (error) {
    next(error);
  }
});

// ============================================================================
// ORGANIZER EMAIL PROMOTIONS & GROWTH CAMPAIGNS REPORTING (SUPER ADMIN)
// ============================================================================

// @desc    Verify promotional SMTP account connection (promotion@client.visitexpo.in)
// @route   GET /api/admin/email-promotions/verify-smtp
router.get('/email-promotions/verify-smtp', async (req, res, next) => {
  try {
    const result = await verifyPromotionSMTP();
    res.status(200).json(result);
  } catch (error) {
    res.status(500).json({
      success: false,
      error: error.message || 'SMTP Verification failed'
    });
  }
});

// @desc    Get comprehensive report of organizer email promotions & KPI statistics
// @route   GET /api/admin/email-promotions
router.get('/email-promotions', async (req, res, next) => {
  try {
    const page = parseInt(req.query.page || '1', 10);
    const limit = parseInt(req.query.limit || '20', 10);
    const skip = (page - 1) * limit;

    const { status, organizerId, eventId, search } = req.query;

    const query = {};
    if (status && status !== 'all') {
      query.status = status;
    }
    if (organizerId && organizerId !== 'all') {
      query.createdBy = organizerId;
    }
    if (eventId && eventId !== 'all') {
      query.event = eventId;
    }
    if (search && search.trim()) {
      const searchRegex = new RegExp(search.trim(), 'i');
      query.$or = [
        { title: searchRegex },
        { 'content.subject': searchRegex },
        { 'content.headline': searchRegex }
      ];
    }

    // 1. Fetch campaigns with pagination
    const [campaigns, totalCount] = await Promise.all([
      Campaign.find(query)
        .populate('createdBy', 'name email company organization plan hasGrowthPlan')
        .populate('event', 'title slug city venue dates bannerImage category')
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .lean(),
      Campaign.countDocuments(query)
    ]);

    // 2. Compute overall platform-wide promotion metrics
    const allCampaigns = await Campaign.find({}).lean();
    const totalCampaigns = allCampaigns.length;
    let totalTargeted = 0;
    let totalDelivered = 0;
    let totalFailed = 0;
    const organizerIdSet = new Set();
    const audienceTotals = {
      leads: 0,
      visitors: 0,
      followers: 0,
      interested: 0
    };

    for (const c of allCampaigns) {
      if (c.createdBy) organizerIdSet.add(c.createdBy.toString());
      totalTargeted += (c.targetAudience?.recipientCount || c.sentCount || 0);
      totalDelivered += (c.deliveredCount || (c.status === 'completed' ? c.sentCount : 0) || 0);
      totalFailed += (c.failedCount || 0);

      if (c.targetAudience?.breakdown) {
        audienceTotals.leads += (c.targetAudience.breakdown.leads || 0);
        audienceTotals.visitors += (c.targetAudience.breakdown.visitors || 0);
        audienceTotals.followers += (c.targetAudience.breakdown.followers || 0);
        audienceTotals.interested += (c.targetAudience.breakdown.interested || 0);
      }
    }

    // Count growth plan organizers
    const growthOrganizersCount = await User.countDocuments({
      role: 'organizer',
      $or: [{ hasGrowthPlan: true }, { plan: 'growth' }]
    });

    const deliveryRate = totalTargeted > 0 ? ((totalDelivered / totalTargeted) * 100).toFixed(1) : '100.0';

    res.status(200).json({
      success: true,
      stats: {
        totalCampaigns,
        totalTargeted,
        totalDelivered,
        totalFailed,
        uniqueOrganizers: organizerIdSet.size,
        growthOrganizersCount,
        deliveryRate: Number(deliveryRate),
        audienceTotals
      },
      campaigns,
      pagination: {
        page,
        limit,
        totalPages: Math.ceil(totalCount / limit) || 1,
        totalCount
      }
    });
  } catch (error) {
    next(error);
  }
});

// @desc    Get detailed campaign report by ID including full recipient delivery log
// @route   GET /api/admin/email-promotions/:id
router.get('/email-promotions/:id', async (req, res, next) => {
  try {
    const campaign = await Campaign.findById(req.params.id)
      .populate('createdBy', 'name email company organization plan hasGrowthPlan phone')
      .populate('event', 'title slug city venue dates bannerImage category description');

    if (!campaign) {
      return res.status(404).json({ success: false, error: 'Campaign record not found' });
    }

    res.status(200).json({
      success: true,
      data: campaign
    });
  } catch (error) {
    next(error);
  }
});

// @desc    Export organizer email promotions report to CSV
// @route   GET /api/admin/email-promotions/export-csv
router.get('/email-promotions/export-csv', async (req, res, next) => {
  try {
    const campaigns = await Campaign.find({})
      .populate('createdBy', 'name email company organization plan')
      .populate('event', 'title city dates')
      .sort({ createdAt: -1 })
      .lean();

    const headers = [
      'Campaign ID',
      'Date Sent',
      'Campaign Title',
      'Subject',
      'Organizer Name',
      'Organizer Email',
      'Organizer Plan',
      'Event Name',
      'Event City',
      'Target Audiences',
      'Targeted Recipients',
      'Delivered',
      'Failed',
      'Status',
      'Sender Email'
    ];

    const rows = campaigns.map(c => [
      c._id,
      c.sentAt ? new Date(c.sentAt).toISOString() : new Date(c.createdAt).toISOString(),
      `"${(c.title || '').replace(/"/g, '""')}"`,
      `"${(c.content?.subject || c.title || '').replace(/"/g, '""')}"`,
      `"${(c.createdBy?.name || '').replace(/"/g, '""')}"`,
      c.createdBy?.email || '',
      c.createdBy?.plan || 'free',
      `"${(c.event?.title || '').replace(/"/g, '""')}"`,
      `"${(c.event?.city || '').replace(/"/g, '""')}"`,
      `"${(c.targetAudience?.audienceTypes || []).join(', ')}"`,
      c.targetAudience?.recipientCount || c.sentCount || 0,
      c.deliveredCount || (c.status === 'completed' ? c.sentCount : 0) || 0,
      c.failedCount || 0,
      c.status,
      c.senderEmail || 'promotion@client.visitexpo.in'
    ]);

    const csvContent = [headers.join(','), ...rows.map(r => r.join(','))].join('\n');

    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', `attachment; filename=visitexpo-email-promotions-${Date.now()}.csv`);
    return res.status(200).send(csvContent);
  } catch (error) {
    next(error);
  }
});

// ==========================================
// EXPO REPORTS & MULTI-FORMAT DATA EXPORT CENTER
// ==========================================

/**
 * Helper: Build complete granular dataset for an array of Event documents
 * Uses O(1) Map indexing so even 2,660+ expos process in < 50ms.
 */
async function buildExpoDetailedReports(eventsList = [], { granularOnly = false } = {}) {
  if (!Array.isArray(eventsList) || eventsList.length === 0) return granularOnly ? {} : [];

  const isBulkAll = eventsList.length > 200;

  const eventObjectIds = eventsList
    .map(e => e._id)
    .filter(id => id && mongoose.isValidObjectId(id))
    .map(id => new mongoose.Types.ObjectId(String(id)));

  const eventIdStrings = eventsList
    .flatMap(e => [String(e._id || ''), String(e.wpPostId || '')])
    .filter(Boolean);

  const eventSlugs = eventsList
    .map(e => (e.slug || '').toLowerCase().trim())
    .filter(Boolean);

  const eventTitles = eventsList
    .map(e => (e.title || '').trim())
    .filter(Boolean);

  // NOTE: Do NOT use .select('-recipientsLog') on Campaign because RecipientLogSchema
  // has subfields with select:false, which triggers a MongoDB path collision error.
  // Use an inclusion projection instead.
  const campaignProjection =
    'title channel status content.subject targetAudience.recipientCount sentCount deliveredCount failedCount openCount clickCount conversionCount senderEmail sentAt event createdAt';

  const [
    visitors,
    leads,
    exhibitors,
    engagements,
    orders,
    tickets,
    campaigns,
    sponsors,
    reviews
  ] = await Promise.all([
    isBulkAll
      ? Visitor.find({}).sort({ createdAt: -1 }).lean()
      : eventObjectIds.length > 0
      ? Visitor.find({ event: { $in: eventObjectIds } }).sort({ createdAt: -1 }).lean()
      : [],
    isBulkAll
      ? Lead.find({}).sort({ createdAt: -1 }).lean()
      : eventObjectIds.length > 0
      ? Lead.find({ event: { $in: eventObjectIds } }).sort({ createdAt: -1 }).lean()
      : [],
    isBulkAll
      ? Exhibitor.find({}).sort({ createdAt: -1 }).lean()
      : eventObjectIds.length > 0
      ? Exhibitor.find({ event: { $in: eventObjectIds } }).sort({ createdAt: -1 }).lean()
      : [],
    isBulkAll
      ? EventEngagement.find({}).sort({ createdAt: -1 }).lean()
      : (eventSlugs.length > 0 || eventIdStrings.length > 0)
      ? EventEngagement.find({
          $or: [
            ...(eventSlugs.length > 0 ? [{ eventSlug: { $in: eventSlugs } }] : []),
            ...(eventIdStrings.length > 0 ? [{ eventId: { $in: eventIdStrings } }] : [])
          ]
        }).sort({ createdAt: -1 }).lean()
      : [],
    isBulkAll
      ? Order.find({}).sort({ createdAt: -1 }).lean()
      : eventObjectIds.length > 0
      ? Order.find({ event: { $in: eventObjectIds } }).sort({ createdAt: -1 }).lean()
      : [],
    isBulkAll
      ? Ticket.find({}).sort({ createdAt: -1 }).lean()
      : eventObjectIds.length > 0
      ? Ticket.find({ event: { $in: eventObjectIds } }).sort({ createdAt: -1 }).lean()
      : [],
    isBulkAll
      ? Campaign.find({}).select(campaignProjection).sort({ createdAt: -1 }).lean()
      : eventObjectIds.length > 0
      ? Campaign.find({ event: { $in: eventObjectIds } }).select(campaignProjection).sort({ createdAt: -1 }).lean()
      : [],
    isBulkAll
      ? Sponsor.find({}).sort({ createdAt: -1 }).lean()
      : (eventObjectIds.length > 0 || eventIdStrings.length > 0 || eventTitles.length > 0)
      ? Sponsor.find({
          $or: [
            ...(eventObjectIds.length > 0 ? [{ event: { $in: eventObjectIds } }] : []),
            ...(eventIdStrings.length > 0 ? [{ eventId: { $in: eventIdStrings } }] : []),
            ...(eventTitles.length > 0 ? [{ eventTitle: { $in: eventTitles } }] : [])
          ]
        }).sort({ createdAt: -1 }).lean()
      : [],
    isBulkAll
      ? Review.find({}).sort({ createdAt: -1 }).lean()
      : (eventSlugs.length > 0 || eventTitles.length > 0)
      ? Review.find({
          $or: [
            ...(eventSlugs.length > 0 ? [{ eventSlug: { $in: eventSlugs } }] : []),
            ...(eventTitles.length > 0 ? [{ eventTitle: { $in: eventTitles } }] : [])
          ]
        }).sort({ createdAt: -1 }).lean()
      : []
  ]);

  // Index all collections into O(1) Maps
  const pushToMap = (map, key, item) => {
    if (!key) return;
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(item);
  };

  const byEventId = (arr, field = 'event') => {
    const map = new Map();
    for (const item of arr) {
      pushToMap(map, String(item[field] || '').trim(), item);
    }
    return map;
  };

  const visitorsMap = byEventId(visitors, 'event');
  const leadsMap = byEventId(leads, 'event');
  const exhibitorsMap = byEventId(exhibitors, 'event');
  const ordersMap = byEventId(orders, 'event');
  const ticketsMap = byEventId(tickets, 'event');
  const campaignsMap = byEventId(campaigns, 'event');

  const engBySlug = new Map();
  const engById = new Map();
  for (const eng of engagements) {
    pushToMap(engBySlug, (eng.eventSlug || '').toLowerCase().trim(), eng);
    pushToMap(engById, String(eng.eventId || '').trim(), eng);
  }

  const sponsorsById = new Map();
  const sponsorsByTitle = new Map();
  for (const sp of sponsors) {
    if (sp.event) pushToMap(sponsorsById, String(sp.event).trim(), sp);
    if (sp.eventId) pushToMap(sponsorsById, String(sp.eventId).trim(), sp);
    if (sp.eventTitle) pushToMap(sponsorsByTitle, (sp.eventTitle || '').toLowerCase().trim(), sp);
  }

  const reviewsBySlug = new Map();
  const reviewsByTitle = new Map();
  for (const rv of reviews) {
    if (rv.eventSlug) pushToMap(reviewsBySlug, (rv.eventSlug || '').toLowerCase().trim(), rv);
    if (rv.eventTitle) pushToMap(reviewsByTitle, (rv.eventTitle || '').toLowerCase().trim(), rv);
  }

  const granularMap = {};
  const fullResults = [];

  for (const ev of eventsList) {
    const evIdStr = String(ev._id || '');
    const wpIdStr = String(ev.wpPostId || '');
    const slugLower = (ev.slug || '').toLowerCase().trim();
    const titleLower = (ev.title || '').toLowerCase().trim();

    const evVisitors = visitorsMap.get(evIdStr) || [];
    const evLeads = leadsMap.get(evIdStr) || [];
    const dbExhibitors = exhibitorsMap.get(evIdStr) || [];
    const evOrders = ordersMap.get(evIdStr) || [];
    const evTickets = ticketsMap.get(evIdStr) || [];
    const evCampaigns = campaignsMap.get(evIdStr) || [];

    // Combine DB exhibitors + embedded exhibitors + virtual booths (deduplicated by name)
    const seenExhibitors = new Set();
    const combinedExhibitors = [];
    for (const ex of dbExhibitors) {
      const key = (ex.name || '').toLowerCase().trim();
      if (key && !seenExhibitors.has(key)) {
        seenExhibitors.add(key);
        combinedExhibitors.push({
          _id: ex._id,
          name: ex.name || '',
          boothNumber: ex.boothNumber || '',
          contactEmail: ex.contactEmail || '',
          contactPhone: ex.contactPhone || '',
          website: ex.website || '',
          status: ex.status || 'approved',
          attendanceType: ex.attendanceType || 'in_person',
          productCategories: Array.isArray(ex.productCategories) ? ex.productCategories : [],
          priorityHall: ex.priorityHall || '',
          staffCount: Array.isArray(ex.staff) ? ex.staff.length : 0,
          description: ex.description || '',
          createdAt: ex.createdAt
        });
      }
    }
    if (Array.isArray(ev.exhibitors)) {
      for (const emb of ev.exhibitors) {
        const key = (emb.name || '').toLowerCase().trim();
        if (key && !seenExhibitors.has(key)) {
          seenExhibitors.add(key);
          combinedExhibitors.push({
            _id: emb._id,
            name: emb.name || '',
            boothNumber: emb.boothNumber || '',
            contactEmail: '',
            contactPhone: '',
            website: emb.website || '',
            status: 'approved',
            attendanceType: 'in_person',
            productCategories: [],
            priorityHall: '',
            staffCount: 0,
            description: emb.description || ''
          });
        }
      }
    }
    if (Array.isArray(ev.virtualBooths)) {
      for (const vb of ev.virtualBooths) {
        const key = (vb.exhibitorName || '').toLowerCase().trim();
        if (key && !seenExhibitors.has(key)) {
          seenExhibitors.add(key);
          combinedExhibitors.push({
            _id: vb._id,
            name: vb.exhibitorName || '',
            boothNumber: vb.boothNumber || 'Virtual Booth',
            contactEmail: vb.contactEmail || '',
            contactPhone: vb.contactPhone || '',
            website: vb.website || '',
            status: 'approved',
            attendanceType: 'virtual',
            productCategories: Array.isArray(vb.products) ? vb.products.map(p => p.category).filter(Boolean) : [],
            priorityHall: 'Virtual Hall',
            staffCount: 0,
            description: vb.description || vb.tagline || ''
          });
        }
      }
    }

    // Match EventEngagement records in O(1)
    const seenEngIds = new Set();
    const evEngagements = [];
    const engCandidates = [
      ...(slugLower ? engBySlug.get(slugLower) || [] : []),
      ...(evIdStr ? engById.get(evIdStr) || [] : []),
      ...(wpIdStr ? engById.get(wpIdStr) || [] : [])
    ];
    for (const eng of engCandidates) {
      const k = String(eng._id || `${eng.userEmail}-${eng.eventSlug}`);
      if (!seenEngIds.has(k)) {
        seenEngIds.add(k);
        evEngagements.push(eng);
      }
    }

    // Combine DB sponsors + embedded sponsorsList in O(1)
    const seenSponsors = new Set();
    const combinedSponsors = [];
    const spCandidates = [
      ...(evIdStr ? sponsorsById.get(evIdStr) || [] : []),
      ...(wpIdStr ? sponsorsById.get(wpIdStr) || [] : []),
      ...(titleLower ? sponsorsByTitle.get(titleLower) || [] : [])
    ];
    for (const sp of spCandidates) {
      const key = (sp.name || '').toLowerCase().trim();
      if (key && !seenSponsors.has(key)) {
        seenSponsors.add(key);
        combinedSponsors.push({
          _id: sp._id,
          name: sp.name || '',
          tier: sp.tier || 'silver',
          website: sp.website || '',
          isExhibitor: !!sp.isExhibitor,
          boothNumber: sp.boothDetails?.boothNumber || '',
          boothSize: sp.boothDetails?.size || '',
          contactName: sp.contactPerson?.name || '',
          contactEmail: sp.contactPerson?.email || '',
          contactPhone: sp.contactPerson?.phone || ''
        });
      }
    }
    if (Array.isArray(ev.sponsorsList)) {
      for (const s of ev.sponsorsList) {
        const key = (s.name || '').toLowerCase().trim();
        if (key && !seenSponsors.has(key)) {
          seenSponsors.add(key);
          combinedSponsors.push({
            name: s.name || '',
            tier: s.tier || 'Our Sponsors',
            website: s.link || '',
            isExhibitor: false,
            boothNumber: '',
            boothSize: '',
            contactName: '',
            contactEmail: '',
            contactPhone: ''
          });
        }
      }
    }

    // Match Reviews in O(1)
    const seenRevIds = new Set();
    const evReviews = [];
    const revCandidates = [
      ...(slugLower ? reviewsBySlug.get(slugLower) || [] : []),
      ...(titleLower ? reviewsByTitle.get(titleLower) || [] : [])
    ];
    for (const rv of revCandidates) {
      const k = String(rv._id || `${rv.email}-${rv.headline}`);
      if (!seenRevIds.has(k)) {
        seenRevIds.add(k);
        evReviews.push(rv);
      }
    }

    if (granularOnly) {
      const hasAnyGranular =
        evVisitors.length > 0 ||
        evEngagements.length > 0 ||
        evLeads.length > 0 ||
        combinedExhibitors.length > 0 ||
        combinedSponsors.length > 0 ||
        evOrders.length > 0 ||
        evCampaigns.length > 0 ||
        evReviews.length > 0;

      if (hasAnyGranular) {
        granularMap[evIdStr] = {
          visitors: evVisitors,
          attendees: evEngagements,
          leads: evLeads,
          exhibitors: combinedExhibitors,
          sponsors: combinedSponsors,
          tickets: evTickets,
          orders: evOrders,
          campaigns: evCampaigns,
          reviews: evReviews
        };
      }
      continue;
    }

    const completedOrders = evOrders.filter(o => o.status === 'completed');
    const ticketRevenue = completedOrders.reduce((sum, o) => sum + (Number(o.totalAmount) || 0), 0);
    const ticketsSoldFromOrders = completedOrders.reduce(
      (sum, o) => sum + (Array.isArray(o.items) ? o.items.reduce((s, it) => s + (Number(it.quantity) || 1), 0) : 1),
      0
    );
    const ticketsSoldFromTiers = evTickets.reduce((sum, t) => sum + (Number(t.soldCount) || 0), 0);
    const checkedInCount = evVisitors.filter(v => v.checkInStatus === 'checked_in' || v.virtualJoinStatus === 'checked_in').length;
    const interestedCount = evEngagements.filter(e => e.type === 'interested' || e.type === 'both').length;
    const followersCount = evEngagements.filter(e => e.type === 'follower' || e.type === 'both').length;
    const qualifiedLeadsCount = evLeads.filter(l => ['qualified', 'proposal', 'won'].includes(l.status)).length;
    const avgRating = evReviews.length > 0
      ? Number((evReviews.reduce((s, r) => s + (Number(r.rating) || 5), 0) / evReviews.length).toFixed(1))
      : 0;

    fullResults.push({
      expo: {
        _id: ev._id,
        title: ev.title || 'Untitled Exhibition',
        slug: ev.slug || '',
        description: ev.description || '',
        banner: ev.banner || getWpImage(ev.slug, ev._id, ev.wpPostId, ev.title) || null,
        categories: Array.isArray(ev.categories) && ev.categories.length > 0 ? ev.categories : ['Trade & Industry'],
        category: Array.isArray(ev.categories) && ev.categories[0] ? ev.categories[0] : 'Trade & Industry',
        venue: ev.venue || '',
        city: ev.city || 'India',
        country: ev.country || 'India',
        startDate: ev.startDate || null,
        endDate: ev.endDate || null,
        timings: ev.timings || '09:00 AM - 06:00 PM',
        eventType: ev.eventType || 'hybrid',
        status: ev.status || 'published',
        isClaimed: !!ev.isClaimed,
        claimedAt: ev.claimedAt || null,
        wpPostId: ev.wpPostId || '',
        wpUrl: ev.wpUrl || (ev.slug ? `https://visitexpo.in/event/${ev.slug}/` : ''),
        website: ev.website || ev.orgWebsite || ev.organizer?.website || '',
        orgName:
          (ev.orgName && !/^(verified organizer|visitexpo verified organizer|visitexpo organizer)$/i.test(String(ev.orgName).trim())
            ? ev.orgName
            : '') ||
          ev.organizer?.name ||
          'Organizer',
        orgEmail: ev.orgEmail || ev.organizer?.email || ev.createdBy?.email || '',
        orgPhone: ev.orgPhone || ev.organizer?.contact?.phone || ev.createdBy?.phone || '',
        orgWebsite: ev.orgWebsite || ev.organizer?.website || '',
        orgDesc: ev.orgDesc || '',
        isFreeEvent: ev.isFreeEvent !== false,
        paidTicketPrice: Number(ev.paidTicketPrice) || 0,
        currency: ev.currency || 'INR',
        maxRegistrationLimit: ev.registrationSettings?.maxLimit || 1000,
        registrationOpen: ev.registrationSettings?.isOpen !== false,
        schedules: Array.isArray(ev.schedules) ? ev.schedules : [],
        faqsList: Array.isArray(ev.faqsList) ? ev.faqsList : [],
        speakers: Array.isArray(ev.speakers) ? ev.speakers : [],
        virtualAttendanceStats: ev.virtualAttendanceStats || {},
        createdAt: ev.createdAt,
        updatedAt: ev.updatedAt
      },
      metrics: {
        visitorsCount: evVisitors.length,
        checkedInCount,
        attendeesCount: evEngagements.length,
        interestedCount,
        followersCount,
        leadsCount: evLeads.length,
        qualifiedLeadsCount,
        exhibitorsCount: combinedExhibitors.length,
        sponsorsCount: combinedSponsors.length,
        ticketTiersCount: evTickets.length,
        ordersCount: evOrders.length,
        completedOrdersCount: completedOrders.length,
        ticketsSoldCount: Math.max(ticketsSoldFromOrders, ticketsSoldFromTiers),
        ticketRevenue,
        campaignsCount: evCampaigns.length,
        reviewsCount: evReviews.length,
        avgRating,
        schedulesCount: Array.isArray(ev.schedules) ? ev.schedules.length : 0,
        faqsCount: Array.isArray(ev.faqsList) ? ev.faqsList.length : 0,
        speakersCount: Array.isArray(ev.speakers) ? ev.speakers.length : 0
      },
      visitors: evVisitors,
      attendees: evEngagements,
      leads: evLeads,
      exhibitors: combinedExhibitors,
      sponsors: combinedSponsors,
      tickets: evTickets,
      orders: evOrders,
      campaigns: evCampaigns,
      reviews: evReviews
    });
  }

  return granularOnly ? granularMap : fullResults;
}

// @desc    Get all expos with aggregated report metrics for Admin Reports Console
// @route   GET /api/admin/expo-reports
async function _computeExpoReports(query = {}, { isUnfiltered = false, deletedSlugSet = null, deletedIdSet = null } = {}) {
  const { default: wpDirectorySync } = await import('../services/WordPressDirectorySyncService.js');

  const eventsPromise = isUnfiltered
    ? wpDirectorySync.getFastStoredEvents()
        .then((events) => {
          if ((!deletedSlugSet || deletedSlugSet.size === 0) && (!deletedIdSet || deletedIdSet.size === 0)) {
            return events || [];
          }
          return (events || []).filter((ev) => {
            const idStr = ev._id ? String(ev._id) : '';
            const slugStr = (ev.slug || '').toLowerCase().trim();
            if (deletedIdSet && idStr && deletedIdSet.has(idStr)) return false;
            if (deletedSlugSet && slugStr && deletedSlugSet.has(slugStr)) return false;
            return true;
          });
        })
        .catch(async (err) => {
        console.warn('[Admin] getFastStoredEvents fallback for expo-reports:', err.message);
        return Event.aggregate([
          { $match: query },
          { $sort: { startDate: 1, updatedAt: -1 } },
          {
            $project: {
              title: 1,
              slug: 1,
              description: { $substrCP: [{ $ifNull: ['$description', ''] }, 0, 220] },
              banner: 1,
              categories: 1,
              venue: 1,
              city: 1,
              country: 1,
              startDate: 1,
              endDate: 1,
              timings: 1,
              eventType: 1,
              status: 1,
              isClaimed: 1,
              claimedAt: 1,
              wpPostId: 1,
              wpUrl: 1,
              orgName: 1,
              isFreeEvent: 1,
              paidTicketPrice: 1,
              currency: 1,
              organizer: 1,
              createdBy: 1,
              createdAt: 1,
              updatedAt: 1
            }
          }
        ]);
      })
    : Event.aggregate([
        { $match: query },
        { $sort: { startDate: 1, updatedAt: -1 } },
        {
          $project: {
            title: 1,
            slug: 1,
            description: { $substrCP: [{ $ifNull: ['$description', ''] }, 0, 220] },
            banner: 1,
            categories: 1,
            venue: 1,
            city: 1,
            country: 1,
            startDate: 1,
            endDate: 1,
            timings: 1,
            eventType: 1,
            status: 1,
            isClaimed: 1,
            claimedAt: 1,
            wpPostId: 1,
            wpUrl: 1,
            website: 1,
            orgName: 1,
            orgEmail: 1,
            orgPhone: 1,
            orgWebsite: 1,
            isFreeEvent: 1,
            paidTicketPrice: 1,
            currency: 1,
            organizer: 1,
            createdBy: 1,
            createdAt: 1,
            updatedAt: 1,
            schedulesCount: { $size: { $ifNull: ['$schedules', []] } },
            faqsCount: { $size: { $ifNull: ['$faqsList', []] } },
            speakersCount: { $size: { $ifNull: ['$speakers', []] } },
            embeddedExhibitorsCount: {
              $add: [
                { $size: { $ifNull: ['$exhibitors', []] } },
                { $size: { $ifNull: ['$virtualBooths', []] } }
              ]
            },
            embeddedSponsorsCount: { $size: { $ifNull: ['$sponsorsList', []] } }
          }
        }
      ]);

  const [
    rawEvents,
    visitorAgg,
    leadAgg,
    exhibitorAgg,
    engagementBySlugAgg,
    engagementByIdAgg,
    orderAgg,
    ticketAgg,
    campaignAgg,
    reviewAgg,
    sponsorAgg
  ] = await Promise.all([
    eventsPromise,
    Visitor.aggregate([
      {
        $group: {
          _id: '$event',
          total: { $sum: 1 },
          checkedIn: {
            $sum: {
              $cond: [
                { $or: [{ $eq: ['$checkInStatus', 'checked_in'] }, { $eq: ['$virtualJoinStatus', 'checked_in'] }] },
                1,
                0
              ]
            }
          }
        }
      }
    ]),
    Lead.aggregate([
      {
        $group: {
          _id: '$event',
          total: { $sum: 1 },
          qualified: {
            $sum: {
              $cond: [{ $in: ['$status', ['qualified', 'proposal', 'won']] }, 1, 0]
            }
          }
        }
      }
    ]),
    Exhibitor.aggregate([
      {
        $group: {
          _id: '$event',
          total: { $sum: 1 },
          approved: {
            $sum: { $cond: [{ $eq: ['$status', 'approved'] }, 1, 0] }
          }
        }
      }
    ]),
    EventEngagement.aggregate([
      {
        $group: {
          _id: '$eventSlug',
          total: { $sum: 1 },
          interested: {
            $sum: { $cond: [{ $in: ['$type', ['interested', 'both']] }, 1, 0] }
          },
          followers: {
            $sum: { $cond: [{ $in: ['$type', ['follower', 'both']] }, 1, 0] }
          }
        }
      }
    ]),
    EventEngagement.aggregate([
      {
        $group: {
          _id: '$eventId',
          total: { $sum: 1 },
          interested: {
            $sum: { $cond: [{ $in: ['$type', ['interested', 'both']] }, 1, 0] }
          },
          followers: {
            $sum: { $cond: [{ $in: ['$type', ['follower', 'both']] }, 1, 0] }
          }
        }
      }
    ]),
    Order.aggregate([
      {
        $group: {
          _id: '$event',
          totalOrders: { $sum: 1 },
          completedOrders: {
            $sum: { $cond: [{ $eq: ['$status', 'completed'] }, 1, 0] }
          },
          revenue: {
            $sum: { $cond: [{ $eq: ['$status', 'completed'] }, '$totalAmount', 0] }
          }
        }
      }
    ]),
    Ticket.aggregate([
      {
        $group: {
          _id: '$event',
          tiers: { $sum: 1 },
          sold: { $sum: '$soldCount' }
        }
      }
    ]),
    Campaign.aggregate([
      {
        $group: {
          _id: '$event',
          total: { $sum: 1 },
          sent: { $sum: '$sentCount' }
        }
      }
    ]),
    Review.aggregate([
      {
        $group: {
          _id: '$eventSlug',
          total: { $sum: 1 },
          avgRating: { $avg: '$rating' }
        }
      }
    ]),
    Sponsor.aggregate([
      {
        $group: {
          _id: { event: '$event', eventId: '$eventId', eventTitle: '$eventTitle' },
          total: { $sum: 1 }
        }
      }
    ])
  ]);

  // Batch-resolve distinct organizer & createdBy references in two tiny lookups
  const orgIds = [...new Set((rawEvents || []).map((e) => (e.organizer && mongoose.isValidObjectId(e.organizer) ? String(e.organizer) : null)).filter(Boolean))];
  const userIds = [...new Set((rawEvents || []).map((e) => (e.createdBy && mongoose.isValidObjectId(e.createdBy) ? String(e.createdBy) : null)).filter(Boolean))];
  const [orgsList, usersList] = await Promise.all([
    orgIds.length > 0 ? Organization.find({ _id: { $in: orgIds } }).select('name logo website email contact').lean().catch(() => []) : [],
    userIds.length > 0 ? User.find({ _id: { $in: userIds } }).select('name email phone').lean().catch(() => []) : []
  ]);
  const orgById = new Map((orgsList || []).map((o) => [String(o._id), o]));
  const userById = new Map((usersList || []).map((u) => [String(u._id), u]));

  const toMap = (agg) => {
    const m = new Map();
    for (const item of agg || []) {
      if (item._id !== null && item._id !== undefined) {
        m.set(String(item._id).toLowerCase().trim(), item);
      }
    }
    return m;
  };

  const visitorMap = toMap(visitorAgg);
  const leadMap = toMap(leadAgg);
  const exhibitorMap = toMap(exhibitorAgg);
  const engSlugMap = toMap(engagementBySlugAgg);
  const engIdMap = toMap(engagementByIdAgg);
  const orderMap = toMap(orderAgg);
  const ticketMap = toMap(ticketAgg);
  const campaignMap = toMap(campaignAgg);
  const reviewMap = toMap(reviewAgg);

  // Pre-index sponsor counts by event/eventId and eventTitle for O(1) lookup across 2600+ expos
  const sponsorByIdCount = new Map();
  const sponsorByTitleCount = new Map();
  for (const sItem of sponsorAgg || []) {
    const g = sItem._id || {};
    const cnt = sItem.total || 0;
    if (g.event) {
      const k = String(g.event).toLowerCase().trim();
      sponsorByIdCount.set(k, (sponsorByIdCount.get(k) || 0) + cnt);
    }
    if (g.eventId) {
      const k = String(g.eventId).toLowerCase().trim();
      sponsorByIdCount.set(k, (sponsorByIdCount.get(k) || 0) + cnt);
    }
    if (g.eventTitle) {
      const k = String(g.eventTitle).toLowerCase().trim();
      sponsorByTitleCount.set(k, (sponsorByTitleCount.get(k) || 0) + cnt);
    }
  }

  let totalVisitorsAll = 0;
  let totalCheckedInAll = 0;
  let totalAttendeesAll = 0;
  let totalLeadsAll = 0;
  let totalExhibitorsAll = 0;
  let totalSponsorsAll = 0;
  let totalOrdersAll = 0;
  let totalRevenueAll = 0;

  const expos = (rawEvents || []).map(ev => {
    const idKey = String(ev._id || '').toLowerCase().trim();
    const wpKey = String(ev.wpPostId || '').toLowerCase().trim();
    const slugKey = (ev.slug || '').toLowerCase().trim();
    const titleLower = (ev.title || '').toLowerCase().trim();
    const orgDoc = (ev.organizer && mongoose.isValidObjectId(ev.organizer)) ? orgById.get(String(ev.organizer)) : null;
    const creatorDoc = (ev.createdBy && mongoose.isValidObjectId(ev.createdBy)) ? userById.get(String(ev.createdBy)) : null;

    const vStat = visitorMap.get(idKey) || { total: 0, checkedIn: 0 };
    const lStat = leadMap.get(idKey) || { total: 0, qualified: 0 };
    const exStat = exhibitorMap.get(idKey) || { total: 0, approved: 0 };
    const ordStat = orderMap.get(idKey) || { totalOrders: 0, completedOrders: 0, revenue: 0 };
    const tktStat = ticketMap.get(idKey) || { tiers: 0, sold: 0 };
    const cmpStat = campaignMap.get(idKey) || { total: 0, sent: 0 };
    const revStat = (slugKey && reviewMap.get(slugKey)) || { total: 0, avgRating: 0 };

    const engSlugStat = (slugKey && engSlugMap.get(slugKey)) || { total: 0, interested: 0, followers: 0 };
    const engIdStat = (idKey && engIdMap.get(idKey)) || (wpKey && engIdMap.get(wpKey)) || { total: 0, interested: 0, followers: 0 };
    const attendeesCount = Math.max(engSlugStat.total, engIdStat.total);
    const interestedCount = Math.max(engSlugStat.interested, engIdStat.interested);
    const followersCount = Math.max(engSlugStat.followers, engIdStat.followers);

    const exhibitorsCount = exStat.total + (ev.embeddedExhibitorsCount || 0);

    const dbSponsorsCount =
      (idKey ? sponsorByIdCount.get(idKey) || 0 : 0) +
      (wpKey && wpKey !== idKey ? sponsorByIdCount.get(wpKey) || 0 : 0) +
      (titleLower ? sponsorByTitleCount.get(titleLower) || 0 : 0);
    const sponsorsCount = dbSponsorsCount + (ev.embeddedSponsorsCount || 0);

    totalVisitorsAll += vStat.total;
    totalCheckedInAll += vStat.checkedIn;
    totalAttendeesAll += attendeesCount;
    totalLeadsAll += lStat.total;
    totalExhibitorsAll += exhibitorsCount;
    totalSponsorsAll += sponsorsCount;
    totalOrdersAll += ordStat.totalOrders;
    totalRevenueAll += ordStat.revenue;

    return {
      _id: ev._id,
      title: ev.title || 'Untitled Exhibition',
      slug: ev.slug || '',
      description: ev.description || '',
      banner: ev.banner || getWpImage(ev.slug, ev._id, ev.wpPostId, ev.title) || null,
      categories: Array.isArray(ev.categories) && ev.categories.length > 0 ? ev.categories : ['Trade & Industry'],
      category: Array.isArray(ev.categories) && ev.categories[0] ? ev.categories[0] : 'Trade & Industry',
      venue: ev.venue || '',
      city: ev.city || 'India',
      country: ev.country || 'India',
      startDate: ev.startDate || null,
      endDate: ev.endDate || null,
      timings: ev.timings || '09:00 AM - 06:00 PM',
      eventType: ev.eventType || 'hybrid',
      status: ev.status || 'published',
      isClaimed: !!ev.isClaimed,
      claimedAt: ev.claimedAt || null,
      wpPostId: ev.wpPostId || '',
      wpUrl: ev.wpUrl || (ev.slug ? `https://visitexpo.in/event/${ev.slug}/` : ''),
      website: ev.website || ev.orgWebsite || orgDoc?.website || '',
      orgName:
        (ev.orgName && !/^(verified organizer|visitexpo verified organizer|visitexpo organizer)$/i.test(String(ev.orgName).trim())
          ? ev.orgName
          : '') ||
        orgDoc?.name ||
        (typeof ev.organizer === 'string' && !mongoose.isValidObjectId(ev.organizer) ? ev.organizer : '') ||
        'Organizer',
      orgEmail: ev.orgEmail || orgDoc?.email || creatorDoc?.email || '',
      orgPhone: ev.orgPhone || orgDoc?.contact?.phone || creatorDoc?.phone || '',
      orgWebsite: ev.orgWebsite || orgDoc?.website || '',
      isFreeEvent: ev.isFreeEvent !== false,
      paidTicketPrice: Number(ev.paidTicketPrice) || 0,
      currency: ev.currency || 'INR',
      createdAt: ev.createdAt,
      updatedAt: ev.updatedAt,
      metrics: {
        visitorsCount: vStat.total,
        checkedInCount: vStat.checkedIn,
        attendeesCount,
        interestedCount,
        followersCount,
        leadsCount: lStat.total,
        qualifiedLeadsCount: lStat.qualified,
        exhibitorsCount,
        sponsorsCount,
        ticketTiersCount: tktStat.tiers,
        ordersCount: ordStat.totalOrders,
        completedOrdersCount: ordStat.completedOrders,
        ticketsSoldCount: Math.max(tktStat.sold, ordStat.completedOrders),
        ticketRevenue: ordStat.revenue,
        campaignsCount: cmpStat.total,
        reviewsCount: revStat.total,
        avgRating: revStat.avgRating ? Number(revStat.avgRating.toFixed(1)) : 0,
        schedulesCount: ev.schedulesCount || 0,
        faqsCount: ev.faqsCount || 0,
        speakersCount: ev.speakersCount || 0,
        totalRecords:
          vStat.total +
          attendeesCount +
          lStat.total +
          exhibitorsCount +
          sponsorsCount +
          ordStat.totalOrders +
          cmpStat.total +
          revStat.total
      }
    };
  });

  return {
    expos,
    summary: {
      totalExpos: expos.length,
      publishedExpos: expos.filter(e => e.status === 'published').length,
      draftExpos: expos.filter(e => e.status === 'draft').length,
      claimedExpos: expos.filter(e => e.isClaimed).length,
      wpSyncedExpos: expos.filter(e => !!e.wpPostId).length,
      totalVisitors: totalVisitorsAll,
      totalCheckedIn: totalCheckedInAll,
      totalAttendees: totalAttendeesAll,
      totalLeads: totalLeadsAll,
      totalExhibitors: totalExhibitorsAll,
      totalSponsors: totalSponsorsAll,
      totalOrders: totalOrdersAll,
      totalRevenue: totalRevenueAll
    }
  };
}

router.get('/expo-reports', async (req, res, next) => {
  try {
    const { status, category, city, search, refresh } = req.query;
    const isUnfiltered =
      (!status || status === 'all') &&
      (!category || category === 'all') &&
      (!city || city === 'all') &&
      (!search || !search.trim());
    const now = Date.now();

    if (isUnfiltered && refresh !== 'true' && expoReportsCache.data) {
      if (now - expoReportsCache.timestamp < expoReportsCache.ttl) {
        return res.status(200).json({ success: true, data: expoReportsCache.data });
      }
    }

    const query = {};
    if (status && status !== 'all') {
      query.status = status;
    }
    if (category && category !== 'all') {
      query.categories = category;
    }
    if (city && city !== 'all') {
      query.city = new RegExp(`^${String(city).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i');
    }
    if (search && search.trim()) {
      const searchClean = search.trim();
      const searchRegex = new RegExp(searchClean.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
      query.$or = [
        { title: searchRegex },
        { venue: searchRegex },
        { city: searchRegex },
        { country: searchRegex },
        { orgName: searchRegex },
        { slug: searchRegex }
      ];
    }

    // Exclude permanently deleted events
    let deletedSlugSet = null;
    let deletedIdSet = null;
    try {
      const deletedDocs = await DeletedEvent.find().select('slug title eventId').lean();
      if (deletedDocs && deletedDocs.length > 0) {
        const delSlugs = deletedDocs.map(d => d.slug).filter(Boolean);
        const delIds = deletedDocs.map(d => d.eventId).filter(id => id && mongoose.isValidObjectId(id));
        if (delIds.length > 0) {
          query._id = { $nin: delIds };
          deletedIdSet = new Set(delIds.map(String));
        }
        if (delSlugs.length > 0) {
          query.slug = { $nin: delSlugs };
          deletedSlugSet = new Set(delSlugs.map((s) => String(s).toLowerCase().trim()));
        }
      }
    } catch {}

    if (isUnfiltered) {
      if (refresh !== 'true' && expoReportsCache.data) {
        if (!expoReportsInFlight) {
          expoReportsInFlight = _computeExpoReports(query, { isUnfiltered: true, deletedSlugSet, deletedIdSet })
            .then((fresh) => {
              expoReportsCache = { data: fresh, timestamp: Date.now(), ttl: 60 * 1000 };
              return fresh;
            })
            .catch((err) => {
              console.warn('[Admin] Background expo-reports refresh failed:', err.message);
              return expoReportsCache.data;
            })
            .finally(() => {
              expoReportsInFlight = null;
            });
        }
        return res.status(200).json({ success: true, data: expoReportsCache.data });
      }

      if (!expoReportsInFlight) {
        expoReportsInFlight = _computeExpoReports(query, { isUnfiltered: true, deletedSlugSet, deletedIdSet })
          .then((fresh) => {
            expoReportsCache = { data: fresh, timestamp: Date.now(), ttl: 60 * 1000 };
            return fresh;
          })
          .finally(() => {
            expoReportsInFlight = null;
          });
      }
      const data = await expoReportsInFlight;
      return res.status(200).json({ success: true, data });
    }

    const data = await _computeExpoReports(query);
    res.status(200).json({
      success: true,
      data
    });
  } catch (error) {
    next(error);
  }
});

// @desc    Batch fetch granular report data for selected expos (or all expos) for CSV/Excel/PDF export
// @route   POST /api/admin/expo-reports/export-data
router.post('/expo-reports/export-data', async (req, res, next) => {
  try {
    const { eventIds = [], exportAll = false, granularOnly = false } = req.body || {};

    const query = {};
    if (!exportAll) {
      if (!Array.isArray(eventIds) || eventIds.length === 0) {
        return res.status(400).json({
          success: false,
          error: 'Please select at least one expo to export.'
        });
      }
      const validObjectIds = eventIds.filter(id => mongoose.isValidObjectId(id));
      const slugsOrWpIds = eventIds.filter(id => !mongoose.isValidObjectId(id)).map(String);
      query.$or = [
        ...(validObjectIds.length > 0 ? [{ _id: { $in: validObjectIds } }] : []),
        ...(slugsOrWpIds.length > 0 ? [{ slug: { $in: slugsOrWpIds } }, { wpPostId: { $in: slugsOrWpIds } }] : [])
      ];
    } else {
      try {
        const deletedDocs = await DeletedEvent.find().select('slug eventId').lean();
        if (deletedDocs && deletedDocs.length > 0) {
          const delSlugs = deletedDocs.map(d => d.slug).filter(Boolean);
          const delIds = deletedDocs.map(d => d.eventId).filter(id => id && mongoose.isValidObjectId(id));
          if (delIds.length > 0) query._id = { $nin: delIds };
          if (delSlugs.length > 0) query.slug = { $nin: delSlugs };
        }
      } catch {}
    }

    if (granularOnly) {
      // Lightweight query for bulk/all exports (skips heavy description, gallery, faqs, populate)
      const events = await Event.find(query)
        .select('_id title slug wpPostId exhibitors virtualBooths sponsorsList')
        .lean();

      const granularMap = await buildExpoDetailedReports(events, { granularOnly: true });
      return res.status(200).json({
        success: true,
        granularOnly: true,
        count: Object.keys(granularMap).length,
        data: granularMap
      });
    }

    const events = await Event.find(query)
      .populate('organizer', 'name logo website email contact')
      .populate('createdBy', 'name email phone')
      .sort({ startDate: 1 })
      .lean();

    const reports = await buildExpoDetailedReports(events);

    res.status(200).json({
      success: true,
      count: reports.length,
      data: reports
    });
  } catch (error) {
    next(error);
  }
});

// @desc    Get full granular report dataset for a single expo
// @route   GET /api/admin/expo-reports/:id
router.get('/expo-reports/:id', async (req, res, next) => {
  try {
    const { id } = req.params;
    let event = null;
    if (mongoose.isValidObjectId(id)) {
      event = await Event.findById(id)
        .populate('organizer', 'name logo website email contact')
        .populate('createdBy', 'name email phone')
        .lean();
    }
    if (!event) {
      event = await Event.findOne({ $or: [{ slug: id }, { wpPostId: String(id) }] })
        .populate('organizer', 'name logo website email contact')
        .populate('createdBy', 'name email phone')
        .lean();
    }

    if (!event) {
      return res.status(404).json({ success: false, error: 'Expo not found' });
    }

    const [report] = await buildExpoDetailedReports([event]);

    res.status(200).json({
      success: true,
      data: report
    });
  } catch (error) {
    next(error);
  }
});

// ============================================================================
// PLATFORM USER ACTIVITY MONITOR
// ============================================================================

// @desc    Get live & historical user activity timeline, paginated per-user summaries, top events & pages
// @route   GET /api/admin/activity-monitor
router.get('/activity-monitor', async (req, res, next) => {
  try {
    const {
      search = '',
      activityType = 'all',
      userRole = 'all',
      userKey = '',
      userId = '',
      userEmail = '',
      dateRange = 'all',
      sync = 'false',
      page = 1,
      limit = 25,
      usersPage = 1,
      usersLimit = 10
    } = req.query;

    // Never block page load on historical backfill unless admin explicitly clicked Sync
    if (sync === 'true') {
      await syncHistoricalActivitiesToMonitor(true);
    } else {
      void syncHistoricalActivitiesToMonitor(false).catch(() => {});
    }

    const query = {};
    const directoryMatch = {};

    const trimmedSearch = String(search || '').trim();
    const hasSelectedUser = Boolean(
      String(userKey || '').trim() ||
      String(userId || '').trim() ||
      String(userEmail || '').trim()
    );

    if (trimmedSearch) {
      const escaped = trimmedSearch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const regex = new RegExp(escaped, 'i');
      const searchOr = [
        { userName: regex },
        { userEmail: regex },
        { userPhone: regex },
        { userCompany: regex },
        { ipAddress: regex },
        { actionLabel: regex },
        { description: regex },
        { pagePath: regex },
        { 'targetEvent.title': regex },
        { 'targetEvent.slug': regex },
        { 'formInfo.formName': regex },
        { sessionId: regex }
      ];
      query.$or = searchOr;
      if (!hasSelectedUser) {
        directoryMatch.$or = [
          { userName: regex },
          { userEmail: regex },
          { userPhone: regex },
          { userCompany: regex },
          { userRole: regex },
          { ipAddress: regex },
          { sessionId: regex },
          { actionLabel: regex },
          { 'targetEvent.title': regex }
        ];
      }
    }

    if (activityType && activityType !== 'all') {
      let typeFilter = activityType;
      if (activityType === 'engagement_all') {
        typeFilter = { $in: ['event_interest', 'event_follow', 'event_bookmark'] };
      } else if (activityType === 'forms_all') {
        typeFilter = { $in: ['form_submit', 'form_interaction', 'pass_request'] };
      } else if (activityType === 'events_all') {
        typeFilter = {
          $in: ['event_click', 'event_view', 'event_interest', 'event_follow', 'event_bookmark', 'pass_request']
        };
      }
      query.activityType = typeFilter;
      if (!hasSelectedUser) {
        directoryMatch.activityType = typeFilter;
      }
    }

    const registeredRoleCondition = { $nin: ['guest', null, ''] };
    const guestRoleFilter = {
      $or: [{ userRole: 'guest' }, { userRole: null }, { userRole: '' }, { userRole: { $exists: false } }]
    };

    if (userRole && userRole !== 'all') {
      const normalizedRole = String(userRole).toLowerCase().trim();
      if (normalizedRole === 'guest') {
        query.$and = query.$and || [];
        query.$and.push(guestRoleFilter);
        if (!hasSelectedUser) {
          directoryMatch.$and = directoryMatch.$and || [];
          directoryMatch.$and.push(guestRoleFilter);
        }
      } else {
        const roleCondition = normalizedRole === 'registered' ? registeredRoleCondition : normalizedRole;
        query.userRole = roleCondition;
        if (!hasSelectedUser) {
          directoryMatch.userRole = roleCondition;
        }
      }
    }

    if (hasSelectedUser) {
      const userConditions = [];
      const trimmedUserKey = String(userKey || '').trim();
      const trimmedUserId = String(userId || '').trim();
      const trimmedUserEmail = String(userEmail || '').toLowerCase().trim();

      if (trimmedUserEmail) {
        userConditions.push({ userEmail: trimmedUserEmail });
      }
      if (trimmedUserId && mongoose.isValidObjectId(trimmedUserId)) {
        userConditions.push({ user: new mongoose.Types.ObjectId(trimmedUserId) });
      }
      if (trimmedUserKey) {
        if (trimmedUserKey.startsWith('uid:')) {
          const rawId = trimmedUserKey.slice(4);
          if (mongoose.isValidObjectId(rawId)) {
            userConditions.push({ user: new mongoose.Types.ObjectId(rawId) });
          }
        } else {
          const escapedUser = trimmedUserKey.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          userConditions.push({ userEmail: trimmedUserKey.toLowerCase() });
          userConditions.push({ sessionId: trimmedUserKey });
          if (mongoose.isValidObjectId(trimmedUserKey)) {
            userConditions.push({ user: new mongoose.Types.ObjectId(trimmedUserKey) });
          }
          userConditions.push({ userName: new RegExp(`^${escapedUser}$`, 'i') });
        }
      }

      if (userConditions.length > 0) {
        query.$and = query.$and || [];
        query.$and.push({ $or: userConditions });
      }
    }

    if (dateRange && dateRange !== 'all') {
      const now = new Date();
      let startDate = null;
      if (dateRange === 'today') {
        startDate = new Date(now.getFullYear(), now.getMonth(), now.getDate());
      } else if (dateRange === '7d') {
        startDate = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
      } else if (dateRange === '30d') {
        startDate = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
      }
      if (startDate) {
        query.createdAt = { $gte: startDate };
        if (!hasSelectedUser) {
          directoryMatch.createdAt = { $gte: startDate };
        }
      }
    }

    const pgNum = Math.max(1, parseInt(page, 10) || 1);
    const pgLimit = Math.min(100, Math.max(1, parseInt(limit, 10) || 25));
    const skip = (pgNum - 1) * pgLimit;

    const uPgNum = Math.max(1, parseInt(usersPage, 10) || 1);
    const uPgLimit = Math.min(100, Math.max(1, parseInt(usersLimit, 10) || 10));
    const uSkip = (uPgNum - 1) * uPgLimit;

    const userGroupingKey = {
      $cond: [
        { $gt: [{ $strLenCP: { $ifNull: ['$userEmail', ''] } }, 0] },
        { $toLower: '$userEmail' },
        {
          $cond: [
            { $ne: [{ $ifNull: ['$user', null] }, null] },
            { $concat: ['uid:', { $toString: '$user' }] },
            {
              $cond: [
                { $gt: [{ $strLenCP: { $ifNull: ['$sessionId', ''] } }, 0] },
                '$sessionId',
                '$userName'
              ]
            }
          ]
        }
      ]
    };

    const [
      docs,
      total,
      totalActivities,
      pageVisitsCount,
      eventClicksCount,
      engagementsCount,
      formSubmissionsCount,
      typeAgg,
      allUniqueUsersCountAgg,
      registeredUsersCountAgg,
      guestUsersCountAgg,
      directoryUsersCountAgg,
      userSummaryDocs,
      topEventsAgg,
      topPagesAgg
    ] = await Promise.all([
      UserActivity.find(query).sort({ createdAt: -1 }).skip(skip).limit(pgLimit).lean(),
      UserActivity.countDocuments(query),
      UserActivity.countDocuments({}),
      UserActivity.countDocuments({ activityType: { $in: ['page_visit', 'event_view'] } }),
      UserActivity.countDocuments({ activityType: { $in: ['event_click', 'button_click'] } }),
      UserActivity.countDocuments({ activityType: { $in: ['event_interest', 'event_follow', 'event_bookmark'] } }),
      UserActivity.countDocuments({ activityType: { $in: ['form_submit', 'pass_request'] } }),
      UserActivity.aggregate([
        { $group: { _id: '$activityType', count: { $sum: 1 } } },
        { $sort: { count: -1 } }
      ]).allowDiskUse(true),
      UserActivity.aggregate([
        { $group: { _id: userGroupingKey } },
        { $count: 'total' }
      ]).allowDiskUse(true),
      UserActivity.aggregate([
        { $match: { userRole: registeredRoleCondition } },
        { $group: { _id: userGroupingKey } },
        { $count: 'total' }
      ]).allowDiskUse(true),
      UserActivity.aggregate([
        { $match: guestRoleFilter },
        { $group: { _id: userGroupingKey } },
        { $count: 'total' }
      ]).allowDiskUse(true),
      Object.keys(directoryMatch).length > 0
        ? UserActivity.aggregate([
            { $match: directoryMatch },
            { $group: { _id: userGroupingKey } },
            { $count: 'total' }
          ]).allowDiskUse(true)
        : Promise.resolve(null),
      UserActivity.aggregate([
        ...(Object.keys(directoryMatch).length > 0 ? [{ $match: directoryMatch }] : []),
        {
          $group: {
            _id: userGroupingKey,
            userId: { $max: '$user' },
            latestAction: {
              $top: {
                sortBy: { createdAt: -1 },
                output: {
                  userName: '$userName',
                  userRole: '$userRole',
                  actionLabel: '$actionLabel',
                  pagePath: '$pagePath',
                  lastEventTitle: '$targetEvent.title'
                }
              }
            },
            userEmail: { $max: '$userEmail' },
            userPhone: { $max: '$userPhone' },
            userCompany: { $max: '$userCompany' },
            sessionId: { $max: '$sessionId' },
            ipAddress: { $max: '$ipAddress' },
            totalActions: { $sum: 1 },
            lastActionAt: { $max: '$createdAt' },
            firstActionAt: { $min: '$createdAt' },
            pageVisitsCount: {
              $sum: { $cond: [{ $in: ['$activityType', ['page_visit', 'event_view']] }, 1, 0] }
            },
            eventClicksCount: {
              $sum: { $cond: [{ $in: ['$activityType', ['event_click', 'button_click']] }, 1, 0] }
            },
            interestedCount: {
              $sum: { $cond: [{ $in: ['$activityType', ['event_interest', 'event_follow', 'event_bookmark']] }, 1, 0] }
            },
            formsCount: {
              $sum: { $cond: [{ $in: ['$activityType', ['form_submit', 'form_interaction', 'pass_request']] }, 1, 0] }
            },
            passRequestsCount: {
              $sum: { $cond: [{ $eq: ['$activityType', 'pass_request'] }, 1, 0] }
            }
          }
        },
        { $sort: { lastActionAt: -1, totalActions: -1 } },
        { $skip: uSkip },
        { $limit: uPgLimit }
      ]).allowDiskUse(true),
      UserActivity.aggregate([
        { $match: { 'targetEvent.title': { $exists: true, $ne: '' } } },
        {
          $group: {
            _id: {
              $cond: [
                { $gt: [{ $strLenCP: { $ifNull: ['$targetEvent.slug', ''] } }, 0] },
                '$targetEvent.slug',
                '$targetEvent.title'
              ]
            },
            title: { $first: '$targetEvent.title' },
            slug: { $first: '$targetEvent.slug' },
            city: { $first: '$targetEvent.city' },
            totalInteractions: { $sum: 1 },
            clicksCount: {
              $sum: { $cond: [{ $in: ['$activityType', ['event_click', 'event_view']] }, 1, 0] }
            },
            interestedCount: {
              $sum: { $cond: [{ $eq: ['$activityType', 'event_interest'] }, 1, 0] }
            },
            passRequestsCount: {
              $sum: { $cond: [{ $eq: ['$activityType', 'pass_request'] }, 1, 0] }
            },
            latestAt: { $max: '$createdAt' }
          }
        },
        { $sort: { totalInteractions: -1, latestAt: -1 } },
        { $limit: 20 }
      ]).allowDiskUse(true),
      UserActivity.aggregate([
        { $match: { pagePath: { $exists: true, $ne: '' }, activityType: { $in: ['page_visit', 'event_view'] } } },
        {
          $group: {
            _id: '$pagePath',
            pagePath: { $first: '$pagePath' },
            pageTitle: { $first: '$pageTitle' },
            visitsCount: { $sum: 1 },
            lastVisitedAt: { $max: '$createdAt' }
          }
        },
        { $sort: { visitsCount: -1, lastVisitedAt: -1 } },
        { $limit: 15 }
      ]).allowDiskUse(true)
    ]);

    const typeBreakdown = {};
    (typeAgg || []).forEach((t) => {
      if (t?._id) typeBreakdown[t._id] = t.count;
    });

    const uniqueUsersTotal = allUniqueUsersCountAgg?.[0]?.total || 0;
    const usersTotal =
      directoryUsersCountAgg !== null
        ? (directoryUsersCountAgg?.[0]?.total || 0)
        : uniqueUsersTotal;
    const safeUserSummaryDocs = Array.isArray(userSummaryDocs) ? userSummaryDocs : [];
    const registeredUsersTotal = registeredUsersCountAgg?.[0]?.total || 0;
    const guestUsersTotal = guestUsersCountAgg?.[0]?.total || 0;

    res.status(200).json({
      success: true,
      data: {
        docs,
        total,
        page: pgNum,
        pages: Math.ceil(total / pgLimit) || 1,
        usersTotal,
        usersPage: uPgNum,
        usersPages: Math.ceil(usersTotal / uPgLimit) || 1,
        stats: {
          totalActivities,
          pageVisitsCount,
          eventClicksCount,
          engagementsCount,
          formSubmissionsCount,
          uniqueUsersCount: uniqueUsersTotal,
          registeredUsersCount: registeredUsersTotal,
          guestUsersCount: guestUsersTotal
        },
        typeBreakdown,
        userSummaries: safeUserSummaryDocs.map((u) => ({
          userKey: u._id,
          userId: u.userId || null,
          userName: u.latestAction?.userName || 'Guest Visitor',
          userEmail: u.userEmail || '',
          userPhone: u.userPhone || '',
          userRole: u.latestAction?.userRole || 'guest',
          userCompany: u.userCompany || '',
          sessionId: u.sessionId || '',
          ipAddress: u.ipAddress || '',
          totalActions: u.totalActions || 0,
          lastActionAt: u.lastActionAt,
          firstActionAt: u.firstActionAt,
          lastActionLabel: u.latestAction?.actionLabel || '',
          lastPagePath: u.latestAction?.pagePath || '/',
          lastEventTitle: u.latestAction?.lastEventTitle || '',
          pageVisitsCount: u.pageVisitsCount || 0,
          eventClicksCount: u.eventClicksCount || 0,
          interestedCount: u.interestedCount || 0,
          formsCount: u.formsCount || 0,
          passRequestsCount: u.passRequestsCount || 0
        })),
        topEvents: topEventsAgg,
        topPages: topPagesAgg
      }
    });
  } catch (error) {
    next(error);
  }
});

// @desc    Trigger historical activity backfill sync
// @route   POST /api/admin/activity-monitor/sync
router.post('/activity-monitor/sync', async (req, res, next) => {
  try {
    const result = await syncHistoricalActivitiesToMonitor(true);
    res.status(200).json({
      success: true,
      message: `Synchronized ${result.synced || 0} platform activity records.`,
      synced: result.synced || 0
    });
  } catch (error) {
    next(error);
  }
});

// @desc    Delete a single activity log entry
// @route   DELETE /api/admin/activity-monitor/:id
router.delete('/activity-monitor/:id', async (req, res, next) => {
  try {
    const deleted = await UserActivity.findByIdAndDelete(req.params.id);
    if (!deleted) {
      return res.status(404).json({ success: false, error: 'Activity record not found.' });
    }
    res.status(200).json({ success: true, message: 'Activity record deleted.' });
  } catch (error) {
    next(error);
  }
});

// ==========================================
// POSTPONED & RESCHEDULED EVENTS MANAGEMENT
// ==========================================

// @desc    List postponed/TBA events and optionally search all events to postpone/reschedule
// @route   GET /api/admin/postponed-events
router.get('/postponed-events', async (req, res, next) => {
  try {
    const search = String(req.query.search || '').trim();
    const filterMode = String(req.query.filter || 'all').toLowerCase();

    const postponedMatch =
      filterMode === 'tba'
        ? { dateTBA: true }
        : filterMode === 'rescheduled'
          ? { isPostponed: true, dateTBA: { $ne: true } }
          : { $or: [{ isPostponed: true }, { dateTBA: true }] };

    const selectFields =
      'title slug banner city venue country startDate endDate status isPostponed dateTBA postponedReason originalStartDate originalEndDate postponedAt orgName categories wpPostId wpUrl updatedAt';

    const queries = [
      Event.find(postponedMatch).select(selectFields).sort({ postponedAt: -1, updatedAt: -1 }).limit(200).lean(),
      Event.countDocuments({ $or: [{ isPostponed: true }, { dateTBA: true }] }),
      Event.countDocuments({ dateTBA: true }),
      Event.countDocuments({ isPostponed: true, dateTBA: { $ne: true } })
    ];

    if (search.length >= 2) {
      const escaped = search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const rx = new RegExp(escaped, 'i');
      queries.push(
        Event.find({
          $or: [{ title: rx }, { slug: rx }, { city: rx }, { venue: rx }]
        })
          .select(selectFields)
          .sort({ startDate: -1 })
          .limit(30)
          .lean()
      );
    } else {
      queries.push(Promise.resolve([]));
    }

    const [postponedEvents, totalPostponed, tbaCount, rescheduledCount, searchResults] = await Promise.all(queries);

    res.status(200).json({
      success: true,
      data: {
        postponedEvents,
        searchResults,
        stats: {
          totalPostponed,
          tbaCount,
          rescheduledCount
        }
      }
    });
  } catch (error) {
    next(error);
  }
});

// @desc    Postpone event (set specific new date or To Be Announced) or restore normal schedule
// @route   PUT /api/admin/events/:id/postpone
router.put('/events/:id/postpone', requirePermission('events.manage'), async (req, res, next) => {
  try {
    const { mode, newStartDate, newEndDate, reason, restoreOriginalDates } = req.body || {};
    const actionMode = String(mode || '').toLowerCase().trim();

    if (!['reschedule', 'tba', 'restore'].includes(actionMode)) {
      return res.status(400).json({
        success: false,
        error: 'mode must be "reschedule", "tba", or "restore".'
      });
    }

    const event = await Event.findById(req.params.id).lean();
    if (!event) {
      return res.status(404).json({ success: false, error: 'Event not found.' });
    }

    const cleanReason = typeof reason === 'string' ? reason.trim().slice(0, 500) : '';
    const updateFields = {};

    if (actionMode === 'tba') {
      if (!event.originalStartDate && event.startDate) {
        updateFields.originalStartDate = event.startDate;
      }
      if (!event.originalEndDate && event.endDate) {
        updateFields.originalEndDate = event.endDate;
      }
      updateFields.isPostponed = true;
      updateFields.dateTBA = true;
      updateFields.postponedReason = cleanReason;
      updateFields.postponedAt = new Date();
    } else if (actionMode === 'reschedule') {
      if (!newStartDate) {
        return res.status(400).json({
          success: false,
          error: 'Please provide a new start date, or choose "To Be Announced" if the new date is not finalized.'
        });
      }
      const parsedStart = new Date(newStartDate);
      const parsedEnd = new Date(newEndDate || newStartDate);
      if (Number.isNaN(parsedStart.getTime()) || Number.isNaN(parsedEnd.getTime())) {
        return res.status(400).json({ success: false, error: 'Invalid new start or end date.' });
      }
      if (parsedEnd.getTime() < parsedStart.getTime()) {
        return res.status(400).json({
          success: false,
          error: 'New end date must be on or after the new start date.'
        });
      }

      if (!event.originalStartDate && event.startDate) {
        updateFields.originalStartDate = event.startDate;
      }
      if (!event.originalEndDate && event.endDate) {
        updateFields.originalEndDate = event.endDate;
      }
      updateFields.startDate = parsedStart;
      updateFields.endDate = parsedEnd;
      updateFields.isPostponed = true;
      updateFields.dateTBA = false;
      updateFields.postponedReason = cleanReason;
      updateFields.postponedAt = new Date();
    } else if (actionMode === 'restore') {
      if (restoreOriginalDates && event.originalStartDate) {
        updateFields.startDate = event.originalStartDate;
        updateFields.endDate = event.originalEndDate || event.originalStartDate;
      }
      updateFields.isPostponed = false;
      updateFields.dateTBA = false;
      updateFields.postponedReason = '';
      updateFields.originalStartDate = null;
      updateFields.originalEndDate = null;
      updateFields.postponedAt = null;
    }

    // Use findByIdAndUpdate so legacy WP-imported events with missing optional/empty venue/city fields never fail full-doc save validation
    const updatedEvent = await Event.findByIdAndUpdate(
      event._id,
      { $set: updateFields },
      { new: true, runValidators: false }
    );

    // Sync updated confirmed dates to WordPress if published and not TBA
    if (updatedEvent && updatedEvent.status === 'published' && !updatedEvent.dateTBA) {
      syncEventToWordPress(updatedEvent._id).catch((wpErr) => {
        console.warn(`[Postpone WP Sync] Note for event ${updatedEvent._id}:`, wpErr.message);
      });
    }

    try {
      WordPressDirectorySyncService.clearCache();
      WordPressDirectorySyncService.notifyFrontendCacheRefresh();
    } catch (_) {}

    const message =
      actionMode === 'tba'
        ? `"${updatedEvent.title}" marked as Postponed — Date set to To Be Announced.`
        : actionMode === 'reschedule'
          ? `"${updatedEvent.title}" rescheduled to the new date successfully.`
          : `"${updatedEvent.title}" restored to regular schedule.`;

    res.status(200).json({
      success: true,
      message,
      event: updatedEvent
    });
  } catch (error) {
    next(error);
  }
});

export default router;
