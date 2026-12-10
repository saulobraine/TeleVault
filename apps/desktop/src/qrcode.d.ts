// Minimal local typings for the 'qrcode' runtime dependency (no @types
// package): only the surface the engine uses (toDataURL) is declared.
declare module 'qrcode' {
  export interface QRCodeToDataURLOptions {
    readonly margin?: number;
    readonly width?: number;
    readonly errorCorrectionLevel?: string;
    readonly color?: {
      readonly dark?: string;
      readonly light?: string;
    };
  }

  export function toDataURL(
    text: string,
    options?: QRCodeToDataURLOptions,
  ): Promise<string>;
}
