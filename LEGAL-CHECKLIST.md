# Legal and risk checklist for Whim

I am not a lawyer and this is not legal advice. The legal pages describe what the site actually does today, but a lawyer must read them before you take real money. Everything below is either done in the code or is something only you can do.

## Done in the code

- Privacy Policy, Terms of Use, Refund Policy and Cookie Policy pages (`/privacy`, `/terms`, `/refunds`, `/cookies`), linked in the footer.
- Your business name, email and address come from four Render settings (see FREE-SETUP.md step 8). With a live Stripe key, payments stay off until they are set.
- Consent boxes on both forms. The server refuses a listing or a payment without consent and stores the time it was given.
- Data kept to the minimum. The only extra personal data is the email and shipping address needed to buy and ship a want. The address is deleted when you press "Mark as bought" or take a want down. "Erase personal info" and "Make anonymous" in `/admin` handle deletion requests.
- No cookies, no browser storage, no analytics and no outside embeds. Fonts are now hosted on the site, so visitors' IP addresses are no longer sent to Google. The fonts' licenses are in `public/fonts/LICENSES.txt`.
- No cookie banner is needed while that stays true. It becomes needed the moment you add ads, analytics or any tracking.
- Honest copy: "granted" became "fully funded", the site says plainly that gifts go to Whim, that Whim buys and ships the item, that Whim is not a charity and that gifts are not tax-deductible. The sample people, gifts and pop-ups exist only in the demo preview and never show on the live site. There are no reviews or testimonials.
- The empty ad box is hidden on the live site.
- Accessibility: skip link, page landmarks, labelled fields, visible keyboard focus, keyboard focus kept when the page refreshes, alt text for photos (posters can describe their own), contrast fixed (the red was too light). An automated scan (axe, WCAG 2.2 AA rules) finds no violations on the home page, the gift pop-up, or the four legal pages.
- A "Report this listing" link on every want and a "Report a listing" link in the footer.
- No images or icons in the code to license. The crown is a simple shape drawn in the page.

## Only you can do these

1. **Set the four BUSINESS_* values** and check the legal pages show them.
2. **Have a lawyer read the four pages and the way the money works.** Ask especially about: collecting gifts that you then spend on items for other people; state charitable-solicitation and money-transmitter rules; and your Terms' governing-law and liability wording.
3. **Tell Stripe exactly what the site does** when you activate your account, and check Stripe's list of restricted businesses. Crowdfunding-style sites often need approval. Do not switch to live keys until Stripe says yes. A mismatch between what you tell Stripe and what the site does is a common reason accounts get frozen.
4. **Talk to an accountant about taxes.** Money paid to you is most likely business income to you. Donors cannot deduct it. Stripe may report your total to the IRS (Form 1099-K). Items you buy for people may have tax consequences for them.
5. **Consider an LLC and a business bank account** so your personal assets are separate, and look at business insurance.
6. **Keep the promises in the Refund Policy.** You must refund in full (gift and fee) when you cannot buy an item, on request within 14 days if the item is not yet bought, and on request if a want is still unfunded after 90 days. Do it from the Stripe dashboard (Payments, then Refund). A full refund removes the gift from the leaderboard by itself. If you take down a want that has paid gifts, refund them. You can change these promises in `legal.js`, but the policy and what you actually do must match.
7. **Keep photos off for now.** Before turning them on, register a copyright agent with the US Copyright Office (a small fee, renewed every few years). That is what gives you the legal protection for user uploads, and the Terms name your email for takedown notices.
8. **Check the name "Whim"** for trademark conflicts before you invest in it.
9. **Watch for fake wants and scams.** You decide what to buy, and you pay for it. Review every listing, check the address looks real, and consider lowering the $500,000 price cap (it is in `server.js` and `index.html`).
10. **Check your inbox.** Reports, refund requests and privacy requests all go to BUSINESS_EMAIL. Aim to answer within 5 business days, as the Refund Policy says.
11. **Use a strong ADMIN_PASSWORD.** It protects people's email and addresses. If those ever leak, many states require you to notify the people affected.
12. **Do not present the earlier claude.ai preview page as the real site.** It shows made-up sample people and gifts. It is labeled as a demo, but do not share it as if it were real.

## Known limits

- Accessibility: automated checks catch only part of what matters. Try the site with a screen reader and by keyboard alone, and fix anything you find. The site does not claim full WCAG conformance.
- Pop-up gift notices disappear after a few seconds and can only be dismissed with a click. The same information stays in the "Just in" list, so nothing is lost.
- We store the time of consent, not which version of the text was shown. If you change the Terms, change the date in `legal.js`.
- The 18+ box is self-declared. There is no age verification.
