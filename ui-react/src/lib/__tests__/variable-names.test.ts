import { describe, expect, it } from 'vitest';
import { humanizeVariable, ioDisplayName, variableDisplayName } from '../variable-names';

describe('humanizeVariable', () => {
  it('reads a code name as words', () => {
    expect(humanizeVariable('document_collection__sensemaking_report')).toBe(
      'Document collection sensemaking report',
    );
  });

  it('takes the last segment of a URI', () => {
    expect(humanizeVariable('https://w3id.org/okn/i/mint/lexicon__term_set')).toBe(
      'Lexicon term set',
    );
  });

  it('never returns an empty string', () => {
    expect(humanizeVariable('___')).toBe('___');
    expect(humanizeVariable('')).toBe('');
  });
});

describe('ioDisplayName', () => {
  it('prefers the dataset label', () => {
    expect(ioDisplayName({ label: 'Documents', variableLabel: 'document_collection__text' })).toBe(
      'Documents',
    );
  });

  it('falls back to the variable when the label is a code name or a URI', () => {
    expect(
      ioDisplayName({ label: 'document_collection__text', variableLabel: 'lexicon__term_set' }),
    ).toBe('Lexicon term set');
    expect(
      ioDisplayName({ label: 'https://x.org/spec/1', variableLabel: 'lexicon__term_set' }),
    ).toBe('Lexicon term set');
  });

  it('humanizes the label when there is no variable', () => {
    expect(ioDisplayName({ label: 'draft_lexicon' })).toBe('Draft lexicon');
  });
});

describe('variableDisplayName', () => {
  const models = [
    {
      outputLabels: ['Sensemaking report'],
      outputVarIds: [['https://x.org/sv/document_collection__sensemaking_report']],
      needs: [{ name: 'Documents', varIds: ['https://x.org/sv/document_collection__text'] }],
    },
  ];

  it('uses the label of an output that carries the variable, by id or by name', () => {
    const id = 'https://x.org/sv/document_collection__sensemaking_report';
    expect(variableDisplayName(id, models)).toBe('Sensemaking report');
    expect(variableDisplayName('document_collection__sensemaking_report', models)).toBe(
      'Sensemaking report',
    );
  });

  it('then an input', () => {
    expect(variableDisplayName('https://x.org/sv/document_collection__text', models)).toBe(
      'Documents',
    );
  });

  it('else the code name in words', () => {
    expect(variableDisplayName('lexicon__term_set', models)).toBe('Lexicon term set');
    expect(variableDisplayName('lexicon__term_set')).toBe('Lexicon term set');
  });
});
