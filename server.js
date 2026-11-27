'use strict';

const fs = require('fs');
const path = require('path');
const { createEmailInstanceConfig } = require('./apps/emails/core/instance-config');
const { createMailTenantRegistry } = require('./apps/emails/core/tenant-registry');
const emailInstance = createEmailInstanceConfig({ cwd: __dirname });
emailInstance.applyProcessEnv();
const { PassThrough } = require('stream');
const SMTPServer = require('smtp-server').SMTPServer;
const parser = require('mailparser').simpleParser;
const { createSmtpOutboundTransport } = require('./apps/emails/core/smtp-outbound');
const sendmail = createSmtpOutboundTransport({ logger: (message) => console.log('[smtp-outbound]', message) });
const { createEmailService } = require('./apps/emails/core/email-service');
const { createEmailAbusePolicy } = require('./apps/emails/core/abuse-policy');
const { acceptedEnvelopeRecipients } = require('./apps/emails/core/smtp-recipient');
const { createEmailMcpService } = require('./apps/emails/mcp-service');
const { createEmailScheduler } = require('./apps/emails/core/email-scheduler');
const { createEmailCampaignEngine } = require('./apps/emails/core/email-campaign-engine');
const { OfficialInboxTriage } = require('./apps/emails/core/official-inbox-triage');
const { createEmailDeliverabilityEngine } = require('./apps/emails/core/deliverability-engine');
const { createEmailRuntimeMonitor } = require('./apps/emails/core/runtime-monitor');
const { createEmailBackupStorageManager } = require('./apps/emails/core/backup-storage-manager');
const { createEmailUnsubscribeService } = require('./apps/emails/core/unsubscribe-service');
const { SenderVolumeMonitor } = require('./apps/emails/core/sender-volume-monitor');
const { startEmailMcpServer } = require('./apps/emails/mcp-server');

const core = require('./vendor/social-browser-core');
const site = core({
    port: Number(process.env.EMAIL_HTTP_PORT || 60025),
    host: process.env.EMAIL_HTTP_HOST || '0.0.0.0',
    cwd: __dirname,
    request: {
        maxBodyBytes: Number(process.env.EMAIL_HTTP_MAX_BODY_BYTES || 5 * 1024 * 1024),
        maxFileBytes: Number(process.env.EMAIL_HTTP_MAX_FILE_BYTES || 25 * 1024 * 1024),
        uploadDir: path.join(__dirname, 'localStorage', 'uploads'),
    },
    observability: {
        endpoints: true,
        prefix: '/_core',
        tracing: { enabled: true, max: 1000 },
    },
    gracefulShutdown: { signals: true, forceAfterMs: 10000 },
});

// Native Core is the runtime authority. The legacy iSite runtime is not loaded.
site.cwd = __dirname;
site.emailInstance = emailInstance;
site.emailTenants = createMailTenantRegistry({ filePath: process.env.EMAIL_TENANT_REGISTRY || path.join(site.cwd, 'localStorage', 'email-tenants', 'registry.json'), instanceConfig: site.emailInstance });
site.dir = path.join(__dirname, 'site_files');
site.apps = [{ name: 'emails', name2: 'emails', path: path.join(__dirname, 'apps', 'emails') }];
site.options = site.options || {};
site.options.lang = 'En';
site.log = typeof site.log === 'function' ? site.log.bind(site) : console.log.bind(console);
site.use((req, res, next) => {
    // Small response-name bridge used by the existing email app. These aliases
    // map directly to Native Core response primitives; no iSite runtime is loaded.
    if (typeof res.sendHTML !== 'function') res.sendHTML = res.send.bind(res);
    if (typeof res.htmlContent !== 'function') res.htmlContent = res.send.bind(res);
    next();
});

const { createNativeTemplateRenderer } = require('./apps/emails/core/native-template');
site.emailTemplateRenderer = createNativeTemplateRenderer(site);

