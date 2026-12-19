#!/usr/bin/env node
/**
 * Test Fixture Server for Font Changer Milestone 2
 *
 * Serves local test fixtures on loopback interfaces.
 *
 * Default ports:
 *   8080: Main test origin
 *   8081: Cross-origin test origin
 *
 * Usage:
 *   node tests/fixtures/server.js
 *   node tests/fixtures/server.js 8081
 *
 * Then open http://localhost:8080/ in Chrome with the extension loaded.
 */

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const FIXTURES_ROOT = await fs.promises.realpath(__dirname);

const LOOPBACK_HOSTS = ['127.0.0.1', '::1'];
const ALLOWED_METHODS = new Set(['GET', 'HEAD']);
const ALLOWED_CORS_HEADERS = new Set(['content-type']);

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
};

class RequestError extends Error {
  constructor(statusCode) {
    super();
    this.statusCode = statusCode;
  }
}

function parsePort(value) {
  const port = Number(value);

  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('Port must be an integer between 1 and 65535.');
  }

  return port;
}

let PORT_MAIN;

try {
  PORT_MAIN = parsePort(process.argv[2] ?? 8080);
} catch {
  console.error('Invalid port. Use a number between 1 and 65535.');
  process.exit(1);
}

const PORT_CROSS = PORT_MAIN === 8080 ? 8081 : null;
const PORTS = [PORT_MAIN, PORT_CROSS].filter(Boolean);

/*
 * CORS is restricted to the known local fixture origins.
 *
 * Normal iframe navigation does not require CORS. The allowlist exists
 * only for fixture tests that may perform cross-origin fetch requests.
 */
const ALLOWED_ORIGINS = new Set(
  PORTS.flatMap((port) => [
    `http://localhost:${port}`,
    `http://127.0.0.1:${port}`,
    `http://[::1]:${port}`,
  ]),
);

const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Cache-Control': 'no-store',
};

function applySecurityHeaders(res) {
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
    res.setHeader(name, value);
  }
}

function applyCors(req, res) {
  const origin = req.headers.origin;

  if (typeof origin !== 'string') {
    return false;
  }

  res.setHeader('Vary', 'Origin');

  if (!ALLOWED_ORIGINS.has(origin)) {
    return false;
  }

  res.setHeader('Access-Control-Allow-Origin', origin);
  return true;
}

function sendText(res, statusCode, message, method = 'GET') {
  const body = Buffer.from(`${message}\n`, 'utf8');

  res.writeHead(statusCode, {
    'Content-Type': 'text/plain; charset=utf-8',
    'Content-Length': body.length,
  });

  res.end(method === 'HEAD' ? undefined : body);
}

