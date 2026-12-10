import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';

import { UsageNotes } from '../UsageNotes';

describe('UsageNotes', () => {
  it('draws paragraphs with bold and code, and nothing else as markup', () => {
    const { container } = render(
      <UsageNotes
        text={
          '**What a frame is.** A recurring way\nthe documents talk.\n\nSee `passage_frames.csv` <b>now</b>.'
        }
      />,
    );
    const paragraphs = screen.getByTestId('usage-notes').querySelectorAll('p');
    expect(paragraphs).toHaveLength(2);
    expect(paragraphs[0]).toHaveTextContent('What a frame is. A recurring way the documents talk.');
    expect(screen.getByText('What a frame is.').tagName).toBe('STRONG');
    expect(screen.getByText('passage_frames.csv').tagName).toBe('CODE');
    expect(container.querySelector('b')).toBeNull();
    expect(paragraphs[1]).toHaveTextContent('<b>now</b>');
  });

  it('draws a # line as a heading, not as literal hashes', () => {
    render(
      <UsageNotes
        text={
          '### Ingest corpus\n\n**What it does.** Reads the documents.\n\n## Draft lexicon\n\nDrafts `lexicon.csv`.'
        }
      />,
    );
    const headings = screen.getAllByRole('heading', { level: 5 });
    expect(headings.map((h) => h.textContent)).toEqual(['Ingest corpus', 'Draft lexicon']);
    expect(screen.getByTestId('usage-notes')).not.toHaveTextContent('#');
    expect(screen.getByTestId('usage-notes').querySelectorAll('p')).toHaveLength(2);
    expect(screen.getByText('lexicon.csv').tagName).toBe('CODE');
  });

  it('ends a paragraph at a heading even without a blank line round it', () => {
    render(<UsageNotes text={'Before the step.\n### Draft lexicon ###\nWhat it writes.'} />);
    const notes = screen.getByTestId('usage-notes');
    expect(screen.getByRole('heading', { level: 5 })).toHaveTextContent(/^Draft lexicon$/);
    const paragraphs = notes.querySelectorAll('p');
    expect([...paragraphs].map((p) => p.textContent)).toEqual([
      'Before the step.',
      'What it writes.',
    ]);
  });

  it('keeps a hash with no space after it, and drops an empty heading', () => {
    render(<UsageNotes text={'#hashtag stays text\n\n###\n\nLast.'} />);
    expect(screen.queryByRole('heading')).toBeNull();
    const paragraphs = screen.getByTestId('usage-notes').querySelectorAll('p');
    expect([...paragraphs].map((p) => p.textContent)).toEqual(['#hashtag stays text', 'Last.']);
  });
});
