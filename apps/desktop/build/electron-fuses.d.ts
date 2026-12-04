// Minimal local ambient declaration for '@electron/fuses'.
// The package ships ESM-oriented types that do not resolve under this repo's
// moduleResolution "Node" setting; this shim keeps build/afterPack.ts type-clean
// without pulling in extra dependencies or changing tsconfig.
declare module '@electron/fuses' {
  export enum FuseVersion {
    V1 = '1',
  }

  export enum FuseV1Options {
    RunAsNode,
    EnableCookieEncryption,
    EnableNodeOptionsEnvironmentVariable,
    EnableNodeCliInspectArguments,
    EnableEmbeddedAsarIntegrityValidation,
    OnlyLoadAppFromAsar,
  }

  export function flipFuses(
    electronPath: string,
    config: Record<string | number, unknown>,
  ): Promise<void>;
}
