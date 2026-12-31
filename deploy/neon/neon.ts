import { defineConfig } from "@neon/config/v1";

export default defineConfig({
  buckets: { media: {} },
  functions: {
    chores: {
      name: "chore board",
      source: "./dist",
      bundler: "none",
      env: {
        APP_URL: { value: process.env.APP_URL, required: true },
        HOUSEHOLD_CREATION: "closed",
        TRUST_PROXY: "1",
        MEDIA_DRIVER: "s3",
        S3_BUCKET: "media",
        DATA_DIR: "/tmp/chores",
      },
    },
  },
});
