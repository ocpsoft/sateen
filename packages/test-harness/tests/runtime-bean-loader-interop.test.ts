/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CdiDeploymentError } from '@sateen/cdi';
import type { ResolvedBeanNode } from '@sateen/cdi/codegen';
import { afterEach, describe, expect, it } from 'vitest';
import {
  CjsRequireImportStrategy,
  EsmDynamicImportStrategy,
  type ModuleImportStrategy,
  NodeRuntimeBeanLoader
} from '../src/index';

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createBeanNodeStub(filePath: string, className: string): ResolvedBeanNode {
  return {
    id: `${filePath}#${className}`,
    baseSymbolId: `${filePath}#${className}`,
    readableName: className,
    filePath,
    className
  } as unknown as ResolvedBeanNode;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('NodeRuntimeBeanLoader and ModuleImportStrategy ESM/CommonJS/Jest interop', () => {
  describe('EsmDynamicImportStrategy and CjsRequireImportStrategy across .ts, .js, .cjs, and .mjs modules', () => {
    it('loads bare specifiers and absolute paths in EsmDynamicImportStrategy while declining .cjs and .cts', async () => {
      const esm = new EsmDynamicImportStrategy();
      expect(esm.name).toBe('esm-dynamic-import');
      expect(esm.canLoad('/workspace/bean.ts')).toBe(true);
      expect(esm.canLoad('/workspace/bean.js')).toBe(true);
      expect(esm.canLoad('/workspace/bean.mjs')).toBe(true);
      expect(esm.canLoad('/workspace/bean.cjs')).toBe(false);
      expect(esm.canLoad('/workspace/bean.cts')).toBe(false);

      const bareMod = await esm.importModule('@sateen/cdi', process.cwd());
      expect(typeof bareMod.Singleton).toBe('function');

      const rootDir = createTempDir('sateen-esm-abs-');
      const mjsPath = path.join(rootDir, 'esm-bean.mjs');
      fs.writeFileSync(mjsPath, 'export class NativeEsmBean { ping() { return "esm-ok"; } }\n');
      const absMod = await esm.importModule(mjsPath, rootDir);
      expect(typeof absMod.NativeEsmBean).toBe('function');
    });

    it('loads .cjs, .ts, .cts, and ESM .js fallback modules via CjsRequireImportStrategy when dynamic import() is unavailable', async () => {
      const cjs = new CjsRequireImportStrategy();
      expect(cjs.name).toBe('cjs-require');
      expect(cjs.canLoad('/workspace/bean.ts')).toBe(true);
      expect(cjs.canLoad('/workspace/bean.cjs')).toBe(true);
      expect(cjs.canLoad('/workspace/bean.cts')).toBe(true);
      expect(cjs.canLoad('/workspace/bean.js')).toBe(true);
      expect(cjs.canLoad('/workspace/bean.mjs')).toBe(false);
      expect(cjs.canLoad('/workspace/bean.mts')).toBe(false);

      // Primitive and function exports from custom RequireFunctionFactory
      const primitiveStrategy = new CjsRequireImportStrategy(() => () => 99);
      expect(await primitiveStrategy.importModule('virtual-num', process.cwd())).toEqual({ default: 99 });

      const nullStrategy = new CjsRequireImportStrategy(() => () => null);
      expect(await nullStrategy.importModule('virtual-null', process.cwd())).toEqual({ default: null });

      const rootDir = createTempDir('sateen-cjs-only-vm-');
      fs.writeFileSync(path.join(rootDir, 'package.json'), JSON.stringify({ name: 'cjs-vm-fixture', type: 'module' }));

      // 1. Direct function/class module.exports = class ... with static namespace attachment
      const directCjsPath = path.join(rootDir, 'direct-export.cjs');
      fs.writeFileSync(
        directCjsPath,
        `'use strict';
class DirectExportedGateway {
  charge() { return 'charged'; }
}
DirectExportedGateway.NestedHelper = class NestedHelper {};
module.exports = DirectExportedGateway;
`
      );

      // 2. TypeScript .ts files with decorators + relative .ts and directory index.ts imports loaded purely via CjsRequireImportStrategy!
      fs.mkdirSync(path.join(rootDir, 'src', 'nested'), { recursive: true });
      fs.writeFileSync(
        path.join(rootDir, 'src', 'nested', 'index.ts'),
        `import path from 'node:path';

export class IndexedCollaborator {
  public label(): string {
    return path.posix.basename('/virtual/from-index');
  }
}
`
      );
      fs.writeFileSync(
        path.join(rootDir, 'src', 'collaborator.ts'),
        `import { IndexedCollaborator } from './nested';

export class TsCollaboratorBean {
  private readonly indexed = new IndexedCollaborator();
  public describe(): string {
    return \`collab:\${this.indexed.label()}\`;
  }
}
`
      );
      fs.writeFileSync(
        path.join(rootDir, 'src', 'local-tag.cjs'),
        '"use strict";\nmodule.exports = { tagSuffix: "cjs-dep" };\n'
      );
      const tsServicePath = path.join(rootDir, 'src', 'ts-service.ts');
      fs.writeFileSync(
        tsServicePath,
        `import { TsCollaboratorBean } from './collaborator.js';
import { tagSuffix } from './local-tag.cjs';

function LegacyParamTag() {
  return (_target: object, _key: string | symbol | undefined, _index: number): void => undefined;
}

export class CjsTranspiledTsBean {
  private readonly collab = new TsCollaboratorBean();

  public constructor(
    @LegacyParamTag() public readonly prefix = 'ts',
    public readonly extra = 'ok'
  ) {}

  public execute(): string {
    return \`\${this.prefix}:\${this.collab.describe()}:\${tagSuffix}:\${this.extra}\`;
  }
}
`
      );

      // 3. Simulate Jest's CJS VM require (which rejects ESM `export` syntax in .js files, falling back to sibling .cjs or CJS transpilation)
      const dualJsPath = path.join(rootDir, 'dual-entry.js');
      fs.writeFileSync(dualJsPath, 'export class DualRuntimeBean { mode() { return "esm"; } }\n');
      fs.writeFileSync(
        path.join(rootDir, 'dual-entry.cjs'),
        '"use strict";\nclass DualRuntimeBean { mode() { return "sibling-cjs"; } }\nmodule.exports = { DualRuntimeBean };\n'
      );

      const esmOnlyJsPath = path.join(rootDir, 'esm-only-entry.js');
      fs.writeFileSync(esmOnlyJsPath, 'export class StandaloneEsmJsBean { mode() { return "transpiled-esm-js"; } }\n');

      const jestStyleCjsStrategy = new CjsRequireImportStrategy(() => target => {
        if (target.endsWith('.js') || target.endsWith('.ts') || target.endsWith('.cts')) {
          throw new SyntaxError("Unexpected token 'export'");
        }
        const rawText = fs.readFileSync(target, 'utf8');
        const exportsObj: Record<string, unknown> = {};
        const modObj = { exports: exportsObj };
        const fn = new Function('exports', 'module', rawText);
        fn(exportsObj, modObj);
        return modObj.exports;
      });

      // Loader configured with default CjsRequireImportStrategy for .cjs/.ts + Jest-style CJS require for ESM .js fallback
      const cjsOnlyLoader = new NodeRuntimeBeanLoader([cjs]);
      const jestVmLoader = new NodeRuntimeBeanLoader([jestStyleCjsStrategy]);

      const DirectCtor = await cjsOnlyLoader.loadBeanConstructor(
        createBeanNodeStub(directCjsPath, 'DirectExportedGateway'),
        rootDir,
        new Map()
      );
      expect((Reflect.construct(DirectCtor, []) as { charge(): string }).charge()).toBe('charged');

      const NestedCtor = await cjsOnlyLoader.loadBeanConstructor(
        createBeanNodeStub(directCjsPath, 'DirectExportedGateway.NestedHelper'),
        rootDir,
        new Map()
      );
      expect(typeof NestedCtor).toBe('function');

      const TsCtorFirst = await cjsOnlyLoader.loadBeanConstructor(
        createBeanNodeStub(tsServicePath, 'CjsTranspiledTsBean'),
        rootDir,
        new Map()
      );
      const TsCtorSecond = await cjsOnlyLoader.loadBeanConstructor(
        createBeanNodeStub(tsServicePath, 'CjsTranspiledTsBean'),
        rootDir,
        new Map()
      );
      // Cached CJS transpilation preserves exact constructor identity across repeated lookups
      expect(TsCtorFirst).toBe(TsCtorSecond);
      expect((Reflect.construct(TsCtorFirst, []) as { execute(): string }).execute()).toBe(
        'ts:collab:from-index:cjs-dep:ok'
      );

      const DualCtor = await jestVmLoader.loadBeanConstructor(
        createBeanNodeStub(dualJsPath, 'DualRuntimeBean'),
        rootDir,
        new Map()
      );
      expect((Reflect.construct(DualCtor, []) as { mode(): string }).mode()).toBe('sibling-cjs');

      const EsmJsCtor = await jestVmLoader.loadBeanConstructor(
        createBeanNodeStub(esmOnlyJsPath, 'StandaloneEsmJsBean'),
        rootDir,
        new Map()
      );
      expect((Reflect.construct(EsmJsCtor, []) as { mode(): string }).mode()).toBe('transpiled-esm-js');

      // Non-existent file throws original require error cleanly
      await expect(
        cjsOnlyLoader.loadBeanConstructor(
          createBeanNodeStub(path.join(rootDir, 'src', 'does-not-exist.ts'), 'GhostBean'),
          rootDir,
          new Map()
        )
      ).rejects.toThrow(CdiDeploymentError);
    });
  });

  describe('default / module.exports interop unwrapping, merged function namespaces, and pkg:// SPI resolution', () => {
    it('unwraps default and double-wrapped __esModule exports, resolves merged class namespaces, and handles missing bindings', async () => {
      class WrappedServiceBean {}
      class DefaultClassExport {}
      function MergedOrderNamespace() {}
      MergedOrderNamespace.Validator = class OrderValidatorBean {};

      const syntheticModules: Record<string, Record<string, unknown>> = {
        '/virtual/cjs-default-bag.js': {
          default: { WrappedServiceBean }
        },
        '/virtual/double-esmodule.js': {
          __esModule: true,
          default: {
            __esModule: true,
            default: { WrappedServiceBean }
          }
        },
        '/virtual/default-class.js': {
          default: DefaultClassExport
        },
        '/virtual/merged-fn-ns.js': {
          MergedOrderNamespace,
          plainNumber: 123
        }
      };

      const inMemoryStrategy: ModuleImportStrategy = {
        name: 'in-memory-interop',
        canLoad: target => target in syntheticModules,
        importModule: async target => syntheticModules[target] as Record<string, unknown>
      };

      const loader = new NodeRuntimeBeanLoader([inMemoryStrategy]);
      expect(await loader.loadExportedSymbol('/virtual/cjs-default-bag.js', 'WrappedServiceBean', '/', new Map())).toBe(
        WrappedServiceBean
      );
      expect(await loader.loadExportedSymbol('/virtual/double-esmodule.js', 'WrappedServiceBean', '/', new Map())).toBe(
        WrappedServiceBean
      );
      expect(await loader.loadExportedSymbol('/virtual/default-class.js', 'DefaultClassExport', '/', new Map())).toBe(
        DefaultClassExport
      );
      expect(await loader.loadExportedSymbol('/virtual/default-class.js', 'default', '/', new Map())).toBe(
        DefaultClassExport
      );
      expect(
        await loader.loadExportedSymbol('/virtual/merged-fn-ns.js', 'MergedOrderNamespace.Validator', '/', new Map())
      ).toBe(MergedOrderNamespace.Validator);

      // Missing or non-function symbol throws CdiDeploymentError('MISSING_BINDING')
      await expect(
        loader.loadBeanConstructor(createBeanNodeStub('/virtual/merged-fn-ns.js', 'plainNumber'), '/', new Map())
      ).rejects.toThrow(CdiDeploymentError);
      await expect(
        loader.loadBeanConstructor(createBeanNodeStub('/virtual/merged-fn-ns.js', 'MissingBean.Sub'), '/', new Map())
      ).rejects.toThrow(/Could not dynamically load class 'MissingBean\.Sub'/);

      // Declining strategy + non-Error throw vs Error throw
      const nonErrLoader = new NodeRuntimeBeanLoader([
        {
          name: 'skip',
          canLoad: () => false,
          importModule: async () => ({})
        },
        {
          name: 'throw-string',
          canLoad: () => true,
          importModule: async () => {
            throw 'raw-loader-rejection';
          }
        }
      ]);
      await expect(nonErrLoader.loadExportedSymbol('/virtual/missing.js', 'X', '/', new Map())).rejects.toThrow(
        "Could not load runtime module '/virtual/missing.js'"
      );
    });

    it('resolves pkg:// specifiers across node_modules, nested conditional exports, string exports, and CJS/TS fallbacks', async () => {
      const workspaceDir = createTempDir('sateen-pkg-loader-');
      fs.writeFileSync(path.join(workspaceDir, 'package.json'), JSON.stringify({ name: 'pkg-host', type: 'module' }));

      // 1. Linked node_modules package resolved directly via createRequire.resolve
      const linkedDir = path.join(workspaceDir, 'node_modules', '@acme', 'linked-pkg');
      fs.mkdirSync(linkedDir, { recursive: true });
      fs.writeFileSync(
        path.join(linkedDir, 'package.json'),
        JSON.stringify({ name: '@acme/linked-pkg', main: './index.cjs' })
      );
      fs.writeFileSync(
        path.join(linkedDir, 'index.cjs'),
        '"use strict";\nclass LinkedSpiBean {}\nmodule.exports = { LinkedSpiBean };\n'
      );

      // 2. Unlinked explicit SPI package with nested conditional exports + subpath string export
      const nestedExportsDir = createTempDir('sateen-spi-nested-');
      fs.mkdirSync(path.join(nestedExportsDir, 'dist'), { recursive: true });
      fs.writeFileSync(
        path.join(nestedExportsDir, 'package.json'),
        JSON.stringify({
          name: '@acme/nested-spi',
          exports: {
            '.': {
              types: './dist/index.d.ts',
              import: {
                types: './dist/index.d.mts',
                default: './dist/root.cjs'
              }
            },
            './feature': './dist/feature.cjs'
          }
        })
      );
      fs.writeFileSync(
        path.join(nestedExportsDir, 'dist', 'root.cjs'),
        '"use strict";\nclass NestedRootBean {}\nmodule.exports = { NestedRootBean };\n'
      );
      fs.writeFileSync(
        path.join(nestedExportsDir, 'dist', 'feature.cjs'),
        '"use strict";\nclass NestedFeatureBean {}\nmodule.exports = { NestedFeatureBean };\n'
      );

      // 3. Unlinked explicit SPI package with top-level string exports
      const stringExportsDir = createTempDir('sateen-spi-string-');
      fs.writeFileSync(
        path.join(stringExportsDir, 'package.json'),
        JSON.stringify({
          name: '@acme/string-spi',
          exports: './entry.cjs'
        })
      );
      fs.writeFileSync(
        path.join(stringExportsDir, 'entry.cjs'),
        '"use strict";\nclass StringRootBean {}\nmodule.exports = { StringRootBean };\n'
      );
      fs.writeFileSync(
        path.join(stringExportsDir, 'sub.cjs'),
        '"use strict";\nclass StringSubFallbackBean {}\nmodule.exports = { StringSubFallbackBean };\n'
      );

      // 4. Unlinked explicit SPI directory WITHOUT package.json (falls back to index.cjs) + empty SPI directory
      const bareSpiDir = createTempDir('sateen-spi-nopkg-');
      fs.writeFileSync(
        path.join(bareSpiDir, 'index.cjs'),
        '"use strict";\nclass BareFallbackBean {}\nmodule.exports = { BareFallbackBean };\n'
      );

      const emptySpiDir = createTempDir('sateen-spi-empty-');
      fs.writeFileSync(path.join(emptySpiDir, 'package.json'), JSON.stringify({ name: '@acme/empty-spi' }));

      const spiMap = new Map<string, string>([
        ['@acme/nested-spi', nestedExportsDir],
        ['@acme/nested-spi/feature', nestedExportsDir],
        ['@acme/string-spi', stringExportsDir],
        ['@acme/string-spi/sub', stringExportsDir],
        ['@acme/bare-spi', bareSpiDir],
        ['@acme/empty-spi', emptySpiDir]
      ]);

      const defaultLoader = new NodeRuntimeBeanLoader();

      expect(
        typeof (await defaultLoader.loadBeanConstructor(
          createBeanNodeStub('pkg://@acme/linked-pkg', 'LinkedSpiBean'),
          workspaceDir,
          spiMap
        ))
      ).toBe('function');

      expect(
        typeof (await defaultLoader.loadBeanConstructor(
          createBeanNodeStub('pkg://@acme/nested-spi', 'NestedRootBean'),
          workspaceDir,
          spiMap
        ))
      ).toBe('function');

      expect(
        typeof (await defaultLoader.loadBeanConstructor(
          createBeanNodeStub('pkg://@acme/nested-spi/feature', 'NestedFeatureBean'),
          workspaceDir,
          spiMap
        ))
      ).toBe('function');

      expect(
        typeof (await defaultLoader.loadBeanConstructor(
          createBeanNodeStub('pkg://@acme/string-spi', 'StringRootBean'),
          workspaceDir,
          spiMap
        ))
      ).toBe('function');

      expect(
        typeof (await defaultLoader.loadBeanConstructor(
          createBeanNodeStub('pkg://@acme/string-spi/sub', 'StringSubFallbackBean'),
          workspaceDir,
          spiMap
        ))
      ).toBe('function');

      expect(
        typeof (await defaultLoader.loadBeanConstructor(
          createBeanNodeStub('pkg://@acme/bare-spi', 'BareFallbackBean'),
          workspaceDir,
          spiMap
        ))
      ).toBe('function');

      await expect(
        defaultLoader.loadBeanConstructor(createBeanNodeStub('pkg://@acme/empty-spi', 'Missing'), workspaceDir, spiMap)
      ).rejects.toThrow(/Could not resolve runtime module entry for package '@acme\/empty-spi'/);

      await expect(
        defaultLoader.loadBeanConstructor(
          createBeanNodeStub('pkg://@acme/unregistered-spi', 'Missing'),
          workspaceDir,
          spiMap
        )
      ).rejects.toThrow(/Could not resolve runtime module entry for package '@acme\/unregistered-spi'/);
    });
  });
});
