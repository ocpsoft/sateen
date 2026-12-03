/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import { CdiDeploymentError, CdiSecurityError, defineScope, Named, Scoped } from '@sateen/cdi';
import { assertSafePropertyKey, normalizeRootPath, resolveWithinBoundary } from '@sateen/cdi/codegen';
import { afterEach, describe, expect, it } from 'vitest';
import { TempCdiWorkspace } from './tck-fixture-helper';

describe('CDI Deployment Validation Diagnostics and Security Boundaries', () => {
  const workspaces: TempCdiWorkspace[] = [];

  const createWorkspace = (): TempCdiWorkspace => {
    const ws = new TempCdiWorkspace('tck-validation-');
    workspaces.push(ws);
    return ws;
  };

  afterEach(() => {
    while (workspaces.length > 0) {
      workspaces.pop()?.cleanup();
    }
  });

  const expectDeploymentCode = (fn: () => unknown, expectedCode: string): void => {
    let caught: unknown;
    try {
      fn();
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(CdiDeploymentError);
    expect((caught as CdiDeploymentError).code).toBe(expectedCode);
  };

  describe('compile-time bean graph validation error codes', () => {
    it('emits MISSING_BINDING when an interface, qualified bean, or interceptor cannot be satisfied', () => {
      const ws = createWorkspace();
      ws.writeFile(
        'src/missing.ts',
        `
        import { type Named, Singleton } from '@sateen/cdi';
        export interface PaymentPort { charge(): void; }
        @Singleton()
        export class Checkout {
          public constructor(private readonly port: Named<PaymentPort, 'stripe'>) {}
        }
      `
      );
      expectDeploymentCode(() => ws.generate(), 'MISSING_BINDING');

      const ws2 = createWorkspace();
      ws2.writeFile(
        'src/missing-int.ts',
        `
        import { Singleton, UseInterceptor } from '@sateen/cdi';
        import { MissingInterceptor } from './nonexistent';
        @Singleton()
        export class Target {
          @UseInterceptor(MissingInterceptor)
          public run(): void {}
        }
      `
      );
      expectDeploymentCode(() => ws2.generate(), 'MISSING_BINDING');

      const ws3 = createWorkspace();
      ws3.writeFile(
        'src/missing-bound-int.ts',
        `
        import { bindInterceptor, Singleton } from '@sateen/cdi';
        import { AbsentInterceptor } from './absent';
        export const CustomInt = bindInterceptor(AbsentInterceptor);
        @Singleton()
        export class TargetTwo {
          @CustomInt()
          public run(): void {}
        }
      `
      );
      expectDeploymentCode(() => ws3.generate(), 'MISSING_BINDING');
    });

    it('emits AMBIGUOUS_BINDING when multiple beans, alternatives, or externals match without disambiguation', () => {
      const wsBeans = createWorkspace();
      wsBeans.writeFile(
        'src/ambiguous-beans.ts',
        `
        import { Singleton } from '@sateen/cdi';
        export interface Mailer { send(): void; }
        @Singleton() export class SmtpMailer implements Mailer { public send(): void {} }
        @Singleton() export class SesMailer implements Mailer { public send(): void {} }
        @Singleton() export class Consumer { public constructor(public readonly m: Mailer) {} }
      `
      );
      expectDeploymentCode(() => wsBeans.generate(), 'AMBIGUOUS_BINDING');

      const wsExternals = createWorkspace();
      wsExternals.writeFile(
        'src/ambiguous-ext.ts',
        `
        import { type CdiExternals, Singleton } from '@sateen/cdi';
        export interface ExtConfig extends CdiExternals {
          readonly primaryUrl: string;
          readonly secondaryUrl: string;
        }
        @Singleton()
        export class UrlConsumer {
          public constructor(public readonly url: string) {}
        }
      `
      );
      expectDeploymentCode(() => wsExternals.generate(), 'AMBIGUOUS_BINDING');
    });

    it('emits CIRCULAR_DEPENDENCY when eager constructor dependencies form a cycle', () => {
      const ws = createWorkspace();
      ws.writeFile(
        'src/cycle.ts',
        `
        import { Singleton } from '@sateen/cdi';
        @Singleton() export class CycleA { public constructor(public readonly b: CycleB) {} }
        @Singleton() export class CycleB { public constructor(public readonly c: CycleC) {} }
        @Singleton() export class CycleC { public constructor(public readonly a: CycleA) {} }
      `
      );
      expectDeploymentCode(() => ws.generate(), 'CIRCULAR_DEPENDENCY');
    });

    it('emits CAPTIVE_DEPENDENCY on both direct and transitive (@Dependent-bridged) narrower scope injection into @Singleton', () => {
      const wsDirect = createWorkspace();
      wsDirect.writeFile(
        'src/captive-direct.ts',
        `
        import { Scoped, Singleton } from '@sateen/cdi';
        @Scoped('request') export class ReqAuth {}
        @Singleton() export class BadSingleton { public constructor(public readonly auth: ReqAuth) {} }
      `
      );
      expectDeploymentCode(() => wsDirect.generate(), 'CAPTIVE_DEPENDENCY');

      const wsTransitive = createWorkspace();
      wsTransitive.writeFile(
        'src/captive-transitive.ts',
        `
        import { Dependent, Scoped, Singleton } from '@sateen/cdi';
        @Scoped('request') export class ReqSession {}
        @Dependent() export class DependentBridge { public constructor(public readonly s: ReqSession) {} }
        @Singleton() export class RootService { public constructor(public readonly b: DependentBridge) {} }
      `
      );
      expectDeploymentCode(() => wsTransitive.generate(), 'CAPTIVE_DEPENDENCY');
    });

    it('emits DUPLICATE_QUALIFIER when two beans share the same @Named qualifier on the same contract without disambiguation', () => {
      const ws = createWorkspace();
      ws.writeFile(
        'src/dup-named.ts',
        `
        import { Named, Singleton } from '@sateen/cdi';
        export interface Queue { push(): void; }
        @Singleton() @Named('fast') export class FastQueueOne implements Queue { public push(): void {} }
        @Singleton() @Named('fast') export class FastQueueTwo implements Queue { public push(): void {} }
      `
      );
      expectDeploymentCode(() => ws.generate(), 'DUPLICATE_QUALIFIER');
    });

    it('emits INVALID_INTERCEPTOR_TARGET when an interceptor is placed on a private or #private method', () => {
      const wsPrivate = createWorkspace();
      wsPrivate.writeFile(
        'src/priv-intercept.ts',
        `
        import { type InvocationContext, type MethodInterceptor, Singleton, UseInterceptor } from '@sateen/cdi';
        @Singleton()
        export class LogInt implements MethodInterceptor {
          public intercept(ctx: InvocationContext): unknown { return ctx.proceed(); }
        }
        @Singleton()
        export class SecretBean {
          @UseInterceptor(LogInt)
          private hidden(): void {}
        }
      `
      );
      expectDeploymentCode(() => wsPrivate.generate(), 'INVALID_INTERCEPTOR_TARGET');

      const wsHashPrivate = createWorkspace();
      wsHashPrivate.writeFile(
        'src/hash-priv-intercept.ts',
        `
        import { type InvocationContext, type MethodInterceptor, Singleton, UseInterceptor } from '@sateen/cdi';
        @Singleton()
        export class LogInt implements MethodInterceptor {
          public intercept(ctx: InvocationContext): unknown { return ctx.proceed(); }
        }
        @Singleton()
        export class EcmaSecretBean {
          @UseInterceptor(LogInt)
          #ecmascriptHidden(): void {}
          public callIt(): void { this.#ecmascriptHidden(); }
        }
      `
      );
      expectDeploymentCode(() => wsHashPrivate.generate(), 'INVALID_INTERCEPTOR_TARGET');
    });

    it('emits INVALID_DECORATOR when @Decorator omits Delegate<T> or targets an unimplemented interface', () => {
      const ws = createWorkspace();
      ws.writeFile(
        'src/bad-decorator.ts',
        `
        import { Decorator } from '@sateen/cdi';
        export interface Storage { get(): string; }
        @Decorator()
        export class InvalidStorageDecorator implements Storage {
          public get(): string { return 'missing-delegate'; }
        }
      `
      );
      expectDeploymentCode(() => ws.generate(), 'INVALID_DECORATOR');
    });

    it('emits CONFIGURATION_ERROR when Scoped, defineScope, or Named receives an empty or whitespace string', () => {
      expectDeploymentCode(() => Scoped('   '), 'CONFIGURATION_ERROR');
      expectDeploymentCode(() => defineScope(''), 'CONFIGURATION_ERROR');
      expectDeploymentCode(() => Named('  '), 'CONFIGURATION_ERROR');
    });
  });

  describe('security path boundary and prototype-pollution guards', () => {
    it('rejects directory traversal paths and unsafe object keys with CdiSecurityError', () => {
      const ws = createWorkspace();
      const nonExistentPath = normalizeRootPath(`${ws.rootDir}/does-not-exist-yet`);
      expect(nonExistentPath.endsWith('does-not-exist-yet')).toBe(true);

      expect(() => resolveWithinBoundary(ws.rootDir, '../../etc/passwd')).toThrow(CdiSecurityError);
      expect(() => resolveWithinBoundary(ws.rootDir, `../${ws.rootDir.split('/').pop()}-evil/file.ts`)).toThrow(
        CdiSecurityError
      );

      for (const badKey of ['__proto__', 'constructor', 'prototype', 'invalid-key', '123bad']) {
        expect(() => assertSafePropertyKey(badKey)).toThrow(CdiSecurityError);
      }
      expect(() => assertSafePropertyKey('validIdentifier_1$')).not.toThrow();
    });
  });
});
