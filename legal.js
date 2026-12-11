'use strict';
/*
 * Legal pages for Whim: Privacy Policy, Terms, Refund Policy, Cookie Policy.
 * Your business details come from the BUSINESS_* settings, so nothing here needs editing for them.
 * Have a lawyer read these before you take payments. They describe what the site actually does today;
 * if you change how the site works, change the matching text here.
 */

const UPDATED = 'December 2, 2026';
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function bizBits(biz) {
  const todo = (label) => '<mark class="todo">[' + label + ' not set]</mark>';
  return {
    name: biz.name ? esc(biz.name) : todo('business name'),
    address: biz.address ? esc(biz.address) : '',
    addrBr: biz.address ? '<br>' + esc(biz.address) : '',
    byMail: biz.address ? ' or by mail at ' + esc(biz.address) : '',
    email: biz.email ? '<a href="mailto:' + esc(biz.email) + '">' + esc(biz.email) + '</a>' : todo('business email'),
    state: biz.state ? esc(biz.state) : todo('state'),
    complete: !!(biz.name && biz.email && biz.state),
  };
}

const PAGES = {
  privacy: { title: 'Privacy Policy', body: (b) => `
<p><strong>The short version.</strong> We collect only what we need to run the site, take gifts, and buy and send gift cards for wants. We do not use cookies or advertising trackers, and we do not use a third-party analytics service. We do not sell your information.</p>

<h2>Who we are</h2>
<p>${b.name} (&ldquo;Whim Gifts&rdquo;, &ldquo;Whim&rdquo;, &ldquo;we&rdquo;, &ldquo;us&rdquo;) runs this website. You can reach us at ${b.email}${b.byMail}.</p>

<h2>What we collect</h2>
<h3>If you post a want</h3>
<ul>
<li><strong>Shown publicly:</strong> your first name and initial, your city (optional), the want, its price and category, the link to the item that you provide, your pitch, and an optional photo with an optional description of it.</li>
<li><strong>Kept private:</strong> your email address. We use it only to contact you, to tell you when someone gives to your want, and to email you your gift card. We do not ask for a postal address.</li>
<li><strong>Shown publicly:</strong> a product photo that we find on the item link you give us. We do not save a copy. Our server fetches it from the store when someone views your listing, so the store sees our server, not the visitor.</li>
<li>The time you agreed to our Terms.</li>
</ul>
<h3>If you give</h3>
<ul>
<li><strong>Shown publicly:</strong> the name or handle you choose, the amount, which want you gave to, and an optional note. If you give anonymously, your name and note are not shown and you are not ranked.</li>
<li>The processing fee, the payment status, and reference numbers from our payment provider, Stripe.</li>
<li><strong>Card details:</strong> you enter these on a page hosted by Stripe. We never see or store your full card number. Stripe collects what it needs to take your payment. In our Stripe account we can see some of it, such as your email address, your name and the last four digits of your card, so we can handle receipts, refunds and disputes.</li>
</ul>
<h3>Automatically</h3>
<ul>
<li>Our hosting provider receives your IP address, browser type and the pages you request, as in any website&rsquo;s server logs.</li>
<li>We keep your IP address in the server&rsquo;s memory for a short time to limit spam and abuse. We do not save it in our database.</li>
<li>To count how many different people visit each day, we turn your IP address and browser type into a one-way code that cannot be reversed, and we delete that code the next day. We keep only the daily total. We do not count anyone whose browser sends a Do Not Track or Global Privacy Control signal.</li>
</ul>
<p>We do not collect your precise location, contacts, or marketing preferences. We do not knowingly collect information from children under 13.</p>

<h2>How we use it</h2>
<ul>
<li>To show wants, gifts and the leaderboard, and to run the site.</li>
<li>To take payments, prevent fraud, and handle refunds and disputes.</li>
<li>To buy and send gift cards for wants, and to contact people about them.</li>
<li>To review listings and keep the site safe.</li>
<li>To keep the financial records the law requires.</li>
<li>To answer messages and privacy requests.</li>
</ul>
<p>If you are in the EU or UK, our legal bases are: carrying out our agreement with you (running your listing or processing your gift), our legitimate interests in running a safe site and preventing fraud, and legal obligations such as tax records. We do not use your information for marketing, and we do not make automated decisions about you.</p>

<h2>Who we share it with</h2>
<ul>
<li><strong>Stripe</strong>, to process payments.</li>
${b.stockPhotos ? `<li><strong>Pexels</strong>, which receives the name of an item (for example &ldquo;Steam Deck&rdquo;) so it can find an example photo when the store has none.</li>\n` : ''}<li><strong>Render</strong>, which hosts the site, and <strong>Turso</strong>, which stores our database.</li>
<li><strong>Our email provider (Resend)</strong>, which sends our emails and receives the email address and message text for each one. <strong>Retailers and gift card sellers</strong>, which may receive your email address if we have them send the gift card straight to you.</li>
<li><strong>Professional advisers</strong> such as accountants and lawyers, and <strong>authorities</strong> when the law requires it.</li>
<li>A buyer, if the business is ever sold.</li>
</ul>
<p><strong>We do not sell your personal information and we do not share it for advertising.</strong> We have not done either in the past 12 months.</p>
<p><strong>What is public:</strong> the leaderboard and the &ldquo;Just in&rdquo; feed show the names, amounts and notes described above to anyone who visits. Search engines may index them. If you do not want your name shown, give anonymously.</p>

<h2>Cookies</h2>
<p>We do not use cookies or similar tracking on Whim. See our <a href="/cookies">Cookie Policy</a>. Because we do not track you across websites, we treat every visitor the same, including visitors who send a &ldquo;Do Not Track&rdquo; or Global Privacy Control signal.</p>

<h2>How long we keep it</h2>
<ul>
<li><strong>Postal address:</strong> we do not collect one. If we collected one before, we have deleted it.</li>
<li><strong>Email address and listing:</strong> kept until you ask us to delete them.</li>
<li><strong>Gift and payment records:</strong> kept as long as the law requires for tax, accounting and disputes, usually up to seven years.</li>
<li><strong>Server logs:</strong> kept by our hosting provider under its own schedule.</li>
</ul>

<h2>Your choices and rights</h2>
<p>Email us to ask to see what we hold about you, get a copy, correct it, delete it, or object to how we use it. If you delete your listing we remove your personal information and take the want down. We may need to keep payment records the law requires, and if you gave a gift we can change the name on it to &ldquo;Anonymous Legend&rdquo; and remove your note.</p>
<p>These rights apply to everyone who asks. If you live in the EU, UK, California or another place with privacy laws, you also have the rights those laws give you, including the right to complain to your local data protection authority. We will check it is really you by replying to the email address on file, and we will respond within 30 days where we can, and always within the time the law allows. If we say no, you can reply to ask us to look again.</p>

<h2>Security</h2>
<p>The site uses HTTPS. Your email address is never shown on the site, and only the site&rsquo;s administrator can see them. No system is perfectly secure, so we cannot promise absolute security.</p>

<h2>Where your information goes</h2>
<p>We run Whim from the United States, and our providers may process information in the United States and other countries. Where the law requires safeguards for international transfers, we rely on the ones our providers use, such as standard contractual clauses.</p>

<h2>Children</h2>
<p>Whim is not directed at children under 13. If you think a child under 13 has used it, email us and we will delete their information.</p>

<h2>Changes</h2>
<p>If we change this policy we will update the date at the top. If a change affects how we use your information in a significant way, we will tell you on the site.</p>

<h2>Contact</h2>
<p>${b.name}${b.addrBr}<br>${b.email}</p>` },

  terms: { title: 'Terms of Use', body: (b) => `
<p>These terms are the agreement between you and ${b.name} (&ldquo;Whim Gifts&rdquo;, &ldquo;Whim&rdquo;, &ldquo;we&rdquo;, &ldquo;us&rdquo;). By using Whim, posting a want or giving, you agree to them and to our <a href="/privacy">Privacy Policy</a> and <a href="/refunds">Refund Policy</a>. If you do not agree, do not use the site.</p>

<h2>1. Who can use Whim</h2>
<p>You must follow the law that applies to you.</p>

<h2>2. What Whim is, and is not</h2>
<ul>
<li>Whim lets people post things they want and lets others chip in toward them.</li>
<li><strong>Your gift is paid to Whim, not to the person with the want.</strong> The person does not receive cash. When a want is fully funded, we intend to buy a gift card for the store in the product link and email it to them. If a want is not fully funded within ${b.days} days of going live, it stops taking gifts and we buy a gift card for the amount that was given (not counting fees) and email that instead. If nothing was given, nothing is sent.</li>
<li><strong>Whim is not a charity or nonprofit.</strong> Gifts are not tax-deductible, and you receive nothing in return. Leaderboard spots, tiers and the pinned top strip are just for fun and have no cash value.</li>
<li>Whim is not a bank and does not hold money in trust. Payments are handled by Stripe.</li>
${b.pin ? `<li><strong>Optional pin fee.</strong> When you post a want you can choose to pay ${b.pinText} (plus the card processing fee) to have it shown first on the list for ${b.pinDays} days, starting when we approve it. The pin fee is paid to Whim. It is not a gift, it does not count toward your want, and it is not tax-deductible. Pinning does not promise that your want will be funded, and it does not change how we review listings.</li>` : ''}
${b.svc ? `<li><strong>Whim service fee.</strong> At checkout we add a service fee of ${b.svcText}. We keep it to cover the cost of running Whim. It does not go toward the want, and it is shown to you before you pay.</li>` : ''}
<li>We do not promise that any want will be fully funded, bought or sent by a particular date. We may choose the gift card or a close equivalent store, and decline or delay a purchase if we suspect fraud or a problem, the item is unlawful or unavailable, no gift card is available, or the price has changed. If we do not buy the gift card, we refund gifts as set out in the <a href="/refunds">Refund Policy</a>.</li>
</ul>

<h2>3. Posting a want</h2>
<p>When you post a want, you promise that:</p>
<ul>
<li>everything you write is true, and the want is for you;</li>
<li>the email address you give us is yours and you can receive the gift card there;</li>
<li>the item is legal to own, and is not a weapon, drug, adult item or anything else we choose to exclude;</li>
<li>it is a want, not an emergency or a basic need. If you need urgent help, please contact local services instead;</li>
<li>you are fine with us showing the product photo from the item link (it belongs to the store, and we only pass it through);</li>
<li>you will not include links in your pitch or name, advertising, or other people&rsquo;s personal information. The one link you add is the product page for the item, and it must show a price that matches your listing.</li>
</ul>
<p>We review listings and may approve, reject, edit or remove any of them at any time. Set your price to include tax and shipping. You have ${b.days} days from the day your want goes live to get it funded. If it falls short, you get a gift card for the amount raised, which will be less than your price. The funded amount is the value of the gift card, and gift cards cannot be exchanged for cash. If the store does not sell gift cards, we may send a gift card from a similar store, ask you to choose another way, or refund the gifts. Gifts and gift cards you receive may have tax consequences, and you are responsible for your own taxes.</p>

<h2>4. Giving</h2>
<ul>
<li>You pay by card through Stripe. ${b.svc ? 'A Whim service fee and a' : 'A'} card processing fee ${b.svc ? 'are' : 'is'} shown and added to your total before you pay.</li>
<li>Gifts are voluntary. Refunds are covered only by the <a href="/refunds">Refund Policy</a> and by any rights the law gives you.</li>
<li>The name or handle you enter, the amount and your note are shown publicly unless you give anonymously. Do not put personal information or anything unlawful in your note.</li>
</ul>

<h2>5. Your content</h2>
<p>You keep ownership of what you post. You give us a free, worldwide, non-exclusive licence to host, display and copy it for as long as it is on the site, and for backups and legal needs, so we can run Whim. You promise that you have the right to post it, including any photo. The product link on your listing takes people to a website we do not run. We do not control or endorse that site, its prices or its products, and we may remove a listing whose link is wrong, misleading or unsafe. Only upload photos you took or have permission to use, and do not upload anyone else&rsquo;s artwork, logos or photographs, or photos of other people without their permission.</p>

<h2>6. Copyright complaints</h2>
<p>If you believe something on Whim infringes your copyright, email ${b.email} with: your name and contact details; what the work is; where it appears on Whim; a statement that you believe in good faith that the use is not authorised; and a statement, under penalty of perjury, that your notice is accurate and that you own or act for the owner. We will remove material that is properly reported and may tell the person who posted it, who can send a counter-notice. We may end the access of people who repeatedly infringe.</p>

<h2>7. Using the site</h2>
<p>Do not use Whim for fraud, harassment, impersonation, or anything unlawful. Do not try to break, overload or scrape the site, avoid our limits, or access private areas.</p>

<h2>8. Other people&rsquo;s services</h2>
<p>Payments are subject to Stripe&rsquo;s own terms. We are not responsible for Stripe or for any store or courier we use.</p>

<h2>9. No warranty</h2>
<p>Whim is provided &ldquo;as is&rdquo; and &ldquo;as available.&rdquo; We review listings but we cannot verify every claim, and we do not promise that the site will always work or be free of errors. Some places do not allow these limits, so they may not apply to you.</p>

<h2>10. Limit of liability</h2>
<p>To the fullest extent the law allows, we are not liable for indirect, incidental or consequential losses, or for lost profits or data. Our total liability to you for anything connected to Whim is limited to the greater of $100 or the total you paid us in the 12 months before the claim. Nothing here limits liability that cannot be limited by law, or your rights as a consumer where the law gives you rights that cannot be waived.</p>

<h2>11. If you cause a claim</h2>
<p>If a claim is brought against us because of content you posted or because you broke these terms, you agree to cover our reasonable costs of dealing with it, to the extent the law allows.</p>

<h2>12. Ending</h2>
<p>You can stop using Whim at any time. We may suspend or end access, or remove content, if we think these terms were broken or to protect people or the site.</p>

<h2>13. Governing law</h2>
<p>These terms are governed by the laws of the State of ${b.state}, without regard to conflict-of-law rules, and disputes will be brought in the state or federal courts there, except where the law gives you the right to bring a claim elsewhere.</p>

<h2>14. Changes</h2>
<p>We may update these terms. The date above shows the current version. If you keep using Whim after a change, you accept it. Changes do not apply to gifts you have already made.</p>

<h2>15. Contact</h2>
<p>${b.name}${b.addrBr}<br>${b.email}</p>` },

  refunds: { title: 'Refund Policy', body: (b) => `
<p><strong>The short version.</strong> Your gift is used to buy a gift card, so it is final once the gift card has been sent. Until then you can ask for a refund, and we refund everything if we cannot buy the gift card.</p>

<h2>Before you pay</h2>
<p>Nothing is charged until you finish paying on the Stripe page. If you close it or cancel, you are not charged.</p>

<h2>When you get a full refund</h2>
<p>We refund the gift <strong>and the fees you paid</strong> (${b.svc ? 'the Whim service fee and ' : ''}the card processing fee), to the card you paid with, in these cases:</p>
<ul>
<li><strong>We cannot or will not buy the gift card.</strong> For example, the listing is removed, we suspect fraud, or the store does not sell gift cards. We start these refunds ourselves.</li>
<li><strong>You ask within 14 days of paying, and the gift card has not been sent yet.</strong></li>
<li><strong>There was a mistake.</strong> For example, a duplicate or unauthorised charge, or a wrong amount. Ask within 60 days.</li>
</ul>

<h2>When there is no refund</h2>
<p>A want that does not reach its goal is not a reason for a refund. After ${b.days} days we send the person a gift card for the amount given. Once we have sent the gift card for a want, the gift has been spent and cannot be refunded, except where the law says we must. If the email address on the listing was wrong, we cannot recover the gift card.</p>

${b.pin ? `<h2>Pin fees</h2>
<p>If you paid the optional pin fee and we reject or remove your want before it goes live, we refund the pin fee and its card processing fee. Once your want is live and pinned, the pin fee is not refundable, except for a mistake such as a duplicate or unauthorised charge, or where the law says we must.</p>
` : ''}<h2>How to ask</h2>
<p>Email ${b.email} with the name you used, the amount, the date and the want. We aim to reply within 5 business days. Refunds go back to your original card only. We start them promptly, and your bank may take 5&ndash;10 business days to show them.</p>

<h2>Disputes and chargebacks</h2>
<p>Please contact us first. We would rather fix it directly than have you go through a chargeback.</p>

<h2>Your legal rights</h2>
<p>This policy does not limit any rights you have under the law where you live.</p>

<h2>Contact</h2>
<p>${b.name}${b.addrBr}<br>${b.email}</p>` },

  cookies: { title: 'Cookie Policy', body: (b) => `
<p><strong>The short version.</strong> Whim does not use cookies or other tracking technology, so there is no cookie banner and nothing for you to accept or reject.</p>

<h2>What we use</h2>
<ul>
<li><strong>Cookies:</strong> none.</li>
<li><strong>Browser storage</strong> (such as localStorage): none. The site does not save anything in your browser.</li>
<li><strong>Analytics:</strong> no analytics service. We only count visitors per day, with no cookies and no tracking across days (see the Privacy Policy).</li>
<li><strong>Advertising or social media trackers:</strong> none.</li>
<li><strong>Outside fonts and embeds:</strong> none. The fonts are hosted on this site, so loading a page does not send your IP address to a font company.</li>
</ul>

<h2>Stripe</h2>
<p>When you give, you are sent to a payment page hosted by Stripe. That page is run by Stripe and may use cookies or similar technology for payment, security and fraud prevention. Those are governed by <a href="https://stripe.com/cookies-policy/legal" rel="noopener">Stripe&rsquo;s cookie policy</a>.</p>

<h2>Server logs</h2>
<p>Like every website, our hosting provider receives your IP address and the pages you request. This is described in our <a href="/privacy">Privacy Policy</a>.</p>

<h2>If this changes</h2>
<p>If we ever add analytics, advertising or anything else that needs your consent, we will update this page and ask for your permission first, before anything is set.</p>

<h2>Contact</h2>
<p>${b.name}${b.addrBr}<br>${b.email}</p>` },
};

