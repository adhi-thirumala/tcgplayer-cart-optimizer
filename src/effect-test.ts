import { describe, expect, it as bunIt } from 'bun:test';
import { Effect, Layer } from 'effect';
import * as TestClock from 'effect/testing/TestClock';
import * as TestConsole from 'effect/testing/TestConsole';

/** Same test services @effect/vitest provides: a deterministic clock and console. */
const TestEnv = Layer.mergeAll(TestConsole.layer, TestClock.layer());

type EffectTest = () => Effect.Effect<any, any, never>;
type EffectRunner = (name: string, fn: EffectTest, timeout?: number) => void;

const run =
  (provideTestEnv: boolean): EffectRunner =>
  (name, fn, timeout) =>
    bunIt(
      name,
      () => {
        const effect = Effect.scoped(Effect.suspend(fn));
        return Effect.runPromise(provideTestEnv ? Effect.provide(effect, TestEnv) : effect);
      },
      timeout,
    );

/** `bun:test` plus the Effect runners `it.effect` and `it.live`. */
export const it = Object.assign(
  (name: string, fn: () => unknown, timeout?: number) => bunIt(name, fn as () => void | Promise<unknown>, timeout),
  {
    effect: run(true),
    live: run(false),
    each: bunIt.each.bind(bunIt),
  },
) as unknown as typeof bunIt & { effect: EffectRunner; live: EffectRunner };

export { describe, expect };
