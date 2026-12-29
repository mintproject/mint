/**
 * Searching pins variables whose NAME matches the text above the semantic
 * results (a similarity ranking can bury an obvious name), and a caller can pin
 * chosen ids when there is no search (mint #525, #527).
 */
import { MockedProvider } from '@apollo/client/testing';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { StandardVariableCombobox } from '@/components/autocomplete/StandardVariableCombobox';
import { IndicatorAdapterInferenceDocument } from '@/components/autocomplete/useScopedStandardVariables';
import {
  GetIndicatorVariableOptionsDocument,
  PrefetchReferenceDataDocument,
} from '@/graphql/generated/graphql';

const semantic = vi.hoisted(() => ({
  results: null as Array<{ id: string; label?: string | null }> | null,
}));
vi.mock('@/hooks/useSemanticSearch', () => ({
  useSemanticSearch: (query: string) => ({
    results: query.trim() ? semantic.results : null,
    loading: false,
    error: null,
  }),
}));

const sv = (id: string, label: string) => ({
  __typename: 'modelcatalog_standard_variable',
  id,
  label,
  description: null,
});

const TEXT = sv('sv-text', 'document_collection__text');
const REPORT = sv('sv-report', 'document_collection__sensemaking_report');
const FLUX = sv('sv-flux', 'land_surface_terrain~left_channel~stream_reach_water__volume_flux');

const catalogMock = {
  request: { query: PrefetchReferenceDataDocument },
  result: { data: { modelcatalog_standard_variable: [TEXT, REPORT, FLUX], modelcatalog_unit: [] } },
};

/** The indicator scope offers only the report. */
const indicatorMocks = [
  {
    request: { query: GetIndicatorVariableOptionsDocument },
    result: {
      data: {
        modelcatalog_dataset_specification_presentation: [
          {
            __typename: 'modelcatalog_dataset_specification_presentation',
            dataset_specification_id: 'ds-r',
            presentation_id: 'p-r',
            presentation: {
              __typename: 'modelcatalog_variable_presentation',
              id: 'p-r',
              standard_variable: REPORT,
            },
          },
        ],
      },
    },
  },
  {
    request: { query: IndicatorAdapterInferenceDocument },
    result: { data: { adapterTransforms: [] } },
  },
];

async function openAndType(
  mocks: unknown[],
  props: Partial<React.ComponentProps<typeof StandardVariableCombobox>>,
  text?: string,
) {
  const user = userEvent.setup();
  render(
    <MockedProvider mocks={mocks as never[]}>
      <StandardVariableCombobox value={null} onChange={() => {}} {...props} />
    </MockedProvider>,
  );
  await waitFor(() => expect(screen.getByRole('combobox')).toBeEnabled());
  await user.click(screen.getByRole('combobox'));
  if (text) await user.type(screen.getByPlaceholderText('Search standard variables...'), text);
  return user;
}

const optionTexts = (group: HTMLElement) =>
  within(group)
    .getAllByRole('option')
    .map((o) => o.textContent);

function groupOf(heading: string): HTMLElement {
  return screen.getByText(heading).closest('[cmdk-group]') as HTMLElement;
}

describe('StandardVariableCombobox name matches', () => {
  beforeEach(() => {
    semantic.results = [FLUX, REPORT, TEXT];
  });

  it('pins the name match above the semantic results', async () => {
    await openAndType([catalogMock], {}, 'text');
    const matching = await waitFor(() => groupOf('Matching names'));
    expect(optionTexts(matching)).toEqual(['Document collection — Text']);
    const related = groupOf('Related');
    // The semantic order is kept, minus what is already pinned.
    expect(optionTexts(related)).toEqual([
      expect.stringContaining('Land surface terrain'),
      expect.stringContaining('Sensemaking report'),
    ]);
    expect(
      matching.compareDocumentPosition(related) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it('treats the joiners as spaces and puts the shorter name first', async () => {
    await openAndType([catalogMock], {}, 'document collection');
    const matching = await waitFor(() => groupOf('Matching names'));
    expect(optionTexts(matching)).toEqual([
      'Document collection — Text',
      expect.stringContaining('Sensemaking report'),
    ]);
  });

  it('pins only variables in a scoped picker', async () => {
    await openAndType(indicatorMocks, { scope: 'indicator' }, 'text');
    // document_collection__text is not produced by any model, so it is not offered.
    await waitFor(() => expect(screen.getAllByRole('option').length).toBeGreaterThan(0));
    expect(screen.queryByText('Matching names')).toBeNull();
    expect(screen.queryByText('Document collection — Text')).toBeNull();
  });

  it('pins an in-scope name match in a scoped picker', async () => {
    await openAndType(indicatorMocks, { scope: 'indicator' }, 'report');
    const matching = await waitFor(() => groupOf('Matching names'));
    expect(optionTexts(matching)).toEqual([expect.stringContaining('Sensemaking report')]);
  });

  it('shows one list with no headings when nothing matches by name', async () => {
    await openAndType([catalogMock], {}, 'zzz');
    await waitFor(() => expect(screen.getAllByRole('option').length).toBeGreaterThan(0));
    expect(screen.queryByText('Matching names')).toBeNull();
    expect(screen.queryByText('Related')).toBeNull();
  });
});

describe('StandardVariableCombobox pinnedIds', () => {
  beforeEach(() => {
    semantic.results = null;
  });

  it('lists pinned ids first under their heading, the rest under Other', async () => {
    await openAndType([catalogMock], {
      pinnedIds: ['sv-report', 'sv-gone', 'sv-text'],
      pinnedHeading: 'Produced by the selected models',
    });
    const pinned = await waitFor(() => groupOf('Produced by the selected models'));
    expect(optionTexts(pinned)).toEqual([
      expect.stringContaining('Sensemaking report'),
      'Document collection — Text',
    ]);
    expect(optionTexts(groupOf('Other'))).toEqual([expect.stringContaining('Land surface')]);
  });

  it('shows no headings when none of the pinned ids is in the list', async () => {
    await openAndType([catalogMock], { pinnedIds: ['sv-gone'], pinnedHeading: 'Pinned' });
    await waitFor(() => expect(screen.getAllByRole('option')).toHaveLength(3));
    expect(screen.queryByText('Pinned')).toBeNull();
    expect(screen.queryByText('Other')).toBeNull();
  });
});
