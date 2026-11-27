'use strict';

const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { createEmailService, extractAddresses, normalizeEmail } = require('./core/email-service');
const { safeEqual, isAdminRequest, isBrowserSession, hasVipAccess, isTrustedBrowserId, browserRequestID } = require('./core/access');
const { requestDomain, apiDomain, addressBelongsToDomain, messageBelongsToDomain, mailboxForDomain } = require('./core/domain');
const { getClientContext } = require('./core/client-context');
const chatTransactional=require('./core/chat-transactional-auth');
const { createBrowserAuth } = require('./core/browser-auth');
const { analyzeEmailHtml, sanitizeEmailHtml, qrSvg } = require('./core/message-tools');
const { createEmailAbusePolicy } = require('./core/abuse-policy');
const { createEmailDeliverabilityEngine } = require('./core/deliverability-engine');
const { createEmailRuntimeMonitor } = require('./core/runtime-monitor');
const { createEmailBackupStorageManager } = require('./core/backup-storage-manager');
const { createEmailUnsubscribeService } = require('./core/unsubscribe-service');
const { createGooglePlayBilling } = require('./core/google-play-billing');
const { hasPermission, httpPermission } = require('./core/tenant-access');
const { createEmbedMetrics, publicHost, loadOrCreateEmbedSigningKey } = require('./core/embed-metrics');
const { createMobileAnalytics } = require('./core/mobile-analytics');