const CSS = `
@font-face{font-family:"DM Sans";font-style:normal;font-weight:400;font-display:swap;src:url(/fonts/dm-sans-latin-400-normal.woff2) format("woff2")}
@font-face{font-family:"DM Sans";font-style:normal;font-weight:700;font-display:swap;src:url(/fonts/dm-sans-latin-700-normal.woff2) format("woff2")}
@font-face{font-family:"Bricolage Grotesque";font-style:normal;font-weight:800;font-display:swap;src:url(/fonts/bricolage-grotesque-latin-800-normal.woff2) format("woff2")}
*{box-sizing:border-box}
body{margin:0;background:#F1F4F2;color:#0D2A1F;font:18px/1.6 "DM Sans",system-ui,sans-serif}
.skip{position:absolute;left:8px;top:-80px;background:#0D2A1F;color:#fff;padding:10px 16px;border-radius:8px;font-weight:700}
.skip:focus{top:8px}
.wrap{max-width:760px;margin:0 auto;padding:0 20px}
header{border-bottom:2px solid #0D2A1F;padding:18px 0}
header .wrap{display:flex;flex-wrap:wrap;gap:10px 24px;align-items:baseline;justify-content:space-between}
.brand{font:800 30px "Bricolage Grotesque","Arial Black",system-ui,sans-serif;letter-spacing:-.04em;color:#0D2A1F;text-decoration:none}
nav{display:flex;flex-wrap:wrap;gap:6px 18px}
a{color:#17583F}
nav a{font-weight:700}
h1{font:800 clamp(34px,6vw,52px)/1.05 "Bricolage Grotesque","Arial Black",system-ui,sans-serif;letter-spacing:-.04em;margin:36px 0 4px}
h2{font-size:24px;margin:34px 0 6px;line-height:1.25}
h3{font-size:19px;margin:20px 0 4px}
.upd{color:#3E5A4B;margin:0 0 18px}
ul{padding-left:22px}li{margin:6px 0}
:focus-visible{outline:3px solid #B3261E;outline-offset:2px}
footer{border-top:2px solid #0D2A1F;margin-top:48px;padding:20px 0 40px;font-size:15px;color:#2F4A3C}
.todo{background:#FFE082;color:#4A3500;padding:0 4px;border-radius:4px}
@media (prefers-reduced-motion:reduce){*{animation:none!important;transition:none!important}}`;

