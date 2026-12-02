import { FastifyInstance } from 'fastify';
import { resolveGroupConfigs } from '../services/tournamentScoring.js';
import { z } from 'zod';
import { db } from '../db/client.js';
import * as schema from '../db/schema.js';
import { eq, and, sql, desc, asc, inArray } from 'drizzle-orm';
import { requireAuth } from '../services/auth.js';
import { AppError } from '../util/errors.js';
import { parseOffsetCursor, paginateSlice, finalizePage } from '../util/pagination.js';
import { GUILD_CONFIG } from '../constants.js';
import { randomUUID } from 'node:crypto';
import { withPlayersLock } from '../services/playerLock.js';
import { settleAllRunsTx, buildFishingState, summarizeSettlement, startFishingRunTx } from './fishing.js';
import { buildSession } from './auth.js';
import { syncAchievementProgress } from '../services/achievements.js';
import { CROSS_BIOME_XP_TIERS, getCrossBiomeXpTier, getCrossBiomeXpCost, computeExtendedCrossBiomeEndsAt, computePartyBoatBonusBasisPoints, isPartyBoatJoinablePublic } from '../services/partyBoatCrossBiome.js';

export async function registerSocialRoutes(app: FastifyInstance) {
  // ============ GUILDS ============
  app.get('/api/guilds/me', async (req, reply) => {
    const player = await requireAuth(req, reply);
    const membership = (await db.select().from(schema.guildMembers).where(eq(schema.guildMembers.playerId, player.id)))[0];
    let guild = null;
    let membershipOut = null;
    if (membership) {
      const g = await syncGuildLevel(membership.guildId);
      const [memberCount, totems] = await Promise.all([
        db.select({ count: sql<number>`count(*)::int` }).from(schema.guildMembers).where(eq(schema.guildMembers.guildId, g.id)),
        db.select().from(schema.guildTotems).where(eq(schema.guildTotems.guildId, g.id)),
      ]);
      const membersTotemLevel = totems.find((t) => t.type === 'members')?.level ?? 0;
      guild = {
        ...guildPublic(g),
        memberCount: Number(memberCount[0]?.count ?? 1),
        memberCapacity: GUILD_CONFIG.baseMemberCapacity + membersTotemLevel,
        experienceToNextLevel: guildExpToNextLevel(g.level),
        availablePower: availablePowerForGuild(g, totems),
        taxRate: g.taxRatePercent,
      };
      const canLead = membership.role === 'leader' || membership.role === 'co_leader';
      membershipOut = {
        membershipId: player.id,
        role: membership.role,
        joinedAt: membership.joinedAt.toISOString(),
        totalDonatedGold: membership.totalDonatedGold,
        totalTaxContributed: membership.totalTaxContributed,
        lifetimeDonated: membership.totalDonatedGold,
        lifetimeContribution: membership.totalTaxContributed,
        permissions: {
          canEditSettings: canLead,
          canSetTaxRate: membership.role === 'leader',
          canReviewApplications: canLead || membership.role === 'officer',
          canUpgradeTotems: canLead || membership.role === 'officer',
          canActivateBoosts: canLead || membership.role === 'officer',
          canManageOfficers: membership.role === 'leader',
          canManageCoLeaders: membership.role === 'leader',
          canKickMembers: canLead || membership.role === 'officer',
          canTransferLeadership: membership.role === 'leader',
          canDisband: membership.role === 'leader',
          canRegisterTournament: canLead || membership.role === 'officer',
        },
      };
    }
    const pending = (await db.select().from(schema.guildApplications).where(and(
      eq(schema.guildApplications.playerId, player.id), eq(schema.guildApplications.status, 'pending'),
    )))[0] ?? null;

    return {
      guild,
      membership: membershipOut,
      pendingApplication: pending ? {
        id: pending.id,
        guildId: pending.guildId,
        guild: await (async () => {
          const target = (await db.select().from(schema.guilds).where(eq(schema.guilds.id, pending.guildId)))[0];
          return target ? guildPublic(target) : null;
        })(),
        message: pending.message,
        status: pending.status,
        createdAt: pending.createdAt.toISOString(),
      } : null,
      recentTaxes: [],
      config: GUILD_CONFIG,
      serverTime: new Date().toISOString(),
    };
  });

  app.get('/api/guilds/search', async (req, reply) => {
    const player = await requireAuth(req, reply);
    const q = String((req.query as any).query ?? (req.query as any).q ?? '');
    const limit = Math.min(30, Math.max(1, Number((req.query as any).limit ?? 30)));
    const offset = parseOffsetCursor((req.query as any).cursor);
    const conds: any[] = [];
    if (q) conds.push(sql`(${schema.guilds.name} ilike ${'%' + q + '%'} OR ${schema.guilds.tag} ilike ${'%' + q + '%'})`);
    const rawRows = await db.select().from(schema.guilds).where(conds.length ? and(...conds) : undefined).orderBy(desc(schema.guilds.level), asc(schema.guilds.id)).limit(limit + 1).offset(offset);
    const { items: rows, nextCursor } = finalizePage(rawRows, offset, limit);
    const membersTotems = await db.select().from(schema.guildTotems).where(eq(schema.guildTotems.type, 'members'));
    const totemLevelByGuild = new Map(membersTotems.map((t) => [t.guildId, t.level]));
    const out = [];
    for (const g of rows) {
      const count = await db.select({ count: sql<number>`count(*)::int` }).from(schema.guildMembers).where(eq(schema.guildMembers.guildId, g.id));
      const leader = (await db.select().from(schema.players).where(eq(schema.players.id, g.leaderId)))[0];
      const joined = await db.select().from(schema.guildMembers).where(and(eq(schema.guildMembers.guildId, g.id), eq(schema.guildMembers.playerId, player.id)));
      const applied = await db.select().from(schema.guildApplications).where(and(
        eq(schema.guildApplications.guildId, g.id), eq(schema.guildApplications.playerId, player.id), eq(schema.guildApplications.status, 'pending'),
      ));
      out.push({
        ...guildPublic(g),
        memberCount: Number(count[0]?.count ?? 1),
        memberCapacity: GUILD_CONFIG.baseMemberCapacity + (totemLevelByGuild.get(g.id) ?? 0),
        experienceToNextLevel: Math.max(1, g.level * 10000),
        availablePower: 0,
        taxRate: g.taxRatePercent,
        leader: leader ? { publicId: leader.publicId, nickname: leader.nickname, level: leader.level, avatar: { id: leader.avatarId || 'moonfall-scout', name: leader.avatarId || 'moonfall-scout', imagePath: `/api/avatars/${leader.avatarId || 'moonfall-scout'}/image`, isActive: true } } : null,
        isMember: joined.length > 0,
        hasPendingApplication: applied.length > 0,
      });
    }
    return { guilds: out, nextCursor, serverTime: new Date().toISOString() };
  });

  app.get('/api/guilds/rankings', async (req, reply) => {
    const limit = Math.min(100, Math.max(1, Number((req.query as any).limit ?? 20)));
    const offset = parseOffsetCursor((req.query as any).cursor);
    const rawRows = await db.select({
      guildId: schema.guilds.id,
      name: schema.guilds.name,
      tag: schema.guilds.tag,
      level: schema.guilds.level,
      experience: schema.guilds.experience,
      nameStyleMode: schema.guilds.nameStyleMode,
      nameStyleColors: schema.guilds.nameStyleColors,
      memberCount: sql<number>`(select count(*) from guild_members gm where gm.guild_id = guilds.id)::int`,
      membersTotemLevel: sql<number>`(select coalesce(max(gt.level), 0) from guild_totems gt where gt.guild_id = guilds.id and gt.type = 'members')::int`,
    }).from(schema.guilds).orderBy(desc(schema.guilds.level), desc(schema.guilds.experience), asc(schema.guilds.id)).limit(limit + 1).offset(offset);
    const { items: rows, nextCursor } = finalizePage(rawRows, offset, limit);
    return {
      guilds: rows.map((row, index) => ({
        id: row.guildId,
        publicId: guildNumericId(row.guildId),
        name: row.name,
        tag: row.tag,
        level: row.level,
        experience: row.experience,
        memberCount: Number(row.memberCount),
        memberCapacity: GUILD_CONFIG.baseMemberCapacity + Number(row.membersTotemLevel),
        nameStyle: { mode: row.nameStyleMode, colors: row.nameStyleColors ?? [] },
        rank: offset + index + 1,
      })),
      nextCursor,
      serverTime: new Date().toISOString(),
    };
  });

  app.post('/api/guilds', async (req, reply) => {
    const player = await requireAuth(req, reply);
    const body = z.object({ name: z.string().trim().min(2).max(24), tag: z.string().trim().min(1).max(8) }).parse(req.body as any);
    if (player.gold < GUILD_CONFIG.creationCost) throw new AppError('INSUFFICIENT_GOLD', '金币不足，创建公会需要 100,000 金币。');
    const existing = await db.select().from(schema.guilds).where(sql`(${schema.guilds.name} = ${body.name} OR ${schema.guilds.tag} = ${body.tag})`);
    if (existing.length) throw new AppError('GUILD_EXISTS', '公会名或简称已被使用。');
    const membership = (await db.select().from(schema.guildMembers).where(eq(schema.guildMembers.playerId, player.id)))[0];
    if (membership) throw new AppError('ALREADY_IN_GUILD', '你已在公会中。');

    const guild = (await db.insert(schema.guilds).values({
      name: body.name, tag: body.tag, leaderId: player.id, publicDescription: '暂无公开介绍',
    }).returning())[0];
    await db.transaction(async (tx) => {
      // 安全修复：事务内原子扣款，防止并发创建公会把金币扣成负数
      const [debited] = await tx.update(schema.players)
        .set({ gold: sql`${schema.players.gold} - ${GUILD_CONFIG.creationCost}` })
        .where(and(eq(schema.players.id, player.id), sql`${schema.players.gold} >= ${GUILD_CONFIG.creationCost}`))
        .returning({ id: schema.players.id });
      if (!debited) throw new AppError('INSUFFICIENT_GOLD', '金币不足，创建公会需要 100,000 金币。');
      await tx.insert(schema.guildMembers).values({ guildId: guild.id, playerId: player.id, role: 'leader' });
      for (const type of ['strength', 'luck', 'experience', 'members', 'treasure']) {
        await tx.insert(schema.guildTotems).values({ guildId: guild.id, type });
      }
    });
    return { guild: guildPublic(guild), serverTime: new Date().toISOString() };
  });

  const applyToGuildHandler = async (req: any, reply: any) => {
    const player = await requireAuth(req, reply);
    const guildId = String((req.params as any).guildId);
    const message = String((req.body as any)?.message ?? '').slice(0, 120);
    const guild = (await db.select().from(schema.guilds).where(eq(schema.guilds.id, guildId)))[0];
    if (!guild) throw new AppError('GUILD_NOT_FOUND', '公会不存在。');
    if (guild.recruitmentMode === 'closed') throw new AppError('GUILD_CLOSED', '该公会当前不接受申请。');
    if (player.level < (guild.minimumApplicationLevel ?? 0)) {
      throw new AppError('LEVEL_REQUIREMENT', `需要等级 ${guild.minimumApplicationLevel} 才能申请加入该公会。`);
    }
    const member = await db.select().from(schema.guildMembers).where(eq(schema.guildMembers.playerId, player.id));
    if (member.length) throw new AppError('ALREADY_IN_GUILD', '你已在公会中。');
    const existing = await db.select().from(schema.guildApplications).where(and(
      eq(schema.guildApplications.guildId, guildId), eq(schema.guildApplications.playerId, player.id), eq(schema.guildApplications.status, 'pending'),
    ));
    if (existing.length) throw new AppError('ALREADY_APPLIED', '已提交申请，请等待审核。');
    await db.insert(schema.guildApplications).values({ guildId, playerId: player.id, message });
    return { success: true, serverTime: new Date().toISOString() };
  };
  app.post('/api/guilds/:guildId/apply', applyToGuildHandler);
  app.post('/api/guilds/:guildId/applications', applyToGuildHandler);

  app.post('/api/guilds/:guildId/join', async (req, reply) => {
    const player = await requireAuth(req, reply);
    const guildId = String((req.params as any).guildId);
    const guild = (await db.select().from(schema.guilds).where(eq(schema.guilds.id, guildId)))[0];
    if (!guild) throw new AppError('GUILD_NOT_FOUND', '公会不存在。');
    const membership = (await db.select().from(schema.guildMembers).where(eq(schema.guildMembers.playerId, player.id)))[0];
    if (membership) throw new AppError('ALREADY_IN_GUILD', '你已在公会中。');
    const capacity = await guildMemberCapacity(guildId);
    const memberCount = await db.select({ count: sql<number>`count(*)::int` }).from(schema.guildMembers).where(eq(schema.guildMembers.guildId, guildId));
    if (Number(memberCount[0]?.count ?? 0) >= capacity) throw new AppError('GUILD_FULL', '公会成员已满。');
    await db.insert(schema.guildMembers).values({ guildId, playerId: player.id, role: 'member' });
    await logGuildActivity(db, guildId, 'member_joined', { actorId: player.id });
    return { success: true, serverTime: new Date().toISOString() };
  });

  app.delete('/api/guilds/applications/:applicationId', async (req, reply) => {
    const player = await requireAuth(req, reply);
    const applicationId = String((req.params as any).applicationId);
    const application = (await db.select().from(schema.guildApplications).where(and(
      eq(schema.guildApplications.id, applicationId),
      eq(schema.guildApplications.playerId, player.id),
      eq(schema.guildApplications.status, 'pending'),
    )))[0];
    if (!application) throw new AppError('APPLICATION_NOT_FOUND', '申请不存在或已处理。');
    await db.update(schema.guildApplications).set({ status: 'cancelled', reviewedAt: new Date() }).where(eq(schema.guildApplications.id, application.id));
    return { success: true, serverTime: new Date().toISOString() };
  });

  app.get('/api/guilds/me/applications', async (req, reply) => {
    const player = await requireAuth(req, reply);
    const membership = (await db.select().from(schema.guildMembers).where(eq(schema.guildMembers.playerId, player.id)))[0];
    if (!membership) return { applications: [] };
    const rows = await db.select().from(schema.guildApplications).where(and(
      eq(schema.guildApplications.guildId, membership.guildId), eq(schema.guildApplications.status, 'pending'),
    )).orderBy(desc(schema.guildApplications.createdAt)).limit(50);
    const applicants = await db.select().from(schema.players);
    const playerMap = new Map(applicants.map((p) => [p.id, p]));
    return {
      applications: rows.map((a) => {
        const p = playerMap.get(a.playerId);
        return {
          id: a.id,
          playerId: a.playerId,
          nickname: p?.nickname ?? '未知',
          applicantNickname: p?.nickname ?? '未知',
          level: p?.level ?? 0,
          applicantLevel: p?.level ?? 0,
          publicId: p?.publicId ?? 0,
          applicantPublicId: p?.publicId ?? 0,
          message: a.message,
          createdAt: a.createdAt.toISOString(),
        };
      }),
    };
  });

  app.post('/api/guilds/me/applications/:applicationId', async (req, reply) => {
    const player = await requireAuth(req, reply);
    const applicationId = String((req.params as any).applicationId);
    const action = String((req.body as any)?.action ?? '');
    const membership = (await db.select().from(schema.guildMembers).where(eq(schema.guildMembers.playerId, player.id)))[0];
    if (!membership) throw new AppError('NOT_IN_GUILD', '你不在公会中。');
    const appRow = (await db.select().from(schema.guildApplications).where(eq(schema.guildApplications.id, applicationId)))[0];
    if (!appRow || appRow.guildId !== membership.guildId) throw new AppError('APPLICATION_NOT_FOUND', '申请不存在。');
    if (action === 'accept') {
      const memberCount = await db.select({ count: sql<number>`count(*)::int` }).from(schema.guildMembers).where(eq(schema.guildMembers.guildId, membership.guildId));
      const capacity = await guildMemberCapacity(membership.guildId);
      if (Number(memberCount[0]?.count ?? 0) >= capacity) throw new AppError('GUILD_FULL', '公会成员已满。');
      await db.transaction(async (tx) => {
        await tx.update(schema.guildApplications).set({ status: 'accepted', reviewedAt: new Date() }).where(eq(schema.guildApplications.id, applicationId));
        await tx.insert(schema.guildMembers).values({ guildId: membership.guildId, playerId: appRow.playerId, role: 'member' });
        await logGuildActivity(tx, membership.guildId, 'application_approved', { actorId: player.id, targetId: appRow.playerId });
      });
    } else {
      await db.update(schema.guildApplications).set({ status: 'rejected', reviewedAt: new Date() }).where(eq(schema.guildApplications.id, applicationId));
    }
    return { success: true };
  });

  app.post('/api/guilds/me/leave', async (req, reply) => {
    const player = await requireAuth(req, reply);
    const membership = (await db.select().from(schema.guildMembers).where(eq(schema.guildMembers.playerId, player.id)))[0];
    if (!membership) throw new AppError('NOT_IN_GUILD', '你不在公会中。');
    if (membership.role === 'leader') throw new AppError('LEADER_LEAVE', '会长需要先转让会长职位或解散公会。');
    await db.transaction(async (tx) => {
      await logGuildActivity(tx, membership.guildId, 'member_left', { actorId: player.id });
      await tx.delete(schema.guildMembers).where(eq(schema.guildMembers.playerId, player.id));
      await tx.delete(schema.guildApplications).where(eq(schema.guildApplications.playerId, player.id));
    });
    return { success: true };
  });

  app.post('/api/guilds/me/disband', async (req, reply) => {
    const player = await requireAuth(req, reply);
    const membership = (await db.select().from(schema.guildMembers).where(eq(schema.guildMembers.playerId, player.id)))[0];
    if (!membership || membership.role !== 'leader') throw new AppError('NOT_LEADER', '只有会长可以解散公会。');
    await logGuildActivity(db, membership.guildId, 'guild_disbanded', { actorId: player.id });
    await db.delete(schema.guilds).where(eq(schema.guilds.id, membership.guildId));
    return { success: true };
  });

  app.post('/api/guilds/me/transfer-leadership', async (req, reply) => {
    const player = await requireAuth(req, reply);
    const targetPlayerId = String((req.body as any)?.membershipId ?? (req.body as any)?.playerId ?? '');
    if (!targetPlayerId) throw new AppError('MEMBER_NOT_FOUND', '目标成员不存在。');
    if (targetPlayerId === player.id) throw new AppError('INVALID_TARGET', '不能转让给自己。');
    const membership = (await db.select().from(schema.guildMembers).where(eq(schema.guildMembers.playerId, player.id)))[0];
    if (!membership || membership.role !== 'leader') throw new AppError('NOT_LEADER', '只有会长可以转让。');
    const target = (await db.select().from(schema.guildMembers).where(and(eq(schema.guildMembers.guildId, membership.guildId), eq(schema.guildMembers.playerId, targetPlayerId))))[0];
    if (!target) throw new AppError('MEMBER_NOT_FOUND', '目标成员不存在。');
    await db.transaction(async (tx) => {
      await tx.update(schema.guildMembers).set({ role: 'co_leader' }).where(and(eq(schema.guildMembers.playerId, player.id), eq(schema.guildMembers.guildId, membership.guildId)));
      await tx.update(schema.guildMembers).set({ role: 'leader' }).where(and(eq(schema.guildMembers.playerId, targetPlayerId), eq(schema.guildMembers.guildId, membership.guildId)));
      await tx.update(schema.guilds).set({ leaderId: targetPlayerId }).where(eq(schema.guilds.id, membership.guildId));
      await logGuildActivity(tx, membership.guildId, 'leader_transferred', { actorId: player.id, targetId: targetPlayerId });
    });
    return { success: true, serverTime: new Date().toISOString() };
  });

  app.get('/api/guilds/me/members', async (req, reply) => {
    const player = await requireAuth(req, reply);
    const membership = (await db.select().from(schema.guildMembers).where(eq(schema.guildMembers.playerId, player.id)))[0];
    if (!membership) return { members: [], nextCursor: null, serverTime: new Date().toISOString() };
    const rows = await db.select().from(schema.guildMembers).where(eq(schema.guildMembers.guildId, membership.guildId));
    const [players, runs, reincRows] = await Promise.all([
      db.select().from(schema.players),
      db.select().from(schema.fishingRuns).orderBy(desc(schema.fishingRuns.lastSyncAt)),
      db.select().from(schema.playerReincarnations),
    ]);
    const pMap = new Map(players.map((p) => [p.id, p]));
    const reincMap = new Map(reincRows.map((r) => [r.playerId, r.round]));
    const runningRunByPlayer = new Map<string, typeof schema.fishingRuns.$inferSelect>();
    const latestRunByPlayer = new Map<string, typeof schema.fishingRuns.$inferSelect>();
    for (const run of runs) {
      if (!latestRunByPlayer.has(run.playerId)) latestRunByPlayer.set(run.playerId, run);
      if (run.status === 'running' && !runningRunByPlayer.has(run.playerId)) runningRunByPlayer.set(run.playerId, run);
    }
    const q = (req.query ?? {}) as any;
    const limit = Math.min(100, Math.max(1, Number(q.limit ?? 30)));
    const allMembers = rows.map((m) => {
        const p = pMap.get(m.playerId);
        const activeRun = runningRunByPlayer.get(m.playerId);
        const latestRun = activeRun ?? latestRunByPlayer.get(m.playerId);
        const fishingStatus = activeRun
          ? (activeRun.mode === 'offline' ? 'offline_fishing' : 'online_fishing')
          : 'offline';
        return {
          membershipId: m.playerId,
          playerId: m.playerId,
          publicId: p?.publicId ?? 0,
          nickname: p?.nickname ?? '未知',
          level: p?.level ?? 0,
          identity: p ? guildIdentity(p) : null,
          role: m.role,
          joinedAt: m.joinedAt.toISOString(),
          weeklyContribution: 0,
          lifetimeContribution: m.totalTaxContributed,
          lifetimeDonated: m.totalDonatedGold,
          contribution: m.totalDonatedGold,
          totalDonatedGold: m.totalDonatedGold,
          totalTaxContributed: m.totalTaxContributed,
          currentBiomeId: p?.currentBiomeId ?? null,
          lastFishedAt: latestRun?.lastSyncAt?.toISOString() ?? null,
          fishingStatus,
          reincarnationRound: reincMap.get(m.playerId) ?? 0,
          nameStyle: { mode: p?.nameStyleMode ?? 'default', colors: p?.nameStyleColors ?? [], angle: p?.nameStyleAngle ?? undefined },
        };
      });
    const paged = paginateSlice(allMembers, q.cursor, limit);
    return {
      members: paged.items,
      nextCursor: paged.nextCursor,
      serverTime: new Date().toISOString(),
    };
  });

  app.get('/api/guilds/me/settings', async (req, reply) => {
    const player = await requireAuth(req, reply);
    const membership = (await db.select().from(schema.guildMembers).where(eq(schema.guildMembers.playerId, player.id)))[0];
    if (!membership) return { config: GUILD_CONFIG, settings: { publicDescription: '', announcement: '', taxRatePercent: 0 } };
    const g = (await db.select().from(schema.guilds).where(eq(schema.guilds.id, membership.guildId)))[0];
    return {
      config: GUILD_CONFIG,
      settings: {
        publicDescription: g.publicDescription, announcement: g.announcement,
        recruitmentMode: g.recruitmentMode, minimumApplicationLevel: g.minimumApplicationLevel,
        taxRate: g.taxRatePercent, taxRatePercent: g.taxRatePercent,
        nameStyle: { mode: g.nameStyleMode, colors: g.nameStyleColors ?? [], angle: g.nameStyleAngle },
      },
    };
  });

  app.patch('/api/guilds/me/settings', async (req, reply) => {
    const player = await requireAuth(req, reply);
    const body = z.object({
      publicDescription: z.string().max(500).optional(),
      announcement: z.string().max(500).optional(),
      recruitmentMode: z.enum(['open', 'application', 'closed']).optional(),
      minimumApplicationLevel: z.number().int().min(0).max(100_000).optional(),
      taxRate: z.number().int().min(0).max(50).optional(),
      taxRatePercent: z.number().int().min(0).max(50).optional(),
    }).parse(req.body as any);
    const membership = (await db.select().from(schema.guildMembers).where(eq(schema.guildMembers.playerId, player.id)))[0];
    if (!membership) throw new AppError('NOT_IN_GUILD', '你不在公会中。');
    if (membership.role === 'member') throw new AppError('PERMISSION_DENIED', '没有修改公会设置的权限。');
    const taxRate = body.taxRate ?? body.taxRatePercent;
    const patch: Record<string, unknown> = {};
    if (body.publicDescription !== undefined) patch.publicDescription = body.publicDescription;
    if (body.announcement !== undefined) patch.announcement = body.announcement;
    if (body.recruitmentMode !== undefined) patch.recruitmentMode = body.recruitmentMode;
    if (body.minimumApplicationLevel !== undefined) patch.minimumApplicationLevel = body.minimumApplicationLevel;
    if (taxRate !== undefined && membership.role === 'leader') patch.taxRatePercent = taxRate;
    if (Object.keys(patch).length > 0) {
      const guildRow = (await db.select().from(schema.guilds).where(eq(schema.guilds.id, membership.guildId)))[0];
      await db.update(schema.guilds).set(patch as any).where(eq(schema.guilds.id, membership.guildId));
      if (patch.publicDescription !== undefined) await logGuildActivity(db, membership.guildId, 'public_description_updated', { actorId: player.id });
      if (patch.announcement !== undefined) await logGuildActivity(db, membership.guildId, 'announcement_updated', { actorId: player.id });
      if (patch.recruitmentMode !== undefined) await logGuildActivity(db, membership.guildId, 'recruitment_updated', { actorId: player.id });
      if (taxRate !== undefined && membership.role === 'leader') {
        await logGuildActivity(db, membership.guildId, 'tax_rate_updated', { actorId: player.id, data: { from: Number(guildRow?.taxRatePercent ?? 0), to: taxRate } });
      }
    }
    return { success: true, serverTime: new Date().toISOString() };
  });

  app.patch('/api/guilds/me/identity', async (req, reply) => {
    const player = await requireAuth(req, reply);
    const body = z.object({ name: z.string().trim().min(2).max(24), tag: z.string().trim().min(1).max(8) }).parse(req.body as any);
    const membership = (await db.select().from(schema.guildMembers).where(eq(schema.guildMembers.playerId, player.id)))[0];
    if (!membership || membership.role === 'member') throw new AppError('PERMISSION_DENIED', '没有权限。');
    const guild = (await db.select().from(schema.guilds).where(eq(schema.guilds.id, membership.guildId)))[0];
    if (!guild || guild.treasuryGold < GUILD_CONFIG.identityChangeCost) throw new AppError('INSUFFICIENT_TREASURY', '公会金库金币不足。');
    await db.transaction(async (tx) => {
      await tx.update(schema.guilds).set({ treasuryGold: sql`${schema.guilds.treasuryGold} - ${GUILD_CONFIG.identityChangeCost}`, name: body.name, tag: body.tag }).where(eq(schema.guilds.id, membership.guildId));
      await logGuildActivity(tx, membership.guildId, 'guild_identity_updated', { actorId: player.id });
    });
    return { success: true };
  });

  app.patch('/api/guilds/me/name-style', async (req, reply) => {
    const player = await requireAuth(req, reply);
    const styleSchema = z.object({
      mode: z.enum(['default', 'solid', 'gradient']),
      color: z.string().nullable().optional(),
      colors: z.array(z.string()).max(4).optional(),
      angle: z.number().int().min(0).max(360).nullable().optional(),
    });
    const parsed = z.object({
      mode: z.enum(['default', 'solid', 'gradient']).optional(),
      color: z.string().nullable().optional(),
      colors: z.array(z.string()).max(4).optional(),
      angle: z.number().int().min(0).max(360).nullable().optional(),
      nameStyle: styleSchema.optional(),
    }).parse(req.body as any);
    const body = parsed.nameStyle ?? parsed;
    if (!body.mode) throw new AppError('VALIDATION_ERROR', '名称样式无效。');
    const membership = (await db.select().from(schema.guildMembers).where(eq(schema.guildMembers.playerId, player.id)))[0];
    if (!membership || membership.role === 'member') throw new AppError('PERMISSION_DENIED', '没有权限。');
    const guild = (await db.select().from(schema.guilds).where(eq(schema.guilds.id, membership.guildId)))[0];
    const cost = body.mode === 'gradient'
      ? GUILD_CONFIG.nameStyleGradientBaseCost + Math.max(0, (body.colors?.length ?? 2) - 2) * GUILD_CONFIG.nameStyleGradientAdditionalColorCost
      : body.mode === 'solid' ? GUILD_CONFIG.nameStyleSolidCost : 0;
    if (!guild || guild.treasuryGold < cost) throw new AppError('INSUFFICIENT_TREASURY', '公会金库金币不足。');
    const colors = body.mode === 'default'
      ? []
      : body.mode === 'gradient'
        ? (body.colors ?? [])
        : (body.colors?.length ? body.colors.slice(0, 1) : body.color ? [body.color] : []);
    await db.transaction(async (tx) => {
      await tx.update(schema.guilds).set({
        treasuryGold: sql`${schema.guilds.treasuryGold} - ${cost}`,
        nameStyleMode: body.mode!,
        nameStyleColors: colors,
        nameStyleAngle: body.angle ?? 35,
      }).where(eq(schema.guilds.id, membership.guildId));
      await tx.insert(schema.guildNameStyleLogs).values({ guildId: membership.guildId, mode: body.mode!, colors, costGold: cost });
    });
    return { success: true, serverTime: new Date().toISOString() };
  });

  app.get('/api/guilds/me/totems', async (req, reply) => {
    const player = await requireAuth(req, reply);
    const membership = (await db.select().from(schema.guildMembers).where(eq(schema.guildMembers.playerId, player.id)))[0];
    if (!membership) return { totems: [], availablePower: 0, canUpgrade: false, serverTime: new Date().toISOString() };
    const requiredTypes = ['strength', 'luck', 'experience', 'members', 'treasure'];
    const existing = await db.select().from(schema.guildTotems).where(eq(schema.guildTotems.guildId, membership.guildId));
    const existingTypes = new Set(existing.map((totem) => totem.type));
    for (const type of requiredTypes) {
      if (!existingTypes.has(type)) await db.insert(schema.guildTotems).values({ guildId: membership.guildId, type, level: 0 });
    }
    const [allRows, syncedGuild] = await Promise.all([
      db.select().from(schema.guildTotems).where(eq(schema.guildTotems.guildId, membership.guildId)),
      syncGuildLevel(membership.guildId),
    ]);
    const rows = allRows
      .filter((totem) => requiredTypes.includes(totem.type))
      .sort((left, right) => requiredTypes.indexOf(left.type) - requiredTypes.indexOf(right.type));
    return {
      totems: rows.map(totemPublic),
      availablePower: availablePowerForGuild(syncedGuild, rows),
      canUpgrade: membership.role !== 'member',
      serverTime: new Date().toISOString(),
    };
  });

  app.post('/api/guilds/me/totems/:totemId/donate', async (req, reply) => {
    const player = await requireAuth(req, reply);
    const totemId = String((req.params as any).totemId);
    const gold = Math.floor(Number((req.body as any)?.amount ?? (req.body as any)?.gold ?? 0));
    if (!Number.isSafeInteger(gold) || gold < 1) throw new AppError('INVALID_AMOUNT', '捐献金额无效。');
    const totem = (await db.select().from(schema.guildTotems).where(eq(schema.guildTotems.id, totemId)))[0];
    if (!totem) throw new AppError('TOTEM_NOT_FOUND', '图腾不存在。');
    await db.transaction(async (tx) => {
      // 安全修复：事务内带余额条件的原子扣款，防止并发捐献把金币扣成负数
      const [debited] = await tx.update(schema.players)
        .set({ gold: sql`${schema.players.gold} - ${gold}` })
        .where(and(eq(schema.players.id, player.id), sql`${schema.players.gold} >= ${gold}`))
        .returning({ id: schema.players.id });
      if (!debited) throw new AppError('INSUFFICIENT_GOLD', '金币不足。');
      await tx.update(schema.guildTotems).set({ donatedGold: totem.donatedGold + gold }).where(eq(schema.guildTotems.id, totemId));
      await tx.update(schema.guildMembers).set({ totalDonatedGold: sql`${schema.guildMembers.totalDonatedGold} + ${gold}` }).where(eq(schema.guildMembers.playerId, player.id));
      await logGuildActivity(tx, totem.guildId, 'donation', { actorId: player.id, data: { amount: gold } });
    });
    // auto-level check（修复：原代码循环内不刷新快照，一次捐够多级会死循环）
    let guard = 0;
    let current = (await db.select().from(schema.guildTotems).where(eq(schema.guildTotems.id, totemId)))[0];
    while (current && current.donatedGold >= levelUpCostFor(current.level) && current.level < 10) {
      const cost = levelUpCostFor(current.level);
      const [levelled] = await db.update(schema.guildTotems)
        .set({ level: current.level + 1, donatedGold: current.donatedGold - cost })
        .where(and(eq(schema.guildTotems.id, totemId), eq(schema.guildTotems.level, current.level)))
        .returning();
      if (!levelled) break;
      await logGuildActivity(db, totem.guildId, 'totem_upgraded', { actorId: player.id, data: { type: totem.type, level: current.level + 1 } });
      current = levelled;
      guard += 1;
      if (guard > 20) break;
    }
    return { success: true, totem: totemPublic((await db.select().from(schema.guildTotems).where(eq(schema.guildTotems.id, totemId)))[0]) };
  });

  app.post('/api/guilds/me/totems/:totemId/activate', async (req, reply) => {
    const player = await requireAuth(req, reply);
    const totemId = String((req.params as any).totemId);
    const hours = Math.min(24, Math.max(1, Number((req.body as any)?.hours ?? 1)));
    const totem = (await db.select().from(schema.guildTotems).where(eq(schema.guildTotems.id, totemId)))[0];
    if (!totem) throw new AppError('TOTEM_NOT_FOUND', '图腾不存在。');
    const cost = totem.activationCostGold * hours;
    await db.transaction(async (tx) => {
      // 安全修复：事务内原子扣款，防止并发激活把金币扣成负数
      const [debited] = await tx.update(schema.players)
        .set({ gold: sql`${schema.players.gold} - ${cost}` })
        .where(and(eq(schema.players.id, player.id), sql`${schema.players.gold} >= ${cost}`))
        .returning({ id: schema.players.id });
      if (!debited) throw new AppError('INSUFFICIENT_GOLD', '金币不足。');
      await tx.update(schema.guildTotems).set({
        activatedUntil: new Date(Math.max(Date.now(), totem.activatedUntil?.getTime() ?? 0) + hours * 3600 * 1000),
      }).where(eq(schema.guildTotems.id, totemId));
    });
    return { success: true };
  });

  app.post('/api/guilds/me/boosts', async (req, reply) => {
    const player = await requireAuth(req, reply);
    const body = z.object({ type: z.string(), units: z.number().int().min(1).max(48) }).parse(req.body as any);
    const membership = (await db.select().from(schema.guildMembers).where(eq(schema.guildMembers.playerId, player.id)))[0];
    if (!membership) throw new AppError('NOT_IN_GUILD', '你不在公会中。');
    const cost = GUILD_CONFIG.boostUnitCost * body.units;
    const boost = (await db.select().from(schema.guildBoosts).where(and(
      eq(schema.guildBoosts.guildId, membership.guildId), eq(schema.guildBoosts.type, body.type),
    )))[0];
    const now = Date.now();
    const base = Math.max(now, boost?.endsAt?.getTime() ?? 0);
    await db.transaction(async (tx) => {
      // 安全修复：事务内原子扣款，防止并发购买把金币扣成负数
      const [debited] = await tx.update(schema.players)
        .set({ gold: sql`${schema.players.gold} - ${cost}` })
        .where(and(eq(schema.players.id, player.id), sql`${schema.players.gold} >= ${cost}`))
        .returning({ id: schema.players.id });
      if (!debited) throw new AppError('INSUFFICIENT_GOLD', '金币不足。');
      await tx.insert(schema.guildBoosts).values({
        guildId: membership.guildId, type: body.type, isActive: true,
        startsAt: new Date(now), endsAt: new Date(base + body.units * GUILD_CONFIG.boostDurationMinutes * 60 * 1000),
        purchasedUnits: body.units,
      }).onConflictDoUpdate({
        target: [schema.guildBoosts.guildId, schema.guildBoosts.type],
        set: { isActive: true, startsAt: new Date(now), endsAt: new Date(base + body.units * GUILD_CONFIG.boostDurationMinutes * 60 * 1000), purchasedUnits: (boost?.purchasedUnits ?? 0) + body.units },
      });
      await logGuildActivity(tx, membership.guildId, 'boost_activated', { actorId: player.id, data: { units: body.units } });
    });
    return { success: true };
  });

  app.post('/api/guilds/me/donations', async (req, reply) => {
    const player = await requireAuth(req, reply);
    const gold = Math.floor(Number((req.body as any)?.amount ?? (req.body as any)?.gold ?? 0));
    if (!Number.isFinite(gold) || gold < 1) throw new AppError('INVALID_AMOUNT', '存入金额无效。');
    if (player.gold < gold) throw new AppError('INSUFFICIENT_GOLD', '金币不足。');
    const membership = (await db.select().from(schema.guildMembers).where(eq(schema.guildMembers.playerId, player.id)))[0];
    if (!membership) throw new AppError('NOT_IN_GUILD', '你不在公会中。');
    const result = await db.transaction(async (tx) => {
      const [updatedPlayer] = await tx.update(schema.players)
        .set({ gold: sql`${schema.players.gold} - ${gold}` })
        .where(and(eq(schema.players.id, player.id), sql`${schema.players.gold} >= ${gold}`))
        .returning();
      if (!updatedPlayer) throw new AppError('INSUFFICIENT_GOLD', '金币不足。');
      const expGain = Math.max(0, Math.floor(gold / 10000));
      const [updatedGuild] = await tx.update(schema.guilds).set({
        treasuryGold: sql`${schema.guilds.treasuryGold} + ${gold}`,
        experience: sql`${schema.guilds.experience} + ${expGain}`,
      }).where(eq(schema.guilds.id, membership.guildId)).returning();
      await tx.update(schema.guildMembers).set({ totalDonatedGold: sql`${schema.guildMembers.totalDonatedGold} + ${gold}` }).where(eq(schema.guildMembers.playerId, player.id));
      await logGuildActivity(tx, membership.guildId, 'donation', { actorId: player.id, data: { amount: gold } });
      return { updatedPlayer, updatedGuild };
    });
    await syncGuildLevel(membership.guildId);
    return {
      success: true,
      playerGold: result.updatedPlayer.gold,
      treasuryGold: result.updatedGuild?.treasuryGold ?? 0,
      serverTime: new Date().toISOString(),
    };
  });

  app.get('/api/guilds/me/treasury', async (req, reply) => {
    const player = await requireAuth(req, reply);
    const membership = (await db.select().from(schema.guildMembers).where(eq(schema.guildMembers.playerId, player.id)))[0];
    if (!membership) throw new AppError('NOT_IN_GUILD', '你不在公会中。');
    const g = (await db.select().from(schema.guilds).where(eq(schema.guilds.id, membership.guildId)))[0];
    return {
      entries: [],
      nextCursor: null,
      treasuryGold: g.treasuryGold,
      taxRatePercent: g.taxRatePercent,
      memberCount: (await db.select({ count: sql<number>`count(*)::int` }).from(schema.guildMembers).where(eq(schema.guildMembers.guildId, g.id)))[0]?.count ?? 0,
      serverTime: new Date().toISOString(),
    };
  });

  app.get('/api/guilds/me/contributions', async (req, reply) => { await requireAuth(req, reply); return { items: [], nextCursor: null, serverTime: new Date().toISOString() }; });
  app.get('/api/guilds/me/boosts', async (req, reply) => {
    const player = await requireAuth(req, reply);
    const membership = (await db.select().from(schema.guildMembers).where(eq(schema.guildMembers.playerId, player.id)))[0];
    if (!membership) return { boosts: [], unitCost: GUILD_CONFIG.boostUnitCost, unitDurationMinutes: GUILD_CONFIG.boostDurationMinutes, maxUnits: GUILD_CONFIG.boostMaxUnits, canActivate: false, serverTime: new Date().toISOString() };
    const [biomes, members, rows] = await Promise.all([
      db.select().from(schema.biomes).orderBy(asc(schema.biomes.orderIndex)),
      db.select().from(schema.guildMembers).where(eq(schema.guildMembers.guildId, membership.guildId)),
      db.select().from(schema.guildBoosts).where(eq(schema.guildBoosts.guildId, membership.guildId)),
    ]);
    const memberPlayers = await db.select().from(schema.players);
    const memberIds = new Set(members.map((member) => member.playerId));
    const rowMap = new Map(rows.map((row) => [row.type, row]));
    const now = new Date();
    return {
      unitCost: GUILD_CONFIG.boostUnitCost,
      unitDurationMinutes: GUILD_CONFIG.boostDurationMinutes,
      maxUnits: GUILD_CONFIG.boostMaxUnits,
      canActivate: membership.role !== 'member',
      boosts: biomes.map((biome) => {
        const row = rowMap.get(biome.id);
        const endsAt = row?.endsAt ?? null;
        const active = !!row?.isActive && !!endsAt && endsAt > now;
        return {
          biomeId: biome.id,
          isActive: active,
          isQueued: !!endsAt && endsAt > now && !active,
          startsAt: row?.startsAt?.toISOString() ?? null,
          endsAt: endsAt?.toISOString() ?? null,
          memberCount: memberPlayers.filter((member) => memberIds.has(member.id) && member.currentBiomeId === biome.id).length,
        };
      }),
      items: [],
      config: GUILD_CONFIG,
      serverTime: new Date().toISOString(),
    };
  });

  app.get('/api/guilds/:publicId', async (req, reply) => {
    const player = await requireAuth(req, reply);
    const publicId = Number((req.params as any).publicId);
    const guilds = await db.select().from(schema.guilds);
    const guild = guilds.find((item) => guildNumericId(item.id) === publicId);
    if (!guild) throw new AppError('GUILD_NOT_FOUND', '公会不存在。', 404);
    const [members, leader, guildTotems] = await Promise.all([
      db.select().from(schema.guildMembers).where(eq(schema.guildMembers.guildId, guild.id)),
      db.select().from(schema.players).where(eq(schema.players.id, guild.leaderId)),
      db.select().from(schema.guildTotems).where(and(eq(schema.guildTotems.guildId, guild.id), eq(schema.guildTotems.type, 'members'))),
    ]);
    return {
      ...guildPublic(guild),
      memberCount: members.length,
      memberCapacity: GUILD_CONFIG.baseMemberCapacity + (guildTotems[0]?.level ?? 0),
      experienceToNextLevel: levelUpCostFor(guild.level + 1),
      recruitmentMode: 'open',
      minimumApplicationLevel: 0,
      leader: leader[0] ? guildIdentity(leader[0]) : null,
      isMember: members.some((member) => member.playerId === player.id),
      serverTime: new Date().toISOString(),
    };
  });

  app.get('/api/guilds/:publicId/members', async (req, reply) => {
    await requireAuth(req, reply);
    const publicId = Number((req.params as any).publicId);
    const guilds = await db.select().from(schema.guilds);
    const guild = guilds.find((item) => guildNumericId(item.id) === publicId);
    if (!guild) throw new AppError('GUILD_NOT_FOUND', '公会不存在。', 404);
    const [members, players] = await Promise.all([db.select().from(schema.guildMembers).where(eq(schema.guildMembers.guildId, guild.id)), db.select().from(schema.players)]);
    const playerMap = new Map(players.map((item) => [item.id, item]));
    const q = (req.query ?? {}) as any;
    const limit = Math.min(100, Math.max(1, Number(q.limit ?? 100)));
    const allItems = members.map((member) => {
      const owner = playerMap.get(member.playerId);
      if (!owner) return null;
      return {
        publicId: owner.publicId,
        nickname: owner.nickname,
        level: owner.level,
        avatar: { id: owner.avatarId || 'moonfall-scout', name: owner.avatarId || 'moonfall-scout', imagePath: `/api/avatars/${owner.avatarId || 'moonfall-scout'}/image`, isActive: true },
        reincarnationRound: 0,
        role: member.role,
        joinedAt: member.joinedAt.toISOString(),
        currentBiomeId: owner.currentBiomeId,
        nameStyle: { mode: owner.nameStyleMode, colors: owner.nameStyleColors ?? [], angle: owner.nameStyleAngle ?? undefined },
        lifetimeContribution: Number(member.totalDonatedGold ?? 0) + Number(member.totalTaxContributed ?? 0),
      };
    }).filter(Boolean);
    const paged = paginateSlice(allItems as any[], q.cursor, limit);
    return { members: paged.items, nextCursor: paged.nextCursor, serverTime: new Date().toISOString() };
  });

  app.get('/api/guilds/:publicId/tournament-history', async (req, reply) => {
    await requireAuth(req, reply);
    const q = (req.query ?? {}) as any;
    const limit = Math.min(100, Math.max(1, Number(q.limit ?? 20)));
    const offset = parseOffsetCursor(q.cursor);
    const publicId = Number((req.params as any).publicId);
    const guilds = await db.select().from(schema.guilds);
    const guild = guilds.find((item) => guildNumericId(item.id) === publicId);
    if (!guild) throw new AppError('GUILD_NOT_FOUND', '公会不存在。', 404);
    const rawRows = await db.select({
      tournamentId: schema.tournaments.id,
      sequence: schema.tournaments.sequence,
      biomeId: schema.tournaments.biomeId,
      targets: schema.tournaments.targets,
      groupConfigs: schema.tournaments.groupConfigs,
      endAt: schema.tournaments.endAt,
      status: schema.tournaments.status,
      groupId: schema.tournamentRegistrations.groupId,
      rank: schema.tournamentRegistrations.rank,
      score: schema.tournamentRegistrations.score,
      trophyType: schema.tournamentRegistrations.trophyType,
    }).from(schema.tournamentRegistrations)
      .innerJoin(schema.tournaments, eq(schema.tournaments.id, schema.tournamentRegistrations.tournamentId))
      .where(and(eq(schema.tournamentRegistrations.guildId, guild.id), eq(schema.tournaments.type, 'guild'), sql`${schema.tournaments.endAt} <= now()`))
      .orderBy(desc(schema.tournaments.startAt), asc(schema.tournamentRegistrations.groupId)).limit(limit + 1).offset(offset);
    const { items: pageRows, nextCursor } = finalizePage(rawRows, offset, limit);
    const tournamentIds = [...new Set(pageRows.map((row) => row.tournamentId))];
    const [trophyRows, catchStats] = await Promise.all([
      tournamentIds.length
        ? db.select().from(schema.guildTrophies).where(and(eq(schema.guildTrophies.guildId, guild.id), inArray(schema.guildTrophies.tournamentId, tournamentIds)))
        : Promise.resolve([] as typeof schema.guildTrophies.$inferSelect[]),
      tournamentIds.length
        ? db.select({
            tournamentId: schema.tournamentCatchEvents.tournamentId,
            groupId: schema.tournamentCatchEvents.groupId,
            fishId: schema.tournamentCatchEvents.fishId,
            quantity: sql<number>`sum(${schema.tournamentCatchEvents.quantity})::int`,
          }).from(schema.tournamentCatchEvents).where(and(
            eq(schema.tournamentCatchEvents.guildId, guild.id),
            inArray(schema.tournamentCatchEvents.tournamentId, tournamentIds),
          )).groupBy(schema.tournamentCatchEvents.tournamentId, schema.tournamentCatchEvents.groupId, schema.tournamentCatchEvents.fishId)
        : Promise.resolve([] as Array<{ tournamentId: string; groupId: string | null; fishId: string; quantity: number }>),
    ]);
    const catchByTournamentGroup = new Map<string, Map<string, number>>();
    for (const stat of catchStats) {
      const k = `${stat.tournamentId}:${stat.groupId ?? 'legacy'}`;
      const inner = catchByTournamentGroup.get(k) ?? new Map<string, number>();
      inner.set(stat.fishId, Number(stat.quantity));
      catchByTournamentGroup.set(k, inner);
    }
    const items = pageRows.map((row) => {
      const gId = row.groupId ?? 'map-1-a';
      const configs = resolveGroupConfigs({ type: 'guild', biomeId: row.biomeId, targets: row.targets as any, groupConfigs: row.groupConfigs as any });
      const cfg = configs[gId] ?? configs['map-1-a'] ?? Object.values(configs)[0];
      const rawTargets = cfg?.targets ?? (row.targets as Array<{ fishId: string; rarity: string; pointsPerFish: number }>) ?? [];
      const caught = catchByTournamentGroup.get(`${row.tournamentId}:${gId}`) ?? catchByTournamentGroup.get(`${row.tournamentId}:legacy`) ?? new Map<string, number>();
      const matchedTrophy = trophyRows.find((tr) => tr.tournamentId === row.tournamentId && (!tr.groupId || tr.groupId === gId));
      return {
        tournamentId: row.tournamentId,
        groupId: gId,
        groupName: null,
        sequence: row.sequence,
        biomeId: cfg?.biomeId ?? row.biomeId,
        endAt: row.endAt.toISOString(),
        guildScore: Number(row.score ?? 0),
        rank: row.rank ?? null,
        outcome: row.status === 'canceled' ? 'canceled' : row.status === 'active' ? 'finalizing' : row.score >= 10 ? 'awarded' : 'not_qualified',
        trophyType: row.trophyType ?? matchedTrophy?.trophyId ?? null,
        targets: rawTargets.map((tg) => ({ fishId: tg.fishId, rarity: tg.rarity, pointsPerFish: tg.pointsPerFish, caughtQuantity: caught.get(tg.fishId) ?? 0 })),
      };
    });
    return { items, nextCursor, serverTime: new Date().toISOString() };
  });
  app.get('/api/guilds/:publicId/trophies', async (req, reply) => {
    await requireAuth(req, reply);
    const publicId = Number((req.params as any).publicId);
    const guilds = await db.select().from(schema.guilds);
    const guild = guilds.find((item) => guildNumericId(item.id) === publicId);
    if (!guild) throw new AppError('GUILD_NOT_FOUND', '公会不存在。', 404);
    const definitions = [
      { type: 'diamond', bonusPerTrophy: 20 },
      { type: 'platinum', bonusPerTrophy: 16 },
      { type: 'gold', bonusPerTrophy: 12 },
      { type: 'silver', bonusPerTrophy: 8 },
      { type: 'bronze', bonusPerTrophy: 4 },
      { type: 'participation', bonusPerTrophy: 0 },
    ];
    const rows = await db.select().from(schema.guildTrophies).where(eq(schema.guildTrophies.guildId, guild.id));
    const counts = Object.fromEntries(definitions.map((definition) => [definition.type, rows.filter((r) => r.trophyId === definition.type).length]));
    const trophies = definitions.map((definition) => ({ ...definition, count: counts[definition.type], totalBonus: counts[definition.type] * definition.bonusPerTrophy }));
    const totalStatBonus = trophies.reduce((sum, t) => sum + t.totalBonus, 0);
    return { trophies, items: [], counts, totalStatBonus, serverTime: new Date().toISOString() };
  });
  app.get('/api/guilds/me/activities', async (req, reply) => {
    const player = await requireAuth(req, reply);
    const membership = (await db.select().from(schema.guildMembers).where(eq(schema.guildMembers.playerId, player.id)))[0];
    if (!membership) return { activities: [], nextCursor: null, serverTime: new Date().toISOString() };
    const q = (req.query ?? {}) as any;
    const limit = Math.min(100, Math.max(1, Number(q.limit ?? 50)));
    const offset = parseOffsetCursor(q.cursor);
    const rows = await db.select().from(schema.guildActivities)
      .where(eq(schema.guildActivities.guildId, membership.guildId))
      .orderBy(desc(schema.guildActivities.occurredAt), asc(schema.guildActivities.id))
      .limit(limit + 1).offset(offset);
    const { items: pageRows, nextCursor } = finalizePage(rows, offset, limit);
    const playerIds = [...new Set(pageRows.flatMap((row) => [row.actorPlayerId, row.targetPlayerId].filter(Boolean) as string[]))];
    const playerRows = playerIds.length
      ? await db.select({ id: schema.players.id, nickname: schema.players.nickname }).from(schema.players).where(inArray(schema.players.id, playerIds))
      : [];
    const nameMap = new Map(playerRows.map((p) => [p.id, p.nickname]));
    return {
      activities: pageRows.map((row) => ({
        id: row.id,
        type: row.type,
        actorNickname: row.actorPlayerId ? nameMap.get(row.actorPlayerId) ?? null : null,
        targetNickname: row.targetPlayerId ? nameMap.get(row.targetPlayerId) ?? null : null,
        data: row.data ?? {},
        occurredAt: row.occurredAt.toISOString(),
      })),
      nextCursor,
      serverTime: new Date().toISOString(),
    };
  });

  app.post('/api/guilds/me/applications/:applicationId/approve', async (req, reply) => {
    const player = await requireAuth(req, reply);
    const membership = (await db.select().from(schema.guildMembers).where(eq(schema.guildMembers.playerId, player.id)))[0];
    if (!membership || membership.role === 'member') throw new AppError('PERMISSION_DENIED', '没有审批权限。');
    const application = (await db.select().from(schema.guildApplications).where(and(
      eq(schema.guildApplications.id, String((req.params as any).applicationId)),
      eq(schema.guildApplications.guildId, membership.guildId),
    )))[0];
    if (!application) throw new AppError('APPLICATION_NOT_FOUND', '申请不存在。');
    const approveCapacity = await guildMemberCapacity(membership.guildId);
    const approveMemberCount = await db.select({ count: sql<number>`count(*)::int` }).from(schema.guildMembers).where(eq(schema.guildMembers.guildId, membership.guildId));
    if (Number(approveMemberCount[0]?.count ?? 0) >= approveCapacity) throw new AppError('GUILD_FULL', '公会成员已满。');
    await db.transaction(async (tx) => {
      await tx.update(schema.guildApplications).set({ status: 'approved', reviewedAt: new Date() }).where(eq(schema.guildApplications.id, application.id));
      await tx.insert(schema.guildMembers).values({ guildId: membership.guildId, playerId: application.playerId, role: 'member' }).onConflictDoNothing();
      await logGuildActivity(tx, membership.guildId, 'application_approved', { actorId: player.id, targetId: application.playerId });
    });
    return { success: true, applicationId: application.id, status: 'approved', serverTime: new Date().toISOString() };
  });
  app.post('/api/guilds/me/applications/:applicationId/reject', async (req, reply) => {
    const player = await requireAuth(req, reply);
    const membership = (await db.select().from(schema.guildMembers).where(eq(schema.guildMembers.playerId, player.id)))[0];
    if (!membership || membership.role === 'member') throw new AppError('PERMISSION_DENIED', '没有审批权限。');
    const applicationId = String((req.params as any).applicationId);
    const application = (await db.select().from(schema.guildApplications).where(and(
      eq(schema.guildApplications.id, applicationId),
      eq(schema.guildApplications.guildId, membership.guildId),
    )))[0];
    if (!application) throw new AppError('APPLICATION_NOT_FOUND', '申请不存在。');
    await db.update(schema.guildApplications).set({ status: 'rejected', reviewedAt: new Date() }).where(eq(schema.guildApplications.id, applicationId));
    return { success: true, applicationId, status: 'rejected', serverTime: new Date().toISOString() };
  });

  const updateMemberRoleHandler = async (req: any, reply: any) => {
    const player = await requireAuth(req, reply);
    const caller = (await db.select().from(schema.guildMembers).where(eq(schema.guildMembers.playerId, player.id)))[0];
    if (!caller || (caller.role !== 'leader' && caller.role !== 'co_leader')) {
      throw new AppError('PERMISSION_DENIED', '没有调整职位的权限。');
    }
    const targetId = String((req.params as any).membershipId);
    const target = (await db.select().from(schema.guildMembers).where(and(
      eq(schema.guildMembers.guildId, caller.guildId),
      eq(schema.guildMembers.playerId, targetId),
    )))[0];
    if (!target) throw new AppError('MEMBER_NOT_FOUND', '成员不存在。');
    if (target.role === 'leader') throw new AppError('PERMISSION_DENIED', '不能调整会长职位。');
    const role = z.enum(['member', 'officer', 'co_leader']).parse((req.body as any)?.role);
    if (role === 'co_leader' && caller.role !== 'leader') {
      throw new AppError('PERMISSION_DENIED', '只有会长可以任命副会长。');
    }
    if (target.role === 'co_leader' && caller.role !== 'leader') {
      throw new AppError('PERMISSION_DENIED', '只有会长可以调整副会长职位。');
    }
    await db.update(schema.guildMembers).set({ role }).where(and(
      eq(schema.guildMembers.guildId, caller.guildId),
      eq(schema.guildMembers.playerId, target.playerId),
    ));
    return { success: true, serverTime: new Date().toISOString() };
  };
  app.patch('/api/guilds/me/members/:membershipId', updateMemberRoleHandler);
  app.patch('/api/guilds/me/members/:membershipId/role', updateMemberRoleHandler);

  app.delete('/api/guilds/me/members/:membershipId', async (req, reply) => {
    const player = await requireAuth(req, reply);
    const caller = (await db.select().from(schema.guildMembers).where(eq(schema.guildMembers.playerId, player.id)))[0];
    if (!caller || caller.role === 'member') throw new AppError('PERMISSION_DENIED', '没有移出成员的权限。');
    const targetId = String((req.params as any).membershipId);
    if (targetId === player.id) throw new AppError('INVALID_TARGET', '不能移出自己。');
    const target = (await db.select().from(schema.guildMembers).where(and(
      eq(schema.guildMembers.guildId, caller.guildId),
      eq(schema.guildMembers.playerId, targetId),
    )))[0];
    if (!target) throw new AppError('MEMBER_NOT_FOUND', '成员不存在。');
    const rankOrder: Record<string, number> = { member: 1, officer: 2, co_leader: 3, leader: 4 };
    if ((rankOrder[caller.role] ?? 0) <= (rankOrder[target.role] ?? 0)) {
      throw new AppError('PERMISSION_DENIED', '权限不足，无法移出该成员。');
    }
    await logGuildActivity(db, caller.guildId, 'member_kicked', { actorId: player.id, targetId });
    await db.delete(schema.guildMembers).where(and(
      eq(schema.guildMembers.guildId, caller.guildId),
      eq(schema.guildMembers.playerId, targetId),
    ));
    return { success: true, serverTime: new Date().toISOString() };
  });

  app.post('/api/guilds/me/boosts/:biomeId', async (req, reply) => {
    const player = await requireAuth(req, reply);
    const membership = (await db.select().from(schema.guildMembers).where(eq(schema.guildMembers.playerId, player.id)))[0];
    if (!membership || membership.role === 'member') throw new AppError('PERMISSION_DENIED', '没有开启区域增益的权限。');
    const biomeId = String((req.params as any).biomeId);
    const units = z.number().int().min(1).max(GUILD_CONFIG.boostMaxUnits).parse((req.body as any)?.units);
    const biome = (await db.select().from(schema.biomes).where(eq(schema.biomes.id, biomeId)))[0];
    if (!biome) throw new AppError('BIOME_NOT_FOUND', '地图不存在。');
    const cost = units * GUILD_CONFIG.boostUnitCost;
    const guild = (await db.select().from(schema.guilds).where(eq(schema.guilds.id, membership.guildId)))[0];
    if (!guild || guild.treasuryGold < cost) throw new AppError('INSUFFICIENT_TREASURY', '公会金库金币不足。');
    const row = (await db.select().from(schema.guildBoosts).where(and(
      eq(schema.guildBoosts.guildId, membership.guildId), eq(schema.guildBoosts.type, biomeId),
    )))[0];
    const now = Date.now();
    const endsAt = new Date(Math.max(now, row?.endsAt?.getTime() ?? 0) + units * GUILD_CONFIG.boostDurationMinutes * 60 * 1000);
    await db.transaction(async (tx) => {
      const [deducted] = await tx.update(schema.guilds)
        .set({ treasuryGold: sql`${schema.guilds.treasuryGold} - ${cost}` })
        .where(and(eq(schema.guilds.id, membership.guildId), sql`${schema.guilds.treasuryGold} >= ${cost}`))
        .returning();
      if (!deducted) throw new AppError('INSUFFICIENT_TREASURY', '公会金库金币不足。');
      const existingBoost = (await tx.select().from(schema.guildBoosts).where(and(
        eq(schema.guildBoosts.guildId, membership.guildId),
        eq(schema.guildBoosts.type, biomeId),
      )))[0];
      if (existingBoost) {
        await tx.update(schema.guildBoosts)
          .set({ isActive: true, startsAt: new Date(now), endsAt, purchasedUnits: (existingBoost.purchasedUnits ?? 0) + units })
          .where(eq(schema.guildBoosts.id, existingBoost.id));
      } else {
        await tx.insert(schema.guildBoosts).values({
          guildId: membership.guildId, type: biomeId, isActive: true, startsAt: new Date(now), endsAt, purchasedUnits: units,
        });
      }
      await logGuildActivity(tx, membership.guildId, 'boost_activated', { actorId: player.id, data: { units } });
      // Immediately sync running fishing run snapshots for guild members on this biome
      const memberRows = await tx.select({ playerId: schema.guildMembers.playerId }).from(schema.guildMembers).where(eq(schema.guildMembers.guildId, membership.guildId));
      const memberIds = memberRows.map((m) => m.playerId);
      if (memberIds.length > 0) {
        const runningRuns = await tx.select().from(schema.fishingRuns).where(and(
          inArray(schema.fishingRuns.playerId, memberIds),
          eq(schema.fishingRuns.status, 'running'),
          eq(schema.fishingRuns.biomeId, biomeId),
        ));
        for (const run of runningRuns) {
          const snap: any = { ...(run.snapshot ?? {}) };
          const prevEff = snap.effects && typeof snap.effects === 'object' ? snap.effects : {};
          const prevGuild = prevEff.guild && typeof prevEff.guild === 'object' ? prevEff.guild : {
            id: guild.id,
            name: guild.name,
            tag: guild.tag,
            taxRatePercent: guild.taxRatePercent,
            experienceBonusBasisPoints: 0,
            trophyStatBonus: 0,
            statBonus: { strength: 0, intelligence: 0, luck: 0, endurance: 0 },
          };
          snap.effects = {
            ...prevEff,
            guild: {
              ...prevGuild,
              biomeBoostExperienceBasisPoints: 5000,
              biomeBoostEndsAt: endsAt.toISOString(),
            },
          };
          await tx.update(schema.fishingRuns).set({ snapshot: snap }).where(eq(schema.fishingRuns.id, run.id));
        }
      }
    });
    const startsAtIso = new Date(now).toISOString();
    const endsAtIso = endsAt.toISOString();
    return {
      success: true,
      action: 'activated',
      boost: {
        biomeId,
        isActive: true,
        experienceBonusBasisPoints: 5000,
        startsAt: startsAtIso,
        endsAt: endsAtIso,
      },
      endsAt: endsAtIso,
      serverTime: new Date().toISOString(),
    };
  });

  app.post('/api/guilds/me/totems/:totemId/upgrade', async (req, reply) => {
    const player = await requireAuth(req, reply);
    const totemKey = String((req.params as any).totemId);
    const membership = (await db.select().from(schema.guildMembers).where(eq(schema.guildMembers.playerId, player.id)))[0];
    if (!membership || membership.role === 'member') throw new AppError('PERMISSION_DENIED', '没有升级图腾的权限。');
    const requiredTypes = ['strength', 'luck', 'experience', 'members', 'treasure'];
    const existingTotems = await db.select().from(schema.guildTotems).where(eq(schema.guildTotems.guildId, membership.guildId));
    const existingTypes = new Set(existingTotems.map((t) => t.type));
    for (const type of requiredTypes) {
      if (!existingTypes.has(type)) {
        await db.insert(schema.guildTotems).values({ guildId: membership.guildId, type, level: 0 });
      }
    }
    const [allTotems, guild] = await Promise.all([
      db.select().from(schema.guildTotems).where(eq(schema.guildTotems.guildId, membership.guildId)),
      syncGuildLevel(membership.guildId),
    ]);
    const targetTotem = allTotems.find((t) => t.type === totemKey || t.id === totemKey);
    if (!targetTotem || !guild) throw new AppError('TOTEM_NOT_FOUND', '图腾不存在。');
    const maxLevel = totemMaxLevelFor(targetTotem.type);
    if (targetTotem.level >= maxLevel) throw new AppError('TOTEM_MAX_LEVEL', '图腾已满级。');
    const cost = levelUpCostFor(targetTotem.level);
    const currentPower = availablePowerForGuild(guild, allTotems);
    if (currentPower < cost) throw new AppError('INSUFFICIENT_GUILD_POWER', '公会力量不足。');
    const [updatedTotem] = await db.update(schema.guildTotems)
      .set({ level: targetTotem.level + 1, donatedGold: 0 })
      .where(eq(schema.guildTotems.id, targetTotem.id))
      .returning();
    const updatedTotems = allTotems.map((t) => (t.id === updatedTotem.id ? updatedTotem : t));
    return {
      success: true,
      totem: totemPublic(updatedTotem),
      availablePower: availablePowerForGuild(guild, updatedTotems),
      serverTime: new Date().toISOString(),
    };
  });

  // ============ PARTY BOATS ============
  async function buildCrowdfundingState(playerId: string) {
    const member = (await db.select().from(schema.partyBoatMembers).where(eq(schema.partyBoatMembers.playerId, playerId)))[0];
    const boat = member ? (await db.select().from(schema.partyBoats).where(eq(schema.partyBoats.id, member.boatId)))[0] : null;
    return {
      current: boat?.status === 'funding' ? await currentCrowdfunding(boat.id) : null,
      expansion: null,
      disbandVote: null,
      serverTime: new Date().toISOString(),
    };
  }

  async function buildPartyBoatOverview(playerId: string) {
    const [playerRows, defs, myBoat] = await Promise.all([
      db.select().from(schema.players).where(eq(schema.players.id, playerId)),
      db.select().from(schema.boatDefinitions).orderBy(schema.boatDefinitions.orderIndex),
      db.select().from(schema.partyBoatMembers).innerJoin(schema.partyBoats, eq(schema.partyBoatMembers.boatId, schema.partyBoats.id)).where(eq(schema.partyBoatMembers.playerId, playerId)),
    ]);
    const player = playerRows[0];
    const boat = myBoat[0]?.party_boats ?? null;
    let myBoatOut = null;
    if (boat) {
      const members = await db.select().from(schema.partyBoatMembers).where(eq(schema.partyBoatMembers.boatId, boat.id));
      const def = defs.find((d) => d.id === boat.boatDefinitionId);
      myBoatOut = {
        id: boat.id,
        name: boat.name,
        boatDefinitionId: boat.boatDefinitionId,
        boatName: def?.name ?? '',
        capacity: def?.capacity ?? 3,
        status: boat.status,
        visibility: boat.visibility,
        joinCode: boat.joinCode,
        biomeId: boat.biomeId,
        role: myBoat[0].party_boat_members.role,
        memberCount: members.length,
        rentalEndsAt: boat.rentalEndsAt?.toISOString() ?? null,
        maintenanceDueAt: boat.maintenanceDueAt?.toISOString() ?? null,
        isPermanent: boat.isPermanent,
      };
    }
    return {
      catalog: defs.map((d) => ({
        id: d.id, name: d.name, capacity: d.capacity,
        hourlyRentalGold: d.hourlyRentGold, dailyRentalGold: d.dailyRentGold,
        purchaseGold: d.permanentPriceGold, maintenanceGold: d.maintenanceFourteenDayGold,
        maximumPartyBonusBasisPoints: d.crewExperienceBonusBasisPoints,
        imagePath: d.imagePath || '/party-boats/reedwake-dinghy.webp',
      })),
      gold: Number(player?.gold ?? 0),
      relics: Number(player?.relics ?? 0),
      fragments: Number(player?.fragments ?? 0),
      crossBiomeXpCatalog: CROSS_BIOME_XP_TIERS,
      nextRenameRelicCost: null,
      ownership: myBoatOut ? {
        id: myBoatOut.id,
        name: myBoatOut.name,
        boatDefinitionId: myBoatOut.boatDefinitionId,
        boatName: myBoatOut.boatName,
        capacity: myBoatOut.capacity,
        status: myBoatOut.status,
        visibility: myBoatOut.visibility,
        joinCode: myBoatOut.joinCode,
        biomeId: myBoatOut.biomeId,
        rentalEndsAt: myBoatOut.rentalEndsAt,
        maintenanceDueAt: myBoatOut.maintenanceDueAt,
        isPermanent: myBoatOut.isPermanent,
        treasuryGold: boat?.treasuryGold ?? 0,
        treasuryRelics: boat?.treasuryRelics ?? 0,
        treasuryFragments: boat?.treasuryFragments ?? 0,
        crossBiomeXpEndsAt: boat?.crossBiomeXpEndsAt?.toISOString() ?? null,
        isCrossBiomeXpActive: !!(boat?.crossBiomeXpEndsAt && boat.crossBiomeXpEndsAt > new Date()),
        recycleGold: Math.floor((defs.find((item) => item.id === myBoatOut.boatDefinitionId)?.permanentPriceGold ?? 0) * 0.5),
      } : null,
      party: {
        isInParty: !!myBoatOut,
        role: myBoatOut?.role ?? null,
        canChangeBoatBiome: myBoatOut?.role === 'captain' || myBoatOut?.role === 'helm',
        status: myBoatOut ? 'active' : null,
        source: myBoatOut ? (myBoatOut.isPermanent ? 'owned' : 'rented') : null,
        boatDefinitionId: myBoatOut?.boatDefinitionId ?? null,
        boatName: myBoatOut?.boatName ?? null,
        visibility: myBoatOut?.visibility ?? null,
        boatBiomeId: myBoatOut?.biomeId ?? null,
        crossBiomeXpEndsAt: boat?.crossBiomeXpEndsAt?.toISOString() ?? null,
        isCrossBiomeXpActive: !!(boat?.crossBiomeXpEndsAt && boat.crossBiomeXpEndsAt > new Date()),
        rentalEndsAt: myBoatOut?.rentalEndsAt ?? null,
        maintenanceDueAt: myBoatOut?.maintenanceDueAt ?? null,
        rosterVersion: null,
        biomeVersion: null,
        identityVersion: null,
      },
      crew: boat ? await buildCrewSnapshot(boat, defs, playerId) : null,
      serverTime: new Date().toISOString(),
    };
  }

  app.get('/api/party-boats/crowdfundings/current', async (req, reply) => {
    const player = await requireAuth(req, reply);
    return buildCrowdfundingState(player.id);
  });

  app.get('/api/party-boats/overview', async (req, reply) => {
    const player = await requireAuth(req, reply);
    return buildPartyBoatOverview(player.id);
  });

  app.post('/api/party-boats/rent', async (req, reply) => {
    const player = await requireAuth(req, reply);
    const body = z.object({ boatDefinitionId: z.string(), durationHours: z.number().int().min(1).max(720).optional(), billingUnit: z.enum(['hour', 'day']).optional().default('hour'), quantity: z.number().int().min(1).max(30).optional().default(1), maxGoldCost: z.number().int().positive().optional() }).parse(req.body as any);
    const def = (await db.select().from(schema.boatDefinitions).where(eq(schema.boatDefinitions.id, body.boatDefinitionId)))[0];
    if (!def) throw new AppError('BOAT_NOT_FOUND', '船只不存在。');
    const durationHours = body.durationHours ?? (body.billingUnit === 'day' ? body.quantity * 24 : body.quantity);
    const cost = body.billingUnit === 'day' ? def.dailyRentGold * body.quantity : def.hourlyRentGold * body.quantity;
    if (body.maxGoldCost !== undefined && cost > body.maxGoldCost) throw new AppError('PRICE_CHANGED', '租金价格已经变化，请重新确认。');
    if (player.gold < cost) throw new AppError('INSUFFICIENT_GOLD', '金币不足。');
    const member = await db.select().from(schema.partyBoatMembers).where(eq(schema.partyBoatMembers.playerId, player.id));
    if (member.length) throw new AppError('ALREADY_IN_PARTY', '你已在船队中。');

    const boat = (await db.insert(schema.partyBoats).values({
      captainId: player.id,
      name: `${player.nickname}的船`,
      boatDefinitionId: body.boatDefinitionId,
      joinCode: genCode(),
      rentalEndsAt: new Date(Date.now() + durationHours * 3600 * 1000),
      maintenanceDueAt: new Date(Date.now() + 14 * 24 * 3600 * 1000),
      upkeepPaidAt: new Date(),
    }).returning())[0];
    await db.transaction(async (tx) => {
      // 安全修复：事务内原子扣款，防止并发请求把金币扣成负数
      const [debited] = await tx.update(schema.players)
        .set({ gold: sql`${schema.players.gold} - ${cost}` })
        .where(and(eq(schema.players.id, player.id), sql`${schema.players.gold} >= ${cost}`))
        .returning({ id: schema.players.id });
      if (!debited) throw new AppError('INSUFFICIENT_GOLD', '金币不足。');
      await tx.insert(schema.partyBoatMembers).values({ boatId: boat.id, playerId: player.id, role: 'captain' });
    });
    return buildPartyBoatOverview(player.id);
  });

  app.post('/api/party-boats/launch', async (req, reply) => {
    const player = await requireAuth(req, reply);
    const body = z.object({ boatDefinitionId: z.string() }).parse(req.body as any);
    const def = (await db.select().from(schema.boatDefinitions).where(eq(schema.boatDefinitions.id, body.boatDefinitionId)))[0];
    if (!def) throw new AppError('BOAT_NOT_FOUND', '船只不存在。');
    if (player.gold < def.permanentPriceGold) throw new AppError('INSUFFICIENT_GOLD', '金币不足。');
    const member = await db.select().from(schema.partyBoatMembers).where(eq(schema.partyBoatMembers.playerId, player.id));
    if (member.length) throw new AppError('ALREADY_IN_PARTY', '你已在船队中。');
    const boat = (await db.insert(schema.partyBoats).values({
      captainId: player.id,
      name: `${player.nickname}的船`,
      boatDefinitionId: body.boatDefinitionId,
      joinCode: genCode(),
      isPermanent: true,
      maintenanceDueAt: new Date(Date.now() + 14 * 24 * 3600 * 1000),
      upkeepPaidAt: new Date(),
    }).returning())[0];
    await db.transaction(async (tx) => {
      // 安全修复：事务内原子扣款，防止并发请求把金币扣成负数
      const [debited] = await tx.update(schema.players)
        .set({ gold: sql`${schema.players.gold} - ${def.permanentPriceGold}` })
        .where(and(eq(schema.players.id, player.id), sql`${schema.players.gold} >= ${def.permanentPriceGold}`))
        .returning({ id: schema.players.id });
      if (!debited) throw new AppError('INSUFFICIENT_GOLD', '金币不足。');
      await tx.insert(schema.partyBoatMembers).values({ boatId: boat.id, playerId: player.id, role: 'captain' });
    });
    return buildPartyBoatOverview(player.id);
  });

  app.post('/api/party-boats/purchase', async (req, reply) => {
    const player = await requireAuth(req, reply);
    const body = z.object({ boatDefinitionId: z.string(), maxGoldCost: z.number().int().positive().optional() }).parse(req.body as any);
    const def = (await db.select().from(schema.boatDefinitions).where(eq(schema.boatDefinitions.id, body.boatDefinitionId)))[0];
    if (!def) throw new AppError('BOAT_NOT_FOUND', '船只不存在。');
    if (body.maxGoldCost !== undefined && def.permanentPriceGold > body.maxGoldCost) throw new AppError('PRICE_CHANGED', '船价已经变化，请重新确认。');
    if (player.gold < def.permanentPriceGold) throw new AppError('INSUFFICIENT_GOLD', '金币不足。');
    const member = await db.select().from(schema.partyBoatMembers).where(eq(schema.partyBoatMembers.playerId, player.id));
    if (member.length) throw new AppError('ALREADY_IN_PARTY', '你已在船队中。');
    const boat = (await db.insert(schema.partyBoats).values({
      captainId: player.id, name: `${player.nickname}的船`, boatDefinitionId: def.id,
      joinCode: genCode(), isPermanent: true, visibility: 'public',
      maintenanceDueAt: new Date(Date.now() + 14 * 24 * 3600 * 1000), upkeepPaidAt: new Date(),
    }).returning())[0];
    await db.transaction(async (tx) => {
      // 安全修复：事务内原子扣款，防止并发请求把金币扣成负数
      const [debited] = await tx.update(schema.players)
        .set({ gold: sql`${schema.players.gold} - ${def.permanentPriceGold}` })
        .where(and(eq(schema.players.id, player.id), sql`${schema.players.gold} >= ${def.permanentPriceGold}`))
        .returning({ id: schema.players.id });
      if (!debited) throw new AppError('INSUFFICIENT_GOLD', '金币不足。');
      await tx.insert(schema.partyBoatMembers).values({ boatId: boat.id, playerId: player.id, role: 'captain' });
    });
    return buildPartyBoatOverview(player.id);
  });

  app.post('/api/party-boats/recycle', async (req, reply) => {
    const player = await requireAuth(req, reply);
    const member = (await db.select().from(schema.partyBoatMembers).where(eq(schema.partyBoatMembers.playerId, player.id)))[0];
    if (!member || member.role !== 'captain') throw new AppError('NOT_CAPTAIN', '只有船长可以回收船只。');
    const boat = (await db.select().from(schema.partyBoats).where(eq(schema.partyBoats.id, member.boatId)))[0];
    // 安全修复：租用的船只不能回收变现，否则“低价租船→按永久价50%回收”可无限刷金币。
    if (!boat.isPermanent) throw new AppError('RENTAL_BOAT_NOT_RECYCLABLE', '租用的船只不能回收，请使用退租。');
    const def = (await db.select().from(schema.boatDefinitions).where(eq(schema.boatDefinitions.id, boat.boatDefinitionId)))[0];
    const refund = Math.floor((def?.permanentPriceGold ?? 0) * 0.5);
    await db.transaction(async (tx) => {
      await tx.update(schema.players).set({ gold: sql`${schema.players.gold} + ${refund}` }).where(eq(schema.players.id, player.id));
      await tx.delete(schema.partyBoats).where(eq(schema.partyBoats.id, boat.id));
    });
    return buildPartyBoatOverview(player.id);
  });

  app.post('/api/party-boats/visibility', async (req, reply) => {
    const player = await requireAuth(req, reply);
    const visibility = z.enum(['public', 'private']).parse((req.body as any)?.visibility);
    const member = (await db.select().from(schema.partyBoatMembers).where(eq(schema.partyBoatMembers.playerId, player.id)))[0];
    if (!member || member.role !== 'captain') throw new AppError('NOT_CAPTAIN', '只有船长可以修改可见性。');
    await db.update(schema.partyBoats).set({ visibility }).where(eq(schema.partyBoats.id, member.boatId));
    return buildPartyBoatOverview(player.id);
  });

  app.post('/api/party-boats/name', async (req, reply) => {
    const player = await requireAuth(req, reply);
    const name = z.string().trim().min(2).max(24).parse((req.body as any)?.name);
    const member = (await db.select().from(schema.partyBoatMembers).where(eq(schema.partyBoatMembers.playerId, player.id)))[0];
    if (!member || member.role !== 'captain') throw new AppError('NOT_CAPTAIN', '只有船长可以修改船名。');
    await db.update(schema.partyBoats).set({ name }).where(eq(schema.partyBoats.id, member.boatId));
    return buildPartyBoatOverview(player.id);
  });

  app.post('/api/party-boats/join-code/rotate', async (req, reply) => {
    const player = await requireAuth(req, reply);
    const member = (await db.select().from(schema.partyBoatMembers).where(eq(schema.partyBoatMembers.playerId, player.id)))[0];
    if (!member || member.role !== 'captain') throw new AppError('NOT_CAPTAIN', '只有船长可以轮换邀请码。');
    const joinCode = genCode();
    await db.update(schema.partyBoats).set({ joinCode }).where(eq(schema.partyBoats.id, member.boatId));
    return buildPartyBoatOverview(player.id);
  });

  app.post('/api/party-boats/rental/end', async (req, reply) => {
    const player = await requireAuth(req, reply);
    const member = (await db.select().from(schema.partyBoatMembers).where(eq(schema.partyBoatMembers.playerId, player.id)))[0];
    if (!member || member.role !== 'captain') throw new AppError('NOT_CAPTAIN', '只有船长可以退租。');
    await db.delete(schema.partyBoats).where(eq(schema.partyBoats.id, member.boatId));
    return buildPartyBoatOverview(player.id);
  });

  app.post('/api/party-boats/rental/buyout', async (req, reply) => {
    const player = await requireAuth(req, reply);
    const member = (await db.select().from(schema.partyBoatMembers).where(eq(schema.partyBoatMembers.playerId, player.id)))[0];
    if (!member || member.role !== 'captain') throw new AppError('NOT_CAPTAIN', '只有船长可以买断。');
    const boat = (await db.select().from(schema.partyBoats).where(eq(schema.partyBoats.id, member.boatId)))[0];
    const def = (await db.select().from(schema.boatDefinitions).where(eq(schema.boatDefinitions.id, boat.boatDefinitionId)))[0];
    const maxGoldCost = Number((req.body as any)?.maxGoldCost ?? def.permanentPriceGold);
    if (boat.treasuryGold < def.permanentPriceGold || def.permanentPriceGold > maxGoldCost) throw new AppError('INSUFFICIENT_TREASURY', '船队金库余额不足。');
    await db.update(schema.partyBoats).set({
      treasuryGold: sql`${schema.partyBoats.treasuryGold} - ${def.permanentPriceGold}`,
      isPermanent: true, rentalEndsAt: null,
      maintenanceDueAt: new Date(Date.now() + 14 * 24 * 3600 * 1000), upkeepPaidAt: new Date(),
    }).where(eq(schema.partyBoats.id, boat.id));
    return buildPartyBoatOverview(player.id);
  });

  app.post('/api/party-boats/current-biome', async (req, reply) => {
    const authPlayer = await requireAuth(req, reply);
    const biomeId = z.string().min(1).max(16).parse((req.body as any)?.biomeId);
    const biome = (await db.select().from(schema.biomes).where(eq(schema.biomes.id, biomeId)))[0];
    if (!biome) throw new AppError('BIOME_NOT_FOUND', '地图不存在。');

    const initialMember = (await db.select().from(schema.partyBoatMembers).where(eq(schema.partyBoatMembers.playerId, authPlayer.id)))[0];
    if (!initialMember) throw new AppError('NOT_IN_PARTY', '你当前不在任何船队中。');
    if (initialMember.role !== 'captain' && initialMember.role !== 'helm') {
      throw new AppError('FORBIDDEN', '只有船长或舵手可以切换船队地图。', 403);
    }

    const initialCrew = await db.select().from(schema.partyBoatMembers).where(eq(schema.partyBoatMembers.boatId, initialMember.boatId));
    const lockIds = [...new Set([authPlayer.id, ...initialCrew.map((m) => m.playerId)])];

    const txResult = await withPlayersLock(lockIds, async (tx) => {
      const member = (await tx.select().from(schema.partyBoatMembers).where(eq(schema.partyBoatMembers.playerId, authPlayer.id)))[0];
      if (!member) throw new AppError('NOT_IN_PARTY', '你当前不在任何船队中。');
      if (member.role !== 'captain' && member.role !== 'helm') {
        throw new AppError('FORBIDDEN', '只有船长或舵手可以切换船队地图。', 403);
      }

      const boat = (await tx.select().from(schema.partyBoats).where(eq(schema.partyBoats.id, member.boatId)))[0];
      if (!boat) throw new AppError('BOAT_NOT_FOUND', '船只不存在。');

      const operator = (await tx.select().from(schema.players).where(eq(schema.players.id, authPlayer.id)))[0];
      if (!operator) throw new AppError('PLAYER_NOT_FOUND', '玩家不存在。', 404);

      if (biomeId !== 'b_001') {
        const opUnlocked = (await tx.select().from(schema.playerBiomes).where(and(
          eq(schema.playerBiomes.playerId, authPlayer.id),
          eq(schema.playerBiomes.biomeId, biomeId),
        )))[0];
        if (!opUnlocked?.isUnlocked) throw new AppError('BIOME_LOCKED', '该地图尚未解锁。');
      }

      const previousBiomeId = operator.currentBiomeId;
      const previousBoatBiomeId = boat.biomeId;
      const crewRows = await tx.select().from(schema.partyBoatMembers).where(eq(schema.partyBoatMembers.boatId, boat.id));

      // Idempotent no-op if boat and all unlocked crew are already in biomeId
      const crewPlayers = await Promise.all(
        crewRows.map((m: any) => tx.select().from(schema.players).where(eq(schema.players.id, m.playerId)).then((r: any[]) => r[0])),
      );
      const memberResults: Array<{ playerId: string; result: 'moved' | 'biome_locked' | 'not_on_boat_biome' | 'guild_competition' | 'unchanged' }> = [];

      if (previousBoatBiomeId === biomeId && previousBiomeId === biomeId && crewPlayers.every((cp: any) => !cp || cp.currentBiomeId === biomeId)) {
        for (const m of crewRows) {
          memberResults.push({ playerId: m.playerId, result: 'unchanged' });
        }
        return {
          noOp: true,
          previousBiomeId,
          previousBoatBiomeId,
          movedCount: 0,
          skippedLockedCount: 0,
          skippedAwayCount: 0,
          skippedGuildCompetitionCount: 0,
          memberResults,
          crewPlayers,
          operatorUpdated: operator,
          operatorSettled: { results: [] as any[], mode: 'online' as const },
          settledPlayerIds: [] as string[],
        };
      }

      const activeGuildTournaments = await tx.select().from(schema.tournaments).where(and(
        eq(schema.tournaments.type, 'guild'),
        eq(schema.tournaments.status, 'active'),
      ));

      let movedCount = 0;
      let skippedLockedCount = 0;
      const skippedAwayCount = 0;
      let skippedGuildCompetitionCount = 0;
      let operatorUpdated = operator;
      let operatorSettled: { results: any[]; mode: 'online' | 'offline' } = { results: [], mode: 'online' };
      let operatorRun: any = null;
      const settledPlayerIds: string[] = [];

      for (const m of crewRows) {
        const cp = crewPlayers.find((p: any) => p?.id === m.playerId);
        if (!cp) continue;

        let isUnlocked = biomeId === 'b_001';
        if (!isUnlocked) {
          const pb = (await tx.select().from(schema.playerBiomes).where(and(
            eq(schema.playerBiomes.playerId, m.playerId),
            eq(schema.playerBiomes.biomeId, biomeId),
          )))[0];
          isUnlocked = Boolean(pb?.isUnlocked);
        }
        if (!isUnlocked) {
          skippedLockedCount += 1;
          memberResults.push({ playerId: m.playerId, result: 'biome_locked' });
          continue;
        }

        if (m.playerId !== authPlayer.id && activeGuildTournaments.length > 0 && cp.currentBiomeId !== biomeId) {
          const gm = (await tx.select().from(schema.guildMembers).where(eq(schema.guildMembers.playerId, m.playerId)))[0];
          if (gm) {
            let inGuildComp = false;
            for (const gt of activeGuildTournaments) {
              if (gt.biomeId !== cp.currentBiomeId) continue;
              const reg = (await tx.select().from(schema.tournamentRegistrations).where(and(
                eq(schema.tournamentRegistrations.tournamentId, gt.id),
                eq(schema.tournamentRegistrations.guildId, gm.guildId),
              )))[0];
              if (reg) {
                inGuildComp = true;
                break;
              }
            }
            if (inGuildComp) {
              skippedGuildCompetitionCount += 1;
              memberResults.push({ playerId: m.playerId, result: 'guild_competition' });
              continue;
            }
          }
        }

        const settled = await settleAllRunsTx(tx, m.playerId, 'party_biome_changed');
        if (settled.results.length > 0) settledPlayerIds.push(m.playerId);

        const [updatedMember] = await tx.update(schema.players)
          .set({ currentBiomeId: biomeId })
          .where(eq(schema.players.id, m.playerId))
          .returning();
        const startedRun = await startFishingRunTx(tx, m.playerId, 'online');

        if (cp.currentBiomeId !== biomeId || m.playerId === authPlayer.id) {
          movedCount += 1;
          memberResults.push({ playerId: m.playerId, result: 'moved' });
        } else {
          memberResults.push({ playerId: m.playerId, result: 'unchanged' });
        }
        if (m.playerId === authPlayer.id) {
          operatorUpdated = updatedMember ?? operatorUpdated;
          operatorSettled = settled;
          operatorRun = startedRun;
        }
      }

      await tx.update(schema.partyBoats)
        .set({ biomeId })
        .where(eq(schema.partyBoats.id, boat.id));

      return {
        noOp: false,
        previousBiomeId,
        previousBoatBiomeId,
        movedCount,
        skippedLockedCount,
        skippedAwayCount,
        skippedGuildCompetitionCount,
        memberResults,
        crewPlayers,
        operatorUpdated,
        operatorSettled,
        operatorRun,
        settledPlayerIds,
      };
    });

    for (const pid of txResult.settledPlayerIds) {
      syncAchievementProgress(pid).catch(() => {});
    }

    const cpMap = new Map<string, any>((txResult.crewPlayers ?? []).filter(Boolean).map((p: any) => [p.id, p]));
    const formattedMembers = (txResult.memberResults ?? []).map((mr: any) => {
      const p = cpMap.get(mr.playerId);
      return {
        identity: {
          publicId: p?.publicId ?? 0,
          nickname: p?.nickname ?? '未知玩家',
          guildTag: null,
          level: p?.level ?? 1,
          avatar: { id: p?.avatarId ?? 'moonfall-scout', name: p?.avatarId ?? 'moonfall-scout', imagePath: `/api/avatars/${p?.avatarId ?? 'moonfall-scout'}/image`, isActive: true },
          equippedTitle: null,
          nameStyle: { mode: p?.nameStyleMode ?? 'default', colors: p?.nameStyleColors ?? [], angle: p?.nameStyleAngle ?? undefined },
        },
        result: mr.result,
      };
    });

    const serverTime = new Date().toISOString();
    if (txResult.noOp) {
      return {
        previousBiomeId: txResult.previousBiomeId,
        currentBiomeId: biomeId,
        changed: false,
        previousBoatBiomeId: txResult.previousBoatBiomeId,
        currentBoatBiomeId: biomeId,
        movedCount: 0,
        skippedLockedCount: 0,
        skippedAwayCount: 0,
        skippedGuildCompetitionCount: 0,
        members: formattedMembers,
        serverTime,
      };
    }

    const operatorSession = await buildSession(txResult.operatorUpdated);
    const operatorSettlementOverride = txResult.operatorSettled.results.length > 0
      ? await summarizeSettlement(txResult.operatorSettled.results, txResult.operatorSettled.mode)
      : undefined;
    const operatorFishingState = await buildFishingState(authPlayer.id, (txResult as any).operatorRun ?? null, operatorSettlementOverride);

    return {
      previousBiomeId: txResult.previousBiomeId,
      currentBiomeId: biomeId,
      changed: txResult.previousBoatBiomeId !== biomeId || txResult.previousBiomeId !== biomeId,
      previousBoatBiomeId: txResult.previousBoatBiomeId,
      currentBoatBiomeId: biomeId,
      movedCount: txResult.movedCount,
      skippedLockedCount: txResult.skippedLockedCount,
      skippedAwayCount: txResult.skippedAwayCount,
      skippedGuildCompetitionCount: txResult.skippedGuildCompetitionCount,
      members: formattedMembers,
      operatorFishingAction: {
        ...operatorFishingState,
        player: operatorSession.player,
        publicIdentity: operatorSession.publicIdentity,
        serverTime: operatorSession.serverTime,
      },
      serverTime,
    };
  });

  app.get('/api/party-boats/public', async (req, reply) => {
    await requireAuth(req, reply);
    const q = (req.query ?? {}) as any;
    const limit = Math.min(50, Math.max(1, Number(q.limit ?? 20)));
    const now = new Date();
    const [boats, defs, memberRows, players, titleRows, guildRows, guildMemberRows] = await Promise.all([
      db.select().from(schema.partyBoats).where(and(eq(schema.partyBoats.visibility, 'public'), eq(schema.partyBoats.status, 'active'))),
      db.select().from(schema.boatDefinitions),
      db.select().from(schema.partyBoatMembers),
      db.select().from(schema.players),
      db.select().from(schema.titles),
      db.select().from(schema.guilds),
      db.select().from(schema.guildMembers),
    ]);
    const defMap = new Map(defs.map((d) => [d.id, d]));
    const playerMap = new Map(players.map((p) => [p.id, p]));
    const titleMap = new Map(titleRows.map((t) => [t.id, t]));
    const guildTagById = new Map(guildRows.map((g) => [g.id, g.tag]));
    const guildTagByPlayer = new Map(guildMemberRows.map((gm) => [gm.playerId, guildTagById.get(gm.guildId) ?? null]));
    const memberCountByBoat = new Map<string, number>();
    for (const m of memberRows) {
      memberCountByBoat.set(m.boatId, (memberCountByBoat.get(m.boatId) ?? 0) + 1);
    }

    const openBoats = boats
      .map((boat) => {
        const def = defMap.get(boat.boatDefinitionId);
        const capacity = def?.capacity ?? 3;
        const memberCount = memberCountByBoat.get(boat.id) ?? 0;
        if (!isPartyBoatJoinablePublic({
          visibility: boat.visibility,
          status: boat.status,
          isPermanent: boat.isPermanent,
          rentalEndsAt: boat.rentalEndsAt,
          maintenanceDueAt: boat.maintenanceDueAt,
          memberCount,
          capacity,
        }, now)) {
          return null;
        }
        const captain = playerMap.get(boat.captainId);
        const title = captain?.equippedTitleId ? titleMap.get(captain.equippedTitleId) : null;
        const maximumPartyBonusBasisPoints = def?.crewExperienceBonusBasisPoints ?? (Math.max(1, capacity - 1) * 500);
        return {
          id: boat.id,
          name: boat.name,
          boatDefinitionId: boat.boatDefinitionId,
          currentBiomeId: boat.biomeId,
          memberCount,
          capacity,
          maximumPartyBonusBasisPoints,
          source: boat.isPermanent ? 'owned' : 'rented',
          rentalEndsAt: boat.rentalEndsAt?.toISOString() ?? null,
          maintenanceDueAt: boat.maintenanceDueAt?.toISOString() ?? null,
          crossBiomeXpEndsAt: boat.crossBiomeXpEndsAt?.toISOString() ?? null,
          isCrossBiomeXpActive: !!(boat.crossBiomeXpEndsAt && boat.crossBiomeXpEndsAt > now),
          _createdAtMs: boat.createdAt.getTime(),
          captain: {
            publicId: captain?.publicId ?? 0,
            nickname: captain?.nickname ?? '未知船长',
            guildTag: captain ? (guildTagByPlayer.get(captain.id) ?? null) : null,
            level: captain?.level ?? 0,
            avatar: {
              id: captain?.avatarId ?? 'moonfall-scout',
              name: captain?.avatarId ?? 'moonfall-scout',
              imagePath: `/api/avatars/${captain?.avatarId ?? 'moonfall-scout'}/image`,
              isActive: true,
            },
            equippedTitle: title ? {
              id: title.id,
              name: title.name,
              imagePath: title.imagePath,
              description: title.description,
            } : null,
            nameStyle: {
              mode: captain?.nameStyleMode ?? 'default',
              colors: captain?.nameStyleColors ?? [],
              angle: captain?.nameStyleAngle ?? undefined,
            },
          },
        };
      })
      .filter((item): item is NonNullable<typeof item> => item !== null)
      .sort((a, b) =>
        b.maximumPartyBonusBasisPoints - a.maximumPartyBonusBasisPoints
        || b.memberCount - a.memberCount
        || b._createdAtMs - a._createdAtMs,
      )
      .map(({ _createdAtMs, ...rest }) => rest);

    const paged = paginateSlice(openBoats, q.cursor, limit);
    return { items: paged.items, nextCursor: paged.nextCursor, serverTime: now.toISOString() };
  });

  app.get('/api/party-boats/invitations', async (req, reply) => {
    const player = await requireAuth(req, reply);
    const rows = await db.select().from(schema.partyBoatInvitations).where(eq(schema.partyBoatInvitations.playerId, player.id));
    return { items: rows.map((row) => ({ id: row.id, status: 'pending', createdAt: row.createdAt.toISOString(), expiresAt: new Date(row.createdAt.getTime() + 86400_000).toISOString() })), nextCursor: null, serverTime: new Date().toISOString() };
  });

  app.get('/api/party-boats/player-search', async (req, reply) => {
    const player = await requireAuth(req, reply);
    const q = String((req.query as any)?.q ?? '').trim();
    if (q.length < 2) return { items: [], serverTime: new Date().toISOString() };
    const rows = await db.select().from(schema.players).where(sql`(${schema.players.nickname} ilike ${'%' + q + '%'} OR CAST(${schema.players.publicId} AS text) = ${q})`).limit(10);
    return { items: rows.filter((row) => row.id !== player.id).map((row) => ({ publicId: row.publicId, nickname: row.nickname, level: row.level, guildTag: null, avatar: { id: row.avatarId || 'moonfall-scout', name: row.avatarId || 'moonfall-scout', imagePath: `/api/avatars/${row.avatarId || 'moonfall-scout'}/image`, isActive: true }, equippedTitle: null, nameStyle: { mode: row.nameStyleMode, colors: row.nameStyleColors ?? [], angle: row.nameStyleAngle ?? undefined } })), serverTime: new Date().toISOString() };
  });

  app.post('/api/party-boats/invitations', async (req, reply) => {
    const player = await requireAuth(req, reply);
    const publicId = Number((req.body as any)?.playerPublicId);
    const invitee = (await db.select().from(schema.players).where(eq(schema.players.publicId, publicId)))[0];
    const member = (await db.select().from(schema.partyBoatMembers).where(eq(schema.partyBoatMembers.playerId, player.id)))[0];
    if (!invitee) throw new AppError('PLAYER_NOT_FOUND', '玩家不存在。');
    if (!member || member.role !== 'captain') throw new AppError('NOT_CAPTAIN', '只有船长可以邀请玩家。');
    const existing = await db.select().from(schema.partyBoatInvitations).where(and(eq(schema.partyBoatInvitations.boatId, member.boatId), eq(schema.partyBoatInvitations.playerId, invitee.id)));
    if (!existing.length) await db.insert(schema.partyBoatInvitations).values({ boatId: member.boatId, playerId: invitee.id });
    return buildPartyBoatOverview(player.id);
  });

  for (const action of ['accept', 'reject', 'cancel'] as const) {
    app.post(`/api/party-boats/invitations/:invitationId/${action}`, async (req, reply) => {
      const player = await requireAuth(req, reply);
      const id = String((req.params as any).invitationId);
      const invitation = (await db.select().from(schema.partyBoatInvitations).where(eq(schema.partyBoatInvitations.id, id)))[0];
      if (!invitation) throw new AppError('INVITATION_NOT_FOUND', '邀请不存在。');
      if (action === 'accept') {
        if (invitation.playerId !== player.id) throw new AppError('INVITATION_NOT_FOUND', '邀请不存在。');
        const existing = await db.select().from(schema.partyBoatMembers).where(eq(schema.partyBoatMembers.playerId, player.id));
        if (existing.length) throw new AppError('ALREADY_IN_PARTY', '你已在船队中。');
        await db.transaction(async (tx) => {
          await tx.insert(schema.partyBoatMembers).values({ boatId: invitation.boatId, playerId: player.id, role: 'crew' });
          await tx.delete(schema.partyBoatInvitations).where(eq(schema.partyBoatInvitations.id, invitation.id));
        });
      } else {
        await db.delete(schema.partyBoatInvitations).where(eq(schema.partyBoatInvitations.id, invitation.id));
      }
      return buildPartyBoatOverview(player.id);
    });
  }

  app.get('/api/party-boats/crowdfundings/public', async (req, reply) => {
    await requireAuth(req, reply);
    return { items: [], nextCursor: null, serverTime: new Date().toISOString() };
  });

  app.post('/api/party-boats/crowdfundings/preview-code', async (req, reply) => {
    await requireAuth(req, reply);
    const code = String((req.body as any)?.code ?? '').trim();
    if (!code) throw new AppError('INVALID_CODE', '请输入合建邀请码。');
    throw new AppError('CROWDFUNDING_NOT_FOUND', '没有找到对应的合建项目。', 404);
  });

  app.post('/api/party-boats/crowdfundings/join-by-code', async (req, reply) => {
    await requireAuth(req, reply);
    throw new AppError('CROWDFUNDING_NOT_FOUND', '没有找到对应的合建项目。', 404);
  });

  app.post('/api/party-boats/crowdfundings', async (req, reply) => {
    const player = await requireAuth(req, reply);
    const body = z.object({ boatDefinitionId: z.string(), visibility: z.enum(['public', 'private']).default('public'), maxGoldCost: z.number().int().positive().optional() }).parse(req.body as any);
    const def = (await db.select().from(schema.boatDefinitions).where(eq(schema.boatDefinitions.id, body.boatDefinitionId)))[0];
    if (!def) throw new AppError('BOAT_NOT_FOUND', '船只不存在。');
    const member = (await db.select().from(schema.partyBoatMembers).where(eq(schema.partyBoatMembers.playerId, player.id)))[0];
    if (member) throw new AppError('ALREADY_IN_PARTY', '你已在船队中。');
    const participantGold = Math.ceil(def.permanentPriceGold / Math.max(2, def.capacity));
    if (body.maxGoldCost !== undefined && participantGold > body.maxGoldCost) throw new AppError('PRICE_CHANGED', '合建价格已经变化，请重新确认。');
    if (player.gold < participantGold) throw new AppError('INSUFFICIENT_GOLD', '金币不足。');
    const boat = (await db.insert(schema.partyBoats).values({
      captainId: player.id, name: `${player.nickname}的合建船`, boatDefinitionId: def.id, status: 'funding', visibility: body.visibility,
      joinCode: genCode(), crowdfundingGold: participantGold, crowdfundingTarget: def.permanentPriceGold,
    }).returning())[0];
    await db.transaction(async (tx) => {
      // 安全修复：事务内原子扣款，防止并发发起合建把金币扣成负数
      const [debited] = await tx.update(schema.players)
        .set({ gold: sql`${schema.players.gold} - ${participantGold}` })
        .where(and(eq(schema.players.id, player.id), sql`${schema.players.gold} >= ${participantGold}`))
        .returning({ id: schema.players.id });
      if (!debited) throw new AppError('INSUFFICIENT_GOLD', '金币不足。');
      await tx.insert(schema.partyBoatMembers).values({ boatId: boat.id, playerId: player.id, role: 'captain' });
      await tx.insert(schema.partyBoatCrowdfundingContributions).values({ boatId: boat.id, playerId: player.id, gold: participantGold });
    });
    return { overview: await buildPartyBoatOverview(player.id), crowdfunding: await buildCrowdfundingState(player.id) };
  });

  app.post('/api/party-boats/crowdfundings/current/cancel', async (req, reply) => {
    const player = await requireAuth(req, reply);
    const member = (await db.select().from(schema.partyBoatMembers).where(eq(schema.partyBoatMembers.playerId, player.id)))[0];
    if (!member || member.role !== 'captain') throw new AppError('NOT_CAPTAIN', '只有船长可以取消合建。');
    const boat = (await db.select().from(schema.partyBoats).where(eq(schema.partyBoats.id, member.boatId)))[0];
    if (!boat || boat.status !== 'funding') throw new AppError('CROWDFUNDING_NOT_FOUND', '当前没有进行中的合建。');
    const contributions = await db.select().from(schema.partyBoatCrowdfundingContributions).where(eq(schema.partyBoatCrowdfundingContributions.boatId, boat.id));
    await db.transaction(async (tx) => {
      for (const contribution of contributions) {
        await tx.update(schema.players).set({ gold: sql`${schema.players.gold} + ${contribution.gold}` }).where(eq(schema.players.id, contribution.playerId));
      }
      await tx.delete(schema.partyBoats).where(eq(schema.partyBoats.id, boat.id));
    });
    return { overview: await buildPartyBoatOverview(player.id), crowdfunding: await buildCrowdfundingState(player.id) };
  });

  app.post('/api/party-boats/crowdfundings/current/disband-vote', async (req, reply) => {
    const player = await requireAuth(req, reply);
    return { overview: await buildPartyBoatOverview(player.id), crowdfunding: await buildCrowdfundingState(player.id) };
  });
  app.post('/api/party-boats/crowdfundings/current/upgrade', async (req, reply) => {
    const player = await requireAuth(req, reply);
    return { overview: await buildPartyBoatOverview(player.id), crowdfunding: await buildCrowdfundingState(player.id) };
  });

  app.post('/api/party-boats/crowdfundings/:crowdfundingId/join', async (req, reply) => {
    const player = await requireAuth(req, reply);
    const boat = (await db.select().from(schema.partyBoats).where(eq(schema.partyBoats.id, String((req.params as any).crowdfundingId))))[0];
    if (!boat || boat.status !== 'funding') throw new AppError('CROWDFUNDING_NOT_FOUND', '合建项目不存在。');
    const def = (await db.select().from(schema.boatDefinitions).where(eq(schema.boatDefinitions.id, boat.boatDefinitionId)))[0];
    const participantGold = Math.ceil(Number(boat.crowdfundingTarget) / Math.max(2, def?.capacity ?? 3));
    if (Number((req.body as any)?.maxGoldCost ?? participantGold) < participantGold) throw new AppError('PRICE_CHANGED', '合建价格已经变化。');
    if (player.gold < participantGold) throw new AppError('INSUFFICIENT_GOLD', '金币不足。');
    const existing = (await db.select().from(schema.partyBoatMembers).where(eq(schema.partyBoatMembers.playerId, player.id)))[0];
    if (existing) throw new AppError('ALREADY_IN_PARTY', '你已在船队中。');
    await db.transaction(async (tx) => {
      // 安全修复：事务内原子扣款，防止并发参与合建把金币扣成负数
      const [debited] = await tx.update(schema.players)
        .set({ gold: sql`${schema.players.gold} - ${participantGold}` })
        .where(and(eq(schema.players.id, player.id), sql`${schema.players.gold} >= ${participantGold}`))
        .returning({ id: schema.players.id });
      if (!debited) throw new AppError('INSUFFICIENT_GOLD', '金币不足。');
      await tx.update(schema.partyBoats).set({ crowdfundingGold: sql`${schema.partyBoats.crowdfundingGold} + ${participantGold}` }).where(eq(schema.partyBoats.id, boat.id));
      await tx.insert(schema.partyBoatMembers).values({ boatId: boat.id, playerId: player.id, role: 'crew' });
      await tx.insert(schema.partyBoatCrowdfundingContributions).values({ boatId: boat.id, playerId: player.id, gold: participantGold });
    });
    const count = (await db.select().from(schema.partyBoatMembers).where(eq(schema.partyBoatMembers.boatId, boat.id))).length;
    if (count >= (def?.capacity ?? 3)) await db.update(schema.partyBoats).set({ status: 'active', isPermanent: true, maintenanceDueAt: new Date(Date.now() + 14 * 86400_000) }).where(eq(schema.partyBoats.id, boat.id));
    return { overview: await buildPartyBoatOverview(player.id), crowdfunding: await buildCrowdfundingState(player.id) };
  });

  app.post('/api/party-boats/public/:boatId/join', async (req, reply) => {
    const player = await requireAuth(req, reply);
    const boat = (await db.select().from(schema.partyBoats).where(eq(schema.partyBoats.id, String((req.params as any).boatId))))[0];
    if (!boat || boat.visibility !== 'public' || boat.status !== 'active') throw new AppError('BOAT_NOT_FOUND', '公开船只不存在。');
    const nowJoin = new Date();
    const boatExpired = boat.isPermanent
      ? (!!boat.maintenanceDueAt && boat.maintenanceDueAt <= nowJoin)
      : (!!boat.rentalEndsAt && boat.rentalEndsAt <= nowJoin);
    if (boatExpired) throw new AppError('BOAT_INACTIVE', '该船只已到期或待保养，暂不可加入。');
    const existingSelf = await db.select().from(schema.partyBoatMembers).where(eq(schema.partyBoatMembers.playerId, player.id));
    if (existingSelf.length) throw new AppError('ALREADY_IN_PARTY', '你已在船队中。');
    const [defRows, currentMembers] = await Promise.all([
      db.select().from(schema.boatDefinitions).where(eq(schema.boatDefinitions.id, boat.boatDefinitionId)),
      db.select().from(schema.partyBoatMembers).where(eq(schema.partyBoatMembers.boatId, boat.id)),
    ]);
    const cap = defRows[0]?.capacity ?? 3;
    if (currentMembers.length >= cap) throw new AppError('BOAT_FULL', '该船只人数已满。');
    await db.insert(schema.partyBoatMembers).values({ boatId: boat.id, playerId: player.id, role: 'crew' }).onConflictDoNothing();
    return buildPartyBoatOverview(player.id);
  });

  const updatePartyRoleHandler = async (req: any, reply: any) => {
    const player = await requireAuth(req, reply);
    const captain = (await db.select().from(schema.partyBoatMembers).where(eq(schema.partyBoatMembers.playerId, player.id)))[0];
    if (!captain || captain.role !== 'captain') throw new AppError('NOT_CAPTAIN', '只有船长可以调整身份。');
    const target = (await db.select().from(schema.players).where(eq(schema.players.publicId, Number((req.params as any).publicId))))[0];
    const role = z.enum(['crew', 'helmsman']).parse((req.body as any)?.role);
    if (!target) throw new AppError('PLAYER_NOT_FOUND', '玩家不存在。');
    await db.update(schema.partyBoatMembers).set({ role: role === 'helmsman' ? 'helm' : 'crew' }).where(and(eq(schema.partyBoatMembers.boatId, captain.boatId), eq(schema.partyBoatMembers.playerId, target.id)));
    return buildPartyBoatOverview(player.id);
  };
  app.patch('/api/party-boats/members/:publicId/role', updatePartyRoleHandler);
  app.post('/api/party-boats/members/:publicId/role', updatePartyRoleHandler);

  app.post('/api/party-boats/members/:publicId/captain', async (req, reply) => {
    const player = await requireAuth(req, reply);
    const captain = (await db.select().from(schema.partyBoatMembers).where(eq(schema.partyBoatMembers.playerId, player.id)))[0];
    if (!captain || captain.role !== 'captain') throw new AppError('NOT_CAPTAIN', '只有船长可以转让。');
    const target = (await db.select().from(schema.players).where(eq(schema.players.publicId, Number((req.params as any).publicId))))[0];
    if (!target) throw new AppError('PLAYER_NOT_FOUND', '玩家不存在。');
    if (target.id === player.id) throw new AppError('INVALID_TARGET', '不能将船长转让给自己。');
    const targetMember = (await db.select().from(schema.partyBoatMembers).where(and(eq(schema.partyBoatMembers.boatId, captain.boatId), eq(schema.partyBoatMembers.playerId, target.id))))[0];
    if (!targetMember) throw new AppError('MEMBER_NOT_FOUND', '目标玩家不在当前船队中。');
    await db.transaction(async (tx) => {
      await tx.update(schema.partyBoatMembers).set({ role: 'crew' }).where(and(eq(schema.partyBoatMembers.boatId, captain.boatId), eq(schema.partyBoatMembers.playerId, player.id)));
      await tx.update(schema.partyBoatMembers).set({ role: 'captain' }).where(and(eq(schema.partyBoatMembers.boatId, captain.boatId), eq(schema.partyBoatMembers.playerId, target.id)));
      await tx.update(schema.partyBoats).set({ captainId: target.id }).where(eq(schema.partyBoats.id, captain.boatId));
    });
    return buildPartyBoatOverview(player.id);
  });

  app.post('/api/party-boats/members/:publicId/remove', async (req, reply) => {
    const player = await requireAuth(req, reply);
    const captain = (await db.select().from(schema.partyBoatMembers).where(eq(schema.partyBoatMembers.playerId, player.id)))[0];
    if (!captain || captain.role !== 'captain') throw new AppError('NOT_CAPTAIN', '只有船长可以移除成员。');
    const target = (await db.select().from(schema.players).where(eq(schema.players.publicId, Number((req.params as any).publicId))))[0];
    if (!target) throw new AppError('PLAYER_NOT_FOUND', '玩家不存在。');
    await db.delete(schema.partyBoatMembers).where(and(eq(schema.partyBoatMembers.boatId, captain.boatId), eq(schema.partyBoatMembers.playerId, target.id)));
    return buildPartyBoatOverview(player.id);
  });

  app.delete('/api/party-boats/members/:publicId', async (req, reply) => {
    const player = await requireAuth(req, reply);
    const captain = (await db.select().from(schema.partyBoatMembers).where(eq(schema.partyBoatMembers.playerId, player.id)))[0];
    if (!captain || captain.role !== 'captain') throw new AppError('NOT_CAPTAIN', '只有船长可以移除成员。');
    const target = (await db.select().from(schema.players).where(eq(schema.players.publicId, Number((req.params as any).publicId))))[0];
    if (!target) throw new AppError('PLAYER_NOT_FOUND', '玩家不存在。');
    await db.delete(schema.partyBoatMembers).where(and(eq(schema.partyBoatMembers.boatId, captain.boatId), eq(schema.partyBoatMembers.playerId, target.id)));
    return buildPartyBoatOverview(player.id);
  });

  app.get('/api/party-boats/treasury', async (req, reply) => {
    const player = await requireAuth(req, reply);
    const member = (await db.select().from(schema.partyBoatMembers).where(eq(schema.partyBoatMembers.playerId, player.id)))[0];
    const boat = member ? (await db.select().from(schema.partyBoats).where(eq(schema.partyBoats.id, member.boatId)))[0] : null;
    if (!boat) throw new AppError('NOT_IN_PARTY', '你不在船队中。');
    const [members, players, logs] = await Promise.all([
      db.select().from(schema.partyBoatMembers).where(eq(schema.partyBoatMembers.boatId, boat.id)),
      db.select().from(schema.players),
      db.select().from(schema.partyBoatTreasuryLogs)
        .where(eq(schema.partyBoatTreasuryLogs.boatId, boat.id))
        .orderBy(desc(schema.partyBoatTreasuryLogs.createdAt))
        .limit(200),
    ]);
    const playerMap = new Map(players.map((item) => [item.id, item]));
    const toIdentity = (row: typeof schema.players.$inferSelect | undefined) => ({
      publicId: row?.publicId ?? 0,
      nickname: row?.nickname ?? '未知玩家',
      guildTag: null,
      level: row?.level ?? 0,
      avatar: { id: row?.avatarId ?? 'moonfall-scout', name: row?.avatarId ?? 'moonfall-scout', imagePath: `/api/avatars/${row?.avatarId ?? 'moonfall-scout'}/image`, isActive: true },
      equippedTitle: null,
      nameStyle: { mode: row?.nameStyleMode ?? 'default', colors: row?.nameStyleColors ?? [], angle: row?.nameStyleAngle ?? undefined },
    });

    const contribAgg = new Map<string, {
      donatedGold: number;
      donatedRelics: number;
      donatedFragments: number;
      donationCount: number;
      lastDonatedAt: Date | null;
    }>();
    let totalDonatedGold = 0;
    let totalDonatedRelics = 0;
    let totalDonatedFragments = 0;
    for (const log of logs) {
      if (log.entryType !== 'deposit' || log.amount <= 0) continue;
      const cur = contribAgg.get(log.actorPlayerId) ?? {
        donatedGold: 0,
        donatedRelics: 0,
        donatedFragments: 0,
        donationCount: 0,
        lastDonatedAt: null,
      };
      if (log.currency === 'relic') {
        cur.donatedRelics += Number(log.amount);
        totalDonatedRelics += Number(log.amount);
      } else if (log.currency === 'fragment') {
        cur.donatedFragments += Number(log.amount);
        totalDonatedFragments += Number(log.amount);
      } else {
        cur.donatedGold += Number(log.amount);
        totalDonatedGold += Number(log.amount);
      }
      cur.donationCount += 1;
      if (!cur.lastDonatedAt || log.createdAt > cur.lastDonatedAt) {
        cur.lastDonatedAt = log.createdAt;
      }
      contribAgg.set(log.actorPlayerId, cur);
    }

    const contributorIds = new Set([...members.map((m) => m.playerId), ...contribAgg.keys()]);
    const contributors = [...contributorIds].map((pid) => {
      const row = playerMap.get(pid);
      const agg = contribAgg.get(pid);
      return {
        identity: toIdentity(row),
        donatedGold: agg?.donatedGold ?? 0,
        donatedRelics: agg?.donatedRelics ?? 0,
        donatedFragments: agg?.donatedFragments ?? 0,
        donationCount: agg?.donationCount ?? 0,
        lastDonatedAt: agg?.lastDonatedAt?.toISOString() ?? null,
      };
    });

    const formattedItems = logs.slice(0, 50).map((log) => ({
      id: log.id,
      type: log.entryType,
      currency: log.currency,
      amount: Number(log.amount),
      goldAmount: Number(log.amount),
      balanceAfter: Number(log.balanceAfter),
      detail: log.detail ?? {},
      actor: toIdentity(playerMap.get(log.actorPlayerId)),
      createdAt: log.createdAt.toISOString(),
    }));

    return {
      targetId: boat.id,
      boatName: boat.name,
      treasuryGold: boat.treasuryGold,
      treasuryRelics: boat.treasuryRelics ?? 0,
      treasuryFragments: boat.treasuryFragments ?? 0,
      crossBiomeXpEndsAt: boat.crossBiomeXpEndsAt?.toISOString() ?? null,
      isCrossBiomeXpActive: !!(boat.crossBiomeXpEndsAt && boat.crossBiomeXpEndsAt > new Date()),
      totalDonatedGold,
      totalDonatedRelics,
      totalDonatedFragments,
      contributors,
      items: formattedItems,
      entries: formattedItems,
      nextCursor: null,
      serverTime: new Date().toISOString(),
    };
  });

  app.post('/api/party-boats/join-by-code', async (req, reply) => {
    const player = await requireAuth(req, reply);
    const code = String((req.body as any)?.code ?? '').toUpperCase();
    const boat = (await db.select().from(schema.partyBoats).where(and(eq(schema.partyBoats.joinCode, code), eq(schema.partyBoats.status, 'active'))))[0];
    if (!boat) throw new AppError('BOAT_NOT_FOUND', '邀请码无效。');
    const members = await db.select().from(schema.partyBoatMembers).where(eq(schema.partyBoatMembers.boatId, boat.id));
    const def = (await db.select().from(schema.boatDefinitions).where(eq(schema.boatDefinitions.id, boat.boatDefinitionId)))[0];
    if (members.length >= (def?.capacity ?? 3)) throw new AppError('BOAT_FULL', '船队已满员。');
    const existing = await db.select().from(schema.partyBoatMembers).where(eq(schema.partyBoatMembers.playerId, player.id));
    if (existing.length) throw new AppError('ALREADY_IN_PARTY', '你已在船队中。');
    await db.insert(schema.partyBoatMembers).values({ boatId: boat.id, playerId: player.id, role: 'crew' });
    return buildPartyBoatOverview(player.id);
  });

  app.post('/api/party-boats/leave', async (req, reply) => {
    const player = await requireAuth(req, reply);
    const member = (await db.select().from(schema.partyBoatMembers).where(eq(schema.partyBoatMembers.playerId, player.id)))[0];
    if (!member) throw new AppError('NOT_IN_PARTY', '你不在船队中。');
    if (member.role === 'captain') throw new AppError('CAPTAIN_LEAVE', '船长需先解散或转让。');
    await db.delete(schema.partyBoatMembers).where(eq(schema.partyBoatMembers.playerId, player.id));
    return buildPartyBoatOverview(player.id);
  });

  app.post('/api/party-boats/disband', async (req, reply) => {
    const player = await requireAuth(req, reply);
    const member = (await db.select().from(schema.partyBoatMembers).where(eq(schema.partyBoatMembers.playerId, player.id)))[0];
    if (!member || member.role !== 'captain') throw new AppError('NOT_CAPTAIN', '只有船长可以解散。');
    await db.delete(schema.partyBoats).where(eq(schema.partyBoats.id, member.boatId));
    return buildPartyBoatOverview(player.id);
  });

  app.post('/api/party-boats/upkeep', async (req, reply) => {
    const player = await requireAuth(req, reply);
    const member = (await db.select().from(schema.partyBoatMembers).where(eq(schema.partyBoatMembers.playerId, player.id)))[0];
    if (!member || member.role !== 'captain') throw new AppError('NOT_CAPTAIN', '只有船长可以支付保养。');
    const boat = (await db.select().from(schema.partyBoats).where(eq(schema.partyBoats.id, member.boatId)))[0];
    const def = (await db.select().from(schema.boatDefinitions).where(eq(schema.boatDefinitions.id, boat.boatDefinitionId)))[0];
    if (player.gold < def.maintenanceFourteenDayGold) throw new AppError('INSUFFICIENT_GOLD', '金币不足。');
    await db.transaction(async (tx) => {
      // 安全修复：事务内原子扣款，防止并发支付保养费把金币扣成负数
      const [debited] = await tx.update(schema.players)
        .set({ gold: sql`${schema.players.gold} - ${def.maintenanceFourteenDayGold}` })
        .where(and(eq(schema.players.id, player.id), sql`${schema.players.gold} >= ${def.maintenanceFourteenDayGold}`))
        .returning({ id: schema.players.id });
      if (!debited) throw new AppError('INSUFFICIENT_GOLD', '金币不足。');
      await tx.update(schema.partyBoats).set({ maintenanceDueAt: new Date(Date.now() + 14 * 24 * 3600 * 1000), upkeepPaidAt: new Date() }).where(eq(schema.partyBoats.id, boat.id));
    });
    return buildPartyBoatOverview(player.id);
  });

  app.post('/api/party-boats/rental/extend', async (req, reply) => {
    const player = await requireAuth(req, reply);
    const body = req.body as any;
    const billingUnit = body?.billingUnit === 'day' ? 'day' : 'hour';
    const quantity = Math.max(1, Number(body?.quantity ?? body?.hours ?? 24));
    const hours = billingUnit === 'day' ? quantity * 24 : quantity;
    const member = (await db.select().from(schema.partyBoatMembers).where(eq(schema.partyBoatMembers.playerId, player.id)))[0];
    if (!member || member.role !== 'captain') throw new AppError('NOT_CAPTAIN', '只有船长可以续租。');
    const boat = (await db.select().from(schema.partyBoats).where(eq(schema.partyBoats.id, member.boatId)))[0];
    const def = (await db.select().from(schema.boatDefinitions).where(eq(schema.boatDefinitions.id, boat.boatDefinitionId)))[0];
    const cost = billingUnit === 'day' ? def.dailyRentGold * quantity : def.hourlyRentGold * quantity;
    if (body?.maxGoldCost !== undefined && cost > Number(body.maxGoldCost)) throw new AppError('PRICE_CHANGED', '续租价格已经变化，请重新确认。');
    if (boat.treasuryGold < cost) throw new AppError('INSUFFICIENT_TREASURY', '船队金库余额不足。');
    await db.transaction(async (tx) => {
      await tx.update(schema.partyBoats).set({ treasuryGold: sql`${schema.partyBoats.treasuryGold} - ${cost}` }).where(eq(schema.partyBoats.id, boat.id));
      await tx.update(schema.partyBoats).set({
        rentalEndsAt: new Date(Math.max(Date.now(), boat.rentalEndsAt?.getTime() ?? Date.now()) + hours * 3600 * 1000),
      }).where(eq(schema.partyBoats.id, boat.id));
    });
    return buildPartyBoatOverview(player.id);
  });

  app.post('/api/party-boats/treasury/deposit', async (req, reply) => {
    const player = await requireAuth(req, reply);
    const rawBody = (req.body as any) ?? {};
    const currencyRaw = rawBody.currency ?? 'gold';
    const currency = currencyRaw === 'relic' || currencyRaw === 'fragment' || currencyRaw === 'gold' ? currencyRaw : null;
    if (!currency) throw new AppError('INVALID_CURRENCY', '不支持的捐献货币类型。');
    const amount = Math.floor(Number(rawBody.amount ?? rawBody.gold ?? 0));
    if (!Number.isSafeInteger(amount) || amount < 1) throw new AppError('INVALID_AMOUNT', '存入数量无效。');
    const member = (await db.select().from(schema.partyBoatMembers).where(eq(schema.partyBoatMembers.playerId, player.id)))[0];
    if (!member) throw new AppError('NOT_IN_PARTY', '你不在船队中。');
    await db.transaction(async (tx) => {
      let balanceAfter = 0;
      if (currency === 'relic') {
        const [debited] = await tx.update(schema.players)
          .set({ relics: sql`${schema.players.relics} - ${amount}` })
          .where(and(eq(schema.players.id, player.id), sql`${schema.players.relics} >= ${amount}`))
          .returning({ id: schema.players.id });
        if (!debited) throw new AppError('INSUFFICIENT_RELICS', '遗物不足。');
        const [boatRow] = await tx.update(schema.partyBoats)
          .set({ treasuryRelics: sql`${schema.partyBoats.treasuryRelics} + ${amount}` })
          .where(eq(schema.partyBoats.id, member.boatId))
          .returning({ bal: schema.partyBoats.treasuryRelics });
        balanceAfter = Number(boatRow?.bal ?? 0);
      } else if (currency === 'fragment') {
        const [debited] = await tx.update(schema.players)
          .set({ fragments: sql`${schema.players.fragments} - ${amount}` })
          .where(and(eq(schema.players.id, player.id), sql`${schema.players.fragments} >= ${amount}`))
          .returning({ id: schema.players.id });
        if (!debited) throw new AppError('INSUFFICIENT_FRAGMENTS', '奥秘碎片不足。');
        const [boatRow] = await tx.update(schema.partyBoats)
          .set({ treasuryFragments: sql`${schema.partyBoats.treasuryFragments} + ${amount}` })
          .where(eq(schema.partyBoats.id, member.boatId))
          .returning({ bal: schema.partyBoats.treasuryFragments });
        balanceAfter = Number(boatRow?.bal ?? 0);
      } else {
        const [debited] = await tx.update(schema.players)
          .set({ gold: sql`${schema.players.gold} - ${amount}` })
          .where(and(eq(schema.players.id, player.id), sql`${schema.players.gold} >= ${amount}`))
          .returning({ id: schema.players.id });
        if (!debited) throw new AppError('INSUFFICIENT_GOLD', '金币不足。');
        const [boatRow] = await tx.update(schema.partyBoats)
          .set({ treasuryGold: sql`${schema.partyBoats.treasuryGold} + ${amount}` })
          .where(eq(schema.partyBoats.id, member.boatId))
          .returning({ bal: schema.partyBoats.treasuryGold });
        balanceAfter = Number(boatRow?.bal ?? 0);
      }
      await tx.insert(schema.partyBoatTreasuryLogs).values({
        boatId: member.boatId,
        actorPlayerId: player.id,
        entryType: 'deposit',
        currency,
        amount,
        balanceAfter,
        detail: {},
      });
    });
    return buildPartyBoatOverview(player.id);
  });

  app.post('/api/party-boats/cross-biome-xp/purchase', async (req, reply) => {
    const player = await requireAuth(req, reply);
    const body = z.object({
      tierId: z.enum(['1d', '7d']),
      currency: z.enum(['relic', 'fragment']),
      source: z.enum(['treasury', 'personal']).default('treasury'),
    }).parse(req.body as any);

    const tier = getCrossBiomeXpTier(body.tierId);
    if (!tier) throw new AppError('INVALID_TIER', '无效的四海同行时长档位。');
    const cost = getCrossBiomeXpCost(tier, body.currency);

    const member = (await db.select().from(schema.partyBoatMembers).where(eq(schema.partyBoatMembers.playerId, player.id)))[0];
    if (!member) throw new AppError('NOT_IN_PARTY', '你不在船队中。');
    if (body.source === 'treasury' && member.role !== 'captain' && member.role !== 'helm') {
      throw new AppError('FORBIDDEN', '只有船长或舵手可以使用船队金库购买四海同行，船员可使用个人余额购买。', 403);
    }

    await db.transaction(async (tx) => {
      const boat = (await tx.select().from(schema.partyBoats).where(eq(schema.partyBoats.id, member.boatId)))[0];
      if (!boat) throw new AppError('BOAT_NOT_FOUND', '船队不存在。');
      const now = new Date();
      const boatActive = boat.status === 'active' && (boat.isPermanent
        ? (!boat.maintenanceDueAt || boat.maintenanceDueAt >= now)
        : (!boat.rentalEndsAt || boat.rentalEndsAt >= now));
      if (!boatActive) {
        throw new AppError('BOAT_INACTIVE', '当前船只已到期或待保养，恢复运营后才可开启四海同行。');
      }

      const nextEndsAt = computeExtendedCrossBiomeEndsAt(boat.crossBiomeXpEndsAt, tier.durationMs, now);
      let balanceAfter = 0;

      if (body.source === 'treasury') {
        if (body.currency === 'relic') {
          const [updated] = await tx.update(schema.partyBoats)
            .set({
              treasuryRelics: sql`${schema.partyBoats.treasuryRelics} - ${cost}`,
              crossBiomeXpEndsAt: nextEndsAt,
            })
            .where(and(eq(schema.partyBoats.id, boat.id), sql`${schema.partyBoats.treasuryRelics} >= ${cost}`))
            .returning({ bal: schema.partyBoats.treasuryRelics });
          if (!updated) throw new AppError('INSUFFICIENT_TREASURY', '船队金库遗物不足。');
          balanceAfter = Number(updated.bal ?? 0);
        } else {
          const [updated] = await tx.update(schema.partyBoats)
            .set({
              treasuryFragments: sql`${schema.partyBoats.treasuryFragments} - ${cost}`,
              crossBiomeXpEndsAt: nextEndsAt,
            })
            .where(and(eq(schema.partyBoats.id, boat.id), sql`${schema.partyBoats.treasuryFragments} >= ${cost}`))
            .returning({ bal: schema.partyBoats.treasuryFragments });
          if (!updated) throw new AppError('INSUFFICIENT_TREASURY', '船队金库奥秘碎片不足。');
          balanceAfter = Number(updated.bal ?? 0);
        }
      } else {
        if (body.currency === 'relic') {
          const [debited] = await tx.update(schema.players)
            .set({ relics: sql`${schema.players.relics} - ${cost}` })
            .where(and(eq(schema.players.id, player.id), sql`${schema.players.relics} >= ${cost}`))
            .returning({ bal: schema.players.relics });
          if (!debited) throw new AppError('INSUFFICIENT_RELICS', '个人遗物不足。');
          balanceAfter = Number(debited.bal ?? 0);
        } else {
          const [debited] = await tx.update(schema.players)
            .set({ fragments: sql`${schema.players.fragments} - ${cost}` })
            .where(and(eq(schema.players.id, player.id), sql`${schema.players.fragments} >= ${cost}`))
            .returning({ bal: schema.players.fragments });
          if (!debited) throw new AppError('INSUFFICIENT_FRAGMENTS', '个人奥秘碎片不足。');
          balanceAfter = Number(debited.bal ?? 0);
        }
        await tx.update(schema.partyBoats)
          .set({ crossBiomeXpEndsAt: nextEndsAt })
          .where(eq(schema.partyBoats.id, boat.id));
      }

      await tx.insert(schema.partyBoatTreasuryLogs).values({
        boatId: boat.id,
        actorPlayerId: player.id,
        entryType: 'cross_biome_purchase',
        currency: body.currency,
        amount: -cost,
        balanceAfter,
        detail: {
          tierId: tier.id,
          label: tier.label,
          durationHours: tier.durationHours,
          source: body.source,
          endsAt: nextEndsAt.toISOString(),
        },
      });
    });

    return buildPartyBoatOverview(player.id);
  });

  app.get('/api/party-boats/members', async (req, reply) => {
    const player = await requireAuth(req, reply);
    const member = (await db.select().from(schema.partyBoatMembers).where(eq(schema.partyBoatMembers.playerId, player.id)))[0];
    if (!member) return { members: [] };
    const rows = await db.select().from(schema.partyBoatMembers).where(eq(schema.partyBoatMembers.boatId, member.boatId));
    const players = await db.select().from(schema.players);
    const pMap = new Map(players.map((p) => [p.id, p]));
    return { members: rows.map((m) => ({ playerId: m.playerId, publicId: pMap.get(m.playerId)?.publicId ?? 0, nickname: pMap.get(m.playerId)?.nickname ?? '未知', level: pMap.get(m.playerId)?.level ?? 0, role: m.role, joinedAt: m.joinedAt.toISOString() })) };
  });
}

