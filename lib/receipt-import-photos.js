const { S3Client, PutObjectCommand, HeadObjectCommand } = require('@aws-sdk/client-s3');

const MAX_PHOTO_BYTES = 8 * 1024 * 1024;
const PNG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const JPEG = Buffer.from([255, 216, 255]);

function imageType(bytes) {
  if (bytes.length <= PNG.length || bytes.length > MAX_PHOTO_BYTES) return null;
  if (bytes.slice(0, PNG.length).equals(PNG)) return 'image/png';
  if (bytes.slice(0, JPEG.length).equals(JPEG)) return 'image/jpeg';
  return null;
}

function receiptImportPhotos(config) {
  const rawBucket = config.RECEIPT_IMPORT_RAW_BUCKET;
  const processedBucket = config.RECEIPT_IMPORT_PROCESSED_BUCKET;
  if (!rawBucket || !processedBucket) return null;
  const client = new S3Client({ region: config.AWS_REGION || 'us-west-1', maxAttempts: 2 });
  return {
    async upload(key, bytes, contentType) {
      await client.send(new PutObjectCommand({ Bucket: rawBucket, Key: `unprocessed/${key}`, Body: bytes, ContentType: contentType }));
    },
    async isProcessed(key) {
      try {
        await client.send(new HeadObjectCommand({ Bucket: processedBucket, Key: key }));
        return true;
      } catch (error) {
        if (error.name === 'NotFound' || (error.$metadata && error.$metadata.httpStatusCode === 404)) return false;
        throw error;
      }
    },
  };
}

module.exports = { MAX_PHOTO_BYTES, imageType, receiptImportPhotos };
