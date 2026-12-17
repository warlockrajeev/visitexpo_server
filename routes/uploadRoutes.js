import express from 'express';
import multer from 'multer';
import { Readable } from 'stream';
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

const extractCloudinaryError = (err) => {
  const nested = err?.error && typeof err.error === 'object' ? err.error : null;
  const message =
    err?.message ||
    nested?.message ||
    (typeof err?.error === 'string' ? err.error : '') ||
    'Cloudinary upload failed';
  const httpCode = Number(err?.http_code || nested?.http_code || 0);
  const name = String(err?.name || nested?.name || '');
  const code = String(err?.code || nested?.code || '');
  return { message, httpCode, name, code };
};

const isRetryableCloudinaryError = (err) => {
  const { message, httpCode, name, code } = extractCloudinaryError(err);
  if (httpCode === 499 || httpCode === 408 || httpCode === 429 || httpCode >= 500) return true;
  if (/TimeoutError/i.test(name)) return true;
  if (/^(ETIMEDOUT|ECONNRESET|EPIPE|EAI_AGAIN|ENOTFOUND|ESOCKETTIMEDOUT)$/i.test(code)) return true;
  if (/timeout|socket hang up|network|temporarily unavailable/i.test(message)) return true;
  return false;
};

const uploadBufferToCloudinary = (buffer, options) =>
  new Promise((resolve, reject) => {
    const stream = cloudinary.uploader.upload_stream(options, (error, result) => {
      if (error) return reject(error);
      return resolve(result);
    });
    stream.on('error', reject);
    Readable.from(buffer).pipe(stream);
  });

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

router.post('/', upload.single('file'), async (req, res) => {
  try {
    // Configure Cloudinary dynamically inside the request handler
    cloudinary.config({
      cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
      api_key: process.env.CLOUDINARY_API_KEY,
      api_secret: process.env.CLOUDINARY_API_SECRET,
      timeout: 60000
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

    const uploadOptions = {
      folder: 'visitexpo',
      public_id: publicId,
      unique_filename: false,
      overwrite: false,
      resource_type: 'auto',
      timeout: 60000
    };

    const MAX_ATTEMPTS = 3;
    let result = null;
    let lastError = null;

    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
      try {
        console.log(
          `[Upload] Uploading binary stream (${Math.round(req.file.size / 1024)}KB) to Cloudinary as visitexpo/${publicId} (attempt ${attempt}/${MAX_ATTEMPTS})`
        );
        result = await uploadBufferToCloudinary(req.file.buffer, uploadOptions);
        lastError = null;
        break;
      } catch (err) {
        lastError = err;
        const parsed = extractCloudinaryError(err);
        console.warn(
          `[Upload] Attempt ${attempt}/${MAX_ATTEMPTS} failed (${parsed.httpCode || parsed.code || parsed.name}): ${parsed.message}`
        );
        if (attempt < MAX_ATTEMPTS && isRetryableCloudinaryError(err)) {
          await sleep(attempt * 800);
          continue;
        }
        throw err;
      }
    }

    if (!result && lastError) {
      throw lastError;
    }

    res.status(200).json({
      success: true,
      url: result.secure_url,
      publicId: result.public_id,
      width: result.width,
      height: result.height,
      format: result.format
    });
  } catch (error) {
    const parsed = extractCloudinaryError(error);
    console.error('[Upload] Cloudinary upload error:', error);
    const statusCode = parsed.httpCode === 499 || /TimeoutError/i.test(parsed.name) ? 504 : 500;
    res.status(statusCode).json({
      success: false,
      error: parsed.message || 'Cloudinary upload failed'
    });
  }
});

export default router;
