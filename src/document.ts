import { Readability } from '@mozilla/readability';
import { JSDOM } from 'jsdom';

export interface TextQuality {
  meaningfulChars: number;
  linkChars: number;
  linkRatio: number;
  shortLineRatio: number;
  score: number;
  shell: boolean;
}

export interface ExtractedDocument {
  title: string;
  markdown: string;
  mode: 'readability' | 'structured' | 'body';
}

const SKIP_TAGS = new Set(['script', 'style', 'noscript', 'template', 'svg', 'canvas', 'iframe', 'object']);
const BLOCK_TAGS = new Set([
  'address', 'article', 'aside', 'blockquote', 'dd', 'details', 'div', 'dl', 'dt', 'figcaption',
  'figure', 'footer', 'form', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'header', 'hr', 'li', 'main',
  'nav', 'ol', 'p', 'pre', 'section', 'summary', 'table', 'tbody', 'td', 'tfoot', 'th', 'thead',
  'tr', 'ul',
]);
const CHROME_SELECTOR = 'script,style,noscript,template,svg,canvas,iframe,object,nav,footer,header,aside,form';

export function assessMarkdown(text: string): TextQuality {
  let linkChars = 0;
  const withoutLinks = text.replace(/!?\[([^\]]*)\]\([^)]*\)/g, (_match, label: string) => {
    linkChars += _match.length;
    return label;
  });
  const withoutUrls = withoutLinks.replace(/https?:\/\/\S+/g, (url) => {
    linkChars += url.length;
    return ' ';
  });
  const meaningfulChars = (withoutUrls.match(/[\p{L}\p{N}]/gu) ?? []).length;
  const lines = text.split('\n').map((line) => line.trim()).filter(Boolean);
  const shortLines = lines.filter((line) => line.length < 60).length;
  const linkRatio = text.length ? Math.min(1, linkChars / text.length) : 0;
  const shortLineRatio = lines.length ? shortLines / lines.length : 0;
  const score = meaningfulChars * (1 - Math.min(0.65, linkRatio) * 0.7);
  const shell =
    meaningfulChars < 180 ||
    (linkRatio > 0.35 && meaningfulChars < 900) ||
    (meaningfulChars < 1600 && lines.length >= 8 && shortLineRatio > 0.62);
  return { meaningfulChars, linkChars, linkRatio, shortLineRatio, score, shell };
}

