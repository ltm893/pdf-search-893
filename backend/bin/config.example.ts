// backend/bin/config.example.ts
// Copy to config.ts and fill in your values. config.ts is gitignored.
//
//   cp backend/bin/config.example.ts backend/bin/config.ts

export const config = {
  // id is read from the sibling cognito-s3-stack-893/base/bin/config.ts.
  // Set id here only to keep an already-deployed stack name.

  awsRegion: "us-east-1",

  // Cognito User Pool ID — from cognito-s3-stack-893 base_outputs.json
  userPoolId: "us-east-1_XXXXXXXXX",

  // Existing S3 bucket of scanned PDFs — imported, never created or deleted.
  docsBucket: "your-id-here-private",
};
