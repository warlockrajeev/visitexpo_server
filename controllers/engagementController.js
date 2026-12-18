/**
 * @file engagementController.js
 * @description Controller methods for Event Interest & Follower engagement system.
 */

import mongoose from 'mongoose';
import EventEngagement from '../models/EventEngagement.js';
import User from '../models/User.js';
import Event from '../models/Event.js';
import Visitor from '../models/Visitor.js';
import Lead from '../models/Lead.js';
import WordPressDirectorySyncService from '../services/WordPressDirectorySyncService.js';
import { deleteUserAndAllPlatformData } from '../services/userDeletionService.js';
import { notifyOrganizerOnFollow, notifyOrganizerOnInterest } from '../services/oneSignalService.js';
import { notifyFollowersOnActivity } from '../services/followNotificationService.js';
import { logUserActivity } from '../utils/activityLogger.js';

/**
 * @desc Toggle interest or follow for a user on a specific event
 * @route POST /api/engagements/toggle
 */
export const toggleEngagement = async (req, res) => {
  try {
    const {
      eventSlug,
      eventId,
      eventTitle,
      eventCity,
      eventCountry,
      eventVenue,
      eventDates,
      eventCategory,
      eventImage,
      organizerId,
      organizerName,
      actionType, // 'interested' | 'follower' | 'bookmark'
      type: legacyType,
      user: customUser
    } = req.body;

    if (!eventSlug) {
      return res.status(400).json({ success: false, message: 'Event slug is required' });
    }

    const cleanSlug = eventSlug.toLowerCase().trim();
    const rawAction = actionType || legacyType;
    const action = ['follower', 'bookmark'].includes(rawAction) ? rawAction : 'interested';

    // Resolve user details from auth middleware or payload
    const currentUser = req.user || customUser;
    if (!currentUser || (!currentUser.email && !currentUser.id && !currentUser._id)) {
      return res.status(401).json({
        success: false,
        message: 'Authentication or user email is required to register interest, follow, or bookmark'
      });
    }

    const userEmail = (currentUser.email || '').toLowerCase().trim();
    if (!userEmail) {
      return res.status(400).json({ success: false, message: 'Valid user email is required' });
    }

    const userId = String(currentUser.id || currentUser._id || '');
    let dbUser = null;
    try {
      if (userId && mongoose.isValidObjectId(userId)) {
        dbUser = await User.findById(userId).populate('organization', 'name').select('name email role company organization').lean();
      }
      if (!dbUser && userEmail) {
        dbUser = await User.findOne({ email: userEmail }).populate('organization', 'name').select('name email role company organization').lean();
      }
    } catch (_) {}

    const rawProvidedName = String(customUser?.name || currentUser.name || dbUser?.name || '').trim();
    const userName = rawProvidedName && !rawProvidedName.includes('@') ? rawProvidedName : 'Verified Member';
    const userRole = customUser?.role || dbUser?.role || currentUser.role || 'visitor';
    const userPhone = customUser?.phone || currentUser.phone || '';
    const userCompany = String(
      customUser?.company ||
      customUser?.organization?.name ||
      dbUser?.company ||
      dbUser?.organization?.name ||
      currentUser.company ||
      currentUser.organization?.name ||
      ''
    ).trim();
    const userDesignation = customUser?.designation || currentUser.designation || '';
    const userCity = customUser?.city || currentUser.city || '';
    const userCountry = customUser?.country || currentUser.country || '';
    const userAvatar = customUser?.avatar || currentUser.avatar || '';

    // Lookup matching Event from MongoDB to ensure complete, accurate event metadata
    let dbEvent = null;
    try {
      if (eventId && mongoose.isValidObjectId(eventId)) {
        dbEvent = await Event.findById(eventId).populate('organizer', 'name').lean();
      }
      if (!dbEvent && cleanSlug) {
        dbEvent = await Event.findOne({
          $or: [
            { slug: cleanSlug },
            { wpPostId: cleanSlug },
            ...(mongoose.isValidObjectId(cleanSlug) ? [{ _id: cleanSlug }] : [])
          ]
        })
          .populate('organizer', 'name')
          .lean();
      }
    } catch (_) {}

    const dbDates = dbEvent?.startDate
      ? `${new Date(dbEvent.startDate).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })}${
          dbEvent.endDate
            ? ` – ${new Date(dbEvent.endDate).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })}`
            : ''
        }`
      : '';
    const dbOrgName =
      dbEvent?.organizer?.name ||
      (dbEvent?.orgName &&
      !/^[0-9a-fA-F]{24}$/.test(dbEvent.orgName) &&
      !dbEvent.orgName.includes('onrender.com')
        ? dbEvent.orgName
        : '');

    const resolvedTitle = dbEvent?.title || eventTitle || cleanSlug.replace(/-/g, ' ').toUpperCase();
    const resolvedCity = dbEvent?.city || eventCity || '';
    const resolvedCountry = dbEvent?.country || eventCountry || 'India';
    const resolvedVenue = dbEvent?.venue || eventVenue || '';
    const resolvedDates = dbDates || eventDates || '';
    const resolvedCategory =
      (Array.isArray(dbEvent?.categories) && dbEvent.categories[0]) || eventCategory || '';
    const resolvedImage = dbEvent?.banner || eventImage || '';
    const resolvedOrgId =
      organizerId || (dbEvent?.organizer?._id ? String(dbEvent.organizer._id) : '');
    const resolvedOrgName =
      dbOrgName ||
      (organizerName &&
      !/^[0-9a-fA-F]{24}$/.test(organizerName) &&
      !organizerName.includes('onrender.com')
        ? organizerName
        : '');

    // Find existing engagement
    let engagement = await EventEngagement.findOne({
      userEmail,
      eventSlug: cleanSlug
    });

    if (engagement) {
      // Toggle logic with strict independent boolean flags for bookmark, interested, follower
      const isCurrentlyActive = engagement.status === 'active';
      const currentType = engagement.type;

      let nextBookmarked =
        typeof engagement.isBookmarked === 'boolean'
          ? engagement.isBookmarked
          : isCurrentlyActive && currentType === 'bookmark';
      let nextInterested =
        typeof engagement.isInterested === 'boolean'
          ? engagement.isInterested
          : isCurrentlyActive && (currentType === 'interested' || currentType === 'both');
      let nextFollowed =
        typeof engagement.isFollowed === 'boolean'
          ? engagement.isFollowed
          : isCurrentlyActive && (currentType === 'follower' || currentType === 'both');

      if (action === 'bookmark') {
        nextBookmarked = !nextBookmarked;
      } else if (action === 'interested') {
        nextInterested = !nextInterested;
      } else if (action === 'follower') {
        nextFollowed = !nextFollowed;
      }

      engagement.isBookmarked = nextBookmarked;
      engagement.isInterested = nextInterested;
      engagement.isFollowed = nextFollowed;

      if (nextInterested && nextFollowed) {
        engagement.type = 'both';
        engagement.status = 'active';
      } else if (nextInterested) {
        engagement.type = 'interested';
        engagement.status = 'active';
      } else if (nextFollowed) {
        engagement.type = 'follower';
        engagement.status = 'active';
      } else if (nextBookmarked) {
        engagement.type = 'bookmark';
        engagement.status = 'active';
      } else {
        engagement.status = 'inactive';
      }

      // Update metadata
      if (resolvedTitle) engagement.eventTitle = resolvedTitle;
      if (resolvedCity) engagement.eventCity = resolvedCity;
      if (resolvedCountry) engagement.eventCountry = resolvedCountry;
      if (resolvedVenue) engagement.eventVenue = resolvedVenue;
      if (resolvedDates) engagement.eventDates = resolvedDates;
      if (resolvedCategory) engagement.eventCategory = resolvedCategory;
      if (resolvedImage) engagement.eventImage = resolvedImage;
      if (resolvedOrgId) engagement.organizerId = resolvedOrgId;
      if (resolvedOrgName) engagement.organizerName = resolvedOrgName;
      if (userName) engagement.userName = userName;
      if (userCompany) engagement.userCompany = userCompany;
      if (userDesignation) engagement.userDesignation = userDesignation;
      if (userCity) engagement.userCity = userCity;
      if (userCountry) engagement.userCountry = userCountry;

      await engagement.save();
    } else {
      // Create new engagement
      engagement = await EventEngagement.create({
        user: userId && userId.length === 24 ? userId : null,
        userId,
        userName,
        userEmail,
        userPhone,
        userAvatar,
        userCompany,
        userDesignation,
        userCity,
        userCountry,
        userRole,
        eventSlug: cleanSlug,
        eventId: eventId || (dbEvent?._id ? String(dbEvent._id) : ''),
        eventTitle: resolvedTitle,
        eventCity: resolvedCity,
        eventCountry: resolvedCountry,
        eventVenue: resolvedVenue,
        eventDates: resolvedDates,
        eventCategory: resolvedCategory,
        eventImage: resolvedImage,
        organizerId: resolvedOrgId,
        organizerName: resolvedOrgName,
        type: action,
        isBookmarked: action === 'bookmark',
        isInterested: action === 'interested',
        isFollowed: action === 'follower',
        status: 'active',
        passType: userRole === 'visitor' ? 'Complimentary Visitor Pass' : 'Exhibitor Delegate',
        objective: 'Evaluating suppliers, B2B procurement, and business networking.'
      });
    }

    const isBookmarked = engagement.status === 'active' && Boolean(engagement.isBookmarked);
    const isInterested =
      engagement.status === 'active' &&
      (typeof engagement.isInterested === 'boolean'
        ? engagement.isInterested
        : engagement.type === 'interested' || engagement.type === 'both');
    const isFollower =
      engagement.status === 'active' &&
      (typeof engagement.isFollowed === 'boolean'
        ? engagement.isFollowed
        : engagement.type === 'follower' || engagement.type === 'both');

    // Automatically create or update a Lead in the CRM for the event's organizer
    try {
      let targetEvt = null;
      if (eventId && mongoose.isValidObjectId(eventId)) {
        targetEvt = await Event.findById(eventId);
      }
      if (!targetEvt && cleanSlug) {
        targetEvt = await Event.findOne({ slug: cleanSlug });
      }

      if (targetEvt) {
        const orgEmail = (targetEvt.organizerEmail || targetEvt.orgEmail || '').toLowerCase().trim();
        const orgId = targetEvt.organizer ? String(targetEvt.organizer) : '';
        const isOrganizerSelf = (orgEmail && orgEmail === userEmail) || (orgId && orgId === userId);

        if (!isOrganizerSelf) {
          let leadDoc = await Lead.findOne({ event: targetEvt._id, email: userEmail });
          if (leadDoc) {
            leadDoc.leadScore = Math.max(leadDoc.leadScore || 50, action === 'interested' ? 70 : 55);
            leadDoc.activityTimeline.push({
              type: 'note',
              content: `User marked "${action === 'interested' ? 'Interested' : 'Followed'}" for this event on VisitExpo.`
            });
            await leadDoc.save();
          } else {
            await Lead.create({
              name: userName,
              email: userEmail,
              phone: userPhone || '',
              company: userCompany || 'Interested Attendee',
              designation: userDesignation || 'Trade Visitor',
              country: eventCountry || targetEvt.country || 'India',
              leadScore: action === 'interested' ? 65 : 50,
              source: action === 'interested' ? 'interested' : 'follower',
              status: 'new',
              event: targetEvt._id,
              notes: `Captured when user clicked "${action === 'interested' ? 'Interested' : 'Follow'}" for "${targetEvt.title}".`,
              activityTimeline: [
                {
                  type: 'note',
                  content: `User registered interest (${action}) on VisitExpo directory.`
                }
              ]
            });
          }

          // Trigger Web Push notification to Organizer (Enterprise plan only)
          if (action === 'follower' && isFollower) {
            notifyOrganizerOnFollow({
              event: targetEvt,
              userName,
              userEmail,
              userCompany
            }).catch(pushErr => console.warn('[EngagementController] Follow push error:', pushErr.message));
          } else if (action === 'interested' && isInterested) {
            notifyOrganizerOnInterest({
              event: targetEvt,
              userName,
              userEmail,
              userCompany
            }).catch(pushErr => console.warn('[EngagementController] Interest push error:', pushErr.message));
          }
        }
      }
    } catch (leadSyncErr) {
      console.warn('[EngagementController] Failed to auto-sync Lead:', leadSyncErr.message);
    }

    // Notify people who follow this user about their event follow / interest activity
    if ((action === 'follower' && isFollower) || (action === 'interested' && isInterested)) {
      try {
        notifyFollowersOnActivity({
          actorUserId: userId,
          actorEmail: userEmail,
          actorName: userName,
          eventTitle: resolvedTitle,
          activityType: action === 'follower' ? 'followed_event' : 'marked_interested',
          title:
            action === 'follower'
              ? `${userName} followed an event`
              : `${userName} is interested in an event`,
          message:
            action === 'follower'
              ? `${userName} started following "${resolvedTitle}"${resolvedCity ? ` in ${resolvedCity}` : ''}.`
              : `${userName} marked Interested in "${resolvedTitle}"${resolvedCity ? ` in ${resolvedCity}` : ''}.`,
          url: `/expo/${cleanSlug}`,
          metadata: { eventSlug: cleanSlug, eventTitle: resolvedTitle }
        });
      } catch (_) {}
    }

    // Aggregate live counts for this event directly from MongoDB
    const [interestedCount, followersCount, visitorCount] = await Promise.all([
      EventEngagement.countDocuments({
        $or: [
          { eventSlug: cleanSlug },
          ...(dbEvent?._id ? [{ eventId: String(dbEvent._id) }] : [])
        ],
        status: 'active',
        $or: [
          { isInterested: true },
          { type: { $in: ['interested', 'both'] } }
        ]
      }),
      EventEngagement.countDocuments({
        $or: [
          { eventSlug: cleanSlug },
          ...(dbEvent?._id ? [{ eventId: String(dbEvent._id) }] : [])
        ],
        status: 'active',
        $or: [
          { isFollowed: true },
          { type: { $in: ['follower', 'both'] } }
        ]
      }),
      dbEvent?._id
        ? Visitor.countDocuments({
            event: dbEvent._id,
            registrationStatus: { $ne: 'cancelled' }
          })
        : 0
    ]);

    const totalInterestedAndAttending = interestedCount + (visitorCount || 0);

    // Invalidate WordPress sync cache so directory endpoints immediately reflect the change
    try {
      WordPressDirectorySyncService.updateEventInterestedCount(cleanSlug, 0, totalInterestedAndAttending);
      if (dbEvent?._id) {
        WordPressDirectorySyncService.updateEventInterestedCount(String(dbEvent._id), 0, totalInterestedAndAttending);
      }
      WordPressDirectorySyncService.clearCache();
    } catch (_) {}

    // Record user activity for Admin Activity Monitor (non-blocking)
    const activityType =
      action === 'follower'
        ? 'event_follow'
        : action === 'bookmark'
        ? 'event_bookmark'
        : 'event_interest';
    const isNowActive =
      action === 'follower'
        ? isFollower
        : action === 'bookmark'
        ? isBookmarked
        : isInterested;
    const verb =
      action === 'follower'
        ? isNowActive
          ? 'Followed Event'
          : 'Unfollowed Event'
        : action === 'bookmark'
        ? isNowActive
          ? 'Bookmarked Event'
          : 'Removed Bookmark from'
        : isNowActive
        ? 'Marked Interested on'
        : 'Removed Interest from';

    void logUserActivity({
      req,
      user: {
        id: userId,
        name: userName,
        email: userEmail,
        phone: userPhone,
        role: userRole,
        company: userCompany
      },
      activityType,
      category: 'engagement',
      actionLabel: `${verb} ${resolvedTitle}`,
      description: `${userName} (${userEmail}) ${verb.toLowerCase()} "${resolvedTitle}"${resolvedCity ? ` in ${resolvedCity}` : ''}.`,
      pagePath: `/expo/${cleanSlug}`,
      targetEvent: {
        eventId: eventId || (dbEvent?._id ? String(dbEvent._id) : ''),
        title: resolvedTitle,
        slug: cleanSlug,
        category: resolvedCategory,
        city: resolvedCity
      },
      metadata: { action, active: isNowActive },
      source: 'server_hook'
    });

    return res.status(200).json({
      success: true,
      message: `Successfully updated ${action} status for ${cleanSlug}`,
      data: {
        isBookmarked,
        isInterested,
        isFollower,
        type: engagement.type,
        status: engagement.status,
        engagement,
        counts: {
          interested: totalInterestedAndAttending,
          followers: followersCount,
          visitors: visitorCount || 0
        }
      }
    });
  } catch (error) {
    console.error('Error in toggleEngagement:', error);
    return res.status(500).json({ success: false, error: error.message });
  }
};

