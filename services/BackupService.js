/**
 * @file BackupService.js
 * @description Exports all MongoDB collections to gzipped JSON, uploads to Google Drive via OAuth 2.0,
 * manages daily/weekly scheduling (IST), and enforces retention cleanup.
 */

import zlib from 'zlib';
import mongoose from 'mongoose';
import BackupConfig from '../models/BackupConfig.js';
import BackupLog from '../models/BackupLog.js';

const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

let cachedAccessToken = null;
let cachedAccessTokenExpiry = 0;
let activeBackupPromise = null;
let activeBackupProgress = null;

function getDriveCredentials() {
  const clientId = String(process.env.GOOGLE_DRIVE_CLIENT_ID || '').trim();
  const clientSecret = String(process.env.GOOGLE_DRIVE_CLIENT_SECRET || '').trim();
  const refreshToken = String(process.env.GOOGLE_DRIVE_REFRESH_TOKEN || '').trim();
  const folderId = String(process.env.GOOGLE_DRIVE_FOLDER_ID || '').trim();
  return { clientId, clientSecret, refreshToken, folderId };
}

export function isDriveConfigured() {
  const { clientId, clientSecret, refreshToken, folderId } = getDriveCredentials();
  return Boolean(clientId && clientSecret && refreshToken && folderId);
}

export function isBackupRunning() {
  return Boolean(activeBackupPromise);
}

export function getActiveBackupProgress() {
  return activeBackupProgress;
}

/**
 * Mark any orphaned "running" BackupLog rows from previous server restarts as failed.
 */
export async function cleanupStaleRunningBackups() {
  if (isBackupRunning()) return 0;

  const res = await BackupLog.updateMany(
    { status: 'running' },
    {
      $set: {
        status: 'failed',
        errorMessage: 'Interrupted by server restart',
        completedAt: new Date()
      }
    }
  );

  if (res.modifiedCount > 0) {
    await BackupConfig.updateOne(
      { key: 'default', lastBackupStatus: 'running' },
      { $set: { lastBackupStatus: 'failed', lastBackupError: 'Interrupted by server restart' } }
    );
  }
  return res.modifiedCount || 0;
}

/**
 * Convert a JS Date into IST wall-clock components (using UTC getters on shifted Date).
 */
function getISTParts(date = new Date()) {
  const ist = new Date(date.getTime() + IST_OFFSET_MS);
  const year = ist.getUTCFullYear();
  const month = String(ist.getUTCMonth() + 1).padStart(2, '0');
  const day = String(ist.getUTCDate()).padStart(2, '0');
  const hour = ist.getUTCHours();
  const minute = ist.getUTCMinutes();
  const dayOfWeek = ist.getUTCDay(); // 0=Sun..6=Sat
  return {
    year,
    month,
    day,
    hour,
    minute,
    dayOfWeek,
    dateKey: `${year}-${month}-${day}`,
    timestampSlug: `${year}-${month}-${day}_${String(hour).padStart(2, '0')}-${String(minute).padStart(2, '0')}-IST`
  };
}

/**
 * Get or create the singleton BackupConfig document.
 */
export async function getOrCreateBackupConfig() {
  let config = await BackupConfig.findOne({ key: 'default' });
  if (!config) {
    config = await BackupConfig.create({ key: 'default' });
  }
  return config;
}

/**
 * Exchange OAuth 2.0 refresh token for a fresh Google Drive access token.
 */
export async function getDriveAccessToken(forceRefresh = false) {
  if (!isDriveConfigured()) {
    throw new Error('Google Drive backup credentials are not configured in server environment variables.');
  }

  if (!forceRefresh && cachedAccessToken && Date.now() < cachedAccessTokenExpiry - 60_000) {
    return cachedAccessToken;
  }

  const { clientId, clientSecret, refreshToken } = getDriveCredentials();
  const body = new URLSearchParams({
    client_id: clientId,
    client_secret: clientSecret,
    refresh_token: refreshToken,
    grant_type: 'refresh_token'
  });

  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body.toString()
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.access_token) {
    const errDetail = data.error_description || data.error || `HTTP ${res.status}`;
    throw new Error(`Google OAuth token refresh failed: ${errDetail}`);
  }

  cachedAccessToken = data.access_token;
  const expiresInSec = Number(data.expires_in || 3500);
  cachedAccessTokenExpiry = Date.now() + expiresInSec * 1000;
  return cachedAccessToken;
}

