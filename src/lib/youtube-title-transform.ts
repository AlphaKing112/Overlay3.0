import type { YoutubeTitleCaseMode, YoutubeTitleReplacementRule } from '@/types/settings';

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const UPPERCASE_ACRONYMS = new Set([
  'NYC', 'LA', 'SF', 'DC', 'USA', 'US', 'UK', 'EU', 'IRL', 'OBS', 'FPS',
  'GTA', 'NBA', 'NFL', 'MLB', 'NHL', 'UFC', 'WWE', 'F1', 'FIFA', 'CS2',
  'VIP', 'DJ', 'TV', 'VR', 'PC', 'AI', 'PS5', 'DIY', 'FAQ', 'POV', 'ASMR',
  'BMW', 'SUV', 'ATM', 'DMV', 'BBQ', 'CEO', '7TV', 'BTTV', 'FFZ', 'VOD',
  'SRT', 'RTMP', 'GPS', 'MPH', 'KMH', 'AM', 'PM', 'EST', 'PST', 'CST',
  'MST', 'UTC', 'HD', '4K', 'RTX', 'CPU', 'GPU', 'ID', 'DM', 'GG', 'OG',
  'AFK', 'BRB', 'TTS', 'RPG', 'MMO', 'XP', 'HP',
]);

const MINOR_TITLE_WORDS = new Set([
  'a', 'an', 'and', 'as', 'at', 'but', 'by', 'for', 'from', 'in', 'into',
  'nor', 'of', 'on', 'or', 'over', 'per', 'the', 'to', 'vs', 'with',
]);

function capitalizeFirstLetter(word: string): string {
  const lower = word.toLowerCase();
  const idx = lower.search(/\p{L}/u);
  if (idx === -1) return lower;
  return lower.slice(0, idx) + lower[idx].toUpperCase() + lower.slice(idx + 1);
}

/**
 * Convert a Twitch stream title (often ALL CAPS) into clean Title Case or Sentence case,
 * while preserving common acronyms (NYC, 7TV, BTTV, IRL...), @mentions, !commands, URLs,
 * hyphenated words (PAC-MAN -> Pac-Man), and contractions (DON'T -> Don't).
 */
