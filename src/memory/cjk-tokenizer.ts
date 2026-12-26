const ASCII_WORD_REGEX = /[a-z0-9]+/gi;
const CJK_SEGMENT_REGEX =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\u30fc\u3005]+/gu;

export interface FtsMatchQueries {
  strictAnd: string | null;
  relaxedOr: string | null;
}

function sanitizeToken(token: string): string {
  return token.replace(/["*^():]/g, '').trim();
}

/**
 * 将文本切分为可供 SQLite FTS5 unicode61 索引的空格分隔词元串：
 * - 英文/数字按单词转小写保留；
 * - 连续中日韩字符同时切出 2-gram 双字词与 1-gram 单字。
 */
export function tokenizeForIndex(text: string): string {
  if (!text) {
    return '';
  }

  const normalized = text.normalize('NFKC');
  const tokens: string[] = [];

  const asciiMatches = normalized.match(ASCII_WORD_REGEX);
  if (asciiMatches) {
    for (const word of asciiMatches) {
      const lower = sanitizeToken(word.toLowerCase());
      if (lower) {
        tokens.push(lower);
      }
    }
  }

  const cjkSegments = normalized.match(CJK_SEGMENT_REGEX);
  if (cjkSegments) {
    for (const segment of cjkSegments) {
      const chars = Array.from(segment);
      for (let i = 0; i + 1 < chars.length; i++) {
        const bigram = sanitizeToken(chars[i]! + chars[i + 1]!);
        if (bigram) {
          tokens.push(bigram);
        }
      }
      for (let i = 0; i < chars.length; i++) {
        const unigram = sanitizeToken(chars[i]!);
        if (unigram) {
          tokens.push(unigram);
        }
      }
    }
  }

  return tokens.join(' ');
}

/**
 * 从用户检索串中提取用于 FTS5 MATCH 的安全查询词元（去重并保持出现顺序）：
 * - 英文/数字按单词转小写；
 * - 连续中日韩字符长度 >= 2 时切为 2-gram（避免单字误命中），长度为 1 时保留单字。
 */
export function extractQueryTokens(query: string): string[] {
  if (!query) {
    return [];
  }

  const normalized = query.normalize('NFKC');
  const seen = new Set<string>();
  const tokens: string[] = [];

  const pushUnique = (raw: string): void => {
    const cleaned = sanitizeToken(raw);
    if (!cleaned || seen.has(cleaned)) {
      return;
    }
    seen.add(cleaned);
    tokens.push(cleaned);
  };

  const asciiMatches = normalized.match(ASCII_WORD_REGEX);
  if (asciiMatches) {
    for (const word of asciiMatches) {
      pushUnique(word.toLowerCase());
    }
  }

  const cjkSegments = normalized.match(CJK_SEGMENT_REGEX);
  if (cjkSegments) {
    for (const segment of cjkSegments) {
      const chars = Array.from(segment);
      if (chars.length === 1) {
        pushUnique(chars[0]!);
      } else {
        for (let i = 0; i + 1 < chars.length; i++) {
          pushUnique(chars[i]! + chars[i + 1]!);
        }
      }
    }
  }

  return tokens;
}

/**
 * 构造严格全命中（AND）与宽松回退（OR）的 FTS5 MATCH 查询表达式。
 * 同一件事的几种说法用 | 隔开，全对上其中一种就算严格命中。
 */
export function buildFtsMatchQueries(query: string): FtsMatchQueries {
  const ways = query
    .split(/[|｜]/)
    .map((way) => extractQueryTokens(way).map((token) => `"${token}"`))
    .filter((tokens) => tokens.length > 0);
  if (ways.length === 0) {
    return { strictAnd: null, relaxedOr: null };
  }

  const all = [...new Set(ways.flat())];
  const strictAnd = ways.length === 1 ? all.join(' AND ') : ways.map((way) => `(${way.join(' AND ')})`).join(' OR ');
  return { strictAnd, relaxedOr: all.length > 1 ? all.join(' OR ') : null };
}
