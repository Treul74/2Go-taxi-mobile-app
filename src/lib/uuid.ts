// RFC 4122 v4 UUID, built on `crypto.getRandomValues` (polyfilled for every
// platform by `react-native-get-random-values`, imported in src/lib/polyfills.ts
// before anything else runs — see app/_layout.tsx). No `uuid` package or
// `crypto.randomUUID` dependency: neither is available in this RN runtime.
export function generateUuidV4(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);

  bytes[6] = (bytes[6] & 0x0f) | 0x40; // version 4
  bytes[8] = (bytes[8] & 0x3f) | 0x80; // variant 10xx

  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0'));
  return (
    hex.slice(0, 4).join('') +
    '-' +
    hex.slice(4, 6).join('') +
    '-' +
    hex.slice(6, 8).join('') +
    '-' +
    hex.slice(8, 10).join('') +
    '-' +
    hex.slice(10, 16).join('')
  );
}
