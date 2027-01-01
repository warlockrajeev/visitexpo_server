/**
 * @file auth.js
 * @description JWT authentication and granular Read / Write / Delete RBAC authorization middlewares.
 */

import { verifyAccessToken } from '../utils/jwt.js';
import User from '../models/User.js';

const ADMIN_ROLES = ['super_admin', 'superadmin', 'sub_admin', 'subadmin', 'admin'];

const adminModuleRoutePrefixes = [
  ['/api/admin/dashboard', ['dashboard']],
  ['/api/admin/moderation', ['moderation']],
  ['/api/admin/pending-events', ['moderation']],
  ['/api/admin/pending-organizers', ['moderation']],
  ['/api/admin/pending-claims', ['moderation']],
  ['/api/admin/pending-exhibitors', ['moderation']],
  ['/api/admin/event-history', ['moderation']],
  ['/api/admin/claim-history', ['moderation']],
  ['/api/admin/exhibitor-history', ['moderation']],
  ['/api/admin/organizer-history', ['moderation']],
  ['/api/admin/events', ['events']],
  ['/api/admin/categories', ['categories']],
  ['/api/admin/organizers-directory', ['organizers']],
  ['/api/admin/organizers', ['organizers']],
  ['/api/admin/featured-organizers', ['organizers']],
  ['/api/admin/chat-organizers', ['chat_organizers']],
  ['/api/admin/exhibitors', ['exhibitors']],
  ['/api/admin/visitors', ['visitors']],
  ['/api/admin/attendees', ['attendees']],
  ['/api/admin/users', ['users']],
  ['/api/admin/activity-monitor', ['activity']],
  ['/api/admin/activity', ['activity']],
  ['/api/admin/rapid-users', ['rapid_creation']],
  ['/api/admin/rapid-engagements', ['rapid_creation']],
  ['/api/admin/rapid-create', ['rapid_creation']],
  ['/api/admin/rapid', ['rapid_creation']],
  ['/api/admin/impersonate', ['rapid_creation']],
  ['/api/admin/organizations', ['organizations']],
  ['/api/admin/sponsors', ['sponsors']],
  ['/api/admin/faqs', ['faqs']],
  ['/api/admin/reviews', ['reviews']],
  ['/api/admin/settings', ['settings']],
  ['/api/admin/venue-reports', ['venues']],
  ['/api/admin/venues', ['venues']],
  ['/api/admin/event-reports', ['event_reports']],
  ['/api/admin/email-promotions', ['subscriptions']],
  ['/api/admin/subscriptions', ['subscriptions']],
  ['/api/admin/invoices', ['invoices']],
  ['/api/admin/contacts', ['contacts']],
  ['/api/admin/tickets', ['tickets']],
  ['/api/admin/subadmins', ['subadmins']],
  ['/api/admin/backups', ['backups']],
  ['/api/admin/expo-reports', ['events']],
  ['/api/admin/postponed-events', ['events']],
  ['/api/plans/admin', ['plans']],
  ['/api/events', ['events']],
  ['/api/venues', ['venues']],
  ['/api/explore-venues', ['venues']],
  ['/api/booth-requests', ['contacts']],
  ['/api/event-requests', ['contacts']],
  ['/api/contact', ['contacts']],
  ['/api/banners', ['events']],
  ['/api/activity', ['activity']],
  ['/api/support-tickets', ['tickets']],
  ['/api/tickets', ['tickets']],
  ['/api/follows', ['attendees']],
  ['/api/engagements', ['attendees']],
  ['/api/featured-organizers', ['organizers']],
  ['/api/reviews', ['reviews']],
  ['/api/event-reports', ['event_reports']],
  ['/api/venue-reports', ['venues']],
  ['/api/chat', ['chat_organizers']],
  ['/api/organizer-support', ['chat_organizers']],
  ['/api/orders', ['invoices']],
  ['/api/campaigns', ['subscriptions']],
  ['/api/categories', ['categories']],
  ['/api/faqs', ['faqs']],
  ['/api/exhibitors', ['exhibitors']],
  ['/api/visitors', ['visitors']],
  ['/api/wordpress', ['events']],
  ['/api/plans', ['plans']]
];

