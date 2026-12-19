import path from "node:path";

export function resolveMirrorRoot(env: NodeJS.ProcessEnv): string {
  return path.resolve(
    env.MIRROR_ROOT ?? path.join(process.cwd(), ".data", "mirror"),
  );
}

export function sourceMirrorDirectory(root: string, sourceId: string): string {
  return path.resolve(root, sourceId);
}

// Lexical containment only. Readers must also check the resolved symlink target.
export function relativeMirrorPath(
  root: string,
  target: string,
): string | null {
  const relative = path.relative(root, target);
  if (
    relative.length === 0 ||
    relative.startsWith("..") ||
    path.isAbsolute(relative)
  ) {
    return null;
  }
  return relative;
}
