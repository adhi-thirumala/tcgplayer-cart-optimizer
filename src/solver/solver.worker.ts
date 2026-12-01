import { Cause, Effect } from 'effect';
import highsLoader from 'highs';
import wasmUrl from 'highs/runtime?url';
import type { SolveInput } from '@/core/domain';
import { type WorkerResponse, solveWith } from './solve';

const highs = highsLoader({ locateFile: () => wasmUrl });
const post = (response: WorkerResponse) => self.postMessage(response);

self.onmessage = (event: MessageEvent<SolveInput>) =>
  Effect.promise(() => highs).pipe(
    Effect.flatMap((h) => solveWith(h, event.data, post)),
    Effect.matchCause({
      onSuccess: (plan): WorkerResponse => ({ _tag: 'Solved', plan }),
      onFailure: (cause): WorkerResponse => ({ _tag: 'Failed', message: Cause.pretty(cause) }),
    }),
    Effect.map(post),
    Effect.runFork,
  );
