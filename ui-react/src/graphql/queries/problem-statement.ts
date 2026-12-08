import { gql } from '@apollo/client';

/**
 * The text of a problem statement, for the Settings step's "Use my problem statement" button.
 *
 * Hand-authored beside `flows.ts` rather than generated, and kept apart from the page queries
 * so a deployment where it fails loses the button, never the step. A problem statement's text
 * is its `name`: it has no separate description column.
 */
export const GET_PROBLEM_STATEMENT_TEXT = gql`
  query GetProblemStatementText($id: String!) {
    problem_statement_by_pk(id: $id) {
      id
      name
    }
  }
`;

export interface GetProblemStatementTextData {
  problem_statement_by_pk?: { id: string; name?: string | null } | null;
}