function collapseText(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

function resolveLink(href: string, baseUrl: string): string | null {
  const trimmed = href.trim();
  if (!trimmed || trimmed.startsWith('#') || /^javascript:/i.test(trimmed)) return null;
  try {
    const url = new URL(trimmed, baseUrl);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.href : null;
  } catch {
    return null;
  }
}

function renderChildren(element: Element, baseUrl: string): string {
  return Array.from(element.childNodes)
    .map((child) => renderNode(child, baseUrl))
    .join('');
}

function renderNode(node: Node, baseUrl: string): string {
  if (node.nodeType === 3) return collapseText(node.textContent ?? '');
  if (node.nodeType !== 1) return '';
  const element = node as Element;
  const tag = element.tagName.toLowerCase();
  if (SKIP_TAGS.has(tag)) return '';
  if (tag === 'br') return '\n';
  if (tag === 'img') {
    const alt = collapseText(element.getAttribute('alt') ?? '');
    if (!alt) return '';
    const src = resolveLink(element.getAttribute('src') ?? '', baseUrl);
    return src ? `![${alt}](${src})` : alt;
  }
  if (tag === 'a') {
    const label = collapseText(renderChildren(element, baseUrl));
    const href = resolveLink(element.getAttribute('href') ?? '', baseUrl);
    if (!label) return '';
    return href ? `[${label}](${href})` : label;
  }
  if (tag === 'pre') {
    const code = (element.textContent ?? '').replace(/\r\n?/g, '\n').trim();
    return code ? `\n\n\`\`\`\n${code}\n\`\`\`\n\n` : '';
  }
  if (/^h[1-6]$/.test(tag)) {
    const level = Number(tag.slice(1));
    const content = collapseText(renderChildren(element, baseUrl));
    return content ? `\n\n${'#'.repeat(level)} ${content}\n\n` : '';
  }
  if (tag === 'li') {
    const content = collapseText(renderChildren(element, baseUrl));
    return content ? `\n- ${content}` : '';
  }
  if (tag === 'tr') {
    const cells = Array.from(element.children)
      .map((cell) => collapseText(renderChildren(cell, baseUrl)))
      .filter(Boolean);
    return cells.length ? `\n${cells.join(' | ')}` : '';
  }
  const content = renderChildren(element, baseUrl);
  if (tag === 'code' && content.trim()) return `\`${collapseText(content)}\``;
  if (BLOCK_TAGS.has(tag)) return `\n\n${content.trim()}\n\n`;
  return content;
}

function normalizeRendered(text: string): string {
  return text
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.replace(/[ \t]+/g, ' ').trimEnd())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function parseDocument(html: string, url = 'https://example.org/'): Document {
  return new JSDOM(html, { url }).window.document;
}

function htmlToMarkdown(fragment: string, baseUrl: string): string {
  const body = parseDocument(`<html><body>${fragment}</body></html>`).body;
  return body ? normalizeRendered(renderChildren(body, baseUrl)) : '';
}

function structuredFaq(document: Document): string {
  const answers: string[] = [];
  const seen = new Set<string>();
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) {
      for (const item of value) visit(item);
      return;
    }
    if (!value || typeof value !== 'object') return;
    const record = value as Record<string, unknown>;
    const types = Array.isArray(record['@type']) ? record['@type'] : [record['@type']];
    if (types.includes('Question') && typeof record.name === 'string') {
      const accepted = record.acceptedAnswer;
      const answer =
        accepted && typeof accepted === 'object' && typeof (accepted as Record<string, unknown>).text === 'string'
          ? (accepted as Record<string, string>).text
          : '';
      if (answer.trim()) {
        const key = `${record.name}\n${answer}`;
        if (!seen.has(key)) {
          seen.add(key);
          answers.push(`## ${collapseText(record.name)}\n\n${collapseText(answer)}`);
        }
      }
    }
    if (record['@graph']) visit(record['@graph']);
    if (record.mainEntity) visit(record.mainEntity);
  };
  for (const script of Array.from(document.querySelectorAll('script[type="application/ld+json"]'))) {
    const raw = script.textContent?.trim();
    if (!raw) continue;
    try {
      visit(JSON.parse(raw) as unknown);
    } catch {
      /* 忽略损坏的结构化数据 */
    }
  }
  return answers.join('\n\n');
}

function bestDocument(candidates: ExtractedDocument[]): ExtractedDocument | null {
  let best: { doc: ExtractedDocument; quality: TextQuality } | null = null;
  for (const doc of candidates) {
    if (!doc.markdown.trim()) continue;
    const quality = assessMarkdown(doc.markdown);
    if (!best || quality.score > best.quality.score) best = { doc, quality };
  }
  return best?.doc ?? null;
}

export function extractHtmlDocument(html: string, url: string): ExtractedDocument | null {
  const base = parseDocument(html, url);
  const pageTitle = collapseText(base.title ?? '');
  const candidates: ExtractedDocument[] = [];

  try {
    const article = new Readability(base, { charThreshold: 60 }).parse();
    const markdown = article?.content ? htmlToMarkdown(article.content, url) : '';
    if (markdown) {
      const title = collapseText(article?.title ?? pageTitle);
      const body = title && !markdown.startsWith(`# ${title}`) ? `# ${title}\n\n${markdown}` : markdown;
      candidates.push({ title, markdown: body, mode: 'readability' });
    }
  } catch {
    /* Readability 无法解析时使用下方降级 */
  }

  const structured = structuredFaq(parseDocument(html, url));
  if (structured) {
    candidates.push({ title: pageTitle, markdown: pageTitle ? `# ${pageTitle}\n\n${structured}` : structured, mode: 'structured' });
  }

  const fallback = parseDocument(html, url);
  for (const element of Array.from(fallback.querySelectorAll(CHROME_SELECTOR))) element.remove();
  const bodyMarkdown = htmlToMarkdown(fallback.body?.innerHTML ?? fallback.documentElement?.innerHTML ?? '', url);
  if (bodyMarkdown) {
    candidates.push({
      title: pageTitle,
      markdown: pageTitle && !bodyMarkdown.startsWith(`# ${pageTitle}`) ? `# ${pageTitle}\n\n${bodyMarkdown}` : bodyMarkdown,
      mode: 'body',
    });
  }

  return bestDocument(candidates);
}
