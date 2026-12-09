'use strict';
const { randomBytes } = require('node:crypto');
const { deadlineTimer } = require('./economy');
const { ActionRowBuilder, ButtonBuilder, ButtonStyle, MessageFlags, PermissionFlagsBits } = require('discord.js');

const DAY = 86400000;
const token = () => randomBytes(8).toString('hex');
const active = (group) => (group?.terms || []).filter((t) => !t.endedAt && !t.isBot);
const enabled = (group) => ['inquiry', 'enforce'].includes(group?.lifecycle?.stage);
const exemptIds = (group) => (Array.isArray(group?.lifecycle?.exemptUserIds) ? group.lifecycle.exemptUserIds : []);
const isExempt = (group, userId) => Boolean(userId && exemptIds(group).includes(userId));
const btn = (id, label, danger = false) =>
  new ButtonBuilder()
    .setCustomId(id)
    .setLabel(label)
    .setStyle(danger ? ButtonStyle.Danger : ButtonStyle.Primary);
const row = (...buttons) => new ActionRowBuilder().addComponents(...buttons);

function enroll(term, startedAt, source, group = null) {
  if (term.endedAt || term.isBot || term.lifecycle || isExempt(group, term.userId)) return;
  term.termId ||= token();
  term.lifecycle = { startedAt, source };
}
function occupancy(settings, roleId, now) {
  const group = settings.middleManagementGroups?.[roleId];
  const users = new Set(
    active(group)
      .filter((t) => t.lifecycle && !isExempt(group, t.userId))
      .map((t) => t.userId)
  );
  for (const app of settings.middleApplications || []) {
    if (
      ['pending', 'executing'].includes(app.status) &&
      app.reservations?.[roleId] > now &&
      !isExempt(group, app.userId)
    )
      users.add(app.userId);
  }
  return users.size;
}
function deadlines(group, term) {
  const p = group.lifecycle,
    t = term.lifecycle;
  const ask = p.inquiryDays > 0 ? (t.lastInquiry || t.startedAt) + p.inquiryDays * DAY : Infinity;
  const end = p.forceDays > 0 ? Math.max(t.startedAt + p.forceDays * DAY, p.notBefore || 0, t.notBefore || 0) : Infinity;
  return { ask, end };
}
// All Discord writes for membership and all lifecycle decisions in a guild share one ordered queue.
function guildQueue() {
  const queues = new Map();
  function run(id, fn) {
    const result = (queues.get(id) || Promise.resolve()).then(fn);
    const tail = result.catch(() => {});
    queues.set(id, tail);
    tail.then(() => {
      if (queues.get(id) === tail) queues.delete(id);
    });
    return result;
  }
  run.drain = async () => {
    while (queues.size) await Promise.all(queues.values());
  };
  return run;
}
async function retireMiddleTerm(
  { saveGuildData, announceManagementChange, companionRoleIdsForMember, formatTenure, logFailure, wasRemoved = () => false },
  guild,
  group,
  term,
  reason
) {
  if (term.endedAt || term.lifecycle?.attention || !group.terms.includes(term)) throw Error('该任期已经结束。');
  const member = await guild.members.fetch({ user: term.userId, force: true });
  const bot = await guild.members.fetchMe();
  if (
    member.user.bot ||
    member.id === guild.ownerId ||
    !bot.permissions.has(PermissionFlagsBits.ManageRoles) ||
    !member.roles.cache.has(group.roleId)
  )
    throw Error('成员身份或 Bot 权限已变化。');
  const protectedIds = companionRoleIdsForMember(member, new Set([group.roleId]));
  const ids = [group.roleId, ...(group.companionRoleIds || []).filter((id) => !protectedIds.has(id))].filter(
    (id) => member.roles.cache.has(id)
  );
  for (const id of ids) {
    const role = await guild.roles.fetch(id);
    if (!role || role.managed || id === guild.id || role.position >= bot.roles.highest.position)
      throw Error('岗位或配套身份组不可管理。');
  }
  if (term.endedAt || term.lifecycle?.attention || wasRemoved(term) || !enabled(group) || isExempt(group, term.userId))
    throw Error('任期或策略已发生变化。');
  for (const id of ids) await member.roles.remove(id, reason);
  term.endedAt = Date.now();
  term.resignedBy = reason === '成员确认退出' ? member.id : bot.id;
  term.resignationReason = reason;
  await saveGuildData();
  await announceManagementChange(guild, {
    action: '卸任',
    records: [{ member, tenure: formatTenure(term.endedAt - term.startedAt) }],
    moderator: { id: term.resignedBy },
    endedAt: term.endedAt,
    reason,
    tier: 'middle',
    roleId: group.roleId,
  }).catch((e) => logFailure('周期卸任公示失败', e));
}

