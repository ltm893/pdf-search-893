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

  // Archive PDFs (BOX001/file.pdf). deploy.sh creates {id}-pdf-docs when it is missing.
  // The stack imports this bucket and does not delete it. Dropbox lists {id}-private.
  docsBucket: "your-id-here-pdf-docs",
};
