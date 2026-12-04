import type { ReactNode } from 'react';

export type WikiLinkRenderer = (title: string, label: string, key: string) => ReactNode;

type TableAlignment = 'left' | 'center' | 'right';

const TABLE_ALIGNMENT_CLASS: Record<TableAlignment, string> = {
  left: 'text-left',
  center: 'text-center',
  right: 'text-right',
};

function renderInlineMarkdown(text: string, wikiLink?: WikiLinkRenderer): ReactNode[] {
  const nodes: ReactNode[] = [];
  const pattern = wikiLink
    ? /(\[\[[^\]\n]+\]\]|`[^`]+`|\*\*\*[^\s*](?:[^*\n]*[^\s*])?\*\*\*|\*\*[^*\n]+\*\*|\*[^\s*](?:[^*\n]*[^\s*])?\*)/g
    : /(`[^`]+`|\*\*\*[^\s*](?:[^*\n]*[^\s*])?\*\*\*|\*\*[^*\n]+\*\*|\*[^\s*](?:[^*\n]*[^\s*])?\*)/g;
  let cursor = 0;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text)) !== null) {
    if (match.index > cursor) {
      nodes.push(text.slice(cursor, match.index));
    }
    const token = match[0];
    if (wikiLink && token.startsWith('[[')) {
      const [title, label] = token.slice(2, -2).split('|', 2);
      nodes.push(wikiLink(title?.trim() ?? '', label?.trim() || title?.trim() || '', `${match.index}:wiki`));
    } else if (token.startsWith('`')) {
      nodes.push(
        <code key={`${match.index}:code`} className="font-mono text-[0.92em] text-inherit">
          {token.slice(1, -1)}
        </code>,
      );
    } else if (token.startsWith('***')) {
      nodes.push(
        <strong key={`${match.index}:bold-italic`} className="font-semibold text-inherit">
          <em>{token.slice(3, -3)}</em>
        </strong>,
      );
    } else if (token.startsWith('**')) {
      nodes.push(<strong key={`${match.index}:bold`} className="font-semibold text-inherit">{token.slice(2, -2)}</strong>);
    } else {
      nodes.push(<em key={`${match.index}:italic`} className="italic text-inherit">{token.slice(1, -1)}</em>);
    }
    cursor = match.index + token.length;
  }
  if (cursor < text.length) {
    nodes.push(text.slice(cursor));
  }
  return nodes;
}

function renderInlineLines(lines: string[], wikiLink?: WikiLinkRenderer): ReactNode[] {
  return lines.flatMap((line, index) => [
    ...renderInlineMarkdown(line, wikiLink && ((title, label, key) => wikiLink(title, label, `${index}:${key}`))),
    ...(index < lines.length - 1 ? [<br key={`br:${index}`} />] : []),
  ]);
}

function renderTableCell(cell: string, wikiLink?: WikiLinkRenderer): ReactNode[] {
  const lines = cell.split(/<br\s*\/?>/i);
  return renderInlineLines(lines, wikiLink);
}

function findClosingBackticks(text: string, from: number, tickLength: number): number {
  let i = from;
  while (i < text.length) {
    if (text[i] !== '`') {
      i += 1;
      continue;
    }
    let runLength = 0;
    while (i + runLength < text.length && text[i + runLength] === '`') {
      runLength += 1;
    }
    if (runLength === tickLength) {
      return i;
    }
    i += runLength;
  }
  return -1;
}

