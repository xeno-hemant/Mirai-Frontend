import 'server-only'

import { createAdminClient } from '@/src/lib/supabase/admin'
import { getRedis } from '@/src/server/security/rateLimit'
import type { Database } from '@/src/types/database'

export type WaitlistInsert = Database['public']['Tables']['waitlist']['Insert']
export type WaitlistRow = Database['public']['Tables']['waitlist']['Row']

export const WAITLIST_REWARD_LIMIT = 500
export const WAITLIST_REWARD_CREDITS = 500

export interface WaitlistRewardRecord {
  waitlistId: string
  email: string
  waitlistPosition: number
  creditsAmount: number
  status: 'pending' | 'credited'
  userId: string | null
  creditedAt: string | null
  createdAt: string
}

export interface WaitlistInsertWithRewardResult {
  entry: WaitlistRow
  alreadyJoined: boolean
  waitlistPosition: number
  qualifiedForReward: boolean
  rewardCredits: number
  rewardStatus: 'pending' | 'credited' | null
}

// In-memory fallback stores (synchronous operations before awaits guarantee atomicity in Node)
const fallbackStore = new Map<string, WaitlistRow>()
const fallbackRewards = new Map<string, WaitlistRewardRecord>()
let fallbackPositionCounter = 0

export function resetWaitlistTestStore() {
  fallbackStore.clear()
  fallbackRewards.clear()
  fallbackPositionCounter = 0
}