/**
 * Resolves the candidate RBAC module IDs for an incoming admin request.
 * Returns null when the route is accessible to any authenticated admin/subadmin
 * (e.g., own notifications, sidebar pending-summary counters, media upload).
 */
const getAdminModulesForRequest = (req) => {
  const path = (req.originalUrl || req.url || '').split('?')[0];

  // Shared authenticated admin utilities (no specific module restriction)
  if (
    path === '/api/admin/pending-summary' ||
    path === '/api/notifications' ||
    path.startsWith('/api/notifications/') ||
    path === '/api/upload' ||
    path.startsWith('/api/upload/')
  ) {
    return null;
  }

  // Moderation & cross-module workflow routes
  if (
    /^\/api\/admin\/events\/[^/]+\/status$/.test(path) ||
    /^\/api\/admin\/events\/bulk-(status|archive)$/.test(path)
  ) {
    return ['moderation', 'events'];
  }

  if (/^\/api\/admin\/organizers\/[^/]+\/status$/.test(path)) {
    return ['moderation', 'organizers'];
  }

  if (
    /^\/api\/admin\/exhibitors\/[^/]+\/status$/.test(path) ||
    (/^\/api\/exhibitors\/[^/]+(?:\/status)?$/.test(path) && ['PUT', 'PATCH'].includes(req.method))
  ) {
    return ['moderation', 'exhibitors'];
  }

  if (/^\/api\/admin\/claims\/[^/]+\/status$/.test(path)) {
    return ['moderation'];
  }

  if (path === '/api/admin/send-notification') {
    return ['moderation', 'organizers', 'exhibitors', 'events', 'contacts', 'tickets'];
  }

  // Single event inspection, editing, WP sync, organizer visibility & deletion
  // Used by BOTH Events Management (/events/[id]) and Moderation Queue (/moderation/events/[id])
  if (
    /^\/api\/admin\/events\/(?!facets$|bulk-)[^/]+$/.test(path) ||
    /^\/api\/admin\/events\/[^/]+\/(?:organizer-visibility|sync-wp)$/.test(path) ||
    (/^\/api\/events\/[^/]+$/.test(path) && ['PUT', 'PATCH', 'DELETE'].includes(req.method))
  ) {
    return ['events', 'moderation'];
  }

  // Rapid creation dummy user deletion also calls DELETE /api/admin/users/:id
  if (/^\/api\/admin\/users\/(?!bulk-delete$)[^/]+$/.test(path) && req.method === 'DELETE') {
    return ['users', 'rapid_creation'];
  }

  const match = adminModuleRoutePrefixes.find(
    ([prefix]) => path === prefix || path.startsWith(`${prefix}/`)
  );
  return match ? match[1] : null;
};

const getCurrentRbacUser = async (req) => {
  if (!req.currentRbacUserPromise) {
    req.currentRbacUserPromise = User.findById(req.user.id)
      .select('role permissions status isSuspended')
      .lean()
      .exec();
  }
  return req.currentRbacUserPromise;
};

export const getRequestPermissionAction = (req) => {
  const path = (req.originalUrl || req.url || '').split('?')[0];
  if (
    ['GET', 'HEAD', 'OPTIONS'].includes(req.method) ||
    (req.method === 'POST' && /\/(?:export|export-data|export-csv)$/.test(path)) ||
    (['PATCH', 'PUT', 'POST'].includes(req.method) && /\/read(?:-all)?$/.test(path))
  ) {
    return 'read';
  }
  if (
    req.method === 'DELETE' ||
    /\/(?:bulk-delete|remove-plan|clear-seed)$/.test(path)
  ) {
    return 'delete';
  }
  return 'write';
};

