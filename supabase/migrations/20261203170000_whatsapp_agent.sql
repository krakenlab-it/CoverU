-- CoverU KAN-246 / KAN-248: WhatsApp agent threads and messages persistence
--
-- Service-role only:
--   * RLS is enabled on both tables with NO anon or authenticated policies.
--   * All privileges are revoked from anon and authenticated; service_role has full access.
--   * Inbound deduplication is enforced by UNIQUE(message_id) on whatsapp_messages.
--   * Outbound deduplication is enforced by a partial UNIQUE index on reply_to_message_id for assistant rows.
--   * Stale-run reclamation uses conditional compare-and-swap on claimed_at so created_at stays immutable.

CREATE TABLE IF NOT EXISTS public.whatsapp_threads (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  phone TEXT NOT NULL UNIQUE,
  human_handoff BOOLEAN NOT NULL DEFAULT false,
  last_plan_version_id UUID REFERENCES public.plan_versions(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT whatsapp_threads_phone_nonempty CHECK (length(btrim(phone)) > 0)
);

COMMENT ON TABLE public.whatsapp_threads IS
  'One conversation thread per WhatsApp phone number (`from`). Tracks human handoff and active plan context.';

CREATE TABLE IF NOT EXISTS public.whatsapp_messages (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  thread_id UUID NOT NULL REFERENCES public.whatsapp_threads(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
  text TEXT NOT NULL,
  message_id TEXT UNIQUE,
  reply_to_message_id TEXT,
  provider_timestamp TIMESTAMPTZ,
  claimed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

COMMENT ON TABLE public.whatsapp_messages IS
  'Inbound and outbound messages for WhatsApp agent threads. Inbound message_id is globally unique; claimed_at supports atomic stale-run reclamation without mutating created_at.';

CREATE INDEX IF NOT EXISTS whatsapp_messages_thread_created_idx
  ON public.whatsapp_messages(thread_id, created_at DESC);

CREATE UNIQUE INDEX IF NOT EXISTS whatsapp_messages_assistant_reply_to_uidx
  ON public.whatsapp_messages(reply_to_message_id)
  WHERE role = 'assistant' AND reply_to_message_id IS NOT NULL;

ALTER TABLE public.whatsapp_threads ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.whatsapp_messages ENABLE ROW LEVEL SECURITY;

CREATE POLICY "whatsapp_threads_service_all" ON public.whatsapp_threads
  FOR ALL TO service_role USING (true) WITH CHECK (true);

CREATE POLICY "whatsapp_messages_service_all" ON public.whatsapp_messages
  FOR ALL TO service_role USING (true) WITH CHECK (true);

REVOKE ALL ON public.whatsapp_threads FROM anon, authenticated;
REVOKE ALL ON public.whatsapp_messages FROM anon, authenticated;

GRANT ALL ON public.whatsapp_threads TO service_role;
GRANT ALL ON public.whatsapp_messages TO service_role;
