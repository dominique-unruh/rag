/**
 * Folder selection by glob patterns.
 *
 * IMAP servers use different hierarchy separators ("/" or "."); the config
 * always writes folder paths with "/" (e.g. `Archiv/2025`), and so does the
 * `folder` metadata. Patterns:
 *   `*`   any characters within one level,
 *   `**`  any characters across levels; followed by a slash it may also match
 *         zero levels (so the pattern for "Spam at any depth" also matches a top-level Spam),
 *   `?`   one character within a level.
 * Matching is case-sensitive, except that the top-level INBOX is matched
 * case-insensitively, as IMAP prescribes.
 */

/** Translate a glob into an anchored regular expression. */
export function globToRegExp(glob: string): RegExp {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i] ?? "";
    if (c === "*" && glob[i + 1] === "*") {
      // "**/" may match zero levels; "**" alone matches anything.
      if (glob[i + 2] === "/") {
        re += "(?:.*/)?";
        i += 2;
      } else {
        re += ".*";
        i += 1;
      }
    } else if (c === "*") re += "[^/]*";
    else if (c === "?") re += "[^/]";
    else re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${re}$`);
}

/** Normalise a folder name for matching: a leading "inbox" level becomes "INBOX". */
function canonical(folder: string): string {
  return folder.replace(/^inbox(?=\/|$)/i, "INBOX");
}

export function matchesAny(folder: string, globs: string[]): boolean {
  const name = canonical(folder);
  return globs.some((g) => globToRegExp(canonical(g)).test(name));
}

/**
 * Whether a folder is selected: included by the source and excluded neither by
 * the source nor by the account.
 */
export function folderSelected(folder: string, rules: { include: string[]; exclude: string[] }): boolean {
  return matchesAny(folder, rules.include) && !matchesAny(folder, rules.exclude);
}

/**
 * The folders a dataset source syncs: matched by the source's `folders`,
 * minus the source's and the account's `exclude_folders`.
 */
export function selectFolders<F extends { name: string }>(
  folders: F[],
  source: { folders: string[]; exclude_folders: string[] },
  account: { exclude_folders: string[] },
): F[] {
  const exclude = [...source.exclude_folders, ...account.exclude_folders];
  return folders.filter((f) => folderSelected(f.name, { include: source.folders, exclude }));
}

/** Server path (with the server's separator) → "/"-separated display path. */
export function displayPath(serverPath: string, delimiter: string | undefined): string {
  return delimiter && delimiter !== "/" ? serverPath.split(delimiter).join("/") : serverPath;
}