function getRawPath(requestTarget) {
  if (typeof requestTarget !== 'string' || !requestTarget.startsWith('/')) {
    throw new RequestError(400);
  }

  // Reject authority-form and network-path request targets.
  if (requestTarget.startsWith('//')) {
    throw new RequestError(400);
  }

  // Ignore query strings and fragments when resolving fixture files.
  const delimiter = requestTarget.search(/[?#]/);
  const rawPath = delimiter === -1
    ? requestTarget
    : requestTarget.slice(0, delimiter);

  let decodedPath;

  try {
    decodedPath = decodeURIComponent(rawPath);
  } catch {
    throw new RequestError(400);
  }

  if (
    !decodedPath.startsWith('/') ||
    decodedPath.startsWith('//') ||
    /[\\\u0000-\u001f\u007f]/.test(decodedPath) ||
    decodedPath.includes(':')
  ) {
    throw new RequestError(400);
  }

  const segments = decodedPath.split('/').filter(Boolean);

  // Reject traversal after decoding so encoded separators and dot segments
  // cannot bypass this check.
  if (segments.some((segment) => segment === '.' || segment === '..')) {
    throw new RequestError(403);
  }

  return { decodedPath, segments };
}

function assertInsideFixtures(targetPath) {
  const relativePath = path.relative(FIXTURES_ROOT, targetPath);

  const isInside =
    relativePath === '' ||
    (
      relativePath !== '..' &&
      !relativePath.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relativePath)
    );

  if (!isInside) {
    throw new RequestError(403);
  }
}

async function resolveFixtureFile(requestTarget) {
  const { segments } = getRawPath(requestTarget);

  const candidate = path.resolve(FIXTURES_ROOT, ...segments);
  assertInsideFixtures(candidate);

  let resolvedPath;

  try {
    resolvedPath = await fs.promises.realpath(candidate);
  } catch (error) {
    // Preserve the original extensionless URL behavior.
    if (
      (error.code === 'ENOENT' || error.code === 'ENOTDIR') &&
      !path.extname(candidate)
    ) {
      resolvedPath = await fs.promises.realpath(`${candidate}.html`);
    } else {
      throw error;
    }
  }

  // Resolve symlinks before checking containment.
  // Symlinks pointing outside the fixtures directory are not served.
  assertInsideFixtures(resolvedPath);

  let stats = await fs.promises.stat(resolvedPath);

  if (stats.isDirectory()) {
    resolvedPath = await fs.promises.realpath(
      path.join(resolvedPath, 'index.html'),
    );

    assertInsideFixtures(resolvedPath);
    stats = await fs.promises.stat(resolvedPath);
  } else if (!path.extname(candidate)) {
    // Match the previous behavior: extensionless file requests use .html.
    resolvedPath = await fs.promises.realpath(`${candidate}.html`);

    assertInsideFixtures(resolvedPath);
    stats = await fs.promises.stat(resolvedPath);
  }

  if (!stats.isFile()) {
    throw new RequestError(404);
  }

  return resolvedPath;
}

async function readFixtureFile(filePath, includeBody) {
  // Open the canonical path and reject a final-component symlink where
  // the platform supports O_NOFOLLOW.
  const flags =
    fs.constants.O_RDONLY |
    (fs.constants.O_NOFOLLOW ?? 0);

  const handle = await fs.promises.open(filePath, flags);

  try {
    const stats = await handle.stat();

    if (!stats.isFile()) {
      throw new RequestError(404);
    }

    const body = includeBody ? await handle.readFile() : null;

    return {
      size: stats.size,
      body,
    };
  } finally {
    await handle.close();
  }
}

function getResponseStatus(error) {
  if (error instanceof RequestError) {
    return error.statusCode;
  }

  if (error.code === 'ENOENT' || error.code === 'ENOTDIR') {
    return 404;
  }

  if (
    error.code === 'EACCES' ||
    error.code === 'EPERM' ||
    error.code === 'ELOOP'
  ) {
    return 403;
  }

  return 500;
}

function statusMessage(statusCode) {
  switch (statusCode) {
    case 400:
      return '400 Bad Request';
    case 403:
      return '403 Forbidden';
    case 404:
      return '404 Not Found';
    case 405:
      return '405 Method Not Allowed';
    default:
      return '500 Internal Server Error';
  }
}

function appendVary(res, value) {
  const current = res.getHeader('Vary');

  if (!current) {
    res.setHeader('Vary', value);
    return;
  }

  const values = String(current)
    .split(',')
    .map((item) => item.trim().toLowerCase());

  if (!values.includes(value.toLowerCase())) {
    res.setHeader('Vary', `${current}, ${value}`);
  }
}

function handleOptions(req, res, originAllowed) {
  if (!originAllowed) {
    sendText(res, 403, '403 Forbidden');
    return;
  }

  const requestedMethod = req.headers[
    'access-control-request-method'
  ];

  if (
    typeof requestedMethod === 'string' &&
    !ALLOWED_METHODS.has(requestedMethod.toUpperCase())
  ) {
    sendText(res, 403, '403 Forbidden');
    return;
  }

  const requestedHeaders = String(
    req.headers['access-control-request-headers'] ?? '',
  )
    .split(',')
    .map((header) => header.trim().toLowerCase())
    .filter(Boolean);

  if (
    requestedHeaders.some((header) => !ALLOWED_CORS_HEADERS.has(header))
  ) {
    sendText(res, 403, '403 Forbidden');
    return;
  }

  appendVary(res, 'Access-Control-Request-Method');
  appendVary(res, 'Access-Control-Request-Headers');

  res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD');

  if (requestedHeaders.length > 0) {
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  }

  res.setHeader('Access-Control-Max-Age', '600');
  res.writeHead(204);
  res.end();
}

function createServer(port, label) {
  return http.createServer(async (req, res) => {
    applySecurityHeaders(res);

    const originAllowed = applyCors(req, res);

    if (req.method === 'OPTIONS') {
      handleOptions(req, res, originAllowed);
      console.log(`[${label}:${port}] OPTIONS ${res.statusCode}`);
      return;
    }

    if (!ALLOWED_METHODS.has(req.method)) {
      res.setHeader('Allow', 'GET, HEAD, OPTIONS');
      sendText(res, 405, '405 Method Not Allowed', req.method);
      console.log(`[${label}:${port}] ${req.method} 405`);
      return;
    }

    try {
      const filePath = await resolveFixtureFile(req.url);
      const { size, body } = await readFixtureFile(
        filePath,
        req.method !== 'HEAD',
      );

      const contentType =
        MIME_TYPES[path.extname(filePath).toLowerCase()] ||
        'application/octet-stream';

      res.writeHead(200, {
        'Content-Type': contentType,
        'Content-Length': body === null ? size : body.length,
      });

      res.end(body ?? undefined);

      const relativePath = path.relative(FIXTURES_ROOT, filePath);
      const safeRelativePath = relativePath
        .split(path.sep)
        .join('/');

      // Log only the resolved fixture-relative path.
      // Never log the raw request URL or its query parameters.
      console.log(
        `[${label}:${port}] ${req.method} 200 /${safeRelativePath}`,
      );
    } catch (error) {
      const statusCode = getResponseStatus(error);

      if (statusCode === 500) {
        // Do not print exception messages or filesystem paths.
        console.error(
          `[${label}:${port}] Internal server error (${error.code ?? 'unknown'}).`,
        );
      }

      sendText(
        res,
        statusCode,
        statusMessage(statusCode),
        req.method,
      );

      // Do not print the requested path for failed or rejected requests.
      console.log(`[${label}:${port}] ${req.method} ${statusCode}`);
    }
  });
}

const activeServers = [];

function listen(server, port, host) {
  return new Promise((resolve, reject) => {
    const onError = (error) => {
      server.off('listening', onListening);
      reject(error);
    };

    const onListening = () => {
      server.off('error', onError);
      resolve();
    };

    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, host);
  });
}