/**
 * @desc Get real attendees and followers for a specific event
 * @route GET /api/engagements/event/:slug
 */
export const getEventEngagements = async (req, res) => {
  try {
    const { slug } = req.params;
    if (!slug) {
      return res.status(400).json({ success: false, message: 'Event slug is required' });
    }

    const cleanSlug = slug.toLowerCase().trim();
    const emailQuery = (req.query.email || '').toLowerCase().trim();
    const userIdQuery = req.query.userId || (req.user ? req.user.id || req.user._id : null);

    const networkQuery = {
      eventSlug: cleanSlug,
      status: 'active',
      $or: [
        { isInterested: true },
        { isFollowed: true },
        { type: { $in: ['interested', 'follower', 'both'] } }
      ]
    };
    const [rawAttendees, interestedCount, followersCount, dbEvent, passEngagementCount] = await Promise.all([
      EventEngagement.find(networkQuery).sort({ createdAt: -1 }).lean(),
      EventEngagement.countDocuments({
        eventSlug: cleanSlug,
        status: 'active',
        $or: [
          { isInterested: true },
          { type: { $in: ['interested', 'both'] } }
        ]
      }),
      EventEngagement.countDocuments({
        eventSlug: cleanSlug,
        status: 'active',
        $or: [
          { isFollowed: true },
          { type: { $in: ['follower', 'both'] } }
        ]
      }),
      Event.findOne({ slug: cleanSlug }).select('_id freePassClaimedCount').lean().catch(() => null),
      EventEngagement.countDocuments({
        eventSlug: cleanSlug,
        status: { $ne: 'cancelled' },
        passType: { $exists: true, $nin: [null, ''] }
      }).catch(() => 0)
    ]);

    const visitorDocsCount = dbEvent?._id
      ? await Visitor.countDocuments({
          event: dbEvent._id,
          registrationStatus: { $ne: 'cancelled' }
        }).catch(() => 0)
      : 0;
    const passRequestsCount = Math.max(
      visitorDocsCount || 0,
      passEngagementCount || 0,
      Number(dbEvent?.freePassClaimedCount || 0)
    );

    // Check user's current engagement
    let userEngagement = null;
    if (emailQuery || userIdQuery) {
      userEngagement = rawAttendees.find(
        (a) =>
          (emailQuery && a.userEmail === emailQuery) ||
          (userIdQuery && String(a.userId) === String(userIdQuery))
      );
    }

    // Enrich attendees with live User name & company (never exposing private email or contact details)
    const lookupIds = rawAttendees
      .map((a) => String(a.userId || a.user || '').trim())
      .filter((id) => mongoose.isValidObjectId(id))
      .map((id) => new mongoose.Types.ObjectId(id));
    const lookupEmails = rawAttendees
      .map((a) => String(a.userEmail || '').trim().toLowerCase())
      .filter(Boolean);

    const userLookupOr = [];
    if (lookupIds.length > 0) userLookupOr.push({ _id: { $in: lookupIds } });
    if (lookupEmails.length > 0) userLookupOr.push({ email: { $in: lookupEmails } });

    const userDocs = userLookupOr.length > 0
      ? await User.find({ $or: userLookupOr })
          .populate('organization', 'name')
          .select('name email company organization role avatar')
          .lean()
      : [];

    const usersById = new Map();
    const usersByEmail = new Map();
    for (const u of userDocs) {
      usersById.set(String(u._id), u);
      if (u.email) usersByEmail.set(String(u.email).trim().toLowerCase(), u);
    }

    const attendees = rawAttendees.map((a) => {
      const uid = String(a.userId || a.user || '').trim();
      const eml = String(a.userEmail || '').trim().toLowerCase();
      const dbUser = (uid && usersById.get(uid)) || (eml && usersByEmail.get(eml)) || null;
      const candidateName = String(dbUser?.name || a.userName || '').trim();
      const emailPrefix = eml.includes('@') ? eml.split('@')[0] : '';
      const resolvedName =
        candidateName && !candidateName.includes('@') && (dbUser?.name || candidateName !== emailPrefix)
          ? candidateName
          : dbUser?.name && !dbUser.name.includes('@')
          ? dbUser.name.trim()
          : candidateName && !candidateName.includes('@')
          ? candidateName
          : 'Verified Member';
      const resolvedCompany = String(
        dbUser?.company || dbUser?.organization?.name || a.userCompany || ''
      ).trim();

      const isDummy = Boolean(a.isDummy) || eml.endsWith('@dummy.visitexpo.internal');

      return {
        _id: a._id,
        userId: dbUser?._id ? String(dbUser._id) : uid,
        userName: resolvedName,
        userCompany: isDummy ? '' : resolvedCompany,
        userRole: dbUser?.role || a.userRole || 'visitor',
        userAvatar: isDummy ? '' : (dbUser?.avatar || a.userAvatar || ''),
        type: a.type,
        status: a.status,
        isInterested: Boolean(a.isInterested || ['interested', 'both'].includes(a.type)),
        isFollowed: Boolean(a.isFollowed || ['follower', 'both'].includes(a.type)),
        isDummy,
        createdAt: a.createdAt
      };
    });

    const isInterested = Boolean(userEngagement?.status === 'active' && (
      userEngagement.isInterested || userEngagement.type === 'interested' || userEngagement.type === 'both'
    ));

    const isFollower = Boolean(userEngagement?.status === 'active' && (
      userEngagement.isFollowed || userEngagement.type === 'follower' || userEngagement.type === 'both'
    ));

    return res.status(200).json({
      success: true,
      data: {
        slug: cleanSlug,
        attendees,
        total: attendees.length,
        passRequestsCount,
        counts: {
          interested: interestedCount,
          followers: followersCount,
          passRequests: passRequestsCount
        },
        userStatus: {
          isInterested,
          isFollower,
          engagement: userEngagement ? { _id: userEngagement._id, type: userEngagement.type, status: userEngagement.status } : null
        }
      }
    });
  } catch (error) {
    console.error('Error in getEventEngagements:', error);
    return res.status(500).json({ success: false, error: error.message });
  }
};

