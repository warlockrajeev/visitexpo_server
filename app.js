/**
 * @file app.js
 * @description Express application setup, security middlewares, CORS configuration, and routing mounts.
 */

import express from 'express';
import cors from 'cors';
import cookieParser from 'cookie-parser';
import compression from 'compression';
import helmet from 'helmet';

// Import Route handlers
import authRoutes from './routes/authRoutes.js';
import eventRoutes from './routes/eventRoutes.js';
import visitorRoutes from './routes/visitorRoutes.js';
import exhibitorRoutes from './routes/exhibitorRoutes.js';
import leadRoutes from './routes/leadRoutes.js';
import ticketRoutes from './routes/ticketRoutes.js';
import orderRoutes from './routes/orderRoutes.js';
import campaignRoutes from './routes/campaignRoutes.js';
import adminRoutes from './routes/adminRoutes.js';
import wordpressRoutes from './routes/wordpressRoutes.js';
import uploadRoutes from './routes/uploadRoutes.js';
import supportTicketRoutes from './routes/supportTicketRoutes.js';
import contactRoutes from './routes/contactRoutes.js';
import engagementRoutes from './routes/engagementRoutes.js';
import reviewRoutes from './routes/reviewRoutes.js';
import faqRoutes from './routes/faqRoutes.js';
import categoryRoutes from './routes/categoryRoutes.js';
import venueRoutes from './routes/venueRoutes.js';
import venueReportRoutes from './routes/venueReportRoutes.js';
import eventReportRoutes from './routes/eventReportRoutes.js';
import chatRoutes from './routes/chatRoutes.js';
import organizerSupportRoutes from './routes/organizerSupportRoutes.js';
import calendarRoutes from './routes/calendarRoutes.js';
import planRoutes from './routes/planRoutes.js';
import featuredOrganizerRoutes from './routes/featuredOrganizerRoutes.js';
import notificationRoutes from './routes/notificationRoutes.js';
import bannerRoutes from './routes/bannerRoutes.js';
import boothRequestRoutes from './routes/boothRequestRoutes.js';
import eventRequestRoutes from './routes/eventRequestRoutes.js';
import followRoutes from './routes/followRoutes.js';
import activityRoutes from './routes/activityRoutes.js';
import exploreVenueRoutes from './routes/exploreVenueRoutes.js';

// Import Error Middleware
import errorHandler from './middlewares/errorHandler.js';

const app = express();

// Enable trust proxy for production deployments behind reverse proxies (Render, Vercel, Cloudflare)
app.set('trust proxy', 1);

// 0. Immediately shed aggressive AI/SEO scraper traffic before CORS/body parsing/MongoDB
const BLOCKED_BOT_UA_REGEX =
  /(oai-searchbot|gptbot|chatgpt-user|claudebot|anthropic-ai|bytespider|ccbot|meta-externalagent|amazonbot|semrushbot|ahrefsbot|mj12bot|dotbot|petalbot)/i;

app.use((req, res, next) => {
  const ua = String(req.headers['user-agent'] || '');
  if (ua && BLOCKED_BOT_UA_REGEX.test(ua)) {
    return res.status(403).end();
  }
  next();
});

// 1. HTTP Security Headers
app.use(
  helmet({
    crossOriginResourcePolicy: { policy: 'cross-origin' }
  })
);

// 2. Production CORS Policy configuration
const allowedOrigins = [
  'http://localhost:3000',
  'http://localhost:3001',
  'http://127.0.0.1:3000',
  'http://127.0.0.1:3001',
  'https://visitexpo-client.vercel.app',
  'https://visitexpo-admin.vercel.app',
  'https://visitexpo-server.onrender.com',
  'https://dashboard.visitexpo.in',
  'https://admin.visitexpo.in',
  'https://visitexpo.in',
  'https://client.visitexpo.in',
  'https://api.visitexpo.in'
];

if (process.env.CLIENT_URL) allowedOrigins.push(process.env.CLIENT_URL);
if (process.env.ADMIN_URL) allowedOrigins.push(process.env.ADMIN_URL);

