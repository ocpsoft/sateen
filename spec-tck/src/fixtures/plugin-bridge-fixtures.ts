/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import { Dependent, definePluginContract, type Instance, Priority, Produces, Scoped, Singleton } from '@sateen/cdi';

export interface TelemetryExporter {
  readonly name: string;
  flush(metric: string): string;
}

export const TelemetryExporterContract = definePluginContract<TelemetryExporter>('TelemetryExporter');

@Singleton()
@Priority(10)
export class ConsoleTelemetryExporter implements TelemetryExporter {
  public readonly name = 'console';

  public flush(metric: string): string {
    return `console:${metric}`;
  }
}

@Singleton()
export class StaticProducedExporterFactory {
  @Produces()
  @Singleton()
  @Priority(5)
  public createProducedExporter(): TelemetryExporter {
    return {
      name: 'produced-static',
      flush: (metric: string): string => `produced:${metric}`
    };
  }
}

@Singleton()
export class TelemetryHub {
  public constructor(public readonly exporters: Instance<TelemetryExporter>) {}
}

@Dependent()
export class TelemetrySnapshotCollector {
  public constructor(public readonly list: readonly TelemetryExporter[]) {}
}

@Scoped('request')
export class RequestTelemetryRouter {
  public constructor(
    public readonly exporters: Instance<TelemetryExporter>,
    public readonly list: readonly TelemetryExporter[]
  ) {}
}