/**
 * @desc Get all events a user has shown interest in or is following
 * @route GET /api/engagements/user/:userIdOrEmail
 */
export const getUserEngagements = async (req, res) => {
  try {
    const { userIdOrEmail } = req.params;
    if (!userIdOrEmail) {
      return res.status(400).json({ success: false, message: 'User identifier is required' });
    }

    const identifier = userIdOrEmail.trim();
    const isEmail = identifier.includes('@');

    const query = {
      status: 'active',
      ...(isEmail
        ? { userEmail: identifier.toLowerCase() }
        : {
            $or: [
              { userId: identifier },
              ...(identifier.length === 24 ? [{ user: identifier }] : [])
            ]
          })
    };

    const engagements = await EventEngagement.find(query).sort({ updatedAt: -1 }).lean();

    // Hydrate each engagement with live Event data from MongoDB so cards always have full database details
    const slugSet = new Set();
    const objectIdList = [];
    engagements.forEach((e) => {
      if (e.eventSlug) slugSet.add(String(e.eventSlug).toLowerCase().trim());
      if (e.eventId) {
        const idStr = String(e.eventId).trim();
        slugSet.add(idStr.toLowerCase());
        if (mongoose.isValidObjectId(idStr)) {
          objectIdList.push(new mongoose.Types.ObjectId(idStr));
        }
      }
    });

    const eventLookupMap = new Map();
    if (slugSet.size > 0 || objectIdList.length > 0) {
      const slugArr = Array.from(slugSet);
      const matchedEvents = await Event.find({
        $or: [
          { slug: { $in: slugArr } },
          { wpPostId: { $in: slugArr } },
          ...(objectIdList.length > 0 ? [{ _id: { $in: objectIdList } }] : [])
        ]
      })
        .populate('organizer', 'name email logo website')
        .lean();

      matchedEvents.forEach((ev) => {
        if (ev.slug) eventLookupMap.set(String(ev.slug).toLowerCase().trim(), ev);
        if (ev._id) eventLookupMap.set(String(ev._id).toLowerCase().trim(), ev);
        if (ev.wpPostId) eventLookupMap.set(String(ev.wpPostId).toLowerCase().trim(), ev);
      });
    }

    const enrichedEngagements = engagements.map((e) => {
      const slugKey = String(e.eventSlug || '').toLowerCase().trim();
      const idKey = String(e.eventId || '').toLowerCase().trim();
      const dbEvt = eventLookupMap.get(slugKey) || eventLookupMap.get(idKey) || null;

      if (!dbEvt) return e;

      const populatedOrgName =
        dbEvt.organizer && typeof dbEvt.organizer === 'object' ? dbEvt.organizer.name : '';
      const rawOrgName = (dbEvt.orgName || e.organizerName || '').trim();
      const isBadOrg =
        /^[0-9a-fA-F]{24}$/.test(rawOrgName) ||
        /\b(onrender\.com|vercel\.app|localhost|http:\/\/|https:\/\/)\b/i.test(rawOrgName) ||
        /^(verified organizer|visitexpo verified organizer|visitexpo organizer)$/i.test(rawOrgName);
      const cleanOrganizer =
        populatedOrgName || (!isBadOrg && rawOrgName ? rawOrgName : '') || 'Organizer';

      const formattedDates = dbEvt.startDate
        ? `${new Date(dbEvt.startDate).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })}${
            dbEvt.endDate
              ? ` – ${new Date(dbEvt.endDate).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })}`
              : ''
          }`
        : e.eventDates || '';

      const category =
        (Array.isArray(dbEvt.categories) && dbEvt.categories[0]) ||
        e.eventCategory ||
        'Trade & Industry';

      return {
        ...e,
        eventId: String(dbEvt._id || e.eventId || ''),
        eventSlug: dbEvt.slug || e.eventSlug,
        slug: dbEvt.slug || e.eventSlug,
        eventTitle: dbEvt.title || e.eventTitle,
        title: dbEvt.title || e.eventTitle,
        description: dbEvt.description || '',
        startDate: dbEvt.startDate || null,
        endDate: dbEvt.endDate || null,
        timings: dbEvt.timings || '',
        dates: formattedDates,
        eventDates: formattedDates,
        venue: dbEvt.venue || e.eventVenue || '',
        eventVenue: dbEvt.venue || e.eventVenue || '',
        city: dbEvt.city || e.eventCity || '',
        eventCity: dbEvt.city || e.eventCity || '',
        country: dbEvt.country || e.eventCountry || 'India',
        eventCountry: dbEvt.country || e.eventCountry || 'India',
        category,
        eventCategory: category,
        categories: dbEvt.categories || [category],
        image: dbEvt.banner || e.eventImage || '',
        eventImage: dbEvt.banner || e.eventImage || '',
        banner: dbEvt.banner || e.eventImage || '',
        organizer: cleanOrganizer,
        organizerName: cleanOrganizer,
        eventStatus: dbEvt.status || 'published',
        isFreeEvent: dbEvt.isFreeEvent,
        paidTicketPrice: dbEvt.paidTicketPrice
      };
    });

    const interestedEvents = enrichedEngagements.filter((e) =>
      typeof e.isInterested === 'boolean'
        ? e.isInterested
        : e.type === 'interested' || e.type === 'both'
    );
    const followedEvents = enrichedEngagements.filter((e) =>
      typeof e.isFollowed === 'boolean'
        ? e.isFollowed
        : e.type === 'follower' || e.type === 'both'
    );
    const bookmarkedEvents = enrichedEngagements.filter((e) =>
      typeof e.isBookmarked === 'boolean' ? e.isBookmarked : e.type === 'bookmark'
    );

    return res.status(200).json({
      success: true,
      data: {
        total: enrichedEngagements.length,
        all: enrichedEngagements,
        bookmarkedEvents,
        interestedEvents,
        followedEvents,
        counts: {
          total: enrichedEngagements.length,
          bookmarks: bookmarkedEvents.length,
          interested: interestedEvents.length,
          followers: followedEvents.length
        }
      }
    });
  } catch (error) {
    console.error('Error in getUserEngagements:', error);
    return res.status(500).json({ success: false, error: error.message });
  }
};

