/**
 * deploy.js — deploy SkyRoute to LocalStack
 *
 * 1. Build the Vite UI → upload dist/ to S3
 * 2. Zip the Express API handler → deploy as Lambda
 * 3. Create HTTP API Gateway → route all traffic to the Lambda
 *
 * Usage:
 *   node infrastructure/deploy.js
 *   DEPLOY_VERSION=abc123 node infrastructure/deploy.js
 *
 * Outputs JSON: { uiUrl, apiUrl, lambdaArn, buildDuration }
 */

import dotenv from 'dotenv';
dotenv.config();

import {
  S3Client,
  CreateBucketCommand,
  PutObjectCommand,
  PutBucketWebsiteCommand,
  HeadBucketCommand,
} from '@aws-sdk/client-s3';
import {
  LambdaClient,
  CreateFunctionCommand,
  UpdateFunctionCodeCommand,
  GetFunctionCommand,
  CreateFunctionUrlConfigCommand,
  UpdateFunctionUrlConfigCommand,
  GetFunctionUrlConfigCommand,
  AddPermissionCommand,
} from '@aws-sdk/client-lambda';
import { readdir, readFile } from 'fs/promises';
import { execSync }          from 'child_process';
import { join, extname }     from 'path';
import { fileURLToPath }     from 'url';
import { dirname }           from 'path';
import { tmpdir }            from 'os';
import { writeFileSync, readFileSync, mkdirSync, copyFileSync } from 'fs';

const __dir      = dirname(fileURLToPath(import.meta.url));
const ROOT       = join(__dir, '..');
const SKYROUTE   = process.env.SKYROUTE_UI_PATH ?? join(ROOT, '..', 'skyroute', 'skyroute-ui');
const DIST       = join(SKYROUTE, 'dist');

const LOCALSTACK  = process.env.LOCALSTACK_ENDPOINT    ?? 'http://localhost:4566';
const REGION      = process.env.AWS_DEFAULT_REGION     ?? 'us-east-1';
const UI_BUCKET      = process.env.DEPLOY_UI_BUCKET      ?? 'skyroute-ui';
const FN_NAME        = process.env.DEPLOY_LAMBDA_NAME   ?? 'skyroute-api';
const VERSION        = process.env.DEPLOY_VERSION       ?? `v${Date.now()}`;
const UI_PUBLIC_URL  = process.env.DEPLOY_UI_PUBLIC_URL ?? `${LOCALSTACK}/${UI_BUCKET}/index.html`;

const awsConfig = {
  endpoint:        LOCALSTACK,
  region:          REGION,
  credentials:     { accessKeyId: 'test', secretAccessKey: 'test' },
  forcePathStyle:  true,   // required for S3 path-style addressing on LocalStack
};

const s3     = new S3Client(awsConfig);
const lambda = new LambdaClient(awsConfig);

// ─── Main ─────────────────────────────────────────────────────────────────────

const startedAt = Date.now();

function emit(type, payload) {
  process.stdout.write(`data: ${JSON.stringify({ type, payload, ts: new Date().toISOString() })}\n\n`);
}

async function deploy() {
  log('Starting SkyRoute deployment to LocalStack...');
  emit('deploy:start', { version: VERSION });

  // Lambda must deploy first so its URL can be baked into the UI build
  const lambdaResult = await deployLambda();
  const { lambdaArn, functionUrl: apiUrl } = lambdaResult ?? {};

  const uiUrl = await deployUI(apiUrl);

  const buildDuration = Date.now() - startedAt;
  emit('deploy:done', { uiUrl, apiUrl, lambdaArn, version: VERSION, buildDuration });
  log(`Done in ${(buildDuration / 1000).toFixed(1)}s`);
}

// ─── UI: Vite build → S3 ─────────────────────────────────────────────────────

async function deployUI(apiBaseUrl) {
  log(`Building SkyRoute UI from ${SKYROUTE}...`);
  const env = apiBaseUrl ? `VITE_API_BASE_URL=${apiBaseUrl}` : '';
  execSync(`${env} npx vite build --base=/${UI_BUCKET}/`, { cwd: SKYROUTE, stdio: 'inherit' });

  log(`Uploading UI to S3 bucket: ${UI_BUCKET}`);
  await ensureBucket(UI_BUCKET);
  await configureStaticWebsite(UI_BUCKET);

  const files = await collectFiles(DIST);
  await Promise.all(files.map((f) => uploadFile(UI_BUCKET, f)));
  log(`Uploaded ${files.length} files to s3://${UI_BUCKET}`);

  log(`UI available at: ${UI_PUBLIC_URL}`);
  emit('deploy:ui-done', { uiUrl: UI_PUBLIC_URL, fileCount: files.length });
  return UI_PUBLIC_URL;
}

async function ensureBucket(bucket) {
  try {
    await s3.send(new HeadBucketCommand({ Bucket: bucket }));
  } catch {
    await s3.send(new CreateBucketCommand({ Bucket: bucket }));
  }
}

async function configureStaticWebsite(bucket) {
  await s3.send(new PutBucketWebsiteCommand({
    Bucket:               bucket,
    WebsiteConfiguration: {
      IndexDocument: { Suffix: 'index.html' },
      ErrorDocument: { Key:    'index.html' },  // SPA fallback
    },
  }));
}