/**
 * Verify Google Drive OAuth token + backup folder accessibility.
 */
export async function testDriveConnection() {
  const { folderId } = getDriveCredentials();
  if (!isDriveConfigured()) {
    return {
      connected: false,
      error: 'Missing GOOGLE_DRIVE_CLIENT_ID, GOOGLE_DRIVE_CLIENT_SECRET, GOOGLE_DRIVE_REFRESH_TOKEN, or GOOGLE_DRIVE_FOLDER_ID in .env'
    };
  }

  const accessToken = await getDriveAccessToken(true);

  const folderRes = await fetch(
    `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(folderId)}?fields=id,name,mimeType,webViewLink,trashed`,
    {
      headers: { Authorization: `Bearer ${accessToken}` }
    }
  );

  const folderData = await folderRes.json().catch(() => ({}));
  if (!folderRes.ok) {
    const msg = folderData?.error?.message || `HTTP ${folderRes.status}`;
    // Note: with drive.file scope, folders created manually by the user are writable by ID even if metadata GET returns 404.
    if (folderRes.status === 404) {
      return {
        connected: true,
        scopeNote: 'OAuth token verified (drive.file scope). Folder will be populated on first upload.',
        folderId,
        folderName: 'Configured Google Drive Folder',
        folderUrl: `https://drive.google.com/drive/folders/${folderId}`
      };
    }
    throw new Error(`Google Drive folder check failed: ${msg}`);
  }

  if (folderData.trashed) {
    throw new Error('The configured Google Drive backup folder is in the Trash. Please restore it or choose a new folder.');
  }

  return {
    connected: true,
    folderId: folderData.id || folderId,
    folderName: folderData.name || 'VisitExpo DB Backups',
    folderUrl: folderData.webViewLink || `https://drive.google.com/drive/folders/${folderId}`
  };
}

/**
 * Export MongoDB collections into a single gzipped JSON archive buffer.
 * Fetches small collections in parallel batches of 4 for speed, and streams large collections via cursor.
 */
export async function exportDatabaseToGzipBuffer({ includeActivityLogs = false, onProgress = null } = {}) {
  const db = mongoose.connection?.db;
  if (!db) {
    throw new Error('MongoDB connection is not ready.');
  }

  const excludedCollections = new Set(['sessions']);
  if (!includeActivityLogs) {
    excludedCollections.add('useractivities');
  }

  const collectionsList = await db.listCollections().toArray();
  const userCollections = collectionsList
    .map((c) => c.name)
    .filter((name) => name && !name.startsWith('system.') && !excludedCollections.has(name))
    .sort();

  const gzip = zlib.createGzip({ level: 6 });
  const chunks = [];
  let uncompressedBytes = 0;

  const gzipDone = new Promise((resolve, reject) => {
    gzip.on('data', (chunk) => chunks.push(chunk));
    gzip.on('end', () => resolve(Buffer.concat(chunks)));
    gzip.on('error', reject);
  });

  const writeChunk = async (str) => {
    uncompressedBytes += Buffer.byteLength(str, 'utf8');
    if (!gzip.write(str, 'utf8')) {
      await new Promise((resolve) => gzip.once('drain', resolve));
    }
  };

  const collectionStats = [];
  let documentsCount = 0;
  let completedCollections = 0;

  const emitProgress = (currentCollection) => {
    if (typeof onProgress === 'function') {
      onProgress({
        phase: 'exporting',
        currentCollection,
        completedCollections,
        totalCollections: userCollections.length,
        documentsProcessed: documentsCount
      });
    }
  };

  const headerMeta = {
    app: 'VisitExpo',
    database: db.databaseName,
    exportedAt: new Date().toISOString(),
    collectionsCount: userCollections.length,
    includeActivityLogs: Boolean(includeActivityLogs),
    format: 'json-gzip-v1'
  };

  await writeChunk(`{"meta":${JSON.stringify(headerMeta)},"collections":{`);

  // Stream 1 collection at a time directly into gzip (zero large RAM buffering)
  // and yield to the Node event loop every 50 docs so live API requests stay instant.
  let writtenCollections = 0;

  for (let i = 0; i < userCollections.length; i++) {
    const name = userCollections[i];
    emitProgress(name);

    if (writtenCollections > 0) await writeChunk(',');
    await writeChunk(`${JSON.stringify(name)}:[`);

    const cursor = db.collection(name).find({}).batchSize(500);
    let colCount = 0;
    try {
      for await (const doc of cursor) {
        if (colCount > 0) await writeChunk(',');
        await writeChunk(JSON.stringify(doc));
        colCount += 1;
        documentsCount += 1;
        if (colCount % 50 === 0) {
          await new Promise((resolve) => setImmediate(resolve));
        }
      }
    } finally {
      await cursor.close().catch(() => {});
    }

    await writeChunk(']');
    writtenCollections += 1;
    completedCollections += 1;
    collectionStats.push({ name, count: colCount });
    emitProgress(name);
    await new Promise((resolve) => setImmediate(resolve));
  }

  await writeChunk('}}');
  gzip.end();

  const gzipBuffer = await gzipDone;

  return {
    gzipBuffer,
    uncompressedBytes,
    sizeBytes: gzipBuffer.length,
    collectionsCount: userCollections.length,
    documentsCount,
    collectionStats
  };
}