// Keep the existing app route descriptors, but render their HTML through the
// parser bundled inside @social-browser/core instead of loading iSite runtime.
const nativeOnGET = site.onGET.bind(site);
function normalizedRouteName(name) {
    name = String(name ?? '').trim();
    if (!name) return '/';
    return name.startsWith('/') ? name : '/' + name;
}
site.onGET = function onGETNativeBridge(route, callback) {
    if (route && typeof route === 'object' && !Array.isArray(route)) {
        const copy = { ...route };
        const names = Array.isArray(copy.name) ? copy.name.map(normalizedRouteName) : normalizedRouteName(copy.name);
        copy.name = names;
        if (copy.path && typeof callback !== 'function') {
            const file = path.resolve(copy.path);
            const parserEnabled = String(copy.parser || '').toLowerCase().includes('html');
            const register = (name) => nativeOnGET({ name, overwrite: copy.overwrite === true }, (req, res) => {
                if (!fs.existsSync(file)) {
                    if (typeof res.status === 'function') res.status(404);
                    return res.end('Not Found');
                }
                if (parserEnabled) return site.emailTemplateRenderer.renderResponse(req, res, file);
                const content = fs.readFileSync(file);
                if (typeof res.set === 'function') res.set('Content-Type', 'text/html; charset=utf-8');
                return res.end(content);
            });
            if (Array.isArray(names)) { let result; for (const name of names) result = register(name); return result; }
            return register(names);
        }
        return nativeOnGET(copy, callback);
    }
    if (typeof route === 'string') route = normalizedRouteName(route);
    return nativeOnGET(route, callback);
};


site.emailRuntimeMonitor = createEmailRuntimeMonitor();
site.emailRuntimeMonitor.component('site', 'starting');

site.emailAbusePolicy = createEmailAbusePolicy({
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
    localRecipientDomain: (domainName) => site.emailTenants.isManagedMailDomain(domainName),
});

site.emailDeliverability = createEmailDeliverabilityEngine({
    baseDir: process.env.EMAIL_DELIVERABILITY_DIR || path.join(site.cwd, 'localStorage', 'email-deliverability'),
    logger: (message) => site.log(message),
});

site.emailUnsubscribe = createEmailUnsubscribeService({
    deliverability: site.emailDeliverability,
    baseDir: process.env.EMAIL_UNSUBSCRIBE_DIR || path.join(site.cwd, 'localStorage', 'email-unsubscribe'),
    publicOrigin: site.emailInstance.get().network.publicOrigin,
    monitor: site.emailRuntimeMonitor,
});

site.emailService = createEmailService({
    sendmail,
    dataDir: process.env.EMAIL_DATA_DIR || path.join(site.cwd, 'localStorage', 'email-files'),
    vipPath: process.env.EMAIL_VIP_FILE || path.join(site.cwd, 'localStorage', 'vip-email-list.json'),
    maxMessages: Number(process.env.EMAIL_MAX_MESSAGES || 100000),
    logger: (message) => site.log(message),
    abusePolicy: site.emailAbusePolicy,
    deliverability: site.emailDeliverability,
    unsubscribe: site.emailUnsubscribe,
    monitor: site.emailRuntimeMonitor,
    tenantRegistry: site.emailTenants,
});
site.emailStore = site.emailService.store;
site.emailOperationsManager = createEmailBackupStorageManager({
    emailService: site.emailService,
    monitor: site.emailRuntimeMonitor,
    rootDir: path.join(site.cwd, 'localStorage'),
    backupDir: process.env.EMAIL_BACKUP_DIR || path.join(site.cwd, 'localStorage', 'email-backups'),
    controlDir: process.env.EMAIL_STORAGE_CONTROL_DIR || path.join(site.cwd, 'localStorage', 'email-storage'),
    alertWebhook: process.env.EMAIL_OPS_ALERT_WEBHOOK || '',
    logger: (message) => site.log(message),
});

