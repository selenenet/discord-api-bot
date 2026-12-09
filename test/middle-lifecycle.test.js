'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { DAY, enroll, occupancy, guildQueue, createLifecycle } = require('../src/middle-lifecycle');
const { createLifecyclePanel, formatCnDate } = require('../src/middle-lifecycle-panel');

function setup(options = {}) {
  let at = Date.now();
  const group = {
    roleId: 'r',
    channelId: 'c',
    terms: [],
    lifecycle: { version: 1, stage: 'enforce', inquiryDays: 2, forceDays: 10, ...options },
  };
  const sent = [],
    reports = [],
    retired = [];
  const guild = {
    id: 'g',
    name: 'Guild',
    roles: {cache: new Map([['r',{name:'删投票·5票组'}]]), fetch:async()=>null},
    channels: { fetch: async () => ({ send: async (m) => reports.push(m.content) }) },
  };
  const settings = { middleManagementGroups: { r: group } };
  const deps = {
    settingsFor: () => settings,
    save: async () => {},
    run: guildQueue(),
    now: () => at,
    client: {
      guilds: { cache: new Map([['g', guild]]) },
      users: { fetch: async () => ({ send: async (m) => sent.push(m) }) },
    },
    retire: async (g, group, term) => {
      retired.push(term.termId);
      term.endedAt = at;
    },
    logFailure: () => {},
  };
  function member(id, age) {
    const t = { userId: id, startedAt: at - age * DAY };
    enroll(t, t.startedAt, 'testing');
    group.terms.push(t);
    return t;
  }
  function button(id, user) {
    return {
      isButton: () => true,
      inGuild: () => false,
      customId: id,
      user: { id: user },
      deferReply: async () => {},
      async editReply(msg) {
        this.response = msg;
      },
    };
  }
  const service = createLifecycle(deps);
  return {
    group,
    settings,
    guild,
    deps,
    member,
    sent,
    reports,
    retired,
    button,
    service,
    advance: (days) => {
      at += days * DAY;
    },
  };
}
test('full-only enforcement recalculates capacity after every completed term', async () => {
  const h = setup({ onlyWhenFull: true, capacity: 3 });
  const first = h.member('a', 20);
  h.member('b', 19);
  h.member('c', 18);
  h.group.terms.push({ userId: 'manual', startedAt: 1 });
  h.service.start();
  try {
    await h.service.tick();
    assert.deepEqual(h.retired, [first.termId]);
  } finally {
    h.service.stop();
  }
});
test('reservations count distinct users, ignore partial failures, ended terms and expired applications', () => {
  const h = setup();
  h.member('a', 1);
  h.member('ended', 2).endedAt = 5;
  h.settings.middleApplications = ['a', 'b', 'b', 'c', 'd'].map((userId, n) => ({
    userId,
    status: n === 3 ? 'grant_failed' : 'pending',
    reservations: { r: n === 4 ? 1 : 100 },
  }));
  assert.equal(occupancy(h.settings, 'r', 10), 2);
  assert.equal(occupancy(h.settings, 'another', 10), 0);
});
test('only the target can respond; stay preserves the hard deadline; repeat and stale buttons expire', async () => {
  const h = setup(),
    term = h.member('a', 4);
  h.service.start();
  try {
    await h.service.tick();
    assert.match(h.sent[0].content, /岗位「删投票·5票组」/);
    assert.doesNotMatch(h.sent[0].content, /<@&/);
    const id = h.sent[0].components[0].toJSON().components[0].custom_id;
    const wrong = h.button(id, 'b');
    await h.service.handle(wrong);
    assert.match(wrong.response, /失效/);
    const right = h.button(id, 'a');
    await h.service.handle(right);
    assert.match(right.response, /已记录/);
    await h.service.handle(right);
    assert.match(right.response, /失效/);
    h.advance(6);
    await h.service.tick();
    assert.deepEqual(h.retired, [term.termId]);
  } finally {
    h.service.stop();
  }
});
test('voluntary exit needs confirmation; old DM cannot retire a reappointed member', async () => {
  const h = setup({ stage: 'inquiry', forceDays: 0 });
  const original = h.member('a', 4);
  h.service.start();
  try {
    await h.service.tick();
    const leave = h.button(h.sent[0].components[0].toJSON().components[1].custom_id, 'a');
    await h.service.handle(leave);
    assert.equal(h.retired.length, 0);
    const confirm = h.button(leave.response.components[0].toJSON().components[0].custom_id, 'a');
    original.endedAt = 1;
    const next = h.member('a', 0);
    await h.service.handle(confirm);
    assert.match(confirm.response, /失效/);
    assert.equal(next.endedAt, undefined);
    assert.equal(h.retired.length, 0);
  } finally {
    h.service.stop();
  }
});
test('recovery reports an interrupted removal once and never retries against the current Discord role', async () => {
  const h = setup(),
    original = h.member('a', 12);
  original.lifecycle.pendingRemoval = { reason: 'expiry' };
  h.service.start();
  try {
    await h.service.tick();
    await h.service.tick();
    assert.equal(h.retired.length, 0);
    assert.equal(h.reports.length, 1);
    assert.ok(original.lifecycle.attention);
  } finally {
    h.service.stop();
  }
});
test('empty / paused positions have no DM or side effects', async () => {
  const h = setup({ stage: 'off' });
  h.member('a', 40);
  h.service.start();
  try {
    await h.service.tick();
    assert.deepEqual(h.retired, []);
    assert.deepEqual(h.sent, []);
  } finally {
    h.service.stop();
  }
});
test('visual panel opens registered roles directly, auto-enrolls from day 1, manages exemptions, and rolls back failed saves', async () => {
  const h = setup();
  delete h.group.lifecycle;
  h.group.terms = [
    { userId: 'veteran', startedAt: 1000 },
    { userId: 'leader', startedAt: 1000 },
  ];
  h.settings.middleManagementGroups.r2 = {
    roleId: 'r2',
    channelId: 'c2',
    terms: [{ userId: 'm2', startedAt: 2000 }],
  };
  h.settings.middleManagementGroups.unregistered = {
    roleId: 'unregistered',
    channelId: null,
    terms: [],
  };
  h.guild.roles.cache.set('r2', { name: '活动组' });

  let woke = 0;
  const panel = createLifecyclePanel({ ...h.deps, permitted: () => true, wake: () => { woke++; } });
  const modalFields = { inquiryDays: '30', forceDays: '60', capacity: '0' };

  function makeGuild(channelOk = true) {
    return {
      id: 'g',
      roles: h.guild.roles,
      channels: {
        fetch: async (id) => {
          if (!channelOk || id === 'bad-channel') throw Error('Unknown Channel');
          return {
            id,
            guildId: 'g',
            isTextBased: () => true,
            isThread: () => false,
            permissionsFor: () => ({ has: () => true }),
          };
        },
      },
      members: {
        me: {},
        cache: new Map(),
        fetch: async (opts) => {
          const dir = {
            veteran: { nickname: '老王', user: { username: 'wang_vet' } },
            leader: { displayName: '组长阿林', user: { username: 'alin' } },
            m2: { user: { username: 'activity_member' } },
          };
          if (Array.isArray(opts?.user)) {
            return new Map(opts.user.filter((id) => dir[id]).map((id) => [id, dir[id]]));
          }
          const uid = typeof opts === 'string' ? opts : opts?.user;
          return dir[uid] || null;
        },
      },
    };
  }

  function interaction({ id = '', values = [], isButton = false, isModal = false, fromMessage = true, channelOk = true } = {}) {
    return {
      guildId: 'g',
      inGuild: () => true,
      guild: makeGuild(channelOk),
      customId: id,
      values,
      user: { id: 'admin' },
      isButton: () => isButton,
      isModalSubmit: () => isModal,
      isFromMessage: () => fromMessage,
      fields: { getTextInputValue: (k) => modalFields[k] ?? '' },
      async reply(m) { this.repliedWith = m; },
      async showModal(m) { this.shownModal = m; },
      deferUpdate: async () => {},
      deferReply: async () => {},
      async editReply(m) { this.reply = m; },
      async followUp(m) { this.followedUp = m; },
    };
  }

  // 1. Direct open without prior role selection lists only registered middle groups (Plan A), and exemption menu lists ONLY members of this role!
  const opened = interaction();
  await panel.open(opened);
  const openedPayload = opened.reply || opened.repliedWith;
  const roleOptions = openedPayload.components[0].toJSON().components[0].options;
  assert.deepEqual(roleOptions.map((o) => o.value), ['r', 'r2']);
  assert.equal(roleOptions[0].label, '📌 岗位：删投票·5票组');
  assert.equal(roleOptions[1].label, '活动组');
  const exemptOptions = openedPayload.components[2].toJSON().components[0].options;
  assert.deepEqual(exemptOptions.map((o) => o.value), ['veteran', 'leader']);
  assert.equal(exemptOptions[0].label, '老王 (@wang_vet)');
  assert.equal(exemptOptions[1].label, '组长阿林 (@alin)');
  const openDesc = openedPayload.embeds[0].toJSON().description;
  assert.match(openDesc, /当前人数.*在任 \*\*2\*\* 人/);
  assert.doesNotMatch(openDesc, /veteran/);

  // 2. Role switcher switches to r2 (exemption menu immediately switches to r2's member only!).
  const switchRole = interaction({ id: 'mlpanel:role:g', values: ['r2'] });
  await panel.handle(switchRole);
  assert.match(switchRole.reply.embeds[0].toJSON().description, /<@&r2>/);
  assert.deepEqual(
    switchRole.reply.components[2].toJSON().components[0].options.map((o) => o.value),
    ['m2']
  );

  // 3. Pre-exempt 'leader' before enabling; saves directly (outsider IDs not in role are ignored).
  const setExempt = interaction({ id: 'mlpanel:exempt:g:r:0:0', values: ['leader', 'outsider-400k'] });
  await panel.handle(setExempt);
  assert.deepEqual(h.group.lifecycle.exemptUserIds, ['leader']);
  assert.match(setExempt.reply.embeds[0].toJSON().description, /<@leader>/);

  // 4. Clicking "⏰ 询问+强退" before days are configured pops the settings modal directly instead of failing.
  const revAfterExempt = h.group.lifecycle.revision;
  const clickEnforce = interaction({ id: `mlpanel:stage:g:r:${revAfterExempt}:enforce`, isButton: true });
  await panel.handle(clickEnforce);
  assert.ok(clickEnforce.shownModal);
  assert.equal(clickEnforce.shownModal.toJSON().custom_id, `mlmodal:g:r:${revAfterExempt}:enforce`);

  // 5. Submitting the modal enables "⏰ 询问+强退" and starts non-exempt veteran from today (Day 1), skipping exempted leader.
  const submitEnforce = interaction({ id: `mlmodal:g:r:${revAfterExempt}:enforce`, isModal: true });
  await panel.handle(submitEnforce);
  assert.equal(h.group.lifecycle.stage, 'enforce');
  assert.equal(h.group.lifecycle.inquiryDays, 30);
  assert.equal(h.group.lifecycle.forceDays, 60);
  const enforceDesc = submitEnforce.reply.embeds[0].toJSON().description;
  assert.match(enforceDesc, /⏰ 询问\+强退/);
  assert.match(enforceDesc, /最近动态.*<@veteran>/);
  assert.equal(
    submitEnforce.reply.components[2].toJSON().components[0].options.find((o) => o.value === 'leader').label,
    '🛡️ 已豁免：组长阿林 (@alin)'
  );
  assert.equal(h.group.terms[0].lifecycle.startedAt, h.deps.now());
  assert.equal(h.group.terms[1].lifecycle, undefined);
  assert.equal(occupancy(h.settings, 'r', h.deps.now()), 1);
  assert.ok(woke > 0);

  // 6. Invalid report channel is rejected cleanly via followUp while keeping existing config.
  const badReport = interaction({ id: `mlpanel:report:g:r:${h.group.lifecycle.revision}`, values: ['bad-channel'] });
  await panel.handle(badReport);
  assert.match(badReport.followedUp.content, /报告频道必须/);
  assert.equal(h.group.lifecycle.reportChannelId, 'c');

  // 7. Valid report channel saves directly, and stale revision is rejected.
  const staleRev = h.group.lifecycle.revision;
  const goodReport = interaction({ id: `mlpanel:report:g:r:${staleRev}`, values: ['123456789012345678'] });
  await panel.handle(goodReport);
  assert.equal(h.group.lifecycle.reportChannelId, '123456789012345678');

  const staleAttempt = interaction({ id: `mlpanel:reset-report:g:r:${staleRev}`, isButton: true });
  await panel.handle(staleAttempt);
  assert.match(staleAttempt.followedUp.content, /已更新/);
  assert.equal(h.group.lifecycle.reportChannelId, '123456789012345678');

  // 8. Removing 'leader' from exemptions starts their Day 1 from the removal timestamp, without invalidating veteran's inquiry DM round!
  h.advance(31);
  h.service.start();
  try {
    await h.service.tick();
    assert.equal(h.sent.length, 1); // Only veteran gets inquiry DM; exempted leader gets nothing.
    const dmStayId = h.sent[0].components[0].toJSON().components[0].custom_id;

    const unexempt = interaction({ id: `mlpanel:clear-exempt:g:r:${h.group.lifecycle.revision}`, isButton: true });
    await panel.handle(unexempt);
    assert.deepEqual(h.group.lifecycle.exemptUserIds, []);
    assert.equal(h.group.terms[1].lifecycle.startedAt, h.deps.now()); // Day 1 from removal day!

    // Veteran's already-sent DM button remains valid after exemption change!
    const stayClick = h.button(dmStayId, 'veteran');
    await h.service.handle(stayClick);
    assert.match(stayClick.response, /已记录留任/);
  } finally {
    h.service.stop();
  }

  // 9. Exempting a member after an inquiry DM was sent invalidates their stale DM button and blocks auto-retirement.
  h.advance(31);
  h.service.start();
  try {
    await h.service.tick();
    // veteran reaches 62 days (>= 60) and retires (sending retirement DM); leader reaches 31 days and receives inquiry DM.
    assert.deepEqual(h.retired, [h.group.terms[0].termId]);
    assert.equal(h.sent.length, 3);
    assert.match(h.sent[1].content, /已卸任/);
    const leaderLeaveId = h.sent[2].components[0].toJSON().components[1].custom_id;

    const reExemptLeader = interaction({ id: `mlpanel:exempt:g:r:${h.group.lifecycle.revision}:0`, values: ['leader'] });
    await panel.handle(reExemptLeader);
    const staleLeave = h.button(leaderLeaveId, 'leader');
    await h.service.handle(staleLeave);
    assert.match(staleLeave.response, /失效/);

    h.advance(40);
    await h.service.tick();
    assert.equal(h.group.terms[1].endedAt, undefined);
  } finally {
    h.service.stop();
  }

  // 10. Save failure rolls back lifecycle state and term mutations atomically.
  const beforeFail = JSON.parse(JSON.stringify(h.group.lifecycle));
  h.deps.save = async () => { throw Error('disk full'); };
  const failingPanel = createLifecyclePanel({ ...h.deps, permitted: () => true, wake: () => {} });
  const failClear = interaction({ id: `mlpanel:clear-exempt:g:r:${h.group.lifecycle.revision}`, isButton: true });
  await failingPanel.handle(failClear);
  assert.match(failClear.followedUp.content, /disk full/);
  assert.deepEqual(h.group.lifecycle, beforeFail);
  assert.equal(h.group.terms[1].lifecycle, undefined);
});