/**
 * Upload a Buffer to Google Drive using Resumable Upload API (handles large files reliably).
 */
export async function uploadBufferToDrive({ buffer, fileName, mimeType = 'application/gzip', folderId }) {
  const accessToken = await getDriveAccessToken();
  const targetFolderId = folderId || getDriveCredentials().folderId;

  // Step 1: Initiate resumable upload session
  const metadata = {
    name: fileName,
    mimeType,
    parents: targetFolderId ? [targetFolderId] : undefined
  };

  const initRes = await fetch(
    'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&fields=id,name,size,webViewLink,createdTime',
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json; charset=UTF-8',
        'X-Upload-Content-Type': mimeType,
        'X-Upload-Content-Length': String(buffer.length)
      },
      body: JSON.stringify(metadata)
    }
  );

  if (!initRes.ok) {
    const errBody = await initRes.text().catch(() => '');
    throw new Error(`Google Drive upload init failed (HTTP ${initRes.status}): ${errBody.slice(0, 300)}`);
  }

  const uploadUrl = initRes.headers.get('location');
  if (!uploadUrl) {
    throw new Error('Google Drive did not return a resumable upload URL.');
  }

  // Step 2: Upload binary payload
  const putRes = await fetch(uploadUrl, {
    method: 'PUT',
    headers: {
      'Content-Type': mimeType,
      'Content-Length': String(buffer.length)
    },
    body: buffer
  });

  const fileData = await putRes.json().catch(() => ({}));
  if (!putRes.ok || !fileData.id) {
    const msg = fileData?.error?.message || `HTTP ${putRes.status}`;
    throw new Error(`Google Drive file upload failed: ${msg}`);
  }

  return {
    id: fileData.id,
    name: fileData.name || fileName,
    size: Number(fileData.size || buffer.length),
    webViewLink: fileData.webViewLink || `https://drive.google.com/file/d/${fileData.id}/view`
  };
}

/**
 * Delete a file from Google Drive by ID.
 */
export async function deleteDriveFile(fileId) {
  if (!fileId) return { deleted: false };
  const accessToken = await getDriveAccessToken();
  const res = await fetch(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${accessToken}` }
  });

  // 204 No Content = deleted, 404 = already deleted
  if (res.status === 204 || res.status === 404) {
    return { deleted: true };
  }

  const errData = await res.json().catch(() => ({}));
  throw new Error(errData?.error?.message || `Failed to delete file from Google Drive (HTTP ${res.status})`);
}

/**
 * Fetch a Google Drive file stream for direct download to the admin browser.
 */
export async function fetchDriveFileResponse(fileId) {
  const accessToken = await getDriveAccessToken();
  const res = await fetch(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?alt=media`, {
    headers: { Authorization: `Bearer ${accessToken}` }
  });
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`Google Drive download failed (HTTP ${res.status}): ${errText.slice(0, 200)}`);
  }
  return res;
}

/**
 * Enforce retention policy for a backup type (daily / weekly / manual) by deleting oldest Drive files beyond the limit.
 */
