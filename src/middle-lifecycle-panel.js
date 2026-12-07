'use strict';
const {
  ModalBuilder,
  TextInputBuilder,
  TextInputStyle,
  MessageFlags,
  PermissionFlagsBits,
} = require('discord.js');
const { DAY, active, enroll, occupancy, deadlines, btn, row, token } = require('./middle-lifecycle');

function createLifecyclePanel({ settingsFor, permitted, save, run, wake }) {
  const previews = new Map();
  function modal(i, group) {
    const p = group.lifecycle || {};
    const fields = [
      ['mode', '模式：暂停 / 询问 / 强退', { inquiry: '询问', enforce: '强退' }[p.stage] || '暂停'],
      ['days', '询问天数 / 强退天数（0 表示关闭）', (p.inquiryDays || 0) + '/' + (p.forceDays || 0)],
      ['capacity', '仅满员时执行：填人数上限，0 表示随时执行', String(p.onlyWhenFull ? p.capacity : 0)],
      ['report', '报告频道 ID（留空使用岗位名单子区）', p.reportChannelId || ''],
      ['import', '纳入现任：无 / 全部 / 成员ID；按原任期加“历史 ”', '无'],
    ];
    const form = new ModalBuilder()
      .setTitle('中层周期清退 · 配置预览')
      .setCustomId('mlcfg:' + group.roleId + ':' + (p.version || 0));
    for (const [id, label, value] of fields) {
      const input = new TextInputBuilder()
        .setStyle(TextInputStyle.Short)
        .setCustomId(id)
        .setLabel(label)
        .setRequired(id !== 'report');
      if (value) input.setValue(value);
      form.addComponents(row(input));
    }
    return i.showModal(form);
  }
  function signature(group, settings) {
    return JSON.stringify([
      group.lifecycle?.version || 0,
      occupancy(settings, group.roleId, Date.now()),
      active(group).map((t) => [
        t.userId,
        t.startedAt,
        t.termId,
        t.lifecycle?.lastInquiry,
        t.lifecycle?.attention,
        t.lifecycle?.pendingRemoval,
      ]),
    ]);
  }
  async function handle(i) {
    if (!/^ml(cfg|apply):/.test(i.customId || '')) return false;
    const [, key, revision] = i.customId.split(':');
    await i.deferReply({ flags: MessageFlags.Ephemeral });
    try {
      if (!i.inGuild() || !permitted(i)) throw Error('仅本服主管理组可配置。');
      await run(i.guildId, async () => {
        const settings = settingsFor(i.guildId);
        const now = Date.now();
        for (const [k, v] of previews) if (v.expires < now) previews.delete(k);
        if (i.isModalSubmit()) {
          const group = settings.middleManagementGroups?.[key];
          if (!group?.channelId || Number(revision) !== (group.lifecycle?.version || 0))
            throw Error('配置已更新，请重新打开面板。');
          const read = (id) => i.fields.getTextInputValue(id).trim();
          const stage = { 暂停: 'off', 询问: 'inquiry', 强退: 'enforce' }[read('mode')];
          const days = /^(\d{1,4})\s*\/\s*(\d{1,4})$/.exec(read('days'));
          if (!stage || !days || !/^\d{1,6}$/.test(read('capacity'))) throw Error('请检查模式、天数和人数上限。');
          const inquiryDays = Number(days[1]),
            forceDays = Number(days[2]),
            capacity = Number(read('capacity'));
          if ((stage === 'enforce' && !forceDays) || (stage === 'inquiry' && !inquiryDays))
            throw Error('所选模式的周期须大于 0 天。');
          const reportChannelId = read('report').replace(/^<#(\d+)>$/, '$1') || group.channelId;
          if (stage !== 'off') {
            const ch = await i.guild.channels.fetch(reportChannelId).catch(() => null);
            const perm = ch?.permissionsFor(i.guild.members.me);
            const send = ch?.isThread()
              ? PermissionFlagsBits.SendMessagesInThreads
              : PermissionFlagsBits.SendMessages;
            if (!ch?.isTextBased() || !perm?.has([PermissionFlagsBits.ViewChannel, send]))
              throw Error('报告频道必须是本服内 Bot 可以发言的频道。');
          }
          const history = read('import').startsWith('历史 ');
          const selection = read('import').replace(/^历史\s+/, '');
          const eligible = active(group).filter((t) => !t.lifecycle);
          let selected = [];
          if (selection === '全部') selected = eligible;
          else if (selection !== '无') {
            const ids = new Set(selection.split(/[\s,，]+/).filter(Boolean));
            selected = eligible.filter((t) => ids.has(t.userId));
            if (!ids.size || selected.length !== ids.size) throw Error('名单含未知成员或已纳入的任期。');
          }
          if (history && selected.some((t) => !t.startedAt))
            throw Error('部分成员缺少任命时间，请采用纳入日计时。');
          const p = {
            stage,
            inquiryDays,
            forceDays,
            capacity,
            onlyWhenFull: capacity > 0,
            reportChannelId,
            version: Number(revision) + 1,
            notBefore: stage === 'enforce' ? now + DAY : 0,
          };
          const previewGroup = { ...group, lifecycle: p };
          const estimated = occupancy(settings, key, now);
          const projectedIds = new Set(selected.map((t) => t.userId));
          const projectedGroup = {
            ...group,
            terms: group.terms.map((t) =>
              projectedIds.has(t.userId) && !t.endedAt ? { ...t, lifecycle: { startedAt: now } } : t
            ),
          };
          const projected = occupancy(
            { ...settings, middleManagementGroups: { ...settings.middleManagementGroups, [key]: projectedGroup } },
            key,
            now
          );
          const ambiguous = new Set(
            (settings.middleApplications || [])
              .filter((a) => ['sending', 'unknown'].includes(a.roleDelivery?.[key]))
              .map((a) => a.userId)
          );
          const lines = ['成员 ID | 纳入来源 | 原任命 | 询问 | 强退 | 当前状态'];
          const date = (x) => (Number.isFinite(x) && x > 0 ? new Date(x).toISOString() : '—');
          for (const t of active(group)) {
            const state =
              t.lifecycle ||
              (selected.includes(t) && { startedAt: history ? t.startedAt : now, source: '本次纳入' });
            const d = state ? deadlines(previewGroup, { ...t, lifecycle: state }) : {};
            lines.push(
              [
                t.userId,
                state?.source || '仅登记',
                date(t.startedAt),
                inquiryDays ? date(d.ask) : '—',
                stage === 'enforce' ? date(d.end) : '—',
                state?.attention ||
                  ({ blocked: '私信未送达', stayed: '本人已确认留任' }[state?.lastInquiryResult]) ||
                  (!state && (group.appointmentIntents?.[t.userId] || ambiguous.has(t.userId))
                    ? '发放结果待人工核对'
                    : '') ||
                  (state && forceDays && state.startedAt + forceDays * DAY <= now ? '原期限已到' : ''),
              ].join(' | ')
            );
          }
          const id = token();
          previews.set(id, {
            gid: i.guildId,
            uid: i.user.id,
            role: key,
            signature: signature(group, settings),
            p,
            selected,
            history,
            at: now,
            expires: now + 600000,
          });
          await i.editReply({
            content:
              '岗位 <@&' +
              key +
              '> · ' +
              read('mode') +
              '。当前占用 ' +
              estimated +
              '，确认后预计 ' +
              projected +
              '；本次纳入 ' +
              selected.length +
              ' 人。' +
              (capacity ? ' 仅占用达到 ' + capacity + ' 人时执行。' : '') +
              (stage === 'enforce' ? ' 最早自动卸任 <t:' + Math.floor(p.notBefore / 1000) + ':F>。' : '') +
              ' 请核对完整预览后确认。',
            files: [{ attachment: Buffer.from(lines.join('\n')), name: 'middle-role-preview.txt' }],
            components: [row(btn('mlapply:' + id, '确认应用'))],
            allowedMentions: { parse: [] },
          });
        } else {
          const s = previews.get(key);
          if (!s || s.gid !== i.guildId || s.uid !== i.user.id) throw Error('预览已过期，请重新生成。');
          const g = settings.middleManagementGroups?.[s.role];
          if (!g || signature(g, settings) !== s.signature) throw Error('名单或配置已变化，请重新预览。');
          const old = g.lifecycle;
          const released = [];
          if (s.p.stage === 'off' || !s.p.onlyWhenFull) {
            for (const app of settings.middleApplications || []) {
              if (app.reservations?.[s.role]) {
                released.push([app, app.reservations[s.role]]);
                delete app.reservations[s.role];
              }
            }
          }
          g.lifecycle = s.p;
          for (const t of s.selected) enroll(t, s.history ? t.startedAt : s.at, '管理组确认纳入');
          try {
            await save();
          } catch (e) {
            g.lifecycle = old;
            for (const [app, until] of released) app.reservations[s.role] = until;
            for (const t of s.selected) delete t.lifecycle;
            throw e;
          }
          previews.delete(key);
          wake();
          await i.editReply('岗位周期配置已保存。');
        }
      });
    } catch (e) {
      await i.editReply('配置未完成：' + e.message);
    }
    return true;
  }
  return { modal, handle };
}
module.exports = { createLifecyclePanel };
