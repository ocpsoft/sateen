/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ParsedSourceFile, WorkspaceModuleResolver } from '@sateen/cdi/codegen';

/**
 * Demand-driven workspace import graph crawler resolving relative and `tsconfig.json` `paths` specifiers without scanning unrelated directories.
 */
export class ImportGraphCrawler {
  private readonly outgoingEdgesByFile = new Map<string, readonly string[]>();

  public constructor(
    private readonly resolver: WorkspaceModuleResolver,
    private readonly onFileDiscovered: (parsed: ParsedSourceFile) => void
  ) {}

  /**
   * Traverses all reachable workspace `.ts` files starting from `seedFilePaths` and returns the discovered subgraph.
   *
   * @param seedFilePaths - Canonical workspace source file paths serving as traversal roots.
   */
  public crawlFromSeeds(seedFilePaths: readonly string[]): readonly ParsedSourceFile[] {
    const visited = new Set<string>();
    const collected: ParsedSourceFile[] = [];
    const queue = [...seedFilePaths];

    while (queue.length > 0) {
      const currentPath = queue.shift() as string;
      const parsed = this.resolver.getParsedFile(currentPath);
      if (parsed === undefined || visited.has(parsed.filePath)) {
        continue;
      }
      visited.add(parsed.filePath);
      this.onFileDiscovered(parsed);
      collected.push(parsed);

      for (const neighbor of this.resolveOutgoingNeighbors(parsed)) {
        if (!visited.has(neighbor)) {
          queue.push(neighbor);
        }
      }
    }

    return collected;
  }

  private resolveOutgoingNeighbors(parsed: ParsedSourceFile): readonly string[] {
    const cached = this.outgoingEdgesByFile.get(parsed.filePath);
    if (cached !== undefined) {
      return cached;
    }

    const specifiers = new Set<string>();
    for (const imp of parsed.imports.values()) {
      specifiers.add(imp.moduleSpecifier);
    }
    for (const reExport of parsed.reExports) {
      specifiers.add(reExport.moduleSpecifier);
    }

    const neighbors: string[] = [];
    for (const specifier of specifiers) {
      const resolvedFile = this.resolver.resolveModuleFile(parsed.filePath, specifier);
      if (resolvedFile !== undefined) {
        neighbors.push(resolvedFile);
      }
    }

    this.outgoingEdgesByFile.set(parsed.filePath, neighbors);
    return neighbors;
  }
}
