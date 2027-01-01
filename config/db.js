/**
 * @file db.js
 * @description MongoDB connection setup using Mongoose with event listeners and retry logic.
 */

import mongoose from 'mongoose';

const connectDB = async () => {
  const connString = process.env.MONGODB_URI || 'mongodb://127.0.0.1:27017/visitexpo';

  const options = {
    autoIndex: process.env.NODE_ENV !== 'production', // Avoid runtime index-build overhead in production
    maxPoolSize: 25,  // Maintain up to 25 socket connections for concurrent API bursts
    serverSelectionTimeoutMS: 5000, // Timeout after 5s instead of 30s
    socketTimeoutMS: 120000, // Allow up to 120s for large backup/export cursors
  };

  // Connection events
  mongoose.connection.on('connected', () => {
    console.log('MongoDB successfully connected to database server.');
  });

  mongoose.connection.on('error', (err) => {
    console.error(`MongoDB connection error: ${err}`);
  });

  mongoose.connection.on('disconnected', () => {
    console.warn('MongoDB connection disconnected. Attempting to reconnect...');
  });

  try {
    await mongoose.connect(connString, options);
  } catch (error) {
    console.error(`Initial MongoDB connection failed: ${error.message}`);
    process.exit(1);
  }
};

export default connectDB;
