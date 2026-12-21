import { describe, expect, it } from 'vitest';
import { reconcileSupportCharacteristics, SUPPORT_SPECIFICATION } from './software-rules';

type Characteristic = { name: string; resourceSpecCharacteristicValue?: { value: string; isDefault?: boolean }[] };

const current = SUPPORT_SPECIFICATION.resourceSpecCharacteristic as Characteristic[];
const named = (list: Characteristic[] | undefined, name: string): Characteristic | undefined =>
    list?.find((item) => item.name === name);

describe('the characteristics of a support package spec that was made before the current ones', () => {
    it('are left alone when they have everything', () => {
        expect(reconcileSupportCharacteristics(structuredClone(current))).toBeUndefined();
    });

    it('get all of them when there were none', () => {
        expect(reconcileSupportCharacteristics(undefined)).toEqual(current);
        expect(reconcileSupportCharacteristics([])).toEqual(current);
    });

    it('get the characteristic that is missing, after the ones that are there, and the values that are missing in the others', () => {
        const old: Characteristic[] = [
            {
                name: 'artifactType',
                resourceSpecCharacteristicValue: [
                    { isDefault: true, value: 'HelmChart' },
                    { value: 'DockerCompose' },
                    { value: 'DockerImage' }
                ]
            }
        ];

        const merged = reconcileSupportCharacteristics(old);

        expect(merged?.map((item) => item['name'])).toEqual([
            'artifactType',
            'deploymentDefinition',
            'requiredEnvironmentType',
            'minimumRuntimeVersion'
        ]);
        expect(
            named(merged as Characteristic[], 'artifactType')?.resourceSpecCharacteristicValue?.map(
                (value) => value.value
            )
        ).toEqual(['HelmChart', 'DockerCompose', 'DockerImage', 'OpenNebulaResource']);
        expect(old[0]?.resourceSpecCharacteristicValue).toHaveLength(3);
    });

    it('keep what is there, extra characteristics and the default that was chosen included, and never get a second default', () => {
        const old: Characteristic[] = [
            { name: 'extra' },
            {
                name: 'artifactType',
                resourceSpecCharacteristicValue: [{ value: 'HelmChart' }, { isDefault: true, value: 'DockerImage' }]
            }
        ];

        const merged = reconcileSupportCharacteristics(old) as Characteristic[];

        expect(named(merged, 'extra')).toEqual({ name: 'extra' });
        const values = named(merged, 'artifactType')?.resourceSpecCharacteristicValue ?? [];
        expect(values.filter((value) => value.isDefault === true).map((value) => value.value)).toEqual(['DockerImage']);
        expect(values.map((value) => value.value)).toEqual([
            'HelmChart',
            'DockerImage',
            'DockerCompose',
            'OpenNebulaResource'
        ]);
    });

    it('take the default of the current ones when the characteristic had none', () => {
        const old: Characteristic[] = [
            { name: 'requiredEnvironmentType', resourceSpecCharacteristicValue: [{ value: 'docker-host' }] }
        ];

        const values =
            named(reconcileSupportCharacteristics(old) as Characteristic[], 'requiredEnvironmentType')
                ?.resourceSpecCharacteristicValue ?? [];

        expect(values).toEqual([
            { value: 'docker-host' },
            { value: 'kubernetes-cluster', isDefault: true },
            { value: 'opennebula-cluster' }
        ]);
    });
});
