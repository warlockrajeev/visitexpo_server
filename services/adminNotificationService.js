/**
 * @file adminNotificationService.js
 * @description Real-time Push + In-App Notification dispatcher for VisitExpo Admin & Subadmin users.
 *
 * Delivers every incoming report or request through 3 channels simultaneously:
 * 1. MongoDB Notification collection (persistent Admin Notification Center bell)
 * 2. Real-time Server-Sent Events (SSE) stream to all open Admin Panel tabs (<100ms instant native desktop push + live toast)
 * 3. OneSignal Web Push & Expo Mobile Push (delivers push alerts even when Admin browser tabs are closed)
 */

import Notification from '../models/Notification.js';
import User from '../models/User.js';
import { sendOneSignalPush } from './oneSignalService.js';

const ADMIN_ROLES = ['super_admin', 'sub_admin', 'admin'];
const ADMIN_URL = (process.env.ADMIN_URL || 'https://visitexpo-admin.vercel.app').replace(/\/+$/, '');

// Active SSE connections keyed by admin userId -> Set<Express.Response>
const sseClientsByUser = new Map();

/**
 * Register a live SSE response stream for an authenticated admin user.
 * @param {String} userId
 * @param {Object} res Express response
 * @returns {Function} cleanup callback
 */
export function registerAdminSseClient(userId, res) {
  const key = String(userId);
  if (!sseClientsByUser.has(key)) {
    sseClientsByUser.set(key, new Set());
  }
  sseClientsByUser.get(key).add(res);

  return () => {
    const bucket = sseClientsByUser.get(key);
    if (!bucket) return;
    bucket.delete(res);
    if (bucket.size === 0) {
      sseClientsByUser.delete(key);
    }
  };
}

/**
 * Push a JSON event to a specific connected admin user over SSE.
 */
function emitSseToUser(userId, eventName, payload) {
  const bucket = sseClientsByUser.get(String(userId));
  if (!bucket || bucket.size === 0) return;

  const serialized = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
  for (const res of bucket) {
    try {
      res.write(serialized);
    } catch (_) {
      bucket.delete(res);
    }
  }
}

/**
 * Checks whether an admin user has RBAC access to a given permission string.
 */
function adminHasPermission(adminDoc, permission) {
  if (!adminDoc) return false;
  const role = String(adminDoc.role || '').toLowerCase();
  if (role === 'super_admin' || role === 'admin') return true;
  if (!permission) return true;
  const perms = Array.isArray(adminDoc.permissions) ? adminDoc.permissions : [];
  return perms.includes('*') || perms.includes(permission);
}

/**
 * Broadcasts an urgent/actionable notification to all eligible Admin & Subadmin accounts.
 * Always non-blocking safe — never throws into caller routes.
 *
 * @param {Object} params
 * @param {String} params.title - Short notification title (e.g. "New Event Issue Report")
 * @param {String} params.message - Human-readable details with requester & item name
 * @param {String} [params.category='request'] - 'report' | 'approval' | 'request' | 'support'
 * @param {String} [params.subType='general'] - Specific trigger key (e.g. 'event_report', 'venue_report', 'event_claim', 'visitor_pass', 'booth_request')
 * @param {String} [params.priority='normal'] - 'urgent' | 'high' | 'normal'
 * @param {String} [params.url='/'] - Admin Panel route path to navigate on click (e.g. '/event-reports', '/moderation')
 * @param {String} [params.permission=null] - Optional RBAC permission required for subadmins
 * @param {Object} [params.metadata={}] - Extra structured info (eventTitle, requesterName, requesterEmail, entityId, etc.)
 * @param {String} [params.targetUserId=null] - Optional single admin userId (used by Test Push)
 */
export async function notifyAdmins({
  title,
  message,
  category = 'request',
  subType = 'general',
  priority = 'normal',
  url = '/',
  permission = null,
  metadata = {},
  targetUserId = null
} = {}) {
  try {
    if (!title || !message) return { success: false, notifiedCount: 0 };

    const adminQuery = targetUserId
      ? { _id: targetUserId, role: { $in: ADMIN_ROLES } }
      : { role: { $in: ADMIN_ROLES }, status: { $ne: 'suspended' } };

    const admins = await User.find(adminQuery)
      .select('_id name email role permissions')
      .lean();

    const eligibleAdmins = admins.filter((adm) => adminHasPermission(adm, permission));
    if (eligibleAdmins.length === 0) {
      return { success: true, notifiedCount: 0 };
    }

    const safePath = url && String(url).startsWith('/') ? String(url) : `/${String(url || '')}`;
    const fullAdminUrl = `${ADMIN_URL}${safePath}`;
    const notifMetadata = {
      ...metadata,
      audience: 'admin',
      category,
      subType,
      priority,
      url: safePath,
      href: safePath,
      fullUrl: fullAdminUrl
    };

    // 1. Persist in MongoDB for each eligible admin so their bell history & unread badges stay accurate
    const docsToInsert = eligibleAdmins.map((adm) => ({
      user: adm._id,
      title: String(title).slice(0, 160),
      message: String(message).slice(0, 500),
      type: 'push',
      isRead: false,
      metadata: notifMetadata
    }));

    const insertedDocs = await Notification.insertMany(docsToInsert, { ordered: false });

    // 2. Emit instant SSE push to every open Admin Panel browser tab
    insertedDocs.forEach((doc) => {
      const plain = typeof doc.toObject === 'function' ? doc.toObject() : doc;
      emitSseToUser(plain.user, 'admin_notification', plain);
    });

    // 3. Dispatch OneSignal Web Push & Expo Mobile Push in background (non-blocking)
    Promise.allSettled(
      eligibleAdmins.map((adm) =>
        sendOneSignalPush({
          externalId: String(adm._id),
          title: String(title).slice(0, 120),
          message: String(message).slice(0, 260),
          url: fullAdminUrl,
          data: {
            audience: 'admin',
            category,
            subType,
            priority,
            path: safePath,
            ...metadata
          }
        })
      )
    ).catch((err) => {
      console.warn('[AdminNotification] OneSignal/Expo dispatch warning:', err.message);
    });

    return {
      success: true,
      notifiedCount: insertedDocs.length,
      notifications: insertedDocs
    };
  } catch (err) {
    console.warn('[AdminNotification] Failed to dispatch admin notification:', err.message);
    return { success: false, error: err.message, notifiedCount: 0 };
  }
}

/**
 * Convenience fire-and-forget wrapper so route handlers never block or fail on push delivery.
 */
export function triggerAdminNotification(params) {
  notifyAdmins(params).catch((err) => {
    console.warn('[AdminNotification] Async trigger error:', err.message);
  });
}

export function getActiveAdminStreamCount() {
  let count = 0;
  for (const bucket of sseClientsByUser.values()) {
    count += bucket.size;
  }
  return count;
}
