// Shared test helpers for the trait-based unit model: typed views that make
// trait states non-optional for the standard unit types, so tests read close
// to the old union-based field access.

import type { Engine } from '../src/sim/engine';
import type {
  DemandState,
  DispatchState,
  EmittingState,
  FreqResponseState,
  StorageState,
  Unit,
} from '../src/sim/types';

export type GenUnit = Unit & {
  dispatch: DispatchState;
  freq: FreqResponseState;
  emitting: EmittingState;
};
export type LoadUnit = Unit & { demand: DemandState };
export type StorageUnit = Unit & {
  dispatch: DispatchState;
  storage: StorageState;
  freq: FreqResponseState;
};

export function addGen(e: Engine, x = 0, y = 0): GenUnit {
  return e.addNode('generator', x, y) as GenUnit;
}
export function addLoad(e: Engine, x = 0, y = 0): LoadUnit {
  return e.addNode('load', x, y) as LoadUnit;
}
export function addStorage(e: Engine, x = 0, y = 0): StorageUnit {
  return e.addNode('storage', x, y) as StorageUnit;
}
