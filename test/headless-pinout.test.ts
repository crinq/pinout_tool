import { expect, it } from 'vitest';
import { resolvePinout } from '../src/parser/headless-pinout';
import type { McuJsonDocument } from '../src/parser/mcu-json-parser';

const remap = 'AFIO.MAPR.TIM1_REMAP';
const request = { device: 'STM32F103C8T6', packageName: 'LQFP48', signals: ['TIM1_CH1', 'TIM1_CH1N'] };
const doc: McuJsonDocument = {
  schema: 2, name: 'stm32f103c8', family: 'stm32f1',
  packages: [{ name: 'LQFP48', variant: 'STM32F103C8Tx', pins: [
    { position: '29', names: ['PA8'] }, { position: '17', names: ['PA7', 'PC7'] },
    { position: '26', names: ['PB13'] },
  ] }],
  gpios: [
    { name: 'PA8', functions: [0, 1].map(value => ({ signal: 'TIM1_CH1', requires: { [remap]: value } })) },
    { name: 'PA7', functions: [{ signal: 'TIM1_CH1N', requires: { [remap]: 1 } }] },
    { name: 'PB13', functions: [{ signal: 'TIM1_CH1N', requires: { [remap]: 0 } }] },
    { name: 'PC7', functions: [{ signal: 'OTHER_SIGNAL' }] },
    { name: 'PD0', functions: [{ signal: 'UNBONDED_SIGNAL' }] },
  ],
};

it('selects the exact package variant and separates default and partial remap solutions', () => {
  const { variant, solutions } = resolvePinout(doc, request);
  expect(variant).toBe('STM32F103C8Tx');
  expect(solutions.map(solution => [solution.configuration[remap], ...solution.routes.map(route => route.pad)]))
    .toEqual([[0, 'PA8', 'PB13'], [1, 'PA8', 'PA7']]);
  expect(resolvePinout(doc, { ...request, configuration: { [remap]: 1 } }).solutions).toEqual([solutions[1]]);
});

it('rejects conflicting register values, including an explicitly required zero', () => {
  const gpios = doc.gpios!.filter(gpio => gpio.name !== 'PB13').map(gpio =>
    gpio.name === 'PA8' ? { ...gpio, functions: gpio.functions!.slice(0, 1) } : gpio);
  expect(() => resolvePinout({ ...doc, gpios }, request)).toThrow(expect.objectContaining({ code: 'incompatible' }));
});

it('rejects two assignments to the same bonded position under a fixed remap', () => {
  expect(() => resolvePinout(doc, { ...request, signals: ['TIM1_CH1N', 'OTHER_SIGNAL'], configuration: { [remap]: 1 } }))
    .toThrow(expect.objectContaining({ code: 'incompatible' }));
});

it('reports absent package or route and unsupported schema or family', () => {
  expect(() => resolvePinout(doc, { ...request, device: 'STM32F103R8T6' }))
    .toThrow(expect.objectContaining({ code: 'missing-data' }));
  expect(() => resolvePinout(doc, { ...request, signals: ['UNBONDED_SIGNAL'] }))
    .toThrow(expect.objectContaining({ code: 'missing-route' }));
  expect(() => resolvePinout({ ...doc, schema: 1 }, request)).toThrow(expect.objectContaining({ code: 'unsupported-data' }));
  expect(() => resolvePinout({ ...doc, family: 'stm32h7' }, request)).toThrow(expect.objectContaining({ code: 'unsupported-data' }));
});

it('reports incomplete runtime bondout data without falling through to a generic exception', () => {
  const incomplete = JSON.parse('{"schema":2,"family":"stm32f1","gpios":[],"packages":[{"name":"LQFP48","variant":"STM32F103C8Tx"}]}');
  expect(() => resolvePinout(incomplete, request)).toThrow(expect.objectContaining({ code: 'missing-data' }));
});