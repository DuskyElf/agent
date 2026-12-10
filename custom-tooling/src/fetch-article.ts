/**
 * Extract the article from an HTML page as markdown.
 *
 * This module replaces the Python trafilatura child the fetch tool used to
 * spawn. It parses the page with a small forgiving HTML parser written here,
 * picks the article-like region with the most text that is not link text,
 * drops navigation and form chrome inside it, and renders headings,
 * paragraphs, lists, quotes and code blocks as markdown. Links keep their
 * target, resolved against the page URL. Images are dropped, the way the
 * old extractor's defaults dropped them.
 *
 * The trade-off against trafilatura is plain. Trafilatura scores every text
 * node against its neighbours and keeps whole documents' main content on
 * messy pages. This extractor scores only article and main candidates and
 * prunes obvious chrome by tag, role and link density, so a page that buries
 * its article in nested divs with no semantic container can come back with
 * extra navigation text, and a page whose article is split across several
 * sibling sections can come back with only the largest one. It reads clean
 * semantic pages well and noisy template pages worse than trafilatura did.
 * The browser path changed the same way: rendered text now comes from this
 * extractor over the rendered HTML instead of Crawl4AI's fit and raw
 * markdown. Tables flatten to pipe joined rows, a rule is dropped, and
 * named entities outside the small table in this file stay literal.
 */

interface Node {
  tag: string;
  attrs: Map<string, string>;
  children: Array<Node | string>;
}

const LI_CLOSE_TARGETS = new Set(["li"]);
const LIST_BOUNDARIES = new Set(["ul", "ol", "menu"]);
const DT_DD_CLOSE_TARGETS = new Set(["dt", "dd"]);
const DL_BOUNDARIES = new Set(["dl"]);
const P_CLOSE_TARGETS = new Set(["p"]);
const P_SCOPE_BOUNDARIES = new Set(["button", "td", "th", "caption", "object"]);

const P_CLOSERS = new Set([
  "address", "article", "aside", "blockquote", "div", "dl", "fieldset",
  "figure", "footer", "form", "h1", "h2", "h3", "h4", "h5", "h6", "header",
  "hr", "li", "main", "nav", "ol", "p", "pre", "section", "table", "ul",
]);

const VOID_TAGS = new Set([
  "area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta",
  "param", "source", "track", "wbr",
]);

// Elements whose contents never belong to the article.
const SKIP_TAGS = new Set([
  "script", "style", "noscript", "iframe", "svg", "nav", "aside", "form",
  "button", "select", "textarea", "input", "object", "embed", "canvas",
  "video", "audio", "map",
]);

const CONTAINER_TAGS = new Set([
  "html", "body", "div", "section", "article", "main", "header", "footer",
  "figure", "figcaption", "address", "details", "summary", "table", "thead", "dl",
  "tbody", "tfoot", "hgroup", "search",
]);

const CHROME_WORDS = /\b(nav|menu|sidebar|footer|cookie|popup|modal|banner|social|share|breadcrumb|pagination)\b/i;

// Candidate scoring and chrome pruning thresholds. A candidate article must
// hold at least this share of the body's text, and a container under the
// text cap whose words are mostly link text reads as navigation.
const CANDIDATE_MIN_SHARE = 0.25;
const LINK_SCORE_WEIGHT = 2;
const CHROME_MAX_TEXT = 2000;
const LINK_PRUNE_MAX_TEXT = 500;
const LINK_PRUNE_RATIO = 0.6;
const CHARSET_SNIFF_BYTES = 2048;

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", copy: "©",
  reg: "®", trade: "™", hellip: "…", mdash: "—", ndash: "–", laquo: "«",
  raquo: "»", lsquo: "‘", rsquo: "’", ldquo: "“", rdquo: "”", bull: "•",
  middot: "·", deg: "°", plusmn: "±", times: "×", divide: "÷", frac12: "½",
  frac14: "¼", frac34: "¾", sup1: "¹", sup2: "²", sup3: "³", micro: "µ",
  para: "¶", sect: "§", dagger: "†", Dagger: "‡", permil: "‰", lsaquo: "‹",
  rsaquo: "›", euro: "€", pound: "£", yen: "¥", cent: "¢",
};

function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-fA-F]+|#\d+|[A-Za-z][A-Za-z0-9]+);/g, (whole, body: string) => {
    if (body.startsWith("#x") || body.startsWith("#X")) {
      const code = Number.parseInt(body.slice(2), 16);
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    }
    if (body.startsWith("#")) {
      const code = Number.parseInt(body.slice(1), 10);
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    }
    return NAMED_ENTITIES[body] ?? whole;
  });
}