async function currentCrowdfunding(boatId: string) {
  const [boat, defs, members] = await Promise.all([
    db.select().from(schema.partyBoats).where(eq(schema.partyBoats.id, boatId)),
    db.select().from(schema.boatDefinitions),
    db.select().from(schema.partyBoatMembers).where(eq(schema.partyBoatMembers.boatId, boatId)),
  ]);
  const row = boat[0];
  if (!row) return null;
  const def = defs.find((item) => item.id === row.boatDefinitionId);
  return {
    id: row.id,
    kind: 'new',
    status: row.status,
    boatDefinitionId: row.boatDefinitionId,
    visibility: row.visibility,
    participantCount: members.length,
    requiredParticipantCount: def?.capacity ?? 3,
    participantGold: Math.ceil(Number(row.crowdfundingTarget) / Math.max(2, def?.capacity ?? 3)),
    collectedGold: row.crowdfundingGold,
    targetGold: row.crowdfundingTarget,
    treasuryGoldReserved: 0,
    joinCode: row.joinCode,
    canCancel: true,
  };
}

async function buildCrewSnapshot(boat: typeof schema.partyBoats.$inferSelect, defs: (typeof schema.boatDefinitions.$inferSelect)[], currentPlayerId: string) {
  const [memberRows, allPlayers, titleRows, runningRuns] = await Promise.all([
    db.select().from(schema.partyBoatMembers).where(eq(schema.partyBoatMembers.boatId, boat.id)),
    db.select().from(schema.players),
    db.select().from(schema.titles),
    db.select().from(schema.fishingRuns).where(eq(schema.fishingRuns.status, 'running')),
  ]);
  const playerMap = new Map(allPlayers.map((player) => [player.id, player]));
  const titleMap = new Map(titleRows.map((title) => [title.id, title]));
  const runMap = new Map(runningRuns.map((r) => [r.playerId, r]));
  const def = defs.find((item) => item.id === boat.boatDefinitionId);
  const status = boat.isPermanent
    ? (boat.maintenanceDueAt && boat.maintenanceDueAt < new Date() ? 'maintenance_due' : 'active')
    : (boat.rentalEndsAt && boat.rentalEndsAt < new Date() ? 'rental_due' : 'active');
  const members = memberRows.map((member) => {
    const player = playerMap.get(member.playerId);
    if (!player) return null;
    const title = player.equippedTitleId ? titleMap.get(player.equippedTitleId) : null;
    const activeRun = runMap.get(player.id);
    const fishingStatus = activeRun
      ? (activeRun.mode === 'offline' ? 'offline_fishing' : 'online_fishing')
      : 'not_fishing';
    return {
      identity: {
        publicId: player.publicId,
        nickname: player.nickname,
        guildTag: null,
        level: player.level,
        avatar: { id: player.avatarId, name: player.avatarId, imagePath: `/api/avatars/${player.avatarId}/image`, isActive: true },
        equippedTitle: title ? { id: title.id, name: title.name, imagePath: title.imagePath, description: title.description } : null,
        nameStyle: { mode: player.nameStyleMode, colors: player.nameStyleColors ?? [], angle: player.nameStyleAngle ?? undefined },
      },
      role: member.role === 'helm' ? 'helmsman' : member.role,
      currentBiomeId: player.currentBiomeId,
      joinedAt: member.joinedAt.toISOString(),
      isEffectiveForCurrentPlayer: status === 'active' && ((!!boat.crossBiomeXpEndsAt && boat.crossBiomeXpEndsAt > new Date()) || player.currentBiomeId === boat.biomeId),
      fishingStatus,
    };
  }).filter(Boolean).sort((a: any, b: any) => (a.role === 'captain' ? -1 : b.role === 'captain' ? 1 : a.identity.publicId - b.identity.publicId));
  const isCrossBiomeXpActive = status === 'active' && !!boat.crossBiomeXpEndsAt && boat.crossBiomeXpEndsAt > new Date();
  const effectiveCrewCount = status === 'active'
    ? (isCrossBiomeXpActive ? members.length : members.filter((m: any) => m.currentBiomeId === boat.biomeId).length)
    : 1;
  const capacity = def?.capacity ?? 3;
  const maxBonusBp = def?.crewExperienceBonusBasisPoints ?? (Math.max(1, capacity - 1) * 500);
  const partyBonusBasisPoints = status === 'active'
    ? computePartyBoatBonusBasisPoints(effectiveCrewCount, capacity, maxBonusBp)
    : 0;
  return {
    id: boat.id,
    boatId: boat.id,
    name: boat.name,
    boatDefinitionId: boat.boatDefinitionId,
    capacity,
    status,
    source: boat.isPermanent ? 'owned' : 'rented',
    visibility: boat.visibility,
    joinCode: boat.joinCode,
    currentBiomeId: boat.biomeId,
    partyBonusBasisPoints,
    treasuryGold: boat.treasuryGold,
    treasuryRelics: boat.treasuryRelics ?? 0,
    treasuryFragments: boat.treasuryFragments ?? 0,
    crossBiomeXpEndsAt: boat.crossBiomeXpEndsAt?.toISOString() ?? null,
    isCrossBiomeXpActive,
    rentalEndsAt: boat.rentalEndsAt?.toISOString() ?? null,
    maintenanceDueAt: boat.maintenanceDueAt?.toISOString() ?? null,
    isCrowdfunded: boat.crowdfundingTarget > 0,
    purchasedPriceSnapshot: def?.permanentPriceGold ?? null,
    members,
  };
}