test('partial multi-role approval enrolls only newly confirmed roles; retry and ambiguous ownership', async () => {
  const { deliverApplicationRoles } = require('../src/middle-applications');
  const roles = new Set(['A', 'uncertain']),
    granted = [];
  let fail = true;
  const member = {
    roles: {
      cache: roles,
      add: async (id) => {
        if (id === 'C' && fail) throw Error('denied');
        roles.add(id);
        return member;
      },
    },
  };
  const group = { lifecycle: { stage: 'inquiry' } };
  const app = { id: 'case', roleDelivery: { uncertain: 'sending' } };
  const opts = {
    member,
    app,
    roleIds: ['A', 'B', 'C', 'uncertain'],
    guildId: 'guild',
    approverId: 'manager',
    settingsFor: () => ({ middleManagementGroups: { A: group, B: group, C: group, uncertain: group } }),
    save: async () => {},
    onRoleGranted: (_, id) => granted.push(id),
  };
  await assert.rejects(deliverApplicationRoles(opts), /denied/);
  assert.deepEqual(granted, ['B']);
  assert.equal(app.roleDelivery.C, 'sending');
  roles.delete('B'); // This appointment ended before the independent C retry.
  fail = false;
  await deliverApplicationRoles(opts);
  assert.equal(roles.has('B'), false);
  assert.deepEqual(granted, ['B', 'C']);
  assert.equal(app.roleDelivery.uncertain, 'unknown');
});
test('real removal path preserves shared roles and a newly appointed term after interrupted persistence', async () => {
  const { retireMiddleTerm } = require('../src/middle-lifecycle');
  const h = setup(),
    old = h.member('a', 12);
  h.group.companionRoleIds = ['shared', 'exclusive'];
  const roleIds = new Set(['r', 'shared', 'exclusive', 'other']);
  const member = {
    id: 'a',
    user: { bot: false },
    roles: {
      highest: { position: 20 },
      cache: roleIds,
      remove: async (id) => {
        assert.equal(typeof id, 'string');
        roleIds.delete(id);
      },
    },
  };
  const guild = {
    ownerId: 'owner',
    members: {
      fetch: async () => member,
      fetchMe: async () => ({ id: 'bot', roles: { highest: { position: 10 } }, permissions: { has: () => true } }),
    },
    roles: { fetch: async (id) => ({ id, position: 1 }) },
  };
  old.lifecycle.pendingRemoval = { reason: 'expired' };
  const durable = JSON.parse(JSON.stringify(old));
  const deps = {
    saveGuildData: async () => {
      throw Error('offline');
    },
    companionRoleIdsForMember: () => new Set(['shared']),
    announceManagementChange: async () => true,
    formatTenure: String,
    logFailure: () => {},
  };
  await assert.rejects(retireMiddleTerm(deps, guild, h.group, old, 'expired'), /offline/);
  assert.deepEqual([...roleIds], ['shared', 'other']);
  h.group.terms = [durable];
  roleIds.add('r');
  const fresh = h.member('a', 0);
  h.service.start();
  try {
    await h.service.tick();
    assert.equal(h.retired.length, 0);
    assert.ok(durable.lifecycle.attention);
    assert.ok(!fresh.endedAt);
    assert.ok(roleIds.has('r'));
    assert.ok(roleIds.has('shared'));
  } finally {
    h.service.stop();
  }
});

