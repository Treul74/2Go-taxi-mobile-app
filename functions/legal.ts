import { createClient } from 'npm:@insforge/sdk';

/**
 * Public 2Go web pages required by the App Store and Google Play:
 *
 *   ?page=privacy          Privacy Policy (store listing "Privacy policy URL")
 *   ?page=terms            Terms of Service
 *   ?page=guidelines       Community Guidelines
 *   ?page=support          Support / contact page (App Store "Support URL")
 *   ?page=delete-account   Account deletion request (Play Console "Delete
 *                          account URL"): the user signs in with their 2Go
 *                          email + password and the same 14-day deletion the
 *                          app uses is scheduled via request_account_deletion().
 *
 * The app opens these same pages, so this file is the single source of the
 * legal text. Edit CONTACT below before submitting to the stores.
 */

// ---------------------------------------------------------------------------
// Business details -- keep in sync with src/constants/support.ts
// TODO(before store submission): replace the placeholder email, phone and
// address with real, monitored contact details.
// ---------------------------------------------------------------------------
const CONTACT = {
  company: 'Opensea',
  ceo: 'Stephen Saviye',
  appName: '2Go',
  email: 'support@2go.zm',
  phone: '+260 000 000 000',
  address: 'Zambezi, North-Western Province, Zambia',
  country: 'Zambia',
  website: 'https://openseas-website.vercel.app/',
  websiteAbout: 'https://openseas-website.vercel.app/about',
  websiteContact: 'https://openseas-website.vercel.app/contact',
};

const UPDATED = '14 December 2026';
const GRACE_DAYS = 14;

function esc(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
}

function layout(title: string, body: string): Response {
  const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)} | ${CONTACT.appName}</title>
