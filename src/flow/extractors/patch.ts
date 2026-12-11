export interface PatchEntry {
  path: string;
  insertions: number;
  deletions: number;
}

// Git quotes paths containing control bytes and writes non-ASCII bytes in octal.
export function gitPath(raw: string): string {
  if (!raw.startsWith('"') || !raw.endsWith('"')) return raw;
  const escapes: Record<string, string> = { a: '\x07', b: '\b', t: '\t', n: '\n', v: '\v', f: '\f', r: '\r' };
  const pieces = raw.slice(1, -1).match(/\\[0-7]{3}|\\.|[^\\]+/gs) ?? [];
  return Buffer.concat(pieces.map(piece => {
    if (/^\\[0-7]{3}$/.test(piece)) return Buffer.from([parseInt(piece.slice(1), 8)]);
    if (piece.startsWith('\\')) return Buffer.from(escapes[piece.slice(1)] ?? piece.slice(1));
    return Buffer.from(piece);
  })).toString('utf8');
}

function patchPath(raw: string): string {
  return gitPath(raw.split('\t')[0]).replace(/^[ab]\//, '');
}

export function diffLines(diff: string): { insertions: number; deletions: number } {
  let insertions = 0;
  let deletions = 0;
  let inHunk = false;
  for (const line of diff.split(/\r?\n/)) {
    if (line.startsWith('@@')) inHunk = true;
    else if (/^(?:diff --git |\*\*\* )/.test(line)) inHunk = false;
    else if (line.startsWith('+') && (inHunk || !line.startsWith('+++ '))) insertions++;
    else if (line.startsWith('-') && (inHunk || !line.startsWith('--- '))) deletions++;
  }
  return { insertions, deletions };
}

export function patchEntries(patch: string): PatchEntry[] {
  const result: PatchEntry[] = [];
  let current: PatchEntry | undefined;
  let inHunk = false;
  let applyPatch = false;
  for (const line of patch.split(/\r?\n/)) {
    const diff = /^diff --git (.+)$/.exec(line);
    const edit = /^\*\*\* (?:Add|Update|Delete) File: (.+)$/.exec(line);
    if (diff || edit) {
      if (current?.path) result.push(current);
      const names = diff?.[1].match(/^("(?:[^"\\]|\\.)*"|a\/.*?) ("(?:[^"\\]|\\.)*"|b\/.*)$/);
      current = { path: edit?.[1] ?? (names ? patchPath(names[2]) : ''), insertions: 0, deletions: 0 };
      applyPatch = Boolean(edit);
      inHunk = false;
      continue;
    }
    if (!current) continue;
    if (line.startsWith('@@')) inHunk = true;
    else if (!inHunk && !applyPatch && /^(---|\+\+\+) /.test(line)) {
      const file = patchPath(line.slice(4));
      if (file !== '/dev/null') current.path = file;
    } else if (line.startsWith('rename to ')) current.path = gitPath(line.slice(10));
    else if (line.startsWith('*** Move to: ')) current.path = line.slice(13);
    else if ((inHunk || applyPatch) && line.startsWith('+')) current.insertions++;
    else if ((inHunk || applyPatch) && line.startsWith('-')) current.deletions++;
  }
  if (current?.path) result.push(current);
  return result;
}
