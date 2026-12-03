/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import path from 'node:path';
import { CdiDeploymentError, Lazy } from '@sateen/cdi';
import {
  AsyncContractInspector,
  formatNonAsyncMembersReason,
  type ParsedInterfaceInfo,
  type ParsedSourceFile,
  TsAstSourceParser,
  TypeCheckerFallbackResolver,
  WorkspaceModuleResolver
} from '@sateen/cdi/codegen';
import initSateenPlugin, {
  AngularConsumerAnalyzer,
  CDI_CODE_FIX_NAMES,
  CDI_DIAGNOSTIC_CODES,
  CdiIdeDiagnosticsSession,
  type CdiIdeFileEntry,
  type CdiIdeWorkspaceSnapshot
} from '@sateen/cdi/ts-plugin';
import { CdiGraphQueryService } from '@sateen/mcp';
import ts from 'typescript';
import { afterEach, describe, expect, it } from 'vitest';
import { TempCdiWorkspace } from './tck-fixture-helper';

class SnapshotHarness implements CdiIdeWorkspaceSnapshot {
  private readonly files = new Map<string, string>();
  private rev = 0;

  public constructor(private readonly rootDir: string) {}

  public get versionKey(): string {
    return `edge-rev:${this.rev}`;
  }

  public setFile(relPath: string, sourceText: string): string {
    const absPath = path.join(this.rootDir, relPath);
    fs.mkdirSync(path.dirname(absPath), { recursive: true });
    fs.writeFileSync(absPath, sourceText, 'utf8');
    this.files.set(absPath, sourceText);
    this.rev += 1;
    return absPath;
  }

  public getFile(canonicalPath: string): CdiIdeFileEntry | undefined {
    const text = this.files.get(canonicalPath);
    return text !== undefined ? { canonicalPath, sourceText: text, isDeclarationFile: false } : undefined;
  }

  public listOpenFiles(): readonly CdiIdeFileEntry[] {
    return [...this.files.entries()].map(([canonicalPath, sourceText]) => ({
      canonicalPath,
      sourceText,
      isDeclarationFile: false
    }));
  }
}

