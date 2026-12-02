// The deployed version is the commit GitHub Pages built from. A commit cannot
// contain its own hash, so version.json carries a Liquid tag that the Pages
// (Jekyll) build replaces with it. Served raw -- local dev, or a host without
// that build -- the tag stays and the version reads 'dev'.
const COMMIT_RE = /^[0-9a-f]{40}$/i;

export function shortCommit(value) {
  return typeof value === 'string' && COMMIT_RE.test(value) ? value.slice(0, 8) : 'dev';
}

// Fetched past the cache: the file's URL never changes between deployments,
// only its content does. Called as a plain function, not as a method --
// window.fetch throws "Illegal invocation" with any other `this`.
export async function loadVersion(fetchImpl = fetch) {
  try {
    const response = await fetchImpl('version.json', { cache: 'no-store' });
    if (!response.ok) return 'unknown';
    // Read as text: served raw, the file still has its front matter and is
    // no valid JSON -- that is the dev case, not an error.
    const text = await response.text();
    return shortCommit(text.match(/[0-9a-f]{40}/i)?.[0]);
  } catch {
    return 'unknown';
  }
}
