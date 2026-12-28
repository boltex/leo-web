//@+leo-ver=5-thin
//@+node:felix.20261222110000.1: * @file src/core/leoGit.ts
/**
 * Git data layer for leo-web.
 *
 * leo-web runs in the browser, so there is no `git` binary and no
 * `child_process`. This module provides the minimal git primitives needed by
 * Leo's `git-diff` (gd) command, backed by isomorphic-git reading the real
 * `.git` directory through the browser File System Access API.
 *
 * Paths in this module are all workspace-rooted (`/`-prefixed), matching the
 * leo-web path convention (`Uri.fsPath`). The workspace root *is* the git
 * repository root: `/.git` must exist (see `findGitDir`).
 */
//@+<< leoGit imports >>
//@+node:felix.20261222110000.2: ** << leoGit imports >>
import {
    statusMatrix,
    readBlob,
    readCommit,
    readTree,
    resolveRef,
    currentBranch,
} from 'isomorphic-git';
import { workspace, Uri } from '../workspace';
//@-<< leoGit imports >>
//@+<< leoGit constants >>
//@+node:felix.20261222110000.3: ** << leoGit constants >>
// The git working tree and gitdir, both rooted at the workspace root.
const DIR = '/';
const GITDIR = '/.git';

// Binary file extensions excluded from git-diff (mirrors leo-editor's
// GitDiffController.get_files). Reading these as text would corrupt the outline.
const BINARY_EXTENSIONS = [
    '.bmp', '.db', '.exe', '.gif', '.gz', '.inv',
    '.jpg', '.mov', '.mp4', '.pdf', '.png', '.tar',
    '.tif', '.whl', '.zip',
];
//@-<< leoGit constants >>
//@+others
//@+node:felix.20261222110000.4: ** leoGit: fs adapter
/**
 * Return a normalized Uri for an isomorphic-git path.
 *
 * isomorphic-git passes paths relative to `dir` (which is `'/'`), so they may
 * or may not have a leading slash. `Uri` requires a leading slash.
 */
function toUri(p: string): Uri {
    return new Uri(p.startsWith('/') ? p : '/' + p);
}

/**
 * Convert bytes to a unicode string, stripping a UTF-8 BOM if present.
 */
function toUnicode(bytes: Uint8Array): string {
    if (
        bytes.length >= 3 &&
        bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf
    ) {
        bytes = bytes.subarray(3);
    }
    return new TextDecoder('utf-8').decode(bytes);
}

/**
 * A minimal Stats-like object returned by the fs adapter's stat/lstat.
 */
function makeStats(type: 'file' | 'directory', size: number, mtime: number) {
    const isDir = type === 'directory';
    return {
        isFile: () => type === 'file',
        isDirectory: () => isDir,
        isSymbolicLink: () => false,
        size,
        mtimeMs: mtime,
        mtime,
        ctimeMs: mtime,
        ctime: mtime,
        mode: isDir ? 0o40000 : 0o100644,
        uid: 0,
        gid: 0,
        dev: 0,
        ino: 0,
    };
}

/**
 * Translate a File System Access API error (a DOMException with a `name` such
 * as 'NotFoundError' / 'TypeMismatchError' but no `code`) into a Node-style
 * error carrying an errno `code`.
 *
 * isomorphic-git relies on `err.code` (e.g. 'ENOENT', 'ENOTDIR', 'EISDIR') to
 * treat missing files/directories as "not found" rather than fatal errors.
 * Without this translation it re-throws the DOMException and the whole
 * statusMatrix / readTree call fails.
 */
function toErrnoError(e: unknown, wrongTypeCode: string): unknown {
    const err: any = e as any;
    // DOMException also has a numeric legacy `code` (NotFoundError -> 8),
    // which is NOT a Node-style errno string. Only bail out on string codes.
    if (err && typeof err.code === 'string') {
        return e;  // Already Node-style.
    }
    const name = err && err.name;
    const msg = err && typeof err.message === 'string' ? err.message : '';
    if (name === 'NotFoundError' || msg.startsWith('Entry not found:')) {
        const r: any = new Error('ENOENT: no such file or directory');
        r.code = 'ENOENT';
        return r;
    }
    if (name === 'TypeMismatchError') {
        const r: any = new Error(`${wrongTypeCode}: wrong file type`);
        r.code = wrongTypeCode;
        return r;
    }
    return e;  // Re-throw unknown errors (e.g. NotAllowedError).
}

/**
 * Build the isomorphic-git fs adapter over the workspace's
 * FileSystemDirectoryHandle.
 *
 * isomorphic-git calls the methods on `fs.promises` (Node-style), and expects
 * "not found" conditions to be reported by throwing an error whose `code` is
 * 'ENOENT' / 'ENOTDIR'.
 */
