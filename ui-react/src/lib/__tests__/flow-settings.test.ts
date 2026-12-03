import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  choiceLabel,
  choiceText,
  fetchFlowSettings,
  settingText,
  settingTitle,
  visibilityOf,
} from '../flow-settings';

const SETTING = {
  name: 'match_mode',
  parameter_id: 'cfg_setting_match_mode',
  visibility: 'shown',
  title: 'How terms are counted',
};

afterEach(() => vi.unstubAllGlobals());

describe('naming and showing a setting', () => {
  it('prefers the piece title and falls back to the name with spaces', () => {
    expect(settingTitle('match_mode', { title: 'How terms are counted' })).toBe(
      'How terms are counted',
    );
    expect(settingTitle('match_mode', {})).toBe('match mode');
    expect(settingTitle('match_mode', { title: '  ' })).toBe('match mode');
    expect(settingTitle('top_n')).toBe('top n');
  });

  it('labels a choice by its title, else its value', () => {
    expect(choiceLabel({ value: 'a', title: 'Automatic' })).toBe('Automatic');
    expect(choiceLabel({ value: 5 })).toBe('5');
  });

  it('reads a value as its choice title, else as itself', () => {
    const details = {
      choices: [
        { value: 'auto', title: 'Prototype counting' },
        { value: 'longest_match', title: 'Longest term wins' },
      ],
    };
    expect(choiceText(details, 'longest_match')).toBe('Longest term wins');
    expect(choiceText(details, 'other')).toBe('other');
    expect(choiceText(undefined, '4')).toBe('4');
  });

  it('writes a value as the text an input shows', () => {
    expect(settingText('x')).toBe('x');
    expect(settingText(25)).toBe('25');
    expect(settingText(false)).toBe('false');
    expect(settingText(undefined)).toBe('');
    expect(settingText(null)).toBe('');
  });

  it('takes the authors choice, else the pieces hint, else shown', () => {
    expect(visibilityOf({ visibility: 'hidden' }, { advanced: true })).toBe('hidden');
    expect(visibilityOf({ fixed: true }, { advanced: true })).toBe('advanced');
    expect(visibilityOf(undefined, {})).toBe('shown');
    expect(visibilityOf({ visibility: 'bogus' as never }, undefined)).toBe('shown');
  });
});

describe('fetchFlowSettings', () => {
  const answers = (body: unknown, ok = true) => {
    const fetchMock = vi.fn().mockResolvedValue({ ok, json: async () => body });
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
  };

  it('reads the settings of a flow with the callers token', async () => {
    const fetchMock = answers({
      settings: [SETTING, { name: 'broken' }],
      thread_bound: ['start', 3],
    });
    const found = await fetchFlowSettings('https://w3id.org/okn/i/mint/dict', 'tok');
    expect(found?.settings).toEqual([SETTING]);
    expect(found?.thread_bound).toEqual(['start']);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(String(url)).toContain(
      `/flows/${encodeURIComponent('https://w3id.org/okn/i/mint/dict')}/settings`,
    );
    expect((init as RequestInit).headers).toEqual({ Authorization: 'Bearer tok' });
  });

  it('reads settings keyed by name, each taking its name from the key', async () => {
    answers({
      settings: {
        lexicon_uri: { type: 'string', fixed: null, visibility: 'shown', value: null },
        top_n: { type: 'integer', visibility: 'hidden' },
        broken: 'x',
      },
      thread_bound: [],
    });
    const found = await fetchFlowSettings('flowX', 'tok');
    expect(
      found?.settings.map((setting) => [setting.name, setting.type, setting.visibility]),
    ).toEqual([
      ['lexicon_uri', 'string', 'shown'],
      ['top_n', 'integer', 'hidden'],
    ]);
  });

  it.each([
    ['no token', null, { settings: [] }, true],
    ['a refusal', 'tok', { settings: [] }, false],
    ['a malformed answer', 'tok', { nope: 1 }, true],
  ])('is null for %s', async (_name, token, body, ok) => {
    answers(body, ok);
    expect(await fetchFlowSettings('f', token)).toBeNull();
  });

  it('is null when the adapter cannot be reached', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('down')));
    expect(await fetchFlowSettings('f', 'tok')).toBeNull();
  });
});
