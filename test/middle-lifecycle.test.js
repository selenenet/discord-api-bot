'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { DAY, enroll, occupancy, guildQueue, createLifecycle } = require('../src/middle-lifecycle');
const { createLifecyclePanel } = require('../src/middle-lifecycle-panel');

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
test('preview imports only reviewed terms and stale/someone else’s confirmation cannot apply', async () => {
  const h = setup();
  delete h.group.lifecycle;
  h.group.terms = [{ userId: 'old', startedAt: 1000 }];
  const panel = createLifecyclePanel({ ...h.deps, permitted: () => true, wake: () => {} });
  const values = { mode: '询问', days: '3/10', capacity: '0', report: '', import: '全部' };
  function i(id, modal, user = 'admin') {
    return {
      guildId: 'g',
      inGuild: () => true,
      guild: {
        channels: {
          fetch: async () => ({
            isTextBased: () => true,
            isThread: () => false,
            permissionsFor: () => ({ has: () => true }),
          }),
        },
        members: { me: {} },
      },
      customId: id,
      user: { id: user },
      isModalSubmit: () => modal,
      fields: { getTextInputValue: (k) => values[k] },
      deferReply: async () => {},
      async editReply(m) {
        this.reply = m;
      },
    };
  }
  values.report = '<#123456789012345678>';
  values.import = 'old， ';
  const invalid = i('mlcfg:r:0', true);
  invalid.guild.channels.fetch = async id => {
    assert.equal(id,'123456789012345678');
    throw Error('Unknown Channel');
  };
  await panel.handle(invalid);
  assert.match(invalid.reply,/报告频道必须/);
  const preview = i('mlcfg:r:0', true);
  await panel.handle(preview);
  const id = preview.reply.components[0].toJSON().components[0].custom_id;
  assert.equal(h.group.lifecycle, undefined);
  const stranger = i(id, false, 'other');
  await panel.handle(stranger);
  assert.match(stranger.reply, /过期/);
  h.group.terms.push({ userId: 'late', startedAt: 2000 });
  const changed = i(id, false);
  await panel.handle(changed);
  assert.match(changed.reply, /变化/);
  values.import = '全部';
  const fresh = i('mlcfg:r:0', true);
  await panel.handle(fresh);
  const ok = i(fresh.reply.components[0].toJSON().components[0].custom_id, false);
  await panel.handle(ok);
  assert.equal(h.group.lifecycle.stage, 'inquiry');
  assert.ok(h.group.terms.every((t) => t.lifecycle.startedAt > 2000));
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
