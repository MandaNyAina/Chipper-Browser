// The Electron fuses the packaged app ships with. Fuses are flipped in the binary at package
// time and cannot be changed by an environment variable or a command-line flag afterwards.
//
// - RunAsNode off: ELECTRON_RUN_AS_NODE=1 would turn the signed app into a plain Node
//   interpreter that runs any script the caller names (a known way to borrow the app's
//   identity and entitlements).
// - NodeOptions off: NODE_OPTIONS=--require ... would load a script into the main process.
// - NodeCliInspect off: `--inspect` would open a debugger port into the main process.
// - Asar integrity on and OnlyLoadAppFromAsar on: the code that runs is the code that was
//   packaged, and a loose `app/` folder next to it is never preferred over it.
// - GrantFileProtocolExtraPrivileges off: the app never uses file:// pages.
//
// Cookie encryption is left off on purpose: it needs a keychain item per signed identity and
// would prompt on every ad-hoc build (see README, "Decisions to know about").

import { FuseState, FuseV1Options, FuseVersion } from "@electron/fuses";

/** Fuse -> required state. */
export const WANTED_FUSES = {
  [FuseV1Options.RunAsNode]: false,
  [FuseV1Options.EnableNodeOptionsEnvironmentVariable]: false,
  [FuseV1Options.EnableNodeCliInspectArguments]: false,
  [FuseV1Options.EnableEmbeddedAsarIntegrityValidation]: true,
  [FuseV1Options.OnlyLoadAppFromAsar]: true,
  [FuseV1Options.GrantFileProtocolExtraPrivileges]: false,
};

/** The config `flipFuses` takes. */
export function fuseConfig() {
  return { version: FuseVersion.V1, resetAdHocDarwinSignature: false, ...WANTED_FUSES };
}

/**
 * Names the fuses of a wire (what `getCurrentFuseWire` returns) that are not in the wanted
 * state. Empty when the binary is as it must be. Only `FuseState.ENABLE` counts as on: a
 * removed or inherited fuse is not a flipped one.
 */
export function wrongFuses(wire) {
  const wrong = [];
  for (const [key, wanted] of Object.entries(WANTED_FUSES)) {
    const state = wire[key];
    if ((state === FuseState.ENABLE) !== wanted) {
      wrong.push(FuseV1Options[key] ?? key);
    }
  }
  return wrong;
}
