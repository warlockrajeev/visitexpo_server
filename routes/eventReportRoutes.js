import express from 'express';
import mongoose from 'mongoose';
import EventReport from '../models/EventReport.js';
import User from '../models/User.js';
import Notification from '../models/Notification.js';
import { protect, requirePermission } from '../middlewares/auth.js';
import { triggerAdminNotification } from '../services/adminNotificationService.js';

const router = express.Router();

const REPORT_CATEGORIES = [
  'incorrect_dates',
  'wrong_venue_or_location',
  'cancelled_or_postponed',
  'misleading_or_spam',
  'broken_links_or_media',
  'other'
];

async function resolveReporterUser(userId, userEmail) {
  try {
    if (userId && mongoose.isValidObjectId(userId)) {
      const byId = await User.findById(userId)
        .populate('organization', 'name')
        .select('name email phone role company designation city avatar isVerified organization createdAt')
        .lean();
      if (byId) return byId;
    }
    if (userEmail) {
      const byEmail = await User.findOne({ email: String(userEmail).toLowerCase().trim() })
        .populate('organization', 'name')
        .select('name email phone role company designation city avatar isVerified organization createdAt')
        .lean();
      if (byEmail) return byEmail;
    }
  } catch (_) {}
  return null;
}

async function createReportNotification({ userId, userEmail, title, message, reportId, eventTitle, eventSlug, status }) {
  try {
    let targetObjectId = null;
    if (userId && mongoose.isValidObjectId(userId)) {
      targetObjectId = new mongoose.Types.ObjectId(userId);
    } else if (userEmail) {
      const u = await User.findOne({ email: String(userEmail).toLowerCase().trim() }).select('_id').lean();
      if (u?._id) targetObjectId = u._id;
    }
    if (!targetObjectId) return;

    await Notification.create({
      user: targetObjectId,
      title,
      message,
      type: 'in_app',
      isRead: false,
      metadata: {
        kind: 'event_report',
        reportId: String(reportId),
        eventTitle: eventTitle || '',
        eventSlug: eventSlug || '',
        status: status || '',
        url: '/my-reports',
        href: '/my-reports'
      }
    });
  } catch (err) {
    console.warn('[EventReportRoutes] In-app notification warning:', err.message);
  }
}

// =========================================================================
// 1. USER ROUTES (Submit report, view own reports, reply, mark read)
// =========================================================================

// @desc    Submit a new event issue report (captures full reporter details)
// @route   POST /api/event-reports
router.post('/', protect, async (req, res, next) => {
  try {
    const {
      eventId,
      eventSlug = '',
      eventTitle,
      eventLocation = '',
      category,
      description,
      userId = '',
      userEmail = '',
      userName = ''
    } = req.body || {};

    if (
      typeof eventId !== 'string' || !eventId.trim() || eventId.length > 200 ||
      typeof eventTitle !== 'string' || !eventTitle.trim() || eventTitle.length > 300
    ) {
      return res.status(400).json({ success: false, error: 'Event details are required.' });
    }

    if (!REPORT_CATEGORIES.includes(category)) {
      return res.status(400).json({ success: false, error: 'Select a valid issue category.' });
    }

    if (typeof description !== 'string' || description.trim().length < 10 || description.trim().length > 2000) {
      return res.status(400).json({
        success: false,
        error: 'Description must be between 10 and 2,000 characters.'
      });
    }

    if (typeof eventSlug !== 'string' || eventSlug.length > 300) {
      return res.status(400).json({ success: false, error: 'Invalid event slug.' });
    }

    if (typeof eventLocation !== 'string' || eventLocation.length > 500) {
      return res.status(400).json({ success: false, error: 'Event location is too long.' });
    }

    const resolvedUid = String(req.user?.id || req.user?._id || userId || '').trim().slice(0, 100);
    const resolvedEmail = String(req.user?.email || userEmail || '').toLowerCase().trim().slice(0, 200);
    const dbUser = await resolveReporterUser(resolvedUid, resolvedEmail);

    const finalName = String(dbUser?.name || req.user?.name || userName || '').trim().slice(0, 200);
    const finalCompany = String(dbUser?.company || dbUser?.organization?.name || '').trim().slice(0, 200);

    const report = await EventReport.create({
      eventId: eventId.trim(),
      eventSlug: eventSlug.trim(),
      eventTitle: eventTitle.trim(),
      eventLocation: eventLocation.trim(),
      category,
      description: description.trim(),
      userId: dbUser?._id ? String(dbUser._id) : resolvedUid,
      userEmail: dbUser?.email || resolvedEmail,
      userName: finalName,
      userPhone: String(dbUser?.phone || '').trim(),
      userRole: String(dbUser?.role || req.user?.role || 'visitor').trim(),
      userCompany: finalCompany,
      userDesignation: String(dbUser?.designation || '').trim(),
      userCity: String(dbUser?.city || '').trim(),
      unreadByAdmin: 1,
      unreadByUser: 0,
      lastMessageAt: new Date()
    });

    triggerAdminNotification({
      title: `New Event Report: ${report.eventTitle}`,
      message: `${finalName || resolvedEmail || 'A user'} reported "${category.replace(/_/g, ' ')}" — ${report.description.slice(0, 140)}`,
      category: 'report',
      subType: 'event_report',
      priority: 'urgent',
      url: '/event-reports',
      permission: 'event_reports.read',
      metadata: {
        reportId: String(report._id),
        eventTitle: report.eventTitle,
        requesterName: finalName,
        requesterEmail: report.userEmail
      }
    });

    return res.status(201).json({
      success: true,
      message: 'Event report submitted to admin for review. You can track status and replies under My Reports in your dashboard.',
      data: { id: report._id, status: report.status, report }
    });
  } catch (error) {
    return next(error);
  }
});

