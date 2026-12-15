export function recoveryManifestTemporaryPath(path: string) {
  return `${path}.${process.pid}.tmp`;
}

export function recoveryPointerTemporaryPath(path: string) {
  return `${path}.${process.pid}.next`;
}

export function isDvdRecoveryTemporaryFile(name: string) {
  return /^(recovery-manifest-[0-9]+\.json\.[0-9]+\.tmp|checkpoint\.json\.[0-9]+\.next)$/.test(name);
}