function parseAttrs(text: string): Map<string, string> {
  const attrs = new Map<string, string>();
  const pattern = /([A-Za-z_:][A-Za-z0-9_.:-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'`=<>]+)))?/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text)) !== null) {
    const name = match[1]!.toLowerCase();
    const value = match[2] ?? match[3] ?? match[4] ?? "";
    attrs.set(name, decodeEntities(value));
  }
  return attrs;
}

/** A forgiving tree builder. Unclosed elements close when an ancestor
 * closes, stray end tags are ignored, and a `<` that opens nothing is text. */
function parseHtml(html: string): Node {
  const root: Node = { tag: "#root", attrs: new Map(), children: [] };
  const stack: Node[] = [root];
  const top = (): Node => stack[stack.length - 1]!;
  let index = 0;
  while (index < html.length) {
    const open = html.indexOf("<", index);
    if (open === -1) {
      top().children.push(decodeEntities(html.slice(index)));
      break;
    }
    if (open > index) top().children.push(decodeEntities(html.slice(index, open)));
    if (html.startsWith("<!--", open)) {
      const end = html.indexOf("-->", open + 4);
      index = end === -1 ? html.length : end + 3;
      continue;
    }
    let close = -1;
    {
      let quote = "";
      let lastSignificant = "";
      for (let scan = open + 1; scan < html.length; scan++) {
        const char = html[scan]!;
        if (quote) {
          if (char === quote) {
            quote = "";
            lastSignificant = char;
          }
        } else if ((char === '"' || char === "'") && lastSignificant === "=") {
          // A quote opens a value only right after "=", so an apostrophe
          // inside an unquoted value stays ordinary text.
          quote = char;
        } else if (char === ">") {
          close = scan;
          break;
        } else if (!/\s/.test(char)) {
          lastSignificant = char;
        }
      }
    }
    if (close === -1) {
      top().children.push(decodeEntities(html.slice(open)));
      break;
    }
    const rawTag = html.slice(open + 1, close);
    index = close + 1;
    if (rawTag.startsWith("!") || rawTag.startsWith("?")) continue;
    if (rawTag.startsWith("/")) {
      const name = rawTag.slice(1).trim().split(/\s/, 1)[0]!.toLowerCase();
      for (let depth = stack.length - 1; depth > 0; depth--) {
        if (stack[depth]!.tag === name) {
          stack.length = depth;
          break;
        }
      }
      continue;
    }
    const selfClosing = /\/\s*$/.test(rawTag);
    const nameMatch = /^([A-Za-z][A-Za-z0-9-]*)/.exec(rawTag.trimStart());
    if (!nameMatch) {
      top().children.push(decodeEntities(html.slice(open, close + 1)));
      continue;
    }
    const name = nameMatch[1]!.toLowerCase();
    // Implied end tags, scope bounded: a new li closes an open li (a list
    // boundary stops the search), dt and dd close each other, and a block
    // start closes an open p. Pop through the element that closes.
    const closeInScope = (targets: Set<string>, boundaries: Set<string>): void => {
      for (let depth = stack.length - 1; depth > 0; depth--) {
        const tag = stack[depth]!.tag;
        if (boundaries.has(tag)) return;
        if (targets.has(tag)) {
          stack.length = depth;
          return;
        }
      }
    };
    if (name === "li") closeInScope(LI_CLOSE_TARGETS, LIST_BOUNDARIES);
    else if (name === "dt" || name === "dd") closeInScope(DT_DD_CLOSE_TARGETS, DL_BOUNDARIES);
    if (P_CLOSERS.has(name)) {
      closeInScope(P_CLOSE_TARGETS, P_SCOPE_BOUNDARIES);
    }
    const node: Node = {
      tag: name,
      attrs: parseAttrs(rawTag.trimStart().slice(nameMatch[1]!.length)),
      children: [],
    };
    top().children.push(node);
    if (!selfClosing && !VOID_TAGS.has(name)) {
      stack.push(node);
      if (name === "script" || name === "style") {
        // Raw text until the matching end tag, so a `<` in a script string
        // cannot open a bogus element and unbalance the tree.
        const endAt = html.toLowerCase().indexOf(`</${name}`, index);
        if (endAt === -1) {
          node.children.push(html.slice(index));
          index = html.length;
        } else {
          node.children.push(html.slice(index, endAt));
          index = endAt;
        }
      }
    }
  }
  return root;
}

function isSkipped(node: Node): boolean {
  if (SKIP_TAGS.has(node.tag)) return true;
  if (node.attrs.has("hidden")) return true;
  if ((node.attrs.get("aria-hidden") ?? "").toLowerCase() === "true") return true;
  const style = (node.attrs.get("style") ?? "").replace(/\s+/g, "").toLowerCase();
  if (style.includes("display:none") || style.includes("visibility:hidden")) return true;
  if ((node.attrs.get("role") ?? "").toLowerCase() === "navigation") return true;
  return false;
}

function textOf(node: Node | string): string {
  if (typeof node === "string") return node;
  if (isSkipped(node)) return "";
  let out = "";
  for (const child of node.children) out += textOf(child) + " ";
  return out;
}

function linkTextOf(node: Node | string): string {
  if (typeof node === "string") return "";
  if (isSkipped(node)) return "";
  if (node.tag === "a") return textOf(node);
  let out = "";
  for (const child of node.children) out += linkTextOf(child) + " ";
  return out;
}

function collapsed(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function findAll(node: Node, tag: string, out: Node[]): void {
  for (const child of node.children) {
    if (typeof child === "string") continue;
    if (child.tag === tag) out.push(child);
    findAll(child, tag, out);
  }
}

/** The region to extract. An article or main with real text wins over the
 * body, scored by text length with link text counted against it twice. */
function pickCandidate(root: Node): Node {
  const bodies: Node[] = [];
  findAll(root, "body", bodies);
  const body = bodies[0] ?? root;
  const pool: Node[] = [];
  findAll(body, "article", pool);
  findAll(body, "main", pool);
  let best: Node | null = null;
  let bestScore = 0;
  for (const candidate of pool) {
    const total = collapsed(textOf(candidate)).length;
    const links = collapsed(linkTextOf(candidate)).length;
    const score = total - links * LINK_SCORE_WEIGHT;
    if (total > 0 && score > bestScore) {
      best = candidate;
      bestScore = score;
    }
  }
  if (best !== null) {
    const bodyText = collapsed(textOf(body)).length;
    // A stub article on a full page must not hide a much larger body.
    if (collapsed(textOf(best)).length >= bodyText * CANDIDATE_MIN_SHARE) return best;
  }
  return body;
}

function resolveLink(href: string, base: string): string | null {
  const trimmed = href.trim();
  if (!trimmed || trimmed.startsWith("javascript:") || trimmed.startsWith("data:")) return null;
  try {
    return new URL(trimmed, base).href;
  } catch {
    return trimmed.replaceAll(" ", "%20");
  }
}

function inlineText(node: Node | string, base: string): string {
  if (typeof node === "string") return node.replace(/\s+/g, " ");
  if (isSkipped(node)) return "";
  if (node.tag === "br") return " ";
  if (node.tag === "img") return "";
  let inner = "";
  for (const child of node.children) inner += inlineText(child, base);
  inner = inner.replace(/\s+/g, " ");
  const text = inner.trim();
  if (!text) return inner;
  switch (node.tag) {
    case "a": {
      const href = resolveLink(node.attrs.get("href") ?? "", base);
      return href ? `[${text}](${href})` : text;
    }
    case "strong":
    case "b":
      return `**${text}**`;
    case "em":
    case "i":
      return `*${text}*`;
    case "code":
      return `\`${text}\``;
    default:
      return inner;
  }
}

function pruneChrome(node: Node): boolean {
  // True when this subtree is navigation-like enough to drop whole: a
  // container whose text is mostly links, or a chrome-named container.
  if (node.tag === "article" || node.tag === "main" || node.tag === "p" || node.tag === "li") {
    return false;
  }
  const total = collapsed(textOf(node)).length;
  if (total === 0) return true;
  const named = `${node.attrs.get("class") ?? ""} ${node.attrs.get("id") ?? ""}`;
  if ((node.tag === "div" || node.tag === "section") && CHROME_WORDS.test(named) && total < CHROME_MAX_TEXT) {
    return true;
  }
  const links = collapsed(linkTextOf(node)).length;
  return total < LINK_PRUNE_MAX_TEXT && links > total * LINK_PRUNE_RATIO;
}

function renderBlocks(node: Node, base: string, out: string[]): void {
  let inlineRun = "";
  const flush = (): void => {
    const text = inlineRun.replace(/\s+/g, " ").trim();
    inlineRun = "";
    if (text) out.push(text);
  };
  for (const child of node.children) {
    if (typeof child === "string") {
      inlineRun += child.replace(/\s+/g, " ");
      continue;
    }
    if (isSkipped(child)) continue;
    const heading = /^h([1-6])$/.exec(child.tag);
    if (heading) {
      flush();
      const text = collapsed(inlineText(child, base));
      if (text) out.push(`${"#".repeat(Number(heading[1]))} ${text}`);
      continue;
    }
    if (child.tag === "p" || child.tag === "figcaption" || child.tag === "dt" || child.tag === "dd") {
      flush();
      const text = collapsed(inlineText(child, base));
      if (text) out.push(text);
      continue;
    }
    if (child.tag === "pre") {
      flush();
      const code = textOf(child).replace(/\n{3,}/g, "\n\n").trim();
      if (code) out.push("```\n" + code + "\n```");
      continue;
    }
    if (child.tag === "blockquote") {
      flush();
      const inner: string[] = [];
      renderBlocks(child, base, inner);
      const quoted = inner.join("\n\n").split("\n").map((line) => (line ? `> ${line}` : ">")).join("\n");
      if (inner.length > 0) out.push(quoted);
      continue;
    }
    if (child.tag === "ul" || child.tag === "ol") {
      flush();
      const items = renderList(child, base);
      if (items) out.push(items);
      continue;
    }
    if (child.tag === "hr") {
      flush();
      continue;
    }
    if (child.tag === "li") {
      flush();
      const text = collapsed(inlineText(child, base));
      if (text) out.push(`- ${text}`);
      continue;
    }
    if (child.tag === "tr") {
      flush();
      const cells: string[] = [];
      for (const cell of child.children) {
        if (typeof cell === "string" || isSkipped(cell)) continue;
        const text = collapsed(inlineText(cell, base));
        if (text) cells.push(text);
      }
      if (cells.length > 0) out.push(cells.join(" | "));
      continue;
    }
    if (CONTAINER_TAGS.has(child.tag)) {
      flush();
      if (!pruneChrome(child)) renderBlocks(child, base, out);
      continue;
    }
    inlineRun += inlineText(child, base);
  }
  flush();
}

function renderList(list: Node, base: string): string {
  const ordered = list.tag === "ol";
  const lines: string[] = [];
  let number = 1;
  for (const child of list.children) {
    if (typeof child === "string" || isSkipped(child) || child.tag !== "li") continue;
    const nested: string[] = [];
    let text = "";
    for (const part of child.children) {
      if (typeof part !== "string" && !isSkipped(part) && (part.tag === "ul" || part.tag === "ol")) {
        const sub = renderList(part, base);
        if (sub) nested.push(sub);
      } else {
        if (typeof part !== "string" && part.tag === "p" && text && !text.endsWith(" ")) text += " ";
        text += inlineText(part, base);
      }
    }
    const marker = ordered ? `${number}.` : "-";
    number += 1;
    const flat = collapsed(text);
    if (flat || nested.length > 0) {
      lines.push(`${marker} ${flat}`.trim());
      for (const sub of nested) {
        for (const line of sub.split("\n")) lines.push(`  ${line}`);
      }
    }
  }
  return lines.join("\n");
}

/** The article in `html` as markdown, or "" when nothing readable is there. */
export function extractArticleText(html: string, url: string): string {
  const root = parseHtml(html);
  const candidate = pickCandidate(root);
  const blocks: string[] = [];
  renderBlocks(candidate, url, blocks);
  return blocks.map((block) => block.trim()).filter(Boolean).join("\n\n").trim();
}

function sniffCharset(body: Buffer): string | null {
  const head = body.subarray(0, CHARSET_SNIFF_BYTES).toString("latin1");
  const match = /<meta[^>]+charset\s*=\s*["']?\s*([A-Za-z0-9._-]+)/i.exec(head);
  return match ? match[1]! : null;
}

function decodeBody(body: Buffer, charset: string | null): string {
  let label = charset || sniffCharset(body) || "utf-8";
  // A byte order mark outranks both the header and the meta tag.
  if (body.length >= 3 && body[0] === 0xef && body[1] === 0xbb && body[2] === 0xbf) label = "utf-8";
  else if (body.length >= 2 && body[0] === 0xff && body[1] === 0xfe) label = "utf-16le";
  else if (body.length >= 2 && body[0] === 0xfe && body[1] === 0xff) label = "utf-16be";
  try {
    return new TextDecoder(label, { fatal: false }).decode(body);
  } catch {
    return new TextDecoder("utf-8", { fatal: false }).decode(body);
  }
}

/** The article in `body` as markdown. The charset comes from the response
 * header when the caller has one, else from the page's own meta tag. */
export function extractArticle(body: Buffer, url: string, charset: string | null = null): string {
  return extractArticleText(decodeBody(body, charset), url);
}
