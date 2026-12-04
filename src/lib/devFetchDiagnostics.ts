/**
 * TEMP, development-only diagnostics for the
 * "Network request failed: undefined cannot be used as a constructor" login error.
 *
 * The InsForge SDK catches whatever `fetch` throws and re-throws it as
 * `Network request failed: <message>`, discarding the original error and its
 * stack. `devLoggingFetch` is passed to `createClient({ fetch })` in __DEV__
 * only, so the original exception is logged before the SDK wraps it.
 *
 * Never logs bodies, headers, query strings, passwords, keys or tokens.
 * Remove once the cause is fixed.
 */
import Constants from 'expo-constants';
import { requireOptionalNativeModule } from 'expo';

const TAG = '[FETCH-DEBUG]';

function safeUrl(input: unknown): string {
  const raw = typeof input === 'string' ? input : (input as { url?: string })?.url ?? String(input);
  // Host + path only: drop the query string, which can carry sensitive values.
  return raw.split('?')[0];
}

/** One-shot snapshot of which binary / fetch implementation is really running. */
export function logFetchRuntime(): void {
  try {
    const nativeFetchModule = requireOptionalNativeModule('ExpoFetchModule') as
      | { NativeRequest?: unknown; NativeResponse?: unknown }
      | null;
    const g = globalThis as unknown as Record<string, unknown>;
    const fetchSource = String(g.fetch);

    console.log(TAG, 'runtime', {
      executionEnvironment: Constants.executionEnvironment, // 'storeClient' = Expo Go, 'standalone'/'bare' = built binary
      appOwnership: Constants.appOwnership ?? null, // 'expo' = Expo Go
      jsSdkVersion: Constants.expoConfig?.sdkVersion ?? null,
      nativeAppVersion: Constants.nativeAppVersion ?? null,
      nativeBuildVersion: Constants.nativeBuildVersion ?? null,
      hermes: !!(g as { HermesInternal?: unknown }).HermesInternal,
      fetchName: (g.fetch as { name?: string })?.name,
      fetchIsNativeCode: /\[native code\]/.test(fetchSource),
      fetchSourceHead: fetchSource.slice(0, 80),
      nativeModuleExpoFetchPresent: nativeFetchModule !== null && nativeFetchModule !== undefined,
      nativeRequestType: typeof nativeFetchModule?.NativeRequest,
      nativeResponseType: typeof nativeFetchModule?.NativeResponse,
      headersType: typeof g.Headers,
      requestType: typeof g.Request,
      responseType: typeof g.Response,
      abortControllerType: typeof g.AbortController,
      formDataType: typeof g.FormData,
      urlType: typeof g.URL,
      textEncoderType: typeof g.TextEncoder,
      textDecoderType: typeof g.TextDecoder,
    });
  } catch (e) {
    console.warn(TAG, 'runtime snapshot failed', e);
  }
}

/**
 * Control probe, independent of the InsForge SDK: does a plain global fetch to a
 * public URL work at all? If this also throws "undefined cannot be used as a
 * constructor", the fault is the runtime/binary, not InsForge or the SDK.
 */
export async function probePlainFetch(): Promise<void> {
  try {
    const res = await globalThis.fetch('https://www.google.com/generate_204');
    console.log(TAG, 'probe OK', res.status);
  } catch (e) {
    const err = e as Error;
    console.warn(TAG, 'probe THREW', { name: err?.name, message: err?.message, stack: err?.stack });
  }
}

/** Drop-in replacement for global fetch that logs start / status / original exception. */
export const devLoggingFetch: typeof fetch = async (input, init) => {
  const method = init?.method ?? 'GET';
  const url = safeUrl(input);
  const started = Date.now();
  console.log(TAG, 'start', method, url);
  try {
    const response = await globalThis.fetch(input, init);
    console.log(TAG, 'done', method, url, response.status, `${Date.now() - started}ms`);
    return response;
  } catch (e) {
    const err = e as Error;
    console.warn(TAG, 'THREW before/while sending', method, url, `${Date.now() - started}ms`, {
      name: err?.name,
      message: err?.message,
      stack: err?.stack,
    });
    throw e;
  }
};
