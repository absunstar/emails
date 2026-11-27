'use strict';
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {SenderVolumeMonitor,dayKey,emailDomain,ipKey}=require('../apps/emails/core/sender-volume-monitor');

function verify(){
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'sender-volume-'));
  let now=new Date('2026-11-10T22:30:00.000Z'); // 2026-11-11 00:30 Cairo
  const alerts=[];
  const settings={dir,clock:()=>now,flushMs:300000,onReview:a=>alerts.push(a)};
  try {
    assert.equal(dayKey(now),'2026-11-11');
    assert.equal(emailDomain('Test <security@mail.ajet.com>'),'ajet.com');
    assert.equal(emailDomain('Tester <a@news.mail.ajet.com>'),'ajet.com');
    assert.equal(emailDomain('Hi <person@example.co.uk>'),'example.co.uk');
    assert.equal(ipKey('::ffff:192.0.2.7'),'192.0.2.7');
    const m=new SenderVolumeMonitor(settings);
    assert.equal(m.status().blocking,false);
    assert.equal(m.status().threshold,5000);
    // Exactly 5,000 never adds to review; one more does, exactly once.
    for(let i=0;i<5000;i++)m.record({from:'sent@mail.ajet.com',ip:'192.0.2.7'});
    assert.equal(alerts.length,0);
    assert.equal(m.status().pendingReview,0);
    const threshold=m.record({from:'sent@alerts.ajet.com',ip:'::ffff:192.0.2.7'});
    assert.equal(threshold.alerts.length,2);
    assert.deepEqual(alerts.map(x=>x.type),['domain','ip']);
    assert.equal(alerts[0].count,5001);
    assert.equal(alerts[1].count,5001);
    assert.equal(m.status().pendingNotifications,2);
    assert.equal(m.status().reviews.every(x=>x.blocked===false),true);
    m.record({from:'sent@ajet.com',ip:'192.0.2.7'});
    assert.equal(alerts.length,2, 'Do not repeat alerts for the same source/day');
    m.markNotified([alerts[0].id]);
    assert.equal(m.status().pendingNotifications,1);
    m.setReviewStatus(alerts[0].id,'reviewed');
    assert.equal(m.status().pendingReview,1);
    const todayReviews=m.status().reviews.map(x=>x.id);
    m.flush();
    m.close();

    const restart=new SenderVolumeMonitor(settings);
    assert.equal(restart.status().pendingReview,1);
    assert.deepEqual(restart.status().reviews.map(x=>x.id),todayReviews);
    assert.equal(restart.status().topDomains[0].count,5002);
    assert.equal(restart.status().topIps[0].count,5002);
    now=new Date('2026-11-11T22:10:00.000Z'); // Cairo next day
    restart.record({from:'sent@ajet.com',ip:'192.0.2.7'});
    assert.equal(restart.status().day,'2026-11-12');
    assert.equal(restart.status().topDomains[0].count,1);
    assert.equal(restart.status().topIps[0].count,1);
    assert.equal(restart.status().pendingReview,1, 'Historical reviews remain');
    restart.close();
    assert.equal(fs.existsSync(path.join(dir,'history','2026-11-11.json')),true);
  } finally {fs.rmSync(dir,{recursive:true,force:true});}

  const seedDir=fs.mkdtempSync(path.join(os.tmpdir(),'sender-volume-seed-'));
  const a=[];
  let date=new Date('2026-11-10T10:00:00.000Z');
  try {
    const s=new SenderVolumeMonitor({dir:seedDir,clock:()=>date,onReview:x=>a.push(x)});
    function* initial(){
      for(let i=0;i<5002;i++)yield {folder:'inbox',status:'received',date:date.toISOString(),from:'name@mail.ajet.com'};
      yield {folder:'send',status:'sent',date:date.toISOString(),from:'name@mail.ajet.com'};
      yield {folder:'inbox',status:'received',date:'2026-11-06T00:00:00Z',from:'name@mail.ajet.com'};
    }
    assert.equal(s.seedFromStoredMessages(initial()).seeded,true);
    assert.equal(s.status().topDomains[0].count,5002);
    assert.equal(s.status().topIps.length,0,'Historical IP must not be invented');
    assert.equal(a.length,1);
    assert.equal(a[0].seeded,true);
    assert.equal(s.seedFromStoredMessages([]).seeded,false);
    s.close();
  }finally {fs.rmSync(seedDir,{recursive:true,force:true});}
  console.log('SENDER_VOLUME_MONITOR_PASS');
}
verify();
