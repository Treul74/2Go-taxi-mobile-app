/**
 * 2Go support, legal and safety details shown in Help & Support, About and
 * the Safety Center.
 *
 * TODO(before App Store / Google Play submission): replace the placeholder
 * email, phone, WhatsApp and address with real, monitored contact details,
 * and update the same values in functions/legal.ts (the public web pages).
 */
export const COMPANY = {
  appName: '2Go',
  legalName: 'Opensea',
  ceo: 'Stephen Saviye',
  country: 'Zambia',
} as const;

/** Opensea's official website. */
export const COMPANY_WEBSITE = {
  home: 'https://openseas-website.vercel.app/',
  about: 'https://openseas-website.vercel.app/about',
  contact: 'https://openseas-website.vercel.app/contact',
} as const;

export const SUPPORT_CONTACT = {
  email: 'support@2go.zm',
  phone: '+260000000000',
  phoneDisplay: '+260 000 000 000',
  /** Digits only, international format, for wa.me links. */
  whatsapp: '260000000000',
  address: 'Zambezi, North-Western Province, Zambia',
  hours: 'Every day, 06:00 – 22:00',
} as const;

/** Public pages served by the `legal` edge function (also the store-listing URLs). */
const LEGAL_BASE_URL = 'https://j84tf6zh.function2.insforge.app/legal';

export const LEGAL_URLS = {
  privacy: `${LEGAL_BASE_URL}?page=privacy`,
  terms: `${LEGAL_BASE_URL}?page=terms`,
  guidelines: `${LEGAL_BASE_URL}?page=guidelines`,
  support: `${LEGAL_BASE_URL}?page=support`,
  deleteAccount: `${LEGAL_BASE_URL}?page=delete-account`,
} as const;

/** Zambia emergency numbers. Confirm locally before release. */
export const EMERGENCY_NUMBERS = [
  { id: 'emergency', label: 'Emergency (police, ambulance, fire)', number: '999' },
  { id: 'mobile', label: 'Emergency from any mobile', number: '112' },
  { id: 'fire', label: 'Fire brigade', number: '993' },
] as const;

/** Days between a deletion request and permanent deletion (matches request_account_deletion()). */
export const ACCOUNT_DELETION_GRACE_DAYS = 14;