const isRoleAuthorized = (userRole, roles) =>
  roles.some((role) => {
    if (role === userRole) return true;
    if (
      (role === 'sub_admin' || role === 'subadmin') &&
      (userRole === 'sub_admin' || userRole === 'subadmin')
    ) {
      return true;
    }
    if (
      role === 'admin' &&
      (userRole === 'super_admin' ||
        userRole === 'sub_admin' ||
        userRole === 'subadmin' ||
        userRole === 'admin')
    ) {
      return true;
    }
    return false;
  });

export const hasModuleActionPermission = (permissions, moduleId, action) => {
  const actionAliases = {
    read: ['read', 'view', 'access', 'write', 'edit', 'delete', 'manage'],
    write: ['write', 'edit', 'manage', 'access'],
    delete: ['delete', 'manage', 'access']
  };
  const userPermissions = Array.isArray(permissions) ? permissions : [];
  const allowedActions = actionAliases[action] || [action];
  return (
    userPermissions.includes('*') ||
    allowedActions.some((alias) => userPermissions.includes(`${moduleId}.${alias}`))
  );
};

const liveUserStatusCache = new Map();
const LIVE_USER_STATUS_TTL_MS = 20 * 1000;

export const invalidateLiveUserStatusCache = (userId) => {
  if (userId) liveUserStatusCache.delete(String(userId));
  else liveUserStatusCache.clear();
};

export const protect = async (req, res, next) => {
  let token;

  // 1. Check for token in Authorization Header (Bearer Token)
  if (req.headers.authorization && req.headers.authorization.startsWith('Bearer')) {
    token = req.headers.authorization.split(' ')[1];
  }
  // 2. Check for token in cookies
  else if (req.cookies && req.cookies.token) {
    token = req.cookies.token;
  }

  if (!token) {
    const err = new Error('Access denied. No authentication token provided.');
    err.statusCode = 401;
    return next(err);
  }

  try {
    const decoded = verifyAccessToken(token);
    if (!decoded) {
      const err = new Error('Session expired or invalid token. Please log in again.');
      err.statusCode = 401;
      return next(err);
    }

    // Live check in DB (with 20s micro-cache so 10 parallel page calls don't trigger 10 DB reads)
    const uidKey = String(decoded.id);
    const nowMs = Date.now();
    let liveUser = null;
    const cachedStatus = liveUserStatusCache.get(uidKey);
    if (cachedStatus && nowMs - cachedStatus.ts < LIVE_USER_STATUS_TTL_MS) {
      liveUser = cachedStatus.user;
    } else {
      liveUser = await User.findById(decoded.id)
        .select('status isSuspended suspendReason')
        .lean();
      if (liveUserStatusCache.size >= 1000) {
        const firstKey = liveUserStatusCache.keys().next().value;
        if (firstKey) liveUserStatusCache.delete(firstKey);
      }
      liveUserStatusCache.set(uidKey, { ts: nowMs, user: liveUser });
    }

    if (!liveUser) {
      return res.status(401).json({
        success: false,
        code: 'ACCOUNT_NOT_FOUND',
        error: 'Your account no longer exists. Please log in again.'
      });
    }

    if (liveUser.isSuspended || liveUser.status === 'suspended') {
      return res.status(403).json({
        success: false,
        code: 'ACCOUNT_SUSPENDED',
        error: liveUser.suspendReason
          ? `Your account has been suspended: "${liveUser.suspendReason}". Please contact support@visitexpo.in for assistance.`
          : 'Your account has been suspended by an administrator. Please contact support@visitexpo.in for assistance.'
      });
    }

    req.user = {
      id: decoded.id,
      _id: decoded.id,
      email: decoded.email,
      role: decoded.role,
      adminRole: decoded.adminRole || '',
      permissions: decoded.permissions || [],
      organization: decoded.organization
    };

    next();
  } catch (error) {
    const err = new Error('Authentication failed');
    err.statusCode = 401;
    return next(err);
  }
};

