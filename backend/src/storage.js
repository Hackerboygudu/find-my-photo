import {
  S3Client,
  PutObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  DeleteObjectsCommand,
  HeadBucketCommand,
  CreateBucketCommand,
  PutBucketCorsCommand,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { config } from './config.js';
import { contentDisposition } from './lib/util.js';

const Bucket = config.s3.bucket;

const common = {
  region: config.s3.region,
  forcePathStyle: config.s3.forcePathStyle,
  credentials: { accessKeyId: config.s3.accessKeyId, secretAccessKey: config.s3.secretAccessKey },
  // Newer SDK versions add CRC32 checksum params to presigned PUT URLs, which browsers can't satisfy.
  requestChecksumCalculation: 'WHEN_REQUIRED',
  responseChecksumValidation: 'WHEN_REQUIRED',
};

// `internal` talks to storage from the server; `signer` creates URLs the *browser* will call.
// They differ in Docker/dev (http://minio:9000 vs http://localhost:9000).
const internal = new S3Client({ ...common, endpoint: config.s3.endpoint || undefined });
const signer = new S3Client({
  ...common,
  endpoint: config.s3.publicEndpoint || config.s3.endpoint || undefined,
});

export async function ensureBucket() {
  try {
    await internal.send(new HeadBucketCommand({ Bucket }));
  } catch (err) {
    const status = err?.$metadata?.httpStatusCode;
    if (status === 404 || err?.name === 'NotFound' || err?.name === 'NoSuchBucket') {
      const needsLocation = config.s3.region !== 'us-east-1' && !config.s3.endpoint;
      await internal.send(
        new CreateBucketCommand({
          Bucket,
          ...(needsLocation ? { CreateBucketConfiguration: { LocationConstraint: config.s3.region } } : {}),
        })
      );
      console.log(`[storage] created bucket ${Bucket}`);
    } else {
      throw err;
    }
  }
  try {
    await internal.send(
      new PutBucketCorsCommand({
        Bucket,
        CORSConfiguration: {
          CORSRules: [
            {
              AllowedOrigins: [new URL(config.publicBaseUrl).origin],
              AllowedMethods: ['PUT', 'GET', 'HEAD'],
              AllowedHeaders: ['*'],
              ExposeHeaders: ['ETag'],
              MaxAgeSeconds: 3600,
            },
          ],
        },
      })
    );
  } catch (err) {
    console.warn(
      `[storage] Could not set bucket CORS automatically (${err.name}). Browser uploads need a CORS rule allowing PUT from ${config.publicBaseUrl} - see README.`
    );
  }
}

export function presignPut(key, contentType, expiresIn = 7200) {
  return getSignedUrl(signer, new PutObjectCommand({ Bucket, Key: key, ContentType: contentType }), { expiresIn });
}

/** Temporary link to the ORIGINAL file, forced to download with its original file name. */
export function presignOriginalDownload(key, filename, expiresIn = 300) {
  return getSignedUrl(
    signer,
    new GetObjectCommand({ Bucket, Key: key, ResponseContentDisposition: contentDisposition(filename) }),
    { expiresIn }
  );
}

/**
 * URL for thumbnails/previews. With a CDN configured we hand out stable CDN URLs; otherwise a signed
 * URL whose signing time is rounded to the hour so the browser can cache images within that hour.
 */
export async function derivativeUrl(key) {
  if (!key) return null;
  if (config.cdnBaseUrl) return `${config.cdnBaseUrl}/${key.split('/').map(encodeURIComponent).join('/')}`;
  const signingDate = new Date(Math.floor(Date.now() / 3600e3) * 3600e3);
  return getSignedUrl(signer, new GetObjectCommand({ Bucket, Key: key }), { expiresIn: 7200, signingDate });
}

export async function putObject(key, body, contentType, cacheControl = 'private, max-age=31536000, immutable') {
  await internal.send(new PutObjectCommand({ Bucket, Key: key, Body: body, ContentType: contentType, CacheControl: cacheControl }));
}

export async function getObjectBuffer(key) {
  const res = await internal.send(new GetObjectCommand({ Bucket, Key: key }));
  return Buffer.from(await res.Body.transformToByteArray());
}

export async function getObjectStream(key) {
  const res = await internal.send(new GetObjectCommand({ Bucket, Key: key }));
  return res.Body; // Node Readable
}

export async function headObject(key) {
  try {
    return await internal.send(new HeadObjectCommand({ Bucket, Key: key }));
  } catch (err) {
    if (err?.$metadata?.httpStatusCode === 404 || err?.name === 'NotFound') return null;
    throw err;
  }
}

export async function deleteKeys(keys) {
  const unique = [...new Set(keys.filter(Boolean))];
  for (let i = 0; i < unique.length; i += 1000) {
    const chunk = unique.slice(i, i + 1000);
    await internal.send(new DeleteObjectsCommand({ Bucket, Delete: { Objects: chunk.map((Key) => ({ Key })), Quiet: true } }));
  }
}
