/**
 * @file backupRoutes.js
 * @description Admin endpoints for MongoDB -> Google Drive automated & manual database backups.
 */

import express from 'express';
import { Readable } from 'stream';
import { protect, requirePermission } from '../middlewares/auth.js';
import BackupLog from '../models/BackupLog.js';
import {
  isDriveConfigured,
  isBackupRunning,
  getActiveBackupProgress,
  cleanupStaleRunningBackups,
  getOrCreateBackupConfig,
  testDriveConnection,
  runBackup,
  deleteDriveFile,
  fetchDriveFileResponse,
  getNextScheduleSummary,
  checkAndRunScheduledBackups
} from '../services/BackupService.js';

const router = express.Router();

// @desc    cPanel Cron endpoint to reliably trigger scheduled daily/weekly backups on shared hosting
// @route   GET /api/admin/backups/cron-tick?key=SECRET
router.get('/cron-tick', async (req, res) => {
  try {
    const configuredSecret = String(process.env.BACKUP_CRON_SECRET || '').trim();
    const providedKey = String(req.query.key || '').trim();
    if (!configuredSecret || providedKey !== configuredSecret) {
      return res.status(403).json({ success: false, error: 'Invalid or missing cron key.' });
    }

    // Fire-and-forget so cPanel curl/HTTP never times out on large exports
    checkAndRunScheduledBackups('cpanel_cron').catch((err) => {
      console.error('[BackupCron] Background cron error:', err.message);
    });
    return res.status(202).json({
      success: true,
      started: true,
      timestamp: new Date().toISOString(),
      message: 'Scheduled backup check triggered in background.'
    });
  } catch (error) {
    return res.status(500).json({ success: false, error: error.message });
  }
});

// All remaining routes require admin authentication + backups RBAC permissions
router.use(protect);

// @desc    Get backup system status, config, KPI stats, and cPanel cron URL
// @route   GET /api/admin/backups/status
router.get('/status', requirePermission('backups.read'), async (req, res, next) => {
  try {
    await cleanupStaleRunningBackups();
    const [config, totalCompleted, totalFailed, activeLogsAgg, latestCompleted] = await Promise.all([
      getOrCreateBackupConfig(),
      BackupLog.countDocuments({ status: 'completed' }),
      BackupLog.countDocuments({ status: 'failed' }),
      BackupLog.aggregate([
        { $match: { status: 'completed', deletedFromDrive: { $ne: true } } },
        {
          $group: {
            _id: null,
            activeCount: { $sum: 1 },
            totalBytes: { $sum: { $ifNull: ['$sizeBytes', 0] } }
          }
        }
      ]),
      BackupLog.findOne({ status: 'completed' }).sort({ createdAt: -1 }).lean()
    ]);

    const activeSummary = activeLogsAgg[0] || { activeCount: 0, totalBytes: 0 };
    const serverUrl = (process.env.SERVER_URL || 'https://api.visitexpo.in').replace(/\/+$/, '');
    const cronSecret = String(process.env.BACKUP_CRON_SECRET || '').trim();
    const folderId = String(process.env.GOOGLE_DRIVE_FOLDER_ID || '').trim();

    return res.status(200).json({
      success: true,
      data: {
        driveConfigured: isDriveConfigured(),
        folderId,
        folderUrl: folderId ? `https://drive.google.com/drive/folders/${folderId}` : '',
        isRunning: isBackupRunning(),
        progress: getActiveBackupProgress(),
        config,
        scheduleSummary: getNextScheduleSummary(config),
        stats: {
          totalCompleted,
          totalFailed,
          activeInDrive: activeSummary.activeCount,
          totalBytesInDrive: activeSummary.totalBytes,
          latestBackup: latestCompleted || null
        },
        cronEndpoint: cronSecret ? `${serverUrl}/api/admin/backups/cron-tick?key=${cronSecret}` : ''
      }
    });
  } catch (error) {
    return next(error);
  }
});

// @desc    Test live Google Drive OAuth & folder connectivity
// @route   POST /api/admin/backups/test-connection
router.post('/test-connection', requirePermission('backups.read'), async (req, res) => {
  try {
    const result = await testDriveConnection();
    return res.status(200).json({ success: true, data: result });
  } catch (error) {
    return res.status(400).json({ success: false, error: error.message });
  }
});

