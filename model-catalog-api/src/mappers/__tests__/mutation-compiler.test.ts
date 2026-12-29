import { describe, it, expect } from 'vitest';
import { compilePost, compilePut } from '../mutation-compiler.js';
import type { WriteNode } from '../nested-tree.js';

describe('compilePost', () => {
  it('emits scalar-only insert when no relationships', () => {
    const tree: WriteNode = {
      table: 'modelcatalog_software',
      id: 'https://w3id.org/okn/i/mint/sw-1',
      columns: { label: 'foo' },
      junctions: [],
      childFks: [],
    };
    const { mutation, variables } = compilePost(tree);
    expect(mutation).toMatch(/insert_modelcatalog_software_one/);
    expect(mutation).toMatch(/object: \$object/);
    expect(variables).toEqual({
      object: { id: 'https://w3id.org/okn/i/mint/sw-1', label: 'foo' },
    });
  });

  it('emits nested junction insert with dynamic update_columns from columns keys', () => {
    const tree: WriteNode = {
      table: 'modelcatalog_configuration',
      id: 'cfg-1',
      columns: { label: 'cfg' },
      junctions: [
        {
          apiFieldName: 'hasInput',
          junctionTable: 'modelcatalog_configuration_input',
          hasuraRelName: 'inputs',
          junctionRelName: 'input',
          parentFkColumn: 'configuration_id',
          targetFkColumn: 'input_id',
          junctionColumns: [{}],
          children: [
            {
              table: 'modelcatalog_dataset_specification',
              id: 'ds-1',
              columns: { label: 'ds-label' },
              junctions: [],
              childFks: [],
            },
          ],
        },
      ],
      childFks: [],
    };
    const { variables } = compilePost(tree);
    const obj = (variables.object as Record<string, unknown>);
    expect(obj.id).toBe('cfg-1');
    expect(obj.label).toBe('cfg');
    const inputs = (obj.inputs as { data: unknown[]; on_conflict: { update_columns: string[] } });
    expect(inputs.on_conflict.update_columns).toEqual([]);
    const inputRow = inputs.data[0] as Record<string, any>;
    const nested = inputRow.input as { data: any; on_conflict: { update_columns: string[]; constraint: string } };
    expect(nested.data.id).toBe('ds-1');
    expect(nested.data.label).toBe('ds-label');
    expect(nested.on_conflict.update_columns).toEqual(['label']);
    expect(nested.on_conflict.constraint).toBe('modelcatalog_dataset_specification_pkey');
  });

  it('link-only child (no columns, no nested) emits targetFkColumn = id, no nested target insert (bug-101)', () => {
    const tree: WriteNode = {
      table: 'modelcatalog_configuration',
      id: 'cfg-2',
      columns: {},
      junctions: [
        {
          apiFieldName: 'hasInput',
          junctionTable: 'modelcatalog_configuration_input',
          hasuraRelName: 'inputs',
          junctionRelName: 'input',
          parentFkColumn: 'configuration_id',
          targetFkColumn: 'input_id',
          junctionColumns: [{}],
          children: [
            {
              table: 'modelcatalog_dataset_specification',
              id: 'ds-existing',
              columns: {},
              junctions: [],
              childFks: [],
            },
          ],
        },
      ],
      childFks: [],
    };
    const { variables } = compilePost(tree);
    const obj = variables.object as Record<string, any>;
    const row = obj.inputs.data[0];
    expect(row.input_id).toBe('ds-existing');
    expect(row.input).toBeUndefined();
  });

  it('PUT link-only child emits targetFkColumn = id, no nested target insert (bug-101)', () => {
    const tree: WriteNode = {
      table: 'modelcatalog_configuration',
      id: 'cfg-put-link',
      columns: {},
      junctions: [
        {
          apiFieldName: 'hasInput',
          junctionTable: 'modelcatalog_configuration_input',
          hasuraRelName: 'inputs',
          junctionRelName: 'input',
          parentFkColumn: 'configuration_id',
          targetFkColumn: 'input_id',
          junctionColumns: [{}],
          children: [
            { table: 'modelcatalog_dataset_specification', id: 'ds-link', columns: {}, junctions: [], childFks: [] },
          ],
        },
      ],
      childFks: [],
    };
    const { variables } = compilePut(tree);
    const row = (variables.junc_inputs as any[])[0];
    expect(row.input_id).toBe('ds-link');
    expect(row.input).toBeUndefined();
  });

  it('applies junction extra columns to junction row', () => {
    const tree: WriteNode = {
      table: 'modelcatalog_configuration',
      id: 'cfg-3',
      columns: {},
      junctions: [
        {
          apiFieldName: 'hasInput',
          junctionTable: 'modelcatalog_configuration_input',
          hasuraRelName: 'inputs',
          junctionRelName: 'input',
          parentFkColumn: 'configuration_id',
          targetFkColumn: 'input_id',
          junctionColumns: [{ is_optional: true }],
          children: [
            { table: 'modelcatalog_dataset_specification', id: 'ds', columns: {}, junctions: [], childFks: [] },
          ],
        },
      ],
      childFks: [],
    };
    const { variables } = compilePost(tree);
    const row = (variables.object as any).inputs.data[0];
    expect(row.is_optional).toBe(true);
  });

  it('junction insert carries app_input_name', () => {
    const tree: WriteNode = {
      table: 'modelcatalog_configuration',
      id: 'cfg-3',
      columns: {},
      junctions: [
        {
          apiFieldName: 'hasInput',
          junctionTable: 'modelcatalog_configuration_input',
          hasuraRelName: 'inputs',
          junctionRelName: 'input',
          parentFkColumn: 'configuration_id',
          targetFkColumn: 'input_id',
          junctionColumns: [{ is_optional: true, app_input_name: 'aoi-geojson' }],
          children: [
            { table: 'modelcatalog_dataset_specification', id: 'ds', columns: {}, junctions: [], childFks: [] },
          ],
        },
      ],
      childFks: [],
    };
    const { variables } = compilePost(tree);
    const row = (variables.object as any).inputs.data[0];
    expect(row.is_optional).toBe(true);
    expect(row.app_input_name).toBe('aoi-geojson');
  });

  it('junction insert carries archived_file', () => {
    const tree: WriteNode = {
      table: 'modelcatalog_configuration',
      id: 'cfg-4',
      columns: {},
      junctions: [
        {
          apiFieldName: 'hasOutput',
          junctionTable: 'modelcatalog_configuration_output',
          hasuraRelName: 'outputs',
          junctionRelName: 'output',
          parentFkColumn: 'configuration_id',
          targetFkColumn: 'output_id',
          junctionColumns: [{ archived_file: 'head*.tif' }],
          children: [
            { table: 'modelcatalog_dataset_specification', id: 'ds', columns: {}, junctions: [], childFks: [] },
          ],
        },
      ],
      childFks: [],
    };
    const { variables } = compilePost(tree);
    const row = (variables.object as any).outputs.data[0];
    expect(row.archived_file).toBe('head*.tif');
  });

  it('emits childFk nested-array insert with FK column set on each child', () => {
    const tree: WriteNode = {
      table: 'modelcatalog_software_version',
      id: 'sv-1',
      columns: { label: 'v' },
      junctions: [],
      childFks: [
        {
          apiFieldName: 'hasConfiguration',
          hasuraRelName: 'configurations',
          childTable: 'modelcatalog_configuration',
          childFkColumn: 'software_version_id',
          children: [
            { table: 'modelcatalog_configuration', id: 'cfg-a', columns: { label: 'A' }, junctions: [], childFks: [] },
            { table: 'modelcatalog_configuration', id: 'cfg-b', columns: { label: 'B' }, junctions: [], childFks: [] },
          ],
        },
      ],
    };
    const { variables } = compilePost(tree);
    const obj = variables.object as any;
    expect(obj.configurations).toBeDefined();
    const arr = obj.configurations.data as any[];
    expect(arr.length).toBe(2);
    // Hasura auto-derives software_version_id from parent context — must NOT be set
    // explicitly or Hasura raises 'cannot insert ... already determined by parent'.
    expect(arr[0].software_version_id).toBeUndefined();
    expect(arr[0].id).toBe('cfg-a');
    expect(arr[0].label).toBe('A');
    expect(arr[1].software_version_id).toBeUndefined();
  });

  it('childFk link-only ref emits aliased FK update, not nested insert (bug-089 mixed)', () => {
    // Mixed: cfg-a is inline-new (columns), cfg-existing is link-only (id only).
    // link-only must NOT enter nested data array (would NULL-violate label),
    // must surface as a top-level aliased update setting childFk on existing row.
    const tree: WriteNode = {
      table: 'modelcatalog_software',
      id: 'sw-1',
      columns: { label: 'sw' },
      junctions: [],
      childFks: [
        {
          apiFieldName: 'hasVersion',
          hasuraRelName: 'versions',
          childTable: 'modelcatalog_software_version',
          childFkColumn: 'software_id',
          children: [
            { table: 'modelcatalog_software_version', id: 'ver-new', columns: { label: 'fresh' }, junctions: [], childFks: [] },
            { table: 'modelcatalog_software_version', id: 'ver-existing', columns: {}, junctions: [], childFks: [] },
          ],
        },
      ],
    };
    const { mutation, variables } = compilePost(tree);
    const obj = variables.object as any;
    // Nested array contains ONLY inline-new children
    expect(obj.versions.data).toHaveLength(1);
    expect(obj.versions.data[0].id).toBe('ver-new');
    // Top-level aliased link op for the link-only ref
    expect(mutation).toMatch(/link_0:\s*update_modelcatalog_software_version/);
    expect(mutation).toMatch(/_in:\s*\$link_ids_0/);
    expect(mutation).toMatch(/_set:\s*\{\s*software_id:\s*\$link_parent_0\s*\}/);
    expect(variables.link_ids_0).toEqual(['ver-existing']);
    expect(variables.link_parent_0).toBe('sw-1');
  });

  it('childFk all-link-only omits nested rel and emits only link op', () => {
    const tree: WriteNode = {
      table: 'modelcatalog_software',
      id: 'sw-2',
      columns: { label: 'sw' },
      junctions: [],
      childFks: [
        {
          apiFieldName: 'hasVersion',
          hasuraRelName: 'versions',
          childTable: 'modelcatalog_software_version',
          childFkColumn: 'software_id',
          children: [
            { table: 'modelcatalog_software_version', id: 'ver-x', columns: {}, junctions: [], childFks: [] },
            { table: 'modelcatalog_software_version', id: 'ver-y', columns: {}, junctions: [], childFks: [] },
          ],
        },
      ],
    };
    const { mutation, variables } = compilePost(tree);
    const obj = variables.object as any;
    expect(obj.versions).toBeUndefined();
    expect(variables.link_ids_0).toEqual(['ver-x', 'ver-y']);
    expect(variables.link_parent_0).toBe('sw-2');
    expect(mutation).toMatch(/link_0:\s*update_modelcatalog_software_version/);
  });
});

