import { afterEach, describe, expect, it } from 'vitest';

import { getSupportContact } from '@/lib/config';
import { setMintConfig } from '@/test/utils/mint-config';

afterEach(() => setMintConfig());

describe('getSupportContact', () => {
  it('defaults to the DSO mailbox when the key is absent or empty', () => {
    setMintConfig({});
    expect(getSupportContact()).toBe('dso@tacc.utexas.edu');
    setMintConfig({ SUPPORT_CONTACT: '' });
    expect(getSupportContact()).toBe('dso@tacc.utexas.edu');
  });

  it('returns the configured contact', () => {
    setMintConfig({ SUPPORT_CONTACT: 'help@example.org' });
    expect(getSupportContact()).toBe('help@example.org');
  });
});
