/**
 * Minimal Prometheus metrics registry.
 *
 * A dependency-free counter/gauge/histogram implementation is enough here and
 * keeps the service's only runtime dependencies to Fastify and zod. Each series
 * records its own help text and type so `/metrics` renders valid exposition
 * format.
 */
export type Labels = Record<string, string>;

type MetricType = 'counter' | 'gauge' | 'histogram';

interface Series {
  name: string;
  help: string;
  type: MetricType;
  buckets?: number[];
  samples: Map<string, { labels: Labels; value: number; counts?: number[]; sum?: number }>;
}

const DEFAULT_BUCKETS = [10, 25, 50, 100, 250, 500, 1_000, 2_500, 5_000, 10_000];

function labelKey(labels: Labels): string {
  return Object.keys(labels)
    .sort()
    .map((key) => `${key}="${labels[key]}"`)
    .join(',');
}

function formatLabels(labels: Labels): string {
  const entries = Object.entries(labels);
  if (entries.length === 0) return '';
  return `{${entries.map(([key, value]) => `${key}="${value}"`).join(',')}}`;
}

export class Metrics {
  private readonly series = new Map<string, Series>();

  private seriesFor(
    name: string,
    type: MetricType,
    help: string,
    buckets?: number[],
  ): Series {
    const existing = this.series.get(name);
    if (existing) return existing;

    const created: Series = { name, help, type, buckets, samples: new Map() };
    this.series.set(name, created);
    return created;
  }

  inc(name: string, help: string, labels: Labels = {}, value = 1): void {
    const series = this.seriesFor(name, 'counter', help);
    const key = labelKey(labels);
    const sample = series.samples.get(key) ?? { labels, value: 0 };
    sample.value += value;
    series.samples.set(key, sample);
  }

  set(name: string, help: string, value: number, labels: Labels = {}): void {
    const series = this.seriesFor(name, 'gauge', help);
    series.samples.set(labelKey(labels), { labels, value });
  }

  observe(
    name: string,
    help: string,
    value: number,
    labels: Labels = {},
    buckets: number[] = DEFAULT_BUCKETS,
  ): void {
    const series = this.seriesFor(name, 'histogram', help, buckets);
    const key = labelKey(labels);
    const sample =
      series.samples.get(key) ??
      { labels, value: 0, counts: new Array(buckets.length).fill(0), sum: 0 };

    sample.counts ??= new Array(buckets.length).fill(0);
    sample.value += 1;
    sample.sum = (sample.sum ?? 0) + value;

    const index = buckets.findIndex((bound) => value <= bound);
    // +Inf bucket is implicit in the render step; only bump finite buckets.
    if (index >= 0) {
      for (let i = index; i < buckets.length; i += 1) {
        sample.counts[i] = (sample.counts[i] ?? 0) + 1;
      }
    }

    series.samples.set(key, sample);
  }

  reset(): void {
    this.series.clear();
  }

  render(): string {
    const lines: string[] = [];

    for (const series of this.series.values()) {
      lines.push(`# HELP ${series.name} ${series.help}`);
      lines.push(`# TYPE ${series.name} ${series.type}`);

      for (const sample of series.samples.values()) {
        if (series.type === 'histogram') {
          const buckets = series.buckets ?? DEFAULT_BUCKETS;
          let cumulative = 0;
          buckets.forEach((bound, index) => {
            cumulative = sample.counts?.[index] ?? cumulative;
            lines.push(
              `${series.name}_bucket${formatLabels({ ...sample.labels, le: String(bound) })} ${cumulative}`,
            );
          });
          lines.push(
            `${series.name}_bucket${formatLabels({ ...sample.labels, le: '+Inf' })} ${sample.value}`,
          );
          lines.push(`${series.name}_sum${formatLabels(sample.labels)} ${sample.sum ?? 0}`);
          lines.push(`${series.name}_count${formatLabels(sample.labels)} ${sample.value}`);
          continue;
        }

        lines.push(`${series.name}${formatLabels(sample.labels)} ${sample.value}`);
      }
    }

    return `${lines.join('\n')}\n`;
  }
}

/** Canonical metric names, so typo'd label sets cannot fragment a series. */
export const METRICS = {
  attempts: 'relayhooks_delivery_attempts_total',
  attemptDuration: 'relayhooks_delivery_attempt_duration_ms',
  eventsAccepted: 'relayhooks_events_accepted_total',
  deliveriesEnqueued: 'relayhooks_deliveries_enqueued_total',
  queueDepth: 'relayhooks_queue_depth',
  deadLetters: 'relayhooks_dead_letters_total',
  httpRequests: 'relayhooks_http_requests_total',
} as const;
