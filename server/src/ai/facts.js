/**
 * Numerical grounding utilities shared by AI commentary, Ask the Match, and
 * innings summary. Ensures LLM-generated text never introduces invented stats
 * or numbers absent from the verified match facts.
 */

const NUMBER_TOKEN_REGEX = /\b\d+(?:\.\d+)?\b/g;

/**
 * Extracts all numeric values from free text.
 * @param {string} text
 * @returns {number[]}
 */
export function extractNumbers(text) {
  if (typeof text !== 'string' || !text) return [];
  const matches = text.match(NUMBER_TOKEN_REGEX) || [];
  return matches.map((m) => Number(m)).filter((n) => Number.isFinite(n));
}

/**
 * Recursively collects every number present inside a facts object/array into a Set.
 * Strings like "12.3" contribute 12.3 as well as integer components (12, 3) so
 * phrasing like "12 overs and 3 balls" for "12.3" stays allowed while invented
 * figures like "15" are rejected.
 *
 * @param {unknown} input
 * @param {Set<number>} [target]
 * @returns {Set<number>}
 */
export function collectAllowedNumbers(input, target = new Set()) {
  if (input === null || input === undefined) return target;

  if (typeof input === 'number' && Number.isFinite(input)) {
    target.add(input);
    target.add(Number(input.toFixed(1)));
    target.add(Number(input.toFixed(2)));
    // Allow rounded display if value is non-integer? Keep strict: only exact + 1/2 decimals.
    return target;
  }

  if (typeof input === 'string') {
    const matches = input.match(NUMBER_TOKEN_REGEX) || [];
    for (const token of matches) {
      const n = Number(token);
      if (!Number.isFinite(n)) continue;
      target.add(n);
      if (token.includes('.')) {
        const [whole, frac] = token.split('.');
        if (whole !== undefined && /^\d+$/.test(whole)) target.add(Number(whole));
        if (frac !== undefined && /^\d+$/.test(frac)) target.add(Number(frac));
      }
    }
    return target;
  }

  if (Array.isArray(input)) {
    for (const item of input) collectAllowedNumbers(item, target);
    return target;
  }

  if (typeof input === 'object') {
    for (const val of Object.values(input)) collectAllowedNumbers(val, target);
    return target;
  }

  return target;
}

/**
 * Validates that every number in `text` exists in `allowedNumbers`.
 * Allows exact numeric matches (e.g. 12.0 === 12).
 *
 * @param {string} text
 * @param {Set<number>} allowedNumbers
 * @returns {{ valid: boolean, unexpectedNumbers: number[] }}
 */
export function validateNumericalClaims(text, allowedNumbers) {
  const found = extractNumbers(text);
  const unexpectedNumbers = [];

  for (const num of found) {
    const matched = allowedNumbers.has(num);
    if (!matched) {
      unexpectedNumbers.push(num);
    }
  }

  return {
    valid: unexpectedNumbers.length === 0,
    unexpectedNumbers
  };
}

const ENTITY_STOP_WORDS = new Set([
  'the', 'a', 'an', 'in', 'on', 'at', 'of', 'for', 'to', 'and', 'or', 'is', 'are',
  'was', 'were', 'with', 'from', 'by', 'off', 'as', 'it', 'its', 'that', 'this',
  'what', 'wow', 'oh', 'great', 'good', 'big', 'huge', 'massive', 'solid', 'tight',
  'well', 'nice', 'smart', 'brilliant', 'classic', 'crucial', 'dot', 'single',
  'double', 'triple', 'boundary', 'four', 'six', 'wicket', 'out', 'caught',
  'bowled', 'lbw', 'wide', 'no', 'ball', 'noball', 'bye', 'legbye', 'extra',
  'extras', 'over', 'overs', 'run', 'runs', 'rate', 'required', 'current', 'total',
  'target', 'chase', 'innings', 'match', 'batting', 'bowling', 'batter', 'bowler',
  'powerplay', 'super', 'top', 'scorer', 'best', 'most', 'economical', 'economy',
  'last', 'deliveries', 'delivery', 'taken', 'conceded', 'scored', 'needed',
  'remaining', 'finished', 'closed', 'ended', 'summary', 'first', 'second',
  'western', 'southern', 'northern', 'coastal'
]);

