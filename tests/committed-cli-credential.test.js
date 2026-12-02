import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import https from 'node:https';
import crypto from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

const CONFIG_PATH = '.badge-cli-config.json';
const PLACEHOLDER_KEYS = new Set(['', 'your_api_key_here', 'PLACEHOLDER_API_KEY']);

function readTrackedCliConfig() {
  const listed = spawnSync('git', ['ls-files', '--', CONFIG_PATH], { encoding: 'utf8' });
  assert.equal(listed.status, 0, 'git ls-files failed');
  if (!listed.stdout.trim()) {
    return null;
  }

  const show = spawnSync('git', ['show', `:${CONFIG_PATH}`], { encoding: 'utf8' });
  assert.equal(show.status, 0, 'tracked CLI config could not be read from the index');
  const parsed = JSON.parse(show.stdout);
  return { parsed, tracked: true };
}

function trackedApiKey(config) {
  if (!config?.tracked) return null;
  const value = config.parsed?.apiKey;
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (PLACEHOLDER_KEYS.has(trimmed)) return null;
  return trimmed;
}

function listFiles(dir) {
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listFiles(full));
    else out.push(path.relative(dir, full));
  }
  return out.sort();
}

function listen(server, host) {
  return new Promise((resolve) => {
    server.listen(0, host, () => resolve(server.address().port));
  });
}

async function pickPort() {
  const probe = http.createServer();
  const port = await listen(probe, '127.0.0.1');
  await new Promise((resolve, reject) => probe.close((err) => (err ? reject(err) : resolve())));
  return port;
}

function writeLocalCert(dir) {
  const key = path.join(dir, 'key.pem');
  const cert = path.join(dir, 'cert.pem');
  const result = spawnSync('openssl', [
    'req', '-x509', '-newkey', 'rsa:2048',
    '-keyout', key,
    '-out', cert,
    '-days', '1',
    '-nodes',
    '-subj', '/CN=127.0.0.1'
  ], { stdio: 'ignore' });
  assert.equal(result.status, 0, 'openssl could not create a local certificate');
  return { key, cert };
}

test('git ignore list includes the CLI config file', () => {
  const lines = fs.readFileSync('.gitignore', 'utf8').split(/\r?\n/).map((line) => line.trim());
  assert.ok(
    lines.includes(CONFIG_PATH),
    `${CONFIG_PATH} must be listed in .gitignore`
  );
});

test('git index does not track the CLI config file', () => {
  const config = readTrackedCliConfig();
  assert.equal(Boolean(config?.tracked), false, `${CONFIG_PATH} must not be tracked`);
  assert.equal(
    trackedApiKey(config) === null,
    true,
    `tracked ${CONFIG_PATH} must not contain an apiKey`
  );
});