function guildExpToNextLevel(level: number): number {
  return Math.max(1000, level * 1000);
}

async function syncGuildLevel(guildId: string) {
  let g = (await db.select().from(schema.guilds).where(eq(schema.guilds.id, guildId)))[0];
  if (!g) throw new AppError('GUILD_NOT_FOUND', '公会不存在。');
  let level = Number(g.level ?? 1);
  let exp = Number(g.experience ?? 0);
  let changed = false;
  while (level < 200 && exp >= guildExpToNextLevel(level)) {
    exp -= guildExpToNextLevel(level);
    level += 1;
    changed = true;
  }
  if (changed) {
    const [updated] = await db.update(schema.guilds)
      .set({ level, experience: exp })
      .where(eq(schema.guilds.id, guildId))
      .returning();
    g = updated ?? g;
  }
  return g;
}

function totemMaxLevelFor(type: string): number {
  if (type === 'strength' || type === 'luck') return 75;
  return 20;
}

function levelUpCostFor(level: number): number {
  return Math.max(1, Math.min(5, Math.floor(Math.max(0, level) / 5) + 1));
}

function spentPowerForTotems(totems: Array<{ level: number }>): number {
  let spent = 0;
  for (const t of totems) {
    for (let lv = 0; lv < t.level; lv += 1) {
      spent += levelUpCostFor(lv);
    }
  }
  return spent;
}

