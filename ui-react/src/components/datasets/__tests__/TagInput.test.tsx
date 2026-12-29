import { describe, expect, it } from 'vitest';
import { useState } from 'react';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import { TagInput } from '@/components/datasets/TagInput';

function Harness({ initial = [] as string[] }) {
  const [tags, setTags] = useState<string[]>(initial);
  return (
    <>
      <label htmlFor="tags">Keywords</label>
      <TagInput id="tags" value={tags} onChange={setTags} />
      <output data-testid="tags">{JSON.stringify(tags)}</output>
    </>
  );
}

const tags = () => JSON.parse(screen.getByTestId('tags').textContent ?? '[]') as string[];

describe('TagInput', () => {
  it('shows a tag as it will be saved: no # or other symbols', async () => {
    render(<Harness />);
    await userEvent.type(screen.getByLabelText('Keywords'), '#flood{Enter}');
    expect(tags()).toEqual(['flood']);
    expect(screen.getByRole('list', { name: 'Tags' })).toHaveTextContent('flood');
    expect(screen.queryByText('#flood')).not.toBeInTheDocument();
  });

  it('splits on commas, cleans each tag, and skips repeats in any case', async () => {
    render(<Harness initial={['Flood']} />);
    await userEvent.type(screen.getByLabelText('Keywords'), '#flood, sea/level,');
    expect(tags()).toEqual(['Flood', 'sea level']);
  });

  it('adds nothing for a tag made only of symbols', async () => {
    render(<Harness />);
    await userEvent.type(screen.getByLabelText('Keywords'), '###{Enter}');
    expect(tags()).toEqual([]);
  });
});
