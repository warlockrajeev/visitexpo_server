/**
 * @file BackupConfig.js
 * @description Singleton configuration for automated daily/weekly MongoDB backups to Google Drive.
 */

import mongoose from 'mongoose';

const backupConfigSchema = new mongoose.Schema(
  {
    key: {
      type: String,
      default: 'default',
      unique: true,
      immutable: true
    },
    enabled: {
      type: Boolean,
      default: true
    },
    dailyEnabled: {
      type: Boolean,
      default: true
    },
    dailyHourIST: {
      type: Number,
      min: 0,
      max: 23,
      default: 2 // 02:00 AM IST
    },
    weeklyEnabled: {
      type: Boolean,
      default: true
    },
    weeklyDayOfWeek: {
      type: Number,
      min: 0,
      max: 6,
      default: 0 // Sunday
    },
    weeklyHourIST: {
      type: Number,
      min: 0,
      max: 23,
      default: 3 // 03:00 AM IST
    },
    dailyRetentionCount: {
      type: Number,
      min: 1,
      max: 60,
      default: 7
    },
    weeklyRetentionCount: {
      type: Number,
      min: 1,
      max: 52,
      default: 4
    },
    manualRetentionCount: {
      type: Number,
      min: 0,
      max: 100,
      default: 15 // 0 = unlimited
    },
    includeActivityLogs: {
      type: Boolean,
      default: false // Exclude high-volume clickstream telemetry (useractivities) by default for fast backups
    },
    lastDailyBackupAt: {
      type: Date,
      default: null
    },
    lastWeeklyBackupAt: {
      type: Date,
      default: null
    },
    lastManualBackupAt: {
      type: Date,
      default: null
    },
    lastBackupStatus: {
      type: String,
      enum: ['idle', 'running', 'completed', 'failed'],
      default: 'idle'
    },
    lastBackupError: {
      type: String,
      default: ''
    },
    updatedBy: {
      name: { type: String, default: '' },
      email: { type: String, default: '' }
    }
  },
  { timestamps: true }
);

export default mongoose.model('BackupConfig', backupConfigSchema);
