import express from 'express';
import multer from 'multer';
import { v2 as cloudinary } from 'cloudinary';
import dotenv from 'dotenv';

dotenv.config();

const router = express.Router();

// Configure Multer memory storage
const storage = multer.memoryStorage();
const upload = multer({
  storage,
  limits: { fileSize: 10 * 1024 * 1024 } // 10MB limit
});

// Convert event title, slug, or filename into a clean SEO-friendly Cloudinary public_id base
const toSeoFilenameSlug = (rawValue = '') => {
  const cleaned = String(rawValue || '')
    .trim()
    .replace(/\.(jpe?g|png|webp|gif|svg|avif|bmp|ico|tiff?|pdf)$/i, '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/&/g, ' and ')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80)
    .replace(/-+$/g, '');

  return cleaned || 'visitexpo-media';
};

router.post('/', upload.single('file'), async (req, res, next) => {
  try {
    // Configure Cloudinary dynamically inside the request handler
    cloudinary.config({
      cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
      api_key: process.env.CLOUDINARY_API_KEY,
      api_secret: process.env.CLOUDINARY_API_SECRET
    });

    console.log('[Upload] Cloudinary config status:', {
      cloud_name: process.env.CLOUDINARY_CLOUD_NAME || 'Missing',
      api_key: process.env.CLOUDINARY_API_KEY ? 'Present' : 'Missing',
      api_secret: process.env.CLOUDINARY_API_SECRET ? 'Present' : 'Missing'
    });
    if (!req.file) {
      return res.status(400).json({ success: false, error: 'No file uploaded' });
    }

    // Build a clean SEO-friendly public_id with a short unique suffix to prevent overwrites/stale CDN cache
    const originalBaseName = String(req.file.originalname || '').replace(/\.[^/.]+$/, '');
    const preferredName =
      req.body?.seoName ||
      req.body?.slug ||
      req.body?.title ||
      originalBaseName;
    const baseSlug = toSeoFilenameSlug(preferredName);
    const uniqueSuffix = `${Date.now().toString(36).slice(-4)}${Math.random().toString(36).slice(2, 4)}`;
    const publicId = `${baseSlug}-${uniqueSuffix}`;

    // Convert file buffer to base64 Data URI
    const fileBase64 = `data:${req.file.mimetype};base64,${req.file.buffer.toString('base64')}`;

    console.log('[Upload] Uploading file to Cloudinary as:', `visitexpo/${publicId}`);
    const result = await cloudinary.uploader.upload(fileBase64, {
      folder: 'visitexpo',
      public_id: publicId,
      unique_filename: false,
      overwrite: false,
      resource_type: 'auto'
    });

    res.status(200).json({
      success: true,
      url: result.secure_url,
      publicId: result.public_id,
      width: result.width,
      height: result.height,
      format: result.format
    });
  } catch (error) {
    console.error('[Upload] Cloudinary upload error:', error);
    res.status(500).json({
      success: false,
      error: error.message || 'Cloudinary upload failed'
    });
  }
});

export default router;