async function collectFiles(dir, base = dir) {
  const entries = await readdir(dir, { withFileTypes: true });
  const paths   = [];
  for (const e of entries) {
    const full = join(dir, e.name);
    if (e.isDirectory()) paths.push(...await collectFiles(full, base));
    else paths.push(full);
  }
  return paths;
}

async function uploadFile(bucket, filePath) {
  const key     = filePath.replace(DIST + '/', '');
  const body    = await readFile(filePath);
  await s3.send(new PutObjectCommand({
    Bucket:      bucket,
    Key:         key,
    Body:        body,
    ContentType: contentType(filePath),
  }));
}

// ─── API: zip handler → Lambda → API Gateway ─────────────────────────────────

async function deployLambda() {
  log('Packaging Lambda function...');
  const zipBuffer = packageLambda();

  let lambdaArn;
  try {
    // Function already exists — update code
    await lambda.send(new GetFunctionCommand({ FunctionName: FN_NAME }));
    log(`Updating existing Lambda: ${FN_NAME}`);
    const res = await lambda.send(new UpdateFunctionCodeCommand({
      FunctionName: FN_NAME,
      ZipFile:      zipBuffer,
    }));
    lambdaArn = res.FunctionArn;
  } catch {
    // First deploy — create function
    log(`Creating Lambda function: ${FN_NAME}`);
    const res = await lambda.send(new CreateFunctionCommand({
      FunctionName:  FN_NAME,
      Runtime:       'nodejs20.x',
      Role:          'arn:aws:iam::000000000000:role/lambda-role',
      Handler:       'lambda-handler.handler',
      Code:          { ZipFile: zipBuffer },
      Environment:   { Variables: { DEPLOY_VERSION: VERSION, STAGE: 'local', NODE_ENV: 'production' } },
      Timeout:       30,
      MemorySize:    256,
    }));
    lambdaArn = res.FunctionArn;
  }
  log(`Lambda ARN: ${lambdaArn}`);

  // Create (or update) Function URL — NONE auth + CORS so S3-hosted UI can call it
  const corsConfig = {
    AllowOrigins: ['*'],
    AllowMethods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
    AllowHeaders: ['Content-Type', 'Authorization', 'X-Requested-With'],
    MaxAge:       86400,
  };
  let functionUrl;
  try {
    const res = await lambda.send(new CreateFunctionUrlConfigCommand({
      FunctionName: FN_NAME,
      AuthType:     'NONE',
      Cors:         corsConfig,
    }));
    functionUrl = res.FunctionUrl;
  } catch (err) {
    if (err.name === 'ResourceConflictException') {
      // URL already exists — fetch it and update CORS config
      const upd = await lambda.send(new UpdateFunctionUrlConfigCommand({
        FunctionName: FN_NAME,
        AuthType:     'NONE',
        Cors:         corsConfig,
      }));
      functionUrl = upd.FunctionUrl;
    } else {
      throw err;
    }
  }

  // Allow public invocation (required for NONE auth type)
  try {
    await lambda.send(new AddPermissionCommand({
      FunctionName:  FN_NAME,
      StatementId:   'FunctionURLAllowPublicAccess',
      Action:        'lambda:InvokeFunctionUrl',
      Principal:     '*',
      FunctionUrlAuthType: 'NONE',
    }));
  } catch { /* already exists — ignore */ }

  log(`Lambda URL: ${functionUrl}`);
  emit('deploy:lambda-done', { lambdaArn, functionUrl });
  return { lambdaArn, functionUrl };
}

function packageLambda() {
  const handlerSrc = join(__dir, 'lambda-handler.js');
  const tmpDir     = join(tmpdir(), 'skyroute-lambda-pkg');
  const tmpZip     = join(tmpdir(), 'skyroute-lambda.zip');

  // Bundle handler + package.json so Lambda runtime treats the file as ESM
  mkdirSync(tmpDir, { recursive: true });
  copyFileSync(handlerSrc, join(tmpDir, 'lambda-handler.js'));
  writeFileSync(join(tmpDir, 'package.json'), JSON.stringify({ type: 'module' }));
  execSync(`zip -r "${tmpZip}" .`, { cwd: tmpDir });
  return readFileSync(tmpZip);
}

// ─── Utilities ────────────────────────────────────────────────────────────────

function contentType(file) {
  const map = {
    '.html':  'text/html; charset=utf-8',
    '.css':   'text/css',
    '.js':    'application/javascript',
    '.mjs':   'application/javascript',
    '.json':  'application/json',
    '.png':   'image/png',
    '.jpg':   'image/jpeg',
    '.svg':   'image/svg+xml',
    '.ico':   'image/x-icon',
    '.woff2': 'font/woff2',
    '.woff':  'font/woff',
    '.ttf':   'font/ttf',
    '.txt':   'text/plain',
  };
  return map[extname(file)] ?? 'application/octet-stream';
}

function log(msg) {
  process.stderr.write(`[deploy] ${msg}\n`);
}

// ─── Entry point ──────────────────────────────────────────────────────────────

deploy().catch((err) => {
  process.stderr.write(`[deploy] ERROR: ${err.message}\n${err.stack}\n`);
  process.exit(1);
});
