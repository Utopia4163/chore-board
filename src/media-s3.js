/**
 * media-s3.js — media in an S3-compatible bucket (AWS, Cloudflare R2, MinIO…),
 * keyed <household>/<file>. Files go through the app, so every read is checked.
 */

'use strict';

const {
  S3Client, PutObjectCommand, GetObjectCommand, HeadObjectCommand, DeleteObjectCommand, CopyObjectCommand,
} = require('@aws-sdk/client-s3');

const missing = (err) => err?.name === 'NoSuchKey' || err?.name === 'NotFound' || err?.$metadata?.httpStatusCode === 404;

module.exports = function s3Driver({ bucket, endpoint, region, accessKeyId, secretAccessKey, pathStyle }) {
  const client = new S3Client({
    region,
    ...(endpoint && { endpoint }),
    forcePathStyle: pathStyle,
    credentials: { accessKeyId, secretAccessKey },
    // Not every S3-compatible store accepts the newer default checksums.
    requestChecksumCalculation: 'WHEN_REQUIRED',
    responseChecksumValidation: 'WHEN_REQUIRED',
  });
  return {
    name: 's3',
    async put(key, body, mime) {
      await client.send(new PutObjectCommand({ Bucket: bucket, Key: key, Body: body, ContentType: mime }));
    },
    async open(key) {
      let head;
      try { head = await client.send(new HeadObjectCommand({ Bucket: bucket, Key: key })); } catch (err) {
        if (missing(err)) return null;
        throw err;
      }
      return {
        size: head.ContentLength,
        stream: async (start, end) => (await client.send(new GetObjectCommand({
          Bucket: bucket, Key: key, Range: `bytes=${start}-${end}`,
        }))).Body,
      };
    },
    async copy(from, to) {
      await client.send(new CopyObjectCommand({ Bucket: bucket, Key: to, CopySource: `${bucket}/${from}` }));
    },
    async remove(key) { await client.send(new DeleteObjectCommand({ Bucket: bucket, Key: key })); },
    async removeFolder() { /* a bucket has no folders; files were removed one by one */ },
  };
};
