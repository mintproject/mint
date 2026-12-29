import { describe, expect, it } from 'vitest';

import {
  DELETE_REFUSED_MESSAGE,
  deleteConfirmationText,
} from '@/components/models-browse/delete-messages';

describe('configuration delete messages', () => {
  it('says why the catalog refuses a delete, not only that the user may not own it', () => {
    expect(DELETE_REFUSED_MESSAGE).toMatch(/was not deleted/);
    expect(DELETE_REFUSED_MESSAGE).toMatch(/owner/);
    expect(DELETE_REFUSED_MESSAGE).toMatch(/setups/);
    expect(DELETE_REFUSED_MESSAGE).toMatch(/thread or run/);
  });

  it('does not promise that a run keeps the configuration while its link is cleared', () => {
    const text = deleteConfirmationText('My setup');
    expect(text).toMatch(/^Delete My setup\?/);
    expect(text).not.toMatch(/link may be cleared/);
    expect(text).toMatch(/thread or run/);
  });
});