describe('the owner of a configuration made through REST (#585)', () => {
  const setup: WriteNode = { table: 'modelcatalog_configuration', id: 'setup-1', columns: { label: 's' }, junctions: [], childFks: [] };
  const configuration: WriteNode = {
    table: 'modelcatalog_configuration',
    id: 'cfg-1',
    columns: { label: 'c' },
    junctions: [],
    childFks: [{ apiFieldName: 'hasSetup', hasuraRelName: 'child_configurations', childTable: 'modelcatalog_configuration', childFkColumn: 'model_configuration_id', children: [setup] }],
  };
  const version: WriteNode = {
    table: 'modelcatalog_software_version',
    id: 'v-1',
    columns: { label: 'v' },
    junctions: [],
    childFks: [{ apiFieldName: 'hasConfiguration', hasuraRelName: 'configurations', childTable: 'modelcatalog_configuration', childFkColumn: 'software_version_id', children: [configuration] }],
  };

  it('POST writes the caller as owner of each configuration and setup, and of nothing else', () => {
    const { variables } = compilePost(version, { ownerUsername: 'alice' });
    const object = variables.object as any;
    // Hasura presets the owner of a version; the column is not insertable.
    expect(object.owner_username).toBeUndefined();
    const cfg = object.configurations.data[0];
    expect(cfg.owner_username).toBe('alice');
    expect(cfg.child_configurations.data[0].owner_username).toBe('alice');
    // An upsert must never move an existing configuration to the caller.
    expect(object.configurations.on_conflict.update_columns).not.toContain('owner_username');
    expect(cfg.child_configurations.on_conflict.update_columns).not.toContain('owner_username');
  });

  it('PUT writes the caller as owner of a new setup', () => {
    const { variables } = compilePut(configuration, { ownerUsername: 'alice' });
    const upsert = (variables.child_configurations as any[])[0];
    expect(upsert.owner_username).toBe('alice');
    expect((variables.set as any).owner_username).toBeUndefined();
  });

  it('writes no owner when the caller has no username', () => {
    const { variables } = compilePost(version);
    expect((variables.object as any).configurations.data[0].owner_username).toBeUndefined();
  });
});