function splitTableCells(line: string): string[] | null {
  const trimmed = line.trim();
  if (!trimmed || trimmed === '|') {
    return null;
  }

  const hasLeadingPipe = trimmed.startsWith('|');
  const start = hasLeadingPipe ? 1 : 0;
  let end = trimmed.length;
  let hasTrailingPipe = false;

  if (end > start && trimmed[end - 1] === '|') {
    let backslashes = 0;
    for (let i = end - 2; i >= start && trimmed[i] === '\\'; i -= 1) {
      backslashes += 1;
    }
    if (backslashes % 2 === 0) {
      hasTrailingPipe = true;
      end -= 1;
    }
  }

  const inner = trimmed.slice(start, end);
  const cells: string[] = [];
  let current = '';
  let sawCellSeparator = false;

  for (let i = 0; i < inner.length; ) {
    const ch = inner[i];
    if (ch === '\\') {
      let backslashes = 0;
      while (i + backslashes < inner.length && inner[i + backslashes] === '\\') {
        backslashes += 1;
      }
      if (inner[i + backslashes] === '|') {
        if (backslashes % 2 === 1) {
          current += inner.slice(i, i + backslashes - 1) + '|';
          i += backslashes + 1;
        } else {
          current += inner.slice(i, i + backslashes);
          i += backslashes;
        }
        continue;
      }
      current += inner.slice(i, i + backslashes);
      i += backslashes;
      continue;
    }
    if (ch === '`') {
      let tickLength = 0;
      while (i + tickLength < inner.length && inner[i + tickLength] === '`') {
        tickLength += 1;
      }
      const closeIndex = findClosingBackticks(inner, i + tickLength, tickLength);
      if (closeIndex !== -1) {
        const spanEnd = closeIndex + tickLength;
        for (let j = i; j < spanEnd; j += 1) {
          if (inner[j] === '\\' && inner[j + 1] === '|') {
            current += '|';
            j += 1;
          } else {
            current += inner[j];
          }
        }
        i = spanEnd;
        continue;
      }
      current += inner.slice(i, i + tickLength);
      i += tickLength;
      continue;
    }
    if (ch === '[' && inner[i + 1] === '[') {
      const closeIndex = inner.indexOf(']]', i + 2);
      if (closeIndex !== -1) {
        const spanEnd = closeIndex + 2;
        for (let j = i; j < spanEnd; j += 1) {
          if (inner[j] === '\\' && inner[j + 1] === '|') {
            current += '|';
            j += 1;
          } else {
            current += inner[j];
          }
        }
        i = spanEnd;
        continue;
      }
    }
    if (ch === '|') {
      cells.push(current.trim());
      current = '';
      sawCellSeparator = true;
      i += 1;
      continue;
    }
    current += ch;
    i += 1;
  }
  cells.push(current.trim());

  if (!hasLeadingPipe && !hasTrailingPipe && !sawCellSeparator) {
    return null;
  }

  return cells;
}

function parseTableAlignments(line: string): TableAlignment[] | null {
  const cells = splitTableCells(line);
  if (!cells || cells.length === 0) {
    return null;
  }
  const alignments: TableAlignment[] = [];
  for (const cell of cells) {
    if (!/^:?-{1,}:?$/.test(cell)) {
      return null;
    }
    const startsColon = cell.startsWith(':');
    const endsColon = cell.endsWith(':');
    if (startsColon && endsColon) {
      alignments.push('center');
    } else if (endsColon) {
      alignments.push('right');
    } else {
      alignments.push('left');
    }
  }
  return alignments;
}

function parseTableHeader(lines: string[], startIndex: number): { headers: string[]; alignments: TableAlignment[] } | null {
  if (startIndex + 1 >= lines.length) {
    return null;
  }
  const headers = splitTableCells(lines[startIndex] ?? '');
  if (!headers || headers.length === 0) {
    return null;
  }
  const alignments = parseTableAlignments(lines[startIndex + 1] ?? '');
  if (!alignments || alignments.length !== headers.length) {
    return null;
  }
  return { headers, alignments };
}