describe('Lazy Proxy Contract Inspector, Compiler Edge Paths, and IDE/MCP Semantic Fallbacks', () => {
  const workspaces: TempCdiWorkspace[] = [];

  const createWorkspace = (): TempCdiWorkspace => {
    const ws = new TempCdiWorkspace('tck-lazy-edges-');
    workspaces.push(ws);
    return ws;
  };

  afterEach(() => {
    while (workspaces.length > 0) {
      workspaces.pop()?.cleanup();
    }
  });

  it('supports runtime legacy @Lazy() parameter decorator no-op, rejects Provider<Lazy<T>>, tracks decorated @Dependent lazy proxies, and preserves @ContainerRoot sync roots', async () => {
    // 1. Legacy parameter decorator invocation (typeof third === 'number') does not mutate metadata
    class LegacyHost {}
    (Lazy() as unknown as (target: object, key: undefined, index: number) => void)(LegacyHost, undefined, 0);

    // 2. Rejects Provider<Lazy<T>>
    const badWs = createWorkspace();
    badWs.writeFile(
      'src/bad-provider-lazy.ts',
      `import { type Lazy, type Provider, Singleton } from '@sateen/cdi';
export interface AsyncMailer { send(to: string): Promise<void>; }
@Singleton()
export class SmtpMailer implements AsyncMailer {
  public async send(_to: string): Promise<void> {}
}
@Singleton()
export class InvalidConsumer {
  public constructor(public readonly mailer: Provider<Lazy<AsyncMailer>>) {}
}
`
    );
    let caught: unknown;
    try {
      badWs.generate();
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(CdiDeploymentError);
    expect((caught as CdiDeploymentError).code).toBe('EAGER_DEPENDENCY_ON_LAZY_BEAN');
    expect((caught as CdiDeploymentError).message).toContain('cannot be combined with Lazy<');

    // 3. Decorated @Lazy() @Dependent() with @PreDestroy(), token-only @Lazy() inject(Contract), @ContainerRoot() + Lazy<T>, and type alias Lazy<T> in typechecker mode
    const ws = createWorkspace();
    ws.writeFile(
      'src/domain.ts',
      `import {
  ContainerRoot,
  Decorator,
  type Delegate,
  defineContract,
  Dependent,
  inject,
  Lazy,
  PreDestroy,
  Singleton
} from '@sateen/cdi';

export const teardownLog: string[] = [];

export interface AsyncTicketIssuer {
  issue(code: string): Promise<string>;
}

export interface AsyncRootHealth {
  ping(): Promise<string>;
}

export const TicketContract = defineContract<AsyncTicketIssuer>('AsyncTicketIssuer');

export type AliasedLazyTicket = Lazy<AsyncTicketIssuer>;

@Lazy()
@Dependent()
export class DependentTicketIssuer implements AsyncTicketIssuer {
  public async issue(code: string): Promise<string> {
    return \`ticket:\${code}\`;
  }

  @PreDestroy()
  public async release(): Promise<void> {
    teardownLog.push('dependent-ticket:destroyed');
  }
}

@Decorator()
export class PrefixTicketDecorator implements AsyncTicketIssuer {
  public constructor(private readonly inner: Delegate<AsyncTicketIssuer>) {}

  public async issue(code: string): Promise<string> {
    return \`DEC(\${await this.inner.issue(code)})\`;
  }
}

@ContainerRoot()
@Singleton()
export class RootHealthService implements AsyncRootHealth {
  public async ping(): Promise<string> {
    return 'healthy';
  }
}

@Singleton()
export class EdgeConsumer {
  @Lazy()
  public readonly byToken = inject(TicketContract);

  public constructor(
    public readonly aliasedTicket: AliasedLazyTicket,
    public readonly lazyRoot: Lazy<AsyncRootHealth>
  ) {}
}
`
    );

    const { result, mod } = await ws.generateAndImport<{
      createAppScope: () => {
        init(): Promise<void>;
        dispose(): Promise<void>;
      };
      resolveEdgeConsumer: (scope: unknown) => {
        byToken: { issue(code: string): Promise<string> };
        aliasedTicket: { issue(code: string): Promise<string> };
        lazyRoot: { ping(): Promise<string> };
      };
    }>();

    expect(result.code).toContain('trackDependentInstanceAsync');
    expect(result.code).toContain('resolveRootHealthService(');
    ws.assertTypechecksCleanly();

    const scope = mod.createAppScope();
    await scope.init();
    const consumer = mod.resolveEdgeConsumer(scope);
    expect(await consumer.byToken.issue('A1')).toBe('DEC(ticket:A1)');
    expect(await consumer.aliasedTicket.issue('B2')).toBe('DEC(ticket:B2)');
    expect(await consumer.lazyRoot.ping()).toBe('healthy');
    await scope.dispose();

    const domainMod = (await import(path.join(ws.rootDir, 'src/domain.ts'))) as { teardownLog: string[] };
    expect(domainMod.teardownLog).toEqual(['dependent-ticket:destroyed', 'dependent-ticket:destroyed']);

    // 4. Explicit typeResolution: 'typechecker' unwrapping type alias wrapping Lazy<T> on ctor AND @Inject() members
    const tcWs = createWorkspace();
    tcWs.writeFile(
      'src/tc-lazy-alias.ts',
      `import { Inject, Lazy, Singleton } from '@sateen/cdi';
export interface AsyncInvoiceApi {
  emit(id: string): Promise<string>;
}
export type LazyInvoiceAlias = Lazy<AsyncInvoiceApi>;
export type PlainInvoiceAlias = AsyncInvoiceApi;
@Singleton()
export class InvoiceApiImpl implements AsyncInvoiceApi {
  public async emit(id: string): Promise<string> {
    return \`inv:\${id}\`;
  }
}
@Singleton()
export class AliasConsumer {
  @Inject()
  public readonly memberAliasedLazy!: LazyInvoiceAlias;

  @Inject()
  @Lazy()
  public readonly memberDecoratedLazy!: PlainInvoiceAlias;

  public constructor(public readonly api: LazyInvoiceAlias) {}
}
`
    );
    const tcGen = tcWs.generate({ typeResolution: 'typechecker', output: 'src/cdi-container.gen.ts' });
    expect(tcGen.code).toContain('createLazyBeanProxy');
    tcWs.assertTypechecksCleanly();
  });

  it('exercises ContractSurfaceExtractor and AsyncContractInspector AST and TypeChecker edge branches thoroughly', () => {
    const ws = createWorkspace();
    const surfacesPath = ws.writeFile(
      'src/surfaces.ts',
      `export class CustomPromise<T> extends Promise<T> {}

export interface RichInterface {
  readonly asyncFnProp: () => Promise<string>;
  readonly syncFnProp: () => string;
  readonly dataProp: number;
  get getterProp(): string;
  set setterProp(v: string);
  [key: string]: unknown;
  (): Promise<string>;
  new (): object;
  'lit-method'(): (Promise<string>);
  123(): Promise<number>;
  [Symbol.iterator](): Promise<void>;
  unionAsync(): Promise<string> | Promise<number>;
  unionMixed(): Promise<string> | string;
  unionUnresolved(): Promise<string> | CustomPromise<string>;
  noReturnAnnotation();
  overloaded(a: string): Promise<string>;
  overloaded(a: number): string;
}

export interface PureUnionAsync {
  fetch(): (Promise<string> | Promise<number>);
}

export interface ExternalExtendingInterface extends PromiseLike<string> {
  run(): Promise<string>;
}

export interface CyclicInterface extends CyclicInterface {
  run(): Promise<string>;
}

export interface CyclicPromise extends CyclicPromise {}

export type CyclicReturnContract = {
  ping(): CyclicPromise;
};

export type MappedRecordContract = Record<'run', () => Promise<string>>;

export type IntersectionReturn = { readonly id: string } & { readonly ok: true };
export type AliasReturnContract = {
  check(): IntersectionReturn;
};

export namespace BillingNs {
  export interface AsyncBillingApi {
    bill(id: string): Promise<string>;
  }
  export type AliasedBillingApi = Pick<AsyncBillingApi, 'bill'>;
}

export abstract class BaseWithProp {
  public constructor(
    public readonly pubParam: string,
    private readonly privParam: string,
    protected readonly protParam: string
  ) {
    void this.privParam;
    void this.protParam;
  }
  public abstract missingReturn();
  public async run(): Promise<string> {
    return this.pubParam;
  }
}

export class DerivedSurfaceClass extends BaseWithProp {
  static staticVal = 1;
  private privField = 2;
  protected protField = 3;
  #hashPrivate = 4;
  [key: string]: unknown;

  public constructor(
    public override readonly pubParam: string,
    readonly implicitPub: number
  ) {
    super(pubParam, 'a', 'b');
    void this.privField;
    void this.protField;
    void this.#hashPrivate;
    void this.implicitPub;
  }

  public get label(): string {
    return this.pubParam;
  }

  public set label(_v: string) {}

  public async then(): Promise<string> {
    return 'thenable';
  }

  public override async missingReturn(): Promise<void> {}

  public inferredMethod() {
    return Promise.resolve('ok');
  }
}

export class ExternalBaseClass extends Error {
  public async inspectErr(): Promise<string> {
    return this.message;
  }
}

export class PureTypeCheckerClass {
  #secret = 1;
  public async work(): Promise<string> {
    return String(this.#secret);
  }
}

export class ConsumerSites {
  public readonly fieldSite!: (Lazy<BillingNs.AsyncBillingApi> | undefined);
  public readonly callSite = injectCall<PureUnionAsync>();
  public readonly multiUnionSite!: string | number;
  public constructor(
    public readonly paramSite: Named<Qualified<Any<Default<PureUnionAsync>>, { readonly tier: 'gold' }>, 'eu'>
  ) {}
}

declare function injectCall<T>(): T;
type Lazy<T> = T;
type Named<T, _K extends string> = T;
type Qualified<T, _S> = T;
type Any<T> = T;
type Default<T> = T;
`
    );

    const parser = new TsAstSourceParser();
    const parsed = parser.parseFile(surfacesPath, fs.readFileSync(surfacesPath, 'utf8'));
    const resolver = new WorkspaceModuleResolver(ws.rootDir, parser);
    expect(resolver.getParsedFile(surfacesPath)).toBeDefined();

    // 1. AST fast path without Program
    const astOnlyInspector = new AsyncContractInspector(resolver);
    expect(astOnlyInspector.inspectContract({ kind: 'primitive', name: 'string' })).toEqual({
      proxyable: false,
      asyncMethods: [],
      nonAsyncMembers: []
    });
    expect(astOnlyInspector.inspectContract({ kind: 'symbol', symbolId: 'external#Unknown', typeArgs: [] })).toEqual({
      proxyable: false,
      asyncMethods: [],
      nonAsyncMembers: []
    });
    expect(
      astOnlyInspector.inspectContract({ kind: 'symbol', symbolId: `${surfacesPath}#RichInterface`, typeArgs: [] })
        .proxyable
    ).toBe(false);
    expect(
      astOnlyInspector.inspectContract({ kind: 'symbol', symbolId: `${surfacesPath}#PureUnionAsync`, typeArgs: [] })
    ).toEqual({ proxyable: true, asyncMethods: ['fetch'], nonAsyncMembers: [] });
    expect(
      astOnlyInspector.inspectContract({
        kind: 'symbol',
        symbolId: `${surfacesPath}#ExternalExtendingInterface`,
        typeArgs: []
      }).proxyable
    ).toBe(false);
    expect(
      astOnlyInspector.inspectContract({ kind: 'symbol', symbolId: `${surfacesPath}#ExternalBaseClass`, typeArgs: [] })
        .proxyable
    ).toBe(false);
    expect(
      astOnlyInspector.inspectContract({
        kind: 'symbol',
        symbolId: `${surfacesPath}#DerivedSurfaceClass`,
        typeArgs: []
      }).proxyable
    ).toBe(false);
    expect(
      astOnlyInspector.inspectContract({ kind: 'symbol', symbolId: `${surfacesPath}#MissingSymbol`, typeArgs: [] })
        .proxyable
    ).toBe(false);
    expect(formatNonAsyncMembersReason({ proxyable: false, asyncMethods: [], nonAsyncMembers: [] })).toContain(
      'no public async'
    );

    // Unparsed file & missing surfaceSummary branches
    const stubIface: ParsedInterfaceInfo = {
      name: 'StubIface',
      typeParameters: [],
      supertypes: [],
      containerRoots: []
    };
    const emptyParsed: ParsedSourceFile = {
      ...parsed,
      interfaces: new Map([['StubIface', stubIface]]),
      classes: parsed.classes.map(c => ({ ...c, surfaceSummary: undefined }))
    };
    const stubResolver = {
      resolveSymbol: (_from: string, name: string) => name,
      getParsedFile: (fp: string) => (fp === surfacesPath ? emptyParsed : undefined)
    };
    const stubInspector = new AsyncContractInspector(stubResolver);
    expect(
      stubInspector.inspectContract({ kind: 'symbol', symbolId: `${surfacesPath}#StubIface`, typeArgs: [] }).proxyable
    ).toBe(false);
    expect(
      stubInspector.inspectContract({ kind: 'symbol', symbolId: `${surfacesPath}#PureTypeCheckerClass`, typeArgs: [] })
        .proxyable
    ).toBe(false);
    expect(
      stubInspector.inspectContract({ kind: 'symbol', symbolId: '/nonexistent/file.ts#Foo', typeArgs: [] }).proxyable
    ).toBe(false);

    // 2. TypeChecker fallback paths (namespace decl, missing decl, missing sf, non-symbol expr, injection-site offsets, cyclic & union PromiseLike)
    const program = ts.createProgram([surfacesPath], {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ESNext,
      strict: true
    });
    const tcInspector = new AsyncContractInspector(resolver, { getProgram: () => program, tsModule: ts });

    expect(tcInspector.inspectContract({ kind: 'primitive', name: 'string' }).proxyable).toBe(false);
    expect(
      tcInspector.inspectContract({
        kind: 'symbol',
        symbolId: `${path.join(ws.rootDir, 'src/not-in-program.ts')}#Missing`,
        typeArgs: []
      }).proxyable
    ).toBe(false);
    expect(
      tcInspector.inspectContract({ kind: 'symbol', symbolId: `${surfacesPath}#DoesNotExist`, typeArgs: [] }).proxyable
    ).toBe(false);
    expect(
      tcInspector.inspectContract({
        kind: 'symbol',
        symbolId: `${surfacesPath}#BillingNs.AliasedBillingApi`,
        typeArgs: []
      })
    ).toEqual({ proxyable: true, asyncMethods: ['bill'], nonAsyncMembers: [] });
    expect(
      tcInspector.inspectContract({
        kind: 'symbol',
        symbolId: `${surfacesPath}#BillingNs.MissingLeaf`,
        typeArgs: []
      }).proxyable
    ).toBe(false);
    expect(
      tcInspector.inspectContract({
        kind: 'symbol',
        symbolId: `${surfacesPath}#CyclicReturnContract`,
        typeArgs: []
      }).proxyable
    ).toBe(false);
    expect(
      tcInspector.inspectContract({
        kind: 'symbol',
        symbolId: `${surfacesPath}#MappedRecordContract`,
        typeArgs: []
      })
    ).toEqual({ proxyable: true, asyncMethods: ['run'], nonAsyncMembers: [] });
    expect(
      tcInspector.inspectContract({
        kind: 'symbol',
        symbolId: `${surfacesPath}#AliasReturnContract`,
        typeArgs: []
      }).proxyable
    ).toBe(false);
    expect(
      tcInspector.inspectContract({ kind: 'symbol', symbolId: `${surfacesPath}#PureTypeCheckerClass`, typeArgs: [] })
    ).toEqual({ proxyable: true, asyncMethods: ['work'], nonAsyncMembers: [] });
    expect(
      tcInspector.inspectContract({ kind: 'symbol', symbolId: `${surfacesPath}#CyclicInterface`, typeArgs: [] })
    ).toEqual({ proxyable: true, asyncMethods: ['run'], nonAsyncMembers: [] });

    // Injection-site offset inspection (fieldSite, callSite, multiUnionSite, paramSite, missing file, and non-matching offset)
    const sf = program.getSourceFile(surfacesPath) as ts.SourceFile;
    const fieldOffset = sf.text.indexOf('public readonly fieldSite!');
    const callOffset = sf.text.indexOf('injectCall<PureUnionAsync>()');
    const multiUnionOffset = sf.text.indexOf('public readonly multiUnionSite!');
    const paramOffset = sf.text.indexOf('public readonly paramSite:');
    expect(
      tcInspector.inspectContract(
        { kind: 'symbol', symbolId: `${surfacesPath}#MissingSymbol`, typeArgs: [] },
        { referenceFilePath: surfacesPath, referenceOffset: fieldOffset }
      )
    ).toEqual({ proxyable: true, asyncMethods: ['bill'], nonAsyncMembers: [] });
    expect(
      tcInspector.inspectContract(
        { kind: 'symbol', symbolId: `${surfacesPath}#MissingSymbol`, typeArgs: [] },
        { referenceFilePath: surfacesPath, referenceOffset: callOffset }
      )
    ).toEqual({ proxyable: true, asyncMethods: ['fetch'], nonAsyncMembers: [] });
    expect(
      tcInspector.inspectContract(
        { kind: 'symbol', symbolId: `${surfacesPath}#MissingSymbol`, typeArgs: [] },
        { referenceFilePath: surfacesPath, referenceOffset: multiUnionOffset }
      ).proxyable
    ).toBe(false);
    expect(
      tcInspector.inspectContract(
        { kind: 'symbol', symbolId: `${surfacesPath}#MissingSymbol`, typeArgs: [] },
        { referenceFilePath: surfacesPath, referenceOffset: paramOffset }
      )
    ).toEqual({ proxyable: true, asyncMethods: ['fetch'], nonAsyncMembers: [] });
    expect(
      tcInspector.inspectContract(
        { kind: 'symbol', symbolId: `${surfacesPath}#MissingSymbol`, typeArgs: [] },
        { referenceFilePath: path.join(ws.rootDir, 'src/no-such-file.ts'), referenceOffset: 0 }
      ).proxyable
    ).toBe(false);
    expect(
      tcInspector.inspectContract(
        { kind: 'symbol', symbolId: `${surfacesPath}#MissingSymbol`, typeArgs: [] },
        { referenceFilePath: surfacesPath, referenceOffset: 0 }
      ).proxyable
    ).toBe(false);

    // Direct TypeChecker inspectTsType on DerivedSurfaceClass (covers #private, getter, setter, then, param prop, non-callable, etc.)
    const checker = program.getTypeChecker();
    let derivedType: ts.Type | undefined;
    let richType: ts.Type | undefined;
    sf.forEachChild(node => {
      if (ts.isClassDeclaration(node) && node.name?.text === 'DerivedSurfaceClass') {
        derivedType = checker.getTypeAtLocation(node);
      }
      if (ts.isInterfaceDeclaration(node) && node.name.text === 'RichInterface') {
        richType = checker.getTypeAtLocation(node);
      }
    });
    expect(tcInspector.inspectTsType(derivedType as ts.Type, checker).proxyable).toBe(false);
    expect(tcInspector.inspectTsType(richType as ts.Type, checker).proxyable).toBe(false);

    // TypeCheckerFallbackResolver.getOrCreateProgram([]) returns undefined when empty and reuses existingProgram when provided
    const tcResolver = new TypeCheckerFallbackResolver();
    expect(tcResolver.getOrCreateProgram([], { rootDir: ws.rootDir })).toBeUndefined();
    expect(tcResolver.getOrCreateProgram([], { rootDir: ws.rootDir, existingProgram: program })).toBe(program);

    // AngularConsumerAnalyzer.analyzeGraphConsumers skips source files absent from parsedByCanonicalPath
    const analyzer = new AngularConsumerAnalyzer(ts);
    const diagMap = new Map<string, ts.Diagnostic[]>();
    analyzer.analyzeGraphConsumers({
      sourceFileByCanonicalPath: new Map([[surfacesPath, sf]]),
      parsedByCanonicalPath: new Map(),
      resolver,
      graph: {
        beans: new Map(),
        topologicalOrder: [],
        externals: [],
        exposedInterfaces: [],
        exposedContractSpecializations: [],
        exposedAbstractClasses: [],
        exposedGenericInterfaces: [],
        assistFactories: [],
        startupTasks: [],
        entrypoints: [],
        proxiedScopes: new Set(),
        scopeParents: new Map(),
        customScopes: new Set(),
        referencedWorkspaceTypeImports: []
      } as unknown as Parameters<AngularConsumerAnalyzer['analyzeGraphConsumers']>[0]['graph'],
      activeFiles: [],
      angularTransformEnabled: true,
      diagnosticCodes: CDI_DIAGNOSTIC_CODES,
      diagnosticsByFile: diagMap
    });
    expect(diagMap.size).toBe(0);
  });

  it('covers IDE session, TestDeployment analyzer, Angular ts-plugin, and MCP TypeChecker fallback branches for inferred async lazy contracts', () => {
    const ws = createWorkspace();
    const realRoot = fs.realpathSync(ws.rootDir);
    const snapshot = new SnapshotHarness(realRoot);
    const session = new CdiIdeDiagnosticsSession(realRoot, { tsModule: ts });

    const containerTypesPath = path.resolve(import.meta.dirname, '../../packages/cdi/src/index.ts');
    const ngCorePath = ws.writeFile(
      'ambient-types/angular-core.d.ts',
      `export declare function Component(meta?: Record<string, unknown>): ClassDecorator;
export declare function Inject(token: unknown): ParameterDecorator & PropertyDecorator;
export declare function inject<T>(token?: unknown, options?: Record<string, unknown>): T;
`
    );
    const pluginNgPath = ws.writeFile(
      'ambient-types/plugin-angular.d.ts',
      `export declare function injectLazy<T>(token?: unknown): Promise<T>;
export declare function injectLazySignal<T>(token?: unknown): () => T | undefined;
`
    );
    ws.writeFile(
      'tsconfig.json',
      JSON.stringify({
        compilerOptions: {
          target: 'ES2022',
          module: 'ESNext',
          moduleResolution: 'Bundler',
          experimentalDecorators: true,
          strict: true,
          skipLibCheck: true,
          baseUrl: '.',
          paths: {
            '@sateen/cdi': [containerTypesPath],
            '@angular/core': [ngCorePath],
            '@sateen/plugin-angular': [pluginNgPath]
          }
        },
        include: ['src']
      })
    );

    const domainPath = snapshot.setFile(
      'src/domain.ts',
      `import { defineContract, Lazy, Singleton } from '@sateen/cdi';

export type OrderItem = { readonly sku: string };

export interface GenericAsyncRepo<EntityType> {
  findAll(): Promise<readonly EntityType[]>;
}

export interface SyncExporter {
  exportNow(): string;
}

export const UntypedSyncContract = defineContract('SyncExporter');
export const AmbiguousSyncContract = defineContract<SyncExporter>('SyncExporter');
export const ParameterizedAsyncRepoContract = defineContract<GenericAsyncRepo<OrderItem>>('GenericAsyncRepo');

@Singleton()
export class GenericRepoImpl<EntityType> implements GenericAsyncRepo<EntityType> {
  public async findAll(): Promise<readonly EntityType[]> {
    return [];
  }
}

@Lazy()
@Singleton()
export class InferredAsyncPricing {
  public quote(sku: string) {
    return Promise.resolve(sku.length);
  }
}

@Lazy()
@Singleton()
export class AmbiguousExporterA implements SyncExporter {
  public exportNow(): string { return 'a'; }
}

@Lazy()
@Singleton()
export class AmbiguousExporterB implements SyncExporter {
  public exportNow(): string { return 'b'; }
}

@Singleton()
export class PricingFacade {
  public constructor(public readonly pricing: InferredAsyncPricing) {}
}
`
    );

    // 1. IDE session resolves InferredAsyncPricing via resolveTypeProgram without error, and TestDeployment analyzer invokes its resolveTypeProgram
    const specPath = snapshot.setFile(
      'src/pricing.spec.ts',
      `import { TestDeployment } from '@sateen/test-harness';
import { InferredAsyncPricing, PricingFacade } from './domain';

async function check(): Promise<void> {
  await using dep = await TestDeployment.create().addClasses(InferredAsyncPricing, PricingFacade).boot();
  dep.get(PricingFacade);
}
void check;
`
    );
    expect(session.getDiagnostics(snapshot, domainPath)).toEqual([]);
    expect(session.getDiagnostics(snapshot, specPath)).toEqual([]);

    // 2. MCP CdiGraphQueryService resolves InferredAsyncPricing via buildProjectGraphInMemory's resolveTypeProgram
    const mcpManifest = new CdiGraphQueryService(realRoot).getManifest(true);
    expect(mcpManifest.beans.find(b => b.name === 'InferredAsyncPricing')?.requiresDynamicImport).toBe(true);

    // 3. Angular ts-plugin edge cases:
    // - inject<Lazy<GenericAsyncRepo<OrderItem>>>() specialization
    // - already-imported injectLazy on inject<Lazy<...>>() (importChange === undefined)
    // - existing value import from '@sateen/cdi' receiving ', type AsyncProvider'
    // - @Component + @Singleton() dual-decorated class, ambiguous @Inject(Contract), untyped ctor param, bare non-call param decorator, complex @(getDec()) decorator, non-symbol primitive param, external type param, UntypedSyncContract
    const ngEdgePath = snapshot.setFile(
      'src/ng-edges.component.ts',
      `import { Component, Inject as NgInject, inject } from '@angular/core';
import { Inject, type Lazy, Singleton } from '@sateen/cdi';
import { injectLazy } from '@sateen/plugin-angular';
import {
  AmbiguousExporterA,
  AmbiguousSyncContract,
  type GenericAsyncRepo,
  type OrderItem,
  ParameterizedAsyncRepoContract,
  type SyncExporter,
  UntypedSyncContract
} from './domain';

function BareDec(_t: object, _k: unknown, _i: number): void {}
function makeDec() { return BareDec; }

@Component({ selector: 'app-dual', template: '' })
@Singleton()
export class DualDecoratedComponent {
  @Inject()
  public readonly repo!: GenericAsyncRepo<OrderItem>;
}

@Component({ selector: 'app-ng-edges', template: '' })
export class NgEdgesComponent {
  public readonly keepRef = injectLazy;
  public readonly lazyGeneric = inject<Lazy<GenericAsyncRepo<OrderItem>>>();
  public readonly badLazyWithPreImported = inject<Lazy<AmbiguousExporterA>>();
  public readonly badDirectWithValueCdiImport = inject(AmbiguousExporterA);

  public constructor(
    untyped = 1,
    @BareDec @(makeDec()) private readonly prim: string,
    @NgInject(AmbiguousSyncContract) private readonly ambiguous: SyncExporter,
    @NgInject(UntypedSyncContract) private readonly untypedContract: SyncExporter,
    @NgInject(ParameterizedAsyncRepoContract) private readonly paramRepo: GenericAsyncRepo<OrderItem>,
    private readonly extErr: Error
  ) {
    void untyped;
    void this.prim;
    void this.ambiguous;
    void this.untypedContract;
    void this.paramRepo;
    void this.extErr;
  }
}
`
    );

    const buffers = new Map<string, string>([
      [domainPath, snapshot.getFile(domainPath)?.sourceText ?? ''],
      [ngEdgePath, snapshot.getFile(ngEdgePath)?.sourceText ?? '']
    ]);
    const host: ts.LanguageServiceHost = {
      getScriptFileNames: () => [...buffers.keys()],
      getScriptVersion: () => '1',
      getScriptSnapshot: fileName => {
        const resolved = path.resolve(fileName);
        const content =
          buffers.get(resolved) ?? (fs.existsSync(resolved) ? fs.readFileSync(resolved, 'utf8') : undefined);
        return content !== undefined ? ts.ScriptSnapshot.fromString(content) : undefined;
      },
      getCurrentDirectory: () => realRoot,
      getCompilationSettings: () => ({
        target: ts.ScriptTarget.ES2022,
        module: ts.ModuleKind.ESNext,
        moduleResolution: ts.ModuleResolutionKind.Bundler,
        experimentalDecorators: true,
        strict: true,
        skipLibCheck: true,
        baseUrl: realRoot,
        paths: {
          '@sateen/cdi': [containerTypesPath],
          '@angular/core': [ngCorePath],
          '@sateen/plugin-angular': [pluginNgPath]
        }
      }),
      getDefaultLibFileName: opts => ts.getDefaultLibFilePath(opts),
      fileExists: fileName => buffers.has(path.resolve(fileName)) || ts.sys.fileExists(fileName),
      readFile: fileName => buffers.get(path.resolve(fileName)) ?? ts.sys.readFile(fileName),
      readDirectory: ts.sys.readDirectory,
      directoryExists: ts.sys.directoryExists,
      getDirectories: ts.sys.getDirectories
    };
    const ls = initSateenPlugin({ typescript: ts }).create({
      languageService: ts.createLanguageService(host, ts.createDocumentRegistry()),
      languageServiceHost: host,
      project: { getCurrentDirectory: () => realRoot },
      config: { angularTransformEnabled: true }
    } as unknown as ts.server.PluginCreateInfo);

    const ngDiags = ls.getSemanticDiagnostics(ngEdgePath).filter(d => d.source === '@sateen');
    const lazyDiags = ngDiags.filter(d => d.code === CDI_DIAGNOSTIC_CODES.LAZY_SYNC_INJECTION);
    expect(lazyDiags).toHaveLength(2);

    // Fix on badLazyWithPreImported (injectLazy already imported -> importChange === undefined!)
    const preImportedFixes = ls.getCodeFixesAtPosition(
      ngEdgePath,
      lazyDiags[0].start ?? 0,
      (lazyDiags[0].start ?? 0) + (lazyDiags[0].length ?? 0),
      [CDI_DIAGNOSTIC_CODES.LAZY_SYNC_INJECTION],
      {},
      {}
    );
    expect(preImportedFixes.map(f => f.fixName)).toEqual([
      CDI_CODE_FIX_NAMES.REPLACE_WITH_INJECT_ASYNC_PROVIDER,
      CDI_CODE_FIX_NAMES.REPLACE_WITH_INJECT_LAZY,
      CDI_CODE_FIX_NAMES.REPLACE_WITH_INJECT_LAZY_SIGNAL
    ]);
    // Pre-imported injectLazy fix has only 1 text change (no import insertion needed)
    expect(preImportedFixes[1].changes[0].textChanges).toHaveLength(1);
    // AsyncProvider fix appends ', type AsyncProvider' to value import from '@sateen/cdi'
    expect(preImportedFixes[0].changes[0].textChanges.some(tc => tc.newText === ', type AsyncProvider')).toBe(true);
  });
});
