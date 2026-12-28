export interface PageInfo {
  page: number;
  pageSize: number;
  totalPages: number;
  totalChars: number;
  start: number;
  end: number;
  hasPrev: boolean;
  hasNext: boolean;
}

export interface PagedMarkdown {
  markdown: string;
  pageInfo: PageInfo;
}

export interface KeywordMatch {
  index: number;
  length: number;
  line: number;
  column: number;
  snippet: string;
}

function stripBlock(text: string, tag: string): string {
  const pattern = new RegExp(`<${tag}\\b[^>]*>[\\s\\S]*?(?:<\\/${tag}>|$)`, 'gi');
  return text.replace(pattern, '');
}

export function cleanMarkdown(input: string, maxChars: number): string {
  let text = input.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  text = text.replace(/\0/g, '').replace(/[\x01-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '');
  for (const tag of ['script', 'style', 'noscript', 'iframe', 'svg']) text = stripBlock(text, tag);
  text = text.replace(/<!--[\s\S]*?-->/g, '');
  text = text.replace(/[\u200B-\u200D\u2060\uFEFF]/g, '');
  text = text
    .split('\n')
    .map((line) => line.replace(/[ \t]+$/g, ''))
    .join('\n');
  text = text.replace(/\n{3,}/g, '\n\n').trim();
  if (maxChars > 0 && text.length > maxChars) text = text.slice(0, maxChars).trimEnd();
  return text;
}

export function paginateMarkdown(text: string, requestedPage: number, pageSize: number): PagedMarkdown {
  const size = Math.max(1, Math.floor(pageSize));
  const totalChars = text.length;
  const totalPages = Math.max(1, Math.ceil(totalChars / size));
  const page = Math.min(totalPages, Math.max(1, Math.floor(requestedPage)));
  const start = (page - 1) * size;
  const end = Math.min(totalChars, start + size);
  return {
    markdown: text.slice(start, end),
    pageInfo: {
      page,
      pageSize: size,
      totalPages,
      totalChars,
      start,
      end,
      hasPrev: page > 1,
      hasNext: page < totalPages,
    },
  };
}

export function findKeywordMatches(text: string, keyword: string, limit = 100): KeywordMatch[] {
  if (!keyword) return [];
  const needle = keyword.toLowerCase();
  if (!needle) return [];
  const haystack = text.toLowerCase();
  const lineStarts: number[] = [0];
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) lineStarts.push(i + 1);
  }
  const locateLine = (index: number): { line: number; lineStart: number } => {
    let low = 0;
    let high = lineStarts.length - 1;
    while (low <= high) {
      const mid = (low + high) >> 1;
      if (lineStarts[mid] <= index) low = mid + 1;
      else high = mid - 1;
    }
    const lineIndex = Math.max(0, high);
    return { line: lineIndex + 1, lineStart: lineStarts[lineIndex] };
  };
  const matches: KeywordMatch[] = [];
  let from = 0;
  while (matches.length < limit) {
    const index = haystack.indexOf(needle, from);
    if (index < 0) break;
    const { line, lineStart } = locateLine(index);
    const snippetStart = Math.max(0, index - 50);
    const snippetEnd = Math.min(text.length, index + keyword.length + 50);
    const snippet =
      (snippetStart > 0 ? '…' : '') +
      text.slice(snippetStart, snippetEnd).replace(/\s+/g, ' ').trim() +
      (snippetEnd < text.length ? '…' : '');
    matches.push({
      index,
      length: keyword.length,
      line,
      column: index - lineStart + 1,
      snippet,
    });
    from = index + Math.max(1, needle.length);
  }
  return matches;
}