/**
 * Recursively collects lowercase alphabetic tokens AND full multi-word phrases
 * from verified match facts and team/player names so LLM outputs cannot invent
 * people, partial-name hybrids (e.g. "Aarav Kohli"), or unsupported venues.
 */
export function collectAllowedEntities(input, target = new Set()) {
  if (input === null || input === undefined) return target;

  if (typeof input === 'string') {
    const cleaned = input.trim().toLowerCase().replace(/['’]s\b/g, '');
    const tokens = cleaned.split(/[^a-z]+/).filter((t) => t.length >= 2);
    for (const tok of tokens) {
      target.add(tok);
    }
    if (tokens.length >= 2) {
      target.add(tokens.join(' '));
    }
    return target;
  }

  if (Array.isArray(input)) {
    for (const item of input) collectAllowedEntities(item, target);
    return target;
  }

  if (typeof input === 'object') {
    for (const val of Object.values(input)) collectAllowedEntities(val, target);
    return target;
  }

  return target;
}

/**
 * Conservatively rejects unsupported proper names in LLM output:
 * 1. Multi-word capitalized names (e.g. "Virat Kohli", "Eden Gardens", or
 *    partial-overlap hybrids like "Aarav Kohli") unless the full phrase matches
 *    OR BOTH tokens are explicitly present in `allowedEntities` (or stop words).
 * 2. Single mid-sentence capitalized proper names (e.g. "...at Mumbai" or
 *    "...by Kohli's shot") not present in `allowedEntities` or `ENTITY_STOP_WORDS`.
 */
export function validateEntityClaims(text, allowedEntities) {
  if (typeof text !== 'string' || !text) return { valid: true, unexpectedEntities: [] };
  const unexpectedEntities = [];

  const norm = (s) => s.toLowerCase().replace(/['’]s$/g, '');

  // 1. Multi-word capitalized proper name pairs (strict: BOTH tokens must be known or stop words).
  const pairRegex = /\b([A-Z][a-z]+)\s+([A-Z][a-z]+)(?:['’]s)?\b/g;
  const coveredRanges = [];
  for (const m of text.matchAll(pairRegex)) {
    const a = norm(m[1]);
    const b = norm(m[2]);
    coveredRanges.push([m.index, m.index + m[0].length]);

    const phrase = `${a} ${b}`;
    if (allowedEntities.has(phrase)) continue;

    const aOk = ENTITY_STOP_WORDS.has(a) || allowedEntities.has(a);
    const bOk = ENTITY_STOP_WORDS.has(b) || allowedEntities.has(b);
    if (ENTITY_STOP_WORDS.has(a) && ENTITY_STOP_WORDS.has(b)) continue;
    // Partial-name overlap ("Aarav Kohli") MUST be rejected!
    if (!aOk || !bOk) {
      unexpectedEntities.push(m[0].replace(/['’]s$/g, ''));
    }
  }

  // 2. Single mid-sentence capitalized words not at start of sentence.
  const singleRegex = /\b([A-Z][a-z]{2,})(?:['’]s)?\b/g;
  for (const m of text.matchAll(singleRegex)) {
    const idx = m.index ?? 0;
    if (coveredRanges.some(([start, end]) => idx >= start && idx < end)) continue;

    // Skip sentence-initial capitalized words.
    const prefix = text.slice(0, idx).trimEnd();
    if (!prefix || /[.!?:\n]$/.test(prefix)) continue;

    const tok = norm(m[1]);
    if (ENTITY_STOP_WORDS.has(tok) || allowedEntities.has(tok)) continue;
    unexpectedEntities.push(m[1]);
  }

  return {
    valid: unexpectedEntities.length === 0,
    unexpectedEntities
  };
}