async function guildMemberCapacity(guildId: string): Promise<number> {
  const totems = await db.select().from(schema.guildTotems).where(and(eq(schema.guildTotems.guildId, guildId), eq(schema.guildTotems.type, 'members')));
  return GUILD_CONFIG.baseMemberCapacity + (totems[0]?.level ?? 0);
}

function availablePowerForGuild(g: { level: number }, totems: Array<{ level: number }>): number {
  return Math.max(0, Number(g.level ?? 1) - spentPowerForTotems(totems));
}

function totemPublic(t: typeof schema.guildTotems.$inferSelect) {
  const typeNames: Record<string, string> = {
    strength: '力量图腾', luck: '幸运图腾', experience: '经验图腾', members: '成员图腾', treasure: '宝藏图腾',
  };
  const effectPerLevel: Record<string, number> = {
    strength: 1, luck: 1, experience: 1, members: 1, treasure: 1,
  };
  const maxLevel = totemMaxLevelFor(t.type);
  return {
    id: t.id,
    type: t.type,
    name: typeNames[t.type] ?? t.type,
    level: t.level,
    maxLevel,
    upgradeCost: levelUpCostFor(t.level),
    nextLevelCost: t.level >= maxLevel ? null : levelUpCostFor(t.level),
    effectPerLevel: effectPerLevel[t.type] ?? 1,
    donatedGold: t.donatedGold,
    activatedUntil: t.activatedUntil?.toISOString() ?? null,
    activationCostGold: t.activationCostGold,
    boostCostGold: t.boostCostGold,
    boostDurationMinutes: t.boostDurationMinutes,
    boostMaxUnits: t.boostMaxUnits,
    boostedUnits: t.boostedUnits,
    boostStartsAt: t.boostStartsAt?.toISOString() ?? null,
    boostEndsAt: t.boostEndsAt?.toISOString() ?? null,
    isActive: !!t.activatedUntil && t.activatedUntil > new Date(),
  };
}