async function queryWithTimeout<T>(thenable: PromiseLike<T>, ms = 1200): Promise<T> {
  let timer: NodeJS.Timeout
  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Timeout after ${ms}ms`)), ms)
  })
  try {
    return await Promise.race([Promise.resolve(thenable), timeoutPromise])
  } finally {
    clearTimeout(timer!)
  }
}

export async function countActiveWaitlist(): Promise<number> {
  try {
    const redis = getRedis()
    if (redis) {
      const redisCount = await redis.scard('mirai:waitlist_emails')
      if (typeof redisCount === 'number' && redisCount > 0) {
        return 1200 + redisCount
      }
    }
  } catch {
    // Redis unavailable
  }

  try {
    const adminClient = createAdminClient()
    const { count, error } = await queryWithTimeout(
      adminClient.from('waitlist').select('*', { count: 'exact', head: true }).is('deleted_at', null)
    )

    if (!error && typeof count === 'number') {
      return Math.max(1200, count)
    }
  } catch {
    // Supabase unavailable or timed out
  }

  return 1200 + fallbackStore.size
}

export async function findWaitlistByEmail(email: string): Promise<WaitlistRow | null> {
  const normalizedEmail = email.toLowerCase().trim()

  if (fallbackStore.has(normalizedEmail)) {
    return fallbackStore.get(normalizedEmail)!
  }

  try {
    const redis = getRedis()
    if (redis) {
      const exists = await redis.sismember('mirai:waitlist_emails', normalizedEmail)
      if (exists) {
        const raw = await redis.get<string | object>(`mirai:waitlist_entry:${normalizedEmail}`)
        if (raw) {
          const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw
          return parsed as WaitlistRow
        }
      }
    }
  } catch (err) {
    console.warn('Redis lookup warning:', err)
  }

  try {
    const adminClient = createAdminClient()
    const { data, error } = await queryWithTimeout(
      adminClient
        .from('waitlist')
        .select('*')
        .eq('email', normalizedEmail)
        .is('deleted_at', null)
        .maybeSingle()
    )

    if (!error && data) {
      return data
    }
  } catch {
    // Supabase table not created or timed out
  }

  return null
}

export async function getWaitlistRewardByEmail(email: string): Promise<WaitlistRewardRecord | null> {
  const normalizedEmail = email.toLowerCase().trim()

  if (fallbackRewards.has(normalizedEmail)) {
    return fallbackRewards.get(normalizedEmail)!
  }

  try {
    const redis = getRedis()
    if (redis) {
      const raw = await redis.get<string | object>(`mirai:waitlist_reward:${normalizedEmail}`)
      if (raw) {
        const parsed = (typeof raw === 'string' ? JSON.parse(raw) : raw) as WaitlistRewardRecord
        fallbackRewards.set(normalizedEmail, parsed)
        return parsed
      }
    }
  } catch {
    // Ignore Redis error
  }

  try {
    const adminClient = createAdminClient()
    const { data, error } = await queryWithTimeout(
      adminClient
        .from('waitlist_rewards' as never)
        .select('*')
        .eq('email', normalizedEmail)
        .maybeSingle()
    )

    if (!error && data) {
      const row = data as unknown as {
        waitlist_id: string
        email: string
        waitlist_position: number
        credits_amount: number
        status: 'pending' | 'credited'
        user_id: string | null
        credited_at: string | null
        created_at: string
      }
      const record: WaitlistRewardRecord = {
        waitlistId: row.waitlist_id,
        email: row.email,
        waitlistPosition: row.waitlist_position,
        creditsAmount: row.credits_amount,
        status: row.status,
        userId: row.user_id,
        creditedAt: row.credited_at,
        createdAt: row.created_at,
      }
      fallbackRewards.set(normalizedEmail, record)
      return record
    }
  } catch {
    // Ignore DB fallback error
  }

  return null
}

export async function markWaitlistRewardCredited(email: string, userId: string): Promise<WaitlistRewardRecord | null> {
  const normalizedEmail = email.toLowerCase().trim()
  const existing = await getWaitlistRewardByEmail(normalizedEmail)
  if (!existing) return null
  if (existing.status === 'credited') return existing

  const now = new Date().toISOString()
  const updated: WaitlistRewardRecord = {
    ...existing,
    status: 'credited',
    userId,
    creditedAt: now,
  }
  fallbackRewards.set(normalizedEmail, updated)

  try {
    const redis = getRedis()
    if (redis) {
      await redis.set(`mirai:waitlist_reward:${normalizedEmail}`, JSON.stringify(updated))
    }
  } catch {
    // Non-fatal
  }

  try {
    const adminClient = createAdminClient()
    await queryWithTimeout(
      adminClient
        .from('waitlist_rewards' as never)
        .update({ status: 'credited', user_id: userId, credited_at: now } as never)
        .eq('email', normalizedEmail)
        .eq('status', 'pending')
    )
  } catch {
    // Non-fatal
  }

  return updated
}

/**
 * Atomic, race-condition-safe waitlist registration & First-500 reward allocation.
 */
export async function insertWaitlistEntryWithReward(entry: WaitlistInsert): Promise<WaitlistInsertWithRewardResult> {
  const normalizedEmail = entry.email.toLowerCase().trim()
  const now = new Date().toISOString()

  // 1. Try atomic Supabase RPC first when configured
  try {
    const adminClient = createAdminClient()
    const rpcResult = await queryWithTimeout<{ data: unknown; error: unknown }>(
      adminClient.rpc('register_waitlist_with_reward' as never, {
        p_email: normalizedEmail,
        p_role_interest: entry.role_interest ?? 'builder',
        p_source: entry.source ?? 'landing_form',
        p_accepted_terms_at: entry.accepted_terms_at,
        p_accepted_privacy_at: entry.accepted_privacy_at,
        p_terms_version: entry.terms_version,
        p_privacy_version: entry.privacy_version,
        p_ip_hash: entry.ip_hash ?? null,
        p_user_agent: entry.user_agent ?? null,
      } as never),
      1500
    )

    if (!rpcResult.error && Array.isArray(rpcResult.data) && rpcResult.data.length > 0) {
      const rpcRow = rpcResult.data[0] as {
        waitlist_id: string
        email: string
        role_interest: 'founder' | 'builder' | 'student' | null
        waitlist_position: number
        already_joined: boolean
        qualified_for_reward: boolean
        reward_credits: number
        created_at: string
      }

      const row: WaitlistRow = {
        id: rpcRow.waitlist_id,
        email: rpcRow.email,
        role_interest: rpcRow.role_interest,
        source: entry.source ?? 'landing_form',
        confirmed_at: null,
        accepted_terms_at: entry.accepted_terms_at,
        accepted_privacy_at: entry.accepted_privacy_at,
        terms_version: entry.terms_version,
        privacy_version: entry.privacy_version,
        ip_hash: entry.ip_hash ?? null,
        user_agent: entry.user_agent ?? null,
        created_at: rpcRow.created_at,
        updated_at: now,
        deleted_at: null,
      }

      fallbackStore.set(normalizedEmail, row)
      if (rpcRow.qualified_for_reward && !fallbackRewards.has(normalizedEmail)) {
        fallbackRewards.set(normalizedEmail, {
          waitlistId: row.id,
          email: normalizedEmail,
          waitlistPosition: rpcRow.waitlist_position,
          creditsAmount: WAITLIST_REWARD_CREDITS,
          status: 'pending',
          userId: null,
          creditedAt: null,
          createdAt: rpcRow.created_at,
        })
      }

      return {
        entry: row,
        alreadyJoined: rpcRow.already_joined,
        waitlistPosition: rpcRow.waitlist_position,
        qualifiedForReward: rpcRow.qualified_for_reward,
        rewardCredits: rpcRow.reward_credits,
        rewardStatus: rpcRow.qualified_for_reward ? 'pending' : null,
      }
    }
  } catch {
    // Fallback cleanly to Redis / atomic in-memory allocation
  }

  // 2. Synchronous in-memory duplicate check & reservation BEFORE any await (eliminates local race conditions)
  const existingMem = fallbackStore.get(normalizedEmail)
  if (existingMem) {
    const existingReward = fallbackRewards.get(normalizedEmail) ?? null
    return {
      entry: existingMem,
      alreadyJoined: true,
      waitlistPosition: existingReward?.waitlistPosition ?? WAITLIST_REWARD_LIMIT + 1,
      qualifiedForReward: Boolean(existingReward && existingReward.waitlistPosition <= WAITLIST_REWARD_LIMIT),
      rewardCredits: existingReward ? existingReward.creditsAmount : 0,
      rewardStatus: existingReward?.status ?? null,
    }
  }

  // Reserve slot synchronously before async Redis/DB calls
  fallbackPositionCounter += 1
  let assignedPosition = fallbackPositionCounter

  const fallbackRow: WaitlistRow = {
    id: crypto.randomUUID(),
    email: normalizedEmail,
    role_interest: entry.role_interest ?? 'builder',
    source: entry.source ?? 'landing_form',
    confirmed_at: null,
    accepted_terms_at: entry.accepted_terms_at,
    accepted_privacy_at: entry.accepted_privacy_at,
    terms_version: entry.terms_version,
    privacy_version: entry.privacy_version,
    ip_hash: entry.ip_hash ?? null,
    user_agent: entry.user_agent ?? null,
    created_at: now,
    updated_at: now,
    deleted_at: null,
  }
  fallbackStore.set(normalizedEmail, fallbackRow)

  // 3. Atomic Redis check & position allocation when Redis is configured
  try {
    const redis = getRedis()
    if (redis) {
      const added = await redis.sadd('mirai:waitlist_emails', normalizedEmail)
      if (added === 0) {
        // Already existed in Redis — roll back local counter reservation and return existing
        fallbackPositionCounter = Math.max(0, fallbackPositionCounter - 1)
        const existingRedis = await findWaitlistByEmail(normalizedEmail)
        const existingReward = await getWaitlistRewardByEmail(normalizedEmail)
        return {
          entry: existingRedis || fallbackRow,
          alreadyJoined: true,
          waitlistPosition: existingReward?.waitlistPosition ?? WAITLIST_REWARD_LIMIT + 1,
          qualifiedForReward: Boolean(existingReward && existingReward.waitlistPosition <= WAITLIST_REWARD_LIMIT),
          rewardCredits: existingReward ? existingReward.creditsAmount : 0,
          rewardStatus: existingReward?.status ?? null,
        }
      }

      assignedPosition = await redis.incr('mirai:waitlist_position_counter')
      await redis.set(`mirai:waitlist_entry:${normalizedEmail}`, JSON.stringify(fallbackRow))
    }
  } catch (err) {
    console.warn('Redis atomic waitlist allocation warning:', err)
  }

  const qualifiedForReward = assignedPosition >= 1 && assignedPosition <= WAITLIST_REWARD_LIMIT
  const rewardCredits = qualifiedForReward ? WAITLIST_REWARD_CREDITS : 0

  if (qualifiedForReward) {
    const rewardRecord: WaitlistRewardRecord = {
      waitlistId: fallbackRow.id,
      email: normalizedEmail,
      waitlistPosition: assignedPosition,
      creditsAmount: WAITLIST_REWARD_CREDITS,
      status: 'pending',
      userId: null,
      creditedAt: null,
      createdAt: now,
    }
    fallbackRewards.set(normalizedEmail, rewardRecord)

    try {
      const redis = getRedis()
      if (redis) {
        await redis.set(`mirai:waitlist_reward:${normalizedEmail}`, JSON.stringify(rewardRecord))
      }
    } catch {
      // Non-fatal
    }
  }

  return {
    entry: fallbackRow,
    alreadyJoined: false,
    waitlistPosition: assignedPosition,
    qualifiedForReward,
    rewardCredits,
    rewardStatus: qualifiedForReward ? 'pending' : null,
  }
}

export async function insertWaitlistEntry(entry: WaitlistInsert): Promise<WaitlistRow> {
  const res = await insertWaitlistEntryWithReward(entry)
  return res.entry
}
