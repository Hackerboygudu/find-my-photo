import sharp from 'sharp';
import { httpError } from './util.js';

sharp.cache(false);
sharp.concurrency(2);

const OPEN = { failOn: 'none', limitInputPixels: 500_000_000 };

/**
 * Builds the derivatives for one uploaded original. The ORIGINAL is never modified or re-encoded.
 *  - thumb:     640px WebP for gallery grids
 *  - preview:   2048px WebP for the lightbox
 *  - faceInput: 2400px JPEG (auto-rotated) sent to the face service
 */
export async function buildDerivatives(buffer) {
  let meta;
  try {
    meta = await sharp(buffer, OPEN).metadata();
  } catch (err) {
    const e = new Error(`Could not read image: ${err.message}`);
    e.permanent = true;
    throw e;
  }
  if (!['jpeg', 'png', 'webp'].includes(meta.format)) {
    const e = new Error(`Unsupported image format: ${meta.format}`);
    e.permanent = true;
    throw e;
  }
  const swap = meta.orientation && meta.orientation >= 5;
  const width = swap ? meta.height : meta.width;
  const height = swap ? meta.width : meta.height;

  const faceInput = await sharp(buffer, OPEN)
    .rotate()
    .resize({ width: 2400, height: 2400, fit: 'inside', withoutEnlargement: true })
    .flatten({ background: '#ffffff' })
    .jpeg({ quality: 90 })
    .toBuffer();

  const [thumb, preview] = await Promise.all([
    sharp(faceInput).resize({ width: 640, height: 640, fit: 'inside' }).webp({ quality: 78 }).toBuffer(),
    sharp(faceInput).resize({ width: 2048, height: 2048, fit: 'inside', withoutEnlargement: true }).webp({ quality: 86 }).toBuffer(),
  ]);

  return { width, height, thumb, preview, faceInput };
}

/** Guest selfies: fix rotation, cap size, convert to JPEG. Never written to disk or storage. */
export async function normalizeSelfie(buffer) {
  try {
    return await sharp(buffer, OPEN)
      .rotate()
      .resize({ width: 1280, height: 1280, fit: 'inside', withoutEnlargement: true })
      .flatten({ background: '#ffffff' })
      .jpeg({ quality: 92 })
      .toBuffer();
  } catch {
    throw httpError(415, 'We could not read that image. Please use a JPG, PNG or WebP photo.', 'BAD_IMAGE');
  }
}