// @desc    Update automated daily/weekly schedule & retention settings
// @route   PUT /api/admin/backups/config
router.put('/config', requirePermission('backups.write'), async (req, res, next) => {
  try {
    const config = await getOrCreateBackupConfig();
    const {
      enabled,
      dailyEnabled,
      dailyHourIST,
      weeklyEnabled,
      weeklyDayOfWeek,
      weeklyHourIST,
      dailyRetentionCount,
      weeklyRetentionCount,
      manualRetentionCount,
      includeActivityLogs
    } = req.body || {};

    if (typeof enabled === 'boolean') config.enabled = enabled;
    if (typeof dailyEnabled === 'boolean') config.dailyEnabled = dailyEnabled;
    if (dailyHourIST !== undefined) config.dailyHourIST = Math.max(0, Math.min(23, Number(dailyHourIST)));
    if (typeof weeklyEnabled === 'boolean') config.weeklyEnabled = weeklyEnabled;
    if (weeklyDayOfWeek !== undefined) config.weeklyDayOfWeek = Math.max(0, Math.min(6, Number(weeklyDayOfWeek)));
    if (weeklyHourIST !== undefined) config.weeklyHourIST = Math.max(0, Math.min(23, Number(weeklyHourIST)));
    if (dailyRetentionCount !== undefined) config.dailyRetentionCount = Math.max(1, Math.min(60, Number(dailyRetentionCount)));
    if (weeklyRetentionCount !== undefined) config.weeklyRetentionCount = Math.max(1, Math.min(52, Number(weeklyRetentionCount)));
    if (manualRetentionCount !== undefined) config.manualRetentionCount = Math.max(0, Math.min(100, Number(manualRetentionCount)));
    if (typeof includeActivityLogs === 'boolean') config.includeActivityLogs = includeActivityLogs;

    config.updatedBy = {
      name: String(req.user?.name || 'Admin'),
      email: String(req.user?.email || '')
    };

    await config.save();

    return res.status(200).json({
      success: true,
      message: 'Backup schedule configuration saved.',
      data: {
        config,
        scheduleSummary: getNextScheduleSummary(config)
      }
    });
  } catch (error) {
    return next(error);
  }
});

// @desc    Trigger an immediate manual (or daily/weekly) backup to Google Drive (runs asynchronously)
// @route   POST /api/admin/backups/run
router.post('/run', requirePermission('backups.write'), async (req, res) => {
  try {
    if (!isDriveConfigured()) {
      return res.status(400).json({ success: false, error: 'Google Drive credentials are not configured.' });
    }
    if (isBackupRunning()) {
      return res.status(409).json({ success: false, error: 'A database backup is already in progress.' });
    }

    const requestedType = ['manual', 'daily', 'weekly'].includes(req.body?.type) ? req.body.type : 'manual';
    const triggeredBy = {
      id: String(req.user?.id || req.user?._id || ''),
      name: String(req.user?.name || 'Super Admin'),
      email: String(req.user?.email || '')
    };

    // Start asynchronously so long MongoDB Atlas exports never hit browser/LiteSpeed HTTP timeouts
    runBackup({
      type: requestedType,
      triggerSource: 'admin_ui',
      triggeredBy
    }).catch((err) => {
      console.error('[Backup] Background manual backup failed:', err.message);
    });

    return res.status(202).json({
      success: true,
      started: true,
      message: 'Database backup started in background. Progress will update automatically.'
    });
  } catch (error) {
    return res.status(500).json({ success: false, error: error.message || 'Database backup failed to start.' });
  }
});

// @desc    List backup history logs
// @route   GET /api/admin/backups/history
router.get('/history', requirePermission('backups.read'), async (req, res, next) => {
  try {
    await cleanupStaleRunningBackups();
    const type = String(req.query.type || 'all').toLowerCase();
    const limit = Math.min(100, Math.max(1, Number(req.query.limit || 50)));
    const filter = {};
    if (['manual', 'daily', 'weekly'].includes(type)) {
      filter.type = type;
    }

    const logs = await BackupLog.find(filter).sort({ createdAt: -1 }).limit(limit).lean();
    return res.status(200).json({ success: true, data: logs });
  } catch (error) {
    return next(error);
  }
});

// @desc    Download a backup archive directly from Google Drive
// @route   GET /api/admin/backups/history/:id/download
router.get('/history/:id/download', requirePermission('backups.read'), async (req, res, next) => {
  try {
    const log = await BackupLog.findById(req.params.id).lean();
    if (!log) {
      return res.status(404).json({ success: false, error: 'Backup record not found.' });
    }
    if (!log.driveFileId || log.deletedFromDrive) {
      return res.status(404).json({ success: false, error: 'Backup file is no longer stored in Google Drive.' });
    }

    const driveRes = await fetchDriveFileResponse(log.driveFileId);
    res.setHeader('Content-Type', 'application/gzip');
    res.setHeader('Content-Disposition', `attachment; filename="${log.fileName || 'visitexpo-backup.json.gz'}"`);

    if (driveRes.body) {
      Readable.fromWeb(driveRes.body).pipe(res);
    } else {
      const buf = Buffer.from(await driveRes.arrayBuffer());
      res.send(buf);
    }
  } catch (error) {
    return next(error);
  }
});

// @desc    Delete a backup from Google Drive and remove its history log
// @route   DELETE /api/admin/backups/history/:id
router.delete('/history/:id', requirePermission('backups.delete'), async (req, res, next) => {
  try {
    const log = await BackupLog.findById(req.params.id);
    if (!log) {
      return res.status(404).json({ success: false, error: 'Backup record not found.' });
    }

    if (log.driveFileId && !log.deletedFromDrive) {
      await deleteDriveFile(log.driveFileId);
    }

    await BackupLog.findByIdAndDelete(req.params.id);
    return res.status(200).json({
      success: true,
      message: 'Backup deleted from Google Drive and history.'
    });
  } catch (error) {
    return next(error);
  }
});

export default router;
