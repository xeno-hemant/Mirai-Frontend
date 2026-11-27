import 'server-only'

import {
  countActiveWaitlist,
  findWaitlistByEmail,
  getWaitlistRewardByEmail,
  insertWaitlistEntryWithReward,
  WAITLIST_REWARD_CREDITS,
} from '../repositories/waitlist.repository'
import { rateLimit } from '../security/rateLimit'
import { hashIp, sanitizeText } from '../security/sanitize'
import { LEGAL_CONFIG } from '@/src/config/legal'
import { inngest } from '../jobs/client'
import { sendEmail } from '../jobs/emailService'
import { waitlistConfirmationTemplate } from '../jobs/emails/templates'
import type { WaitlistInput } from '../validators/waitlist.validator'

export async function getWaitlistCount(): Promise<number> {
  return await countActiveWaitlist()
}

export async function joinWaitlist(input: WaitlistInput, clientIp: string, userAgent?: string) {
  const email = sanitizeText(input.email).toLowerCase()

  // 1. Rate limiting: relax for localhost / development
  const isLocalOrDev =
    process.env.NODE_ENV !== 'production' ||
    clientIp === '127.0.0.1' ||
    clientIp === '::1' ||
    clientIp === 'localhost'

  const ipMax = isLocalOrDev ? 100 : 10
  const ipLimit = await rateLimit(`waitlist:ip:${clientIp}`, ipMax, 3600 * 1000)
  if (!ipLimit.success) {
    throw new Error('RATE_LIMITED: Too many submissions from this connection.')
  }

  // Rate limiting: 10 submissions per day per email (relaxed for testing)
  const emailMax = isLocalOrDev ? 50 : 10
  const emailLimit = await rateLimit(`waitlist:email:${email}`, emailMax, 86400 * 1000)
  if (!emailLimit.success) {
    throw new Error('RATE_LIMITED: Too many submissions for this email.')
  }

  // 2. Check existing registration before insert
  const existing = await findWaitlistByEmail(email)
  if (existing) {
    const existingReward = await getWaitlistRewardByEmail(email)
    const qualified = Boolean(existingReward && existingReward.waitlistPosition <= 500)

    try {
      const emailContent = waitlistConfirmationTemplate({
        email: existing.email,
        role: existing.role_interest,
        qualifiedForReward: qualified,
        rewardCredits: qualified ? WAITLIST_REWARD_CREDITS : 0,
      })
      const emailResult = await sendEmail({
        to: existing.email,
        content: emailContent,
        idempotencyKey: `waitlist-${existing.id}-${Date.now()}`,
      })
      if (!emailResult.success) {
        console.warn(`[Waitlist] Could not re-send confirmation email to: ${existing.email}`)
      }
    } catch (err) {
      console.error('Confirmation email resend failure for existing member:', err)
    }

    return {
      status: 'already_joined' as const,
      qualifiedForReward: qualified,
      rewardCredits: qualified ? WAITLIST_REWARD_CREDITS : 0,
      waitlistPosition: existingReward?.waitlistPosition ?? null,
      message: qualified
        ? "You're already on the waitlist and your 500 Mirai Credits First-500 reward is reserved for your account!"
        : "You're already on the waitlist! We've sent your confirmation email.",
      email,
    }
  }

  // 3. Atomic waitlist insert + First-500 reward allocation
  const now = new Date().toISOString()
  const result = await insertWaitlistEntryWithReward({
    email,
    role_interest: input.role ?? 'builder',
    source: input.source ?? 'landing_page',
    accepted_terms_at: now,
    accepted_privacy_at: now,
    terms_version: LEGAL_CONFIG.TERMS_VERSION,
    privacy_version: LEGAL_CONFIG.PRIVACY_VERSION,
    ip_hash: hashIp(clientIp),
    user_agent: userAgent ? userAgent.slice(0, 255) : null,
  })

  const entry = result.entry

  // 4. Send Confirmation Email directly via Resend
  try {
    const emailContent = waitlistConfirmationTemplate({
      email: entry.email,
      role: entry.role_interest,
      qualifiedForReward: result.qualifiedForReward,
      rewardCredits: result.rewardCredits,
    })
    const emailResult = await sendEmail({
      to: entry.email,
      content: emailContent,
      idempotencyKey: `waitlist-${entry.id}-${Date.now()}`,
    })
    if (!emailResult.success) {
      console.error(`[Waitlist] Failed to send confirmation email to ${entry.email}`)
    }
  } catch (err) {
    console.error('Direct email dispatch failure:', err)
  }

  // 5. Trigger Inngest background event (non-blocking)
  try {
    await inngest.send({
      name: 'waitlist/joined',
      data: {
        waitlistId: entry.id,
        email: entry.email,
        role: entry.role_interest,
        waitlistPosition: result.waitlistPosition,
        qualifiedForReward: result.qualifiedForReward,
        rewardCredits: result.rewardCredits,
      },
    })
  } catch (err) {
    console.error('Failed to dispatch Inngest waitlist/joined event (graceful fallback):', err)
  }

  const roleText = input.role ? `, ${input.role.toLowerCase()}` : ''
  const message = result.alreadyJoined
    ? result.qualifiedForReward
      ? "You're already on the waitlist and your 500 Mirai Credits First-500 reward is reserved for your account!"
      : "You're already on the waitlist! We've sent your confirmation email."
    : result.qualifiedForReward
    ? `Welcome${roleText}. You're #${result.waitlistPosition} on the waitlist and qualified for 500 Mirai Credits (First 500 Early Adopters reward)!`
    : `Welcome${roleText}. You're on the list! We've sent a confirmation email to your inbox.`

  return {
    status: result.alreadyJoined ? ('already_joined' as const) : ('joined' as const),
    qualifiedForReward: result.qualifiedForReward,
    rewardCredits: result.rewardCredits,
    waitlistPosition: result.waitlistPosition,
    message,
    email,
  }
}