// Monitoring only: a sender is queued for review when daily accepted volume
// EXCEEDS 5,000 by registrable sender domain or SMTP peer IP. Never block.
site.emailSenderVolumeMonitor = new SenderVolumeMonitor({
    dir: path.join(site.cwd, 'localStorage', 'email-sender-volume'),
    threshold: 5000,
    onReview: (item) => {
        const type = 'sender_volume_review_' + item.type + '_' + require('crypto').createHash('sha256').update(item.id).digest('hex').slice(0, 12);
        const message = 'Inbound sender ' + item.type + ' exceeded 5,000 accepted emails per Cairo day: ' + item.value + ' (' + item.count + ' messages)';
        site.emailOperationsManager._alert('warning', type, message, {
            sourceType: item.type, source: item.value, count: item.count,
            threshold: 5000, day: item.date, reviewId: item.id,
            action: 'review_only', blocked: false,
        });
        site.log('[sender-volume-review] ' + message + ' — queued for review, not blocked.');
    },
});
try {
    const initialized = site.emailSenderVolumeMonitor.seedFromStoredMessages(site.emailService.store.messageValues());
    if (initialized.seeded) site.log('[sender-volume-monitor] Initial daily sender-domain counts loaded: ' + JSON.stringify(initialized));
} catch (error) {
    site.emailRuntimeMonitor.error('sender-volume-monitor', error);
    site.log('[sender-volume-monitor] Failed to seed historical sender counts: ' + (error?.message || error));
}

for (const publicFile of ['robots.txt', 'sitemap.xml', 'app-ads.txt']) {
    site.get('/' + publicFile, (req, res) => {
        const filePath = path.join(site.cwd, 'site_files', publicFile);
        if (!fs.existsSync(filePath)) { res.status(404); return res.end('Not Found'); }
        if (typeof res.set === 'function') res.set('Content-Type', publicFile.endsWith('.xml') ? 'application/xml; charset=utf-8' : 'text/plain; charset=utf-8');
        let content = fs.readFileSync(filePath, 'utf8');
        if (publicFile === 'robots.txt' || publicFile === 'sitemap.xml') {
            const origin = String(site.emailInstance?.get?.().network.publicOrigin || process.env.EMAIL_PUBLIC_ORIGIN || 'https://emails.egytag.com').replace(/\/+$/, '');
            content = content.replace(/https:\/\/emails\.(?:egytag|social-browser)\.com/gi, origin);
        }
        res.end(content);
    });
}

function smtpError(message, responseCode) {
    const error = new Error(String(message || 'Request rejected'));
    error.responseCode = Number(responseCode || 550);
    return error;
}

function remoteIp(session) {
    return String(session?.remoteAddress || '').trim();
}

function loadInboundSmtpTls() {
    const keyPath = String(process.env.EMAIL_SMTP_TLS_KEY_PATH || '').trim();
    const certPath = String(process.env.EMAIL_SMTP_TLS_CERT_PATH || '').trim();
    if (!keyPath && !certPath) return {};
    if (!keyPath || !certPath) throw new Error('Both EMAIL_SMTP_TLS_KEY_PATH and EMAIL_SMTP_TLS_CERT_PATH are required');
    for (const [label, filePath] of [['key', keyPath], ['certificate', certPath]]) {
        if (!fs.existsSync(filePath)) throw new Error('SMTP TLS ' + label + ' file not found: ' + filePath);
        fs.accessSync(filePath, fs.constants.R_OK);
    }
    return {
        key: fs.readFileSync(keyPath),
        cert: fs.readFileSync(certPath),
        minVersion: 'TLSv1.2',
    };
}

const inboundSmtpTls = loadInboundSmtpTls();

