'use strict';
const {
  ButtonBuilder,
  ButtonStyle,
  ChannelSelectMenuBuilder,
  ChannelType,
  EmbedBuilder,
  LabelBuilder,
  MessageFlags,
  ModalBuilder,
  PermissionFlagsBits,
  StringSelectMenuBuilder,
  TextInputBuilder,
  TextInputStyle,
} = require('discord.js');
const { DAY, active, enabled, exemptIds, deadlines, enroll, occupancy, row, token } = require('./middle-lifecycle');

const PAGE_SIZE = 25;
const LABEL_TTL = 10 * 60 * 1000;
const CN_OFFSET = 8 * 3600 * 1000;
const REPORT_CHANNEL_TYPES = [
  ChannelType.GuildText,
  ChannelType.GuildAnnouncement,
  ChannelType.PublicThread,
  ChannelType.PrivateThread,
  ChannelType.AnnouncementThread,
];

function formatCnDate(ts) {
  const d = new Date(ts + CN_OFFSET);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function parseCnDateInput(raw, nowTs) {
  const text = String(raw || '').trim();
  if (!text) throw Error('请填写清退起算日期（例如 ' + formatCnDate(nowTs) + '）。');
  if (['今天', '今日', 'today'].includes(text.toLowerCase())) return nowTs;
  const match = /^(\d{4})(?:[-/.年](\d{1,2})[-/.月](\d{1,2})日?|(\d{2})(\d{2}))$/.exec(text);
  if (!match) {
    throw Error('日期格式不正确，请按 YYYY-MM-DD 填写（例如 ' + formatCnDate(nowTs) + ' 或 2026/11/15）。');
  }
  const year = Number(match[1]);
  const month = Number(match[2] || match[4]);
  const day = Number(match[3] || match[5]);
  if (year < 2015 || month < 1 || month > 12 || day < 1 || day > 31) {
    throw Error('请输入 2015 年之后的有效日期（例如 ' + formatCnDate(nowTs) + '）。');
  }
  const check = new Date(Date.UTC(year, month - 1, day));
  if (check.getUTCFullYear() !== year || check.getUTCMonth() + 1 !== month || check.getUTCDate() !== day) {
    throw Error('该日期不存在，请检查月份与天数是否正确。');
  }
  const todayMidnightUtc = Math.floor((nowTs + CN_OFFSET) / DAY) * DAY - CN_OFFSET;
  const timeOfDay = nowTs - todayMidnightUtc;
  const targetMidnightUtc = check.getTime() - CN_OFFSET;
  if (targetMidnightUtc > todayMidnightUtc) {
    throw Error('起算日期不能晚于今天（请填写今天或过去的日期）。');
  }
  return targetMidnightUtc + timeOfDay;
}

function configuredGroups(settings) {
  return Object.values(settings?.middleManagementGroups || {}).filter((g) => g?.roleId && g?.channelId);
}

function revisionOf(group) {
  return group?.lifecycle?.revision ?? group?.lifecycle?.version ?? 0;
}

function exemptionCandidates(group) {
  const seen = new Set();
  const list = [];
  const sortedActive = [...active(group)].sort((a, b) => (a.startedAt || 0) - (b.startedAt || 0));
  for (const t of sortedActive) {
    if (t.userId && !seen.has(t.userId)) {
      seen.add(t.userId);
      list.push({ userId: t.userId, inRole: true });
    }
  }
  for (const id of exemptIds(group)) {
    if (id && !seen.has(id)) {
      seen.add(id);
      list.push({ userId: id, inRole: false });
    }
  }
  return list;
}

function formatMemberLabel(member, userId) {
  const user = member?.user || member;
  const display = member?.nickname || member?.displayName || user?.globalName || user?.username;
  const username = user?.username;
  if (display && username && display !== username) return `${display} (@${username})`.slice(0, 100);
  if (display) return String(display).slice(0, 100);
  return `成员 ${userId}`;
}

function optionSummary(group) {
  const p = group.lifecycle || {};
  const count = active(group).length;
  if (p.stage === 'enforce') {
    const days = p.inquiryDays > 0 ? `${p.inquiryDays}/${p.forceDays}天` : `满${p.forceDays}天强退`;
    return `⏰ 询问+强退 (${days}) · 在任 ${count} 人`.slice(0, 100);
  }
  if (p.stage === 'inquiry') {
    return `💬 仅询问 (每${p.inquiryDays}天) · 在任 ${count} 人`.slice(0, 100);
  }
  return `⏸️ 暂停 · 在任 ${count} 人`.slice(0, 100);
}

function modeSummary(p) {
  const inquiryDays = p.inquiryDays || 0;
  const forceDays = p.forceDays || 0;
  if (p.stage === 'enforce') {
    return inquiryDays > 0
      ? `⏰ 询问+强退（每 **${inquiryDays}** 天询问 / 满 **${forceDays}** 天卸任）`
      : `⏰ 询问+强退（不发询问 / 满 **${forceDays}** 天直接卸任）`;
  }
  if (p.stage === 'inquiry') {
    return `💬 仅询问（每 **${inquiryDays}** 天发送留任私信，不自动强退）`;
  }
  if (inquiryDays > 0 || forceDays > 0) {
    return `⏸️ 暂停（已存天数：询问 **${inquiryDays}** 天 / 强退 **${forceDays}** 天）`;
  }
  return '⏸️ 暂停（尚未设置天数）';
}

function renderPanel(guild, settings, group, { nowTs = Date.now(), page = 0, labels = new Map() } = {}) {
  const groups = configuredGroups(settings);
  const p = group.lifecycle || {};
  const stage = enabled(group) ? p.stage : 'off';
  const rev = revisionOf(group);
  const guildId = guild?.id || '';
  const exemptList = exemptIds(group);
  const exemptSet = new Set(exemptList);
  const activeTerms = active(group);
  const exemptActiveCount = activeTerms.filter((t) => exemptSet.has(t.userId)).length;
  const nonExemptActive = activeTerms.filter((t) => !exemptSet.has(t.userId));
  const enrolledCount = nonExemptActive.filter((t) => t.lifecycle).length;
  const participatingCount = enabled(group) ? enrolledCount : nonExemptActive.length;
  const pendingEnrollCount = enabled(group) ? nonExemptActive.length - enrolledCount : 0;
  const anomalyCount = nonExemptActive.filter(
    (t) => t.lifecycle?.attention || t.lifecycle?.lastInquiryResult === 'blocked'
  ).length;
  const occ = occupancy(settings, group.roleId, nowTs);
  const reportId = p.reportChannelId || group.channelId;
  const customReport = Boolean(p.reportChannelId && p.reportChannelId !== group.channelId);

  const lines = [
    `- **当前岗位**：<@&${group.roleId}>`,
    `- **当前模式**：${modeSummary(p)}`,
    `- **触发门槛**：${
      p.onlyWhenFull && p.capacity > 0 ? `满 **${p.capacity}** 人时执行（当前计入 **${occ}** 人）` : '随时执行'
    }`,
    `- **报告频道**：<#${reportId}>${customReport ? '（自定义）' : '（默认实时名单子区）'}`,
    `- **当前人数**：在任 **${activeTerms.length}** 人（${
      enabled(group) ? '参与清退' : '预计参与'
    } **${participatingCount}** 人 · 已豁免 **${exemptActiveCount}** 人${
      pendingEnrollCount > 0 ? ` · 待纳入 **${pendingEnrollCount}** 人` : ''
    }）`,
    `- **豁免名单**：${exemptList.length ? exemptList.map((id) => `<@${id}>`).join('、') : '无'}`,
  ];
  if (enabled(group)) {
    let soonest = null;
    for (const t of nonExemptActive) {
      if (!t.lifecycle || t.lifecycle.attention || t.lifecycle.pendingRemoval) continue;
      const d = deadlines(group, t);
      const hasRound = t.lifecycle.round?.version === p.version;
      const dueAsk = p.inquiryDays > 0 && !hasRound ? d.ask : Infinity;
      const dueEnd = p.stage === 'enforce' ? d.end : Infinity;
      const nextAt = Math.min(dueAsk, dueEnd);
      if (Number.isFinite(nextAt) && (!soonest || nextAt < soonest.nextAt)) {
        soonest = { term: t, dueAsk, dueEnd, nextAt };
      }
    }
    if (soonest) {
      const parts = [];
      if (Number.isFinite(soonest.dueAsk)) parts.push(`<t:${Math.floor(soonest.dueAsk / 1000)}:R>询问`);
      if (Number.isFinite(soonest.dueEnd)) parts.push(`<t:${Math.floor(soonest.dueEnd / 1000)}:R>卸任`);
      lines.push(`- **最近动态**：<@${soonest.term.userId}>（${parts.join(' · ')}）`);
    }
  }
  if (anomalyCount > 0) {
    lines.push(`- ⚠️ **待人工跟进**：**${anomalyCount}** 人（私信未送达或卸任待核对，详见报告频道）`);
  }

  const color = stage === 'enforce' ? 0xe67e22 : stage === 'inquiry' ? 0x2ecc71 : 0x95a5a6;
  const embed = new EmbedBuilder()
    .setColor(color)
    .setTitle('⏱️ 周期清退配置')
    .setDescription(lines.join('\n'));

  let optionGroups = groups.slice(0, 25);
  if (!optionGroups.some((g) => g.roleId === group.roleId)) {
    optionGroups = [group, ...groups.filter((g) => g.roleId !== group.roleId).slice(0, 24)];
  }
  const roleSelect = new StringSelectMenuBuilder()
    .setCustomId(`mlpanel:role:${guildId}`)
    .setPlaceholder('📌 选择要配置的中层身份组')
    .addOptions(
      optionGroups.map((g) => {
        const baseName = guild?.roles?.cache?.get?.(g.roleId)?.name || `身份组 ${g.roleId}`;
        const selected = g.roleId === group.roleId;
        return {
          label: (selected ? `📌 岗位：${baseName}` : baseName).slice(0, 100),
          value: g.roleId,
          description: optionSummary(g),
          default: selected,
        };
      })
    );

  const modeRow = row(
    new ButtonBuilder()
      .setCustomId(`mlpanel:stage:${guildId}:${group.roleId}:${rev}:off`)
      .setLabel('⏸️ 暂停')
      .setStyle(stage === 'off' ? ButtonStyle.Primary : ButtonStyle.Secondary)
      .setDisabled(stage === 'off'),
    new ButtonBuilder()
      .setCustomId(`mlpanel:stage:${guildId}:${group.roleId}:${rev}:inquiry`)
      .setLabel('💬 仅询问')
      .setStyle(stage === 'inquiry' ? ButtonStyle.Success : ButtonStyle.Secondary)
      .setDisabled(stage === 'inquiry'),
    new ButtonBuilder()
      .setCustomId(`mlpanel:stage:${guildId}:${group.roleId}:${rev}:enforce`)
      .setLabel('⏰ 询问+强退')
      .setStyle(stage === 'enforce' ? ButtonStyle.Danger : ButtonStyle.Secondary)
      .setDisabled(stage === 'enforce'),
    new ButtonBuilder()
      .setCustomId(`mlpanel:config:${guildId}:${group.roleId}:${rev}:keep`)
      .setLabel('⚙️ 修改天数/门槛')
      .setStyle(ButtonStyle.Secondary)
  );

  const candidates = exemptionCandidates(group);
  const totalPages = Math.max(1, Math.ceil(candidates.length / PAGE_SIZE));
  const safePage = Math.min(Math.max(0, Number(page) || 0), totalPages - 1);
  const pageItems = candidates.slice(safePage * PAGE_SIZE, (safePage + 1) * PAGE_SIZE);

  const exemptSelect = new StringSelectMenuBuilder().setCustomId(
    `mlpanel:exempt:${guildId}:${group.roleId}:${rev}:${safePage}`
  );
  if (!pageItems.length) {
    exemptSelect
      .setPlaceholder('🛡️ 豁免名单（暂无在任成员）')
      .setDisabled(true)
      .addOptions({ label: '当前暂无在任成员', value: 'none' });
  } else {
    exemptSelect
      .setPlaceholder(
        totalPages > 1
          ? `🛡️ 选择豁免成员（第 ${safePage + 1}/${totalPages} 页）`
          : `🛡️ 选择豁免成员（本岗位 ${pageItems.length} 人）`
      )
      .setMinValues(0)
      .setMaxValues(pageItems.length)
      .addOptions(
        pageItems.map(({ userId, inRole }) => {
          const cachedMember = guild?.members?.cache?.get?.(userId);
          const rawLabel =
            labels.get(userId) || (cachedMember ? formatMemberLabel(cachedMember, userId) : `成员 ${userId}`);
          const exempted = exemptSet.has(userId);
          const label = exempted ? `🛡️ 已豁免：${rawLabel}` : rawLabel;
          return {
            label: label.slice(0, 100),
            value: userId,
            default: exempted,
            description: !inRole
              ? '⚠️ 已不在任（取消勾选即可移出豁免名单）'
              : exempted
                ? '🛡️ 已豁免（取消勾选即可恢复清退计时）'
                : '⏱️ 参与清退（勾选即可设为豁免）',
          };
        })
      );
  }

  const reportSelect = new ChannelSelectMenuBuilder()
    .setCustomId(`mlpanel:report:${guildId}:${group.roleId}:${rev}`)
    .setPlaceholder('📢 更改报告频道（默认名单子区）')
    .setMinValues(0)
    .setMaxValues(1)
    .setChannelTypes(...REPORT_CHANNEL_TYPES);
  if (customReport) reportSelect.setDefaultChannels(reportId);

  const helperButtons = [
    new ButtonBuilder()
      .setCustomId(`mlpanel:date:${guildId}:${group.roleId}:${rev}:${safePage}`)
      .setLabel('📅 修改起算日')
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(!activeTerms.length),
    new ButtonBuilder()
      .setCustomId(`mlpanel:reset-report:${guildId}:${group.roleId}:${rev}`)
      .setLabel('🏠 恢复默认子区')
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(!customReport),
    new ButtonBuilder()
      .setCustomId(`mlpanel:clear-exempt:${guildId}:${group.roleId}:${rev}`)
      .setLabel('🧹 清空豁免')
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(!exemptList.length),
  ];
  if (totalPages > 1) {
    helperButtons.push(
      new ButtonBuilder()
        .setCustomId(`mlpanel:page:${guildId}:${group.roleId}:${safePage - 1}`)
        .setLabel('◀ 上一页')
        .setStyle(ButtonStyle.Secondary)
        .setDisabled(safePage <= 0),
      new ButtonBuilder()
        .setCustomId(`mlpanel:page:${guildId}:${group.roleId}:${safePage + 1}`)
        .setLabel('下一页 ▶')
        .setStyle(ButtonStyle.Secondary)
        .setDisabled(safePage >= totalPages - 1)
    );
  } else {
    helperButtons.push(
      new ButtonBuilder()
        .setCustomId(`mlpanel:refresh:${guildId}:${group.roleId}:${safePage}`)
        .setLabel('🔃 刷新')
        .setStyle(ButtonStyle.Secondary)
    );
  }

  return {
    content: null,
    embeds: [embed],
    components: [row(roleSelect), modeRow, row(exemptSelect), row(reportSelect), row(...helperButtons)],
    allowedMentions: { parse: [] },
  };
}

function buildConfigModal(guildId, group, targetStage = 'keep') {
  const p = group.lifecycle || {};
  const rev = revisionOf(group);
  const effectiveStage = targetStage === 'keep' ? (enabled(group) ? p.stage : 'off') : targetStage;
  const title =
    targetStage === 'inquiry'
      ? '开启仅询问 · 设置周期与门槛'
      : targetStage === 'enforce'
        ? '开启询问+强退 · 设置周期与门槛'
        : '修改周期天数与触发门槛';

  const inquiryInput = new TextInputBuilder()
    .setCustomId('inquiryDays')
    .setLabel('询问间隔天数（0 表示不发留任私信）')
    .setStyle(TextInputStyle.Short)
    .setMaxLength(4)
    .setPlaceholder('例如：30')
    .setRequired(effectiveStage === 'inquiry');
  if (p.inquiryDays !== undefined) inquiryInput.setValue(String(p.inquiryDays));

  const forceInput = new TextInputBuilder()
    .setCustomId('forceDays')
    .setLabel('强退总天数（仅询问模式可填 0）')
    .setStyle(TextInputStyle.Short)
    .setMaxLength(4)
    .setPlaceholder('例如：60')
    .setRequired(effectiveStage === 'enforce');
  if (p.forceDays !== undefined) forceInput.setValue(String(p.forceDays));

  const capacityInput = new TextInputBuilder()
    .setCustomId('capacity')
    .setLabel('满员触发人数（0 表示随时执行）')
    .setStyle(TextInputStyle.Short)
    .setMaxLength(6)
    .setPlaceholder('0 表示不限人数，满 X 人时才触发则填 X')
    .setRequired(false)
    .setValue(String(p.onlyWhenFull ? p.capacity || 0 : 0));

  return new ModalBuilder()
    .setCustomId(`mlmodal:${guildId}:${group.roleId}:${rev}:${targetStage}`)
    .setTitle(title)
    .addComponents(row(inquiryInput), row(forceInput), row(capacityInput));
}

function buildStartDateModal(guild, group, page = 0, labels = new Map(), nowTs = Date.now()) {
  const rev = revisionOf(group);
  const p = group.lifecycle || {};
  const exemptSet = new Set(exemptIds(group));
  const sortedActive = [...active(group)].sort((a, b) => (a.startedAt || 0) - (b.startedAt || 0));
  const totalPages = Math.max(1, Math.ceil(sortedActive.length / PAGE_SIZE));
  const safePage = Math.min(Math.max(0, Number(page) || 0), totalPages - 1);
  const pageTerms = sortedActive.slice(safePage * PAGE_SIZE, (safePage + 1) * PAGE_SIZE);
  const roleName = guild?.roles?.cache?.get?.(group.roleId)?.name || `身份组 ${group.roleId}`;

  const memberSelect = new StringSelectMenuBuilder()
    .setCustomId('users')
    .setPlaceholder('选择要修改清退起算日的成员（可多选）')
    .setRequired(true)
    .setMinValues(1)
    .setMaxValues(pageTerms.length)
    .addOptions(
      pageTerms.map((t) => {
        const cachedMember = guild?.members?.cache?.get?.(t.userId);
        const label =
          labels.get(t.userId) || (cachedMember ? formatMemberLabel(cachedMember, t.userId) : `成员 ${t.userId}`);
        let description;
        if (exemptSet.has(t.userId)) {
          description = '🛡️ 当前已豁免（提交后将移出豁免并按新日期起算）';
        } else if (t.lifecycle?.startedAt) {
          const base = `当前起算 ${formatCnDate(t.lifecycle.startedAt)}`;
          if (enabled(group) && p.stage === 'enforce' && p.forceDays > 0) {
            const left = Math.max(0, Math.ceil((deadlines(group, t).end - nowTs) / DAY));
            description = `${base} · 约剩 ${left} 天卸任`;
          } else if (enabled(group) && p.stage === 'inquiry' && p.inquiryDays > 0) {
            const left = Math.max(0, Math.ceil((deadlines(group, t).ask - nowTs) / DAY));
            description = `${base} · 约剩 ${left} 天询问`;
          } else {
            description = `${base}（当前岗位已暂停）`;
          }
        } else {
          description = `就任 ${t.startedAt ? formatCnDate(t.startedAt) : '未记录'} · 尚未设清退起算日`;
        }
        return {
          label: label.slice(0, 100),
          value: t.userId,
          description: description.slice(0, 100),
        };
      })
    );

  const todayStr = formatCnDate(nowTs);
  const dateInput = new TextInputBuilder()
    .setCustomId('date')
    .setStyle(TextInputStyle.Short)
    .setMaxLength(20)
    .setPlaceholder(`例如：${todayStr} 或 2026-11-15`)
    .setRequired(true)
    .setValue(todayStr);

  return new ModalBuilder()
    .setCustomId(`mldate:${guild?.id || ''}:${group.roleId}:${rev}:${safePage}`)
    .setTitle(`修改起算日 · ${roleName}`.slice(0, 45))
    .addComponents(
      new LabelBuilder().setLabel('选择本岗位成员（可多选）').setStringSelectMenuComponent(memberSelect),
      new LabelBuilder()
        .setLabel('清退起算日期（北京时间）')
        .setDescription('默认是今天')
        .setTextInputComponent(dateInput)
    );
}

async function validateReportChannel(guild, channelId) {
  const ch = await guild.channels.fetch(channelId).catch(() => null);
  const me = guild.members?.me || (await guild.members?.fetchMe?.().catch(() => null));
  const perm = me ? ch?.permissionsFor?.(me) : null;
  const send = ch?.isThread?.() ? PermissionFlagsBits.SendMessagesInThreads : PermissionFlagsBits.SendMessages;
  if (
    !ch?.isTextBased?.() ||
    (ch.guildId && guild.id && ch.guildId !== guild.id) ||
    !perm?.has?.([PermissionFlagsBits.ViewChannel, send])
  ) {
    throw Error('报告频道必须是本服内 Bot 可以发言的频道。');
  }
}

function createLifecyclePanel({ settingsFor, permitted, save, run, wake, now = Date.now }) {
  const labelCache = new Map();

  function rememberLabel(guildId, userId, label, nowTs) {
    const key = `${guildId}:${userId}`;
    labelCache.set(key, { label, expires: nowTs + LABEL_TTL });
    if (labelCache.size > 500) labelCache.delete(labelCache.keys().next().value);
  }

  async function resolvePageLabels(guild, group, page = 0, forceRefresh = false) {
    const result = new Map();
    if (!guild) return result;
    const candidates = exemptionCandidates(group);
    const totalPages = Math.max(1, Math.ceil(candidates.length / PAGE_SIZE));
    const safePage = Math.min(Math.max(0, Number(page) || 0), totalPages - 1);
    const pageItems = candidates.slice(safePage * PAGE_SIZE, (safePage + 1) * PAGE_SIZE);
    const nowTs = now();
    const missing = [];

    for (const { userId } of pageItems) {
      const cachedMember = guild.members?.cache?.get?.(userId);
      if (cachedMember) {
        const label = formatMemberLabel(cachedMember, userId);
        rememberLabel(guild.id, userId, label, nowTs);
        result.set(userId, label);
        continue;
      }
      const entry = !forceRefresh && labelCache.get(`${guild.id}:${userId}`);
      if (entry && entry.expires > nowTs) {
        result.set(userId, entry.label);
      } else {
        missing.push(userId);
      }
    }

    if (missing.length && typeof guild.members?.fetch === 'function') {
      const batch = await guild.members.fetch({ user: missing, time: 4000 }).catch(() => null);
      if (batch && typeof batch.get === 'function') {
        for (const id of missing) {
          const member = batch.get(id);
          if (member) {
            const label = formatMemberLabel(member, id);
            rememberLabel(guild.id, id, label, nowTs);
            result.set(id, label);
          }
        }
      }
      const stillMissing = missing.filter((id) => !result.has(id));
      if (stillMissing.length) {
        await Promise.all(
          stillMissing.map(async (id) => {
            const member = await guild.members.fetch({ user: id, cache: false }).catch(() => null);
            const fallbackUser = !member ? guild.client?.users?.cache?.get?.(id) : null;
            const label = member
              ? formatMemberLabel(member, id)
              : fallbackUser
                ? formatMemberLabel(fallbackUser, id)
                : `成员 ${id}`;
            rememberLabel(guild.id, id, label, nowTs);
            result.set(id, label);
          })
        );
      }
    }
    return result;
  }

  async function renderWithLabels(guild, settings, group, { nowTs = now(), page = 0, forceRefresh = false } = {}) {
    const labels = await resolvePageLabels(guild, group, page, forceRefresh);
    return renderPanel(guild, settings, group, { nowTs, page, labels });
  }

  async function open(i, preferredRoleId = null) {
    if (!i.inGuild() || !permitted(i)) {
      await i.reply({ content: '仅本服主管理组可配置。', flags: MessageFlags.Ephemeral });
      return true;
    }
    const settings = settingsFor(i.guildId);
    const groups = configuredGroups(settings);
    if (!groups.length) {
      await i.reply({
        content: '尚未登记任何中层岗位。请先在面板中选择中层身份组和公示频道，点击“创建实时名单子区”完成登记。',
        flags: MessageFlags.Ephemeral,
      });
      return true;
    }
    const group = groups.find((g) => g.roleId === preferredRoleId) || groups[0];
    if (typeof i.deferReply === 'function' && typeof i.editReply === 'function') {
      await i.deferReply({ flags: MessageFlags.Ephemeral });
      await i.editReply(await renderWithLabels(i.guild, settings, group, { nowTs: now() }));
    } else {
      await i.reply({ ...(await renderWithLabels(i.guild, settings, group, { nowTs: now() })), flags: MessageFlags.Ephemeral });
    }
    return true;
  }

  async function handle(i) {
    const customId = i.customId || '';
    if (!/^(mlpanel|mlmodal|mldate):/.test(customId)) return false;
    if (!i.inGuild() || !permitted(i)) {
      await i.reply({ content: '仅本服主管理组可配置。', flags: MessageFlags.Ephemeral }).catch(() => {});
      return true;
    }

    const parts = customId.split(':');
    const prefix = parts[0];
    const isModal = prefix === 'mlmodal' || prefix === 'mldate';
    const action = prefix === 'mlmodal' ? 'modal' : prefix === 'mldate' ? 'datemodal' : parts[1];
    const gid = isModal ? parts[1] : parts[2];
    const roleId = isModal ? parts[2] : parts[3];
    const rev = isModal ? parts[3] : parts[4];
    const extra = isModal ? parts[4] : parts[5];

    if (gid !== i.guildId) {
      await i.reply({ content: '仅本服主管理组可配置。', flags: MessageFlags.Ephemeral }).catch(() => {});
      return true;
    }

    if (!isModal && i.isButton?.()) {
      const group = settingsFor(i.guildId).middleManagementGroups?.[roleId];
      if (action === 'config') {
        if (!group?.channelId) {
          await i.reply({ content: '该中层岗位未配置或已移除，请重新打开面板。', flags: MessageFlags.Ephemeral });
          return true;
        }
        await i.showModal(buildConfigModal(i.guildId, group, extra || 'keep'));
        return true;
      }
      if (action === 'date') {
        if (!group?.channelId || !active(group).length) {
          await i.reply({ content: '该中层岗位当前没有在任成员可修改起算日。', flags: MessageFlags.Ephemeral });
          return true;
        }
        const pageNum = Number(extra) || 0;
        const labels = await Promise.race([
          resolvePageLabels(i.guild, group, pageNum),
          new Promise((resolve) => setTimeout(() => resolve(new Map()), 1500)),
        ]);
        await i.showModal(buildStartDateModal(i.guild, group, pageNum, labels, now()));
        return true;
      }
      if (action === 'stage' && group?.channelId) {
        const p = group.lifecycle || {};
        const missingInquiry = extra === 'inquiry' && !(p.inquiryDays > 0);
        const missingEnforce =
          extra === 'enforce' && (!(p.forceDays > 0) || (p.inquiryDays || 0) > p.forceDays);
        if (missingInquiry || missingEnforce) {
          await i.showModal(buildConfigModal(i.guildId, group, extra));
          return true;
        }
      }
    }

    const useUpdate = !isModal || Boolean(i.isFromMessage?.());
    if (useUpdate) await i.deferUpdate();
    else await i.deferReply({ flags: MessageFlags.Ephemeral });

    let currentPage =
      action === 'exempt' || action === 'datemodal'
        ? Number(extra) || 0
        : action === 'page' || action === 'refresh'
          ? Number(rev) || 0
          : 0;

    try {
      await run(i.guildId, async () => {
        if (!permitted(i)) throw Error('仅本服主管理组可配置。');
        const settings = settingsFor(i.guildId);
        const groups = configuredGroups(settings);

        if (action === 'role' || action === 'refresh' || action === 'page') {
          const targetId = action === 'role' ? i.values?.[0] : roleId;
          const target = groups.find((g) => g.roleId === targetId) || groups[0];
          if (!target) {
            await i.editReply({ content: '当前没有已登记的中层岗位。', embeds: [], components: [] });
            return;
          }
          const page = action === 'role' ? 0 : currentPage;
          await i.editReply(
            await renderWithLabels(i.guild, settings, target, {
              nowTs: now(),
              page,
              forceRefresh: action === 'refresh',
            })
          );
          return;
        }

        const group = settings.middleManagementGroups?.[roleId];
        if (!group?.channelId) throw Error('该中层岗位尚未登记实时名单子区。');
        if (String(rev) !== String(revisionOf(group))) {
          throw Error('配置已更新，已刷新至最新状态，请确认后重新操作。');
        }

        const old = group.lifecycle || {};
        let stage = enabled(group) ? old.stage : 'off';
        let inquiryDays = old.inquiryDays || 0;
        let forceDays = old.forceDays || 0;
        let capacity = old.onlyWhenFull ? old.capacity || 0 : 0;
        let reportChannelId = old.reportChannelId || group.channelId;
        let nextExemptIds = [...exemptIds(group)];

        let customDateTargets = null;
        let targetStartTs = 0;

        if (action === 'stage') {
          if (!['off', 'inquiry', 'enforce'].includes(extra)) throw Error('未知的清退模式。');
          stage = extra;
          if (stage === 'inquiry' && !(inquiryDays > 0)) throw Error('“仅询问”模式的询问天数必须大于 0。');
          if (stage === 'enforce' && !(forceDays > 0)) throw Error('“询问+强退”模式的强退天数必须大于 0。');
          if (stage === 'enforce' && inquiryDays > forceDays) {
            throw Error('询问间隔天数不能大于强退总天数（不发询问请改为 0）。');
          }
          if (stage !== 'off') await validateReportChannel(i.guild, reportChannelId);
        } else if (action === 'datemodal') {
          const selectedUsers = [...new Set(i.fields.getStringSelectValues?.('users') || [])];
          if (!selectedUsers.length) throw Error('请选择至少 1 名在任成员。');
          const activeById = new Map(active(group).map((t) => [t.userId, t]));
          customDateTargets = selectedUsers.map((uid) => activeById.get(uid)).filter(Boolean);
          if (!customDateTargets.length) throw Error('所选成员已不在任，请刷新面板后重试。');
          targetStartTs = parseCnDateInput(i.fields.getTextInputValue('date'), now());
          const targetIdSet = new Set(customDateTargets.map((t) => t.userId));
          nextExemptIds = nextExemptIds.filter((id) => !targetIdSet.has(id));
        } else if (action === 'modal') {
          const read = (id) => (i.fields.getTextInputValue(id) || '').trim();
          const rawInquiry = read('inquiryDays') || '0';
          const rawForce = read('forceDays') || '0';
          const rawCapacity = read('capacity') || '0';
          if (!/^\d{1,4}$/.test(rawInquiry) || !/^\d{1,4}$/.test(rawForce) || !/^\d{1,6}$/.test(rawCapacity)) {
            throw Error('天数请填 0–9999 的整数，满员触发人数请填 0 或正整数。');
          }
          inquiryDays = Number(rawInquiry);
          forceDays = Number(rawForce);
          capacity = Number(rawCapacity);
          if (extra === 'inquiry' || extra === 'enforce') stage = extra;
          if (stage === 'inquiry' && !(inquiryDays > 0)) throw Error('“仅询问”模式下，询问间隔天数必须大于 0。');
          if (stage === 'enforce' && !(forceDays > 0)) throw Error('“询问+强退”模式下，强退总天数必须大于 0。');
          if (stage === 'enforce' && inquiryDays > forceDays) {
            throw Error('询问间隔天数不能大于强退总天数（不发询问请填 0）。');
          }
          if (stage !== 'off') await validateReportChannel(i.guild, reportChannelId);
        } else if (action === 'exempt' || action === 'clear-exempt') {
          if (action === 'clear-exempt') {
            nextExemptIds = [];
            currentPage = 0;
          } else {
            const candidates = exemptionCandidates(group);
            const totalPages = Math.max(1, Math.ceil(candidates.length / PAGE_SIZE));
            const safePage = Math.min(Math.max(0, currentPage), totalPages - 1);
            currentPage = safePage;
            const pageIds = new Set(
              candidates.slice(safePage * PAGE_SIZE, (safePage + 1) * PAGE_SIZE).map((c) => c.userId)
            );
            const picked = [...new Set((i.values || []).filter((id) => id !== 'none' && pageIds.has(id)))];
            nextExemptIds = [...exemptIds(group).filter((id) => !pageIds.has(id)), ...picked];
          }
        } else if (action === 'report' || action === 'reset-report') {
          const picked = action === 'reset-report' ? null : i.values?.[0] || null;
          if (picked) {
            await validateReportChannel(i.guild, picked);
            reportChannelId = picked;
          } else {
            reportChannelId = group.channelId;
            if (stage !== 'off') await validateReportChannel(i.guild, reportChannelId);
          }
        } else {
          return;
        }

        const nowTs = now();
        const wasEnabled = enabled(group);
        const nowEnabled = ['inquiry', 'enforce'].includes(stage);
        const scheduleChanged =
          stage !== (wasEnabled ? old.stage : 'off') ||
          inquiryDays !== (old.inquiryDays || 0) ||
          forceDays !== (old.forceDays || 0);
        const nextVersion = scheduleChanged ? (old.version || 0) + 1 : old.version || 1;
        const nextRevision = revisionOf(group) + 1;
        const notBefore =
          stage === 'enforce'
            ? old.stage === 'enforce' && forceDays >= (old.forceDays || 0)
              ? old.notBefore || 0
              : nowTs + DAY
            : 0;

        const nextLifecycle = {
          stage,
          inquiryDays,
          forceDays,
          capacity,
          onlyWhenFull: capacity > 0,
          reportChannelId,
          exemptUserIds: nextExemptIds,
          version: nextVersion,
          revision: nextRevision,
          notBefore,
        };

        const exemptSet = new Set(nextExemptIds);
        const previousLifecycle = group.lifecycle;
        const released = [];
        for (const app of settings.middleApplications || []) {
          if (
            app.reservations?.[roleId] &&
            (!nowEnabled || !nextLifecycle.onlyWhenFull || exemptSet.has(app.userId))
          ) {
            released.push([app, app.reservations[roleId]]);
            delete app.reservations[roleId];
          }
        }

        const termSnapshots = [];
        const snapshotTerm = (t) => {
          termSnapshots.push([t, t.termId, t.lifecycle ? JSON.parse(JSON.stringify(t.lifecycle)) : undefined]);
        };

        const unexemptedByDate = [];
        const bufferedOverdueUsers = [];
        const previousExemptSet = new Set(exemptIds(group));

        group.lifecycle = nextLifecycle;
        if (customDateTargets) {
          for (const t of customDateTargets) {
            if (t.lifecycle?.pendingRemoval) {
              throw Error(`<@${t.userId}> 存在未确认的卸任操作，请先核对后再修改起算日。`);
            }
            snapshotTerm(t);
            if (previousExemptSet.has(t.userId)) unexemptedByDate.push(t.userId);
            t.termId ||= token();
            const nextTermLifecycle = {
              startedAt: targetStartTs,
              source: '手动修改起算日',
            };
            if (!nowEnabled) nextTermLifecycle.manualWhilePaused = true;
            if (stage === 'enforce' && forceDays > 0 && targetStartTs + forceDays * DAY <= nowTs + DAY) {
              nextTermLifecycle.notBefore = nowTs + DAY;
              if (targetStartTs + forceDays * DAY <= nowTs) {
                nextTermLifecycle.lastInquiry = nowTs;
                bufferedOverdueUsers.push(t.userId);
              }
            }
            t.lifecycle = nextTermLifecycle;
          }
        }
        const customEditedSet = new Set((customDateTargets || []).map((t) => t.userId));
        for (const t of active(group)) {
          if (customEditedSet.has(t.userId)) continue;
          if (exemptSet.has(t.userId)) {
            if (t.lifecycle && !t.lifecycle.pendingRemoval && !t.lifecycle.attention) {
              snapshotTerm(t);
              delete t.lifecycle;
            }
          } else if (nowEnabled) {
            if (!wasEnabled) {
              if (!t.lifecycle?.pendingRemoval && !t.lifecycle?.attention) {
                snapshotTerm(t);
                if (t.lifecycle?.manualWhilePaused) {
                  delete t.lifecycle.manualWhilePaused;
                  if (
                    stage === 'enforce' &&
                    forceDays > 0 &&
                    t.lifecycle.startedAt + forceDays * DAY <= nowTs + DAY
                  ) {
                    t.lifecycle.notBefore = nowTs + DAY;
                  }
                } else {
                  t.termId ||= token();
                  t.lifecycle = { startedAt: nowTs, source: '开启周期清退' };
                }
              }
            } else if (!t.lifecycle) {
              const wasExempt = previousExemptSet.has(t.userId);
              snapshotTerm(t);
              enroll(t, nowTs, wasExempt ? '移出豁免名单' : '自动纳入', group);
            }
          }
        }

        try {
          await save();
        } catch (e) {
          group.lifecycle = previousLifecycle;
          for (const [app, until] of released) {
            app.reservations ||= {};
            app.reservations[roleId] = until;
          }
          for (const [t, prevId, prevLc] of termSnapshots) {
            if (prevId === undefined) delete t.termId;
            else t.termId = prevId;
            if (prevLc === undefined) delete t.lifecycle;
            else t.lifecycle = prevLc;
          }
          throw e;
        }

        wake();
        await i.editReply(await renderWithLabels(i.guild, settings, group, { nowTs, page: currentPage }));
        if (customDateTargets && typeof i.followUp === 'function' && useUpdate) {
          const mentions = customDateTargets.map((t) => `<@${t.userId}>`).join('、');
          const dateLabel = formatCnDate(targetStartTs);
          const notes = [`✅ 已将 ${mentions} 的清退起算日设为 **${dateLabel}**（公示名单就任日保持不变）。`];
          if (unexemptedByDate.length) {
            notes.push(`已同步从豁免名单移出：${unexemptedByDate.map((id) => `<@${id}>`).join('、')}。`);
          }
          if (bufferedOverdueUsers.length) {
            notes.push(
              `⚠️ 按所填日期已满 **${forceDays}** 天强退期，系统已自动预留 **24 小时安全缓冲期**（<t:${Math.floor(
                (nowTs + DAY) / 1000
              )}:F> 前不会自动卸任）；若日期填错可随时重改或加入豁免。`
            );
          }
          await i
            .followUp({ content: notes.join('\n'), flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } })
            .catch(() => {});
        }
      });
    } catch (e) {
      const message = '配置未完成：' + e.message;
      if (useUpdate) {
        const latestSettings = settingsFor(i.guildId);
        const latestGroups = configuredGroups(latestSettings);
        const latestGroup = latestSettings.middleManagementGroups?.[roleId] || latestGroups[0];
        if (latestGroup?.channelId) {
          await i
            .editReply(await renderWithLabels(i.guild, latestSettings, latestGroup, { nowTs: now(), page: currentPage }))
            .catch(() => {});
        }
        await i
          .followUp({ content: message, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } })
          .catch(() => {});
      } else {
        await i.editReply({ content: message, allowedMentions: { parse: [] } }).catch(() => {});
      }
    }
    return true;
  }

  return { open, modal: (i, group) => open(i, group?.roleId), render: renderPanel, handle };
}

module.exports = { createLifecyclePanel, renderPanel, configuredGroups, exemptionCandidates, formatCnDate, parseCnDateInput };