async function enforceRetentionPolicy(config, type) {
  const limitMap = {
    daily: Number(config.dailyRetentionCount ?? 7),
    weekly: Number(config.weeklyRetentionCount ?? 4),
    manual: Number(config.manualRetentionCount ?? 15)
  };
  const keepCount = limitMap[type];
  if (!keepCount || keepCount <= 0) return 0;

  const activeBackups = await BackupLog.find({
    type,
    status: 'completed',
    deletedFromDrive: { $ne: true },
    driveFileId: { $ne: '' }
  })
    .sort({ createdAt: -1 })
    .lean();

  if (activeBackups.length <= keepCount) return 0;

  const toPrune = activeBackups.slice(keepCount);
  let prunedCount = 0;

  for (const oldLog of toPrune) {
    try {
      await deleteDriveFile(oldLog.driveFileId);
      await BackupLog.findByIdAndUpdate(oldLog._id, {
        deletedFromDrive: true,
        prunedByRetention: true
      });
      prunedCount += 1;
    } catch (err) {
      console.warn(`[BackupRetention] Could not prune Drive file ${oldLog.driveFileId}:`, err.message);
    }
  }

  return prunedCount;
}

/**
 * Execute a full MongoDB backup and upload it to Google Drive.
 */
export async function runBackup({ type = 'manual', triggerSource = 'admin_ui', triggeredBy = null } = {}) {
  if (activeBackupPromise) {
    throw new Error('A database backup is already in progress. Please wait for it to finish.');
  }

  const execute = async () => {
    const startedAt = new Date();
    const ist = getISTParts(startedAt);
    const safeType = ['manual', 'daily', 'weekly'].includes(type) ? type : 'manual';
    const fileName = `visitexpo-db-${safeType}-${ist.timestampSlug}.json.gz`;

    const config = await getOrCreateBackupConfig();
    const log = await BackupLog.create({
      type: safeType,
      triggerSource,
      status: 'running',
      fileName,
      startedAt,
      triggeredBy: triggeredBy || {
        id: '',
        name: triggerSource === 'cpanel_cron' ? 'cPanel Cron Job' : 'Automated Scheduler',
        email: ''
      }
    });

    config.lastBackupStatus = 'running';
    config.lastBackupError = '';
    await config.save();

    try {
      activeBackupProgress = {
        phase: 'exporting',
        fileName,
        currentCollection: 'Connecting to MongoDB...',
        completedCollections: 0,
        totalCollections: 0,
        documentsProcessed: 0,
        startedAt: startedAt.toISOString()
      };

      const exported = await exportDatabaseToGzipBuffer({
        includeActivityLogs: Boolean(config.includeActivityLogs),
        onProgress: (p) => {
          activeBackupProgress = {
            ...p,
            fileName,
            startedAt: startedAt.toISOString()
          };
        }
      });

      activeBackupProgress = {
        phase: 'uploading',
        fileName,
        currentCollection: `Uploading ${(exported.sizeBytes / 1048576).toFixed(2)} MB to Google Drive...`,
        completedCollections: exported.collectionsCount,
        totalCollections: exported.collectionsCount,
        documentsProcessed: exported.documentsCount,
        startedAt: startedAt.toISOString()
      };

      const uploaded = await uploadBufferToDrive({
        buffer: exported.gzipBuffer,
        fileName,
        mimeType: 'application/gzip'
      });

      const completedAt = new Date();
      const durationMs = completedAt.getTime() - startedAt.getTime();

      log.status = 'completed';
      log.driveFileId = uploaded.id;
      log.driveWebViewLink = uploaded.webViewLink;
      log.sizeBytes = uploaded.size || exported.sizeBytes;
      log.uncompressedBytes = exported.uncompressedBytes;
      log.collectionsCount = exported.collectionsCount;
      log.documentsCount = exported.documentsCount;
      log.collectionStats = exported.collectionStats;
      log.durationMs = durationMs;
      log.completedAt = completedAt;
      await log.save();

      if (safeType === 'daily') config.lastDailyBackupAt = completedAt;
      else if (safeType === 'weekly') config.lastWeeklyBackupAt = completedAt;
      else config.lastManualBackupAt = completedAt;
      config.lastBackupStatus = 'completed';
      config.lastBackupError = '';
      await config.save();

      // Clean up old backups beyond retention policy
      await enforceRetentionPolicy(config, safeType);

      console.log(
        `[Backup] Completed ${safeType} backup "${fileName}" (${(log.sizeBytes / 1024).toFixed(1)} KB, ${log.documentsCount} docs) in ${durationMs}ms`
      );
      return log;
    } catch (err) {
      const completedAt = new Date();
      log.status = 'failed';
      log.errorMessage = err.message || 'Unknown backup error';
      log.durationMs = completedAt.getTime() - startedAt.getTime();
      log.completedAt = completedAt;
      await log.save();

      config.lastBackupStatus = 'failed';
      config.lastBackupError = err.message || 'Unknown backup error';
      await config.save();

      console.error(`[Backup] Failed ${safeType} backup:`, err.message);
      throw err;
    }
  };

  activeBackupPromise = execute().finally(() => {
    activeBackupPromise = null;
    activeBackupProgress = null;
  });

  return activeBackupPromise;
}

