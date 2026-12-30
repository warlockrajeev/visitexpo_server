/**
 * @file User.js
 * @description Mongoose schema and model for Platform Users, managing roles and credentials.
 */

import mongoose from 'mongoose';
import bcrypt from 'bcryptjs';

const UserSchema = new mongoose.Schema(
  {
    name: {
      type: String,
      required: [true, 'Name is required'],
      trim: true,
      maxlength: [100, 'Name cannot exceed 100 characters']
    },
    email: {
      type: String,
      required: [true, 'Email is required'],
      unique: true,
      trim: true,
      lowercase: true,
      match: [/^\w+([\.-]?\w+)*@\w+([\.-]?\w+)*(\.\w{2,3})+$/, 'Please provide a valid email address']
    },
    password: {
      type: String,
      required: [true, 'Password is required'],
      minlength: [6, 'Password must be at least 6 characters'],
      select: false // Exclude from query results by default
    },
    role: {
      type: String,
      enum: ['super_admin', 'sub_admin', 'admin', 'organizer', 'exhibitor', 'visitor', 'event_manager', 'marketing_manager', 'sales_team', 'support', 'viewer'],
      default: 'organizer'
    },
    adminRole: {
      type: String,
      default: ''
    },
    permissions: {
      type: [String],
      default: []
    },
    organization: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Organization',
      default: null
    },
    phone: {
      type: String,
      default: ''
    },
    company: {
      type: String,
      default: ''
    },
    designation: {
      type: String,
      default: ''
    },
    city: {
      type: String,
      default: ''
    },
    workEmail: {
      type: String,
      trim: true,
      lowercase: true,
      default: ''
    },
    workEmailVerified: {
      type: Boolean,
      default: false
    },
    workEmailVerificationRequired: {
      type: Boolean,
      default: false
    },
    avatar: {
      type: String,
      default: ''
    },
    photoURL: {
      type: String,
      default: ''
    },
    interests: {
      type: [String],
      default: []
    },
    preferredLocations: {
      type: [String],
      default: []
    },
    isVerified: {
      type: Boolean,
      default: true
    },
    isEmailVerified: {
      type: Boolean,
      default: true
    },
    welcomeEmailSentAt: {
      type: Date
    },
    isPhoneVerified: {
      type: Boolean,
      default: false
    },
    authProvider: {
      type: String,
      enum: ['local', 'google'],
      default: 'local'
    },
    hasCustomPassword: {
      type: Boolean,
      default: false
    },
    isDummy: {
      type: Boolean,
      default: false,
      index: true
    },
    dummySource: {
      type: String,
      enum: ['rapid_creation'],
      default: null
    },
    credits: {
      type: Number,
      default: 100
    },
    isSuspended: {
      type: Boolean,
      default: false
    },
    status: {
      type: String,
      enum: ['active', 'suspended', 'pending'],
      default: 'active'
    },
    emailType: {
      type: String,
      enum: ['corporate', 'general'],
      default: 'general'
    },
    plan: {
      type: String,
      enum: ['free', 'starter', 'enterprise', 'growth'],
      default: 'free'
    },
    hasGrowthPlan: {
      type: Boolean,
      default: false
    },
    planStatus: {
      type: String,
      enum: ['active', 'payment_pending', 'suspended', 'expired'],
      default: 'active'
    },
    isPlanActive: {
      type: Boolean,
      default: false
    },
    planPaidAmount: {
      type: Number,
      default: 0
    },
    hasUnlockedLocationResearch: {
      type: Boolean,
      default: false
    },
    unlockedResearchLocations: {
      type: [String],
      default: []
    },
    isChatEnabled: {
      type: Boolean,
      default: false
    },
    chatStatus: {
      type: String,
      enum: ['online', 'offline', 'away'],
      default: 'offline'
    },
    chatWelcomeMessage: {
      type: String,
      default: 'Hello! Welcome to our exhibition desk. How can we assist you today?'
    },
    chatAutoReply: {
      type: Boolean,
      default: true
    },
    suspendedAt: {
      type: Date,
      default: null
    },
    suspendReason: {
      type: String,
      default: ''
    },
    calendarSettings: {
      autoSync: {
        type: Boolean,
        default: true
      },
      preferredProvider: {
        type: String,
        enum: ['google', 'outlook', 'ics', 'apple'],
        default: 'google'
      },
      googleConnected: {
        type: Boolean,
        default: false
      },
      googleEmail: {
        type: String,
        default: ''
      },
      outlookConnected: {
        type: Boolean,
        default: false
      },
      outlookEmail: {
        type: String,
        default: ''
      },
      reminderTimes: {
        type: [String],
        default: ['24h', '1h', '15m']
      },
      channels: {
        email: { type: Boolean, default: true },
        push: { type: Boolean, default: true },
        sms: { type: Boolean, default: false }
      },
      timezone: {
        type: String,
        default: 'Asia/Kolkata'
      }
    },
    verificationToken: String,
    resetPasswordToken: String,
    resetPasswordExpires: Date,
    expoPushTokens: [
      {
        token: { type: String, required: true, trim: true },
        platform: { type: String, default: 'unknown' },
        deviceName: { type: String, default: '' },
        updatedAt: { type: Date, default: Date.now }
      }
    ],
    refreshTokens: [
      {
        token: String,
        expiresAt: Date,
        rotatedAt: Date,
        replacedBy: String
      }
    ]
  },
  {
    timestamps: true
  }
);

// Indexes for performance
UserSchema.index({ role: 1 });

// Presave middleware to hash passwords
UserSchema.pre('save', async function (next) {
  if (!this.isModified('password')) {
    return next();
  }
  try {
    const salt = await bcrypt.genSalt(10);
    this.password = await bcrypt.hash(this.password, salt);
    next();
  } catch (err) {
    next(err);
  }
});

// Compare password helper
UserSchema.methods.comparePassword = async function (enteredPassword) {
  return await bcrypt.compare(enteredPassword, this.password);
};

export default mongoose.model('User', UserSchema);