test('ambiguous DM delivery stays actionable across restart without duplicating the round', async () => {
  const h = setup({ stage: 'inquiry' }),
    t = h.member('a', 3);
  const out = [];
  h.deps.client.users.fetch = async () => ({
    send: async (payload) => {
      out.push(payload);
      throw Error('connection reset');
    },
  });
  h.service.start();
  try {
    await h.service.tick();
    await h.service.tick();
    assert.equal(out.length, 1);
    assert.equal(t.lifecycle.round.status, 'unknown');
    const click = h.button(out[0].components[0].toJSON().components[0].custom_id, 'a');
    await h.service.handle(click);
    assert.match(click.response, /已记录/);
    assert.equal(t.lifecycle.lastInquiryResult, 'stayed');
  } finally {
    h.service.stop();
  }
});

test('closed DMs leave a visible delivery outcome and wait until the next scheduled inquiry', async () => {
  const h = setup({stage:'inquiry'}), term = h.member('a', 5);
  h.deps.client.users.fetch = async () => ({send: async () => { throw Object.assign(Error(), {code:50007}); }});
  h.service.start();
  try {
    await h.service.tick();
    await h.service.tick();
    assert.equal(term.lifecycle.lastInquiryResult, 'blocked');
    assert.equal(h.reports.length, 1);
    assert.equal(term.lifecycle.round, undefined);
  } finally { h.service.stop(); }
});