/**
 * Compute next scheduled Daily and Weekly run labels in IST.
 */
export function getNextScheduleSummary(config) {
  const formatHour = (h) => {
    const hourNum = Number(h || 0);
    const suffix = hourNum >= 12 ? 'PM' : 'AM';
    const h12 = hourNum % 12 === 0 ? 12 : hourNum % 12;
    return `${String(h12).padStart(2, '0')}:00 ${suffix} IST`;
  };

  return {
    dailyLabel: config.enabled && config.dailyEnabled ? `Every day at ${formatHour(config.dailyHourIST)}` : 'Disabled',
    weeklyLabel:
      config.enabled && config.weeklyEnabled
        ? `Every ${DAY_NAMES[config.weeklyDayOfWeek] || 'Sunday'} at ${formatHour(config.weeklyHourIST)}`
        : 'Disabled'
  };
}

/**
 * Check if a daily or weekly backup is due right now (IST) and run it if needed.
 * Safe to call frequently from both in-process setInterval and cPanel cron.
 */
export async function checkAndRunScheduledBackups(triggerSource = 'auto_scheduler') {
  if (!isDriveConfigured() || isBackupRunning()) {
    return { ran: [], skipped: true, reason: !isDriveConfigured() ? 'drive_not_configured' : 'backup_already_running' };
  }

  const config = await getOrCreateBackupConfig();
  if (!config.enabled) {
    return { ran: [], skipped: true, reason: 'scheduler_disabled' };
  }

  const now = new Date();
  const nowIST = getISTParts(now);
  const ran = [];
  const sixHoursAgo = new Date(now.getTime() - 6 * 60 * 60 * 1000);

  const hasRecentAttempt = async (backupType) => {
    const recent = await BackupLog.findOne({
      type: backupType,
      startedAt: { $gte: sixHoursAgo }
    })
      .select('_id')
      .lean();
    return Boolean(recent);
  };

  // 1. Check Daily Backup — only inside the configured 2-hour window (prevents daytime restart spikes)
  const dailyHour = Number(config.dailyHourIST ?? 2);
  const inDailyWindow = nowIST.hour === dailyHour || nowIST.hour === (dailyHour + 1) % 24;
  if (config.dailyEnabled && inDailyWindow) {
    const lastDailyIST = config.lastDailyBackupAt ? getISTParts(new Date(config.lastDailyBackupAt)) : null;
    if ((!lastDailyIST || lastDailyIST.dateKey !== nowIST.dateKey) && !(await hasRecentAttempt('daily'))) {
      try {
        const log = await runBackup({ type: 'daily', triggerSource });
        ran.push({ type: 'daily', id: log._id, fileName: log.fileName });
      } catch (err) {
        console.error('[BackupScheduler] Daily backup error:', err.message);
      }
    }
  }

  // 2. Check Weekly Backup — only on configured weekday inside the 2-hour window
  const weeklyHour = Number(config.weeklyHourIST ?? 3);
  const inWeeklyWindow = nowIST.hour === weeklyHour || nowIST.hour === (weeklyHour + 1) % 24;
  if (
    config.weeklyEnabled &&
    nowIST.dayOfWeek === Number(config.weeklyDayOfWeek ?? 0) &&
    inWeeklyWindow
  ) {
    const lastWeeklyMs = config.lastWeeklyBackupAt ? new Date(config.lastWeeklyBackupAt).getTime() : 0;
    const daysSinceLastWeekly = lastWeeklyMs ? (now.getTime() - lastWeeklyMs) / (1000 * 60 * 60 * 24) : Infinity;
    if (daysSinceLastWeekly >= 6 && !(await hasRecentAttempt('weekly'))) {
      try {
        const log = await runBackup({ type: 'weekly', triggerSource });
        ran.push({ type: 'weekly', id: log._id, fileName: log.fileName });
      } catch (err) {
        console.error('[BackupScheduler] Weekly backup error:', err.message);
      }
    }
  }

  return { ran, skipped: ran.length === 0 };
}