<style>
  :root { --navy:#26344F; --accent:#FE5035; --bg:#E7F1F9; --slate:#7B8387; --error:#EF4444; --success:#00D26A; }
  * { box-sizing: border-box; }
  body { margin:0; background:var(--bg); color:var(--navy); font:16px/1.6 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif; }
  header { background:var(--navy); color:#fff; padding:20px; }
  header a { color:#fff; text-decoration:none; font-weight:700; font-size:20px; }
  main { max-width:760px; margin:24px auto; background:#fff; border-radius:24px; padding:28px; }
  h1 { margin-top:0; font-size:26px; }
  h2 { font-size:19px; margin-top:28px; }
  p, li { color:var(--navy); }
  .muted { color:var(--slate); font-size:14px; }
  a { color:var(--accent); }
  label { display:block; font-weight:600; margin-top:16px; }
  input, textarea { width:100%; padding:12px 14px; margin-top:6px; border:1px solid #E2E8F0; border-radius:14px; font-size:16px; color:var(--navy); }
  button { margin-top:22px; width:100%; padding:14px; border:0; border-radius:999px; background:var(--accent); color:#fff; font-size:16px; font-weight:700; cursor:pointer; }
  .notice { padding:14px 16px; border-radius:14px; margin:16px 0; }
  .ok { background:#E6FBF0; } .err { background:#FDECEC; color:var(--error); }
  nav a { margin-right:14px; }
  footer { text-align:center; color:var(--slate); font-size:13px; padding:0 20px 32px; }
</style>
</head>
<body>
<header><a href="?page=support">${CONTACT.appName}</a></header>
<main>${body}</main>
<footer>&copy; ${new Date().getFullYear()} <a href="${CONTACT.website}">${CONTACT.company}</a>. ${CONTACT.appName} is operated by ${CONTACT.company}, ${esc(CONTACT.country)}.<br>
<nav><a href="?page=privacy">Privacy</a><a href="?page=terms">Terms</a><a href="?page=guidelines">Community Guidelines</a><a href="?page=delete-account">Delete account</a></nav></footer>
</body></html>`;
  return new Response(html, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } });
}

const contactBlock = `<p>${CONTACT.company} (operator of ${CONTACT.appName})<br>
Email: <a href="mailto:${CONTACT.email}">${CONTACT.email}</a><br>
Phone: ${CONTACT.phone}<br>
Address: ${esc(CONTACT.address)}<br>
Website: <a href="${CONTACT.website}">${CONTACT.website.replace(/^https:\/\//, '').replace(/\/$/, '')}</a> &middot; <a href="${CONTACT.websiteAbout}">About ${CONTACT.company}</a> &middot; <a href="${CONTACT.websiteContact}">Contact form</a></p>`;

// ---------------------------------------------------------------------------
// Privacy Policy
// ---------------------------------------------------------------------------
const privacy = `
<h1>Privacy Policy</h1>
<p class="muted">Last updated: ${UPDATED}</p>
<p>This Privacy Policy explains how ${CONTACT.company} ("we", "us"), the operator of the ${CONTACT.appName} app, collects, uses, shares and protects your personal information when you use ${CONTACT.appName} to request rides or deliveries, or to drive with ${CONTACT.appName}. We process personal data in line with the Data Protection Act No. 3 of 2021 of Zambia.</p>

<h2>1. Information we collect</h2>
<p><strong>Account information.</strong> Your name, email address, phone number, country code, password (stored only in encrypted form by our authentication provider), and optionally your gender, age and profile photo.</p>
<p><strong>Driver information.</strong> If you apply to drive: date of birth, National Registration Card (NRC) number, residential address, driving licence, vehicle registration, insurance certificate, vehicle details (type, make, model, year, colour, plate number) and photos of these documents.</p>
<p><strong>Location.</strong> Customers: your location while you use the app, to set pickup points, show nearby drivers and track your trip. Drivers: your precise location while you are online or on a trip, <em>including when the app is closed or not in use</em>, so we can send you nearby requests, share your position with your customer and calculate fares. We stop collecting driver location when you go offline.</p>
<p><strong>Trip and delivery information.</strong> Pickup and drop-off addresses and coordinates, route, distance, duration, fare, payment method, cancellations, and for deliveries the recipient's name and phone number and package notes.</p>
<p><strong>Communications.</strong> Messages you send to your driver or customer in the in-app chat, and messages you send to our support team.</p>
<p><strong>Ratings and feedback.</strong> Ratings and comments you give or receive after a trip.</p>
<p><strong>Device information.</strong> A push-notification token, app version and basic diagnostic information needed to keep the app working.</p>
<p><strong>Contacts (optional).</strong> If you choose "book for someone else", the app reads only the contact you pick; we do not upload your address book.</p>

<h2>2. How we use your information</h2>
<ul>
<li>To create and manage your account and verify drivers.</li>
<li>To match customers with nearby drivers, provide navigation, live trip tracking and estimated arrival times.</li>
<li>To calculate fares, process payments, driver earnings and service credits, and issue receipts.</li>
<li>To let customers and drivers contact each other about an active trip.</li>
<li>To provide customer support, investigate safety reports and resolve disputes.</li>
<li>To keep ${CONTACT.appName} safe: preventing fraud, enforcing our Terms and Community Guidelines.</li>
<li>To send service notifications about your trips and account.</li>
<li>To comply with legal obligations.</li>
</ul>
<p>We do not sell your personal information and we do not use it for third-party advertising.</p>

<h2>3. How we share your information</h2>
<ul>
<li><strong>Between customers and drivers:</strong> during a trip, the customer sees the driver's first name, photo, rating, vehicle details and live location; the driver sees the customer's first name, rating, pickup and drop-off points. Phone calls and chat are available only for the active trip.</li>
<li><strong>Service providers:</strong> our cloud backend provider (InsForge) for hosting, database, authentication and file storage, and Google Maps Platform for maps, address search, routing and distance calculation. They process data only on our instructions.</li>
<li><strong>Authorities:</strong> when required by Zambian law, a court order, or to protect someone's life or safety.</li>
<li><strong>Business transfers:</strong> if ${CONTACT.company} is involved in a merger or sale, your information may transfer to the new operator under this policy.</li>
</ul>

<h2>4. How long we keep your information</h2>
<p>We keep your account information while your account is open. When you delete your account (see section 6), we permanently delete your profile, saved places, chat messages you sent, ratings, driver documents and uploaded photos. We keep records of completed trips and payments, with your name and contact details removed, for as long as required for accounting, tax, fraud prevention and legal purposes.</p>

<h2>5. Security</h2>
<p>Data is sent over encrypted connections (HTTPS). Access to personal data is restricted by account-level security rules, and driver documents are stored privately. No system is perfectly secure, so please keep your password private.</p>

<h2>6. Your rights and choices</h2>
<ul>
<li><strong>Access and correction:</strong> view and edit your profile in the app under Account &gt; Profile.</li>
<li><strong>Location:</strong> you can turn off location permission in your phone's settings; ride and driving features will not work without it.</li>
<li><strong>Account deletion:</strong> in the app go to Account &gt; Settings &gt; Delete Account, or use our <a href="?page=delete-account">web deletion page</a>. Your account is scheduled for permanent deletion after ${GRACE_DAYS} days. If you sign back in during those ${GRACE_DAYS} days, the deletion is cancelled. After ${GRACE_DAYS} days the deletion cannot be undone.</li>
<li><strong>Other requests:</strong> to ask for a copy of your data, object to processing or make a complaint, contact us below. You may also complain to the Office of the Data Protection Commissioner of Zambia.</li>
</ul>

<h2>7. Children</h2>
<p>You must be at least 18 years old to create a ${CONTACT.appName} account. We do not knowingly collect information from children. Minors may only travel when an adult account holder books the trip and remains responsible for them.</p>

<h2>8. Changes to this policy</h2>
<p>We may update this policy. We will show the new date above and, for significant changes, notify you in the app.</p>

<h2>9. Contact us</h2>
${contactBlock}`;

// ---------------------------------------------------------------------------
// Terms of Service
// ---------------------------------------------------------------------------
const terms = `
<h1>Terms of Service</h1>
<p class="muted">Last updated: ${UPDATED}</p>
<p>These Terms govern your use of the ${CONTACT.appName} app operated by ${CONTACT.company}. By creating an account you agree to these Terms, our <a href="?page=privacy">Privacy Policy</a> and our <a href="?page=guidelines">Community Guidelines</a>.</p>

<h2>1. The service</h2>
<p>${CONTACT.appName} is a technology platform that connects customers who want a ride or a delivery with independent drivers using motorbikes, cars, tricycles and trucks. Drivers are independent service providers, not employees of ${CONTACT.company}.</p>

<h2>2. Eligibility and accounts</h2>
<ul>
<li>You must be at least 18 years old and able to enter a binding agreement.</li>
<li>Provide accurate information and keep it up to date. You are responsible for activity on your account and for keeping your password secret.</li>
<li>Every account starts as a Customer account. To drive, you must apply in the app and be approved by ${CONTACT.appName}. We may refuse or remove driver approval.</li>
</ul>

<h2>3. Fares and payments</h2>
<ul>
<li>The app shows a fare estimate before you book. The final fare is based on distance, time, waiting time and the vehicle class, and may differ from the estimate if the route or trip changes.</li>
<li>Fares are charged in Zambian Kwacha (ZMW). Pay using the method selected for the trip.</li>
<li>Cancellation fees may apply if you cancel after a driver has been assigned or after the driver has arrived.</li>
<li>If you believe you were charged incorrectly, report it within 7 days under Account &gt; Help &amp; Support &gt; Payment Issues.</li>
</ul>

<h2>4. Deliveries</h2>
<p>You must not send illegal, dangerous, stolen or prohibited items, including weapons, drugs, explosives, flammable materials, live animals, cash or items requiring a special licence. Package contents are your responsibility, and drivers may refuse a package they reasonably believe breaks these rules.</p>

<h2>5. Your conduct</h2>
<p>Treat everyone with respect and follow the <a href="?page=guidelines">Community Guidelines</a>. Do not damage vehicles, harass, threaten or discriminate, misuse the app, or use it for unlawful purposes.</p>

<h2>6. Driver obligations</h2>
<p>Drivers must hold a valid licence, registration and insurance, keep their vehicle roadworthy, obey traffic laws, never drive under the influence, and keep their documents up to date in the app.</p>

<h2>7. Ratings</h2>
<p>Customers and drivers rate each other after trips. Accounts with consistently low ratings or safety reports may be restricted.</p>

<h2>8. Suspension and termination</h2>
<p>We may suspend or close accounts that break these Terms, put others at risk, or commit fraud. You may delete your account at any time (see the Privacy Policy, section 6).</p>

<h2>9. Liability</h2>
<p>To the extent permitted by Zambian law, ${CONTACT.company} is not liable for indirect losses or for the acts of independent drivers or customers. Nothing in these Terms limits liability that cannot be limited by law.</p>

<h2>10. Changes</h2>
<p>We may update these Terms. Continuing to use ${CONTACT.appName} after changes are posted means you accept them.</p>

<h2>11. Governing law</h2>
<p>These Terms are governed by the laws of the Republic of Zambia, and disputes are subject to the courts of Zambia.</p>

<h2>12. Contact</h2>
${contactBlock}`;

// ---------------------------------------------------------------------------
// Community Guidelines
// ---------------------------------------------------------------------------
const guidelines = `
<h1>Community Guidelines</h1>
<p class="muted">Last updated: ${UPDATED}</p>
<p>${CONTACT.appName} works because customers and drivers trust each other. These guidelines apply to everyone using the app.</p>
<h2>Respect everyone</h2>
<ul><li>No harassment, threats, abusive language or sexual comments, in person or in chat.</li>
<li>No discrimination based on tribe, race, religion, gender, disability or any other characteristic.</li>
<li>Respect personal space and property.</li></ul>
<h2>Stay safe</h2>
<ul><li>Drivers: never drive under the influence, follow traffic laws and the speed limit, and keep helmets available for motorbike customers.</li>
<li>Customers: wear a seatbelt or helmet, check the plate number and driver photo before getting in.</li>
<li>Only the booked customer and their companions may travel; respect the vehicle's capacity.</li></ul>
<h2>Use chat and calls only for the trip</h2>
<p>Contact details shared through ${CONTACT.appName} must only be used for the current trip. Do not contact people after the trip ends.</p>
<h2>No fraud</h2>
<p>No fake accounts, fake trips, fare manipulation, or sharing accounts.</p>
<h2>Report problems</h2>
<p>Report unsafe or offensive behaviour from the chat screen (Report) or under Account &gt; Help &amp; Support &gt; Safety Center. We review every report and may suspend accounts that break these rules. In an emergency, call 999 (or 112 from a mobile phone) first.</p>`;

// ---------------------------------------------------------------------------
// Support page
// ---------------------------------------------------------------------------
const support = `
<h1>${CONTACT.appName} Help &amp; Support</h1>
<p>The fastest way to get help is inside the app: <strong>Account &gt; Help &amp; Support</strong>. You can report ride, payment, delivery, account and safety problems there, linked to the trip in question.</p>
<h2>Contact us</h2>
${contactBlock}
<h2>Emergencies</h2>
<p>Emergency (police, ambulance, fire): <strong>999</strong>, or <strong>112</strong> from a mobile phone. Fire brigade: 993. Call emergency services first, then tell us.</p>
<h2>Useful links</h2>
<ul>
<li><a href="?page=privacy">Privacy Policy</a></li>
<li><a href="?page=terms">Terms of Service</a></li>
<li><a href="?page=guidelines">Community Guidelines</a></li>
<li><a href="?page=delete-account">Delete your ${CONTACT.appName} account</a></li>
</ul>`;

// ---------------------------------------------------------------------------
// Account deletion request page
// ---------------------------------------------------------------------------
function deletionForm(notice = '', email = ''): Response {
  return layout('Delete your account', `
<h1>Delete your ${CONTACT.appName} account</h1>
<p>You can delete your account in the app under <strong>Account &gt; Settings &gt; Delete Account</strong>, or here by signing in with your ${CONTACT.appName} email and password.</p>
<h2>What happens</h2>
<ul>
<li>Your account is scheduled for permanent deletion <strong>${GRACE_DAYS} days</strong> after your request.</li>
<li>If you sign in to ${CONTACT.appName} again during those ${GRACE_DAYS} days, the deletion is cancelled and your account stays active.</li>
<li>After ${GRACE_DAYS} days we permanently delete your profile, phone number, email, saved places, ratings, chat messages you sent, driver documents and photos. This cannot be undone.</li>
<li>Records of completed trips and payments are kept without your name or contact details, as required for accounting, tax and fraud prevention.</li>
<li>You can't delete your account while a ride or delivery is in progress.</li>
</ul>
${notice}
<form method="POST" action="?page=delete-account">
  <label for="email">Email</label>
  <input id="email" name="email" type="email" autocomplete="email" required value="${esc(email)}">
  <label for="password">Password</label>
  <input id="password" name="password" type="password" autocomplete="current-password" required>
  <label for="reason">Why are you leaving? (optional)</label>
  <textarea id="reason" name="reason" rows="3" maxlength="500"></textarea>
  <button type="submit">Request account deletion</button>
</form>
<p class="muted">Forgot your password? Reset it in the ${CONTACT.appName} app, or email <a href="mailto:${CONTACT.email}">${CONTACT.email}</a> from the address on your account.</p>`);
}

async function handleDeletionRequest(req: Request): Promise<Response> {
  const form = await req.formData().catch(() => null);
  const email = String(form?.get('email') ?? '').trim().toLowerCase();
  const password = String(form?.get('password') ?? '');
  const reason = String(form?.get('reason') ?? '').trim().slice(0, 500);

  if (!email || !password) {
    return deletionForm('<div class="notice err">Enter your email and password.</div>', email);
  }

  const baseUrl = Deno.env.get('INSFORGE_BASE_URL');
  const anon = createClient({ baseUrl, anonKey: Deno.env.get('ANON_KEY'), isServerMode: true });
  const { data: session, error: signInError } = await anon.auth.signInWithPassword({ email, password });
  const accessToken = (session as { accessToken?: string } | null)?.accessToken;
  if (signInError || !accessToken) {
    return deletionForm('<div class="notice err">That email and password don\'t match a 2Go account.</div>', email);
  }

  const user = createClient({ baseUrl, accessToken, isServerMode: true });
  const { data: scheduledFor, error } = await user.database.rpc('request_account_deletion', {
    p_reason: reason || null,
    p_source: 'web',
  });

  if (error) {
    const message = error.message?.includes('current trip')
      ? 'Finish or cancel your current trip before deleting your account.'
      : 'We could not schedule the deletion. Please try again or contact support.';
    return deletionForm(`<div class="notice err">${esc(message)}</div>`, email);
  }

  const when = new Date(String(scheduledFor)).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' });
  return layout('Deletion scheduled', `
<h1>Your deletion request was received</h1>
<div class="notice ok">Your ${CONTACT.appName} account (${esc(email)}) will be permanently deleted on <strong>${esc(when)}</strong>.</div>
<p>If you change your mind, simply sign in to the ${CONTACT.appName} app before that date and the deletion will be cancelled.</p>
<p>Questions? Contact <a href="mailto:${CONTACT.email}">${CONTACT.email}</a>.</p>`);
}

export default async function (req: Request): Promise<Response> {
  const url = new URL(req.url);
  const page = url.searchParams.get('page') ?? 'support';

  if (page === 'delete-account') {
    if (req.method === 'POST') return handleDeletionRequest(req);
    return deletionForm();
  }
  if (req.method !== 'GET') return new Response('Method Not Allowed', { status: 405 });

  switch (page) {
    case 'privacy':
      return layout('Privacy Policy', privacy);
    case 'terms':
      return layout('Terms of Service', terms);
    case 'guidelines':
      return layout('Community Guidelines', guidelines);
    default:
      return layout('Help & Support', support);
  }
}