test('drain waits for serialized guild operations including their persistence', async () => {
  const run = guildQueue();
  let release, saved = false;
  const gate = new Promise(resolve => { release = resolve; });
  run('guild', () => gate);
  run('guild', async () => { saved = true; });
  const drained = run.drain();
  assert.equal(saved, false);
  release();
  await drained;
  assert.equal(saved, true);
});

test('observed role removal while manual resignation is in flight cannot mark the completed term for attention', async () => {
  const fs = require('node:fs'), vm = require('node:vm');
  const source = fs.readFileSync(require.resolve('../src/bot'), 'utf8');
  const begin = source.indexOf("client.on('guildMemberUpdate'");
  const end = source.indexOf("client.on('guildMemberRemove'", begin);
  let onUpdate, queued;
  const term = {userId:'m', lifecycle:{}};
  const observed = new WeakSet();
  const h = {client:{on:(_,fn)=>{onUpdate=fn;}},isManagedGuild:()=>true,storageReady:false,
    guildData:{settings:{g:{}}},managementTracks:()=>[['middle','r',{roleId:'r',terms:[term]}]],
    observedMiddleRemovals:observed,runGuildManagement:(_,fn)=>{queued=fn;return Promise.resolve();},scheduleManagementMemberSync(){}};
  vm.runInNewContext(source.slice(begin,end),h);
  onUpdate({roles:{cache:new Set(['r'])}},{id:'m',guild:{id:'g'},roles:{cache:new Set()}});
  assert.ok(observed.has(term));
  assert.equal(term.lifecycle.attention,undefined);
  term.endedAt=1;
  await queued();
  assert.equal(term.endedAt,1);
});