export function applyYoutubeTitleCase(
  rawTitle: string,
  mode: YoutubeTitleCaseMode = 'title_case'
): string {
  const text = String(rawTitle || '');
  if (!text.trim() || mode === 'as_is') return text;

  const tokens = text.split(/(\s+)/);

  // Find last token index containing at least one letter so last word is capitalized in Title Case
  let lastWordTokenIdx = -1;
  for (let i = tokens.length - 1; i >= 0; i--) {
    if (/\p{L}/u.test(tokens[i]) && !/^https?:\/\//i.test(tokens[i])) {
      lastWordTokenIdx = i;
      break;
    }
  }

  let afterSectionBreak = true;

  return tokens
    .map((token, idx) => {
      if (!token || /^\s+$/.test(token)) return token;
      if (/^[@!#]/.test(token) || /^https?:\/\//i.test(token) || /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(token)) {
        afterSectionBreak = false;
        return token;
      }

      const match = token.match(/^([^\p{L}\p{N}]*)(.*?)([^\p{L}\p{N}]*)$/u);
      if (!match) return token;
      const [, leading, core, trailing] = match;

      if (!core || !/\p{L}/u.test(core)) {
        // Pure punctuation / separators / emojis start a fresh phrase for the next word
        if (/[-–—|:/!?.\u2026]/.test(token) || /\p{Extended_Pictographic}/u.test(token)) {
          afterSectionBreak = true;
        }
        return token;
      }

      const startsNewSegment = afterSectionBreak || /[-–—|:/!?.\(\[]$/.test(leading);
      const isLastWord = idx === lastWordTokenIdx;

      const parts = core.split('-');
      const formattedCore = parts
        .map((part, partIdx) => {
          if (!part) return part;
          const upper = part.toUpperCase();
          if (UPPERCASE_ACRONYMS.has(upper)) {
            return upper;
          }

          const lower = part.toLowerCase();
          if (mode === 'sentence_case') {
            if (lower === 'i' || /^i['’](m|ve|ll|d)$/.test(lower)) {
              return capitalizeFirstLetter(part);
            }
            if (startsNewSegment && partIdx === 0) {
              return capitalizeFirstLetter(part);
            }
            return lower;
          }

          // Title Case
          if (partIdx === 0 && !startsNewSegment && !isLastWord && MINOR_TITLE_WORDS.has(lower)) {
            return lower;
          }
          return capitalizeFirstLetter(part);
        })
        .join('-');

      afterSectionBreak =
        /[.!?:|/\-–—]$/.test(trailing) || /\p{Extended_Pictographic}/u.test(trailing);

      return `${leading}${formattedCore}${trailing}`;
    })
    .join('');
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
 * Remove Twitch @mentions (e.g. @Lazesk) and !commands (e.g. !clip, !discord)
 * while leaving regular exclamation marks (e.g. "HYPE!") and email addresses untouched.
 * Also cleans up empty brackets and dangling separators left behind by stripped tokens.
 */
export function stripYoutubeMentionsAndCommands(
  rawTitle: string,
  preservedTokens?: Set<string>
): string {
  const text = String(rawTitle || '');
  if (!text.trim()) return text;

  let strippedAny = false;
  // Avoid regex lookbehind for older iOS Safari compatibility
  const tokenPattern = /(^|[^\p{L}\p{N}_])([@!][\p{L}\p{N}_]+(?:[._-][\p{L}\p{N}_]+)*)/gu;
  let result = text.replace(tokenPattern, (fullMatch, leading: string, token: string) => {
    if (preservedTokens && preservedTokens.has(token.toLowerCase())) {
      return fullMatch;
    }
    strippedAny = true;
    return leading;
  });

  if (!strippedAny) return text;

  // Clean up empty wrappers left behind by stripped tokens, e.g. "(!clip)" or "[@Lazesk]"
  result = result.replace(/\(\s*\)|\[\s*\]|\{\s*\}/g, ' ');
  // Normalize whitespace
  result = result.replace(/\s+/g, ' ').trim();
  // Collapse adjacent commas left behind by stripping comma-separated tags/commands
  result = result.replace(/,\s*,+/g, ',');
  // Collapse repeated space-delimited separators (e.g. "NYC IRL | | Washington" -> "NYC IRL | Washington")
  result = result.replace(/(^|\s)([-–—|•·/,])(?:\s+[-–—|•·/,])+(?=\s|$)/g, '$1$2');
  // Trim leading/trailing orphaned separators left at start/end of title
  result = result.replace(/^\s*(?:[-–—|•·,:]+|\/(?=\s|$))\s*/g, '');
  result = result.replace(/\s*(?:[-–—|•·,:]+|\s+\/)\s*$/g, '');
  result = result.replace(/\s+/g, ' ').trim();

  return result;
}

/**
 * Apply optional @mention / !command stripping, configured title casing (e.g., Title Case),
 * and Twitch -> YouTube word/phrase replacement rules (preserving explicit replacement casing
 * like "LIVE"), then sanitize to 100 chars.
 */
export function formatYoutubeTitleFromTwitch(
  rawTwitchTitle: string,
  rules?: YoutubeTitleReplacementRule[],
  caseMode: YoutubeTitleCaseMode = 'title_case',
  options?: { stripMentionsAndCommands?: boolean }
): string {
  let current = String(rawTwitchTitle || '');
  if (!current.trim()) return '';

  // Strip @mentions and !commands BEFORE Title Case so capitalization and segment breaks stay clean.
  // Keep any @/! token that has an explicit non-empty custom replacement rule configured.
  if (options?.stripMentionsAndCommands) {
    const preservedRuleTokens = new Set(
      (Array.isArray(rules) ? rules : [])
        .filter(
          (r) =>
            r &&
            typeof r.find === 'string' &&
            typeof r.replaceWith === 'string' &&
            r.replaceWith.trim().length > 0
        )
        .map((r) => r.find.trim().toLowerCase())
        .filter((f) => f.startsWith('@') || f.startsWith('!'))
    );
    current = stripYoutubeMentionsAndCommands(current, preservedRuleTokens);
    if (!current.trim()) return '';
  }

  // Apply title casing BEFORE replacements so explicit casing in user replacement rules (e.g. IRL -> LIVE) is preserved
  current = applyYoutubeTitleCase(current, caseMode);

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
