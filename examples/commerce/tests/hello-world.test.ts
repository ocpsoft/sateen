/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

import { Decorator, type Delegate, Dependent, defineContract, Inject, Priority, Singleton } from '@sateen/cdi';
import { TestDeployment } from '@sateen/test-harness';
import { describe, expect, it } from 'vitest';

/**
 * Behavioral contract for formatting a greeting message.
 */
interface Greeter {
  /**
   * Formats a greeting for `recipient`.
   */
  formatGreeting(recipient: string): string;
}

const GreeterContract = defineContract<Greeter>('Greeter');

@Dependent()
class SalutationProvider {
  public salutation(): string {
    return 'Hello';
  }
}

@Singleton()
class StandardGreeter implements Greeter {
  public constructor(private readonly salutations: SalutationProvider) {}

  public formatGreeting(recipient: string): string {
    return `${this.salutations.salutation()}, ${recipient}`;
  }
}

@Decorator()
@Priority(10)
class ExclamationGreeterDecorator implements Greeter {
  public constructor(private readonly delegate: Delegate<Greeter>) {}

  public formatGreeting(recipient: string): string {
    const formatted = `${this.delegate.formatGreeting(recipient)}!`;
    console.log(formatted);
    return formatted;
  }
}

@Singleton()
class WelcomeMessenger {
  @Inject()
  private readonly greeter!: Greeter;

  public constructor() {}

  public welcome(recipient: string): string {
    const welcome = `[welcome] ${this.greeter.formatGreeting(recipient)}`;
    console.log(welcome);
    return welcome;
  }
}

describe('WelcomeMessenger', { timeout: 60000 }, () => {
  describe('when deployed with 3 beans and a Greeter decorator', () => {
    it('wires the bean graph by TypeScript interface and wraps Greeter with ExclamationGreeterDecorator', async () => {
      await using deployment = await TestDeployment.create()
        .addClasses(SalutationProvider, StandardGreeter, ExclamationGreeterDecorator, WelcomeMessenger)
        .boot();

      const messenger = deployment.get(WelcomeMessenger);
      expect(messenger.welcome('Rodney')).toBe('[welcome] Hello, Rodney!');

      const greeter = deployment.get(GreeterContract);
      expect(greeter.formatGreeting('CDI')).toBe('Hello, CDI!');
    });

    it('preserves the decorator chain when swapping SalutationProvider via addAlternatives', async () => {
      class PirateSalutationProvider extends SalutationProvider {
        public override salutation(): string {
          return 'Ahoy';
        }
      }

      await using deployment = await TestDeployment.create()
        .addClasses(SalutationProvider, StandardGreeter, ExclamationGreeterDecorator, WelcomeMessenger)
        .addAlternatives(PirateSalutationProvider)
        .boot();

      expect(deployment.get(WelcomeMessenger).welcome('World')).toBe('[welcome] Ahoy, World!');
    });
  });
});
