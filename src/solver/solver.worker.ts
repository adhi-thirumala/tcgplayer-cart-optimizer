import { Cause, Effect } from 'effect';
import highsLoader from 'highs';
import wasmUrl from 'highs/runtime?url';
import { type PreparedPayload, type WorkerRequest, type WorkerResponse, solvePrepared, solveWith, solverError } from './solve';

const highs = highsLoader({ locateFile: () => wasmUrl });
const post = (response: WorkerResponse) => self.postMessage(response);

self.onmessage = (event: MessageEvent<WorkerRequest>) =>
  Effect.promise(() => highs).pipe(
    Effect.flatMap((h) => {
      const request = event.data;
      if (request._tag === 'PreparedJson') {
        return Effect.try({ try: () => JSON.parse(request.json) as PreparedPayload, catch: solverError }).pipe(
          Effect.flatMap(({ prepared, timeLimitSec }) => solvePrepared(h, prepared, timeLimitSec, post)),
        );
      }
      return solveWith(h, request.input, post);
    }),
    Effect.matchCause({
      onSuccess: (plan): WorkerResponse => ({ _tag: 'Solved', plan }),
      onFailure: (cause): WorkerResponse => ({ _tag: 'Failed', message: Cause.pretty(cause) }),
    }),
    Effect.map(post),
    Effect.runFork,
  );