module.exports = function init(site) {
    const { createSmtpOutboundTransport } = require('./core/smtp-outbound');
    const sendmail = createSmtpOutboundTransport({ logger: (message) => site.log('[smtp-outbound] ' + message) });
    const policy = site.emailAbusePolicy || createEmailAbusePolicy({
        filePath: process.env.EMAIL_POLICY_FILE || path.join(site.cwd, 'localStorage', 'email-abuse-policy.json'),
        initial: {
            blockFrom: process.env.EMAIL_BLOCK_FROM,
            allowFrom: process.env.EMAIL_ALLOW_FROM,
            blockFromDomains: process.env.EMAIL_BLOCK_FROM_DOMAINS,
            allowFromDomains: process.env.EMAIL_ALLOW_FROM_DOMAINS,
            blockTo: process.env.EMAIL_BLOCK_TO,
            allowTo: process.env.EMAIL_ALLOW_TO,
            blockToDomains: process.env.EMAIL_BLOCK_TO_DOMAINS,
            allowToDomains: process.env.EMAIL_ALLOW_TO_DOMAINS,
            blockIPs: process.env.EMAIL_BLOCK_IPS,
            allowIPs: process.env.EMAIL_ALLOW_IPS,
            blockSubject: process.env.EMAIL_BLOCK_SUBJECT,
            ignoreFrom: process.env.EMAIL_IGNORE_FROM,
            ignoreSubject: process.env.EMAIL_IGNORE_SUBJECT,
            blockOutboundFrom: process.env.EMAIL_BLOCK_OUTBOUND_FROM,
            allowOutboundFrom: process.env.EMAIL_ALLOW_OUTBOUND_FROM,
            blockOutboundTo: process.env.EMAIL_BLOCK_OUTBOUND_TO,
            allowOutboundTo: process.env.EMAIL_ALLOW_OUTBOUND_TO,
            blockOutboundDomains: process.env.EMAIL_BLOCK_OUTBOUND_DOMAINS,
            allowOutboundDomains: process.env.EMAIL_ALLOW_OUTBOUND_DOMAINS,
        },
    });
    site.emailAbusePolicy = policy;
    site.emailDeliverability = site.emailDeliverability || createEmailDeliverabilityEngine({
        baseDir: process.env.EMAIL_DELIVERABILITY_DIR || path.join(site.cwd, 'localStorage', 'email-deliverability'),
        logger: (message) => site.log(message),
    });
    site.emailRuntimeMonitor = site.emailRuntimeMonitor || createEmailRuntimeMonitor();
    site.emailUnsubscribe = site.emailUnsubscribe || createEmailUnsubscribeService({
        deliverability: site.emailDeliverability,
        baseDir: process.env.EMAIL_UNSUBSCRIBE_DIR || path.join(site.cwd, 'localStorage', 'email-unsubscribe'),
        publicOrigin: site.emailInstance?.get?.().network.publicOrigin || process.env.EMAIL_PUBLIC_ORIGIN || 'https://emails.social-browser.com',
        monitor: site.emailRuntimeMonitor,
    });
    const service = site.emailService || createEmailService({
        sendmail,
        dataDir: path.join(site.cwd, 'localStorage', 'email-files'),
        vipPath: path.join(site.cwd, 'localStorage', 'vip-email-list.json'),
        maxMessages: Number(process.env.EMAIL_MAX_MESSAGES || 100000),
        logger: (message) => site.log(message),
        abusePolicy: policy,
        deliverability: site.emailDeliverability,
        unsubscribe: site.emailUnsubscribe,
        monitor: site.emailRuntimeMonitor,
    });

    site.emailService = service;
    site.emailStore = service.store;
    const mobileAnalytics = createMobileAnalytics({
        baseDir: process.env.EMAIL_MOBILE_ANALYTICS_DIR || path.join(site.cwd, 'localStorage', 'mobile-analytics'),
    });
    site.mobileAnalytics = mobileAnalytics;

    // Mobile mailbox ownership is separate from Google Play entitlement.
    // Google Play proves that Pro features may be used; ownerToken proves
    // that this device/app instance owns one specific generated mailbox.
    const ownershipFile = process.env.EMAIL_OWNERSHIP_FILE || path.join(site.cwd, 'localStorage', 'email-mailbox-ownership.json');
    const deletedForMailboxFile = process.env.EMAIL_MAILBOX_DELETIONS_FILE || path.join(site.cwd, 'localStorage', 'email-mailbox-deletions.json');
    const ownership = new Map();
    const deletedForMailbox = new Map();

    function readJsonFile(filePath, fallback) {
        try { return JSON.parse(fs.readFileSync(filePath, 'utf8')); } catch (_) { return fallback; }
    }

    function writeJsonFile(filePath, value) {
        fs.mkdirSync(path.dirname(filePath), { recursive: true });
        const tmp = filePath + '.tmp';
        fs.writeFileSync(tmp, JSON.stringify(value, null, 2), { mode: 0o600 });
        fs.renameSync(tmp, filePath);
    }

    function loadOwnershipState() {
        const saved = readJsonFile(ownershipFile, { mailboxes: {} });
        for (const [email, doc] of Object.entries(saved?.mailboxes || {})) {
            const normalized = normalizeEmail(email);
            const hash = String(doc?.tokenHash || '');
            if (normalized && hash) {
                ownership.set(normalized, {
                    tokenHash: hash,
                    createdAt: doc?.createdAt || '',
                    proOnly: doc?.proOnly === true,
                });
            }
        }
        const deleted = readJsonFile(deletedForMailboxFile, { mailboxes: {} });
        for (const [email, values] of Object.entries(deleted?.mailboxes || {})) {
            const normalized = normalizeEmail(email);
            if (!normalized || !Array.isArray(values)) continue;
            deletedForMailbox.set(normalized, new Set(values.map(String).filter(Boolean)));
        }
    }

    function persistOwnership() {
        const mailboxes = {};
        for (const [email, doc] of ownership) mailboxes[email] = doc;
        writeJsonFile(ownershipFile, { version: 1, mailboxes });
    }

    function persistMailboxDeletions() {
        const mailboxes = {};
        for (const [email, values] of deletedForMailbox) {
            if (values.size) mailboxes[email] = Array.from(values);
        }
        writeJsonFile(deletedForMailboxFile, { version: 1, mailboxes });
    }

    function hashOwnershipToken(token) {
        return crypto.createHash('sha256').update(String(token || ''), 'utf8').digest('hex');
    }

    function issueOwnershipToken(email, options = {}) {
        const normalized = normalizeEmail(email);
        if (!normalized) return '';
        const token = crypto.randomBytes(32).toString('base64url');
        ownership.set(normalized, {
            tokenHash: hashOwnershipToken(token),
            createdAt: new Date().toISOString(),
            proOnly: options.proOnly === true,
        });
        persistOwnership();
        return token;
    }

    function verifyOwnershipToken(email, token) {
        const normalized = normalizeEmail(email);
        const record = ownership.get(normalized);
        if (!normalized || !record || !token) return false;
        const expected = Buffer.from(String(record.tokenHash), 'hex');
        const actual = Buffer.from(hashOwnershipToken(token), 'hex');
        return expected.length === actual.length && expected.length > 0 && crypto.timingSafeEqual(expected, actual);
    }

    function isProOnlyMailbox(email) {
        const normalized = normalizeEmail(email);
        return !!(normalized && ownership.get(normalized)?.proOnly === true);
    }

    function isDeletedForMailbox(email, guid) {
        const normalized = normalizeEmail(email);
        const key = String(guid || '');
        return !!(normalized && key && deletedForMailbox.get(normalized)?.has(key));
    }

    function markDeletedForMailbox(email, guid) {
        const normalized = normalizeEmail(email);
        const key = String(guid || '');
        if (!normalized || !key) return;
        let set = deletedForMailbox.get(normalized);
        if (!set) deletedForMailbox.set(normalized, set = new Set());
        set.add(key);
        persistMailboxDeletions();
    }

    function proOnlyMailboxFromMessage(message) {
        if (!message) return '';
        const recipients = [
            ...extractAddresses(message.to || ''),
            ...extractAddresses(message.cc || ''),
        ].map(normalizeEmail).filter(Boolean);
        return recipients.find(isProOnlyMailbox) || '';
    }

    function makeProRequiredMessage(email) {
        const normalized = normalizeEmail(email);
        const hash = crypto.createHash('sha256').update('vip-temp-mail-pro-required:' + normalized).digest('hex');
        return {
            id: Number.parseInt(hash.slice(0, 12), 16),
            guid: 'pro-required-' + hash.slice(0, 32),
            from: 'VIP Temp Mail <no-reply@egytag.com>',
            to: normalized,
            cc: '',
            subject: 'VIP Temp Mail Pro required',
            text: 'This mailbox is protected by VIP Temp Mail Pro. Restore or verify your Google Play purchase in the app to access it.',
            html: '<div style="font-family:Arial,sans-serif;padding:20px;line-height:1.6"><h2 style="margin:0 0 12px">VIP Temp Mail Pro required</h2><p>This mailbox is protected by <strong>VIP Temp Mail Pro</strong>.</p><p>Restore or verify your Google Play purchase in the app to access it.</p></div>',
            date: new Date().toISOString(),
            folder: 'inbox',
            status: 'read',
            read: true,
            favorite: false,
            attachments: [],
            hasAttachments: false,
            proRequired: true,
            virtual: true,
        };
    }

    function proRequiredResponse(email, base = {}) {
        const doc = makeProRequiredMessage(email);
        return {
            ...base,
            done: true,
            list: [doc],
            count: 1,
            doc,
            message: doc,
            id: doc.id,
            guid: doc.guid,
            proRequired: true,
            proOnly: true,
        };
    }

    loadOwnershipState();

    const googlePlayBilling = site.googlePlayBilling || createGooglePlayBilling();
    site.googlePlayBilling = googlePlayBilling;

    function googlePlayBillingEnforced() {
        return String(process.env.GOOGLE_PLAY_BILLING_ENFORCE || '').trim().toLowerCase() === 'true';
    }

    function purchaseTokenFrom(req, data = {}) {
        return String(
            req?.headers?.['x-google-play-purchase-token'] ||
            data.purchaseToken ||
            data.googlePlayPurchaseToken ||
            ''
        ).trim();
    }

    async function authorizeProPurchase(req, data = {}) {
        if (!googlePlayBillingEnforced()) {
            return { allowed: true, legacyCompatibility: true, configured: googlePlayBilling.isConfigured() };
        }
        if (!googlePlayBilling.isConfigured()) {
            return {
                allowed: false,
                status: 503,
                code: 'GOOGLE_PLAY_NOT_CONFIGURED',
                error: 'Google Play verification is temporarily unavailable.',
            };
        }
        const purchaseToken = purchaseTokenFrom(req, data);
        if (!purchaseToken) {
            return {
                allowed: false,
                status: 403,
                code: 'PRO_PURCHASE_REQUIRED',
                error: 'VIP Temp Mail Pro purchase verification is required.',
            };
        }
        try {
            const verification = await googlePlayBilling.verifyAndAcknowledge(
                purchaseToken,
                process.env.GOOGLE_PLAY_PRO_PRODUCT_ID || 'vip_temp_mail_pro_lifetime'
            );
            if (!verification.valid) {
                return {
                    allowed: false,
                    status: 403,
                    code: 'PRO_PURCHASE_INVALID',
                    error: 'Google Play does not report an active VIP Temp Mail Pro purchase.',
                };
            }
            return { allowed: true, verification };
        } catch (error) {
            return {
                allowed: false,
                status: Number(error?.status || 503),
                code: error?.code || 'GOOGLE_PLAY_VERIFY_FAILED',
                error: error?.message || 'Could not verify the Google Play purchase.',
            };
        }
    }

    // Legacy/mobile message-reference bridge. The website opens messages by GUID,
    // while published mobile clients open the same row by numeric `id`. Remember
    // the exact GUID that was returned by /api/emails/all so a later {id} view
    // request is resolved through the same GUID-based read path as the website.
    const legacyViewRefs = new Map();
    const legacyViewRefTtlMs = 60 * 60 * 1000;
    const legacyViewRefMax = 50000;

    function legacyRefKey(scope, id) {
        const left = String(scope || '').trim().toLowerCase();
        const right = String(id ?? '').trim();
        return left && right ? left + '::' + right : '';
    }

    function rememberLegacyViewRef(scope, id, guid) {
        const key = legacyRefKey(scope, id);
        const value = String(guid || '').trim();
        if (!key || !value) return;
        // Keep the first result from the date-desc inbox list for an ambiguous
        // legacy id. Refresh its TTL on subsequent inbox loads.
        const existing = legacyViewRefs.get(key);
        legacyViewRefs.set(key, { guid: existing?.guid || value, expiresAt: Date.now() + legacyViewRefTtlMs });
        if (legacyViewRefs.size > legacyViewRefMax) {
            const now = Date.now();
            for (const [k, ref] of legacyViewRefs) {
                if (!ref || ref.expiresAt <= now || legacyViewRefs.size > legacyViewRefMax) legacyViewRefs.delete(k);
                if (legacyViewRefs.size <= legacyViewRefMax) break;
            }
        }
    }

    function resolveLegacyViewRef(scopes, id) {
        const now = Date.now();
        for (const scope of scopes || []) {
            const key = legacyRefKey(scope, id);
            if (!key) continue;
            const ref = legacyViewRefs.get(key);
            if (!ref) continue;
            if (ref.expiresAt <= now) {
                legacyViewRefs.delete(key);
                continue;
            }
            ref.expiresAt = now + legacyViewRefTtlMs;
            return ref.guid;
        }
        return '';
    }
    const scheduler = site.emailScheduler || null;
    const campaignEngine = site.emailCampaignEngine || null;
    site.emailOperationsManager = site.emailOperationsManager || createEmailBackupStorageManager({
        emailService: service,
        monitor: site.emailRuntimeMonitor,
        scheduler,
        rootDir: path.join(site.cwd, 'localStorage'),
        backupDir: process.env.EMAIL_BACKUP_DIR || path.join(site.cwd, 'localStorage', 'email-backups'),
        controlDir: process.env.EMAIL_STORAGE_CONTROL_DIR || path.join(site.cwd, 'localStorage', 'email-storage'),
        alertWebhook: process.env.EMAIL_OPS_ALERT_WEBHOOK || '',
        logger: (message) => site.log(message),
    });
    if (scheduler) site.emailOperationsManager.setScheduler(scheduler);
    if (!site.emailOperationsManager.timer) site.emailOperationsManager.start();
    const operationsManager = site.emailOperationsManager;
    const deliverability = site.emailDeliverability;
    const runtimeMonitor = site.emailRuntimeMonitor;
    const unsubscribe = site.emailUnsubscribe;
    site.trustedBrowserIDs = process.env.EMAIL_TRUSTED_BROWSER_IDS || '*test*|*vip*|*developer*';
    const browserAuth = site.emailBrowserAuth || createBrowserAuth(site);
    site.emailBrowserAuth = browserAuth;

    function clientIp(req) {
        const direct = String(req?.socket?.remoteAddress || req?.connection?.remoteAddress || req?.ip || '').trim();
        const normalizedDirect = direct.replace(/^::ffff:/, '');
        const localProxy = normalizedDirect === '127.0.0.1' || normalizedDirect === '::1';
        // Trust X-Forwarded-For only when explicitly enabled or when the direct
        // peer is the local reverse proxy. This keeps public clients from
        // spoofing their rate-limit identity while allowing Nginx to preserve
        // each real visitor IP without extra environment configuration.
        if (process.env.EMAIL_TRUST_PROXY === 'true' || localProxy) {
            const forwarded = String(req?.headers?.['x-forwarded-for'] || '').split(',')[0].trim();
            if (forwarded) return forwarded;
            const real = String(req?.headers?.['x-real-ip'] || '').trim();
            if (real) return real;
        }
        return direct || 'unknown';
    }

    function requestBodyBytes(req) {
        const declared = Number(req?.headers?.['content-length'] || 0);
        if (Number.isFinite(declared) && declared > 0) return declared;
        try { return Buffer.byteLength(JSON.stringify(body(req) || {})); } catch (_) { return 0; }
    }

    function rateLimited(res, result) {
        res.status(429);
        if (result?.retryAfterMs && typeof res.set === 'function') res.set('Retry-After', String(Math.max(1, Math.ceil(result.retryAfterMs / 1000))));
        res.json({ done: false, error: 'Too many requests. Try again shortly.', retryAfterMs: Number(result?.retryAfterMs || 0) });
        return false;
    }

    function guardHttp(req, res, buckets) {
        const ip = clientIp(req);
        const adminRequest = (Array.isArray(buckets) ? buckets : [buckets || 'api']).includes('admin') && admin(req);
        const ipCheck = adminRequest ? { allowed: true } : policy.checkIp(ip);
        if (!ipCheck.allowed) {
            policy.metrics.httpPolicyBlocked += 1;
            policy.record('http_ip_blocked', { ip, rule: ipCheck.rule, reason: ipCheck.reason });
            res.status(403);
            res.json({ done: false, error: 'Request blocked by server policy.' });
            return false;
        }
        const httpLimits = policy.getConfig().limits.http;
        if (httpLimits.enabled && requestBodyBytes(req) > httpLimits.maxBodyBytes) {
            policy.metrics.httpPolicyBlocked += 1;
            policy.record('http_body_too_large', { ip, bytes: requestBodyBytes(req), limit: httpLimits.maxBodyBytes });
            res.status(413);
            res.json({ done: false, error: 'Request body is too large.' });
            return false;
        }
        const identity = browserRequestID(req) || ip;
        for (const bucket of (Array.isArray(buckets) ? buckets : [buckets || 'api'])) {
            const result = policy.httpHit(bucket, bucket === 'admin' || bucket === 'expensive' ? identity : ip);
            if (!result.allowed) return rateLimited(res, result);
        }
        return true;
    }

    function routeName(route) {
        if (typeof route === 'string') return route;
        return String(route?.name || '');
    }

    function postBuckets(name, req) {
        if (name.includes('/admin/list') || name.includes('/admin/summary') || name.includes('/admin/policy/test')) return ['admin', 'expensive'];
        if (name.includes('/admin/')) return ['admin'];
        if (name.includes('/inboxes/status') || name.endsWith('/view')) return ['inbox'];
        if (name.endsWith('/all')) {
            // A mailbox poll is a normal inbox operation, not a broad expensive
            // search. Keep broad /all searches under the stricter bucket.
            const data = body(req) || {};
            const where = data.where || {};
            if (data.exactTo === true && String(where.to || '').trim()) return ['inbox'];
            return ['expensive'];
        }
        return ['api'];
    }

    function onPost(route, handler) {
        const name = routeName(route);
        return site.onPOST(route, function guardedPost(req, res) {
            if (!guardHttp(req, res, postBuckets(name, req))) return;
            return handler(req, res);
        });
    }

    async function authorizeProtectedMailbox(req, data, email, ownerToken) {
        const normalized = normalizeEmail(email);
        if (!normalized || !isProOnlyMailbox(normalized)) {
            return { allowed: true, proOnly: false, email: normalized };
        }
        if (!verifyOwnershipToken(normalized, ownerToken)) {
            return {
                allowed: false,
                proOnly: true,
                email: normalized,
                reason: 'ownership',
                status: 403,
                code: 'MAILBOX_OWNERSHIP_REQUIRED',
                error: 'VIP Temp Mail Pro mailbox ownership could not be verified.',
            };
        }
        const purchase = await authorizeProPurchase(req, data || {});
        if (!purchase.allowed) {
            return {
                ...purchase,
                allowed: false,
                proOnly: true,
                email: normalized,
                reason: 'purchase',
            };
        }
        return {
            allowed: true,
            proOnly: true,
            email: normalized,
            purchase,
        };
    }

    function sendProtectedMailboxJson(res, access, base = {}) {
        if (access?.reason === 'ownership') {
            return res.json(proRequiredResponse(access.email, base));
        }
        res.status(access?.status || 403);
        return res.json({
            ...base,
            done: false,
            proRequired: true,
            proOnly: true,
            error: access?.error || 'VIP Temp Mail Pro purchase verification is required.',
            code: access?.code || 'PRO_PURCHASE_REQUIRED',
        });
    }


    // Strict opt-in diagnostics: client sends only random installation ID and an
    // allowlisted event name. The server stores a salted HMAC, not the raw ID.
    onPost('/api/mobile/analytics/event', (req, res) => {
        const data = body(req) || {};
        const result = mobileAnalytics.track({
            event: data.event, installationId: data.installationId,
        });
        res.set('Cache-Control', 'no-store');
        if (!result.done) res.status(result.code === 'daily_event_limit' ? 429 : 400);
        return res.json(result);
    });
    onPost('/api/mobile/analytics/delete', (req, res) => {
        const result = mobileAnalytics.erase(body(req) || {});
        res.set('Cache-Control', 'no-store');
        if (!result.done) res.status(400);
        return res.json(result);
    });
    onPost('/api/mobile/analytics/admin/summary', (req, res) => {
        if (requestPrincipal(req)?.role !== 'super_admin') {
            res.status(403);
            return res.json({ done: false, error: 'Super admin required' });
        }
        res.set('Cache-Control', 'no-store');
        return res.json(mobileAnalytics.summary({ periodDays: body(req)?.days }));
    });

    onPost('/api/mobile/google-play/verify', async (req, res) => {
        const data = body(req);
        const purchaseToken = purchaseTokenFrom(req, data);
        if (!purchaseToken) {
            res.status(400);
            return res.json({ done: false, pro: false, error: 'Google Play purchase token is required.' });
        }
        if (!googlePlayBilling.isConfigured()) {
            res.status(503);
            return res.json({
                done: false,
                pro: false,
                configured: false,
                enforced: googlePlayBillingEnforced(),
                error: 'Google Play verification is not configured on the server yet.',
            });
        }
        try {
            const result = await googlePlayBilling.verifyAndAcknowledge(
                purchaseToken,
                process.env.GOOGLE_PLAY_PRO_PRODUCT_ID || 'vip_temp_mail_pro_lifetime'
            );
            if (!result.valid) {
                res.status(403);
                return res.json({ done: false, pro: false, configured: true, error: 'Purchase is not active.' });
            }
            res.json({
                done: true,
                pro: true,
                configured: true,
                productId: result.productId,
                acknowledgementState: result.acknowledgementState,
                purchaseTimeMillis: result.purchaseTimeMillis,
                regionCode: result.regionCode,
            });
        } catch (error) {
            res.status(Number(error?.status || 503));
            res.json({
                done: false,
                pro: false,
                configured: googlePlayBilling.isConfigured(),
                error: error?.message || 'Could not verify Google Play purchase.',
                code: error?.code || 'GOOGLE_PLAY_VERIFY_FAILED',
            });
        }
    });

    function outboundAllowed(req, mode) {
        const type = mode === 'admin' || mode === true ? 'admin' : (mode === 'api' ? 'api' : 'browser');
        if (type === 'browser' && !isBrowserSession(req)) return false;
        const key = browserRequestID(req) || clientIp(req) || type;
        return policy.outboundHit(key, type).allowed;
    }

    function safeFilename(value, fallback) {
        const text = String(value || fallback || 'download').replace(/[\r\n\x00-\x1f\x7f<>:\"/\\|?*]+/g, '_').trim();
        return text.slice(0, 160) || String(fallback || 'download');
    }

    function messageRecipientMatches(message, address) {
        const email = normalizeEmail(address);
        if (!email) return false;
        return extractAddresses([message?.to, message?.cc].join(',')).map((item) => item.toLowerCase()).includes(email);
    }

    // Legacy/mobile message ids have existed as both numbers and strings across
    // released clients and imported stores. Prefer Social Browser's String.like
    // when it is present, but keep this server runnable under plain Node.js too.
    function idLike(leftValue, rightValue) {
        const left = String(leftValue ?? '').trim();
        const right = String(rightValue ?? '').trim();
        if (!left || !right) return false;

        try {
            if (typeof left.like === 'function' && left.like(right)) return true;
            if (typeof right.like === 'function' && right.like(left)) return true;
        } catch (_) {}

        // Numeric legacy ids may have been serialized with harmless formatting
        // differences (number vs string, leading zeroes). Compare canonical
        // numeric values before falling back to case-insensitive string equality.
        const leftNumber = Number(left);
        const rightNumber = Number(right);
        if (Number.isFinite(leftNumber) && Number.isFinite(rightNumber) && leftNumber === rightNumber) return true;
        return left.toLowerCase() === right.toLowerCase();
    }

    // Compatibility only: older UI/code may read this property. The canonical
    // source remains localStorage/vip-email-list.json managed by EmailFileStore.
    Object.defineProperty(site, 'vipEmailList', {
        configurable: true,
        enumerable: true,
        get() { return service.listVip(); },
        set() {},
    });
    site.vipEmailListPath = service.store.vipPath;
    site.trackEmail = function (email) {
        if (email && email.name && email.ip) {
            service.trackMailboxAccess(email.name, email.ip).catch((error) => site.log('Email tracking error: ' + (error?.message || error)));
        }
    };

    function rawBody(req) {
        if (req?.body && typeof req.body === 'object' && Object.keys(req.body).length) return req.body;
        if (req?.data && typeof req.data === 'object') return req.data;
        return {};
    }

    function tenantAccessSecret(req) {
        const direct = String(req?.headers?.['x-email-api-key'] || '').trim();
        if (direct) return direct;
        const auth = String(req?.headers?.authorization || '');
        return auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
    }

    function requestPrincipal(req) {
        if (req?._emailPrincipal) return req._emailPrincipal;
        const secret = tenantAccessSecret(req);
        const tenant = secret ? site.emailTenants?.authenticateAccessKey?.(secret) : null;
        if (tenant) return (req._emailPrincipal = tenant);
        if (isAdminRequest(req) || localAdmin(req) || adminBrowser(req)) {
            return (req._emailPrincipal = { type: 'super_admin', role: 'super_admin', organizationId: '', permissions: ['*'] });
        }
        if (!browserAuth.isSignedOut(req)) {
            const identity = browserAuth.browserIdentity(req);
            if (identity?.raw) {
                const preferred = String(req?.session?.email_active_organization_id || '').trim();
                const member = site.emailTenants?.principalForIdentity?.('x-browser', identity.raw, preferred);
                if (member) {
                    req.session = req.session || {};
                    req.session.email_active_organization_id = member.organizationId;
                    req.session.$save?.();
                    return (req._emailPrincipal = member);
                }
            }
        }
        return null;
    }

    function body(req) {
        const source = rawBody(req);
        const principal = requestPrincipal(req);
        if (principal?.organizationId) return Object.assign({}, source, { organizationId: principal.organizationId });
        return source;
    }

    const adminBrowserIDs = process.env.EMAIL_ADMIN_BROWSER_IDS || '*test*|*admin*|*dev*';

    function adminBrowser(req) {
        if (browserAuth.isSignedOut(req)) return false;
        return isBrowserSession(req) && isTrustedBrowserId(browserRequestID(req), adminBrowserIDs);
    }

    function localAdminConfigured() {
        return !!String(process.env.EMAIL_ADMIN_PASSWORD || '').trim();
    }

    function localAdmin(req) {
        return req?.session?.email_admin_authenticated === true;
    }

    function admin(req) {
        return !!requestPrincipal(req);
    }

    function vipAccess(req) {
        return hasVipAccess(req, site.trustedBrowserIDs);
    }

    function canManageVip(req) {
        return admin(req) || isTrustedBrowserId(browserRequestID(req), site.trustedBrowserIDs);
    }

    function adminDenied(res) {
        res.json({ done: false, error: 'Admin permission is required' });
    }

    site.use((req, res, next) => {
        const pathname = String(req?.url || '').split('?')[0];
        if (!pathname.startsWith('/api/emails/admin/')) return next();
        const principal = requestPrincipal(req);
        if (!principal) return next();
        if (principal.role === 'super_admin') return next();
        const permission = httpPermission(pathname, req.method);
        if (!permission || !hasPermission(principal, permission)) {
            res.status?.(403);
            return res.json({ done: false, error: 'Permission denied', permission });
        }
        next();
    });

    function adminGlobalContext(extra) {
        return Object.assign({
            isAdmin: true,
            allowVip: true,
            maxLimit: 5000,
            source: 'admin-dashboard',
        }, extra || {});
    }

    function adminRequestContext(req, extra) {
        const data = body(req);
        const principal = requestPrincipal(req);
        const requestedOrganizationId = String(data.organizationId || req?.query?.organizationId || '').trim();
        if (principal?.organizationId && requestedOrganizationId && requestedOrganizationId !== principal.organizationId) throw new Error('Organization scope mismatch');
        const organizationId = String(principal?.organizationId || requestedOrganizationId).trim();
        const scoped = {};
        if (organizationId) {
            const organization = site.emailTenants?.getOrganization?.(organizationId);
            if (!organization) throw new Error('Organization not found');
            scoped.organizationId = organizationId;
            scoped.organizationDomains = site.emailTenants.organizationDomains(organizationId);
        }
        return adminGlobalContext(Object.assign({}, scoped, extra || {}));
    }

    function principalOrganizationId(req) {
        return String(requestPrincipal(req)?.organizationId || '').trim();
    }

    function assertTenantResource(req, kind, id) {
        const organizationId = principalOrganizationId(req);
        if (!organizationId) return null;
        return site.emailTenants.assertResourceOrganization(kind, String(id || ''), organizationId);
    }

    function rejectOrganizationScopeForInstance(req, res, feature) {
        const organizationId = String(requestPrincipal(req)?.organizationId || body(req).organizationId || req?.query?.organizationId || '').trim();
        if (!organizationId) return false;
        res.json({ done: false, error: (feature || 'This endpoint') + ' is instance-wide and is unavailable inside an organization-scoped workspace.' });
        return true;
    }

    function cleanFolder(value) {
        const folder = String(value || '').trim().replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').slice(0, 60);
        return folder || 'inbox';
    }

    function currentDomain(req) {
        return requestDomain(req);
    }

    function readContext(req, extra, domain) {
        return Object.assign({
            allowVip: vipAccess(req),
            domain: domain || currentDomain(req),
            maxLimit: 5000,
        }, extra || {});
    }

    function adminContext(req, extra, domain) {
        return Object.assign({
            isAdmin: true,
            allowVip: true,
            domain: domain || currentDomain(req),
            source: 'website-api',
        }, extra || {});
    }

    site.onGET({ name: 'admin-login', overwrite: true }, (req, res) => {
        if (admin(req)) return res.redirect('/admin');
        const enabled = localAdminConfigured();
        return site.emailTemplateRenderer.renderResponse(req, res, __dirname + '/site_files/html/admin-login.html', { localAdminEnabled: enabled });
    });

    onPost('/api/v2/admin-auth/signin', (req, res) => {
        if (!localAdminConfigured()) return res.json({ done: false, error: 'Local admin login is not configured.' });
        const data = body(req);
        const expectedUser = String(process.env.EMAIL_ADMIN_USERNAME || 'admin').trim();
        const expectedPassword = String(process.env.EMAIL_ADMIN_PASSWORD || '');
        const username = String(data.username || '').trim();
        const password = String(data.password || '');
        if (!safeEqual(username, expectedUser) || !safeEqual(password, expectedPassword)) {
            return res.json({ done: false, error: 'Invalid admin credentials.' });
        }
        req.session = req.session || {};
        req.session.email_admin_authenticated = true;
        req.session.email_admin_username = username;
        req.session.$save?.();
        return res.json({ done: true, username });
    });

    onPost('/api/v2/admin-auth/signout', (req, res) => {
        req.session = req.session || {};
        req.session.email_admin_authenticated = false;
        req.session.email_admin_username = '';
        req.session.email_active_organization_id = '';
        req._emailPrincipal = null;
        req.session.$save?.();
        return res.json({ done: true });
    });

    site.onGET({
        name: 'login',
        path: __dirname + '/site_files/html/login.html',
        parser: 'html css js',
        compress: true,
        overwrite: true,
    });

    site.onGET({
        name: 'join',
        path: __dirname + '/site_files/html/join.html',
        parser: 'html css js',
        compress: true,
        overwrite: true,
    });

    site.onGET({ name: '/api/v2/instance/public', overwrite: true }, (req, res) => {
        const config = site.emailInstance?.getPublic?.() || {};
        return res.json({ done: true, config });
    });

    site.onGET({ name: '/api/v2/browser-auth/status', overwrite: true }, (req, res) => {
        if (!guardHttp(req, res, ['api'])) return;
        res.json(browserAuth.status(req));
    });

    onPost('/api/v2/browser-auth/signin', (req, res) => {
        res.json(browserAuth.signIn(req));
    });

    onPost('/api/v2/browser-auth/signout', (req, res) => {
        const result=browserAuth.signOut(req);
        req.session = req.session || {};
        req.session.email_active_organization_id='';
        req._emailPrincipal=null;
        req.session.$save?.();
        res.json(result);
    });

    onPost('/api/v2/tenant/session/status', (req, res) => {
        const identity = browserAuth.browserIdentity(req);
        if (!identity?.raw || browserAuth.isSignedOut(req)) return res.json({ done:true, authenticated:false, memberships:[], principal:null });
        const memberships = site.emailTenants.membershipsForIdentity('x-browser', identity.raw).map((member) => { const org=site.emailTenants.getOrganization(member.organizationId); return Object.assign({}, member, { organizationName:org?.name || member.organizationId, organizationSlug:org?.slug || '' }); });
        const principal = requestPrincipal(req);
        return res.json({ done:true, authenticated:!!principal, identity:{ provider:'x-browser', subject:identity.raw, brand:identity.brand, id:identity.id }, memberships, principal: principal ? { type:principal.type, memberId:principal.memberId||null, organizationId:principal.organizationId||'', role:principal.role, permissions:principal.permissions||[], name:principal.name||'' } : null });
    });

    onPost('/api/v2/tenant/session/switch', (req, res) => {
        const identity = browserAuth.browserIdentity(req);
        if (!identity?.raw || browserAuth.isSignedOut(req)) return res.json({ done:false, error:'Social Browser sign-in is required.' });
        const organizationId = String(rawBody(req).organizationId || '').trim();
        const memberships = site.emailTenants.membershipsForIdentity('x-browser', identity.raw);
        if (!memberships.some(x=>x.organizationId===organizationId)) return res.json({ done:false, error:'Organization membership not found.' });
        req.session = req.session || {};
        req.session.email_active_organization_id = organizationId;
        req._emailPrincipal = null;
        req.session.$save?.();
        const principal = requestPrincipal(req);
        return res.json({ done:true, principal:{ type:principal.type, memberId:principal.memberId||null, organizationId:principal.organizationId, role:principal.role, permissions:principal.permissions, name:principal.name||'' } });
    });

    onPost('/api/v2/tenant/invitations/accept', (req, res) => {
        const identity = browserAuth.browserIdentity(req);
        if (!identity?.raw || browserAuth.isSignedOut(req)) return res.json({ done:false, error:'Social Browser sign-in is required.' });
        const token = String(rawBody(req).token || '').trim();
        if (!token) return res.json({ done:false, error:'Invitation token is required.' });
        try {
            const sessionUser = browserAuth.syncSession(req) || {};
            const result = site.emailTenants.acceptInvitation(token, { authProvider:'x-browser', subject:identity.raw, displayName:sessionUser?.profile?.displayName || sessionUser?.profile?.name || identity.brand || 'Social Browser' });
            req.session = req.session || {};
            req.session.email_active_organization_id = result.member.organizationId;
            req._emailPrincipal = null;
            req.session.$save?.();
            const principal = requestPrincipal(req);
            return res.json({ done:true, member:result.member, invitation:result.invitation, principal:{ type:principal.type, memberId:principal.memberId, organizationId:principal.organizationId, role:principal.role, permissions:principal.permissions, name:principal.name||'' } });
        } catch(error) { return res.json({ done:false, error:error?.message || String(error) }); }
    });


    site.onGET({ name: '/health', overwrite: true }, (req, res) => {
        const snapshot = runtimeMonitor.publicSnapshot();
        if (!snapshot.ok) res.status(503);
        res.json(snapshot);
    });

    site.onGET({ name: '/ready', overwrite: true }, (req, res) => {
        const snapshot = runtimeMonitor.publicSnapshot();
        if (!snapshot.ok) res.status(503);
        res.json({ ready: snapshot.ok, status: snapshot.status, components: snapshot.components, timestamp: snapshot.timestamp });
    });

    site.onGET({ name: '/api/emails/unsubscribe', overwrite: true }, (req, res) => {
        const token = String(req?.query?.token || '').trim();
        const email = unsubscribe.verifyToken(token);
        if (!email) {
            res.status(400);
            return res.sendHTML('<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Invalid unsubscribe link</title></head><body style="font-family:Arial,sans-serif;max-width:640px;margin:60px auto;padding:20px"><h1>Invalid unsubscribe link</h1><p>This link is invalid or incomplete.</p><a href="/">Back to Social Temp Mail</a></body></html>');
        }
        const safeEmail = email.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
        const safeToken = token.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
        return res.sendHTML('<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Unsubscribe</title></head><body style="font-family:Arial,sans-serif;max-width:640px;margin:60px auto;padding:20px;color:#172033"><h1>Unsubscribe</h1><p>Stop future outreach email to <strong>' + safeEmail + '</strong>.</p><form method="post" action="/api/emails/unsubscribe?token=' + encodeURIComponent(safeToken) + '"><input type="hidden" name="List-Unsubscribe" value="One-Click"><button type="submit" style="padding:10px 16px;border:0;border-radius:8px;background:#0f766e;color:white;font-weight:700">Unsubscribe</button></form><p style="margin-top:24px"><a href="/">Back to Social Temp Mail</a></p></body></html>');
    });

    site.onGET({ name: '/api/emails/live', overwrite: true }, (req, res) => {
        if (!guardHttp(req, res, ['inbox'])) return;
        const domain = currentDomain(req);
        const requested = String(req?.query?.addresses || '').split(',').map((item) => normalizeEmail(item)).filter(Boolean);
        const addresses = Array.from(new Set(requested.filter((email) => addressBelongsToDomain(email, domain)))).slice(0, 100);
        if (!addresses.length) {
            res.status(400);
            return res.json({ done: false, error: 'At least one valid mailbox address is required.' });
        }
        const raw = res?.res || res?.response || res;
        if (!raw || typeof raw.write !== 'function') {
            res.status(501);
            return res.json({ done: false, error: 'Streaming response is unavailable on this runtime.' });
        }
        if (typeof raw.writeHead === 'function') raw.writeHead(200, {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache, no-transform',
            'Connection': 'keep-alive',
            'X-Accel-Buffering': 'no',
        });
        else {
            if (typeof raw.setHeader === 'function') {
                raw.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
                raw.setHeader('Cache-Control', 'no-cache, no-transform');
                raw.setHeader('Connection', 'keep-alive');
                raw.setHeader('X-Accel-Buffering', 'no');
            }
            raw.statusCode = 200;
        }
        const wanted = new Set(addresses);
        runtimeMonitor.increment('sseConnections');
        raw.write('event: ready\ndata: ' + JSON.stringify({ done: true, addresses, mode: 'sse' }) + '\n\n');
        const unsubscribeEvent = service.subscribe((event) => {
            if (!event || event.type !== 'incoming') return;
            if (service.isOfficialMessage(event.message)) return;
            const matched = (event.recipients || []).filter((email) => wanted.has(String(email || '').toLowerCase()));
            if (!matched.length) return;
            runtimeMonitor.increment('sseEvents');
            raw.write('event: mail\ndata: ' + JSON.stringify({ matched, message: event.message }) + '\n\n');
        });
        const keepalive = setInterval(() => {
            try { raw.write(': keepalive\n\n'); } catch (_) {}
        }, 20000);
        if (typeof keepalive.unref === 'function') keepalive.unref();
        const sourceReq = req?.req || req;
        const cleanup = () => {
            clearInterval(keepalive);
            try { unsubscribeEvent(); } catch (_) {}
        };
        if (sourceReq && typeof sourceReq.once === 'function') {
            sourceReq.once('close', cleanup);
            sourceReq.once('aborted', cleanup);
        }
        if (raw && typeof raw.once === 'function') raw.once('close', cleanup);
    });

    site.onGET({ name: 'campaigns', overwrite: true }, (req, res) => {
        if (!admin(req)) {
            res.status(403);
            return res.sendHTML('<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Email Campaigns · Sign in</title><style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#08111f;color:#dbeafe;font-family:Arial,sans-serif}.box{width:min(520px,calc(100% - 36px));padding:30px;border:1px solid #223a59;border-radius:18px;background:#0d1829;text-align:center;box-shadow:0 22px 70px rgba(0,0,0,.28)}.icon{display:grid;place-items:center;width:58px;height:58px;margin:0 auto 14px;border-radius:16px;background:#102b49;color:#6fd4ff;font-size:26px}.box h1{margin:0 0 10px;color:#fff}.box p{margin:0;color:#91a9c5;line-height:1.65}.actions{display:flex;gap:10px;justify-content:center;flex-wrap:wrap;margin-top:22px}.btn{display:inline-flex;align-items:center;justify-content:center;min-height:44px;padding:0 16px;border:1px solid #315477;border-radius:11px;background:#15263c;color:#dff3ff;text-decoration:none;font-weight:700}.btn.primary{border-color:#278ed2;background:linear-gradient(135deg,#1d4ed8,#0ea5e9);color:#fff}.btn:hover{filter:brightness(1.1)}.hint{display:block;margin-top:14px;color:#607c99;font-size:12px}</style></head><body><div class="box"><div class="icon">✉</div><h1>Email Campaigns</h1><p>Sign in with Social Browser to access campaign management, sending controls and reports.</p><div class="actions"><a class="btn primary" href="/admin-login?next=%2Fcampaigns">Local Admin Login</a><a class="btn" href="/login?next=%2Fcampaigns">Login by Social Browser</a><a class="btn" href="/">Back</a></div><small class="hint">After successful sign in you will return directly to Email Campaigns.</small></div></body></html>');
        }
        return site.emailTemplateRenderer.renderResponse(req, res, __dirname + '/site_files/html/campaigns.html');
    });

    site.onGET({ name: 'admin', overwrite: true }, (req, res) => {
        if (!admin(req)) {
            res.status(403);
            return res.sendHTML('<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Admin access required</title><style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#08111f;color:#dbeafe;font-family:Arial,sans-serif}.box{width:min(520px,calc(100% - 36px));padding:28px;border:1px solid #223a59;border-radius:18px;background:#0d1829;text-align:center}.box h1{margin:0 0 10px;color:#fff}.box p{color:#91a9c5;line-height:1.6}.box a{display:inline-block;margin-top:10px;padding:10px 14px;border-radius:10px;background:#1d4ed8;color:#fff;text-decoration:none;font-weight:700}</style></head><body><div class="box"><h1>Admin access required</h1><p>This dashboard is available only from an authorized Social Browser environment.</p><a href="/admin-login?next=%2Fadmin">Local Admin Login</a> <a href="/login?next=%2Fadmin">Login by Social Browser</a> <a href="/">Back</a></div></body></html>');
        }
        return site.emailTemplateRenderer.renderResponse(req, res, __dirname + '/site_files/html/index.html');
    });

    site.onGET({
        name: ['', 'free', 'vip'],
        path: __dirname + '/site_files/html/free.html',
        parser: 'html css js',
        compress: true,
    });

    site.onGET({ name: 'open', path: __dirname + '/site_files/html/open.html', parser: 'html css js', compress: true, overwrite: true });
    site.onGET({ name: 'o', path: __dirname + '/site_files/html/open.html', parser: 'html css js', compress: true, overwrite: true });
    site.onGET({ name: '/.well-known/assetlinks.json', overwrite: true }, (req, res) => {
        res.set('Content-Type', 'application/json; charset=utf-8');
        res.set('Cache-Control', 'public, max-age=3600');
        res.end(fs.readFileSync(path.join(__dirname, 'site_files/json/assetlinks.json'), 'utf8'));
    });
    site.onGET({ name: 'temporary-email', path: __dirname + '/site_files/html/seo/temporary-email.html', parser: 'html css js', compress: true, overwrite: true });
    site.onGET({ name: 'disposable-email', path: __dirname + '/site_files/html/seo/disposable-email.html', parser: 'html css js', compress: true, overwrite: true });
    site.onGET({ name: 'verification-code-email', path: __dirname + '/site_files/html/seo/verification-code-email.html', parser: 'html css js', compress: true, overwrite: true });
    site.onGET({ name: 'temp-email-for-testing', path: __dirname + '/site_files/html/seo/temp-email-for-testing.html', parser: 'html css js', compress: true, overwrite: true });
    site.onGET({ name: 'multiple-temporary-inboxes', path: __dirname + '/site_files/html/seo/multiple-temporary-inboxes.html', parser: 'html css js', compress: true, overwrite: true });
    site.onGET({ name: 'developer-temp-mail', path: __dirname + '/site_files/html/seo/developer-temp-mail.html', parser: 'html css js', compress: true, overwrite: true });

    // Public, read-only embed widget. Only /embed is framable; mail and admin pages
    // keep the framework's default X-Frame-Options: DENY.
    const embedMetrics = createEmbedMetrics({
        file: path.join(site.cwd, 'localStorage', 'email-embed-metrics.json'),
        secret: process.env.EMAIL_EMBED_SIGNING_KEY || loadOrCreateEmbedSigningKey(path.join(site.cwd, 'localStorage', 'email-embed-signing-key')),
    });
    const { languages: widgetLanguages, prefix: widgetPrefix } = require('./core/languages');
    const widgetPage = __dirname + '/site_files/html/embed.html';
    for (const code of Object.keys(widgetLanguages)) {
        const widgetPath = (code === 'en' ? '' : '/' + code) + '/embed';
        site.onGET({ name: widgetPath, overwrite: true }, (req, res) => {
            const query = req.query || {};
            const isPreview = String(query.preview || '') === '1';
            const referrerHost = publicHost(req.headers?.referer);
            const token = embedMetrics.issue(isPreview ? '' : referrerHost);
            if (referrerHost && !isPreview) embedMetrics.track(referrerHost, 'view');
            res.removeHeader('X-Frame-Options');
            res.set('Content-Security-Policy', "frame-ancestors *; object-src 'none'; base-uri 'none'; form-action 'none'");
            res.set('Cache-Control', 'private, no-store');
            res.set('Content-Type', 'text/html; charset=utf-8');
            const source = site.emailTemplateRenderer.render(widgetPage, req);
            const safe = (value) => JSON.stringify(String(value)).replace(/</g, '\\u003c');
            const html = source.replace('/*__EMBED_CONTEXT__*/', 'window.emailEmbedContext={token:'+safe(token)+',language:'+safe(code)+',hostname:'+safe(referrerHost)+'};');
            return res.sendHTML(html);
        });
    }
    site.onGET({ name: '/api/embed/stats', overwrite: true }, (req, res) => {
        const host = publicHost('https://' + String(req.query?.domain || ''));
        res.set('Cache-Control', 'no-store');
        res.set('Content-Type', 'application/json; charset=utf-8');
        return res.json({ done: true, metrics: embedMetrics.stats(host) });
    });
    onPost('/api/embed/event', (req, res) => {
        const data = body(req);
        const domain = embedMetrics.verify(data.token);
        if (domain === null || !['generated','copied','open'].includes(data.event)) {
            return res.status(400).json({ done: false, error: 'invalid_embed_event' });
        }
        if (domain) embedMetrics.track(domain, data.event);
        res.set('Cache-Control','no-store');
        return res.json({ done: true });
    });
    site.onGET({ name: '/embed-builder', path: __dirname + '/site_files/html/embed-builder.html', parser: 'html css js', overwrite: true });
    site.onGET({ name: '/embed-examples', path: __dirname + '/site_files/html/embed-examples.html', parser: 'html css js', overwrite: true });

    // Same /<language>/<page> URL routing model as Social Browser.
    const { languages: emailLanguages } = require('./core/languages');
    const localizedTemplates = {
        '/':'free.html','/login':'login.html','/embed-builder':'embed-builder.html','/embed-examples':'embed-examples.html','/free':'free.html','/vip':'free.html',
        '/open':'open.html','/o':'open.html','/privacy':'privacy.html',
        '/temporary-email':'seo/temporary-email.html','/disposable-email':'seo/disposable-email.html',
        '/verification-code-email':'seo/verification-code-email.html','/temp-email-for-testing':'seo/temp-email-for-testing.html',
        '/multiple-temporary-inboxes':'seo/multiple-temporary-inboxes.html','/developer-temp-mail':'seo/developer-temp-mail.html',
    };
    Object.keys(emailLanguages).forEach((code) => {
        for (const [page, template] of Object.entries(localizedTemplates)) {
            const name = page === '/' ? ['/'+code, '/'+code+'/'] : '/'+code+page;
            site.onGET({name, path:__dirname+'/site_files/html/'+template, parser:'html css js', compress:true, overwrite:true});
        }
    });

    // The default /privacy route must use the same native word renderer as /<lang>/privacy.
    site.onGET({
        name: ['privacy'],
        path: __dirname + '/site_files/html/privacy.html',
        parser: 'html css js',
        compress: true,
        overwrite: true,
    });


    onPost('/api/emails/unsubscribe', async (req, res) => {
        const data = body(req);
        const token = String(req?.query?.token || data.token || '').trim();
        try {
            const result = unsubscribe.unsubscribeToken(token, 'public-one-click');
            await service.store.audit('email_unsubscribe', { email: result.email, source: 'public-one-click' });
            const accept = String(req?.headers?.accept || '').toLowerCase();
            if (accept.includes('text/html')) return res.sendHTML('<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Unsubscribed</title></head><body style="font-family:Arial,sans-serif;max-width:640px;margin:60px auto;padding:20px;color:#172033"><h1>You are unsubscribed</h1><p>This address has been added to the suppression list and will not receive future outreach email from this service.</p><a href="/">Back to Social Temp Mail</a></body></html>');
            res.json({ done: true, unsubscribed: true, email: result.email });
        } catch (error) {
            res.status(400);
            res.json({ done: false, error: error?.message || String(error) });
        }
    });

    onPost('/api/emails/feedback', async (req, res) => {
        const configuredToken = String(process.env.EMAIL_FEEDBACK_TOKEN || '').trim();
        if (!configuredToken) {
            res.status(503);
            return res.json({ done: false, error: 'Feedback webhook is disabled until EMAIL_FEEDBACK_TOKEN is configured.' });
        }
        const data = body(req);
        const supplied = String(req?.headers?.['x-email-feedback-token'] || data.token || req?.query?.token || '').trim();
        if (supplied !== configuredToken) {
            res.status(403);
            return res.json({ done: false, error: 'Invalid feedback token.' });
        }
        const sourceEvents = Array.isArray(data.events) ? data.events : [data];
        const results = [];
        for (const source of sourceEvents.slice(0, 500)) {
            const email = normalizeEmail(source.email || source.recipient || source.address || source.originalRecipient || '');
            let type = String(source.type || source.event || source.feedbackType || '').trim().toLowerCase().replace(/[\s-]+/g, '_');
            if (type === 'bounce') type = String(source.status || '').startsWith('5') || source.hard === true ? 'hard_bounce' : 'soft_bounce';
            if (['spam', 'abuse', 'complaint_received'].includes(type)) type = 'complaint';
            if (['unsubscribed', 'opt_out', 'optout'].includes(type)) type = 'unsubscribe';
            if (['delivery', 'delivered_message'].includes(type)) type = 'delivered';
            try {
                const result = deliverability.reportFeedback({
                    email,
                    type,
                    reason: source.reason || source.description || '',
                    source: source.source || source.provider || 'feedback-webhook',
                });
                results.push({ ok: true, result });
                runtimeMonitor.increment('feedbackEvents');
            } catch (error) {
                results.push({ ok: false, email, type, error: error?.message || String(error) });
            }
        }
        await service.store.audit('email_feedback_webhook', { received: sourceEvents.length, accepted: results.filter((item) => item.ok).length });
        res.json({ done: true, received: sourceEvents.length, accepted: results.filter((item) => item.ok).length, results });
    });

    onPost('/api/emails/client-context', (req, res) => {
        res.json(getClientContext(req));
    });

    onPost('/api/emails/inboxes/unified', async (req, res) => {
        const data = body(req);
        const raw = Array.isArray(data.addresses) ? data.addresses : [];
        const maxAddresses = isBrowserSession(req) ? 100 : 10;
        const domain = currentDomain(req);
        // Match the existing temporary-mail rules: no official, VIP, or Pro-only inboxes.
        const normalized = Array.from(new Set(raw.slice(0, maxAddresses)
            .map((value) => normalizeEmail(value))
            .filter((value) => value && value.endsWith('@' + domain) && !['info@egytag.com', 'support@egytag.com'].includes(value) && !isProOnlyMailbox(value))));
        try {
            const result = await service.unifiedMailboxMessages(normalized, {
                ...readContext(req, null, domain),
                maxAddresses,
                perMailbox: 50,
                limit: 400,
                allowVip: false,
                isAdmin: false,
            });
            res.set('Cache-Control', 'no-store');
            res.json({ done: true, list: result.messages, count: result.count, mailboxCount: result.mailboxCount });
        } catch (error) {
            res.json({ done: false, list: [], count: 0, error: error?.message || String(error) });
        }
    });

    onPost('/api/emails/inboxes/status', async (req, res) => {
        const data = body(req);
        const addresses = Array.isArray(data.addresses) ? data.addresses.slice(0, 100) : [];
        try {
            const result = await service.mailboxStatuses(addresses, { allowVip: vipAccess(req), maxAddresses: 100 });
            res.json({ done: true, items: result.items });
        } catch (error) {
            res.json({ done: false, items: [], error: error?.message || String(error) });
        }
    });

    onPost('/api/emails/reply', async (req, res) => {
        const data = body(req);
        if (!isBrowserSession(req)) return res.json({ done: false, error: 'This feature is available in Social Browser.' });
        if (!data.guid || !data.from || (!data.text && !data.html)) return res.json({ done: false, error: 'Reply fields are required.' });
        try {
            const context = readContext(req, null, apiDomain(req, data.from));
            const original = (await service.read(data.guid, context)).message;
            if (!messageRecipientMatches(original, data.from)) return res.json({ done: false, error: 'Sender address must match the mailbox that received this message.' });
            if (!outboundAllowed(req)) return res.json({ done: false, error: 'Hourly sending limit reached. Try again later.' });
            const result = await service.reply({ guid: data.guid, from: normalizeEmail(data.from), text: data.text || '', html: data.html || '' }, context);
            res.json({ done: true, result });
        } catch (error) {
            res.json({ done: false, error: error?.message || String(error) });
        }
    });

    onPost('/api/emails/forward', async (req, res) => {
        const data = body(req);
        if (!isBrowserSession(req)) return res.json({ done: false, error: 'This feature is available in Social Browser.' });
        if (!data.guid || !data.from || !data.to) return res.json({ done: false, error: 'Forward fields are required.' });
        try {
            const context = readContext(req, null, apiDomain(req, data.from));
            const original = (await service.read(data.guid, context)).message;
            if (!messageRecipientMatches(original, data.from)) return res.json({ done: false, error: 'Sender address must match the mailbox that received this message.' });
            if (!outboundAllowed(req)) return res.json({ done: false, error: 'Hourly sending limit reached. Try again later.' });
            const result = await service.forward({ guid: data.guid, from: normalizeEmail(data.from), to: data.to, text: data.text || '', html: data.html || '' }, context);
            res.json({ done: true, result });
        } catch (error) {
            res.json({ done: false, error: error?.message || String(error) });
        }
    });

    onPost({ name: '/api/emails/add', require: { features: [] } }, async (req, res) => {
        const response = { done: false };
        const doc = body(req);
        if (doc.source !== 'isite') {
            response.error = 'You Are Not Authorized';
            return res.json(response);
        }
        if (!doc.from || !doc.to || !doc.subject || (!doc.message && !doc.text && !doc.html)) {
            response.error = 'Invalid Email Fields Request';
            return res.json(response);
        }
        if (!outboundAllowed(req, 'api')) {
            response.error = 'API sending limit reached. Try again later.';
            return res.json(response);
        }
        try {
            const result = await service.send({
                from: doc.from,
                to: doc.to,
                cc: doc.cc,
                subject: doc.subject,
                text: doc.text || (!doc.html ? doc.message : ''),
                html: doc.html || doc.message || '',
                replyTo: doc.replyTo,
                listUnsubscribe: doc.transactional === true ? false : doc.listUnsubscribe,
            });
            response.done = true;
            response.result = result;
            response.doc = (await service.read(result.guid, { allowVip: true, domain: apiDomain(req, doc.from, doc.email) })).message;
        } catch (error) {
            response.error = error?.message || String(error);
        }
        res.json(response);
    });

    onPost('/api/emails/update', async (req, res) => {
        const response = { done: false };
        if (!isBrowserSession(req) && !admin(req)) return res.json(response);
        const doc = body(req);
        if (!doc.guid) return res.json(response);
        try {
            const updated = await service.update(doc.guid, doc, readContext(req, null, apiDomain(req, doc.email, doc.to, doc.from)));
            response.done = !!updated;
            response.doc = updated;
            if (!updated) response.error = 'Email not found';
        } catch (error) {
            response.error = error?.message || String(error);
        }
        res.json(response);
    });

    onPost('/api/emails/set-vip', async (req, res) => {
        if (!canManageVip(req)) return adminDenied(res);
        const doc = body(req);
        try {
            const domain = apiDomain(req, doc.email);
            doc.email = mailboxForDomain(doc.email, domain);
            const saved = await service.setVip(doc);
            res.json({ done: true, doc: saved });
        } catch (error) {
            res.json({ done: false, error: error?.message || String(error) });
        }
    });

    onPost('/api/emails/set-normal', async (req, res) => {
        if (!canManageVip(req)) return adminDenied(res);
        const doc = body(req);
        try {
            const domain = apiDomain(req, doc.email);
            const result = await service.removeVip(mailboxForDomain(doc.email, domain));
            res.json({ done: true, doc: result });
        } catch (error) {
            res.json({ done: false, error: error?.message || String(error) });
        }
    });

    onPost('/api/emails/pro/delete', async (req, res) => {
        const data = body(req);
        const auth = await authorizeProPurchase(req, data);
        if (!auth.allowed) {
            res.status(auth.status || 403);
            return res.json({ done: false, error: auth.error, code: auth.code });
        }

        const guid = String(data.guid || '').trim();
        const email = normalizeEmail(data.email || data.to || '');
        const ownerToken = String(data.ownerToken || data.ownershipToken || '').trim();
        if (!guid || !email || !ownerToken) {
            res.status(400);
            return res.json({ done: false, error: 'guid, email and ownerToken are required' });
        }
        if (!verifyOwnershipToken(email, ownerToken)) {
            res.status(403);
            return res.json({ done: false, error: 'Mailbox ownership could not be verified.' });
        }

        try {
            const domain = apiDomain(req, email);
            if (!addressBelongsToDomain(email, domain)) {
                res.status(403);
                return res.json({ done: false, error: 'Mailbox domain mismatch.' });
            }
            const raw = await service.store.getMessage(guid);
            if (!raw || !messageBelongsToDomain(raw, domain)) {
                return res.json({ done: false, error: 'Email not found' });
            }
            if (service.isVipMessage(raw) || service.isOfficialMessage(raw)) {
                res.status(403);
                return res.json({ done: false, error: 'Protected messages cannot be deleted from the public mailbox.' });
            }

            const recipients = new Set([
                ...extractAddresses(raw.to || ''),
                ...extractAddresses(raw.cc || ''),
            ].map(normalizeEmail).filter(Boolean));
            if (!recipients.has(email)) {
                res.status(403);
                return res.json({ done: false, error: 'This message does not belong to this mailbox.' });
            }

            markDeletedForMailbox(email, guid);
            let physicallyDeleted = false;
            if (recipients.size === 1) {
                const result = await service.store.deleteMessage(guid);
                physicallyDeleted = !!result?.deleted;
            }
            await service.store.audit('email_owner_delete', {
                guid,
                email,
                physicallyDeleted,
                googlePlayVerified: !auth.legacyCompatibility,
            });
            res.json({ done: true, guid, email, physicallyDeleted });
        } catch (error) {
            res.json({ done: false, error: error?.message || String(error) });
        }
    });

    onPost('/api/emails/delete', async (req, res) => {
        if (!admin(req)) return adminDenied(res);
        const guid = body(req).guid;
        if (!guid) return res.json({ done: false, error: 'guid is required' });
        try {
            const data = body(req);
            const result = await service.delete(guid, adminContext(req, null, apiDomain(req, data.email, data.to, data.from)));
            res.json({ done: !!result.deleted, result, error: result.notFound ? 'Email not found' : undefined });
        } catch (error) {
            res.json({ done: false, error: error?.message || String(error) });
        }
    });

    onPost('/api/emails/view', async (req, res) => {
        const input = body(req);
        const response = {
            done: false,
            list: [],
            browserID: req.browserID,
            toEmail: input.to,
            index: input.index,
            guid: input.guid,
            id: input.id,
        };
        const requestedMailboxForAccess = normalizeEmail(input.email || input.to || '');
        const ownerToken = String(input.ownerToken || input.ownershipToken || '').trim();
        const requestedAccess = await authorizeProtectedMailbox(
            req,
            input,
            requestedMailboxForAccess,
            ownerToken
        );
        if (!requestedAccess.allowed) {
            return sendProtectedMailboxJson(res, requestedAccess, {
                browserID: req.browserID,
                toEmail: input.to,
                index: input.index,
            });
        }
        if (input.guid && requestedMailboxForAccess && isDeletedForMailbox(requestedMailboxForAccess, input.guid)) {
            return res.json({ ...response, done: true, error: 'Not Found Any Email Message' });
        }

        const context = readContext(req, { maxLimit: 1000 }, apiDomain(req, input.email, input.to, input.from));
        try {
            let doc = null;
            if (input.guid) {
                try {
                    doc = (await service.read(String(input.guid), context)).message;
                } catch (error) {
                    if (error.code === 'VIP_REQUIRED') {
                        response.done = true;
                        response.isVIP = true;
                        return res.json(response);
                    }
                    if (error.message !== 'Email not found') throw error;
                }
            } else if (input.id !== undefined && input.id !== null && input.id !== '') {
                // Mobile compatibility: the numeric id is the canonical message
                // identity. Do not require an exact mailbox-string match here: SMTP
                // envelope recipients and RFC To/Cc headers can legitimately differ,
                // and older clients send only {id}. Keep isolation at the deployment
                // mail-domain boundary instead.
                const requestedMailbox = normalizeEmail(input.email || input.to || '');

                // First use the exact id->guid association created when this client
                // loaded its inbox. This makes old/new mobile clients use the same
                // GUID read path as the working web UI.
                const rememberedGuid = resolveLegacyViewRef(
                    [requestedMailbox, context.domain],
                    input.id
                );
                if (rememberedGuid) {
                    try {
                        doc = (await service.read(rememberedGuid, context)).message;
                        response.guid = rememberedGuid;
                        response.resolvedBy = 'legacy-list-id-to-guid';
                    } catch (error) {
                        // Stale cache entries must never block the normal fallback.
                        if (error.code !== 'VIP_REQUIRED' && error.message !== 'Email not found') throw error;
                        if (error.code === 'VIP_REQUIRED') {
                            response.done = true;
                            response.isVIP = true;
                            return res.json(response);
                        }
                        doc = null;
                    }
                }

                let candidates = doc ? [] : (service.store.getMessagesById
                    ? await service.store.getMessagesById(input.id)
                    : []);


                // Fallback for stores created before the id index existed, stale
                // in-memory indexes, or imported legacy JSON sets. The list result
                // and the detail result must always agree on the same numeric id.
                if (!Array.isArray(candidates) || !candidates.length) {
                    const all = await service.store.listMessages();
                    candidates = all.filter((item) => idLike(item.id, input.id));
                }

                if (context.domain) {
                    candidates = candidates.filter((item) => messageBelongsToDomain(item, context.domain));
                }

                // New clients provide the mailbox. Prefer an exact recipient match,
                // but do not require it because SMTP envelope recipients can differ
                // from RFC To/Cc headers. Old clients provide only {id} and therefore
                // select the best candidate within the request domain.
                let raw = null;
                if (requestedMailbox) {
                    raw = candidates.find((item) => messageRecipientMatches(item, requestedMailbox)) || null;
                }
                if (!raw && candidates.length) {
                    const timeOf = (item) => {
                        const value = new Date(item?.date || item?._fileStore?.createdAt || 0).getTime();
                        return Number.isNaN(value) ? 0 : value;
                    };
                    raw = candidates.slice().sort((a, b) => timeOf(b) - timeOf(a))[0];
                }

                if (raw) {
                    if ((service.isOfficialMessage(raw) && !admin(req)) || (service.isVipMessage(raw) && !context.allowVip)) {
                        response.done = true;
                        response.isVIP = true;
                        return res.json(response);
                    }
                    doc = service.safeMessage(raw, true);
                    response.resolvedBy = requestedMailbox ? 'id+mailbox+domain' : 'legacy-id+domain';
                    if (requestedMailbox && !messageRecipientMatches(raw, requestedMailbox)) {
                        // Diagnostic only. Never reject a valid id because header To/Cc
                        // differs from the SMTP envelope mailbox used by the client.
                        response.mailboxHeaderMismatch = true;
                    }
                }
            } else if (input.to) {
                const found = await service.search({ toExact: input.to, limit: 1000, includeBody: true }, context);
                response.isVIP = found.blockedVipCount > 0;
                if (found.messages.length) doc = found.messages[0];
            }

            if (doc) {
                const protectedMailbox = requestedMailboxForAccess || proOnlyMailboxFromMessage(doc);
                if (protectedMailbox && protectedMailbox != requestedMailboxForAccess) {
                    const docAccess = await authorizeProtectedMailbox(
                        req,
                        input,
                        protectedMailbox,
                        ownerToken
                    );
                    if (!docAccess.allowed) {
                        return sendProtectedMailboxJson(res, docAccess, {
                            browserID: req.browserID,
                            toEmail: input.to,
                            index: input.index,
                        });
                    }
                }
                if (protectedMailbox && doc.guid && isDeletedForMailbox(protectedMailbox, doc.guid)) {
                    doc = null;
                }
            }

            response.done = true;
            if (doc) {
                doc.privacy = analyzeEmailHtml(doc.html || '');
                response.doc = doc;
                response.message = doc;
                response.list = [doc];
                // Extra top-level aliases keep very old integrations that treated the
                // view response itself as the message object working, while doc/message/
                // list remain the canonical compatibility contract.
                for (const key of ['from', 'to', 'cc', 'subject', 'text', 'html', 'date', 'folder', 'status', 'read', 'favorite', 'attachments', 'hasAttachments', 'messageId']) {
                    if (doc[key] !== undefined && response[key] === undefined) response[key] = doc[key];
                }
                if (response.id === undefined || response.id === null || response.id === '') response.id = doc.id;
                if (!response.guid) response.guid = doc.guid;
                response.isVIP = service.isVipAddress(doc.to) && !context.allowVip;
            } else if (!response.isVIP) {
                response.error = 'Not Found Any Email Message';
                site.log('[email-view] NOT_FOUND ' + JSON.stringify({
                    id: input.id,
                    guid: input.guid,
                    email: input.email,
                    to: input.to,
                    domain: context.domain,
                    resolvedBy: response.resolvedBy || '',
                }));
            }
        } catch (error) {
            response.error = error?.message || String(error);
            site.log('[email-view] ERROR ' + JSON.stringify({
                id: input.id,
                guid: input.guid,
                email: input.email,
                to: input.to,
                domain: context.domain,
                error: response.error,
            }));
        }
        if (process.env.EMAIL_VIEW_DEBUG === '1') {
            site.log('[email-view] RESPONSE ' + JSON.stringify({
                id: input.id,
                requestedGuid: input.guid,
                returnedGuid: response.guid || response.doc?.guid || '',
                domain: context.domain,
                resolvedBy: response.resolvedBy || '',
                done: response.done,
                hasDoc: !!response.doc,
                isVIP: !!response.isVIP,
                error: response.error || '',
            }));
        }
        res.json(response);
    });

    onPost('/api/emails/all', async (req, res) => {
        const data = body(req);
        const where = data.where || {};
        const limit = Math.max(1, Math.min(Number(data.limit || 500), 5000));
        const requestedMailbox = normalizeEmail(where.to || data.email || '');
        // Reserved official company inboxes are not public disposable mailboxes.
        // Never turn an unauthorized search into an apparently empty inbox.
        if (requestedMailbox && service.isOfficialMessage({ to: requestedMailbox }) && !admin(req)) {
            res.status(403);
            return res.json({
                done: false,
                code: 'OFFICIAL_MAILBOX_PRIVATE',
                error: 'This is a private official Egytag mailbox. Open it through the authorized administration inbox. VIP Temp Mails is for temporary email addresses.',
            });
        }
        const ownerToken = String(data.ownerToken || data.ownershipToken || '').trim();
        const requestedAccess = await authorizeProtectedMailbox(
            req,
            data,
            requestedMailbox,
            ownerToken
        );
        if (!requestedAccess.allowed) {
            return sendProtectedMailboxJson(
                res,
                requestedAccess,
                { storage: 'json-files-only' }
            );
        }

        const context = readContext(req, { maxLimit: 5000 }, apiDomain(req, data.email, where.email, where.to, where.from));
        const args = {
            from: where.from,
            to: data.exactTo ? undefined : where.to,
            toExact: data.exactTo ? where.to : undefined,
            subject: where.subject,
            text: where.text,
            html: where.html,
            search: where.search,
            folder: data.exactTo === true && !admin(req) ? 'inbox' : where.folder,
            limit,
            includeBody: !!(data.select && (data.select.text || data.select.html)),
            includeVerificationCodes: data.includeVerificationCodes === true && data.exactTo === true,
        };
        try {
            const result = await service.search(args, context);
            if (requestedMailbox) {
                result.messages = result.messages.filter((message) => !isDeletedForMailbox(requestedMailbox, message?.guid));
                result.totalMatches = result.messages.length;
            }

            // Bind every mobile-visible numeric id to the exact GUID returned in
            // this inbox response. Old clients only send the id when opening a row.
            for (const message of result.messages) {
                if (!message || message.id === undefined || !message.guid) continue;
                if (requestedMailbox) rememberLegacyViewRef(requestedMailbox, message.id, message.guid);
                if (context.domain) rememberLegacyViewRef(context.domain, message.id, message.guid);
            }
            const response = {
                done: true,
                list: result.messages,
                count: result.totalMatches,
                isVIP: result.blockedVipCount > 0,
                storage: 'json-files-only',
            };
            res.json(response);
            if (where.to) site.trackEmail({ name: where.to, ip: req.ip });
        } catch (error) {
            res.json({ done: false, list: [], count: 0, error: error?.message || String(error) });
        }
    });

    site.onGET({ name: '/viewEmail' }, async (req, res) => {
        // Message bodies are intentionally rendered inside a same-origin sandboxed iframe
        // by both the public inbox and the admin viewer. Native Core's global security
        // shield defaults to X-Frame-Options: DENY, so override that header only for this
        // dedicated rendering endpoint. Keep all other application pages non-frameable.
        res.set('X-Frame-Options', 'SAMEORIGIN');
        res.set('Content-Security-Policy', "frame-ancestors 'self'");
        res.set('Cache-Control', 'private, no-store');
        if (!guardHttp(req, res, ['inbox'])) return;
        try {
            const guid = String(req.query?.guid || '');
            const mailbox = String(req.query?.email || req.query?.to || '');
            const normalizedMailbox = normalizeEmail(mailbox);
            const ownerToken = String(req.query?.ownerToken || req.query?.ownershipToken || '').trim();
            if (!guid) return res.sendHTML('<h1>Email Not Exists</h1>');
            const requestedAccess = await authorizeProtectedMailbox(
                req,
                req.query || {},
                normalizedMailbox,
                ownerToken
            );
            if (!requestedAccess.allowed) {
                const notice = makeProRequiredMessage(normalizedMailbox);
                if (requestedAccess.reason === 'purchase') res.status(requestedAccess.status || 403);
                return res.sendHTML(notice.html);
            }
            const result = await service.read(guid, admin(req) ? adminRequestContext(req, { maxLimit: 1 }) : readContext(req, { maxLimit: 1 }, apiDomain(req, req.query?.email, req.query?.to, req.query?.from)));
            const doc = result.message;
            const protectedMailbox = proOnlyMailboxFromMessage(doc);
            if (protectedMailbox && protectedMailbox !== normalizedMailbox) {
                const docAccess = await authorizeProtectedMailbox(
                    req,
                    req.query || {},
                    protectedMailbox,
                    ownerToken
                );
                if (!docAccess.allowed) {
                    const notice = makeProRequiredMessage(protectedMailbox);
                    if (docAccess.reason === 'purchase') res.status(docAccess.status || 403);
                    return res.sendHTML(notice.html);
                }
            }
            const html = doc.html || ('<pre>' + String(doc.text || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;') + '</pre>');
            res.sendHTML(sanitizeEmailHtml(html, { allowRemoteImages: String(req.query?.remote || '') === '1', attachments: doc.attachments, guid, mailbox }));
        } catch (error) {
            if (error.code === 'VIP_REQUIRED') return res.sendHTML('<h1>VIP Email Protected</h1>');
            res.sendHTML('<h1>Email Not Exists</h1>');
        }
    });

    site.onGET({ name: '/api/emails/attachment' }, async (req, res) => {
        if (!guardHttp(req, res, ['api'])) return;
        try {
            const guid = String(req.query?.guid || '');
            const id = String(req.query?.id || '');
            const mailbox = String(req.query?.email || req.query?.to || '');
            const normalizedMailbox = normalizeEmail(mailbox);
            const ownerToken = String(req.query?.ownerToken || req.query?.ownershipToken || '').trim();
            if (!guid || !id) return res.status(400).send('Attachment request is incomplete');
            const requestedAccess = await authorizeProtectedMailbox(
                req,
                req.query || {},
                normalizedMailbox,
                ownerToken
            );
            if (!requestedAccess.allowed) {
                return res.status(requestedAccess.status || 403).send(
                    requestedAccess.error || 'VIP Temp Mail Pro required'
                );
            }
            const result = await service.readAttachment(guid, id, admin(req) ? adminRequestContext(req, { maxLimit: 1 }) : readContext(req, { maxLimit: 1 }, apiDomain(req, mailbox)));
            const filename = safeFilename(result.meta.filename, 'attachment.bin');
            res.set('Content-Type', result.meta.contentType || 'application/octet-stream');
            res.set('Content-Disposition', (result.meta.contentDisposition === 'inline' ? 'inline' : 'attachment') + '; filename="' + filename.replace(/"/g, '') + '"');
            res.set('Cache-Control', 'private, max-age=300');
            res.end(result.content);
        } catch (error) {
            res.status(404).send('Attachment not found');
        }
    });

    site.onGET({ name: '/api/emails/eml' }, async (req, res) => {
        if (!guardHttp(req, res, ['api'])) return;
        try {
            const guid = String(req.query?.guid || '');
            const mailbox = String(req.query?.email || req.query?.to || '');
            const normalizedMailbox = normalizeEmail(mailbox);
            const ownerToken = String(req.query?.ownerToken || req.query?.ownershipToken || '').trim();
            if (!guid) return res.status(400).send('Email guid is required');
            const requestedAccess = await authorizeProtectedMailbox(
                req,
                req.query || {},
                normalizedMailbox,
                ownerToken
            );
            if (!requestedAccess.allowed) {
                return res.status(requestedAccess.status || 403).send(
                    requestedAccess.error || 'VIP Temp Mail Pro required'
                );
            }
            const result = await service.exportEml(guid, admin(req) ? adminRequestContext(req, { maxLimit: 1 }) : readContext(req, { maxLimit: 1 }, apiDomain(req, mailbox)));
            const subject = safeFilename(result.message.subject || 'email', 'email');
            res.set('Content-Type', 'message/rfc822');
            res.set('Content-Disposition', 'attachment; filename="' + subject.replace(/"/g, '') + '.eml"');
            res.set('Cache-Control', 'private, no-store');
            res.end(result.content);
        } catch (error) {
            res.status(404).send('Email not found');
        }
    });

    site.onGET({ name: '/api/emails/qr' }, (req, res) => {
        if (!guardHttp(req, res, ['api'])) return;
        try {
            const email = normalizeEmail(req.query?.email || '');
            if (!email || !email.includes('@')) return res.status(400).send('Valid email is required');
            const handoff = String(req.query?.handoff || '') === '1';
            if (handoff && (!/^[a-z0-9][a-z0-9._+%-]{0,63}@egytag\.com$/i.test(email) || service.isOfficialMessage({ to: email }))) return res.status(400).send('Public @egytag.com address required');
            const transferUrl = 'https://emails.egytag.com/o#' + encodeURIComponent(email);
            const svg = qrSvg(handoff && Buffer.byteLength(transferUrl) <= 106 ? transferUrl : email);
            res.set('Content-Type', 'image/svg+xml; charset=utf-8');
            res.set('Cache-Control', 'private, max-age=300');
            res.end(svg);
        } catch (error) {
            res.status(400).send(error?.message || 'Unable to create QR');
        }
    });

    onPost('/api/emails/delete-all', async (req, res) => {
        if (!admin(req)) return adminDenied(res);
        const data = body(req);
        const where = data.where || {};
        const limit = Math.max(1, Math.min(Number(data.limit || where.limit || 10), 5000));
        try {
            const found = await service.search({
                from: where.from,
                to: where.to,
                subject: where.subject,
                text: where.text,
                html: where.html,
                search: where.search,
                folder: where.folder,
                limit,
            }, { allowVip: true, maxLimit: 5000, domain: apiDomain(req, data.email, where.email, where.to, where.from) });
            const guids = found.messages.slice(0, limit).map((doc) => String(doc.guid));
            const result = await service.deleteMany(guids, adminContext(req, null, apiDomain(req, data.email, where.email, where.to, where.from)));
            res.json({ done: true, result: { count: result.deletedCount, deleted: result.deleted, notFound: result.notFound } });
        } catch (error) {
            res.json({ done: false, error: error?.message || String(error) });
        }
    });

    onPost('/api/emails/admin/summary', async (req, res) => {
        if (!admin(req)) return adminDenied(res);
        try {
            const context = adminRequestContext(req);
            const stats = await service.stats(context);
            const allowedDomains = new Set(context.organizationDomains || []);
            const inScope = (value) => !context.organizationId || Array.from(allowedDomains).some((domain) => addressBelongsToDomain(value, domain));
            const vip = service.listVip().filter((item) => inScope(item.email));
            const mailboxTiers = service.listMailboxTiers().filter((item) => inScope(item.email));
            const folders = context.organizationId ? Object.keys(stats.folders || {}) : service.listAdminFolders();
            res.json({
                done: true,
                browserID: browserRequestID(req),
                stats,
                vip,
                mailboxTiers,
                folders,
                storage: 'json-files-only',
                organizationId: context.organizationId || null,
            });
        } catch (error) {
            res.json({ done: false, error: error?.message || String(error) });
        }
    });

    onPost('/api/emails/admin/list', async (req, res) => {
        if (!admin(req)) return adminDenied(res);
        const data = body(req);
        const limit = Math.max(1, Math.min(Number(data.limit || 50), 250));
        const offset = Math.max(0, Number(data.offset || 0));
        const args = {
            query: data.query || data.search || '',
            from: data.from || '',
            to: data.to || '',
            subject: data.subject || '',
            folder: data.folder && data.folder !== 'all' ? data.folder : undefined,
            status: data.status && data.status !== 'all' ? data.status : undefined,
            read: data.read === true || data.read === 'read' ? true : data.read === false || data.read === 'unread' ? false : undefined,
            favorite: data.favorite === true || data.favorite === 'true' ? true : undefined,
            hasAttachments: data.hasAttachments === true || data.hasAttachments === 'true' ? true : undefined,
            after: data.after || undefined,
            before: data.before || undefined,
            sortBy: ['date', 'id', 'from', 'to', 'subject', 'folder', 'status'].includes(String(data.sortBy || '')) ? String(data.sortBy) : 'date',
            sortDir: String(data.sortDir || '').toLowerCase() === 'asc' ? 'asc' : 'desc',
            limit,
            offset,
            includeBody: false,
        };
        try {
            const result = await service.search(args, adminRequestContext(req, { maxLimit: 5000 }));
            res.json({
                done: true,
                list: result.messages,
                count: result.totalMatches,
                offset,
                limit,
                hasMore: offset + result.messages.length < result.totalMatches,
                scannedCount: result.scannedCount,
                durationMs: result.durationMs,
                sortBy: args.sortBy,
                sortDir: args.sortDir,
            });
        } catch (error) {
            res.json({ done: false, list: [], count: 0, error: error?.message || String(error) });
        }
    });

    onPost('/api/emails/admin/folder/create', async (req, res) => {
        if (!admin(req)) return adminDenied(res);
        const rawName = String(body(req).name || '').trim();
        if (!rawName) return res.json({ done: false, error: 'Folder name is required' });
        const name = cleanFolder(rawName);
        try {
            const result = await service.addAdminFolder(name);
            res.json({ done: true, result, folders: service.listAdminFolders() });
        } catch (error) {
            res.json({ done: false, error: error?.message || String(error) });
        }
    });

    onPost('/api/emails/admin/message', async (req, res) => {
        if (!admin(req)) return adminDenied(res);
        const guid = String(body(req).guid || '');
        if (!guid) return res.json({ done: false, error: 'Email guid is required' });
        try {
            const doc = (await service.read(guid, adminRequestContext(req))).message;
            doc.privacy = analyzeEmailHtml(doc.html || '');
            doc.vip = service.isVipMessage(doc);
            res.json({ done: true, doc });
        } catch (error) {
            res.json({ done: false, error: error?.message || String(error) });
        }
    });

    onPost('/api/emails/admin/update', async (req, res) => {
        if (!admin(req)) return adminDenied(res);
        const data = body(req);
        const guid = String(data.guid || '');
        if (!guid) return res.json({ done: false, error: 'Email guid is required' });
        const patch = {};
        if (data.favorite !== undefined) patch.favorite = !!data.favorite;
        if (data.read !== undefined) patch.read = !!data.read;
        if (data.folder !== undefined) patch.folder = cleanFolder(data.folder);
        if (data.status !== undefined) patch.status = String(data.status || '').trim().slice(0, 40);
        try {
            const doc = await service.update(guid, patch, adminRequestContext(req));
            res.json({ done: !!doc, doc, error: doc ? undefined : 'Email not found' });
        } catch (error) {
            res.json({ done: false, error: error?.message || String(error) });
        }
    });

    onPost('/api/emails/admin/bulk-update', async (req, res) => {
        if (!admin(req)) return adminDenied(res);
        const data = body(req);
        const guids = Array.from(new Set((Array.isArray(data.guids) ? data.guids : []).map(String))).slice(0, 5000);
        if (!guids.length) return res.json({ done: false, error: 'Select at least one email' });
        const patch = {};
        if (data.favorite !== undefined) patch.favorite = !!data.favorite;
        if (data.read !== undefined) patch.read = !!data.read;
        if (data.folder !== undefined) patch.folder = cleanFolder(data.folder);
        if (data.status !== undefined) patch.status = String(data.status || '').trim().slice(0, 40);
        try {
            const updated = [];
            const notFound = [];
            for (const guid of guids) {
                const doc = await service.update(guid, patch, adminRequestContext(req));
                if (doc) updated.push(guid);
                else notFound.push(guid);
            }
            res.json({ done: true, updatedCount: updated.length, updated, notFound });
        } catch (error) {
            res.json({ done: false, error: error?.message || String(error) });
        }
    });

    onPost('/api/emails/admin/delete', async (req, res) => {
        if (!admin(req)) return adminDenied(res);
        const guid = String(body(req).guid || '');
        if (!guid) return res.json({ done: false, error: 'Email guid is required' });
        try {
            const result = await service.delete(guid, adminRequestContext(req));
            res.json({ done: !!result.deleted, result, error: result.notFound ? 'Email not found' : undefined });
        } catch (error) {
            res.json({ done: false, error: error?.message || String(error) });
        }
    });

    onPost('/api/emails/admin/bulk-delete', async (req, res) => {
        if (!admin(req)) return adminDenied(res);
        const guids = Array.from(new Set((Array.isArray(body(req).guids) ? body(req).guids : []).map(String))).slice(0, 5000);
        if (!guids.length) return res.json({ done: false, error: 'Select at least one email' });
        try {
            const result = await service.deleteMany(guids, adminRequestContext(req));
            res.json({ done: true, result });
        } catch (error) {
            res.json({ done: false, error: error?.message || String(error) });
        }
    });

    // Scoped machine-to-machine verification emails; never accepts admin
    // credentials or an arbitrary From address. Use TLS from remote servers.
    onPost('/api/emails/transactional/chat-send', async(req,res)=>{
        if(!chatTransactional.allowed(req,site.cwd)){
            res.status(401);return res.json({done:false,error:'UNAUTHORIZED'});
        }
        let mail;
        try{mail=chatTransactional.parse(body(req))}
        catch(e){res.status(400);return res.json({done:false,error:e.message})}
        if(!outboundAllowed(req,'api')){
            res.status(429);return res.json({done:false,error:'SEND_LIMIT_REACHED'});
        }
        try{
            const result=await service.send(mail);
            res.json({done:true,id:result.guid||result.messageId||''});
        }catch(e){
            site.log('[chat-transactional] delivery error '+String(e.code||'DELIVERY_FAILED'));
            res.status(502);res.json({done:false,error:'MAIL_DELIVERY_FAILED'});
        }
    });

    onPost('/api/emails/admin/send', async (req, res) => {
        if (!admin(req)) return adminDenied(res);
        const data = body(req);
        if (!data.from || !data.to || (!data.text && !data.html)) return res.json({ done: false, error: 'From, To and message content are required' });
        if (!outboundAllowed(req, 'admin')) return res.json({ done: false, error: 'Admin sending limit reached. Try again later.' });
        try {
            const result = await service.send({
                from: data.from,
                to: data.to,
                cc: data.cc || '',
                subject: data.subject || '',
                text: data.text || '',
                html: data.html || '',
                replyTo: data.replyTo || '',
            });
            res.json({ done: true, result });
        } catch (error) {
            res.json({ done: false, error: error?.message || String(error) });
        }
    });

    onPost('/api/emails/admin/reply', async (req, res) => {
        if (!admin(req)) return adminDenied(res);
        const data = body(req);
        if (!data.guid || (!data.text && !data.html)) return res.json({ done: false, error: 'Reply content is required' });
        if (!outboundAllowed(req, 'admin')) return res.json({ done: false, error: 'Admin sending limit reached. Try again later.' });
        try {
            const original = (await service.read(String(data.guid), adminRequestContext(req))).message;
            const fallbackFrom = extractAddresses(original.to)[0] || normalizeEmail(original.to);
            const from = normalizeEmail(data.from || fallbackFrom);
            if (!from) return res.json({ done: false, error: 'A valid From address is required' });
            const result = await service.reply({ guid: String(data.guid), from, text: data.text || '', html: data.html || '' }, adminRequestContext(req));
            res.json({ done: true, result });
        } catch (error) {
            res.json({ done: false, error: error?.message || String(error) });
        }
    });

    onPost('/api/emails/admin/forward', async (req, res) => {
        if (!admin(req)) return adminDenied(res);
        const data = body(req);
        if (!data.guid || !data.to) return res.json({ done: false, error: 'Destination email is required' });
        if (!outboundAllowed(req, 'admin')) return res.json({ done: false, error: 'Admin sending limit reached. Try again later.' });
        try {
            const original = (await service.read(String(data.guid), adminRequestContext(req))).message;
            const fallbackFrom = extractAddresses(original.to)[0] || normalizeEmail(original.to);
            const from = normalizeEmail(data.from || fallbackFrom);
            if (!from) return res.json({ done: false, error: 'A valid From address is required' });
            const result = await service.forward({ guid: String(data.guid), from, to: data.to, text: data.text || '', html: data.html || '' }, adminRequestContext(req));
            res.json({ done: true, result });
        } catch (error) {
            res.json({ done: false, error: error?.message || String(error) });
        }
    });

    onPost('/api/emails/admin/mailbox-tier', async (req, res) => {
        if (!admin(req)) return adminDenied(res);
        const data = body(req);
        const email = normalizeEmail(data.email || '');
        const tier = String(data.tier || 'normal').trim().toLowerCase();
        if (!email) return res.json({ done: false, error: 'Email address is required' });
        if (!['normal', 'pro', 'vip'].includes(tier)) return res.json({ done: false, error: 'Invalid mailbox tier' });
        try {
            const result = await service.setMailboxTier(email, tier, 'admin-dashboard');
            // VIP tier remains the authoritative protection switch. Pro is an access label only.
            if (tier === 'vip') await service.setVip({ email, vip: true, source: 'admin-dashboard-tier' });
            else if (service.isVipAddress(email)) await service.removeVip(email);
            res.json({ done: true, tier, result });
        } catch (error) {
            res.json({ done: false, error: error?.message || String(error) });
        }
    });

    onPost('/api/emails/admin/vip', async (req, res) => {
        if (!admin(req)) return adminDenied(res);
        const data = body(req);
        const email = normalizeEmail(data.email || '');
        if (!email) return res.json({ done: false, error: 'Email address is required' });
        try {
            if (data.vip === false) {
                const result = await service.removeVip(email);
                return res.json({ done: true, vip: false, result });
            }
            const result = await service.setVip({ email, vip: true, source: 'admin-dashboard' });
            res.json({ done: true, vip: true, result });
        } catch (error) {
            res.json({ done: false, error: error?.message || String(error) });
        }
    });


    onPost('/api/emails/admin/policy/get', async (req, res) => {
        if (!admin(req)) return adminDenied(res);
        if (rejectOrganizationScopeForInstance(req, res, 'Security policy')) return;
        res.json({ done: true, config: policy.getConfig(), defaults: policy.getDefaults(), status: policy.status(), path: policy.filePath });
    });

    onPost('/api/emails/admin/tenants/status', async (req, res) => {
        if (!admin(req)) return adminDenied(res);
        if (!site.emailTenants) return res.json({ done: false, error: 'Tenant registry is unavailable.' });
        const organizationId = principalOrganizationId(req);
        if (!organizationId) return res.json({ done: true, status: site.emailTenants.status() });
        return res.json({ done: true, status: { organizationId, organizations: 1, domains: site.emailTenants.listDomains({organizationId}).length, senders: site.emailTenants.listSenders({organizationId}).length, senderPools: site.emailTenants.listSenderPools({organizationId}).length, accessKeys: site.emailTenants.listAccessKeys({organizationId}).length, members: site.emailTenants.listMembers({organizationId}).length, invitations: site.emailTenants.listInvitations({organizationId}).length } });
    });

    onPost('/api/emails/admin/organizations/list', async (req, res) => {
        if (!admin(req)) return adminDenied(res);
        const organizationId = principalOrganizationId(req);
        const organizations = organizationId ? site.emailTenants.listOrganizations().filter(x=>x.id===organizationId) : site.emailTenants.listOrganizations();
        return res.json({ done: true, organizations });
    });
    onPost('/api/emails/admin/organizations/create', async (req, res) => {
        if (!admin(req)) return adminDenied(res);
        try { return res.json({ done: true, organization: site.emailTenants.createOrganization(body(req)) }); }
        catch (error) { return res.json({ done: false, error: error?.message || String(error) }); }
    });
    onPost('/api/emails/admin/organizations/update', async (req, res) => {
        if (!admin(req)) return adminDenied(res);
        const data=body(req); try {
            const organizationId = principalOrganizationId(req);
            if (organizationId && String(data.id||'') !== organizationId) throw new Error('Organization not found');
            return res.json({ done: true, organization: site.emailTenants.updateOrganization(String(data.id||''), data) });
        }
        catch (error) { return res.json({ done: false, error: error?.message || String(error) }); }
    });

    onPost('/api/emails/admin/domains/list', async (req, res) => {
        if (!admin(req)) return adminDenied(res);
        return res.json({ done: true, domains: site.emailTenants.listDomains(body(req)) });
    });
    onPost('/api/emails/admin/domains/add', async (req, res) => {
        if (!admin(req)) return adminDenied(res);
        try { return res.json({ done: true, domain: site.emailTenants.addDomain(body(req)) }); }
        catch (error) { return res.json({ done: false, error: error?.message || String(error) }); }
    });
    onPost('/api/emails/admin/domains/verify', async (req, res) => {
        if (!admin(req)) return adminDenied(res);
        try { assertTenantResource(req,'domain',body(req).id); return res.json({ done: true, result: await site.emailTenants.verifyDomain(String(body(req).id||'')) }); }
        catch (error) { return res.json({ done: false, error: error?.message || String(error) }); }
    });

    onPost('/api/emails/admin/domains/update', async (req, res) => {
        if (!admin(req)) return adminDenied(res);
        const data=body(req); try { assertTenantResource(req,'domain',data.id); return res.json({ done: true, domain: site.emailTenants.updateDomain(String(data.id||''), data) }); }
        catch (error) { return res.json({ done: false, error: error?.message || String(error) }); }
    });
    onPost('/api/emails/admin/domains/delete', async (req, res) => {
        if (!admin(req)) return adminDenied(res);
        try { assertTenantResource(req,'domain',body(req).id); return res.json({ done: true, result: site.emailTenants.removeDomain(String(body(req).id||'')) }); }
        catch (error) { return res.json({ done: false, error: error?.message || String(error) }); }
    });

    onPost('/api/emails/admin/sender-pools/list', async (req, res) => {
        if (!admin(req)) return adminDenied(res);
        return res.json({ done: true, pools: site.emailTenants.listSenderPools(body(req)) });
    });
    onPost('/api/emails/admin/sender-pools/add', async (req, res) => {
        if (!admin(req)) return adminDenied(res);
        try { return res.json({ done: true, pool: site.emailTenants.addSenderPool(body(req)) }); }
        catch (error) { return res.json({ done: false, error: error?.message || String(error) }); }
    });
    onPost('/api/emails/admin/sender-pools/update', async (req, res) => {
        if (!admin(req)) return adminDenied(res);
        const data=body(req); try { assertTenantResource(req,'senderPool',data.id); return res.json({ done: true, pool: site.emailTenants.updateSenderPool(String(data.id||''), data) }); }
        catch (error) { return res.json({ done: false, error: error?.message || String(error) }); }
    });
    onPost('/api/emails/admin/sender-pools/readiness', async (req, res) => {
        if (!admin(req)) return adminDenied(res);
        try { assertTenantResource(req,'senderPool',body(req).id); return res.json({ done: true, readiness: site.emailTenants.senderPoolReadiness(String(body(req).id||'')) }); }
        catch (error) { return res.json({ done: false, error: error?.message || String(error) }); }
    });
    onPost('/api/emails/admin/sender-pools/delete', async (req, res) => {
        if (!admin(req)) return adminDenied(res);
        try { assertTenantResource(req,'senderPool',body(req).id); return res.json({ done: true, result: site.emailTenants.removeSenderPool(String(body(req).id||'')) }); }
        catch (error) { return res.json({ done: false, error: error?.message || String(error) }); }
    });

    onPost('/api/emails/admin/senders/list', async (req, res) => {
        if (!admin(req)) return adminDenied(res);
        return res.json({ done: true, senders: site.emailTenants.listSenders(body(req)) });
    });
    onPost('/api/emails/admin/senders/add', async (req, res) => {
        if (!admin(req)) return adminDenied(res);
        try { return res.json({ done: true, sender: site.emailTenants.addSender(body(req)) }); }
        catch (error) { return res.json({ done: false, error: error?.message || String(error) }); }
    });
    onPost('/api/emails/admin/senders/readiness', async (req, res) => {
        if (!admin(req)) return adminDenied(res);
        try { assertTenantResource(req,'sender',body(req).id); return res.json({ done: true, readiness: site.emailTenants.senderReadiness(String(body(req).id||'')) }); }
        catch (error) { return res.json({ done: false, error: error?.message || String(error) }); }
    });

    onPost('/api/emails/admin/senders/update', async (req, res) => {
        if (!admin(req)) return adminDenied(res);
        const data=body(req); try { assertTenantResource(req,'sender',data.id); return res.json({ done: true, sender: site.emailTenants.updateSender(String(data.id||''), data) }); }
        catch (error) { return res.json({ done: false, error: error?.message || String(error) }); }
    });
    onPost('/api/emails/admin/senders/delete', async (req, res) => {
        if (!admin(req)) return adminDenied(res);
        try { assertTenantResource(req,'sender',body(req).id); return res.json({ done: true, result: site.emailTenants.removeSender(String(body(req).id||'')) }); }
        catch (error) { return res.json({ done: false, error: error?.message || String(error) }); }
    });

    onPost('/api/emails/admin/access-keys/list', async (req, res) => {
        if (!admin(req)) return adminDenied(res);
        const data = body(req);
        return res.json({ done: true, accessKeys: site.emailTenants.listAccessKeys({ organizationId: data.organizationId || undefined, status: data.status || undefined }) });
    });
    onPost('/api/emails/admin/access-keys/create', async (req, res) => {
        if (!admin(req)) return adminDenied(res);
        try { return res.json({ done: true, ...site.emailTenants.createAccessKey(body(req)) }); }
        catch (error) { return res.json({ done: false, error: error?.message || String(error) }); }
    });
    onPost('/api/emails/admin/access-keys/revoke', async (req, res) => {
        if (!admin(req)) return adminDenied(res);
        const data=body(req);
        try {
            const organizationId=principalOrganizationId(req);
            const key=site.emailTenants.listAccessKeys().find(x=>x.id===String(data.id||''));
            if(!key || (organizationId && key.organizationId!==organizationId)) throw new Error('Access key not found');
            return res.json({ done:true, key:site.emailTenants.revokeAccessKey(String(data.id||'')) });
        } catch(error){ return res.json({done:false,error:error?.message||String(error)}); }
    });

    onPost('/api/emails/admin/members/list', async (req, res) => {
        if (!admin(req)) return adminDenied(res);
        const data=body(req);
        return res.json({ done:true, members:site.emailTenants.listMembers({ organizationId:data.organizationId||undefined, status:data.status||undefined }) });
    });
    onPost('/api/emails/admin/members/update', async (req, res) => {
        if (!admin(req)) return adminDenied(res);
        const data=body(req);
        try {
            const organizationId=principalOrganizationId(req);
            const member=site.emailTenants.listMembers().find(x=>x.id===String(data.id||''));
            if(!member || (organizationId && member.organizationId!==organizationId)) throw new Error('Member not found');
            return res.json({done:true,member:site.emailTenants.updateMember(String(data.id||''),data)});
        } catch(error){ return res.json({done:false,error:error?.message||String(error)}); }
    });
    onPost('/api/emails/admin/members/delete', async (req, res) => {
        if (!admin(req)) return adminDenied(res);
        const data=body(req);
        try {
            const organizationId=principalOrganizationId(req);
            const member=site.emailTenants.listMembers().find(x=>x.id===String(data.id||''));
            if(!member || (organizationId && member.organizationId!==organizationId)) throw new Error('Member not found');
            return res.json({done:true,result:site.emailTenants.removeMember(String(data.id||''))});
        } catch(error){ return res.json({done:false,error:error?.message||String(error)}); }
    });
    onPost('/api/emails/admin/invitations/list', async (req, res) => {
        if (!admin(req)) return adminDenied(res);
        const data=body(req);
        return res.json({done:true,invitations:site.emailTenants.listInvitations({ organizationId:data.organizationId||undefined, status:data.status||undefined })});
    });
    onPost('/api/emails/admin/invitations/create', async (req, res) => {
        if (!admin(req)) return adminDenied(res);
        try { return res.json({done:true,...site.emailTenants.createInvitation(body(req))}); }
        catch(error){ return res.json({done:false,error:error?.message||String(error)}); }
    });
    onPost('/api/emails/admin/invitations/revoke', async (req, res) => {
        if (!admin(req)) return adminDenied(res);
        const data=body(req);
        try {
            const organizationId=principalOrganizationId(req);
            const invite=site.emailTenants.listInvitations().find(x=>x.id===String(data.id||''));
            if(!invite || (organizationId && invite.organizationId!==organizationId)) throw new Error('Invitation not found');
            return res.json({done:true,invitation:site.emailTenants.revokeInvitation(String(data.id||''))});
        } catch(error){ return res.json({done:false,error:error?.message||String(error)}); }
    });

    onPost('/api/emails/admin/instance/get', async (req, res) => {
        if (!admin(req)) return adminDenied(res);
        if (rejectOrganizationScopeForInstance(req, res, 'Instance settings')) return;
        if (!site.emailInstance) return res.json({ done: false, error: 'Instance configuration is unavailable.' });
        return res.json({ done: true, config: site.emailInstance.getPublic() });
    });

    onPost('/api/emails/admin/instance/update', async (req, res) => {
        if (!admin(req)) return adminDenied(res);
        if (rejectOrganizationScopeForInstance(req, res, 'Instance settings')) return;
        if (!site.emailInstance) return res.json({ done: false, error: 'Instance configuration is unavailable.' });
        try {
            const result = site.emailInstance.update(body(req).config || {});
            await service.store.audit('admin_instance_config_update', { browser: browserRequestID(req) || '', ip: clientIp(req), updatedAt: new Date().toISOString() });
            return res.json({ done: true, ...result });
        } catch (error) {
            return res.json({ done: false, error: error?.message || String(error) });
        }
    });

    onPost('/api/emails/admin/policy/update', async (req, res) => {
        if (!admin(req)) return adminDenied(res);
        if (rejectOrganizationScopeForInstance(req, res, 'Security policy')) return;
        try {
            const data = body(req);
            const config = policy.update(data.config && typeof data.config === 'object' ? data.config : data);
            await service.store.audit('admin_policy_update', { browser: browserRequestID(req) || '', ip: clientIp(req), updatedAt: config.updatedAt });
            res.json({ done: true, config, status: policy.status() });
        } catch (error) {
            res.json({ done: false, error: error?.message || String(error) });
        }
    });

    onPost('/api/emails/admin/policy/reset', async (req, res) => {
        if (!admin(req)) return adminDenied(res);
        if (rejectOrganizationScopeForInstance(req, res, 'Security policy')) return;
        try {
            const config = policy.reset();
            await service.store.audit('admin_policy_reset', { browser: browserRequestID(req) || '', ip: clientIp(req), updatedAt: config.updatedAt });
            res.json({ done: true, config, status: policy.status() });
        } catch (error) {
            res.json({ done: false, error: error?.message || String(error) });
        }
    });

    onPost('/api/emails/admin/policy/test', async (req, res) => {
        if (!admin(req)) return adminDenied(res);
        if (rejectOrganizationScopeForInstance(req, res, 'Security policy')) return;
        const data = body(req);
        const type = String(data.type || '').toLowerCase();
        const value = String(data.value || '');
        let result;
        if (type === 'ip') result = policy.checkIp(value);
        else if (type === 'to') result = policy.checkAddress('to', value);
        else if (type === 'subject') result = policy.checkSubject(value);
        else if (type === 'ignore') result = policy.shouldIgnore(data.from || value, data.subject || '');
        else result = policy.checkAddress('from', value);
        res.json({ done: true, type: type || 'from', value, result });
    });


    onPost('/api/emails/admin/official-inbox/list', async (req, res) => {
        if (!admin(req)) return adminDenied(res);
        const triage = site.officialInboxTriage;
        if (!triage) return res.json({done:false,error:'Official inbox triage unavailable'});
        try { res.json({done:true,result:triage.list(body(req))}); }
        catch (error) { res.json({done:false,error:error?.message || String(error)}); }
    });

    function scopedCampaignForAdmin(req, id) {
        const campaign = campaignEngine.get(String(id || ''));
        const organizationId = String(body(req).organizationId || '').trim();
        if (organizationId && String(campaign.organizationId || '') !== organizationId) throw new Error('Campaign not found');
        return campaign;
    }

    onPost('/api/emails/admin/campaigns/status', async (req, res) => {
        if (!admin(req)) return adminDenied(res);
        if (!campaignEngine) return res.json({ done: false, error: 'Campaign engine is unavailable.' });
        res.json({ done: true, status: campaignEngine.status() });
    });
    onPost('/api/emails/admin/campaigns/list', async (req, res) => {
        if (!admin(req)) return adminDenied(res);
        if (!campaignEngine) return res.json({ done: false, error: 'Campaign engine is unavailable.' });
        try { res.json({ done: true, result: campaignEngine.list(body(req)) }); }
        catch (error) { res.json({ done: false, error: error?.message || String(error) }); }
    });
    onPost('/api/emails/admin/campaigns/get', async (req, res) => {
        if (!admin(req)) return adminDenied(res);
        if (!campaignEngine) return res.json({ done: false, error: 'Campaign engine is unavailable.' });
        try { res.json({ done: true, campaign: scopedCampaignForAdmin(req, body(req).id) }); }
        catch (error) { res.json({ done: false, error: error?.message || String(error) }); }
    });
    onPost('/api/emails/admin/campaigns/create', async (req, res) => {
        if (!admin(req)) return adminDenied(res);
        if (!campaignEngine) return res.json({ done: false, error: 'Campaign engine is unavailable.' });
        try { res.json({ done: true, campaign: campaignEngine.create(body(req)) }); }
        catch (error) { res.json({ done: false, error: error?.message || String(error) }); }
    });
    onPost('/api/emails/admin/campaigns/update', async (req, res) => {
        if (!admin(req)) return adminDenied(res);
        if (!campaignEngine) return res.json({ done: false, error: 'Campaign engine is unavailable.' });
        const data = body(req);
        try { scopedCampaignForAdmin(req, data.id); res.json({ done: true, campaign: campaignEngine.update(String(data.id || ''), data) }); }
        catch (error) { res.json({ done: false, error: error?.message || String(error) }); }
    });
    for (const [action, method] of [['start','start'],['pause','pause'],['resume','resume'],['stop','stop']]) {
        onPost('/api/emails/admin/campaigns/' + action, async (req, res) => {
            if (!admin(req)) return adminDenied(res);
            if (!campaignEngine) return res.json({ done: false, error: 'Campaign engine is unavailable.' });
            try { scopedCampaignForAdmin(req, body(req).id); res.json({ done: true, campaign: campaignEngine[method](String(body(req).id || '')) }); }
            catch (error) { res.json({ done: false, error: error?.message || String(error) }); }
        });
    }
    onPost('/api/emails/admin/campaigns/delete', async (req, res) => {
        if (!admin(req)) return adminDenied(res);
        if (!campaignEngine) return res.json({ done: false, error: 'Campaign engine is unavailable.' });
        try { scopedCampaignForAdmin(req, body(req).id); res.json({ done: true, result: campaignEngine.remove(String(body(req).id || '')) }); }
        catch (error) { res.json({ done: false, error: error?.message || String(error) }); }
    });
    onPost('/api/emails/admin/campaigns/report', async (req, res) => {
        if (!admin(req)) return adminDenied(res);
        if (!campaignEngine) return res.json({ done: false, error: 'Campaign engine is unavailable.' });
        try { scopedCampaignForAdmin(req, body(req).id); res.json({ done: true, report: campaignEngine.report(String(body(req).id || '')) }); }
        catch (error) { res.json({ done: false, error: error?.message || String(error) }); }
    });

    onPost('/api/emails/admin/schedules/status', async (req, res) => {
        if (!admin(req)) return adminDenied(res);
        if (!scheduler) return res.json({ done: false, error: 'Scheduler service is unavailable.' });
        res.json({ done: true, status: scheduler.status(body(req)) });
    });

    onPost('/api/emails/admin/schedules/list', async (req, res) => {
        if (!admin(req)) return adminDenied(res);
        if (!scheduler) return res.json({ done: false, error: 'Scheduler service is unavailable.' });
        try { res.json({ done: true, result: scheduler.list(body(req)) }); }
        catch (error) { res.json({ done: false, error: error?.message || String(error) }); }
    });

    onPost('/api/emails/admin/schedules/get', async (req, res) => {
        if (!admin(req)) return adminDenied(res);
        if (!scheduler) return res.json({ done: false, error: 'Scheduler service is unavailable.' });
        try { res.json({ done: true, task: scheduler.get(String(body(req).id || ''), true, String(body(req).organizationId || '').trim()) }); }
        catch (error) { res.json({ done: false, error: error?.message || String(error) }); }
    });

    onPost('/api/emails/admin/schedules/create', async (req, res) => {
        if (!admin(req)) return adminDenied(res);
        if (!scheduler) return res.json({ done: false, error: 'Scheduler service is unavailable.' });
        try {
            const task = await scheduler.schedule(body(req), { client: 'admin-dashboard', organizationId: String(body(req).organizationId || '').trim() });
            res.json({ done: true, task });
        } catch (error) {
            res.json({ done: false, error: error?.message || String(error) });
        }
    });

    onPost('/api/emails/admin/schedules/update', async (req, res) => {
        if (!admin(req)) return adminDenied(res);
        if (!scheduler) return res.json({ done: false, error: 'Scheduler service is unavailable.' });
        const data = body(req);
        try {
            const task = await scheduler.update(String(data.id || ''), data);
            res.json({ done: true, task });
        } catch (error) {
            res.json({ done: false, error: error?.message || String(error) });
        }
    });

    onPost('/api/emails/admin/schedules/cancel', async (req, res) => {
        if (!admin(req)) return adminDenied(res);
        if (!scheduler) return res.json({ done: false, error: 'Scheduler service is unavailable.' });
        try { res.json({ done: true, task: await scheduler.cancel(String(body(req).id || ''), { organizationId: String(body(req).organizationId || '').trim() }) }); }
        catch (error) { res.json({ done: false, error: error?.message || String(error) }); }
    });

    onPost('/api/emails/admin/schedules/send-now', async (req, res) => {
        if (!admin(req)) return adminDenied(res);
        if (!scheduler) return res.json({ done: false, error: 'Scheduler service is unavailable.' });
        try { res.json({ done: true, task: await scheduler.sendNow(String(body(req).id || ''), { organizationId: String(body(req).organizationId || '').trim() }) }); }
        catch (error) { res.json({ done: false, error: error?.message || String(error) }); }
    });

    onPost('/api/emails/admin/schedules/retry', async (req, res) => {
        if (!admin(req)) return adminDenied(res);
        if (!scheduler) return res.json({ done: false, error: 'Scheduler service is unavailable.' });
        const data = body(req);
        try { res.json({ done: true, task: await scheduler.retry(String(data.id || ''), data) }); }
        catch (error) { res.json({ done: false, error: error?.message || String(error) }); }
    });

    onPost('/api/emails/admin/deliverability/status', async (req, res) => {
        if (!admin(req)) return adminDenied(res);
        const data = body(req);
        const organizationId = String(data.organizationId || '').trim();
        let deliveryStatus = deliverability.status();
        if (organizationId) {
            const allowedDomains = new Set(site.emailTenants.organizationDomains(organizationId));
            const domains = (deliveryStatus.domains || []).filter((item) => allowedDomains.has(item.domain));
            const aggregate = domains.reduce((acc, item) => {
                for (const key of ['hourAttempts','dayAttempts','sent','failed','hardBounces','softBounces','complaints','unsubscribes']) acc[key] += Number(item[key] || 0);
                return acc;
            }, { hourAttempts:0, dayAttempts:0, sent:0, failed:0, hardBounces:0, softBounces:0, complaints:0, unsubscribes:0 });
            deliveryStatus = Object.assign({}, deliveryStatus, { organizationId, global: aggregate, domains, providers: [] });
        }
        res.json({
            done: true,
            status: deliveryStatus,
            config: deliverability.getConfig(),
            feedbackWebhookEnabled: !!String(process.env.EMAIL_FEEDBACK_TOKEN || '').trim(),
            feedbackEndpoint: '/api/emails/feedback',
            inboundArfDetection: true,
            inboundDsnDetection: true,
            oneClickUnsubscribe: true,
        });
    });

    onPost('/api/emails/admin/deliverability/config', async (req, res) => {
        if (!admin(req)) return adminDenied(res);
        if (rejectOrganizationScopeForInstance(req, res, 'Deliverability configuration')) return;
        const data = body(req);
        try {
            const config = data.config ? deliverability.updateConfig(data.config) : deliverability.getConfig();
            if (data.config) await service.store.audit('admin_deliverability_config_update', { browser: browserRequestID(req) || '', updatedAt: config.updatedAt });
            res.json({ done: true, config, status: deliverability.status() });
        } catch (error) {
            res.json({ done: false, error: error?.message || String(error) });
        }
    });

    onPost('/api/emails/admin/deliverability/preflight', async (req, res) => {
        if (!admin(req)) return adminDenied(res);
        const data = body(req);
        try { res.json({ done: true, result: deliverability.preflightReport(data.from || '', data.to || data.recipients || [], { organizationId: String(data.organizationId || '').trim() }) }); }
        catch (error) { res.json({ done: false, error: error?.message || String(error) }); }
    });

    onPost('/api/emails/admin/deliverability/suppressions/list', async (req, res) => {
        if (!admin(req)) return adminDenied(res);
        try { res.json({ done: true, result: deliverability.listSuppressions(body(req)) }); }
        catch (error) { res.json({ done: false, error: error?.message || String(error) }); }
    });

    onPost('/api/emails/admin/deliverability/suppressions/add', async (req, res) => {
        if (!admin(req)) return adminDenied(res);
        const data = body(req);
        try {
            const item = deliverability.addSuppression(data.email, data.type || 'manual', data.reason || '', 'admin-dashboard', String(data.organizationId || '').trim());
            await service.store.audit('admin_suppression_add', { email: item.email, type: item.type });
            res.json({ done: true, item });
        } catch (error) { res.json({ done: false, error: error?.message || String(error) }); }
    });

    onPost('/api/emails/admin/deliverability/suppressions/remove', async (req, res) => {
        if (!admin(req)) return adminDenied(res);
        try {
            const result = deliverability.removeSuppression(body(req).email, String(body(req).organizationId || '').trim());
            await service.store.audit('admin_suppression_remove', result);
            res.json({ done: true, result });
        } catch (error) { res.json({ done: false, error: error?.message || String(error) }); }
    });

    onPost('/api/emails/admin/deliverability/feedback', async (req, res) => {
        if (!admin(req)) return adminDenied(res);
        const data = body(req);
        try {
            const result = deliverability.reportFeedback({ email: data.email, type: data.type, reason: data.reason || '', source: 'admin-dashboard', organizationId: String(data.organizationId || '').trim() });
            runtimeMonitor.increment('feedbackEvents');
            await service.store.audit('admin_delivery_feedback', result);
            res.json({ done: true, result, status: deliverability.status() });
        } catch (error) { res.json({ done: false, error: error?.message || String(error) }); }
    });

    onPost('/api/emails/admin/health', async (req, res) => {
        if (!admin(req)) return adminDenied(res);
        try {
            const snapshot = await runtimeMonitor.snapshot({ scheduler, deliverability, service, policy, operationsManager });
            res.json({ done: true, snapshot });
        } catch (error) {
            res.json({ done: false, error: error?.message || String(error) });
        }
    });

    onPost('/api/emails/admin/operations/sender-volume', async (req, res) => {
        if (!admin(req)) return adminDenied(res);
        if (rejectOrganizationScopeForInstance(req, res, 'Sender-volume review')) return;
        try {
            if (!site.emailSenderVolumeMonitor) throw new Error('Sender-volume monitor is unavailable.');
            res.json({ done: true, result: site.emailSenderVolumeMonitor.status(body(req) || {}) });
        } catch (error) { res.json({ done: false, error: error?.message || String(error) }); }
    });

    onPost('/api/emails/admin/operations/sender-volume/review', async (req, res) => {
        if (!admin(req)) return adminDenied(res);
        if (rejectOrganizationScopeForInstance(req, res, 'Sender-volume review')) return;
        try {
            const args = body(req) || {};
            const item = site.emailSenderVolumeMonitor?.setReviewStatus(String(args.id || ''), String(args.status || 'reviewed'));
            if (!item) throw new Error('Review item not found');
            res.json({ done: true, item });
        } catch (error) { res.json({ done: false, error: error?.message || String(error) }); }
    });

    onPost('/api/emails/admin/operations/sender-volume/mark-notified', async (req, res) => {
        if (!admin(req)) return adminDenied(res);
        if (rejectOrganizationScopeForInstance(req, res, 'Sender-volume notifications')) return;
        try { res.json({ done: true, result: site.emailSenderVolumeMonitor.markNotified((body(req) || {}).ids || []) }); }
        catch (error) { res.json({ done: false, error: error?.message || String(error) }); }
    });

    onPost('/api/emails/admin/operations/status', async (req, res) => {
        if (!admin(req)) return adminDenied(res);
        if (rejectOrganizationScopeForInstance(req, res, 'Backup & Storage')) return;
        try { res.json({ done: true, status: operationsManager.status() }); }
        catch (error) { res.json({ done: false, error: error?.message || String(error) }); }
    });

    onPost('/api/emails/admin/operations/config', async (req, res) => {
        if (!admin(req)) return adminDenied(res);
        if (rejectOrganizationScopeForInstance(req, res, 'Backup & Storage')) return;
        try {
            const data = body(req);
            const config = data.config ? operationsManager.updateConfig(data.config) : operationsManager.getConfig();
            if (data.config) await service.store.audit('admin_storage_config_update', { browser: browserRequestID(req) || '', updatedAt: new Date().toISOString() });
            res.json({ done: true, config, status: operationsManager.status() });
        } catch (error) { res.json({ done: false, error: error?.message || String(error) }); }
    });

    onPost('/api/emails/admin/operations/backup/create', async (req, res) => {
        if (!admin(req)) return adminDenied(res);
        if (rejectOrganizationScopeForInstance(req, res, 'Backup & Storage')) return;
        try { res.json({ done: true, result: await operationsManager.createBackup(body(req)) }); }
        catch (error) { res.json({ done: false, error: error?.message || String(error) }); }
    });

    onPost('/api/emails/admin/operations/backups/list', async (req, res) => {
        if (!admin(req)) return adminDenied(res);
        if (rejectOrganizationScopeForInstance(req, res, 'Backup & Storage')) return;
        try { res.json({ done: true, result: operationsManager.listBackups() }); }
        catch (error) { res.json({ done: false, error: error?.message || String(error) }); }
    });

    onPost('/api/emails/admin/operations/backup/validate', async (req, res) => {
        if (!admin(req)) return adminDenied(res);
        if (rejectOrganizationScopeForInstance(req, res, 'Backup & Storage')) return;
        try { res.json({ done: true, result: await operationsManager.validateBackup(String(body(req).id || '')) }); }
        catch (error) { res.json({ done: false, error: error?.message || String(error) }); }
    });

    onPost('/api/emails/admin/operations/restore/preview', async (req, res) => {
        if (!admin(req)) return adminDenied(res);
        if (rejectOrganizationScopeForInstance(req, res, 'Backup & Storage')) return;
        try { res.json({ done: true, result: await operationsManager.restorePreview(String(body(req).id || ''), body(req)) }); }
        catch (error) { res.json({ done: false, error: error?.message || String(error) }); }
    });

    onPost('/api/emails/admin/operations/restore/execute', async (req, res) => {
        if (!admin(req)) return adminDenied(res);
        if (rejectOrganizationScopeForInstance(req, res, 'Backup & Storage')) return;
        const data = body(req);
        try { res.json({ done: true, result: await operationsManager.restore(String(data.id || ''), data) }); }
        catch (error) { res.json({ done: false, error: error?.message || String(error) }); }
    });

    onPost('/api/emails/admin/operations/storage/report', async (req, res) => {
        if (!admin(req)) return adminDenied(res);
        if (rejectOrganizationScopeForInstance(req, res, 'Backup & Storage')) return;
        try { res.json({ done: true, report: operationsManager.storageReport() }); }
        catch (error) { res.json({ done: false, error: error?.message || String(error) }); }
    });

    onPost('/api/emails/admin/operations/cleanup/preview', async (req, res) => {
        if (!admin(req)) return adminDenied(res);
        if (rejectOrganizationScopeForInstance(req, res, 'Backup & Storage')) return;
        try { res.json({ done: true, result: operationsManager.cleanupPreview(body(req)) }); }
        catch (error) { res.json({ done: false, error: error?.message || String(error) }); }
    });

    onPost('/api/emails/admin/operations/cleanup/execute', async (req, res) => {
        if (!admin(req)) return adminDenied(res);
        if (rejectOrganizationScopeForInstance(req, res, 'Backup & Storage')) return;
        try { res.json({ done: true, result: await operationsManager.cleanupExecute(body(req)) }); }
        catch (error) { res.json({ done: false, error: error?.message || String(error) }); }
    });

    onPost('/api/emails/admin/operations/maintenance/run', async (req, res) => {
        if (!admin(req)) return adminDenied(res);
        if (rejectOrganizationScopeForInstance(req, res, 'Backup & Storage')) return;
        try { res.json({ done: true, result: await operationsManager.runMaintenance(body(req)) }); }
        catch (error) { res.json({ done: false, error: error?.message || String(error) }); }
    });

    onPost('/api/emails/admin/operations/alerts', async (req, res) => {
        if (!admin(req)) return adminDenied(res);
        if (rejectOrganizationScopeForInstance(req, res, 'Backup & Storage')) return;
        try { res.json({ done: true, result: operationsManager.alerts(body(req)) }); }
        catch (error) { res.json({ done: false, error: error?.message || String(error) }); }
    });

    onPost('/api/emails/admin/operations/history', async (req, res) => {
        if (!admin(req)) return adminDenied(res);
        if (rejectOrganizationScopeForInstance(req, res, 'Backup & Storage')) return;
        try { res.json({ done: true, history: operationsManager.historyList(body(req).limit || 144) }); }
        catch (error) { res.json({ done: false, error: error?.message || String(error) }); }
    });

    onPost({ name: '/generate-new-email' }, async (req, res) => {
        const data = body(req);
        const proOnly = data.proOnly === true || String(data.client || '').trim().toLowerCase() === 'vip-temp-mail-pro';
        if (proOnly) {
            const auth = await authorizeProPurchase(req, data);
            if (!auth.allowed) {
                res.status(auth.status || 403);
                return res.json({ done: false, error: auth.error, code: auth.code });
            }
        }

        let result = '';
        const characters = 'abcdefghijklmnopqrstuvwxyz';
        const numbers = '0123456789';
        const length = crypto.randomInt(8, 17);
        let counter = 0;
        const first = crypto.randomInt(4, 7);
        while (counter < first) {
            result += characters.charAt(Math.floor(Math.random() * characters.length));
            counter += 1;
        }
        result += ['.', '', '_', '', '-'][crypto.randomInt(0, 5)] || '';
        counter = 0;
        const last = crypto.randomInt(4, 7);
        while (counter < last) {
            result += characters.charAt(Math.floor(Math.random() * characters.length));
            counter += 1;
        }
        if (length > first + last) {
            result += ['.', '', '_', '', '-'][crypto.randomInt(0, 5)] || '';
            counter = 0;
            while (counter < length - (first + last)) {
                result += numbers.charAt(Math.floor(Math.random() * numbers.length));
                counter += 1;
            }
        }
        const domain = currentDomain(req);
        if (!domain) return res.json({ done: false, error: 'Unable to determine current mail domain' });
        result += '@' + domain;
        const ownerToken = proOnly ? issueOwnershipToken(result, { proOnly: true }) : '';
        res.json({
            done: true,
            email: result,
            domain,
            ...(ownerToken ? { ownerToken, proOnly: true } : {}),
        });
    });
};