/**
 * @desc Get all user engagements for events belonging to an organizer
 * @route GET /api/engagements/organizer/:orgIdOrUserId
 */
export const getOrganizerEngagements = async (req, res) => {
  try {
    const { orgIdOrUserId } = req.params;
    if (!orgIdOrUserId) {
      return res.status(400).json({ success: false, message: 'Organizer identifier is required' });
    }

    const identifier = orgIdOrUserId.trim();

    // Also look up organizer's events from MongoDB if any
    const organizerEvents = await Event.find({
      $or: [
        { organizer: identifier.length === 24 ? identifier : null },
        { claimedBy: identifier.length === 24 ? identifier : null }
      ]
    }).select('slug');

    const eventSlugs = organizerEvents.map((e) => e.slug).filter(Boolean);

    const query = {
      status: 'active',
      $or: [
        { organizerId: identifier },
        ...(eventSlugs.length > 0 ? [{ eventSlug: { $in: eventSlugs } }] : [])
      ]
    };

    const rawAttendees = await EventEngagement.find(query).sort({ createdAt: -1 }).lean();
    const isAdminCaller = req.user?.role === 'super_admin' || req.headers['x-admin-proxy'] === 'visitexpo-admin';

    const attendees = rawAttendees.map((a) => {
      const isDummy = Boolean(a.isDummy) || String(a.userEmail || '').toLowerCase().endsWith('@dummy.visitexpo.internal');
      if (!isDummy || isAdminCaller) return { ...a, isDummy };
      // Hide dummy email/phone/company/designation for organiser views — only show name
      return {
        ...a,
        isDummy: true,
        userEmail: '',
        userPhone: '',
        userCompany: '',
        userDesignation: '',
        userCity: '',
        userCountry: ''
      };
    });

    const interestedCount = attendees.filter(
      (a) => a.type === 'interested' || a.type === 'both' || a.isInterested
    ).length;
    const followersCount = attendees.filter(
      (a) => a.type === 'follower' || a.type === 'both' || a.isFollowed
    ).length;

    return res.status(200).json({
      success: true,
      data: {
        total: attendees.length,
        attendees,
        counts: {
          total: attendees.length,
          interested: interestedCount,
          followers: followersCount
        }
      }
    });
  } catch (error) {
    console.error('Error in getOrganizerEngagements:', error);
    return res.status(500).json({ success: false, error: error.message });
  }
};

