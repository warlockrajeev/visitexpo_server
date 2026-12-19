/**
 * @file notificationRoutes.js
 * @description In-app and OneSignal Push notification management endpoints.
 */

import express from 'express';
import Notification from '../models/Notification.js';
import User from '../models/User.js';
import { protect, authorize } from '../middlewares/auth.js';
import { verifyAccessToken } from '../utils/jwt.js';
import { hasGrowthPushAccess, sendOneSignalPush } from '../services/oneSignalService.js';
import { registerAdminSseClient, notifyAdmins } from '../services/adminNotificationService.js';

const router = express.Router();

const ONESIGNAL_APP_ID = process.env.ONESIGNAL_APP_ID || '8d4b76bc-4946-409f-ab83-ff904d60c12e';
const ONESIGNAL_SAFARI_WEB_ID = process.env.ONESIGNAL_SAFARI_WEB_ID || 'web.onesignal.auto.37a647a2-1bdc-46a8-a505-4f4cc6400a46';

// =========================================================================
// ADMIN REAL-TIME PUSH & NOTIFICATION CENTER ENDPOINTS
// =========================================================================

// @desc    Real-time Server-Sent Events (SSE) push stream for Admin Panel
// @route   GET /api/notifications/admin/stream
router.get('/admin/stream', async (req, res) => {
  try {
    let token = null;
    if (req.headers.authorization && req.headers.authorization.startsWith('Bearer ')) {
      token = req.headers.authorization.split(' ')[1];
    } else if (req.query?.token) {
      token = String(req.query.token).trim();
    }

    if (!token) {
      return res.status(401).json({ success: false, message: 'Authentication token required.' });
    }

    const decoded = verifyAccessToken(token);
    const role = String(decoded?.role || '').toLowerCase();
    if (!decoded?.id || !['super_admin', 'sub_admin', 'admin'].includes(role)) {
      return res.status(403).json({ success: false, message: 'Admin access required.' });
    }

    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    if (typeof res.flushHeaders === 'function') {
      res.flushHeaders();
    }

    res.write(`event: connected\ndata: ${JSON.stringify({ connected: true, userId: String(decoded.id), timestamp: new Date().toISOString() })}\n\n`);

    const unregister = registerAdminSseClient(decoded.id, res);
    const heartbeat = setInterval(() => {
      try {
        res.write(`: heartbeat ${Date.now()}\n\n`);
      } catch (_) {
        clearInterval(heartbeat);
        unregister();
      }
    }, 25000);

    req.on('close', () => {
      clearInterval(heartbeat);
      unregister();
    });
  } catch (error) {
    if (!res.headersSent) {
      res.status(500).json({ success: false, message: 'Could not initialize notification stream.' });
    }
  }
});

// @desc    Get Admin Panel notifications with category counts
// @route   GET /api/notifications/admin
router.get('/admin', protect, authorize('super_admin', 'sub_admin', 'admin'), async (req, res, next) => {
  try {
    const userId = req.user._id || req.user.id;
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.min(50, Math.max(5, parseInt(req.query.limit, 10) || 25));
    const skip = (page - 1) * limit;
    const category = String(req.query.category || 'all').toLowerCase().trim();
    const unreadOnly = String(req.query.unreadOnly || '').toLowerCase() === 'true';

    const query = { user: userId };
    if (unreadOnly) query.isRead = false;
    if (category && category !== 'all') {
      query['metadata.category'] = category;
    }

    const [notifications, total, unreadCount, categoryAgg] = await Promise.all([
      Notification.find(query).sort({ createdAt: -1 }).skip(skip).limit(limit).lean(),
      Notification.countDocuments(query),
      Notification.countDocuments({ user: userId, isRead: false }),
      Notification.aggregate([
        { $match: { user: userId, isRead: false } },
        {
          $group: {
            _id: { $ifNull: ['$metadata.category', 'request'] },
            count: { $sum: 1 }
          }
        }
      ])
    ]);

    const categoryCounts = {
      all: unreadCount,
      report: 0,
      approval: 0,
      request: 0,
      support: 0
    };
    categoryAgg.forEach((entry) => {
      const key = String(entry._id || '').toLowerCase();
      if (Object.prototype.hasOwnProperty.call(categoryCounts, key)) {
        categoryCounts[key] = entry.count;
      }
    });

    res.status(200).json({
      success: true,
      data: {
        notifications,
        total,
        unreadCount,
        categoryCounts,
        page,
        pages: Math.ceil(total / limit),
        externalId: String(userId),
        appId: ONESIGNAL_APP_ID,
        safariWebId: ONESIGNAL_SAFARI_WEB_ID
      }
    });
  } catch (error) {
    next(error);
  }
});