test('uncached raw role removal closes the prior lifecycle term before delayed sync sees a reappointment', async () => {
  const fs = require('node:fs'), vm = require('node:vm');
  const source = fs.readFileSync(require.resolve('../src/bot'), 'utf8');
  const begin = source.indexOf("client.on('guildMemberUpdate'");
  const end = source.indexOf('async function handleManagementSpeechVerification', begin);
  const handlers = new Map();
  const h = setup();
  const oldTerm = h.member('m', 12);
  let saves = 0, announcements = 0, syncedHasRole = null;
  const cachedMembers = new Map();
  const guild = { id: 'g', members: { cache: cachedMembers } };
  const observed = new WeakSet();
  const sandbox = {
    client: { user: { id: 'bot' }, guilds: { cache: new Map([['g', guild]]) }, on: (ev, fn) => handlers.set(ev, fn) },
    isManagedGuild: () => true,
    storageReady: true,
    middleApplications: { onMember() {}, onRaw() {} },
    nicknamePanel: { onMember() {}, onRaw() {} },
    guildData: { settings: { g: h.settings } },
    managementTrack: () => ({ roleId: null }),
    managementTracks: () => [['middle', 'r', h.group]],
    observedMiddleRemovals: observed,
    runGuildManagement: h.deps.run,
    saveGuildData: async () => { saves++; },
    announceManagementChange: async () => { announcements++; return true; },
    formatTenure: String,
    logFailure: (label, err) => { throw err || Error(label); },
    scheduleManagementMemberSync: (_m, hasRole) => { syncedHasRole = hasRole; },
  };
  vm.runInNewContext(source.slice(begin, end), sandbox);

  // 1. Uncached member loses role 'r' and immediately regains it before the 1.2s debounced fetch executes.
  handlers.get('raw')({ t: 'GUILD_MEMBER_UPDATE', d: { guild_id: 'g', user: { id: 'm' }, roles: [] } });
  assert.ok(observed.has(oldTerm));
  assert.equal(syncedHasRole, false);
  cachedMembers.set('m', { id: 'm', guild, roles: { cache: new Set() } });
  const freshTerm = h.member('m', 0);
  handlers.get('raw')({ t: 'GUILD_MEMBER_UPDATE', d: { guild_id: 'g', user: { id: 'm' }, roles: ['r'] } });
  assert.equal(syncedHasRole, true);
  await h.deps.run.drain();
  assert.ok(oldTerm.endedAt);
  assert.equal(freshTerm.endedAt, undefined);
  assert.equal(saves, 1);
  assert.equal(announcements, 1);

  // Expired oldTerm cannot retire the newly reappointed member.
  h.service.start();
  try {
    await h.service.tick();
    assert.deepEqual(h.retired, []);
    assert.equal(freshTerm.endedAt, undefined);
  } finally {
    h.service.stop();
  }

  // 2. A stale update for a cached member who has not yet received the granted role in cache must not kill a new term.
  cachedMembers.set('m', { id: 'm', guild, roles: { cache: new Set() } });
  handlers.get('raw')({ t: 'GUILD_MEMBER_UPDATE', d: { guild_id: 'g', user: { id: 'm' }, roles: [] } });
  await h.deps.run.drain();
  assert.equal(observed.has(freshTerm), false);
  assert.equal(freshTerm.endedAt, undefined);

  // 3. Cached removal firing raw followed by guildMemberUpdate queues retirement persistence only once.
  cachedMembers.set('m', { id: 'm', guild, roles: { cache: new Set(['r']) } });
  handlers.get('raw')({ t: 'GUILD_MEMBER_UPDATE', d: { guild_id: 'g', user: { id: 'm' }, roles: [] } });
  handlers.get('guildMemberUpdate')(
    { roles: { cache: new Set(['r']) } },
    { id: 'm', guild, roles: { cache: new Set() } },
  );
  await h.deps.run.drain();
  assert.ok(observed.has(freshTerm));
  assert.ok(freshTerm.endedAt);
  assert.equal(saves, 2);
  assert.equal(announcements, 2);
});