describe('compilePut', () => {
  it('emits simple update_*_by_pk when tree has only scalars', () => {
    const tree: WriteNode = {
      table: 'modelcatalog_software',
      id: 'sw-1',
      columns: { label: 'updated' },
      junctions: [],
      childFks: [],
    };
    const { mutation, variables } = compilePut(tree);
    expect(mutation).toMatch(/update_modelcatalog_software_by_pk/);
    expect(mutation).toMatch(/_set: \$set/);
    expect(variables).toEqual({ id: 'sw-1', set: { label: 'updated' } });
  });

  it('sets the id to itself when the tree has no scalar column, so Hasura runs a real update', () => {
    // With an empty _set Hasura makes no UPDATE: it returns the row even to a user that the
    // update filter excludes, and the API would answer 200 to a write it did not make (#586).
    const tree: WriteNode = {
      table: 'modelcatalog_configuration',
      id: 'setup-1',
      columns: {},
      junctions: [],
      childFks: [],
    };
    const { variables } = compilePut(tree);
    expect(variables.set).toEqual({ id: 'setup-1' });
  });

  it('emits delete + insert pair per junction edge with replace semantics', () => {
    const tree: WriteNode = {
      table: 'modelcatalog_configuration',
      id: 'cfg-1',
      columns: { label: 'c' },
      junctions: [
        {
          apiFieldName: 'hasInput',
          junctionTable: 'modelcatalog_configuration_input',
          hasuraRelName: 'inputs',
          junctionRelName: 'input',
          parentFkColumn: 'configuration_id',
          targetFkColumn: 'input_id',
          junctionColumns: [{}],
          children: [
            { table: 'modelcatalog_dataset_specification', id: 'ds-new', columns: { label: 'new' }, junctions: [], childFks: [] },
          ],
        },
      ],
      childFks: [],
    };
    const { mutation, variables } = compilePut(tree);
    expect(mutation).toMatch(/del_inputs:\s*delete_modelcatalog_configuration_input/);
    expect(mutation).toMatch(/where:\s*\{\s*configuration_id:\s*\{\s*_eq:\s*\$id\s*\}/);
    expect(mutation).toMatch(/ins_inputs:\s*insert_modelcatalog_configuration_input/);
    const juncVar = variables.junc_inputs as Record<string, unknown>[];
    expect(juncVar).toHaveLength(1);
    const row = juncVar[0] as any;
    expect(row.input_id).toBe('ds-new');
    expect(row.input).toBeUndefined();
    const targets = variables.targets_inputs as any[];
    expect(targets).toEqual([{ id: 'ds-new', label: 'new' }]);
    expect(mutation).toMatch(
      /upsert_inputs_targets:\s*insert_modelcatalog_dataset_specification\(objects: \$targets_inputs, on_conflict: \{ constraint: modelcatalog_dataset_specification_pkey, update_columns: \[label\] \}\)/,
    );
  });

  it('upserts an inline junction target before it deletes the links (#588)', () => {
    // The update filter on modelcatalog_parameter needs the parameter to belong to the
    // caller's configuration. Deleting the link first leaves it with no configuration, and
    // the upsert then matches no row.
    const tree: WriteNode = {
      table: 'modelcatalog_configuration',
      id: 'setup-1',
      columns: { label: 's' },
      junctions: [
        {
          apiFieldName: 'hasParameter',
          junctionTable: 'modelcatalog_configuration_parameter',
          hasuraRelName: 'parameters',
          junctionRelName: 'parameter',
          parentFkColumn: 'configuration_id',
          targetFkColumn: 'parameter_id',
          junctionColumns: [{}],
          children: [
            { table: 'modelcatalog_parameter', id: 'p-1', columns: { label: 'p', has_fixed_value: '2' }, junctions: [], childFks: [] },
          ],
        },
      ],
      childFks: [],
    };
    const { mutation, variables } = compilePut(tree);
    const upsert = mutation.indexOf('upsert_parameters_targets: insert_modelcatalog_parameter(');
    const del = mutation.indexOf('del_parameters: delete_modelcatalog_configuration_parameter(');
    const ins = mutation.indexOf('ins_parameters: insert_modelcatalog_configuration_parameter(');
    expect(upsert).toBeGreaterThan(-1);
    expect(upsert).toBeLessThan(del);
    expect(del).toBeLessThan(ins);
    expect(variables.targets_parameters).toEqual([{ id: 'p-1', label: 'p', has_fixed_value: '2' }]);
    expect(variables.junc_parameters).toEqual([{ parameter_id: 'p-1', configuration_id: 'setup-1' }]);
  });

  it('links an inline junction target to the parent before it upserts the target', () => {
    // A parameter that belongs to no configuration fails the update filter, and Hasura then
    // skips the upsert with no error: the PUT answered 200 and kept the old value. compilePut
    // first makes the target exist, then links it, then changes it.
    const tree: WriteNode = {
      table: 'modelcatalog_configuration',
      id: 'setup-1',
      columns: { label: 's' },
      junctions: [
        {
          apiFieldName: 'hasParameter',
          junctionTable: 'modelcatalog_configuration_parameter',
          hasuraRelName: 'parameters',
          junctionRelName: 'parameter',
          parentFkColumn: 'configuration_id',
          targetFkColumn: 'parameter_id',
          junctionColumns: [{}, {}],
          children: [
            { table: 'modelcatalog_parameter', id: 'p-1', columns: { label: 'p', has_fixed_value: '2' }, junctions: [], childFks: [] },
            { table: 'modelcatalog_parameter', id: 'p-link', columns: {}, junctions: [], childFks: [] },
          ],
        },
      ],
      childFks: [],
    };
    const { mutation, variables } = compilePut(tree);
    // A field, not the $variable of the same name in the operation header.
    const at = (field: string) => mutation.search(new RegExp(`\\s${field}: (insert|delete)_`));
    expect(mutation).toMatch(
      /ensure_parameters_targets: insert_modelcatalog_parameter\(objects: \$ensure_parameters, on_conflict: \{ constraint: modelcatalog_parameter_pkey, update_columns: \[\] \}\)/,
    );
    expect(mutation).toMatch(
      /prelink_parameters: insert_modelcatalog_configuration_parameter\(objects: \$prelink_parameters, on_conflict: \{ constraint: modelcatalog_configuration_parameter_pkey, update_columns: \[\] \}\)/,
    );
    expect(at('ensure_parameters_targets')).toBeGreaterThan(-1);
    expect(at('ensure_parameters_targets')).toBeLessThan(at('prelink_parameters'));
    expect(at('prelink_parameters')).toBeLessThan(at('upsert_parameters_targets'));
    expect(at('upsert_parameters_targets')).toBeLessThan(at('del_parameters'));
    // Only the inline target: a link-only one already exists, and its link comes at the end.
    expect(variables.ensure_parameters).toEqual([{ id: 'p-1', label: 'p', has_fixed_value: '2' }]);
    expect(variables.prelink_parameters).toEqual([{ parameter_id: 'p-1', configuration_id: 'setup-1' }]);
  });

  it('uses targetFkColumn from edge (bug-087 fold-in)', () => {
    const tree: WriteNode = {
      table: 'modelcatalog_configuration',
      id: 'cfg-2',
      columns: {},
      junctions: [
        {
          apiFieldName: 'hasInput',
          junctionTable: 'modelcatalog_configuration_input',
          hasuraRelName: 'inputs',
          junctionRelName: 'input',
          parentFkColumn: 'configuration_id',
          targetFkColumn: 'input_id',
          junctionColumns: [{}],
          children: [
            { table: 'modelcatalog_dataset_specification', id: 'ds-1', columns: {}, junctions: [], childFks: [] },
          ],
        },
      ],
      childFks: [],
    };
    const { variables } = compilePut(tree);
    const row = (variables.junc_inputs as any[])[0];
    if (row.input_id !== undefined) {
      expect(row.input_id).toBe('ds-1');
    } else {
      expect(row.input.data.id).toBe('ds-1');
    }
  });

  it('emits clear+upsert pair for childFk edges', () => {
    const tree: WriteNode = {
      table: 'modelcatalog_software_version',
      id: 'sv-1',
      columns: {},
      junctions: [],
      childFks: [
        {
          apiFieldName: 'hasConfiguration',
          hasuraRelName: 'configurations',
          childTable: 'modelcatalog_model_configuration',
          childFkColumn: 'software_version_id',
          children: [
            { table: 'modelcatalog_model_configuration', id: 'cfg-a', columns: { label: 'A' }, junctions: [], childFks: [] },
          ],
        },
      ],
    };
    const { mutation, variables } = compilePut(tree);
    expect(mutation).toMatch(/clear_model_configurations:\s*update_modelcatalog_model_configuration/);
    expect(mutation).toMatch(/_nin:\s*\$child_ids_model_configurations/);
    expect(mutation).toMatch(/upsert_model_configurations:\s*insert_modelcatalog_model_configuration/);
    expect(variables.child_ids_model_configurations).toEqual(['cfg-a']);
    const upsertObjs = variables.child_model_configurations as any[];
    expect(upsertObjs[0].id).toBe('cfg-a');
    expect(upsertObjs[0].software_version_id).toBe('sv-1');
    expect(upsertObjs[0].label).toBe('A');
  });

  it('childFk link-only PUT child becomes link op, not upsert (bug-089 mixed)', () => {
    const tree: WriteNode = {
      table: 'modelcatalog_software',
      id: 'sw-mixed',
      columns: {},
      junctions: [],
      childFks: [
        {
          apiFieldName: 'hasVersion',
          hasuraRelName: 'versions',
          childTable: 'modelcatalog_software_version',
          childFkColumn: 'software_id',
          children: [
            { table: 'modelcatalog_software_version', id: 'ver-new', columns: { label: 'fresh' }, junctions: [], childFks: [] },
            { table: 'modelcatalog_software_version', id: 'ver-link', columns: {}, junctions: [], childFks: [] },
          ],
        },
      ],
    };
    const { mutation, variables } = compilePut(tree);
    // clear still considers ALL incoming ids (so link-only stays attached if was already)
    expect(variables.child_ids_software_versions).toEqual(['ver-new', 'ver-link']);
    // upsert array contains ONLY inline-new
    const upsertObjs = variables.child_software_versions as any[];
    expect(upsertObjs).toHaveLength(1);
    expect(upsertObjs[0].id).toBe('ver-new');
    // link-only handled by aliased link update
    expect(mutation).toMatch(/link_0:\s*update_modelcatalog_software_version/);
    expect(variables.link_ids_0).toEqual(['ver-link']);
    expect(variables.link_parent_0).toBe('sw-mixed');
  });

  it('childFk all-link-only PUT skips upsert + emits only link op', () => {
    const tree: WriteNode = {
      table: 'modelcatalog_software',
      id: 'sw-all-link',
      columns: {},
      junctions: [],
      childFks: [
        {
          apiFieldName: 'hasVersion',
          hasuraRelName: 'versions',
          childTable: 'modelcatalog_software_version',
          childFkColumn: 'software_id',
          children: [
            { table: 'modelcatalog_software_version', id: 'ver-1', columns: {}, junctions: [], childFks: [] },
          ],
        },
      ],
    };
    const { mutation, variables } = compilePut(tree);
    expect(variables.child_software_versions).toBeUndefined();
    expect(mutation).not.toMatch(/upsert_software_versions/);
    expect(variables.link_ids_0).toEqual(['ver-1']);
    expect(variables.link_parent_0).toBe('sw-all-link');
  });

  it('hoists complex objects into variables (no JSON in mutation string)', () => {
    const tree: WriteNode = {
      table: 'modelcatalog_configuration',
      id: 'cfg-3',
      columns: {},
      junctions: [
        {
          apiFieldName: 'hasInput',
          junctionTable: 'modelcatalog_configuration_input',
          hasuraRelName: 'inputs',
          junctionRelName: 'input',
          parentFkColumn: 'configuration_id',
          targetFkColumn: 'input_id',
          junctionColumns: [{}],
          children: [{ table: 'modelcatalog_dataset_specification', id: 'ds', columns: {}, junctions: [], childFks: [] }],
        },
      ],
      childFks: [],
    };
    const { mutation } = compilePut(tree);
    expect(mutation).not.toMatch(/"id":\s*"ds"/);
    expect(mutation).toMatch(/objects:\s*\$junc_inputs/);
  });
});