// @desc    Send live test push notification to logged-in Admin
// @route   POST /api/notifications/admin/test-push
router.post('/admin/test-push', protect, authorize('super_admin', 'sub_admin', 'admin'), async (req, res, next) => {
  try {
    const userId = req.user._id || req.user.id;
    const result = await notifyAdmins({
      targetUserId: userId,
      title: 'VisitAdmin Push Alerts Active',
      message: 'Live push notifications are working! You will be alerted immediately when new reports, claims, pass requests, or support queries arrive.',
      category: 'report',
      subType: 'test_push',
      priority: 'high',
      url: '/moderation',
      metadata: {
        isTest: true,
        triggeredBy: req.user.email || req.user.name || 'Admin',
        timestamp: new Date().toISOString()
      }
    });

    res.status(200).json({
      success: true,
      message: 'Test push notification dispatched to your Admin account.',
      notification: result.notifications?.[0] || null
    });
  } catch (error) {
    next(error);
  }
});

// @desc    Get user's notifications and unread count
// @route   GET /api/notifications
router.get('/', protect, async (req, res, next) => {
  try {
    const userId = req.user._id || req.user.id;
    const page = parseInt(req.query.page, 10) || 1;
    const limit = parseInt(req.query.limit, 10) || 15;
    const skip = (page - 1) * limit;

    const [notifications, total, unreadCount, hasGrowth] = await Promise.all([
      Notification.find({ user: userId })
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit),
      Notification.countDocuments({ user: userId }),
      Notification.countDocuments({ user: userId, isRead: false }),
      hasGrowthPushAccess(req.user)
    ]);

    res.status(200).json({
      success: true,
      data: {
        notifications,
        total,
        unreadCount,
        page,
        pages: Math.ceil(total / limit),
        hasGrowthPlan: hasGrowth,
        canReceivePush: hasGrowth
      }
    });
  } catch (error) {
    next(error);
  }
});

// @desc    Get push notification status and configuration for current user
// @route   GET /api/notifications/status
router.get('/status', protect, async (req, res, next) => {
  try {
    const userId = req.user._id || req.user.id;
    const [hasGrowth, userDoc] = await Promise.all([
      hasGrowthPushAccess(req.user),
      User.findById(userId)
    ]);

    const basePlan = (userDoc?.plan || req.user.plan || 'free').toLowerCase();
    const canTakeGrowth = basePlan === 'starter' || basePlan === 'enterprise';

    res.status(200).json({
      success: true,
      data: {
        hasGrowthPlan: hasGrowth,
        canReceivePush: hasGrowth,
        basePlan,
        canTakeGrowth,
        role: userDoc?.role || req.user.role,
        plan: userDoc?.plan || req.user.plan || 'free',
        externalId: String(userId),
        appId: ONESIGNAL_APP_ID,
        safariWebId: ONESIGNAL_SAFARI_WEB_ID,
        registeredDevicesCount: Array.isArray(userDoc?.expoPushTokens) ? userDoc.expoPushTokens.length : 0
      }
    });
  } catch (error) {
    next(error);
  }
});

// @desc    Register a mobile device Expo push token for the logged-in user
// @route   POST /api/notifications/register-device
router.post('/register-device', protect, async (req, res, next) => {
  try {
    const userId = req.user._id || req.user.id;
    const token = String(req.body?.token || '').trim();
    const platform = String(req.body?.platform || 'unknown').trim().slice(0, 32);
    const deviceName = String(req.body?.deviceName || '').trim().slice(0, 120);

    if (!token || !/^(ExponentPushToken|ExpoPushToken)\[[^\]]+\]$/.test(token)) {
      return res.status(400).json({
        success: false,
        message: 'Valid Expo push token is required.'
      });
    }

    // Remove this token from any previous account on the same device
    await User.updateMany(
      { _id: { $ne: userId }, 'expoPushTokens.token': token },
      { $pull: { expoPushTokens: { token } } }
    );

    const userDoc = await User.findById(userId);
    if (!userDoc) {
      return res.status(404).json({ success: false, message: 'User not found' });
    }

    const existing = Array.isArray(userDoc.expoPushTokens) ? userDoc.expoPushTokens : [];
    const filtered = existing.filter((item) => item.token !== token);
    filtered.push({
      token,
      platform,
      deviceName,
      updatedAt: new Date()
    });
    // Keep at most 10 most recent devices per user
    userDoc.expoPushTokens = filtered.slice(-10);
    await userDoc.save();

    res.status(200).json({
      success: true,
      message: 'Mobile push notification device registered successfully.',
      registeredDevicesCount: userDoc.expoPushTokens.length
    });
  } catch (error) {
    next(error);
  }
});