async function dmRoleName(guild, roleId) {
  const role = guild.roles.cache.get(roleId) || await guild.roles.fetch(roleId).catch(() => null);
  return role?.name || '身份组 ID ' + roleId;
}

function createLifecycle({ client, managedGuilds = () => client.guilds.cache.values(), settingsFor, save, run, retire, logFailure, now = Date.now }) {
  let running = false,
    busy = false,
    dirty = false;
  const timer = deadlineTimer(() => {
    tick().catch((e) => logFailure('中层周期清退检查失败', e));
  });
  async function report(guild, group, message) {
    try {
      const channel = await guild.channels.fetch(group.lifecycle.reportChannelId || group.channelId);
      await channel.send({ content: message, allowedMentions: { parse: [] } });
    } catch (e) {
      logFailure('中层周期报告未送达', e);
    }
  }
  function wake() {
    if (!running) return;
    if (busy) dirty = true;
    else timer.at(now() + 100);
  }
  async function persist(target, mutate) {
    const previous = { ...target };
    mutate();
    try {
      await save();
    } catch (e) {
      for (const key of Object.keys(target)) delete target[key];
      Object.assign(target, previous);
      throw e;
    }
  }
  async function finish(guild, group, term, reason) {
    const t = term.lifecycle;
    // A persisted intent must precede the first external mutation; roll back if persistence fails first.
    await persist(t, () => {
      t.pendingRemoval = { reason, at: now() };
    });
    try {
      await retire(guild, group, term, reason);
    } catch (e) {
      t.attention = '卸任未确认，请核对实际角色并通过中层管理面板处理';
      await save();
      await report(guild, group, '<@' + term.userId + '> ' + t.attention + '。' + e.message);
      throw e;
    }
    await report(guild, group, '<@' + term.userId + '> 已卸任 <@&' + group.roleId + '>（' + reason + '）。');
    try {
      const user = await client.users.fetch(term.userId);
      const roleName = await dmRoleName(guild, group.roleId);
      await user.send({ content: '你在「' + guild.name + '」的中层岗位「' + roleName + '」已卸任（' + reason + '）。',
        allowedMentions: { parse: [] } });
    } catch (e) {
      logFailure('中层卸任通知未送达', e);
    }
  }
  async function processTerm(guild, group, term) {
    const t = term.lifecycle,
      p = group.lifecycle;
    if (t.attention) return Infinity;
    if (t.pendingRemoval) {
      await persist(t, () => {
        t.attention = '中断的卸任须核对；请检查当前任期与实际角色';
      });
      await report(guild, group, '<@' + term.userId + '> ' + t.attention);
      return Infinity;
    }
    const { ask, end } = deadlines(group, term);
    const dueEnd = p.stage === 'enforce' ? end : Infinity;
    const round = t.round?.version === p.version ? t.round : null;
    const dueAsk = round ? Infinity : ask;
    const next = Math.min(dueEnd, dueAsk);
    if (next > now()) return next;
    if (
      p.onlyWhenFull &&
      (!(p.capacity > 0) || occupancy(settingsFor(guild.id), group.roleId, now()) < p.capacity)
    )
      return Infinity;
    if (dueEnd <= now()) {
      await finish(guild, group, term, '中层任期届满');
      return Infinity;
    }
    const id = token();
    const key = ['mrenew', guild.id, group.roleId, term.termId, id].join(':');
    await persist(t, () => {
      delete t.lastInquiryResult;
      t.round = { id, version: p.version, status: 'sending' };
      t.lastInquiry = now();
    });
    try {
      const user = await client.users.fetch(term.userId);
      await user.send({
        content:
          '「' +
          guild.name +
          '」中层岗位「' +
          (await dmRoleName(guild, group.roleId)) +
          '」正在询问是否留任。' +
          (Number.isFinite(dueEnd)
            ? '强制卸任时间 <t:' + Math.floor(end / 1000) + ':F>，留任不会延后这个日期。'
            : ''),
        allowedMentions: { parse: [] },
        components: [row(btn(key + ':stay', '留任'), btn(key + ':leave', '退出', true))],
      });
    } catch (e) {
      if (Number(e.code) === 50007) {
        t.lastInquiryResult = 'blocked';
        delete t.round;
        await save();
        await report(guild, group, '成员 <@' + term.userId + '> 无法接收私信，请人工联系。');
        return Math.min(dueEnd, deadlines(group, term).ask);
      }
      // A network timeout can occur after Discord accepts the message. Keep that token valid.
      t.round.status = 'unknown';
      await save();
      await report(guild, group, '<@' + term.userId + '> 留任私信投递结果待核对。');
      return dueEnd;
    }
    t.round.status = 'sent';
    await save();
    await report(guild, group, '已向 <@' + term.userId + '> 发送 <@&' + group.roleId + '> 留任询问。');
    return dueEnd;
  }
  async function tick() {
    if (!running || busy) return;
    busy = true;
    dirty = false;
    let next = Infinity;
    try {
      for (const guild of managedGuilds()) {
        const settings = settingsFor(guild.id);
        for (const group of Object.values(settings.middleManagementGroups || {})) {
          if (!enabled(group)) continue;
          const ordered = active(group)
            .filter((term) => term.lifecycle && !isExempt(group, term.userId))
            .sort((a, b) => a.lifecycle.startedAt - b.lifecycle.startedAt);
          for (const term of ordered) {
            if (!running) return;
            await run(guild.id, async () => {
              if (
                !running ||
                !enabled(group) ||
                term.endedAt ||
                isExempt(group, term.userId) ||
                settings.middleManagementGroups[group.roleId] !== group
              )
                return;
              const t = term.lifecycle;
              if (t.round?.status === 'sending') {
                await persist(t.round, () => {
                  t.round.status = 'unknown';
                });
                await report(
                  guild,
                  group,
                  '<@' + term.userId + '> 留任私信投递结果待核对；可在周期清退面板更新设置，开始新一轮询问。'
                );
              }
              next = Math.min(next, await processTerm(guild, group, term));
            });
          }
        }
      }
    } catch (e) {
      next = Math.min(next, now() + 60000);
      logFailure('中层清退调度失败', e);
    } finally {
      busy = false;
      if (running) timer.at(dirty ? now() + 100 : next);
    }
  }
  async function handle(i) {
    if (!i.isButton() || !i.customId.startsWith('mrenew:')) return false;
    const [, gid, rid, tid, id, action] = i.customId.split(':');
    await i.deferReply(i.inGuild() ? { flags: MessageFlags.Ephemeral } : {});
    try {
      await run(gid, async () => {
        const group = settingsFor(gid).middleManagementGroups?.[rid];
        const term = active(group).find((t) => t.termId === tid && t.userId === i.user.id);
        const t = term?.lifecycle;
        if (
          !running ||
          !enabled(group) ||
          isExempt(group, term?.userId) ||
          !t?.round ||
          t.attention ||
          t.pendingRemoval ||
          t.round.id !== id ||
          t.round.version !== group.lifecycle.version ||
          !['stay', 'leave', 'confirm'].includes(action)
        )
          throw Error('这次留任询问已失效。');
        if (action === 'leave') {
          await i.editReply({
            content: '确认退出当前中层岗位？',
            components: [row(btn(i.customId.replace(/:leave$/, ':confirm'), '确认卸任', true))],
          });
          return;
        }
        if (action === 'stay') {
          await persist(t, () => {
            t.lastInquiryResult = 'stayed';
            t.lastInquiry = now();
            delete t.round;
          });
          await i.editReply('已记录留任。');
        } else {
          const guild = client.guilds.cache.get(gid);
          if (!guild) throw Error('找不到岗位所属服务器。');
          await finish(guild, group, term, '成员确认退出');
          await i.editReply('已办理卸任。');
        }
      });
    } catch (e) {
      await i.editReply(e.message);
    } finally {
      wake();
    }
    return true;
  }
  return {
    handle,
    wake,
    start() {
      running = true;
      wake();
    },
    stop() {
      running = false;
      timer.stop();
    },
    tick,
  };
}
module.exports = {
  retireMiddleTerm,
  DAY,
  active,
  enabled,
  exemptIds,
  isExempt,
  enroll,
  occupancy,
  deadlines,
  guildQueue,
  createLifecycle,
  btn,
  row,
  token,
};
