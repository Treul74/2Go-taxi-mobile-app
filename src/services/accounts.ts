import { AccountLookupError, interpretLookup } from '@/services/accountLookup';
import { insforge } from '@/lib/insforge';
import { useAuthStore } from '@/state/authStore';
import type { CustomerAccount, CustomerAccountStatus, DriverAccount, DriverStatus, UploadedDocument, VehicleType } from '@/types';

/**
 * Account lookups for the logged-in user.
 *
 * customers and drivers are separate tables: one person can hold a row in
 * both under the same email/phone. The signup-time "email/phone already
 * exists" check against customers (SignupScreen) must NOT be reused for the
 * Become a Driver flow — driver eligibility is checked against drivers only.
 */

interface CustomerRow {
  id: string;
  auth_id: string;
  first_name: string | null;
  last_name: string | null;
  email: string | null;
  phone_number: string | null;
  account_status: CustomerAccountStatus;
  profile_photo_url: string | null;
  profile_photo_key: string | null;
}

interface DriverRow {
  id: string;
  auth_id: string;
  first_name: string;
  last_name: string;
  email: string;
  phone_number: string;
  account_status: DriverAccount['accountStatus'];
  vehicle_type: VehicleType;
  profile_photo_url: string | null;
  profile_photo_key: string | null;
  delivery_enabled: boolean;
}

// insforge.auth.getCurrentUser() cannot be used here: in isServerMode
// (mobile), the SDK's internal tokenManager is never populated by
// signInWithPassword/verifyEmail/refreshSession, so getCurrentUser() always
// resolves to a null user even with a valid session. authStore captures the
// user id directly from those response bodies instead — see authStore.ts.
function getAuthUserId(): string | null {
  return useAuthStore.getState().authUserId;
}

export { AccountLookupError };

/**
 * Customer profile of the logged-in user.
 * Resolves to the account, or null ONLY when the query succeeded and no row
 * exists. Throws AccountLookupError for anything that is not a definite answer.
 */
export async function lookupCustomerAccount(): Promise<CustomerAccount | null> {
  const authId = getAuthUserId();
  // No local user id says nothing about the account — never report "not found".
  if (!authId) throw new AccountLookupError('auth', new Error('No signed-in user id'));

  const data = interpretLookup(
    await insforge.database
      .from('customers')
    .select('id, auth_id, first_name, last_name, email, phone_number, account_status, profile_photo_url, profile_photo_key')
    .eq('auth_id', authId)
    .maybeSingle<CustomerRow>()
  );
  if (!data) return null;

  return {
    id: data.id,
    authId: data.auth_id,
    firstName: data.first_name ?? '',
    lastName: data.last_name ?? '',
    email: data.email ?? '',
    phoneNumber: data.phone_number ?? '',
    accountStatus: data.account_status,
    profilePhotoUrl: data.profile_photo_url,
    profilePhotoKey: data.profile_photo_key,
  };
}

/**
 * Driver profile of the logged-in user: the account, null when the user has
 * never applied (query succeeded, no row), or AccountLookupError.
 */
export async function lookupDriverAccount(): Promise<DriverAccount | null> {
  const authId = getAuthUserId();
  if (!authId) throw new AccountLookupError('auth', new Error('No signed-in user id'));

  const data = interpretLookup(
    await insforge.database
      .from('drivers')
    .select('id, auth_id, first_name, last_name, email, phone_number, account_status, vehicle_type, profile_photo_url, profile_photo_key, delivery_enabled')
    .eq('auth_id', authId)
    .maybeSingle<DriverRow>()
  );
  if (!data) return null;

  return {
    id: data.id,
    authId: data.auth_id,
    firstName: data.first_name,
    lastName: data.last_name,
    email: data.email,
    phoneNumber: data.phone_number,
    accountStatus: data.account_status,
    vehicleType: data.vehicle_type,
    profilePhotoUrl: data.profile_photo_url,
    profilePhotoKey: data.profile_photo_key,
    deliveryEnabled: data.delivery_enabled,
  };
}

/** Customer profile of the currently logged-in user, or null if none / unavailable. */
export async function fetchCustomerAccount(): Promise<CustomerAccount | null> {
  try {
    return await lookupCustomerAccount();
  } catch (e) {
    if (e instanceof AccountLookupError) return null;
    throw e;
  }
}

/**
 * Driver profile of the currently logged-in user, or null if they have never
 * applied (or the lookup was unavailable — createDriverProfile below treats
 * that through its own insert error, never as a duplicate).
 */
export async function fetchDriverAccount(): Promise<DriverAccount | null> {
  try {
    return await lookupDriverAccount();
  } catch (e) {
    if (e instanceof AccountLookupError) return null;
    throw e;
  }
}

/**
 * Persists the driver's online/offline availability to InsForge. The slide
 * toggle only flips the UI after this resolves successfully.
 */
