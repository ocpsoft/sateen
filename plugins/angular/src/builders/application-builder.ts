/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  AngularApplicationBuilderFn,
  AngularArchitectHostPackages,
  ArchitectBuilderContextLike,
  ArchitectBuilderOutput,
  CdiAngularBuilderInput,
  EsbuildPluginLike,
  WrappedArchitectBuilder
} from './builder-contracts';
import { createAngularCdiEsbuildPlugin } from './cdi-esbuild-code-plugin';
import { CustomBuilderExtensionResolver } from './custom-delegate-resolver';
import { splitCdiBuilderInput, WorkspaceAngularHostLoader, wrapArchitectBuilder } from './host-package-loader';

function isAsyncIterableOutput(value: unknown): value is AsyncIterable<ArchitectBuilderOutput> {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { readonly [Symbol.asyncIterator]?: unknown })[Symbol.asyncIterator] === 'function'
  );
}

/**
 * Programmatic execution options accepted by {@link runCdiApplicationBuilder}.
 */
export type RunCdiApplicationBuilderOptions = {
  /**
   * Optional injected {@link AngularArchitectHostPackages} overriding `node_modules` lookup when `cdi.delegate` is omitted.
   */
  readonly hostPackages?: AngularArchitectHostPackages;

  /**
   * Optional extra `esbuild` `codePlugins` appended after `@sateen/plugin-angular` and `cdi.esbuildPlugins`.
   */
  readonly codePlugins?: readonly EsbuildPluginLike[];
};

/**
 * Executes `@angular/build`'s `buildApplication` (or a custom `cdi.delegate` builder) with incremental `sateen` container
 * code generation, pre-`ngtsc` `esbuild` consumer AST transforms, and optional `cdi.esbuildPlugins` registered.
 *
 * @param input - Angular `application` builder options plus optional `cdi` block.
 * @param context - Angular Architect `BuilderContext`.
 * @param options - Optional host package loader and extra `codePlugins`.
 */
export async function* runCdiApplicationBuilder(
  input: CdiAngularBuilderInput,
  context: ArchitectBuilderContextLike,
  options?: RunCdiApplicationBuilderOptions
): AsyncGenerator<ArchitectBuilderOutput, void, void> {
  const { angularOptions, cdiConfig, delegate, esbuildPlugins } = splitCdiBuilderInput(input);
  const resolver = new CustomBuilderExtensionResolver(context.workspaceRoot);
  const buildApp: AngularApplicationBuilderFn =
    delegate !== undefined
      ? resolver.resolveDelegate<AngularApplicationBuilderFn>(delegate)
      : (options?.hostPackages ?? new WorkspaceAngularHostLoader(context.workspaceRoot)).loadApplicationBuilder();
  const declarativePlugins =
    esbuildPlugins !== undefined ? resolver.loadEsbuildPlugins(esbuildPlugins, { angularOptions }) : [];
  const cdiEsbuildPlugin = createAngularCdiEsbuildPlugin({
    rootDir: context.workspaceRoot,
    cdiConfig
  });
  const codePlugins = [cdiEsbuildPlugin, ...declarativePlugins, ...(options?.codePlugins ?? [])];
  const rawResult = buildApp(angularOptions, context, { codePlugins });

  if (isAsyncIterableOutput(rawResult)) {
    for await (const emission of rawResult) {
      yield emission;
    }
    return;
  }

  yield await rawResult;
}

/**
 * Registered `@sateen/plugin-angular:application` Architect builder entrypoint.
 */
export const executeCdiApplicationBuilder: WrappedArchitectBuilder<CdiAngularBuilderInput> =
  /* @__PURE__ */ wrapArchitectBuilder((input, context) => runCdiApplicationBuilder(input, context));

export default executeCdiApplicationBuilder;
