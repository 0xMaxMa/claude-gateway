/**
 * Standard Markdown → Slack `mrkdwn` (Crown-Labs/getpod#3500).
 *
 * Agents answer in ordinary Markdown. Slack does not render it: `**bold**`
 * shows its asterisks, `[text](url)` stays literal and `#` headings are plain
 * lines. Telegram gets the same reply converted (toTelegramHtml); this is the
 * Slack equivalent. Structural parsing only (AGENTS.md): it reads Markdown
 * syntax, never the meaning of the text.
 *
 * - `**x**` / `__x__` → `*x*`, `*x*` / `_x_` → `_x_`, `~~x~~` → `~x~`
 * - `[text](url)` → `<url|text>`
 * - `# Heading` (any level) → `*Heading*`
 * - `-` / `*` / `+` bullets → `•` (indentation kept)
 * - fenced blocks and `inline code` pass through untouched (fence language
 *   tags are dropped — Slack would print them)
 * - `&`, `<`, `>` are escaped everywhere, as the Slack API requires.
 */

const BOLD = '\u0001'; // placeholder so the italic pass cannot touch bold output

function escapeSlack(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** Convert inline Markdown in one line of non-code text. */
function convertInline(line: string): string {
  // Split off `inline code` spans so nothing inside them is rewritten.
  const parts = line.split(/(`[^`\n]+`)/);
  return parts
    .map((part, i) => {
      if (i % 2 === 1) return escapeSlack(part); // code span: escape only
      let s = escapeSlack(part);
      // Links first: their text may itself carry emphasis markers.
      s = s.replace(/\[([^\]\n]+)\]\(([^)\s]+)\)/g, (_m, text: string, url: string) => `<${url}|${text}>`);
      s = s.replace(/\*\*(?=\S)([^*\n]+?)\*\*/g, `${BOLD}$1${BOLD}`);
      s = s.replace(/__(?=\S)([^_\n]+?)__/g, `${BOLD}$1${BOLD}`);
      s = s.replace(/(^|[^*\w])\*(?=\S)([^*\n]+?)\*(?![*\w])/g, '$1_$2_');
      s = s.replace(/~~(?=\S)([^~\n]+?)~~/g, '~$1~');
      return s.split(BOLD).join('*');
    })
    .join('');
}

/** Convert one non-code line, including its block-level syntax. */
function convertLine(line: string): string {
  const heading = /^\s{0,3}#{1,6}\s+(.+?)\s*#*\s*$/.exec(line);
  if (heading) {
    // Emphasis inside a heading would nest `*`; the heading is bold already.
    const inner = convertInline(heading[1]).split('*').join('');
    return `*${inner}*`;
  }
  const bullet = /^(\s*)[-*+]\s+(.*)$/.exec(line);
  if (bullet) return `${bullet[1]}• ${convertInline(bullet[2])}`;
  return convertInline(line);
}

export function toSlackMrkdwn(markdown: string): string {
  const out: string[] = [];
  let inFence = false;
  for (const line of markdown.split('\n')) {
    const fence = /^\s*```/.test(line);
    if (fence) {
      // Opening fence: drop the language tag. Closing fence: plain ```.
      out.push(inFence ? '```' : line.replace(/^(\s*```).*$/, '$1'));
      inFence = !inFence;
      continue;
    }
    out.push(inFence ? escapeSlack(line) : convertLine(line));
  }
  return out.join('\n');
}