function isSimpleMarkdownBlockStart(line: string): boolean {
  const trimmed = line.trim();
  return /^```/.test(trimmed)
    || /^#{1,4}\s+/.test(trimmed)
    || /^[-*_]{3,}$/.test(trimmed)
    || /^>\s?/.test(trimmed)
    || /^[-*]\s+/.test(trimmed)
    || /^\d+[.)]\s+/.test(trimmed);
}

function isMarkdownBlockStart(lines: string[], index: number): boolean {
  return isSimpleMarkdownBlockStart(lines[index] ?? '') || parseTableHeader(lines, index) !== null;
}

export function renderMessageMarkdown(text: string, wikiLink?: WikiLinkRenderer): ReactNode[] {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const blocks: ReactNode[] = [];
  let index = 0;

  while (index < lines.length) {
    const line = lines[index] ?? '';
    const trimmed = line.trim();
    if (!trimmed) {
      index += 1;
      continue;
    }

    if (/^```/.test(trimmed)) {
      const codeLines: string[] = [];
      index += 1;
      while (index < lines.length && !/^```/.test((lines[index] ?? '').trim())) {
        codeLines.push(lines[index] ?? '');
        index += 1;
      }
      if (index < lines.length) {
        index += 1;
      }
      blocks.push(
        <pre key={`code:${index}`} className="my-3 overflow-x-auto border-l border-current pl-3 text-xs leading-5 text-inherit">
          <code>{codeLines.join('\n')}</code>
        </pre>,
      );
      continue;
    }

    const headingMatch = trimmed.match(/^(#{1,4})\s+(.*)$/);
    if (headingMatch) {
      blocks.push(
        <div key={`heading:${index}`} className="mt-4 text-base font-semibold text-inherit first:mt-0">
          {renderInlineMarkdown(headingMatch[2] ?? '', wikiLink)}
        </div>,
      );
      index += 1;
      continue;
    }

    if (/^[-*_]{3,}$/.test(trimmed)) {
      blocks.push(<div key={`rule:${index}`} className="my-4 border-t border-slate-800" />);
      index += 1;
      continue;
    }

    if (/^>\s?/.test(trimmed)) {
      const quoteLines: string[] = [];
      while (index < lines.length && /^>\s?/.test((lines[index] ?? '').trim())) {
        quoteLines.push((lines[index] ?? '').trim().replace(/^>\s?/, ''));
        index += 1;
      }
      blocks.push(
        <blockquote key={`quote:${index}`} className="my-3 pl-3 text-inherit">
          {renderInlineLines(quoteLines, wikiLink)}
        </blockquote>,
      );
      continue;
    }

    if (/^[-*]\s+/.test(trimmed)) {
      const items: string[] = [];
      while (index < lines.length && /^[-*]\s+/.test((lines[index] ?? '').trim())) {
        items.push((lines[index] ?? '').trim().replace(/^[-*]\s+/, ''));
        index += 1;
      }
      blocks.push(
        <ul key={`ul:${index}`} className="my-3 list-disc space-y-1 pl-5">
          {items.map((item, itemIndex) => <li key={itemIndex}>{renderInlineMarkdown(item, wikiLink)}</li>)}
        </ul>,
      );
      continue;
    }

    if (/^\d+[.)]\s+/.test(trimmed)) {
      const items: string[] = [];
      while (index < lines.length && /^\d+[.)]\s+/.test((lines[index] ?? '').trim())) {
        items.push((lines[index] ?? '').trim().replace(/^\d+[.)]\s+/, ''));
        index += 1;
      }
      blocks.push(
        <ol key={`ol:${index}`} className="my-3 list-decimal space-y-1 pl-5">
          {items.map((item, itemIndex) => <li key={itemIndex}>{renderInlineMarkdown(item, wikiLink)}</li>)}
        </ol>,
      );
      continue;
    }

    const tableHeader = parseTableHeader(lines, index);
    if (tableHeader) {
      const tableStartIndex = index;
      const columnCount = tableHeader.alignments.length;
      const rows: string[][] = [];
      index += 2;
      while (index < lines.length) {
        const rowLine = lines[index] ?? '';
        const rowTrimmed = rowLine.trim();
        if (!rowTrimmed || isSimpleMarkdownBlockStart(rowLine)) {
          break;
        }
        const rawCells = splitTableCells(rowLine);
        if (!rawCells) {
          break;
        }
        const normalizedRow = rawCells.slice(0, columnCount);
        while (normalizedRow.length < columnCount) {
          normalizedRow.push('');
        }
        rows.push(normalizedRow);
        index += 1;
      }
      blocks.push(
        <div
          key={`table:${tableStartIndex}`}
          className="scrollbar-thin my-3 max-w-full overflow-x-auto rounded-lg border border-slate-800 bg-slate-900/40"
        >
          <table className="min-w-full border-collapse break-normal text-xs leading-5 text-inherit sm:text-[13px]">
            <thead className="border-b border-slate-700/80 bg-slate-900/90">
              <tr>
                {tableHeader.headers.map((header, colIndex) => (
                  <th
                    key={colIndex}
                    scope="col"
                    className={`border-r border-slate-800/60 px-3 py-2 align-bottom font-semibold text-inherit last:border-r-0 ${TABLE_ALIGNMENT_CLASS[tableHeader.alignments[colIndex] ?? 'left']}`}
                  >
                    {renderTableCell(
                      header,
                      wikiLink && ((title, label, key) => wikiLink(title, label, `t${tableStartIndex}:h${colIndex}:${key}`)),
                    )}
                  </th>
                ))}
              </tr>
            </thead>
            {rows.length > 0 && (
              <tbody className="divide-y divide-slate-800/80">
                {rows.map((row, rowIndex) => (
                  <tr key={rowIndex} className="transition-colors odd:bg-slate-950/30 even:bg-slate-900/35 hover:bg-slate-800/40">
                    {row.map((cell, colIndex) => (
                      <td
                        key={colIndex}
                        className={`border-r border-slate-800/60 px-3 py-2 align-top tabular-nums last:border-r-0 ${TABLE_ALIGNMENT_CLASS[tableHeader.alignments[colIndex] ?? 'left']}`}
                      >
                        {renderTableCell(
                          cell,
                          wikiLink && ((title, label, key) => wikiLink(title, label, `t${tableStartIndex}:r${rowIndex}:c${colIndex}:${key}`)),
                        )}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            )}
          </table>
        </div>,
      );
      continue;
    }

    const paragraphLines = [line];
    index += 1;
    while (index < lines.length && (lines[index] ?? '').trim() && !isMarkdownBlockStart(lines, index)) {
      paragraphLines.push(lines[index] ?? '');
      index += 1;
    }
    blocks.push(
      <p key={`p:${index}`} className="my-3 first:mt-0 last:mb-0">
        {renderInlineLines(paragraphLines, wikiLink)}
      </p>,
    );
  }

  return blocks.length > 0 ? blocks : [text];
}
