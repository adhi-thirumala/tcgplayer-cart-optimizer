import { useEffect, useState, useSyncExternalStore } from 'react';
import type { Progress, SolveProgress } from '@/core/domain';
import { AppliedView } from './AppliedView';
import { CartSection } from './CartSection';
import { money } from './format';
import { type Session, type State, requirementQuantity } from './machine';
import type { Optimizer } from './optimizer';
import { OptionsPanel } from './OptionsPanel';
import { PlanView } from './PlanView';
import { TabPicker } from './TabPicker';

const PHASES: Record<Progress['phase'], string> = {
  listings: 'Fetching listings',
  sellers: 'Fetching seller shipping rules',
  cart: 'Adding items to your cart',
};

/** How often the elapsed time redraws between solver reports. */
const TICK_MS = 250;

function SolveStatus({ progress: { elapsedSec, reportedAt, timeLimitSec, best, floor } }: { progress: SolveProgress }) {
  // The solver reports only from inside its search, sometimes seconds apart, so the clock runs on from
  // its last report. It never runs backwards: the solver's clock starts after the worker loads.
  const [shownSec, setShownSec] = useState(0);
  useEffect(() => {
    const tick = () => setShownSec((shown) => Math.max(shown, Math.min(timeLimitSec, elapsedSec + (Date.now() - reportedAt) / 1000)));
    tick();
    const timer = setInterval(tick, TICK_MS);
    return () => clearInterval(timer);
  }, [elapsedSec, reportedAt, timeLimitSec]);

  return (
    <>
      <p>
        {best === null ? 'Looking for a first plan…' : `Best plan so far: ${money(best)}`}
        {best !== null && floor !== null && <span className="muted"> · none can cost less than {money(Math.min(floor, best))}</span>}
      </p>
      <progress max={timeLimitSec} value={shownSec} />
      <p className="muted">
        {Math.floor(shownSec)} s of at most {timeLimitSec} s. It finishes sooner once no cheaper plan is possible.
      </p>
    </>
  );
}

export function ProgressPanel({
  title,
  progress,
  onCancel,
  onUseBest,
}: {
  title: string;
  progress: Progress | SolveProgress | null;
  onCancel?: () => void;
  onUseBest?: () => void;
}) {
  return (
    <section className="panel progress" aria-live="polite" aria-busy="true">
      <div className="panel-head">
        <h2>{title}</h2>
        <div className="actions">
          {onUseBest && progress?._tag === 'Solving' && progress.best !== null && (
            <button type="button" onClick={onUseBest}>
              Use best so far
            </button>
          )}
          {onCancel && (
            <button type="button" onClick={onCancel}>
              Cancel
            </button>
          )}
        </div>
      </div>
      {progress?._tag === 'Solving' ? (
        <SolveStatus progress={progress} />
      ) : progress ? (
        <>
          <p>
            {PHASES[progress.phase]}: {progress.done} / {progress.total}
          </p>
          <progress max={Math.max(progress.total, 1)} value={progress.done} />
        </>
      ) : (
        <>
          <p>Working…</p>
          <progress />
        </>
      )}
    </section>
  );
}

export function ErrorNotice({ error, onDismiss }: { error: string; onDismiss?: () => void }) {
  return (
    <div className="notice error" role="alert">
      <p>{error}</p>
      {onDismiss && (
        <button type="button" className="link" onClick={onDismiss}>
          Dismiss
        </button>
      )}
    </div>
  );
}

/** The cart, the options and the plan, for every state that has a loaded cart. */
function Workspace({ state, session, optimizer }: { state: State; session: Session; optimizer: Optimizer }) {
  const busy = state._tag !== 'Editing' && state._tag !== 'Planned';
  const canOptimize = session.catalog.requirements.some((r) => requirementQuantity(session, r) > 0);
  return (
    <>
      <CartSection session={session} optimizer={optimizer} busy={busy} />
      {session.cart.length > 0 && (
        <>
          <OptionsPanel options={session.options} optimizer={optimizer} disabled={busy} />
          <div className="actions">
            <button type="button" className="primary" disabled={busy || !canOptimize} onClick={optimizer.optimize}>
              {state._tag === 'Planned' ? 'Optimize again' : 'Optimize'}
            </button>
          </div>
        </>
      )}
      {state._tag === 'Optimizing' && (
        <ProgressPanel title="Optimizing" progress={state.progress} onCancel={optimizer.cancel} onUseBest={optimizer.useBestPlan} />
      )}
      {state._tag === 'Applying' && <ProgressPanel title="Updating your cart" progress={state.progress} />}
      {(state._tag === 'Planned' || state._tag === 'Applying') && (
        <PlanView plan={state.plan} session={session} optimizer={optimizer} busy={busy} />
      )}
    </>
  );
}

function Body({ state, optimizer }: { state: State; optimizer: Optimizer }) {
  switch (state._tag) {
    case 'Connecting':
      return <p aria-live="polite">Connecting to TCGplayer…</p>;
    case 'ChoosingTab':
      return <TabPicker reason={state.reason} optimizer={optimizer} />;
    case 'LoadFailed':
      return (
        <>
          <ErrorNotice error={state.error} />
          <div className="actions">
            <button type="button" className="primary" onClick={optimizer.reloadCart}>
              Reload cart
            </button>
          </div>
        </>
      );
    case 'Loading':
      return (
        <>
          <p aria-live="polite">{state.message}</p>
          {state.session && <Workspace state={state} session={state.session} optimizer={optimizer} />}
        </>
      );
    case 'Editing':
    case 'Planned':
      return (
        <>
          {state.error && <ErrorNotice error={state.error} onDismiss={optimizer.dismissError} />}
          <Workspace state={state} session={state.session} optimizer={optimizer} />
        </>
      );
    case 'Optimizing':
    case 'Applying':
      return <Workspace state={state} session={state.session} optimizer={optimizer} />;
    case 'Applied':
      return <AppliedView plan={state.plan} results={state.results} cost={state.cost} session={state.session} optimizer={optimizer} />;
  }
}

export function App({ optimizer }: { optimizer: Optimizer }) {
  const state = useSyncExternalStore(optimizer.subscribe, optimizer.getState);
  return (
    <main>
      <header className="page-head">
        <h1>TCGplayer Cart Optimizer</h1>
      </header>
      <Body state={state} optimizer={optimizer} />
    </main>
  );
}
