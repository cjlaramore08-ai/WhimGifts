# Whim (live version)

Crowdfunding for wants, with a legend leaderboard. This folder is the real thing:
no sample data, no simulated pop-ups, real card payments through Stripe, and a shared
database so every visitor sees the same wants, gifts and leaderboard.

`public/index.html` is the same page as the preview. It switches to live mode
automatically when this server serves it.

## What it does

- Shared storage in a libSQL/SQLite database: free hosted Turso in production, or a local file when
  `TURSO_DATABASE_URL` is blank. Photo uploads are optional (`PHOTOS=1`) and need a persistent disk.
- Gifts go through Stripe Checkout. A gift counts, and reaches the leaderboard, only after
  Stripe's signed webhook confirms the payment. Refunds and disputes drop it from the board.
- New wants wait for your approval at `/admin` before they show up. You can also hide a gift
  (for example an inappropriate name or note) and take down a want.
- Fees: the card processing fee is added on top of each gift (default 2.9% + 30 cents, Stripe's
  standard US rate). Change it with FEE_PERCENT and FEE_FIXED, or set both to 0 to turn it off.
- Leaderboards: Biggest givers (total dollars) and Most generous (distinct people helped).
  The $1,000+ strip across the top builds itself from the same data.
- Light protection: rate limits, link blocking in listings, photo re-encoding in the browser
  and a JPEG check on the server, and a strict Content-Security-Policy.

## Run it locally

Needs Node 20 or newer.

    npm install
    cp .env.example .env     # then fill it in; export the variables or use your host's settings
    npm start                # http://localhost:3000
    npm test                 # runs the server tests with a mocked Stripe

To test payments locally, install the Stripe CLI and run:

    stripe listen --forward-to localhost:3000/api/webhook

It prints a `whsec_...` secret. Use that as STRIPE_WEBHOOK_SECRET, then pay with the test
card 4242 4242 4242 4242.

## Put it online

The free route (Render + Turso, no pictures) is in **FREE-SETUP.md**, with a `render.yaml` blueprint.
For a paid host with a disk (Render Starter, Railway, Fly.io), set the variables from `.env.example`,
mount a disk, set `PHOTOS=1` and point `DATA_DIR` at the disk.

## The ad slot

The banner at the bottom (`#adSlot` in `public/index.html`) is a placeholder. Paste your ad
network's tag there. The Content-Security-Policy in `server.js` blocks outside scripts, so add the
ad network's domains to `script-src`, `img-src` and `connect-src`, or set `DISABLE_CSP=1`.

## Before you launch: things this code does not do for you

- **Paying the people who want things.** Gifts land in your Stripe balance. This app does not
  send money onward. Decide how: buy the item and ship it, or use Stripe Connect (below).
- **Stripe approval.** Stripe restricts crowdfunding without approval. Read their
  Prohibited and Restricted Businesses list and ask Stripe before you take live payments.
- **Age.** Whim is built for adults (18 and up). The site asks people to confirm they are 18+, but it
  does not verify age. Say so in your terms of service.
- **Processing fees are added to the bill.** At checkout the customer pays the gift plus a card fee,
  shown as its own line, so the want receives the full gift. The fee is worked out so that it still
  covers Stripe's cut. Rules on adding fees to card payments vary by card network and by state or
  country, so check yours before launch. International cards cost Stripe more, so the fee will not
  fully cover those.
- **Terms, privacy policy, refund policy and taxes.** Add them.
- **Moderation.** Keep AUTO_APPROVE off and check `/admin` regularly.

## Getting the money to people (fulfillment)

Whim does not send cash to anyone. Gifts land in your Stripe account. When a want is fully funded:

1. Open `/admin`. The want appears under **Ready to buy** with the person's private shipping address and email.
2. Buy the item and ship it to that address (or send a gift card for the amount).
3. Press **Mark as bought**. The listing on the site changes to **BOUGHT**.

Contact info and addresses are stored privately and are never returned by the public API.
