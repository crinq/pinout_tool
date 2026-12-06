import type { McuJsonDocument } from './mcu-json-parser';

export type Configuration = Record<string, number>;

export interface PinoutRequest {
  device: string;
  packageName: string;
  signals: readonly string[];
  configuration?: Configuration;
  maxSolutions?: number;
  maxSearchNodes?: number;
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
  constructor(readonly code: 'missing-data' | 'unsupported-data' | 'missing-route' | 'incompatible' | 'search-limit', message: string) {
    super(message);
    this.name = 'PinoutError';
  }
}

export function normalizePinout(document: McuJsonDocument | null | undefined,
  { device, packageName }: Pick<PinoutRequest, 'device' | 'packageName'>) {
  if (!document) throw new PinoutError('missing-data', 'Missing MCU document');
  if (document.schema !== 1 && document.schema !== 2) {
    throw new PinoutError('unsupported-data', `Unsupported catalogue family/schema: ${document.family}/${document.schema}`);
  }
  if (!Array.isArray(document.packages) || !Array.isArray(document.gpios)) {
    throw new PinoutError('missing-data', 'Missing package or GPIO data');
  }
  if (document.packages.some(entry => !entry || typeof entry !== 'object')) throw new PinoutError('missing-data', 'Invalid package data');
  if (typeof device !== 'string' || !device || typeof packageName !== 'string' || !packageName) throw new TypeError('Expected a device and package');
  const matches = document.packages.filter(entry => entry.name === packageName && typeof entry.variant === 'string' &&
    entry.variant.length === device.length &&
    [...entry.variant].every((character, index) => character.toLowerCase() === 'x' || character.toUpperCase() === device[index].toUpperCase()));
  if (matches.length !== 1 || !Array.isArray(matches[0].pins) || !matches[0].pins.length) {
    throw new PinoutError('missing-data', `No unambiguous pin list for ${device} ${packageName}`);
  }

  const [bondout] = matches;
  const gpios = new Map<string, NonNullable<NonNullable<McuJsonDocument['gpios']>[number]['functions']>>();
  for (const gpio of document.gpios) {
    if (!gpio || typeof gpio.name !== 'string' || !gpio.name || gpios.has(gpio.name)) throw new PinoutError('missing-data', 'Invalid or duplicate GPIO entry');
    let functions = gpio.functions;
    if (document.schema === 1) {
      if (functions !== undefined || (gpio.alternate_functions !== undefined && (typeof gpio.alternate_functions !== 'object' || gpio.alternate_functions === null || Array.isArray(gpio.alternate_functions))) ||
          (gpio.additional_functions !== undefined && !Array.isArray(gpio.additional_functions))) throw new PinoutError('unsupported-data', `Invalid schema-v1 functions for ${gpio.name}`);
      functions = [];
      for (const [af, value] of Object.entries(gpio.alternate_functions ?? {})) {
        if (!/^(0|[1-9][0-9]*)$/.test(af) || !Number.isSafeInteger(Number(af))) throw new PinoutError('unsupported-data', `Invalid alternate function for ${gpio.name}`);
        for (const signal of Array.isArray(value) ? value : [value]) functions.push({ signal, af: Number(af) });
      }
      for (const signal of gpio.additional_functions ?? []) functions.push({ signal });
    }
    if (!Array.isArray(functions)) throw new PinoutError('missing-data', `Missing functions for ${gpio.name}`);
    for (const route of functions) {
      if (!route || typeof route.signal !== 'string' || !route.signal ||
          (route.af !== undefined && (!Number.isSafeInteger(route.af) || route.af < 0)) ||
          (route.analog !== undefined && typeof route.analog !== 'boolean') ||
          (route.requires !== undefined && (route.requires === null || typeof route.requires !== 'object' || Array.isArray(route.requires) ||
           Object.entries(route.requires).some(([field, value]) => !field || !Number.isSafeInteger(value) || value < 0)))) {
        throw new PinoutError('unsupported-data', `Invalid routing data for ${gpio.name}`);
      }
    }
    gpios.set(gpio.name, functions);
  }
  const routes: PinoutRoute[] = [];
  for (const pin of bondout.pins) {
    if (!pin || typeof pin.position !== 'string' || !pin.position || !Array.isArray(pin.names) || pin.names.some(name => typeof name !== 'string' || !name)) throw new PinoutError('missing-data', 'Invalid package pin data');
    const { position, names } = pin;
    for (const pad of new Set(names)) {
      for (const route of gpios.get(pad) ?? []) {
        routes.push({ ...route, pad, position, requires: { ...route.requires } });
      }
    }
  }
  return { device, family: document.family, package: packageName, variant: bondout.variant, routes };
}

export function resolvePinout(document: McuJsonDocument | null | undefined,
  { device, packageName, signals, configuration = {}, maxSolutions = 1000, maxSearchNodes = 100000 }: PinoutRequest) {
  if (!Array.isArray(signals) || !signals.length || signals.some(signal => typeof signal !== 'string' || !signal) || new Set(signals).size !== signals.length ||
      !configuration || typeof configuration !== 'object' || Array.isArray(configuration) || Object.entries(configuration).some(([field, value]) => !field || !Number.isSafeInteger(value) || value < 0) ||
      !Number.isSafeInteger(maxSolutions) || maxSolutions < 1 || !Number.isSafeInteger(maxSearchNodes) || maxSearchNodes < 1) {
    throw new TypeError('Expected distinct signals, integer register values and positive search limits');
  }
  const normalized = normalizePinout(document, { device, packageName });
  const candidates = new Map<string, PinoutRoute[]>(signals.map(signal => [signal, []]));
  for (const route of normalized.routes) candidates.get(route.signal)?.push(route);
  const missing = signals.filter(signal => !candidates.get(signal)?.length);
  if (missing.length) throw new PinoutError('missing-route', `No bonded route in catalogue for ${missing.join(', ')}`);

  const solutions: PinoutSolution[] = [];
  const selected = new Map<string, PinoutRoute>();
  let nodes = 0;
  let truncated = false;
  function visit(fields: Configuration): void {
    if (++nodes > maxSearchNodes) throw new PinoutError('search-limit', `Search exceeded ${maxSearchNodes} nodes`);
    if (selected.size === signals.length) {
      if (solutions.length === maxSolutions) { truncated = true; return; }
      solutions.push({ configuration: { ...fields }, routes: signals.map(signal => {
        const route = selected.get(signal)!;
        return { ...route, requires: { ...route.requires } };
      }) });
      return;
    }
    let next = '';
    let viable: PinoutRoute[] | undefined;
    for (const signal of signals) {
      if (selected.has(signal)) continue;
      const options = candidates.get(signal)!.filter(route => ![...selected.values()].some(other => other.position === route.position || other.pad === route.pad) &&
        Object.entries(route.requires).every(([field, value]) => !Object.prototype.hasOwnProperty.call(fields, field) || fields[field] === value));
      if (!options.length) return;
      if (!viable || options.length < viable.length) { next = signal; viable = options; }
    }
    for (const route of viable ?? []) {
      selected.set(next, route);
      visit({ ...fields, ...route.requires });
      selected.delete(next);
      if (truncated) break;
    }
  }
  visit({ ...configuration });
  if (!solutions.length) throw new PinoutError('incompatible', 'No compatible routing for the complete signal set');
  const { routes, ...identity } = normalized;
  return { ...identity, solutions, truncated };
}