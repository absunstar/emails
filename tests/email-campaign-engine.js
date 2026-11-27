'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createEmailCampaignEngine } = require('../apps/emails/core/email-campaign-engine');

(async () => {
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'email-campaigns-'));
  const sent = [];
  const service = { send: async (message) => { sent.push(message); return { guid: 'g' + sent.length }; } };
  const engine = createEmailCampaignEngine({ emailService: service, baseDir, intervalMs: 500 });

  const c = engine.create({
    name: 'Test Campaign',
    from: 'sender@example.com',
    recipients: [
      { email: 'a@example.com', name: 'Alice', company: 'A' },
      { email: 'b@example.com', name: 'Bob', company: 'B' }
    ],
    messages: [{ name: 'M1', subject: 'Hello {{name}}', text: 'Hi {{name}} from {{company}}' }],
    startAt: 'now',
    pacing: { mode: 'fixed', intervalSeconds: 0 }
  });
  assert.equal(c.status, 'draft');
  assert.equal(c.stats.total, 2);
  engine.start(c.id);
  await engine.tick();
  await engine.tick();
  const done = engine.get(c.id);
  assert.equal(done.status, 'completed');
  assert.equal(done.stats.sent, 2);
  assert.equal(sent[0].subject, 'Hello Alice');
  assert.equal(sent[1].text, 'Hi Bob from B');

  const seq = engine.create({
    name: 'Sequence',
    from: 'sender@example.com',
    recipients: [{ email: 'c@example.com', name: 'Carol' }],
    messages: [{ subject: 'One', text: '1' }, { subject: 'Two', text: '2' }],
    messageMode: 'sequence',
    startAt: new Date(Date.now() + 60000).toISOString(),
    pacing: { mode: 'rate', perHour: 120 }
  });
  assert.equal(seq.stats.total, 2);
  const scheduled = engine.start(seq.id);
  assert.equal(scheduled.status, 'scheduled');
  const paused = engine.pause(seq.id);
  assert.equal(paused.status, 'paused');
  const resumed = engine.resume(seq.id);
  assert.equal(resumed.status, 'running');
  engine.stop(seq.id);
  assert.equal(engine.get(seq.id).status, 'stopped');

  const report = engine.report(c.id);
  assert.equal(report.stats.sent, 2);
  assert(report.events.some(e => e.type === 'complete'));

  // One-to-one assigned mode: each recipient gets exactly one personalized message.
  // Explicit per-recipient message assignment (messageIndex) + recipient variables.
  const oneToOne = engine.create({
    name: 'One-to-one',
    from: 'sender@example.com',
    recipients: [
      { email: 'd@example.com', name: 'Dana', role: 'Lead', messageIndex: 0 },
      { email: 'e@example.com', name: 'Eve', role: 'Prospect', messageIndex: 1 }
    ],
    messages: [
      { id: 'm_lead', subject: 'Hi {{name}}, try our lead plan', text: 'Hello {{name}} ({{role}})' },
      { id: 'm_pro', subject: 'Hi {{name}}, upgrade to pro', text: 'Welcome {{name}} ({{role}})' }
    ],
    messageMode: 'assigned',
    startAt: 'now',
    pacing: { mode: 'fixed', intervalSeconds: 0 }
  });
  assert.equal(oneToOne.stats.total, 2, 'assigned mode must build exactly one job per recipient');
  assert.equal(oneToOne.queue[0].messageIndex, 0);
  assert.equal(oneToOne.queue[1].messageIndex, 1);
  engine.start(oneToOne.id);
  await engine.tick();
  await engine.tick();
  const oneToOneDone = engine.get(oneToOne.id);
  assert.equal(oneToOneDone.status, 'completed');
  assert.equal(oneToOneDone.stats.sent, 2);
  assert.equal(sent.find(m => m.to === 'd@example.com').subject, 'Hi Dana, try our lead plan');
  assert.equal(sent.find(m => m.to === 'd@example.com').text, 'Hello Dana (Lead)');
  assert.equal(sent.find(m => m.to === 'e@example.com').subject, 'Hi Eve, upgrade to pro');
  assert.equal(sent.find(m => m.to === 'e@example.com').text, 'Welcome Eve (Prospect)');

  // Assigned mode with messageId reference per recipient.
  const byId = engine.create({
    name: 'Assigned by id',
    from: 'sender@example.com',
    recipients: [
      { email: 'f@example.com', messageId: 'm_pro' },
      { email: 'g@example.com', messageId: 'm_lead' }
    ],
    messages: [{ id: 'm_lead', subject: 'Lead', text: 'lead text' }, { id: 'm_pro', subject: 'Pro', text: 'pro text' }],
    messageMode: 'assigned',
    startAt: 'now',
    pacing: { mode: 'fixed', intervalSeconds: 0 }
  });
  assert.equal(byId.queue[0].messageIndex, 1);
  assert.equal(byId.queue[1].messageIndex, 0);
  assert.equal(byId.stats.total, 2);
  engine.start(byId.id);
  await engine.tick();
  await engine.tick();
  assert.equal(sent.find(m => m.to === 'f@example.com').subject, 'Pro');
  assert.equal(sent.find(m => m.to === 'g@example.com').subject, 'Lead');

  // Assigned mode with a single message: default per-recipient personalization is 1:1.
  const personal = engine.create({
    name: 'Personalized single',
    from: 'sender@example.com',
    recipients: [
      { email: 'h@example.com', company: 'H', nickname: 'Hal', messageIndex: 0 },
      { email: 'i@example.com', company: 'I', nickname: 'Ida', messageIndex: 0 }
    ],
    messages: [{ subject: 'Hello {{nickname}}', text: 'From {{company}}' }],
    messageMode: 'assigned',
    startAt: 'now',
    pacing: { mode: 'fixed', intervalSeconds: 0 }
  });
  assert.equal(personal.stats.total, 2);
  engine.start(personal.id);
  await engine.tick();
  await engine.tick();
  assert.equal(sent.find(m => m.to === 'h@example.com').subject, 'Hello Hal');
  assert.equal(sent.find(m => m.to === 'h@example.com').text, 'From H');
  assert.equal(sent.find(m => m.to === 'i@example.com').subject, 'Hello Ida');
  assert.equal(sent.find(m => m.to === 'i@example.com').text, 'From I');

  // Backwards compatibility: rotate and sequence modes are unaffected.
  const rotate = engine.create({
    name: 'Rotate compat',
    from: 'sender@example.com',
    recipients: [{ email: 'j@example.com' }, { email: 'k@example.com' }],
    messages: [{ subject: 'A1', text: 'a1' }, { subject: 'A2', text: 'a2' }],
    startAt: 'now',
    pacing: { mode: 'fixed', intervalSeconds: 0 }
  });
  assert.equal(rotate.messageMode, 'rotate');
  assert.equal(rotate.stats.total, 2);
  assert.equal(rotate.queue[0].messageIndex, 0);
  assert.equal(rotate.queue[1].messageIndex, 1);
  const sequence = engine.create({
    name: 'Sequence compat',
    from: 'sender@example.com',
    recipients: [{ email: 'l@example.com' }],
    messages: [{ subject: 'S1', text: 's1' }, { subject: 'S2', text: 's2' }],
    messageMode: 'sequence',
    startAt: 'now',
    pacing: { mode: 'fixed', intervalSeconds: 0 }
  });
  assert.equal(sequence.messageMode, 'sequence');
  assert.equal(sequence.stats.total, 2);
  assert.equal(sequence.queue[0].messageIndex, 0);
  assert.equal(sequence.queue[1].messageIndex, 1);


  // Multi-tenant sender pool: campaigns are scoped to one organization and can rotate ready sender identities.
  const tenantSent = [];
  const tenantRegistry = {
    listOrganizations(){ return [{id:'org_a',name:'A',isDefault:true,status:'active'},{id:'org_b',name:'B',isDefault:false,status:'active'}]; },
    listSenders(){ return [
      {id:'sender_1',organizationId:'org_a',domainId:'domain_a',email:'one@a.test',status:'active'},
      {id:'sender_2',organizationId:'org_a',domainId:'domain_a',email:'two@a.test',status:'active'},
      {id:'sender_b',organizationId:'org_b',domainId:'domain_b',email:'one@b.test',status:'active'},
    ]; },
    senderReadiness(id){ return {ready:id!=='sender_b_bad',reasons:id==='sender_b_bad'?['domain_not_verified']:[]}; }
  };
  const tenantEngine=createEmailCampaignEngine({emailService:{send:async m=>{tenantSent.push(m);return {guid:'t'+tenantSent.length};}},tenantRegistry,baseDir:fs.mkdtempSync(path.join(os.tmpdir(),'email-campaigns-tenant-')),intervalMs:500});
  const pooled=tenantEngine.create({name:'Tenant pool',organizationId:'org_a',senderIds:['sender_1','sender_2'],senderMode:'rotate',recipients:[{email:'x@example.com'},{email:'y@example.com'}],messages:[{subject:'Pool',text:'ok'}],startAt:'now',pacing:{mode:'fixed',intervalSeconds:0}});
  assert.equal(pooled.organizationId,'org_a');
  assert.deepEqual(pooled.senderIds,['sender_1','sender_2']);
  assert.equal(pooled.legacySender,false);
  tenantEngine.start(pooled.id); await tenantEngine.tick(); await tenantEngine.tick();
  assert.equal(tenantSent[0].from,'one@a.test');
  assert.equal(tenantSent[1].from,'two@a.test');
  tenantRegistry.listSenderPools=()=>[{id:'pool_a',organizationId:'org_a',name:'Pool A',senderIds:['sender_1','sender_2'],mode:'rotate',status:'active'}];
  tenantRegistry.senderPoolReadiness=(id)=>({ready:id==='pool_a',pool:tenantRegistry.listSenderPools()[0],members:[],readyCount:2,total:2});
  const pooledById=tenantEngine.create({name:'Pool by id',organizationId:'org_a',senderPoolId:'pool_a',recipients:[{email:'p@example.com'},{email:'q@example.com'}],messages:[{subject:'Pool id',text:'ok'}],startAt:'now',pacing:{mode:'fixed',intervalSeconds:0}});
  assert.equal(pooledById.senderPoolId,'pool_a');
  assert.deepEqual(pooledById.senderIds,['sender_1','sender_2']);
  assert.equal(pooledById.senderMode,'rotate');
  tenantEngine.start(pooledById.id); await tenantEngine.tick(); await tenantEngine.tick();
  const orgList=tenantEngine.list({organizationId:'org_a'});
  assert(orgList.campaigns.every(x=>x.organizationId==='org_a'));

  assert.throws(()=>tenantEngine.create({name:'Wrong org',organizationId:'org_a',senderIds:['sender_b'],recipients:[{email:'z@example.com'}],messages:[{text:'x'}]}),/does not belong/);

  // Deliverability deferrals happen before SMTP. They must keep the job pending,
  // not consume the job's single attempt, and must honor the returned retry time.
  const deferredDir = fs.mkdtempSync(path.join(os.tmpdir(), 'email-campaign-deferred-'));
  let deferralCalls = 0;
  let allowDelivery = false;
  const deferredService = { send: async () => {
    deferralCalls++;
    if (!allowDelivery) {
      const error = new Error('Global hard-bounce rate reached 8.00%');
      error.code = 'DELIVERABILITY_CIRCUIT_OPEN';
      error.retryAfterMs = 120000;
      error.permanent = false;
      throw error;
    }
    return { guid: 'accepted-' + deferralCalls };
  }};
  const deferredEngine = createEmailCampaignEngine({ emailService: deferredService, baseDir: deferredDir });
  const deferredCampaign = deferredEngine.create({
    name:'Defer then resume',from:'sender@example.com',
    recipients:[{email:'retry1@example.com'},{email:'retry2@example.com'}],
    messages:[{subject:'Safe',text:'Hello'}],startAt:'now',pacing:{mode:'fixed',intervalSeconds:0}
  });
  deferredEngine.start(deferredCampaign.id);
  await deferredEngine.tick();
  let deferred = deferredEngine.get(deferredCampaign.id);
  assert.equal(deferred.status, 'running');
  assert.equal(deferred.stats.pending, 2);
  assert.equal(deferred.stats.failed, 0);
  assert.equal(deferred.queue[0].attempts, 0);
  assert.equal(deferred.queue[0].lastDeferredCode, 'DELIVERABILITY_CIRCUIT_OPEN');
  assert(Date.parse(deferred.nextSendAt) > Date.now() + 110000);
  await deferredEngine.tick();
  assert.equal(deferralCalls, 1, 'a deferred job must not be attempted every tick');

  // A restart conservatively pauses campaigns, but preserves deferred jobs.
  const reloaded = createEmailCampaignEngine({ emailService: deferredService, baseDir: deferredDir });
  assert.equal(reloaded.get(deferredCampaign.id).status, 'paused');
  assert.equal(reloaded.get(deferredCampaign.id).stats.pending, 2);
  assert.equal(reloaded.get(deferredCampaign.id).stats.unknown, 0);
  allowDelivery = true;
  reloaded.resume(deferredCampaign.id);
  await reloaded.tick();
  await reloaded.tick();
  const completedRetry = reloaded.get(deferredCampaign.id);
  assert.equal(completedRetry.stats.sent, 2);
  assert.equal(completedRetry.stats.failed, 0);
  assert.equal(deferralCalls, 3, 'each recipient is sent exactly once after release');

  // Provider rate limits are also deferred, while permanent suppressions and
  // ambiguous network errors are never blindly requeued.
  for (const [code, retry, permanent, expected] of [
    ['DELIVERABILITY_PROVIDER_HOURLY_LIMIT', 3600000, false, 'pending'],
    ['DELIVERABILITY_CAUTION_PACING', 300000, false, 'pending'],
    ['DELIVERABILITY_SUPPRESSED', 0, true, 'failed'],
    ['ETIMEDOUT', 0, false, 'failed'],
  ]) {
    const service = { send: async () => {
      const error = new Error(code);
      error.code = code; error.retryAfterMs = retry; error.permanent = permanent;
      throw error;
    }};
    const unitEngine = createEmailCampaignEngine({ emailService: service, baseDir: fs.mkdtempSync(path.join(os.tmpdir(), 'email-campaign-classify-')) });
    const campaign = unitEngine.create({name:code,from:'sender@example.com',recipients:['recipient@example.com'],messages:[{text:'Body'}]});
    unitEngine.start(campaign.id);
    await unitEngine.tick();
    assert.equal(unitEngine.get(campaign.id).queue[0].status, expected, code);
  }

  // Only exact legacy preflight failures can be explicitly recovered. A 554
  // rejection and an already-sent job must remain untouched.
  const history = reloaded.create({name:'Historic preflight blocks',from:'sender@example.com',recipients:['preflight@example.com','rejected@example.com','sent@example.com'],messages:[{text:'Body'}]});
  reloaded.start(history.id); reloaded.pause(history.id);
  const old = reloaded._read(history.id);
  old.queue[0].status = 'failed'; old.queue[0].attempts = 1; old.queue[0].error = 'Global hard-bounce rate reached 8.00%';
  old.queue[1].status = 'failed'; old.queue[1].attempts = 1; old.queue[1].error = 'All recipients rejected by mx.example.com [554]';
  old.queue[2].status = 'sent'; old.queue[2].attempts = 1; old.queue[2].guid = 'real-guid';
  reloaded._recount(old); reloaded._save(old);
  const preview = reloaded.recoverPreflightFailures(history.id, { dryRun: true });
  assert.equal(preview.recovered, 1);
  assert.equal(reloaded.get(history.id).stats.failed, 2, 'preview must not modify a campaign');
  const recovered = reloaded.recoverPreflightFailures(history.id);
  assert.equal(recovered.recovered, 1);
  assert.equal(recovered.stats.pending, 1);
  assert.equal(recovered.stats.failed, 1);
  assert.equal(recovered.stats.sent, 1);
  assert.equal(reloaded.get(history.id).queue[0].attempts, 0);
  assert.equal(reloaded.recoverPreflightFailures(history.id).recovered, 0, 'recovery must be idempotent');
  reloaded.resume(history.id);
  assert.throws(() => reloaded.recoverPreflightFailures(history.id), /Pause the campaign/);

  console.log('email-campaign-engine tests passed');
})().catch(e => { console.error(e); process.exit(1); });
