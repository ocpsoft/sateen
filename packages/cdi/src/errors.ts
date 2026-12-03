/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Source file and character span pinpointing the AST declaration or injection point that triggered a CDI diagnostic.
 */
export type CdiDiagnosticLocation = {
  /**
   * Canonical file path containing the offending construct.
   */
  readonly filePath: string;

  /**
   * Zero-based UTF-16 character start offset within `filePath`.
   */
  readonly start: number;

  /**
   * Character length of the highlighted AST span.
   */
  readonly length: number;
};

/**
 * Machine-readable diagnostic codes emitted when static or test-archive bean graph validation fails.
 */
export type CdiDeploymentErrorCode =
  | 'MISSING_BINDING'
  | 'AMBIGUOUS_BINDING'
  | 'CIRCULAR_DEPENDENCY'
  | 'CAPTIVE_DEPENDENCY'
  | 'EAGER_DEPENDENCY_ON_LAZY_BEAN'
  | 'DUPLICATE_QUALIFIER'
  | 'DUPLICATE_MAP_KEY'
  | 'INVALID_INTERCEPTOR_TARGET'
  | 'INVALID_DECORATOR'
  | 'INVALID_PRODUCER'
  | 'INVALID_DISPOSER'
  | 'INVALID_TYPED_RESTRICTION'
  | 'INVALID_SPECIALIZATION'
  | 'INVALID_INJECTION_POINT_METADATA'
  | 'INVALID_OBSERVER'
  | 'UNKNOWN_SCOPE'
  | 'SCOPE_NOT_ACTIVE'
  | 'UNHANDLED_THROWS'
  | 'NON_SERIALIZABLE_WORKER_BEAN'
  | 'GENERIC_TOKEN_ERASED'
  | 'GENERIC_TOKEN_ERASURE'
  | 'LAZY_SYNC_INJECTION'
  | 'ANGULAR_CTOR_INTERFACE'
  | 'CONFIGURATION_ERROR'
  | 'DEFERRED_STARTUP_REQUIRES_LAZY'
  | 'INVALID_STARTUP_CONFIGURATION'
  | 'UNUSED_TEST_DEPLOYMENT_BINDING';

/**
 * Thrown during build-time graph validation, `TestDeployment` booting, or normal-scope proxy dispatch when a CDI constraint is violated.
 */
export class CdiDeploymentError extends Error {
  /**
   * Optional AST source span where the error originated (used by `@sateen/cdi/ts-plugin`).
   */
  public readonly location?: CdiDiagnosticLocation;

  /**
   * Optional additional AST source spans participating in the error (such as peer beans in a cross-file circular dependency).
   */
  public readonly relatedLocations?: readonly CdiDiagnosticLocation[];

  /**
   * Creates a structured deployment validation error.
   *
   * @param code - Categorized failure code for programmatic inspection.
   * @param message - Detailed human-readable explanation of the invalid dependency path or binding.
   * @param location - Optional AST source span for IDE diagnostics.
   * @param relatedLocations - Optional additional AST source spans participating in the error.
   */
  public constructor(
    public readonly code: CdiDeploymentErrorCode,
    message: string,
    location?: CdiDiagnosticLocation,
    relatedLocations?: readonly CdiDiagnosticLocation[]
  ) {
    super(`[${code}] ${message}`);
    this.name = 'CdiDeploymentError';
    this.location = location;
    this.relatedLocations = relatedLocations;
  }
}

/**
 * Thrown when a file path or configuration key violates workspace boundary or prototype-pollution safety checks.
 */
export class CdiSecurityError extends Error {
  /**
   * Creates a security boundary error.
   *
   * @param message - Description of the rejected path or unsafe property key.
   */
  public constructor(message: string) {
    super(message);
    this.name = 'CdiSecurityError';
  }
}
