/**
 * @file server.js
 * @description// Entry point for the REST API. Connects to database and starts listener.
// Includes reviews and FAQ management routes.
 */

import 'dotenv/config';
import app from './app.js';
import connectDB from './config/db.js';
import CalendarService from './services/CalendarService.js';
import WordPressDirectorySyncService from './services/WordPressDirectorySyncService.js';
import { sendExhibitorEnquiryReminders } from './services/exhibitorEnquiryReminderService.js';
import { warmVenuesCache } from './controllers/venueController.js';
import { checkAndRunScheduledBackups } from './services/BackupService.js';

const PORT = process.env.PORT || 5000;

// Initialize Database connections
connectDB();

// Automatic Background WordPress Sync Routine (Ingests to MongoDB)
const autoSyncWordPressEvents = async () => {
  try {
    await WordPressDirectorySyncService.syncWordPressEventsToMongoDB();
  } catch (err) {
    console.warn('[AutoSync] Background WordPress sync error:', err.message);
  }
};

// Automatic Scheduled Event Reminder Dispatcher
const runScheduledEventReminders = async () => {
  try {
    await CalendarService.sendUpcomingEventReminders();
  } catch (err) {
    console.error('[ReminderCron] Background reminder dispatch error:', err.message);
  }
};

const runExhibitorEnquiryReminders = async () => {
  try {
    await sendExhibitorEnquiryReminders();
  } catch (err) {
    console.error('[ExhibitorEnquiryReminder] Scheduled reminder error:', err.message);
  }
};

const runScheduledDatabaseBackups = async () => {
  try {
    await checkAndRunScheduledBackups('auto_scheduler');
  } catch (err) {
    console.error('[BackupScheduler] Scheduled backup check error:', err.message);
  }
};

// Start Server
const server = app.listen(PORT, () => {
  console.log(`VisitExpo API Server running in ${process.env.NODE_ENV || 'development'} mode on port ${PORT}`);
  // Pre-warm directory cache on boot (uses disk snapshot immediately if present)
  setTimeout(() => {
    WordPressDirectorySyncService.warmCache().catch((err) => {
      console.warn('[WarmCache] Boot warm error:', err.message);
    });
  }, 1500);
  // Stagger venues cache warm by 8 seconds so startup queries don't contend on shared hosting
  setTimeout(() => {
    warmVenuesCache().catch((err) => {
      console.warn('[WarmCache] Venues warm error:', err.message);
    });
  }, 8000);
  // Run lightweight diff-only background WordPress sync every 60 minutes (first run 15 min after boot, NOT 60s!)
  setInterval(autoSyncWordPressEvents, 60 * 60 * 1000);
  setTimeout(autoSyncWordPressEvents, 15 * 60 * 1000);
  // Run scheduled event reminder checks every 30 minutes (first check 45s after boot)
  setInterval(runScheduledEventReminders, 30 * 60 * 1000);
  setTimeout(runScheduledEventReminders, 45 * 1000);
  // Follow up with exhibitors after four business days without a response
  setInterval(runExhibitorEnquiryReminders, 60 * 60 * 1000);
  setTimeout(runExhibitorEnquiryReminders, 90 * 1000);
  // Check automated Daily / Weekly Google Drive database backups once per hour
  // (No immediate boot run so daytime deploys/restarts never trigger heavy backups)
  setInterval(runScheduledDatabaseBackups, 60 * 60 * 1000);
});

// Log unhandled promise rejections without crashing the live worker process on transient background errors
process.on('unhandledRejection', (err) => {
  console.error(`Unhandled Rejection: ${err?.message || err}`);
});

// Handle uncaught exceptions
process.on('uncaughtException', (err) => {
  console.error(`Fatal Uncaught Exception: ${err.message}`);
  process.exit(1);
});
