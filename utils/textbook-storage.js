const { S3Client, PutObjectCommand, HeadObjectCommand, GetObjectCommand, DeleteObjectCommand } = require('@aws-sdk/client-s3');
const { getSignedUrl } = require('@aws-sdk/s3-request-presigner');

const MAX_TEXTBOOK_BYTES = 50 * 1024 * 1024;
const DOWNLOAD_SECONDS = 60;

function storage() {
  const { R2_ACCOUNT_ID: account, R2_ACCESS_KEY_ID: accessKeyId, R2_SECRET_ACCESS_KEY: secretAccessKey,
    R2_TEXTBOOK_BUCKET_NAME: bucket } = process.env;
  const jurisdiction = process.env.R2_JURISDICTION || 'default';
  if (!account || !accessKeyId || !secretAccessKey || !bucket) {
    throw Object.assign(new Error('Private textbook storage is not configured.'), { status: 503 });
  }
  if (!/^[a-f0-9]{32}$/i.test(account) || !/^[a-z0-9][a-z0-9.-]*$/.test(bucket) ||
    !['default', 'us', 'eu', 'fedramp'].includes(jurisdiction) || bucket === process.env.R2_BUCKET_NAME) {
    throw Object.assign(new Error('Configure a separate private R2 bucket for textbooks.'), { status: 503 });
  }
  const client = new S3Client({ region: 'auto', forcePathStyle: true, requestChecksumCalculation: 'WHEN_REQUIRED',
    endpoint: `https://${account}.${jurisdiction === 'default' ? '' : `${jurisdiction}.`}r2.cloudflarestorage.com`,
    credentials: { accessKeyId, secretAccessKey } });
  return { client, bucket };
}

async function withStorage(action) {
  const { client, bucket } = storage();
  try { return await action(client, bucket); }
  finally { client.destroy(); }
}

function createUploadUrl(key, size) {
  return withStorage((client, bucket) => getSignedUrl(client,
    new PutObjectCommand({ Bucket: bucket, Key: key, ContentType: 'application/pdf', ContentLength: size }),
    { expiresIn: 300, signableHeaders: new Set(['content-type', 'content-length']) }));
}

async function verifyUpload(key, size) {
  return withStorage(async (client, bucket) => {
    const object = await client.send(new HeadObjectCommand({ Bucket: bucket, Key: key }));
    if (object.ContentLength !== size || object.ContentLength > MAX_TEXTBOOK_BYTES || object.ContentType !== 'application/pdf') {
      throw Object.assign(new Error('The uploaded file must be a PDF matching the selected file size.'), { status: 400 });
    }
    const header = await client.send(new GetObjectCommand({ Bucket: bucket, Key: key, Range: 'bytes=0-4' }));
    const bytes = await header.Body.transformToByteArray();
    if (Buffer.from(bytes).toString('ascii') !== '%PDF-') {
      throw Object.assign(new Error('The uploaded file is not a valid PDF.'), { status: 400 });
    }
  }).catch((error) => {
    if (error.$metadata?.httpStatusCode === 404) {
      throw Object.assign(new Error('Upload the PDF before completing this textbook.'), { status: 409 });
    }
    throw error;
  });
}

function createDownloadUrl(key, fileName) {
  const safeName = fileName.replace(/[^a-zA-Z0-9._ -]/g, '_');
  return withStorage((client, bucket) => getSignedUrl(client,
    new GetObjectCommand({ Bucket: bucket, Key: key, ResponseContentType: 'application/pdf',
      ResponseContentDisposition: `inline; filename="${safeName}"`, ResponseCacheControl: 'private, no-store' }),
    { expiresIn: DOWNLOAD_SECONDS }));
}

function deleteFile(key) {
  return withStorage((client, bucket) => client.send(new DeleteObjectCommand({ Bucket: bucket, Key: key })));
}

function readFile(key) {
  return withStorage(async (client, bucket) => {
    const object = await client.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
    if (object.ContentType !== 'application/pdf' || !object.ContentLength || object.ContentLength > MAX_TEXTBOOK_BYTES) {
      object.Body?.destroy();
      throw Object.assign(new Error('This textbook cannot be opened in the reader.'), { status: 422 });
    }
    return object.Body.transformToByteArray();
  });
}

module.exports = { MAX_TEXTBOOK_BYTES, DOWNLOAD_SECONDS, createUploadUrl, verifyUpload, createDownloadUrl, deleteFile, readFile };
