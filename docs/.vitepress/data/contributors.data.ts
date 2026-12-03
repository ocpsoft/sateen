/*
 * Copyright 2026 Lincoln Baxter, III
 * SPDX-License-Identifier: Apache-2.0
 */

export type ContributorProfile = {
  readonly login: string;
  readonly name: string;
  readonly avatar: string;
  readonly profileUrl: string;
  readonly role: string;
  readonly contributions?: number;
};

const MAINTAINER_PROFILES: Record<string, { readonly name: string; readonly role: string }> = {
  lincolnthree: {
    name: 'Lincoln Baxter, III',
    role: 'Creator & Maintainer · OCPsoft'
  }
};

const FALLBACK_CONTRIBUTORS: readonly ContributorProfile[] = [
  {
    login: 'lincolnthree',
    name: 'Lincoln Baxter, III',
    avatar: 'https://avatars.githubusercontent.com/lincolnthree',
    profileUrl: 'https://github.com/lincolnthree',
    role: 'Creator & Maintainer · OCPsoft'
  }
];

type GitHubContributorResponse = {
  readonly login?: string;
  readonly avatar_url?: string;
  readonly html_url?: string;
  readonly contributions?: number;
  readonly type?: string;
};

declare const data: readonly ContributorProfile[];
export { data };

export default {
  async load(): Promise<readonly ContributorProfile[]> {
    try {
      const headers: Record<string, string> = {
        Accept: 'application/vnd.github+json',
        'User-Agent': 'sateen-docs-builder'
      };
      if (process.env.GITHUB_TOKEN) {
        headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
      }
      const response = await fetch('https://api.github.com/repos/ocpsoft/sateen/contributors?per_page=24', {
        headers,
        signal: AbortSignal.timeout(4000)
      });
      if (!response.ok) {
        return FALLBACK_CONTRIBUTORS;
      }
      const raw = (await response.json()) as unknown;
      if (!Array.isArray(raw)) {
        return FALLBACK_CONTRIBUTORS;
      }
      const contributors: ContributorProfile[] = [];
      for (const entry of raw as GitHubContributorResponse[]) {
        if (!entry.login || entry.type === 'Bot' || entry.login.endsWith('[bot]')) {
          continue;
        }
        const maintainer = MAINTAINER_PROFILES[entry.login.toLowerCase()];
        contributors.push({
          login: entry.login,
          name: maintainer?.name ?? `@${entry.login}`,
          avatar: entry.avatar_url ?? `https://avatars.githubusercontent.com/${entry.login}`,
          profileUrl: entry.html_url ?? `https://github.com/${entry.login}`,
          role: maintainer?.role ?? 'Contributor',
          contributions: entry.contributions
        });
      }
      return contributors.length > 0 ? contributors : FALLBACK_CONTRIBUTORS;
    } catch {
      return FALLBACK_CONTRIBUTORS;
    }
  }
};