const smtpServer = new SMTPServer({
    ...inboundSmtpTls,
    name: String(process.env.SMTP_HOSTNAME || site.emailInstance.get().network.smtpHostname).trim(),
    onAuth(auth, session, callback) {
        callback(null, { user: auth.username });
    },

    onConnect(session, callback) {
        const storage = site.emailOperationsManager?.canAcceptInbound?.();
        if (storage && storage.allowed === false) {
            site.emailRuntimeMonitor.increment('smtpRejected');
            return callback(smtpError(storage.reason || 'Temporary storage is unavailable', 452));
        }
        const result = site.emailAbusePolicy.smtpConnect(remoteIp(session));
        if (!result.allowed) { site.emailRuntimeMonitor.increment('smtpRejected'); return callback(smtpError(result.reason || 'SMTP connection rejected', 421)); }
        session.__emailPolicyConnection = true;
        site.emailRuntimeMonitor.increment('smtpAccepted');
        callback();
    },

    onSecure(socket, session, callback) {
        callback();
    },

    onClose(session) {
        if (session.__emailPolicyConnection) {
            site.emailAbusePolicy.smtpClose(remoteIp(session));
            session.__emailPolicyConnection = false;
        }
    },

    onMailFrom(address, session, callback) {
        const ipCheck = site.emailAbusePolicy.checkIp(remoteIp(session));
        if (!ipCheck.allowed) return callback(smtpError(ipCheck.reason || 'Sender IP is blocked', 550));
        const result = site.emailAbusePolicy.checkAddress('from', address.address);
        if (!result.allowed) {
            site.emailAbusePolicy.reject('smtpMessagesRejected', 'smtp_from_blocked', { ip: remoteIp(session), address: address.address, rule: result.rule, reason: result.reason });
            return callback(smtpError(result.reason || 'Sender is not allowed', 550));
        }
        callback();
    },

    onRcptTo(address, session, callback) {
        const result = site.emailAbusePolicy.checkAddress('to', address.address);
        if (!result.allowed) {
            site.emailAbusePolicy.reject('smtpMessagesRejected', 'smtp_to_blocked', { ip: remoteIp(session), address: address.address, rule: result.rule, reason: result.reason });
            return callback(smtpError(result.reason || 'Recipient is not allowed', 550));
        }
        callback();
    },

    onData(stream, session, callback) {
        const limits = site.emailAbusePolicy.getConfig().limits.smtp;
        const input = new PassThrough();
        let totalBytes = 0;
        let overLimit = false;
        let streamEnded = false;
        let parserSettled = false;
        let parserError = null;
        let finished = false;
        const maybeFinish = () => {
            if (finished || !streamEnded || !parserSettled) return;
            finished = true;
            callback(parserError || null);
        };

        stream.on('data', (chunk) => {
            totalBytes += Buffer.byteLength(chunk);
            if (limits.enabled && totalBytes > limits.maxMessageBytes) {
                if (!overLimit) {
                    overLimit = true;
                    const error = smtpError('Message exceeds the configured size limit', 552);
                    site.emailAbusePolicy.reject('smtpMessagesRejected', 'smtp_message_too_large', { ip: remoteIp(session), bytes: totalBytes, limit: limits.maxMessageBytes });
                    input.destroy(error);
                }
                return;
            }
            if (!overLimit) input.write(chunk);
        });
        stream.on('end', () => {
            streamEnded = true;
            if (!overLimit) input.end();
            maybeFinish();
        });
        stream.on('error', (error) => {
            streamEnded = true;
            input.destroy(error);
            maybeFinish();
        });

        parser(input, {})
            .then(async (parsed) => {
                const from = parsed.from?.text || '';
                const headerFrom = parsed.from?.value?.[0]?.address || '';
                const subject = parsed.subject || '';
                if (headerFrom) {
                    const headerFromCheck = site.emailAbusePolicy.checkAddress('from', headerFrom);
                    if (!headerFromCheck.allowed) {
                        site.emailAbusePolicy.reject('smtpMessagesRejected', 'smtp_header_from_blocked', { ip: remoteIp(session), address: headerFrom, rule: headerFromCheck.rule, reason: headerFromCheck.reason });
                        throw smtpError(headerFromCheck.reason || 'Message sender is blocked', 550);
                    }
                }
                const subjectCheck = site.emailAbusePolicy.checkSubject(subject);
                if (!subjectCheck.allowed) {
                    site.emailAbusePolicy.reject('smtpMessagesRejected', 'smtp_subject_blocked', { ip: remoteIp(session), subject, rule: subjectCheck.rule, reason: subjectCheck.reason });
                    throw smtpError(subjectCheck.reason || 'Message subject is blocked', 550);
                }
                const ignored = site.emailAbusePolicy.shouldIgnore(from, subject);
                if (ignored.ignore) {
                    site.emailAbusePolicy.metrics.smtpMessagesIgnored += 1;
                    site.emailAbusePolicy.record('smtp_message_ignored', { ip: remoteIp(session), from, subject, rule: ignored.rule });
                    return;
                }
                const attachments = Array.isArray(parsed.attachments) ? parsed.attachments : [];
                if (limits.enabled && attachments.length > limits.maxAttachments) {
                    site.emailAbusePolicy.reject('smtpMessagesRejected', 'smtp_too_many_attachments', { ip: remoteIp(session), count: attachments.length, limit: limits.maxAttachments });
                    throw smtpError('Message has too many attachments', 552);
                }
                if (limits.enabled) {
                    const tooLarge = attachments.find((item) => Buffer.byteLength(item?.content || Buffer.alloc(0)) > limits.maxAttachmentBytes);
                    if (tooLarge) {
                        site.emailAbusePolicy.reject('smtpMessagesRejected', 'smtp_attachment_too_large', { ip: remoteIp(session), filename: tooLarge.filename || '', size: Buffer.byteLength(tooLarge.content || Buffer.alloc(0)), limit: limits.maxAttachmentBytes });
                        throw smtpError('An attachment exceeds the configured size limit', 552);
                    }
                }
                const actualRecipients = acceptedEnvelopeRecipients(session);
                if (!actualRecipients.length) throw smtpError('No accepted SMTP envelope recipient', 550);
                await site.emailService.ingestIncoming({
                    messageId: parsed.messageId || '',
                    folder: 'inbox',
                    subject,
                    from,
                    to: actualRecipients.join(', '),
                    cc: parsed.cc?.text || '',
                    replyTo: parsed.replyTo?.text || '',
                    inReplyTo: parsed.inReplyTo || '',
                    date: parsed.date || new Date(),
                    text: parsed.text || '',
                    html: typeof parsed.html === 'string' ? parsed.html : '',
                    attachments: attachments.map((item, index) => ({
                        id: String(item.checksum || item.cid || ('attachment-' + (index + 1))),
                        filename: item.filename || ('attachment-' + (index + 1)),
                        contentType: item.contentType || 'application/octet-stream',
                        contentDisposition: item.contentDisposition || 'attachment',
                        contentId: item.contentId || item.cid || '',
                        checksum: item.checksum || '',
                        related: !!item.related,
                        content: item.content,
                    })),
                });
                // Count only accepted, stored SMTP DATA messages, not rejected/ignored attempts.
                // Monitoring failures must not turn successfully delivered mail into SMTP errors.
                try {
                    site.emailSenderVolumeMonitor.record({
                        from: headerFrom || session?.envelope?.mailFrom?.address || from,
                        ip: remoteIp(session),
                    });
                } catch (error) {
                    site.emailRuntimeMonitor.error('sender-volume-monitor', error);
                }
            })
            .then(() => {
                parserSettled = true;
                maybeFinish();
            })
            .catch((error) => {
                parserError = error;
                parserSettled = true;
                maybeFinish();
            });
    },

    disabledCommands: ['AUTH'],
});

