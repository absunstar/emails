'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { mailDomainFromHostname } = require('./domain');

const TIME_ZONE = 'Africa/Cairo';
const dayFormatter = new Intl.DateTimeFormat('en-US', {
    timeZone: TIME_ZONE, year: 'numeric', month: '2-digit', day: '2-digit',
});
const THRESHOLD = 5000;
const MAX_REVIEW_ITEMS = 2000;

function dayKey(date) {
    const parts = Object.fromEntries(dayFormatter.formatToParts(new Date(date)).filter(x => x.type !== 'literal').map(x => [x.type, x.value]));
    return parts.year + '-' + parts.month + '-' + parts.day;
}
function emailDomain(value) {
    const matches = String(value || '').toLowerCase().match(/[a-z0-9.!#$%&'*+\/=?^_`{|}~-]+@([a-z0-9.-]+\.[a-z]{2,})/);
    return matches ? mailDomainFromHostname(matches[1]) : '';
}
function ipKey(value) {
    let ip = String(value || '').trim().toLowerCase().replace(/^::ffff:/, '');
    if (ip.includes('%')) ip = ip.split('%')[0];
    return ip && ip.length <= 100 ? ip : '';
}
function atomicJson(file, value) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = file + '.' + process.pid + '.' + crypto.randomBytes(5).toString('hex') + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(value) + '\n', { mode: 0o600 });
    fs.renameSync(tmp, file);
}
function normalizeCountMap(v) {
    if (!v || typeof v !== 'object' || Array.isArray(v)) return {};
    return Object.fromEntries(Object.entries(v).filter(([k,n]) => !!k && Number.isSafeInteger(n) && n >= 0));
}

class SenderVolumeMonitor {
    constructor(options = {}) {
        this.dir = path.resolve(options.dir || path.join(process.cwd(), 'localStorage', 'email-sender-volume'));
        this.stateFile = path.join(this.dir, 'state.json');
        this.reviewFile = path.join(this.dir, 'review.json');
        this.threshold = options.threshold || THRESHOLD;
        this.clock = options.clock || (() => new Date());
        this.onReview = typeof options.onReview === 'function' ? options.onReview : null;
        const saved = this._read(this.stateFile, {});
        this.state = {
            day: String(saved.day || ''),
            domains: normalizeCountMap(saved.domains),
            ips: normalizeCountMap(saved.ips),
            recorded: Math.max(0, Number(saved.recorded || 0)),
            seed: saved.seed || null,
        };
        const savedReviews = this._read(this.reviewFile, { items: [] });
        this.reviews = Array.isArray(savedReviews.items) ? savedReviews.items.slice(0, MAX_REVIEW_ITEMS) : [];
        this.dirty = false;
        this.timer = null;
        this.flushMs = Math.max(50, Number(options.flushMs || 1000));
        this._ensureDay();
    }