function makeGitFs() {
    const stat = async (p: string) => {
        const uri = toUri(p);
        // isomorphic-git's _walk seeds its root entry with '.', so lstat
        // receives `//.`. Fs.stat only handles entries inside the root, so
        // report the workspace root itself as a directory here.
        if (uri.resolves.length === 0) {
            return makeStats('directory', 0, 0);
        }
        let st;
        try {
            st = await workspace.fs.stat(uri);
        } catch (e) {
            throw toErrnoError(e, 'ENOTDIR');
        }
        return makeStats(st.type, st.size ?? 0, st.mtime ?? 0);
    };
    return {
        promises: {
            // Return a string for utf8 reads (refs, .gitignore, ...) and
            // Uint8Array otherwise. isomorphic-git passes the encoding either
            // as a plain string ('utf8') or as an options object ({ encoding: 'utf8' }).
            readFile: async (p: string, options?: any) => {
                let bytes;
                try {
                    bytes = await workspace.fs.readFile(toUri(p));
                } catch (e) {
                    throw toErrnoError(e, 'EISDIR');
                }
                const enc = typeof options === 'string' ? options : (options && options.encoding);
                if (enc === 'utf8' || enc === 'utf-8') {
                    return toUnicode(bytes);
                }
                return bytes;
            },
            writeFile: async (p: string, data: Uint8Array) => {
                await workspace.fs.writeFile(toUri(p), data);
            },
            unlink: async (p: string) => {
                await workspace.fs.delete(toUri(p));
            },
            readdir: async (p: string): Promise<string[]> => {
                let entries;
                try {
                    entries = await workspace.fs.readDirectory(toUri(p));
                } catch (e) {
                    throw toErrnoError(e, 'ENOTDIR');
                }
                return entries.map(([name]) => name);
            },
            mkdir: async (p: string) => {
                await workspace.fs.createDirectory(toUri(p));
            },
            rmdir: async (p: string) => {
                await workspace.fs.delete(toUri(p));
            },
            stat,
            lstat: stat,
            // The File System Access API does not expose symlinks.
            readlink: async () => {
                const err: any = new Error('ENOENT: no such file or directory');
                err.code = 'ENOENT';
                throw err;
            },
            symlink: async () => {
                const err: any = new Error('EPERM: symlink not supported');
                err.code = 'EPERM';
                throw err;
            },
        },
    };
}

const gitFs = makeGitFs();

/**
 * Log a swallowed git error to the console so it can be diagnosed in the
 * browser devtools.
 */
function logGitError(context: string, e: unknown): void {
    const msg = e instanceof Error ? e.message : String(e);
    console.error(`[leoGit] ${context} failed: ${msg}`, e);
}
//@+node:felix.20261222110000.5: ** leoGit: revspec resolution
/**
 * Resolve a revspec to a commit oid.
 *
 * isomorphic-git's `resolveRef` does not understand `~` (parent) suffixes, so
 * this handles the `HEAD~n` form used by the git-diff reflog fallback by
 * walking first parents. Returns '' if the revspec cannot be resolved.
 */
export async function resolveOid(revspec: string): Promise<string> {
    if (/^[0-9a-f]{40}$/.test(revspec)) {
        return revspec;
    }
    try {
        const m = revspec.match(/^(.+?)(~)(\d+)$/);
        if (m) {
            const base = m[1]!;
            const n = parseInt(m[3]!, 10);
            let oid = await resolveRef({ fs: gitFs, dir: DIR, gitdir: GITDIR, ref: base });
            for (let i = 0; i < n; i++) {
                const { commit } = await readCommit({ fs: gitFs, dir: DIR, gitdir: GITDIR, oid });
                if (!commit.parent || !commit.parent.length) {
                    return '';  // No further ancestors.
                }
                oid = commit.parent[0]!;
            }
            return oid;
        }
        return await resolveRef({ fs: gitFs, dir: DIR, gitdir: GITDIR, ref: revspec });
    } catch (e) {
        logGitError(`resolveOid(${revspec})`, e);
        return '';
    }
}
//@+node:felix.20261222110000.6: ** leoGit: tree helpers
/**
 * Find the blob oid at the given path segments below a tree oid.
 */
async function findBlobOid(treeOid: string, segments: string[]): Promise<string | undefined> {
    const { tree } = await readTree({ fs: gitFs, dir: DIR, gitdir: GITDIR, oid: treeOid });
    const [head, ...rest] = segments;
    for (const entry of tree) {
        if (entry.path === head) {
            if (!rest.length) {
                return entry.oid;
            }
            if (entry.type === 'tree') {
                return findBlobOid(entry.oid, rest);
            }
            return undefined;
        }
    }
    return undefined;
}

/**
 * Flatten a tree into a map of `path -> blob oid`.
 */