smtpServer.on('error', (err) => {
    console.error('SMTP Error %s', err.message);
    const listening = smtpServer.server?.listening === true;
    // smtp-server can emit connection/TLS errors while the listening socket is
    // completely healthy. Do not turn a client-session failure into a permanent
    // service-down health state.
    site.emailRuntimeMonitor.component('smtp', listening ? 'listening' : 'error', {
        address: listening ? (smtpServer.server?.address?.() || null) : null,
        lastError: err.message,
    });
    site.emailRuntimeMonitor.error('smtp', err, { listening });
});
smtpServer.on('listening', () => {
    const address = smtpServer.server?.address?.() || null;
    site.emailRuntimeMonitor.component('smtp', 'listening', { address });
});
smtpServer.listen(Number(process.env.EMAIL_SMTP_PORT || 25), process.env.EMAIL_SMTP_HOST || undefined, () => {
    // smtp-server does not consistently re-emit the underlying net.Server
    // "listening" event across versions. The listen callback is authoritative.
    const address = smtpServer.server?.address?.() || null;
    site.emailRuntimeMonitor.component('smtp', 'listening', { address });
});

const mcpSecret = String(process.env.EMAIL_MCP_SECRET || '').trim();
site.emailScheduler = site.emailScheduler || createEmailScheduler({
    emailService: site.emailService,
    abusePolicy: site.emailAbusePolicy,
    baseDir: process.env.EMAIL_SCHEDULE_DIR || path.join(site.cwd, 'localStorage', 'email-schedules'),
    logger: (message) => site.log(message),
    intervalMs: Number(process.env.EMAIL_SCHEDULE_TICK_MS || 5000),
}).start();
site.emailRuntimeMonitor.component('scheduler', 'running', site.emailScheduler.status());
site.emailCampaignEngine = site.emailCampaignEngine || createEmailCampaignEngine({
    emailService: site.emailService,
    tenantRegistry: site.emailTenants,
    baseDir: process.env.EMAIL_CAMPAIGN_DIR || path.join(site.cwd, 'localStorage', 'email-campaigns'),
    logger: (message) => site.log(message),
    intervalMs: Number(process.env.EMAIL_CAMPAIGN_TICK_MS || 1000),
}).startEngine();
site.emailRuntimeMonitor.component('campaigns', 'running', site.emailCampaignEngine.status());
site.officialInboxTriage = new OfficialInboxTriage({ emailService: site.emailService, scheduler: site.emailScheduler, autoAckSupport: true, baseDir: path.join(site.cwd, 'localStorage', 'official-inbox-queue'), logger: (message) => site.log(message) }).start();
site.emailOperationsManager.setScheduler(site.emailScheduler).start();
site.emailRuntimeMonitor.component('storage', site.emailOperationsManager.status().storage.level, { backupCount: site.emailOperationsManager.listBackups().count });
const mcpService = createEmailMcpService({
    emailService: site.emailService,
    abusePolicy: site.emailAbusePolicy,
    scheduler: site.emailScheduler,
    campaignEngine: site.emailCampaignEngine,
    deliverability: site.emailDeliverability,
    operationsManager: site.emailOperationsManager,
    instanceConfig: site.emailInstance,
    tenantRegistry: site.emailTenants,
});
site.emailMcpServer = startEmailMcpServer({
    service: mcpService,
    secret: mcpSecret,
    bearerToken: process.env.EMAIL_MCP_BEARER_TOKEN || '',
    tenantRegistry: site.emailTenants,
    host: process.env.EMAIL_MCP_HOST || '127.0.0.1',
    port: Number(process.env.EMAIL_MCP_PORT || 60026),
    onListen(info) {
        site.emailRuntimeMonitor.component('mcp', 'listening', { host: info.host, port: info.port, path: info.path, ssePath: info.ssePath });
        site.log('Email MCP Streamable HTTP: http://' + info.host + ':' + info.port + info.path);
        site.log('Email MCP Legacy SSE: http://' + info.host + ':' + info.port + info.ssePath);
        site.log('Email MCP STDIO: npm run mcp:stdio');
    },
});

