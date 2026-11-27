'use strict';

// Restore only jobs blocked before SMTP by the campaign deliverability guard.
// Preview is the default; an explicit --apply is required to change stored jobs.
const path = require('path');
const { createEmailCampaignEngine } = require('../apps/emails/core/email-campaign-engine');

const args = process.argv.slice(2);
const apply = args.includes('--apply');
const ids = args.filter(arg => arg !== '--apply');
if (!ids.length || ids.some(id => !/^campaign_[a-zA-Z0-9_-]+$/.test(id))) {
    console.error('Usage: node scripts/recover-campaign-preflight-failures.js [--apply] campaign_ID [campaign_ID ...]');
    process.exitCode = 2;
} else {
    const engine = createEmailCampaignEngine({
        emailService: { send: async () => { throw new Error('Recovery mode cannot send email'); } },
        baseDir: process.env.EMAIL_CAMPAIGN_DIR || path.join(__dirname, '..', 'localStorage', 'email-campaigns'),
        recoverOnStart: false,
    });
    try {
        // Preflight every campaign before changing any of them.
        const previews = ids.map(id => engine.recoverPreflightFailures(id, { dryRun: true }));
        const results = apply ? ids.map(id => engine.recoverPreflightFailures(id)) : previews;
        console.log(JSON.stringify({ applied: apply, results }, null, 2));
    } catch (error) {
        console.error('Recovery aborted: ' + (error?.message || error));
        process.exitCode = 1;
    }
}
