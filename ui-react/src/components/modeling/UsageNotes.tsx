/**
 * UsageNotes — a model's "how to read the results", as its author wrote it: headings (a line
 * that starts with `#`), and paragraphs with **bold** and `code` inside them. Only those are
 * read; everything else is plain text, and nothing is ever inserted as HTML.
 */
import type { ReactNode } from 'react';

const INLINE = /(\*\*[^*]+\*\*|`[^`]+`)/g;
const HEADING = /^#{1,6}(?:\s+(.*))?$/;

type Block = { kind: 'heading' | 'paragraph'; text: string };

function inline(text: string): ReactNode[] {
  return text.split(INLINE).map((part, index) => {
    if (part.startsWith('**') && part.endsWith('**') && part.length > 4) {
      return <strong key={index}>{part.slice(2, -2)}</strong>;
    }
    if (part.startsWith('`') && part.endsWith('`') && part.length > 2) {
      return (
        <code key={index} className="rounded bg-muted px-1 text-xs">
          {part.slice(1, -1)}
        </code>
      );
    }
    return part;
  });
}

/** Blank lines end a paragraph; a heading line stands alone even without blank lines round it. */
function blocks(text: string): Block[] {
  const out: Block[] = [];
  let lines: string[] = [];
  const flush = () => {
    const paragraph = lines.join(' ').trim();
    if (paragraph) out.push({ kind: 'paragraph', text: paragraph });
    lines = [];
  };
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    const heading = HEADING.exec(line);
    if (heading) {
      flush();
      const title = (heading[1] ?? '').replace(/(^|\s+)#+$/, '').trim();
      if (title) out.push({ kind: 'heading', text: title });
    } else if (line) {
      lines.push(line);
    } else {
      flush();
    }
  }
  flush();
  return out;
}

export function UsageNotes({ text }: { text: string }) {
  return (
    <div className="space-y-2" data-testid="usage-notes">
      {blocks(text).map((block, index) =>
        // The side panel's sections are h4, so the notes' own headings sit one level below.
        block.kind === 'heading' ? (
          <h5 key={index} className="pt-1 font-semibold text-foreground">
            {inline(block.text)}
          </h5>
        ) : (
          <p key={index}>{inline(block.text)}</p>
        ),
      )}
    </div>
  );
}