site.static('/js', path.join(site.dir, 'js'));
site.static('/css', path.join(site.dir, 'css'));
site.static('/fonts', path.join(site.dir, 'fonts'));
site.static('/images', path.join(site.dir, 'images'));
site.static('/json', path.join(site.dir, 'json'));
site.static('/html', path.join(site.dir, 'html'));

// Explicit app registration removes the old iSite auto-loader as an authority.
require('./apps/emails/app')(site);

site.onShutdown(async () => {
    try { site.emailSenderVolumeMonitor?.close?.(); } catch (error) { site.emailRuntimeMonitor.error('sender-volume-monitor', error); }
    try { await site.emailMcpServer?.close?.(); } catch (_) {}
    try { await site.emailScheduler?.stop?.(); } catch (_) {}
    try { await site.emailCampaignEngine?.stopEngine?.(); } catch (_) {}
    try { await site.emailOperationsManager?.stop?.(); } catch (_) {}
    try { await new Promise((resolve) => smtpServer.close(() => resolve())); } catch (_) {}
});

site.start();
site.emailRuntimeMonitor.component('site', 'ready', { httpPort: Number(process.env.EMAIL_HTTP_PORT || 60025), runtime: '@social-browser/core', coreVersion: require('./vendor/social-browser-core/package.json').version });
