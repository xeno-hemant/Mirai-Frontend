-- =====================================================================
-- Migration: 20261127000001_waitlist_first_500_reward.sql
-- Description: Atomic First-500 Waitlist 500 Mirai Credits reward tracking
-- =====================================================================

ALTER TABLE public.waitlist
  ADD COLUMN IF NOT EXISTS waitlist_position INTEGER;

CREATE SEQUENCE IF NOT EXISTS public.waitlist_position_seq START 1;

CREATE TABLE IF NOT EXISTS public.waitlist_rewards (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  waitlist_id UUID NOT NULL REFERENCES public.waitlist(id) ON DELETE CASCADE,
  email CITEXT NOT NULL UNIQUE,
  waitlist_position INTEGER NOT NULL CHECK (waitlist_position >= 1 AND waitlist_position <= 500),
  credits_amount INTEGER NOT NULL DEFAULT 500 CHECK (credits_amount = 500),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'credited')),
  user_id UUID NULL REFERENCES public.users(id) ON DELETE SET NULL,
  credited_at TIMESTAMPTZ NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_waitlist_rewards_email ON public.waitlist_rewards(email);
CREATE INDEX IF NOT EXISTS idx_waitlist_rewards_status ON public.waitlist_rewards(status);

-- Atomic race-condition-safe registration + First-500 reward allocation
CREATE OR REPLACE FUNCTION public.register_waitlist_with_reward(
  p_email CITEXT,
  p_role_interest user_role DEFAULT 'builder',
  p_source TEXT DEFAULT 'landing_form',
  p_accepted_terms_at TIMESTAMPTZ DEFAULT now(),
  p_accepted_privacy_at TIMESTAMPTZ DEFAULT now(),
  p_terms_version TEXT DEFAULT 'v1.0.0-2026',
  p_privacy_version TEXT DEFAULT 'v1.0.0-2026',
  p_ip_hash TEXT DEFAULT NULL,
  p_user_agent TEXT DEFAULT NULL
)
RETURNS TABLE (
  waitlist_id UUID,
  email CITEXT,
  role_interest user_role,
  waitlist_position INTEGER,
  already_joined BOOLEAN,
  qualified_for_reward BOOLEAN,
  reward_credits INTEGER,
  created_at TIMESTAMPTZ
)
LANGUAGE plpgsql
SECURITY DEFINER
AS $$
DECLARE
  v_existing public.waitlist%ROWTYPE;
  v_existing_reward public.waitlist_rewards%ROWTYPE;
  v_new_id UUID;
  v_pos INTEGER;
  v_created_at TIMESTAMPTZ;
  v_reward_count INTEGER;
BEGIN
  -- Serialize position assignment across concurrent waitlist submissions
  PERFORM pg_advisory_xact_lock(hashtext('mirai_waitlist_first_500_lock'));

  SELECT * INTO v_existing
  FROM public.waitlist w
  WHERE w.email = lower(trim(p_email))
    AND w.deleted_at IS NULL
  LIMIT 1;

  IF FOUND THEN
    SELECT * INTO v_existing_reward
    FROM public.waitlist_rewards r
    WHERE r.email = v_existing.email
    LIMIT 1;

    RETURN QUERY SELECT
      v_existing.id,
      v_existing.email,
      v_existing.role_interest,
      v_existing.waitlist_position,
      TRUE,
      FOUND AND v_existing_reward.waitlist_position <= 500,
      CASE WHEN FOUND AND v_existing_reward.waitlist_position <= 500 THEN v_existing_reward.credits_amount ELSE 0 END,
      v_existing.created_at;
    RETURN;
  END IF;

  SELECT COUNT(*) INTO v_pos
  FROM public.waitlist w
  WHERE w.deleted_at IS NULL;

  v_pos := v_pos + 1;

  INSERT INTO public.waitlist (
    email,
    role_interest,
    source,
    waitlist_position,
    accepted_terms_at,
    accepted_privacy_at,
    terms_version,
    privacy_version,
    ip_hash,
    user_agent
  ) VALUES (
    lower(trim(p_email)),
    p_role_interest,
    p_source,
    v_pos,
    p_accepted_terms_at,
    p_accepted_privacy_at,
    p_terms_version,
    p_privacy_version,
    p_ip_hash,
    p_user_agent
  )
  RETURNING id, public.waitlist.created_at INTO v_new_id, v_created_at;

  SELECT COUNT(*) INTO v_reward_count FROM public.waitlist_rewards;

  IF v_pos <= 500 AND v_reward_count < 500 THEN
    INSERT INTO public.waitlist_rewards (
      waitlist_id,
      email,
      waitlist_position,
      credits_amount,
      status
    ) VALUES (
      v_new_id,
      lower(trim(p_email)),
      v_pos,
      500,
      'pending'
    )
    ON CONFLICT (email) DO NOTHING;

    RETURN QUERY SELECT
      v_new_id,
      lower(trim(p_email))::CITEXT,
      p_role_interest,
      v_pos,
      FALSE,
      TRUE,
      500,
      v_created_at;
  ELSE
    RETURN QUERY SELECT
      v_new_id,
      lower(trim(p_email))::CITEXT,
      p_role_interest,
      v_pos,
      FALSE,
      FALSE,
      0,
      v_created_at;
  END IF;
END;
$$;