/**
 * @desc Get all engagements platform-wide for Super Admin console
 * @route GET /api/engagements/all
 */
export const getAllEngagements = async (req, res) => {
  try {
    const {
      slug,
      type, // 'interested' | 'follower' | 'all'
      status = 'active',
      dummyFilter = 'all', // 'all' | 'real' | 'dummy'
      search,
      page = 1,
      limit = 50
    } = req.query;

    const query = {};

    if (status && status !== 'all') {
      query.status = status;
    }

    if (dummyFilter === 'dummy') {
      query.isDummy = true;
    } else if (dummyFilter === 'real') {
      query.isDummy = { $ne: true };
    }

    if (slug) {
      query.eventSlug = slug.toLowerCase().trim();
    }

    if (type && type !== 'all') {
      if (type === 'interested') {
        query.type = { $in: ['interested', 'both'] };
      } else if (type === 'follower' || type === 'followers') {
        query.type = { $in: ['follower', 'both'] };
      }
    }

    if (search) {
      const regex = new RegExp(search.trim(), 'i');
      query.$or = [
        { userName: regex },
        { userEmail: regex },
        { userCompany: regex },
        { eventTitle: regex },
        { eventSlug: regex },
        { eventCity: regex }
      ];
    }

    const pageNum = parseInt(page, 10) || 1;
    const limitNum = parseInt(limit, 10) || 50;
    const skip = (pageNum - 1) * limitNum;

    const isAdminCaller = req.user?.role === 'super_admin' || req.headers['x-admin-proxy'] === 'visitexpo-admin';

    const [rawEngagements, total, totalInterested, totalFollowers, distinctEvents, totalBuyers, totalDummy] = await Promise.all([
      EventEngagement.find(query).sort({ createdAt: -1 }).skip(skip).limit(limitNum).lean(),
      EventEngagement.countDocuments(query),
      EventEngagement.countDocuments({ status: 'active', type: { $in: ['interested', 'both'] } }),
      EventEngagement.countDocuments({ status: 'active', type: { $in: ['follower', 'both'] } }),
      EventEngagement.distinct('eventSlug', { status: 'active' }),
      EventEngagement.countDocuments({
        status: 'active',
        $or: [
          { userRole: { $in: ['visitor', 'buyer'] } },
          { userDesignation: { $regex: /procurement|buyer|sourcing|director|manager|executive|officer|delegate/i } },
          { type: { $in: ['interested', 'both'] } }
        ]
      }),
      EventEngagement.countDocuments({ status: 'active', isDummy: true })
    ]);

    const engagements = rawEngagements.map((e) => {
      const isDummy = Boolean(e.isDummy) || String(e.userEmail || '').toLowerCase().endsWith('@dummy.visitexpo.internal');
      if (!isDummy || isAdminCaller) return { ...e, isDummy };
      return {
        ...e,
        isDummy: true,
        userEmail: '',
        userPhone: '',
        userCompany: '',
        userDesignation: '',
        userCity: '',
        userCountry: ''
      };
    });

    return res.status(200).json({
      success: true,
      data: {
        total,
        page: pageNum,
        limit: limitNum,
        pages: Math.ceil(total / limitNum),
        engagements,
        kpis: {
          totalActive: total,
          totalInterested,
          totalFollowers,
          totalBuyers,
          totalDummy,
          totalEvents: distinctEvents.length
        }
      }
    });
  } catch (error) {
    console.error('Error in getAllEngagements:', error);
    return res.status(500).json({ success: false, error: error.message });
  }
};

