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
});
