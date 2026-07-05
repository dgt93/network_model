import type { Engine } from '../sim/engine';
import type { FuelType } from '../sim/tech';

/**
 * Market parameters editor: carbon price and fuel prices. Writes straight
 * into engine.market; tech-priced units re-clear on the next step.
 */
export class MarketPanel {
  private body = document.getElementById('market-body')!;

  constructor(private engine: Engine) {
    this.build();
  }

  private build() {
    this.body.innerHTML = '';
    this.numRow('Carbon price $/tCO₂', this.engine.market.carbonPricePerT, 0, 500, 5, (v) => {
      this.engine.market.carbonPricePerT = v;
    });
    const fuels: [FuelType, string][] = [
      ['coal', 'Coal $/GJ'],
      ['gas', 'Gas $/GJ'],
      ['uranium', 'Uranium $/GJ'],
      ['biomass', 'Biomass $/GJ'],
    ];
    for (const [fuel, label] of fuels) {
      this.numRow(label, this.engine.market.fuelPricesPerGJ[fuel], 0, 100, 0.5, (v) => {
        this.engine.market.fuelPricesPerGJ[fuel] = v;
      });
    }
  }

  /** Re-read values (e.g. after a system load replaced engine.market). */
  refreshFromEngine() {
    this.build();
  }

  private numRow(label: string, value: number, min: number, max: number, step: number, set: (v: number) => void) {
    const row = document.createElement('div');
    row.className = 'prop-row';
    const lab = document.createElement('label');
    lab.textContent = label;
    row.appendChild(lab);
    const input = document.createElement('input');
    input.type = 'number';
    input.min = String(min);
    input.max = String(max);
    input.step = String(step);
    input.value = String(value);
    input.addEventListener('input', () => {
      const v = parseFloat(input.value);
      if (Number.isFinite(v)) set(Math.min(max, Math.max(min, v)));
    });
    row.appendChild(input);
    this.body.appendChild(row);
  }
}