// Role & granular module Read / Write / Delete authorization check
export const authorize = (...roles) => {
  return async (req, res, next) => {
    if (!req.user) {
      const err = new Error('Access denied. Authentication required.');
      err.statusCode = 401;
      return next(err);
    }

    const userRole = req.user.role;
    const isAuthorized = isRoleAuthorized(userRole, roles);

    if (!isAuthorized) {
      const err = new Error(`User role '${req.user?.role || 'anonymous'}' is not authorized to access this resource.`);
      err.statusCode = 403;
      return next(err);
    }

    if (!ADMIN_ROLES.includes(userRole)) {
      return next();
    }

    try {
      const currentUser = await getCurrentRbacUser(req);
      if (!currentUser) {
        const err = new Error('Access denied. User account not found.');
        err.statusCode = 401;
        return next(err);
      }

      if (currentUser.status === 'suspended' || currentUser.isSuspended) {
        const err = new Error('Account Suspended: Your administrative access has been suspended.');
        err.statusCode = 403;
        return next(err);
      }

      if (!isRoleAuthorized(currentUser.role, roles)) {
        const err = new Error(`User role '${currentUser.role || 'anonymous'}' is not authorized to access this resource.`);
        err.statusCode = 403;
        return next(err);
      }

      req.user.role = currentUser.role;
      req.user.permissions = currentUser.permissions || [];

      if (currentUser.role === 'super_admin' || currentUser.role === 'superadmin') return next();
      if (!['sub_admin', 'subadmin', 'admin'].includes(currentUser.role)) return next();

      const candidateModules = getAdminModulesForRequest(req);
      if (!candidateModules || candidateModules.length === 0) {
        return next();
      }

      const action = getRequestPermissionAction(req);
      const allowed = candidateModules.some((modId) =>
        hasModuleActionPermission(currentUser.permissions, modId, action)
      );
      if (allowed) {
        return next();
      }

      const err = new Error(
        `Access forbidden. Missing '${action}' permission for ${candidateModules.map((m) => `'${m}'`).join(' or ')}.`
      );
      err.statusCode = 403;
      return next(err);
    } catch (error) {
      return next(error);
    }
  };
};

// Granular permission check for admin / subadmin operations (accepts one or more candidate permissions)
export const requirePermission = (...rawPermissions) => {
  const permissionsList = rawPermissions.flat().filter(Boolean);

  return async (req, res, next) => {
    if (!req.user) {
      const err = new Error('Access denied. Authentication required.');
      err.statusCode = 401;
      return next(err);
    }

    try {
      const currentUser = await getCurrentRbacUser(req);
      if (!currentUser) {
        const err = new Error('Access denied. User account not found.');
        err.statusCode = 401;
        return next(err);
      }

      if (currentUser.status === 'suspended' || currentUser.isSuspended) {
        const err = new Error('Account Suspended: Your administrative access has been suspended.');
        err.statusCode = 403;
        return next(err);
      }

      req.user.role = currentUser.role;
      req.user.permissions = currentUser.permissions || [];

      // Super admin has full unconstrained access
      if (currentUser.role === 'super_admin' || currentUser.role === 'superadmin') {
        return next();
      }

      if (
        currentUser.role === 'sub_admin' ||
        currentUser.role === 'subadmin' ||
        currentUser.role === 'admin'
      ) {
        const userPerms = Array.isArray(currentUser.permissions) ? currentUser.permissions : [];
        const requestAction = getRequestPermissionAction(req);

        const matched = permissionsList.some((permission) => {
          const separatorIndex = permission.lastIndexOf('.');
          if (separatorIndex < 0) {
            return userPerms.includes('*') || userPerms.includes(permission);
          }
          const moduleId = permission.slice(0, separatorIndex);
          const declaredAction = permission.slice(separatorIndex + 1);
          const effectiveAction =
            declaredAction === 'delete'
              ? 'delete'
              : declaredAction === 'write' || declaredAction === 'edit'
                ? 'write'
                : requestAction;

          return hasModuleActionPermission(userPerms, moduleId, effectiveAction);
        });

        if (matched) {
          return next();
        }
      }

      const err = new Error(
        `Access forbidden. Missing required permission (${getRequestPermissionAction(req)}): ${permissionsList.join(' or ')}`
      );
      err.statusCode = 403;
      return next(err);
    } catch (error) {
      return next(error);
    }
  };
};
