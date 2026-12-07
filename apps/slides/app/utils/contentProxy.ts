/**
 * Content Proxy Utility — the LEGACY read, for what the delivery layer does not
 * carry yet.
 *
 * Anything that can be addressed by sha goes through
 * `ClassmojiService.contentDelivery.fetchContentText` instead: it resolves a
 * repo path to a blob sha through the asset map and fetches it from the Worker,
 * so a save is visible the instant it returns. What is left here is the binary
 * tail — fonts and images reached through the old `/content/{org}/{repo}/…`
 * proxy — plus the last-resort path for a request that could not be tied to a
 * classroom.
 *
 * Fallback order, and it depends on `preferCdn`:
 *
 *   preferCdn=false — Contents API → Git Blobs API → Pages CDN
 *   preferCdn=true  — Pages CDN → Contents API → Git Blobs API
 *
 * API-first is the fix this change is about: GitHub Pages lags a push by
 * minutes, and rapid consecutive saves can ERROR its build and stretch that
 * further, so an instructor who saved a deck and opened the presenter was
 * served the previous version of their own slides.
 *
 * But API-first is only right where staleness is the expensive failure. For a
 * classroom the delivery layer is NOT switched on for, every image and font of
 * every deck still comes through this proxy — and putting those on the
 * authenticated read spends the org installation's shared 5,000/h limit on
 * files whose bytes have not changed since they were uploaded. There, the CDN
 * being three minutes behind costs nothing and a rate limit costs everything,
 * so those keep the old order. The caller decides, because only the caller
 * knows the classroom's gate.
 *
 * The CDN tier is slated for deletion in Phase 4 either way: a private content
 * repo serves nothing from `github.io`.
 *
 * Note: raw.githubusercontent.com is blocked/rate-limited from Fly.io IPs,
 * so we use the authenticated Git Blobs API for large files instead.
 */

import { ContentService } from '@classmoji/content';

/**
 * A hung origin must not hold a render open. Mirrors the delivery layer's own
 * bound (`TEXT_FETCH_TIMEOUT_MS` in contentDelivery.service).
 */
const CONTENT_FETCH_TIMEOUT_MS = 6000;

/**
 * Fetch content from GitHub.
 *
 * @param {Object} options
 * @param {string} options.org - GitHub organization login
 * @param {string} options.repo - Repository name
 * @param {string} options.path - File path within the repo
 * @param {boolean} [options.binary=false] - If true, returns Buffer instead of string
 * @param {boolean} [options.preferCdn=false] - Try the Pages CDN first. For
 *   assets of a classroom the delivery layer is not switched on for, where a
 *   few minutes of staleness is free and an API call per image is not.
 * @returns {Promise<{content: string | Buffer, source: 'cdn' | 'api' | 'blob'} | null>}
 */