function renderLegal(slug, biz, opts) {
  const page = PAGES[slug];
  if (!page) return null;
  const b = bizBits(biz || {});
  const sp = opts && Number(opts.servicePercent) > 0 ? Number(opts.servicePercent) : 0;
  const sf = opts && Number(opts.serviceFixed) > 0 ? Number(opts.serviceFixed) : 0;
  b.svc = sp > 0 || sf > 0;
  b.days = opts && Number(opts.fundingDays) > 0 ? Number(opts.fundingDays) : 90;
  const pp = opts && Number(opts.pinPrice) > 0 ? Number(opts.pinPrice) : 0;
  b.pin = pp > 0; b.pinText = '$' + pp.toFixed(2); b.pinDays = opts && Number(opts.pinDays) > 0 ? Number(opts.pinDays) : 7;
  b.stockPhotos = !!(opts && opts.stockPhotos);
  b.svcText = [sp > 0 ? sp + '% of your gift' : '', sf > 0 ? (sp > 0 ? 'plus ' : '') + '$' + sf.toFixed(2) : ''].filter(Boolean).join(' ');
  const nav = Object.keys(PAGES).map((k) => '<a href="/' + k + '"' + (k === slug ? ' aria-current="page"' : '') + '>' + PAGES[k].title + '</a>').join('');
  return '<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<title>' + page.title + ' | Whim Gifts</title><meta name="robots" content="index,follow"><style>' + CSS + '</style></head><body>' +
    '<a class="skip" href="#main">Skip to main content</a>' +
    '<header><div class="wrap"><a class="brand" href="/">whim gifts</a><nav aria-label="Legal">' + nav + '</nav></div></header>' +
    '<main id="main" class="wrap"><h1>' + page.title + '</h1><p class="upd">Last updated ' + UPDATED + '</p>' + page.body(b) + '</main>' +
    '<footer><div class="wrap">' + [b.name, b.address, b.email].filter(Boolean).join(', ') + '<br><a href="/">Back to Whim Gifts</a></div></footer></body></html>';
}

const businessComplete = (biz) => bizBits(biz || {}).complete;

module.exports = { renderLegal, businessComplete, PAGES, UPDATED };