/**
 * @desc Delete attendee engagement record and optionally cascade delete user & all platform data
 * @route DELETE /api/engagements/:id
 */
export const deleteEngagement = async (req, res) => {
  try {
    const engagementId = req.params.id;
    const shouldDeleteUser = req.query.deleteUser === 'true' || req.body?.deleteUser === true;
    const callerId = req.user?.id || req.user?._id || null;

    if (!engagementId) {
      return res.status(400).json({ success: false, message: 'Attendee / Engagement ID is required' });
    }

    // 1. Find engagement record
    let engagement = null;
    if (mongoose.isValidObjectId(engagementId)) {
      engagement = await EventEngagement.findById(engagementId);
    }
    if (!engagement) {
      engagement = await EventEngagement.findOne({
        $or: [
          { _id: mongoose.isValidObjectId(engagementId) ? engagementId : null },
          { userEmail: engagementId.toLowerCase() }
        ]
      });
    }

    if (!engagement) {
      return res.status(404).json({ success: false, message: 'Attendee engagement record not found' });
    }

    const userEmail = (engagement.userEmail || '').toLowerCase().trim();
    const eventSlug = engagement.eventSlug;
    const targetUserId = engagement.user || engagement.userId;

    let userCascadeResult = null;

    if (shouldDeleteUser) {
      // Admin requested to delete this attendee AND their user account with all platform data
      const idOrEmail = targetUserId || userEmail;
      userCascadeResult = await deleteUserAndAllPlatformData(idOrEmail, callerId);
    } else {
      // Only delete this engagement record and any matching visitor registration for this event
      await EventEngagement.findByIdAndDelete(engagement._id);

      // Clean up matching visitor registration and any dummy lead for this event if exists
      if (userEmail && eventSlug) {
        const ev = await Event.findOne({ slug: eventSlug }).select('_id');
        if (ev) {
          await Visitor.deleteMany({ email: userEmail, event: ev._id });
          if (engagement.isDummy || userEmail.endsWith('@dummy.visitexpo.internal')) {
            await Lead.deleteMany({ email: userEmail, event: ev._id, isDummy: true });
          }
        }
      }
      if (engagement.isDummy || userEmail.endsWith('@dummy.visitexpo.internal')) {
        await Lead.deleteMany({ email: userEmail, isDummy: true });
      }
    }

    return res.status(200).json({
      success: true,
      message: shouldDeleteUser
        ? `Attendee and user account "${userEmail}" along with all platform data have been permanently deleted.`
        : `Attendee "${engagement.userName}" (${userEmail}) removed successfully.`,
      deletedId: engagementId,
      userDeleted: shouldDeleteUser,
      stats: userCascadeResult?.stats || null
    });
  } catch (error) {
    console.error('Error in deleteEngagement:', error);
    const status = error.statusCode || 500;
    return res.status(status).json({ success: false, error: error.message, message: error.message });
  }
};