export async function setDriverStatus(
  driverId: string,
  status: DriverStatus
): Promise<string | null> {
  const { error } = await insforge.database
    .from('drivers')
    .update({ driver_status: status })
    .eq('id', driverId);

  return error ? error.message : null;
}

/**
 * Persists the driver's Delivery opt-in. RLS (drivers_update_own) already
 * restricts this to the caller's own row -- eq('id', driverId) here is the
 * same belt-and-suspenders pattern setDriverStatus above uses, not the only
 * guard. Disabling this never cancels or affects an order the driver
 * already holds: dispatch_next() and accept_dispatch_offer_core() only
 * consult delivery_enabled when choosing a driver for a *future* offer (see
 * migrations/20261214170000_global-driver-commitment-one-active-order.sql).
 */
export async function setDriverDeliveryPreference(
  driverId: string,
  enabled: boolean
): Promise<string | null> {
  const { error } = await insforge.database
    .from('drivers')
    .update({ delivery_enabled: enabled })
    .eq('id', driverId);

  return error ? error.message : null;
}

export interface CreateDriverProfileInput {
  firstName: string;
  lastName: string;
  email: string;
  phone: string;
  vehicleMake: string;
  vehicleModel: string;
  vehicleYear: string;
  licensePlate: string;
  vehicleType: VehicleType;
  documents: {
    driverLicense: UploadedDocument;
    vehicleRegistration: UploadedDocument;
    insurance: UploadedDocument;
    // key is null when reusing the customer profile photo (no re-upload)
    profilePhoto: UploadedDocument;
  };
}

/**
 * Creates the drivers row for the logged-in user (account_status defaults to
 * 'pending' — approval is an admin action). Returns the created account or an
 * error message. Never consults the customers table.
 */
export async function createDriverProfile(
  input: CreateDriverProfileInput
): Promise<{ account: DriverAccount | null; errorMessage: string | null }> {
  const authId = await getAuthUserId();
  if (!authId) {
    return { account: null, errorMessage: 'You need to be signed in to become a driver.' };
  }

  const year = parseInt(input.vehicleYear, 10);
  // Everything else (account_status 'pending', driver_status 'offline',
  // rating/ride counters/earnings at 0, null location, timestamps) comes from
  // the table defaults — the client never sends those fields.
  const row = {
    auth_id: authId,
    first_name: input.firstName,
    last_name: input.lastName,
    email: input.email,
    phone_number: input.phone,
    vehicle_make: input.vehicleMake,
    vehicle_model: input.vehicleModel,
    vehicle_year: Number.isNaN(year) ? null : year,
    license_plate: input.licensePlate,
    vehicle_type: input.vehicleType,
    drivers_license_url: input.documents.driverLicense.url,
    drivers_license_key: input.documents.driverLicense.key,
    vehicle_registration_url: input.documents.vehicleRegistration.url,
    vehicle_registration_key: input.documents.vehicleRegistration.key,
    insurance_certificate_url: input.documents.insurance.url,
    insurance_certificate_key: input.documents.insurance.key,
    profile_photo_url: input.documents.profilePhoto.url,
    profile_photo_key: input.documents.profilePhoto.key,
  };

  // drivers.auth_id is UNIQUE, so a rejected applicant re-applying must
  // update their existing row (back to pending review) rather than insert.
  const existing = await fetchDriverAccount();
  if (existing && existing.accountStatus !== 'rejected') {
    return {
      account: existing,
      errorMessage:
        existing.accountStatus === 'suspended'
          ? 'Your driver account is suspended. Please contact support.'
          : 'You already have a driver profile.',
    };
  }

  const query = existing
    ? insforge.database
        .from('drivers')
        .update({ ...row, account_status: 'pending' })
        .eq('auth_id', authId)
    : insforge.database.from('drivers').insert([row]);

  const { data, error } = await query
    .select('id, auth_id, first_name, last_name, email, phone_number, account_status, vehicle_type, profile_photo_url, profile_photo_key')
    .single<DriverRow>();

  if (error || !data) {
    return {
      account: null,
      errorMessage: error?.message ?? 'Could not create your driver profile. Please try again.',
    };
  }

  return {
    account: {
      id: data.id,
      authId: data.auth_id,
      firstName: data.first_name,
      lastName: data.last_name,
      email: data.email,
      phoneNumber: data.phone_number,
      accountStatus: data.account_status,
      vehicleType: data.vehicle_type,
      profilePhotoUrl: data.profile_photo_url,
      profilePhotoKey: data.profile_photo_key,
      // Not selected above: a new or re-applying profile always starts
      // Delivery-disabled (the column's own DB default), so there's nothing
      // to read back here.
      deliveryEnabled: false,
    },
    errorMessage: null,
  };
}
