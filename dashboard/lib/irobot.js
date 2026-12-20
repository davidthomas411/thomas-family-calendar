// Read-only client for the iRobot cloud: sign in, then signed GET requests.
// The account email and password come from the caller (Vercel environment variables); they are never logged.
const crypto = require('crypto');

const DISCOVERY = 'https://disc-prod.iot.irobotapi.com/v1/app/discover?country_code=US';
const enc = (s) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
const sha256 = (data) => crypto.createHash('sha256').update(data).digest('hex');
const hmac = (key, data) => crypto.createHmac('sha256', key).update(data).digest();

// A stable app id per account, so repeated sign-ins look like the same installed app.
const appIdFor = (email) => {
  const h = sha256(`irobot-app:${String(email).trim().toLowerCase()}`).toUpperCase();
  return `ANDROID-${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
};

// AWS Signature Version 4 headers for a GET to API Gateway.
const signGet = (url, creds, region, now = new Date()) => {
  const u = new URL(url);
  const amzDate = now.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
  const date = amzDate.slice(0, 8);
  const path = u.pathname.split('/').map((s) => enc(decodeURIComponent(s))).join('/') || '/';
  const query = [...u.searchParams].map(([k, v]) => [enc(k), enc(v)])
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0))
    .map(([k, v]) => `${k}=${v}`).join('&');
  const signed = 'host;x-amz-date;x-amz-security-token';
  const canonical = ['GET', path, query,
    `host:${u.host}\nx-amz-date:${amzDate}\nx-amz-security-token:${creds.SessionToken}\n`, signed, sha256('')].join('\n');
  const scope = `${date}/${region}/execute-api/aws4_request`;
  const toSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256(canonical)].join('\n');
  let key = `AWS4${creds.SecretKey}`;
  for (const part of [date, region, 'execute-api', 'aws4_request']) key = hmac(key, part);
  return {
    'x-amz-date': amzDate,
    'x-amz-security-token': creds.SessionToken,
    Authorization: `AWS4-HMAC-SHA256 Credential=${creds.AccessKeyId}/${scope}, SignedHeaders=${signed}, Signature=${hmac(key, toSign).toString('hex')}`,
    'User-Agent': 'aws-sdk-android',
  };
};

const createClient = ({ email, password, appId = appIdFor(email), fetchImpl = fetch }) => ({
  appId,
  async login() {
    const disc = await (await fetchImpl(DISCOVERY, { signal: AbortSignal.timeout(15000) })).json();
    if (!disc.gigya) throw Error('The iRobot sign-in flow has changed (no account service in discovery).');
    const form = new URLSearchParams({ apiKey: disc.gigya.api_key, loginID: email, password, format: 'json', targetEnv: 'mobile', targetenv: 'mobile' });
    const account = await (await fetchImpl(`https://accounts.${disc.gigya.datacenter_domain}/accounts.login`,
      { method: 'POST', body: form, signal: AbortSignal.timeout(15000) })).json();
    if (account.errorCode) throw Error(`iRobot account sign-in failed (code ${account.errorCode}).`);
    const response = await fetchImpl(`${disc.httpBase}/v2/login`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(15000),
      body: JSON.stringify({ app_id: appId, assume_robot_ownership: '0',
        gigya: { signature: account.UIDSignature, timestamp: account.signatureTimestamp, uid: account.UID } }),
    });
    const body = await response.json().catch(() => ({}));
    if (!response.ok || !body.credentials) throw Error(`iRobot login failed (HTTP ${response.status}).`);
    const robots = {};                                                   // keep only what is needed: never the robots' own passwords
    for (const [blid, r] of Object.entries(body.robots || {})) robots[blid] = { name: r.name, sku: r.sku };
    return { region: disc.awsRegion, base: disc.httpBaseAuth, creds: body.credentials, robots };
  },
  // GET a JSON resource; with allowMissing, a 403/404 returns null instead of throwing.
  async getJson(session, path, { allowMissing = false } = {}) {
    const url = session.base + path;
    const response = await fetchImpl(url, { headers: signGet(url, session.creds, session.region), signal: AbortSignal.timeout(20000) });
    if (allowMissing && (response.status === 404 || response.status === 403)) return null;
    if (!response.ok) throw Error(`iRobot request failed (HTTP ${response.status}) for ${path.split('?')[0].replace(/[A-F0-9]{32}/g, '{robot}')}`);
    return response.json();
  },
});

module.exports = { createClient, signGet, appIdFor };
