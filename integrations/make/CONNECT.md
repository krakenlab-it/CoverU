# Connect CoverU to WhatsApp with Make (v1)

Make is only the WhatsApp pipe. Every inbound text is posted to CoverU, and CoverU decides the reply.
The brain, threads, dedupe and human handoff stay in CoverU.

## What you need first

- A Make account with the WhatsApp Business Cloud app available.
- A Meta business portfolio (Business Manager) with a WhatsApp Business account.
- The CoverU host you will point at: a Vercel **Preview** URL for tests, **Production** later.
- `COVERU_API_KEY` already set on that Vercel environment (name only — ask engineering; never paste the value into Make, a document, or a chat).

## Step 1 — Import the blueprint

1. In Make, open **Scenarios** → **Create a new scenario**.
2. Click the **⋯** menu (bottom of the canvas) → **Import Blueprint**.
3. Upload `integrations/make/coveru-whatsapp-agent.blueprint.json` from this repo.

You get four modules in order: **Watch Events** → **Set variable (BASE_URL)** → **HTTP Make a request** → **Send a Message**.
Imported connections show errors until Step 2 and 3 are done; that is expected.

## Step 2 — Create the `COVERU_API_KEY` keychain

This keeps the secret inside Make. Do not paste it into a header field or the scenario JSON.

1. Click the **HTTP — Make a request** module.
2. **Authentication type**: `API key`.
3. Next to **Credentials**, click **Add** to create a keychain.
4. Fill in:
   - **Name**: `COVERU_API_KEY`
   - **Key**: `Bearer ` followed by the key value (`Bearer <value>`), because CoverU expects `Authorization: Bearer <key>`.
   - **API key placement**: `In the header`
   - **API key parameter name**: `Authorization`
   - **Allowed service origins**: the CoverU origin only, e.g. `https://cover-u-app.vercel.app` (no path).
5. Click **Create**, then pick it in the module's **Credentials** field.

## Step 3 — Connect WhatsApp

1. Click the **Watch Events** module → **Create a webhook** and name it (e.g. `CoverU WhatsApp inbound`).
2. Under **Connection**, click **Add** and choose the **WhatsApp Business Cloud** connection type, then **Regular** signup mode.
3. Log in with the Facebook account that administers the WhatsApp Business account, pick the business portfolio and the WhatsApp Business account, and finish Meta's onboarding.
4. Under **Events**, tick **Messages** (incoming messages do not trigger the scenario without it).
5. Click the **Send a Message** module and select the same WhatsApp Business Cloud connection.

**Testing with the Meta test number (same day, no approval wait):** the number Meta gives you can message up to **5 verified recipients**. In the Meta developer console open your app → **WhatsApp** → **API Setup**, and add each tester's phone in **To** → **Manage phone numbers** (the recipient gets a code on WhatsApp). In the **Send a Message** module, the **Receiver** must be digits only for test numbers (`5939XXXXXXXX`, no `+`, spaces or dashes).

**Switching to the real number later:** add the production phone number to the same WhatsApp Business account, register it, then reconnect the Watch Events module to the connection that holds that number. The real number accepts any dialable format with country code, and CoverU keys the thread by `from`, so old test threads simply stay separate.

## Step 4 — Set `BASE_URL`

1. Click the **Set variable** module (`BASE_URL`).
2. Replace `https://REPLACE_WITH_COVERU_HOST` with the CoverU origin **without** a trailing slash:
   - Preview test: the Vercel Preview URL of this PR, e.g. `https://cover-u-app-git-cursor-whatsapp-agent-e-43783a-kraken-lab-media.vercel.app`
   - Later: the Production domain, e.g. `https://coveru.ec`
3. The HTTP module already builds `{{2.BASE_URL}}/api/whatsapp/agent`, with **POST**, **JSON** body `{from, message_id, text, timestamp}`, parsed response, and a **90 s** timeout.

## Step 5 — Run a test

1. Click **Run once** (bottom left). The Watch Events module shows *Waiting for data*.
2. From one of the verified recipient phones, send a text to the WhatsApp business number, e.g.
   `Hola, quiero cotizar un plan para hombre de 35 años en Costa`.
3. Check the run:
   - **HTTP** module must return `200` and a `data.reply` string. `401` means the keychain value is wrong or `COVERU_API_KEY` is missing on that Vercel environment.
   - **Send a Message** runs only when `reply` is not empty; you should get the answer back in WhatsApp.
4. Ask `quiero hablar con un asesor`. CoverU sets the human handoff flag and returns a confirmation. On the next message the API returns `{ "reply": "" }`, the filter stops the scenario, and the customer is not auto-answered — an advisor continues in WhatsApp by hand.
5. Turn the scenario **ON** when the test passes.

## Troubleshooting

| Symptom | Likely cause |
| --- | --- |
| Scenario never triggers | **Messages** event not ticked, or the Meta webhook verification failed. Recheck the Watch Events webhook and Meta's delivery logs. |
| `401` from the HTTP module | Keychain value missing the `Bearer ` prefix, or `COVERU_API_KEY` unset on that Vercel environment. |
| `500 service_unavailable` | The Supabase service-role variables are missing on that Vercel environment. |
| `409 message_in_flight` | The same `message_id` is still being processed from a previous run. Let it finish; a later retry returns the stored reply. |
| Two identical answers | The scenario was re-run from the start after Send a Message failed. Resolve that incomplete execution by retrying **Send only**; CoverU already returns the stored reply for the same `message_id`. |