test('initial persistence failure rolls back inquiry and removal intents so the next tick retries cleanly', async () => {
  // 1. Inquiry path: failed pre-send save rolls back round/lastInquiry and sends DM on retry.
  const inq = setup({ stage: 'inquiry' });
  const askTerm = inq.member('ask-user', 4);
  let failSave = true;
  inq.deps.save = async () => {
    if (failSave) throw Error('storage unavailable');
  };
  const inquiryService = createLifecycle(inq.deps);
  inquiryService.start();
  try {
    await inquiryService.tick();
    assert.equal(inq.sent.length, 0);
    assert.equal(askTerm.lifecycle.round, undefined);
    assert.equal(askTerm.lifecycle.lastInquiry, undefined);

    failSave = false;
    await inquiryService.tick();
    assert.equal(inq.sent.length, 1);
    assert.equal(askTerm.lifecycle.round?.status, 'sent');
  } finally {
    inquiryService.stop();
  }

  // 2. Expiry removal path: failed pre-retire save rolls back pendingRemoval and retires on retry without marking attention.
  const rem = setup({ stage: 'enforce' });
  const dueTerm = rem.member('due-user', 12);
  let failRemovalSave = true;
  rem.deps.save = async () => {
    if (failRemovalSave) throw Error('storage unavailable');
  };
  const removalService = createLifecycle(rem.deps);
  removalService.start();
  try {
    await removalService.tick();
    assert.deepEqual(rem.retired, []);
    assert.equal(dueTerm.lifecycle.pendingRemoval, undefined);
    assert.equal(dueTerm.lifecycle.attention, undefined);

    failRemovalSave = false;
    await removalService.tick();
    assert.deepEqual(rem.retired, [dueTerm.termId]);
    assert.equal(dueTerm.lifecycle.attention, undefined);
    assert.ok(dueTerm.endedAt);
  } finally {
    removalService.stop();
  }
});