async function flattenTree(
    treeOid: string,
    prefix = '',
    out: Map<string, string> = new Map()
): Promise<Map<string, string>> {
    const { tree } = await readTree({ fs: gitFs, dir: DIR, gitdir: GITDIR, oid: treeOid });
    for (const entry of tree) {
        const p = prefix ? `${prefix}/${entry.path}` : entry.path;
        if (entry.type === 'tree') {
            await flattenTree(entry.oid, p, out);
        } else {
            out.set(p, entry.oid);
        }
    }
    return out;
}
//@+node:felix.20261222110000.7: ** leoGit: public api
/**
 * Return the repository root directory (`'/'`) if the workspace root contains a
 * `.git` directory, otherwise `''`.
 *
 * leo-web cannot walk up parent directories (the File System Access API has no
 * parent handle), so the workspace root must be the repository root.
 */
export async function findGitDir(): Promise<string> {
    try {
        const st = await workspace.fs.stat(new Uri('/.git'));
        return st.type === 'directory' ? '/' : '';
    } catch (e) {
        logGitError('findGitDir', e);
        return '';
    }
}

/**
 * Return the list of changed files between `rev1` and `rev2`, filtering binary
 * extensions.
 *
 * - rev2 === '': compare the working tree against rev1 (HEAD).
 * - Otherwise: compare the two commits' trees.
 */
export async function getChangedFiles(rev1: string, rev2: string): Promise<string[]> {
    try {
        if (!rev2) {
            const rows = await statusMatrix({
                fs: gitFs,
                dir: DIR,
                gitdir: GITDIR,
                ref: rev1 || 'HEAD',
                refresh: false,  // Do not write to the user's index.
            });
            const changed: string[] = [];
            for (const [filepath, head, workdir] of rows) {
                // head === 1 && workdir === 1 means "present in HEAD and
                // identical in the working tree": the file is unchanged.
                if (head === 1 && workdir === 1) {
                    continue;
                }
                const p = filepath.replace(/^\/+/, '');
                if (!p || p === '.git' || p.startsWith('.git/')) {
                    continue;
                }
                changed.push(p);
            }
            return changed.filter((fn) => !isBinary(fn));
        }
        const oid1 = await resolveOid(rev1);
        const oid2 = await resolveOid(rev2);
        if (!oid1 || !oid2) {
            return [];
        }
        const map1 = await flattenTree(oid1);
        const map2 = await flattenTree(oid2);
        const changed = new Set<string>();
        for (const p of map1.keys()) {
            if (map2.get(p) !== map1.get(p)) {
                changed.add(p);
            }
        }
        for (const p of map2.keys()) {
            if (map1.get(p) !== map2.get(p)) {
                changed.add(p);
            }
        }
        return [...changed].filter((fn) => !isBinary(fn)).sort();
    } catch (e) {
        logGitError(`getChangedFiles(${rev1}, ${rev2})`, e);
        return [];
    }
}

/**
 * Return the contents of `fn` at `rev` as a string, with CR stripped.
 *
 * - rev === '': read the working-tree file from disk.
 * - Otherwise: read the blob from the given commit.
 */
export async function readFileAtRev(rev: string, fn: string): Promise<string> {
    const clean = fn.replace(/^\/+/, '');
    try {
        if (!rev) {
            const bytes = await workspace.fs.readFile(toUri(clean));
            return toUnicode(bytes).replace(/\r/g, '');
        }
        const oid = await resolveOid(rev);
        if (!oid) {
            return '';
        }
        const { commit } = await readCommit({ fs: gitFs, dir: DIR, gitdir: GITDIR, oid });
        const blobOid = await findBlobOid(commit.tree, clean.split('/'));
        if (!blobOid) {
            return '';
        }
        const { blob } = await readBlob({ fs: gitFs, dir: DIR, gitdir: GITDIR, oid: blobOid });
        return toUnicode(blob).replace(/\r/g, '');
    } catch (e) {
        logGitError(`readFileAtRev(${rev}, ${fn})`, e);
        return '';
    }
}

/**
 * Return the abbreviated hash for `revspec`, or 'uncommitted' if empty.
 */
export async function getRevno(revspec: string): Promise<string> {
    if (!revspec) {
        return 'uncommitted';
    }
    const oid = await resolveOid(revspec);
    return oid ? oid.slice(0, 8) : 'uncommitted';
}

/**
 * Return the short current branch name, or '' if it can not be determined.
 */
export async function getBranchName(): Promise<string> {
    try {
        const name = await currentBranch({
            fs: gitFs,
            dir: DIR,
            gitdir: GITDIR,
            fullname: false,
        });
        return name || '';
    } catch (e) {
        logGitError('getBranchName', e);
        return '';
    }
}

/**
 * Return true if fn has a binary extension that git-diff should skip.
 */
function isBinary(fn: string): boolean {
    const lower = fn.toLowerCase();
    return BINARY_EXTENSIONS.some((ext) => lower.endsWith(ext));
}
//@-others
//@@language typescript
//@@tabwidth -4
//@-leo
