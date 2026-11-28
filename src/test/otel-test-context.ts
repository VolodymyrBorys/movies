import { AsyncLocalStorage } from "node:async_hooks";
import {
  InMemorySpanExporter,
  SimpleSpanProcessor,
  TracerProvider,
  type ReadableSpan,
} from "@opentelemetry/sdk-trace";
import {
  context,
  propagation,
  ROOT_CONTEXT,
  trace,
  TraceFlags,
  type Context,
  type ContextManager,
  type TextMapGetter,
  type TextMapPropagator,
  type TextMapSetter,
} from "@opentelemetry/api";

// Global context manager + W3C-like propagator + in-memory tracer provider for unit tests.
// The context manager and propagator are on @opentelemetry/api (the SDK packages that provide
// the real ones are transitive deps); the provider/exporter come from @opentelemetry/sdk-trace
// (direct dep). Without a registered context manager context.with() is a no-op and active()
// is always ROOT_CONTEXT, so code under test could not observe a restored context at all.
//
// LAB: simplified — the context manager is the same idea as the SDK's
// AsyncLocalStorageContextManager without its EventEmitter patching (bind() is a pass-through).

class AsyncLocalStorageTestContextManager implements ContextManager {
  private readonly storage = new AsyncLocalStorage<Context>();

  active(): Context {
    return this.storage.getStore() ?? ROOT_CONTEXT;
  }

  with<A extends unknown[], F extends (...args: A) => ReturnType<F>>(
    ctx: Context,
    fn: F,
    thisArg?: ThisParameterType<F>,
    ...args: A
  ): ReturnType<F> {
    return this.storage.run(ctx, () => fn.call(thisArg, ...args));
  }

  bind<T>(_ctx: Context, target: T): T {
    return target;
  }

  enable(): this {
    return this;
  }

  disable(): this {
    this.storage.disable();
    return this;
  }
}

const TRACEPARENT = /^00-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/;

class TestTraceparentPropagator implements TextMapPropagator {
  // Writes what NodeSDK's default (tracecontext + baggage) writes: traceparent, tracestate
  // and baggage — so tests can prove that only the trace-context fields are kept.
  inject(ctx: Context, carrier: unknown, setter: TextMapSetter): void {
    const baggage = propagation.getBaggage(ctx);
    if (baggage) {
      const entries = baggage.getAllEntries().map(([key, entry]) => `${key}=${entry.value}`);
      if (entries.length > 0) setter.set(carrier, "baggage", entries.join(","));
    }
    const span = trace.getSpanContext(ctx);
    if (!span) return;
    const flags = span.traceFlags.toString(16).padStart(2, "0");
    setter.set(carrier, "traceparent", `00-${span.traceId}-${span.spanId}-${flags}`);
    const state = span.traceState?.serialize();
    if (state) setter.set(carrier, "tracestate", state);
  }

  extract(base: Context, carrier: unknown, getter: TextMapGetter): Context {
    let ctx = base;
    const baggage = getter.get(carrier, "baggage");
    if (typeof baggage === "string" && baggage.length > 0) {
      const entries = Object.fromEntries(
        baggage.split(",").map((pair) => {
          const [key = "", value = ""] = pair.split("=");
          return [key, { value }];
        }),
      );
      ctx = propagation.setBaggage(ctx, propagation.createBaggage(entries));
    }
    const value = getter.get(carrier, "traceparent");
    const match = typeof value === "string" ? TRACEPARENT.exec(value) : null;
    if (!match?.[1] || !match[2] || !match[3]) return ctx;
    return trace.setSpanContext(ctx, {
      traceId: match[1],
      spanId: match[2],
      traceFlags: Number.parseInt(match[3], 16),
      isRemote: true,
    });
  }

  fields(): string[] {
    return ["traceparent", "tracestate", "baggage"];
  }
}

export const TEST_TRACE_ID = "4bf92f3577b34da6a3ce929d0e0e4736";
export const TEST_SPAN_ID = "00f067aa0ba902b7";
export const TEST_TRACEPARENT = `00-${TEST_TRACE_ID}-${TEST_SPAN_ID}-01`;

/** Context with a sampled remote parent TEST_TRACE_ID / TEST_SPAN_ID. */
export function testParentContext(): Context {
  return trace.setSpanContext(ROOT_CONTEXT, {
    traceId: TEST_TRACE_ID,
    spanId: TEST_SPAN_ID,
    traceFlags: TraceFlags.SAMPLED,
    isRemote: true,
  });
}

/**
 * Registers the context manager and (unless `propagator: false`, = tracing off) the
 * propagator; returns the teardown (call it in afterAll).
 */
export function installTestTracingGlobals(options: { propagator?: boolean } = {}): () => void {
  context.setGlobalContextManager(new AsyncLocalStorageTestContextManager());
  if (options.propagator !== false) {
    propagation.setGlobalPropagator(new TestTraceparentPropagator());
  }
  return () => {
    propagation.disable();
    context.disable();
  };
}

export interface TestTracing {
  /** Finished spans since the last reset(). */
  spans(): ReadableSpan[];
  reset(): void;
  teardown(): Promise<void>;
}

/**
 * installTestTracingGlobals() + a global tracer provider exporting synchronously to memory.
 * Once per test file: a ProxyTracer (e.g. `tracer` in spans.ts) caches its delegate on first
 * use, so after teardown + a second install it would still write to the shut-down provider.
 * Vitest isolates test files, so one install per file is safe.
 */
export function installTestTracing(): TestTracing {
  const teardownGlobals = installTestTracingGlobals();
  const exporter = new InMemorySpanExporter();
  const provider = new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter })] });
  trace.setGlobalTracerProvider(provider);

  return {
    spans: () => exporter.getFinishedSpans(),
    reset: () => exporter.reset(),
    teardown: async () => {
      trace.disable();
      await provider.shutdown();
      teardownGlobals();
    },
  };
}
