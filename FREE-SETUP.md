# Free setup on Render (about 25 minutes)

You will create four free accounts. Everything else is already done in this folder.
The result: Whim at `https://whim-xxxx.onrender.com`, no pictures for now, real Stripe test payments.

> Free means the site goes to sleep after 15 minutes without visitors, so the first person after a
> quiet spell waits while it wakes up. When real money starts coming in, move to a paid Render
> instance (about $7 a month).

## 1. Put the code on GitHub

1. Create a free account at github.com, then click **New repository**. Name it `whim`, choose **Private**.
2. Unzip `whim-live.zip` on your computer. On the new repo page click **uploading an existing file**
   and drag in everything inside the `whim-live` folder (not the folder itself). Do not upload a
   `node_modules` folder if you ever install locally. Click **Commit changes**.

## 2. Free database (Turso)

1. Sign up at turso.tech and create a database called `whim`.
2. Open it and copy two things: the database **URL** (starts with `libsql://`) and a **token**
   (use the "Generate token" button; choose a token that can read and write).
   If you prefer the command line: `turso db show whim --url` and `turso db tokens create whim`.

## 3. Stripe (test mode first)

1. Sign up at stripe.com. Stay in **Test mode** (the switch at the top of the dashboard).
2. Go to **Developers > API keys** and copy the **Secret key** (starts with `sk_test_`).
3. Stripe restricts crowdfunding without approval, so contact Stripe before you switch to live keys.

## 4. Deploy on Render

1. Sign up at render.com with your GitHub account.
2. Click **New > Blueprint**, pick your `whim` repo, and click **Apply**. Render reads `render.yaml`.
3. When asked, fill in:
   - `TURSO_DATABASE_URL` and `TURSO_AUTH_TOKEN` from step 2
   - `STRIPE_SECRET_KEY` from step 3
   - `STRIPE_WEBHOOK_SECRET`: type `whsec_placeholder` for now (you get the real one in step 5)
4. Wait for the first deploy to finish. Your address is shown at the top of the service page.
   Open `https://your-address/healthz`. It should say `{"ok":true}`.

## 5. Tell Stripe where to send payment confirmations

A gift only counts after Stripe confirms the payment to your site.
1. In Stripe go to **Developers > Webhooks > Add endpoint**.
2. Endpoint URL: `https://your-address/api/webhook`
3. Select these events: `checkout.session.completed`, `checkout.session.async_payment_succeeded`,
   `checkout.session.async_payment_failed`, `checkout.session.expired`, `charge.refunded`,
   `charge.dispute.created`.
4. Copy the **Signing secret** (starts with `whsec_`). In Render open your service, go to
   **Environment**, replace `STRIPE_WEBHOOK_SECRET` with it, and save. Render redeploys.

## 6. Try it end to end

1. Open your site and post a want (tick the 18+ box).
2. Go to `https://your-address/admin`. Username: anything. Password: the `ADMIN_PASSWORD` value in
   Render's **Environment** tab. Approve your want.
3. Give $5 to it with the Stripe test card `4242 4242 4242 4242`, any future date, any CVC.
4. After checkout you land back on the site and your gift appears on the leaderboard within a few seconds.

## 7. Going live later

Swap in Stripe's live secret key, create a live webhook with the same events (it has its own
signing secret), update both in Render, and make a real $1 test gift to yourself.

## Turning pictures on later

Pictures need a disk, which free Render services do not have. On a paid Render instance, add a
disk, set `PHOTOS=1` and `DATA_DIR` to the disk's mount path, and redeploy.

## Step 8: Your business details (required before you take real money)

In Render, open your service, then **Environment**, and add these four values:

- `BUSINESS_NAME`: the legal name of your business or yourself.
- `BUSINESS_EMAIL`: an inbox you check. People use it for refunds, privacy requests and reports.
- `BUSINESS_ADDRESS`: a mailing address you are happy to publish. A PO box or registered agent address works.
- `BUSINESS_STATE`: the state whose law governs your Terms, for example `Texas`.

Save, and Render redeploys. Then open `/privacy`, `/terms`, `/refunds` and `/cookies` on your site and check your details appear. Read `LEGAL-CHECKLIST.md` before you switch to live Stripe keys.
