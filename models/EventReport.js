import mongoose from 'mongoose';

const reportMessageSchema = new mongoose.Schema(
  {
    senderRole: {
      type: String,
      enum: ['user', 'admin', 'system'],
      required: true
    },
    senderId: {
      type: String,
      default: '',
      trim: true
    },
    senderName: {
      type: String,
      default: '',
      trim: true
    },
    senderEmail: {
      type: String,
      default: '',
      trim: true
    },
    text: {
      type: String,
      required: true,
      trim: true,
      maxlength: 2000
    },
    isResolutionNotice: {
      type: Boolean,
      default: false
    }
  },
  { timestamps: true }
);

const eventReportSchema = new mongoose.Schema(
  {
    eventId: {
      type: String,
      required: true,
      trim: true,
      index: true
    },
    eventSlug: {
      type: String,
      default: '',
      trim: true,
      index: true
    },
    eventTitle: {
      type: String,
      required: true,
      trim: true
    },
    eventLocation: {
      type: String,
      default: '',
      trim: true
    },
    category: {
      type: String,
      required: true,
      enum: [
        'incorrect_dates',
        'wrong_venue_or_location',
        'cancelled_or_postponed',
        'misleading_or_spam',
        'broken_links_or_media',
        'other'
      ]
    },
    description: {
      type: String,
      required: true,
      trim: true,
      maxlength: 2000
    },
    userId: {
      type: String,
      default: '',
      trim: true,
      index: true
    },
    userEmail: {
      type: String,
      default: '',
      lowercase: true,
      trim: true,
      index: true
    },
    userName: {
      type: String,
      default: '',
      trim: true
    },
    userPhone: {
      type: String,
      default: '',
      trim: true
    },
    userRole: {
      type: String,
      default: '',
      trim: true
    },
    userCompany: {
      type: String,
      default: '',
      trim: true
    },
    userDesignation: {
      type: String,
      default: '',
      trim: true
    },
    userCity: {
      type: String,
      default: '',
      trim: true
    },
    status: {
      type: String,
      enum: ['pending', 'reviewing', 'resolved', 'dismissed'],
      default: 'pending',
      index: true
    },
    adminNotes: {
      type: String,
      default: '',
      trim: true,
      maxlength: 2000
    },
    resolutionMessage: {
      type: String,
      default: '',
      trim: true,
      maxlength: 2000
    },
    resolvedAt: {
      type: Date,
      default: null
    },
    resolvedByName: {
      type: String,
      default: '',
      trim: true
    },
    unreadByUser: {
      type: Number,
      default: 0
    },
    unreadByAdmin: {
      type: Number,
      default: 0
    },
    lastMessageAt: {
      type: Date,
      default: Date.now,
      index: true
    },
    messages: {
      type: [reportMessageSchema],
      default: []
    }
  },
  { timestamps: true }
);

eventReportSchema.index({ createdAt: -1 });
eventReportSchema.index({ lastMessageAt: -1 });

export default mongoose.models.EventReport || mongoose.model('EventReport', eventReportSchema);