export async function fetchContent({
  org,
  repo,
  path,
  binary = false,
  preferCdn = false,
  cdn = true,
  gitOrganization,
}: {
  org: string;
  repo: string;
  path: string;
  binary?: boolean;
  preferCdn?: boolean;
  /** False for a content repo with no Pages site at all (every Gitlab project). */
  cdn?: boolean;
  /**
   * The authorized classroom's organization row, when the caller has it: read
   * by it rather than by `org`, which a login alone may not settle (a
   * git-less classroom's store is found by its own row).
   */
  gitOrganization?: Parameters<typeof ContentService.getContent>[0]['gitOrganization'];
}): Promise<{ content: string | Buffer; source: 'cdn' | 'api' | 'blob' } | null> {
  /**
   * The Pages CDN leg. Bounded: this runs on a render path, and an unreachable
   * github.io must cost a fallback rather than a held-open request.
   */
  const readCdn = async (): Promise<{ content: string | Buffer; source: 'cdn' } | null> => {
    try {
      const response = await fetch(`https://${org}.github.io/${repo}/${path}`, {
        signal: AbortSignal.timeout(CONTENT_FETCH_TIMEOUT_MS),
      });
      if (response.ok) {
        const content = binary ? Buffer.from(await response.arrayBuffer()) : await response.text();
        return { content, source: 'cdn' };
      }
    } catch (err: unknown) {
      // Network error (likely ECONNRESET from Fly.io IPs) or the timeout above.
      const message = err instanceof Error ? err.message : String(err);
      console.log(`CDN fetch failed for ${path}: ${message}`);
    }
    return null;
  };

  if (preferCdn && cdn) {
    const fromCdn = await readCdn();
    if (fromCdn) return fromCdn;
  }

  // The authenticated read: it always sees the current commit.
  try {
    const result = await ContentService.getContent({
      ...(gitOrganization ? { gitOrganization } : { orgLogin: org }),
      repo,
      path,
      raw: binary, // For binary files, get raw base64 string without UTF-8 decoding
    });

    if (result?.content) {
      // For binary files: ContentService returns raw base64, decode to Buffer
      // For text files: ContentService returns decoded UTF-8 string
      const content = binary ? Buffer.from(result.content, 'base64') : result.content;
      return { content, source: 'api' };
    }
  } catch (apiErr: unknown) {
    const message = apiErr instanceof Error ? apiErr.message : String(apiErr);
    console.error(`API read failed for ${path}:`, message);
  }

  // Git Blobs API for large binary files (> the 1MB Contents API limit).
  // Authenticated, works from Fly.io (unlike raw.githubusercontent.com), and
  // supports files up to 100MB.
  if (binary) {
    try {
      const result = await ContentService.getLargeContent({
        ...(gitOrganization ? { gitOrganization } : { orgLogin: org }),
        repo,
        path,
      });

      if (result?.content) {
        const content = Buffer.from(result.content, 'base64');
        return { content, source: 'blob' };
      }
    } catch (blobErr: unknown) {
      const message = blobErr instanceof Error ? blobErr.message : String(blobErr);
      console.log(`Git Blob fetch failed for ${path}: ${message}`);
    }
  }

  // DEPRECATED — Phase 4 removes this tier along with GitHub Pages itself. When
  // `preferCdn` is set it already ran above; here it is the last resort after
  // the authenticated reads could not answer.
  return preferCdn || !cdn ? null : await readCdn();
}

/**
 * Detect MIME type from binary content using magic bytes
 * @param {Buffer} content - The binary content to analyze
 * @returns {string | null} MIME type if detected, null otherwise
 */
export function detectMimeFromMagicBytes(content: Buffer): string | null {
  if (!content || content.length < 4) return null;

  // Check magic bytes for common image formats
  // JPEG: FF D8 FF
  if (content[0] === 0xff && content[1] === 0xd8 && content[2] === 0xff) {
    return 'image/jpeg';
  }

  // PNG: 89 50 4E 47 (‰PNG)
  if (content[0] === 0x89 && content[1] === 0x50 && content[2] === 0x4e && content[3] === 0x47) {
    return 'image/png';
  }

  // GIF: 47 49 46 38 (GIF8)
  if (content[0] === 0x47 && content[1] === 0x49 && content[2] === 0x46 && content[3] === 0x38) {
    return 'image/gif';
  }

  // WebP: 52 49 46 46 ... 57 45 42 50 (RIFF...WEBP)
  if (
    content[0] === 0x52 &&
    content[1] === 0x49 &&
    content[2] === 0x46 &&
    content[3] === 0x46 &&
    content.length >= 12 &&
    content[8] === 0x57 &&
    content[9] === 0x45 &&
    content[10] === 0x42 &&
    content[11] === 0x50
  ) {
    return 'image/webp';
  }

  return null;
}

/**
 * Get the MIME type for a file based on extension
 * @param {string} path - File path
 * @param {Buffer} [content] - Optional content for magic byte detection (for extensionless files)
 * @returns {string} MIME type
 */
