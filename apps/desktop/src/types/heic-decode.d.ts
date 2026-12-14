declare module 'heic-decode' {
  export interface HeicDecodeResult {
    width: number;
    height: number;
    /** RGBA pixels, 4 bytes per pixel. */
    data: Uint8Array | Uint8ClampedArray;
  }

  export default function decode(input: {
    buffer: Uint8Array;
  }): Promise<HeicDecodeResult>;
}