// @desc    Unregister a mobile device Expo push token (e.g., on sign-out)
// @route   DELETE /api/notifications/register-device
router.delete('/register-device', protect, async (req, res, next) => {
  try {
    const userId = req.user._id || req.user.id;
    const token = String(req.body?.token || req.query?.token || '').trim();
    if (!token) {
      return res.status(400).json({ success: false, message: 'Push token is required.' });
    }

    await User.updateOne(
      { _id: userId },
      { $pull: { expoPushTokens: { token } } }
    );

    res.status(200).json({
      success: true,
      message: 'Mobile push notification device unregistered.'
    });
  } catch (error) {
    next(error);
  }
});

// @desc    Mark single notification as read
// @route   PATCH /api/notifications/:id/read
router.patch('/:id/read', protect, async (req, res, next) => {
  try {
    const userId = req.user._id || req.user.id;
    const notification = await Notification.findOneAndUpdate(
      { _id: req.params.id, user: userId },
      { isRead: true },
      { new: true }
    );

    if (!notification) {
      return res.status(404).json({ success: false, message: 'Notification not found' });
    }

    res.status(200).json({
      success: true,
      data: notification
    });
  } catch (error) {
    next(error);
  }
});

// @desc    Mark all notifications as read
// @route   PATCH /api/notifications/read-all
router.patch('/read-all', protect, async (req, res, next) => {
  try {
    const userId = req.user._id || req.user.id;
    await Notification.updateMany(
      { user: userId, isRead: false },
      { isRead: true }
    );

    res.status(200).json({
      success: true,
      message: 'All notifications marked as read'
    });
  } catch (error) {
    next(error);
  }
});

// @desc    Clear all notifications for the user
// @route   DELETE /api/notifications/clear-all
router.delete('/clear-all', protect, async (req, res, next) => {
  try {
    const userId = req.user._id || req.user.id;
    await Notification.deleteMany({ user: userId });

    res.status(200).json({
      success: true,
      message: 'All notifications cleared successfully'
    });
  } catch (error) {
    next(error);
  }
});

// @desc    Clear all notifications for the user (alias)
// @route   DELETE /api/notifications
router.delete('/', protect, async (req, res, next) => {
  try {
    const userId = req.user._id || req.user.id;
    await Notification.deleteMany({ user: userId });

    res.status(200).json({
      success: true,
      message: 'All notifications cleared successfully'
    });
  } catch (error) {
    next(error);
  }
});

// @desc    Delete single notification
// @route   DELETE /api/notifications/:id
router.delete('/:id', protect, async (req, res, next) => {
  try {
    const userId = req.user._id || req.user.id;
    await Notification.findOneAndDelete({ _id: req.params.id, user: userId });

    res.status(200).json({
      success: true,
      message: 'Notification removed successfully'
    });
  } catch (error) {
    next(error);
  }
});

// @desc    Send test push notification to Growth plan organizer
// @route   POST /api/notifications/test-push
router.post('/test-push', protect, async (req, res, next) => {
  try {
    const userId = req.user._id || req.user.id;

    // Strictly verify Growth plan using DB resolution
    const hasGrowth = await hasGrowthPushAccess(req.user);
    if (!hasGrowth) {
      const userDoc = await User.findById(userId);
      const basePlan = (userDoc?.plan || req.user.plan || 'free').toLowerCase();
      const canTakeGrowth = basePlan === 'starter' || basePlan === 'enterprise';
      return res.status(403).json({
        success: false,
        message: canTakeGrowth
          ? 'Push notifications are powered exclusively by the Growth Plan add-on. Add the Growth Plan to your organizer account to enable instant push notifications.'
          : 'Push notifications are powered by the Growth Plan add-on (available for Starter and Enterprise organizers). Free Plan accounts must upgrade to Starter or Enterprise first.',
        requiresGrowth: true,
        canTakeGrowth,
        currentPlan: basePlan
      });
    }

    const title = 'VisitExpo Web Push Test';
    const message = 'OneSignal Web Push is working! You will receive instant alerts for visitors, leads, follows, and interested delegates.';
    const clientUrl = req.headers.origin || process.env.CLIENT_URL || 'https://client.visitexpo.in';

    const pushResult = await sendOneSignalPush({
      externalId: userId,
      title,
      message,
      url: `${clientUrl}/dashboard`,
      data: {
        type: 'test',
        timestamp: new Date().toISOString()
      }
    });

    // Create notification in DB
    const notifDoc = await Notification.create({
      user: userId,
      title,
      message,
      type: 'push',
      metadata: {
        eventType: 'test',
        url: `${clientUrl}/dashboard`,
        pushResult
      }
    });

    res.status(200).json({
      success: true,
      message: 'Test push notification dispatched successfully via OneSignal',
      notification: notifDoc,
      pushResult
    });
  } catch (error) {
    next(error);
  }
});

export default router;
