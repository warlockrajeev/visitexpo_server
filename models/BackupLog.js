/**
 * @file BackupLog.js
 * @description Audit log of every database backup run uploaded to Google Drive.
 */

import mongoose from 'mongoose';

const backupLogSchema = new mongoose.Schema(
  {
    type: {
      type: String,
      enum: ['manual', 'daily', 'weekly'],
      default: 'manual',
      index: true
    },
    triggerSource: {
      type: String,
      enum: ['admin_ui', 'auto_scheduler', 'cpanel_cron'],
      default: 'admin_ui'
    },
    status: {
      type: String,
      enum: ['running', 'completed', 'failed'],
      default: 'running',
      index: true
    },
    fileName: {
      type: String,
      default: ''
    },
    driveFileId: {
      type: String,
      default: ''
    },
    driveWebViewLink: {
      type: String,
      default: ''
    },
    sizeBytes: {
      type: Number,
      default: 0
    },
    uncompressedBytes: {
      type: Number,
      default: 0
    },
    collectionsCount: {
      type: Number,
      default: 0
    },
    documentsCount: {
      type: Number,
      default: 0
    },
    collectionStats: [
      {
        name: { type: String },
        count: { type: Number }
      }
    ],
    durationMs: {
      type: Number,
      default: 0
    },
    errorMessage: {
      type: String,
      default: ''
    },
    triggeredBy: {
      id: { type: String, default: '' },
      name: { type: String, default: 'Automated Scheduler' },
      email: { type: String, default: '' }
    },
    startedAt: {
      type: Date,
      default: Date.now
    },
    completedAt: {
      type: Date,
      default: null
    },
    deletedFromDrive: {
      type: Boolean,
      default: false
    },
    prunedByRetention: {
      type: Boolean,
      default: false
    }
  },
  { timestamps: true }
);

backupLogSchema.index({ createdAt: -1 });
backupLogSchema.index({ type: 1, status: 1, deletedFromDrive: 1, createdAt: -1 });

export default mongoose.model('BackupLog', backupLogSchema);