test('pausing and resuming resets active non-exempt timers to day 1, preserves attention locks, and enroll() respects exemptions', async () => {
  const h = setup({ stage: 'enforce', inquiryDays: 10, forceDays: 20, exemptUserIds: ['exempt-new'] });
  const regular = h.member('regular', 18);
  const locked = h.member('locked', 25);
  locked.lifecycle.attention = '中断的卸任须核对';

  // enroll() skips exempted users while enrolling non-exempt users.
  const exemptTerm = { userId: 'exempt-new', startedAt: h.deps.now() };
  enroll(exemptTerm, exemptTerm.startedAt, '自动同步', h.group);
  assert.equal(exemptTerm.lifecycle, undefined);
  const normalTerm = { userId: 'normal-new', startedAt: h.deps.now() };
  enroll(normalTerm, normalTerm.startedAt, '自动同步', h.group);
  assert.equal(normalTerm.lifecycle?.startedAt, h.deps.now());

  const panel = createLifecyclePanel({ ...h.deps, permitted: () => true, wake: () => {} });
  const makeInteraction = (id) => ({
    guildId: 'g',
    inGuild: () => true,
    guild: {
      id: 'g',
      roles: h.guild.roles,
      channels: {
        fetch: async () => ({
          guildId: 'g',
          isTextBased: () => true,
          isThread: () => false,
          permissionsFor: () => ({ has: () => true }),
        }),
      },
      members: {
        me: {},
        cache: new Map(),
        fetch: async (opts) => {
          const dir = {
            veteran: { nickname: '老王', user: { username: 'wang_vet' } },
            leader: { displayName: '组长阿林', user: { username: 'alin' } },
            m2: { user: { username: 'activity_member' } },
          };
          if (Array.isArray(opts?.user)) {
            return new Map(opts.user.filter((id) => dir[id]).map((id) => [id, dir[id]]));
          }
          const uid = typeof opts === 'string' ? opts : opts?.user;
          return dir[uid] || null;
        },
      },
    },
    customId: id,
    user: { id: 'admin' },
    isButton: () => true,
    isModalSubmit: () => false,
    deferUpdate: async () => {},
    async reply(m) { this.repliedWith = m; },
    async editReply(m) { this.reply = m; },
    async followUp(m) { this.followedUp = m; },
  });

  // Empty guild without registered middle roles gives clear setup guidance.
  const emptyPanel = createLifecyclePanel({
    ...h.deps,
    settingsFor: () => ({ middleManagementGroups: {} }),
    permitted: () => true,
    wake: () => {},
  });
  const emptyOpen = makeInteraction('');
  await emptyPanel.open(emptyOpen);
  assert.match(emptyOpen.repliedWith.content, /尚未登记任何中层岗位/);

  // Pause and advance 30 days, then resume: regular starts fresh at current now(), locked keeps attention.
  const pause = makeInteraction(`mlpanel:stage:g:r:${h.group.lifecycle.version}:off`);
  await panel.handle(pause);
  assert.equal(h.group.lifecycle.stage, 'off');

  h.advance(30);
  const resume = makeInteraction(`mlpanel:stage:g:r:${h.group.lifecycle.revision}:enforce`);
  await panel.handle(resume);
  assert.equal(h.group.lifecycle.stage, 'enforce');
  assert.equal(regular.lifecycle.startedAt, h.deps.now());
  assert.equal(locked.lifecycle.attention, '中断的卸任须核对');
});