app.use(
  cors({
    origin: (origin, callback) => {
      // Allow requests with no origin (mobile apps, postman, curl) or matched origins / vercel preview deployments
      if (
        !origin ||
        allowedOrigins.indexOf(origin) !== -1 ||
        origin.includes('localhost') ||
        origin.includes('127.0.0.1') ||
        origin.endsWith('.vercel.app') ||
        origin.endsWith('.onrender.com') ||
        origin.endsWith('.visitexpo.in')
      ) {
        callback(null, true);
      } else {
        callback(new Error(`Blocked by CORS policy for origin: ${origin}`));
      }
    },
    credentials: true, // Allow cookies transfer
    methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS', 'PATCH'],
    allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With', 'Accept', 'Cache-Control', 'Pragma', 'Expires'],
    maxAge: 86400 // Cache CORS preflight in browser for 24h to halve cross-origin request bursts
  })
);

// 3. Performance Compression
app.use(compression());

// 4. Request Parsers
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true, limit: '10mb' }));
app.use(cookieParser());

// 5. Global No-Cache Headers for all API responses (ensures data is always fresh)
app.use((req, res, next) => {
  res.set('Cache-Control', 'no-store, no-cache, must-revalidate, private, max-age=0');
  res.set('Pragma', 'no-cache');
  res.set('Expires', '0');
  res.set('Surrogate-Control', 'no-store');
  next();
});

// 6. API Routes Mounts
app.use('/api/auth', authRoutes);
app.use('/api/events', eventRoutes);
app.use('/api/visitors', visitorRoutes);
app.use('/api/exhibitors', exhibitorRoutes);
app.use('/api/leads', leadRoutes);
app.use('/api/tickets', ticketRoutes);
app.use('/api/orders', orderRoutes);
app.use('/api/campaigns', campaignRoutes);
app.use('/api/admin', adminRoutes);
app.use('/api/wordpress', wordpressRoutes);
app.use('/api/upload', uploadRoutes);
app.use('/api/support-tickets', supportTicketRoutes);
app.use('/api/contact', contactRoutes);
app.use('/api/engagements', engagementRoutes);
app.use('/api/reviews', reviewRoutes);
app.use('/api/faqs', faqRoutes);
app.use('/api/categories', categoryRoutes);
app.use('/api/venues', venueRoutes);
app.use('/api/venue-reports', venueReportRoutes);
app.use('/api/event-reports', eventReportRoutes);
app.use('/api/chat', chatRoutes);
app.use('/api/organizer-support', organizerSupportRoutes);
app.use('/api/calendar', calendarRoutes);
app.use('/api/plans', planRoutes);
app.use('/api/featured-organizers', featuredOrganizerRoutes);
app.use('/api/notifications', notificationRoutes);
app.use('/api/banners', bannerRoutes);
app.use('/api/booth-requests', boothRequestRoutes);
app.use('/api/event-requests', eventRequestRoutes);
app.use('/api/follows', followRoutes);
app.use('/api/activity', activityRoutes);
app.use('/api/explore-venues', exploreVenueRoutes);

// Health check endpoint
app.get('/api/health', (req, res) => {
  const currentUrl = process.env.SERVER_URL || `${req.protocol}://${req.get('host')}`;
  res.status(200).json({
    success: true,
    status: 'healthy',
    environment: process.env.NODE_ENV || 'production',
    serverUrl: currentUrl,
    timestamp: new Date()
  });
});

// Root welcome endpoint
app.get('/', (req, res) => {
  const currentUrl = process.env.SERVER_URL || `${req.protocol}://${req.get('host')}`;
  res.status(200).json({
    success: true,
    message: 'VisitExpo API Server running live',
    docs: `${currentUrl}/api/health`
  });
});

// 6. Catch-all for non-existing routes
app.use('*', (req, res, next) => {
  const err = new Error(`Cannot find requested route ${req.originalUrl} on this server`);
  err.statusCode = 404;
  next(err);
});

// 7. Global Error Handler Middleware
app.use(errorHandler);

export default app;