export function getMimeType(path: string, content?: Buffer): string {
  const filename = path.split('/').pop() || '';
  // Get extension: only if filename contains a dot, take the part after the last dot
  const hasExtension = filename.includes('.');
  const ext = hasExtension ? filename.split('.').pop()?.toLowerCase() : null;

  const mimeTypes: Record<string, string> = {
    // Web content
    html: 'text/html; charset=utf-8',
    css: 'text/css; charset=utf-8',
    js: 'application/javascript; charset=utf-8',
    json: 'application/json; charset=utf-8',

    // Fonts
    woff: 'font/woff',
    woff2: 'font/woff2',
    ttf: 'font/ttf',
    otf: 'font/otf',
    eot: 'application/vnd.ms-fontobject',

    // Images
    svg: 'image/svg+xml',
    png: 'image/png',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    gif: 'image/gif',
    webp: 'image/webp',
    ico: 'image/x-icon',

    // Videos
    mp4: 'video/mp4',
    webm: 'video/webm',
    mov: 'video/quicktime',
    ogg: 'video/ogg',
    m4v: 'video/x-m4v',

    // Audio
    mp3: 'audio/mpeg',
    wav: 'audio/wav',
    m4a: 'audio/mp4',
    aac: 'audio/aac',
    flac: 'audio/flac',
  };

  // If extension maps to a known type, use it
  if (ext && mimeTypes[ext]) {
    return mimeTypes[ext];
  }

  // For extensionless files in image folders, try magic byte detection
  if (content && path.includes('/images/') && !hasExtension) {
    const detectedMime = detectMimeFromMagicBytes(content);
    if (detectedMime) {
      return detectedMime;
    }
  }

  return 'application/octet-stream';
}

/**
 * Check if a file type should be treated as binary
 * @param {string} path - File path
 * @returns {boolean}
 */
export function isBinaryFile(path: string): boolean {
  const filename = path.split('/').pop() || '';
  // Get extension: only if filename contains a dot, take the part after the last dot
  const hasExtension = filename.includes('.');
  const ext = hasExtension ? filename.split('.').pop()?.toLowerCase() : null;

  const binaryExtensions = [
    'woff',
    'woff2',
    'ttf',
    'otf',
    'eot',
    'png',
    'jpg',
    'jpeg',
    'gif',
    'webp',
    'ico',
    'pdf',
    'zip',
    'mp4',
    'webm',
    'mov',
    'ogg',
    'm4v', // Videos
    'mp3',
    'wav',
    'm4a',
    'aac',
    'flac', // Audio
  ];

  // Files with known binary extensions
  if (ext && binaryExtensions.includes(ext)) {
    return true;
  }

  // Extensionless files in /images/ folders are likely binary images
  // (slides.com exports sometimes have images without extensions)
  if (path.includes('/images/') && !hasExtension) {
    return true;
  }

  return false;
}

/**
 * Build the internal content proxy URL for a file
 * This is the URL that browsers will use to fetch assets
 *
 * @param {string} org - Organization login
 * @param {string} repo - Repository name
 * @param {string} path - File path within repo
 * @returns {string} URL path (relative to slides service origin)
 */
export function getContentProxyUrl(org: string, repo: string, path: string): string {
  return `/content/${org}/${repo}/${path}`;
}

/**
 * Build theme CSS URLs using the content proxy
 * Replaces jsDelivr URLs with our internal proxy
 *
 * @param {string} org - Organization login
 * @param {string} repo - Repository name
 * @param {string} themePath - Path to theme folder (e.g., ".slidesthemes/my-theme")
 * @returns {{libCssUrl: string, customThemeUrl: string | null}}
 */
export function getThemeProxyUrls(org: string, repo: string, themePath: string) {
  return {
    libCssUrl: getContentProxyUrl(org, repo, `${themePath}/lib/offline-v2.css`),
    // customThemeUrl will be set by caller if it exists
  };
}