    _refreshReviews() {
        // Re-read persisted acknowledgements before reporting or writing, so
        // independent notification workers cannot lose acknowledgement state.
        const fromDisk = this._read(this.reviewFile, null);
        if (fromDisk && Array.isArray(fromDisk.items)) this.reviews = fromDisk.items.slice(0, MAX_REVIEW_ITEMS);
    }
    _read(file, fallback) {
        try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
        catch (_) { return fallback; }
    }
    _ensureDay() {
        const today = dayKey(this.clock());
        if (this.state.day !== today) {
            if (this.state.day) {
                atomicJson(path.join(this.dir, 'history', this.state.day + '.json'), this.state);
            }
            this.state = { day: today, domains: {}, ips: {}, recorded: 0, seed: null };
            this._markDirty();
        }
        return today;
    }
    _markDirty() {
        this.dirty = true;
        if (this.timer) return;
        this.timer = setTimeout(() => {
            this.timer = null;
            try { this.flush(); }
            catch (e) { this.dirty = true; this.onError?.(e); }
        }, this.flushMs);
        if (typeof this.timer.unref === 'function') this.timer.unref();
    }
    flush() {
        if (!this.dirty) return;
        atomicJson(this.stateFile, this.state);
        this.dirty = false;
    }
    close() {
        if (this.timer) clearTimeout(this.timer);
        this.timer = null;
        this.flush();
    }
    _incident(type, value, count, seeded = false) {
        this._refreshReviews();
        const day = this.state.day;
        const id = day + ':' + type + ':' + value;
        if (this.reviews.some(x => x.id === id)) return null;
        const now = this.clock().toISOString();
        const item = {
            id, date: day, type, value, count, threshold: this.threshold,
            firstDetectedAt: now, lastSeenAt: now,
            status: 'pending_review', notifiedAt: null, reviewedAt: null,
            seeded, blocked: false,
        };
        this.reviews = [item, ...this.reviews].slice(0, MAX_REVIEW_ITEMS);
        atomicJson(this.reviewFile, { version: 1, items: this.reviews });
        this.flush();
        try { this.onReview?.(Object.assign({}, item)); } catch (error) { this.onError?.(error); }
        return item;
    }
    _increment(kind, key, amount, seeded = false) {
        if (!key || amount <= 0) return null;
        const name = kind === 'domain' ? 'domains' : 'ips';
        const counts = this.state[name];
        counts[key] = (counts[key] || 0) + amount;
        this._markDirty();
        if (counts[key] > this.threshold) return this._incident(kind, key, counts[key], seeded);
        return null;
    }
    record({ from, ip } = {}) {
        this._ensureDay();
        const domain = emailDomain(from);
        const sourceIp = ipKey(ip);
        this.state.recorded += 1;
        const alerts = [];
        const first = this._increment('domain', domain, 1);
        const second = this._increment('ip', sourceIp, 1);
        if (first) alerts.push(first);
        if (second) alerts.push(second);
        if (!first && !second) this._markDirty();
        return { day: this.state.day, domain, ip: sourceIp, alerts };
    }
    seedFromStoredMessages(iterable) {
        this._ensureDay();
        if (this.state.seed || this.state.recorded || Object.keys(this.state.domains).length || Object.keys(this.state.ips).length) return { seeded: false };
        const counts = {};
        let sampled = 0;
        for (const msg of iterable) {
            if (msg.folder !== 'inbox' || msg.status !== 'received' || !msg.date) continue;
            const parsed = Date.parse(msg.date);
            if (!Number.isFinite(parsed) || dayKey(parsed) !== this.state.day) continue;
            const domain = emailDomain(msg.from);
            if (domain) counts[domain] = (counts[domain] || 0) + 1;
            sampled += 1;
        }
        this.state.domains = counts;
        this.state.seed = { date: this.clock().toISOString(), storedCount: sampled, note: 'Domain only; historical SMTP source IP unavailable' };
        this._markDirty();
        this.flush();
        for (const [domain, count] of Object.entries(counts)) {
            if (count > this.threshold) this._incident('domain', domain, count, true);
        }
        return { seeded: true, day: this.state.day, messages: sampled, domains: Object.keys(counts).length };
    }
    status({ limit = 100, type = '', status = '' } = {}) {
        this._ensureDay();
        this._refreshReviews();
        const review = this.reviews.filter(x => (!type || x.type === type) && (!status || x.status === status));
        const top = (map) => Object.entries(map).sort((a,b) => b[1]-a[1]).slice(0, 25).map(([value,count]) => ({ value, count }));
        return {
            enabled: true, blocking: false, threshold: this.threshold, timezone: TIME_ZONE, day: this.state.day,
            messagesRecordedToday: this.state.recorded, initialSeed: this.state.seed,
            totalReviews: review.length, pendingReview: this.reviews.filter(x => x.status === 'pending_review').length,
            pendingNotifications: this.reviews.filter(x => !x.notifiedAt).length,
            topDomains: top(this.state.domains), topIps: top(this.state.ips),
            reviews: review.slice(0, Math.max(1, Math.min(Number(limit) || 100, 500))),
        };
    }
    setReviewStatus(id, status) {
        this._refreshReviews();
        const entry = this.reviews.find(x => x.id === id);
        if (!entry) return null;
        if (!['pending_review', 'reviewed'].includes(status)) throw new Error('Invalid review status');
        entry.status = status;
        entry.reviewedAt = status === 'reviewed' ? this.clock().toISOString() : null;
        atomicJson(this.reviewFile, { version: 1, items: this.reviews });
        return { ...entry };
    }
    markNotified(ids) {
        this._refreshReviews();
        const selected = new Set(Array.isArray(ids) ? ids.map(String) : []);
        let changed = 0;
        for (const item of this.reviews) {
            if (selected.has(item.id) && !item.notifiedAt) { item.notifiedAt = this.clock().toISOString(); changed += 1; }
        }
        if (changed) atomicJson(this.reviewFile, { version: 1, items: this.reviews });
        return { changed };
    }
}

module.exports = { SenderVolumeMonitor, dayKey, emailDomain, ipKey };
