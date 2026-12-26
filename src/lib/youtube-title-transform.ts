import type { YoutubeTitleReplacementRule } from '@/types/settings';

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Clean a title string to obey YouTube broadcast title rules:
 * strips forbidden '<' and '>', normalizes whitespace, and caps at 100 chars.
 */
export function sanitizeYoutubeTitle(rawTitle: string): string {
  const cleaned = String(rawTitle || '')
    .replace(/[<>]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return '';
  return cleaned.length > 100 ? cleaned.slice(0, 97).trimEnd() + '...' : cleaned;
}

/**
 * Clean a description string to obey YouTube broadcast snippet rules:
 * strips forbidden '<' and '>', normalizes line endings, and caps at 5000 chars.
 */
export function sanitizeYoutubeDescription(rawDescription: string): string {
  const cleaned = String(rawDescription || '')
    .replace(/\r\n?/g, '\n')
    .replace(/[<>]/g, '')
    .trim();
  if (!cleaned) return '';
  return cleaned.length > 5000 ? cleaned.slice(0, 5000).trimEnd() : cleaned;
}

/**
 * Apply configured Twitch -> YouTube word/phrase replacement rules (case-insensitive)
 * and return a sanitized YouTube-ready title.
 */
export function formatYoutubeTitleFromTwitch(
  rawTwitchTitle: string,
  rules?: YoutubeTitleReplacementRule[]
): string {
  let current = String(rawTwitchTitle || '');
  if (!current.trim()) return '';

  if (Array.isArray(rules) && rules.length > 0) {
    for (const rule of rules) {
      if (!rule || typeof rule.find !== 'string') continue;
      const needle = rule.find.trim();
      if (!needle) continue;

      const replacement = typeof rule.replaceWith === 'string' ? rule.replaceWith : '';
      const escaped = escapeRegExp(needle);
      const matchWholeWord = rule.matchWholeWord !== false;

      if (matchWholeWord) {
        const startsWithWord = /^[\p{L}\p{N}_]/u.test(needle);
        const endsWithWord = /[\p{L}\p{N}_]$/u.test(needle);
        const prefix = startsWithWord ? '(^|[^\\p{L}\\p{N}_])' : '()';
        const suffix = endsWithWord ? '(?=$|[^\\p{L}\\p{N}_])' : '';
        const pattern = new RegExp(`${prefix}(${escaped})${suffix}`, 'giu');
        current = current.replace(pattern, (_match, leading: string) => `${leading}${replacement}`);
      } else {
        const pattern = new RegExp(escaped, 'gi');
        current = current.replace(pattern, () => replacement);
      }
    }
  }

  return sanitizeYoutubeTitle(current);
}

/**
 * Normalize/sanitize replacement rules array from user input or storage.
 */
export function normalizeYoutubeTitleReplacements(raw: unknown): YoutubeTitleReplacementRule[] {
  if (!Array.isArray(raw)) return [];
  const valid: YoutubeTitleReplacementRule[] = [];
  for (const item of raw.slice(0, 50)) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    const id = typeof obj.id === 'string' && obj.id.trim() ? obj.id.trim().slice(0, 64) : `yt_rule_${valid.length + 1}`;
    const find = typeof obj.find === 'string' ? obj.find.slice(0, 100) : '';
    const replaceWith = typeof obj.replaceWith === 'string' ? obj.replaceWith.slice(0, 100) : '';
    const matchWholeWord = typeof obj.matchWholeWord === 'boolean' ? obj.matchWholeWord : true;
    valid.push({ id, find, replaceWith, matchWholeWord });
  }
  return valid;
}
