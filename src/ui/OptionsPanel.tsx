import { Array as Arr } from 'effect';
import { CONDITIONS, type SolveOptions } from '@/core/domain';
import type { Optimizer } from './optimizer';

export function OptionsPanel({ options, optimizer, disabled }: { options: SolveOptions; optimizer: Optimizer; disabled: boolean }) {
  const update = (patch: Partial<SolveOptions>) => optimizer.setOptions({ ...options, ...patch });

  return (
    <section className="panel" aria-labelledby="options-title">
      <h2 id="options-title">Options</h2>
      <fieldset disabled={disabled} className="options">
        <label>
          Minimum seller rating (%)
          <input
            type="number"
            min={0}
            max={100}
            step={0.1}
            value={options.minSellerRating}
            onChange={(e) => update({ minSellerRating: Math.max(0, Math.min(100, e.currentTarget.valueAsNumber || 0)) })}
          />
        </label>
        <label>
          Maximum packages
          <input
            type="number"
            min={1}
            placeholder="Any"
            value={options.maxPackages ?? ''}
            onChange={(e) => {
              const value = Math.trunc(e.currentTarget.valueAsNumber);
              update({ maxPackages: Number.isFinite(value) && value > 0 ? value : null });
            }}
          />
        </label>
        <label>
          Maximum solving time (seconds)
          <input
            type="number"
            min={1}
            step={1}
            value={options.timeLimitSec}
            onChange={(e) => {
              const value = Math.trunc(e.currentTarget.valueAsNumber);
              if (Number.isFinite(value) && value > 0) update({ timeLimitSec: value });
            }}
          />
        </label>
        <fieldset className="conditions">
          <legend>Conditions</legend>
          {CONDITIONS.map((condition) => (
            <label key={condition}>
              <input
                type="checkbox"
                checked={options.conditions.includes(condition)}
                onChange={(e) => {
                  const next = e.currentTarget.checked
                    ? CONDITIONS.filter((c) => c === condition || options.conditions.includes(c))
                    : options.conditions.filter((c) => c !== condition);
                  if (Arr.isReadonlyArrayNonEmpty(next)) update({ conditions: next });
                }}
              />
              {condition}
            </label>
          ))}
        </fieldset>
        <div style={{ flexBasis: '100%' }}>
          <label className="lock">
            <input
              type="checkbox"
              checked={options.includeDirect}
              onChange={(e) => update({ includeDirect: e.currentTarget.checked })}
            />
            Include TCGplayer Direct ($50 free shipping)
          </label>
        </div>
        {options.excludedSellers.length > 0 && (
          <div className="excluded">
            <span>Excluded sellers:</span>
            {options.excludedSellers.map((seller) => (
              <button
                key={seller.key}
                type="button"
                className="chip"
                aria-label={`Allow ${seller.name} again`}
                onClick={() => update({ excludedSellers: options.excludedSellers.filter((s) => s.key !== seller.key) })}
              >
                {seller.name} ×
              </button>
            ))}
          </div>
        )}
      </fieldset>
    </section>
  );
}
