import type { KeyObject } from "node:crypto";

export function releaseFiles(version: string): Readonly<Record<"darwin-arm64" | "win32-x64" | "linux-x64", string>>;
export function signedManifest(version: string, files: Readonly<Record<string, { readonly name: string; readonly data: Uint8Array }>>, privateKey: KeyObject): string;
export function publicKeyOf(privateKey: KeyObject): string;
