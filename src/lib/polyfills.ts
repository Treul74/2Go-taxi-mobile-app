import 'react-native-get-random-values';

/**
 * Global polyfills. Import this file FIRST (before anything that can issue a
 * network request) — see app/_layout.tsx and src/lib/insforge.ts.
 *
 * TextEncoder / TextDecoder
 * -------------------------
 * Expo's fetch (node_modules/expo/build/winter/fetch/RequestUtils.js) calls
 * `new TextEncoder()` to turn every string request body into bytes, and the
 * InsForge SDK uses both classes, so they must exist and be constructable.
 *
 * - `fast-text-encoding` is a UMD script that installs its classes ONLY when
 *   the global is missing (`scope.TextEncoder = scope.TextEncoder || ...`)
 *   and EXPORTS NOTHING. Never read `.TextEncoder` off its `require()` result
 *   and assign that to the global: it is `undefined`, and doing so replaced
 *   the working global with `undefined` ("undefined cannot be used as a
 *   constructor" on every fetch with a body, i.e. every login/signup).
 * - A working native `TextEncoder` is left alone.
 * - H3 (WASM) needs `new TextDecoder('utf-16le')`. If the TextDecoder in this
 *   runtime does not support that label, it is wrapped (utf-8 and everything
 *   else still go to the original decoder) instead of being replaced.
 */
require('fast-text-encoding'); // fills in whichever of TextEncoder/TextDecoder is missing

const g = globalThis as any;

function decoderSupports(label: string): boolean {
    try {
        new g.TextDecoder(label);
        return true;
    } catch {
        return false;
    }
}

const UTF16LE_LABELS = ['utf-16le', 'utf-16', 'ucs-2', 'utf16le'];

/** utf-16le bytes -> string, in chunks so huge buffers don't overflow `apply`. */
function decodeUtf16le(input: ArrayBuffer | ArrayBufferView | undefined): string {
    if (!input) return '';
    const bytes =
        input instanceof ArrayBuffer
            ? new Uint8Array(input)
            : new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
    const units = bytes.length >> 1;
    const CHUNK = 8192;
    let out = '';
    for (let start = 0; start < units; start += CHUNK) {
        const end = Math.min(start + CHUNK, units);
        const codes = new Array<number>(end - start);
        for (let i = start; i < end; i++) {
            codes[i - start] = bytes[2 * i] | (bytes[2 * i + 1] << 8);
        }
        out += String.fromCharCode.apply(null, codes);
    }
    return out;
}

if (typeof g.TextDecoder === 'function' && !decoderSupports('utf-16le')) {
    const BaseTextDecoder = g.TextDecoder;

    class TextDecoderWithUtf16 {
        readonly encoding: string;
        readonly fatal: boolean;
        readonly ignoreBOM: boolean;
        private readonly inner: any | null;

        constructor(label: string = 'utf-8', options?: { fatal?: boolean; ignoreBOM?: boolean }) {
            const normalized = String(label).trim().toLowerCase();
            this.fatal = !!options?.fatal;
            this.ignoreBOM = !!options?.ignoreBOM;
            if (UTF16LE_LABELS.includes(normalized)) {
                this.encoding = 'utf-16le';
                this.inner = null;
            } else {
                this.inner = new BaseTextDecoder(label, options);
                this.encoding = this.inner.encoding ?? normalized;
            }
        }

        decode(input?: ArrayBuffer | ArrayBufferView, options?: { stream?: boolean }): string {
            return this.inner ? this.inner.decode(input, options) : decodeUtf16le(input);
        }
    }

    Object.defineProperty(g, 'TextDecoder', {
        value: TextDecoderWithUtf16,
        writable: true,
        configurable: true,
    });
}