async function startOnHost(port, label, host, optional = false) {
  const server = createServer(port, label);

  try {
    await listen(server, port, host);
  } catch (error) {
    if (
      optional &&
      ['EAFNOSUPPORT', 'EADDRNOTAVAIL', 'EPROTONOSUPPORT'].includes(error.code)
    ) {
      console.warn(
        `[${label}:${port}] IPv6 loopback is unavailable; continuing with IPv4.`,
      );
      return;
    }

    throw error;
  }

  server.on('error', (error) => {
    console.error(
      `[${label}:${port}] Server error (${error.code ?? 'unknown'}).`,
    );
    process.exitCode = 1;
  });

  activeServers.push(server);
}

async function startFixturePort(port, label) {
  // Bind explicitly to loopback addresses rather than all network interfaces.
  await startOnHost(port, label, '127.0.0.1');
  await startOnHost(port, label, '::1', true);

  console.log(
    `\n${label} test server listening on loopback port ${port}.`,
  );
  console.log(`  http://localhost:${port}/`);
  console.log(`  http://127.0.0.1:${port}/`);
}

async function closeServers() {
  await Promise.all(
    activeServers.map(
      (server) =>
        new Promise((resolve) => {
          server.close(() => resolve());
        }),
    ),
  );
}

let shuttingDown = false;

async function shutdown(signal) {
  if (shuttingDown) {
    return;
  }

  shuttingDown = true;
  console.log(`\nReceived ${signal}; stopping fixture servers...`);

  await closeServers();
}

process.once('SIGINT', () => {
  void shutdown('SIGINT');
});

process.once('SIGTERM', () => {
  void shutdown('SIGTERM');
});

try {
  await startFixturePort(PORT_MAIN, 'MAIN');

  if (PORT_CROSS !== null) {
    await startFixturePort(PORT_CROSS, 'CROSS');
    console.log(
      `\nCross-origin fixture: http://localhost:${PORT_CROSS}/cross-origin.html`,
    );
  }

  console.log('\nPress Ctrl+C to stop the fixture servers.\n');
} catch (error) {
  console.error(
    `Unable to start fixture server (${error.code ?? 'unknown error'}).`,
  );

  await closeServers();
  process.exitCode = 1;
}

