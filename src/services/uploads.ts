import { Platform } from 'react-native';
import { insforge } from '@/lib/insforge';
import { useAuthStore } from '@/state/authStore';
import type { UploadedDocument } from '@/types';

export type DriverDocumentType =
  | 'driverLicense'
  | 'vehicleRegistration'
  | 'insurance'
  | 'profilePhoto';

// Verification documents live in a private bucket (owner-only read via
// storage RLS); profile photos are public so they can render anywhere in
// the app without signed URLs.
const DOCUMENT_BUCKETS: Record<DriverDocumentType, string> = {
  driverLicense: 'driver-documents',
  vehicleRegistration: 'driver-documents',
  insurance: 'driver-documents',
  profilePhoto: 'profile-photos',
};

export const PROFILE_PHOTOS_BUCKET = 'profile-photos';

export interface LocalFileOptions {
  fileName?: string | null;
  mimeType?: string | null;
}

function fileExtension(nameOrUri: string, mimeType?: string): string {
  const fromName = nameOrUri.split('?')[0].split('.').pop();
  if (fromName && fromName.length <= 5 && !fromName.includes('/')) {
    return fromName.toLowerCase();
  }
  if (mimeType?.includes('pdf')) return 'pdf';
  if (mimeType?.includes('png')) return 'png';
  return 'jpg';
}

/**
 * Core upload: reads a locally picked file (expo-image-picker /
 * expo-document-picker URI) and sends it to InsForge storage under
 * `{authId}/{keyPrefix}-{timestamp}.{ext}`. Keys are timestamped (never
 * overwritten in place) so a changed photo always gets a fresh URL and no
 * stale image cache can survive; callers delete the old object afterwards.
 */
async function uploadLocalFile(
  bucket: string,
  keyPrefix: string,
  localUri: string,
  options?: LocalFileOptions
): Promise<{ document: UploadedDocument | null; errorMessage: string | null; requiresReauth?: boolean }> {
  // insforge.auth.getCurrentUser() cannot be used here: in isServerMode
  // (mobile), the SDK's internal tokenManager is never populated by
  // signInWithPassword/verifyEmail/refreshSession, so getCurrentUser() always
  // resolves to a null user even with a valid session. authStore captures the
  // user id directly from those response bodies instead — see authStore.ts
  // and the identical pattern in services/accounts.ts.
  const authId = useAuthStore.getState().authUserId;
  if (!authId) {
    return {
      document: null,
      errorMessage: 'Your session has expired. Please sign in again.',
      requiresReauth: true,
    };
  }

  let blob: Blob;
  try {
    const response = await fetch(localUri);
    blob = await response.blob();
  } catch {
    return { document: null, errorMessage: 'Could not read the selected file. Please try again.' };
  }
  if (!blob.size) {
    return { document: null, errorMessage: 'The selected file is empty. Please choose another file.' };
  }

  const mimeType = options?.mimeType || blob.type || 'application/octet-stream';
  const ext = fileExtension(options?.fileName || localUri, mimeType);
  const key = `${authId}/${keyPrefix}-${Date.now()}.${ext}`;

  // The SDK sends the file via FormData using the GLOBAL fetch, which in Expo
  // SDK 58 is expo/fetch. expo/fetch encodes Blob parts but rejects React
  // Native's { uri, name, type } descriptor ("Unsupported FormDataPart
  // implementation"), so native sends a real Blob too. The blob read from the
  // picked file can carry an empty/wrong type, and the SDK reads .type/.size
  // off it for the upload strategy and the multipart part header, so it is
  // re-typed with slice() (no copy) and given the filename (expo's FormData
  // keeps an existing .name). Web keeps passing the blob untouched.
  let file: Blob = blob;
  if (Platform.OS !== 'web') {
    try {
      file = blob.type === mimeType ? blob : blob.slice(0, blob.size, mimeType);
      (file as Blob & { name?: string }).name = options?.fileName || `${keyPrefix}.${ext}`;
    } catch {
      return {
        document: null,
        errorMessage: 'Could not prepare the selected file for upload. Please try again.',
      };
    }
  }

  // The key is fixed above, so every attempt targets the same object: a retry
  // can never create a second stored file or a second document reference.
  // Expired access tokens are refreshed and replayed by lib/authFetch.ts.
  let { data, error } = await insforge.storage.from(bucket).upload(key, file);

  // The storage host answered the signed-URL upload with 403. The SDK only
  // keeps the status text ("Forbidden"), so this CANNOT be proven to be an
  // expired URL (a policy/permission denial looks the same). Retrying is safe
  // regardless — same fixed key, fresh upload strategy, no DB write — and is
  // bounded to ONE extra attempt. A repeat 403 is surfaced to the user as is.
  if (error && error.statusCode === 403 && /upload to storage failed/i.test(error.message)) {
    ({ data, error } = await insforge.storage.from(bucket).upload(key, file));
  }

  if (error?.statusCode === 401) {
    // Refresh already failed (authFetch tried once) — the session is gone.
    return {
      document: null,
      errorMessage: 'Your session has expired. Please sign in again.',
      requiresReauth: true,
    };
  }

  if (error || !data) {
    return {
      document: null,
      errorMessage: error?.message ?? 'Upload failed. Check your connection and try again.',
    };
  }

  return { document: { url: data.url, key: data.key }, errorMessage: null };
}

/**
 * Uploads a driver document. For 'profilePhoto' this creates a
 * DRIVER-SPECIFIC photo object ({authId}/profilePhoto-*) — the explicit
 * "different photo for my driver profile" choice. The SHARED avatar used by
 * both profiles goes through uploadSharedAvatar instead.
 */
export async function uploadDriverDocument(
  docType: DriverDocumentType,
  localUri: string,
  options?: LocalFileOptions
): Promise<{ document: UploadedDocument | null; errorMessage: string | null; requiresReauth?: boolean }> {
  return uploadLocalFile(DOCUMENT_BUCKETS[docType], docType, localUri, options);
}

/**
 * Uploads the shared avatar ({authId}/avatar-* in profile-photos) — the one
 * canonical photo referenced by the customer profile and any linked driver
 * profile. Use updateSharedProfilePhoto (services/profilePhoto.ts) rather
 * than calling this directly, so the database references stay in sync.
 */
export async function uploadSharedAvatar(
  localUri: string,
  options?: LocalFileOptions
): Promise<{ document: UploadedDocument | null; errorMessage: string | null; requiresReauth?: boolean }> {
  return uploadLocalFile(PROFILE_PHOTOS_BUCKET, 'avatar', localUri, options);
}

/**
 * Best-effort delete of a replaced storage object. Failure is swallowed by
 * design: the database already points at the new object, so a leaked old
 * file is cosmetic, while surfacing an error here would wrongly fail an
 * update that actually succeeded.
 */
export async function removeStoredObject(bucket: string, key: string): Promise<void> {
  try {
    await insforge.storage.from(bucket).remove(key);
  } catch {
    // ignore — see above
  }
}
