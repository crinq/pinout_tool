import type { McuJsonDocument } from './mcu-json-parser';

type Configuration = Record<string, number>;

export interface PinoutRequest {
  device: string;
  packageName: string;
  signals: readonly string[];
  configuration?: Configuration;
}

export interface PinoutRoute {
  signal: string;
  pad: string;
  position: string;
  requires: Configuration;
  af?: number;
  analog?: boolean;
}

export interface PinoutSolution {
  configuration: Configuration;
  routes: PinoutRoute[];
}

export class PinoutError extends Error {
  constructor(readonly code: 'missing-data' | 'unsupported-data' | 'missing-route' | 'incompatible', message: string) {
    super(message);
    this.name = 'PinoutError';
  }
}

/** Find complete assignments on distinct package positions with compatible register values. */
export function resolvePinout(document: McuJsonDocument | null | undefined,
  { device, packageName, signals, configuration = {} }: PinoutRequest) {
  if (!document) throw new PinoutError('missing-data', 'Missing MCU document');
  if (document.family !== 'stm32f1' || document.schema !== 2) {
    throw new PinoutError('unsupported-data', `Unsupported catalogue family/schema: ${document.family}/${document.schema}`);
  }
  if (!Array.isArray(document.packages) || !Array.isArray(document.gpios)) {
    throw new PinoutError('missing-data', 'Missing package or GPIO data');
  }
  if (!device || !packageName || !signals.length || signals.some(signal => !signal) || new Set(signals).size !== signals.length ||
      Object.values(configuration).some(value => !Number.isSafeInteger(value) || value < 0)) {
    throw new TypeError('Expected a device, package, distinct signals and integer register field values');
  }
  const matches = document.packages.filter(entry => entry.name === packageName && typeof entry.variant === 'string' &&
    entry.variant.length === device.length &&
    [...entry.variant].every((character, index) => character === 'x' || character.toUpperCase() === device[index].toUpperCase()));
  if (matches.length !== 1 || !Array.isArray(matches[0].pins)) {
    throw new PinoutError('missing-data', `No unambiguous pin list for ${device} ${packageName}`);
  }

  const [bondout] = matches;
  const candidates = new Map<string, PinoutRoute[]>(signals.map(signal => [signal, []]));
  const gpios = new Map(document.gpios.map(gpio => [gpio.name, gpio.functions ?? []]));
  for (const { position, names } of bondout.pins) {
    for (const pad of new Set(names)) {
      for (const { signal, requires = {}, af, analog } of gpios.get(pad) ?? []) {
        candidates.get(signal)?.push({ signal, pad, position, requires,
          ...(af === undefined ? {} : { af }), ...(analog === undefined ? {} : { analog }) });
      }
    }
  }
  const missing = signals.filter(signal => !candidates.get(signal)?.length);
  if (missing.length) throw new PinoutError('missing-route', `No bonded route in catalogue for ${missing.join(', ')}`);

  const solutions: PinoutSolution[] = [];
  const selected: PinoutRoute[] = [];
  function visit(index: number, fields: Configuration): void {
    if (index === signals.length) {
      solutions.push({ configuration: fields, routes: selected.map(route => ({ ...route, requires: { ...route.requires } })) });
      return;
    }
    for (const route of candidates.get(signals[index]) ?? []) {
      if (selected.some(other => other.position === route.position || other.pad === route.pad) ||
          Object.entries(route.requires).some(([field, value]) => Object.prototype.hasOwnProperty.call(fields, field) && fields[field] !== value)) continue;
      selected.push(route);
      visit(index + 1, { ...fields, ...route.requires });
      selected.pop();
    }
  }
  visit(0, { ...configuration });
  if (!solutions.length) throw new PinoutError('incompatible', 'No compatible routing for the complete signal set');
  return { device, family: document.family, package: packageName, variant: bondout.variant, solutions };
}