// @desc    Get all event reports submitted by the logged-in user (with replies & unread counts)
// @route   GET /api/event-reports/my
router.get('/my', protect, async (req, res, next) => {
  try {
    const uid = String(req.user?.id || req.user?._id || '').trim();
    const uEmail = String(req.user?.email || '').toLowerCase().trim();

    const orClauses = [];
    if (uid) orClauses.push({ userId: uid });
    if (uEmail) orClauses.push({ userEmail: new RegExp(`^${uEmail.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') });

    if (orClauses.length === 0) {
      return res.status(200).json({
        success: true,
        data: [],
        summary: { total: 0, unread: 0, resolved: 0, pending: 0, reviewing: 0 }
      });
    }

    const reports = await EventReport.find({ $or: orClauses })
      .sort({ lastMessageAt: -1, createdAt: -1 })
      .limit(200)
      .lean();

    const summary = {
      total: reports.length,
      unread: reports.reduce((sum, r) => sum + Number(r.unreadByUser || 0), 0),
      resolved: reports.filter((r) => r.status === 'resolved').length,
      pending: reports.filter((r) => r.status === 'pending').length,
      reviewing: reports.filter((r) => r.status === 'reviewing').length
    };

    return res.status(200).json({
      success: true,
      data: reports,
      summary
    });
  } catch (error) {
    return next(error);
  }
});

// @desc    User sends a follow-up reply on their own event report
// @route   POST /api/event-reports/:id/reply
router.post('/:id/reply', protect, async (req, res, next) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) {
      return res.status(400).json({ success: false, error: 'Invalid report ID.' });
    }

    const text = String(req.body?.message || req.body?.text || '').trim();
    if (!text || text.length < 2 || text.length > 2000) {
      return res.status(400).json({ success: false, error: 'Reply must be between 2 and 2,000 characters.' });
    }

    const report = await EventReport.findById(req.params.id);
    if (!report) {
      return res.status(404).json({ success: false, error: 'Event report not found.' });
    }

    const uid = String(req.user?.id || req.user?._id || '').trim();
    const uEmail = String(req.user?.email || '').toLowerCase().trim();
    const isOwner =
      (uid && report.userId && report.userId === uid) ||
      (uEmail && report.userEmail && report.userEmail.toLowerCase() === uEmail);

    if (!isOwner && req.user?.role !== 'super_admin') {
      return res.status(403).json({ success: false, error: 'You can only reply to your own event reports.' });
    }

    const dbUser = await resolveReporterUser(uid, uEmail);
    const senderName = String(dbUser?.name || req.user?.name || report.userName || 'User').trim();

    report.messages.push({
      senderRole: 'user',
      senderId: uid,
      senderName,
      senderEmail: uEmail || report.userEmail || '',
      text,
      isResolutionNotice: false
    });
    report.unreadByAdmin = Number(report.unreadByAdmin || 0) + 1;
    report.unreadByUser = 0;
    report.lastMessageAt = new Date();
    await report.save();

    triggerAdminNotification({
      title: `User Replied on Event Report: ${report.eventTitle}`,
      message: `${senderName} replied: "${text.slice(0, 160)}"`,
      category: 'report',
      subType: 'event_report_reply',
      priority: 'high',
      url: '/event-reports',
      permission: 'event_reports.read',
      metadata: {
        reportId: String(report._id),
        eventTitle: report.eventTitle,
        requesterName: senderName,
        requesterEmail: uEmail || report.userEmail || ''
      }
    });

    return res.status(200).json({
      success: true,
      message: 'Reply sent to VisitExpo Admin.',
      data: report
    });
  } catch (error) {
    return next(error);
  }
});

// @desc    Mark a user's event report notifications/replies as read
// @route   PATCH /api/event-reports/:id/read
router.patch('/:id/read', protect, async (req, res, next) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) {
      return res.status(400).json({ success: false, error: 'Invalid report ID.' });
    }

    const report = await EventReport.findById(req.params.id);
    if (!report) {
      return res.status(404).json({ success: false, error: 'Event report not found.' });
    }

    const uid = String(req.user?.id || req.user?._id || '').trim();
    const uEmail = String(req.user?.email || '').toLowerCase().trim();
    const isOwner =
      (uid && report.userId && report.userId === uid) ||
      (uEmail && report.userEmail && report.userEmail.toLowerCase() === uEmail);

    if (!isOwner && req.user?.role !== 'super_admin') {
      return res.status(403).json({ success: false, error: 'Not authorized.' });
    }

    if (report.unreadByUser > 0) {
      report.unreadByUser = 0;
      await report.save();
    }

    return res.status(200).json({ success: true, data: report });
  } catch (error) {
    return next(error);
  }
});

// =========================================================================
// 2. ADMIN ROUTES (View all with hydrated user details, reply, resolve)
// =========================================================================

// @desc    Get all event reports with full hydrated user profile details & status counts
// @route   GET /api/event-reports/admin/all
router.get('/admin/all', protect, requirePermission('event_reports.read'), async (req, res, next) => {
  try {
    const { status, search = '' } = req.query;
    const filter = {};
    if (status && status !== 'all') {
      if (!['pending', 'reviewing', 'resolved', 'dismissed'].includes(status)) {
        return res.status(400).json({ success: false, error: 'Invalid report status.' });
      }
      filter.status = status;
    }

    if (search && String(search).trim()) {
      const rx = new RegExp(String(search).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
      filter.$or = [
        { eventTitle: rx },
        { eventLocation: rx },
        { description: rx },
        { userName: rx },
        { userEmail: rx },
        { userPhone: rx },
        { userCompany: rx }
      ];
    }

    const [reports, countsAgg] = await Promise.all([
      EventReport.find(filter).sort({ lastMessageAt: -1, createdAt: -1 }).limit(500).lean(),
      EventReport.aggregate([
        {
          $group: {
            _id: '$status',
            count: { $sum: 1 },
            unreadByAdmin: { $sum: { $ifNull: ['$unreadByAdmin', 0] } }
          }
        }
      ])
    ]);

    // Hydrate full reporter details from User collection for all reports (including older ones)
    const userIds = [];
    const userEmails = [];
    reports.forEach((r) => {
      if (r.userId && mongoose.isValidObjectId(r.userId)) {
        userIds.push(new mongoose.Types.ObjectId(r.userId));
      }
      if (r.userEmail) {
        userEmails.push(String(r.userEmail).toLowerCase().trim());
      }
    });

    const userLookupOr = [];
    if (userIds.length > 0) userLookupOr.push({ _id: { $in: userIds } });
    if (userEmails.length > 0) userLookupOr.push({ email: { $in: userEmails } });

    const userDocs =
      userLookupOr.length > 0
        ? await User.find({ $or: userLookupOr })
            .populate('organization', 'name')
            .select('name email phone role company designation city avatar isVerified status organization createdAt')
            .lean()
        : [];

    const byId = new Map();
    const byEmail = new Map();
    userDocs.forEach((u) => {
      byId.set(String(u._id), u);
      if (u.email) byEmail.set(String(u.email).toLowerCase().trim(), u);
    });

    const enrichedReports = reports.map((r) => {
      const dbUser =
        (r.userId && byId.get(String(r.userId))) ||
        (r.userEmail && byEmail.get(String(r.userEmail).toLowerCase().trim())) ||
        null;

      return {
        ...r,
        userName: r.userName || dbUser?.name || 'Registered User',
        userEmail: r.userEmail || dbUser?.email || '',
        userPhone: r.userPhone || dbUser?.phone || '',
        userRole: r.userRole || dbUser?.role || 'visitor',
        userCompany: r.userCompany || dbUser?.company || dbUser?.organization?.name || '',
        userDesignation: r.userDesignation || dbUser?.designation || '',
        userCity: r.userCity || dbUser?.city || '',
        userAvatar: dbUser?.avatar || '',
        userVerified: Boolean(dbUser?.isVerified),
        userAccountStatus: dbUser?.status || 'active',
        userJoinedAt: dbUser?.createdAt || null
      };
    });

    const counts = {
      all: 0,
      pending: 0,
      reviewing: 0,
      resolved: 0,
      dismissed: 0,
      unreadByAdmin: 0
    };
    (countsAgg || []).forEach((row) => {
      if (row._id && counts[row._id] !== undefined) {
        counts[row._id] = row.count;
      }
      counts.all += row.count;
      counts.unreadByAdmin += Number(row.unreadByAdmin || 0);
    });

    return res.status(200).json({
      success: true,
      data: enrichedReports,
      counts
    });
  } catch (error) {
    return next(error);
  }
});

// @desc    Admin updates report status / notes / optional resolution message (notifies user when resolved)
// @route   PATCH /api/event-reports/admin/:id
router.patch('/admin/:id', protect, requirePermission('event_reports.write'), async (req, res, next) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) {
      return res.status(400).json({ success: false, error: 'Invalid report ID.' });
    }

    const { status, adminNotes, resolutionMessage } = req.body || {};
    if (status !== undefined && !['pending', 'reviewing', 'resolved', 'dismissed'].includes(status)) {
      return res.status(400).json({ success: false, error: 'Invalid report status.' });
    }
    if (adminNotes !== undefined && (typeof adminNotes !== 'string' || adminNotes.length > 2000)) {
      return res.status(400).json({ success: false, error: 'Admin notes must be 2,000 characters or fewer.' });
    }
    if (resolutionMessage !== undefined && (typeof resolutionMessage !== 'string' || resolutionMessage.length > 2000)) {
      return res.status(400).json({ success: false, error: 'Resolution message must be 2,000 characters or fewer.' });
    }

    const report = await EventReport.findById(req.params.id);
    if (!report) {
      return res.status(404).json({ success: false, error: 'Event report not found.' });
    }

    const previousStatus = report.status;
    const adminName = String(req.user?.name || 'VisitExpo Admin').trim();
    const adminId = String(req.user?.id || req.user?._id || '');
    const adminEmail = String(req.user?.email || '');

    if (adminNotes !== undefined) {
      report.adminNotes = adminNotes.trim();
    }

    if (status !== undefined) {
      report.status = status;

      if (status === 'resolved' && previousStatus !== 'resolved') {
        const finalMsg =
          String(resolutionMessage || '').trim() ||
          `Good news! Your reported issue for "${report.eventTitle}" has been fixed and marked as Resolved. Thank you for helping keep VisitExpo accurate.`;

        report.resolvedAt = new Date();
        report.resolvedByName = adminName;
        report.resolutionMessage = finalMsg;
        report.messages.push({
          senderRole: 'admin',
          senderId: adminId,
          senderName: adminName,
          senderEmail: adminEmail,
          text: finalMsg,
          isResolutionNotice: true
        });
        report.unreadByUser = Number(report.unreadByUser || 0) + 1;
        report.unreadByAdmin = 0;
        report.lastMessageAt = new Date();

        await createReportNotification({
          userId: report.userId,
          userEmail: report.userEmail,
          title: `Issue Fixed: ${report.eventTitle}`,
          message: finalMsg,
          reportId: report._id,
          eventTitle: report.eventTitle,
          eventSlug: report.eventSlug,
          status: 'resolved'
        });
      } else if (status === 'reviewing' && previousStatus !== 'reviewing') {
        const reviewMsg =
          String(resolutionMessage || '').trim() ||
          `Our admin team is currently reviewing your reported issue for "${report.eventTitle}". We will update you shortly.`;
        report.messages.push({
          senderRole: 'admin',
          senderId: adminId,
          senderName: adminName,
          senderEmail: adminEmail,
          text: reviewMsg,
          isResolutionNotice: false
        });
        report.unreadByUser = Number(report.unreadByUser || 0) + 1;
        report.lastMessageAt = new Date();
      } else if (status === 'dismissed' && previousStatus !== 'dismissed' && String(resolutionMessage || '').trim()) {
        const dismissMsg = String(resolutionMessage).trim();
        report.messages.push({
          senderRole: 'admin',
          senderId: adminId,
          senderName: adminName,
          senderEmail: adminEmail,
          text: dismissMsg,
          isResolutionNotice: false
        });
        report.unreadByUser = Number(report.unreadByUser || 0) + 1;
        report.lastMessageAt = new Date();
      }
    }

    await report.save();

    return res.status(200).json({ success: true, data: report });
  } catch (error) {
    return next(error);
  }
});

// @desc    Admin sends a direct reply to a reported issue (visible to user in their dashboard)
// @route   POST /api/event-reports/admin/:id/reply
router.post('/admin/:id/reply', protect, requirePermission('event_reports.write'), async (req, res, next) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) {
      return res.status(400).json({ success: false, error: 'Invalid report ID.' });
    }

    const text = String(req.body?.message || req.body?.text || '').trim();
    const nextStatus = req.body?.status;

    if (!text || text.length < 2 || text.length > 2000) {
      return res.status(400).json({ success: false, error: 'Reply message must be between 2 and 2,000 characters.' });
    }

    if (nextStatus !== undefined && !['pending', 'reviewing', 'resolved', 'dismissed'].includes(nextStatus)) {
      return res.status(400).json({ success: false, error: 'Invalid status value.' });
    }

    const report = await EventReport.findById(req.params.id);
    if (!report) {
      return res.status(404).json({ success: false, error: 'Event report not found.' });
    }

    const adminName = String(req.user?.name || 'VisitExpo Admin').trim();
    const adminId = String(req.user?.id || req.user?._id || '');
    const adminEmail = String(req.user?.email || '');
    const isResolving = nextStatus === 'resolved';

    report.messages.push({
      senderRole: 'admin',
      senderId: adminId,
      senderName: adminName,
      senderEmail: adminEmail,
      text,
      isResolutionNotice: isResolving
    });

    if (nextStatus) {
      report.status = nextStatus;
      if (isResolving) {
        report.resolvedAt = new Date();
        report.resolvedByName = adminName;
        report.resolutionMessage = text;
      }
    } else if (report.status === 'pending') {
      report.status = 'reviewing';
    }

    report.unreadByUser = Number(report.unreadByUser || 0) + 1;
    report.unreadByAdmin = 0;
    report.lastMessageAt = new Date();

    await report.save();

    await createReportNotification({
      userId: report.userId,
      userEmail: report.userEmail,
      title: isResolving
        ? `Issue Fixed: ${report.eventTitle}`
        : `Admin Replied on Your Report: ${report.eventTitle}`,
      message: text,
      reportId: report._id,
      eventTitle: report.eventTitle,
      eventSlug: report.eventSlug,
      status: report.status
    });

    return res.status(200).json({
      success: true,
      message: isResolving ? 'Issue marked as resolved and user notified.' : 'Reply sent to user.',
      data: report
    });
  } catch (error) {
    return next(error);
  }
});

// @desc    Admin marks user follow-up replies on a report as read
// @route   PATCH /api/event-reports/admin/:id/read
router.patch('/admin/:id/read', protect, requirePermission('event_reports.read'), async (req, res, next) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) {
      return res.status(400).json({ success: false, error: 'Invalid report ID.' });
    }
    const report = await EventReport.findByIdAndUpdate(
      req.params.id,
      { unreadByAdmin: 0 },
      { new: true }
    );
    if (!report) {
      return res.status(404).json({ success: false, error: 'Event report not found.' });
    }
    return res.status(200).json({ success: true, data: report });
  } catch (error) {
    return next(error);
  }
});

export default router;
