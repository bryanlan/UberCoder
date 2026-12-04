import { render, screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { renderMessageMarkdown } from './markdown';

function renderMarkdown(text: string, wikiLink?: (title: string, label: string, key: string) => React.ReactNode) {
  return render(<div>{renderMessageMarkdown(text, wikiLink)}</div>);
}

describe('renderMessageMarkdown tables', () => {
  it('renders a wide multi-column markdown table with alignments and inline italics', () => {
    const markdown = [
      '| Total Household (Managed / Held-Away) | Waltium C1 ($1.5k + 0.30%/0.15% ALL) | Waltium C2 ($2k + 0.30%/0.15% ALL) | Crafted ($3k + 0.50%/0.25% MGD) | Valiant *(if MGD / if ALL)* | Rain Dog ($10k + 0.25% MGD) | Avier (1%–0.6% ALL) | Prospero *(MGD only / w/ Pontera 75%)* | Vanguard (0.30% MGD only) |',
      '|---|---:|---:|---:|---:|---:|---:|---:|---:|',
      '| $500k ($200k / $300k) | $3,000 | $3,500 | $4,000 | hourly / $6,300 | below $1M min | $10,000 | $2,000 / $3,750 | $600 |',
      '| $1.0M ($400k / $600k) | $4,500 | $5,000 | $5,000 | $4,200 / $8,400 | below $1M min | $10,000 | $4,000 / $7,500 | $1,200 |',
      '| $2.0M ($800k / $1.2M) | $7,500 | $8,000 | $7,000 | $6,300 / $12,000 | below $1M min | $18,000 | $8,000 / $14,500 | $2,400 |',
      '| $5.0M ($2.0M / $3.0M) | $12,000 | $12,500 | $10,500 | $12,000 / $19,200 | $15,000 | $38,000 | $19,000 / $32,250 | $6,000 |',
    ].join('\n');

    const { container } = renderMarkdown(markdown);
    const table = screen.getByRole('table');
    expect(table.parentElement).toHaveClass('overflow-x-auto', 'max-w-full');

    const headers = within(table).getAllByRole('columnheader');
    expect(headers).toHaveLength(9);
    expect(headers[0]).toHaveTextContent('Total Household (Managed / Held-Away)');
    expect(headers[0]).toHaveClass('text-left');
    expect(headers[1]).toHaveClass('text-right');
    expect(headers[4]).toHaveTextContent('Valiant (if MGD / if ALL)');
    expect(headers[4]?.querySelector('em')).toHaveTextContent('(if MGD / if ALL)');
    expect(headers[7]?.querySelector('em')).toHaveTextContent('(MGD only / w/ Pontera 75%)');

    const bodyRows = container.querySelectorAll('tbody tr');
    expect(bodyRows).toHaveLength(4);
    const firstRowCells = within(bodyRows[0] as HTMLElement).getAllByRole('cell');
    expect(firstRowCells).toHaveLength(9);
    expect(firstRowCells[0]).toHaveTextContent('$500k ($200k / $300k)');
    expect(firstRowCells[0]).toHaveClass('text-left');
    expect(firstRowCells[1]).toHaveTextContent('$3,000');
    expect(firstRowCells[1]).toHaveClass('text-right');
    expect(firstRowCells[8]).toHaveTextContent('$600');
  });

  it('supports tables without outer pipes and all column alignments', () => {
    const markdown = [
      'Left | Center | Right',
      ':--- | :---: | ---:',
      'a | b | c',
    ].join('\n');

    renderMarkdown(markdown);
    const table = screen.getByRole('table');
    const headers = within(table).getAllByRole('columnheader');
    expect(headers[0]).toHaveClass('text-left');
    expect(headers[1]).toHaveClass('text-center');
    expect(headers[2]).toHaveClass('text-right');

    const cells = within(table).getAllByRole('cell');
    expect(cells.map((cell) => cell.textContent)).toEqual(['a', 'b', 'c']);
    expect(cells[0]).toHaveClass('text-left');
    expect(cells[1]).toHaveClass('text-center');
    expect(cells[2]).toHaveClass('text-right');
  });

  it('preserves escaped pipes, pipes inside inline code, inline formatting, wiki links, and <br> in cells', () => {
    const markdown = [
      '| Expression | Notes | Link |',
      '|---|---|---|',
      '| `a | b` | **bold** and *italic* and `a \\| b` and x \\| y | [[Design|Spec]]<br>Line 2 |',
    ].join('\n');

    renderMarkdown(markdown, (title, label, key) => (
      <button key={key} type="button" data-title={title}>{label}</button>
    ));

    const table = screen.getByRole('table');
    const cells = within(table).getAllByRole('cell');
    expect(cells).toHaveLength(3);
    expect(cells[0]?.querySelector('code')).toHaveTextContent('a | b');
    expect(cells[1]?.querySelector('strong')).toHaveTextContent('bold');
    expect(cells[1]?.querySelector('em')).toHaveTextContent('italic');
    expect(cells[1]?.querySelector('code')).toHaveTextContent('a | b');
    expect(cells[1]).toHaveTextContent('x | y');
    expect(within(cells[2]!).getByRole('button', { name: 'Spec' })).toHaveAttribute('data-title', 'Design');
    expect(cells[2]?.querySelector('br')).toBeInTheDocument();
    expect(cells[2]).toHaveTextContent('Line 2');
  });

  it('normalizes ragged rows to the header column count', () => {
    const markdown = [
      '| Col A | Col B | Col C |',
      '| --- | --- | --- |',
      '| only one |',
      '| one | two | three | extra |',
    ].join('\n');

    const { container } = renderMarkdown(markdown);
    const rows = container.querySelectorAll('tbody tr');
    expect(rows).toHaveLength(2);
    expect(within(rows[0] as HTMLElement).getAllByRole('cell').map((c) => c.textContent)).toEqual(['only one', '', '']);
    expect(within(rows[1] as HTMLElement).getAllByRole('cell').map((c) => c.textContent)).toEqual(['one', 'two', 'three']);
  });

  it('parses a table immediately after a paragraph without a blank line and stops before trailing blocks', () => {
    const markdown = [
      'Summary:',
      '| Key | Value |',
      '|---|---|',
      '| Status | OK |',
      'Next paragraph',
    ].join('\n');

    const { container } = renderMarkdown(markdown);
    const paragraphs = container.querySelectorAll('p');
    expect(paragraphs).toHaveLength(2);
    expect(paragraphs[0]).toHaveTextContent('Summary:');
    expect(paragraphs[1]).toHaveTextContent('Next paragraph');
    expect(screen.getByRole('table')).toBeInTheDocument();
    expect(screen.getByRole('cell', { name: 'OK' })).toBeInTheDocument();
  });

  it('renders header-only tables and does not parse tables inside fenced code blocks or mismatched delimiters', () => {
    const markdown = [
      '| Only Header | Second |',
      '|---|---|',
      '',
      '```markdown',
      '| Code | Table |',
      '|---|---|',
      '| 1 | 2 |',
      '```',
      '',
      '| Mismatched | Header |',
      '|---|',
      '| a | b |',
    ].join('\n');

    const { container } = renderMarkdown(markdown);
    expect(screen.getAllByRole('table')).toHaveLength(1);
    expect(container.querySelector('tbody')).toBeNull();
    expect(container.querySelector('pre code')).toHaveTextContent('| Code | Table |');
    expect(screen.getByText(/\| Mismatched \| Header \|/)).toBeInTheDocument();
  });

  it('does not treat spaced multiplication asterisks as italics', () => {
    const { container } = renderMarkdown('Cost is 2 * 3 * 4 and *emphasized*.');
    expect(container.querySelectorAll('em')).toHaveLength(1);
    expect(container.querySelector('em')).toHaveTextContent('emphasized');
    expect(container).toHaveTextContent('Cost is 2 * 3 * 4 and emphasized.');
  });
});