function guildNumericId(id: string) {
  return 10000 + (parseInt(id.replace(/-/g, '').slice(0, 8), 16) % 80000);
}

async function logGuildActivity(conn: any, guildId: string, type: string, options: { actorId?: string | null; targetId?: string | null; data?: Record<string, unknown> } = {}) {
  try {
    await conn.insert(schema.guildActivities).values({
      guildId,
      type,
      actorPlayerId: options.actorId ?? null,
      targetPlayerId: options.targetId ?? null,
      data: options.data ?? {},
    });
  } catch { /* 动态记录失败不影响主流程 */ }
}

function guildIdentity(player: typeof schema.players.$inferSelect) {
  return {
    publicId: player.publicId,
    nickname: player.nickname,
    guildTag: null,
    level: player.level,
    avatar: { id: player.avatarId, name: player.avatarId, imagePath: `/api/avatars/${player.avatarId}/image`, isActive: true },
    equippedTitle: null,
    nameStyle: { mode: player.nameStyleMode, colors: player.nameStyleColors ?? [], angle: player.nameStyleAngle ?? undefined },
  };
}

function guildPublic(g: typeof schema.guilds.$inferSelect) {
  return {
    id: g.id,
    publicId: guildNumericId(g.id),
    name: g.name,
    tag: g.tag,
    publicDescription: g.publicDescription,
    announcement: g.announcement,
    level: g.level,
    experience: g.experience,
    taxRatePercent: g.taxRatePercent,
    taxRate: g.taxRatePercent,
    recruitmentMode: g.recruitmentMode,
    minimumApplicationLevel: g.minimumApplicationLevel,
    treasuryGold: g.treasuryGold,
    leaderId: g.leaderId,
    nameStyle: { mode: g.nameStyleMode, colors: g.nameStyleColors ?? [], angle: g.nameStyleAngle },
    createdAt: g.createdAt.toISOString(),
  };
}

function genCode(): string {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code = '';
  for (let i = 0; i < 8; i++) code += chars[Math.floor(Math.random() * chars.length)];
  return code;
}