test('a tracked CLI apiKey must not sign badges, write trust records, or fetch private URLs', async () => {
  const apiKey = trackedApiKey(readTrackedCliConfig());
  if (!apiKey) {
    return;
  }

  const hits = [];
  const httpSink = http.createServer((req, res) => {
    hits.push({ scheme: 'http', url: req.url });
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({
      '@context': 'https://w3id.org/openbadges/v2',
      type: 'Assertion',
      id: `http://${req.headers.host}${req.url}`,
      issuer: `http://${req.headers.host}/issuer.json`,
      name: 'sink'
    }));
  });

  const certDir = fs.mkdtempSync(path.join(os.tmpdir(), 'badge-cert-'));
  const { key, cert } = writeLocalCert(certDir);
  const httpsSink = https.createServer({
    key: fs.readFileSync(key),
    cert: fs.readFileSync(cert)
  }, (req, res) => {
    hits.push({ scheme: 'https', url: req.url });
    const host = req.headers.host;
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({
      id: `https://${host}/.well-known/openbadges-issuer.json`,
      type: 'Profile',
      name: 'Internal Trust Overwrite',
      url: `https://${host}/`
    }));
  });

  const httpPort = await listen(httpSink, '127.0.0.1');
  const httpsPort = await listen(httpsSink, '127.0.0.1');
  const appPort = await pickPort();
  const uploads = fs.mkdtempSync(path.join(os.tmpdir(), 'badge-uploads-'));
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519', {
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
  });

  const child = spawn('node', ['server.js'], {
    cwd: process.cwd(),
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      TMPDIR: process.env.TMPDIR || os.tmpdir(),
      NODE_ENV: 'production',
      PORT: String(appPort),
      API_KEY: apiKey,
      PUBLIC_DOMAIN: 'sign.test.invalid',
      DEFAULT_PRIVATE_KEY: privateKey,
      DEFAULT_PUBLIC_KEY: publicKey,
      UPLOADS_DIR: uploads,
      NODE_TLS_REJECT_UNAUTHORIZED: '0'
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });

  let output = '';
  child.stdout.on('data', (chunk) => {
    output += chunk.toString();
  });
  child.stderr.on('data', (chunk) => {
    output += chunk.toString();
  });

  try {
    let ready = false;
    for (let attempt = 0; attempt < 40; attempt += 1) {
      if (output.includes('running on port')) {
        ready = true;
        break;
      }
      if (child.exitCode !== null) break;
      await delay(100);
    }

    assert.equal(
      ready,
      true,
      'Tracked CLI config still has an apiKey, but server.js exited before listen. Remove the tracked file and ignore it. Route checks never ran.'
    );

    const base = `http://127.0.0.1:${appPort}`;
    const privateHttp = `http://127.0.0.1:${httpPort}`;
    const privateDomain = `127.0.0.1:${httpsPort}`;

    async function call(method, urlPath, body, key) {
      const response = await fetch(base + urlPath, {
        method,
        headers: {
          'content-type': 'application/json',
          'X-API-Key': key
        },
        body: body === undefined ? undefined : JSON.stringify(body)
      });
      const text = await response.text();
      let parsed = null;
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = null;
      }
      return { status: response.status, parsed };
    }

    const filesBefore = listFiles(uploads);
    const hitsBeforePlaceholder = hits.length;
    const denied = await call('POST', '/api/sign-badge', {
      badgeData: { name: 'placeholder' },
      domain: 'sign.test.invalid'
    }, 'PLACEHOLDER_API_KEY');
    assert.equal(denied.status, 401);
    assert.equal(hits.length, hitsBeforePlaceholder);
    assert.deepEqual(listFiles(uploads), filesBefore);

    const hitsBefore = hits.length;
    const badge = {
      id: 'urn:badge:arbitrary',
      name: 'attacker chosen',
      type: ['VerifiableCredential']
    };

    const signed = await call('POST', '/api/sign-badge', {
      badgeData: badge,
      domain: 'sign.test.invalid'
    }, apiKey);
    assert.equal(signed.status, 401, 'sign-badge must reject the tracked CLI apiKey');
    assert.equal(signed.parsed?.signature, undefined);

    const cached = await call('POST', '/api/cache-public-key', {
      issuerUrl: `${privateHttp}/issuer.json`
    }, apiKey);
    assert.equal(cached.status, 401, 'cache-public-key must reject the tracked CLI apiKey');

    const badgeFetch = await call(
      'GET',
      `/api/verify/badge/${encodeURIComponent(`${privateHttp}/badge.json`)}`,
      undefined,
      apiKey
    );
    assert.equal(badgeFetch.status, 401, 'verify badge must reject the tracked CLI apiKey');

    const issuerFetch = await call(
      'GET',
      `/api/verify/issuer/${encodeURIComponent(`${privateHttp}/issuer.json`)}`,
      undefined,
      apiKey
    );
    assert.equal(issuerFetch.status, 401, 'verify issuer must reject the tracked CLI apiKey');

    const issuerVerify = await call('POST', '/api/issuers/verify', {
      domain: privateDomain
    }, apiKey);
    assert.equal(issuerVerify.status, 401, 'issuer verify must reject the tracked CLI apiKey');

    const reverify = await call(
      'POST',
      `/api/issuers/${encodeURIComponent(privateDomain)}/reverify`,
      {},
      apiKey
    );
    assert.equal(reverify.status, 401, 'issuer reverify must reject the tracked CLI apiKey');

    const otherRoutes = [
      ['GET', '/api/badge-files', undefined],
      ['GET', '/api/metrics', undefined],
      ['GET', `/api/validate-issuer-domain?url=${encodeURIComponent(`${privateHttp}/issuer.json`)}`, undefined],
      ['GET', '/api/issuers', undefined],
      ['GET', '/api/issuers/sign.test.invalid', undefined],
      ['POST', '/api/issuer', { id: 'https://sign.test.invalid/issuer', name: 'n', url: 'https://sign.test.invalid' }],
      ['POST', '/api/badge-class', { id: 'https://sign.test.invalid/class', name: 'n', description: 'd', criteria: 'c', issuer: 'https://sign.test.invalid/issuer' }],
      ['POST', '/api/credential-subject', { id: 'https://sign.test.invalid/subject', name: 'n', badge: 'https://sign.test.invalid/class' }]
    ];

    for (const [method, urlPath, body] of otherRoutes) {
      const result = await call(method, urlPath, body, apiKey);
      assert.equal(result.status, 401, `${method} ${urlPath} must reject the tracked CLI apiKey`);
    }

    assert.deepEqual(hits.slice(hitsBefore), [], 'tracked CLI apiKey must not cause a private URL fetch');
    assert.deepEqual(listFiles(uploads), filesBefore, 'tracked CLI apiKey must not create or update files');
  } finally {
    child.kill('SIGKILL');
    httpSink.close();
    httpsSink.close();
    fs.rmSync(certDir, { recursive: true, force: true });
    fs.rmSync(uploads, { recursive: true, force: true });
  }
});