test('start-date editor updates only lifecycle start date, guards overdue backdates for 24h, rejects future/invalid dates, and survives pause->enable', async () => {
  const h = setup({ stage: 'off', inquiryDays: 30, forceDays: 60, exemptUserIds: ['fixture-member'] });
  const publicStartedAt = 1234567890000;
  const exemptMember = { userId: 'fixture-member', startedAt: publicStartedAt };
  const other = { userId: 'other', startedAt: publicStartedAt };
  h.group.terms = [exemptMember, other];
  const panel = createLifecyclePanel({ ...h.deps, permitted: () => true, wake: () => {} });

  let selectedUsers = ['fixture-member'];
  let dateInput = '';
  const makeCall = (id, { isButton = false, isModal = false } = {}) => ({
    guildId: 'g',
    inGuild: () => true,
    guild: {
      id: 'g',
      roles: h.guild.roles,
      channels: {
        fetch: async () => ({
          guildId: 'g',
          isTextBased: () => true,
          isThread: () => false,
          permissionsFor: () => ({ has: () => true }),
        }),
      },
      members: {
        me: {},
        cache: new Map([['fixture-member', { displayName: 'fixture-member', user: { username: 'test_exempt_member' } }]]),
        fetch: async () => new Map(),
      },
    },
    customId: id,
    user: { id: 'admin' },
    isButton: () => isButton,
    isModalSubmit: () => isModal,
    isFromMessage: () => true,
    fields: {
      getStringSelectValues: (k) => (k === 'users' ? selectedUsers : []),
      getTextInputValue: (k) => (k === 'date' ? dateInput : ''),
    },
    deferUpdate: async () => {},
    async showModal(m) { this.shownModal = m; },
    async reply(m) { this.repliedWith = m; },
    async editReply(m) { this.reply = m; },
    async followUp(m) { this.followedUp = m; },
  });

  // 1. Clicking "📅 修改起算日" shows a 2-field modal titled with the current role name and pre-filled with today's Beijing date.
  const openModal = makeCall(`mlpanel:date:g:r:${h.group.lifecycle.version}:0`, { isButton: true });
  await panel.handle(openModal);
  const modalJson = openModal.shownModal.toJSON();
  assert.equal(modalJson.title, '修改起算日 · 删投票·5票组');
  assert.equal(modalJson.components.length, 2);
  assert.equal(modalJson.components[1].component.value, formatCnDate(h.deps.now()));

  // 2. Future date and non-existent calendar date are rejected cleanly.
  dateInput = '2099-01-01';
  const futureSubmit = makeCall(modalJson.custom_id, { isModal: true });
  await panel.handle(futureSubmit);
  assert.match(futureSubmit.followedUp.content, /不能晚于今天/);

  dateInput = '2026-02-30';
  const invalidCal = makeCall(modalJson.custom_id, { isModal: true });
  await panel.handle(invalidCal);
  assert.match(invalidCal.followedUp.content, /不存在/);

  // 3. Setting exemptMember's start date to 20 days ago while paused removes exemptMember from exemptions, preserves public term.startedAt,
  //    and survives turning on "⏰ 询问+强退" (while 'other' starts at Day 1 today).
  const twentyDaysAgo = h.deps.now() - 20 * DAY;
  dateInput = formatCnDate(twentyDaysAgo);
  const setWhilePaused = makeCall(modalJson.custom_id, { isModal: true });
  await panel.handle(setWhilePaused);
  assert.equal(exemptMember.startedAt, publicStartedAt); // Public roster appointment date untouched!
  assert.equal(exemptMember.lifecycle.startedAt, twentyDaysAgo);
  assert.deepEqual(h.group.lifecycle.exemptUserIds, []);
  assert.match(setWhilePaused.followedUp.content, /移出/);

  const turnOn = makeCall(`mlpanel:stage:g:r:${h.group.lifecycle.revision}:enforce`, { isButton: true });
  await panel.handle(turnOn);
  assert.equal(exemptMember.lifecycle.startedAt, twentyDaysAgo); // Preserved!
  assert.equal(other.lifecycle.startedAt, h.deps.now()); // Today Day 1!

  // 4. Backdating exemptMember past 60 days (e.g. 90 days ago) applies a 24-hour safety buffer instead of instant retirement.
  const ninetyDaysAgo = h.deps.now() - 90 * DAY;
  dateInput = formatCnDate(ninetyDaysAgo);
  const overdueSubmit = makeCall(`mldate:g:r:${h.group.lifecycle.revision}:0`, { isModal: true });
  await panel.handle(overdueSubmit);
  assert.match(overdueSubmit.followedUp.content, /24 小时安全缓冲期/);

  h.service.start();
  try {
    await h.service.tick();
    assert.deepEqual(h.retired, []); // Not kicked immediately!
    assert.equal(h.sent.length, 0); // No spurious DM spam during typo-buffer window!
    h.advance(1.1);
    await h.service.tick();
    assert.deepEqual(h.retired, [exemptMember.termId]); // Retires cleanly after 24h buffer expires.
  } finally {
    h.service.stop();
  }
});
